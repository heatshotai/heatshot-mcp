// analyze_session (S-173, T3) over the real MCP layer in front of a fake API: the upload and connector paths reach the
// real-visit route as a job and relay its answer; every refusal happens before anything is sent; the connector's key
// travels in the route's body and nowhere else (no header, no refusal text, no refusal log, no error text).
import assert from 'node:assert/strict';
import test from 'node:test';
import listing from '../src/listing.json' with { type: 'json' };
import { fakeApi, mcpServer, rpc } from './helpers.mjs';

const KEY = 'phx_SECRETvalue_0123456789abcdef';
const CONN = { kind: 'posthog', host: 'us', project_id: '385783', session_id: '018f-abc', api_key: KEY };
const JOB_TEXT = {
  text: 'Recorded visit queued as job job_1 (status: queued).\n\nNext: get_job {"job_id": "job_1"} (the result of this recorded visit once it is done)',
  pictures: [],
  pictures_line: null,
  job_id: 'job_1',
  next_calls: [{ name: 'get_job', arguments: { job_id: 'job_1' }, why: 'the result of this recorded visit once it is done' }],
};

const call = (url, args) => rpc(url, 'tools/call', { name: 'analyze_session', arguments: args });
const settle = () => new Promise((r) => setTimeout(r, 150));     // the refusal log is sent without waiting

function noKeyAnywhere(api, extra = '') {
  for (const s of api.seen) {
    for (const [h, v] of Object.entries(s.headers)) assert.ok(!String(v).includes(KEY), `header ${h}`);
    if (s.route !== 'POST /v1/visits/replay') assert.ok(!JSON.stringify(s.body ?? {}).includes(KEY), s.route);
  }
  assert.ok(!extra.includes(KEY));
}

test('analyze_session is in the listing, deferred, not read-only on any client, routing a local recording through open_upload', () => {
  const t = listing.tools.find((x) => x.name === 'analyze_session');
  assert.ok(t);
  assert.ok(t.description.includes('open_upload') && t.description.includes('simulate_visit') && t.description.includes('get_job'));
  assert.equal(t._meta?.['anthropic/alwaysLoad'], undefined);
  assert.ok(!listing.upfront.includes('analyze_session'));
  assert.deepEqual(t.annotations, { title: 'Read a real recorded visit', readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true });
  assert.equal(listing.chatgpt_annotations.analyze_session, undefined);     // the same annotations on ChatGPT
  assert.deepEqual(t.inputSchema.properties.connector.properties.host.enum, ['us', 'eu']);
  assert.equal(t.inputSchema.properties.recording_url, undefined);
});

test('an upload_id goes to the real-visit route as a job, and the answer hands get_job as the next call', async (t) => {
  const api = await fakeApi(t, { 'POST /v1/visits/replay': () => [202, JOB_TEXT] });
  const url = await mcpServer(t, api.url);
  const r = await call(url, { upload_id: 'up_1', url: 'https://shop.example.com/', renders: 'overlay', priorities: [{ text: 'Buy', weight: 2 }] });
  const res = r.body.result;
  assert.ok(!res.isError, JSON.stringify(res));
  assert.equal(res.content.length, 1);
  assert.ok(res.content[0].text.includes('Next: get_job {"job_id": "job_1"}'));
  assert.equal(res.structuredContent.job_id, 'job_1');
  assert.equal(res.structuredContent.text, res.content[0].text);              // the whole text inside it: nothing hidden
  assert.deepEqual(res.structuredContent.next_calls, JOB_TEXT.next_calls);
  const sent = api.seen.find((s) => s.route === 'POST /v1/visits/replay');
  assert.deepEqual(sent.body, { upload_id: 'up_1', url: 'https://shop.example.com/', renders: 'strip', priorities: [{ text: 'Buy', weight: 2 }], answer: 'text' });
  assert.equal(sent.headers['x-heatshot-tool'], 'analyze_session');
  assert.equal(sent.headers['x-heatshot-arguments'], 'upload_id:string,url:string,renders:string,priorities:array');
});

test('a PostHog connector reaches the route with its key in the body only; no header or log carries it', async (t) => {
  const api = await fakeApi(t, { 'POST /v1/visits/replay': () => [202, JOB_TEXT] });
  const url = await mcpServer(t, api.url);
  const r = await call(url, { connector: CONN, viewport: 'mobile' });
  assert.ok(!r.body.result.isError, JSON.stringify(r.body.result));
  const sent = api.seen.find((s) => s.route === 'POST /v1/visits/replay');
  assert.equal(sent.body.connector.api_key, KEY);                             // the API needs it for this one call
  assert.equal(sent.headers['x-heatshot-arguments'], 'connector:object,viewport:string');
  await settle();
  noKeyAnywhere(api, JSON.stringify(r.body));
});

test('pictures come without structured content (DDR-010: Claude Code would hide them)', async (t) => {
  const api = await fakeApi(t, { 'POST /v1/visits/replay': () => [200, { text: 'Recorded visit sim_1 ...', simulation_id: 'sim_1',
    pictures: [{ label: 'visit strip, desktop', mime: 'image/png', b64: 'U1RSSVA=' }], pictures_line: 'This is the visit strip.', next_calls: [] }] });
  const url = await mcpServer(t, api.url);
  const res = (await call(url, { upload_id: 'up_1' })).body.result;
  assert.equal(res.structuredContent, undefined);
  assert.deepEqual(res.content.map((c) => c.type), ['text', 'text', 'image']);
});

const REFUSED = [
  [{ upload_id: 'up_1', connector: CONN }, 'give upload_id or connector, not both'],
  [{}, 'give upload_id (a recording sent with open_upload) or connector'],
  [{ recording_url: 'https://example.com/visit.mp4' }, 'recording_url is not taken'],
  [{ connector: { ...CONN, host: 'http://us.posthog.com' } }, 'connector.host must be the PostHog Cloud region'],
  [{ connector: { ...CONN, host: 'https://127.0.0.1' } }, 'connector.host must be the PostHog Cloud region'],
  [{ connector: { ...CONN, host: '127.0.0.1' } }, 'connector.host must be the PostHog Cloud region'],
  [{ connector: { ...CONN, host: 'https://169.254.169.254' } }, 'connector.host must be the PostHog Cloud region'],
  [{ connector: { ...CONN, host: 'https://10.0.0.1' } }, 'connector.host must be the PostHog Cloud region'],
  [{ connector: { ...CONN, host: 'https://[::1]' } }, 'connector.host must be the PostHog Cloud region'],
  [{ connector: { ...CONN, host: 'https://user:pass@posthog.com' } }, 'connector.host must be the PostHog Cloud region'],
  [{ connector: { ...CONN, session_id: '../../api/projects' } }, 'connector.session_id must be a plain id'],
  [{ connector: CONN, viewport: 'tablet' }, 'viewport must be one of'],
  [{ connector: { ...CONN, extra: 1 } }, 'connector.extra is not an argument'],
];

test('every bad call is refused before anything is sent, with a teaching Fix, and the key never comes back', async (t) => {
  const api = await fakeApi(t, { 'POST /v1/visits/replay': () => [202, JOB_TEXT], 'POST /v1/mcp/refusals': () => [204, {}] });
  const url = await mcpServer(t, api.url);
  for (const [args, says] of REFUSED) {
    const res = (await call(url, args)).body.result;
    const text = res.content[0].text;
    assert.ok(res.isError && text.startsWith('bad_arguments: analyze_session: ') && text.includes(says), text);
    assert.ok(text.includes('\nFix: ') && text.endsWith('Repeating this call unchanged will not help.'), text);
    assert.ok(!text.includes(KEY) && !text.includes('user:pass'), text);
  }
  await settle();
  assert.equal(api.seen.filter((s) => s.route === 'POST /v1/visits/replay').length, 0);   // nothing reached the route
  const logged = api.seen.filter((s) => s.route === 'POST /v1/mcp/refusals');
  assert.equal(logged.length, REFUSED.length);
  for (const s of logged) {
    assert.equal(s.body.tool, 'analyze_session');
    for (const v of Object.values(s.body.arguments)) assert.match(v, /^(string|object|null|array|integer|number|boolean|\d+)$/);
  }
  noKeyAnywhere(api);
});

test('a bad argument beside a connector key redacts the key in the Fix line', async (t) => {
  const api = await fakeApi(t);
  const url = await mcpServer(t, api.url);
  const text = (await call(url, { connector: CONN, renders: 'all' })).body.result.content[0].text;
  assert.ok(text.includes('"api_key": "<redacted>"') && !text.includes(KEY), text);
  const top = (await call(url, { upload_id: 'up_1', api_key: KEY, url: 'https://bob:pw123@example.com/p', setting: 'x' })).body.result.content[0].text;
  assert.ok(top.includes('Fix: analyze_session {"upload_id": "up_1", "url": "https://example.com/p"}') && !top.includes(KEY) && !top.includes('pw123'), top);
});

test("an API error that repeats the caller's key reaches the agent without it", async (t) => {
  const api = await fakeApi(t, { 'POST /v1/visits/replay': () => [400, { error: { code: 'connector_refused', message: `PostHog refused ${KEY}`, fix: `check ${KEY}`, retryable: false } }] });
  const url = await mcpServer(t, api.url);
  const res = (await call(url, { connector: CONN })).body.result;
  assert.ok(res.isError);
  assert.equal(res.content[0].text, 'connector_refused: PostHog refused <redacted>\nFix: check <redacted>\nRepeating this call unchanged will not help.');
});

test('before the route answers in text, its JSON job is relayed as the JSON tools relay it', async (t) => {
  const job = { job_id: 'job_9', kind: 'replay', status: 'queued', survey_id: null, survey_cached: false, poll: '/v1/jobs/job_9', poll_after_s: 5, expires: 'x' };
  const api = await fakeApi(t, { 'POST /v1/visits/replay': () => [202, job] });
  const url = await mcpServer(t, api.url);
  const res = (await call(url, { upload_id: 'up_1' })).body.result;
  assert.deepEqual(res.structuredContent, job);
  assert.equal(res.content[0].text, JSON.stringify(job));
});

// the security seat's round 1: D2 (picture text), N1/N2 (credential query parameters), D1 (a trailing newline)
test('D2: an upstream picture line or label echoing the key, or an address with credentials, reaches the agent scrubbed', async (t) => {
  const api = await fakeApi(t, { 'POST /v1/visits/replay': () => [200, { text: 'Recorded visit sim_1 ...', simulation_id: 'sim_1',
    pictures: [{ label: `visit strip ${KEY}`, mime: 'image/png', b64: 'U1RSSVA=' }],
    pictures_line: `Pictures: visit strip ${KEY}, frames of https://bob:hunter2pw@shop.example.com/p?token=abcd1234&x=1.`, next_calls: [] }] });
  const url = await mcpServer(t, api.url);
  const res = (await call(url, { connector: CONN })).body.result;
  const said = JSON.stringify(res.content.filter((c) => c.type === 'text'));
  for (const secret of [KEY, 'hunter2pw', 'abcd1234', 'bob:']) assert.ok(!said.includes(secret), secret);
  assert.equal(res.content[1].text, 'Pictures: visit strip <redacted>, frames of https://shop.example.com/p?x=1.');
  // without the API's line, the layer's own line from the labels is scrubbed the same way
  const api2 = await fakeApi(t, { 'POST /v1/visits/replay': () => [200, { text: 't', pictures: [{ label: `strip ${KEY}`, mime: 'image/png', b64: 'QQ==' }] }] });
  const res2 = (await call(await mcpServer(t, api2.url), { connector: CONN })).body.result;
  assert.equal(res2.content[1].text, 'Pictures: strip <redacted>.');
});

test('N1/N2: credential query and fragment parameters never come back in a Fix line or an error text', async (t) => {
  const secretUrl = `https://shop.example.com/p?plan=pro&token=tok_SECRET1&API_KEY=${KEY}&apikey=k_SECRET4&access_token=at_SECRET5` +
    '&session_token=st_SECRET6&password=pw_SECRET7#access_token=frag_SECRET2&s=1';
  const api = await fakeApi(t, { 'POST /v1/visits/replay': () => [400, { error: { code: 'bad_url', message: `cannot read ${secretUrl} now`, retryable: false } }] });
  const url = await mcpServer(t, api.url);
  const fix = (await call(url, { upload_id: 'up_1', url: secretUrl, viewport: 'tablet' })).body.result.content[0].text;
  assert.ok(fix.includes('Fix: analyze_session {"upload_id": "up_1", "url": "https://shop.example.com/p?plan=pro#s=1"}'), fix);
  assert.ok(!fix.includes('SECRET') && !fix.includes(KEY), fix);
  const err = (await call(url, { upload_id: 'up_1', url: secretUrl })).body.result.content[0].text;
  assert.equal(err, 'bad_url: cannot read https://shop.example.com/p?plan=pro#s=1 now\nRepeating this call unchanged will not help.');
});

test('D1: an id with a trailing newline or carriage return is refused (the same on both servers)', async (t) => {
  const api = await fakeApi(t, { 'POST /v1/visits/replay': () => [202, JOB_TEXT] });
  const url = await mcpServer(t, api.url);
  for (const bad of [{ session_id: 's1\n' }, { session_id: 's1\r' }, { project_id: '1\n' }]) {
    const text = (await call(url, { connector: { ...CONN, ...bad } })).body.result.content[0].text;
    assert.ok(/connector\.(session|project)_id must be a plain id/.test(text), text);
  }
  assert.equal(api.seen.filter((s) => s.route === 'POST /v1/visits/replay').length, 0);
});

test("a connector missing its key gets the connector's template as the Fix, not open_upload", async (t) => {
  const api = await fakeApi(t);
  const url = await mcpServer(t, api.url);
  const text = (await call(url, { connector: { kind: 'posthog', project_id: '1', session_id: 's1' } })).body.result.content[0].text;
  assert.equal(text.split('\n')[1], 'Fix: analyze_session {"connector": {"kind": "posthog", "host": "us", "project_id": "<project id>", "session_id": "<session id>", "api_key": "<your read-only key>"}}');
});
