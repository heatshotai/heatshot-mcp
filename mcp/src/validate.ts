/**
 * A tool call's arguments checked against the tool's JSON schema (the SDK's bundled Ajv) before anything runs, worded
 * exactly as the Python server words it (service/mcp_args.py; the cases in tests/argument-errors.json pin that both
 * give the same text). After the reference MCP server's practice: each problem named by the argument's dotted path, in
 * path order; an unknown argument named; an example call built from the caller's own arguments (an unknown name
 * renamed when it is a known other name of one the tool takes: the API's alias list, or camelCase for snake_case);
 * then that repeating will not help. Teaching refusals (S-171): arguments the schema takes but no call can use (a web
 * page's address as an image, a path on the caller's machine, a page on localhost, a video), refused before anything
 * runs with the tool that takes that input (`teaching`, service/mcp_args.py teaching).
 */

import { Ajv } from '@modelcontextprotocol/server/validators/ajv';
import { exampleFix, redactUrl, sessionRefusal } from './tools_session.js';
import { videoRefusal } from './tools_video.js';

const ajv = new Ajv({ allErrors: true, strict: false, useDefaults: false });
const ajvFirst = new Ajv({ allErrors: false, strict: false, useDefaults: false });      // stops at the first error
type Checks = { first: ReturnType<typeof ajv.compile>; all: ReturnType<typeof ajv.compile>; names: Set<string> };
const compiled = new WeakMap<object, Checks>();
const MAX_EXAMPLE = 600;
// A refusal names the first few problems and cuts a long name, and is worded from the call's first LOOKED_AT entries
// (S-279: a list of 300,000 wrong items came back item by item: 9.5 MB, and the event loop stood still for 0.6 s).
// service/mcp_args.py has the same numbers.
const NAMED = 10;
const NAME_CHARS = 120;
const LOOKED_AT = 5000;
const DEPTH = 10;                                         // deeper than any tool's schema
const REPEAT_USELESS = 'Repeating this call unchanged will not help.';
const INLINE_FILE =
  'Images travel by address or upload, never as base64 in a call: a file on this machine goes through open_upload (then its upload_id), a file attached in a chat app through import_file.';
const INLINE_FILE_DIRECTORY =
  'Images travel by address or upload, never as base64 in a call: upload a file via open_upload (then pass its upload_id), or use import_file for a chat attachment.';

const WEB_PAGE_HINT =
  'A live public web page goes to analyze_url (its screens one at a time) or simulate_visit (the whole visit: scrolling, reading and where people look over time); image_url takes the address of a PNG, JPEG, WebP or PDF.';
const LOCAL_FILE_HINT =
  'This server cannot read files on your machine: open_upload returns the command that sends the file and the upload_id to pass instead.';
const LOCAL_FILE_HINT_DIRECTORY =
  'This server cannot read local file paths: call open_upload with file_name (or inline_image_b64) to get an upload_id, or use import_file for a chat attachment.';
const PRIVATE_PAGE_HINT =
  'A page on localhost or a private network cannot be reached from here: screenshot it where it runs, send the screenshot with open_upload, then analyze_image with its upload_id.';
const PRIVATE_PAGE_HINT_DIRECTORY =
  'A page on localhost or a private network cannot be reached directly: take a screenshot, upload it via open_upload or import_file, then call analyze_image with its upload_id.';
const LOCAL_VISIT_HINT =
  'A page on localhost, in a local folder or behind a sign-in is walked on your machine: open_upload with file_type zip returns the one command that captures it and sends the bundle, then simulate_visit with local_survey_upload_id.';
const LOCAL_VISIT_HINT_DIRECTORY =
  'A page on localhost or a private network cannot be reached directly: upload a screenshot via open_upload or import_file and call analyze_image with its upload_id, or pass a public URL to simulate_visit.';
const VIDEO_HINT =
  'A video is analysed by analyze_video: its public address as video_url, or a file on this machine sent through open_upload (file_type mp4 or webm) and its upload_id; a still frame goes here as an image, a recorded visit to a page through open_upload to analyze_session.';
const VIDEO_HINT_DIRECTORY =
  'A video is analysed by analyze_video using a public video_url or an upload_id from open_upload (file_type mp4 or webm); a still frame goes to analyze_image.';
const LOCAL_VIDEO_HINT =
  'This server cannot read files on your machine or reach a private network: open_upload returns the command that sends the video (mp4 or webm; a .mov or .m4v goes as file_type mp4) and the upload_id to pass instead.';
const LOCAL_VIDEO_HINT_DIRECTORY =
  'This server cannot read local file paths or reach a private network: call open_upload (file_type mp4 or webm) and upload the video via page_url or upload_url, then pass its upload_id to analyze_video.';

/** open_upload's call for a video file on this machine: mp4 and webm as they are, a QuickTime .mov / .m4v as file_type
 * mp4 (the upload link takes mp4 and webm); undefined for a format no upload takes (avi, mkv). service/mcp_args.py
 * _video_upload. */
function videoUpload(path: string, profile?: string): [string, Record<string, unknown>] | undefined {
  const m = /\.(mp4|mov|webm|m4v|avi|mkv)$/i.exec(path.split(/[?#]/)[0]);
  const e = m ? m[1].toLowerCase() : '';
  if (e === 'avi' || e === 'mkv') return undefined;
  if (profile === 'directory') {
    const ft = e === 'webm' ? 'webm' : 'mp4';
    return ['open_upload', { file_name: `<the video>.${ft}`, file_type: ft }];
  }
  return ['open_upload', { file_path: path, ...(e === 'mov' || e === 'm4v' ? { file_type: 'mp4' } : {}) }];
}
const INLINE_UPLOAD_HINT =
  'Use inline_image_b64 alone (optional PNG, JPEG or WebP file_type/file_name, <= 1.5 MB) only inside a network-disabled sandbox; otherwise call open_upload without inline_image_b64 for a signed upload link.';
const INLINE_UPLOAD_HINT_DIRECTORY =
  'Use inline_image_b64 alone (optional PNG, JPEG or WebP file_type/file_name, <= 1.5 MB), or call open_upload without inline_image_b64 for a signed upload link.';
const INLINE_IMAGE_TYPES = new Set(['png', 'jpeg', 'jpg', 'webp', 'image/png', 'image/jpeg', 'image/webp']);
const VIDEO_EXT = /\.(mp4|mov|webm|m4v|avi|mkv)$/i;
const LOCAL_PATH = /^(\/|\.\/|\.\.\/|~[/\\]|file:|[A-Za-z]:[\\/]|\\\\)/i;
const WEB = /^https?:\/\//i;
const PAGE_PATH = /(^|\/)$|\.(html?|php|aspx?|jsp)$/i;
const PRIVATE_HOST =
  /^(localhost|.+\.localhost|.+\.local|host\.docker\.internal|0\.0\.0\.0|127\.\d+\.\d+\.\d+|10\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+|172\.(1[6-9]|2\d|3[01])\.\d+\.\d+|169\.254\.\d+\.\d+|::1|\[::1\]|\[(?:::ffff:|64:ff9b:|::(?=[0-9a-f.]*[.:])|f[cd][0-9a-f]{2}:|fe80:)[0-9a-f.:]*\])$/i;
// a value never repeated in a refusal (its Fix line, the logs): a credential, a key, something a person typed; and an
// address's user name, password and credential parameters (service/mcp_args.py SECRET_ARG, redact_url; S-173)
const SECRET_ARG = /^(api[_-]?key|apikey|token|access[_-]?token|refresh[_-]?token|secret|client[_-]?secret|password|passwd|authorization|auth|cookie|key_value|typed[_-]?text|input[_-]?value)$/i;
const REDACTED = '<redacted>';
const BASE64_ARG = /^(inline_image_b64|image_b64|attention_png_b64)$/i;
const BASE64_REDACTED = '<base64>';
// checks a schema cannot word, run before it, per tool (service/mcp_args.py PRE_CHECKS)
const PRE_CHECKS: Record<string, (args: unknown, profile?: string) => string | undefined> = {
  analyze_session: sessionRefusal,
  analyze_video: videoRefusal,
};
// the Fix line when a tool's example call would itself be refused by its pre-check (service/mcp_args.py EXAMPLE_FIX)
const EXAMPLE_FIX: Record<string, (args: unknown, example: Record<string, unknown>) => string | undefined> = { analyze_session: exampleFix };

/** A value fit to repeat back: every secret-named field "<redacted>" (any depth), user names and passwords out of
 * addresses, credential query parameters too (service/mcp_args.py redact). */
export function redact(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(redact);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, redactNamed(k, v)]));
  }
  if (typeof value === 'string') return redactUrl(value);       // no user info, no credential parameter
  return value;
}

function redactNamed(name: string, value: unknown): unknown {
  return SECRET_ARG.test(name) ? REDACTED : BASE64_ARG.test(name) ? BASE64_REDACTED : redact(value);
}

type AjvError = { instancePath: string; keyword: string; message?: string; params: Record<string, any> };
type Problem = [string, string];

function join(base: string, name: string | number): string {
  return base ? `${base}.${name}` : String(name);
}

function typeText(expected: string | string[]): string {
  const list = (Array.isArray(expected) ? expected : String(expected).split(',')).map((t) => t.trim());
  const plain = list.filter((t) => t !== 'null');
  return `must be ${(plain.length ? plain : list).join(',')}`;
}

/** Every property name in a schema, at any depth. */
function propertyNames(schema: any, out = new Set<string>()): Set<string> {
  if (!schema || typeof schema !== 'object') return out;
  for (const k of Object.keys(schema.properties ?? {})) out.add(k);
  for (const v of Object.values(schema)) propertyNames(v, out);
  return out;
}

/** The first entries of a call, for wording what is wrong with it: a list ends, and names no schema has are dropped,
 * once LOOKED_AT entries were kept. A list keeps ten items at least (no schema asks for more), so what is found in the
 * short call is wrong in the whole one too. */
function shorten(args: unknown, names: Set<string>): { args: unknown; cut: boolean } {
  let left = LOOKED_AT;
  let cut = false;
  const walk = (value: unknown, depth: number): unknown => {
    if (!value || typeof value !== 'object' || depth > DEPTH) return value;
    if (Array.isArray(value)) {
      const out: unknown[] = [];
      for (const x of value) {
        if (left <= 0 && out.length >= 10) {
          cut = true;
          break;
        }
        left -= 1;
        out.push(walk(x, depth + 1));
      }
      return out;
    }
    const out: [string, unknown][] = [];
    for (const k of Object.keys(value)) {
      const known = names.has(k);
      if (left <= 0 && !known) {
        cut = true;
        continue;
      }
      left -= 1;
      const v = (value as Record<string, unknown>)[k];
      out.push([k, known ? walk(v, depth + 1) : v]);
    }
    return Object.fromEntries(out);
  };
  return { args: walk(args, 0), cut };
}

type Found = { list: Problem[]; args: unknown; cut: boolean };

/** What is wrong with a call: its problems, the (short) call they were found in, and whether that was cut. */
function find(schema: object, given: unknown): Found {
  const args = given ?? {};
  let check = compiled.get(schema);
  if (!check) {
    check = { first: ajvFirst.compile(schema), all: ajv.compile(schema), names: propertyNames(schema) };
    compiled.set(schema, check);
  }
  if (check.first(args)) return { list: [], args, cut: false };
  const first = check.first.errors as AjvError[];
  const short = shorten(args, check.names);
  if (check.all(short.args)) return { list: problems(first), ...short };            // the wrong entry is further on
  return { list: problems(check.all.errors as AjvError[]), ...short };
}

/** The problems, as the Python server finds them (anyOf's null alternative and the anyOf summary left out). */
function problems(errors: AjvError[]): Problem[] {
  const out: Problem[] = [];
  for (const e of errors) {
    const at = e.instancePath ? e.instancePath.slice(1).split('/').join('.') : '';
    switch (e.keyword) {
      case 'additionalProperties':
        out.push([join(at, e.params.additionalProperty), 'is not an argument of this tool']);
        break;
      case 'required':
        out.push([join(at, e.params.missingProperty), 'is required']);
        break;
      case 'type':
        if (e.params.type === 'null') break;               // the null alternative of an optional argument
        out.push([at, typeText(e.params.type)]);
        break;
      case 'enum':
        out.push([at, `must be one of ${(e.params.allowedValues as unknown[]).map((v) => JSON.stringify(v)).join(', ')}`]);
        break;
      case 'anyOf':
        break;                                             // its alternatives' own errors say it
      case 'minimum': case 'maximum': case 'exclusiveMinimum': case 'exclusiveMaximum': {
        const word = { minimum: '>=', maximum: '<=', exclusiveMinimum: '>', exclusiveMaximum: '<' }[e.keyword as 'minimum'];
        out.push([at, `must be ${word} ${e.params.limit}`]);
        break;
      }
      case 'minItems': out.push([at, `must have at least ${e.params.limit} items`]); break;
      case 'maxItems': out.push([at, `must have at most ${e.params.limit} items`]); break;
      case 'minLength': out.push([at, `must have at least ${e.params.limit} characters`]); break;
      case 'maxLength': out.push([at, `must have at most ${e.params.limit} characters`]); break;
      default:
        out.push([at, e.keyword]);
    }
  }
  const seen = new Set<string>();
  const uniq = out.filter(([p, t]) => {
    const key = `${p}\u0000${t}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  // by path, then text: two problems of one path in one order on both servers (Python's jsonschema and Ajv differ)
  return uniq.sort(byPath);
}

function byPath(a: Problem, b: Problem): number {
  return a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0;
}

/** Which problems are named when there are too many: an argument before what is inside one, list items by number. Each
 * path is split once, up to the length it is shown at (5,000 names of 700 dots each took 0.3 s to sort). */
function firstOf(list: Problem[]): Problem[] {
  const parts = new Map(list.map((p) => [p, p[0] ? cutName(p[0]).split('.') : []]));
  return [...list].sort((a, b) => byDepth(a, b, parts.get(a) as string[], parts.get(b) as string[])).slice(0, NAMED);
}

function byDepth(a: Problem, b: Problem, x: string[], y: string[]): number {
  if (x.length !== y.length) return x.length - y.length;
  for (let i = 0; i < x.length; i++) {
    if (x[i] === y[i]) continue;
    const n = /^[0-9]{1,9}$/.test(x[i]);
    const m = /^[0-9]{1,9}$/.test(y[i]);
    if (n && m && Number(x[i]) !== Number(y[i])) return Number(x[i]) - Number(y[i]);
    if (n !== m) return n ? -1 : 1;
    return x[i] < y[i] ? -1 : 1;
  }
  return byPath(a, b);
}

function cutName(name: string): string {
  if (name.length <= NAME_CHARS) return name;
  const head = name.slice(0, NAME_CHARS);
  if (!/[\ud800-\udfff]/.test(head)) return `${head}...`;
  const chars = Array.from(name.slice(0, 2 * NAME_CHARS + 1));          // whole characters, as Python counts them
  return chars.length <= NAME_CHARS ? name : `${chars.slice(0, NAME_CHARS).join('')}...`;
}

/** The problems as the refusal says them: all of them, or the first NAMED and how many more. */
function named({ list, cut }: Found): string {
  const few = list.length <= NAMED ? list : firstOf(list).sort(byPath);
  const more = list.length - few.length;
  return few.map(([p, t]) => `${cutName(p) || 'the arguments'} ${t}`).join('; ')
    + (more ? `; and ${cut ? 'at least ' : ''}${more.toLocaleString('en-US')} more` : '');
}

function snake(name: string): string {
  return name.replace(/(?<!^)([A-Z])/g, '_$1').toLowerCase();
}

function rename(name: string, accepted: Set<string>, aliases: Record<string, string>): string | undefined {
  for (const cand of [aliases[name], snake(name)]) {
    if (cand && accepted.has(cand) && cand !== name) return cand;
  }
  return undefined;
}

/** JSON as Python's json.dumps(separators=(", ", ": "), ensure_ascii=False) writes it. */
export function pyJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(pyJson).join(', ')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.entries(value).map(([k, v]) => `${JSON.stringify(k)}: ${pyJson(v)}`).join(', ')}}`;
  }
  return JSON.stringify(value);
}

/** The caller's own arguments made valid at the top level, and what was done to the first NAMED of the others (any more
 * are left out). */
function example(schema: any, args: Record<string, unknown>, found: Found, aliases: Record<string, string>) {
  const accepted = new Set(Object.keys(schema.properties ?? {}));
  const badTop = new Set(found.list.map(([p]) => p.split('.', 1)[0]));
  const out: Record<string, unknown> = {};
  const notes: string[] = [];
  let rest = false;
  for (const k of Object.keys(found.args as object)) {
    if (accepted.has(k) && !badTop.has(k)) out[k] = redactNamed(k, args[k]);
    else if (notes.length === NAMED) rest = true;
    else if (!accepted.has(k)) {
      const to = k.length <= NAME_CHARS ? rename(k, accepted, aliases) : undefined;
      if (to && !(to in args)) {
        out[to] = redactNamed(k, args[k]);
        notes.push(`${k} is ${to}`);
      } else notes.push(`${cutName(k)} left out (not an argument)`);
    } else notes.push(`${k} left out (wrong value)`);
  }
  if (rest) notes.push('and the others left out');
  for (const req of (schema.required ?? []) as string[]) if (!(req in out)) out[req] = `<${req}>`;
  return { out, notes };
}

/** [host, path] of an http(s) address: no userinfo or port in the host, no query or fragment in the path. */
function urlParts(value: string): [string, string] {
  const rest = value.replace(/^https?:\/\//i, '');
  const cut = rest.search(/[/?#]/);
  const authority = cut >= 0 ? rest.slice(0, cut) : rest;
  const tail = cut >= 0 ? rest.slice(cut) : '';
  let host = authority.slice(authority.lastIndexOf('@') + 1);
  host = host.startsWith('[') ? host : host.split(':')[0];
  if (host.startsWith('[') && host.includes(']')) host = host.slice(0, host.indexOf(']') + 1);
  return [host.toLowerCase(), tail.split(/[?#]/)[0]];
}

function noQuery(value: string): string {
  return value.split(/[?#]/)[0];
}

function taught(tool: string, what: string, fix: [string, Record<string, unknown>] | undefined, hint: string): string {
  const lines = [`bad_arguments: ${tool}: ${what}.`];
  if (fix) lines.push(`Fix: ${fix[0]} ${pyJson(fix[1])}`);
  return [...lines, hint, REPEAT_USELESS].join('\n');
}

/** The refusal of arguments the schema takes but no call can use, with the tool that takes that input; undefined when
 * there is none (service/mcp_args.py teaching says the same). */
export function teaching(tool: string, args: unknown, profile?: string): string | undefined {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return undefined;
  const a = args as Record<string, unknown>;
  const isDir = profile === 'directory';
  if (tool === 'analyze_image' && typeof a.image_url === 'string') {
    const v = a.image_url.trim();
    if (VIDEO_EXT.test(noQuery(v))) {
      const fix: [string, Record<string, unknown>] | undefined = LOCAL_PATH.test(v) ? videoUpload(v, profile)
        : WEB.test(v) ? ['analyze_video', { video_url: redact(v) }] : undefined;
      return taught(tool, 'image_url is a video, which analyze_video reads', fix, isDir ? VIDEO_HINT_DIRECTORY : VIDEO_HINT);
    }
    if (LOCAL_PATH.test(v)) {
      if (isDir) {
        return taught(tool, 'image_url is a local path, which this server cannot read', ['open_upload', { file_name: '<your image>.png' }], LOCAL_FILE_HINT_DIRECTORY);
      }
      return taught(tool, 'image_url is a path on your machine, which this server cannot read', ['open_upload', { file_path: v }], LOCAL_FILE_HINT);
    }
    if (WEB.test(v) && PAGE_PATH.test(urlParts(v)[1]))
      return taught(tool, 'image_url is the address of a web page, not of an image or PDF', ['analyze_url', { url: redact(v) }], WEB_PAGE_HINT);
  }
  if (tool === 'analyze_video' && typeof a.video_url === 'string') {
    const v = a.video_url.trim();
    if (LOCAL_PATH.test(v)) {
      const what = isDir ? 'video_url is a local path, which this server cannot read' : 'video_url is a path on your machine, which this server cannot read';
      return taught(tool, what, videoUpload(v, profile), isDir ? LOCAL_VIDEO_HINT_DIRECTORY : LOCAL_VIDEO_HINT);
    }
    if (WEB.test(v) && PRIVATE_HOST.test(urlParts(v)[0]))
      return taught(tool, 'video_url is on localhost or a private network, which cannot be reached from here', ['open_upload', { file_name: '<the video>.mp4' }], isDir ? LOCAL_VIDEO_HINT_DIRECTORY : LOCAL_VIDEO_HINT);
  }
  if (tool === 'analyze_url' && typeof a.url === 'string') {
    const v = a.url.trim();
    if (LOCAL_PATH.test(v)) {
      const what = isDir ? 'url is a local path, which this server cannot read' : 'url is a path on your machine, which this server cannot read';
      return taught(tool, what, ['open_upload', { file_name: '<a screenshot of the page>.png' }], isDir ? PRIVATE_PAGE_HINT_DIRECTORY : PRIVATE_PAGE_HINT);
    }
    if (WEB.test(v) && PRIVATE_HOST.test(urlParts(v)[0]))
      return taught(tool, 'url is on localhost or a private network, which cannot be reached from here', ['open_upload', { file_name: '<a screenshot of the page>.png' }], isDir ? PRIVATE_PAGE_HINT_DIRECTORY : PRIVATE_PAGE_HINT);
  }
  if (tool === 'simulate_visit' && typeof a.url === 'string') {
    const v = a.url.trim();
    if (LOCAL_PATH.test(v)) {
      if (isDir) {
        return taught(tool, 'url is a local path, which this server cannot read', ['open_upload', { file_name: '<a screenshot of the page>.png' }], LOCAL_VISIT_HINT_DIRECTORY);
      }
      return taught(tool, 'url is a path on your machine, which this server cannot read', ['open_upload', { file_type: 'zip' }], LOCAL_VISIT_HINT);
    }
    if (WEB.test(v) && PRIVATE_HOST.test(urlParts(v)[0])) {
      if (isDir) {
        return taught(tool, 'url is on localhost or a private network, which cannot be reached from here', ['open_upload', { file_name: '<a screenshot of the page>.png' }], LOCAL_VISIT_HINT_DIRECTORY);
      }
      return taught(tool, 'url is on localhost or a private network, which cannot be reached from here', ['open_upload', { file_type: 'zip' }], LOCAL_VISIT_HINT);
    }
  }
  if (tool === 'open_upload' && a.inline_image_b64 !== undefined && a.inline_image_b64 !== null) {
    const inlineHint = isDir ? INLINE_UPLOAD_HINT_DIRECTORY : INLINE_UPLOAD_HINT;
    if ((a.file_path !== undefined && a.file_path !== null) || (a.size_bytes !== undefined && a.size_bytes !== null)) {
      return taught(
        tool,
        isDir ? 'inline_image_b64 cannot be combined with size_bytes' : 'inline_image_b64 cannot be combined with file_path or size_bytes',
        ['open_upload', { inline_image_b64: BASE64_REDACTED }],
        inlineHint
      );
    }
    if (typeof a.file_type === 'string' && a.file_type.trim() && !INLINE_IMAGE_TYPES.has(a.file_type.trim().toLowerCase())) {
      const ft = a.file_type.trim();
      return taught(tool, `inline_image_b64 takes PNG, JPEG or WebP only, not ${ft}`, ['open_upload', { file_type: ft }], inlineHint);
    }
    if (typeof a.file_name === 'string' && a.file_name.includes('.')) {
      const ext = a.file_name.slice(a.file_name.lastIndexOf('.') + 1).trim().toLowerCase();
      if (ext && !['png', 'jpg', 'jpeg', 'webp'].includes(ext)) {
        return taught(tool, `inline_image_b64 takes PNG, JPEG or WebP only, not .${ext}`, ['open_upload', { file_name: a.file_name }], inlineHint);
      }
    }
  }
  return undefined;
}

/** analyze_image called with a page's address as `url` and no image (service/mcp_args.py _page_as_url). */
function pageAsUrl(tool: string, args: unknown, found: Found): boolean {
  if (tool !== 'analyze_image' || !args || typeof args !== 'object' || Array.isArray(args)) return false;
  const a = args as Record<string, unknown>;
  return typeof a.url === 'string' && found.list.some(([p]) => p === 'url') && !a.image_url && !a.upload_id;
}

/** The refusal text of invalid arguments, or undefined. */
export function refusal(tool: string, schema: any, args: unknown, aliases: Record<string, string> = {}, profile?: string): string | undefined {
  const pre = PRE_CHECKS[tool];
  const early = pre?.(args, profile);
  if (early) return early;
  const found = find(schema, args);
  if (!found.list.length) return teaching(tool, args, profile);
  const lines = [`bad_arguments: ${tool}: ${named(found)}.`];
  if (pageAsUrl(tool, args, found)) {
    lines.push(`Fix: analyze_url ${pyJson({ url: redact((args as Record<string, unknown>).url) })}`);   // the tool that takes it
  } else if (args && typeof args === 'object' && !Array.isArray(args)) {
    const { out, notes } = example(schema, args as Record<string, unknown>, found, aliases);
    const call = pyJson(out);
    const fix = EXAMPLE_FIX[tool]?.(args, out);     // the example itself would be refused
    if (fix) lines.push(fix);
    else if (call.length <= MAX_EXAMPLE) lines.push(`Fix: ${tool} ${call}${notes.length ? ` (${notes.join('; ')})` : ''}`);
  }
  if (found.list.some(([p]) => p === 'image_b64' || p.endsWith('.image_b64'))) {
    lines.push(profile === 'directory' ? INLINE_FILE_DIRECTORY : INLINE_FILE);
  }
  if (tool === 'analyze_image' && found.list.some(([p]) => p === 'url')) lines.push(WEB_PAGE_HINT);   // a page's address as `url`
  lines.push(REPEAT_USELESS);
  return lines.join('\n');
}
