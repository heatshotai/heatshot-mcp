// Content-negotiated GET /mcp handling (S-234 DoD #1):
// Browser / crawler HTML GET requests redirect with 301 -> https://heatshot.ai/mcp (Vary: Accept + CORS),
// while MCP Streamable HTTP / SSE / JSON / bare GET / HEAD / DELETE requests preserve strict HTTP 405 + Allow: POST.
import assert from 'node:assert/strict';
import test from 'node:test';
import { fakeApi, mcpServer } from './helpers.mjs';

test('GET /mcp redirects HTML browser requests to https://heatshot.ai/mcp while preserving 405 Allow: POST for MCP clients', async (t) => {
  const api = await fakeApi(t);
  const url = await mcpServer(t, api.url);

  // Browser / crawler HTML Accept headers -> 301 to canonical https://heatshot.ai/mcp
  const browserAccepts = [
    'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    'text/html',
    'TEXT/HTML; charset=utf-8',
  ];
  for (const accept of browserAccepts) {
    const res = await fetch(url, {
      method: 'GET',
      headers: { Accept: accept },
      redirect: 'manual',
    });
    assert.equal(res.status, 301, `expected 301 for Accept: ${accept}`);
    assert.equal(res.headers.get('location'), 'https://heatshot.ai/mcp');
    assert.equal(res.headers.get('vary'), 'Accept');
    assert.equal(res.headers.get('access-control-allow-origin'), '*');
  }

  // MCP Streamable HTTP / SSE / JSON / bare GET / wildcard -> strict 405 + Allow: POST
  const protocolAccepts: Array<[string, string | undefined]> = [
    ['SSE client', 'text/event-stream'],
    ['JSON client', 'application/json'],
    ['Streamable HTTP dual Accept', 'application/json, text/event-stream'],
    ['HTML + SSE client', 'text/html, text/event-stream'],
    ['HTML + JSON client', 'text/html, application/json'],
    ['wildcard Accept', '*/*'],
    ['empty Accept', ''],
    ['omitted Accept', undefined],
  ];

  for (const [label, accept] of protocolAccepts) {
    const headers: Record<string, string> = {};
    if (accept !== undefined) headers.Accept = accept;
    const res = await fetch(url, {
      method: 'GET',
      headers,
      redirect: 'manual',
    });
    assert.equal(res.status, 405, `${label} should receive 405`);
    assert.equal(res.headers.get('allow'), 'POST', `${label} should receive Allow: POST`);
    assert.equal(res.headers.get('content-type'), 'application/json');
    const body = (await res.json()) as { error?: { code?: number } };
    assert.equal(body.error?.code, -32000, `${label} should return JSON-RPC -32000`);
  }

  // HEAD and DELETE never redirect, even with Accept: text/html
  for (const method of ['HEAD', 'DELETE'] as const) {
    const res = await fetch(url, {
      method,
      headers: { Accept: 'text/html,application/xhtml+xml,*/*' },
      redirect: 'manual',
    });
    assert.equal(res.status, 405, `${method} should receive 405`);
    assert.equal(res.headers.get('allow'), 'POST', `${method} should receive Allow: POST`);
  }
});
