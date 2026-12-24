// get_job on a finished video analysis job (E-013 S-092): the MCP layer asks for the API's text answer and relays the
// video's own text (attention over time, sound, transcript, first-seconds benchmark) unchanged. The API side of this
// answer (GET /v1/jobs/{id}?answer=text routing a video job to service/video.py text_answer, never to the visit
// simulation's template) is proven by service/accounts/tests/test_video.py.
import assert from 'node:assert/strict';
import test from 'node:test';
import { fakeApi, mcpServer, rpc } from './helpers.mjs';

const DONE = {
  job_id: 'job_v1', kind: 'analyze_video', status: 'done',
  text: 'Video analysis job_v1: done. A 21.4 s video, 1080x1920; attention setting v2:r1.\n'
    + 'Sound: first word at 0.35 s, silence before speech 0.35 s, speech 71% of the video, 5 words in the first 6 s.\n'
    + 'Transcript (en, 1 segment):\n[0.3-1.8 s] try this before you scroll\n'
    + 'First 6 s against selected best videos in category (all categories, 2218 videos):',
};
const RUNNING = {
  job_id: 'job_v1', kind: 'analyze_video', status: 'running',
  text: 'Video analysis job_v1: running (stage segments, 1 of 3 30 s segments done). Call get_job again in about 20 s.',
  next_calls: [{ name: 'get_job', arguments: { job_id: 'job_v1' }, why: 'the video analysis is still running.' }],
};

const call = (url) => rpc(url, 'tools/call', { name: 'get_job', arguments: { job_id: 'job_v1' } });

test('get_job on a finished video job shows the video text answer, never a visit simulation', async (t) => {
  const api = await fakeApi(t, { 'GET /v1/jobs/job_v1': (_b, q) => (q.answer === 'text' ? [200, DONE] : [200, { job_id: 'job_v1' }]) });
  const url = await mcpServer(t, api.url);
  const res = (await call(url)).body.result;
  assert.ok(!res.isError, JSON.stringify(res));
  assert.equal(res.content[0].text, DONE.text);
  assert.ok(!/simulat|visitor/i.test(JSON.stringify(res)));
  const sent = api.seen.filter((s) => s.route === 'GET /v1/jobs/job_v1');
  assert.equal(sent.length, 1);
  assert.equal(sent[0].query.answer, 'text');
});

test('get_job on a running video job relays its progress and hands get_job as the next call', async (t) => {
  const api = await fakeApi(t, { 'GET /v1/jobs/job_v1': () => [200, RUNNING] });
  const url = await mcpServer(t, api.url);
  const res = (await call(url)).body.result;
  assert.equal(res.content[0].text, RUNNING.text);
  assert.deepEqual(res.structuredContent.next_calls, RUNNING.next_calls);
});
