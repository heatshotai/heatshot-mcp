/**
 * The tools: each one is the definition the API's own MCP server serves (mcp/src/listing.json, exported from
 * service/mcp_text.py and service/schema.py) and a thin call to one HTTP route. Nothing here computes or words an
 * answer: the analyses come back as the API's compact text (`answer: "text"`), the other tools as the API's JSON (as
 * text, and as structured content beside it, which is how the Python server's dict tools answer). Every answer's next
 * calls (`next_calls`, S-171) are the API's own, or filled from the rules the listing exports (./next.ts).
 */

import type { ApiClient } from './api.js';
import listing from './listing.json' with { type: 'json' };
import { type NextCall, type NextRule, nextCalls } from './next.js';
import type { Content, ContentResult } from './runtime.js';
import { simulateVisitCall, stepSimulationCall } from './tools_sim.js';
import { compareVisits, isVisitCall } from './tools_visit_compare.js';
import { analyzeSession } from './tools_session.js';
import { analyzeVideo } from './tools_video.js';

const RULES = ((listing as any).next_calls ?? {}) as Record<string, NextRule[]>;

type Args = Record<string, any>;
type Call = (args: Args, api: ApiClient) => Promise<ContentResult>;

/** The answer of an analysis, a comparison or a ranking: the text first, then the pictures (an analysis attaches the
 * heat map by default), after the line the API words for them (`pictures_line`; the Python server gives the same).
 * With no picture and the API's `next_calls`, the text, the analysis_id and next_calls also as structured content (the
 * text inside it, so a client that shows the structured block instead of the text still reads every word). Never
 * structured content beside a picture (DDR-010): Claude Code would show that block and hide the text and the pictures. */
function textAnswer(r: { text: string; analysis_id?: string; next_calls?: NextCall[];
                         pictures?: { label: string; mime: string; b64: string }[]; pictures_note?: string;
                         pictures_line?: string }): ContentResult {
  const content: Content[] = [{ type: 'text', text: r.text }];
  if (r.pictures?.length) {
    content.push({
      type: 'text',
      text: r.pictures_line ?? `Pictures (${r.pictures_note}): ${r.pictures.map((p) => p.label).join(', ')}.`,
    });
    for (const p of r.pictures) content.push({ type: 'image', data: p.b64, mimeType: p.mime });
    return { content };
  }
  if (!r.next_calls?.length) return { content };
  return {
    content,
    structuredContent: { text: r.text, ...(r.analysis_id ? { analysis_id: r.analysis_id } : {}), next_calls: r.next_calls },
  };
}

/** Strip inline base64 picture blobs from stored simulation JSON (`get_analysis` on `sim_*`) so full data stays
 * readable and well under Claude Code's 25k-token tool-response cap (like `GET /v1/analyses/{id}/screen`, which omits
 * pictures), while keeping each picture's lightweight metadata (`label`, `mime`, `kind`, `viewport`, `t_s`). */
function stripSimulationPictures(raw: { text: string; data: any }): { text: string; data: any } {
  const d = raw.data;
  if (!d || typeof d !== 'object' || !Array.isArray(d.pictures)) return raw;
  let changed = false;
  const pictures = d.pictures.map((p: unknown) => {
    if (p && typeof p === 'object' && 'b64' in (p as Record<string, unknown>)) {
      changed = true;
      const { b64: _b64, ...meta } = p as Record<string, unknown>;
      return meta;
    }
    return p;
  });
  if (!changed) return raw;
  const cleaned = { ...d, pictures };
  return { data: cleaned, text: JSON.stringify(cleaned) };
}

/** A JSON answer: the API's body text relayed unchanged (the Python server writes the same bytes, core.api_json), and
 * the parsed value as structured content with the tool's next calls (the API's own when its body carries them, else
 * filled from the listing's rules). The text stays the API's bytes: a whole-number float or non-ASCII text the parse
 * would re-serialise differently never reaches the agent changed. */
function jsonAnswer(
  raw: { text: string; data: Record<string, unknown> },
  tool: string,
  args: Args,
  rules: Record<string, NextRule[]> = RULES
): ContentResult {
  const data = 'next_calls' in raw.data || !(tool in rules) ? raw.data : { ...raw.data, next_calls: nextCalls(rules[tool], raw.data, args) };
  return { content: [{ type: 'text', text: raw.text }], structuredContent: data };
}

/** The arguments without the ones left unset. */
function given(args: Args): Args {
  return Object.fromEntries(Object.entries(args).filter(([, v]) => v !== undefined && v !== null));
}

/** The item fields a comparison's version is analysed with (service/core.py COMPARE_ITEM_FIELDS). */
const ITEM_FIELDS = ['image_url', 'upload_id', 'image_b64', 'target', 'target_text', 'target_class'];   // a label stays with the comparison
export const PARALLEL_FROM = 2;     // new versions from which they are analysed in parallel (one: no gain, a round trip more)

/**
 * A comparison's new versions analysed at once, each on its own API instance (F5, S-106: the API analyses a
 * comparison's versions one after another on one instance, about 2.6 s each: 11 new images took 21 s). Each new version
 * goes to /v1/analyze with compare_item, which analyses it exactly as the comparison would (one image, a PDF refused;
 * the comparison's blocks; its target or the comparison's priorities) and stores it; the comparison then takes them by
 * analysis_id, with no new run and the same numbers and words. Metering is the same: one analysis per new version.
 * A version that fails here goes to the comparison as it was given, so the API words its error itself, and the versions
 * already analysed are never analysed (or charged) twice.
 */
export async function analysedInParallel(body: Args, api: ApiClient): Promise<Args> {
  const items: Args[] = [body.control, ...(Array.isArray(body.variants) ? body.variants : [])];
  const fresh = items.map((it, k) => ({ it, k })).filter(({ it }) => it && typeof it === 'object' && !it.analysis_id);
  if (fresh.length < PARALLEL_FROM) return body;
  const shared = Object.fromEntries(
    Object.entries({ content_type: body.content_type, priorities: body.priorities }).filter(([, v]) => v !== undefined)
  );
  const done = await Promise.all(
    fresh.map(async ({ it }) => {
      const one = Object.fromEntries(Object.entries(it).filter(([f, v]) => ITEM_FIELDS.includes(f) && v !== undefined));
      try {
        const r = await api.request('POST', '/v1/analyze', { ...one, ...shared, compare_item: true, renders: 'none' });
        return typeof r?.analysis_id === 'string' ? r.analysis_id : undefined;
      } catch {
        return undefined;                                  // the comparison analyses it itself and words any error
      }
    })
  );
  const out = items.map((it) => it);
  fresh.forEach(({ it, k }, n) => {
    const id = done[n];
    if (id) {
      const keep = Object.fromEntries(
        Object.entries(it).filter(([f]) => ['label', 'target', 'target_text', 'target_class'].includes(f))
      );
      out[k] = { ...keep, analysis_id: id };
    }
  });
  return { ...body, control: out[0], variants: out.slice(1) };
}

export function createCalls(rules: Record<string, NextRule[]> = RULES): Record<string, Call> {
  const json = (raw: { text: string; data: Record<string, unknown> }, tool: string, args: Args) => jsonAnswer(raw, tool, args, rules);
  return {
    simulate_visit: (a, api) => simulateVisitCall(a, api),

    analyze_image: async (a, api) =>
      textAnswer(await api.request('POST', '/v1/analyze', { ...given(a), content_type: a.content_type ?? 'web', renders: a.renders ?? 'overlay', answer: 'text' })),

    analyze_url: async (a, api) =>
      textAnswer(
        await api.request('POST', '/v1/analyze-url', {
          ...given(a),
          viewports: a.viewports ?? ['desktop', 'mobile'],
          max_screens: a.max_screens ?? 2,
          renders: a.renders ?? 'overlay',
          answer: 'text',
        })
      ),

    compare_variants: async (a, api) => {
      // goal "visit" (S-172): whole simulated visits, composed in tools_visit_compare.ts; every other goal as before
      if (isVisitCall(a)) return compareVisits(a, api, { text: textAnswer, json: (raw) => json(raw, 'compare_variants', a) });
      const body = { ...given(a), goal: a.goal ?? 'focus', content_type: a.content_type ?? 'web', renders: 'none', answer: 'text' };
      return textAnswer(await api.request('POST', '/v1/compare', await analysedInParallel(body, api)));
    },

    rank_preference: async (a, api) =>
      textAnswer(await api.request('POST', '/v1/rank', { ...given(a), content_type: a.content_type ?? 'web', answer: 'text' })),

    rescore_areas: async (a, api) => json(await api.requestRaw('POST', '/v1/aois', { ...given(a), screen: a.screen ?? 0 }), 'rescore_areas', a),

    get_findings: async (a, api) => json(await api.requestRaw('GET', `/v1/findings/${encodeURIComponent(a.analysis_id)}`), 'get_findings', a),

    get_analysis: async (a, api) =>
      typeof a.analysis_id === 'string' && a.analysis_id.startsWith('sim_')
        ? json(
            stripSimulationPictures(
              await api.requestRaw('GET', `/v1/simulations/${encodeURIComponent(a.analysis_id)}`, undefined, {
                viewport: a.viewport,
                max_elements: a.max_elements,
              })
            ),
            'get_analysis',
            a
          )
        : json(
            await api.requestRaw('GET', `/v1/analyses/${encodeURIComponent(a.analysis_id)}/screen`, undefined, {
              viewport: a.viewport,
              screen: a.screen ?? 0,
              grids: a.grids ?? false,
            }),
            'get_analysis',
            a
          ),

    list_elements: async (a, api) => {
      // by analysis_id: the stored analysis's elements, a read the API's light entry answers (no model run), so the list
      // never waits behind an analysis; by image or upload: the detector, on the heavy entry (service/entries.py)
      const r = a.analysis_id && !a.upload_id && !a.image_url
        ? await api.request('GET', `/v1/analyses/${encodeURIComponent(a.analysis_id)}/elements`, undefined, {
            viewport: a.viewport,
            screen: a.screen ?? 0,
          })
        : await api.request('POST', '/v1/elements', given({ ...a, screen: a.analysis_id ? (a.screen ?? 0) : undefined }));
      const next = nextCalls(rules.list_elements, r, given(a));
      return next.length
        ? { content: [{ type: 'text', text: r.text }], structuredContent: { text: r.text, next_calls: next } }
        : { content: [{ type: 'text', text: r.text }] };
    },

    get_report: async (a, api) =>
      json(await api.requestRaw('POST', `/v1/report-link/${encodeURIComponent(a.analysis_id)}`, undefined, { format: a.format ?? 'html' }), 'get_report', a),

    submit_batch: async (a, api) =>
      json(await api.requestRaw('POST', '/v1/batch', { items: a.items, content_type: a.content_type ?? 'web' }), 'submit_batch', a),

    get_job: async (a, api) => {
      // One tool polls both simulation jobs (simulate_visit, analyze_session, compare_variants goal "visit") and batch
      // jobs (submit_batch). Request `answer=text` first so finished simulation jobs return the compact <2,000-token text
      // + ImageContent visit-strip pictures instead of a ~480 KB raw JSON blob with inline base64 PNGs. On batch jobs
      // the API either returns the raw batch JSON directly (signed MCP caller, zero extra round trip) or `400 bad_answer`
      // (fallback below), keeping batch answers byte-identical.
      const path = `/v1/jobs/${encodeURIComponent(a.job_id)}`;
      try {
        const raw = await api.requestRaw('GET', path, undefined, { answer: 'text' });
        const d = raw.data;
        if (d && typeof d === 'object' && typeof d.text === 'string') return textAnswer(d);
        return json(raw, 'get_job', a);
      } catch (e) {
        const err = e as { code?: string; message?: string };
        if (err?.code === 'bad_answer' || (typeof err?.message === 'string' && err.message.startsWith('bad_answer:'))) {
          return json(await api.requestRaw('GET', path), 'get_job', a);
        }
        throw e;
      }
    },

    get_inspiration: async (a, api) => {
      // as the Python tool answers (service/core.py inspiration_text): the API's MCP form (answer: "text"), one JSON text
      // with each heat map taken out; with examples, the suggested way to read them, the line before the pictures, and
      // each example's picture after its label. No structuredContent beside pictures: Claude Code would show that block
      // instead of the text, and the pictures would go unseen. Without examples: the JSON and its value.
      const raw = await api.requestRaw('POST', '/v1/inspiration', { ...given(a), n: a.n ?? 5, answer: 'text' });
      const r = raw.data as { text: string; thinking?: string; pictures?: { label: string; mime: string; b64: string }[];
                              pictures_line?: string };
      if (!r.thinking) {
        const data = JSON.parse(r.text);
        return { content: [{ type: 'text', text: r.text }], structuredContent: 'next_calls' in data ? data : { ...data, next_calls: nextCalls(rules.get_inspiration, data, given(a)) } };
      }
      const content: Content[] = [{ type: 'text', text: r.text }, { type: 'text', text: r.thinking }];
      if (r.pictures?.length) {
        content.push({ type: 'text', text: r.pictures_line! });
        for (const p of r.pictures) content.push({ type: 'text', text: p.label }, { type: 'image', data: p.b64, mimeType: p.mime });
      }
      return { content };
    },

    send_feedback: async (a, api) => json(await api.requestRaw('POST', '/v1/feedback', given(a)), 'send_feedback', a),

    get_credits: async (_a, api) => json(await api.requestRaw('GET', '/v1/credits'), 'get_credits', _a),

    open_upload: async (a, api) => {
      if (a.inline_image_b64 !== undefined && a.inline_image_b64 !== null) {
        return json(await api.requestRaw('POST', '/v1/uploads/inline', given(a)), 'open_upload', a);
      }
      return json(await api.requestRaw('POST', '/v1/uploads/link', given(a)), 'open_upload', a);
    },

    import_file: async (a, api) => json(await api.requestRaw('POST', '/v1/uploads/import', { file: a.file }), 'import_file', a),

    analyze_session: analyzeSession,        // S-173: its checks and its call (tools_session.ts)
    analyze_video: analyzeVideo,            // E-013 S-092: its check and its call (tools_video.ts)

    step_simulation: (a, api) => stepSimulationCall(a, api, rules.step_simulation ?? []),  // E-020 S-258
  };
}

export const CALLS: Record<string, Call> = createCalls(RULES);
