// Stripe MPP (monetize-mcp) HTTP 402 test suite wired into `npm --prefix mcp test` (E-033 S-231).
import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';
import {
  runMppChallengesAndFallback,
  runHmacReplayAndIdempotency,
} from '../scripts/test-mpp-402.mjs';
import { createHeatshotMcpRouter } from '../dist/server.js';
import {
  base64UrlDecode,
  resolveHeatshotMcpMppTarget,
  serializeCredentialHeader,
} from '../dist/payments/index.js';
import { fakeApi } from './helpers.mjs';

test('mpp_challenges_and_fallback', async () => {
  await runMppChallengesAndFallback();
});

test('hmac_replay_and_idempotency', async () => {
  await runHmacReplayAndIdempotency();
});

test('createHeatshotMcpRouter with options.mpp stays 100% inert when HEATSHOT_MPP_ENABLED is off (Item #5)', async (t) => {
  const api = await fakeApi(t);
  const secret = 'hs_mpp_router_inert_test_secret_0123456789abcdef';

  const router = createHeatshotMcpRouter({
    apiUrl: api.url,
    env: { HEATSHOT_MPP_ENABLED: '0', HEATSHOT_MPP_HMAC_SECRET: secret },
    mpp: {
      adapterOptions: { realm: 'api.heatshot.ai', sandboxDefaults: true },
      resolveTarget: (req, bodyText) =>
        req.method === 'POST'
          ? { method: 'POST', toolOrRoute: 'mcp:analyze_url', bodyText, amountCents: 50 }
          : null,
    },
  });

  // Unauthenticated normal POST with NO Payment header MUST fall through to standard OAuth 401 (NOT 403 mpp_disabled!)
  const unauth = await router.fetch(
    new Request('https://api.heatshot.ai/mcp', {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    }),
  );
  assert.equal(unauth.status, 401, 'disabled MPP router hook must stay inert and fall through to standard OAuth 401');

  // Explicit Authorization: Payment while disabled MUST fail closed with 403 mpp_disabled
  const explicitPayment = await router.fetch(
    new Request('https://api.heatshot.ai/mcp', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Payment dGhpcyBpcyBnYXJiYWdl' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'analyze_url', arguments: {} } }),
    }),
  );
  assert.equal(explicitPayment.status, 403);
  assert.equal((await explicitPayment.json()).error.code, 'mpp_disabled');
});

test('two independent MCP routers share durable settlement & execute paid tool with 200 + Payment-Receipt (Item #7)', async (t) => {
  const internalSecret = 'hs_internal_secret_multi_router_0123456789abcdef';
  const hmacSecret = 'hs_mpp_hmac_secret_multi_router_0123456789abcdef';
  const settledChallenges = new Set();
  const settledRefs = new Set();
  let analyzeCalls = 0;

  // Minimal stateful API double implementing /v1/internal/mpp/settle, /v1/whoami, and /v1/credits
  const apiServer = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const raw = Buffer.concat(chunks).toString('utf8');
    if (req.url === '/v1/internal/mpp/settle' && req.method === 'POST') {
      assert.ok(req.headers['x-heatshot-mpp-ts'] && req.headers['x-heatshot-mpp-sig'], 'internal settle must be HMAC signed');
      const body = JSON.parse(raw);
      if (settledRefs.has(body.payment_ref) && !settledChallenges.has(body.challenge_id)) {
        res.writeHead(402, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { code: 'payment_ref_replayed', message: 'replayed ref' } }));
        return;
      }
      if (settledChallenges.has(body.challenge_id)) {
        res.writeHead(402, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { code: 'challenge_replayed', message: 'replayed challenge' } }));
        return;
      }
      settledChallenges.add(body.challenge_id);
      settledRefs.add(body.payment_ref);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          ok: true,
          challenge_id: body.challenge_id,
          payment_ref: body.payment_ref,
          newly_recorded: true,
          idempotent_replay: false,
          receipt: body.receipt,
          exec_headers: {
            'x-heatshot-mpp-exec': `tok_${body.challenge_id}`,
            'x-heatshot-mpp-exec-sig': 'sig_ok',
          },
        }),
      );
      return;
    }
    if (req.url === '/v1/whoami') {
      if (req.headers['x-heatshot-mpp-exec'] && req.headers['x-heatshot-mpp-exec-sig'] === 'sig_ok') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, kind: 'mpp', metered: false }));
        return;
      }
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { code: 'unauthorized' } }));
      return;
    }
    if (req.url === '/v1/credits') {
      assert.ok(req.headers['x-heatshot-mpp-exec'], 'paid tool call must forward signed MPP exec header');
      analyzeCalls++;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ text: 'Paid via Stripe MPP.', metered: false }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((r) => apiServer.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => apiServer.close(r)));
  const apiUrl = `http://127.0.0.1:${apiServer.address().port}`;

  const stubStripe = {
    async chargeSpt(input) {
      return {
        id: 'pi_router_e2e_1',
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
    async retrievePaymentIntent() { throw new Error('unused'); },
    async verifyStablecoinSettlement() { throw new Error('unused'); },
  };

  const makeRouter = () =>
    createHeatshotMcpRouter({
      apiUrl,
      env: {
        HEATSHOT_MPP_ENABLED: '1',
        HEATSHOT_MPP_HMAC_SECRET: hmacSecret,
        VISION_INTERNAL_SECRET: internalSecret,
      },
      mpp: {
        adapterOptions: { realm: 'api.heatshot.ai', sandboxDefaults: true, stripeBackend: stubStripe },
        resolveTarget: (req, bodyText) =>
          req.method === 'POST'
            ? { method: 'POST', toolOrRoute: 'mcp:get_credits', bodyText, amountCents: 50 }
            : null,
      },
    });

  const router1 = makeRouter();
  const router2 = makeRouter(); // Completely independent router instance!

  const rpcBody = JSON.stringify({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name: 'get_credits', arguments: {} },
  });

  // 1. Unauthenticated call on Router #1 -> 402 WWW-Authenticate: Payment
  const chRes = await router1.fetch(
    new Request('https://api.heatshot.ai/mcp', {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: rpcBody,
    }),
  );
  assert.equal(chRes.status, 402);
  const www = chRes.headers.get('www-authenticate') ?? '';
  const m = /Payment\s+([^]*?)(?=,\s*Payment\s+|$)/.exec(www);
  assert.ok(m);
  const params = {};
  for (const pm of m[1].matchAll(/([a-zA-Z0-9_-]+)="((?:\\.|[^"\\])*)"/g)) {
    params[pm[1].toLowerCase()] = pm[2];
  }
  const credHeader = serializeCredentialHeader({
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
    payload: { spt: 'spt_e2e_router_test_1' },
  });

  // 2. Paid call on Router #1 -> 200 real MCP tool result WITH Payment-Receipt (NOT 401!)
  const paidRes = await router1.fetch(
    new Request('https://api.heatshot.ai/mcp', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'mcp-protocol-version': '2025-11-25',
        authorization: credHeader,
      },
      body: rpcBody,
    }),
  );
  assert.equal(paidRes.status, 200, 'paid MCP call must return 200 (not 401)');
  assert.ok(paidRes.headers.get('payment-receipt'), '200 paid MCP call must include Payment-Receipt');
  const paidJson = await paidRes.json();
  assert.ok(JSON.stringify(paidJson).includes('Paid via Stripe MPP.'), 'tool response must contain real backend answer');
  assert.equal(analyzeCalls, 1);

  // 3. Replaying the EXACT same credential on Router #2 (fresh process/instance) -> 402 challenge_replayed, ZERO 2nd call!
  const replayRes = await router2.fetch(
    new Request('https://api.heatshot.ai/mcp', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'mcp-protocol-version': '2025-11-25',
        authorization: credHeader,
      },
      body: rpcBody,
    }),
  );
  assert.equal(replayRes.status, 402, 'replaying credential on a second independent router must be rejected via shared store');
  assert.equal((await replayRes.json()).error.code, 'challenge_replayed');
  assert.equal(analyzeCalls, 1, 'replayed credential on Router #2 must NEVER execute tool a second time');
});

test('Round 2 Item #3: inbound client x-heatshot-mpp-exec* headers are stripped and NEVER forwarded', async (t) => {
  const observedHeaders = [];
  const apiServer = http.createServer((req, res) => {
    observedHeaders.push({ url: req.url, exec: req.headers['x-heatshot-mpp-exec'], sig: req.headers['x-heatshot-mpp-exec-sig'] });
    if (req.url === '/v1/whoami') {
      if (req.headers.authorization === 'Bearer hsk_legit_token') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, kind: 'api_key', metered: true }));
        return;
      }
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { code: 'unauthorized' } }));
      return;
    }
    if (req.url === '/v1/credits') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ text: 'ok', credits: 10 }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((r) => apiServer.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => apiServer.close(r)));
  const apiUrl = `http://127.0.0.1:${apiServer.address().port}`;

  const router = createHeatshotMcpRouter({
    apiUrl,
    env: { HEATSHOT_MPP_ENABLED: '1', HEATSHOT_MPP_HMAC_SECRET: 'hs_mpp_strip_test_secret_0123456789abcdef' },
    mpp: {
      adapterOptions: { realm: 'api.heatshot.ai', sandboxDefaults: true },
      resolveTarget: () => null,
    },
  });

  // 1. Bearer request carrying spoofed x-heatshot-mpp-exec* headers: stripped before /v1/whoami & /v1/credits!
  const bearerRes = await router.fetch(
    new Request('https://api.heatshot.ai/mcp', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'mcp-protocol-version': '2025-11-25',
        authorization: 'Bearer hsk_legit_token',
        'x-heatshot-mpp-exec': 'spoofed_token',
        'x-heatshot-mpp-exec-sig': 'spoofed_sig',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'get_credits', arguments: {} } }),
    }),
  );
  assert.equal(bearerRes.status, 200);

  // 2. Unauthenticated non-MPP request carrying spoofed x-heatshot-mpp-exec* headers -> 401 and stripped!
  const anonRes = await router.fetch(
    new Request('https://api.heatshot.ai/mcp', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json',
        'x-heatshot-mpp-exec': 'spoofed_token',
        'x-heatshot-mpp-exec-sig': 'spoofed_sig',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }),
    }),
  );
  assert.equal(anonRes.status, 401);

  assert.ok(observedHeaders.length >= 3, 'expected calls to /v1/whoami and /v1/credits');
  for (const h of observedHeaders) {
    assert.equal(h.exec, undefined, `smuggled x-heatshot-mpp-exec leaked to ${h.url}`);
    assert.equal(h.sig, undefined, `smuggled x-heatshot-mpp-exec-sig leaked to ${h.url}`);
  }
});

test('Round 2 Item #6: bad_arguments never settles/emits receipt; capture_unavailable isError omits Payment-Receipt & calls refund hook', async (t) => {
  const internalSecret = 'hs_internal_secret_item6_0123456789abcdef';
  const hmacSecret = 'hs_mpp_hmac_secret_item6_0123456789abcdef';
  let stripeCharges = 0;
  let settleWrites = 0;
  const refunded = [];

  const apiServer = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const raw = Buffer.concat(chunks).toString('utf8');
    if (req.url === '/v1/internal/mpp/settle' && req.method === 'POST') {
      settleWrites++;
      const body = JSON.parse(raw);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          ok: true,
          challenge_id: body.challenge_id,
          payment_ref: body.payment_ref,
          newly_recorded: true,
          idempotent_replay: false,
          receipt: body.receipt,
          exec_headers: {
            'x-heatshot-mpp-exec': `tok_${body.challenge_id}`,
            'x-heatshot-mpp-exec-sig': 'sig_ok',
          },
        }),
      );
      return;
    }
    if (req.url === '/v1/whoami') {
      if (req.headers['x-heatshot-mpp-exec'] && req.headers['x-heatshot-mpp-exec-sig'] === 'sig_ok') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, kind: 'mpp', metered: false }));
        return;
      }
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { code: 'unauthorized' } }));
      return;
    }
    if (req.url === '/v1/simulate/visit' && req.method === 'POST') {
      res.writeHead(501, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { code: 'capture_unavailable', message: 'browser capture unavailable' } }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((r) => apiServer.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => apiServer.close(r)));
  const apiUrl = `http://127.0.0.1:${apiServer.address().port}`;

  const stubStripe = {
    async chargeSpt(input) {
      stripeCharges++;
      return {
        id: `pi_item6_${stripeCharges}`,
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
    async retrievePaymentIntent() { throw new Error('unused'); },
    async verifyStablecoinSettlement() { throw new Error('unused'); },
  };

  const router = createHeatshotMcpRouter({
    apiUrl,
    env: {
      HEATSHOT_MPP_ENABLED: '1',
      HEATSHOT_MPP_HMAC_SECRET: hmacSecret,
      VISION_INTERNAL_SECRET: internalSecret,
    },
    mpp: {
      adapterOptions: {
        realm: 'api.heatshot.ai',
        sandboxDefaults: true,
        stripeBackend: stubStripe,
        refundPayment: (ctx) => {
          refunded.push({ challengeId: ctx.settlement.challengeId, paymentRef: ctx.settlement.paymentRef });
        },
      },
      resolveTarget: (req, bodyText) =>
        req.method === 'POST'
          ? { method: 'POST', toolOrRoute: 'mcp:simulate_visit', bodyText, amountCents: 100 }
          : null,
    },
  });

  // Case A: tools/call simulate_visit {} (bad_arguments) -> ZERO Stripe charge, ZERO ledger write, ZERO Payment-Receipt!
  const badBody = JSON.stringify({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name: 'simulate_visit', arguments: {} },
  });
  const badRes = await router.fetch(
    new Request('https://api.heatshot.ai/mcp', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'mcp-protocol-version': '2025-11-25',
        authorization: 'Payment c29tZV9jcmVkZW50aWFs',
      },
      body: badBody,
    }),
  );
  assert.equal(badRes.status, 200);
  assert.equal(badRes.headers.get('payment-receipt'), null, 'bad_arguments must NEVER emit Payment-Receipt');
  const badJson = await badRes.json();
  assert.equal(badJson.result?.isError, true);
  assert.ok(badJson.result?.content?.[0]?.text?.includes('bad_arguments'));
  assert.equal(stripeCharges, 0, 'bad_arguments must NEVER charge Stripe');
  assert.equal(settleWrites, 0, 'bad_arguments must NEVER write settlement ledger row');

  // Case B: valid tools/call simulate_visit {"url":"https://example.com"} -> 501 capture_unavailable ->
  // HTTP 200 JSON-RPC result.isError === true -> MUST omit Payment-Receipt AND invoke refundPayment hook!
  const validBody = JSON.stringify({
    jsonrpc: '2.0',
    id: 2,
    method: 'tools/call',
    params: { name: 'simulate_visit', arguments: { url: 'https://example.com' } },
  });
  const chRes = await router.fetch(
    new Request('https://api.heatshot.ai/mcp', {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: validBody,
    }),
  );
  assert.equal(chRes.status, 402);
  const www = chRes.headers.get('www-authenticate') ?? '';
  const m = /Payment\s+([^]*?)(?=,\s*Payment\s+|$)/.exec(www);
  assert.ok(m);
  const params = {};
  for (const pm of m[1].matchAll(/([a-zA-Z0-9_-]+)="((?:\\.|[^"\\])*)"/g)) {
    params[pm[1].toLowerCase()] = pm[2];
  }
  const credHeader = serializeCredentialHeader({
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
    payload: { spt: 'spt_item6_capture_fail' },
  });

  const failRes = await router.fetch(
    new Request('https://api.heatshot.ai/mcp', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'mcp-protocol-version': '2025-11-25',
        authorization: credHeader,
      },
      body: validBody,
    }),
  );
  assert.equal(failRes.status, 200);
  assert.equal(
    failRes.headers.get('payment-receipt'),
    null,
    'HTTP 200 MCP tool response with result.isError === true MUST NEVER emit Payment-Receipt!',
  );
  const failJson = await failRes.json();
  assert.equal(failJson.result?.isError, true);
  assert.ok(JSON.stringify(failJson).includes('capture_unavailable'));
  assert.equal(refunded.length, 1, 'refundPayment hook must be invoked when settled tool call returns isError=true');
  assert.equal(refunded[0].paymentRef, 'pi_item6_1');
});

test('S-231 live SPT wiring: resolveHeatshotMcpMppTarget gates simulate_visit >=$0.50 and leaves OAuth & <$0.50 tools untouched', async (t) => {
  const api = await fakeApi(t);
  const profileId = 'profile_61Ts1vokLP1UGlrwBA6Ts1voBwSQUrTxBtGt7ZUq8U4m';
  const hmacSecret = 'hs_mpp_spt_live_wiring_secret_0123456789abcdef';
  const liveEnv = {
    HEATSHOT_MPP_ENABLED: '1',
    HEATSHOT_MPP_HMAC_SECRET: hmacSecret,
    HEATSHOT_STRIPE_PROFILE_ID: profileId,
    STRIPE_SECRET_KEY: 'sk_live_test_livemode_flag_only',
  };

  const router = createHeatshotMcpRouter({
    apiUrl: api.url,
    env: liveEnv,
    mpp: {
      resolveTarget: (req, bodyText) => resolveHeatshotMcpMppTarget(req, bodyText, liveEnv),
    },
  });

  // 1. Handshake & discovery methods (initialize, tools/list) ALWAYS stay standard OAuth 401
  for (const method of ['initialize', 'tools/list']) {
    const res = await router.fetch(
      new Request('https://api.heatshot.ai/mcp', {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params: {} }),
      }),
    );
    assert.equal(res.status, 401, `${method} must remain standard OAuth 401`);
  }

  // 2. Tools priced < $0.50 (analyze_image = $0.05) on SPT-only deployment fall back cleanly to 401 (never throw 500)
  const microRes = await router.fetch(
    new Request('https://api.heatshot.ai/mcp', {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'analyze_image', arguments: { image_url: 'https://example.com/a.png' } },
      }),
    }),
  );
  assert.equal(microRes.status, 401, 'analyze_image (<$0.50) on SPT-only must stay standard OAuth 401');

  // 3. simulate_visit ($1.00 >= $0.50) emits HTTP 402 Stripe SPT challenge with profileId, livemode=true, and x-forwarded-host realm
  const simRes = await router.fetch(
    new Request('http://internal.vercel.local/mcp', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'x-forwarded-host': 'api.heatshot.ai',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'simulate_visit', arguments: { url: 'https://example.com' } },
      }),
    }),
  );
  assert.equal(simRes.status, 402);
  const www = simRes.headers.get('www-authenticate') ?? '';
  assert.ok(www.startsWith('Payment '), `expected Payment challenge, got ${www}`);
  const params = {};
  for (const pm of www.matchAll(/([a-zA-Z0-9_-]+)="((?:\\.|[^"\\])*)"/g)) {
    params[pm[1].toLowerCase()] = pm[2];
  }
  assert.equal(params.realm, 'api.heatshot.ai');
  assert.equal(params.method, 'stripe');
  assert.equal(params.intent, 'charge');
  const reqObj = JSON.parse(base64UrlDecode(params.request));
  assert.equal(reqObj.amount, '100');
  assert.equal(reqObj.currency, 'usd');
  assert.equal(reqObj.methodDetails.networkId, profileId);
  assert.deepEqual(reqObj.methodDetails.paymentMethodTypes, ['card']);
  assert.equal(reqObj.methodDetails.livemode, true);
});
