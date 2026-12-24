/**
 * analyze_session (S-173, E-022 Contract v1.1): a real recorded visit, read by the API's real-visit route as a job.
 *
 * The checks before anything is sent are features/mcp_session_defs.py's, word for word (the cases in
 * tests/argument-errors.json pin that both servers give the same text): exactly one input (upload_id XOR connector),
 * no recording_url, a connector host that is a PostHog Cloud region (us | eu, Contract v1.3: never an address, so no
 * caller-chosen address is ever fetched) and plain project and session ids. Nothing here words an answer
 * (ADR 0007): the API's text (`answer: "text"`, features/compact_session.py) is relayed. T3: the connector's api_key
 * is sent to the API in the body and nowhere else: never in a header, a log, a refusal or an error text (any API or
 * network error is scrubbed of it before it reaches the agent).
 */

import type { ApiClient } from './api.js';
import { UserError, type Content, type ContentResult } from './runtime.js';

type Args = Record<string, any>;

export const TOOL = 'analyze_session';
const REPEAT_USELESS = 'Repeating this call unchanged will not help.';
const PLAIN_ID = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;
const REGIONS = ['us', 'eu'];
const FIX_UPLOAD = 'open_upload {"file_name": "<the recording>.mp4"}';
const FIX_CONNECTOR =
  'analyze_session {"connector": {"kind": "posthog", "host": "us", "project_id": "<project id>", ' +
  '"session_id": "<session id>", "api_key": "<your read-only key>"}}';
const INPUTS_HINT =
  "A recording or replay file on this machine (mp4, webm, or a replay's JSON events) goes through open_upload, then " +
  'its upload_id comes here; a replay kept in PostHog comes through connector.';
const REDACTED = '<redacted>';
// the query and fragment parameters an address never carries back: features/mcp_session_defs.py SECRET_QUERY, the same
// list, matched whole on the (percent-decoded) name, any case
const SECRET_QUERY = new RegExp(
  '^(?:api[_-]?key|apikey|key|token|access[_-]?token|refresh[_-]?token|id[_-]?token|session[_-]?token|session|' +
  'sessionid|secret|client[_-]?secret|password|passwd|pwd|auth|authorization|sig|signature|code|' +
  'personal[_-]?api[_-]?key|phx_[a-z_]*|x-amz-signature|x-amz-credential|x-amz-security-token|x-goog-signature|' +
  'x-goog-credential)$', 'i');
const URL_PARTS = /^([A-Za-z][A-Za-z0-9+.-]*:\/\/)([^/?#]*)([^?#]*)(\?[^#]*)?(#[\s\S]*)?$/;
const URL_IN_TEXT = /https?:\/\/[^\s"'<>]+/gi;

function secretParam(pair: string): boolean {
  return SECRET_QUERY.test(decodeSafe(pair.split('=')[0]));
}

/** An address as it may be repeated back: no user name or password, no credential-like query or fragment parameter;
 * anything that is not an address unchanged. String-level, byte for byte features/mcp_session_defs.py redact_url. */
export function redactUrl(value: string): string {
  const m = URL_PARTS.exec(value);
  if (!m) return value;
  const [, scheme, authRaw, path] = m;
  let query = m[4] ?? '';
  let frag = m[5] ?? '';
  const auth = authRaw.slice(authRaw.lastIndexOf('@') + 1);
  const keep = (part: string) => part.slice(1).split('&').filter((x) => x && !secretParam(x));
  if (query) {
    const kept = keep(query);
    query = kept.length ? `?${kept.join('&')}` : '';
  }
  if (frag && frag.includes('=')) {
    const kept = keep(frag);
    frag = kept.length ? `#${kept.join('&')}` : '';
  }
  return scheme + auth + path + query + frag;
}

function refused(what: string, fix: string | undefined, hint: string | undefined): string {
  return [`bad_arguments: ${TOOL}: ${what}.`, ...(fix ? [`Fix: ${fix}`] : []), ...(hint ? [hint] : []), REPEAT_USELESS].join('\n');
}

/** The refusal the schema alone cannot word (run before it), or undefined; never repeats a value the caller sent.
 * mcp_session_defs.refusal. */
export function sessionRefusal(args: unknown): string | undefined {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return undefined;
  const a = args as Args;
  if ('recording_url' in a) {
    return refused('recording_url is not taken: a recording is never fetched from an address',
      `${FIX_UPLOAD} (then ${TOOL} with its upload_id)`, INPUTS_HINT);
  }
  const hasUp = a.upload_id !== undefined && a.upload_id !== null;
  const hasConn = a.connector !== undefined && a.connector !== null;
  if (hasUp && hasConn) return refused('give upload_id or connector, not both', `${TOOL} {"upload_id": "<the upload_id>"}`, INPUTS_HINT);
  if (!hasUp && !hasConn) {
    return refused('give upload_id (a recording sent with open_upload) or connector (a PostHog replay)',
      `${FIX_UPLOAD} (then ${TOOL} with its upload_id)`, INPUTS_HINT);
  }
  const c = a.connector;
  if (c && typeof c === 'object' && !Array.isArray(c)) {
    if ('host' in c && !REGIONS.includes(c.host)) {
      return refused('connector.host must be the PostHog Cloud region, "us" or "eu", never an address', FIX_CONNECTOR, undefined);
    }
    for (const k of ['project_id', 'session_id']) {
      const v = c[k];
      if (typeof v === 'string' && v && !PLAIN_ID.test(v)) {
        return refused(`connector.${k} must be a plain id (letters, digits, _ . : -)`, FIX_CONNECTOR, undefined);
      }
    }
  }
  return undefined;
}

/** The Fix line of a schema refusal whose example call would itself be refused here: the connector's template when
 * the caller sent a connector (its key a placeholder), else that refusal's own Fix; undefined when the example passes.
 * mcp_session_defs.example_fix. */
export function exampleFix(args: unknown, example: Record<string, unknown>): string | undefined {
  const still = sessionRefusal(example);
  if (!still) return undefined;
  const a = (args && typeof args === 'object' ? args : {}) as Args;
  if (a.connector && typeof a.connector === 'object' && !Array.isArray(a.connector) && (a.upload_id === undefined || a.upload_id === null)) {
    return `Fix: ${FIX_CONNECTOR}`;
  }
  return still.split('\n').find((ln) => ln.startsWith('Fix: '));
}

/** The values the caller sent that must never come back: the connector's key, an address's user name and password. */
export function secretsOf(a: Args): string[] {
  const out: string[] = [];
  const key = a?.connector?.api_key;
  if (typeof key === 'string' && key.length >= 4) out.push(key);
  for (const v of [a?.url, a?.connector?.host, a?.recording_url, a?.video_url]) {
    if (typeof v !== 'string') continue;
    const m = /^[A-Za-z][A-Za-z0-9+.-]*:\/\/([^/?#@]*)@/.exec(v);
    if (m) for (const part of decodeSafe(m[1]).split(':')) if (part.length >= 3) out.push(part);
    if (m) out.push(m[1]);
    const parts = URL_PARTS.exec(v);                     // a credential query or fragment parameter's value too
    for (const piece of [parts?.[4], parts?.[5]]) {
      for (const pair of (piece ?? '').slice(1).split('&')) {
        const at = pair.indexOf('=');
        if (at > 0 && secretParam(pair) && pair.length - at - 1 >= 4) out.push(pair.slice(at + 1), decodeSafe(pair.slice(at + 1)));
      }
    }
  }
  return [...new Set(out)].sort((x, y) => y.length - x.length);
}

function decodeSafe(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

/** Addresses first (their user info and credential parameters go whole), then any secret value left anywhere. */
export function scrub(text: string, secrets: string[]): string {
  let out = text.replace(URL_IN_TEXT, (u) => redactUrl(u));
  for (const s of secrets) out = out.split(s).join(REDACTED);
  return out;
}

/** analyze_session's call: the checked arguments to the real-visit route as a job; the API's text relayed (pictures
 * without structured content, DDR-010; a text-only answer with its ids and next calls as structured content, the
 * text inside it); before the route answers in text, its JSON as the JSON tools relay it. */
export async function analyzeSession(a: Args, api: ApiClient): Promise<ContentResult> {
  const body: Args = Object.fromEntries(Object.entries(a).filter(([, v]) => v !== undefined && v !== null));
  body.renders = a.renders === 'overlay' || a.renders === undefined || a.renders === null ? 'strip' : a.renders;
  body.answer = 'text';
  const secrets = secretsOf(a);
  let raw: { text: string; data: any };
  try {
    raw = await api.requestRaw('POST', '/v1/visits/replay', body);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const clean = new UserError(scrub(message, secrets)) as UserError & { status?: number };
    clean.status = (error as { status?: number })?.status;
    throw clean;
  }
  const r = raw.data as { text?: string; pictures?: { label: string; mime: string; b64: string }[]; pictures_line?: string;
                          next_calls?: unknown[]; job_id?: string; simulation_id?: string };
  if (typeof r?.text !== 'string') {
    const text = scrub(raw.text, secrets);
    return { content: [{ type: 'text', text }], structuredContent: JSON.parse(text) };
  }
  const text = scrub(r.text, secrets);
  const content: Content[] = [{ type: 'text', text }];
  if (r.pictures?.length) {
    // the line before the pictures and every label scrubbed like the text (the security seat's D2)
    const line = r.pictures_line ?? `Pictures: ${r.pictures.map((p) => p.label).join(', ')}.`;
    content.push({ type: 'text', text: scrub(String(line), secrets) });
    for (const p of r.pictures) content.push({ type: 'image', data: p.b64, mimeType: p.mime });
    return { content };
  }
  const ids = Object.fromEntries((['job_id', 'simulation_id'] as const).filter((k) => typeof r[k] === 'string').map((k) => [k, r[k]]));
  const next = JSON.parse(scrub(JSON.stringify(r.next_calls ?? []), secrets));
  return { content, structuredContent: { text, ...ids, next_calls: next } };
}
