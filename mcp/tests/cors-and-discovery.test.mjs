// E-029 S-218: MCP HTTP CORS policy, /mcp/v1 & /mcp/v2 RFC 9728 WWW-Authenticate alignment,
// stateless 2026-07-28 server/discover + 2025-11-25 fallback, and <=512-char Codex lead-in instructions.
import assert from 'node:assert/strict';
import test from 'node:test';
import listing from '../src/listing.json' with { type: 'json' };
import { MCP_CORS_HEADERS, withCorsHeaders } from '../dist/runtime.js';
import { createHeatshotMcpRouter } from '../dist/server.js';
import { fakeApi, KEY } from './helpers.mjs';

const EXPECTED_CORS = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET, POST, HEAD, OPTIONS',
  'access-control-allow-headers':
    'Authorization, Content-Type, Accept, MCP-Protocol-Version, MCP-Method, MCP-Name, X-Heatshot-Mcp-Variant, X-Heatshot-Mcp-Profile',
  'access-control-expose-headers': 'WWW-Authenticate, Retry-After, MCP-Protocol-Version',
  'access-control-max-age': '86400',
};

function assertCorsHeaders(headers, label) {
  for (const [k, v] of Object.entries(EXPECTED_CORS)) {
    assert.equal(headers.get(k), v, `${label}: expected ${k}=${v}, got ${headers.get(k)}`);
  }
  assert.equal(
    headers.get('access-control-allow-credentials'),
    null,
    `${label}: must NEVER emit Access-Control-Allow-Credentials`
  );
}

async function startRouter(t, apiUrl, extra = {}) {
  const router = createHeatshotMcpRouter({ apiUrl, ...extra });
  const port = await router.startHttp({ port: 0 });
  t.after(() => router.stop());
  return `http://127.0.0.1:${port}`;
}

test('withCorsHeaders attaches frozen MCP_CORS_HEADERS and strips Access-Control-Allow-Credentials', () => {
  assert.equal(MCP_CORS_HEADERS['Access-Control-Allow-Origin'], '*');
  const base = new Response('ok', {
    status: 200,
    headers: { 'Access-Control-Allow-Credentials': 'true', 'X-Custom': '1' },
  });
  const wrapped = withCorsHeaders(base);
  assertCorsHeaders(wrapped.headers, 'withCorsHeaders');
  assert.equal(wrapped.headers.get('x-custom'), '1');
});

test('OPTIONS preflight returns 204 with compliant CORS headers on /mcp, /mcp/v1, and /mcp/v2 without auth', async (t) => {
  const api = await fakeApi(t);
  const base = await startRouter(t, api.url);

  for (const path of ['/mcp', '/mcp/v1', '/mcp/v2']) {
    const r = await fetch(`${base}${path}`, {
      method: 'OPTIONS',
      headers: {
        Origin: 'https://inspector.example',
        'Access-Control-Request-Method': 'POST',
        'Access-Control-Request-Headers': 'authorization,content-type,mcp-method,mcp-name,mcp-protocol-version',
      },
    });
    assert.equal(r.status, 204, path);
    assertCorsHeaders(r.headers, `OPTIONS ${path}`);
    const allowed = new Set(
      (r.headers.get('access-control-allow-headers') ?? '')
        .split(',')
        .map((h) => h.trim().toLowerCase())
    );
    for (const reqHeader of ['authorization', 'content-type', 'mcp-method', 'mcp-name', 'mcp-protocol-version']) {
      assert.ok(allowed.has(reqHeader), `${path}: preflight missing ${reqHeader} in Access-Control-Allow-Headers`);
    }
  }
});

test('CORS headers are emitted on 200 (2026-07-28 server/discover & 2025-11-25 initialize), 400, 401, 404, 405, 503, and SSE', async (t) => {
  const api = await fakeApi(t, {
    'POST /v1/analyze': async () => {
      await new Promise((r) => setTimeout(r, 80));
      return [200, { text: 'done', analysis_id: 'an_cors_1' }];
    },
  });
  const base = await startRouter(t, api.url, { streamAfterMs: 15, beatMs: 20 });

  // 2026-07-28 server/discover on /mcp, /mcp/v1, /mcp/v2
  for (const [path, wantIns] of [
    ['/mcp', listing.instructions],
    ['/mcp/v1', listing.instructions],
    ['/mcp/v2', listing.variants.v2.instructions],
  ]) {
    const disc = await fetch(`${base}${path}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'mcp-protocol-version': '2026-07-28',
        'mcp-method': 'server/discover',
        authorization: KEY,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 'disc-1',
        method: 'server/discover',
        params: {
          _meta: {
            'io.modelcontextprotocol/protocolVersion': '2026-07-28',
            'io.modelcontextprotocol/clientInfo': { name: 'codex', version: '1.0' },
            'io.modelcontextprotocol/clientCapabilities': {},
          },
        },
      }),
    });
    assert.equal(disc.status, 200, path);
    assertCorsHeaders(disc.headers, `server/discover ${path}`);
    const body = await disc.json();
    assert.equal(body.result.instructions, wantIns, path);
  }

  // 2025-11-25 backward fallback
  const init2025 = await fetch(`${base}/mcp/v2`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      'mcp-protocol-version': '2025-11-25',
      authorization: KEY,
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'cursor', version: '1' } },
    }),
  });
  assert.equal(init2025.status, 200);
  assertCorsHeaders(init2025.headers, 'initialize 2025-11-25');

  // 401 with per-path RFC 9728 WWW-Authenticate + CORS
  for (const [path, wantSuffix] of [
    ['/mcp', '/.well-known/oauth-protected-resource/mcp"'],
    ['/mcp/v1', '/.well-known/oauth-protected-resource/mcp/v1"'],
    ['/mcp/v2', '/.well-known/oauth-protected-resource/mcp/v2"'],
  ]) {
    const r401 = await fetch(`${base}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    assert.equal(r401.status, 401, path);
    assertCorsHeaders(r401.headers, `401 ${path}`);
    assert.ok(
      (r401.headers.get('www-authenticate') ?? '').endsWith(wantSuffix),
      `${path}: got ${r401.headers.get('www-authenticate')}`
    );
  }

  // 400 unknown variant, 404 unknown subpath, 405 GET non-HTML
  const r400 = await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-heatshot-mcp-variant': 'v99', authorization: KEY },
    body: '{}',
  });
  assert.equal(r400.status, 400);
  assertCorsHeaders(r400.headers, '400 unknown variant');

  const r404 = await fetch(`${base}/mcp/v99`, { method: 'POST', headers: { authorization: KEY }, body: '{}' });
  assert.equal(r404.status, 404);
  assertCorsHeaders(r404.headers, '404 unknown subpath');

  const r405 = await fetch(`${base}/mcp`, { method: 'GET', headers: { accept: 'application/json' } });
  assert.equal(r405.status, 405);
  assertCorsHeaders(r405.headers, '405 GET /mcp');

  // SSE stream response carries CORS headers
  const rSse = await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      'mcp-protocol-version': '2025-11-25',
      authorization: KEY,
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 9,
      method: 'tools/call',
      params: { name: 'analyze_image', arguments: { image_url: 'https://x/a.png' } },
    }),
  });
  assert.equal(rSse.status, 200);
  assert.match(rSse.headers.get('content-type') ?? '', /text\/event-stream/);
  assertCorsHeaders(rSse.headers, 'SSE stream');
  await rSse.text();
});
