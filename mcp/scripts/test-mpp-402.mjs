#!/usr/bin/env node
/**
 * S-231 DoD test runner for Stripe Machine Payments Protocol (MPP / monetize-mcp) HTTP 402 rail.
 *
 * Usage:
 *   node mcp/scripts/test-mpp-402.mjs
 *   node mcp/scripts/test-mpp-402.mjs -t "mpp_challenges_and_fallback"
 *   node mcp/scripts/test-mpp-402.mjs -t "hmac_replay_and_idempotency"
 *
 * Auto-builds `mcp/dist` via local `mcp/node_modules/.bin/tsc` ONLY if `mcp/dist/payments/mpp.js`
 * is missing (never touches the network, never invokes another checkout's `tsc`).
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const MCP_DIR = path.resolve(HERE, '..');
const DIST_MPP = path.join(MCP_DIR, 'dist', 'payments', 'mpp.js');
const DIST_ADAPTER = path.join(MCP_DIR, 'dist', 'payments', 'adapter.js');

function ensureBuilt() {
  if (fs.existsSync(DIST_MPP) && fs.existsSync(DIST_ADAPTER)) return;
  const localTsc = path.join(MCP_DIR, 'node_modules', '.bin', 'tsc');
  if (!fs.existsSync(localTsc)) {
    throw new Error(
      `Missing ${DIST_MPP} and local tsc (${localTsc}). Install mcp dependencies first: ` +
        `pnpm --dir mcp install --ignore-workspace --frozen-lockfile && npm --prefix mcp run build`,
    );
  }
  execFileSync(localTsc, ['-p', path.join(MCP_DIR, 'tsconfig.json')], { cwd: MCP_DIR, stdio: 'inherit' });
}

ensureBuilt();

const adapterMod = await import(pathToFileURL(DIST_ADAPTER).href);
const mppMod = await import(pathToFileURL(DIST_MPP).href);

const { PaymentRegistry } = adapterMod;
const {
  STRIPE_MPP_API_VERSION,
  HEATSHOT_STATEMENT_DESCRIPTOR_SUFFIX,
  SPT_MIN_CENTS,
  STABLECOIN_MIN_CENTS,
  StripeMppAdapter,
  StripeRestMppBackend,
  InMemoryMppSettlementStore,
  base64UrlDecode,
  base64UrlEncode,
  canonicalJson,
  computeChallengeId,
  computeRequestHash,
  computeRfc9530Digest,
  sanitizePublicMessage,
  serializeCredentialHeader,
} = mppMod;

const SECRET_A = 'hs_mpp_test_secret_primary_key_0123456789abcdef';
const SECRET_B = 'hs_mpp_test_secret_rotated_key_fedcba9876543210';

function parseWwwAuthenticateChallenges(headerValue) {
  assert.ok(headerValue && headerValue.includes('Payment '), 'expected WWW-Authenticate: Payment header');
  const out = [];
  const regex = /Payment\s+([^]*?)(?=,\s*Payment\s+|$)/g;
  let match;
  while ((match = regex.exec(headerValue)) !== null) {
    const body = match[1];
    const params = {};
    const paramRe = /([a-zA-Z0-9_-]+)="((?:\\.|[^"\\])*)"/g;
    let pm;
    while ((pm = paramRe.exec(body)) !== null) {
      params[pm[1].toLowerCase()] = pm[2].replace(/\\"/g, '"').replace(/\\\\/g, '\\');
    }
    out.push(params);
  }
  return out;
}

async function startFakeStripeServer() {
  const captured = [];
  let nextResponse = null;
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const rawBody = Buffer.concat(chunks).toString('utf8');
    captured.push({
      method: req.method,
      url: req.url,
      headers: { ...req.headers },
      body: rawBody,
      params: Object.fromEntries(new URLSearchParams(rawBody)),
    });
    const handler = nextResponse;
    if (typeof handler === 'function') {
      const result = handler(req, rawBody);
      res.writeHead(result.status ?? 200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(result.body));
      return;
    }
    const form = Object.fromEntries(new URLSearchParams(rawBody));
    const amount = Number(form.amount || 100);
    const id = `pi_heatshot_${captured.length}`;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        id,
        status: 'succeeded',
        amount,
        amount_received: amount,
        currency: form.currency || 'usd',
        metadata: {
          heatshot: form['metadata[heatshot]'] ?? '1',
          heatshot_rail: form['metadata[heatshot_rail]'] ?? 'mpp',
          heatshot_mpp_rail: form['metadata[heatshot_mpp_rail]'] ?? 'spt',
          heatshot_challenge_id: form['metadata[heatshot_challenge_id]'] ?? '',
          ...(form['metadata[heatshot_tx_hash]'] ? { heatshot_tx_hash: form['metadata[heatshot_tx_hash]'] } : {}),
        },
      }),
    );
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  return {
    baseUrl,
    captured,
    setHandler(fn) {
      nextResponse = fn;
    },
    async close() {
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

function buildCredentialFromChallenge(params, payload) {
  return serializeCredentialHeader({
    challenge: {
      id: params.id,
      realm: params.realm,
      method: params.method,
      intent: params.intent,
      request: params.request,
      digest: params.digest,
      expires: params.expires,
      opaque: params.opaque,
    },
    payload,
  });
}

export async function runMppChallengesAndFallback() {
  // 1. Fail-closed when HEATSHOT_MPP_ENABLED is unset or false
  {
    const disabledAdapter = new StripeMppAdapter({ env: {}, hmacSecret: SECRET_A, sandboxDefaults: true });
    assert.equal(disabledAdapter.isEnabled(), false, 'MPP must default OFF when HEATSHOT_MPP_ENABLED is unset');
    const reg = new PaymentRegistry().register(disabledAdapter);
    const req = new Request('https://api.heatshot.ai/v1/analyze', { method: 'POST', body: '{"url":"https://example.com"}' });
    const out = await reg.handlePaymentGate(
      req,
      { method: 'POST', toolOrRoute: 'POST /v1/analyze', bodyText: '{"url":"https://example.com"}', amountCents: 100 },
      async () => new Response('ok'),
    );
    assert.equal(out.executed, false);
    assert.equal(out.response.status, 403);
    assert.equal(out.response.headers.get('www-authenticate'), null, 'disabled MPP must never emit WWW-Authenticate: Payment');
  }

  // 2. Fail-closed when HEATSHOT_MPP_ENABLED=1 but HMAC secret is missing or short (<32 chars)
  {
    const shortSecretAdapter = new StripeMppAdapter({
      env: { HEATSHOT_MPP_ENABLED: '1', HEATSHOT_MPP_HMAC_SECRET: 'too_short_secret' },
      sandboxDefaults: true,
    });
    assert.equal(shortSecretAdapter.isEnabled(), false, 'MPP must fail closed with short HMAC secret');
    assert.ok(shortSecretAdapter.configurationProblems().length > 0);
  }

  // 2b. Prod-safety (Item #5): WITHOUT sandboxDefaults and WITHOUT configured env recipients/profile,
  //     unconfigured rails MUST be omitted / fail closed — NEVER emit burn (0x...dEaD) or mainnet placeholder addresses!
  {
    const unconfiguredAdapter = new StripeMppAdapter({
      env: { HEATSHOT_MPP_ENABLED: '1', HEATSHOT_MPP_HMAC_SECRET: SECRET_A },
      realm: 'api.heatshot.ai',
    });
    assert.throws(
      () =>
        unconfiguredAdapter.issueChallenge({
          request: new Request('https://api.heatshot.ai/v1/analyze', { method: 'POST', body: '{}' }),
          target: { method: 'POST', toolOrRoute: 'POST /v1/analyze', bodyText: '{}', amountCents: 100 },
        }),
      /No configured MPP rail/,
      'unconfigured rails must fail closed instead of emitting burn or placeholder mainnet addresses',
    );
  }

  // 3. Dual-rail HTTP 402 challenge on >=$0.50 ($1.00 = 100 cents): SPT + gasless Tempo USDC.e + Solana USDC
  const stripeServer = await startFakeStripeServer();
  try {
    const backend = new StripeRestMppBackend({
      secretKey: 'sk_test_heatshot_sandbox_only',
      apiBase: stripeServer.baseUrl,
    });
    const adapter = new StripeMppAdapter({
      env: { HEATSHOT_MPP_ENABLED: '1', HEATSHOT_MPP_HMAC_SECRET: SECRET_A },
      realm: 'api.heatshot.ai',
      stripeNetworkId: 'profile_heatshot_sandbox_test',
      sandboxDefaults: true,
      stripeBackend: backend,
    });
    const reg = new PaymentRegistry().register(adapter);

    const bodyText = JSON.stringify({ url: 'https://example.com', viewports: ['desktop'] });
    const target = {
      method: 'POST',
      toolOrRoute: 'POST /v1/simulate/visit',
      bodyText,
      amountCents: 100,
      description: 'Heatshot simulated visit',
    };

    const unauthReq = new Request('https://api.heatshot.ai/v1/simulate/visit', {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: bodyText,
    });
    const challengeOutcome = await reg.handlePaymentGate(unauthReq, target, async () => new Response('ok'));
    assert.equal(challengeOutcome.executed, false);
    assert.equal(challengeOutcome.response.status, 402);
    assert.equal(challengeOutcome.response.headers.get('cache-control'), 'no-store');

    const wwwAuth = challengeOutcome.response.headers.get('www-authenticate');
    const parsedChallenges = parseWwwAuthenticateChallenges(wwwAuth);
    assert.equal(parsedChallenges.length, 3, 'expected stripe (SPT), tempo (USDC.e), and solana (USDC) challenges');

    const byMethod = Object.fromEntries(parsedChallenges.map((c) => [c.method, c]));
    assert.ok(byMethod.stripe, 'missing stripe SPT challenge');
    assert.ok(byMethod.tempo, 'missing tempo USDC.e challenge');
    assert.ok(byMethod.solana, 'missing solana USDC challenge');

    // Verify Challenge.isSamePayment stability across retries (Item #6):
    // opaque uses `_mpp_nonce` (stripped by mppx) and omits volatile `exp`, so stable terms match identically!
    const retryOutcome = await reg.handlePaymentGate(unauthReq, target, async () => new Response('ok'), {
      nowMs: Date.now() + 5_000,
    });
    const retryChallenges = parseWwwAuthenticateChallenges(retryOutcome.response.headers.get('www-authenticate'));
    const retryByMethod = Object.fromEntries(retryChallenges.map((c) => [c.method, c]));
    for (const m of ['stripe', 'tempo', 'solana']) {
      assert.notEqual(byMethod[m].id, retryByMethod[m].id, 'fresh challenge must have fresh id via _mpp_nonce');
      assert.equal(byMethod[m].request, retryByMethod[m].request, `request payload for ${m} must be stable across retries`);
      const op1 = JSON.parse(base64UrlDecode(byMethod[m].opaque));
      const op2 = JSON.parse(base64UrlDecode(retryByMethod[m].opaque));
      assert.ok(typeof op1._mpp_nonce === 'string' && op1._mpp_nonce.length > 0, 'opaque must use mppx _mpp_nonce');
      assert.equal(op1.exp, undefined, 'opaque must not embed volatile exp (expires is top-level HMAC-bound)');
      const { _mpp_nonce: _a, ...stable1 } = op1;
      const { _mpp_nonce: _b, ...stable2 } = op2;
      assert.deepEqual(stable1, stable2, `stable opaque route metadata for ${m} must match across retries`);
    }

    const stripeReq = JSON.parse(base64UrlDecode(byMethod.stripe.request));
    assert.equal(stripeReq.amount, '100');
    assert.equal(stripeReq.currency, 'usd');
    assert.equal(stripeReq.methodDetails.networkId, 'profile_heatshot_sandbox_test');
    assert.deepEqual(stripeReq.methodDetails.paymentMethodTypes, ['card']);
    assert.equal(stripeReq.methodDetails.stripeVersion, STRIPE_MPP_API_VERSION);

    const tempoReq = JSON.parse(base64UrlDecode(byMethod.tempo.request));
    assert.equal(tempoReq.amount, '1000000'); // $1.00 in 6-decimal USDC
    assert.match(tempoReq.currency, /^0x[0-9a-fA-F]{40}$/);
    assert.match(tempoReq.recipient, /^0x[0-9a-fA-F]{40}$/);
    assert.notEqual(tempoReq.recipient.toLowerCase(), '0x000000000000000000000000000000000000dead');
    assert.equal(tempoReq.methodDetails.hostedFeePayer, true);
    assert.equal(tempoReq.methodDetails.feePayer, undefined, 'feePayer must not be advertised without a pull-mode broadcaster');

    const solanaReq = JSON.parse(base64UrlDecode(byMethod.solana.request));
    assert.equal(solanaReq.amount, '1000000');
    assert.equal(solanaReq.methodDetails.hostedFeePayer, true);
    assert.equal(solanaReq.methodDetails.network, 'solana-devnet', 'sandboxDefaults Solana devnet mint must pair with network=solana-devnet');

    // 4. Fulfill SPT challenge via real HTTP StripeRestMppBackend -> verify mppx@0.23.5 top-level SPT wire fields
    const sptAuthHeader = buildCredentialFromChallenge(byMethod.stripe, {
      spt: 'spt_test_link_wallet_grant_12345',
    });
    const paidReq = new Request('https://api.heatshot.ai/v1/simulate/visit', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json',
        authorization: sptAuthHeader,
      },
      body: bodyText,
    });
    const paidOutcome = await reg.handlePaymentGate(paidReq, target, async (s) => {
      return new Response(JSON.stringify({ ok: true, rail: s.rail, ref: s.paymentRef }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });
    assert.equal(paidOutcome.executed, true);
    assert.equal(paidOutcome.response.status, 200);
    const receiptHeader = paidOutcome.response.headers.get('payment-receipt');
    assert.ok(receiptHeader, 'expected Payment-Receipt header on settled 200 response');
    const receipt = JSON.parse(base64UrlDecode(receiptHeader));
    assert.equal(receipt.status, 'success');
    assert.equal(receipt.method, 'stripe');
    assert.equal(receipt.rail, 'spt');
    assert.equal(receipt.amountCents, 100);
    assert.ok(!JSON.stringify(receipt).includes('spt_test_'), 'raw SPT token must never leak into receipt');

    // Inspect captured Stripe REST SPT request (real mppx@0.23.5 Charge.js wire fields)
    assert.equal(stripeServer.captured.length, 1);
    const stripeCall = stripeServer.captured[0];
    assert.equal(stripeCall.headers['stripe-version'], '2026-07-29.preview');
    assert.ok(stripeCall.headers['idempotency-key']?.startsWith('heatshot-mpp-mpp_'));
    assert.equal(stripeCall.params['metadata[heatshot]'], '1');
    assert.equal(stripeCall.params['metadata[heatshot_rail]'], 'mpp');
    assert.equal(stripeCall.params['metadata[heatshot_mpp_rail]'], 'spt');
    assert.equal(stripeCall.params.statement_descriptor_suffix, HEATSHOT_STATEMENT_DESCRIPTOR_SUFFIX);
    assert.equal(stripeCall.params.shared_payment_granted_token, 'spt_test_link_wallet_grant_12345');
    assert.equal(stripeCall.params['automatic_payment_methods[enabled]'], 'true');
    assert.equal(stripeCall.params['automatic_payment_methods[allow_redirects]'], 'never');

    // 4b. Fulfill Tempo challenge using REAL mppx@0.23.5 `{ type: "hash", hash: "0x..." }` payload
    //     and verify real Stripe `transaction_verification` wire fields!
    const tempoTxHash = '0x11223344556677889900aabbccddeeff11223344556677889900aabbccddeeff';
    const tempoAuthHeader = buildCredentialFromChallenge(byMethod.tempo, {
      type: 'hash',
      hash: tempoTxHash,
    });
    const tempoPaid = await reg.handlePaymentGate(
      new Request('https://api.heatshot.ai/v1/simulate/visit', {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: tempoAuthHeader },
        body: bodyText,
      }),
      target,
      async (s) => new Response(JSON.stringify({ ok: true, rail: s.rail, ref: s.paymentRef }), { status: 200 }),
    );
    assert.equal(tempoPaid.executed, true);
    assert.equal(tempoPaid.response.status, 200);
    assert.ok(tempoPaid.response.headers.get('payment-receipt'));
    const tempoStripeCall = stripeServer.captured[1];
    assert.equal(tempoStripeCall.headers['stripe-version'], '2026-07-29.preview');
    assert.equal(tempoStripeCall.params['payment_method_options[crypto][mode]'], 'transaction_verification');
    assert.equal(tempoStripeCall.params['payment_method_options[crypto][transaction_verification_options][network]'], 'tempo');
    assert.equal(tempoStripeCall.params['payment_method_options[crypto][transaction_verification_options][transaction_hash]'], tempoTxHash);
    assert.equal(tempoStripeCall.params['metadata[heatshot_tx_hash]'], tempoTxHash);

    // 4c. Never attach Payment-Receipt when inner handler returns 401/403/500 (Item #7)
    const retrySptHeader = buildCredentialFromChallenge(retryByMethod.stripe, {
      spt: 'spt_test_inner_401_check',
    });
    const failedInner = await reg.handlePaymentGate(
      new Request('https://api.heatshot.ai/v1/simulate/visit', {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: retrySptHeader },
        body: bodyText,
      }),
      target,
      async () => new Response(JSON.stringify({ error: { code: 'unauthorized' } }), { status: 401 }),
    );
    assert.equal(failedInner.response.status, 401);
    assert.equal(failedInner.response.headers.get('payment-receipt'), null, 'must never emit Payment-Receipt on 401 response');

    // 4d. Round 2 Item #5: Pull-mode `{ type: "transaction", signature }` MUST NEVER fabricate a SHA-256 tx hash!
    // Without broadcastTransaction configured -> fail closed with 402 pull_mode_broadcast_unconfigured & ZERO Stripe call.
    const pullNoBroadcasterHeader = buildCredentialFromChallenge(retryByMethod.tempo, {
      type: 'transaction',
      signature: '0xdeadbeefcafebabe0123456789abcdef',
    });
    const stripeCountBeforePull = stripeServer.captured.length;
    const pullUnconfigured = await reg.handlePaymentGate(
      new Request('https://api.heatshot.ai/v1/simulate/visit', {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: pullNoBroadcasterHeader },
        body: bodyText,
      }),
      target,
      async () => new Response('should-not-run'),
    );
    assert.equal(pullUnconfigured.executed, false);
    assert.equal(pullUnconfigured.response.status, 402);
    assert.equal((await pullUnconfigured.response.json()).error.code, 'pull_mode_broadcast_unconfigured');
    assert.equal(stripeServer.captured.length, stripeCountBeforePull, 'must not call Stripe with fabricated pull-mode hash');

    // Pull-mode WITH broadcastTransaction configured: advertises feePayer=true, broadcasts real txHash, or fails closed on broadcast error
    {
      const realBroadcastHash = '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
      let broadcastCalls = 0;
      const pullAdapter = new StripeMppAdapter({
        env: { HEATSHOT_MPP_ENABLED: '1', HEATSHOT_MPP_HMAC_SECRET: SECRET_A },
        realm: 'api.heatshot.ai',
        sandboxDefaults: true,
        stripeBackend: {
          async chargeSpt() { throw new Error('unused'); },
          async retrievePaymentIntent() { throw new Error('unused'); },
          async broadcastTransaction(inp) {
            broadcastCalls++;
            if (inp.signedTransaction === '0xfail') throw new Error('rpc rejected tx');
            return { txHash: realBroadcastHash };
          },
          async verifyStablecoinSettlement(inp) {
            assert.equal(inp.txHash, realBroadcastHash, 'must pass REAL broadcast txHash, not sha256(signature)');
            return {
              id: 'pi_hs_pull_real',
              status: 'succeeded',
              amount: inp.amountCents,
              amount_received: inp.amountCents,
              currency: inp.currency,
              metadata: {
                heatshot: '1',
                heatshot_rail: 'mpp',
                heatshot_mpp_rail: inp.rail,
                heatshot_challenge_id: inp.challengeId,
                heatshot_tx_hash: inp.txHash,
              },
            };
          },
        },
      });
      const pullReg = new PaymentRegistry().register(pullAdapter);
      const chPull = parseWwwAuthenticateChallenges(
        pullAdapter.issueChallenge({ request: unauthReq, target }).headers.map(([, v]) => v).join(', '),
      ).find((c) => c.method === 'tempo');
      const chPullReq = JSON.parse(base64UrlDecode(chPull.request));
      assert.equal(chPullReq.methodDetails.feePayer, true, 'feePayer=true advertised when broadcaster is configured');

      // Broadcast failure -> 402 transaction_broadcast_failed
      const failBroad = await pullReg.handlePaymentGate(
        new Request('https://api.heatshot.ai/v1/simulate/visit', {
          method: 'POST',
          headers: { authorization: buildCredentialFromChallenge(chPull, { type: 'transaction', signature: '0xfail' }) },
          body: bodyText,
        }),
        target,
        async () => new Response('nope'),
      );
      assert.equal(failBroad.executed, false);
      assert.equal(failBroad.response.status, 402);
      assert.equal((await failBroad.response.json()).error.code, 'transaction_broadcast_failed');

      // Broadcast success -> 200 with Payment-Receipt referencing the REAL broadcast txHash
      const okBroad = await pullReg.handlePaymentGate(
        new Request('https://api.heatshot.ai/v1/simulate/visit', {
          method: 'POST',
          headers: { authorization: buildCredentialFromChallenge(chPull, { type: 'transaction', signature: '0x02valid' }) },
          body: bodyText,
        }),
        target,
        async () => new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } }),
      );
      assert.equal(okBroad.executed, true);
      assert.equal(okBroad.response.status, 200);
      assert.equal(broadcastCalls, 2);
      const pullReceipt = JSON.parse(base64UrlDecode(okBroad.response.headers.get('payment-receipt')));
      assert.equal(pullReceipt.reference, realBroadcastHash);
    }

    // 4d-solana. Round 3 Skeptic fix: strict Base58 64-byte non-zero Ed25519 signature validation on Solana pull + push!
    {
      const { isValidSolanaSignature, isValidStablecoinTxHash } = await import('../dist/payments/index.js');
      // Valid real-shape 64-byte non-zero Solana Base58 Ed25519 signature (88 chars, decodes to exact 64 bytes)
      const validSolanaSig = '5VERv8NMvzbJMEkV8xnrLkEaWRtSz9CosKDYjCJjBRnbJLgp8uirBgmQpjKhoR4tjF3ZpRzrFmBV6UjKdiSZkQUW';
      const allZeroSolanaSig = '1'.repeat(64);
      const evmHexHash = '0x' + 'a'.repeat(64);
      const overflow88Sig = 'z'.repeat(88); // decodes to 65 bytes (> 64)
      const short63BytesSig = '1'.repeat(62) + '2'; // decodes to 63 bytes

      assert.equal(isValidSolanaSignature(validSolanaSig), true, 'valid 64-byte Base58 Ed25519 signature must pass');
      assert.equal(isValidSolanaSignature('invalid reference'), false);
      assert.equal(isValidSolanaSignature(evmHexHash), false);
      assert.equal(isValidSolanaSignature(allZeroSolanaSig), false, 'all-zero 64-byte signature must be rejected');
      assert.equal(isValidSolanaSignature(overflow88Sig), false, '65-byte Base58 value must be rejected');
      assert.equal(isValidSolanaSignature(short63BytesSig), false, '63-byte Base58 value must be rejected');
      assert.equal(isValidStablecoinTxHash('solana_usdc', validSolanaSig), true);
      assert.equal(isValidStablecoinTxHash('solana_usdc', 'invalid reference'), false);
      assert.equal(isValidStablecoinTxHash('tempo_usdc', evmHexHash), true);
      assert.equal(isValidStablecoinTxHash('tempo_usdc', validSolanaSig), false);

      // 1) Solana broadcastTransaction returning malformed txHashes -> 402 transaction_broadcast_failed, 0 Stripe calls, 0 executions, no Payment-Receipt
      const badHashes = ['invalid reference', evmHexHash, allZeroSolanaSig];
      let solStripeVerifyCalls = 0;
      let solRestFetchCalls = 0;
      let solExecCalls = 0;
      for (const badHash of badHashes) {
        const restBackend = new StripeRestMppBackend({
          secretKey: 'sk_test_solana_r3_check',
          apiBase: stripeServer.baseUrl,
          fetcher: async (...args) => {
            solRestFetchCalls++;
            return globalThis.fetch(...args);
          },
        });
        const solBadBackend = {
          chargeSpt: (inp) => restBackend.chargeSpt(inp),
          retrievePaymentIntent: (id) => restBackend.retrievePaymentIntent(id),
          async broadcastTransaction() {
            return { txHash: badHash };
          },
          async verifyStablecoinSettlement(inp) {
            solStripeVerifyCalls++;
            return restBackend.verifyStablecoinSettlement(inp);
          },
        };
        const solAdapter = new StripeMppAdapter({
          env: { HEATSHOT_MPP_ENABLED: '1', HEATSHOT_MPP_HMAC_SECRET: SECRET_A },
          realm: 'api.heatshot.ai',
          sandboxDefaults: true,
          rails: ['solana_usdc'],
          stripeBackend: solBadBackend,
        });
        const solReg = new PaymentRegistry().register(solAdapter);
        const solCh = parseWwwAuthenticateChallenges(
          solAdapter.issueChallenge({ request: unauthReq, target }).headers.map(([, v]) => v).join(', '),
        ).find((c) => c.method === 'solana');
        const outBad = await solReg.handlePaymentGate(
          new Request('https://api.heatshot.ai/v1/simulate/visit', {
            method: 'POST',
            headers: { authorization: buildCredentialFromChallenge(solCh, { type: 'transaction', signature: '0xsol_signed_tx' }) },
            body: bodyText,
          }),
          target,
          async () => {
            solExecCalls++;
            return new Response('should-not-run', { status: 200 });
          },
        );
        assert.equal(outBad.executed, false, `bad Solana broadcast hash ${badHash} must not execute`);
        assert.equal(outBad.response.status, 402);
        assert.equal(outBad.response.headers.get('payment-receipt'), null);
        assert.equal((await outBad.response.json()).error.code, 'transaction_broadcast_failed');
      }
      assert.equal(solStripeVerifyCalls, 0, 'malformed Solana broadcast hash must make 0 verifyStablecoinSettlement calls');
      assert.equal(solRestFetchCalls, 0, 'malformed Solana broadcast hash must make 0 Stripe REST fetch calls');
      assert.equal(solExecCalls, 0, 'malformed Solana broadcast hash must execute 0 times');

      // 2) Solana broadcastTransaction returning a real 64-byte non-zero Base58 signature -> 200 + Payment-Receipt with exact signature
      const solGoodAdapter = new StripeMppAdapter({
        env: { HEATSHOT_MPP_ENABLED: '1', HEATSHOT_MPP_HMAC_SECRET: SECRET_A },
        realm: 'api.heatshot.ai',
        sandboxDefaults: true,
        rails: ['solana_usdc'],
        stripeBackend: {
          async chargeSpt() { throw new Error('unused'); },
          async retrievePaymentIntent() { throw new Error('unused'); },
          async broadcastTransaction() {
            return { txHash: validSolanaSig };
          },
          async verifyStablecoinSettlement(inp) {
            assert.equal(inp.txHash, validSolanaSig);
            return {
              id: 'pi_hs_solana_r3_ok',
              status: 'succeeded',
              amount: inp.amountCents,
              amount_received: inp.amountCents,
              currency: inp.currency,
              metadata: {
                heatshot: '1',
                heatshot_rail: 'mpp',
                heatshot_mpp_rail: inp.rail,
                heatshot_challenge_id: inp.challengeId,
                heatshot_tx_hash: inp.txHash,
              },
            };
          },
        },
      });
      const solGoodReg = new PaymentRegistry().register(solGoodAdapter);
      const solGoodCh = parseWwwAuthenticateChallenges(
        solGoodAdapter.issueChallenge({ request: unauthReq, target }).headers.map(([, v]) => v).join(', '),
      ).find((c) => c.method === 'solana');
      const solGoodOut = await solGoodReg.handlePaymentGate(
        new Request('https://api.heatshot.ai/v1/simulate/visit', {
          method: 'POST',
          headers: { authorization: buildCredentialFromChallenge(solGoodCh, { type: 'transaction', signature: '0xsol_signed_ok' }) },
          body: bodyText,
        }),
        target,
        async () => new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } }),
      );
      assert.equal(solGoodOut.executed, true);
      assert.equal(solGoodOut.response.status, 200);
      const solReceipt = JSON.parse(base64UrlDecode(solGoodOut.response.headers.get('payment-receipt')));
      assert.equal(solReceipt.reference, validSolanaSig);

      // 3) Solana push-mode `{ type: "hash", hash: "invalid reference" }` -> 402 invalid_tx_hash with 0 Stripe calls
      let pushStripeCalls = 0;
      const solPushAdapter = new StripeMppAdapter({
        env: { HEATSHOT_MPP_ENABLED: '1', HEATSHOT_MPP_HMAC_SECRET: SECRET_A },
        realm: 'api.heatshot.ai',
        sandboxDefaults: true,
        rails: ['solana_usdc'],
        stripeBackend: {
          async chargeSpt() { throw new Error('unused'); },
          async retrievePaymentIntent() { throw new Error('unused'); },
          async verifyStablecoinSettlement() {
            pushStripeCalls++;
            throw new Error('must not be called');
          },
        },
      });
      const solPushReg = new PaymentRegistry().register(solPushAdapter);
      const solPushCh = parseWwwAuthenticateChallenges(
        solPushAdapter.issueChallenge({ request: unauthReq, target }).headers.map(([, v]) => v).join(', '),
      ).find((c) => c.method === 'solana');
      const solPushBad = await solPushReg.handlePaymentGate(
        new Request('https://api.heatshot.ai/v1/simulate/visit', {
          method: 'POST',
          headers: { authorization: buildCredentialFromChallenge(solPushCh, { type: 'hash', hash: 'invalid reference' }) },
          body: bodyText,
        }),
        target,
        async () => new Response('should-not-run'),
      );
      assert.equal(solPushBad.executed, false);
      assert.equal(solPushBad.response.status, 402);
      assert.equal(solPushBad.response.headers.get('payment-receipt'), null);
      assert.equal((await solPushBad.response.json()).error.code, 'invalid_tx_hash');
      assert.equal(pushStripeCalls, 0, 'malformed Solana push-mode hash must make 0 Stripe calls');
    }

    // 4e. Round 2 Item #6: HTTP 200 JSON-RPC `result.isError === true`, JSON-RPC `error`, and SSE `isError` NEVER get Payment-Receipt!
    {
      const { isExecutionResponseSuccessful } = await import('../dist/payments/index.js');
      assert.equal(
        await isExecutionResponseSuccessful(
          new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { content: [{ type: 'text', text: 'err' }], isError: true } }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          }),
        ),
        false,
      );
      assert.equal(
        await isExecutionResponseSuccessful(
          new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, error: { code: -32602, message: 'bad params' } }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          }),
        ),
        false,
      );
      assert.equal(
        await isExecutionResponseSuccessful(
          new Response(': measuring\n\ndata: {"jsonrpc":"2.0","id":1,"result":{"content":[],"isError":true}}\n\n', {
            status: 200,
            headers: { 'content-type': 'text/event-stream' },
          }),
        ),
        false,
      );
      assert.equal(
        await isExecutionResponseSuccessful(
          new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { content: [{ type: 'text', text: 'ok' }] } }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          }),
        ),
        true,
      );
    }

    // 5. Sub-$0.50 call ($0.05 = 5 cents): omits SPT (<$0.50), offers gasless Tempo & Solana USDC (>=$0.01)
    const microTarget = {
      method: 'POST',
      toolOrRoute: 'POST /v1/analyze',
      bodyText: '{"image_url":"https://example.com/a.png"}',
      amountCents: 5,
    };
    assert.ok(microTarget.amountCents < SPT_MIN_CENTS && microTarget.amountCents >= STABLECOIN_MIN_CENTS);
    const microRes = await reg.handlePaymentGate(
      new Request('https://api.heatshot.ai/v1/analyze', { method: 'POST', body: microTarget.bodyText }),
      microTarget,
      async () => new Response('ok'),
    );
    assert.equal(microRes.response.status, 402);
    const microChallenges = parseWwwAuthenticateChallenges(microRes.response.headers.get('www-authenticate'));
    assert.deepEqual(
      microChallenges.map((c) => c.method),
      ['tempo', 'solana'],
      'sub-$0.50 calls must omit stripe SPT and offer gasless Tempo/Solana USDC only',
    );
    const microTempo = JSON.parse(base64UrlDecode(microChallenges[0].request));
    assert.equal(microTempo.amount, '50000'); // $0.05 in 6-decimal USDC
    assert.equal(microTempo.methodDetails.hostedFeePayer, true);

    // Sub-$0.01 (0 cents) must be refused
    assert.throws(
      () => adapter.issueChallenge({ request: unauthReq, target: { ...microTarget, amountCents: 0 } }),
      RangeError,
    );

    // 6. Malformed Payment credential returns HTTP 402 + fresh challenge (NEVER 500 — mppx validate contract)
    const malformedReq = new Request('https://api.heatshot.ai/v1/simulate/visit', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: 'Payment dGhpcyBpcyBnYXJiYWdl',
      },
      body: bodyText,
    });
    const malformedOut = await reg.handlePaymentGate(malformedReq, target, async () => new Response('ok'));
    assert.equal(malformedOut.executed, false);
    assert.equal(malformedOut.response.status, 402);
    assert.ok(malformedOut.response.headers.get('www-authenticate')?.startsWith('Payment '));

    // 7. Automatic Human Fallback (Accept: text/html) + Pack-aware URL (Item #8) + S-047 ChatGPT suppression (Item #4)
    {
      // Standard human browser -> 303 to pack-aware /account?source=mpp&pack=starter (NOT bare /upgrade Pro!)
      const humanReq = new Request('https://api.heatshot.ai/v1/simulate/visit', {
        method: 'GET',
        headers: {
          accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
          'user-agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)',
        },
      });
      const humanOut = await reg.handlePaymentGate(humanReq, target, async () => new Response('ok'));
      assert.equal(humanOut.executed, false);
      assert.equal(humanOut.response.status, 303);
      assert.equal(humanOut.response.headers.get('vary'), 'Accept, User-Agent, X-Heatshot-Client');
      const loc = humanOut.response.headers.get('location');
      assert.ok(loc && loc.startsWith('https://heatshot.ai/account?'), `expected pack-aware /account fallback, got ${loc}`);
      assert.ok(loc.includes('pack=starter') && loc.includes('source=mpp'), `expected pack=starter & source=mpp in ${loc}`);
      assert.equal(humanOut.response.headers.get('x-heatshot-fallback'), 'checkout');

      // Explicit per-target checkoutFallbackUrl overrides default cleanly
      const explicitOut = await reg.handlePaymentGate(
        humanReq,
        { ...target, checkoutFallbackUrl: 'https://checkout.stripe.com/c/pay/cs_test_heatshot_pack' },
        async () => new Response('ok'),
      );
      assert.equal(explicitOut.response.status, 303);
      assert.ok(explicitOut.response.headers.get('location')?.startsWith('https://checkout.stripe.com/c/pay/cs_test_heatshot_pack?'));

      // ChatGPT direct UA -> 303 to /plans (S-047: NEVER direct Checkout!)
      for (const ua of ['openai-mcp', 'openai-mcp/1.0.0', 'openai-mcp/1.0.0 (ChatGPT)']) {
        const cgReq = new Request('https://api.heatshot.ai/v1/simulate/visit', {
          method: 'GET',
          headers: { accept: 'text/html', 'user-agent': ua },
        });
        const cgOut = await reg.handlePaymentGate(cgReq, target, async () => new Response('ok'));
        assert.equal(cgOut.response.status, 303);
        assert.equal(cgOut.response.headers.get('location'), 'https://heatshot.ai/plans', `ChatGPT UA ${ua} must redirect to /plans`);
        assert.equal(cgOut.response.headers.get('x-heatshot-fallback'), 'plans');
      }

      // Proxied ChatGPT request (Item #4): x-heatshot-client: openai-mcp/1.0.0 + User-Agent: node / Mozilla/5.0
      for (const proxyUa of ['node', 'Mozilla/5.0 (X11; Linux x86_64)']) {
        const proxiedCg = new Request('https://api.heatshot.ai/v1/simulate/visit', {
          method: 'GET',
          headers: {
            accept: 'text/html',
            'x-heatshot-client': 'openai-mcp/1.0.0',
            'user-agent': proxyUa,
          },
        });
        const cgOut = await reg.handlePaymentGate(proxiedCg, target, async () => new Response('ok'));
        assert.equal(cgOut.response.status, 303);
        assert.equal(
          cgOut.response.headers.get('location'),
          'https://heatshot.ai/plans',
          `Proxied ChatGPT (x-heatshot-client + UA=${proxyUa}) MUST still redirect to /plans`,
        );
        assert.equal(cgOut.response.headers.get('vary'), 'Accept, User-Agent, X-Heatshot-Client');
      }

      // Codex (openai-mcp/1.0.0 (Codex)) is NOT ChatGPT -> receives Checkout fallback
      const codexReq = new Request('https://api.heatshot.ai/v1/simulate/visit', {
        method: 'GET',
        headers: { accept: 'text/html', 'x-heatshot-client': 'openai-mcp/1.0.0 (Codex)', 'user-agent': 'node' },
      });
      const codexOut = await reg.handlePaymentGate(codexReq, target, async () => new Response('ok'));
      assert.equal(codexOut.response.status, 303);
      assert.ok(codexOut.response.headers.get('location')?.startsWith('https://heatshot.ai/account?'));

      // Mixed Accept: text/html, application/json -> stays HTTP 402 for programmatic clients
      const mixedReq = new Request('https://api.heatshot.ai/v1/simulate/visit', {
        method: 'POST',
        headers: { accept: 'text/html, application/json' },
        body: bodyText,
      });
      const mixedOut = await reg.handlePaymentGate(mixedReq, target, async () => new Response('ok'));
      assert.equal(mixedOut.response.status, 402);
    }

    // 8. Pluggable Tier-3 x402 adapter hook (zero Coinbase CDP dependency)
    {
      const x402StubAdapter = {
        scheme: 'x402',
        isEnabled: () => true,
        hasCredential: (req) => Boolean(req.headers.get('payment-signature')),
        issueChallenge: ({ target: t }) => ({
          scheme: 'x402',
          headers: [
            [
              'PAYMENT-REQUIRED',
              base64UrlEncode(
                JSON.stringify({
                  x402Version: 2,
                  accepts: [{ scheme: 'exact', network: 'eip155:8453', amount: String(t.amountCents * 10000) }],
                }),
              ),
            ],
          ],
          offers: [{ rail: 'x402_base_usdc', amount_cents: t.amountCents }],
        }),
        verifyCredential: async () => ({
          ok: true,
          credential: {
            scheme: 'x402',
            challengeId: 'x402_ch_1',
            rail: 'x402_base_usdc',
            amountCents: 100,
            currency: 'usd',
            toolOrRoute: target.toolOrRoute,
            requestHash: computeRequestHash(target.method, target.toolOrRoute, target.bodyText),
            paymentRef: '0xbase_tx_1',
            payload: {},
          },
        }),
        settle: async () => ({
          ok: true,
          challengeId: 'x402_ch_1',
          paymentRef: '0xbase_tx_1',
          rail: 'x402_base_usdc',
          amountCents: 100,
          currency: 'usd',
          idempotentReplay: false,
          receiptHeaders: [['PAYMENT-RESPONSE', base64UrlEncode(JSON.stringify({ status: 'settled' }))]],
          receipt: { status: 'settled', rail: 'x402_base_usdc' },
        }),
        htmlFallback: () => null,
      };
      const multiReg = new PaymentRegistry().register(adapter).register(x402StubAdapter);
      const multiChallenge = await multiReg.handlePaymentGate(unauthReq, target, async () => new Response('ok'));
      assert.equal(multiChallenge.response.status, 402);
      assert.ok(multiChallenge.response.headers.get('www-authenticate')?.includes('Payment '));
      assert.ok(multiChallenge.response.headers.get('payment-required'), 'x402 adapter must emit PAYMENT-REQUIRED alongside MPP');

      const x402Paid = await multiReg.handlePaymentGate(
        new Request('https://api.heatshot.ai/v1/simulate/visit', {
          method: 'POST',
          headers: { 'payment-signature': 'sig_x402_test' },
          body: bodyText,
        }),
        target,
        async () => new Response('x402-ok'),
      );
      assert.equal(x402Paid.executed, true);
      assert.equal(x402Paid.response.status, 200);
      assert.ok(x402Paid.response.headers.get('payment-response'));
    }

    // 9. Zero deprecated @stripe/* packages in mcp/package.json or mcp/src/
    {
      const forbidden = ['@stripe/agent-toolkit', '@stripe/mcp', '@stripe/ai-sdk', '@stripe/token-meter'];
      const pkgText = fs.readFileSync(path.join(MCP_DIR, 'package.json'), 'utf8');
      for (const pkg of forbidden) {
        assert.ok(!pkgText.includes(pkg), `mcp/package.json must never reference deprecated ${pkg}`);
      }
      const walkTs = (dir) => {
        const files = [];
        for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
          const full = path.join(dir, ent.name);
          if (ent.isDirectory()) files.push(...walkTs(full));
          else if (ent.name.endsWith('.ts')) files.push(full);
        }
        return files;
      };
      for (const file of walkTs(path.join(MCP_DIR, 'src'))) {
        const src = fs.readFileSync(file, 'utf8');
        for (const pkg of forbidden) {
          assert.ok(
            !new RegExp(`from\\s+['"]${pkg}|import\\s*\\(\\s*['"]${pkg}|require\\s*\\(\\s*['"]${pkg}`).test(src),
            `${file} must never import deprecated ${pkg}`,
          );
        }
      }
    }
  } finally {
    await stripeServer.close();
  }
}

export async function runHmacReplayAndIdempotency() {
  const nowMs = 1_797_500_000_000;
  const body1 = JSON.stringify({ url: 'https://example.com', viewports: ['desktop'] });
  const body25 = JSON.stringify({ items: Array.from({ length: 25 }, (_, i) => ({ url: `https://example.com/${i}` })) });
  const target = {
    method: 'POST',
    toolOrRoute: 'POST /v1/analyze',
    bodyText: body1,
    amountCents: 100,
  };

  let stripeCalls = 0;
  const makeStubBackend = (overrides = {}) => ({
    async chargeSpt(input) {
      stripeCalls++;
      return {
        id: overrides.id ?? `pi_hs_${stripeCalls}`,
        status: overrides.status ?? 'succeeded',
        amount: overrides.amount ?? input.amountCents,
        amount_received: overrides.amount_received ?? input.amountCents,
        currency: overrides.currency ?? input.currency,
        metadata: overrides.metadata ?? {
          heatshot: '1',
          heatshot_rail: 'mpp',
          heatshot_mpp_rail: 'spt',
          heatshot_challenge_id: input.challengeId,
        },
      };
    },
    async retrievePaymentIntent(piId) {
      stripeCalls++;
      return {
        id: piId,
        status: overrides.status ?? 'succeeded',
        amount: overrides.amount ?? 100,
        amount_received: overrides.amount_received ?? 100,
        currency: overrides.currency ?? 'usd',
        metadata: overrides.metadata ?? {
          heatshot: '1',
          heatshot_rail: 'mpp',
          heatshot_mpp_rail: 'spt',
          heatshot_challenge_id: overrides.challengeId ?? '',
        },
      };
    },
    async verifyStablecoinSettlement(input) {
      stripeCalls++;
      return {
        id: overrides.id ?? `pi_stable_${stripeCalls}`,
        status: overrides.status ?? 'succeeded',
        amount: overrides.amount ?? input.amountCents,
        amount_received: overrides.amount_received ?? input.amountCents,
        currency: overrides.currency ?? input.currency,
        metadata: overrides.metadata ?? {
          heatshot: '1',
          heatshot_rail: 'mpp',
          heatshot_mpp_rail: input.rail,
          heatshot_challenge_id: input.challengeId,
          heatshot_tx_hash: input.txHash,
        },
      };
    },
  });

  // 1. Secret rotation: challenge issued under SECRET_A verifies under (primary=SECRET_B, prev=SECRET_A), fails once SECRET_A is retired
  {
    const issuer = new StripeMppAdapter({
      env: { HEATSHOT_MPP_ENABLED: '1', HEATSHOT_MPP_HMAC_SECRET: SECRET_A },
      realm: 'api.heatshot.ai',
      sandboxDefaults: true,
      stripeBackend: makeStubBackend(),
    });
    const req = new Request('https://api.heatshot.ai/v1/analyze', { method: 'POST', body: body1 });
    const issued = issuer.issueChallenge({ request: req, target, nowMs });
    const sptChallenge = parseWwwAuthenticateChallenges(issued.headers.map(([, v]) => v).join(', ')).find(
      (c) => c.method === 'stripe',
    );
    const credHeader = buildCredentialFromChallenge(sptChallenge, { spt: 'spt_test_rotation_1' });
    const credReq = new Request('https://api.heatshot.ai/v1/analyze', {
      method: 'POST',
      headers: { authorization: credHeader },
      body: body1,
    });

    const rotatedVerifier = new StripeMppAdapter({
      env: {
        HEATSHOT_MPP_ENABLED: '1',
        HEATSHOT_MPP_HMAC_SECRET: SECRET_B,
        HEATSHOT_MPP_HMAC_SECRET_PREV: SECRET_A,
      },
      realm: 'api.heatshot.ai',
      sandboxDefaults: true,
      stripeBackend: makeStubBackend(),
    });
    const okRotated = await rotatedVerifier.verifyCredential({ request: credReq, target, nowMs: nowMs + 10_000 });
    assert.equal(okRotated.ok, true, 'challenge signed by previous secret must verify during rotation grace window');
    assert.equal(okRotated.credential.usedPreviousSecret, true);

    const retiredVerifier = new StripeMppAdapter({
      env: { HEATSHOT_MPP_ENABLED: '1', HEATSHOT_MPP_HMAC_SECRET: SECRET_B },
      realm: 'api.heatshot.ai',
      sandboxDefaults: true,
      stripeBackend: makeStubBackend(),
    });
    const failedRetired = await retiredVerifier.verifyCredential({ request: credReq, target, nowMs: nowMs + 10_000 });
    assert.equal(failedRetired.ok, false);
    assert.equal(failedRetired.code, 'invalid_challenge_signature');
  }

  // 2. Tampering, expiry, cross-body / cross-route request_hash replay, and SPT <$0.50 rejection
  {
    const adapter = new StripeMppAdapter({
      env: { HEATSHOT_MPP_ENABLED: '1', HEATSHOT_MPP_HMAC_SECRET: SECRET_A },
      realm: 'api.heatshot.ai',
      challengeTtlSeconds: 60,
      sandboxDefaults: true,
      stripeBackend: makeStubBackend(),
    });
    const req = new Request('https://api.heatshot.ai/v1/analyze', { method: 'POST', body: body1 });
    const issued = adapter.issueChallenge({ request: req, target, nowMs });
    const spt = parseWwwAuthenticateChallenges(issued.headers.map(([, v]) => v).join(', ')).find(
      (c) => c.method === 'stripe',
    );

    const opaqueObj = JSON.parse(base64UrlDecode(spt.opaque));
    const tamperedOpaque = base64UrlEncode(canonicalJson({ ...opaqueObj, amount_cents: 1 }));
    const tamperedHeader = buildCredentialFromChallenge({ ...spt, opaque: tamperedOpaque }, { spt: 'spt_test_1' });
    const tamperedRes = await adapter.verifyCredential({
      request: new Request('https://api.heatshot.ai/v1/analyze', {
        method: 'POST',
        headers: { authorization: tamperedHeader },
        body: body1,
      }),
      target,
      nowMs: nowMs + 5_000,
    });
    assert.equal(tamperedRes.ok, false);
    assert.equal(tamperedRes.code, 'invalid_challenge_signature');

    const validHeader = buildCredentialFromChallenge(spt, { spt: 'spt_test_1' });
    const expiredRes = await adapter.verifyCredential({
      request: new Request('https://api.heatshot.ai/v1/analyze', {
        method: 'POST',
        headers: { authorization: validHeader },
        body: body1,
      }),
      target,
      nowMs: nowMs + 120_000,
    });
    assert.equal(expiredRes.ok, false);
    assert.equal(expiredRes.code, 'challenge_expired');

    const crossBodyRes = await adapter.verifyCredential({
      request: new Request('https://api.heatshot.ai/v1/analyze', {
        method: 'POST',
        headers: { authorization: validHeader },
        body: body25,
      }),
      target: { ...target, bodyText: body25 },
      nowMs: nowMs + 5_000,
    });
    assert.equal(crossBodyRes.ok, false);
    assert.equal(crossBodyRes.code, 'request_hash_mismatch');

    const crossRouteRes = await adapter.verifyCredential({
      request: new Request('https://api.heatshot.ai/v1/batch', {
        method: 'POST',
        headers: { authorization: validHeader },
        body: body1,
      }),
      target: { ...target, toolOrRoute: 'POST /v1/batch' },
      nowMs: nowMs + 5_000,
    });
    assert.equal(crossRouteRes.ok, false);
    assert.equal(crossRouteRes.code, 'route_mismatch');

    // Signed SPT credential below $0.50 (49 cents) is strictly rejected
    const expSec = Math.floor(nowMs / 1000) + 60;
    const expiresIso = new Date(expSec * 1000).toISOString();
    const lowReqB64 = base64UrlEncode(canonicalJson({ amount: '49', currency: 'usd', methodDetails: { networkId: 'p', paymentMethodTypes: ['card'] } }));
    const lowOpaque = base64UrlEncode(
      canonicalJson({
        v: 1,
        _mpp_nonce: 'deadbeef000011112222333344445555',
        rail: 'spt',
        amount_cents: 49,
        currency: 'usd',
        tool_or_route: target.toolOrRoute,
        request_hash: computeRequestHash(target.method, target.toolOrRoute, body1),
      }),
    );
    const lowDigest = computeRfc9530Digest(body1);
    const lowId = computeChallengeId(SECRET_A, {
      realm: 'api.heatshot.ai',
      method: 'stripe',
      intent: 'charge',
      requestB64: lowReqB64,
      expires: expiresIso,
      digest: lowDigest,
      opaque: lowOpaque,
    });
    const lowHeader = serializeCredentialHeader({
      challenge: {
        id: lowId,
        realm: 'api.heatshot.ai',
        method: 'stripe',
        intent: 'charge',
        request: lowReqB64,
        digest: lowDigest,
        expires: expiresIso,
        opaque: lowOpaque,
      },
      payload: { spt: 'spt_test_low' },
    });
    const lowRes = await adapter.verifyCredential({
      request: new Request('https://api.heatshot.ai/v1/analyze', {
        method: 'POST',
        headers: { authorization: lowHeader },
        body: body1,
      }),
      target: { ...target, amountCents: 49 },
      nowMs: nowMs + 5_000,
    });
    assert.equal(lowRes.ok, false);
    assert.equal(lowRes.code, 'spt_below_minimum');
  }

  // 3. Item #1 [CRITICAL]: Fail-closed Stripe PI metadata binding & non-Heatshot isolation
  {
    const baseReq = new Request('https://api.heatshot.ai/v1/analyze', { method: 'POST', body: body1 });

    // 3a. Non-Heatshot Stripe object -> 403 non_heatshot_stripe_object
    const nonHeatshotAdapter = new StripeMppAdapter({
      env: { HEATSHOT_MPP_ENABLED: '1', HEATSHOT_MPP_HMAC_SECRET: SECRET_A },
      realm: 'api.heatshot.ai',
      sandboxDefaults: true,
      stripeBackend: makeStubBackend({ id: 'pi_otherapp_999', metadata: { app: 'otherapp' } }),
    });
    const reg = new PaymentRegistry().register(nonHeatshotAdapter);
    const spt = parseWwwAuthenticateChallenges(
      nonHeatshotAdapter.issueChallenge({ request: baseReq, target, nowMs }).headers.map(([, v]) => v).join(', '),
    ).find((c) => c.method === 'stripe');
    let executed = 0;
    const out = await reg.handlePaymentGate(
      new Request('https://api.heatshot.ai/v1/analyze', {
        method: 'POST',
        headers: { authorization: buildCredentialFromChallenge(spt, { payment_intent_id: 'pi_otherapp_999' }) },
        body: body1,
      }),
      target,
      async () => { executed++; return new Response('nope'); },
      { nowMs: nowMs + 5_000 },
    );
    assert.equal(executed, 0);
    assert.equal(out.response.status, 403);
    assert.equal((await out.response.json()).error.code, 'non_heatshot_stripe_object');

    // 3b. Missing/empty heatshot_challenge_id MUST fail closed (prevent unlimited replay of one PI!)
    const missingCidAdapter = new StripeMppAdapter({
      env: { HEATSHOT_MPP_ENABLED: '1', HEATSHOT_MPP_HMAC_SECRET: SECRET_A },
      realm: 'api.heatshot.ai',
      sandboxDefaults: true,
      stripeBackend: makeStubBackend({
        id: 'pi_missing_cid',
        metadata: { heatshot: '1', heatshot_rail: 'mpp', heatshot_mpp_rail: 'spt' }, // missing heatshot_challenge_id!
      }),
    });
    const regMissing = new PaymentRegistry().register(missingCidAdapter);
    const chMissing = parseWwwAuthenticateChallenges(
      missingCidAdapter.issueChallenge({ request: baseReq, target, nowMs }).headers.map(([, v]) => v).join(', '),
    ).find((c) => c.method === 'stripe');
    const outMissing = await regMissing.handlePaymentGate(
      new Request('https://api.heatshot.ai/v1/analyze', {
        method: 'POST',
        headers: { authorization: buildCredentialFromChallenge(chMissing, { payment_intent_id: 'pi_missing_cid' }) },
        body: body1,
      }),
      target,
      async () => { executed++; return new Response('nope'); },
      { nowMs: nowMs + 5_000 },
    );
    assert.equal(executed, 0);
    assert.equal(outMissing.response.status, 402);
    assert.equal((await outMissing.response.json()).error.code, 'challenge_mismatch');

    // 3c. Cross-rail replay: paid SPT PaymentIntent presented against Tempo challenge with attacker-invented tx_hash -> REJECTED!
    const crossRailAdapter = new StripeMppAdapter({
      env: { HEATSHOT_MPP_ENABLED: '1', HEATSHOT_MPP_HMAC_SECRET: SECRET_A },
      realm: 'api.heatshot.ai',
      sandboxDefaults: true,
      stripeBackend: {
        async chargeSpt() { throw new Error('unused'); },
        async retrievePaymentIntent() { throw new Error('unused'); },
        async verifyStablecoinSettlement(input) {
          // Simulates attacker reusing a paid SPT PaymentIntent that has heatshot_mpp_rail="spt" and no heatshot_tx_hash
          return {
            id: input.paymentIntentId ?? 'pi_paid_spt_1',
            status: 'succeeded',
            amount: input.amountCents,
            amount_received: input.amountCents,
            currency: 'usd',
            metadata: {
              heatshot: '1',
              heatshot_rail: 'mpp',
              heatshot_mpp_rail: 'spt',
              heatshot_challenge_id: input.challengeId,
            },
          };
        },
      },
    });
    const regCross = new PaymentRegistry().register(crossRailAdapter);
    const chTempo = parseWwwAuthenticateChallenges(
      crossRailAdapter.issueChallenge({ request: baseReq, target, nowMs }).headers.map(([, v]) => v).join(', '),
    ).find((c) => c.method === 'tempo');
    const outCross = await regCross.handlePaymentGate(
      new Request('https://api.heatshot.ai/v1/analyze', {
        method: 'POST',
        headers: {
          authorization: buildCredentialFromChallenge(chTempo, {
            type: 'hash',
            hash: '0x1010101010101010101010101010101010101010101010101010101010101010',
            payment_intent_id: 'pi_paid_spt_1',
          }),
        },
        body: body1,
      }),
      target,
      async () => { executed++; return new Response('nope'); },
      { nowMs: nowMs + 5_000 },
    );
    assert.equal(executed, 0);
    assert.equal(outCross.response.status, 402);
    assert.equal((await outCross.response.json()).error.code, 'rail_mismatch');
  }

  // 4. Item #2 [CRITICAL]: Dual-key replay store — victim-PI poisoning, idempotent stablecoin retry, & concurrent tx_hash race
  {
    stripeCalls = 0;
    const store = new InMemoryMppSettlementStore();
    const slowBackend = {
      async chargeSpt(input) {
        stripeCalls++;
        return {
          id: 'pi_victim_real_spt',
          status: 'succeeded',
          amount: input.amountCents,
          amount_received: input.amountCents,
          currency: 'usd',
          metadata: {
            heatshot: '1',
            heatshot_rail: 'mpp',
            heatshot_mpp_rail: 'spt',
            heatshot_challenge_id: input.challengeId,
          },
        };
      },
      async retrievePaymentIntent(piId) {
        stripeCalls++;
        return {
          id: piId,
          status: 'succeeded',
          amount: 100,
          amount_received: 100,
          currency: 'usd',
          metadata: { heatshot: '1', heatshot_rail: 'mpp', heatshot_mpp_rail: 'spt', heatshot_challenge_id: '' },
        };
      },
      async verifyStablecoinSettlement(input) {
        stripeCalls++;
        await new Promise((r) => setTimeout(r, 20));
        return {
          id: input.paymentIntentId ?? `pi_tempo_${stripeCalls}`,
          status: 'succeeded',
          amount: input.amountCents,
          amount_received: input.amountCents,
          currency: input.currency,
          metadata: {
            heatshot: '1',
            heatshot_rail: 'mpp',
            heatshot_mpp_rail: input.rail,
            heatshot_challenge_id: input.challengeId,
            heatshot_tx_hash: input.txHash,
          },
        };
      },
    };

    const adapter = new StripeMppAdapter({
      env: { HEATSHOT_MPP_ENABLED: '1', HEATSHOT_MPP_HMAC_SECRET: SECRET_A },
      realm: 'api.heatshot.ai',
      sandboxDefaults: true,
      replayMode: 'idempotent',
      store,
      stripeBackend: slowBackend,
    });
    const reg = new PaymentRegistry().register(adapter);
    const baseReq = new Request('https://api.heatshot.ai/v1/analyze', { method: 'POST', body: body1 });

    // 4a. Concurrent tx_hash race with DISTINCT payment_intent_ids -> MUST collide on tx_hash in claim(), only 1 Stripe call!
    const chA = parseWwwAuthenticateChallenges(
      adapter.issueChallenge({ request: baseReq, target, nowMs }).headers.map(([, v]) => v).join(', '),
    ).find((c) => c.method === 'tempo');
    const chB = parseWwwAuthenticateChallenges(
      adapter.issueChallenge({ request: baseReq, target, nowMs: nowMs + 100 }).headers.map(([, v]) => v).join(', '),
    ).find((c) => c.method === 'tempo');
    const sharedTx = '0x2222222222222222222222222222222222222222222222222222222222222201';
    let execCount = 0;
    const [rA, rB] = await Promise.all([
      reg.handlePaymentGate(
        new Request('https://api.heatshot.ai/v1/analyze', {
          method: 'POST',
          headers: {
            authorization: buildCredentialFromChallenge(chA, {
              type: 'hash',
              hash: sharedTx,
              payment_intent_id: 'pi_distinct_1',
            }),
          },
          body: body1,
        }),
        target,
        async () => { execCount++; return new Response('ok'); },
        { nowMs: nowMs + 1_000 },
      ),
      reg.handlePaymentGate(
        new Request('https://api.heatshot.ai/v1/analyze', {
          method: 'POST',
          headers: {
            authorization: buildCredentialFromChallenge(chB, {
              type: 'hash',
              hash: sharedTx,
              payment_intent_id: 'pi_distinct_2',
            }),
          },
          body: body1,
        }),
        target,
        async () => { execCount++; return new Response('ok'); },
        { nowMs: nowMs + 1_000 },
      ),
    ]);
    assert.equal(execCount, 1, 'concurrent same-tx_hash race with distinct payment_intent_ids must execute exactly once');
    assert.equal(stripeCalls, 1, 'concurrent same-tx_hash race must call Stripe exactly once');
    assert.equal([rA.executed, rB.executed].filter(Boolean).length, 1);

    // 4b. Idempotent retry of the winning stablecoin challenge (with BOTH tx_hash and payment_intent_id) MUST return 200 idempotent!
    const winnerChallenge = rA.executed ? chA : chB;
    const winnerPi = rA.executed ? 'pi_distinct_1' : 'pi_distinct_2';
    const retryStable = await reg.handlePaymentGate(
      new Request('https://api.heatshot.ai/v1/analyze', {
        method: 'POST',
        headers: {
          authorization: buildCredentialFromChallenge(winnerChallenge, {
            type: 'hash',
            hash: sharedTx,
            payment_intent_id: winnerPi,
          }),
        },
        body: body1,
      }),
      target,
      async () => { execCount++; return new Response('should-not-run'); },
      { nowMs: nowMs + 2_000 },
    );
    assert.equal(retryStable.executed, false);
    assert.equal(retryStable.response.status, 200, 'idempotent retry with payment_intent_id + tx_hash must succeed (not 402)');
    assert.equal(retryStable.response.headers.get('x-heatshot-mpp-idempotent'), 'true');
    assert.equal(execCount, 1);

    // 4c. Victim-PI poisoning prevention: after commit() above released auxiliary ref `winnerPi`,
    //     a separate legitimate SPT challenge resolving to `winnerPi` is NOT permanently deadlocked as `in_flight`!
    const chSpt = parseWwwAuthenticateChallenges(
      adapter.issueChallenge({ request: baseReq, target, nowMs: nowMs + 3_000 }).headers.map(([, v]) => v).join(', '),
    ).find((c) => c.method === 'stripe');
    const sptAfter = await reg.handlePaymentGate(
      new Request('https://api.heatshot.ai/v1/analyze', {
        method: 'POST',
        headers: {
          authorization: buildCredentialFromChallenge(chSpt, { spt: 'spt_legit_after_aux_release' }),
        },
        body: body1,
      }),
      target,
      async () => { execCount++; return new Response('ok'); },
      { nowMs: nowMs + 4_000 },
    );
    assert.equal(sptAfter.executed, true);
    assert.equal(sptAfter.response.status, 200);
    assert.equal(execCount, 2);
  }

  // 5. Strict default replay rejection (both challenge_id and cross-challenge payment_ref)
  {
    stripeCalls = 0;
    const store = new InMemoryMppSettlementStore();
    const adapter = new StripeMppAdapter({
      env: { HEATSHOT_MPP_ENABLED: '1', HEATSHOT_MPP_HMAC_SECRET: SECRET_A },
      realm: 'api.heatshot.ai',
      sandboxDefaults: true,
      store,
      stripeBackend: makeStubBackend({ id: 'pi_hs_tempo_strict' }),
    });
    const reg = new PaymentRegistry().register(adapter);
    const baseReq = new Request('https://api.heatshot.ai/v1/analyze', { method: 'POST', body: body1 });
    const ch1 = parseWwwAuthenticateChallenges(
      adapter.issueChallenge({ request: baseReq, target, nowMs }).headers.map(([, v]) => v).join(', '),
    ).find((c) => c.method === 'tempo');
    const txHash = '0xabc123def4567890abc123def4567890abc123def4567890abc123def4567890';
    const cred1 = buildCredentialFromChallenge(ch1, { type: 'hash', hash: txHash });

    let execCount = 0;
    const run1 = await reg.handlePaymentGate(
      new Request('https://api.heatshot.ai/v1/analyze', { method: 'POST', headers: { authorization: cred1 }, body: body1 }),
      target,
      async () => { execCount++; return new Response('ok'); },
      { nowMs: nowMs + 1_000 },
    );
    assert.equal(run1.executed, true);
    assert.equal(execCount, 1);

    // Same challenge_id -> 402 challenge_replayed
    const run2 = await reg.handlePaymentGate(
      new Request('https://api.heatshot.ai/v1/analyze', { method: 'POST', headers: { authorization: cred1 }, body: body1 }),
      target,
      async () => { execCount++; return new Response('dup'); },
      { nowMs: nowMs + 2_000 },
    );
    assert.equal(run2.executed, false);
    assert.equal(run2.response.status, 402);
    assert.equal((await run2.response.json()).error.code, 'challenge_replayed');
    assert.equal(execCount, 1);

    // Fresh challenge #2 reusing SAME txHash -> 402 payment_ref_replayed
    const ch2 = parseWwwAuthenticateChallenges(
      adapter.issueChallenge({ request: baseReq, target, nowMs: nowMs + 3_000 }).headers.map(([, v]) => v).join(', '),
    ).find((c) => c.method === 'tempo');
    const run3 = await reg.handlePaymentGate(
      new Request('https://api.heatshot.ai/v1/analyze', {
        method: 'POST',
        headers: { authorization: buildCredentialFromChallenge(ch2, { type: 'hash', hash: txHash }) },
        body: body1,
      }),
      target,
      async () => { execCount++; return new Response('tx-replay'); },
      { nowMs: nowMs + 4_000 },
    );
    assert.equal(run3.executed, false);
    assert.equal(run3.response.status, 402);
    assert.equal((await run3.response.json()).error.code, 'payment_ref_replayed');
    assert.equal(execCount, 1);
  }

  // 6. Item #3 [HIGH]: HI-148 secret hygiene — single-underscore & base64 tokens fully scrubbed
  {
    const raw =
      'Failed spt_1Q2w3e4r5t6y whsec_1234567890abcdef hsk_userkey999 sk_test_123456 ' +
      'Bearer eyJhbGciOiJFUzI1NiJ9.a+b/c== Payment eyJjaGFsbGVuZ2UiOiJh+b/c==}';
    const scrubbed = sanitizePublicMessage(raw);
    for (const leaked of ['spt_1Q2w', 'whsec_1234', 'hsk_userkey', 'sk_test_1234', 'eyJhbGci', 'eyJjaGFs']) {
      assert.ok(!scrubbed.includes(leaked), `sanitizePublicMessage leaked ${leaked}: ${scrubbed}`);
    }

    const leakyBackend = {
      async chargeSpt() {
        throw new Error('Stripe rejected spt_1Q2w3e4r5t whsec_9876543210 hsk_secret123 Bearer tok+a/b==');
      },
      async retrievePaymentIntent() { throw new Error('unexpected'); },
      async verifyStablecoinSettlement() { throw new Error('unexpected'); },
    };
    const adapter = new StripeMppAdapter({
      env: { HEATSHOT_MPP_ENABLED: '1', HEATSHOT_MPP_HMAC_SECRET: SECRET_A },
      realm: 'api.heatshot.ai',
      sandboxDefaults: true,
      stripeBackend: leakyBackend,
    });
    const reg = new PaymentRegistry().register(adapter);
    const baseReq = new Request('https://api.heatshot.ai/v1/analyze', { method: 'POST', body: body1 });
    const ch = parseWwwAuthenticateChallenges(
      adapter.issueChallenge({ request: baseReq, target, nowMs }).headers.map(([, v]) => v).join(', '),
    ).find((c) => c.method === 'stripe');
    const out = await reg.handlePaymentGate(
      new Request('https://api.heatshot.ai/v1/analyze', {
        method: 'POST',
        headers: { authorization: buildCredentialFromChallenge(ch, { spt: 'spt_1Q2w3e4r5t' }) },
        body: body1,
      }),
      target,
      async () => new Response('ok'),
      { nowMs: nowMs + 1_000 },
    );
    assert.equal(out.response.status, 402);
    const errText = await out.response.text();
    for (const leaked of ['spt_1Q2w', 'whsec_9876', 'hsk_secret', 'tok+a/b']) {
      assert.ok(!errText.includes(leaked), `HTTP error body leaked ${leaked}`);
    }
  }
}

const CASES = [
  { name: 'mpp_challenges_and_fallback', fn: runMppChallengesAndFallback },
  { name: 'hmac_replay_and_idempotency', fn: runHmacReplayAndIdempotency },
];

async function main() {
  const args = process.argv.slice(2);
  let pattern = null;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '-t' || args[i] === '--test-name-pattern') {
      pattern = args[i + 1] ?? '';
      i++;
    } else if (args[i].startsWith('-t=')) {
      pattern = args[i].slice(3);
    }
  }
  const re = pattern ? new RegExp(pattern) : null;
  const selected = re ? CASES.filter((c) => re.test(c.name)) : CASES;
  if (selected.length === 0) {
    console.error(`test-mpp-402: no cases matched pattern ${JSON.stringify(pattern)}`);
    process.exit(1);
  }
  for (const c of selected) {
    await c.fn();
    console.log(`PASS ${c.name}`);
  }
  console.log(`test-mpp-402: ${selected.length}/${selected.length} passed`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
