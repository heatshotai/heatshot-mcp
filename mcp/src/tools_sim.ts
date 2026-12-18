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
      'bad_arguments: simulate_visit requires url, survey_id or local_survey_upload_id.\n' +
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
