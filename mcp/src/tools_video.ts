/**
 * analyze_video (E-013 S-092, E-043 S-290): a video's attention over time, repaired shot cuts, sound and words,
 * first-seconds benchmark, full-horizon predicted retention curve with 80% confidence bands and milestones, and
 * calibrated 0-100 creative breakout potential with positive/negative drivers — queued on POST /v1/analyze-video as a
 * job read with get_job (zero external analytics setup). Metered (credits held at submit, charged when the answer is
 * made, released when it fails): not read-only on any client, each call a new job.
 *
 * The check before anything is sent is features/mcp_video_defs.py's, word for word (the cases in
 * tests/argument-errors.json pin that both servers give the same text): exactly one input, video_url XOR upload_id. A
 * local path or a private address as video_url is refused by validate.ts teaching (service/mcp_args.py teaching).
 * Nothing here words an answer (ADR 0007): the API's text (`answer: "text"`, service/video.py submit_text) is relayed,
 * and an error is scrubbed of any credential the video's address carried.
 */

import type { ApiClient } from './api.js';
import { UserError, type ContentResult } from './runtime.js';
import { scrub, secretsOf } from './tools_session.js';

type Args = Record<string, any>;

export const TOOL = 'analyze_video';
const REPEAT_USELESS = 'Repeating this call unchanged will not help.';
const FIX_UPLOAD = 'open_upload {"file_name": "<the video>.mp4"}';
const INPUTS_HINT =
  'A video file on this machine (mp4 or webm) goes through open_upload, then its upload_id comes here; a public ' +
  "video file's address comes as video_url.";
const INPUTS_HINT_DIRECTORY =
  'Upload a video file (mp4 or webm) via open_upload and pass its upload_id, or pass a public video address as video_url.';

function refused(what: string, fix: string | undefined, hint: string | undefined): string {
  return [`bad_arguments: ${TOOL}: ${what}.`, ...(fix ? [`Fix: ${fix}`] : []), ...(hint ? [hint] : []), REPEAT_USELESS].join('\n');
}

function given(v: unknown): boolean {
  return v !== undefined && v !== null && v !== '';
}

/** The refusal the schema alone cannot word (run before it), or undefined: exactly one input; never repeats a value the
 * caller sent. mcp_video_defs.refusal. */
export function videoRefusal(args: unknown, profile?: string): string | undefined {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return undefined;
  const a = args as Args;
  const hint = profile === 'directory' ? INPUTS_HINT_DIRECTORY : INPUTS_HINT;
  const hasUrl = given(a.video_url);
  const hasUp = given(a.upload_id);
  if (hasUrl && hasUp) return refused('give video_url or upload_id, not both', `${TOOL} {"upload_id": "<the upload_id>"}`, hint);
  if (!hasUrl && !hasUp) {
    return refused("give video_url (a public video file's address) or upload_id (a file sent with open_upload)",
      `${FIX_UPLOAD} (then ${TOOL} with its upload_id)`, hint);
  }
  return undefined;
}

/** analyze_video's call: the checked arguments to the video route as a job; the API's text relayed, its job_id and
 * next calls as structured content (the text inside it); before the route answers in text, its JSON. */
export async function analyzeVideo(a: Args, api: ApiClient): Promise<ContentResult> {
  const body: Args = Object.fromEntries(Object.entries(a).filter(([, v]) => v !== undefined && v !== null));
  body.answer = 'text';
  const secrets = secretsOf(a);
  let raw: { text: string; data: any };
  try {
    raw = await api.requestRaw('POST', '/v1/analyze-video', body);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const clean = new UserError(scrub(message, secrets)) as UserError & { status?: number };
    clean.status = (error as { status?: number })?.status;
    throw clean;
  }
  const r = raw.data as { text?: string; job_id?: string; next_calls?: unknown[] };
  if (typeof r?.text !== 'string') {
    const text = scrub(raw.text, secrets);
    return { content: [{ type: 'text', text }], structuredContent: JSON.parse(text) };
  }
  const text = scrub(r.text, secrets);
  const ids = typeof r.job_id === 'string' ? { job_id: r.job_id } : {};
  return { content: [{ type: 'text', text }], structuredContent: { text, ...ids, next_calls: r.next_calls ?? [] } };
}
