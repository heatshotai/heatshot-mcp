// End-to-end offline tests for `simulate_visit` and `get_analysis` (`sim_*`) over real `mcpServer` + `fakeApi` (S-170).
import assert from 'node:assert/strict';
import test from 'node:test';
import { setSimulateVisitTestOptions } from '../dist/tools_sim.js';
import { fakeApi, mcpServer, rpc } from './helpers.mjs';

const STRIP_PIC = {
  label: 'visit strip of desktop',
  mime: 'image/png',
  b64: 'iVBORw0KGgoAAAANSUhEUg==',
  kind: 'visit_strip',
  viewport: 'desktop',
};

const DONE_TEXT_PAYLOAD = {
  text:
    'Simulated visit of https://plausible.io.\n' +
    'Basis: of 200 simulated first-time visitors.\n' +
    '== desktop ==\n' +
    '  Time on page: median 36.0 s (±4.5 s).\n' +
    'simulation_id sim_000000000000000000000001 · survey_id srv_000000000000000000000009 (kept 24 h).\n' +
    'Next: compare_variants {"goal": "visit", "control": {"simulation_id": "sim_000000000000000000000001"}, "variants": [{"url": "<changed page url>"}]}',
  pictures: [STRIP_PIC],
  pictures_line: 'This is the simulated visit strip. Read it yourself, or use the numbers the tool gives. Pictures: visit strip of desktop.',
  next_calls: [
    {
      name: 'compare_variants',
      arguments: { goal: 'visit', control: { simulation_id: 'sim_000000000000000000000001' }, variants: [{ url: '<changed page url>' }] },
      why: 'Compare a changed page against this simulated visit.',
    },
  ],
};

test('simulate_visit with survey_cached: true polls fast and returns inline answer with visit strip picture and NO structuredContent (DDR-010)', async (t) => {
  let polls = 0;
  setSimulateVisitTestOptions({ pollDelayMs: 10, inlineTimeoutMs: 2_000 });
  t.after(() => setSimulateVisitTestOptions(undefined));

  const api = await fakeApi(t, {
    'POST /v1/simulate/visit': () => [
      202,
      {
        job_id: 'job_cached_1',
        kind: 'visit',
        status: 'queued',
        survey_id: 'srv_000000000000000000000009',
        survey_cached: true,
        poll: '/v1/jobs/job_cached_1',
        poll_after_s: 1,
      },
    ],
    'GET /v1/jobs/job_cached_1': () => {
      polls += 1;
      if (polls < 2) {
        return [
          200,
          {
            job_id: 'job_cached_1',
            kind: 'visit',
            status: 'running',
            survey_id: 'srv_000000000000000000000009',
            survey_cached: true,
            progress: { phase: 'loop', done: 1, total: 2 },
            poll_after_s: 1,
          },
        ];
      }
      return [200, { status: 'done', simulation_id: 'sim_000000000000000000000001', ...DONE_TEXT_PAYLOAD }];
    },
  });

  const url = await mcpServer(t, api.url);
  const r = await rpc(url, 'tools/call', {
    name: 'simulate_visit',
    arguments: { url: 'https://plausible.io', detail: 'detailed' },
  });

  assert.equal(r.status, 200);
  const res = r.body.result;
  assert.equal(res.isError, undefined);
  assert.equal(polls, 2);
  // POST /v1/simulate/visit strictly rejects `detail`; forwarded only on GET /v1/jobs/{id}?detail=detailed
  const postCall = api.seen.find((x) => x.route === 'POST /v1/simulate/visit');
  assert.equal(postCall.body.detail, undefined);
  const pollCall = api.seen.find((x) => x.route === 'GET /v1/jobs/job_cached_1');
  assert.equal(pollCall.query.answer, 'text');
  assert.equal(pollCall.query.detail, 'detailed');
  // DDR-010: text + pictures_line + image block, and NEVER structuredContent alongside ImageContent
  assert.deepEqual(res.content.map((c) => c.type), ['text', 'text', 'image']);
  assert.match(res.content[0].text, /Simulated visit of https:\/\/plausible\.io/);
  assert.match(res.content[1].text, /^This is the simulated visit strip\./);
  assert.equal(res.content[2].data, STRIP_PIC.b64);
  assert.equal(res.content[2].mimeType, 'image/png');
  assert.equal(res.structuredContent, undefined);
});

test('simulate_visit with survey_cached: false returns immediately with get_job next call and NEVER polls', async (t) => {
  setSimulateVisitTestOptions({ pollDelayMs: 5, inlineTimeoutMs: 500 });
  t.after(() => setSimulateVisitTestOptions(undefined));

  const api = await fakeApi(t, {
    'POST /v1/simulate/visit': () => [
      202,
      {
        job_id: 'job_cold_42',
        kind: 'visit',
        status: 'queued',
        survey_id: null,
        survey_cached: false,
        poll: '/v1/jobs/job_cold_42',
        poll_after_s: 15,
      },
    ],
    'GET /v1/jobs/job_cold_42': () => {
      throw new Error('must not poll when survey_cached is false');
    },
  });

  const url = await mcpServer(t, api.url);
  const r = await rpc(url, 'tools/call', {
    name: 'simulate_visit',
    arguments: { url: 'https://example.com' },
  });

  assert.equal(r.status, 200);
  const res = r.body.result;
  assert.equal(res.isError, undefined);
  assert.equal(api.seen.filter((x) => x.route.startsWith('GET /v1/jobs/')).length, 0);
  assert.equal(res.structuredContent.job_id, 'job_cold_42');
  assert.equal(res.structuredContent.survey_cached, false);
  assert.equal(res.structuredContent.next_calls[0].name, 'get_job');
  assert.deepEqual(res.structuredContent.next_calls[0].arguments, { job_id: 'job_cold_42' });
  assert.match(res.content[0].text, /job_cold_42/);
});

test('simulate_visit with survey_cached: true exceeding poll deadline returns clean job fallback with get_job', async (t) => {
  let polls = 0;
  setSimulateVisitTestOptions({ pollDelayMs: 15, inlineTimeoutMs: 60 });
  t.after(() => setSimulateVisitTestOptions(undefined));

  const api = await fakeApi(t, {
    'POST /v1/simulate/visit': () => [
      202,
      {
        job_id: 'job_slow_7',
        kind: 'visit',
        status: 'queued',
        survey_id: 'srv_slow',
        survey_cached: true,
        poll_after_s: 1,
      },
    ],
    'GET /v1/jobs/job_slow_7': () => {
      polls += 1;
      return [
        200,
        {
          job_id: 'job_slow_7',
          kind: 'visit',
          status: 'running',
          survey_id: 'srv_slow',
          survey_cached: true,
          progress: { phase: 'replays', done: 1, total: 3 },
          poll_after_s: 2,
        },
      ];
    },
  });

  const url = await mcpServer(t, api.url);
  const start = Date.now();
  const r = await rpc(url, 'tools/call', {
    name: 'simulate_visit',
    arguments: { survey_id: 'srv_slow' },
  });
  const elapsed = Date.now() - start;

  assert.equal(r.status, 200);
  assert.ok(polls >= 1, `expected at least 1 poll, got ${polls}`);
  assert.ok(elapsed < 1_000, `expected fast timeout fallback, took ${elapsed} ms`);
  const res = r.body.result;
  assert.equal(res.isError, undefined);
  assert.equal(res.structuredContent.job_id, 'job_slow_7');
  assert.equal(res.structuredContent.status, 'running');
  assert.equal(res.structuredContent.next_calls[0].name, 'get_job');
  assert.deepEqual(res.structuredContent.next_calls[0].arguments, { job_id: 'job_slow_7' });
});

test('get_analysis routes sim_* IDs to GET /v1/simulations/{id} on the light entry with optional viewport filter', async (t) => {
  const simPayload = {
    contract: 'simulation-v1',
    kind: 'visit',
    simulation_id: 'sim_000000000000000000000099',
    viewports: { desktop: { numbers: { never_scroll: { value: 0.2, srd: 0.04, unit: 'share' } } } },
  };
  const heavy = await fakeApi(t, {
    'GET /v1/analyses/an_1/screen': () => [200, { analysis_id: 'an_1', data: { focus: { score: 50 } } }],
  });
  const light = await fakeApi(t, {
    'GET /v1/simulations/sim_000000000000000000000099': () => [200, simPayload],
    'GET /v1/analyses/an_1/screen': () => [200, { analysis_id: 'an_1', data: { focus: { score: 50 } } }],
  });

  const url = await mcpServer(t, heavy.url, { lightUrl: light.url });
  const r = await rpc(url, 'tools/call', {
    name: 'get_analysis',
    arguments: { analysis_id: 'sim_000000000000000000000099', viewport: 'desktop', max_elements: 40 },
  });
  assert.equal(r.status, 200);
  assert.equal(r.body.result.isError, undefined);
  assert.deepEqual(r.body.result.structuredContent, { ...simPayload, next_calls: [] });

  const call = light.seen.find((x) => x.route === 'GET /v1/simulations/sim_000000000000000000000099');
  assert.ok(call, 'expected GET /v1/simulations/{id} on light entry');
  assert.equal(call.query.viewport, 'desktop');
  assert.equal(call.query.max_elements, '40');
  assert.equal(heavy.seen.filter((x) => x.route.includes('/simulations/')).length, 0);

  // Regular analysis_id still routes to /v1/analyses/{id}/screen and ignores max_elements
  const regular = await rpc(url, 'tools/call', { name: 'get_analysis', arguments: { analysis_id: 'an_1', max_elements: 40 } });
  assert.equal(regular.body.result.isError, undefined);
  const regCall = light.seen.find((x) => x.route === 'GET /v1/analyses/an_1/screen');
  assert.ok(regCall);
  assert.equal(regCall.query.max_elements, undefined);
});

test('simulate_visit normalizes string goal, devices alias, and renders: overlay -> strip', async (t) => {
  const api = await fakeApi(t, {
    'POST /v1/simulate/visit': () => [200, DONE_TEXT_PAYLOAD],
  });
  const url = await mcpServer(t, api.url);

  const r = await rpc(url, 'tools/call', {
    name: 'simulate_visit',
    arguments: {
      url: 'https://example.com/pricing',
      devices: ['mobile'],
      goal: 'Start free trial',
      renders: 'overlay',
      preset: 'scanner',
      detail: 'detailed',
    },
  });
  assert.equal(r.status, 200);
  assert.equal(r.body.result.isError, undefined);

  const sent = api.seen.find((x) => x.route === 'POST /v1/simulate/visit');
  assert.ok(sent);
  assert.deepEqual(sent.body, {
    url: 'https://example.com/pricing',
    viewports: ['mobile'],
    goal: { text: 'Start free trial' },
    renders: 'strip',
    preset: 'scanner',
    answer: 'text',
  });
  assert.equal(sent.body.detail, undefined);

  // Contract v1.2: goal object element_id -> id alias + box_css/viewport + found_when forwarded
  const r2 = await rpc(url, 'tools/call', {
    name: 'simulate_visit',
    arguments: {
      url: 'https://example.com/pricing',
      goal: { element_id: 'e5', box_css: [100, 420, 260, 468], viewport: [1440, 900], label: 'Start button' },
      found_when: 'clicked',
    },
  });
  assert.equal(r2.status, 200);
  assert.equal(r2.body.result.isError, undefined);
  const sent2 = api.seen.filter((x) => x.route === 'POST /v1/simulate/visit').at(-1);
  assert.deepEqual(sent2.body.goal, { id: 'e5', box_css: [100, 420, 260, 468], viewport: [1440, 900], label: 'Start button' });
  assert.equal(sent2.body.found_when, 'clicked');
});

test('simulate_visit refuses unknown args, image_b64, and missing url/survey_id before calling the API', async (t) => {
  const api = await fakeApi(t);
  const url = await mcpServer(t, api.url);

  const unknown = await rpc(url, 'tools/call', {
    name: 'simulate_visit',
    arguments: { url: 'https://example.com', bogus_flag: true },
  });
  assert.equal(unknown.body.result.isError, true);
  assert.match(unknown.body.result.content[0].text, /^bad_arguments: simulate_visit: bogus_flag is not an argument/);

  const b64 = await rpc(url, 'tools/call', {
    name: 'simulate_visit',
    arguments: { image_b64: 'iVBORw0KGgo=' },
  });
  assert.equal(b64.body.result.isError, true);
  assert.match(b64.body.result.content[0].text, /image_b64 is not an argument/);
  assert.match(b64.body.result.content[0].text, /open_upload/);

  const neither = await rpc(url, 'tools/call', {
    name: 'simulate_visit',
    arguments: { preset: 'reader' },
  });
  assert.equal(neither.body.result.isError, true);
  assert.match(neither.body.result.content[0].text, /requires url, survey_id or local_survey_upload_id/);

  // Defect 1: max_seconds > 300 refused MCP-side before hitting the API
  const tooLong = await rpc(url, 'tools/call', {
    name: 'simulate_visit',
    arguments: { url: 'https://example.com', max_seconds: 600 },
  });
  assert.equal(tooLong.body.result.isError, true);
  assert.match(tooLong.body.result.content[0].text, /^bad_arguments: simulate_visit: max_seconds must be <= 300/);

  // Defect 2: invalid page_type ("pricing") refused MCP-side before hitting the API
  const badPageType = await rpc(url, 'tools/call', {
    name: 'simulate_visit',
    arguments: { url: 'https://example.com', page_type: 'pricing' },
  });
  assert.equal(badPageType.body.result.isError, true);
  assert.match(badPageType.body.result.content[0].text, /^bad_arguments: simulate_visit: page_type must be one of/);

  const badPanel = await rpc(url, 'tools/call', {
    name: 'simulate_visit',
    arguments: { url: 'https://example.com', panel: 150 },
  });
  assert.equal(badPanel.body.result.isError, true);
  assert.match(badPanel.body.result.content[0].text, /^bad_arguments: simulate_visit: panel must be one of/);

  const badOverlays = await rpc(url, 'tools/call', {
    name: 'simulate_visit',
    arguments: { url: 'https://example.com', overlays: 'x' },
  });
  assert.equal(badOverlays.body.result.isError, true);
  assert.match(badOverlays.body.result.content[0].text, /^bad_arguments: simulate_visit: overlays must be one of/);

  assert.equal(api.seen.filter((x) => x.route === 'POST /v1/simulate/visit').length, 0);
});

test('simulate_visit forwards published panel values (100, 200, 500) to POST /v1/simulate/visit', async (t) => {
  const api = await fakeApi(t, {
    'POST /v1/simulate/visit': (body) => {
      assert.equal(body.panel, 100);
      assert.equal(body.survey_id, 'srv_000000000000000000000009');
      return [
        202,
        {
          job_id: 'job_panel_1',
          kind: 'visit',
          status: 'queued',
          survey_cached: false,
          survey_id: 'srv_000000000000000000000009',
          text: 'Simulation job job_panel_1 (visit): queued.\nNext: get_job {"job_id": "job_panel_1"}  (Poll.)',
        },
      ];
    },
  });
  const url = await mcpServer(t, api.url);
  const res = (await rpc(url, 'tools/call', {
    name: 'simulate_visit',
    arguments: { survey_id: 'srv_000000000000000000000009', panel: 100 },
  })).body.result;
  assert.equal(res.isError, undefined);
  assert.equal(api.seen.filter((x) => x.route === 'POST /v1/simulate/visit').length, 1);
});

test('simulate_visit forwards overlays only when explicitly provided (S-201 Contract 1.8.0)', async (t) => {
  const bodies = [];
  const api = await fakeApi(t, {
    'POST /v1/simulate/visit': (body) => {
      bodies.push(body);
      return [
        202,
        {
          job_id: `job_ov_${bodies.length}`,
          kind: 'visit',
          status: 'queued',
          survey_cached: false,
          survey_id: 'srv_000000000000000000000010',
          text: `Simulation job job_ov_${bodies.length} (visit): queued.\nNext: get_job {"job_id": "job_ov_${bodies.length}"}  (Poll.)`,
        },
      ];
    },
  });
  const url = await mcpServer(t, api.url);
  const r1 = (await rpc(url, 'tools/call', {
    name: 'simulate_visit',
    arguments: { url: 'https://airtable.com' },
  })).body.result;
  assert.equal(r1.isError, undefined);
  assert.equal('overlays' in bodies[0], false);

  const r2 = (await rpc(url, 'tools/call', {
    name: 'simulate_visit',
    arguments: { url: 'https://airtable.com', overlays: 'hidden' },
  })).body.result;
  assert.equal(r2.isError, undefined);
  assert.equal(bodies[1].overlays, 'hidden');
});

test('get_job returns compact text + ImageContent pictures for simulation jobs and falls back cleanly for batch jobs', async (t) => {
  const api = await fakeApi(t, {
    'GET /v1/jobs/job_sim_done': (_body, query) => {
      assert.equal(query.answer, 'text');
      return [200, DONE_TEXT_PAYLOAD];
    },
    'GET /v1/jobs/job_batch_1': (_body, query) => {
      if (query.answer === 'text') {
        return [400, { error: { code: 'bad_answer', message: 'answer: text applies to simulation jobs, not batch jobs', retryable: false } }];
      }
      return [200, { job_id: 'job_batch_1', status: 'done', done: 2, total: 2, items: [] }];
    },
  });
  const url = await mcpServer(t, api.url);

  const simRes = (await rpc(url, 'tools/call', { name: 'get_job', arguments: { job_id: 'job_sim_done' } })).body.result;
  assert.equal(simRes.isError, undefined);
  assert.equal(simRes.structuredContent, undefined); // DDR-010: never structuredContent beside pictures
  assert.equal(simRes.content[0].type, 'text');
  assert.match(simRes.content[0].text, /Simulated visit/);
  const images = simRes.content.filter((c) => c.type === 'image');
  assert.equal(images.length, DONE_TEXT_PAYLOAD.pictures.length);

  const batchRes = (await rpc(url, 'tools/call', { name: 'get_job', arguments: { job_id: 'job_batch_1' } })).body.result;
  assert.equal(batchRes.isError, undefined);
  assert.equal(batchRes.structuredContent.job_id, 'job_batch_1');
  assert.equal(batchRes.structuredContent.status, 'done');
});

test('get_analysis on sim_* strips huge base64 picture blobs while keeping picture metadata', async (t) => {
  const bigB64 = 'A'.repeat(20000);
  const api = await fakeApi(t, {
    'GET /v1/simulations/sim_000000000000000000000077': () => [
      200,
      {
        contract: 'simulation-v1',
        kind: 'visit',
        simulation_id: 'sim_000000000000000000000077',
        viewports: { desktop: { elements: [] } },
        pictures: [
          { label: 'Desktop visit strip', mime: 'image/png', kind: 'visit_strip', viewport: 'desktop', b64: bigB64 },
        ],
      },
    ],
  });
  const url = await mcpServer(t, api.url);
  const r = (await rpc(url, 'tools/call', { name: 'get_analysis', arguments: { analysis_id: 'sim_000000000000000000000077' } })).body.result;
  assert.equal(r.isError, undefined);
  assert.ok(r.content[0].text.length < 1000, `expected stripped JSON <1000 chars, got ${r.content[0].text.length}`);
  assert.equal(r.structuredContent.pictures[0].label, 'Desktop visit strip');
  assert.equal(r.structuredContent.pictures[0].b64, undefined);
});
