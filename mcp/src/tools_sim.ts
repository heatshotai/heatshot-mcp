/**
 * Composite handler for the `simulate_visit` MCP tool (E-022 / S-170, Contract v1).
 *
 * Follows ADR 0007 and DDR-010:
 * - Calls `POST /v1/simulate/visit` with `answer: "text"` and normalized arguments (`devices` -> `viewports`,
 *   string `goal` -> `{text}`, `renders: "overlay"` -> `"strip"`).
 * - When `survey_cached === true`, polls `GET /v1/jobs/{job_id}` (respecting `poll_after_s`, up to
 *   `inlineTimeoutMs = 50_000` ms while `runtime.ts` SSE keep-alive fires at 10 s) so cached-survey visits
 *   answer inline; if still running at the deadline, falls back cleanly to the job-status answer with `get_job`.
 * - When `survey_cached === false`, returns immediately with the 202 job answer and `get_job` next call
 *   without blocking for a cold 5-10 minute survey capture.
 * - Relays Seam A `{text, pictures, pictures_line}` directly without re-wording; NEVER attaches
 *   `structuredContent` alongside `ImageContent` (DDR-010: Claude Code hides text and pictures when
 *   `structuredContent` is present).
 */

import type { ApiClient } from './api.js';
import { type NextCall, type NextRule, nextCalls } from './next.js';
import { type Content, type ContentResult, UserError } from './runtime.js';

type Args = Record<string, any>;

export type SimPicture = { label: string; mime: string; b64: string; kind?: string; viewport?: string };

export type SimulateVisitOptions = {
  /** Max time to poll a cached-survey job inline before returning job status (default 50,000 ms). */
  inlineTimeoutMs?: number;
  /** Optional fixed poll interval in ms (overrides `poll_after_s`; useful for deterministic tests). */
  pollDelayMs?: number;
  /** Optional clock override for deterministic tests. */
  now?: () => number;
  /** Optional sleep override for deterministic tests. */
  sleep?: (ms: number) => Promise<void>;
};

export const DEFAULT_INLINE_TIMEOUT_MS = 50_000;
const DEFAULT_POLL_DELAY_MS = 2_000;
const MIN_POLL_DELAY_MS = 5;
const MAX_POLL_DELAY_MS = 10_000;
const DEFAULT_STRIP_GUIDE = 'This is the simulated visit strip. Read it yourself, or use the numbers the tool gives.';

let testOverrides: SimulateVisitOptions | undefined;

/** Optional test-only hook to tune poll timing when driving `simulate_visit` through `mcpServer`. */
export function setSimulateVisitTestOptions(opts: SimulateVisitOptions | undefined): void {
  testOverrides = opts;
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Normalize MCP `simulate_visit` arguments into the E-021 `POST /v1/simulate/visit` request body. */
export function normalizeSimulateVisitArgs(args: Args): Args {
  const out: Args = {};
  if (args.url) out.url = args.url;
  if (args.survey_id) out.survey_id = args.survey_id;
  if (args.local_survey_upload_id) out.local_survey_upload_id = args.local_survey_upload_id;

  const vps = args.viewports ?? args.devices;
  if (Array.isArray(vps) && vps.length) out.viewports = vps;
  else if (!out.local_survey_upload_id) out.viewports = ['desktop', 'mobile']; // a local survey: the bundle's own

  if (args.priorities !== undefined && args.priorities !== null) out.priorities = args.priorities;

  if (typeof args.goal === 'string') {
    out.goal = { text: args.goal };
  } else if (args.goal && typeof args.goal === 'object') {
    const { element_id, ...rest } = args.goal as Record<string, unknown>;
    out.goal = element_id !== undefined && rest.id === undefined ? { ...rest, id: element_id } : rest;
  }

  if (args.found_when && out.goal) out.found_when = args.found_when;
  if (args.goal_form) out.goal_form = args.goal_form;
  if (args.preset) out.preset = args.preset;
  if (args.dials !== undefined && args.dials !== null) out.dials = args.dials;
  if (args.panel !== undefined && args.panel !== null) out.panel = args.panel;
  if (args.mode) out.mode = args.mode;
  if (args.max_seconds !== undefined && args.max_seconds !== null) out.max_seconds = args.max_seconds;
  if (args.page_type) out.page_type = args.page_type;
  if (args.overlays) out.overlays = args.overlays;
  if (args.survey_mode) out.survey_mode = args.survey_mode;

  const rawRenders = args.renders ?? 'strip';
  out.renders = rawRenders === 'overlay' ? 'strip' : rawRenders;
  // `detail` is NOT accepted in POST /v1/simulate/visit (strict unknown_field check); forwarded only as a
  // query param on GET /v1/jobs/{id}?answer=text&detail=detailed when detail === "detailed".
  if (args.fresh) out.fresh = true;
  out.answer = 'text';
  return out;
}

/** Relay a Seam A `{text, pictures?, pictures_line?}` payload; never attaches `structuredContent` with pictures. */
function simTextAnswer(r: {
  text: string;
  pictures?: SimPicture[];
  pictures_line?: string | null;
}): ContentResult {
  const content: Content[] = [{ type: 'text', text: r.text }];
  if (Array.isArray(r.pictures) && r.pictures.length > 0) {
    const line =
      r.pictures_line ?? `${DEFAULT_STRIP_GUIDE} Pictures: ${r.pictures.map((p) => p.label).join(', ')}.`;
    content.push({ type: 'text', text: line });
    for (const p of r.pictures) {
      content.push({ type: 'image', data: p.b64, mimeType: p.mime || 'image/png' });
    }
  }
  return { content };
}

function rawJobFallback(data: Record<string, any>): ContentResult {
  if (typeof data.text === 'string') {
    return simTextAnswer(data as { text: string; pictures?: SimPicture[]; pictures_line?: string | null });
  }
  const jobId = data.job_id;
  const nextCalls = Array.isArray(data.next_calls)
    ? data.next_calls
    : jobId
      ? [
          {
            name: 'get_job',
            arguments: { job_id: jobId },
            why: 'Poll until the simulation job finishes and returns the visit results.',
          },
        ]
      : [];
  const clean: Record<string, unknown> = {
    ...(jobId !== undefined ? { job_id: jobId } : {}),
    status: data.status ?? 'queued',
    ...(data.kind !== undefined ? { kind: data.kind } : {}),
    ...(data.survey_id !== undefined ? { survey_id: data.survey_id } : {}),
    ...(data.survey_cached !== undefined ? { survey_cached: data.survey_cached } : {}),
    ...(data.progress !== undefined ? { progress: data.progress } : {}),
    ...(data.poll_after_s !== undefined ? { poll_after_s: data.poll_after_s } : {}),
    ...(data.expires !== undefined ? { expires: data.expires } : {}),
    ...(data.error !== undefined ? { error: data.error } : {}),
    next_calls: nextCalls,
  };
  return { content: [{ type: 'text', text: JSON.stringify(clean) }], structuredContent: clean };
}

function relayDoneResponse(raw: { text: string; data: any }): ContentResult {
  const d = raw.data;
  if (d && typeof d === 'object') {
    if (typeof d.text === 'string') {
      return simTextAnswer(d);
    }
    if (d.result && typeof d.result === 'object') {
      if (typeof d.result.text === 'string') {
        return simTextAnswer(d.result);
      }
      // Raw simulation-v1 envelope without Seam A text wrapper: if visit strip pictures are attached,
      // omit structuredContent (DDR-010) and keep base64 bytes out of the text block.
      const pics = Array.isArray(d.result.pictures)
        ? (d.result.pictures as SimPicture[]).filter((p) => p && typeof p.b64 === 'string' && p.b64.length > 0).slice(0, 2)
        : [];
      if (pics.length > 0) {
        const stripped = { ...d.result, pictures: pics.map(({ b64: _drop, ...rest }) => rest) };
        return simTextAnswer({
          text: JSON.stringify(stripped),
          pictures: pics,
          pictures_line: `${DEFAULT_STRIP_GUIDE} Pictures: ${pics.map((p) => p.label || 'visit strip').join(', ')}.`,
        });
      }
    }
  }
  return { content: [{ type: 'text', text: raw.text }], structuredContent: raw.data };
}

function isPendingJob(data: any): boolean {
  if (!data || typeof data !== 'object') return false;
  if (data.status === 'done' || data.status === 'failed') return false;
  if (data.status === 'queued' || data.status === 'running' || data.status === 'waiting') return Boolean(data.job_id);
  if (data.job_id && data.contract !== 'simulation-v1' && !data.viewports && !data.result) return true;
  return false;
}

function pollDelayFor(data: any, opts: SimulateVisitOptions): number {
  if (opts.pollDelayMs !== undefined) return Math.max(0, opts.pollDelayMs);
  const s = data?.poll_after_s;
  if (typeof s === 'number' && Number.isFinite(s) && s > 0) {
    return Math.min(MAX_POLL_DELAY_MS, Math.max(MIN_POLL_DELAY_MS, Math.round(s * 1000)));
  }
  return DEFAULT_POLL_DELAY_MS;
}

/** Execute the `simulate_visit` composite MCP tool call. */
export async function simulateVisitCall(
  args: Args,
  api: ApiClient,
  opts?: SimulateVisitOptions
): Promise<ContentResult> {
  if (!args.url && !args.survey_id && !args.local_survey_upload_id) {
    throw new UserError(
      api.profile === 'directory'
        ? 'bad_arguments: simulate_visit requires url or survey_id.\n' +
            'Fix: simulate_visit {"url": "https://example.com"}\n' +
            'Repeating this call unchanged will not help.'
        : 'bad_arguments: simulate_visit requires url, survey_id or local_survey_upload_id.\n' +
            'Fix: simulate_visit {"url": "https://example.com"} (a page on this machine: open_upload {"file_type": "zip"})\n' +
            'Repeating this call unchanged will not help.'
    );
  }
  const effectiveOpts: SimulateVisitOptions = { ...testOverrides, ...opts };
  const inlineTimeoutMs = effectiveOpts.inlineTimeoutMs ?? DEFAULT_INLINE_TIMEOUT_MS;
  const now = effectiveOpts.now ?? Date.now;
  const sleep = effectiveOpts.sleep ?? defaultSleep;

  const body = normalizeSimulateVisitArgs(args);
  const initial = await api.requestRaw('POST', '/v1/simulate/visit', body);
  const data = initial.data;

  // Already completed (or failed): return immediately.
  if (!isPendingJob(data)) {
    return relayDoneResponse(initial);
  }

  // Cold survey: never block 5-10 minutes; return 202 job answer with get_job next call immediately.
  if (data.survey_cached !== true) {
    return rawJobFallback(data);
  }

  // Cached survey: poll GET /v1/jobs/{job_id} until done/failed or inlineTimeoutMs expires.
  const jobId = String(data.job_id);
  const pollQuery: Record<string, unknown> = {
    answer: 'text',
    ...(args.detail === 'detailed' ? { detail: 'detailed' } : {}),
  };
  const deadline = now() + inlineTimeoutMs;
  let latest = initial;

  while (now() < deadline) {
    const remaining = deadline - now();
    if (remaining <= 0) break;
    const waitMs = Math.min(pollDelayFor(latest.data, effectiveOpts), remaining);
    if (waitMs > 0) await sleep(waitMs);
    latest = await api.requestRaw('GET', `/v1/jobs/${encodeURIComponent(jobId)}`, undefined, pollQuery);
    const d = latest.data;
    if (!isPendingJob(d)) {
      if (d?.status === 'failed') return rawJobFallback(d);
      return relayDoneResponse(latest);
    }
  }

  // Exceeded inline poll window: return clean job-status answer with get_job next call.
  return rawJobFallback(latest.data);
}

const STEP_SESSION_ID_RE = /^ses_[0-9]{24}$/;

/** Format a DDR-010 text-first answer from a `/v1/sessions/*` JSON payload (strict no-cheat: reads ONLY the
 * visibility-filtered observation/summary returned by the API, never raw DOM or unseen clickables). */
function formatStepSimulationText(
  resp: Record<string, any>,
  op: string,
  calls: NextCall[]
): string {
  const sid = String(resp.session_id ?? '');
  const status = String(resp.status ?? 'open');
  const lines: string[] = [];

  if (op === 'open') {
    const vps = Array.isArray(resp.viewports) ? resp.viewports.join(', ') : 'desktop';
    const rk = String(resp.runner_kind ?? 'agent');
    lines.push(
      `Interactive session ${sid} opened (${rk}, viewports: ${vps}, status: ${status}, safety: ${resp.safety_mode ?? 'safe_ui_only'}).`
    );
    if (resp.state_budget && typeof resp.state_budget === 'object') {
      const sb = resp.state_budget as Record<string, any>;
      lines.push(
        `State caps: up to ${sb.max_states ?? 12} states, depth ${sb.max_depth ?? 2}, ${sb.max_onnx_frames ?? 60} scored frames.`
      );
    }
  } else if (op === 'run_browser') {
    const vps = Array.isArray(resp.viewports) ? resp.viewports.join(', ') : 'desktop';
    const sb = (resp.state_budget && typeof resp.state_budget === 'object' ? resp.state_budget : {}) as Record<string, any>;
    const statesN = Number(resp.states_captured ?? sb.states_used ?? resp.states_submitted ?? 0);
    const blockedN = Array.isArray(resp.blocked_mutations) ? resp.blocked_mutations.length : 0;
    const stopped = String(resp.stopped_reason ?? status);
    const unexp = Math.round(Number(resp.unexplored_branch_mass ?? 0) * 10000) / 10000;
    lines.push(
      `Browser interactive exploration ${sid} finished (status: ${status}, stopped_reason: ${stopped}, viewports: ${vps}, safety: ${resp.safety_mode ?? 'safe_ui_only'}).`
    );
    lines.push(`States captured: ${statesN}, blocked mutations: ${blockedN}, unexplored_branch_mass: ${unexp}.`);
    if (resp.summary && typeof resp.summary === 'object') {
      const s = resp.summary as Record<string, any>;
      const idPart = resp.simulation_id ? `${resp.simulation_id}, ` : '';
      lines.push(
        `Summary (${idPart}mode=${s.policy_mode ?? 'exploratory'}, calibration=${s.calibration ?? 'exploratory'}, exploratory, no calibrated SRD): ` +
          `${s.states_captured ?? statesN} states, unexplored_branch_mass=${s.unexplored_branch_mass ?? unexp}.`
      );
      const branches = Array.isArray(s.branches) ? s.branches : Array.isArray(s.top_branches) ? s.top_branches : [];
      if (branches.length > 0) {
        lines.push('Top branch findings:');
        for (const b of branches.slice(0, 5)) {
          if (b && typeof b === 'object') {
            const lbl = b.label ?? b.action_id ?? b.state_key ?? 'branch';
            const share = b.visit_share ?? b.click_share ?? b.priority_mass;
            lines.push(
              share !== undefined && share !== null
                ? `  - ${lbl} (exploratory share ${Math.round(Number(share) * 100)}%)`
                : `  - ${lbl}`
            );
          }
        }
      }
    } else {
      lines.push('Calibration: exploratory (no calibrated SRD; does not estimate conversion lift).');
    }
  } else if (op === 'close' || status === 'cancelled') {
    lines.push(`Interactive session ${sid} cancelled (status: ${status}).`);
  } else {
    const obs = (resp.observation ?? resp.last_observation) as Record<string, any> | undefined;
    const sk = String(resp.state_key ?? obs?.state_key ?? 'root');
    lines.push(`Session ${sid} (${status}) at state ${sk}.`);
    if (obs && typeof obs === 'object' && obs.mode === 'agent_stepwise') {
      lines.push(
        `Step ${obs.step_index ?? 1}: t=${obs.elapsed_s ?? 0}s, scroll_y=${obs.scroll_y ?? 0}px, active_kf=${obs.active_kf ?? 0} ` +
          `(seen>=${obs.seen_threshold ?? 0.15}, read>=${obs.read_threshold ?? 0.25}).`
      );
      const visEls = Array.isArray(obs.visible_elements) ? obs.visible_elements : [];
      if (visEls.length > 0) {
        lines.push(`Visible elements noticed (${visEls.length}):`);
        for (const el of visEls.slice(0, 10)) {
          const sp = Math.round(Number(el.seen_prob ?? 0) * 100);
          const rp = Math.round(Number(el.read_prob ?? 0) * 100);
          const snippet = el.text
            ? `"${el.text}" (read)`
            : el.glimpsed_label
              ? `"${el.glimpsed_label}" (glimpsed, unread)`
              : '(noticed, text unread)';
          lines.push(`  - ${el.id} [${el.tag ?? el.role ?? 'el'}]: seen ${sp}%, read ${rp}% — ${snippet}`);
        }
      } else {
        lines.push('Visible elements noticed: none yet above threshold.');
      }
      const visActs = Array.isArray(obs.visible_actions) ? obs.visible_actions : [];
      if (visActs.length > 0) {
        lines.push(`Visible safe actions (${visActs.length}):`);
        for (const act of visActs.slice(0, 8)) {
          const sp = Math.round(Number(act.seen_prob ?? 0) * 100);
          const lbl = act.label ?? act.action_id;
          lines.push(`  - ${act.action_id} [${act.role ?? 'button'}]: "${lbl}" (seen ${sp}%)`);
        }
      } else {
        lines.push('Visible safe actions: none noticed yet.');
      }
      if (obs.goal_progress_hint && typeof obs.goal_progress_hint === 'object') {
        lines.push(`Goal progress: ${obs.goal_progress_hint.status ?? 'searching'}.`);
      }
      if (obs.pacing_hint && typeof obs.pacing_hint === 'object') {
        lines.push(
          `Pacing hint: ${obs.pacing_hint.suggested_action ?? 'wait'} ` +
            `(dwell ${obs.pacing_hint.suggested_dwell_s ?? 1}s, p_leave ${obs.pacing_hint.p_leave_next_step ?? 0}).`
        );
      }
      lines.push('Unseen, off-screen, and pre-reveal elements remain hidden.');
    } else if (obs && typeof obs === 'object') {
      const nTop = Array.isArray(obs.top_elements) ? obs.top_elements.length : 0;
      const nClk = Array.isArray(obs.visible_clickables) ? obs.visible_clickables.length : 0;
      lines.push(`Observed ${nTop} top elements and ${nClk} clickables.`);
    }

    const reqs = Array.isArray(resp.requests) ? resp.requests : [];
    if (reqs.length > 0) {
      lines.push(`Pending branch requests (${reqs.length}):`);
      for (const req of reqs.slice(0, 6)) {
        const ta = req?.target_action ?? {};
        lines.push(`  - from ${req.from_state} click ${ta.action_id} "${ta.text ?? ''}" (mass ${req.priority_mass ?? 0})`);
      }
    }

    if (resp.summary && typeof resp.summary === 'object') {
      const s = resp.summary as Record<string, any>;
      const idPart = resp.simulation_id ? `${resp.simulation_id}, ` : '';
      lines.push(
        `Summary (${idPart}mode=${s.policy_mode ?? 'exploratory'}, ` +
          `calibration=${s.calibration ?? 'exploratory'}, exploratory, no calibrated SRD): ` +
          `${s.states_captured ?? 0} states, unexplored_branch_mass=${s.unexplored_branch_mass ?? 0}.`
      );
    }
  }

  if (calls.length > 0) {
    lines.push('Next:');
    for (const c of calls) {
      lines.push(`- ${c.name} ${JSON.stringify(c.arguments)}: ${c.why}`);
    }
  }
  return lines.join('\n');
}

/** Execute the `step_simulation` MCP tool (E-020 S-258) over `/v1/sessions/*`. */
export async function stepSimulationCall(
  args: Args,
  api: ApiClient,
  rules: NextRule[] = []
): Promise<ContentResult> {
  const op = typeof args.op === 'string' ? args.op : '';
  let data: Record<string, any>;

  if (op === 'open') {
    const body: Args = { runner_kind: args.runner_kind ?? 'agent' };
    for (const k of [
      'viewports',
      'url',
      'goal',
      'persona',
      'branches',
      'explore',
      'interaction_dials',
      'max_states',
      'max_depth',
    ]) {
      if (args[k] !== undefined && args[k] !== null) body[k] = args[k];
    }
    data = (await api.requestRaw('POST', '/v1/sessions', body)).data;
  } else if (op === 'step') {
    const sid = typeof args.session_id === 'string' ? args.session_id : '';
    if (!STEP_SESSION_ID_RE.test(sid)) {
      throw new UserError(
        'bad_arguments: step_simulation op "step" requires a valid session_id from op "open".\n' +
          'Fix: step_simulation {"op": "open", "runner_kind": "agent"}\n' +
          'Repeating this call unchanged will not help.'
      );
    }
    if (!args.state || typeof args.state !== 'object' || Array.isArray(args.state)) {
      throw new UserError(
        'bad_arguments: step_simulation op "step" requires a state object.\n' +
          'Fix: pass state {state_key, viewport, url_path, scroll_y, screen_w, screen_h, dom_elements, clickables}.\n' +
          'Repeating this call unchanged will not help.'
      );
    }
    const body: Args = { ...(args.state as Args) };
    if (args.action !== undefined && args.action !== null && body.action === undefined) {
      body.action = args.action;
    }
    data = (await api.requestRaw('POST', `/v1/sessions/${encodeURIComponent(sid)}/states`, body)).data;
  } else if (op === 'run_browser') {
    const sid = typeof args.session_id === 'string' ? args.session_id : '';
    if (!STEP_SESSION_ID_RE.test(sid)) {
      throw new UserError(
        'bad_arguments: step_simulation op "run_browser" requires a valid session_id from op "open".\n' +
          'Fix: step_simulation {"op": "open", "runner_kind": "browser_run", "url": "https://..."}\n' +
          'Repeating this call unchanged will not help.'
      );
    }
    data = (await api.requestRaw('POST', `/v1/sessions/${encodeURIComponent(sid)}/run`, {})).data;
  } else if (op === 'status') {
    const sid = typeof args.session_id === 'string' ? args.session_id : '';
    if (!STEP_SESSION_ID_RE.test(sid)) {
      throw new UserError(
        'bad_arguments: step_simulation op "status" requires a valid session_id.\n' +
          'Fix: step_simulation {"op": "open", "runner_kind": "agent"}\n' +
          'Repeating this call unchanged will not help.'
      );
    }
    data = (await api.requestRaw('GET', `/v1/sessions/${encodeURIComponent(sid)}`)).data;
  } else if (op === 'close') {
    const sid = typeof args.session_id === 'string' ? args.session_id : '';
    if (!STEP_SESSION_ID_RE.test(sid)) {
      throw new UserError(
        'bad_arguments: step_simulation op "close" requires a valid session_id.\n' +
          'Fix: step_simulation {"op": "open", "runner_kind": "agent"}\n' +
          'Repeating this call unchanged will not help.'
      );
    }
    data = (await api.requestRaw('DELETE', `/v1/sessions/${encodeURIComponent(sid)}`)).data;
  } else {
    throw new UserError(
      `bad_arguments: step_simulation requires op ("open", "step", "run_browser", "status", or "close").\n` +
        'Fix: step_simulation {"op": "open", "runner_kind": "agent"}\n' +
        'Repeating this call unchanged will not help.'
    );
  }

  const next = nextCalls(rules, data, args);
  const text = formatStepSimulationText(data, op, next);
  const structured: Record<string, unknown> = { text, next_calls: next };
  for (const k of [
    'protocol',
    'session_id',
    'survey_id',
    'state_key',
    'status',
    'runner_kind',
    'viewports',
    'state_budget',
    'safety_mode',
    'unexplored_branch_mass',
    'requests',
    'observation',
    'last_observation',
    'simulation_id',
    'summary',
    'states_captured',
    'states_submitted',
    'blocked_mutations',
    'stopped_reason',
    'telemetry',
    'wall_s',
    'calibration',
    'exploratory',
    'srd',
  ]) {
    if (data[k] !== undefined && (data[k] !== null || k === 'srd')) structured[k] = data[k];
  }
  return { content: [{ type: 'text', text }], structuredContent: structured };
}
