/**
 * MCP 402 structured envelope preservation & optional billing handoff helper tests (E-033 S-230).
 *
 * Verifies:
 * 1. `ApiClient` preserves structured `credits`, `upgrade_url`, `plans_url`, `fix`, `retryable`, `next_step`,
 *    `session_id` on `UserError.extras` for 402 responses (without duplicating `Fix:` lines).
 * 2. MCP tool errors surface those 402 fields on `structuredContent` with zero `ImageContent` (DDR-010).
 * 3. `requestCheckoutLink`, `getCheckoutStatus`, `pollCheckoutStatus`, and `isBillingHandoff402` route to the
 *    light entry, forward `x-heatshot-client` so S-047 ChatGPT suppression flows end-to-end, and stop cleanly
 *    on `completed` or `expired`.
 */
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import test from 'node:test';

import { ApiClient } from '../dist/api.js';
import {
  getCheckoutStatus,
  isBillingHandoff402,
  pollCheckoutStatus,
  requestCheckoutLink,
} from '../dist/billing_handoff.js';
import { namesChatGpt } from '../dist/client.js';
import { clientName, resolveForwardedClient } from '../dist/server.js';
import { fakeApi, KEY, mcpServer, rpc } from './helpers.mjs';

async function startCustomApi(t, handler) {
  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const url = new URL(req.url, 'http://x');
    const body = raw ? JSON.parse(raw) : undefined;
    const out = await handler({ method: req.method, path: url.pathname, body, headers: req.headers });
    res.writeHead(out.status ?? 200, { 'content-type': 'application/json', ...(out.headers ?? {}) });
    res.end(JSON.stringify(out.body ?? {}));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return `http://127.0.0.1:${server.address().port}`;
}

test('ApiClient preserves structured 402 fields on UserError without duplicating Fix line', async (t) => {
  const apiUrl = await startCustomApi(t, ({ path, headers }) => {
    assert.equal(path, '/v1/analyze');
    const isGpt = headers['x-heatshot-client'] === 'openai-mcp/1.0.0';
    return {
      status: 402,
      body: {
        error: {
          code: 'credits_exhausted',
          message: isGpt
            ? 'Out of free credits. Nothing was analysed.\n\nFix: See plans at https://heatshot.ai/plans.'
            : 'Out of free credits. Nothing was analysed.\n\nFix: Start Pro at https://heatshot.ai/upgrade?plan=pro.',
          fix: isGpt ? 'See plans at https://heatshot.ai/plans.' : 'Start Pro at https://heatshot.ai/upgrade?plan=pro.',
          retryable: false,
          ...(isGpt
            ? { plans_url: 'https://heatshot.ai/plans', account_url: 'https://heatshot.ai/account' }
            : { upgrade_url: 'https://heatshot.ai/upgrade?plan=pro' }),
          next_step: isGpt
            ? 'See plans at https://heatshot.ai/plans.'
            : 'Create a checkout or billing portal link for this account, poll status until completed, then retry.',
          session_id: 'cs_pending_42',
        },
        credits: { plan: 'free', left: 0, included: 5, used: 5 },
      },
    };
  });

  // Non-ChatGPT client receives upgrade_url + credits + next_step + session_id
  const claude = new ApiClient(apiUrl, KEY, 'claude-code/1.0');
  await assert.rejects(
    () => claude.request('POST', '/v1/analyze', { image_url: 'https://x/a.png' }),
    (err) => {
      assert.equal(isBillingHandoff402(err), true);
      assert.equal(err.status, 402);
      assert.equal(err.code, 'credits_exhausted');
      // No duplicate Fix: line in text
      assert.equal((err.message.match(/Fix:/g) ?? []).length, 1);
      assert.deepEqual(err.extras.credits, { plan: 'free', left: 0, included: 5, used: 5 });
      assert.equal(err.extras.upgrade_url, 'https://heatshot.ai/upgrade?plan=pro');
      assert.equal(err.extras.plans_url, undefined);
      assert.equal(err.extras.retryable, false);
      assert.equal(err.extras.session_id, 'cs_pending_42');
      assert.ok(typeof err.extras.next_step === 'string' && err.extras.next_step.length > 0);
      return true;
    },
  );

  // ChatGPT client receives plans_url + account_url and NO upgrade_url
  const gpt = new ApiClient(apiUrl, KEY, 'openai-mcp/1.0.0');
  await assert.rejects(
    () => gpt.request('POST', '/v1/analyze', { image_url: 'https://x/a.png' }),
    (err) => {
      assert.equal(isBillingHandoff402(err), true);
      assert.equal(err.extras.upgrade_url, undefined);
      assert.equal(err.extras.plans_url, 'https://heatshot.ai/plans');
      assert.equal(err.extras.account_url, 'https://heatshot.ai/account');
      return true;
    },
  );
});

test('MCP tool 402 surfaces structuredContent without ImageContent (DDR-010)', async (t) => {
  const api = await fakeApi(t, {
    'POST /v1/analyze': () => [
      402,
      {
        error: {
          code: 'credits_exhausted',
          message: 'Out of free credits. Nothing was analysed.\n\nFix: Start Pro at https://heatshot.ai/upgrade?plan=pro.',
          fix: 'Start Pro at https://heatshot.ai/upgrade?plan=pro.',
          retryable: false,
          upgrade_url: 'https://heatshot.ai/upgrade?plan=pro',
          next_step: 'Create a checkout link, poll status until completed, then retry.',
        },
        credits: { plan: 'free', left: 0, included: 5, used: 5 },
      },
    ],
  });
  const url = await mcpServer(t, api.url, { prompts: [] });
  const res = await rpc(url, 'tools/call', {
    name: 'analyze_image',
    arguments: { image_url: 'https://example.com/a.png' },
  });
  assert.equal(res.status, 200);
  const result = res.body.result;
  assert.equal(result.isError, true);
  assert.equal(result.content.every((c) => c.type === 'text'), true);
  assert.equal(result.structuredContent.code, 'credits_exhausted');
  assert.equal(result.structuredContent.upgrade_url, 'https://heatshot.ai/upgrade?plan=pro');
  assert.deepEqual(result.structuredContent.credits, { plan: 'free', left: 0, included: 5, used: 5 });
  assert.equal(result.structuredContent.retryable, false);
});

test('billing_handoff helper routes to light entry, preserves x-heatshot-client, and polls until terminal state', async (t) => {
  let polls = 0;
  const heavyUrl = await startCustomApi(t, () => ({
    status: 500,
    body: { error: { code: 'wrong_entry', message: 'hit heavy entry unexpectedly' } },
  }));
  const lightUrl = await startCustomApi(t, ({ method, path, body, headers }) => {
    if (method === 'POST' && path === '/v1/billing/checkout-link') {
      if (headers['x-heatshot-client'] === 'openai-mcp') {
        return {
          body: {
            suppressed: true,
            policy: 'chatgpt_no_direct_checkout',
            plans_url: 'https://heatshot.ai/plans',
            account_url: 'https://heatshot.ai/account',
            message: 'Direct checkout links are omitted for this client. See plans at https://heatshot.ai/plans.',
          },
        };
      }
      return {
        body: {
          session_id: 'cs_helper_1',
          kind: body.kind,
          target: body.pack_id ?? body.plan ?? 'portal',
          checkout_url: 'https://checkout.stripe.com/c/pay/cs_helper_1',
          expires_at: '2026-12-17T10:30:00Z',
          poll: '/v1/billing/checkout-status/cs_helper_1',
        },
      };
    }
    if (method === 'GET' && path === '/v1/billing/checkout-status/cs_helper_1') {
      polls += 1;
      const done = polls >= 3;
      return {
        body: {
          session_id: 'cs_helper_1',
          kind: 'pack',
          target: 'starter',
          status: done ? 'completed' : 'pending',
          credits_added: done ? 250 : 0,
          credits_remaining: done ? 255 : 5,
          expires_at: '2026-12-17T10:30:00Z',
          completed_at: done ? '2026-12-17T10:02:00Z' : null,
        },
      };
    }
    if (method === 'GET' && path === '/v1/billing/checkout-status/cs_expired_1') {
      return {
        body: {
          session_id: 'cs_expired_1',
          kind: 'pack',
          target: 'starter',
          status: 'expired',
          credits_added: 0,
          credits_remaining: 5,
          expires_at: '2026-12-17T09:00:00Z',
          completed_at: null,
        },
      };
    }
    return { status: 404, body: { error: { code: 'not_found', message: path } } };
  });

  // 1. ChatGPT suppression flows end-to-end via x-heatshot-client
  const gptApi = new ApiClient(heavyUrl, KEY, 'openai-mcp', undefined, undefined, undefined, lightUrl);
  const suppressed = await requestCheckoutLink(gptApi, { kind: 'pack', pack_id: 'starter' });
  assert.equal(suppressed.suppressed, true);
  assert.equal(suppressed.plans_url, 'https://heatshot.ai/plans');
  assert.equal('checkout_url' in suppressed, false);

  // 2. Non-ChatGPT creates link on light entry and polls pending -> pending -> completed
  const claudeApi = new ApiClient(heavyUrl, KEY, 'claude-code/1.0', undefined, undefined, undefined, lightUrl);
  const created = await requestCheckoutLink(claudeApi, { kind: 'pack', pack_id: 'starter' });
  assert.equal(created.suppressed, undefined);
  assert.equal(created.session_id, 'cs_helper_1');
  assert.equal(created.checkout_url, 'https://checkout.stripe.com/c/pay/cs_helper_1');

  const sleeps = [];
  const finalStatus = await pollCheckoutStatus(claudeApi, created.session_id, {
    intervalMs: 25,
    maxAttempts: 10,
    sleep: async (ms) => {
      sleeps.push(ms);
    },
  });
  assert.equal(finalStatus.status, 'completed');
  assert.equal(finalStatus.credits_added, 250);
  assert.equal(finalStatus.credits_remaining, 255);
  assert.equal(polls, 3);
  assert.deepEqual(sleeps, [25, 25]);

  // 3. Expired session stops immediately
  const expStatus = await getCheckoutStatus(claudeApi, 'cs_expired_1');
  assert.equal(expStatus.status, 'expired');
});

test('clientName and resolveForwardedClient preserve ChatGPT S-047 identity over MCP HTTP wire', async (t) => {
  assert.equal(clientName({ name: 'openai-mcp (ChatGPT)', version: '1.0.0' }), 'openai-mcp/1.0.0 (ChatGPT)');
  assert.equal(clientName({ name: 'openai-mcp/1.0.0', version: '1.0.0' }), 'openai-mcp/1.0.0');
  assert.equal(clientName({ name: 'openai-mcp', version: undefined }), 'openai-mcp/');
  assert.equal(clientName({ name: 'openai-mcp (Codex)', version: '1.0.0' }), 'openai-mcp/1.0.0 (Codex)');
  // Canonical E-029 S-047 parity: ChatGPT clientInfo + ChatGPT UA preserves ChatGPT; disagreement fails closed to non-ChatGPT
  assert.equal(resolveForwardedClient({ name: 'openai-mcp (ChatGPT)', version: '1.0.0' }, 'openai-mcp/1.0.0'), 'openai-mcp/1.0.0 (ChatGPT)');
  assert.equal(resolveForwardedClient(undefined, 'openai-mcp/1.0.0'), 'openai-mcp/1.0.0');
  assert.equal(resolveForwardedClient({ name: 'openai-mcp', version: '1.0.0' }, 'claude-code/2.1.322'), 'claude-code/2.1.322');
  assert.equal(resolveForwardedClient({ name: 'custom-client', version: '1.0' }, 'openai-mcp/1.0.0'), 'custom-client/1.0');
  assert.equal(resolveForwardedClient({ name: 'openai-mcp (Codex)', version: '1.0.0' }, 'openai-mcp/1.0.0'), 'openai-mcp/1.0.0 (Codex)');
  assert.equal(
    resolveForwardedClient({ name: 'openai-mcp (Codex)', version: '1.0.0' }, 'openai-mcp/1.0.0 (Codex)'),
    'openai-mcp/1.0.0 (Codex)',
  );

  // Real MCP HTTP wire check: User-Agent: openai-mcp/1.0.0 + ChatGPT clientInfo variants suppress upgrade_url
  const seenClients = [];
  const apiUrl = await startCustomApi(t, ({ method, path, headers }) => {
    if (method === 'GET' && path === '/v1/whoami') {
      return { body: { ok: true, kind: 'account', metered: true } };
    }
    if (method === 'POST' && path === '/v1/analyze') {
      const forwarded = String(headers['x-heatshot-client'] ?? '');
      seenClients.push(forwarded);
      const isGpt = namesChatGpt(forwarded);
      return {
        status: 402,
        body: {
          error: {
            code: 'credits_exhausted',
            message: isGpt
              ? 'Out of free credits. Nothing was analysed.\n\nFix: See plans at https://heatshot.ai/plans.'
              : 'Out of free credits. Nothing was analysed.\n\nFix: Start Pro at https://heatshot.ai/upgrade?plan=pro.',
            fix: isGpt ? 'See plans at https://heatshot.ai/plans.' : 'Start Pro at https://heatshot.ai/upgrade?plan=pro.',
            retryable: false,
            ...(isGpt
              ? { plans_url: 'https://heatshot.ai/plans', account_url: 'https://heatshot.ai/account' }
              : { upgrade_url: 'https://heatshot.ai/upgrade?plan=pro' }),
          },
          credits: { plan: 'free', left: 0, included: 5, used: 5 },
        },
      };
    }
    return { status: 404, body: { error: { code: 'not_found', message: path } } };
  });

  const url = await mcpServer(t, apiUrl, { prompts: [] });
  const variants = [
    { name: 'openai-mcp (ChatGPT)', version: '1.0.0' },
    { name: 'openai-mcp/1.0.0', version: '1.0.0' },
    { name: 'openai-mcp', version: '1.0.0' },
  ];
  for (const clientInfo of variants) {
    const r = await fetch(url, {
      method: 'POST',
      headers: {
        authorization: KEY,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'mcp-protocol-version': '2026-07-28',
        'mcp-method': 'tools/call',
        'mcp-name': 'analyze_image',
        'user-agent': 'openai-mcp/1.0.0',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name: 'analyze_image',
          arguments: { image_url: 'https://example.com/a.png' },
          _meta: {
            'io.modelcontextprotocol/protocolVersion': '2026-07-28',
            'io.modelcontextprotocol/clientInfo': clientInfo,
            'io.modelcontextprotocol/clientCapabilities': {},
          },
        },
      }),
    });
    assert.equal(r.status, 200);
    const body = await r.json();
    const text = body.result.content.map((c) => c.text).join('\n');
    assert.equal(body.result.isError, true);
    assert.equal(text.includes('/upgrade?plan='), false, `leaked upgrade URL in text for ${JSON.stringify(clientInfo)}: ${text}`);
    assert.equal(body.result.structuredContent.upgrade_url, undefined);
    assert.equal(body.result.structuredContent.plans_url, 'https://heatshot.ai/plans');
  }
  assert.ok(seenClients.length === 3 && seenClients.every((c) => namesChatGpt(c)), JSON.stringify(seenClients));
});

test('pollCheckoutStatus enforces timeoutMs deadline clamping and pre-aborted/mid-sleep AbortSignal', async (t) => {
  let hits = 0;
  const apiUrl = await startCustomApi(t, () => {
    hits += 1;
    return {
      body: {
        session_id: 'cs_deadline_1',
        kind: 'pack',
        target: 'starter',
        status: 'pending',
        credits_added: 0,
        credits_remaining: 0,
        expires_at: '2026-12-17T10:30:00Z',
        completed_at: null,
      },
    };
  });
  const api = new ApiClient(apiUrl, KEY, 'claude-code/1.0');

  // 1. Pre-aborted AbortSignal throws AbortError immediately with 0 GET requests
  const preAborted = new AbortController();
  preAborted.abort();
  await assert.rejects(
    () => pollCheckoutStatus(api, 'cs_deadline_1', { signal: preAborted.signal, intervalMs: 50, timeoutMs: 500 }),
    (err) => err instanceof Error && err.name === 'AbortError',
  );
  assert.equal(hits, 0);

  // 2. timeoutMs: 150, intervalMs: 600 must clamp sleep and NOT issue a second GET past deadline
  const t0 = Date.now();
  const res = await pollCheckoutStatus(api, 'cs_deadline_1', { timeoutMs: 150, intervalMs: 600, maxAttempts: 5 });
  const elapsed = Date.now() - t0;
  assert.equal(res.status, 'pending');
  assert.equal(res.timedOut, true);
  assert.equal(hits, 1, 'must not issue a second GET past timeoutMs deadline');
  assert.ok(elapsed < 450, `expected clamped sleep near 150ms, took ${elapsed}ms`);

  // 3. Mid-sleep AbortSignal wakes up cleanly and throws AbortError without issuing another GET
  hits = 0;
  const ac = new AbortController();
  setTimeout(() => ac.abort(), 40);
  const t1 = Date.now();
  await assert.rejects(
    () => pollCheckoutStatus(api, 'cs_deadline_1', { signal: ac.signal, intervalMs: 2000, timeoutMs: 5000 }),
    (err) => err instanceof Error && err.name === 'AbortError',
  );
  assert.equal(hits, 1);
  assert.ok(Date.now() - t1 < 500);
});
