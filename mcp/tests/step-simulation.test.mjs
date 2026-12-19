// End-to-end offline tests for `step_simulation` over real `mcpServer` + `fakeApi` (S-258 / E-020).
import assert from 'node:assert/strict';
import test from 'node:test';
import { fakeApi, mcpServer, rpc } from './helpers.mjs';

const SID = 'ses_000000000000000000000001';

test('step_simulation open -> step -> status -> close routes to /v1/sessions/* with compact text-first output and zero canary leakage', async (t) => {
  const api = await fakeApi(t, {
    'POST /v1/sessions': (body) => [
      201,
      {
        session_id: SID,
        survey_id: 'srv_000000000000000000000001',
        runner_kind: body?.runner_kind ?? 'agent',
        status: 'open',
        viewports: body?.viewports ?? ['desktop'],
        state_budget: { max_states: 25, states_used: 0, max_onnx_frames: 60, onnx_frames_used: 0 },
      },
    ],
    [`POST /v1/sessions/${SID}/states`]: (body) => {
      if (body?.action?.type === 'click' && body?.action?.action_id === 'act_hidden_secret') {
        return [
          400,
          {
            error: {
              code: 'action_not_visible',
              message: 'Requested click target is not currently visible and actionable.',
              fix: 'Inspect observation.visible_actions from the latest step and click only a noticed, visible safe control (or wait/scroll first).',
              retryable: false,
            },
          },
        ];
      }
      if (body?.action?.type === 'leave') {
        return [
          200,
          {
            session_id: SID,
            status: 'done',
            simulation_id: 'sim_000000000000000000000001',
            summary: {
              policy_mode: 'agent_stepwise',
              calibration: 'exploratory',
              exploratory: true,
              srd: null,
              steps: 2,
              elapsed_s: 2.5,
              goal_reached: true,
            },
          },
        ];
      }
      return [
        200,
        {
          session_id: SID,
          status: 'need_states',
          state_key: body?.state_key,
          observation: {
            mode: 'agent_stepwise',
            state_key: body?.state_key,
            viewport: body?.viewport ?? 'desktop',
            step_index: 1,
            elapsed_s: 1.0,
            no_cheat_gate: true,
            unseen_count_hidden: true,
            calibration: 'exploratory',
            exploratory: true,
            srd: null,
            visible_elements: [
              { id: 'h1_hero', tag: 'h1', status: 'read', text: 'Fast transparent pricing', seen_prob: 0.85, read_prob: 0.72 },
            ],
            visible_actions: [
              { action_id: 'toggle_annual', role: 'pricing_toggle', label: 'Annual billing', seen_prob: 0.74 },
            ],
            pacing_hint: { suggested_action: 'click', suggested_dwell_s: 1.2, p_leave_next_step: 0.08 },
            goal_progress_hint: { goal_set: true, status: 'partial_scent', best_visible_scent: 0.65 },
          },
        },
      ];
    },
    [`GET /v1/sessions/${SID}`]: () => [
      200,
      {
        session_id: SID,
        status: 'need_states',
        runner_kind: 'agent',
        last_observation: {
          mode: 'agent_stepwise',
          state_key: 's0_top',
          step_index: 1,
          elapsed_s: 1.0,
          no_cheat_gate: true,
          unseen_count_hidden: true,
          calibration: 'exploratory',
          exploratory: true,
          srd: null,
          visible_elements: [
            { id: 'h1_hero', tag: 'h1', status: 'read', text: 'Fast transparent pricing', seen_prob: 0.85, read_prob: 0.72 },
          ],
          visible_actions: [],
        },
      },
    ],
    [`DELETE /v1/sessions/${SID}`]: () => [
      200,
      { session_id: SID, status: 'cancelled', credits_released: 0, credits_charged: 1 },
    ],
    [`POST /v1/sessions/${SID}/run`]: () => [
      200,
      {
        protocol: 'heatshot-runner/1',
        runner_kind: 'browser_run',
        session_id: SID,
        survey_id: 'srv_000000000000000000000001',
        status: 'done',
        simulation_id: 'sim_000000000000000000000002',
        viewports: ['desktop'],
        safety_mode: 'safe_ui_only',
        states_submitted: 2,
        states_captured: 2,
        unexplored_branch_mass: 0.0,
        state_budget: { max_states: 12, states_used: 2, max_onnx_frames: 60, onnx_frames_used: 2 },
        summary: {
          states_captured: 2,
          policy_mode: 'declared_branches',
          calibration: 'exploratory',
          exploratory: true,
          srd: null,
          branches: [{ label: 'Yearly billing', visit_share: 0.42 }],
        },
        blocked_mutations: [{ method: 'POST', url: 'https://example.com/api/track' }],
        stopped_reason: 'done',
        wall_s: 3.1,
        calibration: 'exploratory',
        exploratory: true,
        srd: null,
        credits_released: 0,
        credits_charged: 1,
      },
    ],
  });

  const url = await mcpServer(t, api.url);

  // 1. open
  const rOpen = await rpc(url, 'tools/call', {
    name: 'step_simulation',
    arguments: { op: 'open', runner_kind: 'agent', viewports: ['desktop'], goal: 'Find annual toggle' },
  });
  assert.equal(rOpen.status, 200);
  assert.equal(rOpen.body.result.isError, undefined);
  assert.deepEqual(rOpen.body.result.content.map((c) => c.type), ['text']);
  assert.equal(rOpen.body.result.structuredContent.session_id, SID);
  assert.match(rOpen.body.result.content[0].text, new RegExp(`Interactive session ${SID} opened`));
  assert.match(rOpen.body.result.content[0].text, /Next:\n- step_simulation/);

  // 2. step
  const rStep = await rpc(url, 'tools/call', {
    name: 'step_simulation',
    arguments: {
      op: 'step',
      session_id: SID,
      action: { type: 'wait', dwell_s: 1.0 },
      state: {
        state_key: 's0_top',
        viewport: 'desktop',
        url_path: '/pricing',
        scroll_y: 0,
        screen_w: 1440,
        screen_h: 900,
        dom_elements: [{ id: 'h1_hero', tag: 'h1', text: 'Fast transparent pricing', box_vp: [100, 80, 620, 160] }],
        clickables: [{ action_id: 'toggle_annual', selector: '[role="switch"]', text: 'Annual billing', box_vp: [100, 220, 460, 290], safe: true }],
      },
    },
  });
  assert.equal(rStep.status, 200);
  assert.equal(rStep.body.result.isError, undefined);
  assert.deepEqual(rStep.body.result.content.map((c) => c.type), ['text']);
  assert.match(rStep.body.result.content[0].text, /Visible elements noticed \(1\)/);
  assert.match(rStep.body.result.content[0].text, /Visible safe actions \(1\)/);
  assert.match(rStep.body.result.content[0].text, /Unseen, off-screen, and pre-reveal elements remain hidden/);
  assert.equal(rStep.body.result.structuredContent.observation.no_cheat_gate, true);
  assert.equal(rStep.body.result.structuredContent.observation.calibration, 'exploratory');
  assert.equal(rStep.body.result.structuredContent.observation.srd, null);

  // 3. status
  const rStatus = await rpc(url, 'tools/call', {
    name: 'step_simulation',
    arguments: { op: 'status', session_id: SID },
  });
  assert.equal(rStatus.status, 200);
  assert.equal(rStatus.body.result.isError, undefined);
  assert.match(rStatus.body.result.content[0].text, new RegExp(SID));

  // 4. leave -> done with exploratory label and get_analysis next_call
  const rLeave = await rpc(url, 'tools/call', {
    name: 'step_simulation',
    arguments: {
      op: 'step',
      session_id: SID,
      action: { type: 'leave', reason: 'found toggle' },
      state: { state_key: 's0_top', viewport: 'desktop', url_path: '/pricing', scroll_y: 0, screen_w: 1440, screen_h: 900, dom_elements: [], clickables: [] },
    },
  });
  assert.equal(rLeave.status, 200);
  assert.equal(rLeave.body.result.isError, undefined);
  assert.equal(rLeave.body.result.structuredContent.status, 'done');
  assert.equal(rLeave.body.result.structuredContent.simulation_id, 'sim_000000000000000000000001');
  assert.equal(rLeave.body.result.structuredContent.next_calls[0].name, 'step_simulation');
  assert.equal(rLeave.body.result.structuredContent.next_calls[0].arguments.op, 'open');

  // 5. close (N3: credits_released / credits_charged MUST be omitted from structuredContent & text)
  const rClose = await rpc(url, 'tools/call', {
    name: 'step_simulation',
    arguments: { op: 'close', session_id: SID },
  });
  assert.equal(rClose.status, 200);
  assert.equal(rClose.body.result.structuredContent.status, 'cancelled');
  assert.equal(rClose.body.result.structuredContent.credits_released, undefined);
  assert.equal(rClose.body.result.structuredContent.credits_charged, undefined);
  assert.doesNotMatch(rClose.body.result.content[0].text, /credits_released|credits_charged/);

  // 6. D1 fail-closed click error surfaces cleanly with isError: true and zero hidden target echo
  const rBadClick = await rpc(url, 'tools/call', {
    name: 'step_simulation',
    arguments: {
      op: 'step',
      session_id: SID,
      action: { type: 'click', action_id: 'act_hidden_secret' },
      state: { state_key: 's0_top', viewport: 'desktop', url_path: '/pricing', scroll_y: 0, screen_w: 1440, screen_h: 900, dom_elements: [], clickables: [] },
    },
  });
  assert.equal(rBadClick.body.result.isError, true);
  assert.match(rBadClick.body.result.content[0].text, /action_not_visible/);
  assert.doesNotMatch(rBadClick.body.result.content[0].text, /act_hidden_secret/);

  // 7. op="open" (browser_run) chains next_calls -> op="run_browser", and op="run_browser" returns DDR-010 text-first without credits
  const rOpenBr = await rpc(url, 'tools/call', {
    name: 'step_simulation',
    arguments: { op: 'open', runner_kind: 'browser_run', url: 'https://example.com/pricing', viewports: ['desktop'] },
  });
  assert.equal(rOpenBr.status, 200);
  assert.equal(rOpenBr.body.result.isError, undefined);
  assert.equal(rOpenBr.body.result.structuredContent.next_calls[0].arguments.op, 'run_browser');

  const rRunBr = await rpc(url, 'tools/call', {
    name: 'step_simulation',
    arguments: { op: 'run_browser', session_id: SID },
  });
  assert.equal(rRunBr.status, 200);
  assert.equal(rRunBr.body.result.isError, undefined);
  assert.deepEqual(rRunBr.body.result.content.map((c) => c.type), ['text']);
  assert.match(rRunBr.body.result.content[0].text, /Browser interactive exploration/);
  assert.match(rRunBr.body.result.content[0].text, /States captured: 2, blocked mutations: 1/);
  assert.match(rRunBr.body.result.content[0].text, /Yearly billing/);
  assert.match(rRunBr.body.result.content[0].text, /exploratory/);
  assert.doesNotMatch(rRunBr.body.result.content[0].text, /credits_released|credits_charged|\bnull\b/);
  assert.equal(rRunBr.body.result.structuredContent.status, 'done');
  assert.equal(rRunBr.body.result.structuredContent.srd, null);
  assert.equal(rRunBr.body.result.structuredContent.credits_released, undefined);
  assert.equal(rRunBr.body.result.structuredContent.credits_charged, undefined);

  // 8. missing session_id fails cleanly
  const rBad = await rpc(url, 'tools/call', {
    name: 'step_simulation',
    arguments: { op: 'status' },
  });
  assert.equal(rBad.body.result.isError, true);
  assert.match(rBad.body.result.content[0].text, /session_id/);
});
