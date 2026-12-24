// analyze_video (E-013 S-092) over the real MCP layer in front of a fake API: the tool is listed (deferred, not read-only
// on any client, ChatGPT included), a video address or an upload reaches POST /v1/analyze-video as a job whose text is
// relayed with get_job as the next call, every bad call is refused before anything is sent (one input; a path on this
// machine or a private address goes through open_upload), a video given to analyze_image is routed here, an address's
// credentials never come back, and get_job shows the finished video's own text.
import assert from 'node:assert/strict';
import test from 'node:test';
import listing from '../src/listing.json' with { type: 'json' };
import { fakeApi, mcpServer, rpc } from './helpers.mjs';

const JOB_TEXT = {
  text: 'Video analysis queued as job job_v1 (status: queued): about 1 minute per minute of video.\n'
    + 'Next: get_job {"job_id": "job_v1"} (the attention over time, the sound, the transcript and the first-seconds '
    + 'benchmark once it is done)',
  job_id: 'job_v1', kind: 'analyze_video', status: 'queued', credits_held: 10,
  next_calls: [{ name: 'get_job', arguments: { job_id: 'job_v1' }, why: "the video's attention over time, its sound and its first seconds." }],
};
const call = (url, name, args) => rpc(url, 'tools/call', { name, arguments: args });
const settle = () => new Promise((r) => setTimeout(r, 150));

test('analyze_video is listed: deferred, not read-only on any client, its two inputs and its enums', () => {
  assert.equal(listing.tools.length, 20);
  const t = listing.tools.find((x) => x.name === 'analyze_video');
  assert.ok(t);
  assert.ok(!listing.upfront.includes('analyze_video'));
  assert.equal(t._meta?.['anthropic/alwaysLoad'], undefined);
  assert.deepEqual(t.annotations, { title: 'Analyse a video', readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true });
  assert.equal(listing.chatgpt_annotations.analyze_video, undefined);     // not read-only for ChatGPT either
  const p = t.inputSchema.properties;
  assert.deepEqual(Object.keys(p).sort(), ['areas', 'category', 'content_type', 'renders', 'upload_id', 'video_url']);
  assert.deepEqual(p.content_type.enum, ['ad', 'natural', 'thumbnail', 'web', 'mobile']);
  assert.deepEqual(p.renders.enum, ['all', 'none']);
  assert.equal(t.inputSchema.additionalProperties, false);
  for (const s of [t.description, JSON.stringify(t.inputSchema)]) {
    assert.ok(!/tiktok|snapugc|tsinghua|meta ad|facebook|whisper|siglip|silero/i.test(s), s);   // rule 11
    assert.ok(!/\bcredits?\b|\bcost\b|\bcharg/i.test(s), s);                                        // no price talk
  }
  assert.ok(t.description.includes('open_upload') && t.description.includes('get_job'));
});

test('a video address goes to the video route as a job; its text and get_job come back', async (t) => {
  const api = await fakeApi(t, { 'POST /v1/analyze-video': () => [202, JOB_TEXT] });
  const url = await mcpServer(t, api.url);
  const res = (await call(url, 'analyze_video', { video_url: 'https://cdn.example.com/ad.mp4', category: 'Tech & Electronics',
    areas: [{ id: 'logo', box: [0.05, 0.05, 0.3, 0.15] }] })).body.result;
  assert.ok(!res.isError, JSON.stringify(res));
  assert.equal(res.content[0].text, JOB_TEXT.text);
  assert.deepEqual(res.structuredContent, { text: JOB_TEXT.text, job_id: 'job_v1', next_calls: JOB_TEXT.next_calls });
  const sent = api.seen.find((s) => s.route === 'POST /v1/analyze-video');
  assert.deepEqual(sent.body, { video_url: 'https://cdn.example.com/ad.mp4', category: 'Tech & Electronics',
    areas: [{ id: 'logo', box: [0.05, 0.05, 0.3, 0.15] }], answer: 'text' });
  assert.equal(sent.headers['x-heatshot-tool'], 'analyze_video');
});

test('an upload goes the same way', async (t) => {
  const api = await fakeApi(t, { 'POST /v1/analyze-video': () => [202, JOB_TEXT] });
  const url = await mcpServer(t, api.url);
  const res = (await call(url, 'analyze_video', { upload_id: 'up_1', content_type: 'mobile', renders: 'none' })).body.result;
  assert.ok(!res.isError);
  const sent = api.seen.find((s) => s.route === 'POST /v1/analyze-video');
  assert.deepEqual(sent.body, { upload_id: 'up_1', content_type: 'mobile', renders: 'none', answer: 'text' });
});

const REFUSED = [
  [{}, 'give video_url (a public video file\'s address) or upload_id', 'open_upload {"file_name": "<the video>.mp4"}'],
  [{ video_url: 'https://cdn.example.com/a.mp4', upload_id: 'up_1' }, 'give video_url or upload_id, not both', 'analyze_video {"upload_id": "<the upload_id>"}'],
  [{ video_url: '/Users/me/ads/launch.mp4' }, 'video_url is a path on your machine', 'open_upload {"file_path": "/Users/me/ads/launch.mp4"}'],
  [{ video_url: 'C:\\ads\\launch.mov' }, 'video_url is a path on your machine', 'open_upload {"file_path": "C:\\\\ads\\\\launch.mov", "file_type": "mp4"}'],
  [{ video_url: 'http://127.0.0.1:8000/ad.mp4' }, 'video_url is on localhost or a private network', 'open_upload {"file_name": "<the video>.mp4"}'],
  [{ video_url: 'https://bob:hunter2pw@192.168.1.4/ad.mp4' }, 'video_url is on localhost or a private network', 'open_upload {"file_name": "<the video>.mp4"}'],
  [{ video_url: 'https://cdn.example.com/a.mp4', content_type: 'tv' }, 'content_type must be one of', 'analyze_video {"video_url": "https://cdn.example.com/a.mp4"}'],
  [{ upload_id: 'up_1', areas: [{ box: [0, 0, 1] }] }, 'areas.0.box must have at least 4 items', 'analyze_video {"upload_id": "up_1"}'],
];

test('every bad call is refused before anything is sent, with the call that works', async (t) => {
  const api = await fakeApi(t, { 'POST /v1/analyze-video': () => [202, JOB_TEXT], 'POST /v1/mcp/refusals': () => [204, {}] });
  const url = await mcpServer(t, api.url);
  for (const [args, says, fix] of REFUSED) {
    const res = (await call(url, 'analyze_video', args)).body.result;
    const text = res.content[0].text;
    assert.ok(res.isError && text.startsWith('bad_arguments: analyze_video: ') && text.includes(says), text);
    assert.ok(text.includes(`\nFix: ${fix}`) && text.endsWith('Repeating this call unchanged will not help.'), text);
    assert.ok(!text.includes('hunter2pw'), text);
  }
  await settle();
  assert.equal(api.seen.filter((s) => s.route === 'POST /v1/analyze-video').length, 0);   // nothing reached the route
});

test('a video given to analyze_image is routed to analyze_video (an address) or open_upload (a file here)', async (t) => {
  const api = await fakeApi(t);
  const url = await mcpServer(t, api.url);
  const web = (await call(url, 'analyze_image', { image_url: 'https://cdn.example.com/launch.mp4' })).body.result.content[0].text;
  assert.ok(web.includes('image_url is a video, which analyze_video reads') && web.includes('Fix: analyze_video {"video_url": "https://cdn.example.com/launch.mp4"}'), web);
  const local = (await call(url, 'analyze_image', { image_url: './cut-2.webm' })).body.result.content[0].text;
  assert.ok(local.includes('Fix: open_upload {"file_path": "./cut-2.webm"}'), local);
});

test("an API error that repeats the address's credentials reaches the agent without them", async (t) => {
  const secretUrl = 'https://bob:hunter2pw@cdn.example.com/ad.mp4?token=tok_SECRET1&v=2';
  const api = await fakeApi(t, { 'POST /v1/analyze-video': () => [422, { error: { code: 'bad_video_url', message: `video_url: ${secretUrl} answered 403`, retryable: false } }] });
  const url = await mcpServer(t, api.url);
  const res = (await call(url, 'analyze_video', { video_url: secretUrl })).body.result;
  assert.ok(res.isError);
  const text = res.content[0].text;
  assert.ok(text.startsWith('bad_video_url: video_url: https://cdn.example.com/ad.mp4?v=2 answered 403'), text);
  for (const s of ['hunter2pw', 'tok_SECRET1', 'bob:']) assert.ok(!text.includes(s), s);
});

test('the video route switched off reaches the agent as its own refusal', async (t) => {
  const api = await fakeApi(t, { 'POST /v1/analyze-video': () => [501, { error: { code: 'video_unavailable', message: 'video analysis is not available on this deployment yet', retryable: false } }] });
  const url = await mcpServer(t, api.url);
  const res = (await call(url, 'analyze_video', { video_url: 'https://cdn.example.com/ad.mp4' })).body.result;
  assert.ok(res.isError && res.content[0].text.startsWith('video_unavailable: video analysis is not available'), res.content[0].text);
});

test('get_job on the finished video shows its own text (never a visit simulation)', async (t) => {
  const done = { job_id: 'job_v1', kind: 'analyze_video', status: 'done',
    text: 'Video analysis job_v1: done. A 21.4 s video, 1080x1920; attention setting v2:r1.\nTranscript (en, 1 segment):\n[0.3-1.8 s] try this' };
  const api = await fakeApi(t, { 'GET /v1/jobs/job_v1': (_b, q) => [200, q.answer === 'text' ? done : { job_id: 'job_v1' }] });
  const url = await mcpServer(t, api.url);
  const res = (await call(url, 'get_job', { job_id: 'job_v1' })).body.result;
  assert.equal(res.content[0].text, done.text);
  assert.ok(!/simulat|visitor/i.test(JSON.stringify(res)));
});
