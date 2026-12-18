/**
 * compare_variants with goal "visit" (S-172, E-022; E-021 Contract v1.2): versions of a page compared on their whole
 * simulated visits instead of one screen. The other goals never reach this module (tools.ts routes only a visit call
 * here), so their requests stay byte for byte as before.
 *
 * What it composes, and nothing more (ADR 0007: the layer computes and words no answer):
 * - every version given as {simulation_id}: one POST /v1/simulate/compare (no new simulation), its answer relayed —
 *   the API's compact text (`answer: "text"`, worded by features/compact_visit_compare.py) or its JSON;
 * - a version given as {url} or {survey_id}: one POST /v1/simulate/visit per such version, all at once (as
 *   analysedInParallel starts a comparison's new analyses). Each is a job. When every page was captured before
 *   (`survey_cached`) the jobs are followed inline up to VISIT_TIMING.inlineMs and the comparison runs on their
 *   simulation_ids; when a page has to be captured first, or the visits outlast the wait, the answer is the queued one:
 *   each job and the calls that follow it (get_job, then compare_variants on the simulation_ids), in the sentences
 *   listing.json's `visit_compare` exports from Python (mcp/tests checks this text against Python's own).
 * A failed visit is relayed in the API's own words; refusals are the exported ones, the Python server's text.
 */

import listing from './listing.json' with { type: 'json' };
import type { ApiClient } from './api.js';
import { UserError, type ContentResult } from './runtime.js';

type Args = Record<string, any>;
type Words = {
  jobs: Record<string, string>;
  refusals: Record<string, string>;
  visit_item_fields: string[];
  image_item_fields: string[];
  visit_args: string[];
  default_labels: { control: string; variant: string };
};
const WORDS = (listing as any).visit_compare as Words;

/** How long a visit comparison waits inline for its visits (the runtime keeps the stream alive past 10 s), and the
 * delay between polls (default: each job's poll_after_s, 1-10 s). Tests set them. */
export const VISIT_TIMING: { inlineMs: number; pollMs?: number } = { inlineMs: 50_000 };

/** Python's json.dumps(v, ensure_ascii=False, separators=(", ", ": ")), the form every Next: line carries. */
export function pyJson(v: unknown): string {
  if (v === null || v === undefined) return 'null';
  if (Array.isArray(v)) return `[${v.map(pyJson).join(', ')}]`;
  if (typeof v === 'object') return `{${Object.entries(v as Args).map(([k, x]) => `${JSON.stringify(k)}: ${pyJson(x)}`).join(', ')}}`;
  return JSON.stringify(v);
}

/** str.format of the exported sentences: every {name} at once, so a label holding braces is never read as one. */
function fill(template: string, values: Record<string, unknown>): string {
  return template.replace(/\{(\w+)\}/g, (m, k) => (k in values ? String(values[k]) : m));
}

/** Python's truth of a value (an empty string, list or object is false). */
function truthy(v: unknown): boolean {
  if (v === undefined || v === null || v === false || v === 0 || v === '') return false;
  if (Array.isArray(v)) return v.length > 0;
  if (typeof v === 'object') return Object.keys(v as object).length > 0;
  return true;
}

function items(a: Args): Args[] {
  return [a.control, ...(Array.isArray(a.variants) ? a.variants : [])].filter(
    (x) => x && typeof x === 'object' && !Array.isArray(x)
  );
}

/** The refusal of a call that mixes the visit goal with what it cannot take (features/compact_visit_compare.py
 * visit_refusal, the same rules and words), or undefined. */
export function visitRefusal(a: Args): string | undefined {
  const its = items(a);
  const { visit_item_fields: visit, image_item_fields: image, visit_args: options, refusals } = WORDS;
  if (a.goal === 'visit') {
    if (its.some((x) => !visit.some((f) => truthy(x[f])) || image.some((f) => truthy(x[f])))) return refusals.visit_items;
    const control = a.control && typeof a.control === 'object' ? a.control : {};
    if (a.found_when !== undefined && a.found_when !== null && !(truthy(control.target_text) || truthy(control.target))) {
      return refusals.visit_found_when;
    }
    return undefined;
  }
  if (its.some((x) => visit.some((f) => x[f] !== undefined && x[f] !== null)) || options.some((k) => a[k] !== undefined && a[k] !== null)) {
    return refusals.visit_only;
  }
  return undefined;
}

/** A call this module answers: the visit goal, or a visit field given with another goal (refused here). */
export function isVisitCall(a: Args): boolean {
  return a.goal === 'visit' || visitRefusal(a) !== undefined;
}

export type Job = { label: string; labelled?: boolean; job_id?: string; survey_cached?: boolean; simulation_id?: string };
export type NextCall = { name: string; arguments: Args; why: string };

/** The queued answer (features/compact_visit_compare.py visit_jobs_answer, the same text and next calls). */
export function jobsAnswer(jobs: Job[]): { text: string; next_calls: NextCall[] } {
  const J = WORDS.jobs;
  const lines = [J.head];
  const calls: NextCall[] = [];
  for (const j of jobs) {
    let state: string;
    if (j.simulation_id) {
      state = fill(J.state_done, { simulation_id: j.simulation_id });
    } else {
      state = fill(j.survey_cached === false ? J.state_capture : J.state_running, { job_id: j.job_id });
      calls.push({ name: 'get_job', arguments: { job_id: j.job_id }, why: J.job_why });
    }
    lines.push(fill(J.job_line, { label: j.label, state }));
  }
  const item = (j: Job): Args => ({
    simulation_id: j.simulation_id || fill(J.pending_id, { job_id: j.job_id }),
    ...(j.labelled ? { label: j.label } : {}),
  });
  calls.push({
    name: 'compare_variants',
    arguments: { goal: 'visit', control: item(jobs[0]), variants: jobs.slice(1).map(item) },
    why: J.compare_why,
  });
  lines.push('');
  for (const c of calls) lines.push(`Next: ${c.name} ${pyJson(c.arguments)}: ${c.why}`);
  return { text: lines.join('\n'), next_calls: calls };
}

/** The key element the visit looks for (Request_simulate_goal_target: a locator, nothing else), from the version's
 * own target or the control's: target_text -> {text}, a box -> {box}, an element id -> {id}. */
function goalOf(it: Args, control: Args): Args | undefined {
  const from = truthy(it.target_text) || truthy(it.target) ? it : control;
  if (truthy(from.target_text)) return { text: from.target_text };
  if (Array.isArray(from.target)) return { box: from.target };
  if (typeof from.target === 'string' && from.target) return { id: from.target };
  return undefined;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)));

/** A failed visit in the API's own words (as api.ts relays a refusal). */
function failed(error: any): UserError {
  const e = error && typeof error === 'object' ? error : {};
  const lines = [`${e.code || 'simulation_failed'}: ${e.message || 'the simulated visit failed'}`];
  if (e.fix) lines.push(`Fix: ${e.fix}`);
  if (typeof e.retryable === 'boolean') lines.push(e.retryable ? 'Safe to repeat.' : 'Repeating this call unchanged will not help.');
  return new UserError(lines.join('\n'));
}

type Answers = {
  text: (r: any) => ContentResult;
  json: (raw: { text: string; data: Record<string, unknown> }) => ContentResult;
};

export async function compareVisits(a: Args, api: ApiClient, answer: Answers): Promise<ContentResult> {
  const refusal = visitRefusal(a);
  if (refusal) throw new UserError(refusal);
  const its = items(a);
  const control = its[0] ?? {};
  const jobs: Job[] = its.map((it, i) => {
    const own = typeof it.label === 'string' && it.label.trim();
    const label = own ? it.label.trim() : i === 0 ? WORDS.default_labels.control : fill(WORDS.default_labels.variant, { n: i });
    return { label, labelled: Boolean(own), ...(truthy(it.simulation_id) ? { simulation_id: it.simulation_id } : {}) };
  });

  // the versions not simulated yet: their visits, all at once
  const fresh = its.map((it, k) => ({ it, k })).filter(({ k }) => !jobs[k].simulation_id);
  const started = await Promise.all(
    fresh.map(({ it }) => {
      const body: Args = truthy(it.survey_id) ? { survey_id: it.survey_id } : { url: it.url };
      // page_type goes with every version, a {survey_id} one too: a local survey's own path may say nothing
      for (const key of ['viewports', 'preset', 'max_seconds', 'priorities', 'page_type']) {
        if (a[key] !== undefined && a[key] !== null) body[key] = a[key];
      }
      const goal = goalOf(it, control);
      if (goal) body.goal = goal;
      // found_when is the visit's own field (Request_simulate_visit), never inside the goal locator
      if (goal && a.found_when !== undefined && a.found_when !== null) body.found_when = a.found_when;
      body.renders = 'none';
      body.replays = 0;
      return api.request('POST', '/v1/simulate/visit', body);
    })
  );
  fresh.forEach(({ k }, n) => {
    const r = started[n] ?? {};
    Object.assign(jobs[k], { job_id: r.job_id, survey_cached: r.survey_cached });
    const sid = r.simulation_id ?? r.result?.simulation_id;
    if (r.status === 'done' && sid) jobs[k].simulation_id = sid;
  });

  // every page captured before: the visits followed inline, as long as the wait allows
  if (fresh.length && started.every((r) => r?.survey_cached === true)) {
    const deadline = Date.now() + VISIT_TIMING.inlineMs;
    const after = Math.min(...started.map((r) => (typeof r?.poll_after_s === 'number' ? r.poll_after_s : 2)));
    const delay = VISIT_TIMING.pollMs ?? Math.min(10_000, Math.max(1_000, after * 1000));
    while (jobs.some((j) => !j.simulation_id) && Date.now() < deadline) {
      await sleep(Math.min(delay, deadline - Date.now()));
      const open = jobs.filter((j) => !j.simulation_id);
      const states = await Promise.all(open.map((j) => api.request('GET', `/v1/jobs/${encodeURIComponent(j.job_id!)}`)));
      open.forEach((j, n) => {
        const s = states[n] ?? {};
        if (s.status === 'failed') throw failed(s.error);
        const sid = s.simulation_id ?? s.result?.simulation_id;
        if (s.status === 'done' && sid) j.simulation_id = sid;
      });
    }
  }

  if (jobs.some((j) => !j.simulation_id)) {
    const q = jobsAnswer(jobs);
    // no picture in this answer, so the text and its next calls go as structured content too (both text-first)
    return { content: [{ type: 'text', text: q.text }], structuredContent: { text: q.text, next_calls: q.next_calls } };
  }
  const raw = await api.requestRaw('POST', '/v1/simulate/compare', {
    control: {
      simulation_id: jobs[0].simulation_id,
      ...(jobs[0].labelled ? { label: jobs[0].label } : {}),
    },
    variants: jobs.slice(1).map((j) => ({
      simulation_id: j.simulation_id,
      ...(j.labelled ? { label: j.label } : {}),
    })),
    answer: 'text',
  });
  return typeof (raw.data as Args)?.text === 'string' ? answer.text(raw.data) : answer.json(raw);
}
