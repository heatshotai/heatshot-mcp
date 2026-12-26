#!/usr/bin/env node
// capture-survey.mjs — a page on this machine (localhost, a local folder, a staging build behind a sign-in) walked the
// way Heatshot walks a public page for a visit simulation, written as ONE private bundle (heatshot-local-survey/1)
// to send through open_upload (file_type "zip") and simulate with local_survey_upload_id.
//
//   node capture-survey.mjs --url <http(s) URL | path to .html> [--out <bundle.zip>]
//      [--viewports desktop,mobile | --desktop | --mobile | --both]      (default both)
//      [--selectors '<json array of CSS selectors>'] [--do '<json actions>']
//      [--storage-state <file.json>] [--header 'Name: value' ...] [--mask '<json array of CSS selectors>']
//      [--label '<page label>'] [--put '<upload_url>' | --put-url-file <file>]
//      [--cleanup] [--keep-zip] [--json]
//
//   What it does, per viewport (desktop 1440x900, phone 390x844 with a phone user agent and touch): loads the page,
//   runs the --do actions, then plays the survey: still at the top for 3 s while the page's entrance motion plays,
//   then down half a screen at a time with a rest at every offset, to the end of the page (at most 60 rests). It
//   keeps one screen per rest (a JPEG at CSS scale), the page's elements, the text a reader could see (boxes and
//   counts only), what appeared while standing at the top, and where the --selectors are. The page plays on the same
//   virtual clock and is read by the same in-page code as Heatshot's own walk, so the bundle reads like one.
//   --do: [{"click":"button.open"}, {"fill":["#user","octocat"]}, {"press":"Enter"}, {"hover":".card"},
//          {"focus":"a.primary"}, {"tab":3}, {"wait":800}, {"wait":".result"}, {"eval":"document.body.dataset.x='1'"}]
//        run after the page has loaded and before the walk starts.
//   --storage-state (a Playwright storage state: cookies, local storage) and --header are used to open the page and
//   are never written into the bundle. Password, one-time-code and card fields (in open shadow roots too) are painted
//   over in a frame while they hold a value (an empty one shows as the page draws it), in every frame of the page
//   (iframes too), and stay secret for the whole walk once seen (a "Show password" toggle, -webkit-text-security);
//   every --mask match is painted over in every frame; the text of both is left out of the bundle. A one-time-code
//   field without autocomplete="one-time-code" is not recognised: --mask it.
//   --put sends the bundle to a one-time upload link (open_upload's upload_url); --put-url-file reads that link from
//   a file (the whole file, or its "upload_url" if it is JSON), so a long link is never pasted on a command line.
//   When --out is omitted, the bundle is written into a private heatshot-* directory under the OS temp directory
//   (TMPDIR or os.tmpdir()) and removed automatically after a 2xx upload (unless --keep-zip is given) or on failure,
//   leaving no files in the current working directory. On Linux containers where user-namespace sandboxing blocks
//   browser launch, pass --no-sandbox or set HEATSHOT_ALLOW_NO_SANDBOX=1 to opt in explicitly (disabled by default).
//   The bundle must stay within 25 MB: frames are re-encoded at lower JPEG quality if needed, else it is refused.
//   --json prints one object: {"ok": true, "format", "out", "bytes", "viewports": {...}, "uploaded", "cleaned_up",
//   "sandbox_fallback"} or {"ok": false, "code"?, "error", "fix"?}. Exit 0 = ok, non-zero = failure.
//
// Needs Node 18+ and playwright-core with an installed Chrome (or Playwright's Chromium). It finds playwright-core
// from $PLAYWRIGHT_CORE, this folder's node_modules, or the global npm folder (never the working directory).
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import url from 'node:url';
import zlib from 'node:zlib';

const FORMAT = 'heatshot-local-survey/1';
const TOOL = 'capture-survey.mjs/1';
const FORMAT_V2 = 'heatshot-local-survey/2';
const TOOL_V2 = 'capture-survey.mjs/2';
const DEFAULT_MODE = 'dynamic';
const VIEWPORTS = {                         // the walk's viewports (the frames at CSS scale: dpr 1, as the walk)
  desktop: { css_w: 1440, css_h: 900, mobile: false },
  mobile: { css_w: 390, css_h: 844, mobile: true },
};
// the walk's player
const EPOCH_MS = 1767225600000, STEP_S = 0.25, BURST = 3, TICK_MS = 50, MEDIA_WAIT_S = 4, QUIET_MS = 1000;
const BURST_WINDOW_MS = 1000, MAX_FRAMES = 2400, NAV_TIMEOUT_S = 30, LOAD_WAIT_S = 12, IDLE_WAIT_S = 1.5;
const MAX_ELEMENTS = 1500, CELL = 32, CELL_THRESHOLD = 6.0;
const STYLE = `*, *::before, *::after { caret-color: transparent !important; scroll-behavior: auto !important; }
html { scroll-behavior: auto !important; }`;
export const CHROME_ARGS = ['--hide-scrollbars', '--mute-audio', '--disable-dev-shm-usage', '--disable-threaded-animation',
  '--autoplay-policy=no-user-gesture-required'];
export const NO_SANDBOX_ARGS = ['--no-sandbox', '--disable-setuid-sandbox'];
// the walk's survey timeline and reading
const STILL_S = 3.0, MOVE_S = 0.3, REST_S = 0.7, SURVEY_MAX_WALL_S = 3600, MAX_SCREENS = 60, MIN_FONT_PX = 9;
// dynamic keyframe-only 4D walk constants (heatshot-local-survey/2)
const DYNAMIC_MAX_SCRUB_STOPS = 12, DYNAMIC_MAX_DYNAMIC_STOPS = 16;
const DYNAMIC_MAX_TOTAL_KEYFRAMES = { desktop: 96, mobile: 120 };
const DYNAMIC_DWELL_TIMES_S = [0.0, 0.3, 1.0, 2.0];
const DYNAMIC_STATIC_CHANGED_SHARE = 0.015, DYNAMIC_DEDUP_CHANGED_SHARE = 0.015;
const DYNAMIC_DEDUP_MOVE_PX = 4.0, DYNAMIC_DEDUP_OPACITY = 0.10;
const DYNAMIC_RECT_DELTA_PX = 2.0, DYNAMIC_RECT_DELTA_OPACITY = 0.05;
const DYNAMIC_SCRUB_STICKY_DOC_PX = 16.0, DYNAMIC_SCRUB_STICKY_VP_PX = 4.0;
const DYNAMIC_SCRUB_PARALLAX_DOC_PX = 24.0, DYNAMIC_SCRUB_PARALLAX_MIN_ELS = 3, DYNAMIC_SCRUB_PARALLAX_AREA_SHARE = 0.05;
const DYNAMIC_SCRUB_TIMELINE_AREA_SHARE = 0.02, DYNAMIC_CANVAS_PROBE_AREA_SHARE = 0.02, DYNAMIC_BASE_MEDIA_WAIT_MS = 1500, DYNAMIC_DWELL_MEDIA_WAIT_MS = 350;
const DYNAMIC_SCRUB_MEDIA_CHANGED_SHARE = 0.08;
const DYNAMIC_ONSET_MOVE_PX = 24.0, DYNAMIC_ONSET_OPACITY = 0.25, DYNAMIC_ONSET_PIXEL_SHARE = 0.005;
// the bundle's bounds (heatshot-local-survey/1 & /2)
// an upload takes at most 25 MB (the upload link's cap); CAPTURE_SURVEY_MAX_BYTES may only lower it (tests)
const MAX_BYTES = Math.min(25 * 2 ** 20, +process.env.CAPTURE_SURVEY_MAX_BYTES || Infinity), JPEG_Q = 82, JPEG_STEPS = [70, 60, 50, 40], MAX_PAGE_H = 160000;
const WEBP_Q = 75, WEBP_STEPS = [65, 55, 45, 35];
const MAX_ELEMENTS_OUT = 2000, MAX_TEXT_BOXES = 10000, MAX_SELECTORS = 20, MAX_MATCHES = 50, MAX_ONSETS = 200;
const MASK_COLOR = '#808080';

// where the --selectors are on the page (the walk's own lookup)
const SELECTORS_ALL_JS = `(sels) => {
  const out = {};
  for (const s of sels) {
    let els = [];
    try { els = Array.from(document.querySelectorAll(s)); } catch (e) { out[s] = null; continue; }
    out[s] = els.map(el => {
      const r = el.getBoundingClientRect(), cs = getComputedStyle(el);
      if (r.width < 1 || r.height < 1 || cs.visibility === 'hidden' || cs.display === 'none') return null;
      const fixed = cs.position === 'fixed' || cs.position === 'sticky';
      const dy = fixed ? 0 : (window.scrollY || document.documentElement.scrollTop || 0);
      return {box_page: [r.left, r.top + dy, r.right, r.bottom + dy], fixed: fixed, tag: el.tagName.toLowerCase()};
    }).filter(x => x);
  }
  return out;
}`;
// The fields never kept: passwords, one-time codes and card fields. SECRET_INPUTS is byte-identical with the walk's
// player's own selector (its in-page rule nulls a matching field's text by identity, so the helper and the walk read
// it alike); the helper's registry below also uses it, to paint fields and to remember them for the whole walk. A code
// field without autocomplete="one-time-code" is not recognised: --mask it.
const SECRET_INPUTS = 'input[type="password" i], input[autocomplete~="current-password" i], input[autocomplete~="new-password" i], input[autocomplete~="one-time-code" i], input[autocomplete~="cc-number" i], input[autocomplete~="cc-csc" i], input[autocomplete~="cc-exp" i], input[autocomplete~="cc-exp-month" i], input[autocomplete~="cc-exp-year" i]';
// the boxes (viewport px, as getBoundingClientRect) of the --mask matches
const MASKED_JS = `(sels) => {
  function deepAll(root, out) {
    for (const el of root.querySelectorAll("*")) {
      out.push(el);
      if (el.shadowRoot) deepAll(el.shadowRoot, out);
    }
    return out;
  }
  const out = [];
  const want = sels;
  for (const e of document.body ? deepAll(document.body, []) : []) {
    if (!e.matches || !want.some(s => { try { return e.matches(s); } catch (x) { return false; } })) continue;
    const r = e.getBoundingClientRect();
    if (r.width > 0 && r.height > 0) out.push([r.left, r.top, r.width, r.height]);
  }
  return out;
}`;

// The secret-field registry, installed in EVERY frame (iframes, cross-origin ones too) before the page's own scripts:
// every element that has matched SECRET_INPUTS, or is an input / textarea whose computed -webkit-text-security is not
// none, at any look in this walk (page load, each --do step, each rest) stays secret for the rest of the walk, so a
// "Show password" toggle that turns type=password into text, or a code field that drops its autocomplete, is still
// painted over while it holds a value. It keeps its own list and never touches the DOM (no attribute, no node: the
// walk's player reads both); a MutationObserver only reads the type / autocomplete a field had before a change.
// window.__hsSecret.boxes(): the viewport boxes of the remembered fields holding a value, after a fresh look;
// window.__hsSecret.all(): every remembered field (its tag and viewport box), for blanking its text in the bundle.
const SECRET_REG_JS = `(() => {
  if (window.__hsSecret) return;
  const SECRET = ${JSON.stringify(SECRET_INPUTS)};
  const WAS = /(^|\\s)(current-password|new-password|one-time-code|cc-number|cc-csc|cc-exp|cc-exp-month|cc-exp-year)(\\s|$)/i;
  // values: the non-empty values the remembered fields have held. They never leave the page (only boxes do); any input
  // or textarea that shows one of them is secret too (a framework that re-renders a revealed field as a NEW node keeps
  // its value: the new node never matched anything). An equal value in an unrelated field is blanked too: the safe side.
  const seen = new Set(), values = new Set(), watched = new WeakSet();
  const isField = e => e.tagName === "INPUT" || e.tagName === "TEXTAREA";
  const holds = e => isField(e) && typeof e.value === "string" && e.value !== "";
  function isSecret(e) {
    try { if (e.matches(SECRET)) return true; } catch (x) {}
    if (e.tagName !== "INPUT" && e.tagName !== "TEXTAREA") return false;
    const ts = getComputedStyle(e).webkitTextSecurity;
    return !!ts && ts !== "none";
  }
  const mo = new MutationObserver(recs => {
    for (const r of recs) {
      const e = r.target;
      if ((r.attributeName === "type" && /^password$/i.test((r.oldValue || "").trim())) ||
          (r.attributeName === "autocomplete" && WAS.test(r.oldValue || "")) || isSecret(e)) seen.add(e);
    }
  });
  function watch(root) {
    if (watched.has(root)) return;
    watched.add(root);
    mo.observe(root, {subtree: true, attributes: true, attributeOldValue: true,
                      attributeFilter: ["type", "autocomplete", "style", "class"]});
  }
  function look(root) {
    for (const e of root.querySelectorAll("*")) {
      if (e.shadowRoot) { watch(e.shadowRoot); look(e.shadowRoot); }
      if (isSecret(e) || (holds(e) && values.has(e.value))) seen.add(e);
    }
  }
  function remember() {
    for (const e of seen) if (holds(e)) values.add(e.value);
  }
  function scan() {
    if (!document.documentElement) return;
    watch(document);
    remember();
    look(document);
    remember();
  }
  function boxes() {
    scan();
    const out = [];
    for (const e of seen) {
      if (!e.isConnected || typeof e.value !== "string" || e.value === "") continue;
      const r = e.getBoundingClientRect();
      if (r.width > 0 && r.height > 0) out.push([r.left, r.top, r.width, r.height]);
    }
    return out;
  }
  function all() {                 // every remembered field of this frame, filled or not: [tag, left, top, width, height]
    scan();
    const out = [];
    for (const e of seen) {
      if (!e.isConnected) continue;
      const r = e.getBoundingClientRect();
      out.push([e.tagName.toLowerCase(), r.left, r.top, r.width, r.height]);
    }
    return out;
  }
  Object.defineProperty(window, "__hsSecret", {value: Object.freeze({scan, boxes, all}), enumerable: false});
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", scan, {once: true});
  else scan();
})()`;

// where a frame's viewport sits in the top viewport, and the part of it that shows (clipped by every ancestor frame)
async function frameRect(page, f, memo) {
  if (memo.has(f)) return memo.get(f);
  let rect;
  if (f === page.mainFrame()) {
    const vs = page.viewportSize();
    rect = { x: 0, y: 0, clip: [0, 0, vs.width, vs.height] };
  } else {
    const parent = await frameRect(page, f.parentFrame(), memo);
    const el = await f.frameElement();
    const r = await el.evaluate(e => {
      const b = e.getBoundingClientRect(), cs = getComputedStyle(e);
      const pl = parseFloat(cs.paddingLeft) || 0, pt = parseFloat(cs.paddingTop) || 0;
      const pr = parseFloat(cs.paddingRight) || 0, pb = parseFloat(cs.paddingBottom) || 0;
      return [b.left + e.clientLeft + pl, b.top + e.clientTop + pt, e.clientWidth - pl - pr, e.clientHeight - pt - pb];
    });
    const x = parent.x + r[0], y = parent.y + r[1];
    const [cx0, cy0, cx1, cy1] = parent.clip;
    rect = { x, y, clip: [Math.max(cx0, x), Math.max(cy0, y), Math.min(cx1, x + r[2]), Math.min(cy1, y + r[3])] };
  }
  memo.set(f, rect);
  return rect;
}

// The top-viewport boxes [x0, y0, x1, y1] of every remembered secret field holding a value, in every frame. A frame
// whose fields cannot be placed fails the capture: a secret is never left unpainted on a guess.
async function secretBoxes(page) {
  const out = [], memo = new Map();
  for (const f of page.frames()) {
    let bs;
    try { bs = await inPage(f, '() => window.__hsSecret ? window.__hsSecret.boxes() : []'); } catch (e) {
      if (f.isDetached()) continue;
      fail(`a frame's secret fields could not be read (${String(e.message).split('\n')[0]})`);
    }
    if (!bs.length) continue;
    let rect;
    try { rect = await frameRect(page, f, memo); } catch (e) {
      fail(`a frame holding a filled secret field could not be placed on the screen (${String(e.message).split('\n')[0]})`);
    }
    const [cx0, cy0, cx1, cy1] = rect.clip;
    for (const [l, t, w, h] of bs) {
      const b = [Math.max(cx0, rect.x + l), Math.max(cy0, rect.y + t), Math.min(cx1, rect.x + l + w), Math.min(cy1, rect.y + t + h)];
      if (b[2] > b[0] && b[3] > b[1]) out.push(b);
    }
  }
  return out;
}

async function scanSecrets(page) {           // one look in every frame (after load, after each --do step)
  for (const f of page.frames()) await inPage(f, '() => window.__hsSecret && window.__hsSecret.scan()').catch(() => {});
}

const require = createRequire(import.meta.url);
let JSON_OUT = false;
export class Fail extends Error {
  constructor(msg, extra = {}) {
    super(msg);
    this.code = extra.code || null;
    this.fix = extra.fix || null;
  }
}
function fail(msg, extra) { throw new Fail(msg, extra); }

export function formatStructuredError(e) {
  const msg = e instanceof Fail ? e.message : `${e && e.name}: ${String(e && e.message).split('\n')[0]}`;
  const out = { ok: false, error: msg };
  if (e instanceof Fail && e.code) out.code = e.code;
  if (e instanceof Fail && e.fix) out.fix = e.fix;
  return out;
}

function resolveTmpRoot(tmpRoot) {
  const raw = tmpRoot || (process.env.TMPDIR && process.env.TMPDIR.trim()) || os.tmpdir();
  return path.resolve(raw);
}

export function createScratchDir(tmpRoot) {
  const root = resolveTmpRoot(tmpRoot);
  fs.mkdirSync(root, { recursive: true });
  const dir = fs.mkdtempSync(path.join(root, 'heatshot-'));
  try { fs.chmodSync(dir, 0o700); } catch {}
  return dir;
}

export function isInsideHeatshotTemp(filePath, tmpRoot) {
  if (!filePath) return false;
  const root = resolveTmpRoot(tmpRoot);
  let resolvedRoot = root;
  let resolvedFile = path.resolve(filePath);
  try { resolvedRoot = fs.realpathSync(root); } catch {}
  try { resolvedFile = fs.realpathSync(resolvedFile); } catch {
    try { resolvedFile = path.join(fs.realpathSync(path.dirname(resolvedFile)), path.basename(resolvedFile)); } catch {}
  }
  const rel = path.relative(resolvedRoot, resolvedFile);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return false;
  const firstSeg = rel.split(path.sep)[0];
  return firstSeg.startsWith('heatshot-');
}

const SANDBOX_ERROR_RE = /no usable sandbox|clone_newuser|setuid|suid_sandbox|chrome_sandbox|operation not permitted|failed to move to new namespace|user\s*namespaces?|zygote_host_impl_linux|zygote.*failed|running as root without --no-sandbox|namespace.*sandbox|landlock/i;

export function isSandboxLaunchError(err) {
  const msg = String((err && (err.message || err)) || '');
  return SANDBOX_ERROR_RE.test(msg);
}

export function resolvePlaywright(opts = {}) {
  const env = opts.env || process.env;
  const load = opts.load || (id => require(id));
  // Never resolve playwright(-core) from untrusted process.cwd()/node_modules.
  const tries = [env.PLAYWRIGHT_CORE, 'playwright-core', 'playwright'];
  if (typeof opts.npmGlobalRoot === 'string') {
    if (opts.npmGlobalRoot) {
      tries.push(path.join(opts.npmGlobalRoot, 'playwright-core'), path.join(opts.npmGlobalRoot, 'playwright'));
    }
  } else {
    try {
      const g = execFileSync('npm', ['root', '-g'], {
        cwd: os.tmpdir(),
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim();
      if (g) tries.push(path.join(g, 'playwright-core'), path.join(g, 'playwright'));
    } catch {}
  }
  if (env.HOME) tries.push(path.join(env.HOME, '.local/lib/node_modules/playwright-core'));
  for (const t of tries.filter(Boolean)) { try { return load(t); } catch {} }
  fail('playwright-core is not installed or could not be resolved.', {
    code: 'playwright_missing',
    fix: 'Install Playwright and Chromium: npm i -g playwright-core && npx playwright-core install chromium (or set PLAYWRIGHT_CORE to an existing playwright-core directory).',
  });
}

function isNoSandboxOptIn(allowNoSandbox, env = process.env) {
  if (allowNoSandbox === true) return true;
  const raw = String((env && env.HEATSHOT_ALLOW_NO_SANDBOX) || '').trim().toLowerCase();
  return raw === '1' || raw === 'true';
}

export async function launchChromium(chromium, opts = {}) {
  const platform = opts.platform || process.platform;
  const env = opts.env || process.env;
  const baseArgs = opts.args || CHROME_ARGS;
  const log = opts.log || null;
  const errors = [];
  for (const opt of [{ channel: 'chrome' }, {}]) {
    try {
      const browser = await chromium.launch({ ...opt, headless: true, args: baseArgs });
      return { browser, sandbox_fallback: false };
    } catch (e) { errors.push(e); }
  }
  const firstLine = e => String((e && e.message) || e || 'unknown error').split('\n')[0];
  if (platform === 'linux' && errors.some(isSandboxLaunchError)) {
    const sandboxErr = errors.find(isSandboxLaunchError) || errors[errors.length - 1];
    if (!isNoSandboxOptIn(opts.allowNoSandbox, env)) {
      fail('Chromium sandbox launch failed on Linux (' + firstLine(sandboxErr) + '). Automatic --no-sandbox fallback is disabled by default.', {
        code: 'sandbox_launch_failed',
        fix: 'Enable Linux user namespaces or configure the Chromium SUID sandbox. If running inside an isolated container where Chromium sandboxing is unavailable, explicitly opt in with --no-sandbox or HEATSHOT_ALLOW_NO_SANDBOX=1.',
      });
    }
    const retryArgs = [...baseArgs, ...NO_SANDBOX_ARGS];
    let lastRetry = null;
    for (const opt of [{ channel: 'chrome' }, {}]) {
      try {
        const browser = await chromium.launch({ ...opt, headless: true, args: retryArgs });
        if (log) log('browser launched with --no-sandbox (explicit opt-in)');
        return { browser, sandbox_fallback: true };
      } catch (e) { lastRetry = e; }
    }
    fail('Chromium failed to launch even after explicit --no-sandbox retry: ' + firstLine(lastRetry), {
      code: 'sandbox_launch_failed',
      fix: 'Install Chromium and its system libraries: npx playwright-core install chromium && npx playwright-core install-deps chromium (or install Google Chrome).',
    });
  }
  const last = errors[errors.length - 1];
  fail('no browser could be started: ' + firstLine(last), {
    code: 'browser_missing',
    fix: 'Install Chromium for Playwright: npx playwright-core install chromium (or install Google Chrome).',
  });
}

export function parseArgs(argv) {
  const flags = new Set(['json', 'desktop', 'mobile', 'both', 'keep-zip', 'cleanup', 'no-sandbox']);
  const multi = new Set(['header']);
  const known = new Set(['url', 'out', 'viewports', 'selectors', 'do', 'storage-state', 'header', 'mask', 'label', 'put',
    'put-url-file', 'mode', 'json', 'desktop', 'mobile', 'both', 'keep-zip', 'cleanup', 'no-sandbox']);
  const o = { header: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) fail(`unexpected argument "${a}"`);
    const k = a.slice(2);
    if (!known.has(k)) fail(`unknown option --${k}`);
    if (flags.has(k)) { o[k] = true; continue; }
    if (i + 1 >= argv.length) fail(`--${k} needs a value`);
    if (multi.has(k)) o[k].push(argv[++i]); else o[k] = argv[++i];
  }
  return o;
}

function jsonList(text, name) {
  let v;
  try { v = JSON.parse(text); } catch (e) { fail(`--${name} is not valid JSON: ${e.message}`); }
  if (!Array.isArray(v)) fail(`--${name} must be a JSON list`);
  return v;
}

export function options(o) {
  if (!o.url) fail('needs --url');
  let vps;
  if (o.viewports) vps = o.viewports.split(',').map(s => s.trim()).filter(Boolean);
  else if (o.both || (o.desktop && o.mobile)) vps = ['desktop', 'mobile'];
  else if (o.desktop) vps = ['desktop'];
  else if (o.mobile) vps = ['mobile'];
  else vps = ['desktop', 'mobile'];
  vps = [...new Set(vps)];
  for (const v of vps) if (!VIEWPORTS[v]) fail(`unknown viewport "${v}" (desktop, mobile)`);
  if (!vps.length) fail('--viewports names no viewport');
  vps.sort((a, b) => Object.keys(VIEWPORTS).indexOf(a) - Object.keys(VIEWPORTS).indexOf(b));
  const selectors = o.selectors ? jsonList(o.selectors, 'selectors') : [];
  if (selectors.length > MAX_SELECTORS) fail(`--selectors: at most ${MAX_SELECTORS}`);
  for (const s of selectors) if (typeof s !== 'string' || !s.trim() || s.length > 500) fail('--selectors: each a CSS selector (a non-empty string)');
  const mask = o.mask ? jsonList(o.mask, 'mask') : [];
  for (const s of mask) if (typeof s !== 'string' || !s.trim()) fail('--mask: each a CSS selector (a non-empty string)');
  const actions = o.do ? jsonList(o.do, 'do') : [];
  const headers = {};
  for (const h of o.header || []) {
    const m = /^([^:\s]+)\s*:\s*(.*)$/.exec(h);
    if (!m) fail(`--header must be 'Name: value'`);
    headers[m[1]] = m[2];
  }
  let storageState;
  if (o['storage-state']) {
    if (!fs.existsSync(o['storage-state'])) fail('no such file: ' + o['storage-state']);
    try { storageState = JSON.parse(fs.readFileSync(o['storage-state'], 'utf8')); } catch (e) { fail('--storage-state is not valid JSON: ' + e.message); }
  }
  if (o.put && o['put-url-file']) fail('give --put or --put-url-file, not both');
  let put = o.put || null;
  if (o['put-url-file']) {
    if (!fs.existsSync(o['put-url-file'])) fail('no such file: ' + o['put-url-file']);
    const raw = fs.readFileSync(o['put-url-file'], 'utf8').trim();
    try { const j = JSON.parse(raw); put = typeof j === 'string' ? j : j && j.upload_url; } catch { put = raw; }
    if (!put) fail('--put-url-file holds no upload_url');
  }
  if (put) {
    let u;
    try { u = new URL(put); } catch { fail('the upload link is not a URL: ask open_upload for one'); }
    const loopback = ['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname);
    if (u.protocol !== 'https:' && !(u.protocol === 'http:' && loopback)) fail('the upload link must be the https upload_url that open_upload returned');
  }
  const target = /^https?:\/\//i.test(o.url) ? o.url : url.pathToFileURL(path.resolve(o.url)).href;
  if (target.startsWith('file:') && !fs.existsSync(url.fileURLToPath(target))) fail('no such file: ' + o.url);
  if (o.label != null && String(o.label).length > 200) fail('--label: at most 200 characters');
  const mode = o.mode != null ? String(o.mode).trim().toLowerCase() : DEFAULT_MODE;
  if (mode !== 'dynamic' && mode !== 'static') fail(`--mode must be "dynamic" or "static" (got "${o.mode}")`);
  return { target, out: o.out || null, vps, selectors, mask, actions, headers, storageState, put, mode,
    keepZip: !!o['keep-zip'], cleanup: !!o.cleanup, allowNoSandbox: !!o['no-sandbox'],
    label: o.label != null ? String(o.label) : defaultLabel(target), pagePath: pagePathOf(target) };
}

// the walked address's path (http(s) only, whatever --label says): the service reads page_type "auto" from it with the
// same rules as a public page's address; never the query or fragment (they can carry tokens); a file has none
export function pagePathOf(target) {
  const u = new URL(target);
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
  return (u.pathname || '/').slice(0, 2048);
}

function defaultLabel(target) {
  const u = new URL(target);
  if (u.protocol === 'file:') return ('file://' + path.basename(url.fileURLToPath(target))).slice(0, 200);
  return (u.origin + u.pathname).slice(0, 200);          // no query, no fragment: they can carry tokens
}

// ------------------------------------------------------------------------------- the survey timeline (survey.py)
export function surveyTimeline(scrollMax, screenH) {
  const last = Math.min(scrollMax, (MAX_SCREENS - 1) * screenH);
  const offs = [];
  for (let k = 0; ; k++) { const o = k * (screenH / 2); if (o > last + 1e-6) break; offs.push(o); }
  if (!offs.length || offs[offs.length - 1] < last - 0.5) offs.push(last);
  let t = STILL_S;
  const pts = [[0, 0], [STILL_S, 0]], rests = [[STILL_S, 0]];
  const r3 = x => Math.round(x * 1000) / 1000;
  for (const o of offs.slice(1)) {
    t += MOVE_S; pts.push([r3(t), o]);
    t += REST_S; pts.push([r3(t), o]); rests.push([r3(t), o]);
  }
  return { points: pts, duration_s: t, rests, truncated: scrollMax > last + 0.5 };
}

function moving(tl, t0, t1) {                  // as the walk's player
  const y = t => {
    if (t <= tl[0][0]) return tl[0][1];
    for (let k = 1; k < tl.length; k++) {
      if (t <= tl[k][0]) { const [a, ya] = tl[k - 1], [b, yb] = tl[k]; return b > a ? ya + (yb - ya) * (t - a) / (b - a) : yb; }
    }
    return tl[tl.length - 1][1];
  };
  const ts = [t0, t1, ...tl.map(p => p[0]).filter(t => t0 < t && t < t1)];
  const ys = ts.map(y);
  return Math.max(...ys) - Math.min(...ys) > 0.5;
}

function overlap(a, b) {                       // as the walk's player
  const w = Math.min(a[2], b[2]) - Math.max(a[0], b[0]), h = Math.min(a[3], b[3]) - Math.max(a[1], b[1]);
  const area = Math.max(1e-6, (a[2] - a[0]) * (a[3] - a[1]));
  return w > 0 && h > 0 ? Math.max(0, w) * Math.max(0, h) / area : 0;
}

export function elementEvents(prev, cur, vh) {  // as the walk's player
  const out = { appeared: [], disappeared: [], moved: [], changed: [], entered: [], left: [] };
  if (!prev) { out.entered = cur.elements.map(e => e.id); return out; }
  const py = prev.scroll_y, cy = cur.scroll_y;
  const pm = new Map(prev.elements.map(e => [e.id, e])), cm = new Map(cur.elements.map(e => [e.id, e]));
  const animBoxes = cur.animations.filter(a => ['clock', 'scroll', 'new'].includes(a.control)).map(a => [a.box, a.target]);
  const domBoxes = (cur.mutations.touched || []).filter(t => t.length === 5).map(t => [t.slice(1), t[0]]);
  const source = e => {
    if (animBoxes.some(([b, t]) => t === e.id || overlap(e.box, b) >= 0.5)) return 'animation';
    if (domBoxes.some(([b, t]) => t === e.id || overlap(e.box, b) >= 0.5)) return 'dom';
    return 'layout';
  };
  const docY = (e, s) => e.full[1] + (e.position === 'fixed' ? 0 : s);
  for (const [i, e] of cm) {
    if (!pm.has(i)) {
      const top = docY(e, cy), bot = top + e.full[3];
      const visBefore = Math.max(0, Math.min(bot, py + vh) - Math.max(top, py)) / Math.max(1, Math.min(bot, cy + vh) - Math.max(top, cy));
      if (e.position === 'fixed' || visBefore >= 0.5) out.appeared.push({ id: i, source: source(e) });
      else out.entered.push(i);
      continue;
    }
    const p = pm.get(i);
    const dvp = e.full[1] - p.full[1], ddoc = dvp + (cy - py), dx = e.full[0] - p.full[0];
    const dy = Math.abs(dvp) < Math.abs(ddoc) ? dvp : ddoc;
    const dw = e.full[2] - p.full[2], dh = e.full[3] - p.full[3];
    if (Math.max(Math.abs(dx), Math.abs(dy), Math.abs(dw), Math.abs(dh)) > 2) {
      out.moved.push({ id: i, dx: r1(dx), dy: r1(dy), dw: r1(dw), dh: r1(dh), source: source(e) });
    }
    if (Math.abs(e.opacity - p.opacity) > 0.1 || (e.text || '') !== (p.text || '')) {
      out.changed.push({ id: i, opacity: [p.opacity, e.opacity], text: (e.text || '') !== (p.text || ''), source: source(e) });
    }
  }
  for (const [i, p] of pm) {
    if (cm.has(i)) continue;
    const top = docY(p, py), bot = top + p.full[3];
    const still = Math.max(0, Math.min(bot, cy + vh) - Math.max(top, cy)) / Math.max(1, Math.min(bot, py + vh) - Math.max(top, py));
    if (p.position === 'fixed' || still >= 0.5) out.disappeared.push({ id: i });
    else out.left.push(i);
  }
  return out;
}

const r1 = v => Math.round(v * 10) / 10;
const wordCount = t => (t.match(/[\p{L}\p{N}_]+/gu) || []).length;      // Python's re \w+ on str (Unicode)

// The survey's reading, frame by frame (the walk's elements, text boxes and still-time onsets), kept as it
// goes so no frame is held in memory.
class Reading {
  constructor() { this.best = new Map(); this.seen = new Set(); this.boxes = []; this.onsets = []; this.onsetIds = new Set(); }
  frame(f) {
    for (const e of f.elements) {                                  // page_elements
      const [x0, y0, x1, y1] = e.box, vis = (x1 - x0) * (y1 - y0);
      if (this.best.has(e.id) && this.best.get(e.id).vis >= vis) continue;
      const fixed = e.position === 'fixed' || e.position === 'sticky';
      const [L, T, W, H] = e.full;
      const box = fixed ? [L, T, L + W, T + H] : [L, T + f.scroll_y, L + W, T + H + f.scroll_y];
      const text = e.text || '';
      const words = e.kind === 'text' || e.kind === 'heading' ? wordCount(text) : 0;
      this.best.set(e.id, { vis, el: { id: e.id, tag: e.tag, kind: e.kind, text: [...text].slice(0, 120).join(''),
        box: box.map(r1), fixed, words } });
    }
    if (f.dom) {                                                    // dom_text_boxes
      for (const b of f.dom.boxes || []) {
        const text = (b.text || '').trim();
        if (!b.has_text || !text) continue;
        if (b.on_top === false || b.overlay || (b.font_px || 0) < MIN_FONT_PX) continue;
        const [L, T, W, H] = b.full;
        if (W <= 0 || H <= 0 || b.bbox[2] <= 0 || b.bbox[3] <= 0) continue;
        const fixed = b.position === 'fixed' || b.position === 'sticky';
        const y0 = fixed ? T : T + f.scroll_y;
        const key = [Math.round(L), Math.round(y0), Math.round(W), Math.round(H), text].join('\u0000');
        if (this.seen.has(key)) continue;
        this.seen.add(key);
        this.boxes.push([L, y0, L + W, y0 + H, text.split(/\s+/).filter(Boolean).length, [...text].length]);
      }
    }
    if (f.t < STILL_S) {                                            // still_onsets
      const els = new Map(f.elements.map(e => [e.id, e]));
      for (const ev of f.events.appeared) {
        const e = els.get(ev.id);
        if (!e || this.onsetIds.has(ev.id)) continue;
        this.onsetIds.add(ev.id);
        const fixed = e.position === 'fixed' || e.position === 'sticky';
        const [L, T, W, H] = e.full, dy = fixed ? 0 : f.scroll_y;
        this.onsets.push({ box: [L, T + dy, L + W, T + H + dy], fixed, t_on_s: f.t });
      }
    }
  }
  elements() { return [...this.best.values()].map(v => v.el).sort((a, b) => a.id - b.id); }
}

// The text of every secret field the registry remembers (a revealed password, a -webkit-text-security field, any
// SECRET_INPUTS match seen at any look) is null in the bundle, by IDENTITY: the walk's player keeps its element ids
// private, so an observed element is that field when its tag and its box (left, top, width, height) are the field's,
// +-1 px. Never containment: a floating label or a "Show password" button drawn inside the field keeps its text.
// Main frame only (the walk reads the top document; a frame's fields put no text into the bundle).
function blankRemembered(elements, fields) {
  if (!fields.length) return;
  for (const e of elements) {
    const [L, T, W, H] = e.full;
    if (fields.some(([tag, fL, fT, fW, fH]) => tag === e.tag && Math.abs(L - fL) <= 1 && Math.abs(T - fT) <= 1
        && Math.abs(W - fW) <= 1 && Math.abs(H - fH) <= 1)) e.text = null;
  }
}

function blankMasked(elements, masked) {
  // an element inside a --mask match's box keeps its box, never its text: CONTAINMENT, for --mask only (an explicit
  // private region, helper-only); secret fields are blanked by identity (the player's rule and blankRemembered)
  if (!masked.length) return;
  for (const e of elements) {
    const [L, T, W, H] = e.full;
    if (masked.some(([mL, mT, mW, mH]) => L >= mL - 1 && T >= mT - 1 && L + W <= mL + mW + 1 && T + H <= mT + mH + 1)) e.text = null;
  }
}

// Playwright for Node evaluates a STRING as an expression (Python's calls a function string): the in-page code is
// kept as function sources (as the walk's player passes them) and turned into functions here; Playwright sends a
// function's source text, which is exactly that source.
const FNS = new Map();
function inPage(page, src, arg) {
  if (!FNS.has(src)) FNS.set(src, new Function('return (' + src + ')')());
  return page.evaluate(FNS.get(src), arg);
}

async function runActions(page, actions) {
  for (const [i, st] of actions.entries()) {
    await scanSecrets(page);
    const [kind, arg] = Object.entries(st || {})[0] || [];
    try {
      if (kind === 'click') await page.click(arg, { timeout: 5000 });
      else if (kind === 'fill') await page.fill(arg[0], String(arg[1]), { timeout: 5000 });
      else if (kind === 'press') await page.keyboard.press(String(arg));
      else if (kind === 'hover') await page.hover(arg, { timeout: 5000 });
      else if (kind === 'focus') await page.focus(arg, { timeout: 5000 });
      else if (kind === 'tab') for (let k = 0; k < +arg; k++) await page.keyboard.press('Tab');
      else if (kind === 'wait') { if (typeof arg === 'number') await page.waitForTimeout(arg); else await page.waitForSelector(arg, { timeout: 8000 }); }
      else if (kind === 'eval') await page.evaluate(String(arg));
      else fail(`--do step ${i + 1}: unknown action "${kind}" (click, fill, press, hover, focus, tab, wait, eval)`);
    } catch (e) {
      if (e instanceof Fail) throw e;
      fail(`--do step ${i + 1} (${kind}) did not work: ${String(e.message).split('\n')[0]}`);
    }
    await scanSecrets(page);
  }
}

function mobileUA(ua) {                         // the walk's phone user agent
  const m = ua.replace(/\([^)]*\)/, '(Linux; Android 10; K)');
  return m.includes(' Mobile Safari/') ? m : m.replace(' Safari/', ' Mobile Safari/');
}

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const MAX_HEADER_REDIRECTS = 5;
function isLoopbackHost(hostname) {
  const h = String(hostname || '').toLowerCase();
  return h === 'localhost' || h === '127.0.0.1' || h === '[::1]' || h === '::1';
}

// Scope custom --header injection strictly to the target URL's exact http(s) origin via context.route
// using route.fetch({ maxRedirects: 0 }) so Chromium NEVER carries CDP-overridden headers across
// cross-origin 301/302/303/307/308 redirects.
export async function installOriginScopedHeaders(ctx, targetUrl, headers) {
  if (!headers || !Object.keys(headers).length) return;
  let targetOrigin = null;
  let targetIsLoopback = false;
  try {
    const u = new URL(targetUrl);
    if ((u.protocol === 'http:' || u.protocol === 'https:') && u.origin !== 'null') {
      targetOrigin = u.origin;
      targetIsLoopback = isLoopbackHost(u.hostname);
    }
  } catch {}
  if (!targetOrigin) return;
  const customLower = new Set(Object.keys(headers).map(k => k.toLowerCase()));
  const mergeCustom = base => {
    const merged = { ...base };
    const lowerToKey = new Map(Object.keys(merged).map(k => [k.toLowerCase(), k]));
    for (const [k, v] of Object.entries(headers)) {
      const prev = lowerToKey.get(k.toLowerCase());
      if (prev && prev !== k) delete merged[prev];
      merged[k] = v;
    }
    return merged;
  };
  const stripCrossOrigin = base => {
    const out = {};
    for (const [k, v] of Object.entries(base)) {
      const lk = k.toLowerCase();
      if (customLower.has(lk) || lk === 'host' || lk === 'authorization' || lk === 'cookie' || lk === 'proxy-authorization') {
        continue;
      }
      out[k] = v;
    }
    return out;
  };
  const isMainFrameNav = req => {
    if (typeof req.isNavigationRequest !== 'function' || !req.isNavigationRequest()) return false;
    try {
      const frame = typeof req.frame === 'function' ? req.frame() : null;
      return !frame || (typeof frame.parentFrame === 'function' && frame.parentFrame() === null);
    } catch { return true; }
  };

  await ctx.route('**/*', async route => {
    const req = route.request();
    let reqParsed = null;
    try {
      const u = new URL(req.url());
      if ((u.protocol === 'http:' || u.protocol === 'https:') && u.origin !== 'null') reqParsed = u;
    } catch {}
    if (!reqParsed) {
      await route.continue();
      return;
    }
    const baseHeaders = { ...req.headers() };
    const method = String(req.method() || 'GET').toUpperCase();
    const postData = typeof req.postDataBuffer === 'function' ? (req.postDataBuffer() || undefined) : undefined;

    if (reqParsed.origin === targetOrigin) {
      if (typeof route.fetch !== 'function') {
        await route.continue({ headers: mergeCustom(baseHeaders) });
        return;
      }
      try {
        const merged = mergeCustom(baseHeaders);
        const stripped = stripCrossOrigin(baseHeaders);
        let curUrl = req.url();
        let curMethod = method;
        let curPostData = postData;
        let resp = await route.fetch({
          url: curUrl,
          method: curMethod,
          headers: merged,
          ...(curPostData !== undefined ? { postData: curPostData } : {}),
          maxRedirects: 0,
        });
        for (let hop = 0; hop < MAX_HEADER_REDIRECTS && REDIRECT_STATUSES.has(resp.status()); hop++) {
          if (isMainFrameNav(req)) break;
          const respHeaders = resp.headers() || {};
          const locKey = Object.keys(respHeaders).find(k => k.toLowerCase() === 'location');
          const loc = locKey ? respHeaders[locKey] : '';
          if (!loc) break;
          let nextParsed;
          try { nextParsed = new URL(loc, curUrl); } catch { break; }
          curUrl = nextParsed.href;
          if ((resp.status() === 301 || resp.status() === 302 || resp.status() === 303) && curMethod !== 'HEAD') {
            curMethod = 'GET';
            curPostData = undefined;
          }
          const sameOrig = (nextParsed.protocol === 'http:' || nextParsed.protocol === 'https:') && nextParsed.origin === targetOrigin;
          resp = await route.fetch({
            url: curUrl,
            method: curMethod,
            headers: sameOrig ? merged : stripped,
            ...(curPostData !== undefined ? { postData: curPostData } : {}),
            maxRedirects: sameOrig ? 0 : MAX_HEADER_REDIRECTS,
          });
          if (!sameOrig) break;
        }
        await route.fulfill({ response: resp });
        return;
      } catch {
        await route.abort();
        return;
      }
    }

    if (targetIsLoopback && isLoopbackHost(reqParsed.hostname) && typeof route.fetch === 'function') {
      try {
        const resp = await route.fetch({
          url: req.url(),
          method,
          headers: stripCrossOrigin(baseHeaders),
          ...(postData !== undefined ? { postData } : {}),
          maxRedirects: MAX_HEADER_REDIRECTS,
        });
        await route.fulfill({ response: resp });
        return;
      } catch {
        await route.abort();
        return;
      }
    }

    await route.continue();
  });
}

// One viewport played along the survey timeline (as the walk plays it, with the survey's reading).
async function surveyViewport(browser, defaultUA, opts, vpName, log) {
  const vp = VIEWPORTS[vpName];
  const t0 = Date.now();
  const ctx = await browser.newContext({
    viewport: { width: vp.css_w, height: vp.css_h }, deviceScaleFactor: 1, isMobile: vp.mobile, hasTouch: vp.mobile,
    userAgent: vp.mobile ? mobileUA(defaultUA) : defaultUA, locale: 'en-US', timezoneId: 'UTC',
    reducedMotion: 'no-preference', colorScheme: 'light', serviceWorkers: 'block', acceptDownloads: false,
    ...(opts.storageState ? { storageState: opts.storageState } : {}),
  });
  try {
    await installOriginScopedHeaders(ctx, opts.target, opts.headers);
    const page = await ctx.newPage();
    page.setDefaultTimeout(120000);
    await page.addInitScript(PLAY_CLOCK_JS.split('__EPOCH__').join(String(EPOCH_MS)));
    await page.addInitScript(SECRET_REG_JS);
    let resp;
    try {
      resp = await page.goto(opts.target, { waitUntil: 'domcontentloaded', timeout: NAV_TIMEOUT_S * 1000 });
    } catch (e) { fail(`${vpName}: the page did not open: ${String(e.message).split('\n')[0]}`); }
    if (resp && resp.status() >= 400) fail(`${vpName}: the page answered HTTP ${resp.status()}`);
    for (const [state, cap] of [['load', LOAD_WAIT_S], ['networkidle', IDLE_WAIT_S]]) {
      await page.waitForLoadState(state, { timeout: cap * 1000 }).catch(() => {});
    }
    await scanSecrets(page);
    if (opts.actions.length) {
      await runActions(page, opts.actions);
      for (const [state, cap] of [['load', LOAD_WAIT_S], ['networkidle', IDLE_WAIT_S]]) {
        await page.waitForLoadState(state, { timeout: cap * 1000 }).catch(() => {});
      }
    }
    await page.addStyleTag({ content: STYLE }).catch(() => {});
    if (!await inPage(page, '() => !!window.__hsClock')) fail(`${vpName}: the virtual clock did not install`);
    await inPage(page, PLAY_JS);
    const prep = await inPage(page, '() => window.__hsPlay.prepare()');
    const screenH = prep.screen_h || vp.css_h;
    const tl = surveyTimeline(Math.max(0, prep.scroll_max), screenH);
    const req = tl.points.map(([t, y]) => [Math.round(t * 1000 * 1000) / 1000, Math.round(Math.max(0, y) * 100) / 100]);
    const start = { ...prep, ...await inPage(page, 'cfg => window.__hsPlay.start(cfg)', { timeline: req, unit: 'px', tickMs: TICK_MS }) };
    const endMs = tl.duration_s * 1000;
    const restMs = tl.rests.map(([t]) => Math.round(t * 1000 * 1e6) / 1e6);
    const unit = STEP_S * 1000 / BURST;
    // What a rest screenshot paints over (the page's DOM is never touched): a secret field (the registry above: every
    // frame, open shadow roots, sticky for the walk, -webkit-text-security too) only while it holds a value (pre-filled
    // by the page or typed by --do; the fresh context has no password-manager autofill), so an empty login field and
    // the floating label drawn in it look as the server walk sees them; a --mask match always (Playwright's mask: CSS
    // locators pierce open shadow roots). The fields are read before AND after the screenshot within the same frozen
    // tick of the virtual clock and the union is painted, so a value that appears in between is still covered.
    const masks = opts.mask.map(s => page.locator(s));
    // the frame's record and the remembered secret fields in ONE evaluate: no layout change can land between them, so
    // the identity match (tag and box +-1 px) compares the same layout
    const OBSERVE_JS = 'o => ({ obs: window.__hsPlay.observe(o), secret: window.__hsSecret ? window.__hsSecret.all() : [] })';
    const restFrame = async () => {
      const before = await secretBoxes(page);
      const shot = await page.screenshot({ type: before.length ? 'png' : 'jpeg', ...(before.length ? {} : { quality: JPEG_Q }),
        scale: 'css', mask: masks, maskColor: MASK_COLOR, timeout: 120000 });
      const boxes = [...before, ...await secretBoxes(page)];
      if (!boxes.length) return shot;
      if (!before.length) return paintOver(browser, shot, 'jpeg', boxes);
      return paintOver(browser, shot, 'png', boxes);
    };
    const reading = new Reading();
    const rests = [];
    let n = 0, prevObs = null, prevScroll = null, lastKey = null, lastChange = -1e9, burstUntil = -1, prevT = -1;
    let truncated = false, frames = 0;
    while (true) {
      const tMs = Math.round(n * unit * 1e6) / 1e6;
      await inPage(page, 'to => window.__hsPlay.advance(to)', tMs);
      await inPage(page, 'ms => window.__hsPlay.waitMedia(ms)', MEDIA_WAIT_S * 1000);
      const isRest = restMs.some(r => Math.abs(r - tMs) < 1e-3);
      let jpg = null;
      if (isRest) jpg = await restFrame();
      const { obs, secret } = await inPage(page, OBSERVE_JS, { maxElements: MAX_ELEMENTS });
      if (opts.mask.length) blankMasked(obs.elements, await inPage(page, MASKED_JS, opts.mask));
      blankRemembered(obs.elements, secret);
      const ev = elementEvents(prevObs, obs, vp.css_h);
      const movingNow = prevScroll !== null && Math.abs(obs.scroll_y - prevScroll) > 0.5;
      const newPlace = lastKey === null || Math.abs(obs.scroll_y - lastKey) > 0.25 * vp.css_h;
      let dom = null;
      if (!movingNow && (newPlace || ev.appeared.length)) {
        dom = await inPage(page, DOM_JS, { maxBoxes: 4000 });
        lastKey = obs.scroll_y;
      }
      const f = { t: Math.round(tMs / 1000 * 1e4) / 1e4, scroll_y: obs.scroll_y, elements: obs.elements, events: ev, dom };
      reading.frame(f);
      frames++;
      if (jpg) rests.push({ offset_px: obs.scroll_y, jpg });
      const born = obs.animations.some(a => !a.infinite && a.control === 'clock' && a.born_ms > prevT);
      if (ev.appeared.length || ev.disappeared.length || born) {
        if (tMs - lastChange >= QUIET_MS) burstUntil = tMs + BURST_WINDOW_MS;
        lastChange = tMs;
      }
      let nNext = (Math.floor(n / BURST) + 1) * BURST;
      const why = moving(req, tMs, nNext * unit) || tMs < burstUntil;
      prevObs = obs; prevScroll = obs.scroll_y; prevT = tMs;
      if (why) nNext = n + 1;
      if (nNext * unit > endMs + 1e-6) break;
      if (frames >= MAX_FRAMES || Date.now() - t0 > SURVEY_MAX_WALL_S * 1000) { truncated = true; break; }
      n = nNext;
      if (log && isRest) log(`${vpName}: rest ${rests.length} of ${tl.rests.length}`);
    }
    if (!rests.length) fail(`${vpName}: the walk reached no rest`);
    let selectors;
    if (opts.selectors.length) {
      const found = await inPage(page, SELECTORS_ALL_JS, opts.selectors);
      selectors = {};
      for (const s of opts.selectors) {
        const v = found[s];
        selectors[s] = v === null || v === undefined ? null : v.slice(0, MAX_MATCHES).map(m => ({ box_page: m.box_page, fixed: m.fixed, tag: String(m.tag).slice(0, 32) }));
      }
    }
    let pageH = Math.max(0, start.scroll_max || 0) + screenH;
    if (pageH > MAX_PAGE_H) { pageH = MAX_PAGE_H; truncated = true; }
    return {
      name: vpName, screen_w: vp.css_w, screen_h: screenH, viewport_h: vp.css_h, page_h: pageH, rests, selectors,
      elements: reading.elements().slice(0, MAX_ELEMENTS_OUT), boxes: reading.boxes.slice(0, MAX_TEXT_BOXES),
      onsets: reading.onsets.slice(0, MAX_ONSETS), truncated: truncated || tl.truncated || rests.length < tl.rests.length,
    };
  } finally { await ctx.close(); }
}

// ----------------------------------------------------------------- dynamic 4D (scroll_y, dwell_t) walk (v2 WebP)
function regionSources(region, obs, events, prevObs) {
  const b = region.box, src = [];
  if ((obs.animations || []).some(a => ['clock', 'scroll', 'new'].includes(a.control) && (overlap(b, a.box) > 0.1 || overlap(a.box, b) > 0.5))) src.push('animation');
  if ((obs.media || []).some(m => overlap(b, m.box) > 0.1 || overlap(m.box, b) > 0.5)) src.push('media');
  const evIds = new Set(['appeared', 'moved', 'changed'].flatMap(k => (events[k] || []).map(x => x.id)));
  const boxes = (obs.elements || []).filter(e => evIds.has(e.id)).map(e => e.box);
  for (const t of (obs.mutations && obs.mutations.touched) || []) if (t.length === 5) boxes.push(t.slice(1));
  if (boxes.some(x => overlap(b, x) > 0.1 || overlap(x, b) > 0.5)) src.push('dom');
  const fixed = (obs.elements || []).filter(e => e.position === 'fixed' || e.position === 'sticky').map(e => e.box);
  if (prevObs) {
    const dy = obs.scroll_y - prevObs.scroll_y;
    for (const e of prevObs.elements || []) {
      if (e.position === 'fixed' || e.position === 'sticky') fixed.push([e.box[0], e.box[1] - dy, e.box[2], e.box[3] - dy]);
    }
  }
  if (fixed.some(x => overlap(b, x) > 0.1)) src.push('fixed');
  return src.length ? src : ['pixel'];
}

function animSummary(obs) {
  const anims = obs.animations || [], media = obs.media || [];
  return {
    clock: anims.filter(a => a.control === 'clock' || a.control === 'new').length,
    scroll: anims.filter(a => ['root-scroll', 'scroll', 'view'].includes(a.timeline) || a.control === 'scroll').length,
    infinite: anims.filter(a => !!a.infinite).length,
    video_playing: media.filter(m => m.tag === 'video' && !!m.playing).length,
  };
}

function boxInsideAny(box, containers) {
  const [x0, y0, x1, y1] = box;
  for (const c of containers) {
    if (x0 >= c[0] - 2 && y0 >= c[1] - 2 && x1 <= c[2] + 2 && y1 <= c[3] + 2) return true;
    if (overlap(box, c) >= 0.85) return true;
  }
  return false;
}

export function detectScrollScrub(prevObs, curObs, pxMove, vw, vh) {
  const vpArea = Math.max(1, vw * vh);
  for (const o of [prevObs, curObs]) {
    for (const a of o.animations || []) {
      if (a.timeline === 'root-scroll' || a.timeline === 'scroll' || a.timeline === 'view') {
        if (a.box) {
          const area = Math.max(0, a.box[2] - a.box[0]) * Math.max(0, a.box[3] - a.box[1]);
          if (area / vpArea < DYNAMIC_SCRUB_TIMELINE_AREA_SHARE) continue;
        }
        return 'scroll_timeline';
      }
    }
  }
  const dy = curObs.scroll_y - prevObs.scroll_y;
  const prevEls = prevObs.elements || [], curEls = curObs.elements || [];
  const pm = new Map(prevEls.map(e => [e.id, e]));
  const prevPinned = prevEls.filter(e => e.position === 'fixed' || e.position === 'sticky').map(e => e.box);
  const curPinned = curEls.filter(e => e.position === 'fixed' || e.position === 'sticky').map(e => e.box);
  let driftedCount = 0, driftedArea = 0;
  for (const e of curEls) {
    const p = pm.get(e.id);
    if (!p) continue;
    const pos = e.position || p.position;
    const dvp = e.full[1] - p.full[1];
    const ddocY = dvp + dy;
    const ddocX = e.full[0] - p.full[0];
    if (pos === 'sticky') {
      if (Math.abs(ddocY) > DYNAMIC_SCRUB_STICKY_DOC_PX && Math.abs(dvp) > DYNAMIC_SCRUB_STICKY_VP_PX) return 'sticky_drift';
      continue;
    }
    if (pos === 'fixed') continue;
    if (Math.abs(dvp) <= 2 && Math.abs(ddocX) <= 2 && Math.abs(dy) > DYNAMIC_SCRUB_PARALLAX_DOC_PX) continue;
    if (prevPinned.length && curPinned.length && boxInsideAny(p.box, prevPinned) && boxInsideAny(e.box, curPinned)) continue;
    if (Math.max(Math.abs(ddocY), Math.abs(ddocX)) > DYNAMIC_SCRUB_PARALLAX_DOC_PX) {
      driftedCount++;
      driftedArea += Math.max(0, e.box[2] - e.box[0]) * Math.max(0, e.box[3] - e.box[1]);
    }
  }
  if (driftedCount >= DYNAMIC_SCRUB_PARALLAX_MIN_ELS || driftedArea / vpArea >= DYNAMIC_SCRUB_PARALLAX_AREA_SHARE) return 'parallax_drift';
  if (pxMove && pxMove.changed_share != null && pxMove.changed_share > DYNAMIC_SCRUB_MEDIA_CHANGED_SHARE) {
    const mediaBoxes = [...(prevObs.media || []), ...(curObs.media || [])].filter(m => m.tag === 'canvas' || m.tag === 'video').map(m => m.box);
    if (mediaBoxes.length && (pxMove.regions || []).some(r => (r.sources || []).includes('media') ||
        mediaBoxes.some(mb => overlap(r.box, mb) > 0.1 || overlap(mb, r.box) > 0.5))) return 'media_scrub';
  }
  return null;
}

function hasProbeActivity(prevObs, curObs, ev, opts = {}) {
  const { isHero = false, isFirstProbe = false, prevStopMediaIds = null, canvasActiveAtStop = false, vw = 1440, vh = 900 } = opts;
  const hasDomEv = !!(ev.appeared.length || ev.disappeared.length || ev.moved.length || ev.changed.length);
  const prevAnims = new Map((prevObs.animations || []).map(a => [a.id, `${a.progress}|${a.current}|${a.iteration}`]));
  let hasFiniteClock = false, finiteAnimChanged = false;
  for (const a of curObs.animations || []) {
    if ((a.control !== 'clock' && a.control !== 'new') || a.infinite) continue;
    if (a.progress == null || a.progress < 1 - 1e-4) hasFiniteClock = true;
    const sig = `${a.progress}|${a.current}|${a.iteration}`;
    if (prevAnims.get(a.id) !== sig) finiteAnimChanged = true;
  }
  const media = curObs.media || [];
  const playingVideo = media.some(m => m.tag === 'video' && m.playing);
  const vpArea = Math.max(1, vw * vh);
  let canvasProbe = false;
  if (isFirstProbe) {
    for (const m of media) {
      if (m.tag !== 'canvas') continue;
      if (isHero) { canvasProbe = true; break; }
      const areaShare = Math.max(0, m.box[2] - m.box[0]) * Math.max(0, m.box[3] - m.box[1]) / vpArea;
      if ((!prevStopMediaIds || !prevStopMediaIds.has(m.id)) && areaShare >= DYNAMIC_CANVAS_PROBE_AREA_SHARE) {
        canvasProbe = true; break;
      }
    }
  } else if (canvasActiveAtStop) {
    canvasProbe = media.some(m => m.tag === 'canvas');
  }
  const mut = curObs.mutations || {};
  const hasVisMut = ((mut.touched) || []).some(t => t.length === 5);
  return {
    needsShot: hasDomEv || finiteAnimChanged || hasFiniteClock || playingVideo || canvasProbe || hasVisMut,
    hasFiniteClock,
  };
}

function isDuplicateDwell(prevObs, curObs, px, ev) {
  if (ev.appeared.length || ev.disappeared.length) return false;
  if (px && px.changed_share != null && px.changed_share >= DYNAMIC_DEDUP_CHANGED_SHARE) return false;
  const pm = new Map((prevObs.elements || []).map(e => [e.id, e]));
  for (const e of curObs.elements || []) {
    const p = pm.get(e.id);
    if (!p) continue;
    if (Math.abs(e.opacity - p.opacity) > DYNAMIC_DEDUP_OPACITY) return false;
    if (Math.max(Math.abs(e.full[0] - p.full[0]), Math.abs(e.full[1] - p.full[1]),
        Math.abs(e.full[2] - p.full[2]), Math.abs(e.full[3] - p.full[3])) > DYNAMIC_DEDUP_MOVE_PX) return false;
  }
  return true;
}

function isInfiniteForEl(el, obs) {
  const matched = (obs.animations || []).filter(a => (a.control === 'clock' || a.control === 'new') &&
    (a.target === el.id || overlap(el.box, a.box) >= 0.5));
  if (!matched.length) return false;
  if (matched.some(a => !a.infinite)) return false;
  return matched.every(a => !!a.infinite);
}

function regionPixelMean(boxVp, px) {
  let best = 0;
  for (const r of (px && px.regions) || []) {
    if (overlap(boxVp, r.box) > 0.05 || overlap(r.box, boxVp) > 0.25) best = Math.max(best, Number(r.mean || 0));
  }
  return r1(best);
}

function clipBoxVp(box, cssW, cssH) {
  return [
    r1(Math.max(0, Math.min(cssW, box[0]))),
    r1(Math.max(0, Math.min(cssH, box[1]))),
    r1(Math.max(0, Math.min(cssW, box[2]))),
    r1(Math.max(0, Math.min(cssH, box[3]))),
  ];
}

function buildDynamicPayload(stopRecords, staticElements, cssW, cssH, vpName) {
  const staticMap = new Map(staticElements.map(e => [e.id, e]));
  const ordered = stopRecords.map((s, idx) => ({ s, idx })).sort((a, b) => (a.s.offset_px - b.s.offset_px) || (a.idx - b.idx));
  const stopsOut = [], keyframesOut = [], kfBuffers = [], onsetsOut = [];
  const vpArea = Math.max(1, cssW * cssH);
  const r3 = v => Math.round(v * 1000) / 1000;

  for (let stopIdx = 0; stopIdx < ordered.length; stopIdx++) {
    const srec = ordered[stopIdx].s;
    const offsetPx = r1(srec.offset_px);
    const kfs = [...srec.kfs].sort((a, b) => a.dwell_t_s - b.dwell_t_s);
    const candIds = new Set();
    for (const kf of kfs) for (const e of kf.obs.elements || []) candIds.add(e.id);
    for (const [eid, se] of staticMap) {
      const [sx0, sy0, sx1, sy1] = se.box;
      const px0 = sx0, py0 = se.fixed ? sy0 : sy0 - offsetPx, px1 = sx1, py1 = se.fixed ? sy1 : sy1 - offsetPx;
      const cx0 = Math.max(0, px0), cy0 = Math.max(0, py0), cx1 = Math.min(cssW, px1), cy1 = Math.min(cssH, py1);
      if (cx1 - cx0 >= 2 && cy1 - cy0 >= 2) candIds.add(eid);
    }

    const stopKfIds = [];
    for (const kf of kfs) {
      const kfId = keyframesOut.length;
      stopKfIds.push(kfId);
      const kfOff = kf.offset_px;
      const visIds = new Set(), rectDeltas = [];
      for (const e of kf.obs.elements || []) {
        const op = Math.round((e.opacity ?? 1) * 100) / 100;
        if (op > 0.01) visIds.add(e.id);
        const se = staticMap.get(e.id);
        if (!se) continue;
        const [sx0, sy0, sx1, sy1] = se.box;
        const proj = se.fixed ? [sx0, sy0, sx1, sy1] : [sx0, sy0 - kfOff, sx1, sy1 - kfOff];
        const [L, T, W, H] = e.full;
        const actual = [r1(L), r1(T), r1(L + W), r1(T + H)];
        const maxDiff = Math.max(Math.abs(actual[0] - proj[0]), Math.abs(actual[1] - proj[1]),
          Math.abs(actual[2] - proj[2]), Math.abs(actual[3] - proj[3]));
        if (maxDiff > DYNAMIC_RECT_DELTA_PX || Math.abs(op - 1) > DYNAMIC_RECT_DELTA_OPACITY) {
          rectDeltas.push([e.id, actual, op, true]);
        }
      }
      rectDeltas.sort((a, b) => a[0] - b[0]);
      const hiddenIds = [...candIds].filter(id => !visIds.has(id)).sort((a, b) => a - b);
      const framePath = `frames/${vpName}/kf-${String(kfId).padStart(4, '0')}.webp`;
      keyframesOut.push({
        kf_id: kfId, stop_idx: stopIdx, offset_px: r1(kfOff), dwell_t_s: r3(kf.dwell_t_s),
        frame: framePath, w: kf.w, h: kf.h, anim_summary: animSummary(kf.obs),
        rect_deltas: rectDeltas, hidden_ids: hiddenIds,
      });
      kfBuffers.push(kf.webp);
    }
    stopsOut.push({ stop_idx: stopIdx, offset_px: offsetPx, kind: srec.kind, keyframes: stopKfIds });

    const probes = srec.probes || [];
    if (!probes.length) continue;
    const moveSteps = new Map(), canvasSteps = new Map(), pixelBoxes = [];
    let dwellProbeCount = 0;
    for (const pr of probes) {
      if (pr.dwell_t_s <= 0) continue;
      dwellProbeCount++;
      const cm = new Map((pr.obs.elements || []).map(e => [e.id, e]));
      for (const mv of pr.ev.moved || []) {
        const el = cm.get(mv.id);
        if (!el) continue;
        if (Math.max(Math.abs(mv.dx), Math.abs(mv.dy), Math.abs(mv.dw), Math.abs(mv.dh)) > DYNAMIC_DEDUP_MOVE_PX) {
          const hasFinite = (pr.obs.animations || []).some(a => (a.control === 'clock' || a.control === 'new') && !a.infinite &&
            (a.target === mv.id || overlap(el.box, a.box) >= 0.5));
          if (!hasFinite) moveSteps.set(mv.id, (moveSteps.get(mv.id) || 0) + 1);
        }
      }
      for (const m of pr.obs.media || []) {
        if (m.tag === 'canvas' && ((pr.px && pr.px.regions) || []).some(r => overlap(m.box, r.box) > 0.05 || overlap(r.box, m.box) > 0.25)) {
          canvasSteps.set(m.id, (canvasSteps.get(m.id) || 0) + 1);
        }
      }
      for (const r of (pr.px && pr.px.regions) || []) pixelBoxes.push(r.box);
    }
    const jsLoopIds = new Set([...moveSteps.entries()].filter(([, c]) => c >= 2 && c === dwellProbeCount).map(([id]) => id));
    const loopingCanvasIds = new Set([...canvasSteps.entries()].filter(([, c]) => c >= 2).map(([id]) => id));

    const stopOnsets = [], emittedEls = new Set();
    const triggerFor = (transient, dt) => (!transient ? 'ambient_loop' : (offsetPx <= 0.5 ? 'load_reveal' : (dt <= 1.0 ? 'scroll_reveal' : 'dwell_change')));
    const addOnset = (dtOn, boxVp, elId, source, trigger, transient, pxMean) => {
      const b = clipBoxVp(boxVp, cssW, cssH);
      if (b[2] - b[0] < 1 || b[3] - b[1] < 1) return;
      if (elId != null) {
        if (emittedEls.has(elId)) return;
        emittedEls.add(elId);
      }
      stopOnsets.push({
        stop_idx: stopIdx, dwell_t_on_s: r3(dtOn), box_vp: b, element_id: elId,
        source, trigger, transient: !!transient, pixel_mean: r1(Math.max(0, pxMean || 0)),
      });
    };

    for (const pr of probes) {
      if (pr.dwell_t_s <= 0) continue;
      const dt = pr.dwell_t_s, curObs = pr.obs, ev = pr.ev, px = pr.px || {};
      const cm = new Map((curObs.elements || []).map(e => [e.id, e]));
      for (const item of ev.appeared || []) {
        const el = cm.get(item.id);
        if (!el) continue;
        const transient = !isInfiniteForEl(el, curObs);
        const src = item.source === 'animation' ? 'animation' : 'dom';
        addOnset(dt, el.box, item.id, src, triggerFor(transient, dt), transient, regionPixelMean(el.box, px));
      }
      for (const item of ev.moved || []) {
        if (Math.max(Math.abs(item.dx), Math.abs(item.dy), Math.abs(item.dw), Math.abs(item.dh)) <= DYNAMIC_ONSET_MOVE_PX) continue;
        const el = cm.get(item.id);
        if (!el) continue;
        const transient = !(isInfiniteForEl(el, curObs) || jsLoopIds.has(item.id));
        const src = item.source === 'animation' ? 'animation' : 'dom';
        addOnset(transient ? dt : 0, el.box, item.id, src, triggerFor(transient, dt), transient, regionPixelMean(el.box, px));
      }
      for (const item of ev.changed || []) {
        const [op0, op1] = item.opacity || [1, 1];
        if (Math.abs(op1 - op0) <= DYNAMIC_ONSET_OPACITY) continue;
        const el = cm.get(item.id);
        if (!el) continue;
        const transient = !isInfiniteForEl(el, curObs);
        const src = item.source === 'animation' ? 'animation' : 'dom';
        addOnset(transient ? dt : 0, el.box, item.id, src, triggerFor(transient, dt), transient, regionPixelMean(el.box, px));
      }
      for (const r of px.regions || []) {
        const rbox = r.box;
        if (stopOnsets.some(o => overlap(rbox, o.box_vp) >= 0.5)) continue;
        const rShare = Math.max(0, rbox[2] - rbox[0]) * Math.max(0, rbox[3] - rbox[1]) / vpArea;
        const srcs = r.sources || [];
        if (srcs.includes('media')) {
          const hitM = (curObs.media || []).find(m => (m.tag === 'video' || m.tag === 'canvas') &&
            (overlap(rbox, m.box) > 0.1 || overlap(m.box, rbox) > 0.5));
          if (hitM) {
            const isAmb = (hitM.tag === 'video' && !!hitM.playing) || loopingCanvasIds.has(hitM.id);
            if (isAmb || rShare > DYNAMIC_ONSET_PIXEL_SHARE) {
              addOnset(isAmb ? 0 : dt, hitM.box, hitM.id, 'media', triggerFor(!isAmb, dt), !isAmb, r.mean);
              continue;
            }
          }
        }
        if (srcs.includes('animation')) {
          const hitA = (curObs.animations || []).find(a => (a.control === 'clock' || a.control === 'new') &&
            (overlap(rbox, a.box) > 0.1 || overlap(a.box, rbox) > 0.5));
          if (hitA) {
            const transient = !hitA.infinite;
            if (!transient || rShare > DYNAMIC_ONSET_PIXEL_SHARE) {
              addOnset(transient ? dt : 0, hitA.box, hitA.target, 'animation', triggerFor(transient, dt), transient, r.mean);
              continue;
            }
          }
        }
        if (rShare > DYNAMIC_ONSET_PIXEL_SHARE && !(srcs.length === 1 && srcs[0] === 'fixed')) {
          const repeats = pixelBoxes.filter(ob => overlap(rbox, ob) >= 0.5).length;
          const transient = repeats < 2;
          addOnset(transient ? dt : 0, rbox, null, 'pixel', triggerFor(transient, dt), transient, r.mean);
        }
      }
    }
    for (const pr of probes) {
      const curObs = pr.obs, px = pr.px || {};
      for (const m of curObs.media || []) {
        if (m.tag === 'video' && m.playing) addOnset(0, m.box, m.id, 'media', 'ambient_loop', false, regionPixelMean(m.box, px));
      }
      for (const a of curObs.animations || []) {
        if ((a.control === 'clock' || a.control === 'new') && a.infinite) {
          addOnset(0, a.box, a.target, 'animation', 'ambient_loop', false, regionPixelMean(a.box, px));
        }
      }
    }
    onsetsOut.push(...stopOnsets);
  }
  if (onsetsOut.length > MAX_ONSETS) {
    onsetsOut.sort((a, b) => (a.transient === b.transient ? 0 : (a.transient ? -1 : 1)) || (b.pixel_mean - a.pixel_mean) || (a.stop_idx - b.stop_idx) || (a.dwell_t_on_s - b.dwell_t_on_s));
    onsetsOut.length = MAX_ONSETS;
    onsetsOut.sort((a, b) => (a.stop_idx - b.stop_idx) || (a.dwell_t_on_s - b.dwell_t_on_s));
  }
  return { stops: stopsOut, keyframes: keyframesOut, kfBuffers, dynamic_onsets: onsetsOut };
}

// One canvas round-trip on the helper page: paints secret boxes, computes exact 32-px cell greyscale pixel_change
// against a previously cached grey slot, and encodes WebP at quality q.
let nextGreySlot = 1;
async function processFrameWebp(browser, pngBuf, boxes, prevSlotId, dyCss, q = WEBP_Q, dropSlots = []) {
  if (!reencode.page) reencode.page = await (await browser.newContext()).newPage();
  const slotId = nextGreySlot++;
  const res = await reencode.page.evaluate(async ({ src, boxes, color, prevSlotId, dyCss, cell, thresh, q, slotId, dropSlots }) => {
    const store = window.__hsGreys || (window.__hsGreys = new Map());
    for (const id of dropSlots) store.delete(id);
    const im = new Image(); im.src = src; await im.decode();
    const w = im.naturalWidth, h = im.naturalHeight;
    const c = document.createElement('canvas'); c.width = w; c.height = h;
    const ctx = c.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(im, 0, 0);
    if (boxes.length) {
      ctx.fillStyle = color;
      for (const [x0, y0, x1, y1] of boxes) {
        const l = Math.floor(x0), t = Math.floor(y0);
        ctx.fillRect(l, t, Math.ceil(x1) - l, Math.ceil(y1) - t);
      }
    }
    const rgba = ctx.getImageData(0, 0, w, h).data;
    const grey = new Float32Array(w * h);
    for (let i = 0, j = 0; i < grey.length; i++, j += 4) {
      grey[i] = 0.299 * rgba[j] + 0.587 * rgba[j + 1] + 0.114 * rgba[j + 2];
    }
    let px = {};
    if (prevSlotId != null && store.has(prevSlotId)) {
      const prev = store.get(prevSlotId);
      const s = Math.round(dyCss);
      if (Math.abs(s) >= h || prev.w !== w || prev.h !== h) {
        px = { changed_share: null, regions: [], revealed: [0, 0, w, h] };
      } else {
        const rows = h - Math.abs(s);
        const pOff = s >= 0 ? s : 0;
        const cOff = s >= 0 ? 0 : -s;
        const y0Base = s >= 0 ? 0 : -s;
        const revealed = s > 0 ? [0, h - s, w, h] : (s < 0 ? [0, 0, w, -s] : null);
        const gh = Math.floor(rows / cell), gw = Math.floor(w / cell);
        if (gh === 0 || gw === 0) {
          px = { changed_share: 0, regions: [], revealed };
        } else {
          const cells = new Float32Array(gh * gw);
          const mask = new Uint8Array(gh * gw);
          let changed = 0;
          const inv = 1 / (cell * cell);
          for (let ci = 0; ci < gh; ci++) {
            for (let cj = 0; cj < gw; cj++) {
              let sum = 0;
              for (let ry = 0; ry < cell; ry++) {
                const pRow = (pOff + ci * cell + ry) * w + cj * cell;
                const cRow = (cOff + ci * cell + ry) * w + cj * cell;
                for (let rx = 0; rx < cell; rx++) sum += Math.abs(prev.data[pRow + rx] - grey[cRow + rx]);
              }
              const m = sum * inv;
              cells[ci * gw + cj] = m;
              if (m > thresh) { mask[ci * gw + cj] = 1; changed++; }
            }
          }
          const seen = new Uint8Array(gh * gw);
          const regions = [];
          for (let ci = 0; ci < gh; ci++) {
            for (let cj = 0; cj < gw; cj++) {
              const idx = ci * gw + cj;
              if (!mask[idx] || seen[idx]) continue;
              const stack = [[ci, cj]], cl = [];
              seen[idx] = 1;
              while (stack.length) {
                const [y, x] = stack.pop();
                cl.push([y, x]);
                for (const [yy, xx] of [[y + 1, x], [y - 1, x], [y, x + 1], [y, x - 1]]) {
                  if (yy >= 0 && yy < gh && xx >= 0 && xx < gw) {
                    const ni = yy * gw + xx;
                    if (mask[ni] && !seen[ni]) { seen[ni] = 1; stack.push([yy, xx]); }
                  }
                }
              }
              let minX = gw, maxX = -1, minY = gh, maxY = -1, sMean = 0;
              for (const [y, x] of cl) {
                if (x < minX) minX = x; if (x > maxX) maxX = x;
                if (y < minY) minY = y; if (y > maxY) maxY = y;
                sMean += cells[y * gw + x];
              }
              regions.push({
                box: [minX * cell, minY * cell + y0Base, (maxX + 1) * cell, (maxY + 1) * cell + y0Base],
                cells: cl.length,
                mean: Math.round((sMean / cl.length) * 10) / 10,
              });
            }
          }
          regions.sort((a, b) => b.cells - a.cells);
          px = { changed_share: Math.round((changed / (gh * gw)) * 10000) / 10000, regions: regions.slice(0, 40), revealed };
        }
      }
    }
    store.set(slotId, { w, h, data: grey });
    const dataUrl = c.toDataURL('image/webp', q / 100);
    return { webpB64: dataUrl.split(',')[1], w, h, slotId, px };
  }, {
    src: 'data:image/png;base64,' + pngBuf.toString('base64'), boxes, color: MASK_COLOR,
    prevSlotId, dyCss, cell: CELL, thresh: CELL_THRESHOLD, q, slotId, dropSlots,
  });
  return { webp: Buffer.from(res.webpB64, 'base64'), w: res.w, h: res.h, slotId: res.slotId, px: res.px };
}

async function clearGreyCache() {
  if (reencode.page) await reencode.page.evaluate(() => { if (window.__hsGreys) window.__hsGreys.clear(); }).catch(() => {});
}

// Verify webgl_canvas_boxes against the already-decoded greyscale frame in window.__hsGreys (same px_share,
// exact union area, luma_sd >= 12.0 & edge_density >= 0.03, and unconditional motion_choreography_score math as
// the server-side live craft verifier, zero extra image decodes).
async function verifyLiveCraftFromGrey(signals, slotId, dom) {
  if (!signals || typeof signals !== 'object') return null;
  const rawMs = signals.motion_signals || {};
  const msBase = {
    scroll_timelines: Math.max(0, Math.trunc(Number(rawMs.scroll_timelines) || 0)),
    waapi_running: Math.max(0, Math.trunc(Number(rawMs.waapi_running) || 0)),
    css_transform_anims: Math.max(0, Math.trunc(Number(rawMs.css_transform_anims) || 0)),
    webgl_animated: !!rawMs.webgl_animated,
  };
  const motionScore = (ms) => {
    let s = 0;
    if (ms.scroll_timelines > 0) s += Math.min(0.45, 0.25 + 0.10 * Math.min(ms.scroll_timelines, 2));
    if (ms.waapi_running > 0) s += Math.min(0.30, 0.15 + 0.075 * Math.min(ms.waapi_running, 2));
    if (ms.css_transform_anims > 0) s += Math.min(0.25, 0.12 + 0.065 * Math.min(ms.css_transform_anims, 2));
    if (ms.webgl_animated) s += 0.35;
    return +Math.min(1, s).toFixed(4);
  };
  const out = { ...signals, motion_signals: msBase };
  const boxes = Array.isArray(signals.webgl_canvas_boxes) ? signals.webgl_canvas_boxes.slice(0, 16) : [];
  if (!boxes.length || !reencode.page) {
    out.webgl_canvas_boxes = boxes.map(b => ({ ...b, pixel_verified: false, luma_sd: 0, edge_density: 0 }));
    if (!boxes.length) out.webgl_canvas_area_share = 0;
    out.verified_webgl_area_share = 0;
    out.canvas_pixel_variance = 0;
    out.motion_signals.webgl_animated = false;
    out.motion_choreography_score = motionScore(out.motion_signals);
    return out;
  }
  const vv = dom && dom.vv;
  return await reencode.page.evaluate(({ sig, slotId, vv, vw, vh }) => {
    const motionScore = (ms) => {
      let s = 0;
      if (ms.scroll_timelines > 0) s += Math.min(0.45, 0.25 + 0.10 * Math.min(ms.scroll_timelines, 2));
      if (ms.waapi_running > 0) s += Math.min(0.30, 0.15 + 0.075 * Math.min(ms.waapi_running, 2));
      if (ms.css_transform_anims > 0) s += Math.min(0.25, 0.12 + 0.065 * Math.min(ms.css_transform_anims, 2));
      if (ms.webgl_animated) s += 0.35;
      return +Math.min(1, s).toFixed(4);
    };
    const rectUnionArea = (rects) => {
      const valid = rects.filter(r => r[2] > r[0] && r[3] > r[1]);
      if (!valid.length) return 0;
      const xs = [...new Set(valid.flatMap(r => [r[0], r[2]]))].sort((a, b) => a - b);
      let area = 0;
      for (let i = 0; i < xs.length - 1; i++) {
        const xa = xs[i], xb = xs[i + 1];
        if (xb <= xa) continue;
        const ys = valid.filter(r => r[0] <= xa && r[2] >= xb).map(r => [r[1], r[3]]).sort((a, b) => a[0] - b[0]);
        if (!ys.length) continue;
        let cy0 = ys[0][0], cy1 = ys[0][1], covY = 0;
        for (let k = 1; k < ys.length; k++) {
          if (ys[k][0] <= cy1) { if (ys[k][1] > cy1) cy1 = ys[k][1]; }
          else { covY += cy1 - cy0; cy0 = ys[k][0]; cy1 = ys[k][1]; }
        }
        covY += cy1 - cy0;
        area += (xb - xa) * covY;
      }
      return area;
    };
    const store = window.__hsGreys;
    const g = store && store.get(slotId);
    if (!g) {
      const ms = { ...sig.motion_signals, webgl_animated: false };
      return {
        ...sig,
        webgl_canvas_boxes: sig.webgl_canvas_boxes.slice(0, 16).map(b => ({ ...b, pixel_verified: false, luma_sd: 0, edge_density: 0 })),
        verified_webgl_area_share: 0,
        canvas_pixel_variance: 0,
        motion_signals: ms,
        motion_choreography_score: motionScore(ms),
      };
    }
    const W = g.w, H = g.h, data = g.data;
    const boxW = (vv && vv.w) ? vv.w : (vw || W);
    const boxH = (vv && vv.h) ? vv.h : (vh || H);
    const vvL = (vv && vv.left) ? vv.left : 0;
    const vvT = (vv && vv.top) ? vv.top : 0;
    const sx = W / Math.max(boxW, 1), sy = H / Math.max(boxH, 1);
    const imgArea = Math.max(1, W * H);
    const outBoxes = [], allValidRects = [], verifiedRects = [], seenVerified = new Set();
    let wSum = 0, varSum = 0;
    for (const rawB of sig.webgl_canvas_boxes.slice(0, 16)) {
      const b = { ...rawB };
      const [x0, y0, bw, bh] = b.bbox;
      const px0 = Math.max(0, Math.min(W, Math.round((x0 - vvL) * sx)));
      const py0 = Math.max(0, Math.min(H, Math.round((y0 - vvT) * sy)));
      const px1 = Math.max(0, Math.min(W, Math.round((x0 + bw - vvL) * sx)));
      const py1 = Math.max(0, Math.min(H, Math.round((y0 + bh - vvT) * sy)));
      const cw = px1 - px0, ch = py1 - py0;
      const pxShare = (cw > 0 && ch > 0 && bw > 0 && bh > 0) ? (cw * ch) / imgArea : 0;
      b.area_share = +Math.min(1, pxShare).toFixed(4);
      if (cw < 2 || ch < 2 || bw <= 0 || bh <= 0 || pxShare < 0.08) {
        b.pixel_verified = false; b.luma_sd = 0; b.edge_density = 0;
      } else {
        const rect = [px0, py0, px1, py1];
        allValidRects.push(rect);
        const k = 256 / Math.max(cw, ch);
        const sw = k < 1 ? Math.max(2, Math.round(cw * k)) : cw;
        const sh = k < 1 ? Math.max(2, Math.round(ch * k)) : ch;
        const luma = new Float64Array(sw * sh);
        let sum = 0;
        for (let yy = 0; yy < sh; yy++) {
          const srcY = py0 + Math.min(ch - 1, Math.floor((yy + 0.5) * ch / sh));
          const rowOff = srcY * W;
          for (let xx = 0; xx < sw; xx++) {
            const srcX = px0 + Math.min(cw - 1, Math.floor((xx + 0.5) * cw / sw));
            const v = data[rowOff + srcX];
            luma[yy * sw + xx] = v;
            sum += v;
          }
        }
        const mean = sum / luma.length;
        let vAcc = 0;
        for (let i = 0; i < luma.length; i++) { const d = luma[i] - mean; vAcc += d * d; }
        const lumaSd = Math.sqrt(vAcc / luma.length);
        let edges = 0;
        for (let yy = 0; yy < sh; yy++) {
          for (let xx = 0; xx < sw; xx++) {
            const gx = xx === 0 ? (luma[yy * sw + 1] - luma[yy * sw])
              : xx === sw - 1 ? (luma[yy * sw + sw - 1] - luma[yy * sw + sw - 2])
              : 0.5 * (luma[yy * sw + xx + 1] - luma[yy * sw + xx - 1]);
            const gy = yy === 0 ? (luma[sw + xx] - luma[xx])
              : yy === sh - 1 ? (luma[(sh - 1) * sw + xx] - luma[(sh - 2) * sw + xx])
              : 0.5 * (luma[(yy + 1) * sw + xx] - luma[(yy - 1) * sw + xx]);
            if (Math.hypot(gx, gy) > 20) edges++;
          }
        }
        const edgeDensity = edges / luma.length;
        const ok = lumaSd >= 12.0 && edgeDensity >= 0.03;
        b.pixel_verified = ok;
        b.luma_sd = +lumaSd.toFixed(2);
        b.edge_density = +edgeDensity.toFixed(4);
        if (ok) {
          verifiedRects.push(rect);
          const rkey = rect.join(',');
          if (!seenVerified.has(rkey)) {
            seenVerified.add(rkey);
            wSum += b.area_share;
            varSum += b.luma_sd * b.area_share;
          }
        }
      }
      outBoxes.push(b);
    }
    const allShare = +Math.min(1, rectUnionArea(allValidRects) / imgArea).toFixed(4);
    const vShare = +Math.min(1, rectUnionArea(verifiedRects) / imgArea).toFixed(4);
    const ms = { ...sig.motion_signals };
    if (vShare <= 0) ms.webgl_animated = false;
    return {
      ...sig,
      webgl_canvas_area_share: allShare,
      webgl_canvas_boxes: outBoxes,
      verified_webgl_area_share: vShare,
      canvas_pixel_variance: wSum > 0 ? +(varSum / wSum).toFixed(2) : 0,
      motion_choreography_score: motionScore(ms),
      motion_signals: ms,
    };
  }, { sig: out, slotId, vv, vw: dom && dom.vw, vh: dom && dom.vh });
}

async function reencodeWebp(browser, webp, q) {
  if (!reencode.page) reencode.page = await (await browser.newContext()).newPage();
  const b64 = await reencode.page.evaluate(async ({ src, q }) => {
    const im = new Image(); im.src = src; await im.decode();
    const c = document.createElement('canvas'); c.width = im.naturalWidth; c.height = im.naturalHeight;
    c.getContext('2d').drawImage(im, 0, 0);
    return c.toDataURL('image/webp', q / 100).split(',')[1];
  }, { src: 'data:image/webp;base64,' + webp.toString('base64'), q });
  return Buffer.from(b64, 'base64');
}

// One viewport played with the keyframe-only 4D (scroll_y, dwell_t) dynamic survey walk (heatshot-local-survey/2).
async function surveyViewportDynamic(browser, defaultUA, opts, vpName, log) {
  const vp = VIEWPORTS[vpName];
  const t0 = Date.now();
  const maxTotalKf = DYNAMIC_MAX_TOTAL_KEYFRAMES[vpName] || 96;
  const ctx = await browser.newContext({
    viewport: { width: vp.css_w, height: vp.css_h }, deviceScaleFactor: 1, isMobile: vp.mobile, hasTouch: vp.mobile,
    userAgent: vp.mobile ? mobileUA(defaultUA) : defaultUA, locale: 'en-US', timezoneId: 'UTC',
    reducedMotion: 'no-preference', colorScheme: 'light', serviceWorkers: 'block', acceptDownloads: false,
    ...(opts.storageState ? { storageState: opts.storageState } : {}),
  });
  try {
    await installOriginScopedHeaders(ctx, opts.target, opts.headers);
    const page = await ctx.newPage();
    page.setDefaultTimeout(120000);
    await page.addInitScript(PLAY_CLOCK_JS.split('__EPOCH__').join(String(EPOCH_MS)));
    await page.addInitScript(SECRET_REG_JS);
    let resp;
    try {
      resp = await page.goto(opts.target, { waitUntil: 'domcontentloaded', timeout: NAV_TIMEOUT_S * 1000 });
    } catch (e) { fail(`${vpName}: the page did not open: ${String(e.message).split('\n')[0]}`); }
    if (resp && resp.status() >= 400) fail(`${vpName}: the page answered HTTP ${resp.status()}`);
    for (const [state, cap] of [['load', LOAD_WAIT_S], ['networkidle', IDLE_WAIT_S]]) {
      await page.waitForLoadState(state, { timeout: cap * 1000 }).catch(() => {});
    }
    await scanSecrets(page);
    if (opts.actions.length) {
      await runActions(page, opts.actions);
      for (const [state, cap] of [['load', LOAD_WAIT_S], ['networkidle', IDLE_WAIT_S]]) {
        await page.waitForLoadState(state, { timeout: cap * 1000 }).catch(() => {});
      }
    }
    await page.addStyleTag({ content: STYLE }).catch(() => {});
    if (!await inPage(page, '() => !!window.__hsClock')) fail(`${vpName}: the virtual clock did not install`);
    await inPage(page, PLAY_JS);
    const prep = await inPage(page, '() => window.__hsPlay.prepare()');
    const screenH = prep.screen_h || vp.css_h;
    const scrollMax = Math.max(0, prep.scroll_max || 0);
    const lastPx = Math.min(scrollMax, (MAX_SCREENS - 1) * screenH);
    let truncated = scrollMax > lastPx + 0.5;
    const baseOffs = [];
    for (let k = 0; ; k++) {
      const o = k * (screenH / 2);
      if (o > lastPx + 1e-6) break;
      baseOffs.push(Math.round(o * 100) / 100);
    }
    if (!baseOffs.length || baseOffs[baseOffs.length - 1] < lastPx - 0.5) baseOffs.push(Math.round(lastPx * 100) / 100);

    const start = { ...prep, ...await inPage(page, 'cfg => window.__hsPlay.start(cfg)', { timeline: [[0, 0]], unit: 'px', tickMs: TICK_MS }) };
    const masks = opts.mask.map(s => page.locator(s));
    const OBSERVE_JS = 'o => ({ obs: window.__hsPlay.observe(o), secret: window.__hsSecret ? window.__hsSecret.all() : [] })';
    const reading = new Reading();
    let tMs = 0, curY = 0, keptCount = 0, scrubStopsUsed = 0, dynamicStopsUsed = 0, starved = false;
    const stopRecords = [];
    let prevGlobalObs = null, prevGlobalSlot = null, prevGlobalScroll = null;

    const stepClock = async (targetMs, yFrom, yTo) => {
      targetMs = Math.round(targetMs * 1e6) / 1e6;
      if (targetMs <= tMs + 1e-6) return { now: tMs, scroll_y: curY };
      const dtMs = targetMs - tMs;
      const isMove = Math.abs(yTo - yFrom) > 0.5;
      const advOpts = { frameOnMove: false, frameEveryMs: isMove ? 150 : Math.max(dtMs, 500) };
      if (starved) advOpts.rafStepMs = isMove ? 150 : 250;
      const seg = [[Math.round(tMs * 1000) / 1000, Math.round(yFrom * 100) / 100], [Math.round(targetMs * 1000) / 1000, Math.round(yTo * 100) / 100]];
      await inPage(page, 'p => window.__hsPlay.setTimeline(p, "px")', seg);
      const adv = await inPage(page, '([to, o]) => window.__hsPlay.advance(to, o)', [targetMs, advOpts]);
      if (!starved && adv && adv.perf && adv.perf.frame_ms >= 250) starved = true;
      tMs = targetMs;
      curY = adv.scroll_y;
      return adv;
    };

    const readObs = async () => {
      const { obs, secret } = await inPage(page, OBSERVE_JS, { maxElements: MAX_ELEMENTS });
      if (opts.mask.length) blankMasked(obs.elements, await inPage(page, MASKED_JS, opts.mask));
      blankRemembered(obs.elements, secret);
      return obs;
    };

    const needsDwellMedia = (obsP, evP) => {
      if ((obsP.media || []).some(m => m.tag === 'video' && m.playing)) return true;
      if (evP.appeared.length) {
        const ids = new Set(evP.appeared.map(x => x.id));
        if ((obsP.elements || []).some(e => ids.has(e.id) && (e.tag === 'img' || e.tag === 'video'))) return true;
      }
      return false;
    };
    const appearedHasText = (obsP, evP) => {
      if (!evP.appeared.length) return false;
      const ids = new Set(evP.appeared.map(x => x.id));
      return (obsP.elements || []).some(e => ids.has(e.id) && !!(e.text || '').trim());
    };
    const canvasHadPixelChange = (obsP, pxP) => {
      const regions = (pxP && pxP.regions) || [];
      if (!regions.length) return false;
      return (obsP.media || []).some(m => m.tag === 'canvas' && regions.some(r => overlap(m.box, r.box) > 0.05 || overlap(r.box, m.box) > 0.25));
    };

    const shootWebp = async (prevObs, prevSlot, prevScroll, obsOverride = null, dropSlots = []) => {
      const before = await secretBoxes(page);
      const png = await page.screenshot({ type: 'png', scale: 'css', mask: masks, maskColor: MASK_COLOR, timeout: 120000 });
      const boxes = [...before, ...await secretBoxes(page)];
      const obs = obsOverride || await readObs();
      const ev = elementEvents(prevObs, obs, vp.css_h);
      const dyCss = prevScroll != null ? (obs.scroll_y - prevScroll) : 0;
      const proc = await processFrameWebp(browser, png, boxes, prevSlot, dyCss, WEBP_Q, dropSlots);
      for (const r of (proc.px && proc.px.regions) || []) r.sources = regionSources(r, obs, ev, prevObs);
      return { ...proc, obs, ev };
    };

    const staleSlots = [];
    let prevStopMediaIds = new Set();
    let liveCraftSignals = null;
    const captureStop = async (offsetPx, kind, remainingBase) => {
      const isHero = offsetPx <= 0.5 && kind === 'base';
      const isScrub = kind === 'scrub';
      await inPage(page, 'ms => window.__hsPlay.waitMedia(ms, {fast: true})', Math.min(MEDIA_WAIT_S * 1000, isScrub ? DYNAMIC_DWELL_MEDIA_WAIT_MS : DYNAMIC_BASE_MEDIA_WAIT_MS));
      const shot0 = await shootWebp(prevGlobalObs, prevGlobalSlot, prevGlobalScroll, null, staleSlots.splice(0));
      const dom0 = isScrub ? null : await inPage(page, DOM_JS, isHero ? { maxBoxes: 4000, liveCraft: true, usePlayMotion: true } : { maxBoxes: 4000 });
      if (isHero && dom0 && dom0.live_craft_signals) {
        liveCraftSignals = await verifyLiveCraftFromGrey(dom0.live_craft_signals, shot0.slotId, dom0);
      }
      const actualOff = shot0.obs.scroll_y;
      reading.frame({ t: Math.round(tMs / 1000 * 1e4) / 1e4, scroll_y: actualOff, elements: shot0.obs.elements, events: shot0.ev, dom: dom0 });
      keptCount++;
      const srec = {
        offset_px: actualOff, kind,
        kfs: [{ dwell_t_s: 0.0, offset_px: actualOff, webp: shot0.webp, w: shot0.w, h: shot0.h, obs: shot0.obs }],
        probes: [{ dwell_t_s: 0.0, obs: shot0.obs, ev: shot0.ev, px: shot0.px }],
      };
      const pxMoveArrival = shot0.px;
      let lastKeptObs = shot0.obs, lastKeptSlot = shot0.slotId, lastKeptScroll = actualOff;
      let prevProbeObs = shot0.obs;
      if (prevGlobalSlot != null && prevGlobalSlot !== shot0.slotId) staleSlots.push(prevGlobalSlot);
      prevGlobalObs = shot0.obs; prevGlobalSlot = shot0.slotId; prevGlobalScroll = actualOff;
      const seenPrevMedia = prevStopMediaIds;
      prevStopMediaIds = new Set((shot0.obs.media || []).map(m => m.id));
      if (isScrub) {
        stopRecords.push(srec);
        return { srec, obsBase: shot0.obs, pxMoveArrival, endObs: lastKeptObs };
      }

      let heroDelayedCheck = false, canvasActiveAtStop = false;
      const dwellTail = DYNAMIC_DWELL_TIMES_S.filter(d => d > 0);
      for (let j = 0; j < dwellTail.length; j++) {
        if (Date.now() - t0 > SURVEY_MAX_WALL_S * 1000) { truncated = true; break; }
        const extraBudget = maxTotalKf - keptCount - remainingBase;
        if (extraBudget <= 0) break;
        if (j === 0 && !isHero && dynamicStopsUsed >= DYNAMIC_MAX_DYNAMIC_STOPS) break;
        const dwellT = dwellTail[j];
        const prevDt = j === 0 ? 0.0 : dwellTail[j - 1];
        await stepClock(tMs + (dwellT - prevDt) * 1000, actualOff, actualOff);
        const obsP = await readObs();
        const evP = elementEvents(lastKeptObs, obsP, vp.css_h);
        const { needsShot, hasFiniteClock } = hasProbeActivity(prevProbeObs, obsP, evP, {
          isHero, isFirstProbe: j === 0, prevStopMediaIds: seenPrevMedia, canvasActiveAtStop, vw: vp.css_w, vh: vp.css_h,
        });
        prevProbeObs = obsP;

        if (j === 0) {
          if (!needsShot && !isHero) break;
          if (needsDwellMedia(obsP, evP)) {
            await inPage(page, 'ms => window.__hsPlay.waitMedia(ms, {fast: true})', Math.min(MEDIA_WAIT_S * 1000, DYNAMIC_DWELL_MEDIA_WAIT_MS));
          }
          const shotP = await shootWebp(lastKeptObs, lastKeptSlot, lastKeptScroll, obsP, staleSlots.splice(0));
          srec.probes.push({ dwell_t_s: dwellT, obs: shotP.obs, ev: shotP.ev, px: shotP.px });
          if (canvasHadPixelChange(shotP.obs, shotP.px)) canvasActiveAtStop = true;
          const pxShare = (shotP.px && shotP.px.changed_share) || 0;
          const dup = isDuplicateDwell(lastKeptObs, shotP.obs, shotP.px, shotP.ev);
          const stopIsDynamic = !dup || hasFiniteClock || pxShare >= DYNAMIC_STATIC_CHANGED_SHARE;
          if (!stopIsDynamic) {
            staleSlots.push(shotP.slotId);
            if (isHero) { heroDelayedCheck = true; continue; }
            break;
          }
          if (dynamicStopsUsed >= DYNAMIC_MAX_DYNAMIC_STOPS && !isHero) { staleSlots.push(shotP.slotId); break; }
          dynamicStopsUsed++;
          if (!dup) {
            const domP = appearedHasText(shotP.obs, shotP.ev) ? await inPage(page, DOM_JS, { maxBoxes: 4000 }) : null;
            reading.frame({ t: Math.round(tMs / 1000 * 1e4) / 1e4, scroll_y: shotP.obs.scroll_y, elements: shotP.obs.elements, events: shotP.ev, dom: domP });
            keptCount++;
            srec.kfs.push({ dwell_t_s: dwellT, offset_px: shotP.obs.scroll_y, webp: shotP.webp, w: shotP.w, h: shotP.h, obs: shotP.obs });
            staleSlots.push(lastKeptSlot);
            lastKeptObs = shotP.obs; lastKeptSlot = shotP.slotId; lastKeptScroll = shotP.obs.scroll_y;
            prevGlobalObs = shotP.obs; prevGlobalSlot = shotP.slotId; prevGlobalScroll = shotP.obs.scroll_y;
          } else {
            staleSlots.push(shotP.slotId);
          }
        } else {
          if (!needsShot) {
            if (heroDelayedCheck) break;
            continue;
          }
          if (needsDwellMedia(obsP, evP)) {
            await inPage(page, 'ms => window.__hsPlay.waitMedia(ms, {fast: true})', Math.min(MEDIA_WAIT_S * 1000, DYNAMIC_DWELL_MEDIA_WAIT_MS));
          }
          const shotP = await shootWebp(lastKeptObs, lastKeptSlot, lastKeptScroll, obsP, staleSlots.splice(0));
          srec.probes.push({ dwell_t_s: dwellT, obs: shotP.obs, ev: shotP.ev, px: shotP.px });
          if (canvasHadPixelChange(shotP.obs, shotP.px)) canvasActiveAtStop = true;
          const pxShare = (shotP.px && shotP.px.changed_share) || 0;
          const dup = isDuplicateDwell(lastKeptObs, shotP.obs, shotP.px, shotP.ev);
          if (heroDelayedCheck) {
            if (dup && !hasFiniteClock && pxShare < DYNAMIC_STATIC_CHANGED_SHARE) { staleSlots.push(shotP.slotId); break; }
            heroDelayedCheck = false;
            dynamicStopsUsed++;
          }
          if (!dup) {
            const domP = appearedHasText(shotP.obs, shotP.ev) ? await inPage(page, DOM_JS, { maxBoxes: 4000 }) : null;
            reading.frame({ t: Math.round(tMs / 1000 * 1e4) / 1e4, scroll_y: shotP.obs.scroll_y, elements: shotP.obs.elements, events: shotP.ev, dom: domP });
            keptCount++;
            srec.kfs.push({ dwell_t_s: dwellT, offset_px: shotP.obs.scroll_y, webp: shotP.webp, w: shotP.w, h: shotP.h, obs: shotP.obs });
            staleSlots.push(lastKeptSlot);
            lastKeptObs = shotP.obs; lastKeptSlot = shotP.slotId; lastKeptScroll = shotP.obs.scroll_y;
            prevGlobalObs = shotP.obs; prevGlobalSlot = shotP.slotId; prevGlobalScroll = shotP.obs.scroll_y;
          } else {
            staleSlots.push(shotP.slotId);
          }
        }
      }
      stopRecords.push(srec);
      return { srec, obsBase: shot0.obs, pxMoveArrival, endObs: lastKeptObs };
    };

    let prevBaseEndObs = null, prevBaseY = null;
    for (let idx = 0; idx < baseOffs.length; idx++) {
      if (Date.now() - t0 > SURVEY_MAX_WALL_S * 1000) { truncated = true; break; }
      if (keptCount >= maxTotalKf) { truncated = true; break; }
      const yOff = baseOffs[idx];
      const remainingBase = baseOffs.length - idx - 1;
      if (idx > 0) await stepClock(tMs + MOVE_S * 1000, curY, yOff);
      const { srec, obsBase, pxMoveArrival, endObs } = await captureStop(yOff, 'base', remainingBase);
      const curBaseY = srec.offset_px;
      if (log) log(`${vpName}: stop ${stopRecords.length} (y=${Math.round(curBaseY)}, kfs=${keptCount})`);
      if (prevBaseEndObs && prevBaseY != null) {
        const scrubBudget = maxTotalKf - keptCount - remainingBase;
        if (scrubStopsUsed < DYNAMIC_MAX_SCRUB_STOPS && scrubBudget > 0 && Math.abs(curBaseY - prevBaseY) >= 40 && Date.now() - t0 <= SURVEY_MAX_WALL_S * 1000) {
          const reason = detectScrollScrub(prevBaseEndObs, obsBase, pxMoveArrival, vp.css_w, vp.css_h);
          if (reason) {
            const yMid = Math.round(((prevBaseY + curBaseY) / 2) * 100) / 100;
            await stepClock(tMs + (MOVE_S * 0.5) * 1000, curY, yMid);
            await captureStop(yMid, 'scrub', remainingBase);
            scrubStopsUsed++;
          }
        }
      }
      prevBaseEndObs = endObs;
      prevBaseY = curBaseY;
    }
    if (!stopRecords.length) fail(`${vpName}: the walk reached no stop`);
    let selectors;
    if (opts.selectors.length) {
      const found = await inPage(page, SELECTORS_ALL_JS, opts.selectors);
      selectors = {};
      for (const s of opts.selectors) {
        const v = found[s];
        selectors[s] = v === null || v === undefined ? null : v.slice(0, MAX_MATCHES).map(m => ({ box_page: m.box_page, fixed: m.fixed, tag: String(m.tag).slice(0, 32) }));
      }
    }
    let pageH = Math.max(0, start.scroll_max || 0) + screenH;
    if (pageH > MAX_PAGE_H) { pageH = MAX_PAGE_H; truncated = true; }
    const elements = reading.elements().slice(0, MAX_ELEMENTS_OUT);
    const dyn = buildDynamicPayload(stopRecords, elements, vp.css_w, vp.css_h, vpName);
    return {
      mode: 'dynamic', name: vpName, screen_w: vp.css_w, screen_h: screenH, viewport_h: vp.css_h, page_h: pageH,
      stops: dyn.stops, keyframes: dyn.keyframes, kfBuffers: dyn.kfBuffers, dynamic_onsets: dyn.dynamic_onsets,
      elements, boxes: reading.boxes.slice(0, MAX_TEXT_BOXES), selectors, truncated,
      ...(liveCraftSignals ? { live_craft_signals: liveCraftSignals } : {}),
    };
  } finally {
    await clearGreyCache();
    await ctx.close();
  }
}

// ------------------------------------------------------------------------------------------------- the bundle (zip)
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; }
  return t;
})();
function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
// A plain zip (no zip64, no encryption, no extra fields): entries stored, or deflated when given `deflate`.
export function zipBuild(entries) {
  const locals = [], centrals = [];
  let offset = 0;
  const dosTime = 0, dosDate = (2026 - 1980) << 9 | 1 << 5 | 1;   // a fixed date: the same page gives the same bytes
  for (const { name, data, deflate } of entries) {
    const nameBuf = Buffer.from(name, 'utf8');
    const body = deflate ? zlib.deflateRawSync(data, { level: 9 }) : data;
    const crc = crc32(data);
    const h = Buffer.alloc(30);
    h.writeUInt32LE(0x04034b50, 0); h.writeUInt16LE(20, 4); h.writeUInt16LE(0x0800, 6); h.writeUInt16LE(deflate ? 8 : 0, 8);
    h.writeUInt16LE(dosTime, 10); h.writeUInt16LE(dosDate, 12); h.writeUInt32LE(crc, 14); h.writeUInt32LE(body.length, 18);
    h.writeUInt32LE(data.length, 22); h.writeUInt16LE(nameBuf.length, 26); h.writeUInt16LE(0, 28);
    locals.push(h, nameBuf, body);
    const c = Buffer.alloc(46);
    c.writeUInt32LE(0x02014b50, 0); c.writeUInt16LE(20, 4); c.writeUInt16LE(20, 6); c.writeUInt16LE(0x0800, 8);
    c.writeUInt16LE(deflate ? 8 : 0, 10); c.writeUInt16LE(dosTime, 12); c.writeUInt16LE(dosDate, 14); c.writeUInt32LE(crc, 16);
    c.writeUInt32LE(body.length, 20); c.writeUInt32LE(data.length, 24); c.writeUInt16LE(nameBuf.length, 28);
    c.writeUInt32LE(0, 30); c.writeUInt32LE(0, 34); c.writeUInt32LE(0, 38); c.writeUInt32LE(offset, 42);
    centrals.push(c, nameBuf);
    offset += 30 + nameBuf.length + body.length;
  }
  const cd = Buffer.concat(centrals);
  const e = Buffer.alloc(22);
  e.writeUInt32LE(0x06054b50, 0); e.writeUInt16LE(entries.length, 8); e.writeUInt16LE(entries.length, 10);
  e.writeUInt32LE(cd.length, 12); e.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, e]);
}

export function manifestOf(label, surveys, pagePath = null, mode = 'static') {
  const isDynamic = mode === 'dynamic' || surveys.some(s => s.mode === 'dynamic');
  const viewports = {};
  for (const s of surveys) {
    if (isDynamic) {
      const vp = {
        screen_w: s.screen_w, screen_h: s.screen_h, viewport_h: s.viewport_h, page_h: s.page_h,
        stops: s.stops, keyframes: s.keyframes, dynamic_onsets: s.dynamic_onsets,
        elements: s.elements, dom_text_boxes: s.boxes, truncated: !!s.truncated,
      };
      if (s.selectors) vp.selectors = s.selectors;
      if (s.live_craft_signals) vp.live_craft_signals = s.live_craft_signals;
      viewports[s.name] = vp;
    } else {
      const vp = {
        screen_w: s.screen_w, screen_h: s.screen_h, page_h: s.page_h,
        rests: s.rests.map((r, k) => ({ offset_px: r.offset_px, frame: `frames/${s.name}/rest-${String(k).padStart(4, '0')}.jpg` })),
        elements: s.elements, dom_text_boxes: s.boxes, onsets: s.onsets, truncated: !!s.truncated,
      };
      if (s.viewport_h !== s.screen_h) vp.viewport_h = s.viewport_h;   // an app's inner scroller: frames are the viewport
      if (s.selectors) vp.selectors = s.selectors;
      viewports[s.name] = vp;
    }
  }
  const m = { format: isDynamic ? FORMAT_V2 : FORMAT, page_label: label };
  if (pagePath) m.page_path = pagePath;
  return { ...m, captured_at: new Date().toISOString().replace(/\.\d+Z$/, 'Z'), tool: isDynamic ? TOOL_V2 : TOOL, viewports };
}

const MAX_MANIFEST = 2 * 2 ** 20;
function bundle(manifest, surveys, frames) {
  const data = Buffer.from(JSON.stringify(manifest));
  if (data.length > MAX_MANIFEST) fail(`the page's manifest is ${(data.length / 2 ** 20).toFixed(1)} MB: over the 2 MB a bundle takes (a page with that much text). Capture one viewport at a time (--desktop, then --mobile).`);
  const entries = [{ name: 'manifest.json', data, deflate: true }];
  if (manifest.format === FORMAT_V2) {
    for (const s of surveys) s.keyframes.forEach((kf, k) => entries.push({ name: kf.frame, data: frames(s, k) }));
  } else {
    for (const s of surveys) s.rests.forEach((r, k) => entries.push({ name: manifest.viewports[s.name].rests[k].frame, data: frames(s, k) }));
  }
  return zipBuild(entries);
}

// A rest frame with the given top-viewport boxes [x0, y0, x1, y1] painted MASK_COLOR (outward to whole pixels), as a
// JPEG at JPEG_Q, by the browser's own canvas and encoder (no image library in the helper).
async function paintOver(browser, img, type, boxes) {
  if (!reencode.page) reencode.page = await (await browser.newContext()).newPage();
  const b64 = await reencode.page.evaluate(async ({ src, boxes, color, q }) => {
    const im = new Image(); im.src = src; await im.decode();
    const c = document.createElement('canvas'); c.width = im.naturalWidth; c.height = im.naturalHeight;
    const x = c.getContext('2d');
    x.drawImage(im, 0, 0);
    x.fillStyle = color;
    for (const [x0, y0, x1, y1] of boxes) {
      const l = Math.floor(x0), t = Math.floor(y0);
      x.fillRect(l, t, Math.ceil(x1) - l, Math.ceil(y1) - t);
    }
    return c.toDataURL('image/jpeg', q / 100).split(',')[1];
  }, { src: `data:image/${type};base64,` + img.toString('base64'), boxes, color: MASK_COLOR, q: JPEG_Q });
  return Buffer.from(b64, 'base64');
}

async function reencode(browser, jpg, q) {     // a frame at a lower JPEG quality, by the browser's own encoder
  if (!reencode.page) reencode.page = await (await browser.newContext()).newPage();
  const b64 = await reencode.page.evaluate(async ({ src, q }) => {
    const im = new Image(); im.src = src; await im.decode();
    const c = document.createElement('canvas'); c.width = im.naturalWidth; c.height = im.naturalHeight;
    c.getContext('2d').drawImage(im, 0, 0);
    return c.toDataURL('image/jpeg', q / 100).split(',')[1];
  }, { src: 'data:image/jpeg;base64,' + jpg.toString('base64'), q });
  return Buffer.from(b64, 'base64');
}

async function put(link, zip) {
  let res;
  try { res = await fetch(link, { method: 'PUT', headers: { 'content-type': 'application/zip' }, body: zip }); } catch (e) {
    fail(`the upload did not go through: ${String(e.message).split('\n')[0]}`);
  }
  const body = (await res.text()).slice(0, 300);
  if (!res.ok) fail(`the upload was refused (HTTP ${res.status}): ${body}. A link takes one file once, within 15 minutes: ask open_upload for a new one.`);
  const m = /upl_[0-9]{24}|upu_l[0-9]{23}/.exec(link);
  return { ok: true, status: res.status, upload_id: m ? m[0] : null };
}

export async function main(argv) {
  const o = parseArgs(argv);
  JSON_OUT = !!o.json;
  const opts = options(o);
  const { chromium } = resolvePlaywright();
  const log = JSON_OUT ? null : m => process.stderr.write(m + '\n');
  const { browser, sandbox_fallback } = await launchChromium(chromium, {
    log,
    allowNoSandbox: opts.allowNoSandbox,
    env: process.env,
  });
  let scratchDir = null;
  let succeeded = false;
  try {
    const uaCtx = await browser.newContext();
    const defaultUA = await (await uaCtx.newPage()).evaluate('navigator.userAgent');
    await uaCtx.close();
    const surveys = [];
    const isDynamic = opts.mode === 'dynamic';
    for (const v of opts.vps) {
      surveys.push(isDynamic
        ? await surveyViewportDynamic(browser, defaultUA, opts, v, log)
        : await surveyViewport(browser, defaultUA, opts, v, log));
    }
    const manifest = manifestOf(opts.label, surveys, opts.pagePath, opts.mode);
    let zip = isDynamic
      ? bundle(manifest, surveys, (s, k) => s.kfBuffers[k])
      : bundle(manifest, surveys, (s, k) => s.rests[k].jpg);
    const qSteps = isDynamic ? WEBP_STEPS : JPEG_STEPS;
    for (const q of qSteps) {
      if (zip.length <= MAX_BYTES) break;
      if (isDynamic) {
        for (const s of surveys) {
          for (let k = 0; k < s.kfBuffers.length; k++) s.kfBuffers[k] = await reencodeWebp(browser, s.kfBuffers[k], q);
        }
        zip = bundle(manifest, surveys, (s, k) => s.kfBuffers[k]);
      } else {
        for (const s of surveys) for (const r of s.rests) r.jpg = await reencode(browser, r.jpg, q);
        zip = bundle(manifest, surveys, (s, k) => s.rests[k].jpg);
      }
    }
    if (zip.length > MAX_BYTES) fail(`the bundle is ${(zip.length / 2 ** 20).toFixed(1)} MB even at ${isDynamic ? 'WebP' : 'JPEG'} quality ${qSteps[qSteps.length - 1]}: over the ${(MAX_BYTES / 2 ** 20).toFixed(1)} MB an upload takes. Capture one viewport at a time (--desktop, then --mobile).`);
    let outPath;
    if (opts.out) {
      outPath = path.resolve(opts.out);
      fs.mkdirSync(path.dirname(outPath), { recursive: true });
    } else {
      scratchDir = createScratchDir();
      outPath = path.join(scratchDir, 'heatshot-survey.zip');
    }
    fs.writeFileSync(outPath, zip);
    const uploaded = opts.put ? await put(opts.put, zip) : null;
    let cleanedUp = false;
    if (uploaded && uploaded.ok && !opts.keepZip) {
      if (scratchDir) {
        fs.rmSync(scratchDir, { recursive: true, force: true });
        scratchDir = null;
        cleanedUp = true;
      } else if (opts.cleanup || isInsideHeatshotTemp(outPath)) {
        fs.rmSync(outPath, { force: true });
        cleanedUp = true;
      }
    }
    succeeded = true;
    const fmt = isDynamic ? FORMAT_V2 : FORMAT;
    const summary = {};
    for (const s of surveys) {
      summary[s.name] = isDynamic
        ? { stops: s.stops.length, keyframes: s.keyframes.length, dynamic_onsets: s.dynamic_onsets.length,
          page_h: s.page_h, elements: s.elements.length, dom_text_boxes: s.boxes.length, truncated: !!s.truncated }
        : { rests: s.rests.length, page_h: s.page_h, elements: s.elements.length,
          dom_text_boxes: s.boxes.length, truncated: !!s.truncated };
    }
    const res = { ok: true, format: fmt, out: outPath, bytes: zip.length, viewports: summary, uploaded,
      cleaned_up: cleanedUp, sandbox_fallback };
    if (JSON_OUT) console.log(JSON.stringify(res));
    else {
      console.log(`bundle: ${cleanedUp ? '(cleaned up after upload)' : res.out} (${(zip.length / 2 ** 20).toFixed(2)} MB, ${fmt})`);
      for (const [k, v] of Object.entries(summary)) {
        if (isDynamic) console.log(`  ${k}: ${v.stops} stops, ${v.keyframes} keyframes, ${v.dynamic_onsets} onsets, page ${Math.round(v.page_h)} px, ${v.elements} elements, ${v.dom_text_boxes} text boxes${v.truncated ? ', truncated' : ''}`);
        else console.log(`  ${k}: ${v.rests} rests, page ${Math.round(v.page_h)} px, ${v.elements} elements, ${v.dom_text_boxes} text boxes${v.truncated ? ', truncated' : ''}`);
      }
      if (uploaded) console.log(`uploaded: ${uploaded.upload_id || 'sent'} (pass it to simulate_visit as local_survey_upload_id)`);
    }
  } finally {
    reencode.page = null;
    if (!succeeded && scratchDir) {
      try { fs.rmSync(scratchDir, { recursive: true, force: true }); } catch {}
    }
    await browser.close();
  }
}

// ---- BEGIN EMBEDDED (written by the repository's embed step from the walk's own in-page code: its virtual clock, its
// ---- player and its DOM reader, comments removed, nothing else changed. Never edit by hand.)
const PLAY_CLOCK_JS = "(() => {\n  if (window.__hsClock) return;\n  const EPOCH = __EPOCH__;\n  const LOAD_FLUSH_MS = 20, FRAME_MS = 1000 / 60, READ_EPS_MS = 0.001, MAX_FIRES = 200000;\n  const R = {\n    setTimeout: window.setTimeout.bind(window), clearTimeout: window.clearTimeout.bind(window),\n    setInterval: window.setInterval.bind(window), clearInterval: window.clearInterval.bind(window),\n    raf: window.requestAnimationFrame.bind(window), caf: window.cancelAnimationFrame.bind(window),\n    perfNow: performance.now.bind(performance), Date: window.Date,\n    animPause: Animation.prototype.pause, animPlay: Animation.prototype.play,\n    mediaPlay: HTMLMediaElement.prototype.play, mediaPause: HTMLMediaElement.prototype.pause,\n  };\n  Object.defineProperty(window, \"__hsReal\", {value: R, enumerable: false, configurable: false, writable: false});\n  let canvasState = null;\n  if (!window.__hsCanvasCtx) {\n    const canvasCtx = new WeakMap();\n    canvasState = {webglCount: 0, rafAfterWebgl: 0};\n    const origGetContext = HTMLCanvasElement.prototype.getContext;\n    if (typeof origGetContext === \"function\") {\n      HTMLCanvasElement.prototype.getContext = {getContext(type) {\n        const ctx = origGetContext.apply(this, arguments);\n        if (ctx && typeof type === \"string\") {\n          const k = type.toLowerCase();\n          const kind = k === \"webgl2\" ? \"webgl2\"\n            : (k === \"webgl\" || k === \"experimental-webgl\") ? \"webgl\"\n            : k === \"webgpu\" ? \"webgpu\" : null;\n          if (kind) {\n            if (!canvasCtx.has(this)) canvasState.webglCount++;\n            canvasCtx.set(this, kind);\n          }\n        }\n        return ctx;\n      }}.getContext;\n    }\n    Object.defineProperty(window, \"__hsCanvasCtx\", {value: canvasCtx, enumerable: false, configurable: false, writable: false});\n    Object.defineProperty(window, \"__hsCanvasState\", {value: canvasState, enumerable: false, configurable: false, writable: false});\n  } else {\n    try { canvasState = window.__hsCanvasState; } catch (e) { canvasState = null; }\n  }\n  const pageErrors = [];\n  const keep = (kind, msg) => { if (pageErrors.length < 20) pageErrors.push({kind, at: now, msg: String(msg).slice(0, 300)}); };\n  window.addEventListener(\"error\", e => keep(\"error\", (e.error && e.error.stack) || e.message), true);\n  window.addEventListener(\"unhandledrejection\", e => keep(\"rejection\", (e.reason && e.reason.stack) || e.reason));\n  let mode = \"load\", now = 0, drift = 0, seq = 1000, fires = 0, errors = 0, frameNo = 1;\n  const timers = new Map();\n  const realIds = new Map();\n  let rafs = new Map();\n  const read = () => { drift += READ_EPS_MS; return now + drift; };\n  const call = (fn, args) => {\n    try {\n      if (typeof fn === \"function\") fn.apply(window, args || []);\n      else if (typeof fn === \"string\") (0, eval)(fn);\n    } catch (e) { errors++; setTimeoutReal0(() => { throw e; }); }\n  };\n  const setTimeoutReal0 = fn => R.setTimeout(fn, 0);\n  function addTimer(fn, delay, args, every) {\n    const id = ++seq;\n    delay = Math.max(0, Number(delay) || 0);\n    if (mode === \"load\" && every == null && delay <= LOAD_FLUSH_MS) {\n      realIds.set(id, R.setTimeout(() => { realIds.delete(id); call(fn, args); }, delay));\n      return id;\n    }\n    timers.set(id, {due: now + delay, fn, args, every: every == null ? null : Math.max(1, delay)});\n    return id;\n  }\n  function clearTimer(id) {\n    if (realIds.has(id)) { R.clearTimeout(realIds.get(id)); realIds.delete(id); }\n    timers.delete(id);\n  }\n  window.setTimeout = function (fn, delay, ...args) { return addTimer(fn, delay, args, null); };\n  window.setInterval = function (fn, delay, ...args) { return addTimer(fn, delay, args, delay); };\n  window.clearTimeout = window.clearInterval = function (id) { clearTimer(id); };\n  window.requestAnimationFrame = function (cb) {\n    if (canvasState && canvasState.webglCount > 0 && canvasState.rafAfterWebgl < 1000) canvasState.rafAfterWebgl++;\n    const id = ++seq; rafs.set(id, cb); return id;\n  };\n  window.cancelAnimationFrame = function (id) { rafs.delete(id); };\n  if (window.requestIdleCallback) {\n    window.requestIdleCallback = function (cb, opts) {\n      return addTimer(() => cb({didTimeout: false, timeRemaining: () => 10}), Math.min(LOAD_FLUSH_MS, 1), [], null);\n    };\n    window.cancelIdleCallback = function (id) { clearTimer(id); };\n  }\n  performance.now = function () { return read(); };\n  const wall = () => Math.floor(EPOCH + read());\n  function FakeDate(...a) {\n    if (!new.target) return new R.Date(wall()).toString();\n    return a.length ? new R.Date(...a) : new R.Date(wall());\n  }\n  FakeDate.prototype = R.Date.prototype;\n  FakeDate.now = () => wall();\n  FakeDate.parse = R.Date.parse;\n  FakeDate.UTC = R.Date.UTC;\n  Object.defineProperty(FakeDate.prototype, \"constructor\", {value: FakeDate, configurable: true, writable: true});\n  window.Date = FakeDate;\n  Animation.prototype.pause = function () { this.__hsPagePaused = true; return R.animPause.call(this); };\n  Animation.prototype.play = function () { this.__hsPagePaused = false; this.__hsPagePlayed = true; return R.animPlay.call(this); };\n  HTMLMediaElement.prototype.play = function () {\n    this.__hsWants = true; this.__hsWantsAt = now;\n    return this.__hsHeld ? Promise.resolve() : R.mediaPlay.call(this);\n  };\n  HTMLMediaElement.prototype.pause = function () { this.__hsWants = false; return R.mediaPause.call(this); };\n  function fireFrame() {\n    const due = rafs;\n    rafs = new Map();\n    for (const cb of due.values()) { fires++; call(cb, [now]); }\n  }\n  Object.defineProperty(window, \"__hsClock\", {value: {\n    get now() { return now; },\n    get mode() { return mode; },\n    stats: () => ({now, timers: timers.size, rafs: rafs.size, fires, errors}),\n    errors: () => pageErrors.slice(),\n    start() { mode = \"visit\"; drift = 0; frameNo = 1; fireFrame(); },\n    tickTo(target) {\n      const EPS = 1e-6;\n      let n = 0;\n      while (n < MAX_FIRES) {\n        let best = null;\n        for (const [id, t] of timers) if (t.due <= target + EPS && (!best || t.due < best[1].due || (t.due === best[1].due && id < best[0]))) best = [id, t];\n        const nextFrame = frameNo * FRAME_MS;\n        if (nextFrame <= target + EPS && (!best || nextFrame <= best[1].due)) {\n          now = Math.max(now, nextFrame); drift = 0; frameNo++; fireFrame(); n++;\n          continue;\n        }\n        if (!best) break;\n        const [id, t] = best;\n        now = Math.max(now, t.due); drift = 0;\n        if (t.every != null) t.due = now + t.every; else timers.delete(id);\n        fires++; n++;\n        call(t.fn, t.args);\n      }\n      now = Math.max(now, target); drift = 0;\n      return n;\n    },\n  }, enumerable: false, configurable: false, writable: false});\n})();\n";
const PLAY_JS = "() => {\n  if (window.__hsPlay) return true;\n  const C = window.__hsClock, R = window.__hsReal;\n  if (!C || !R) { window.__hsPlay = {error: \"no clock\"}; return false; }\n  const MEDIA = new Set([\"img\", \"svg\", \"video\", \"canvas\", \"iframe\", \"object\", \"embed\"]);\n  const CONTROL = new Set([\"a\", \"button\", \"input\", \"select\", \"textarea\", \"summary\", \"label\"]);\n  const SECRET_INPUTS = 'input[type=\"password\" i], input[autocomplete~=\"current-password\" i], input[autocomplete~=\"new-password\" i], input[autocomplete~=\"one-time-code\" i], input[autocomplete~=\"cc-number\" i], input[autocomplete~=\"cc-csc\" i], input[autocomplete~=\"cc-exp\" i], input[autocomplete~=\"cc-exp-month\" i], input[autocomplete~=\"cc-exp-year\" i]';\n  function secretInput(el, seen) {\n    if (!el) return false;\n    let hit = !!(el.closest && el.closest(SECRET_INPUTS));\n    if (!hit && el.localName === \"input\") {\n      const cs = getComputedStyle(el);\n      hit = (cs.getPropertyValue(\"-webkit-text-security\") || cs.webkitTextSecurity || \"none\") !== \"none\";\n    }\n    if (hit && seen) seen.add(el);\n    return hit || !!(seen && seen.has(el));\n  }\n  const secretSeen = new WeakSet();\n  const SKIP = new Set([\"script\", \"style\", \"noscript\", \"template\", \"meta\", \"link\", \"head\", \"title\", \"br\", \"wbr\",\n                        \"source\", \"track\", \"option\", \"datalist\", \"param\", \"base\", \"col\", \"colgroup\"]);\n  const realFrame = () => new Promise(res => R.raf(() => R.setTimeout(res, 0)));\n  const sleep = ms => new Promise(res => R.setTimeout(res, ms));\n  const ids = new WeakMap();\n  let nextId = 1;\n  const idOf = el => { let i = ids.get(el); if (!i) { i = nextId++; ids.set(el, i); } return i; };\n  const animIds = new WeakMap();\n  let nextAnim = 1;\n  const animIdOf = a => { let i = animIds.get(a); if (!i) { i = nextAnim++; animIds.set(a, i); } return i; };\n  let tl = [[0, 0]], tlUnit = \"px\", tickMs = 50, scroller = null, started = false, scrollErr = 0, lastFrame = 0, lastRealMs = 0;\n  const FRAME_EVERY_MS = 200;\n  const ctl = new WeakMap();\n  const med = new WeakMap();\n  let seeking = new Set();\n  const presenting = new Set();\n  const waited = new WeakMap();\n  const decodedImgs = new WeakSet();\n  const nudgedVideos = new WeakSet();\n  let fontsReadyDone = false;\n  let rafMinGapMs = 0, rafTargetTo = 0, rafWrapped = false, rafSeq = 1;\n  const rafMap = new Map();\n  const origClockRaf = window.requestAnimationFrame;\n  const origClockCaf = window.cancelAnimationFrame;\n  function ensureRafGate() {\n    if (rafWrapped) return;\n    rafWrapped = true;\n    window.requestAnimationFrame = function (cb) {\n      if (rafMinGapMs <= 0 || typeof cb !== \"function\") return origClockRaf.call(window, cb);\n      const id = -(rafSeq++);\n      const due = Math.min(C.now + rafMinGapMs, rafTargetTo);\n      const wrapped = ts => {\n        if (!rafMap.has(id)) return;\n        if (rafMinGapMs > 0 && C.now + 1e-3 < due && C.now + 1e-3 < rafTargetTo) {\n          rafMap.set(id, origClockRaf.call(window, wrapped));\n          return;\n        }\n        rafMap.delete(id);\n        cb(ts);\n      };\n      rafMap.set(id, origClockRaf.call(window, wrapped));\n      return id;\n    };\n    window.cancelAnimationFrame = function (id) {\n      if (rafMap.has(id)) { origClockCaf.call(window, rafMap.get(id)); rafMap.delete(id); return; }\n      return origClockCaf.call(window, id);\n    };\n  }\n  const mut = {added: 0, removed: 0, attributes: 0, text: 0, els: new Set()};\n  function videoHasPoster(v) {\n    return !!((v.getAttribute(\"poster\") || \"\").trim());\n  }\n  function videoSrc(v) {\n    let raw = v.currentSrc || v.getAttribute(\"src\") || \"\";\n    if (!raw) {\n      const s = v.querySelector(\"source[src]\");\n      if (s) raw = s.getAttribute(\"src\") || \"\";\n    }\n    raw = String(raw || \"\").trim();\n    if (!raw) return \"\";\n    if (raw.indexOf(\"data:\") === 0) return raw.slice(0, 64);\n    try { return new URL(raw, document.baseURI).href.slice(0, 2000); } catch (e) { return raw.slice(0, 2000); }\n  }\n  function videoVisible(v, vw, vh) {\n    const r = v.getBoundingClientRect();\n    if (r.width <= 0 || r.height <= 0 || r.bottom <= 0 || r.right <= 0 || r.top >= vh || r.left >= vw) return false;\n    const cs = getComputedStyle(v);\n    return cs.visibility !== \"hidden\" && cs.display !== \"none\" && parseFloat(cs.opacity) >= 0.02;\n  }\n  function yAt(t) { const v = rawAt(t); return tlUnit === \"page\" ? v * scrollMax() : v; }\n  function rawAt(t) {\n    if (t <= tl[0][0]) return tl[0][1];\n    for (let k = 1; k < tl.length; k++) {\n      if (t <= tl[k][0]) {\n        const [t0, y0] = tl[k - 1], [t1, y1] = tl[k];\n        return t1 > t0 ? y0 + (y1 - y0) * (t - t0) / (t1 - t0) : y1;\n      }\n    }\n    return tl[tl.length - 1][1];\n  }\n  function findScroller() {\n    const se = document.scrollingElement || document.documentElement;\n    const docRange = se.scrollHeight - se.clientHeight;\n    if (docRange >= 0.25 * innerHeight) return null;\n    let best = null, area = 0, range = 0;\n    const cands = document.body ? [document.body, ...document.querySelectorAll(\"body *\")] : [];\n    for (const el of cands) {\n      if (el.scrollHeight <= el.clientHeight + 50) continue;\n      const cs = getComputedStyle(el), oy = cs.overflowY;\n      if (oy !== \"auto\" && oy !== \"scroll\" && oy !== \"overlay\") continue;\n      if (cs.visibility !== \"visible\" || parseFloat(cs.opacity) < 0.05 || cs.pointerEvents === \"none\") continue;\n      const r = el.getBoundingClientRect();\n      const x0 = Math.max(r.left, 0), x1 = Math.min(r.right, innerWidth), y0 = Math.max(r.top, 0), y1 = Math.min(r.bottom, innerHeight);\n      const a = Math.max(0, x1 - x0) * Math.max(0, y1 - y0);\n      if (a < 0.5 * innerWidth * innerHeight) continue;\n      const hit = document.elementFromPoint((x0 + x1) / 2, (y0 + y1) / 2);\n      if (!hit || !(hit === el || el.contains(hit))) continue;\n      const rg = el.scrollHeight - el.clientHeight;\n      if (a > area + 1 || (Math.abs(a - area) <= 1 && rg > range)) { area = a; best = el; range = rg; }\n    }\n    return best && range > Math.max(docRange, 4) ? best : null;\n  }\n  function describe(el) {\n    if (!el) return null;\n    const cls = (el.className && typeof el.className === \"string\") ? \".\" + el.className.trim().split(/\\s+/).slice(0, 2).join(\".\") : \"\";\n    return el.tagName.toLowerCase() + (el.id ? \"#\" + el.id : \"\") + (cls === \".\" ? \"\" : cls);\n  }\n  const screenH = () => scroller ? scroller.clientHeight : innerHeight;\n  const scrollPos = () => scroller ? scroller.scrollTop : window.scrollY;\n  const scrollMax = () => scroller ? scroller.scrollHeight - scroller.clientHeight\n    : Math.max(document.documentElement.scrollHeight, document.body ? document.body.scrollHeight : 0) - innerHeight;\n  function scrollTo(y) {\n    y = Math.max(0, Math.min(Math.round(y * 100) / 100, scrollMax()));\n    if (Math.abs(scrollPos() - y) < 0.5) return false;\n    if (scroller) scroller.scrollTop = y; else window.scrollTo({top: y, left: 0, behavior: \"instant\"});\n    return true;\n  }\n  function sweep(atStart) {\n    const now = C.now;\n    for (const a of document.getAnimations()) {\n      let c = ctl.get(a);\n      if (a.timeline !== document.timeline) {\n        if (!c) ctl.set(a, {kind: a.timeline ? \"scroll\" : \"inactive\", born: now, props: propsOf(a)});\n        continue;\n      }\n      const css = cssPlayState(a);\n      if (!c) {\n        const held = a.playState === \"paused\" || a.__hsPagePaused || css === \"paused\";\n        c = {kind: held ? \"held\" : \"clock\", why: held ? (css === \"paused\" ? \"css\" : \"js\") : null, birth: now, base: 0,\n             born: now, props: propsOf(a)};\n        ctl.set(a, c);\n      }\n      if (c.kind === \"held\" && c.why === \"js\" && a.__hsPagePlayed && !a.__hsPagePaused) {\n        c.kind = \"clock\"; c.why = null; c.base = a.currentTime || 0; c.birth = now; a.__hsPagePlayed = false;\n      } else if (c.kind === \"held\" && c.why === \"css\" && css === \"running\" && !a.__hsPagePaused) {\n        c.kind = \"clock\"; c.why = null; c.base = a.currentTime || 0; c.birth = now;\n      } else if (c.kind === \"clock\" && (a.__hsPagePaused || css === \"paused\")) {\n        c.kind = \"held\"; c.why = a.__hsPagePaused ? \"js\" : \"css\";\n        const t = c.base + (now - c.birth) * (a.playbackRate || 0);\n        try { if (c.lastSet === undefined || Math.abs((a.currentTime || 0) - c.lastSet) < 0.01) a.currentTime = t; } catch (e) {}\n      }\n      if (c.kind === \"held\") {\n        if (a.playState !== \"paused\") { const t = a.currentTime; R.animPause.call(a); try { if (t !== null) a.currentTime = t; } catch (e) {} }\n        continue;\n      }\n      if (c.kind !== \"clock\") continue;\n      const pending = a.playState !== \"paused\" || a.pending;\n      if (a.playState !== \"paused\") R.animPause.call(a);\n      const t = c.base + (now - c.birth) * (a.playbackRate || 0);\n      try { if (pending || a.currentTime === null || Math.abs(a.currentTime - t) > 0.01) a.currentTime = t; } catch (e) {}\n      c.lastSet = t;\n    }\n    for (const v of document.querySelectorAll(\"video, audio\")) {\n      let c = med.get(v);\n      if (!c) { c = {playing: false, pos: 0}; med.set(v, c); }\n      const wants = v.__hsWants !== undefined ? v.__hsWants : (!v.paused || v.autoplay);\n      if (wants && !c.playing) {\n        c.playing = true;\n        v.__hsHeld = true;\n        c.birth = atStart ? 0 : (v.__hsWantsAt !== undefined ? Math.min(v.__hsWantsAt, now) : now);\n        c.t0 = atStart ? 0 : (c.pos || v.currentTime || 0);\n      } else if (!wants && c.playing) {\n        c.playing = false; c.pos = v.currentTime; v.__hsHeld = false;\n      }\n      if (!c.playing) continue;\n      if (!v.paused) R.mediaPause.call(v);\n      let t = c.t0 + (now - c.birth) / 1000 * (v.playbackRate || 1);\n      const d = v.duration;\n      if (isFinite(d) && d > 0) t = v.loop ? t % d : Math.min(t, d);\n      c.target = t;\n    }\n  }\n  function syncMedia(onlyVisible) {\n    const de = document.documentElement;\n    const vw = de.clientWidth || innerWidth, vh = de.clientHeight || innerHeight;\n    for (const v of document.querySelectorAll(\"video, audio\")) {\n      const c = med.get(v);\n      if (!c || !c.playing || c.target === undefined) continue;\n      if (!v.paused) R.mediaPause.call(v);\n      if (v.error) continue;\n      const isVideo = v.tagName === \"VIDEO\";\n      const needsDecode = isVideo && (v.readyState < 2 || v.videoWidth === 0);\n      const inVp = isVideo && videoVisible(v, vw, vh);\n      if (onlyVisible && (!isVideo || !inVp)) continue;\n      if (needsDecode && inVp && v.preload === \"none\" && !videoHasPoster(v) && !nudgedVideos.has(v)) {\n        nudgedVideos.add(v);\n        v.preload = \"auto\";\n        try { v.load(); } catch (e) {}\n      }\n      const needsSeek = Math.abs(v.currentTime - c.target) > 0.004 || v.seeking;\n      if (!needsSeek && !needsDecode) continue;\n      if (!needsSeek && needsDecode) {\n        if (inVp && !videoHasPoster(v)) seeking.add(v);\n        continue;\n      }\n      try {\n        v.currentTime = c.target;\n        seeking.add(v);\n        if (isVideo && v.requestVideoFrameCallback) {\n          presenting.add(v);\n          const want = c.target, fd = 1 / 24;\n          const check = (_, meta) => {\n            if (v.error || Math.abs(meta.mediaTime - want) <= fd || v.currentTime !== want) presenting.delete(v);\n            else v.requestVideoFrameCallback(check);\n          };\n          v.requestVideoFrameCallback(check);\n        }\n      } catch (e) {}\n    }\n  }\n  function cssPlayState(a) {\n    if (typeof CSSAnimation === \"undefined\" || !(a instanceof CSSAnimation)) return null;\n    const tgt = a.effect && a.effect.target;\n    if (!tgt) return null;\n    try {\n      const cs = getComputedStyle(tgt, a.effect.pseudoElement || null);\n      const names = cs.animationName.split(\",\").map(x => x.trim());\n      const states = cs.animationPlayState.split(\",\").map(x => x.trim());\n      const i = names.lastIndexOf(a.animationName);\n      return i < 0 ? null : states[i % states.length];\n    } catch (e) { return null; }\n  }\n  function propsOf(a) {\n    try {\n      const ks = a.effect && a.effect.getKeyframes ? a.effect.getKeyframes() : [];\n      const p = new Set();\n      for (const k of ks) for (const n of Object.keys(k)) if (![\"offset\", \"easing\", \"composite\", \"computedOffset\"].includes(n)) p.add(n);\n      return [...p].slice(0, 12);\n    } catch (e) { return []; }\n  }\n  function deepAll(root, out) {\n    for (const el of root.querySelectorAll(\"*\")) {\n      out.push(el);\n      if (el.shadowRoot) deepAll(el.shadowRoot, out);\n    }\n    return out;\n  }\n  function composedParent(e) {\n    if (e.parentElement) return e.parentElement;\n    const r = e.getRootNode && e.getRootNode();\n    return r && r.host ? r.host : null;\n  }\n  function composedContains(a, b) {\n    while (b) { if (a === b) return true; b = composedParent(b); }\n    return false;\n  }\n  function deepPoint(x, y) {\n    let e = document.elementFromPoint(x, y);\n    while (e && e.shadowRoot) {\n      const inner = e.shadowRoot.elementFromPoint(x, y);\n      if (!inner || inner === e) break;\n      e = inner;\n    }\n    return e;\n  }\n  const ownText = el => {\n    let s = \"\";\n    for (const n of el.childNodes) if (n.nodeType === 3) s += n.nodeValue;\n    return s.replace(/\\s+/g, \" \").trim();\n  };\n  const r1 = v => Math.round(v * 10) / 10;\n  function observe(opts) {\n    const maxEls = (opts && opts.maxElements) || 1500;\n    const de = document.documentElement;\n    const vw = de.clientWidth || innerWidth, vh = de.clientHeight || innerHeight;\n    const opacity = new Map(), hidden = new Map();\n    const fixedCache = new WeakMap(), cbCache = new WeakMap();\n    const hasFixedCBOverride = el => {\n      let anc = composedParent(el);\n      while (anc && anc.nodeType === 1 && anc !== document.documentElement) {\n        let hit = cbCache.get(anc);\n        if (hit === undefined) {\n          const acs = getComputedStyle(anc);\n          hit = (\n            (!!acs.transform && acs.transform !== \"none\") ||\n            (!!acs.translate && acs.translate !== \"none\") ||\n            (!!acs.scale && acs.scale !== \"none\") ||\n            (!!acs.rotate && acs.rotate !== \"none\") ||\n            (!!acs.perspective && acs.perspective !== \"none\") ||\n            (!!acs.filter && acs.filter !== \"none\") ||\n            (!!acs.backdropFilter && acs.backdropFilter !== \"none\") ||\n            (!!acs.webkitBackdropFilter && acs.webkitBackdropFilter !== \"none\") ||\n            (!!acs.contain && /\\b(paint|layout|strict|content)\\b/.test(acs.contain)) ||\n            (!!acs.willChange && /\\b(transform|perspective|filter|backdrop-filter)\\b/.test(acs.willChange))\n          );\n          cbCache.set(anc, hit);\n        }\n        if (hit) return true;\n        anc = composedParent(anc);\n      }\n      return false;\n    };\n    const fixedPos = el => {\n      if (!el || el.nodeType !== 1 || el === document.documentElement || el === document.body) return null;\n      if (fixedCache.has(el)) return fixedCache.get(el);\n      const pcs = getComputedStyle(el);\n      let res = null;\n      if (pcs.position === \"fixed\") {\n        res = hasFixedCBOverride(el) ? fixedPos(composedParent(el)) : \"fixed\";\n      } else if (pcs.position === \"sticky\") {\n        const sr = el.getBoundingClientRect();\n        if (sr.height > 0 && sr.height <= 0.25 * vh && (sr.top <= 0.25 * vh || sr.bottom >= 0.65 * vh)) {\n          res = \"sticky\";\n        } else {\n          res = fixedPos(composedParent(el));\n        }\n      } else {\n        res = fixedPos(composedParent(el));\n      }\n      fixedCache.set(el, res);\n      return res;\n    };\n    const effOpacity = el => {\n      if (!el) return 1;\n      if (opacity.has(el)) return opacity.get(el);\n      const v = (parseFloat(getComputedStyle(el).opacity) || 0) * effOpacity(composedParent(el));\n      opacity.set(el, v);\n      return v;\n    };\n    const els = [];\n    let candidates = 0;\n    for (const el of document.body ? deepAll(document.body, []) : []) {\n      const tag = el.tagName.toLowerCase();\n      if (SKIP.has(tag)) continue;\n      const secret = secretInput(el, secretSeen);\n      if (el.closest && el.closest(\"svg\") && tag !== \"svg\") continue;\n      if (tag === \"svg\" && el.parentElement && el.parentElement.closest(\"svg\")) continue;\n      const text = ownText(el);\n      const heading = /^h[1-6]$/.test(tag);\n      const role = el.getAttribute(\"role\");\n      const control = CONTROL.has(tag) || (role && /^(button|link|tab|menuitem|checkbox|radio|switch)$/.test(role));\n      const r = el.getBoundingClientRect();\n      if (r.width < 1 || r.height < 1) continue;\n      const x0 = Math.max(0, r.left), y0 = Math.max(0, r.top), x1 = Math.min(vw, r.right), y1 = Math.min(vh, r.bottom);\n      if (x1 - x0 < 2 || y1 - y0 < 2) continue;\n      let cs = null, block = false;\n      if (!text && !MEDIA.has(tag) && !control && !heading) {\n        if (r.width * r.height > 0.5 * vw * vh) continue;\n        cs = getComputedStyle(el);\n        const bg = cs.backgroundColor;\n        block = cs.backgroundImage !== \"none\" || !(bg === \"transparent\" || /rgba\\([^)]*,\\s*0\\)$/.test(bg));\n        if (!block) continue;\n      }\n      candidates++;\n      if (els.length >= maxEls) continue;\n      cs = cs || getComputedStyle(el);\n      if (cs.visibility === \"hidden\" || cs.visibility === \"collapse\") continue;\n      const op = effOpacity(el);\n      if (op < 0.02) continue;\n      const hit = deepPoint((x0 + x1) / 2, (y0 + y1) / 2);\n      const label = secret ? \"\" : text || ((control || heading) ? (el.innerText || el.getAttribute(\"aria-label\")\n        || el.value || \"\") : \"\") || el.getAttribute(\"alt\") || el.getAttribute(\"aria-label\") || \"\";\n      const fpos = fixedPos(el);\n      els.push({\n        id: idOf(el), tag, text: String(label).replace(/\\s+/g, \" \").trim().slice(0, 160) || null,\n        box: [r1(x0), r1(y0), r1(x1), r1(y1)], full: [r1(r.left), r1(r.top), r1(r.width), r1(r.height)],\n        opacity: Math.round(op * 100) / 100, on_top: !!hit && (hit === el || composedContains(el, hit) || composedContains(hit, el)),\n        kind: MEDIA.has(tag) ? \"media\" : control ? \"control\" : heading ? \"heading\" : block ? \"block\" : \"text\",\n        position: fpos || undefined,\n      });\n    }\n    const anims = [];\n    let offscreen = 0;\n    for (const a of document.getAnimations()) {\n      const c = ctl.get(a) || {kind: \"new\", born: C.now, props: propsOf(a)};\n      const tgt = a.effect && a.effect.target;\n      if (!tgt || !tgt.getBoundingClientRect) continue;\n      const r = tgt.getBoundingClientRect();\n      const x0 = Math.max(0, r.left), y0 = Math.max(0, r.top), x1 = Math.min(vw, r.right), y1 = Math.min(vh, r.bottom);\n      if (x1 - x0 < 1 || y1 - y0 < 1) { offscreen++; continue; }\n      let timing = {};\n      try { timing = a.effect.getComputedTiming(); } catch (e) {}\n      anims.push({\n        id: animIdOf(a), target: idOf(tgt),\n        type: a instanceof CSSTransition ? \"transition\" : a instanceof CSSAnimation ? \"css\" : \"waapi\",\n        name: (a.animationName || a.transitionProperty || a.id || \"\") || null,\n        control: c.kind, born_ms: Math.round(c.born), props: c.props,\n        base_ms: c.base === undefined ? null : Math.round(c.base * 1000) / 1000,\n        birth_ms: c.birth === undefined ? null : Math.round(c.birth * 1000) / 1000,\n        progress: timing.progress === null || timing.progress === undefined ? null : Math.round(timing.progress * 1000) / 1000,\n        iteration: timing.currentIteration === null || timing.currentIteration === undefined ? null : timing.currentIteration,\n        infinite: timing.iterations === Infinity, box: [r1(x0), r1(y0), r1(x1), r1(y1)],\n        current: a.currentTime === null ? null : (typeof a.currentTime === \"object\" && a.currentTime !== null\n                 ? Math.round(a.currentTime.value * 1000) / 1000 : Math.round(Number(a.currentTime) * 1000) / 1000),\n        rate: a.playbackRate,\n        timeline: a.timeline === document.timeline ? \"document\" : !a.timeline ? null\n                  : (typeof ViewTimeline !== \"undefined\" && a.timeline instanceof ViewTimeline) ? \"view\"\n                  : (a.timeline.source === document.scrollingElement || a.timeline.source === document.documentElement) ? \"root-scroll\" : \"scroll\",\n      });\n    }\n    const media = [];\n    for (const v of document.querySelectorAll(\"video, canvas, iframe\")) {\n      const r = v.getBoundingClientRect();\n      const x0 = Math.max(0, r.left), y0 = Math.max(0, r.top), x1 = Math.min(vw, r.right), y1 = Math.min(vh, r.bottom);\n      if (x1 - x0 < 2 || y1 - y0 < 2) continue;\n      const tag = v.tagName.toLowerCase(), c = med.get(v);\n      const item = {id: idOf(v), tag, box: [r1(x0), r1(y0), r1(x1), r1(y1)],\n                    playing: tag === \"video\" ? !!(c && c.playing) : undefined,\n                    time: tag === \"video\" ? Math.round(v.currentTime * 1000) / 1000 : undefined,\n                    target: tag === \"video\" && c && c.playing ? Math.round(c.target * 1000) / 1000 : undefined};\n      if (tag === \"video\") {\n        item.ready_state = v.readyState;\n        item.video_w = v.videoWidth || 0;\n        item.video_h = v.videoHeight || 0;\n        item.has_poster = videoHasPoster(v);\n        item.error_code = v.error ? v.error.code : null;\n        item.src = videoSrc(v) || null;\n      }\n      media.push(item);\n    }\n    const touched = [];\n    for (const el of mut.els) {\n      if (!el.isConnected || !el.getBoundingClientRect) continue;\n      const r = el.getBoundingClientRect();\n      const x0 = Math.max(0, r.left), y0 = Math.max(0, r.top), x1 = Math.min(vw, r.right), y1 = Math.min(vh, r.bottom);\n      touched.push(x1 - x0 >= 1 && y1 - y0 >= 1 ? [idOf(el), r1(x0), r1(y0), r1(x1), r1(y1)] : [idOf(el)]);\n    }\n    const m = {added: mut.added, removed: mut.removed, attributes: mut.attributes, text: mut.text, touched};\n    mut.added = mut.removed = mut.attributes = mut.text = 0; mut.els.clear();\n    return {t_ms: Math.round(C.now * 1000) / 1000, scroll_y: r1(scrollPos()), scroll_max: r1(scrollMax()),\n            layout_w: innerWidth, layout_h: innerHeight,\n            scroll_target: r1(yAt(C.now)), scroller: describe(scroller), screen_h: screenH(),\n            vw, vh, elements: els, candidates, animations: anims, animations_offscreen: offscreen, media,\n            mutations: m, clock: C.stats(), page_errors: C.errors ? C.errors().length : 0};\n  }\n  function onMutations(list) {\n    for (const r of list) {\n      if (r.type === \"childList\") {\n        mut.added += r.addedNodes.length; mut.removed += r.removedNodes.length;\n        for (const n of r.addedNodes) if (n.nodeType === 1 && mut.els.size < 300) mut.els.add(n);\n        if (r.target.nodeType === 1 && mut.els.size < 300) mut.els.add(r.target);\n      } else if (r.type === \"attributes\") {\n        mut.attributes++;\n        if (mut.els.size < 300) mut.els.add(r.target);\n      } else if (r.type === \"characterData\") {\n        mut.text++;\n        const p = r.target.parentElement;\n        if (p && mut.els.size < 300) mut.els.add(p);\n      }\n    }\n  }\n  async function waitMedia(ms, opts) {\n    const fast = !!(opts && opts.fast);\n    const t0 = R.perfNow(), vh = innerHeight, vw = innerWidth;\n    const inView = el => { const r = el.getBoundingClientRect();\n      return r.width > 0 && r.height > 0 && r.bottom > 0 && r.right > 0 && r.top < vh && r.left < vw; };\n    const hasPictureSrc = im => !!(im.parentElement && im.parentElement.tagName === \"PICTURE\" &&\n      im.parentElement.querySelector(\"source[srcset]\"));\n    const inViewImg = im => {\n      const r = im.getBoundingClientRect();\n      if (r.width > 0 && r.height > 0) return r.bottom > 0 && r.right > 0 && r.top < vh && r.left < vw;\n      if (im.complete && im.naturalWidth > 0) return false;\n      const cs = getComputedStyle(im);\n      if (cs.display === \"none\" || cs.visibility === \"hidden\") return false;\n      let p = im.parentElement, depth = 0;\n      while (p && depth < 3) {\n        const pcs = getComputedStyle(p);\n        if (pcs.display === \"none\" || pcs.visibility === \"hidden\") return false;\n        const pr = p.getBoundingClientRect();\n        if (pr.width > 0 && pr.height > 0) {\n          return pr.bottom > 0 && pr.right > 0 && pr.top < vh && pr.left < vw;\n        }\n        p = p.parentElement;\n        depth++;\n      }\n      return false;\n    };\n    let eagerFlipped = false;\n    const imgWaitable = im => {\n      if (!inViewImg(im) || (waited.get(im) || 0) >= ms) return false;\n      const hasSrc = !!(im.currentSrc || im.getAttribute(\"src\") || im.getAttribute(\"srcset\") || hasPictureSrc(im));\n      if (!fast) return true;\n      if (!hasSrc) return false;\n      const cs = getComputedStyle(im);\n      if (cs.display === \"none\" || cs.visibility === \"hidden\") return false;\n      if ((!im.complete || im.naturalWidth === 0) && im.loading === \"lazy\") {\n        try { im.loading = \"eager\"; eagerFlipped = true; } catch (e) {}\n      }\n      return true;\n    };\n    const imgs = [...document.images].filter(imgWaitable);\n    if (eagerFlipped) {\n      await realFrame();\n    }\n    syncMedia(fast);\n    const waitVids = new Set();\n    for (const v of seeking) {\n      if (v.error) continue;\n      if (fast && (v.tagName !== \"VIDEO\" || !videoVisible(v, vw, vh))) continue;\n      const isInitialOnly = v.tagName === \"VIDEO\" && !v.seeking && !presenting.has(v) && (v.readyState < 2 || v.videoWidth === 0);\n      if (isInitialOnly && (waited.get(v) || 0) >= ms) continue;\n      waitVids.add(v);\n    }\n    for (const v of document.querySelectorAll(\"video\")) {\n      if (waitVids.has(v) || v.error || videoHasPoster(v)) continue;\n      if (!videoVisible(v, vw, vh)) continue;\n      if (v.readyState >= 2 && v.videoWidth > 0) continue;\n      if ((waited.get(v) || 0) >= ms) continue;\n      if (v.preload === \"none\" && !nudgedVideos.has(v)) {\n        nudgedVideos.add(v);\n        v.preload = \"auto\";\n        try { v.load(); } catch (e) {}\n      }\n      if (videoSrc(v)) waitVids.add(v);\n    }\n    const vidWaiting = v => {\n      if (v.error) return false;\n      if (v.tagName === \"VIDEO\") return v.seeking || v.readyState < 2 || v.videoWidth === 0 || presenting.has(v);\n      return v.seeking || v.readyState < 2 || presenting.has(v);\n    };\n    let waitedLoop = false;\n    while (R.perfNow() - t0 < ms) {\n      const imgsDone = imgs.every(im => im.complete);\n      const vids = [...waitVids].filter(vidWaiting);\n      if (imgsDone && !vids.length) break;\n      waitedLoop = true;\n      await sleep(25);\n    }\n    const toDecode = imgs.filter(im => im.complete && im.naturalWidth && (!fast || !decodedImgs.has(im)));\n    await Promise.all(toDecode.map(im => im.decode().then(() => decodedImgs.add(im), () => null)));\n    if (!fast || !fontsReadyDone) {\n      try {\n        await Promise.race([document.fonts.ready.then(() => { fontsReadyDone = true; }), sleep(Math.max(0, ms - (R.perfNow() - t0)))]);\n      } catch (e) {}\n    }\n    const elapsed = R.perfNow() - t0;\n    const pendingImgs = imgs.filter(im => !im.complete);\n    for (const im of pendingImgs) waited.set(im, (waited.get(im) || 0) + elapsed);\n    const pending = pendingImgs.length;\n    const pendingVids = [...waitVids].filter(vidWaiting);\n    for (const v of pendingVids) {\n      if (v.tagName === \"VIDEO\" && (v.readyState < 2 || v.videoWidth === 0)) waited.set(v, (waited.get(v) || 0) + elapsed);\n    }\n    const vidsPending = pendingVids.length;\n    let vidsUnrendered = 0;\n    for (const v of document.querySelectorAll(\"video\")) {\n      if (videoHasPoster(v) || !videoVisible(v, vw, vh) || !videoSrc(v)) continue;\n      if (v.error || v.readyState < 2 || v.videoWidth === 0) vidsUnrendered++;\n    }\n    const waitedAny = fast ? (waitedLoop || toDecode.length > 0 || waitVids.size > 0) : (imgs.length > 0 || waitVids.size > 0);\n    seeking = new Set();\n    presenting.clear();\n    if (waitedAny) { await realFrame(); if (!fast) await realFrame(); }\n    let resumed = 0;\n    for (const v of document.querySelectorAll(\"video, audio\")) {\n      const c = med.get(v);\n      if (!c || !c.playing || c.target === undefined || v.paused) continue;\n      resumed++;\n      R.mediaPause.call(v);\n      if (Math.abs(v.currentTime - c.target) > 0.004) { try { v.currentTime = c.target; } catch (e) {} }\n    }\n    if (resumed) await realFrame();\n    sweep(false);\n    if (!fast || waitedAny || resumed) {\n      await realFrame();\n      sweep(false);\n    }\n    return {images: imgs.length, total: imgs.length, pending, timedOut: pending > 0 || vidsPending > 0,\n            video_pending: vidsPending, video_resumed: resumed,\n            video_unrendered: vidsUnrendered, ms: Math.round(R.perfNow() - t0)};\n  }\n  function liveCraftMotion() {\n    const de = document.documentElement;\n    const vw = de.clientWidth || innerWidth, vh = de.clientHeight || innerHeight;\n    let scrollTimelines = 0, waapiRunning = 0, cssTransformAnims = 0;\n    const anims = document.getAnimations();\n    const limit = Math.min(anims.length, 200);\n    for (let i = 0; i < limit; i++) {\n      const a = anims[i];\n      try {\n        const c = ctl.get(a);\n        const isScroll = !!(a.timeline && a.timeline !== document.timeline) || (c && c.kind === \"scroll\");\n        const active = isScroll || (c ? c.kind === \"clock\" : a.playState === \"running\");\n        if (!active) continue;\n        const tgt = a.effect && a.effect.target;\n        if (!tgt || !tgt.getBoundingClientRect) continue;\n        const r = tgt.getBoundingClientRect();\n        if (r.width < 1 || r.height < 1 || r.right <= 0 || r.bottom <= 0 || r.left >= vw || r.top >= vh) continue;\n        const cs = getComputedStyle(tgt);\n        if (cs.display === \"none\" || cs.visibility !== \"visible\" || parseFloat(cs.opacity) <= 0) continue;\n        if (isScroll) {\n          scrollTimelines++;\n        } else {\n          const isCss = (typeof CSSAnimation !== \"undefined\" && a instanceof CSSAnimation) ||\n                        (typeof CSSTransition !== \"undefined\" && a instanceof CSSTransition);\n          if (!isCss) {\n            waapiRunning++;\n          } else {\n            const ps = (c && c.props) ? c.props : propsOf(a);\n            for (let j = 0; j < ps.length; j++) {\n              const p = ps[j];\n              if (p === \"transform\" || p === \"translate\" || p === \"scale\" || p === \"rotate\" ||\n                  p === \"clipPath\" || p === \"clip-path\" || p === \"filter\" || p === \"opacity\") {\n                cssTransformAnims++;\n                break;\n              }\n            }\n          }\n        }\n      } catch (e) {}\n    }\n    return {scroll_timelines: scrollTimelines, waapi_running: waapiRunning, css_transform_anims: cssTransformAnims};\n  }\n  const playApi = {\n    prepare() {\n      scroller = findScroller();\n      const r = scroller ? scroller.getBoundingClientRect() : null;\n      return {scroller: describe(scroller), screen_h: screenH(), scroll_max: scrollMax(),\n              scroller_box: r ? [r1(r.left), r1(r.top), r1(r.right), r1(r.bottom)] : null};\n    },\n    async start(cfg) {\n      tl = cfg.timeline && cfg.timeline.length ? cfg.timeline : [[0, 0]];\n      tlUnit = cfg.unit || \"px\";\n      tickMs = cfg.tickMs || tickMs;\n      for (const a of document.getAnimations()) {\n        if (a.timeline !== document.timeline || a.playState === \"paused\" || a.__hsPagePaused) continue;\n        ctl.set(a, {kind: \"clock\", birth: 0, base: 0, born: 0, props: propsOf(a)});\n        R.animPause.call(a);\n        try { a.currentTime = 0; } catch (e) {}\n      }\n      C.start();\n      sweep(true);\n      scrollTo(yAt(0));\n      new MutationObserver(onMutations).observe(document.documentElement, {\n        subtree: true, childList: true, characterData: true, attributes: true,\n        attributeFilter: [\"class\", \"style\", \"src\", \"srcset\", \"hidden\", \"open\", \"aria-hidden\", \"aria-expanded\"]});\n      started = true;\n      await realFrame(); await realFrame();\n      sweep(false);\n      return {scroller: describe(scroller), screen_h: screenH(), scroll_max: scrollMax()};\n    },\n    setTimeline(points, unit) {\n      if (points && points.length) tl = points;\n      if (unit) tlUnit = unit;\n    },\n    async advance(to, opts) {\n      const frameOnMove = !opts || opts.frameOnMove !== false;\n      const frameEveryMs = (opts && opts.frameEveryMs > 0) ? opts.frameEveryMs : FRAME_EVERY_MS;\n      const rafStep = (opts && opts.rafStepMs > 20) ? opts.rafStepMs : 0;\n      if (rafStep > 0) { ensureRafGate(); rafMinGapMs = rafStep; rafTargetTo = to; }\n      else { rafMinGapMs = 0; rafTargetTo = 0; }\n      let k = Math.floor(C.now / tickMs + 1e-9) + 1;\n      const perf = {page_ms: 0, sweep_ms: 0, frame_ms: 0, ticks: 0, frames: 0};\n      try {\n        while (C.now < to - 1e-6) {\n          let t0 = R.perfNow();\n          C.tickTo(Math.min(k * tickMs, to));\n          k++;\n          const moved = scrollTo(yAt(C.now));\n          let t1 = R.perfNow();\n          sweep(false);\n          let t2 = R.perfNow();\n          const skipMidFrame = !frameOnMove && lastRealMs >= 250;\n          if ((moved && frameOnMove) || (!skipMidFrame && C.now - lastFrame >= frameEveryMs - 1e-6) || C.now >= to - 1e-6) {\n            const tf0 = R.perfNow();\n            await realFrame();\n            lastRealMs = R.perfNow() - tf0;\n            lastFrame = C.now; perf.frames++;\n          } else {\n            await sleep(0);\n          }\n          perf.page_ms += t1 - t0; perf.sweep_ms += t2 - t1; perf.frame_ms += R.perfNow() - t2; perf.ticks++;\n        }\n      } finally {\n        rafMinGapMs = 0; rafTargetTo = 0;\n      }\n      sweep(false);\n      scrollErr = Math.min(yAt(C.now), scrollMax()) - scrollPos();\n      return {now: C.now, scroll_y: scrollPos(), scroll_err: scrollErr, perf};\n    },\n    waitMedia, observe, yAt, secretInput, liveCraftMotion,\n    get started() { return started; },\n  };\n  try {\n    Object.defineProperty(window, \"__hsPlay\", {value: playApi, enumerable: false, configurable: false, writable: false});\n  } catch (e) {\n    window.__hsPlay = playApi;\n  }\n  return true;\n}\n";
const DOM_JS = "(opts) => {\n  const MAX_BOXES = opts.maxBoxes || 4000;\n  const TEXT_CAP = opts.textCap || 5000;\n  const vw = window.innerWidth, vh = window.innerHeight;\n  const SKIP = new Set([\"script\", \"style\", \"noscript\", \"template\", \"meta\", \"link\", \"head\", \"title\", \"br\", \"wbr\",\n                        \"base\", \"param\", \"source\", \"track\", \"col\", \"colgroup\", \"datalist\", \"option\"]);\n  const MEDIA = new Set([\"img\", \"svg\", \"video\", \"canvas\", \"iframe\", \"picture\", \"object\", \"embed\", \"audio\"]);\n  const CLICK_ROLES = new Set([\"button\", \"link\", \"menuitem\", \"menuitemcheckbox\", \"menuitemradio\", \"tab\", \"checkbox\",\n                               \"radio\", \"switch\", \"option\", \"combobox\", \"slider\", \"spinbutton\", \"searchbox\", \"textbox\"]);\n  const INPUT_ROLE = {button: \"button\", submit: \"button\", reset: \"button\", image: \"button\", checkbox: \"checkbox\",\n                      radio: \"radio\", range: \"slider\", number: \"spinbutton\", search: \"searchbox\", email: \"textbox\",\n                      tel: \"textbox\", text: \"textbox\", url: \"textbox\", password: \"textbox\", \"\": \"textbox\"};\n  const IMPLICIT = {button: \"button\", nav: \"navigation\", main: \"main\", aside: \"complementary\", form: \"form\",\n                    select: \"combobox\", textarea: \"textbox\", ul: \"list\", ol: \"list\", li: \"listitem\", table: \"table\",\n                    dialog: \"dialog\", article: \"article\", p: \"paragraph\", summary: \"button\", progress: \"progressbar\",\n                    hr: \"separator\", figure: \"figure\", menu: \"list\", search: \"search\"};\n  let STASH = null;\n  try { const cs = window.__hsClosedShadow; if (cs instanceof WeakMap) STASH = cs; } catch (e) { STASH = null; }\n  let HIDDEN_WALK = false;\n  try {\n    const d = STASH && Object.getOwnPropertyDescriptor(window, \"__hsClosedShadow\");\n    HIDDEN_WALK = !!(d && d.value === STASH && !d.writable && !d.configurable && !d.enumerable);\n  } catch (e) { HIDDEN_WALK = false; }\n  const shadowOf = STASH ? (el => {\n    if (el.shadowRoot) return el.shadowRoot;\n    try { const r = STASH.get(el); return r instanceof ShadowRoot ? r : null; } catch (e) { return null; }\n  }) : (el => el.shadowRoot);\n  function deepAll(root, out) {\n    for (const el of root.querySelectorAll(\"*\")) {\n      out.push(el);\n      const sr = shadowOf(el);\n      if (sr) deepAll(sr, out);\n    }\n    return out;\n  }\n  function composedParent(e) {\n    if (e.parentElement) return e.parentElement;\n    const r = e.getRootNode && e.getRootNode();\n    return r && r.host ? r.host : null;\n  }\n  function composedContains(a, b) {\n    while (b) { if (a === b) return true; b = composedParent(b); }\n    return false;\n  }\n  function deepPoint(x, y) {\n    let e = document.elementFromPoint(x, y);\n    while (e && shadowOf(e)) {\n      const inner = shadowOf(e).elementFromPoint(x, y);\n      if (!inner || inner === e) break;\n      e = inner;\n    }\n    return e;\n  }\n  function visuallyHidden(cs, r) {\n    if (cs.clip && cs.clip !== \"auto\" && /rect\\(\\s*0(px)?[ ,]+0(px)?[ ,]+0(px)?[ ,]+0(px)?\\s*\\)/.test(cs.clip)) return true;\n    if (/inset\\((50|100)%/.test(cs.clipPath || \"\")) return true;\n    return (r.width <= 1 || r.height <= 1) && cs.overflow === \"hidden\";\n  }\n  function implicitRole(el, tag) {\n    if (/^h[1-6]$/.test(tag)) return \"heading\";\n    if (tag === \"a\" || tag === \"area\") return el.hasAttribute(\"href\") ? \"link\" : null;\n    if (tag === \"img\") return el.getAttribute(\"alt\") === \"\" ? \"presentation\" : \"img\";\n    if (tag === \"input\") return INPUT_ROLE[(el.getAttribute(\"type\") || \"\").toLowerCase()] || null;\n    if (tag === \"header\") return el.closest(\"article,aside,main,nav,section\") ? null : \"banner\";\n    if (tag === \"footer\") return el.closest(\"article,aside,main,nav,section\") ? null : \"contentinfo\";\n    if (tag === \"section\") return (el.hasAttribute(\"aria-label\") || el.hasAttribute(\"aria-labelledby\")) ? \"region\" : null;\n    return IMPLICIT[tag] || null;\n  }\n  function parseRGBA(s) {\n    const m = s && s.match(/rgba?\\(([^)]+)\\)/);\n    if (!m) return null;\n    const p = m[1].split(/[ ,/]+/).filter(Boolean).map(Number);\n    return [p[0], p[1], p[2], p.length > 3 ? p[3] : 1];\n  }\n  const colourCache = new Map();\n  let colourCtx = null;\n  function parseColour(s) {\n    const direct = parseRGBA(s);\n    if (direct || !s || s === \"transparent\" || s === \"none\") return direct;\n    if (colourCache.has(s)) return colourCache.get(s);\n    let v = null;\n    try {\n      if (!colourCtx) {\n        const cv = document.createElement(\"canvas\");\n        cv.width = cv.height = 1;\n        colourCtx = cv.getContext(\"2d\", {willReadFrequently: true});\n      }\n      colourCtx.clearRect(0, 0, 1, 1);\n      colourCtx.fillStyle = \"rgba(0, 0, 0, 0)\";\n      colourCtx.fillStyle = s;\n      colourCtx.fillRect(0, 0, 1, 1);\n      const d = colourCtx.getImageData(0, 0, 1, 1).data;\n      v = [d[0], d[1], d[2], +(d[3] / 255).toFixed(3)];\n    } catch (e) { v = null; }\n    colourCache.set(s, v);\n    return v;\n  }\n  const bgCache = new Map();\n  function backgroundOf(el) {\n    let e = el, chain = [];\n    while (e && e.nodeType === 1) {\n      if (bgCache.has(e)) { const v = bgCache.get(e); chain.forEach(c => bgCache.set(c, v)); return v; }\n      chain.push(e);\n      const c = parseRGBA(getComputedStyle(e).backgroundColor);\n      if (c && c[3] > 0.05) {\n        const v = {rgb: c, from: e === el ? \"self\" : \"ancestor\"};\n        chain.forEach(x => bgCache.set(x, x === el ? v : {rgb: c, from: \"ancestor\"}));\n        return v;\n      }\n      e = composedParent(e);\n    }\n    const v = {rgb: [255, 255, 255, 1], from: \"canvas\"};\n    chain.forEach(x => bgCache.set(x, v));\n    return v;\n  }\n  const textBgCache = new Map(), paintCache = new Map();\n  function paintOf(e) {\n    if (paintCache.has(e)) return paintCache.get(e);\n    const cs = getComputedStyle(e);\n    const v = {image: !!cs.backgroundImage && cs.backgroundImage !== \"none\", rgb: parseColour(cs.backgroundColor),\n               rect: e.getBoundingClientRect()};\n    paintCache.set(e, v);\n    return v;\n  }\n  function textBackgroundOf(el) {\n    if (textBgCache.has(el)) return textBgCache.get(el);\n    const r = el.getBoundingClientRect(), cx = r.left + r.width / 2, cy = r.top + r.height / 2;\n    const root = document.documentElement, body = document.body;\n    let e = el, v = null;\n    while (e && e.nodeType === 1 && !v) {\n      const p = paintOf(e);\n      const under = e === el || e === root || e === body ||\n        (cx >= p.rect.left && cx <= p.rect.right && cy >= p.rect.top && cy <= p.rect.bottom);\n      if (under) {\n        if (p.image) v = {rgb: null, from: \"image\"};\n        else if (p.rgb && p.rgb[3] > 0.05) v = {rgb: p.rgb, from: e === el ? \"self\" : \"ancestor\"};\n      }\n      e = composedParent(e);\n    }\n    v = v || {rgb: [255, 255, 255, 1], from: \"canvas\"};\n    textBgCache.set(el, v);\n    return v;\n  }\n  const posCache = new Map();\n  function fixedPos(el) {\n    let e = el, chain = [];\n    while (e && e.nodeType === 1) {\n      if (posCache.has(e)) { const v = posCache.get(e); chain.forEach(c => posCache.set(c, v)); return v; }\n      chain.push(e);\n      const p = getComputedStyle(e).position;\n      if (p === \"fixed\" || p === \"sticky\") { chain.forEach(c => posCache.set(c, p)); return p; }\n      e = composedParent(e);\n    }\n    chain.forEach(c => posCache.set(c, null));\n    return null;\n  }\n  function ownText(el) {\n    let t = \"\";\n    for (const n of el.childNodes) if (n.nodeType === 3) t += n.nodeValue;\n    return t.replace(/\\s+/g, \" \").trim();\n  }\n  function lineBoxes(el) {\n    const out = [];\n    for (const n of el.childNodes) {\n      if (n.nodeType !== 3 || !n.nodeValue.trim()) continue;\n      const r = document.createRange();\n      r.selectNodeContents(n);\n      for (const b of r.getClientRects()) {\n        if (b.width < 1 || b.height < 1 || b.right <= 0 || b.bottom <= 0 || b.left >= vw || b.top >= vh) continue;\n        out.push([+b.left.toFixed(1), +b.top.toFixed(1), +b.width.toFixed(1), +b.height.toFixed(1)]);\n        if (out.length >= 50) return out;\n      }\n    }\n    return out;\n  }\n  const OV_KEY = /cookie|consent|gdpr|ccpa|privacy|datenschutz|onetrust|cookiebot|didomi|usercentrics|truste|qc-cmp|sp_message|fc-consent|cmp|newsletter|subscribe|signup|sign-up|popup|pop-up|modal|interstitial|paywall|age-gate|agegate/i;\n  const OV_TEXT_CONSENT = /cookie|consent|gdpr|datenschutz|accept all|reject all|alle akzeptieren|tout accepter|aceptar todo/i;\n  const OV_TEXT_NEWS = /newsletter|subscribe/i;\n  const OV_ID_CONSENT = /cookie|consent|gdpr|ccpa|cmp|onetrust|cookiebot|didomi|usercentrics|truste|qc-cmp|sp_message|fc-consent/i;\n  function overlayRoots() {\n    const roots = [];\n    const els = document.body ? deepAll(document.body, []) : [];\n    if (HIDDEN_WALK) {\n      for (const c of document.documentElement.children) {\n        if (c === document.head || c === document.body) continue;\n        els.push(c);\n        const sr = shadowOf(c);\n        if (sr) deepAll(sr, els);\n        deepAll(c, els);\n      }\n    }\n    for (const el of els) {\n     try {\n      if (!el.tagName) continue;\n      const tag = el.tagName.toLowerCase();\n      if (SKIP.has(tag)) continue;\n      const cs = getComputedStyle(el);\n      const pos = cs.position;\n      const dialog = el.getAttribute(\"aria-modal\") === \"true\" || [\"dialog\", \"alertdialog\"].includes(el.getAttribute(\"role\")) || (tag === \"dialog\" && el.open);\n      if (pos !== \"fixed\" && pos !== \"sticky\" && !dialog && !(pos === \"absolute\" && +cs.zIndex >= 1000)) continue;\n      if (cs.display === \"none\" || cs.visibility !== \"visible\" || +cs.opacity < 0.05) continue;\n      const r = el.getBoundingClientRect();\n      const x0 = Math.max(0, r.left), y0 = Math.max(0, r.top), x1 = Math.min(vw, r.right), y1 = Math.min(vh, r.bottom);\n      if (x1 - x0 < 2 || y1 - y0 < 2) continue;\n      const share = (x1 - x0) * (y1 - y0) / (vw * vh);\n      const idcls = (el.id || \"\") + \" \" + (typeof el.className === \"string\" ? el.className : \"\");\n      const text = (el.innerText || \"\").slice(0, 3000);\n      const consent = OV_TEXT_CONSENT.test(text) || OV_ID_CONSENT.test(idcls);\n      const news = OV_TEXT_NEWS.test(text) && !!el.querySelector(\"input[type=email],input[type=text],input:not([type])\");\n      const keyed = OV_KEY.test(idcls);\n      const navlike = [\"header\", \"nav\"].includes(tag) || [\"banner\", \"navigation\"].includes(el.getAttribute(\"role\"));\n      const barLike = navlike || (y0 <= 2 && (y1 - y0) < 0.15 * vh && el.querySelectorAll(\"a[href]\").length >= 3);\n      let ok = false;\n      const iframeConsentSrc = tag === \"iframe\" && /consent|cmp|privacy|sourcepoint|sp_message|cookie|gdpr|didomi|onetrust|trustarc/i.test(\n        (el.getAttribute(\"src\") || \"\") + \" \" + (el.getAttribute(\"title\") || \"\") + \" \" + idcls);\n      const iframeLayer = tag === \"iframe\" && (pos === \"fixed\" || dialog || +cs.zIndex >= 1000);\n      const iframeWall = iframeLayer && (share >= 0.5 || (iframeConsentSrc && share >= 0.2));\n      if (dialog && share >= 0.02) ok = true;\n      else if (iframeWall) ok = true;\n      else if ((consent || news || keyed) && share >= 0.02 && !(barLike && !consent)) ok = true;\n      else if (pos === \"fixed\" && share >= 0.3 && !barLike) ok = true;\n      if (!ok) continue;\n      if (roots.some(x => composedContains(x.el, el))) continue;\n      for (let i = roots.length - 1; i >= 0; i--) if (composedContains(el, roots[i].el)) roots.splice(i, 1);\n      const kind = (consent || iframeConsentSrc) ? \"consent\" : news ? \"newsletter\" : /age-gate|agegate/i.test(idcls) ? \"age-gate\"\n                 : (dialog || share >= 0.15) ? \"modal\" : \"popover\";\n      roots.push({el, kind, bbox: [x0, y0, x1 - x0, y1 - y0]});\n     } catch (e) {  }\n    }\n    let hit = 0, n = 0;\n    const hits = roots.map(() => 0);\n    if (roots.length) {\n      for (let gy = 0; gy < 20; gy++) for (let gx = 0; gx < 32; gx++) {\n        const e = deepPoint((gx + 0.5) * vw / 32, (gy + 0.5) * vh / 20);\n        n++;\n        let any = false;\n        roots.forEach((x, i) => { if (e && composedContains(x.el, e)) { hits[i]++; any = true; } });\n        if (any) hit++;\n      }\n    }\n    const kept = roots.filter((x, i) => hits[i] > 0).map((x) => ({...x, share: hits[roots.indexOf(x)] / n}));\n    return {roots: kept, share: n ? hit / n : 0};\n  }\n  const ov = overlayRoots();\n  const inOverlay = el => ov.roots.some(x => composedContains(x.el, el));\n  const SECRET_INPUTS = 'input[type=\"password\" i], input[autocomplete~=\"current-password\" i], input[autocomplete~=\"new-password\" i], input[autocomplete~=\"one-time-code\" i], input[autocomplete~=\"cc-number\" i], input[autocomplete~=\"cc-csc\" i], input[autocomplete~=\"cc-exp\" i], input[autocomplete~=\"cc-exp-month\" i], input[autocomplete~=\"cc-exp-year\" i]';\n  function secretInput(el) {\n    if (!el) return false;\n    if (el.closest && el.closest(SECRET_INPUTS)) return true;\n    if (el.localName !== \"input\") return false;\n    const cs = getComputedStyle(el);\n    return (cs.getPropertyValue(\"-webkit-text-security\") || cs.webkitTextSecurity || \"none\") !== \"none\";\n  }\n  const boxes = [];\n  const index = new Map();\n  let truncated = false;\n  const all = document.body ? deepAll(document.body, []) : [];\n  let skipped = 0;\n  const wantCraft = !!(opts && opts.liveCraft);\n  const craftCanvases = wantCraft ? [] : null;\n  const craftSvgs = wantCraft ? [] : null;\n  const craftTextFonts = wantCraft ? [] : null;\n  for (const el of all) {\n   try {\n    if (!el.tagName) continue;\n    const tag = el.tagName.toLowerCase();\n    if (SKIP.has(tag)) continue;\n    if (el.namespaceURI === \"http://www.w3.org/2000/svg\" && tag !== \"svg\") continue;\n    const r = el.getBoundingClientRect();\n    if (r.width < 1 || r.height < 1 || r.right <= 0 || r.bottom <= 0 || r.left >= vw || r.top >= vh) continue;\n    if (el.checkVisibility && !el.checkVisibility({opacityProperty: true, visibilityProperty: true, contentVisibilityAuto: true})) continue;\n    const cs = getComputedStyle(el);\n    if (visuallyHidden(cs, r)) continue;\n    const text = ownText(el);\n    const explicitRole = el.getAttribute(\"role\");\n    const role = explicitRole || implicitRole(el, tag);\n    const media = MEDIA.has(tag);\n    const bgImage = /url\\(/.test(cs.backgroundImage) && r.width * r.height >= 256;\n    const formCtl = [\"input\", \"select\", \"textarea\"].includes(tag) && (el.getAttribute(\"type\") || \"\") !== \"hidden\";\n    const parentPointer = el.parentElement && getComputedStyle(el.parentElement).cursor === \"pointer\";\n    const clickable = (tag === \"a\" && el.hasAttribute(\"href\")) || tag === \"button\" || tag === \"summary\" || formCtl ||\n      (role && CLICK_ROLES.has(role)) || el.hasAttribute(\"onclick\") || (cs.cursor === \"pointer\" && !parentPointer);\n    const heading = /^h[1-6]$/.test(tag) ? +tag[1] : (role === \"heading\" ? (+el.getAttribute(\"aria-level\") || 2) : 0);\n    if (!(text || media || clickable || heading || explicitRole || bgImage || formCtl)) continue;\n    if (boxes.length >= MAX_BOXES) { truncated = true; break; }\n    const x0 = Math.max(0, r.left), y0 = Math.max(0, r.top), x1 = Math.min(vw, r.right), y1 = Math.min(vh, r.bottom);\n    if (wantCraft) {\n      const cw = x1 - x0, ch = y1 - y0;\n      if (tag === \"canvas\" && craftCanvases.length < 64 && el.width > 0 && el.height > 0 &&\n          cs.display !== \"none\" && cs.visibility === \"visible\" && parseFloat(cs.opacity) > 0) {\n        craftCanvases.push({el, x0, y0, w: cw, h: ch});\n      } else if (tag === \"svg\" && craftSvgs.length < 32 && cw >= 80 && ch >= 80 && r.width >= 80 && r.height >= 80 &&\n          cs.display !== \"none\" && cs.visibility === \"visible\" && parseFloat(cs.opacity) > 0 &&\n          !(el.parentElement && el.parentElement.closest && el.parentElement.closest(\"svg\"))) {\n        craftSvgs.push({el, w: cw, h: ch});\n      } else if (text && craftTextFonts.length < 400 &&\n          cs.display !== \"none\" && cs.visibility === \"visible\" && parseFloat(cs.opacity) > 0) {\n        craftTextFonts.push(cs.fontFamily || \"\");\n      }\n    }\n    const cx = (x0 + x1) / 2, cy = (y0 + y1) / 2;\n    const top = deepPoint(cx, cy);\n    const onTop = !!top && (top === el || composedContains(el, top) || composedContains(top, el));\n    let p = composedParent(el), parent = -1;\n    while (p) { if (index.has(p)) { parent = index.get(p); break; } p = composedParent(p); }\n    const bg = backgroundOf(el);\n    const hide = secretInput(el);\n    const shown = hide ? \"\" : text;\n    const fullText = hide ? \"\" : (clickable || heading ? (el.innerText || el.getAttribute(\"aria-label\") || el.value || \"\")\n                                                       : text).replace(/\\s+/g, \" \").trim();\n    const b = {\n      i: boxes.length, parent, tag, role: role || null,\n      text: fullText.slice(0, TEXT_CAP), text_len: fullText.length,\n      bbox: [+x0.toFixed(1), +y0.toFixed(1), +(x1 - x0).toFixed(1), +(y1 - y0).toFixed(1)],\n      full: [+r.left.toFixed(1), +r.top.toFixed(1), +r.width.toFixed(1), +r.height.toFixed(1)],\n      vis: +(((x1 - x0) * (y1 - y0)) / (r.width * r.height)).toFixed(3),\n      clickable, heading, has_text: !!shown, media, bg_image: bgImage,\n      font_px: parseFloat(cs.fontSize) || null, font_weight: +cs.fontWeight || cs.fontWeight,\n      fg: parseColour(cs.color), bg: bg.rgb, bg_from: bg.from,\n      ...(shown ? (() => { const t = textBackgroundOf(el); return {text_bg: t.rgb, text_bg_from: t.from}; })() : {}),\n      position: fixedPos(el), on_top: onTop, overlay: inOverlay(el),\n    };\n    if (shown) b.lines = lineBoxes(el);\n    if (tag === \"img\") b.alt = hide ? \"\" : (el.getAttribute(\"alt\") || \"\").slice(0, 200);\n    if (tag === \"a\") {\n      b.href_host = (() => { try { return new URL(el.href).host; } catch (e) { return null; } })();\n      b.href = typeof el.href === \"string\" ? el.href.slice(0, 500) : null;\n    }\n    index.set(el, b.i);\n    boxes.push(b);\n   } catch (e) { skipped++; }\n  }\n  window.__visionOverlayRoots = ov.roots.map(x => x.el);\n  let liveCraft = null;\n  if (wantCraft) {\n    function lockedGlobal(name) {\n      try {\n        const d = Object.getOwnPropertyDescriptor(window, name);\n        if (d && !d.get && !d.set && !d.writable && !d.configurable && !d.enumerable) return d.value;\n      } catch (e) {}\n      return null;\n    }\n    const hsReal = lockedGlobal(\"__hsReal\");\n    const realNow = () => {\n      try {\n        if (hsReal && typeof hsReal.perfNow === \"function\") return hsReal.perfNow();\n      } catch (e) {}\n      try { return performance.now(); } catch (e) { return 0; }\n    };\n    const ct0 = realNow();\n    const vpArea = Math.max(1, Math.round(vw * vh));\n    const rawCanvasCtx = lockedGlobal(\"__hsCanvasCtx\");\n    const canvasCtx = (rawCanvasCtx instanceof WeakMap) ? rawCanvasCtx : null;\n    const rawCanvasState = lockedGlobal(\"__hsCanvasState\");\n    const canvasState = (rawCanvasState && typeof rawCanvasState === \"object\") ? rawCanvasState : null;\n    const webglBoxes = [];\n    for (let i = 0; i < craftCanvases.length; i++) {\n      const item = craftCanvases[i];\n      let kind = null;\n      try { kind = canvasCtx ? canvasCtx.get(item.el) : null; } catch (e) { kind = null; }\n      if (!kind) continue;\n      const areaShare = (item.w * item.h) / vpArea;\n      if (areaShare < 0.08) continue;\n      webglBoxes.push({\n        bbox: [+item.x0.toFixed(1), +item.y0.toFixed(1), +item.w.toFixed(1), +item.h.toFixed(1)],\n        area_share: +Math.min(1, areaShare).toFixed(4),\n        context: kind,\n        pixel_verified: false,\n        luma_sd: 0.0,\n        edge_density: 0.0,\n      });\n    }\n    webglBoxes.sort((a, b) => b.area_share - a.area_share);\n    if (webglBoxes.length > 16) webglBoxes.length = 16;\n    let webglAreaShare = 0.0;\n    if (webglBoxes.length > 0) {\n      const xsSet = new Set();\n      for (let i = 0; i < webglBoxes.length; i++) {\n        const bb = webglBoxes[i].bbox;\n        xsSet.add(bb[0]); xsSet.add(bb[0] + bb[2]);\n      }\n      const xs = [...xsSet].sort((a, b) => a - b);\n      let uArea = 0;\n      for (let i = 0; i < xs.length - 1; i++) {\n        const xa = xs[i], xb = xs[i + 1];\n        if (xb <= xa) continue;\n        const ys = [];\n        for (let j = 0; j < webglBoxes.length; j++) {\n          const bb = webglBoxes[j].bbox;\n          if (bb[0] <= xa && bb[0] + bb[2] >= xb && bb[3] > 0) ys.push([bb[1], bb[1] + bb[3]]);\n        }\n        if (!ys.length) continue;\n        ys.sort((a, b) => a[0] - b[0]);\n        let cy0 = ys[0][0], cy1 = ys[0][1], covY = 0;\n        for (let k = 1; k < ys.length; k++) {\n          if (ys[k][0] <= cy1) { if (ys[k][1] > cy1) cy1 = ys[k][1]; }\n          else { covY += cy1 - cy0; cy0 = ys[k][0]; cy1 = ys[k][1]; }\n        }\n        covY += cy1 - cy0;\n        uArea += (xb - xa) * covY;\n      }\n      webglAreaShare = +Math.min(1, uArea / vpArea).toFixed(4);\n    }\n    let svgArtCount = 0, svgArtPrimitives = 0, svgArtArea = 0;\n    const PRIM_SEL = \"path,circle,ellipse,rect,polygon,polyline,line,text,use,image\";\n    for (let i = 0; i < craftSvgs.length; i++) {\n      const item = craftSvgs[i];\n      if (svgArtPrimitives >= 1000) break;\n      let prims = 0;\n      try {\n        const nodes = item.el.querySelectorAll(PRIM_SEL);\n        const cap = Math.min(nodes.length, 200);\n        for (let j = 0; j < cap; j++) {\n          const nd = nodes[j];\n          if (nd.closest && nd.closest(\"defs\")) continue;\n          prims++;\n        }\n      } catch (e) { prims = 0; }\n      if (prims < 1) continue;\n      svgArtCount++;\n      svgArtPrimitives += prims;\n      svgArtArea += (item.w * item.h) / vpArea;\n    }\n    const svgComplexity = (svgArtCount > 0 && svgArtPrimitives > 0)\n      ? +Math.min(1,\n          0.45 * Math.min(1, Math.log1p(svgArtPrimitives) / Math.log1p(80)) +\n          0.35 * Math.min(1, svgArtCount / 3) +\n          0.20 * Math.min(1, svgArtArea / 0.25)\n        ).toFixed(4)\n      : 0.0;\n    const SYS_FONTS = new Set([\n      \"serif\", \"sans-serif\", \"monospace\", \"cursive\", \"fantasy\", \"system-ui\", \"ui-serif\", \"ui-sans-serif\",\n      \"ui-monospace\", \"ui-rounded\", \"emoji\", \"math\", \"fangsong\", \"-apple-system\", \"blinkmacsystemfont\",\n      \"segoe ui\", \"roboto\", \"helvetica\", \"helvetica neue\", \"arial\", \"times\", \"times new roman\", \"georgia\",\n      \"courier\", \"courier new\", \"verdana\", \"tahoma\", \"trebuchet ms\", \"lucida grande\", \"lucida sans unicode\",\n      \"impact\", \"comic sans ms\", \"liberation sans\", \"liberation serif\", \"liberation mono\", \"dejavu sans\",\n      \"dejavu serif\", \"dejavu sans mono\", \"noto sans\", \"ubuntu\", \"cantarell\", \"oxygen\", \"fira sans\",\n      \"droid sans\", \"apple color emoji\", \"segoe ui emoji\", \"segoe ui symbol\", \"noto color emoji\"\n    ]);\n    const loadedFonts = new Map();\n    try {\n      if (document.fonts) {\n        for (const f of document.fonts) {\n          if (!f || f.status !== \"loaded\") continue;\n          const clean = String(f.family || \"\").replace(/^[\"'\\s]+|[\"'\\s]+$/g, \"\").replace(/[\\u0000-\\u001f\\u007f-\\u009f]/g, \"\").trim();\n          if (!clean || clean.length > 64) continue;\n          if (/https?:|data:|blob:|@|[\\/\\\\]/i.test(clean)) continue;\n          const low = clean.toLowerCase();\n          if (SYS_FONTS.has(low)) continue;\n          if (!loadedFonts.has(low)) loadedFonts.set(low, clean);\n        }\n      }\n    } catch (e) {}\n    const usedFonts = [];\n    const usedFontKeys = new Set();\n    if (loadedFonts.size > 0) {\n      for (let i = 0; i < craftTextFonts.length; i++) {\n        const parts = craftTextFonts[i].split(\",\");\n        for (let j = 0; j < parts.length; j++) {\n          const fam = parts[j].replace(/^[\"'\\s]+|[\"'\\s]+$/g, \"\").trim().toLowerCase();\n          if (!fam || usedFontKeys.has(fam)) continue;\n          if (loadedFonts.has(fam)) {\n            usedFontKeys.add(fam);\n            if (usedFonts.length < 10) usedFonts.push(loadedFonts.get(fam));\n          }\n        }\n      }\n    }\n    let scrollTimelines = 0, waapiRunning = 0, cssTransformAnims = 0;\n    const hsPlay = (opts && opts.usePlayMotion) ? lockedGlobal(\"__hsPlay\") : null;\n    if (hsPlay && typeof hsPlay.liveCraftMotion === \"function\") {\n      try {\n        const pm = hsPlay.liveCraftMotion();\n        if (pm && typeof pm === \"object\") {\n          scrollTimelines = Number(pm.scroll_timelines) || 0;\n          waapiRunning = Number(pm.waapi_running) || 0;\n          cssTransformAnims = Number(pm.css_transform_anims) || 0;\n        }\n      } catch (e) {}\n    } else {\n      try {\n        const anims = document.getAnimations ? document.getAnimations() : [];\n        const lim = Math.min(anims.length, 200);\n        for (let i = 0; i < lim; i++) {\n          const a = anims[i];\n          const isScroll = !!(a.timeline && a.timeline !== document.timeline);\n          const active = isScroll || a.playState === \"running\";\n          if (!active) continue;\n          const tgt = a.effect && a.effect.target;\n          if (!tgt || !tgt.getBoundingClientRect) continue;\n          const tr = tgt.getBoundingClientRect();\n          if (tr.width < 1 || tr.height < 1 || tr.right <= 0 || tr.bottom <= 0 || tr.left >= vw || tr.top >= vh) continue;\n          const tcs = getComputedStyle(tgt);\n          if (tcs.display === \"none\" || tcs.visibility !== \"visible\" || parseFloat(tcs.opacity) <= 0) continue;\n          if (isScroll) {\n            scrollTimelines++;\n          } else {\n            const isCss = (typeof CSSAnimation !== \"undefined\" && a instanceof CSSAnimation) ||\n                          (typeof CSSTransition !== \"undefined\" && a instanceof CSSTransition);\n            if (!isCss) {\n              waapiRunning++;\n            } else {\n              let hasTr = false;\n              try {\n                const ks = a.effect.getKeyframes ? a.effect.getKeyframes() : [];\n                for (let j = 0; j < ks.length; j++) {\n                  const k = ks[j];\n                  if (\"transform\" in k || \"translate\" in k || \"scale\" in k || \"rotate\" in k ||\n                      \"clipPath\" in k || \"filter\" in k || \"opacity\" in k) { hasTr = true; break; }\n                }\n              } catch (e) {}\n              if (hasTr) cssTransformAnims++;\n            }\n          }\n        }\n      } catch (e) {}\n      try {\n        const pf = opts && opts.preFreezeMotion;\n        if (pf && typeof pf === \"object\") {\n          scrollTimelines = Math.max(scrollTimelines, Number(pf.scroll_timelines) || 0);\n          waapiRunning = Math.max(waapiRunning, Number(pf.waapi_running) || 0);\n          cssTransformAnims = Math.max(cssTransformAnims, Number(pf.css_transform_anims) || 0);\n        }\n      } catch (e) {}\n    }\n    let clockFires = 0;\n    try {\n      const hsClock = lockedGlobal(\"__hsClock\");\n      if (hsClock && typeof hsClock.stats === \"function\") clockFires = Number(hsClock.stats().fires) || 0;\n    } catch (e) { clockFires = 0; }\n    let rafAfterWebgl = 0;\n    try {\n      if (canvasState) rafAfterWebgl = Number(canvasState.rafAfterWebgl) || 0;\n    } catch (e) { rafAfterWebgl = 0; }\n    const webglAnimated = webglBoxes.length > 0 && (rafAfterWebgl >= 2 || clockFires >= 2);\n    let mScore = 0.0;\n    if (scrollTimelines > 0) mScore += Math.min(0.45, 0.25 + 0.10 * Math.min(scrollTimelines, 2));\n    if (waapiRunning > 0) mScore += Math.min(0.30, 0.15 + 0.075 * Math.min(waapiRunning, 2));\n    if (cssTransformAnims > 0) mScore += Math.min(0.25, 0.12 + 0.065 * Math.min(cssTransformAnims, 2));\n    if (webglAnimated) mScore += 0.35;\n    const probeMs = +Math.max(0, realNow() - ct0).toFixed(3);\n    liveCraft = {\n      schema_version: 1,\n      probe_ms: probeMs,\n      viewport_area_px: vpArea,\n      webgl_canvas_area_share: webglAreaShare,\n      webgl_canvas_boxes: webglBoxes,\n      verified_webgl_area_share: 0.0,\n      canvas_pixel_variance: 0.0,\n      svg_art_count: svgArtCount,\n      svg_art_primitives: svgArtPrimitives,\n      svg_art_complexity: svgComplexity,\n      custom_display_font_count: usedFontKeys.size,\n      custom_display_fonts: usedFonts,\n      motion_choreography_score: +Math.min(1, mScore).toFixed(4),\n      motion_signals: {\n        scroll_timelines: scrollTimelines,\n        waapi_running: waapiRunning,\n        css_transform_anims: cssTransformAnims,\n        webgl_animated: webglAnimated,\n      },\n    };\n  }\n  return {\n    vw, vh, dpr: window.devicePixelRatio, scroll_y: window.scrollY, on_top_rule: 2, text_cap: TEXT_CAP,\n    vv: window.visualViewport ? {w: visualViewport.width, h: visualViewport.height, scale: visualViewport.scale,\n                                 left: visualViewport.offsetLeft, top: visualViewport.offsetTop} : null,\n    client_w: document.documentElement.clientWidth,\n    boxes, truncated, skipped_errors: skipped,\n    overlay: {present: ov.roots.length > 0, share: +ov.share.toFixed(3),\n              roots: ov.roots.map(x => ({kind: x.kind, tag: x.el.tagName.toLowerCase(), id: x.el.id || null,\n                                          share: +x.share.toFixed(3), bbox: x.bbox.map(v => +v.toFixed(1))}))},\n    ...(liveCraft ? {live_craft_signals: liveCraft} : {}),\n  };\n}\n";
// ---- END EMBEDDED

const isMain = process.argv[1] && path.resolve(process.argv[1]) === url.fileURLToPath(import.meta.url);
if (isMain) {
  const argv = process.argv.slice(2);
  if (!argv.length || argv.includes('--help') || argv.includes('-h')) {
    const lines = fs.readFileSync(url.fileURLToPath(import.meta.url), 'utf8').split('\n').slice(1);
    console.log(lines.slice(0, lines.findIndex(l => !l.startsWith('//'))).map(l => l.replace(/^\/\/ ?/, '')).join('\n'));
    process.exit(argv.length ? 0 : 2);
  }
  try { await main(argv); } catch (e) {
    const errObj = formatStructuredError(e);
    if (JSON_OUT || argv.includes('--json')) console.log(JSON.stringify(errObj));
    else {
      console.error('capture-survey: ' + errObj.error);
      if (errObj.fix) console.error('Fix: ' + errObj.fix);
    }
    process.exit(e instanceof Fail ? 2 : 1);
  }
}
