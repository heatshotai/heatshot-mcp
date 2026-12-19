// E-026 S-204: MCP versioning and variant routing tests (/mcp v1 default vs /mcp/v2,
// X-Heatshot-Mcp-Variant header, CLI --variant / HEATSHOT_MCP_VARIANT, x-heatshot-mcp-variant
// header forwarding to Python API, auth/401/429/ChatGPT/2026-era/SSE parity, and
// agent-metadata-policy.mjs enforcement across every registered variant).

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import listing from '../src/listing.json' with { type: 'json' };
import { findAgentMetadataPolicyViolations } from '../scripts/agent-metadata-policy.mjs';
import { createHeatshotMcpRouter, createHeatshotMcpServer } from '../dist/server.js';
import { handle } from '../dist/handler.js';
import { applyParamOverrides, MCP_PROFILES, MCP_VARIANTS, resolveVariantListing } from '../dist/variants.js';
import { fakeApi, KEY } from './helpers.mjs';

const CLI_PATH = fileURLToPath(new URL('../dist/cli.js', import.meta.url));

/** Build a synthetic listing with distinct v2 instructions, description, nested param, and JSON next_calls overrides. */
function listingWithSyntheticV2() {
  const copy = structuredClone(listing);
  const v2Instructions = `${copy.instructions} [v2-marker]`;
  const v2AnalyzeDesc = copy.tools.find((t) => t.name === 'analyze_image').description.replace(
    'Returns compact text',
    'Returns v2 compact text'
  );
  copy.variants = {
    v2: {
      instructions: v2Instructions,
      descriptions: { analyze_image: v2AnalyzeDesc },
      params: {
        analyze_image: {
          over_time: 'V2 override for top-level over_time parameter.',
          'priorities.label': 'V2 override for nested priorities.label parameter.',
        },
      },
      next_calls: {
        open_upload: [
          {
            name: 'simulate_visit',
            arguments: { local_survey_upload_id: { $from: 'resp.upload_id' } },
            why: 'run the whole-visit simulation on the uploaded local page bundle.',
            when: { path: 'args.file_type', equals: 'zip' },
          },
          ...copy.next_calls.open_upload,
        ],
      },
    },
  };
  return { copy, v2Instructions, v2AnalyzeDesc };
}

async function startRouter(t, apiUrl, options = {}) {
  const router = createHeatshotMcpRouter({ apiUrl, ...options });
  const port = await router.startHttp({ port: 0 });
  t.after(() => router.stop());
  return { router, base: `http://127.0.0.1:${port}` };
}

async function rpcReq(url, method, params, { auth = KEY, version = '2025-11-25', extraHeaders = {} } = {}) {
  const headers = {
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
    'mcp-protocol-version': version,
    ...extraHeaders,
  };
  if (auth) headers.authorization = auth;
  const r = await fetch(url, {
    method: 'POST',
    headers,
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, ...(params ? { params } : {}) }),
  });
  const text = await r.text();
  let body;
  try {
    body = text ? JSON.parse(text) : undefined;
  } catch {
    body = text;
  }
  return { status: r.status, headers: r.headers, body, text };
}

test('path routing: /mcp, /mcp/, /mcp/v1, /mcp/v1/ -> v1; /mcp/v2, /mcp/v2/ -> v2; unknown subpaths -> 404', async (t) => {
  const { copy, v2Instructions } = listingWithSyntheticV2();
  const api = await fakeApi(t);
  const { base } = await startRouter(t, api.url, { listing: copy });

  for (const path of ['/mcp', '/mcp/', '/mcp/v1', '/mcp/v1/']) {
    const r = await rpcReq(`${base}${path}`, 'initialize', {
      protocolVersion: '2025-11-25',
      capabilities: {},
      clientInfo: { name: 'test', version: '1' },
    });
    assert.equal(r.status, 200, path);
    assert.equal(r.body.result.instructions, listing.instructions, path);
  }

  for (const path of ['/mcp/v2', '/mcp/v2/']) {
    const r = await rpcReq(`${base}${path}`, 'initialize', {
      protocolVersion: '2025-11-25',
      capabilities: {},
      clientInfo: { name: 'test', version: '1' },
    });
    assert.equal(r.status, 200, path);
    assert.equal(r.body.result.instructions, v2Instructions, path);
  }

  // Fail closed on every unknown subpath or case/encoding spelling (preserves deploy.py:mcp_paths_layer_only)
  for (const bad of ['/mcp/v99', '/mcp/v99/', '/mcp/foo', '/mcp/v2/extra', '/MCP', '/MCP/', '/%6Dcp', '//mcp/', '/other']) {
    const r = await rpcReq(`${base}${bad}`, 'tools/list');
    assert.equal(r.status, 404, `expected 404 for ${bad}, got ${r.status}`);
  }
});

test('X-Heatshot-Mcp-Variant header: override on bare /mcp, path precedence, and 400 on unknown/blank', async (t) => {
  const { copy, v2Instructions } = listingWithSyntheticV2();
  const api = await fakeApi(t);
  const { base } = await startRouter(t, api.url, { listing: copy });

  const initParams = { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'test', version: '1' } };

  // Header override on /mcp and /mcp/ (case-insensitive header name, trimmed value)
  for (const path of ['/mcp', '/mcp/']) {
    const rV2 = await rpcReq(`${base}${path}`, 'initialize', initParams, {
      extraHeaders: { 'X-Heatshot-Mcp-Variant': '  v2  ' },
    });
    assert.equal(rV2.status, 200, path);
    assert.equal(rV2.body.result.instructions, v2Instructions, path);

    const rV1 = await rpcReq(`${base}${path}`, 'initialize', initParams, {
      extraHeaders: { 'x-heatshot-mcp-variant': 'v1' },
    });
    assert.equal(rV1.status, 200, path);
    assert.equal(rV1.body.result.instructions, listing.instructions, path);
  }

  // Explicit path takes precedence over header
  const pathV2Wins = await rpcReq(`${base}/mcp/v2`, 'initialize', initParams, {
    extraHeaders: { 'X-Heatshot-Mcp-Variant': 'v1' },
  });
  assert.equal(pathV2Wins.status, 200);
  assert.equal(pathV2Wins.body.result.instructions, v2Instructions);

  const pathV1Wins = await rpcReq(`${base}/mcp/v1`, 'initialize', initParams, {
    extraHeaders: { 'X-Heatshot-Mcp-Variant': 'v2' },
  });
  assert.equal(pathV1Wins.status, 200);
  assert.equal(pathV1Wins.body.result.instructions, listing.instructions);

  // Unknown or blank header value fails closed with HTTP 400 JSON error naming allowed variants
  for (const badHeader of ['v99', 'beta', '', '   ']) {
    const r = await rpcReq(`${base}/mcp`, 'initialize', initParams, {
      extraHeaders: { 'X-Heatshot-Mcp-Variant': badHeader },
    });
    assert.equal(r.status, 400, `header=${JSON.stringify(badHeader)}`);
    assert.equal(r.body.error.code, 'unknown_mcp_variant');
    assert.deepEqual(r.body.error.allowed, [...MCP_VARIANTS]);
    assert.match(r.body.error.message, /v1.*v2/);
  }
});

test('Web-standard handler.ts routes /mcp, /mcp/v2, header override, 400, and 404 identically', async (t) => {
  const api = await fakeApi(t);
  const prevApi = process.env.HEATSHOT_API_URL;
  process.env.HEATSHOT_API_URL = api.url;
  t.after(() => {
    if (prevApi === undefined) delete process.env.HEATSHOT_API_URL;
    else process.env.HEATSHOT_API_URL = prevApi;
  });

  const makeReq = (path, extraHeaders = {}) =>
    new Request(`https://api.heatshot.ai${path}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'mcp-protocol-version': '2025-11-25',
        authorization: KEY,
        ...extraHeaders,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });

  assert.equal((await handle(makeReq('/mcp'))).status, 200);
  assert.equal((await handle(makeReq('/mcp/v1'))).status, 200);
  assert.equal((await handle(makeReq('/mcp/v2'))).status, 200);
  assert.equal((await handle(makeReq('/mcp/v99'))).status, 404);
  const bad = await handle(makeReq('/mcp', { 'X-Heatshot-Mcp-Variant': 'nope' }));
  assert.equal(bad.status, 400);
  const badJson = await bad.json();
  assert.equal(badJson.error.code, 'unknown_mcp_variant');
  assert.deepEqual(badJson.error.allowed, ['v1', 'v2']);
});

test('x-heatshot-mcp-variant forwarding: omitted on v1 (byte-identical) and sent as v2 on v2', async (t) => {
  const { copy } = listingWithSyntheticV2();
  const api = await fakeApi(t, {
    'POST /v1/analyze': () => [200, { text: 'Design analysed.', analysis_id: 'an_000000000000000000000001' }],
    'GET /v1/findings/an_1': () => [200, { analysis_id: 'an_1', count: 0, by_category: {}, by_element: {} }],
  });
  const { base } = await startRouter(t, api.url, { listing: copy });

  // v1 via /mcp and /mcp/v1: x-heatshot-mcp-variant MUST be omitted
  await rpcReq(`${base}/mcp`, 'tools/call', { name: 'analyze_image', arguments: { image_url: 'https://x/a.png' } });
  const v1Bare = api.seen.findLast((x) => x.route === 'POST /v1/analyze');
  assert.equal(v1Bare.headers['x-heatshot-mcp-variant'], undefined);
  assert.equal(v1Bare.headers['x-heatshot-surface'], 'mcp');

  await rpcReq(`${base}/mcp/v1`, 'tools/call', { name: 'get_findings', arguments: { analysis_id: 'an_1' } });
  const v1Explicit = api.seen.findLast((x) => x.route === 'GET /v1/findings/an_1');
  assert.equal(v1Explicit.headers['x-heatshot-mcp-variant'], undefined);

  // v2 via /mcp/v2: x-heatshot-mcp-variant MUST be 'v2'
  await rpcReq(`${base}/mcp/v2`, 'tools/call', { name: 'analyze_image', arguments: { image_url: 'https://x/a.png' } });
  const v2Path = api.seen.findLast((x) => x.route === 'POST /v1/analyze');
  assert.equal(v2Path.headers['x-heatshot-mcp-variant'], 'v2');
  assert.equal(v2Path.headers['x-heatshot-surface'], 'mcp');

  // v2 via bare /mcp + X-Heatshot-Mcp-Variant header: x-heatshot-mcp-variant MUST be 'v2'
  await rpcReq(
    `${base}/mcp`,
    'tools/call',
    { name: 'get_findings', arguments: { analysis_id: 'an_1' } },
    { extraHeaders: { 'X-Heatshot-Mcp-Variant': 'v2' } }
  );
  const v2Header = api.seen.findLast((x) => x.route === 'GET /v1/findings/an_1');
  assert.equal(v2Header.headers['x-heatshot-mcp-variant'], 'v2');
});

test('variant overlays apply descriptions, nested inputSchema params, and JSON next_calls without mutating v1', async (t) => {
  const { copy, v2AnalyzeDesc } = listingWithSyntheticV2();
  const v1OrigDesc = copy.tools.find((x) => x.name === 'analyze_image').description;
  const v1OrigOverTime = copy.tools.find((x) => x.name === 'analyze_image').inputSchema.properties.over_time.description;
  const v1OrigPrioLabel = copy.tools.find((x) => x.name === 'analyze_image').inputSchema.properties.priorities.items.properties.label.description;

  const api = await fakeApi(t, {
    'POST /v1/uploads/link': () => [200, { upload_id: 'upl_zip_1', upload_url: 'https://u.example/put' }],
  });
  const { base } = await startRouter(t, api.url, { listing: copy });

  const v1Tools = (await rpcReq(`${base}/mcp`, 'tools/list')).body.result.tools;
  const v2Tools = (await rpcReq(`${base}/mcp/v2`, 'tools/list')).body.result.tools;

  const t1 = v1Tools.find((x) => x.name === 'analyze_image');
  const t2 = v2Tools.find((x) => x.name === 'analyze_image');

  assert.equal(t1.description, v1OrigDesc);
  assert.equal(t1.inputSchema.properties.over_time.description, v1OrigOverTime);
  assert.equal(t1.inputSchema.properties.priorities.items.properties.label.description, v1OrigPrioLabel);

  assert.equal(t2.description, v2AnalyzeDesc);
  assert.equal(t2.inputSchema.properties.over_time.description, 'V2 override for top-level over_time parameter.');
  assert.equal(
    t2.inputSchema.properties.priorities.items.properties.label.description,
    'V2 override for nested priorities.label parameter.'
  );

  // JSON next_calls override: v2 open_upload(file_type: 'zip') emits simulate_visit first; v1 stays unchanged
  const v1Up = (await rpcReq(`${base}/mcp`, 'tools/call', { name: 'open_upload', arguments: { file_type: 'zip' } })).body.result;
  assert.equal(v1Up.structuredContent.next_calls[0].name, 'analyze_image');

  const v2Up = (await rpcReq(`${base}/mcp/v2`, 'tools/call', { name: 'open_upload', arguments: { file_type: 'zip' } })).body.result;
  assert.equal(v2Up.structuredContent.next_calls[0].name, 'simulate_visit');
  assert.deepEqual(v2Up.structuredContent.next_calls[0].arguments, { local_survey_upload_id: 'upl_zip_1' });

  // Bad parameter path fails closed
  assert.throws(() => applyParamOverrides(t1.inputSchema, { 'does.not.exist': 'x' }), /matched no property/);
  assert.throws(() => createHeatshotMcpServer({ apiUrl: api.url, variant: 'v99' }), /unknown MCP variant/);
});

test('auth (401/429/shared cache), ChatGPT annotations, 2026-07-28 discovery, and SSE streaming parity on v2', async (t) => {
  const { copy, v2Instructions } = listingWithSyntheticV2();
  const slowAnswer = { text: 'Compared 2 versions on focus.', analysis_id: 'cmp_v2' };
  const api = await fakeApi(t, {
    'POST /v1/compare': () => new Promise((resolve) => setTimeout(() => resolve([200, slowAnswer]), 450)),
  });
  const { base } = await startRouter(t, api.url, { listing: copy, streamAfterMs: 80, beatMs: 100 });

  // 401 on /mcp/v2 relays WWW-Authenticate unchanged
  const unauth = await rpcReq(`${base}/mcp/v2`, 'tools/list', undefined, { auth: null });
  assert.equal(unauth.status, 401);
  assert.match(unauth.headers.get('www-authenticate') ?? '', /resource_metadata=/);

  // 429 on /mcp/v2 relays Retry-After unchanged
  const limited = await rpcReq(`${base}/mcp/v2`, 'tools/list', undefined, { auth: 'Bearer limited' });
  assert.equal(limited.status, 429);
  assert.equal(limited.headers.get('retry-after'), '42');

  // Resource-scoped 60s auth hash cache: repeated requests on the SAME resource path hit cache,
  // while distinct resource paths (`/mcp` vs `/mcp/v2`) check `/v1/whoami` with their own `x-heatshot-mcp-resource`.
  assert.equal((await rpcReq(`${base}/mcp`, 'tools/list')).status, 200);
  const afterFirstMcp = api.seen.filter((x) => x.route === 'GET /v1/whoami' && x.headers.authorization === KEY).length;
  assert.equal((await rpcReq(`${base}/mcp?profile=core`, 'tools/list')).status, 200);
  const afterSecondMcp = api.seen.filter((x) => x.route === 'GET /v1/whoami' && x.headers.authorization === KEY).length;
  assert.equal(afterSecondMcp, afterFirstMcp, 'same resource path (/mcp) must reuse the 60s credential cache');

  assert.equal((await rpcReq(`${base}/mcp/v2`, 'tools/list')).status, 200);
  const afterFirstV2 = api.seen.filter((x) => x.route === 'GET /v1/whoami' && x.headers.authorization === KEY).length;
  assert.equal((await rpcReq(`${base}/mcp/v2?profile=core`, 'tools/list')).status, 200);
  const afterSecondV2 = api.seen.filter((x) => x.route === 'GET /v1/whoami' && x.headers.authorization === KEY).length;
  assert.equal(afterSecondV2, afterFirstV2, 'same resource path (/mcp/v2) must reuse the 60s credential cache');

  // ChatGPT annotation split on /mcp/v2
  const gptTools = (
    await rpcReq(`${base}/mcp/v2`, 'tools/list', undefined, { extraHeaders: { 'user-agent': 'openai-mcp/1.0.0' } })
  ).body.result.tools;
  assert.equal(gptTools.find((x) => x.name === 'analyze_image').annotations.readOnlyHint, false);
  assert.equal(gptTools.find((x) => x.name === 'get_findings').annotations.readOnlyHint, true);

  // 2026-07-28 server/discover on /mcp/v2 serves v2 instructions
  const disc = await fetch(`${base}/mcp/v2`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      authorization: KEY,
      'mcp-protocol-version': '2026-07-28',
      'mcp-method': 'server/discover',
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 'd1',
      method: 'server/discover',
      params: {
        _meta: {
          'io.modelcontextprotocol/protocolVersion': '2026-07-28',
          'io.modelcontextprotocol/clientInfo': { name: 'claude-code', version: '2.1.322' },
          'io.modelcontextprotocol/clientCapabilities': {},
        },
      },
    }),
  });
  assert.equal(disc.status, 200);
  assert.equal((await disc.json()).result.instructions, v2Instructions);

  // SSE keep-alive streaming on slow /mcp/v2 tool call
  const sseResp = await fetch(`${base}/mcp/v2`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      authorization: KEY,
      'mcp-protocol-version': '2025-11-25',
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 9,
      method: 'tools/call',
      params: {
        name: 'compare_variants',
        arguments: { control: { analysis_id: 'an_1' }, variants: [{ analysis_id: 'an_2' }] },
      },
    }),
  });
  assert.equal(sseResp.status, 200);
  assert.match(sseResp.headers.get('content-type') ?? '', /^text\/event-stream/);
  const sseText = await sseResp.text();
  assert.match(sseText, /: measuring\n\n/);
  assert.match(sseText, /event: message\ndata: /);
  const cmpCall = api.seen.findLast((x) => x.route === 'POST /v1/compare');
  assert.equal(cmpCall.headers['x-heatshot-mcp-variant'], 'v2');
});

function runCliOnce(args, env = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI_PATH, ...args], {
      env: { ...process.env, ...env },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

test('CLI fails closed with non-zero exit naming valid variants on unknown --variant or HEATSHOT_MCP_VARIANT', async () => {
  for (const [args, env] of [
    [['--variant', 'v99', '--http'], {}],
    [['--variant=bogus', '--http'], {}],
    [['--variant', '--http'], {}],
    [['--variant'], {}],
    [['--http'], { HEATSHOT_MCP_VARIANT: 'v99' }],
    [['--http'], { HEATSHOT_MCP_VARIANT: '' }],
  ]) {
    const r = await runCliOnce(args, env);
    assert.notEqual(r.code, 0, JSON.stringify({ args, env }));
    assert.match(r.stderr, /v1, v2/, `${JSON.stringify({ args, env })}: ${r.stderr}`);
  }
});

test('CLI --http serves /mcp, /mcp/v1, /mcp/v2, 404 on /mcp/v99, and respects --variant / HEATSHOT_MCP_VARIANT', async (t) => {
  const api = await fakeApi(t, {
    'GET /v1/findings/an_1': () => [200, { analysis_id: 'an_1', count: 0, by_category: {}, by_element: {} }],
  });

  const spawnHttp = async (extraArgs, extraEnv = {}) => {
    const child = spawn(process.execPath, [CLI_PATH, '--http', '--port', '0', ...extraArgs], {
      env: { ...process.env, HEATSHOT_API_URL: api.url, ...extraEnv },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    t.after(() => child.kill('SIGKILL'));
    let stderr = '';
    const port = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`cli did not start: ${stderr}`)), 10_000);
      child.stderr.on('data', (chunk) => {
        stderr += chunk;
        const m = /http:\/\/127\.0\.0\.1:(\d+)\/mcp/.exec(stderr);
        if (m) {
          clearTimeout(timer);
          resolve(Number(m[1]));
        }
      });
      child.on('exit', (code) => {
        clearTimeout(timer);
        reject(new Error(`cli exited ${code}: ${stderr}`));
      });
    });
    return `http://127.0.0.1:${port}`;
  };

  // Default (--variant omitted -> /mcp defaults to v1; /mcp/v2 serves v2)
  const base1 = await spawnHttp([]);
  await rpcReq(`${base1}/mcp`, 'tools/call', { name: 'get_findings', arguments: { analysis_id: 'an_1' } });
  assert.equal(api.seen.findLast((x) => x.route === 'GET /v1/findings/an_1').headers['x-heatshot-mcp-variant'], undefined);
  await rpcReq(`${base1}/mcp/v2`, 'tools/call', { name: 'get_findings', arguments: { analysis_id: 'an_1' } });
  assert.equal(api.seen.findLast((x) => x.route === 'GET /v1/findings/an_1').headers['x-heatshot-mcp-variant'], 'v2');
  assert.equal((await rpcReq(`${base1}/mcp/v99`, 'tools/list')).status, 404);

  // --variant v2: bare /mcp defaults to v2, while /mcp/v1 still explicitly serves v1
  const base2 = await spawnHttp(['--variant', 'v2']);
  await rpcReq(`${base2}/mcp`, 'tools/call', { name: 'get_findings', arguments: { analysis_id: 'an_1' } });
  assert.equal(api.seen.findLast((x) => x.route === 'GET /v1/findings/an_1').headers['x-heatshot-mcp-variant'], 'v2');
  await rpcReq(`${base2}/mcp/v1`, 'tools/call', { name: 'get_findings', arguments: { analysis_id: 'an_1' } });
  assert.equal(api.seen.findLast((x) => x.route === 'GET /v1/findings/an_1').headers['x-heatshot-mcp-variant'], undefined);

  // HEATSHOT_MCP_VARIANT=v2 env var in --http mode
  const base3 = await spawnHttp([], { HEATSHOT_MCP_VARIANT: 'v2' });
  await rpcReq(`${base3}/mcp`, 'tools/call', { name: 'get_findings', arguments: { analysis_id: 'an_1' } });
  assert.equal(api.seen.findLast((x) => x.route === 'GET /v1/findings/an_1').headers['x-heatshot-mcp-variant'], 'v2');
});

test('CLI stdio mode respects HEATSHOT_MCP_VARIANT=v2 and forwards x-heatshot-mcp-variant: v2', async (t) => {
  const api = await fakeApi(t, {
    'GET /v1/findings/an_1': () => [200, { analysis_id: 'an_1', count: 0, by_category: {}, by_element: {} }],
  });
  const child = spawn(process.execPath, [CLI_PATH], {
    env: {
      ...process.env,
      HEATSHOT_API_URL: api.url,
      HEATSHOT_API_KEY: KEY.replace(/^Bearer /, ''),
      HEATSHOT_MCP_VARIANT: 'v2',
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  t.after(() => child.kill('SIGKILL'));

  const replies = [];
  let buf = '';
  const waitReply = (id) =>
    new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`timeout waiting for stdio id=${id}; got=${JSON.stringify(replies)}`)), 10_000);
      const check = () => {
        const hit = replies.find((m) => m.id === id);
        if (hit) {
          clearTimeout(timer);
          resolve(hit);
        }
      };
      child.stdout.on('data', (chunk) => {
        buf += chunk.toString('utf8');
        let nl;
        while ((nl = buf.indexOf('\n')) !== -1) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (line) replies.push(JSON.parse(line));
        }
        check();
      });
      check();
    });

  child.stdin.write(
    JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'stdio-test', version: '1' } },
    }) + '\n'
  );
  const initReply = await waitReply(1);
  assert.equal(initReply.result.serverInfo.name, 'Heatshot');

  child.stdin.write(
    JSON.stringify({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'get_findings', arguments: { analysis_id: 'an_1' } },
    }) + '\n'
  );
  const callReply = await waitReply(2);
  assert.equal(callReply.result.isError, undefined);
  assert.equal(api.seen.findLast((x) => x.route === 'GET /v1/findings/an_1').headers['x-heatshot-mcp-variant'], 'v2');
});

test('E-031 S-058: /mcp/core, ?profile=core, X-Heatshot-Mcp-Profile, fail-closed 400/404, and auth cache isolation across /mcp/v2 vs /mcp/core', async (t) => {
  const { createServer } = await import('node:http');
  const V2_TOKEN = 'Bearer hs-test-v2-only-aud';
  const CORE_TOKEN = 'Bearer hs-test-core-only-aud';
  const seen = [];
  const authApi = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const u = new URL(req.url, 'http://127.0.0.1');
    const route = `${req.method} ${u.pathname}`;
    seen.push({ route, headers: req.headers, body: raw ? JSON.parse(raw) : undefined });
    const resourcePath = req.headers['x-heatshot-mcp-resource'] ?? '/mcp';
    const auth = req.headers.authorization;
    const ok =
      auth === KEY ||
      (auth === V2_TOKEN && resourcePath === '/mcp/v2') ||
      (auth === CORE_TOKEN && resourcePath === '/mcp/core');
    if (!ok) {
      res.writeHead(401, {
        'content-type': 'application/json',
        'www-authenticate': `Bearer error="invalid_token", resource_metadata="https://api.heatshot.ai/.well-known/oauth-protected-resource${resourcePath}"`,
      });
      res.end(JSON.stringify({ error: { code: 'unauthorized', message: 'bad audience' } }));
      return;
    }
    if (route === 'GET /v1/whoami') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, kind: 'account', metered: true }));
      return;
    }
    if (route === 'POST /v1/analyze') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ text: 'Analysed.', analysis_id: 'an_1' }));
      return;
    }
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { code: 'not_found', message: route } }));
  });
  await new Promise((resolve) => authApi.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => authApi.close(resolve)));

  const apiUrl = `http://127.0.0.1:${authApi.address().port}`;
  const { base } = await startRouter(t, apiUrl);

  // Core profile returns 6 compact tools <= 20,000 JSON chars and <= 512 char instructions
  for (const [path, extraHeaders] of [
    ['/mcp/core', {}],
    ['/mcp/core/', {}],
    ['/mcp/core', { 'X-Heatshot-Mcp-Profile': 'core' }],
    ['/mcp/core?profile=core', { 'X-Heatshot-Mcp-Profile': 'core' }],
    ['/mcp?profile=core', {}],
    ['/mcp?profile=core', { 'X-Heatshot-Mcp-Profile': 'core' }],
    ['/mcp/v2?profile=core', {}],
    ['/mcp/v2?profile=core', { 'X-Heatshot-Mcp-Profile': 'core' }],
    ['/mcp', { 'X-Heatshot-Mcp-Profile': 'core' }],
  ]) {
    const r = await rpcReq(`${base}${path}`, 'tools/list', undefined, { extraHeaders });
    assert.equal(r.status, 200, `${path} ${JSON.stringify(extraHeaders)}`);
    const tools = r.body.result.tools;
    assert.equal(tools.length, 6, path);
    assert.ok(JSON.stringify(tools).length <= 20_000, path);
  }

  // Agreeing ?profile=full + X-Heatshot-Mcp-Profile: full returns full 19 tools
  const fullAgree = await rpcReq(`${base}/mcp?profile=full`, 'tools/list', undefined, {
    extraHeaders: { 'X-Heatshot-Mcp-Profile': 'full' },
  });
  assert.equal(fullAgree.status, 200);
  assert.equal(fullAgree.body.result.tools.length, 19);

  // Fail closed on invalid/blank/conflicting profiles (including /mcp/core + X-Heatshot-Mcp-Profile: full
  // and ?profile= + disagreeing/invalid X-Heatshot-Mcp-Profile header everywhere)
  for (const [path, extraHeaders] of [
    ['/mcp?profile=bogus', {}],
    ['/mcp?profile=', {}],
    ['/mcp/core?profile=full', {}],
    ['/mcp/core', { 'X-Heatshot-Mcp-Profile': 'full' }],
    ['/mcp/core', { 'X-Heatshot-Mcp-Profile': 'CORE' }],
    ['/mcp/core', { 'X-Heatshot-Mcp-Profile': 'bogus' }],
    ['/mcp/core', { 'X-Heatshot-Mcp-Profile': '' }],
    ['/mcp/core?profile=core', { 'X-Heatshot-Mcp-Profile': 'full' }],
    ['/mcp/core?profile=core', { 'X-Heatshot-Mcp-Profile': 'bogus' }],
    ['/mcp?profile=core', { 'X-Heatshot-Mcp-Profile': 'full' }],
    ['/mcp?profile=full', { 'X-Heatshot-Mcp-Profile': 'core' }],
    ['/mcp?profile=core', { 'X-Heatshot-Mcp-Profile': 'bogus' }],
    ['/mcp?profile=core', { 'X-Heatshot-Mcp-Profile': '' }],
    ['/mcp/v1?profile=core', { 'X-Heatshot-Mcp-Profile': 'full' }],
    ['/mcp/v2?profile=core', { 'X-Heatshot-Mcp-Profile': 'full' }],
    ['/mcp/v2?profile=core', { 'X-Heatshot-Mcp-Profile': 'bogus' }],
    ['/mcp', { 'X-Heatshot-Mcp-Profile': 'bogus' }],
    ['/mcp', { 'X-Heatshot-Mcp-Profile': '  ' }],
  ]) {
    const r = await rpcReq(`${base}${path}`, 'tools/list', undefined, { extraHeaders });
    assert.equal(r.status, 400, `${path} ${JSON.stringify(extraHeaders)}`);
    assert.equal(r.body.error.code, 'unknown_mcp_profile');
    assert.deepEqual(r.body.error.allowed, [...MCP_PROFILES]);
  }
  assert.equal((await rpcReq(`${base}/mcp/core/extra`, 'tools/list')).status, 404);
  assert.equal((await rpcReq(`${base}/MCP/core`, 'tools/list')).status, 404);

  // T3 security invariant: a token valid ONLY for /mcp/v2 caches under /mcp/v2 and MUST NOT bypass aud check on /mcp/core!
  assert.equal((await rpcReq(`${base}/mcp/v2`, 'tools/list', undefined, { auth: V2_TOKEN })).status, 200);
  const cross = await rpcReq(`${base}/mcp/core`, 'tools/list', undefined, {
    auth: V2_TOKEN,
    extraHeaders: { 'x-heatshot-mcp-resource': '/mcp/v2' }, // caller spoof MUST be ignored
  });
  assert.equal(cross.status, 401);
  assert.match(
    cross.headers.get('www-authenticate') ?? '',
    /\.well-known\/oauth-protected-resource\/mcp\/core/
  );
  // Conversely, a /mcp/core token works on /mcp/core and forwards x-heatshot-mcp-resource: /mcp/core on tool calls
  assert.equal((await rpcReq(`${base}/mcp/core`, 'tools/list', undefined, { auth: CORE_TOKEN })).status, 200);
  const callCore = await rpcReq(
    `${base}/mcp/core`,
    'tools/call',
    { name: 'analyze_image', arguments: { image_url: 'https://x/a.png' } },
    { auth: CORE_TOKEN }
  );
  assert.equal(callCore.status, 200);
  assert.equal(callCore.body.result.isError, undefined);
  assert.equal(seen.findLast((x) => x.route === 'POST /v1/analyze').headers['x-heatshot-mcp-resource'], '/mcp/core');
});

test('agent-metadata-policy.mjs passes with zero violations across EVERY registered variant and profile in listing.json', () => {
  const registeredVariants = new Set([...MCP_VARIANTS, ...Object.keys(listing.variants ?? {})]);
  const registeredProfiles = new Set([...MCP_PROFILES, ...Object.keys(listing.profiles ?? {})]);
  assert.ok(registeredVariants.has('v1') && registeredVariants.has('v2'));
  assert.ok(registeredProfiles.has('full') && registeredProfiles.has('core'));

  const walkSchema = (schema, out) => {
    if (!schema || typeof schema !== 'object') return;
    if (typeof schema.description === 'string') out.push(schema.description);
    for (const v of Object.values(schema.properties ?? {})) walkSchema(v, out);
    walkSchema(schema.items, out);
    for (const v of schema.anyOf ?? []) walkSchema(v, out);
  };

  for (const variant of registeredVariants) {
    for (const profile of registeredProfiles) {
      const resolved = resolveVariantListing(listing, variant, profile);
      const texts = [resolved.instructions, listing.refund_note];
      for (const tool of resolved.tools) {
        texts.push(tool.description);
        walkSchema(tool.inputSchema, texts);
      }
      for (const rules of Object.values(resolved.nextCalls ?? {})) {
        for (const rule of rules ?? []) {
          if (typeof rule.why === 'string') texts.push(rule.why);
        }
      }
      for (const text of texts) {
        assert.deepEqual(
          findAgentMetadataPolicyViolations(text),
          [],
          `variant ${variant} profile ${profile} failed agent-metadata-policy: ${text}`
        );
      }
    }
  }
});
