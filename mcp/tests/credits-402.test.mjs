/**
 * S-047 Round-2 regression tests for `mcp/src/api.ts` 402 `credits_exhausted` rendering:
 * - No duplicate `Fix:` line when `error.message` already ends with `\n\nFix: ...` alongside structured `error.fix`.
 * - ChatGPT 402 renders informational `/plans` link with zero `/upgrade`, `start=`, or `checkout.stripe.com`.
 * - Non-ChatGPT 402 retains `/upgrade?plan=pro` with exactly one `Fix:` line.
 * - Transient 402 (`plan_changing`, `extras_waiting`, `retryable: true`) renders `Safe to repeat.` rather than
 *   `Repeating this call unchanged will not help.`
 * - Regular API errors whose `message` lacks `Fix:` still emit `Fix: <e.fix>` once.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fakeApi, KEY, mcpServer } from './helpers.mjs';

async function callAnalyze(url, ua) {
  const r = await fetch(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      'mcp-protocol-version': '2025-11-25',
      authorization: KEY,
      'user-agent': ua,
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'analyze_image', arguments: { image_url: 'https://example.com/a.png' } },
    }),
  });
  assert.equal(r.status, 200);
  const body = await r.json();
  assert.equal(body.result.isError, true);
  return body.result.content.filter((c) => c.type === 'text').map((c) => c.text).join('\n');
}

test('ChatGPT 402 credits_exhausted emits exactly one Fix: line and zero checkout links', async (t) => {
  const fix = 'See Heatshot plans at https://heatshot.ai/plans, then call again.';
  const api = await fakeApi(t, {
    'POST /v1/analyze': () => [
      402,
      {
        error: {
          code: 'credits_exhausted',
          message: `Out of free credits. This call needs 1 credit and 0 are left. Nothing was analysed.\n\nFix: ${fix}`,
          fix,
          retryable: false,
          plans_url: 'https://heatshot.ai/plans',
        },
        credits: { plan: 'free', left: 0 },
      },
    ],
  });
  const text = await callAnalyze(await mcpServer(t, api.url), 'openai-mcp/1.0.0');
  assert.equal((text.match(/Fix:/g) || []).length, 1, text);
  assert.ok(text.includes('https://heatshot.ai/plans'), text);
  assert.ok(!text.includes('/upgrade'), text);
  assert.ok(!text.includes('start='), text);
  assert.ok(!text.includes('checkout.stripe.com'), text);
  assert.ok(text.includes('Repeating this call unchanged will not help.'), text);
});

test('non-ChatGPT 402 credits_exhausted emits exactly one Fix: line with upgrade link', async (t) => {
  const fix = 'Start Pro at https://heatshot.ai/upgrade?plan=pro&account=u1 ($7 for the first week with 430 credits, then $49 a month for 3,000), then call again.';
  const api = await fakeApi(t, {
    'POST /v1/analyze': () => [
      402,
      {
        error: {
          code: 'credits_exhausted',
          message: `Out of free credits. This call needs 1 credit and 0 are left. Nothing was analysed.\n\nFix: ${fix}`,
          fix,
          retryable: false,
          upgrade_url: 'https://heatshot.ai/upgrade?plan=pro&account=u1',
        },
        credits: { plan: 'free', left: 0 },
      },
    ],
  });
  const text = await callAnalyze(await mcpServer(t, api.url), 'claude-code/2.1.322');
  assert.equal((text.match(/Fix:/g) || []).length, 1, text);
  assert.ok(text.includes('https://heatshot.ai/upgrade?plan=pro&account=u1'), text);
  assert.ok(text.includes('Repeating this call unchanged will not help.'), text);
});

test('transient 402 credits_exhausted (plan_changing) emits one Fix: line and Safe to repeat.', async (t) => {
  const fix = 'Call again in a minute (the account page: https://heatshot.ai/account).';
  const api = await fakeApi(t, {
    'POST /v1/analyze': () => [
      402,
      {
        error: {
          code: 'credits_exhausted',
          message: `The plan is changing at the end of its period and the change is being filed. This call needs 1 credit and 0 are left. Nothing was analysed.\n\nFix: ${fix}`,
          fix,
          retryable: true,
          plans_url: 'https://heatshot.ai/plans',
          account_url: 'https://heatshot.ai/account',
        },
        credits: { plan: 'pro', left: 0 },
      },
    ],
  });
  const text = await callAnalyze(await mcpServer(t, api.url), 'openai-mcp/1.0.0');
  assert.equal((text.match(/Fix:/g) || []).length, 1, text);
  assert.ok(text.includes('Safe to repeat.'), text);
  assert.ok(!text.includes('Repeating this call unchanged will not help.'), text);
});

test('regular non-402 API error without embedded Fix: still emits Fix: once from error.fix', async (t) => {
  const api = await fakeApi(t, {
    'POST /v1/analyze': () => [
      400,
      {
        error: {
          code: 'bad_image',
          message: 'could not decode image',
          fix: 'send a valid PNG, JPEG or WebP image.',
          retryable: false,
        },
      },
    ],
  });
  const text = await callAnalyze(await mcpServer(t, api.url), 'claude-code/2.1.322');
  assert.equal((text.match(/Fix:/g) || []).length, 1, text);
  assert.ok(text.includes('Fix: send a valid PNG, JPEG or WebP image.'), text);
  assert.ok(text.includes('Repeating this call unchanged will not help.'), text);
});
