// S-172: compare_variants(goal: "visit") over the API's simulation routes (mcp/src/tools_visit_compare.ts), the other
// goals byte for byte as before, and the opt-in over_time of analyze_image / analyze_url.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { fakeApi, mcpServer, rpc } from './helpers.mjs';
import { Ajv } from '@modelcontextprotocol/server/validators/ajv';
import { jobsAnswer, pyJson, VISIT_TIMING, visitRefusal } from '../dist/tools_visit_compare.js';

const SAMPLES = JSON.parse(readFileSync(new URL('./visit-compare-answers.json', import.meta.url), 'utf8'));
const LISTING = JSON.parse(readFileSync(new URL('../src/listing.json', import.meta.url), 'utf8'));
const call = (name, args) => ({ name, arguments: args });
const COMPARE_TEXT = { text: 'Visit comparison: worded by the API.', next_calls: [] };
// E-021's Request_simulate_visit (additionalProperties false; the goal a locator only, found_when the visit's own)
const VISIT_REQUEST = JSON.parse(readFileSync(new URL('./simulate-visit-request.schema.json', import.meta.url), 'utf8')).schema;
const validVisit = new Ajv({ allErrors: true, strict: false, validateFormats: false }).compile(VISIT_REQUEST);
function assertValidVisit(body) {
  assert.ok(validVisit(body), `not a Request_simulate_visit: ${JSON.stringify(validVisit.errors)} in ${JSON.stringify(body)}`);
}

VISIT_TIMING.inlineMs = 2_000;      // the inline wait and the poll, short for the tests
VISIT_TIMING.pollMs = 20;

/** A fake API whose visits are jobs: `cached` per url (survey_cached), each job done after `polls` status reads (or
 * never: Infinity), `fail` a url whose visit fails. */
async function visitApi(t, { cached = {}, polls = 1, fail } = {}) {
  let n = 0;
  const reads = {};
  const answers = {
    'POST /v1/simulate/visit': (body) => {
      // every visit the layer starts must be a valid E-021 request: an invalid one is refused as the API would
      // (400), so the call fails at once instead of hanging the fake server
      if (!validVisit(body)) {
        return [400, { error: { code: 'unknown_field', message: `not a Request_simulate_visit: ${JSON.stringify(validVisit.errors)}` } }];
      }
      const id = `job_${++n}`;
      const key = body.url ?? body.survey_id;
      reads[id] = { left: polls, sim: `sim_${key.replace(/\W+/g, '_')}`, fail: key === fail };
      answers[`GET /v1/jobs/${id}`] = () => {
        const r = reads[id];
        if (r.fail) return [200, { job_id: id, kind: 'visit', status: 'failed', error: { code: 'capture_failed', message: 'the page did not load', retryable: true } }];
        r.left -= 1;
        return [200, r.left <= 0 ? { job_id: id, kind: 'visit', status: 'done', simulation_id: r.sim, result: { simulation_id: r.sim } }
                                 : { job_id: id, kind: 'visit', status: 'running', progress: { phase: 'loop', done: 1, total: 3 } }];
      };
      return [202, { job_id: id, kind: 'visit', status: 'queued', survey_id: cached[key] ? 'srv_1' : null,
                     survey_cached: Boolean(cached[key]), poll: `/v1/jobs/${id}`, poll_after_s: 1, expires: 'x' }];
    },
    'POST /v1/simulate/compare': () => [200, COMPARE_TEXT],
    'POST /v1/compare': () => [200, { text: 'Comparison by the focus score.', analysis_id: 'cmp_1', expires: 'x' }],
    'POST /v1/analyze': () => [200, { text: 'Design analysed as one screen.', analysis_id: 'an_1', expires: 'x' }],
    'POST /v1/analyze-url': () => [200, { text: 'Page analysed as screens.', analysis_id: 'an_2', expires: 'x' }],
  };
  return fakeApi(t, answers).then((api) => ({ ...api, get seen() { return api.seen.filter((x) => x.route !== 'GET /v1/whoami'); } }));
}

test('the layer words the queued answer and the refusals exactly as Python does (visit-compare-answers.json)', () => {
  for (const s of SAMPLES.jobs) assert.deepEqual(jobsAnswer(s.jobs), s.answer);
  for (const s of SAMPLES.refusals) assert.equal(visitRefusal(s.arguments) ?? null, s.text);
  assert.equal(pyJson({ a: [1, 2.5, 'Café – Über uns 🚀'], b: { c: null, d: true } }),
               '{"a": [1, 2.5, "Café – Über uns 🚀"], "b": {"c": null, "d": true}}');
  assert.deepEqual(LISTING.visit_compare.refusals, Object.fromEntries(Object.entries(LISTING.visit_compare.refusals)));
});

test('every version a simulation_id: one /v1/simulate/compare, never /v1/compare, its text relayed', async (t) => {
  const a = await visitApi(t);
  const r = await rpc(await mcpServer(t, a.url), 'tools/call', call('compare_variants', {
    goal: 'visit', control: { simulation_id: 'sim_a', label: 'old' }, variants: [{ simulation_id: 'sim_b' }, { simulation_id: 'sim_c' }] }));
  assert.equal(r.body.result.isError, undefined);
  assert.equal(r.body.result.content[0].text, COMPARE_TEXT.text);
  assert.deepEqual(a.seen.map((x) => x.route), ['POST /v1/simulate/compare']);
  assert.equal(JSON.stringify(a.seen[0].body),
               JSON.stringify({ control: { simulation_id: 'sim_a', label: 'old' }, variants: [{ simulation_id: 'sim_b' }, { simulation_id: 'sim_c' }], answer: 'text' }));
});

test('a JSON answer of /v1/simulate/compare is relayed as JSON', async (t) => {
  const json = { control: { simulation_id: 'sim_a' }, variants: [{ simulation_id: 'sim_b', deltas: {}, verdict: 'no resolvable difference' }], verdict: 'no resolvable difference' };
  const a = await fakeApi(t, { 'POST /v1/simulate/compare': () => [200, json] });
  const r = await rpc(await mcpServer(t, a.url), 'tools/call', call('compare_variants', {
    goal: 'visit', control: { simulation_id: 'sim_a' }, variants: [{ simulation_id: 'sim_b' }] }));
  assert.deepEqual(JSON.parse(r.body.result.content[0].text), json);
  assert.deepEqual(r.body.result.structuredContent, json);
});

test('pages captured before: their visits run at once, followed inline, then compared by simulation_id', async (t) => {
  const a = await visitApi(t, { cached: { 'https://a.example/': true, 'https://b.example/': true }, polls: 2 });
  const r = await rpc(await mcpServer(t, a.url), 'tools/call', call('compare_variants', {
    goal: 'visit', control: { url: 'https://a.example/', target_text: 'Sign up' }, variants: [{ url: 'https://b.example/', label: 'new' }],
    viewports: ['desktop', 'mobile'], preset: 'scanner', max_seconds: 120, found_when: 'clicked',
    priorities: [{ text: 'Pricing', weight: 2 }, { id: 'e4' }] }));
  assert.equal(r.body.result.content[0].text, COMPARE_TEXT.text);
  const visits = a.seen.filter((x) => x.route === 'POST /v1/simulate/visit').map((x) => x.body);
  assert.equal(visits.length, 2);
  for (const [b, url] of [[visits[0], 'https://a.example/'], [visits[1], 'https://b.example/']]) {
    // found_when is the visit's own field, never inside the goal locator (Request_simulate_goal_target is closed)
    assert.equal(JSON.stringify(b), JSON.stringify({ url, viewports: ['desktop', 'mobile'], preset: 'scanner', max_seconds: 120,
                                                     priorities: [{ text: 'Pricing', weight: 2 }, { id: 'e4' }],
                                                     goal: { text: 'Sign up' }, found_when: 'clicked', renders: 'none', replays: 0 }));
    assertValidVisit(b);
  }
  assert.ok(a.seen.filter((x) => x.route.startsWith('GET /v1/jobs/')).length >= 2);
  assert.equal(a.seen.filter((x) => x.route === 'POST /v1/compare').length, 0);
  const cmp = a.seen.find((x) => x.route === 'POST /v1/simulate/compare').body;
  assert.deepEqual(cmp, { control: { simulation_id: 'sim_https_a_example_' }, variants: [{ simulation_id: 'sim_https_b_example_', label: 'new' }], answer: 'text' });
});

test('page_type goes with every version\'s visit, a {survey_id} one too (a local survey\'s path may say nothing)', async (t) => {
  const a = await visitApi(t, { cached: { srv_000000000000000000000001: true, 'https://b.example/': true } });
  const r = await rpc(await mcpServer(t, a.url), 'tools/call', call('compare_variants', {
    goal: 'visit', control: { survey_id: 'srv_000000000000000000000001', target_text: 'Sign up' },
    variants: [{ url: 'https://b.example/' }], page_type: 'landing' }));
  assert.equal(r.body.result.isError, undefined, JSON.stringify(r.body.result));
  const visits = a.seen.filter((x) => x.route === 'POST /v1/simulate/visit').map((x) => x.body);
  assert.equal(visits.length, 2);
  assert.deepEqual(visits.map((b) => [b.survey_id ?? b.url, b.page_type]),
                   [['srv_000000000000000000000001', 'landing'], ['https://b.example/', 'landing']]);
  for (const b of visits) assertValidVisit(b);
  // without it nothing is added (auto stays the API's default)
  const a2 = await visitApi(t, { cached: { srv_000000000000000000000001: true, 'https://b.example/': true } });
  await rpc(await mcpServer(t, a2.url), 'tools/call', call('compare_variants', {
    goal: 'visit', control: { survey_id: 'srv_000000000000000000000001' }, variants: [{ url: 'https://b.example/' }] }));
  for (const x of a2.seen.filter((y) => y.route === 'POST /v1/simulate/visit')) assert.equal(x.body.page_type, undefined);
});

test('a page captured first: the queued answer, each job with its get_job and the comparison to run after', async (t) => {
  const a = await visitApi(t, { cached: { 'https://a.example/': true } });
  const r = await rpc(await mcpServer(t, a.url), 'tools/call', call('compare_variants', {
    goal: 'visit', control: { url: 'https://a.example/' }, variants: [{ url: 'https://b.example/', label: 'new' }, { simulation_id: 'sim_x' }] }));
  const res = r.body.result;
  const want = jobsAnswer([{ label: 'control', labelled: false, job_id: 'job_1', survey_cached: true },
                           { label: 'new', labelled: true, job_id: 'job_2', survey_cached: false },
                           { label: 'variant 2', labelled: false, simulation_id: 'sim_x' }]);
  assert.equal(res.content[0].text, want.text);
  assert.deepEqual(res.structuredContent, { text: want.text, next_calls: want.next_calls });
  assert.match(res.content[0].text, /^- "new": its page is captured first, then the visit is simulated \(a few minutes\), job job_2\.$/m);
  assert.deepEqual(want.next_calls.map((c) => [c.name, c.arguments.job_id]), [['get_job', 'job_1'], ['get_job', 'job_2'], ['compare_variants', undefined]]);
  // no job was followed (a capture takes minutes) and nothing was compared yet
  assert.equal(a.seen.filter((x) => x.route.startsWith('GET /v1/jobs/') || x.route === 'POST /v1/simulate/compare').length, 0);
});

test('visits that outlast the inline wait: the queued answer with the visits already done filled in', async (t) => {
  VISIT_TIMING.inlineMs = 150;
  t.after(() => { VISIT_TIMING.inlineMs = 2_000; });
  const a = await visitApi(t, { cached: { 'https://a.example/': true, 'https://b.example/': true }, polls: Infinity });
  const r = await rpc(await mcpServer(t, a.url), 'tools/call', call('compare_variants', {
    goal: 'visit', control: { simulation_id: 'sim_a' }, variants: [{ url: 'https://a.example/' }, { url: 'https://b.example/' }] }));
  const text = r.body.result.content[0].text;
  assert.match(text, /^- "control": simulated, simulation_id sim_a\.$/m);
  assert.match(text, /^Next: get_job \{"job_id": "job_1"\}: /m);
  assert.match(text, /"control": \{"simulation_id": "sim_a"\}, "variants": \[\{"simulation_id": "<simulation_id from get_job job_1>"\}/);
  assert.ok(a.seen.filter((x) => x.route.startsWith('GET /v1/jobs/')).length >= 2);
});

test('the request schema check bites: found_when inside the goal, or an unknown field, is not a valid visit', () => {
  assert.equal(validVisit({ url: 'https://a.example/', goal: { text: 'Sign up', found_when: 'clicked' }, renders: 'none' }), false);
  assert.equal(validVisit({ url: 'https://a.example/', label: 'old', renders: 'none' }), false);
  assert.equal(validVisit({ survey_id: 'srv_1', goal: { box: [0.1, 0.2, 0.3, 0.4] }, found_when: 'seen', renders: 'none' }), true);
});

test('a key element by box or element id: the goal locator {box} / {id}, a version\'s own target first', async (t) => {
  const a = await visitApi(t, { cached: { 'https://a.example/': true, 'https://b.example/': true } });
  await rpc(await mcpServer(t, a.url), 'tools/call', call('compare_variants', {
    goal: 'visit', control: { url: 'https://a.example/', target: [0.1, 0.5, 0.3, 0.6] }, variants: [{ url: 'https://b.example/', target: 'e7' }],
    found_when: 'evidence' }));
  const visits = a.seen.filter((x) => x.route === 'POST /v1/simulate/visit').map((x) => x.body);
  assert.deepEqual(visits.map((b) => [b.goal, b.found_when]), [[{ box: [0.1, 0.5, 0.3, 0.6] }, 'evidence'], [{ id: 'e7' }, 'evidence']]);
  visits.forEach(assertValidVisit);
});

test('a failed visit is relayed in the API\'s words', async (t) => {
  const a = await visitApi(t, { cached: { 'https://a.example/': true, 'https://b.example/': true }, fail: 'https://b.example/' });
  const r = await rpc(await mcpServer(t, a.url), 'tools/call', call('compare_variants', {
    goal: 'visit', control: { url: 'https://a.example/' }, variants: [{ url: 'https://b.example/' }] }));
  assert.equal(r.body.result.isError, true);
  assert.equal(r.body.result.content[0].text, 'capture_failed: the page did not load\nSafe to repeat.');
});

test('a visit call the goal cannot take is refused in the exported words, before any request', async (t) => {
  const a = await visitApi(t);
  const url = await mcpServer(t, a.url);
  const cases = [
    [{ goal: 'visit', control: { image_url: 'https://x/a.png' }, variants: [{ url: 'https://b.example/' }] }, 'visit_items'],
    [{ goal: 'visit', control: { url: 'https://a.example/' }, variants: [{ url: 'https://b.example/' }], found_when: 'seen' }, 'visit_found_when'],
    [{ goal: 'focus', control: { url: 'https://a.example/' }, variants: [{ image_url: 'https://x/b.png' }] }, 'visit_only'],
    [{ control: { image_url: 'https://x/a.png' }, variants: [{ image_url: 'https://x/b.png' }], preset: 'reader' }, 'visit_only'],
  ];
  for (const [args, key] of cases) {
    const r = await rpc(url, 'tools/call', call('compare_variants', args));
    assert.equal(r.body.result.isError, true);
    assert.equal(r.body.result.content[0].text, LISTING.visit_compare.refusals[key]);
  }
  assert.equal(a.seen.length, 0);
});

test('the other goals reach /v1/compare with the request of before, byte for byte', async (t) => {
  const a = await visitApi(t);
  const url = await mcpServer(t, a.url);
  const P = [{ text: 'Buy now' }];
  const calls = [
    { control: { analysis_id: 'an_1' }, variants: [{ analysis_id: 'an_2', label: 'b' }] },
    { control: { analysis_id: 'an_1', target_text: 'Buy' }, variants: [{ analysis_id: 'an_2', target_text: 'Buy' }], goal: 'target' },
    { control: { analysis_id: 'an_1' }, variants: [{ analysis_id: 'an_2' }], goal: 'text_load', content_type: 'ad' },
    { control: { analysis_id: 'an_1' }, variants: [{ analysis_id: 'an_2' }], goal: 'hierarchy', priorities: P },
  ];
  for (const args of calls) {
    const r = await rpc(url, 'tools/call', call('compare_variants', args));
    assert.equal(r.body.result.content[0].text, 'Comparison by the focus score.');
    const sent = a.seen.at(-1);
    assert.equal(sent.route, 'POST /v1/compare');
    // the request tools.ts built before S-172: the arguments given, then goal, content_type, renders, answer
    const before = { ...args, goal: args.goal ?? 'focus', content_type: args.content_type ?? 'web', renders: 'none', answer: 'text' };
    assert.equal(JSON.stringify(sent.body), JSON.stringify(before));
  }
  assert.equal(a.seen.filter((x) => x.route.startsWith('POST /v1/simulate')).length, 0);
});

test('analyze_image and analyze_url send over_time only when it is given', async (t) => {
  const a = await visitApi(t);
  const url = await mcpServer(t, a.url);
  const image = { image_url: 'https://x/a.png', target_text: 'Buy' };
  const page = { url: 'https://example.com', max_screens: 3 };
  await rpc(url, 'tools/call', call('analyze_image', image));
  await rpc(url, 'tools/call', call('analyze_url', page));
  await rpc(url, 'tools/call', call('analyze_image', { ...image, over_time: true }));
  await rpc(url, 'tools/call', call('analyze_url', { ...page, over_time: { horizons_s: [1, 3, 5] } }));
  const [i0, u0, i1, u1] = a.seen.map((x) => x.body);
  // without over_time: the requests of before S-172, byte for byte
  assert.equal(JSON.stringify(i0), JSON.stringify({ ...image, content_type: 'web', renders: 'overlay', answer: 'text' }));
  assert.equal(JSON.stringify(u0), JSON.stringify({ ...page, viewports: ['desktop', 'mobile'], max_screens: 3, renders: 'overlay', answer: 'text' }));
  assert.ok(!('over_time' in i0) && !('over_time' in u0));
  assert.equal(i1.over_time, true);
  assert.deepEqual(u1.over_time, { horizons_s: [1, 3, 5] });
  const bad = await rpc(url, 'tools/call', call('analyze_image', { ...image, over_time: { horizon: [1] } }));
  assert.equal(bad.body.result.isError, true);
  assert.match(bad.body.result.content[0].text, /over_time/);
});
