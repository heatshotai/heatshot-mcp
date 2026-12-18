// simulate_visit on a page captured on the agent's machine (S-191): the tool's schema offers local_survey_upload_id,
// the call forwards it to POST /v1/simulate/visit with the bundle's own viewports (none forced), a localhost url is
// taught the local flow (open_upload with file_type zip), and open_upload's zip answer passes through with its
// command and next_tool_call simulate_visit. Real `mcpServer` over `fakeApi`, no network beyond loopback.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { setSimulateVisitTestOptions } from '../dist/tools_sim.js';
import { fakeApi, mcpServer, rpc } from './helpers.mjs';

const LISTING = JSON.parse(readFileSync(new URL('../src/listing.json', import.meta.url), 'utf8'));
const UID = 'upl_123456789012345678901234';

test('the simulate_visit schema offers local_survey_upload_id with the local flow in its words', () => {
  const tool = LISTING.tools.find((t) => t.name === 'simulate_visit');
  const p = tool.inputSchema.properties.local_survey_upload_id;
  assert.ok(p, 'local_survey_upload_id is an argument');
  assert.match(JSON.stringify(p), /open_upload with file_type zip/);
  assert.match(tool.description, /local_survey_upload_id/);
  assert.match(tool.description, /localhost/);
  assert.doesNotMatch(tool.description, /screenshot individual screens/);   // the old local advice is gone
  const up = LISTING.tools.find((t) => t.name === 'open_upload');
  assert.match(up.description, /file_type zip/);
  assert.match(JSON.stringify(up.inputSchema.properties.file_type), /zip/);
});

test('simulate_visit forwards local_survey_upload_id and leaves viewports to the bundle', async (t) => {
  setSimulateVisitTestOptions({ pollDelayMs: 5, inlineTimeoutMs: 500 });
  t.after(() => setSimulateVisitTestOptions(undefined));
  const api = await fakeApi(t, {
    'POST /v1/simulate/visit': () => [
      202,
      { job_id: 'job_local_1', kind: 'visit', status: 'queued', survey_id: 'srv_000000000000000000000042',
        survey_cached: false, poll: '/v1/jobs/job_local_1', poll_after_s: 15,
        text: 'The page survey is being made from your bundle.\nNext: get_job {"job_id": "job_local_1"}' },
    ],
  });
  const url = await mcpServer(t, api.url);
  const r = await rpc(url, 'tools/call', {
    name: 'simulate_visit',
    arguments: { local_survey_upload_id: UID, goal: 'Pricing' },
  });
  assert.equal(r.status, 200);
  assert.equal(r.body.result.isError, undefined, JSON.stringify(r.body.result));
  const sent = api.seen.find((s) => s.route === 'POST /v1/simulate/visit').body;
  assert.equal(sent.local_survey_upload_id, UID);
  assert.equal(sent.viewports, undefined, 'the bundle decides the viewports');
  assert.equal(sent.url, undefined);
  assert.deepEqual(sent.goal, { text: 'Pricing' });
  assert.match(r.body.result.content[0].text, /job_local_1/);

  // with viewports given they are forwarded as given
  await rpc(url, 'tools/call', { name: 'simulate_visit', arguments: { local_survey_upload_id: UID, viewports: ['mobile'] } });
  const second = api.seen.filter((s) => s.route === 'POST /v1/simulate/visit').at(-1).body;
  assert.deepEqual(second.viewports, ['mobile']);
});

test('a localhost url or a local path is taught the local flow: open_upload with file_type zip', async (t) => {
  const api = await fakeApi(t, {});
  const url = await mcpServer(t, api.url);
  for (const page of ['http://localhost:3000/pricing', 'http://127.0.0.1:5173/', './dist/index.html']) {
    const r = await rpc(url, 'tools/call', { name: 'simulate_visit', arguments: { url: page } });
    assert.equal(r.body.result.isError, true, page);
    const text = r.body.result.content[0].text;
    assert.match(text, /open_upload \{"file_type": "zip"\}/, text);
    assert.match(text, /local_survey_upload_id/, text);
  }
  assert.equal(api.seen.filter((s) => s.route.startsWith('POST /v1/simulate')).length, 0, 'never sent');
});

test('open_upload with file_type zip passes the capture command and next_tool_call simulate_visit through', async (t) => {
  const answer = {
    message: 'Nothing has been sent yet.', upload_id: UID,
    upload_url: 'https://api.example/v1/upload?pathname=uploads%2Fupl_123456789012345678901234%2Ffile.zip&sig=x',
    method: 'PUT', file_type: 'application/zip', max_bytes: 26214400,
    command: "curl -sSf -o capture-survey.mjs 'https://api.example/v1/local-survey/capture-survey.mjs' && printf '%s' 'https://api.example/v1/upload?x' > heatshot-upload-url.txt && node capture-survey.mjs --url '<your page>' --out 'heatshot-survey.zip' --put-url-file heatshot-upload-url.txt",
    next_tool_call: { name: 'simulate_visit', arguments: { local_survey_upload_id: UID } },
    notes: ['Replace <your page> with the page’s address.'], next: 'run it, then simulate_visit',
  };
  const api = await fakeApi(t, { 'POST /v1/uploads/link': () => [200, answer] });
  const url = await mcpServer(t, api.url);
  const r = await rpc(url, 'tools/call', { name: 'open_upload', arguments: { file_type: 'zip' } });
  assert.equal(r.body.result.isError, undefined, JSON.stringify(r.body.result));
  assert.deepEqual(api.seen.at(-1).body, { file_type: 'zip' });
  const text = r.body.result.content.map((c) => c.text || '').join('\n');
  assert.match(text, /capture-survey\.mjs/);
  assert.match(text, /--put-url-file/);
  assert.match(text, /simulate_visit/);
  assert.match(text, new RegExp(UID));
});
