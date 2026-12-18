// A slow tool call over HTTP (F5, S-106): Claude Code stops waiting 60 s into a request unless the first byte of the
// answer has arrived (code.claude.com/docs/en/mcp, "Time limits on MCP tool calls"). A call still running after
// streamAfterMs is answered as Server-Sent Events that open at once and carry the same JSON-RPC message a quick call
// gets as its JSON body (mcp/src/runtime.ts STREAM_AFTER_MS); a quick call is answered exactly as before.
import assert from 'node:assert/strict';
import test from 'node:test';
import { fakeApi, KEY, mcpServer } from './helpers.mjs';

const ANSWER = { text: 'Compared 3 versions on focus.\nwinner: b (by 0.12, larger than the margin 0.05)', analysis_id: 'cmp_1' };
const DELAY_MS = 700;

function slowApi(t, delay = DELAY_MS) {
  return fakeApi(t, {
    'POST /v1/compare': () => new Promise((resolve) => setTimeout(() => resolve([200, ANSWER]), delay)),
    'GET /v1/findings/an_1': () => [200, { analysis_id: 'an_1', findings: [] }],
  });
}

const CALL = { name: 'compare_variants', arguments: { control: { upload_id: 'up_a' }, variants: [{ upload_id: 'up_b' }, { upload_id: 'up_c' }] } };

function request(era, params, id = 7) {
  if (era === 2026) {
    return {
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: KEY,
                 'mcp-protocol-version': '2026-07-28', 'mcp-method': 'tools/call', 'mcp-name': params.name },
      body: { jsonrpc: '2.0', id, method: 'tools/call', params: { ...params, _meta: {
        'io.modelcontextprotocol/protocolVersion': '2026-07-28',
        'io.modelcontextprotocol/clientInfo': { name: 'claude-code', version: '2.1.0' },
        'io.modelcontextprotocol/clientCapabilities': {} } } },
    };
  }
  return {
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: KEY,
               'mcp-protocol-version': '2025-11-25' },
    body: { jsonrpc: '2.0', id, method: 'tools/call', params },
  };
}

/** Sends one request and reads its body as it arrives: when the headers came, each chunk with its time, the whole text. */
async function timed(url, { headers, body }) {
  const start = Date.now();
  const r = await fetch(url, { method: 'POST', headers, body: JSON.stringify(body) });
  const headersAt = Date.now() - start;
  const chunks = [];
  const decoder = new TextDecoder();
  for await (const chunk of r.body) chunks.push({ at: Date.now() - start, text: decoder.decode(chunk, { stream: true }) });
  return { status: r.status, type: r.headers.get('content-type') ?? '', headersAt, chunks, text: chunks.map((c) => c.text).join('') };
}

/** The JSON-RPC messages of an SSE body (the `data` of each `message` event). */
function sseMessages(text) {
  return text.split('\n\n').filter((frame) => frame.split('\n').includes('event: message'))
    .map((frame) => JSON.parse(frame.split('\n').find((line) => line.startsWith('data: ')).slice(6)));
}

for (const era of [2025, 2026]) {
  test(`a slow tool call (${era}-era request) is streamed: the first byte leaves before the API answers, then the same message`, async (t) => {
    const api = await slowApi(t);
    const streaming = await mcpServer(t, api.url, { streamAfterMs: 100, beatMs: 150 });
    const plain = await mcpServer(t, api.url, { streamAfterMs: 60_000 });
    const quick = await timed(plain, request(era, CALL));
    assert.equal(quick.status, 200);
    assert.match(quick.type, /^application\/json/);
    const expected = JSON.parse(quick.text);
    assert.equal(expected.result.content[0].text, ANSWER.text);

    const slow = await timed(streaming, request(era, CALL));
    assert.equal(slow.status, 200);
    assert.match(slow.type, /^text\/event-stream/);
    assert.ok(slow.headersAt < DELAY_MS - 200, `headers at ${slow.headersAt} ms, the API answers at ${DELAY_MS} ms`);
    // the first byte of the body (a comment frame) arrives long before the answer; more follow at the beat
    assert.ok(slow.chunks[0].at < DELAY_MS - 200, `first chunk at ${slow.chunks[0].at} ms`);
    assert.match(slow.chunks[0].text, /^: measuring\n\n/);
    assert.ok(slow.text.split(': measuring\n\n').length - 1 >= 3, slow.text);
    // the stream ends with exactly the message the quick call got as its body, and nothing else
    assert.deepEqual(sseMessages(slow.text), [expected]);
    assert.equal(api.seen.filter((x) => x.route === 'POST /v1/compare').length, 2);
  });
}

test('a tool call that answers within streamAfterMs, and every other request, is answered as JSON as before', async (t) => {
  const api = await slowApi(t, 0);
  const url = await mcpServer(t, api.url, { streamAfterMs: 400, beatMs: 150 });
  for (const era of [2025, 2026]) {
    const fast = await timed(url, request(era, CALL));
    assert.match(fast.type, /^application\/json/, `${era}`);
    assert.equal(JSON.parse(fast.text).result.content[0].text, ANSWER.text);
    const read = await timed(url, request(era, { name: 'get_findings', arguments: { analysis_id: 'an_1' } }));
    assert.match(read.type, /^application\/json/);
  }
  const list = await timed(url, { headers: request(2025, CALL).headers, body: { jsonrpc: '2.0', id: 1, method: 'tools/list' } });
  assert.match(list.type, /^application\/json/);
});

test('a client that accepts only JSON gets a slow call as one JSON body (no stream it cannot read)', async (t) => {
  const api = await slowApi(t, 300);
  const url = await mcpServer(t, api.url, { streamAfterMs: 50, beatMs: 50 });
  const req = request(2026, CALL);
  const r = await timed(url, { ...req, headers: { ...req.headers, accept: 'application/json' } });
  assert.doesNotMatch(r.type, /event-stream/);
});

test('a caller who hangs up during a streamed call stops the stream without breaking the server', async (t) => {
  const api = await slowApi(t, 600);
  const url = await mcpServer(t, api.url, { streamAfterMs: 50, beatMs: 50 });
  const { headers, body } = request(2025, CALL);
  const controller = new AbortController();
  const r = await fetch(url, { method: 'POST', headers, body: JSON.stringify(body), signal: controller.signal });
  assert.match(r.headers.get('content-type'), /event-stream/);
  const reader = r.body.getReader();
  await reader.read();
  controller.abort();
  await new Promise((resolve) => setTimeout(resolve, 800));         // the API answers after the hang-up
  const after = await timed(url, request(2025, { name: 'get_findings', arguments: { analysis_id: 'an_1' } }));
  assert.equal(after.status, 200);
  assert.match(after.type, /^application\/json/);
});
