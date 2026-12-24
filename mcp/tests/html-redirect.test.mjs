// Content-negotiated GET /mcp handling (S-234): browser/crawler HTML requests receive a 301 redirect to
// https://heatshot.ai/mcp while MCP Streamable HTTP / JSON / empty-Accept / wildcard GET & HEAD requests keep strict 405 + Allow: POST.
import assert from 'node:assert/strict';
import test from 'node:test';
import { fakeApi, mcpServer } from './helpers.mjs';

test('GET /mcp redirects HTML browsers with 301 while preserving strict 405 for MCP/JSON/empty Accept clients', async (t) => {
  const api = await fakeApi(t);
  const url = await mcpServer(t, api.url);

  // Browser / crawler HTML request -> 301 Moved Permanently to https://heatshot.ai/mcp
  {
    const res = await fetch(url, {
      method: 'GET',
      headers: { Accept: 'text/html,application/xhtml+xml,*/*' },
      redirect: 'manual',
    });
    assert.equal(res.status, 301);
    assert.equal(res.headers.get('location'), 'https://heatshot.ai/mcp');
    assert.equal(res.headers.get('vary'), 'Accept');
  }

  // MCP Streamable HTTP / JSON / mixed / wildcard / empty Accept -> strict 405 + Allow: POST
  const nonRedirectAccepts = [
    ['SSE client', 'text/event-stream'],
    ['JSON client', 'application/json'],
    ['HTML + JSON client', 'text/html, application/json'],
    ['HTML + SSE client', 'text/html, text/event-stream'],
    ['wildcard Accept', '*/*'],
    ['empty Accept', ''],
  ];

  for (const [label, accept] of nonRedirectAccepts) {
    const res = await fetch(url, {
      method: 'GET',
      headers: { Accept: accept },
      redirect: 'manual',
    });
    assert.equal(res.status, 405, `${label} should get 405`);
    assert.equal(res.headers.get('allow'), 'POST', `${label} should get Allow: POST`);
    const body = await res.json();
    assert.equal(body.error?.code, -32000, `${label} should return JSON-RPC -32000`);
  }

  // HEAD and DELETE with HTML Accept still return 405 + Allow: POST
  for (const method of ['HEAD', 'DELETE']) {
    const res = await fetch(url, {
      method,
      headers: { Accept: 'text/html,application/xhtml+xml,*/*' },
      redirect: 'manual',
    });
    assert.equal(res.status, 405, `${method} should return 405`);
    assert.equal(res.headers.get('allow'), 'POST', `${method} should return Allow: POST`);
  }
});
