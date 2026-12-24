// The TypeScript MCP layer in front of a fake API: the handshake of every revision the reference serves, the tool list
// exactly as the API defines it (the contract snapshot), the five upfront tools, the description budget,
// the annotations, the sign-in relay, and each tool's thin call.
import assert from 'node:assert/strict';
import test from 'node:test';
import listing from '../src/listing.json' with { type: 'json' };
import { fakeApi, KEY, mcpServer, rpc } from './helpers.mjs';

const CAP = 2048;     // the reference's description budget (tests/helpers/description-budget.mjs)
const REVISIONS = ['2024-11-05', '2025-03-26', '2025-06-18', '2025-11-25'];   // its protocol-conformance test

test('the handshake of each revision the reference serves negotiates that revision and serves the instructions', async (t) => {
  const api = await fakeApi(t);
  const url = await mcpServer(t, api.url);
  for (const revision of REVISIONS) {
    const r = await rpc(url, 'initialize', { protocolVersion: revision, capabilities: {}, clientInfo: { name: 'test', version: '0' } }, { version: revision });
    assert.equal(r.status, 200, revision);
    assert.equal(r.body.result.protocolVersion, revision);
    assert.equal(r.body.result.instructions, listing.instructions);
    assert.equal(r.body.result.serverInfo.name, 'Heatshot');
  }
});

test('the tool list is the API\'s own definition (contract snapshot), within the budget, with the five tools upfront', async (t) => {
  const api = await fakeApi(t);
  const url = await mcpServer(t, api.url, { accounts: false });
  const { body } = await rpc(url, 'tools/list');
  const tools = body.result.tools;
  assert.deepEqual(tools.map((x) => x.name), listing.tools.map((x) => x.name));
  for (const tool of tools) {
    assert.deepEqual(tool, listing.tools.find((x) => x.name === tool.name), tool.name);   // the upfront marks included
    assert.ok(tool.description.length <= CAP, `${tool.name} ${tool.description.length}`);
  }
  assert.deepEqual(tools.filter((x) => x._meta?.['anthropic/alwaysLoad']).map((x) => x.name).sort(), [...listing.upfront].sort());
  assert.equal(listing.upfront.length, 5);
  assert.ok(listing.instructions.length <= CAP);
});

test('no setting changes the five upfront tools; with accounts on no description names a price, and each stays in the budget', async (t) => {
  const api = await fakeApi(t);
  process.env.HEATSHOT_MCP_UPFRONT = 'entry';                      // a forgotten value of the old setting
  t.after(() => { delete process.env.HEATSHOT_MCP_UPFRONT; });
  const url = await mcpServer(t, api.url, { accounts: true });
  const tools = (await rpc(url, 'tools/list')).body.result.tools;
  assert.deepEqual(tools.filter((x) => x._meta?.['anthropic/alwaysLoad']).map((x) => x.name).sort(), [...listing.upfront].sort());
  for (const tool of tools) {
    // the description as the API defines it, unchanged (send_feedback's refund disclosure needs the refund setting)
    assert.equal(tool.description, listing.tools.find((x) => x.name === tool.name).description, tool.name);
    assert.ok(tool.description.length <= CAP, tool.name);
  }
});

test('with accounts and refunds on, send_feedback alone ends with the refund disclosure (the Python server\'s rule)', async (t) => {
  const api = await fakeApi(t);
  const before = process.env[listing.refund_env];
  process.env[listing.refund_env] = '1';
  t.after(() => (before === undefined ? delete process.env[listing.refund_env] : (process.env[listing.refund_env] = before)));
  const tools = (await rpc(await mcpServer(t, api.url, { accounts: true }), 'tools/list')).body.result.tools;
  for (const tool of tools) {
    const base = listing.tools.find((x) => x.name === tool.name).description;
    assert.equal(tool.description, tool.name === 'send_feedback' ? `${base} ${listing.refund_note}` : base, tool.name);
  }
});

// as the reference's tests/mcp-tool-annotations.test.mjs: idempotentHint false where a repeat counts again (read-only
// or not, as its agent tool); none on the free reads; true on send_feedback (the parity spec's D5, a departure: a
// repeat replaces its one record); read-only all but four
const IDEMPOTENT_FALSE = new Set(['simulate_visit', 'step_simulation', 'analyze_image', 'analyze_url', 'compare_variants',
  'rank_preference', 'get_inspiration', 'submit_batch', 'open_upload', 'import_file', 'analyze_session', 'analyze_video']);
// queues a job; creates a record; queues a simulation or real-visit or video job (on every client)
const NOT_READ_ONLY = new Set(['simulate_visit', 'step_simulation', 'submit_batch', 'send_feedback', 'analyze_session', 'analyze_video']);

test('the annotations follow the reference\'s rule: read-only unless a job or a record, idempotentHint false where a repeat counts again', async (t) => {
  const api = await fakeApi(t);
  const tools = (await rpc(await mcpServer(t, api.url), 'tools/list')).body.result.tools;
  assert.equal(tools.length, 20);                // the 16 + simulate_visit (S-170) + analyze_session (S-173) + step_simulation (S-258) + analyze_video (S-092)
  assert.ok(tools.some((x) => x.name === 'simulate_visit'));
  assert.ok(tools.some((x) => x.name === 'step_simulation'));
  assert.ok(tools.some((x) => x.name === 'analyze_session'));
  for (const tool of tools) {
    const a = tool.annotations;
    assert.equal(a.readOnlyHint, !NOT_READ_ONLY.has(tool.name), tool.name);
    assert.equal(a.idempotentHint, IDEMPOTENT_FALSE.has(tool.name) ? false : tool.name === 'send_feedback' ? true : undefined, tool.name);
    assert.equal(a.destructiveHint, false, tool.name);
  }
});

test('a request without a working credential gets the API\'s own 401 and sign-in pointer, relayed as it is', async (t) => {
  const api = await fakeApi(t);
  const url = await mcpServer(t, api.url);
  for (const auth of [null, 'Bearer wrong']) {
    const r = await rpc(url, 'tools/list', undefined, { auth });
    assert.equal(r.status, 401);
    assert.match(r.headers.get('www-authenticate'), /resource_metadata="https:\/\/api\.example\/\.well-known\/oauth-protected-resource\/mcp"/);
  }
  assert.equal((await rpc(url, 'tools/list')).status, 200);
  const checks = api.seen.filter((x) => x.route === 'GET /v1/whoami' && x.headers.authorization === KEY).length;
  await rpc(url, 'tools/list');
  assert.equal(api.seen.filter((x) => x.route === 'GET /v1/whoami' && x.headers.authorization === KEY).length, checks);   // cached
});

test('an analysis is one call to the API\'s text answer, with the MCP defaults and the caller\'s credential', async (t) => {
  const api = await fakeApi(t, {
    'POST /v1/analyze': () => [200, { text: 'Design analysed as web.\nanalysis_id an_000000000000000000000001', analysis_id: 'an_000000000000000000000001', expires: 'x' }],
    'POST /v1/analyze-url': () => [200, { text: 'Page analysed.', pictures: [{ label: 'overlay of desktop screen 1', mime: 'image/png', b64: 'iVBORw0KGgo=' }], pictures_note: 'n',
                                           pictures_line: 'This is the heat map. Read it yourself, or use the numbers the tool gives. Pictures: overlay of desktop screen 1.' }],
  });
  const url = await mcpServer(t, api.url);
  const r = await rpc(url, 'tools/call', { name: 'analyze_image', arguments: { image_url: 'https://x/a.png', target_text: 'Buy' } });
  assert.equal(r.body.result.isError, undefined);
  assert.equal(r.body.result.content[0].text, 'Design analysed as web.\nanalysis_id an_000000000000000000000001');
  assert.equal(r.body.result.structuredContent, undefined);                       // text only: docs/SERVING.md §11
  const sent = api.seen.find((x) => x.route === 'POST /v1/analyze');
  // the heat map attached by default (run 1's H3, accepted 2026-11-21): renders overlay unless the call sets it
  assert.deepEqual(sent.body, { image_url: 'https://x/a.png', target_text: 'Buy', content_type: 'web', renders: 'overlay', answer: 'text' });
  assert.equal(sent.headers.authorization, KEY);
  const p = await rpc(url, 'tools/call', { name: 'analyze_url', arguments: { url: 'https://example.com' } });
  assert.deepEqual(api.seen.find((x) => x.route === 'POST /v1/analyze-url').body,
    { url: 'https://example.com', viewports: ['desktop', 'mobile'], max_screens: 2, renders: 'overlay', answer: 'text' });
  assert.deepEqual(p.body.result.content.map((c) => c.type), ['text', 'text', 'image']);
  // the line before the pictures is the API's own (pictures_line), the same words the Python server gives
  assert.equal(p.body.result.content[1].text, 'This is the heat map. Read it yourself, or use the numbers the tool gives. Pictures: overlay of desktop screen 1.');
  await rpc(url, 'tools/call', { name: 'analyze_image', arguments: { image_url: 'https://x/a.png', renders: 'none' } });
  assert.equal(api.seen.filter((x) => x.route === 'POST /v1/analyze').at(-1).body.renders, 'none');   // a call's own choice stands
});

test('a JSON tool relays the API\'s body bytes unchanged (a whole-number float, non-ASCII text) and its value', async (t) => {
  const { default: samples } = await import('./json-answers.json', { with: { type: 'json' } });
  const body = samples[0].text;                                   // the bytes the API and the Python server write
  const api = await fakeApi(t, { 'GET /v1/findings/an_1': () => [200, null, {}, body] });
  const r = await rpc(await mcpServer(t, api.url), 'tools/call', { name: 'get_findings', arguments: { analysis_id: 'an_1' } });
  assert.equal(r.body.result.content[0].text, body);
  assert.ok(body.includes('"share":12.0') && body.includes('Café – Über uns 🚀'));
  // the API's JSON bytes stay the text (a re-serialisation would print 12.0 as 12 and could escape the UTF-8); the
  // structured content is the parsed value with the tool's next calls added by the layer from the listing's rules (an
  // API body that carries `next_calls` itself keeps them as they are)
  assert.deepEqual(r.body.result.structuredContent, { ...JSON.parse(body), next_calls: [
    { name: 'get_analysis', arguments: { analysis_id: 'an_1' }, why: r.body.result.structuredContent.next_calls[0].why },
  ] });
});

test('every JSON tool\'s structured content carries the next calls the Python server gives (the exported cases)', async (t) => {
  const { default: samples } = await import('./json-answers.json', { with: { type: 'json' } });
  const cases = samples.filter((s) => s.tool);
  assert.ok(cases.length >= 5);
  const routes = { get_findings: 'GET /v1/findings/an_1', get_job: (a) => `GET /v1/jobs/${a.job_id}`,
                   open_upload: 'POST /v1/uploads/link', get_credits: 'GET /v1/credits', list_elements: 'POST /v1/elements',
                   get_inspiration: 'POST /v1/inspiration' };
  for (const c of cases) {
    const route = typeof routes[c.tool] === 'function' ? routes[c.tool](c.arguments) : routes[c.tool];
    const body = c.tool === 'get_inspiration' || c.tool === 'list_elements'
      ? () => [200, c.tool === 'get_inspiration' ? { text: c.text } : JSON.parse(c.text)]
      : () => [200, null, {}, c.text];
    const api = await fakeApi(t, { [route]: body });
    const r = (await rpc(await mcpServer(t, api.url), 'tools/call', { name: c.tool, arguments: c.arguments })).body.result;
    assert.ok(!r.isError, `${c.tool}: ${r.content?.[0]?.text}`);
    if (c.tool === 'list_elements') {
      // a text answer with no picture: the text, and the text with its next calls as structured content
      const v = JSON.parse(c.text);
      assert.equal(r.content[0].text, v.text);
      assert.deepEqual(r.structuredContent, { text: v.text, next_calls: c.structured.next_calls });
      continue;
    }
    assert.equal(r.content[0].text, c.text, c.tool);                       // the API's bytes, unchanged
    assert.deepEqual(r.structuredContent, c.structured, c.tool);           // its value and the same next calls
  }
  // an API body that already carries next_calls keeps them (the layer adds none of its own)
  const own = '{"analysis_id":"an_1","next_calls":[]}';
  const api = await fakeApi(t, { 'GET /v1/findings/an_1': () => [200, null, {}, own] });
  const r = (await rpc(await mcpServer(t, api.url), 'tools/call', { name: 'get_findings', arguments: { analysis_id: 'an_1' } })).body.result;
  assert.equal(r.content[0].text, own);
  assert.deepEqual(r.structuredContent, { analysis_id: 'an_1', next_calls: [] });
});

test('an analysis\'s next calls: structured content only with no picture (DDR-010), the text always first', async (t) => {
  const next = [{ name: 'compare_variants', arguments: { control: { analysis_id: 'an_1' }, variants: [{ upload_id: '<the next version\'s upload_id>' }] }, why: 'the next version against the one you keep.' }];
  const withPics = { text: 'Focus 41/100.', analysis_id: 'an_1', next_calls: next, pictures_line: 'This is the heat map.',
                     pictures: [{ label: 'overlay of the design', mime: 'image/jpeg', b64: '/9j/4AAQ' }] };
  const api = await fakeApi(t, {
    'POST /v1/analyze': (b) => [200, b.renders === 'none' ? { text: 'Focus 41/100.', analysis_id: 'an_1', next_calls: next } : withPics],
    'POST /v1/rank': () => [200, { text: 'Preference ranking.' }],
  });
  const url = await mcpServer(t, api.url);
  const a = (await rpc(url, 'tools/call', { name: 'analyze_image', arguments: { image_url: 'https://x/a.png' } })).body.result;
  assert.deepEqual(a.content.map((c) => c.type), ['text', 'text', 'image']);
  assert.equal(a.structuredContent, undefined);        // beside a picture, never: Claude Code would hide text and picture
  const b = (await rpc(url, 'tools/call', { name: 'analyze_image', arguments: { image_url: 'https://x/a.png', renders: 'none' } })).body.result;
  assert.deepEqual(b.content, [{ type: 'text', text: 'Focus 41/100.' }]);
  assert.deepEqual(b.structuredContent, { text: 'Focus 41/100.', analysis_id: 'an_1', next_calls: next });
  const c = (await rpc(url, 'tools/call', { name: 'rank_preference', arguments: { variants: [{ image_url: 'https://x/a.png' }, { image_url: 'https://x/b.png' }] } })).body.result;
  assert.equal(c.structuredContent, undefined);        // no next calls from the API: the text alone, as before
});

test('an API refusal reaches the agent as code, message, fix and whether repeating helps', async (t) => {
  const api = await fakeApi(t, {
    'GET /v1/findings/an_x': () => [404, { error: { code: 'unknown_analysis', message: 'unknown or expired analysis_id', fix: 'run analyze_image again.', retryable: false } }],
  });
  const r = await rpc(await mcpServer(t, api.url), 'tools/call', { name: 'get_findings', arguments: { analysis_id: 'an_x' } });
  assert.equal(r.body.result.isError, true);
  assert.equal(r.body.result.content[0].text, 'unknown_analysis: unknown or expired analysis_id\nFix: run analyze_image again.\nRepeating this call unchanged will not help.');
});

test('arguments are checked against the schema before any call, naming each problem', async (t) => {
  const api = await fakeApi(t);
  const url = await mcpServer(t, api.url);
  const r = await rpc(url, 'tools/call', { name: 'analyze_image', arguments: { image_url: 3, type: 'web' } });
  assert.equal(r.body.result.isError, true);
  assert.match(r.body.result.content[0].text, /^bad_arguments: analyze_image: image_url must be string; type is not an argument of this tool.\nFix: analyze_image \{"content_type": "web"\} \(image_url left out \(wrong value\); type is content_type\)\nRepeating this call unchanged will not help\.$/);
  assert.equal(api.seen.filter((x) => x.route === 'POST /v1/analyze').length, 0);
});

test('argument refusals are word for word the Python server\'s (the exported cases)', async () => {
  const { refusal } = await import('../dist/validate.js');
  const { default: cases } = await import('./argument-errors.json', { with: { type: 'json' } });
  const schemas = Object.fromEntries(listing.tools.map((t) => [t.name, t.inputSchema]));
  assert.ok(cases.length >= 10);
  // a valid call (text null) is refused by neither server; the teaching cases (S-171) are refused by both alike
  for (const c of cases) {
    const args = { ...c.arguments };
    if (c.after) {                                           // a long list: `after` = [argument, item, how often it stands first]
      const [name, item, times] = c.after;
      args[name] = [...Array(times).fill(item), ...args[name]];
    }
    assert.equal(refusal(c.tool, schemas[c.tool], args, listing.aliases) ?? null, c.text, JSON.stringify(c.arguments));
  }
});

test('each API call names its tool and argument shape (never values); the layer\'s own refusals go to the refusal log', async (t) => {
  const api = await fakeApi(t, {
    'GET /v1/findings/an_1': () => [200, { analysis_id: 'an_1' }],
    'POST /v1/mcp/refusals': () => [202, { ok: true }],
  });
  const url = await mcpServer(t, api.url);
  await rpc(url, 'tools/call', { name: 'get_findings', arguments: { analysis_id: 'an_1' } });
  const call = api.seen.find((x) => x.route === 'GET /v1/findings/an_1');
  assert.equal(call.headers['x-heatshot-tool'], 'get_findings');
  assert.equal(call.headers['x-heatshot-arguments'], 'analysis_id:string');
  assert.equal(call.headers['x-heatshot-surface'], 'mcp');
  await rpc(url, 'tools/call', { name: 'analyze_url', arguments: { page: 'https://private.example/secret', screens: 2 } });
  for (let i = 0; i < 50 && !api.seen.some((x) => x.route === 'POST /v1/mcp/refusals'); i++) await new Promise((r) => setTimeout(r, 10));
  const logged = api.seen.find((x) => x.route === 'POST /v1/mcp/refusals');
  assert.deepEqual(logged.body, { tool: 'analyze_url', code: 'bad_arguments', client: 'node', arguments: { page: 'string', screens: 'integer' } });   // client: the User-Agent of a stateless request
  assert.ok(!JSON.stringify(logged).includes('private.example'));
});

test('the Claude Code opening at revision 2026-07-28 is served in that revision, in the Python server\'s content (the captured requests, replayed)', async (t) => {
  const { default: opening } = await import('./claude-code-opening.json', { with: { type: 'json' } });
  const api = await fakeApi(t, {
    'POST /v1/mcp/refusals': () => [202, { ok: true }],
    'GET /v1/findings/an_1': () => [200, { analysis_id: 'an_1' }],
  });
  const url = await mcpServer(t, api.url);
  const send = async (req) => {
    const r = await fetch(url, { method: 'POST', headers: { ...req.headers, authorization: KEY }, body: JSON.stringify(req.body) });
    assert.equal(r.status, 200, req.body.method);
    return (await r.json()).result;
  };
  const [discover, list, call] = opening.requests;
  // no credential: the API's 401 with its sign-in pointer, as on the 2025-era path (the client starts sign-in from it)
  const anon = await fetch(url, { method: 'POST', headers: discover.headers, body: JSON.stringify(discover.body) });
  assert.equal(anon.status, 401);
  assert.match(anon.headers.get('www-authenticate') ?? '', /resource_metadata=/);
  const d = await send(discover);
  assert.deepEqual(d.supportedVersions, ['2026-07-28']);
  assert.equal(d.instructions, opening.expected.instructions);
  assert.ok(d.capabilities.tools);
  const tools = (await send(list)).tools;
  assert.deepEqual(tools.map((x) => x.name), opening.expected.tools);
  for (const tool of tools) {                        // each definition as exported, the five upfront marks included
    assert.deepEqual(tool, listing.tools.find((x) => x.name === tool.name), tool.name);
  }
  const res = await send(call);
  assert.equal(res.isError, true);
  assert.deepEqual(res.content.map((c) => c.text), [opening.expected.call_text]);
  // the refusal log and the API calls name the client from the request's own clientInfo (there is no initialize)
  for (let i = 0; i < 50 && !api.seen.some((x) => x.route === 'POST /v1/mcp/refusals'); i++) await new Promise((r) => setTimeout(r, 10));
  assert.equal(api.seen.find((x) => x.route === 'POST /v1/mcp/refusals').body.client, opening.expected.client);
  await send({ headers: { ...call.headers, 'mcp-name': 'get_findings' },
               body: { ...call.body, params: { ...call.body.params, name: 'get_findings', arguments: { analysis_id: 'an_1' } } } });
  const findings = api.seen.find((x) => x.route === 'GET /v1/findings/an_1');
  assert.equal(findings.headers['x-heatshot-client'], 'claude-code/2.1.322');
  // a 2025-era client is served as before
  assert.equal((await rpc(url, 'initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'c', version: '1' } })).body.result.protocolVersion, '2025-11-25');
});

test('an outside service busy for now: the API\'s 503 becomes the Python server\'s text, word for word (the exported cases)', async (t) => {
  const { default: cases } = await import('./busy-answers.json', { with: { type: 'json' } });
  const byWhat = Object.fromEntries(cases.map((c) => [c.what, c]));
  const answer = (c) => () => [c.status, c.body, { 'retry-after': c.retry_after }];
  const api = await fakeApi(t, {
    'POST /v1/analyze': answer(byWhat['the storage']),
    'POST /v1/analyze-url': answer(byWhat['the page renderer']),
  });
  const url = await mcpServer(t, api.url);
  for (const [tool, args, what] of [
    ['analyze_image', { image_url: 'https://x/a.png' }, 'the storage'],
    ['analyze_url', { url: 'https://example.com' }, 'the page renderer'],
  ]) {
    const r = (await rpc(url, 'tools/call', { name: tool, arguments: args })).body.result;
    assert.equal(r.isError, true, tool);
    assert.deepEqual(r.content.map((c) => c.text), [byWhat[what].text], tool);
    assert.doesNotMatch(byWhat[what].text, /credit|cost|charge/i);
  }
  assert.ok(!api.seen.some((x) => x.route === 'POST /v1/mcp/refusals'));     // the layer logs only its own refusals
});

test('get_inspiration answers as the Python tool does: the examples as pictures after the text, or the JSON when there are none', async (t) => {
  const noneBody = '{"examples":[],"images_expire_in_s":3600,"note":"café"}';
  const textForm = { text: '{"examples":[{"id":"x1","product":"Acme"},{"id":"x2"}]}',
                     thinking: 'A suggested way to read these: reverse-engineer each one as its designer would explain it.',
                     pictures_line: 'The examples as pictures, reduced, in the order above:',
                     pictures: [{ label: 'Example 1 of 2: Acme · pricing', mime: 'image/jpeg', b64: '/9j/4AAQ' },
                                { label: 'Example 2 of 2: x2', mime: 'image/jpeg', b64: '/9j/4AAR' }] };
  const api = await fakeApi(t, {
    'POST /v1/inspiration': (body) => [200, body.kind === 'none' ? { text: noneBody } : textForm],
  });
  const url = await mcpServer(t, api.url);
  const a = (await rpc(url, 'tools/call', { name: 'get_inspiration', arguments: { kind: 'pricing' } })).body.result;
  assert.equal(api.seen.find((x) => x.route === 'POST /v1/inspiration').body.answer, 'text');   // always the MCP form
  assert.deepEqual(a.content.map((c) => c.type), ['text', 'text', 'text', 'text', 'image', 'text', 'image']);
  assert.deepEqual(a.content.filter((c) => c.type === 'text').map((c) => c.text),
    [textForm.text, textForm.thinking, textForm.pictures_line, 'Example 1 of 2: Acme · pricing', 'Example 2 of 2: x2']);
  assert.deepEqual(a.content.filter((c) => c.type === 'image').map((c) => [c.data, c.mimeType]), [['/9j/4AAQ', 'image/jpeg'], ['/9j/4AAR', 'image/jpeg']]);
  assert.equal(a.structuredContent, undefined);        // beside pictures, text only (Claude Code shows structuredContent instead)
  const b = (await rpc(url, 'tools/call', { name: 'get_inspiration', arguments: { kind: 'none' } })).body.result;
  assert.equal(b.content[0].text, noneBody);           // no examples: the API's JSON bytes and their value, with next calls
  const { next_calls: nc, ...value } = b.structuredContent;
  assert.deepEqual(value, JSON.parse(noneBody));
  assert.deepEqual(nc.map((x) => x.name), ['analyze_image']);   // no analysis_id asked with: the screen being built, measured
});

test('on Vercel the caller\'s address (x-forwarded-for, first value) reaches the API on the check and on each call', async (t) => {
  const api = await fakeApi(t, { 'GET /v1/findings/an_1': () => [200, { analysis_id: 'an_1' }] });
  Object.assign(process.env, { VERCEL: '1', HEATSHOT_API_URL: api.url, VISION_INTERNAL_SECRET: 'test-secret' });   // a deployment
  t.after(() => { delete process.env.VERCEL; delete process.env.HEATSHOT_API_URL; delete process.env.VISION_INTERNAL_SECRET; });
  const url = await mcpServer(t, api.url);
  const headers = { 'content-type': 'application/json', accept: 'application/json, text/event-stream',
                    'mcp-protocol-version': '2025-11-25', authorization: 'Bearer other-key-for-a-fresh-check',
                    'x-forwarded-for': '203.0.113.7, 10.0.0.1' };
  await fetch(url, { method: 'POST', headers, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) });
  const check = api.seen.findLast((x) => x.route === 'GET /v1/whoami');
  assert.equal(check.headers['x-forwarded-for'], '203.0.113.7');
  headers.authorization = KEY;
  await fetch(url, { method: 'POST', headers, body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call',
    params: { name: 'get_findings', arguments: { analysis_id: 'an_1' } } }) });
  assert.equal(api.seen.find((x) => x.route === 'GET /v1/findings/an_1').headers['x-forwarded-for'], '203.0.113.7');
});

test('off Vercel a caller-sent x-forwarded-for is never passed on', async (t) => {
  delete process.env.VERCEL;
  const api = await fakeApi(t, { 'GET /v1/findings/an_1': () => [200, { analysis_id: 'an_1' }] });
  const url = await mcpServer(t, api.url);
  const headers = { 'content-type': 'application/json', accept: 'application/json, text/event-stream',
                    'mcp-protocol-version': '2025-11-25', authorization: 'Bearer a-third-key-for-a-fresh-check',
                    'x-forwarded-for': '198.51.100.9' };
  await fetch(url, { method: 'POST', headers, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) });
  assert.equal(api.seen.findLast((x) => x.route === 'GET /v1/whoami').headers['x-forwarded-for'], undefined);
});

test('the API\'s 429 on the credential check is relayed as a 429 with its body and Retry-After, not a 503', async (t) => {
  const api = await fakeApi(t);
  const r = await rpc(await mcpServer(t, api.url), 'tools/list', undefined, { auth: 'Bearer limited' });
  assert.equal(r.status, 429);
  assert.equal(r.headers.get('retry-after'), '42');
  assert.equal(r.body.error.code, 'rate_limited');
});

test('a tool call the API limits says when repeating helps', async (t) => {
  const api = await fakeApi(t, {
    'GET /v1/findings/an_1': () => [429, { error: { code: 'rate_limited', message: 'over this key\'s read limit' } }, { 'retry-after': '7' }],
  });
  const r = await rpc(await mcpServer(t, api.url), 'tools/call', { name: 'get_findings', arguments: { analysis_id: 'an_1' } });
  assert.equal(r.body.result.isError, true);
  assert.equal(r.body.result.content[0].text, "rate_limited: over this key's read limit\nSafe to repeat after 7 s.");
});

test('the caller\'s address is signed for the API with the purpose key, as the API checks it (the same vector)', async (t) => {
  const { senderHeaders } = await import('../dist/sender.js');
  const h = senderHeaders('203.0.113.7', 'test-secret', 29700000 * 60_000 + 30_000);
  assert.deepEqual(h, { 'x-heatshot-sender': '203.0.113.7|29700000',
    'x-heatshot-sender-sig': '846d299a3a3a66930da79c77f770258132749ed4eb2f9c0cc1d5ea9812adb8d4' });   // service/accounts/tests/test_sender.py
  assert.deepEqual(senderHeaders('203.0.113.7', ''), {});                       // no secret: no header
  assert.deepEqual(senderHeaders(undefined, 'test-secret'), {});
  const api = await fakeApi(t, { 'GET /v1/findings/an_1': () => [200, { analysis_id: 'an_1' }] });
  Object.assign(process.env, { VERCEL: '1', HEATSHOT_API_URL: api.url, VISION_INTERNAL_SECRET: 'test-secret' });
  t.after(() => { delete process.env.VERCEL; delete process.env.HEATSHOT_API_URL; delete process.env.VISION_INTERNAL_SECRET; });
  const url = await mcpServer(t, api.url);
  const headers = { 'content-type': 'application/json', accept: 'application/json, text/event-stream',
                    'mcp-protocol-version': '2025-11-25', authorization: KEY, 'x-forwarded-for': '203.0.113.7' };
  await fetch(url, { method: 'POST', headers, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call',
    params: { name: 'get_findings', arguments: { analysis_id: 'an_1' } } }) });
  const call = api.seen.find((x) => x.route === 'GET /v1/findings/an_1');
  const [address, minute] = call.headers['x-heatshot-sender'].split('|');
  assert.equal(address, '203.0.113.7');
  assert.ok(Math.abs(Number(minute) - Math.floor(Date.now() / 60_000)) <= 1);
  assert.match(call.headers['x-heatshot-sender-sig'], /^[0-9a-f]{64}$/);
});

test('on Vercel the layer refuses to start without its API binding or its signing secret (and says which)', async () => {
  const { createHeatshotMcpServer, deploymentProblems } = await import('../dist/server.js');
  assert.deepEqual(deploymentProblems({}), []);                                         // a local layer: neither needed
  assert.deepEqual(deploymentProblems({ VERCEL: '1', HEATSHOT_API_URL: 'http://api', VISION_INTERNAL_SECRET: 's' }), []);
  assert.equal(deploymentProblems({ VERCEL: '1', VISION_INTERNAL_SECRET: 's' }).length, 1);
  assert.equal(deploymentProblems({ VERCEL: '1', HEATSHOT_API_URL: ' ', VISION_INTERNAL_SECRET: '' }).length, 2);
  const errors = [];
  const original = console.error;
  console.error = (...a) => errors.push(a.join(' '));
  try {
    assert.throws(() => createHeatshotMcpServer({ env: { VERCEL: '1', VISION_INTERNAL_SECRET: 'never-printed' } }),
      /refusing to start: HEATSHOT_API_URL is not set/);
    assert.throws(() => createHeatshotMcpServer({ env: { VERCEL: '1', HEATSHOT_API_URL: 'http://api' } }),
      /VISION_INTERNAL_SECRET is not set/);
  } finally {
    console.error = original;
  }
  assert.ok(errors.some((e) => e.includes('refusing to start')) && !errors.join(' ').includes('never-printed'));
});

test('standalone / self-hosted mode starts cleanly even when VERCEL=1 without VISION_INTERNAL_SECRET or HEATSHOT_API_URL', async (t) => {
  const { createHeatshotMcpServer, deploymentProblems } = await import('../dist/server.js');
  assert.deepEqual(deploymentProblems({ VERCEL: '1' }, { standalone: true }), []);
  assert.deepEqual(deploymentProblems({ VERCEL: '1', HEATSHOT_STANDALONE: '1' }), []);
  assert.deepEqual(deploymentProblems({ VERCEL: '1', HEATSHOT_SELF_HOSTED: '1' }), []);

  // Security F3: explicit standalone: false (hosted Vercel serve.ts) MUST fail closed even when
  // HEATSHOT_STANDALONE=1 or HEATSHOT_SELF_HOSTED=1 is set in the environment!
  assert.equal(deploymentProblems({ VERCEL: '1', HEATSHOT_STANDALONE: '1' }, { standalone: false }).length, 2);
  assert.equal(deploymentProblems({ VERCEL: '1', HEATSHOT_SELF_HOSTED: '1', HEATSHOT_API_URL: 'http://api' }, { standalone: false }).length, 1);
  const origErr = console.error;
  console.error = () => {};
  try {
    assert.throws(
      () => createHeatshotMcpServer({ standalone: false, env: { VERCEL: '1', HEATSHOT_STANDALONE: '1' } }),
      /refusing to start: HEATSHOT_API_URL is not set.*VISION_INTERNAL_SECRET is not set/,
    );
    assert.throws(
      () => createHeatshotMcpServer({ standalone: false, env: { VERCEL: '1', HEATSHOT_SELF_HOSTED: '1', HEATSHOT_API_URL: 'http://api' } }),
      /VISION_INTERNAL_SECRET is not set/,
    );
  } finally {
    console.error = origErr;
  }

  // Creating a standalone server with VERCEL=1 and no HEATSHOT_API_URL / VISION_INTERNAL_SECRET succeeds
  // and never forwards untrusted x-forwarded-for headers.
  const api = await fakeApi(t, { 'GET /v1/findings/an_1': () => [200, { analysis_id: 'an_1' }] });
  const runtime = createHeatshotMcpServer({
    apiUrl: api.url,
    standalone: true,
    env: { VERCEL: '1' },
  });
  const port = await runtime.startHttp({ port: 0, host: '127.0.0.1' });
  t.after(() => runtime.stop());
  const r = await fetch(`http://127.0.0.1:${port}/mcp`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      'mcp-protocol-version': '2025-11-25',
      authorization: KEY,
      'x-forwarded-for': '203.0.113.99',
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'get_findings', arguments: { analysis_id: 'an_1' } },
    }),
  });
  assert.equal(r.status, 200);
  const call = api.seen.find((x) => x.route === 'GET /v1/findings/an_1');
  assert.ok(call);
  assert.equal(call.headers['x-heatshot-sender'], undefined);
  assert.equal(call.headers['x-forwarded-for'], undefined);
});

test('a client named outside Latin-1 is named in printable ASCII, and the call runs (never "service unreachable")', async (t) => {
  const { clientName } = await import('../dist/server.js');
  const { headerSafe } = await import('../dist/api.js');
  assert.equal(clientName({ name: 'клиент', version: '1' }), undefined);                // the user-agent stands in
  assert.equal(clientName({ name: 'cursor ✨', version: '1.2\u0007' }), 'cursor/1.2');
  assert.equal(clientName({ name: 'openai-mcp (ChatGPT)', version: '1.0.0' }), 'openai-mcp/1.0.0 (ChatGPT)');
  assert.equal(clientName({ name: 'openai-mcp/1.0.0', version: '1.0.0' }), 'openai-mcp/1.0.0');
  assert.equal(clientName({ name: 'openai-mcp (Codex)', version: '1.0.0' }), 'openai-mcp/1.0.0 (Codex)');
  assert.equal(headerSafe('x'.repeat(200)).length, 120);
  const api = await fakeApi(t, { 'GET /v1/findings/an_1': () => [200, { analysis_id: 'an_1' }] });
  const url = await mcpServer(t, api.url);
  const { default: opening } = await import('./claude-code-opening.json', { with: { type: 'json' } });
  const [, , call] = opening.requests;
  const meta = { ...call.body.params._meta, 'io.modelcontextprotocol/clientInfo': { name: 'клиент', version: '1' } };
  const r = await fetch(url, { method: 'POST', headers: { ...call.headers, 'mcp-name': 'get_findings', authorization: KEY },
    body: JSON.stringify({ ...call.body, params: { name: 'get_findings', arguments: { analysis_id: 'an_1' }, _meta: meta } }) });
  const res = (await r.json()).result;
  assert.notEqual(res.isError, true, JSON.stringify(res));
  const seen = api.seen.find((x) => x.route === 'GET /v1/findings/an_1');
  assert.ok(!/[^\x20-\x7e]/.test(seen.headers['x-heatshot-client'] ?? ''));
});

test('a credential refused during a call: a tool error with the API\'s words, and the next request is checked again (401)', async (t) => {
  let revoked = false;
  const api = await fakeApi(t, {
    'GET /v1/findings/an_1': () => (revoked
      ? [401, { error: { code: 'invalid_api_key', message: 'This Heatshot API key is invalid or revoked. Fix: create a new key.' } },
         { 'www-authenticate': 'Bearer resource_metadata="https://api.example/.well-known/oauth-protected-resource/mcp"' }]
      : [200, { analysis_id: 'an_1' }]),
  });
  const url = await mcpServer(t, api.url);
  assert.equal((await rpc(url, 'tools/list')).status, 200);                             // checked, and cached
  revoked = true;
  const whoamis = () => api.seen.filter((x) => x.route === 'GET /v1/whoami').length;
  const before = whoamis();
  const r = await rpc(url, 'tools/call', { name: 'get_findings', arguments: { analysis_id: 'an_1' } });
  assert.equal(r.status, 200);                                                          // the reference's practice
  assert.equal(r.body.result.isError, true);
  assert.match(r.body.result.content[0].text, /^invalid_api_key: This Heatshot API key is invalid or revoked/);
  await rpc(url, 'tools/list');
  assert.equal(whoamis(), before + 1);                                                  // not answered from the cache
});

test('the layer names its package version in serverInfo (the services gate tells it from the Python server by it)', async (t) => {
  const { readFileSync } = await import('node:fs');
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  assert.ok(pkg.version);
  const api = await fakeApi(t);
  const r = await rpc(await mcpServer(t, api.url), 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'gate', version: '1' } });
  assert.equal(r.body.result.serverInfo.version, pkg.version);
});

// ------------------------------------------------------------------------------------------------ hints per client
// ChatGPT reads readOnlyHint by OpenAI's definitions (the founder, 2026-11-15): the tools that spend credits or keep
// what they are sent are served with readOnlyHint false there; every other client, and any client we cannot place,
// gets today's listing byte for byte (mcp/src/client.ts, service/mcp_server.py chatgpt_annotations).
const { isChatGptClient, namesChatGpt } = await import('../dist/client.js');
const OPENING_2026 = (name, ua) => ({
  headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'mcp-protocol-version': '2026-07-28',
             'mcp-method': 'tools/list', authorization: KEY, ...(ua !== undefined ? { 'user-agent': ua } : {}) },
  body: { jsonrpc: '2.0', id: 0, method: 'tools/list', params: { _meta: {
    'io.modelcontextprotocol/protocolVersion': '2026-07-28',
    ...(name !== undefined ? { 'io.modelcontextprotocol/clientInfo': { name, version: '1.0.0' } } : {}),
    'io.modelcontextprotocol/clientCapabilities': {} } } },
});
async function listAs(url, { era, name, ua }) {
  if (era === 2026) {
    const req = OPENING_2026(name, ua);
    const r = await fetch(url, { method: 'POST', headers: req.headers, body: JSON.stringify(req.body) });
    assert.equal(r.status, 200);
    return JSON.stringify((await r.json()).result.tools);
  }
  const headers = { 'content-type': 'application/json', accept: 'application/json, text/event-stream',
                    'mcp-protocol-version': '2025-11-25', authorization: KEY, ...(ua !== undefined ? { 'user-agent': ua } : {}) };
  const r = await fetch(url, { method: 'POST', headers, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) });
  assert.equal(r.status, 200);
  return JSON.stringify((await r.json()).result.tools);
}
const TODAY = JSON.stringify(listing.tools);        // the listing as exported, byte for byte (what every client got)

test('ChatGPT (both eras, and by its User-Agent alone) is served readOnlyHint false on the tools that spend or keep, the rest as is', async (t) => {
  const url = await mcpServer(t, (await fakeApi(t)).url);
  const over = listing.chatgpt_annotations;
  assert.deepEqual(Object.keys(over).sort(), ['analyze_image', 'analyze_url', 'compare_variants', 'get_inspiration',
                                             'import_file', 'open_upload', 'rank_preference']);
  for (const shape of [{ era: 2025, ua: 'openai-mcp/1.0.0' }, { era: 2025, ua: 'openai-mcp/1.0.0 (ChatGPT)' },
                       { era: 2026, name: 'openai-mcp', ua: 'openai-mcp/1.0.0' }, { era: 2026, name: 'openai-mcp', ua: '' },
                       { era: 2026, ua: 'openai-mcp/1.0.0' }]) {
    const tools = JSON.parse(await listAs(url, shape));
    assert.deepEqual(tools.map((x) => x.name), listing.tools.map((x) => x.name), JSON.stringify(shape));
    for (const tool of tools) {
      const base = listing.tools.find((x) => x.name === tool.name);
      assert.deepEqual(tool, over[tool.name] ? { ...base, annotations: over[tool.name] } : base, `${JSON.stringify(shape)} ${tool.name}`);
    }
    // the reading tools stay read-only; the five upfront tools keep their mark
    assert.deepEqual(tools.filter((x) => x.annotations.readOnlyHint).map((x) => x.name).sort(),
                     ['get_analysis', 'get_credits', 'get_findings', 'get_job', 'get_report', 'list_elements', 'rescore_areas']);
    assert.deepEqual(tools.filter((x) => x._meta?.['anthropic/alwaysLoad']).map((x) => x.name).sort(), [...listing.upfront].sort());
  }
});

test('Claude Code, Codex, other and unknown clients get today\'s listing byte for byte, in both eras', async (t) => {
  const url = await mcpServer(t, (await fakeApi(t)).url);
  const { default: opening } = await import('./claude-code-opening.json', { with: { type: 'json' } });
  const list = opening.requests[1];                                       // Claude Code's captured tools/list
  const r = await fetch(url, { method: 'POST', headers: { ...list.headers, authorization: KEY }, body: JSON.stringify(list.body) });
  assert.equal(JSON.stringify((await r.json()).result.tools), TODAY);
  for (const shape of [{ era: 2025, ua: 'claude-code/2.1.322 (sdk-cli)' }, { era: 2025, ua: 'codex-mcp-client/0.147.0' },
                       { era: 2025, ua: 'openai-mcp/1.0.0 (Codex)' }, { era: 2025, ua: 'node' }, { era: 2025 },
                       { era: 2026, name: 'claude-ai', ua: 'Claude-User' }, { era: 2026, name: 'codex-mcp-client', ua: 'codex-mcp-client/0.147.0' },
                       { era: 2026, name: 'cursor-vscode', ua: 'cursor' }, { era: 2026, name: 'test', ua: 'node' }]) {
    assert.equal(await listAs(url, shape), TODAY, JSON.stringify(shape));
  }
});

test('fail closed: a name and an agent that disagree, OpenAI\'s other surfaces and look-alikes get today\'s listing', async (t) => {
  const url = await mcpServer(t, (await fakeApi(t)).url);
  for (const shape of [{ era: 2026, name: 'openai-mcp', ua: 'claude-code/2.1.322' },          // disagree: not placed
                       { era: 2026, name: 'codex-mcp-client', ua: 'openai-mcp/1.0.0' },
                       { era: 2026, name: 'openai-mcp', ua: 'openai-mcp/1.0.0 (Codex)' },
                       { era: 2025, ua: 'openai-mcp/1.0.0 (Responses API)' }, { era: 2025, ua: 'openai-mcp/1.0.0 (Agent Builder)' },
                       { era: 2026, name: 'openai-mcp (Agent Builder)', ua: 'openai-mcp/1.0.0 (Agent Builder)' },
                       { era: 2025, ua: 'openai-mcp-proxy/2.0' }, { era: 2025, ua: 'my openai-mcp/1.0.0' },
                       { era: 2026, name: 'not-openai-mcp', ua: '' }]) {
    assert.equal(await listAs(url, shape), TODAY, JSON.stringify(shape));
  }
});

test('the matcher: the unlabeled openai-mcp surface or its (ChatGPT) label, nothing else', () => {
  for (const ok of ['openai-mcp', 'openai-mcp/', 'openai-mcp/1.0.0', 'OpenAI-MCP/1.2.3', 'openai-mcp/1.0.0 (ChatGPT)', ' openai-mcp/1.0.0 ', 'openai-mcp (chatgpt)']) {
    assert.ok(namesChatGpt(ok), ok);
  }
  for (const no of ['openai-mcp/1.0.0 (Codex)', 'openai-mcp/1.0.0 (Responses API)', 'openai-mcp (Agent Builder)', 'openai-mcp-x',
                    'openai', 'chatgpt', 'ChatGPT', 'openai-mcp/1.0.0 (ChatGPT) extra', 'claude-code/2.1.322', '']) {
    assert.ok(!namesChatGpt(no), no);
  }
  assert.equal(isChatGptClient(undefined, undefined), false);
  assert.equal(isChatGptClient('openai-mcp', undefined), true);
  assert.equal(isChatGptClient('openai-mcp/', undefined), true);
  assert.equal(isChatGptClient(undefined, 'openai-mcp/1.0.0'), true);
  assert.equal(isChatGptClient('openai-mcp', 'node'), false);              // the two disagree: not placed
  assert.equal(isChatGptClient('openai-mcp', 'openai-mcp/1.0.0'), true);
});

test('authenticate forwards x-heatshot-client on GET /v1/whoami when caller user-agent is present (S-047)', async (t) => {
  const api = await fakeApi(t);
  const url = await mcpServer(t, api.url);
  const headers = { 'content-type': 'application/json', accept: 'application/json, text/event-stream',
                    'mcp-protocol-version': '2025-11-25', authorization: 'Bearer chatgpt-whoami-check-key',
                    'user-agent': 'openai-mcp/1.0.0' };
  await fetch(url, { method: 'POST', headers, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) });
  const check = api.seen.findLast((x) => x.route === 'GET /v1/whoami');
  assert.equal(check.headers['x-heatshot-client'], 'openai-mcp/1.0.0');
});

test('reads go to the API\'s light entry and analyses to its heavy entry, by the path list the API exports', async (t) => {
  // service/entries.py: one request per heavy instance for the routes that run the models (listed, in listing.json as
  // heavyPaths); every other path on the light entry, reached by its own binding (HEATSHOT_LIGHT_URL)
  const findings = () => [200, { analysis_id: 'an_1', findings: [] }];
  const analysis = () => [200, { analysis_id: 'an_2', focus: { score: 50 } }];
  const heavy = await fakeApi(t, { 'GET /v1/findings/an_1': findings, 'POST /v1/analyze': analysis });
  const light = await fakeApi(t, { 'GET /v1/findings/an_1': findings, 'POST /v1/analyze': analysis });
  const url = await mcpServer(t, heavy.url, { lightUrl: light.url });
  await rpc(url, 'tools/call', { name: 'get_findings', arguments: { analysis_id: 'an_1' } });
  await rpc(url, 'tools/call', { name: 'analyze_image', arguments: { image_url: 'https://example.com/a.png' } });
  const routes = (api) => api.seen.map((s) => s.route).filter((r) => r !== 'GET /v1/whoami');
  assert.deepEqual(routes(light), ['GET /v1/findings/an_1']);
  assert.deepEqual(routes(heavy), ['POST /v1/analyze']);
  // every call of the layer picks its address with baseFor: the connect check and the refusal log are light reads
  const { baseFor } = await import('../dist/api.js');
  for (const p of ['/v1/whoami', '/v1/mcp/refusals', '/v1/credits', '/v1/jobs/j1', '/v1/uploads/link', '/v1/report/an_1'])
    assert.equal(baseFor(p, 'https://api/', 'https://light'), 'https://light', p);
  for (const p of ['/v1/analyze', '/v1/analyze-url', '/v1/compare', '/v1/rank', '/v1/elements', '/v1/jobs/j1/run'])
    assert.equal(baseFor(p, 'https://api/', 'https://light'), 'https://api', p);
  assert.equal(baseFor('/v1/no-such-route', 'https://api/', 'https://light'), 'https://light');   // the catch-all
  assert.equal(baseFor('/v1/whoami', 'https://api'), 'https://api');            // no light address: one API
  assert.ok(listing.heavyPaths.length >= 6 && !('lightPaths' in listing));
});

test('list_elements by analysis id is a light read; by image it goes to the heavy entry', async (t) => {
  // an agent's element list of its own analysis never waits behind that analysis on the heavy entry (S-101)
  const list = () => [200, { analysis_id: 'an_1', count: 1, items: [], text: 'd0: button' }];
  const heavy = await fakeApi(t, { 'POST /v1/elements': list, 'GET /v1/analyses/an_1/elements': list });
  const light = await fakeApi(t, { 'POST /v1/elements': list, 'GET /v1/analyses/an_1/elements': list });
  const url = await mcpServer(t, heavy.url, { lightUrl: light.url });
  const byId = await rpc(url, 'tools/call', { name: 'list_elements', arguments: { analysis_id: 'an_1', screen: 2 } });
  assert.equal(byId.body.result.content[0].text, 'd0: button');
  await rpc(url, 'tools/call', { name: 'list_elements', arguments: { image_url: 'https://example.com/a.png' } });
  const routes = (api) => api.seen.map((s) => s.route).filter((r) => r !== 'GET /v1/whoami');
  assert.deepEqual(routes(light), ['GET /v1/analyses/an_1/elements']);
  assert.deepEqual(routes(heavy), ['POST /v1/elements']);
  const seen = light.seen.find((s) => s.route === 'GET /v1/analyses/an_1/elements');
  assert.equal(seen.query.screen, '2');
});

test('without a light address every call goes to the one API address (a local layer, an older build)', async (t) => {
  const api = await fakeApi(t, { 'GET /v1/findings/an_1': () => [200, { analysis_id: 'an_1', findings: [] }] });
  const url = await mcpServer(t, api.url);
  await rpc(url, 'tools/call', { name: 'get_findings', arguments: { analysis_id: 'an_1' } });
  assert.ok(api.seen.some((s) => s.route === 'GET /v1/findings/an_1'));
});

test('open_upload routes inline_image_b64 to POST /v1/uploads/inline on the light entry without echoing base64', async (t) => {
  const inlineBody = {
    upload_id: 'upl_000000000000000000000224',
    bytes: 68,
    file_type: 'image/png',
    width: 1,
    height: 1,
    expires: '2026-12-18T00:00:00Z',
    expires_in_s: 86400,
    next_tool_call: { name: 'analyze_image', arguments: { upload_id: 'upl_000000000000000000000224' } },
    notes: ['The image is stored and ready.'],
    next: 'Make next_tool_call.',
  };
  const linkBody = {
    upload_id: 'upl_000000000000000000000225',
    upload_url: 'https://api.heatshot.ai/v1/upload?pathname=uploads/upl_000000000000000000000225/file.png',
    command: "curl -sS --fail-with-body -X PUT --data-binary '@./hero.png' 'https://api.heatshot.ai/v1/upload'",
    next_tool_call: { name: 'analyze_image', arguments: { upload_id: 'upl_000000000000000000000225' } },
  };
  const heavy = await fakeApi(t, {});
  const light = await fakeApi(t, {
    'POST /v1/uploads/inline': () => [200, inlineBody],
    'POST /v1/uploads/link': () => [200, linkBody],
  });
  const url = await mcpServer(t, heavy.url, { lightUrl: light.url });
  const secretPayload = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC';

  // Inline fallback -> POST /v1/uploads/inline on light entry; x-heatshot-arguments carries types only
  const inl = await rpc(url, 'tools/call', {
    name: 'open_upload',
    arguments: { inline_image_b64: secretPayload, file_type: 'png' },
  });
  assert.equal(inl.body.result.isError, undefined);
  assert.equal(inl.body.result.structuredContent.upload_id, inlineBody.upload_id);
  const inlineCall = light.seen.find((s) => s.route === 'POST /v1/uploads/inline');
  assert.ok(inlineCall, 'expected POST /v1/uploads/inline on light entry');
  assert.equal(inlineCall.headers['x-heatshot-arguments'], 'inline_image_b64:string,file_type:string');
  assert.ok(!JSON.stringify(inlineCall.headers).includes(secretPayload));
  assert.equal(heavy.seen.filter((s) => s.route !== 'GET /v1/whoami').length, 0);

  // Without inline_image_b64 -> POST /v1/uploads/link unchanged
  const lnk = await rpc(url, 'tools/call', { name: 'open_upload', arguments: { file_path: './hero.png' } });
  assert.equal(lnk.body.result.structuredContent.upload_id, linkBody.upload_id);
  assert.ok(light.seen.some((s) => s.route === 'POST /v1/uploads/link'));

  // Mutual exclusivity & non-image refused BEFORE calling upload routes, never echoing raw base64 (even in refusal logs)
  const uploadCallsBefore = light.seen.filter((s) => s.route.startsWith('POST /v1/uploads/')).length;
  for (const badArgs of [
    { inline_image_b64: secretPayload, file_path: './hero.png' },
    { inline_image_b64: secretPayload, size_bytes: 100 },
    { inline_image_b64: secretPayload, file_type: 'zip' },
    { inline_image_b64: secretPayload, bogus_arg: 1 },
  ]) {
    const r = await rpc(url, 'tools/call', { name: 'open_upload', arguments: badArgs });
    assert.equal(r.body.result.isError, true, JSON.stringify(badArgs));
    const txt = r.body.result.content[0].text;
    assert.ok(!txt.includes(secretPayload), `raw base64 leaked in refusal: ${txt}`);
  }
  const uploadCallsAfter = light.seen.filter((s) => s.route.startsWith('POST /v1/uploads/')).length;
  assert.equal(uploadCallsAfter, uploadCallsBefore, 'refused calls must never reach /v1/uploads/*');
  for (const ref of light.seen.filter((s) => s.route === 'POST /v1/mcp/refusals')) {
    assert.ok(!JSON.stringify(ref.body).includes(secretPayload), 'raw base64 leaked in refusal log');
    assert.equal(ref.body.arguments.inline_image_b64, 'string');
  }
});
