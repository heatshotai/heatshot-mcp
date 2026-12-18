// A fake Heatshot API (the routes the tools call) and a running MCP server in front of it, for the tests.
import { createServer } from 'node:http';
import { createHeatshotMcpServer } from '../dist/server.js';

export const KEY = 'Bearer hs-test-key';

/** answers: { 'POST /v1/analyze': (body, query) => [status, json, headers?] } */
export async function fakeApi(t, answers = {}) {
  const seen = [];
  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const url = new URL(req.url, 'http://x');
    const route = `${req.method} ${url.pathname}`;
    seen.push({ route, body: raw ? JSON.parse(raw) : undefined, query: Object.fromEntries(url.searchParams), headers: req.headers });
    if (req.headers.authorization === 'Bearer limited') {        // the unknown-key limiter
      res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '42' });
      res.end(JSON.stringify({ error: { code: 'rate_limited', message: 'too many unknown API keys from this address' } }));
      return;
    }
    if (req.headers.authorization !== KEY) {
      res.writeHead(401, { 'content-type': 'application/json', 'www-authenticate': 'Bearer resource_metadata="https://api.example/.well-known/oauth-protected-resource/mcp"' });
      res.end(JSON.stringify({ error: { code: 'unauthorized', message: 'missing or wrong key' } }));
      return;
    }
    if (route === 'GET /v1/whoami') {
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: true, kind: 'service_key', metered: false }));
      return;
    }
    const answer = answers[route];
    // [status, json, headers?, raw?] (or a promise of it: a slow answer): `raw` is a body sent byte for byte (as the
    // API's own encoder wrote it)
    const [status, json, headers, rawBody] = answer ? await answer(seen.at(-1).body, seen.at(-1).query) : [404, { error: { code: 'not_found', message: route } }];
    res.writeHead(status, { 'content-type': 'application/json', ...(headers ?? {}) }).end(rawBody ?? JSON.stringify(json));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return { url: `http://127.0.0.1:${server.address().port}`, seen };
}

export async function mcpServer(t, apiUrl, options = {}) {
  const runtime = createHeatshotMcpServer({ apiUrl, ...options });
  const port = await runtime.startHttp({ port: 0 });
  t.after(() => runtime.stop());
  return `http://127.0.0.1:${port}/mcp`;
}

export async function rpc(url, method, params, { auth = KEY, version = '2025-11-25' } = {}) {
  const headers = { 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'mcp-protocol-version': version };
  if (auth) headers.authorization = auth;
  const r = await fetch(url, { method: 'POST', headers, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, ...(params ? { params } : {}) }) });
  const text = await r.text();
  return { status: r.status, headers: r.headers, body: text ? JSON.parse(text) : undefined };
}
