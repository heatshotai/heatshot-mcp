// compare_variants analyses a comparison's new versions at once, each on its own API instance (F5, S-106): /v1/analyze
// with compare_item for every new version, then /v1/compare by analysis_id (mcp/src/tools.ts analysedInParallel).
import assert from 'node:assert/strict';
import test from 'node:test';
import { fakeApi, KEY, mcpServer, rpc } from './helpers.mjs';

const DELAY = 300;
function api(t, { failUrl } = {}) {
  let n = 0;
  const inFlight = { now: 0, max: 0 };
  return fakeApi(t, {
    'POST /v1/analyze': (body) => new Promise((resolve) => {
      inFlight.now += 1; inFlight.max = Math.max(inFlight.max, inFlight.now);
      setTimeout(() => {
        inFlight.now -= 1;
        if (failUrl && body.image_url === failUrl) resolve([422, { error: { code: 'fetch_failed', message: 'the image address answered 404' } }]);
        else resolve([200, { analysis_id: `an_${String(++n).padStart(24, '0')}`, expires: 'x' }]);
      }, DELAY);
    }),
    'POST /v1/compare': () => [200, { text: 'Comparison by the focus score.', analysis_id: 'cmp_1', expires: 'x' }],
  }).then((a) => ({ ...a, inFlight }));
}
const call = (args) => ({ name: 'compare_variants', arguments: args });

test('three new versions: analysed at once with compare_item, then compared by analysis_id (labels and targets kept)', async (t) => {
  const a = await api(t);
  const url = await mcpServer(t, a.url);
  const r = await rpc(url, 'tools/call', call({
    control: { image_url: 'https://x/a.png', label: 'a', target_text: 'Buy' },
    variants: [{ upload_id: 'up_b', label: 'b', target_text: 'Buy' }, { image_url: 'https://x/c.png', label: 'c' }],
    goal: 'target', priorities: undefined, content_type: 'ad' }));
  assert.equal(r.body.result.content[0].text, 'Comparison by the focus score.');
  assert.equal(a.inFlight.max, 3);                         // all three analyses were in flight at once (the proof of parallel; wall time varies with the box's load)
  const analyses = a.seen.filter((x) => x.route === 'POST /v1/analyze').map((x) => x.body);
  assert.equal(analyses.length, 3);
  for (const b of analyses) {
    assert.equal(b.compare_item, true);
    assert.equal(b.content_type, 'ad');
    assert.equal(b.renders, 'none');
    assert.equal(b.goal, undefined);                       // the comparison's own fields stay with the comparison
    assert.equal(b.label, undefined);                      // /v1/analyze takes no label (it would refuse the call)
  }
  assert.deepEqual(analyses.map((b) => b.image_url ?? b.upload_id).sort(), ['https://x/a.png', 'https://x/c.png', 'up_b']);
  const cmp = a.seen.find((x) => x.route === 'POST /v1/compare').body;
  assert.equal(cmp.goal, 'target');
  assert.equal(cmp.content_type, 'ad');
  assert.equal(cmp.answer, 'text');
  assert.ok(cmp.control.analysis_id && !cmp.control.image_url);
  assert.equal(cmp.control.label, 'a');
  assert.equal(cmp.control.target_text, 'Buy');
  assert.deepEqual(cmp.variants.map((v) => [v.label, Boolean(v.analysis_id), v.upload_id ?? v.image_url]), [['b', true, undefined], ['c', true, undefined]]);
});

test('the comparison\'s priorities go with each analysis, so the stored versions need no re-measure', async (t) => {
  const a = await api(t);
  const P = [{ text: 'Start free trial', box: [0.6, 0.7, 0.9, 0.8] }, { text: 'Pricing' }];
  await rpc(await mcpServer(t, a.url), 'tools/call', call({
    control: { image_url: 'https://x/a.png' }, variants: [{ image_url: 'https://x/b.png' }], goal: 'hierarchy', priorities: P }));
  for (const x of a.seen.filter((s) => s.route === 'POST /v1/analyze')) assert.deepEqual(x.body.priorities, P);
  assert.deepEqual(a.seen.find((x) => x.route === 'POST /v1/compare').body.priorities, P);
});

test('one new version, or none: the comparison is one call, as before', async (t) => {
  const a = await api(t);
  const url = await mcpServer(t, a.url);
  await rpc(url, 'tools/call', call({ control: { analysis_id: 'an_1' }, variants: [{ image_url: 'https://x/b.png' }] }));
  await rpc(url, 'tools/call', call({ control: { analysis_id: 'an_1' }, variants: [{ analysis_id: 'an_2' }] }));
  assert.equal(a.seen.filter((x) => x.route === 'POST /v1/analyze').length, 0);
  const cmps = a.seen.filter((x) => x.route === 'POST /v1/compare').map((x) => x.body);
  assert.equal(cmps[0].variants[0].image_url, 'https://x/b.png');
});

test('a version that fails to analyse goes to the comparison as given: the API words its error, the others are not analysed twice', async (t) => {
  const a = await api(t, { failUrl: 'https://x/missing.png' });
  await rpc(await mcpServer(t, a.url), 'tools/call', call({
    control: { image_url: 'https://x/a.png', label: 'a' }, variants: [{ image_url: 'https://x/missing.png', label: 'b' }] }));
  const cmp = a.seen.find((x) => x.route === 'POST /v1/compare').body;
  assert.ok(cmp.control.analysis_id);
  assert.equal(cmp.variants[0].image_url, 'https://x/missing.png');
  assert.equal(cmp.variants[0].analysis_id, undefined);
  assert.equal(a.seen.filter((x) => x.route === 'POST /v1/analyze').length, 2);
});
