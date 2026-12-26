/**
 * Unified `heatshot-runner/1` Capture-on-Miss interactive client inside `@heatshotai/cli` (E-020 S-257).
 *
 * Reuses `capture-local.ts` Playwright discovery, Linux `--no-sandbox` auto-retry, `/tmp/heatshot-*`
 * `0o700` scratch-dir cleanup, and HI-148 secret redaction — zero parallel capture helper and zero
 * new npm dependencies.
 *
 * Enforces T3 S-256 security verbatim on every Playwright context & captured frame:
 *   - `serviceWorkers: "block"` on every BrowserContext
 *   - Context-level `installMutationShield` (non-GET abort + localhost-only `--allow-read-post` 307/308 checks)
 *   - `installSecretRegistry` + `scanSecrets` + `collectSecretBoxes` + `paintSecretBoxes` + `blankSecretElementText`
 *   - Fail-closed `classifyClick` on every extracted clickable AND before executing any requested click
 *
 * Implements exact `canonical_state_key` parity with `train/sim/state_graph.py::compute_canonical_state_key`
 * (volatile DOM + 200ms idle-diff 32x32 masking, structural ARIA digest, modal signature, masked 64-bit dHash)
 * and the 3-tier deterministic branch reset ladder:
 *   - Tier 1: Fast in-place undo / sibling switch + fail-closed `canonical_state_key == from_state`
 *   - Tier 2: In-memory static GET asset cache + fresh isolated page + `play_clock.js` + short path replay
 *   - Tier 3: Full clean navigation reload fallback (preserving `--storage-state` & `--header`)
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { redactSecrets, stripControlChars } from './auth-store.js';
import { cliFetchJson } from './http.js';
import {
  cleanupHeatshotScratchDir,
  createHeatshotScratchDir,
  launchChromiumWithFallback,
  LocalCaptureError,
  recordStorageStateSecrets,
  resolvePlayClockPath,
  resolvePlaywrightCore,
} from './capture-local.js';
import {
  blankSecretElementText,
  classifyClick,
  collectRememberedSecretFields,
  collectSecretBoxes,
  enforceSafetyPolicy,
  EXTRACT_CLICKABLES_JS,
  installMutationShield,
  installSecretRegistry,
  paintSecretBoxes,
  scanSecrets,
  SECRET_INPUTS,
  type BlockedMutationEvent,
  type ClickTarget,
  type MutationShieldHandle,
} from './safety.js';

export const RUNNER_PROTOCOL = 'heatshot-runner/1' as const;
export const MAX_INLINE_WEBP_BYTES = 3 * 1024 * 1024;
export const IDLE_DIFF_CELL_PX = 32;
export const DHASH_W = 9;
export const DHASH_H = 8;
export const PLAY_CLOCK_EPOCH_MS = 1767225600000;

export const ALLOWLISTED_QUERY_PARAMS = new Set<string>([
  'tab',
  'plan',
  'billing',
  'view',
  'page',
  'step',
]);

const AD_IFRAME_HOST_PATTERNS: readonly string[] = [
  'doubleclick',
  'googlesyndication',
  'adsystem',
  'googleadservices',
  'adnxs',
  'adsrvr',
  'pubmatic',
  'rubiconproject',
  'openx',
  'criteo',
  'taboola',
  'outbrain',
  'moatads',
  'adsafeprotected',
  'doubleverify',
  '2mdn.net',
  'adroll',
  'mediavine',
  'adthrive',
];

const IAB_AD_SIZES: ReadonlyArray<readonly [number, number]> = [
  [728, 90],
  [300, 250],
  [160, 600],
  [320, 50],
  [320, 100],
  [300, 600],
  [970, 250],
  [970, 90],
  [468, 60],
  [250, 250],
  [200, 200],
  [120, 600],
  [336, 280],
  [180, 150],
  [300, 50],
  [300, 100],
  [240, 400],
];
const IAB_SIZE_TOL_PX = 4.0;

const STRUCTURAL_ARIA_ROLES = new Set<string>([
  'tab',
  'tabpanel',
  'dialog',
  'alertdialog',
  'switch',
  'checkbox',
  'radio',
  'menuitem',
  'menuitemcheckbox',
  'menuitemradio',
  'option',
  'listbox',
  'combobox',
  'treeitem',
  'accordion',
  'menu',
  'menubar',
  'tablist',
]);

const STRUCTURAL_TAGS = new Set<string>(['details', 'summary', 'dialog', 'select', 'option']);

const VIEWPORT_DIMS: Record<'desktop' | 'mobile', { width: number; height: number; isMobile: boolean; hasTouch: boolean }> = {
  desktop: { width: 1440, height: 900, isMobile: false, hasTouch: false },
  mobile: { width: 390, height: 844, isMobile: true, hasTouch: true },
};

const MAX_CACHE_ENTRY_BYTES = 1 * 1024 * 1024;
const MAX_CACHE_TOTAL_BYTES = 16 * 1024 * 1024;

export type Box4 = [number, number, number, number];

export interface DomElementRecord {
  id?: string;
  tag?: string;
  role?: string;
  kind?: string;
  text?: string | null;
  label?: string | null;
  aria_label?: string | null;
  selector?: string;
  href?: string;
  src?: string;
  nth_path?: string;
  active_tab_text?: string;
  name?: string;
  class_name?: string;
  'aria-selected'?: string | boolean | null;
  'aria-expanded'?: string | boolean | null;
  'aria-checked'?: string | boolean | null;
  'aria-pressed'?: string | boolean | null;
  'aria-live'?: string | null;
  'aria-modal'?: string | boolean | null;
  'aria-hidden'?: string | boolean | null;
  open?: string | boolean | null;
  visible?: boolean;
  fixed?: boolean;
  volatile?: boolean;
  cross_origin?: boolean;
  box_vp?: Box4;
  box?: Box4;
  opacity?: number;
  words?: number;
  attrs?: Record<string, string | number | boolean | null>;
  [key: string]: unknown;
}

export interface ClickableRecord {
  action_id: string;
  id?: string;
  selector: string;
  tag: string;
  role?: string;
  text: string;
  label?: string;
  aria_label?: string;
  box_vp: Box4;
  safe: boolean;
  reason: string;
  matched_rule: string;
  disabled?: boolean;
  visible?: boolean;
}

export interface CanonicalStateKeyBreakdown {
  state_key: string;
  canonical_pathname: string;
  canonical_query: string;
  viewport_id: string;
  scroll_bucket: number;
  structural_aria_state_digest: string;
  modal_overlay_signature: string;
  masked_visual_dhash_64: string;
  volatile_boxes: Box4[];
}

export interface ViaAction {
  type?: string;
  action_id?: string;
  selector?: string;
  text?: string;
  label?: string;
  box_vp?: Box4;
  url?: string;
  key?: string;
}

export interface WavefrontRequestItem {
  priority_mass?: number;
  from_state: string | null;
  viewport?: 'desktop' | 'mobile';
  depth?: number;
  replay_path?: ViaAction[];
  target_action: {
    type?: string;
    action_id?: string;
    selector?: string | null;
    text?: string;
    box_vp?: Box4 | null;
  };
  dwell_probe?: boolean;
}

export interface ResetTelemetry {
  tier1_hits: number;
  tier2_hits: number;
  tier3_hits: number;
  tier1_fallbacks: number;
  tier2_fallbacks: number;
  reset_verification_failures: number;
  tier2_cache_hits: number;
  tier2_cached_assets: number;
}

export interface InteractiveRunnerOptions {
  target: string;
  apiUrl: string;
  authHeader: string;
  viewports?: Array<'desktop' | 'mobile'>;
  branches?: string[];
  explore?: 'none' | 'safe_controls';
  maxStates?: number;
  maxDepth?: number;
  maxOnnxFrames?: number;
  maxClicksPerState?: number;
  maxExploreWallS?: number;
  goal?: string;
  persona?: string;
  storageStatePath?: string;
  headers?: Record<string, string>;
  maskSelectors?: string[];
  allowReadPost?: boolean;
  allowDangerousSelectors?: boolean;
  allowNoSandbox?: boolean;
  dwellProbe?: boolean;
  usePlayClock?: boolean;
  extraSecrets?: readonly string[];
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  log?: (line: string) => void;
  /** Test/diagnostic hooks (never bypass security checks). */
  disableTier1?: boolean;
  disableTier2?: boolean;
  forceUploadThresholdBytes?: number;
}

export interface InteractiveRunnerResult {
  protocol: typeof RUNNER_PROTOCOL;
  session_id: string;
  survey_id: string;
  status: string;
  simulation_id?: string | null;
  viewports: Array<'desktop' | 'mobile'>;
  states_submitted: number;
  states_captured: number;
  unexplored_branch_mass: number;
  state_budget: Record<string, unknown>;
  summary?: Record<string, unknown> | null;
  observation?: Record<string, unknown> | null;
  telemetry: ResetTelemetry;
  blocked_mutations: BlockedMutationEvent[];
  sandbox_fallback: boolean;
  cleaned_up: boolean;
  stopped_reason: string;
  wall_s: number;
  states_visited: Array<{
    state_key: string;
    viewport: string;
    parent_key: string | null;
    via_action: ViaAction | null;
    url_path: string;
    modal_signature: string;
    structural_aria_digest: string;
    dhash_64: string;
    reset_tier: number | null;
  }>;
}

// ---------------------------------------------------------------------------
// Canonical state key parity with train/sim/state_graph.py
// ---------------------------------------------------------------------------

/** Python-compatible round-half-to-even (banker's rounding) for deterministic parity. */
export function bankerRound(x: number): number {
  if (!Number.isFinite(x)) return 0;
  const f = Math.floor(x);
  const frac = x - f;
  if (Math.abs(frac - 0.5) < 1e-12) {
    return f % 2 === 0 ? f : f + 1;
  }
  return Math.round(x);
}

function pyEnsureAsciiJson(value: unknown): string {
  return JSON.stringify(value).replace(/[\u007f-\uffff]/g, (ch) => {
    const hex = ch.charCodeAt(0).toString(16).padStart(4, '0');
    return `\\u${hex}`;
  });
}

function sha256Hex(input: string): string {
  return crypto.createHash('sha256').update(input, 'utf8').digest('hex');
}

function readAttr(el: Record<string, unknown>, ...names: string[]): unknown {
  for (const n of names) {
    if (el[n] !== undefined && el[n] !== null) return el[n];
  }
  const attrs = (el.attrs ?? el.attributes) as Record<string, unknown> | undefined;
  if (attrs && typeof attrs === 'object') {
    for (const n of names) {
      if (attrs[n] !== undefined && attrs[n] !== null) return attrs[n];
    }
  }
  return undefined;
}

function normBoolAttr(val: unknown): string {
  if (val === undefined || val === null) return '';
  if (typeof val === 'boolean') return val ? 'true' : 'false';
  const s = String(val).trim().toLowerCase();
  if (s === 'true' || s === '1' || s === 'yes' || s === 'mixed') {
    return s === 'mixed' ? 'mixed' : 'true';
  }
  if (s === 'false' || s === '0' || s === 'no') return 'false';
  return s;
}

function normOpenAttr(val: unknown): string {
  if (val === undefined || val === null) return '';
  if (typeof val === 'boolean') return val ? 'true' : 'false';
  const s = String(val).trim().toLowerCase();
  if (s === '' || s === 'open' || s === 'true' || s === '1') return 'true';
  if (s === 'false' || s === '0') return 'false';
  return s;
}

function extractBox(el: Record<string, unknown>): Box4 | null {
  const raw = el.box_vp !== undefined && el.box_vp !== null ? el.box_vp : el.box;
  if (!Array.isArray(raw) || raw.length !== 4) return null;
  const nums = raw.map((v) => Number(v));
  if (!nums.every((v) => Number.isFinite(v))) return null;
  const [x0, y0, x1, y1] = nums;
  if (x1 < x0 || y1 < y0) return null;
  return [x0, y0, x1, y1];
}

function normalizeOrigin(urlOrOrigin: string | null | undefined): string | null {
  if (!urlOrOrigin || typeof urlOrOrigin !== 'string') return null;
  try {
    const u = new URL(urlOrOrigin.trim());
    if (!u.protocol || !u.host) return null;
    return `${u.protocol.toLowerCase()}//${u.host.toLowerCase()}`;
  } catch {
    return null;
  }
}

export function canonicalPathname(urlOrPath: string | null | undefined): string {
  if (!urlOrPath || typeof urlOrPath !== 'string') return '/';
  const raw = urlOrPath.trim();
  let p: string;
  if (raw.includes('://') || raw.startsWith('//')) {
    try {
      const u = new URL(raw.startsWith('//') ? `https:${raw}` : raw);
      p = u.pathname;
    } catch {
      p = raw.split('#', 1)[0].split('?', 1)[0];
    }
  } else {
    p = raw.split('#', 1)[0].split('?', 1)[0];
  }
  if (!p) return '/';
  if (!p.startsWith('/')) p = '/' + p;
  p = p.replace(/\/+/g, '/');
  if (p.length > 1 && p.endsWith('/')) p = p.slice(0, -1);
  return p;
}

function encodeQueryComponent(s: string): string {
  return encodeURIComponent(s)
    .replace(/%20/g, '+')
    .replace(/[!'()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase());
}

export function canonicalQuery(
  query: string | Record<string, unknown> | null | undefined,
  url?: string | null,
  allowlist: ReadonlySet<string> = ALLOWLISTED_QUERY_PARAMS,
): string {
  const pairs: Array<[string, string]> = [];
  let q: string | Record<string, unknown> | null | undefined = query;
  if ((q === undefined || q === null) && url) {
    try {
      const idx = url.indexOf('?');
      if (idx !== -1) {
        q = url.slice(idx + 1).split('#', 1)[0];
      }
    } catch {
      // ignore
    }
  }
  if (typeof q === 'string') {
    let s = q.trim();
    if (s.includes('?') && (s.includes('://') || s.startsWith('/'))) {
      s = s.slice(s.indexOf('?') + 1).split('#', 1)[0];
    } else if (s.startsWith('?')) {
      s = s.slice(1);
    }
    const params = new URLSearchParams(s);
    for (const [k, v] of params.entries()) {
      const kl = k.trim().toLowerCase();
      if (allowlist.has(kl) && v !== '') {
        pairs.push([kl, v.trim()]);
      }
    }
  } else if (q && typeof q === 'object') {
    for (const [k, v] of Object.entries(q)) {
      if (v === undefined || v === null) continue;
      const kl = k.trim().toLowerCase();
      if (!allowlist.has(kl)) continue;
      if (typeof v === 'boolean') {
        pairs.push([kl, v ? 'true' : 'false']);
      } else if (Array.isArray(v)) {
        for (const item of v) {
          if (item !== undefined && item !== null) {
            pairs.push([kl, String(item).trim()]);
          }
        }
      } else {
        const sv = String(v).trim();
        if (sv) pairs.push([kl, sv]);
      }
    }
  }
  pairs.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0));
  return pairs.map(([k, v]) => `${encodeQueryComponent(k)}=${encodeQueryComponent(v)}`).join('&');
}

export function scrollBucket(scrollY: number, screenH: number): number {
  const half = Math.max(1.0, 0.5 * Number(screenH));
  return bankerRound(Math.max(0.0, Number(scrollY)) / half);
}

export function isVolatileDomElement(el: Record<string, unknown>, pageOrigin?: string | null): boolean {
  if (!el || typeof el !== 'object') return false;
  if (el.volatile === true) return true;

  const tag = String(el.tag ?? '').trim().toLowerCase();
  const role = String(readAttr(el, 'role') ?? '').trim().toLowerCase();
  const ariaLive = String(readAttr(el, 'aria_live', 'aria-live') ?? '').trim().toLowerCase();

  if (tag === 'time' || role === 'timer') return true;
  if (ariaLive === 'polite' || ariaLive === 'off') return true;

  if (tag === 'iframe') {
    const src = String(readAttr(el, 'src', 'href', 'url') ?? '').trim();
    const metaStr = [src, el.selector ?? '', el.id ?? '', el.name ?? '', el.class ?? el.class_name ?? '']
      .map((v) => String(v))
      .filter(Boolean)
      .join(' ')
      .toLowerCase();
    if (AD_IFRAME_HOST_PATTERNS.some((pat) => metaStr.includes(pat))) {
      return true;
    }
    let crossOrigin = el.cross_origin as boolean | undefined | null;
    if ((crossOrigin === undefined || crossOrigin === null) && src) {
      const iframeOrigin = normalizeOrigin(src);
      const normPage = normalizeOrigin(pageOrigin);
      if (iframeOrigin !== null) {
        crossOrigin = normPage === null || iframeOrigin !== normPage;
      }
    }
    if (crossOrigin) {
      const box = extractBox(el);
      if (box) {
        const bw = box[2] - box[0];
        const bh = box[3] - box[1];
        for (const [aw, ah] of IAB_AD_SIZES) {
          if (Math.abs(bw - aw) <= IAB_SIZE_TOL_PX && Math.abs(bh - ah) <= IAB_SIZE_TOL_PX) {
            return true;
          }
        }
      }
    }
  }
  return false;
}

export function extractVolatileDomBoxes(
  domElements: readonly DomElementRecord[] | undefined,
  pageOrigin?: string | null,
): Box4[] {
  const boxes: Box4[] = [];
  for (const el of domElements ?? []) {
    if (isVolatileDomElement(el, pageOrigin)) {
      const box = extractBox(el);
      if (box) boxes.push(box);
    }
  }
  return boxes;
}

const EPHEMERAL_ID_RE = /#(?:radix-|:r[0-9a-z]+:|react-|uuid-|[0-9a-f]{8}-)/i;

function compareStringTuples(a: readonly string[], b: readonly string[]): number {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) {
    if (a[i] < b[i]) return -1;
    if (a[i] > b[i]) return 1;
  }
  return a.length - b.length;
}

export function structuralAriaStateDigest(
  domElements: readonly DomElementRecord[] | undefined,
  pageOrigin?: string | null,
): string {
  const records: string[][] = [];
  let nonVolatileIdx = 0;

  for (const el of domElements ?? []) {
    if (!el || typeof el !== 'object') continue;
    if (isVolatileDomElement(el, pageOrigin)) continue;
    const curIdx = nonVolatileIdx;
    nonVolatileIdx += 1;

    const tag = String(el.tag ?? '').trim().toLowerCase();
    const role = String(readAttr(el, 'role') ?? '').trim().toLowerCase();
    const aSel = normBoolAttr(readAttr(el, 'aria_selected', 'aria-selected', 'selected'));
    const aExp = normBoolAttr(readAttr(el, 'aria_expanded', 'aria-expanded', 'expanded'));
    const aChk = normBoolAttr(readAttr(el, 'aria_checked', 'aria-checked', 'checked'));
    const aPrs = normBoolAttr(readAttr(el, 'aria_pressed', 'aria-pressed', 'pressed'));
    const aOpn = normOpenAttr(readAttr(el, 'open'));
    let activeTab = String(readAttr(el, 'active_tab_text', 'active_tab') ?? '').trim();

    const hasStateAttr = Boolean(aSel || aExp || aChk || aPrs || aOpn || activeTab);
    if (!hasStateAttr && !STRUCTURAL_ARIA_ROLES.has(role) && !STRUCTURAL_TAGS.has(tag)) {
      continue;
    }

    let nthPath = String(readAttr(el, 'nth_path') ?? '').trim();
    if (!nthPath) {
      const sel = String(el.selector ?? '').trim();
      if (sel && !EPHEMERAL_ID_RE.test(sel)) {
        nthPath = sel;
      } else {
        nthPath = `${tag || 'el'}:${role || 'none'}:${curIdx}`;
      }
    }

    if (!activeTab && (aSel === 'true' || (tag === 'details' && aOpn === 'true'))) {
      const fallback = el.text || el.label || readAttr(el, 'aria_label', 'aria-label') || '';
      activeTab = String(fallback).trim().slice(0, 80);
    }

    records.push([tag, role, nthPath, aSel, aExp, aChk, aPrs, aOpn, activeTab.toLowerCase()]);
  }

  records.sort(compareStringTuples);
  return sha256Hex(pyEnsureAsciiJson(records));
}

export function modalOverlaySignature(
  domElements: readonly DomElementRecord[] | undefined,
  screenW = 1440,
  screenH = 900,
): string {
  const sw = Math.max(1, Math.trunc(screenW));
  const sh = Math.max(1, Math.trunc(screenH));
  const modals: Array<[string, string, number, number, number, number]> = [];

  for (const el of domElements ?? []) {
    if (!el || typeof el !== 'object') continue;
    if (el.visible === false) continue;
    if (normBoolAttr(readAttr(el, 'aria_hidden', 'aria-hidden')) === 'true') continue;

    const tag = String(el.tag ?? '').trim().toLowerCase();
    const role = String(readAttr(el, 'role') ?? '').trim().toLowerCase();
    const ariaModal = normBoolAttr(readAttr(el, 'aria_modal', 'aria-modal'));
    const openAttr = normOpenAttr(readAttr(el, 'open'));

    const isOpenModal =
      ((role === 'dialog' || role === 'alertdialog') && openAttr !== 'false') ||
      (tag === 'dialog' && openAttr === 'true') ||
      (ariaModal === 'true' && openAttr !== 'false');
    if (!isOpenModal) continue;

    const box = extractBox(el);
    let q: [number, number, number, number];
    if (!box) {
      q = [0, 0, 0, 0];
    } else {
      let [x0, y0, x1, y1] = box;
      if (Math.max(x0, y0, x1, y1) <= 1.5) {
        x0 *= sw;
        x1 *= sw;
        y0 *= sh;
        y1 *= sh;
      }
      q = [bankerRound(x0 / 8.0), bankerRound(y0 / 8.0), bankerRound(x1 / 8.0), bankerRound(y1 / 8.0)];
    }
    modals.push([tag, role, q[0], q[1], q[2], q[3]]);
  }

  if (!modals.length) return 'none';
  modals.sort((a, b) => {
    if (a[0] !== b[0]) return a[0] < b[0] ? -1 : 1;
    if (a[1] !== b[1]) return a[1] < b[1] ? -1 : 1;
    for (let i = 2; i < 6; i++) {
      if (a[i] !== b[i]) return (a[i] as number) - (b[i] as number);
    }
    return 0;
  });
  return 'modal:' + sha256Hex(pyEnsureAsciiJson(modals)).slice(0, 32);
}

export function detectIdleVolatileBoxes(
  rgbaA: Uint8Array | Uint8ClampedArray,
  rgbaB: Uint8Array | Uint8ClampedArray,
  width: number,
  height: number,
  opts: {
    cellPx?: number;
    screenW?: number;
    screenH?: number;
    pixelDiffThreshold?: number;
    changedFracThreshold?: number;
    meanDiffThreshold?: number;
  } = {},
): Box4[] {
  if (width <= 0 || height <= 0) return [];
  const c = Math.max(1, Math.trunc(opts.cellPx ?? IDLE_DIFF_CELL_PX));
  const pixelDiffThreshold = opts.pixelDiffThreshold ?? 12.0;
  const changedFracThreshold = opts.changedFracThreshold ?? 0.015;
  const meanDiffThreshold = opts.meanDiffThreshold ?? 4.0;
  const sx = opts.screenW ? opts.screenW / width : 1.0;
  const sy = opts.screenH ? opts.screenH / height : 1.0;

  const nr = Math.ceil(height / c);
  const nc = Math.ceil(width / c);
  const boxes: Box4[] = [];

  for (let row = 0; row < nr; row++) {
    const r0 = row * c;
    const r1 = Math.min(height, r0 + c);
    for (let col = 0; col < nc; col++) {
      const c0 = col * c;
      const c1 = Math.min(width, c0 + c);
      let sumDiff = 0;
      let changedCount = 0;
      const denom = (r1 - r0) * (c1 - c0);
      if (denom <= 0) continue;

      for (let y = r0; y < r1; y++) {
        let idx = (y * width + c0) * 4;
        for (let x = c0; x < c1; x++, idx += 4) {
          const dr = Math.abs(rgbaA[idx] - rgbaB[idx]);
          const dg = Math.abs(rgbaA[idx + 1] - rgbaB[idx + 1]);
          const db = Math.abs(rgbaA[idx + 2] - rgbaB[idx + 2]);
          const d = dr >= dg && dr >= db ? dr : dg >= db ? dg : db;
          sumDiff += d;
          if (d >= pixelDiffThreshold) changedCount++;
        }
      }
      const cellMean = sumDiff / denom;
      const cellFrac = changedCount / denom;
      if (cellMean >= meanDiffThreshold || cellFrac >= changedFracThreshold) {
        boxes.push([
          Math.round(c0 * sx * 100) / 100,
          Math.round(r0 * sy * 100) / 100,
          Math.round(c1 * sx * 100) / 100,
          Math.round(r1 * sy * 100) / 100,
        ]);
      }
    }
  }
  return boxes;
}

export function frameChangedShare(
  rgbaA: Uint8Array | Uint8ClampedArray,
  rgbaB: Uint8Array | Uint8ClampedArray,
  width: number,
  height: number,
  threshold = 12,
): number {
  const n = width * height;
  if (n <= 0 || rgbaA.length < n * 4 || rgbaB.length < n * 4) return 0;
  let changed = 0;
  for (let i = 0, p = 0; i < n; i++, p += 4) {
    const dr = Math.abs(rgbaA[p] - rgbaB[p]);
    const dg = Math.abs(rgbaA[p + 1] - rgbaB[p + 1]);
    const db = Math.abs(rgbaA[p + 2] - rgbaB[p + 2]);
    if (dr >= threshold || dg >= threshold || db >= threshold) changed++;
  }
  return changed / n;
}

export function maskedVisualDhash64(
  rgba: Uint8Array | Uint8ClampedArray,
  width: number,
  height: number,
  volatileBoxes: readonly Box4[] = [],
  opts: { screenW?: number; screenH?: number; maskFill?: number } = {},
): string {
  if (width <= 0 || height <= 0) return '0'.repeat(16);
  const gray = new Uint8Array(width * height);
  for (let i = 0, p = 0; i < gray.length; i++, p += 4) {
    const lum = 0.299 * rgba[p] + 0.587 * rgba[p + 1] + 0.114 * rgba[p + 2];
    const v = bankerRound(lum);
    gray[i] = v < 0 ? 0 : v > 255 ? 255 : v;
  }

  const fill = Math.max(0, Math.min(255, Math.trunc(opts.maskFill ?? 128)));
  const screenW = opts.screenW;
  const screenH = opts.screenH;
  for (const box of volatileBoxes) {
    if (!box || box.length !== 4) continue;
    const [x0, y0, x1, y1] = box;
    if (x1 <= x0 || y1 <= y0) continue;
    let px0: number;
    let px1: number;
    let py0: number;
    let py1: number;
    if (Math.max(x0, y0, x1, y1) <= 1.5) {
      px0 = x0 * width;
      px1 = x1 * width;
      py0 = y0 * height;
      py1 = y1 * height;
    } else if (screenW && screenH && (screenW !== width || screenH !== height)) {
      px0 = x0 * (width / screenW);
      px1 = x1 * (width / screenW);
      py0 = y0 * (height / screenH);
      py1 = y1 * (height / screenH);
    } else {
      px0 = x0;
      px1 = x1;
      py0 = y0;
      py1 = y1;
    }
    const c0 = Math.max(0, Math.min(width, Math.floor(px0)));
    const c1 = Math.max(0, Math.min(width, Math.ceil(px1)));
    const r0 = Math.max(0, Math.min(height, Math.floor(py0)));
    const r1 = Math.max(0, Math.min(height, Math.ceil(py1)));
    for (let r = r0; r < r1; r++) {
      gray.fill(fill, r * width + c0, r * width + c1);
    }
  }

  // Exact area-average downsample matching train/sim/state_graph.py::_box_downsample_f64
  const small = new Float64Array(DHASH_H * DHASH_W);
  for (let r = 0; r < DHASH_H; r++) {
    const yStart = (r * height) / DHASH_H;
    const yEnd = ((r + 1) * height) / DHASH_H;
    const r0 = Math.floor(yStart);
    const r1 = Math.max(r0 + 1, Math.min(height, Math.ceil(yEnd)));
    for (let c = 0; c < DHASH_W; c++) {
      const xStart = (c * width) / DHASH_W;
      const xEnd = ((c + 1) * width) / DHASH_W;
      const c0 = Math.floor(xStart);
      const c1 = Math.max(c0 + 1, Math.min(width, Math.ceil(xEnd)));
      let sum = 0;
      let cnt = 0;
      for (let y = r0; y < r1; y++) {
        const base = y * width;
        for (let x = c0; x < c1; x++) {
          sum += gray[base + x];
          cnt++;
        }
      }
      small[r * DHASH_W + c] = cnt > 0 ? sum / cnt : 0;
    }
  }

  let bits = 0n;
  for (let r = 0; r < DHASH_H; r++) {
    const rowBase = r * DHASH_W;
    for (let c = 0; c < DHASH_W - 1; c++) {
      bits = (bits << 1n) | (small[rowBase + c + 1] > small[rowBase + c] ? 1n : 0n);
    }
  }
  return bits.toString(16).padStart(16, '0');
}

export function dhashHammingDistance(hashA: string, hashB: string): number {
  const a = BigInt('0x' + hashA.trim().replace(/^0x/i, ''));
  const b = BigInt('0x' + hashB.trim().replace(/^0x/i, ''));
  let x = a ^ b;
  let count = 0;
  while (x > 0n) {
    count += Number(x & 1n);
    x >>= 1n;
  }
  return count;
}

export function computeCanonicalStateKey(params: {
  urlOrPath: string;
  viewport: string;
  scrollY: number;
  screenW: number;
  screenH: number;
  query?: string | Record<string, unknown> | null;
  domElements?: readonly DomElementRecord[];
  rgba?: Uint8Array | Uint8ClampedArray | null;
  imageWidth?: number;
  imageHeight?: number;
  dhash64?: string | null;
  structuralAriaDigest?: string | null;
  modalSignature?: string | null;
  volatileMaskBoxes?: readonly Box4[];
  pageOrigin?: string | null;
}): CanonicalStateKeyBreakdown {
  const p = canonicalPathname(params.urlOrPath);
  const q = canonicalQuery(
    params.query,
    params.urlOrPath.includes('://') || params.urlOrPath.includes('?') ? params.urlOrPath : null,
  );
  const vp = params.viewport.trim().toLowerCase();
  const sb = scrollBucket(params.scrollY, params.screenH);
  const origin = params.pageOrigin ?? normalizeOrigin(params.urlOrPath);

  const aria =
    params.structuralAriaDigest !== undefined && params.structuralAriaDigest !== null
      ? params.structuralAriaDigest
      : structuralAriaStateDigest(params.domElements, origin);
  const modal =
    params.modalSignature !== undefined && params.modalSignature !== null
      ? params.modalSignature
      : modalOverlaySignature(params.domElements, params.screenW, params.screenH);

  const allVolatile: Box4[] = [];
  for (const b of params.volatileMaskBoxes ?? []) {
    if (Array.isArray(b) && b.length === 4) {
      allVolatile.push([Number(b[0]), Number(b[1]), Number(b[2]), Number(b[3])]);
    }
  }
  allVolatile.push(...extractVolatileDomBoxes(params.domElements, origin));

  let dh: string;
  if (params.dhash64) {
    dh = params.dhash64.trim().toLowerCase().replace(/^0x/, '').padStart(16, '0');
  } else if (params.rgba && params.imageWidth && params.imageHeight) {
    dh = maskedVisualDhash64(params.rgba, params.imageWidth, params.imageHeight, allVolatile, {
      screenW: params.screenW,
      screenH: params.screenH,
    });
  } else {
    dh = '0'.repeat(16);
  }

  const preimage = `${p}|${q}|${vp}|${sb}|${aria}|${modal}|${dh}`;
  return {
    state_key: sha256Hex(preimage),
    canonical_pathname: p,
    canonical_query: q,
    viewport_id: vp,
    scroll_bucket: sb,
    structural_aria_state_digest: aria,
    modal_overlay_signature: modal,
    masked_visual_dhash_64: dh,
    volatile_boxes: allVolatile,
  };
}

// ---------------------------------------------------------------------------
// In-page DOM, clickable metadata & mask extraction scripts
// ---------------------------------------------------------------------------

const EXTRACT_STATE_DOM_JS = `(maskSelectors) => {
  const SECRET = ${JSON.stringify(SECRET_INPUTS)};
  const masks = Array.isArray(maskSelectors) ? maskSelectors.filter(Boolean) : [];
  const EPHEMERAL = /^(?:radix-|:r[0-9a-z]+:|react-|uuid-|[0-9a-f]{8}-)/i;
  const pageOrigin = window.location && window.location.origin ? window.location.origin : "";
  const isSecretEl = el => {
    try { if (window.__hsSecret && typeof window.__hsSecret.has === "function" && window.__hsSecret.has(el)) return true; } catch (x) {}
    try { if (el.matches && el.matches(SECRET)) return true; } catch (x) {}
    const t = el.tagName ? el.tagName.toLowerCase() : "";
    if (t === "input" || t === "textarea") {
      const cs = getComputedStyle(el);
      const ts = cs.getPropertyValue("-webkit-text-security") || cs.webkitTextSecurity || "none";
      if (ts && ts !== "none") return true;
    }
    return false;
  };
  const isMaskedEl = el => {
    if (!masks.length || !el || !el.matches) return false;
    for (const sel of masks) {
      try { if (el.matches(sel)) return true; } catch (x) {}
    }
    return false;
  };
  const safeTextOf = el => {
    if (isSecretEl(el) || isMaskedEl(el)) return "";
    if (!masks.length) {
      const hasSecretDesc = el.querySelector && el.querySelector(SECRET);
      if (!hasSecretDesc) return (el.innerText || "").replace(/\\s+/g, " ").trim();
    }
    const parts = [];
    const tw = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    let node;
    while ((node = tw.nextNode())) {
      let cur = node.parentElement;
      let blocked = false;
      while (cur && cur !== el.parentElement) {
        if (isSecretEl(cur) || isMaskedEl(cur)) { blocked = true; break; }
        cur = cur.parentElement;
      }
      if (!blocked && node.nodeValue) parts.push(node.nodeValue);
    }
    return parts.join(" ").replace(/\\s+/g, " ").trim();
  };
  const MAX_SEL = 256;
  const fnv1a32 = s => {
    let h = 0x811c9dc5;
    for (let i = 0; i < s.length; i++) {
      h ^= s.charCodeAt(i);
      h = Math.imul(h, 0x01000193) >>> 0;
    }
    return h.toString(16).padStart(8, "0");
  };
  const cssEscape = s => (typeof CSS !== "undefined" && CSS.escape ? CSS.escape(s) : s.replace(/[^a-zA-Z0-9_-]/g, "\\\\$&"));
  const attrEscape = s => String(s).replace(/\\\\/g, "\\\\\\\\").replace(/"/g, '\\\\"').replace(/\\n/g, "\\\\a ");
  const isUniqueSel = (sel, el) => {
    if (!sel || sel.length > MAX_SEL) return false;
    try {
      const m = document.querySelectorAll(sel);
      return m.length === 1 && m[0] === el;
    } catch (x) {
      return false;
    }
  };
  const nthSegment = cur => {
    const tag = cur.tagName.toLowerCase();
    let idx = 1;
    let sameSibs = 1;
    let sib = cur.previousElementSibling;
    while (sib) {
      if (sib.tagName === cur.tagName) { idx++; sameSibs++; }
      sib = sib.previousElementSibling;
    }
    sib = cur.nextElementSibling;
    while (sib) {
      if (sib.tagName === cur.tagName) { sameSibs++; break; }
      sib = sib.nextElementSibling;
    }
    return sameSibs === 1 ? tag : (tag + ":nth-of-type(" + idx + ")");
  };
  const nthPathOf = el => {
    const parts = [];
    let cur = el;
    while (cur && cur.nodeType === 1 && cur !== document.documentElement) {
      parts.push(nthSegment(cur));
      cur = cur.parentElement;
    }
    parts.reverse();
    const full = parts.join(">");
    if (full.length <= MAX_SEL) return full;
    const prefix = "h_" + fnv1a32(full) + ">";
    const tail = [];
    let len = prefix.length;
    for (let i = parts.length - 1; i >= 0; i--) {
      const seg = parts[i];
      const add = (tail.length ? 1 : 0) + seg.length;
      if (len + add > MAX_SEL) break;
      tail.push(seg);
      len += add;
    }
    tail.reverse();
    return (tail.length ? (prefix + tail.join(">")) : prefix).slice(0, MAX_SEL);
  };
  const selectorOf = el => {
    const id = el.id || "";
    if (id && !EPHEMERAL.test(id)) {
      const candidate = "#" + cssEscape(id);
      if (isUniqueSel(candidate, el)) return candidate;
    }
    const relParts = [];
    let cur = el;
    while (cur && cur.nodeType === 1 && cur !== document.documentElement) {
      if (cur !== el) {
        const aid = cur.id || "";
        if (aid && !EPHEMERAL.test(aid)) {
          const anchor = "#" + cssEscape(aid);
          if (anchor.length <= 128) {
            let anchorUnique = false;
            try { anchorUnique = document.querySelectorAll(anchor).length === 1; } catch (x) {}
            if (anchorUnique) {
              const chain = relParts.slice().reverse();
              const direct = anchor + ">" + chain.join(">");
              if (isUniqueSel(direct, el)) return direct;
              for (let k = 1; k <= chain.length; k++) {
                const cand = anchor + " " + chain.slice(chain.length - k).join(">");
                if (cand.length > MAX_SEL) break;
                if (isUniqueSel(cand, el)) return cand;
              }
            }
          }
        }
      }
      relParts.push(nthSegment(cur));
      cur = cur.parentElement;
    }
    relParts.reverse();
    const full = relParts.length ? ("html>" + relParts.join(">")) : (el.tagName || "div").toLowerCase();
    if (full.length <= MAX_SEL) return full;
    const tag = (el.tagName || "div").toLowerCase();
    for (const attr of ["data-testid", "data-test", "aria-controls", "name"]) {
      const v = el.getAttribute && el.getAttribute(attr);
      if (v && v.length <= 120) {
        const cand = tag + "[" + attr + '="' + attrEscape(v) + '"]';
        if (isUniqueSel(cand, el)) return cand;
      }
    }
    for (let k = 1; k <= relParts.length; k++) {
      const cand = "body " + relParts.slice(relParts.length - k).join(">");
      if (cand.length > MAX_SEL) break;
      if (isUniqueSel(cand, el)) return cand;
    }
    const maxHead = Math.min(6, Math.max(1, relParts.length - 1));
    for (let h = 2; h <= maxHead; h++) {
      const head = relParts.slice(0, h).join(">");
      for (let k = 1; k <= relParts.length - h; k++) {
        const cand = head + " " + relParts.slice(relParts.length - k).join(">");
        if (cand.length > MAX_SEL) break;
        if (isUniqueSel(cand, el)) return cand;
      }
    }
    const tail = [];
    let len = 5;
    for (let i = relParts.length - 1; i >= 0; i--) {
      const seg = relParts[i];
      const add = (tail.length ? 1 : 0) + seg.length;
      if (len + add > MAX_SEL) break;
      tail.push(seg);
      len += add;
    }
    tail.reverse();
    return tail.length ? ("body " + tail.join(">")) : tag.slice(0, MAX_SEL);
  };

  const out = [];
  const all = document.body ? document.body.querySelectorAll("*") : [];
  for (const el of all) {
    if (out.length >= 1200) break;
    const tag = el.tagName.toLowerCase();
    if (tag === "script" || tag === "style" || tag === "noscript" || tag === "link" || tag === "meta") continue;
    const cs = getComputedStyle(el);
    if (cs.display === "none" || cs.visibility === "hidden" || parseFloat(cs.opacity) === 0) continue;
    const r = el.getBoundingClientRect();
    const role = (el.getAttribute("role") || "").toLowerCase();
    const hasAriaState =
      el.hasAttribute("aria-selected") ||
      el.hasAttribute("aria-expanded") ||
      el.hasAttribute("aria-checked") ||
      el.hasAttribute("aria-pressed") ||
      el.hasAttribute("aria-modal") ||
      el.hasAttribute("aria-live") ||
      el.hasAttribute("open") ||
      tag === "dialog" ||
      tag === "details" ||
      tag === "summary" ||
      tag === "time" ||
      tag === "iframe";
    if ((r.width < 1 || r.height < 1) && !hasAriaState) continue;

    const secret = isSecretEl(el) || isMaskedEl(el);
    const rawText = secret ? "" : safeTextOf(el);
    const words = rawText ? rawText.split(/\\s+/).filter(Boolean).length : 0;
    const ariaLabel = secret ? "" : (el.getAttribute("aria-label") || "").trim();
    const src = tag === "iframe" ? (el.getAttribute("src") || "") : "";
    let crossOrigin = false;
    if (tag === "iframe" && src) {
      try { crossOrigin = new URL(src, window.location.href).origin !== pageOrigin; } catch (x) { crossOrigin = true; }
    }
    const rec = {
      id: (el.id && !EPHEMERAL.test(el.id)) ? String(el.id).slice(0, 128) : ("el_" + out.length),
      tag,
      role: role ? role.slice(0, 64) : undefined,
      text: rawText.slice(0, 120),
      aria_label: ariaLabel ? ariaLabel.slice(0, 120) : undefined,
      nth_path: nthPathOf(el),
      selector: selectorOf(el),
      box_vp: [Math.round(r.left * 100) / 100, Math.round(r.top * 100) / 100, Math.round(r.right * 100) / 100, Math.round(r.bottom * 100) / 100],
      full: [Math.round(r.left * 100) / 100, Math.round(r.top * 100) / 100, Math.round(r.width * 100) / 100, Math.round(r.height * 100) / 100],
      visible: r.width >= 1 && r.height >= 1,
      fixed: cs.position === "fixed" || cs.position === "sticky",
      opacity: Math.round((parseFloat(cs.opacity) || 1) * 1000) / 1000,
      words,
    };
    if (tag === "iframe") {
      rec.src = src.slice(0, 256);
      rec.cross_origin = crossOrigin;
      if (el.getAttribute("name")) rec.name = el.getAttribute("name").slice(0, 128);
      if (typeof el.className === "string" && el.className) rec.class_name = el.className.slice(0, 120);
    }
    for (const a of ["aria-selected", "aria-expanded", "aria-checked", "aria-pressed", "aria-live", "aria-modal", "aria-hidden"]) {
      if (el.hasAttribute(a)) rec[a] = String(el.getAttribute(a) || "").slice(0, 32);
    }
    if (el.hasAttribute("open")) rec.open = true;
    else if (tag === "dialog" || tag === "details") rec.open = false;
    if (rec["aria-selected"] === "true" && !secret && rawText) rec.active_tab_text = rawText.slice(0, 80);
    out.push(rec);
  }
  return {
    url: window.location.href,
    scroll_y: window.scrollY || document.documentElement.scrollTop || 0,
    screen_w: window.innerWidth || document.documentElement.clientWidth || 1440,
    screen_h: window.innerHeight || document.documentElement.clientHeight || 900,
    dom_elements: out,
  };
}`;

const EXTRACT_CLICKABLE_META_JS = `() => {
  const EPHEMERAL = /^(?:radix-|:r[0-9a-z]+:|react-|uuid-|[0-9a-f]{8}-)/i;
  const MAX_SEL = 256;
  const cssEscape = s => (typeof CSS !== "undefined" && CSS.escape ? CSS.escape(s) : s.replace(/[^a-zA-Z0-9_-]/g, "\\\\$&"));
  const attrEscape = s => String(s).replace(/\\\\/g, "\\\\\\\\").replace(/"/g, '\\\\"').replace(/\\n/g, "\\\\a ");
  const isUniqueSel = (sel, el) => {
    if (!sel || sel.length > MAX_SEL) return false;
    try {
      const m = document.querySelectorAll(sel);
      return m.length === 1 && m[0] === el;
    } catch (x) {
      return false;
    }
  };
  const nthSegment = cur => {
    const tag = cur.tagName.toLowerCase();
    let idx = 1;
    let sameSibs = 1;
    let sib = cur.previousElementSibling;
    while (sib) {
      if (sib.tagName === cur.tagName) { idx++; sameSibs++; }
      sib = sib.previousElementSibling;
    }
    sib = cur.nextElementSibling;
    while (sib) {
      if (sib.tagName === cur.tagName) { sameSibs++; break; }
      sib = sib.nextElementSibling;
    }
    return sameSibs === 1 ? tag : (tag + ":nth-of-type(" + idx + ")");
  };
  const selectorOf = el => {
    const id = el.id || "";
    if (id && !EPHEMERAL.test(id)) {
      const candidate = "#" + cssEscape(id);
      if (isUniqueSel(candidate, el)) return candidate;
    }
    const relParts = [];
    let cur = el;
    while (cur && cur.nodeType === 1 && cur !== document.documentElement) {
      if (cur !== el) {
        const aid = cur.id || "";
        if (aid && !EPHEMERAL.test(aid)) {
          const anchor = "#" + cssEscape(aid);
          if (anchor.length <= 128) {
            let anchorUnique = false;
            try { anchorUnique = document.querySelectorAll(anchor).length === 1; } catch (x) {}
            if (anchorUnique) {
              const chain = relParts.slice().reverse();
              const direct = anchor + ">" + chain.join(">");
              if (isUniqueSel(direct, el)) return direct;
              for (let k = 1; k <= chain.length; k++) {
                const cand = anchor + " " + chain.slice(chain.length - k).join(">");
                if (cand.length > MAX_SEL) break;
                if (isUniqueSel(cand, el)) return cand;
              }
            }
          }
        }
      }
      relParts.push(nthSegment(cur));
      cur = cur.parentElement;
    }
    relParts.reverse();
    const full = relParts.length ? ("html>" + relParts.join(">")) : (el.tagName || "div").toLowerCase();
    if (full.length <= MAX_SEL) return full;
    const tag = (el.tagName || "div").toLowerCase();
    for (const attr of ["data-testid", "data-test", "aria-controls", "name"]) {
      const v = el.getAttribute && el.getAttribute(attr);
      if (v && v.length <= 120) {
        const cand = tag + "[" + attr + '="' + attrEscape(v) + '"]';
        if (isUniqueSel(cand, el)) return cand;
      }
    }
    for (let k = 1; k <= relParts.length; k++) {
      const cand = "body " + relParts.slice(relParts.length - k).join(">");
      if (cand.length > MAX_SEL) break;
      if (isUniqueSel(cand, el)) return cand;
    }
    const maxHead = Math.min(6, Math.max(1, relParts.length - 1));
    for (let h = 2; h <= maxHead; h++) {
      const head = relParts.slice(0, h).join(">");
      for (let k = 1; k <= relParts.length - h; k++) {
        const cand = head + " " + relParts.slice(relParts.length - k).join(">");
        if (cand.length > MAX_SEL) break;
        if (isUniqueSel(cand, el)) return cand;
      }
    }
    const tail = [];
    let len = 5;
    for (let i = relParts.length - 1; i >= 0; i--) {
      const seg = relParts[i];
      const add = (tail.length ? 1 : 0) + seg.length;
      if (len + add > MAX_SEL) break;
      tail.push(seg);
      len += add;
    }
    tail.reverse();
    return tail.length ? ("body " + tail.join(">")) : tag.slice(0, MAX_SEL);
  };
  const nodes = document.querySelectorAll("a[href], button, summary, details, input, textarea, [role], [aria-controls], [aria-expanded], [aria-pressed], [data-hs-explore], [contenteditable]");
  const out = [];
  for (const el of nodes) {
    const r = el.getBoundingClientRect();
    if (r.width < 1 || r.height < 1) continue;
    const cs = getComputedStyle(el);
    const visible = cs.display !== "none" && cs.visibility !== "hidden" && parseFloat(cs.opacity) > 0;
    const disabled = Boolean(el.disabled) || el.getAttribute("aria-disabled") === "true";
    out.push({
      id: (el.id && !EPHEMERAL.test(el.id)) ? String(el.id).slice(0, 128) : "",
      selector: selectorOf(el),
      box_vp: [Math.round(r.left * 100) / 100, Math.round(r.top * 100) / 100, Math.round(r.right * 100) / 100, Math.round(r.bottom * 100) / 100],
      full: [Math.round(r.left * 100) / 100, Math.round(r.top * 100) / 100, Math.round(r.width * 100) / 100, Math.round(r.height * 100) / 100],
      visible,
      disabled,
      aria_selected: el.getAttribute("aria-selected"),
    });
  }
  return out;
}`;

const EXTRACT_CLICKABLES_ATOMIC_JS = `() => ({
  targets: (${EXTRACT_CLICKABLES_JS})(),
  metas: (${EXTRACT_CLICKABLE_META_JS})(),
})`;

// (Mask extraction runs inline inside capturePageState via page.evaluate fn)

// ---------------------------------------------------------------------------
// Canvas helper for PNG->WebP Q75 encoding + RGBA decode (zero npm deps)
// ---------------------------------------------------------------------------

interface DecodedFrame {
  webpBuf: Buffer;
  rgba: Uint8Array;
  width: number;
  height: number;
}

class BrowserCanvasHelper {
  private page: any = null;

  constructor(private readonly browser: any) {}

  private async ensurePage(): Promise<any> {
    if (!this.page) {
      this.page = await this.browser.newPage();
    }
    return this.page;
  }

  async decodeAndEncodeWebp(
    imageBuf: Buffer,
    inputMime: 'image/png' | 'image/webp' | 'image/jpeg' = 'image/png',
    quality = 0.75,
  ): Promise<DecodedFrame> {
    const p = await this.ensurePage();
    const res = await p.evaluate(
      async ({ src, q }: { src: string; q: number }) => {
        const im = new Image();
        im.src = src;
        await im.decode();
        const c = document.createElement('canvas');
        c.width = im.naturalWidth;
        c.height = im.naturalHeight;
        const g = c.getContext('2d')!;
        g.drawImage(im, 0, 0);
        const imgData = g.getImageData(0, 0, c.width, c.height);
        const webpDataUrl = c.toDataURL('image/webp', q);
        // Pack raw RGBA bytes via base64 chunked to avoid call-stack overflow
        const bytes = imgData.data;
        let bin = '';
        const chunk = 0x8000;
        for (let i = 0; i < bytes.length; i += chunk) {
          bin += String.fromCharCode(...bytes.subarray(i, i + chunk));
        }
        return {
          width: c.width,
          height: c.height,
          webpB64: webpDataUrl.split(',')[1] || '',
          rgbaB64: btoa(bin),
        };
      },
      { src: `data:${inputMime};base64,${imageBuf.toString('base64')}`, q: quality },
    );
    return {
      width: res.width,
      height: res.height,
      webpBuf: Buffer.from(res.webpB64, 'base64'),
      rgba: new Uint8Array(Buffer.from(res.rgbaB64, 'base64')),
    };
  }

  async close(): Promise<void> {
    if (this.page) {
      try {
        await this.page.close();
      } catch {
        // ignore
      }
      this.page = null;
    }
  }
}

// ---------------------------------------------------------------------------
// HTTP helpers (POST / GET / DELETE / signed upload link fallback)
// ---------------------------------------------------------------------------

interface RunnerHttpResponse {
  ok: boolean;
  status: number;
  statusText: string;
  text: string;
  data: any;
}

async function runnerFetchJson(
  url: string,
  opts: {
    method: 'GET' | 'POST' | 'DELETE';
    headers?: Record<string, string>;
    body?: unknown;
    timeoutMs?: number;
    extraSecrets?: readonly string[];
  },
): Promise<RunnerHttpResponse> {
  // Reuse cliFetchJson so runner API requests enforce redirect:'manual', validateServiceUrl,
  // HTTPS downgrade blocking, and cross-origin 307/308 & credential-header refusal (F-3d03f20f1b).
  const res = await cliFetchJson(url, {
    method: opts.method,
    headers: opts.headers,
    body: opts.body,
    timeoutMs: opts.timeoutMs ?? 60_000,
    extraSecrets: opts.extraSecrets,
  });
  return {
    ok: res.ok,
    status: res.status,
    statusText: res.statusText,
    text: res.text,
    data: res.data,
  };
}

async function uploadFrameViaSignedLink(
  apiUrl: string,
  uploadBase: string,
  authHeader: string,
  frameBytes: Buffer,
  extraSecrets: readonly string[],
): Promise<string> {
  const linkUrl = uploadBase.startsWith('http://') || uploadBase.startsWith('https://')
    ? uploadBase
    : `${apiUrl.replace(/\/+$/, '')}${uploadBase.startsWith('/') ? '' : '/'}${uploadBase}`;
  const linkRes = await runnerFetchJson(linkUrl, {
    method: 'POST',
    headers: { authorization: authHeader },
    body: { file_type: 'webp' },
    timeoutMs: 30_000,
    extraSecrets,
  });
  if (!linkRes.ok || !linkRes.data?.upload_url || !linkRes.data?.upload_id) {
    throw new Error(
      redactSecrets(
        `Failed to open signed frame upload link (${linkRes.status}): ${linkRes.text.slice(0, 200)}`,
        extraSecrets,
      ),
    );
  }
  const uploadUrl = String(linkRes.data.upload_url);
  const uploadId = String(linkRes.data.upload_id);
  const putRes = await fetch(uploadUrl, {
    method: 'PUT',
    headers: { 'content-type': 'image/webp' },
    body: new Uint8Array(frameBytes),
    signal: AbortSignal.timeout(30_000),
  });
  if (!putRes.ok) {
    throw new Error(redactSecrets(`Signed frame PUT failed (${putRes.status})`, [...extraSecrets, uploadUrl]));
  }
  return uploadId;
}

// ---------------------------------------------------------------------------
// Per-viewport state & 3-tier deterministic branch reset ladder
// ---------------------------------------------------------------------------

interface CachedAsset {
  status: number;
  headers: Record<string, string>;
  body: Buffer;
}

interface LocalStateSnapshot {
  stateKey: string;
  canonical: CanonicalStateKeyBreakdown;
  activeTabSelectors: string[];
  modalSignature: string;
  replayPath: ViaAction[];
}

interface LastTransition {
  fromState: string;
  toState: string;
  action: ViaAction;
  targetRole: string;
  targetTag: string;
  hasAriaExpanded: boolean;
  hasAriaPressed: boolean;
}

interface ViewportRunnerSession {
  viewport: 'desktop' | 'mobile';
  context: any;
  page: any;
  shield: MutationShieldHandle;
  assetCache: Map<string, CachedAsset>;
  assetCacheBytes: number;
  idleVolatileBoxes: Box4[];
  rootClockMs: number;
  currentStateKey: string | null;
  stateSnapshots: Map<string, LocalStateSnapshot>;
  lastTransition: LastTransition | null;
  blockedMutations: BlockedMutationEvent[];
}

function matchesDeclaredBranch(target: ClickTarget, selector: string, branches: readonly string[]): boolean {
  if (!branches.length) return false;
  const haystacks = [
    selector,
    target.text ?? '',
    target.aria_label ?? '',
    target.title ?? '',
    target.value ?? '',
  ]
    .map((s) => s.toLowerCase())
    .filter(Boolean);
  for (const br of branches) {
    const needle = br.trim().toLowerCase();
    if (!needle) continue;
    if (haystacks.some((h) => h.includes(needle))) return true;
  }
  return false;
}

function stableActionId(selector: string, role: string, text: string, idx: number): string {
  const sig = `${selector}|${role}|${text.slice(0, 60)}`;
  const h = sha256Hex(sig).slice(0, 12);
  return `act_${h}_${idx}`;
}

async function settlePage(page: any, ms = 120, usePlayClock = false): Promise<void> {
  if (usePlayClock) {
    try {
      await page.evaluate((deltaMs: number) => {
        const clk = (window as any).__hsClock;
        if (clk && typeof clk.tickTo === 'function') {
          if (clk.mode === 'load' && typeof clk.start === 'function') clk.start();
          clk.tickTo(clk.now + deltaMs);
        }
      }, ms);
    } catch {
      // ignore if page navigated or clock absent
    }
  }
  await new Promise((r) => setTimeout(r, Math.min(ms, 80)));
  try {
    await page.evaluate(
      () =>
        new Promise<void>((resolve) => {
          const realRaf = (window as any).__hsReal?.raf ?? window.requestAnimationFrame.bind(window);
          const realSetTimeout =
            (window as any).__hsReal?.setTimeout ?? window.setTimeout.bind(window);
          let done = false;
          const finish = () => {
            if (!done) {
              done = true;
              resolve();
            }
          };
          realSetTimeout(finish, 60);
          realRaf(() => realRaf(finish));
        }),
    );
  } catch {
    // ignore
  }
}

async function advanceVirtualOrRealDwell(page: any, deltaMs: number, usePlayClock: boolean): Promise<void> {
  if (usePlayClock) {
    const ticked = await page
      .evaluate((ms: number) => {
        const clk = (window as any).__hsClock;
        if (clk && typeof clk.tickTo === 'function') {
          if (clk.mode === 'load' && typeof clk.start === 'function') clk.start();
          clk.tickTo(clk.now + ms);
          return true;
        }
        return false;
      }, deltaMs)
      .catch(() => false);
    if (ticked) {
      await settlePage(page, 20, false);
      return;
    }
  }
  await new Promise((r) => setTimeout(r, deltaMs));
}

async function settleToRootClock(page: any, rootClockMs: number, usePlayClock: boolean): Promise<void> {
  const initialMs = Math.min(120, Math.max(0, Math.round(rootClockMs)));
  await settlePage(page, initialMs, usePlayClock);
  const remaining = Math.max(0, Math.round(rootClockMs) - initialMs);
  if (remaining > 0) {
    await advanceVirtualOrRealDwell(page, remaining, usePlayClock);
  }
}

function loadPlayClockSource(cwd: string): string | null {
  const p = resolvePlayClockPath(cwd);
  if (!p) return null;
  try {
    return fs.readFileSync(p, 'utf8').replaceAll('__EPOCH__', String(PLAY_CLOCK_EPOCH_MS));
  } catch {
    return null;
  }
}

async function capturePageState(params: {
  browser: any;
  canvas: BrowserCanvasHelper;
  page: any;
  viewport: 'desktop' | 'mobile';
  idleVolatileBoxes: readonly Box4[];
  maskSelectors: readonly string[];
  branches: readonly string[];
  allowDangerousSelectors: boolean;
}): Promise<{
  url: string;
  urlPath: string;
  query: string;
  scrollY: number;
  screenW: number;
  screenH: number;
  domElements: DomElementRecord[];
  clickables: ClickableRecord[];
  activeTabSelectors: string[];
  webpBuf: Buffer;
  rgba: Uint8Array;
  width: number;
  height: number;
  canonical: CanonicalStateKeyBreakdown;
}> {
  const { browser, canvas, page, viewport, idleVolatileBoxes, maskSelectors, branches, allowDangerousSelectors } =
    params;

  // 1. ADR 0045 secret scan + collection across all frames
  await scanSecrets(page);
  const secretBoxes = await collectSecretBoxes(page);
  const rememberedFields = await collectRememberedSecretFields(page);

  // 2. Collect --mask selector boxes [left, top, width, height] -> paint [x0, y0, x1, y1]
  const maskLtwh: Box4[] = maskSelectors.length
    ? await page
        .evaluate((selectors: string[]) => {
          if (!Array.isArray(selectors) || !selectors.length) return [];
          const out: Array<[number, number, number, number]> = [];
          function deepAll(root: any, acc: any[]) {
            if (!root || !root.querySelectorAll) return acc;
            for (const el of root.querySelectorAll('*')) {
              acc.push(el);
              if (el.shadowRoot) deepAll(el.shadowRoot, acc);
            }
            return acc;
          }
          const nodes = document.body ? deepAll(document.body, []) : [];
          for (const el of nodes) {
            if (!el.matches) continue;
            let matched = false;
            for (const sel of selectors) {
              try {
                if (el.matches(sel)) {
                  matched = true;
                  break;
                }
              } catch {
                // ignore invalid selector
              }
            }
            if (!matched) continue;
            const r = el.getBoundingClientRect();
            if (r.width > 0 && r.height > 0) {
              out.push([r.left, r.top, r.width, r.height]);
            }
          }
          return out;
        }, [...maskSelectors])
        .catch(() => [])
    : [];
  const maskPaintBoxes: Box4[] = maskLtwh.map(([l, t, w, h]) => [l, t, l + w, t + h]);
  const allPaintBoxes: Box4[] = [...secretBoxes, ...maskPaintBoxes];

  // 3. Screenshot -> ADR 0045 paintSecretBoxes on lossless PNG -> decode RGBA for dHash & encode WebP Q75
  const rawPng: Buffer = await page.screenshot({ type: 'png' });
  const vs = page.viewportSize() ?? VIEWPORT_DIMS[viewport];
  const paintedPng =
    allPaintBoxes.length > 0
      ? await paintSecretBoxes(browser, rawPng, 'png', allPaintBoxes, {
          dpr: 1,
          viewport: vs,
        })
      : rawPng;
  const decoded = await canvas.decodeAndEncodeWebp(paintedPng, 'image/png', 0.75);
  const webpBuf = decoded.webpBuf;

  // 4. Extract DOM + clickables (atomic single-evaluate snapshot), then apply ADR 0045 DOM text nulling & fail-closed classifyClick
  const domSnap = await page.evaluate(
    `(${EXTRACT_STATE_DOM_JS})(${JSON.stringify([...maskSelectors])})`,
  );
  const atomicClickables: {
    targets: ClickTarget[];
    metas: Array<{
      id: string;
      selector: string;
      box_vp: Box4;
      visible: boolean;
      disabled: boolean;
      aria_selected: string | null;
    }>;
  } = await page.evaluate(`(${EXTRACT_CLICKABLES_ATOMIC_JS})()`);
  const rawClickTargets = atomicClickables?.targets ?? [];
  const rawClickMeta = atomicClickables?.metas ?? [];

  const scrubbedDomRaw = blankSecretElementText(
    domSnap.dom_elements as DomElementRecord[],
    rememberedFields,
    maskLtwh,
  );
  const scrubbedDom: DomElementRecord[] = scrubbedDomRaw.map((el) => {
    const { full: _drop, ...rest } = el;
    return rest;
  });

  const clickables: ClickableRecord[] = [];
  const activeTabSelectors: string[] = [];
  const count = Math.min(rawClickTargets.length, rawClickMeta.length);
  for (let i = 0; i < count; i++) {
    if (clickables.length >= 500) break;
    const t = rawClickTargets[i];
    const m = rawClickMeta[i];
    if (!m.visible || m.disabled) continue;
    const isExplicitBranch = matchesDeclaredBranch(t, m.selector, branches);
    const enrichedTarget: ClickTarget = {
      ...t,
      selector: m.selector,
      explicit_branch: isExplicitBranch,
    };
    const decision = classifyClick(enrichedTarget, {
      runnerKind: 'cli',
      safetyMode: 'safe_ui_only',
      allowDangerousSelectors,
    });
    if ((t.role ?? '').toLowerCase() === 'tab' && m.aria_selected === 'true') {
      activeTabSelectors.push(m.selector);
    }
    const labelText = (t.text || t.aria_label || t.title || '').slice(0, 120);
    clickables.push({
      action_id: stableActionId(m.selector, t.role || '', labelText, i),
      ...(m.id ? { id: m.id.slice(0, 128) } : {}),
      selector: m.selector,
      tag: (t.tag || 'div').toLowerCase(),
      ...(t.role ? { role: t.role.slice(0, 64) } : {}),
      text: labelText,
      ...(t.aria_label ? { aria_label: t.aria_label.slice(0, 120) } : {}),
      box_vp: m.box_vp,
      safe: decision.allowed === true,
      reason: String(decision.reason || '').slice(0, 256),
      matched_rule: String(decision.matched_rule || '').slice(0, 128),
      disabled: false,
      visible: true,
    });
  }

  const pageUrl: string = String(domSnap.url || page.url() || '/');
  const urlPath = canonicalPathname(pageUrl);
  const query = canonicalQuery(undefined, pageUrl);
  const scrollY = Number(domSnap.scroll_y || 0);
  const screenW = Math.trunc(Number(domSnap.screen_w || vs.width));
  const screenH = Math.trunc(Number(domSnap.screen_h || vs.height));

  const canonical = computeCanonicalStateKey({
    urlOrPath: pageUrl,
    viewport,
    scrollY,
    screenW,
    screenH,
    query,
    domElements: scrubbedDom,
    rgba: decoded.rgba,
    imageWidth: decoded.width,
    imageHeight: decoded.height,
    volatileMaskBoxes: idleVolatileBoxes,
  });

  return {
    url: pageUrl,
    urlPath,
    query,
    scrollY,
    screenW,
    screenH,
    domElements: scrubbedDom,
    clickables,
    activeTabSelectors,
    webpBuf,
    rgba: decoded.rgba,
    width: decoded.width,
    height: decoded.height,
    canonical,
  };
}

async function classifySelectorOnLivePage(
  page: any,
  selector: string,
  branches: readonly string[],
  allowDangerousSelectors: boolean,
): Promise<{
  allowed: boolean;
  reason: string;
  matched_rule: string;
  target?: ClickTarget;
}> {
  const atomic: {
    targets: ClickTarget[];
    metas: Array<{ selector: string; visible: boolean; disabled: boolean }>;
  } = await page.evaluate(`(${EXTRACT_CLICKABLES_ATOMIC_JS})()`);
  const targets = atomic?.targets ?? [];
  const metas = atomic?.metas ?? [];
  const n = Math.min(targets.length, metas.length);
  for (let i = 0; i < n; i++) {
    if (metas[i].selector === selector) {
      const t = targets[i];
      const explicitBranch = matchesDeclaredBranch(t, selector, branches);
      const decision = classifyClick(
        { ...t, selector, explicit_branch: explicitBranch },
        { runnerKind: 'cli', safetyMode: 'safe_ui_only', allowDangerousSelectors },
      );
      return { ...decision, target: t };
    }
  }
  // Fallback: inspect element directly if matched by CSS selector
  const directTarget = await page
    .evaluate(
      ({ sel, secretSel }: { sel: string; secretSel: string }) => {
        const el = document.querySelector(sel) as any;
        if (!el) return null;
        const r = el.getBoundingClientRect();
        if (r.width < 1 || r.height < 1) return null;
        const tag = el.tagName.toLowerCase();
        const role = (el.getAttribute('role') || '').toLowerCase();
        const type = (el.getAttribute('type') || '').toLowerCase();
        let secret = false;
        try {
          if ((window as any).__hsSecret?.has?.(el)) secret = true;
          if (el.closest?.(secretSel)) secret = true;
        } catch {
          // ignore
        }
        return {
          tag,
          role,
          type,
          text: secret ? '' : (el.innerText || '').replace(/\s+/g, ' ').trim(),
          aria_label: secret ? '' : el.getAttribute('aria-label') || '',
          title: secret ? '' : el.getAttribute('title') || '',
          value: '',
          href: el.getAttribute('href') || '',
          resolved_href: tag === 'a' && typeof el.href === 'string' ? el.href : '',
          page_url: window.location.href,
          aria_controls: el.getAttribute('aria-controls') || '',
          aria_expanded: el.getAttribute('aria-expanded'),
          aria_pressed: el.getAttribute('aria-pressed'),
          in_form: Boolean(el.closest?.('form')) || Boolean(el.getAttribute('form')),
          form: el.getAttribute('form') || '',
          form_context: '',
          has_data_hs_explore:
            el.hasAttribute('data-hs-explore') && (el.getAttribute('data-hs-explore') || '').toLowerCase() !== 'false',
          ui_kind: '',
          is_contenteditable: Boolean(el.isContentEditable),
          formaction: el.getAttribute('formaction') || '',
          action_kind: 'click',
        };
      },
      { sel: selector, secretSel: SECRET_INPUTS },
    )
    .catch(() => null);
  if (!directTarget) {
    return {
      allowed: false,
      reason: `Selector '${selector}' not found or invisible on live DOM`,
      matched_rule: 'runner:selector_missing',
    };
  }
  const explicitBranch = matchesDeclaredBranch(directTarget, selector, branches);
  const decision = classifyClick(
    { ...directTarget, selector, explicit_branch: explicitBranch },
    { runnerKind: 'cli', safetyMode: 'safe_ui_only', allowDangerousSelectors },
  );
  return { ...decision, target: directTarget };
}

async function safeClickSelector(
  page: any,
  selector: string,
  branches: readonly string[],
  allowDangerousSelectors: boolean,
  usePlayClock: boolean,
): Promise<{ ok: boolean; target?: ClickTarget; reason?: string }> {
  const verdict = await classifySelectorOnLivePage(page, selector, branches, allowDangerousSelectors);
  if (!verdict.allowed) {
    return { ok: false, reason: `${verdict.matched_rule}: ${verdict.reason}` };
  }
  try {
    await page.locator(selector).first().click({ timeout: 5_000 });
    await settlePage(page, 120, usePlayClock);
    return { ok: true, target: verdict.target };
  } catch (err) {
    return { ok: false, reason: err instanceof Error ? err.message.split('\n')[0] : String(err) };
  }
}

function isLoopbackHostname(hostname: string): boolean {
  const h = hostname.toLowerCase();
  return h === 'localhost' || h === '127.0.0.1' || h === '[::1]' || h === '::1';
}

const REDIRECT_STATUS_CODES = new Set([301, 302, 303, 307, 308]);
const MAX_HEADER_ROUTE_REDIRECTS = 5;

/**
 * Scope user `--header` values strictly to requests matching `targetUrl`'s exact http(s) origin
 * via `context.route` using `route.fetch({ maxRedirects: 0 })` so Chromium NEVER carries
 * CDP-overridden `--header` values across cross-origin 301/302/303/307/308 redirects
 * (`img`, `iframe`, `fetch`, top-level `document`), while non-GET requests fall through to
 * `installMutationShield` (E-047 S-317, F-80cc0f56fb).
 */
export async function installOriginScopedHeaders(
  context: { route(pattern: string, handler: (route: any) => Promise<void> | void): Promise<void> },
  targetUrl: string,
  headers?: Record<string, string>,
): Promise<void> {
  if (!headers || Object.keys(headers).length === 0) return;
  let targetOrigin: string | null = null;
  let targetIsLoopback = false;
  try {
    const parsed = new URL(targetUrl);
    if ((parsed.protocol === 'http:' || parsed.protocol === 'https:') && parsed.origin !== 'null') {
      targetOrigin = parsed.origin;
      targetIsLoopback = isLoopbackHostname(parsed.hostname);
    }
  } catch {
    return;
  }
  if (!targetOrigin) return;

  const customLower = new Set(Object.keys(headers).map((k) => k.toLowerCase()));
  const mergeCustomHeaders = (base: Record<string, string>): Record<string, string> => {
    const merged: Record<string, string> = { ...base };
    const lowerToKey = new Map<string, string>(Object.keys(merged).map((k) => [k.toLowerCase(), k]));
    for (const [k, v] of Object.entries(headers)) {
      const prev = lowerToKey.get(k.toLowerCase());
      if (prev && prev !== k) delete merged[prev];
      merged[k] = v;
    }
    return merged;
  };
  const stripCrossOriginHeaders = (base: Record<string, string>): Record<string, string> => {
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(base)) {
      const lk = k.toLowerCase();
      if (
        customLower.has(lk) ||
        lk === 'host' ||
        lk === 'authorization' ||
        lk === 'cookie' ||
        lk === 'proxy-authorization'
      ) {
        continue;
      }
      out[k] = v;
    }
    return out;
  };
  const isMainFrameNavigation = (req: any): boolean => {
    if (typeof req.isNavigationRequest !== 'function' || !req.isNavigationRequest()) return false;
    try {
      const frame = typeof req.frame === 'function' ? req.frame() : null;
      return !frame || (typeof frame.parentFrame === 'function' && frame.parentFrame() === null);
    } catch {
      return true;
    }
  };

  await context.route('**/*', async (route: any) => {
    const req = route.request();
    const method = String(req.method() || 'GET').toUpperCase();
    // Non-GET/HEAD/OPTIONS requests ALWAYS fall through without header overrides to installMutationShield
    // (which aborts mutations or handles allowReadPost with hop-scoped targetHeaders).
    if (method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS') {
      await route.fallback();
      return;
    }

    let reqParsed: URL | null = null;
    try {
      const p = new URL(req.url());
      if ((p.protocol === 'http:' || p.protocol === 'https:') && p.origin !== 'null') {
        reqParsed = p;
      }
    } catch {
      reqParsed = null;
    }
    if (!reqParsed) {
      await route.fallback();
      return;
    }

    const baseHeaders: Record<string, string> = typeof req.headers === 'function' ? { ...req.headers() } : {};

    if (reqParsed.origin === targetOrigin) {
      if (typeof route.fetch !== 'function') {
        await route.fallback({ headers: mergeCustomHeaders(baseHeaders) });
        return;
      }
      try {
        const merged = mergeCustomHeaders(baseHeaders);
        const stripped = stripCrossOriginHeaders(baseHeaders);
        let curUrl = req.url();
        let curMethod = method;
        let resp = await route.fetch({
          url: curUrl,
          method: curMethod,
          headers: merged,
          maxRedirects: 0,
        });

        for (let hop = 0; hop < MAX_HEADER_ROUTE_REDIRECTS && REDIRECT_STATUS_CODES.has(resp.status()); hop += 1) {
          // For top-level document navigations, fulfilling the 3xx directly lets Chromium update
          // window.location and issue a fresh request intercepted cleanly by context.route (no injected headers).
          if (isMainFrameNavigation(req)) break;
          const respHeaders = typeof resp.headers === 'function' ? resp.headers() : {};
          const locKey = Object.keys(respHeaders).find((k) => k.toLowerCase() === 'location');
          const loc = locKey ? respHeaders[locKey] : '';
          if (!loc) break;
          let nextParsed: URL;
          try {
            nextParsed = new URL(loc, curUrl);
          } catch {
            break;
          }
          curUrl = nextParsed.href;
          if ((resp.status() === 301 || resp.status() === 302 || resp.status() === 303) && curMethod !== 'HEAD') {
            curMethod = 'GET';
          }
          const sameOrigin =
            (nextParsed.protocol === 'http:' || nextParsed.protocol === 'https:') &&
            nextParsed.origin === targetOrigin;
          resp = await route.fetch({
            url: curUrl,
            method: curMethod,
            headers: sameOrigin ? merged : stripped,
            maxRedirects: sameOrigin ? 0 : MAX_HEADER_ROUTE_REDIRECTS,
          });
          if (!sameOrigin) break;
        }
        await route.fulfill({ response: resp });
        return;
      } catch {
        await route.abort();
        return;
      }
    }

    // When targetOrigin is loopback and fulfilled via route.fetch above, Chrome 149 treats the fulfilled
    // document as unknown IP-space for Private Network Access; fetch sibling loopback safe GETs without
    // any injected/auth headers so legitimate localhost cross-port subresources keep working cleanly.
    if (targetIsLoopback && isLoopbackHostname(reqParsed.hostname) && typeof route.fetch === 'function') {
      try {
        const resp = await route.fetch({
          url: req.url(),
          method,
          headers: stripCrossOriginHeaders(baseHeaders),
          maxRedirects: MAX_HEADER_ROUTE_REDIRECTS,
        });
        await route.fulfill({ response: resp });
        return;
      } catch {
        await route.abort();
        return;
      }
    }

    await route.fallback();
  });
}

export async function createIsolatedContextAndPage(params: {
  browser: any;
  viewport: 'desktop' | 'mobile';
  targetUrl: string;
  storageStatePath?: string;
  headers?: Record<string, string>;
  allowReadPost: boolean;
  playClockSrc: string | null;
  onBlocked: (evt: BlockedMutationEvent) => void;
  assetCache?: Map<string, CachedAsset> | null;
  onCacheHit?: () => void;
}): Promise<{ context: any; page: any; shield: MutationShieldHandle }> {
  const dims = VIEWPORT_DIMS[params.viewport];
  const ctxOpts: Record<string, unknown> = {
    viewport: { width: dims.width, height: dims.height },
    deviceScaleFactor: 1,
    isMobile: dims.isMobile,
    hasTouch: dims.hasTouch,
    serviceWorkers: 'block',
    acceptDownloads: false,
    ...(params.storageStatePath ? { storageState: params.storageStatePath } : {}),
  };
  const context = await params.browser.newContext(ctxOpts);
  const page = await context.newPage();

  // Install ADR 0045 secret registry BEFORE any page scripts run
  await installSecretRegistry(page);
  if (params.playClockSrc) {
    await context.addInitScript(params.playClockSrc);
  }

  // Install context-level non-GET Network Mutation Shield FIRST so it sits below the header
  // route on Playwright's LIFO context.route stack. Pass targetHeaders for hop-0-only allowReadPost injection.
  const shield = await installMutationShield(page, {
    runnerKind: 'cli',
    allowReadPost: params.allowReadPost,
    pageUrl: params.targetUrl,
    action: 'abort',
    onBlocked: params.onBlocked,
    targetHeaders: params.headers,
  });

  // Register exact-origin --header injection AFTER installMutationShield using route.fetch(maxRedirects:0)
  // for safe methods (zero cross-origin redirect header leakage) and route.fallback() for non-GETs.
  await installOriginScopedHeaders(context, params.targetUrl, params.headers);

  // For Tier 2 cached-asset fresh page: register page.route ONLY for GET cache hits;
  // every non-GET and every cache miss calls route.fallback() -> reaches context-level mutation shield!
  if (params.assetCache && params.assetCache.size > 0) {
    const cache = params.assetCache;
    await page.route('**/*', async (route: any) => {
      const req = route.request();
      const method = (req.method() || '').toUpperCase();
      if (method !== 'GET') {
        await route.fallback();
        return;
      }
      const cached = cache.get(req.url());
      if (cached) {
        params.onCacheHit?.();
        await route.fulfill({
          status: cached.status,
          headers: cached.headers,
          body: cached.body,
        });
        return;
      }
      await route.fallback();
    });
  }

  return { context, page, shield };
}

function resolveNavigationUrl(target: string, cwd: string): { navUrl: string; sessionUrl?: string } {
  const trimmed = target.trim();
  if (/^https?:\/\//i.test(trimmed)) {
    return { navUrl: trimmed, sessionUrl: trimmed };
  }
  const abs = path.resolve(cwd, trimmed);
  if (!fs.existsSync(abs)) {
    throw new LocalCaptureError('missing_target', `Target file does not exist: ${trimmed}`);
  }
  return { navUrl: pathToFileURL(abs).href };
}

// ---------------------------------------------------------------------------
// Main interactive runner entrypoint
// ---------------------------------------------------------------------------

export async function runInteractiveSession(options: InteractiveRunnerOptions): Promise<InteractiveRunnerResult> {
  const startedMs = Date.now();
  const env = options.env ?? process.env;
  const cwd = options.cwd ?? process.cwd();
  const extraSecrets = [...(options.extraSecrets ?? [])];
  recordStorageStateSecrets(extraSecrets, options.storageStatePath);
  const viewports: Array<'desktop' | 'mobile'> =
    options.viewports && options.viewports.length > 0 ? [...new Set(options.viewports)] : ['desktop'];
  const branches = (options.branches ?? []).map((b) => b.trim()).filter(Boolean);
  const explore = options.explore ?? (branches.length > 0 ? 'none' : 'safe_controls');
  const maxStates = Math.max(1, Math.min(20, Math.trunc(options.maxStates ?? 12)));
  const maxDepth = Math.max(0, Math.min(3, Math.trunc(options.maxDepth ?? 2)));
  const maxClicksPerState = Math.max(1, Math.min(6, Math.trunc(options.maxClicksPerState ?? 4)));
  const maxExploreWallS = Math.max(1, Math.min(120, Number(options.maxExploreWallS ?? 60)));
  const allowReadPost = Boolean(options.allowReadPost);
  const allowDangerousSelectors = Boolean(options.allowDangerousSelectors);
  const maskSelectors = (options.maskSelectors ?? []).filter(Boolean);
  const dwellProbeEnabled = options.dwellProbe !== false;
  const usePlayClock = options.usePlayClock !== false;
  const inlineThreshold = options.forceUploadThresholdBytes ?? MAX_INLINE_WEBP_BYTES;

  const { navUrl, sessionUrl } = resolveNavigationUrl(options.target, cwd);

  // Enforce T3 safety policy BEFORE launching Chromium or hitting API
  enforceSafetyPolicy({
    runnerKind: 'cli',
    safetyMode: 'safe_ui_only',
    allowDangerousSelectors,
    allowReadPost,
    targetUrl: sessionUrl ?? navUrl,
  });

  const playClockSrc = usePlayClock ? loadPlayClockSource(cwd) : null;
  const scratchDir = createHeatshotScratchDir(env);
  let browser: any = null;
  let sandboxFallback = false;
  let canvas: BrowserCanvasHelper | null = null;
  const vpSessions = new Map<'desktop' | 'mobile', ViewportRunnerSession>();
  const allBlockedMutations: BlockedMutationEvent[] = [];
  const telemetry: ResetTelemetry = {
    tier1_hits: 0,
    tier2_hits: 0,
    tier3_hits: 0,
    tier1_fallbacks: 0,
    tier2_fallbacks: 0,
    reset_verification_failures: 0,
    tier2_cache_hits: 0,
    tier2_cached_assets: 0,
  };
  const statesVisited: InteractiveRunnerResult['states_visited'] = [];

  let sessionId = '';
  let surveyId = '';
  let uploadBase = '/v1/uploads/link';
  let lastStep: any = null;
  let statesSubmitted = 0;
  let stoppedReason = 'done';

  const deadlineMs = startedMs + maxExploreWallS * 1000;
  const remainingMs = () => Math.max(0, deadlineMs - Date.now());

  let sessionCancelled = false;
  const cancelSessionBestEffort = async () => {
    if (!sessionId || sessionCancelled) return;
    if (lastStep?.status === 'done') return;
    sessionCancelled = true;
    try {
      await runnerFetchJson(`${options.apiUrl}/v1/sessions/${encodeURIComponent(sessionId)}`, {
        method: 'DELETE',
        headers: { authorization: options.authHeader },
        timeoutMs: 10_000,
        extraSecrets,
      });
    } catch {
      // best-effort cancel
    }
  };

  try {
    // 1. Launch Playwright Chromium reusing capture-local's launcher (explicit --no-sandbox opt-in)
    const pw = resolvePlaywrightCore({ env, cwd });
    const launched = await launchChromiumWithFallback(pw.chromium, {
      allowNoSandbox: options.allowNoSandbox,
      env,
      log: options.log,
    });
    browser = launched.browser;
    sandboxFallback = launched.sandbox_fallback;
    canvas = new BrowserCanvasHelper(browser);

    // 2. Open heatshot-runner/1 session (POST /v1/sessions)
    const openBody: Record<string, unknown> = {
      protocol: RUNNER_PROTOCOL,
      runner_kind: 'cli',
      viewports,
      ...(sessionUrl ? { url: sessionUrl } : {}),
      safety_mode: 'safe_ui_only',
      max_states: maxStates,
      max_depth: maxDepth,
      ...(options.maxOnnxFrames !== undefined ? { max_onnx_frames: options.maxOnnxFrames } : {}),
      max_clicks_per_state: maxClicksPerState,
      max_explore_wall_s: Math.max(5, Math.min(120, Math.round(maxExploreWallS))),
      ...(options.goal ? { goal: options.goal } : {}),
      ...(options.persona ? { persona: options.persona } : {}),
      ...(branches.length > 0 ? { branches } : {}),
      explore,
    };

    const openRes = await runnerFetchJson(`${options.apiUrl}/v1/sessions`, {
      method: 'POST',
      headers: { authorization: options.authHeader },
      body: openBody,
      timeoutMs: Math.min(30_000, Math.max(5_000, remainingMs())),
      extraSecrets,
    });
    if (!openRes.ok || !openRes.data?.session_id) {
      const msg =
        openRes.data?.error?.message ||
        openRes.text.slice(0, 300) ||
        `POST /v1/sessions returned HTTP ${openRes.status}`;
      throw new LocalCaptureError(
        openRes.data?.error?.code || `http_${openRes.status}`,
        stripControlChars(redactSecrets(String(msg), extraSecrets)),
      );
    }

    sessionId = String(openRes.data.session_id);
    surveyId = String(openRes.data.survey_id || '');
    if (typeof openRes.data.upload_base === 'string' && openRes.data.upload_base) {
      uploadBase = openRes.data.upload_base;
    }
    let stateBudget: Record<string, unknown> = openRes.data.state_budget ?? {};

    // Helper: open & initialize viewport S0 with 200ms idle-diff volatile box detection + Tier 2 GET asset capture
    const initViewportSession = async (
      vp: 'desktop' | 'mobile',
    ): Promise<{ vs: ViewportRunnerSession; rootCapture: Awaited<ReturnType<typeof capturePageState>> }> => {
      const assetCache = new Map<string, CachedAsset>();
      let assetCacheBytes = 0;
      const vpBlocked: BlockedMutationEvent[] = [];
      const onBlocked = (evt: BlockedMutationEvent) => {
        vpBlocked.push(evt);
        allBlockedMutations.push(evt);
      };

      const { context, page, shield } = await createIsolatedContextAndPage({
        browser,
        viewport: vp,
        targetUrl: navUrl,
        storageStatePath: options.storageStatePath,
        headers: options.headers,
        allowReadPost,
        playClockSrc,
        onBlocked,
      });

      // Capture static GET assets during initial S0 load for Tier 2 deterministic replay
      const pendingCacheReads: Array<Promise<void>> = [];
      const onResponse = (resp: any) => {
        try {
          const req = resp.request();
          if ((req.method() || '').toUpperCase() !== 'GET') return;
          const status = resp.status();
          if (status !== 200) return;
          const respUrl = resp.url();
          if (!respUrl.startsWith('http://') && !respUrl.startsWith('https://')) return;
          if (assetCache.has(respUrl)) return;
          const p = (async () => {
            try {
              const body = await resp.body();
              if (!body || body.length > MAX_CACHE_ENTRY_BYTES) return;
              if (assetCacheBytes + body.length > MAX_CACHE_TOTAL_BYTES) return;
              const rawHeaders = resp.headers() as Record<string, string>;
              const cleanHeaders: Record<string, string> = {};
              for (const [hk, hv] of Object.entries(rawHeaders)) {
                const low = hk.toLowerCase();
                if (low === 'content-encoding' || low === 'content-length' || low === 'transfer-encoding') continue;
                cleanHeaders[hk] = hv;
              }
              assetCache.set(respUrl, { status, headers: cleanHeaders, body });
              assetCacheBytes += body.length;
              telemetry.tier2_cached_assets = Math.max(telemetry.tier2_cached_assets, assetCache.size);
            } catch {
              // ignore non-cacheable stream/aborted responses
            }
          })();
          pendingCacheReads.push(p);
        } catch {
          // ignore
        }
      };
      page.on('response', onResponse);

      await page.goto(navUrl, { waitUntil: 'load', timeout: Math.min(30_000, Math.max(5_000, remainingMs())) });
      await settlePage(page, 120, usePlayClock);
      await Promise.allSettled(pendingCacheReads);
      page.off('response', onResponse);

      // 200ms idle probe pair at S0 for 32x32 volatile region detection (spec §3.3.1)
      const idlePngA: Buffer = await page.screenshot({ type: 'png' });
      const idleDecA = await canvas!.decodeAndEncodeWebp(idlePngA, 'image/png', 0.75);
      await advanceVirtualOrRealDwell(page, 200, usePlayClock);
      const idlePngB: Buffer = await page.screenshot({ type: 'png' });
      const idleDecB = await canvas!.decodeAndEncodeWebp(idlePngB, 'image/png', 0.75);
      const dims = VIEWPORT_DIMS[vp];
      const idleVolatileBoxes = detectIdleVolatileBoxes(
        idleDecA.rgba,
        idleDecB.rgba,
        idleDecA.width,
        idleDecA.height,
        { screenW: dims.width, screenH: dims.height },
      );

      let rootClockMs = 320;
      if (usePlayClock) {
        const clkNow = await page
          .evaluate(() => {
            const clk = (window as any).__hsClock;
            return clk && typeof clk.now === 'number' && Number.isFinite(clk.now) ? Math.round(clk.now) : null;
          })
          .catch(() => null);
        if (typeof clkNow === 'number' && clkNow > 0) rootClockMs = clkNow;
      }

      const rootCapture = await capturePageState({
        browser,
        canvas: canvas!,
        page,
        viewport: vp,
        idleVolatileBoxes,
        maskSelectors,
        branches,
        allowDangerousSelectors,
      });

      const vs: ViewportRunnerSession = {
        viewport: vp,
        context,
        page,
        shield,
        assetCache,
        assetCacheBytes,
        idleVolatileBoxes,
        rootClockMs,
        currentStateKey: rootCapture.canonical.state_key,
        stateSnapshots: new Map(),
        lastTransition: null,
        blockedMutations: vpBlocked,
      };
      vs.stateSnapshots.set(rootCapture.canonical.state_key, {
        stateKey: rootCapture.canonical.state_key,
        canonical: rootCapture.canonical,
        activeTabSelectors: rootCapture.activeTabSelectors,
        modalSignature: rootCapture.canonical.modal_overlay_signature,
        replayPath: [],
      });
      vpSessions.set(vp, vs);
      return { vs, rootCapture };
    };

    // Helper: 3-tier deterministic branch reset ladder
    const resetViewportToState = async (
      vs: ViewportRunnerSession,
      fromState: string,
      replayPath: readonly ViaAction[],
    ): Promise<{ ok: boolean; tier: number }> => {
      const onBlocked = (evt: BlockedMutationEvent) => {
        vs.blockedMutations.push(evt);
        allBlockedMutations.push(evt);
      };

      // Check if we are ALREADY at `fromState` (verify fail-closed live state_key)
      if (vs.currentStateKey === fromState) {
        const live = await capturePageState({
          browser,
          canvas: canvas!,
          page: vs.page,
          viewport: vs.viewport,
          idleVolatileBoxes: vs.idleVolatileBoxes,
          maskSelectors,
          branches,
          allowDangerousSelectors,
        });
        if (live.canonical.state_key === fromState) {
          telemetry.tier1_hits += 1;
          return { ok: true, tier: 1 };
        }
      }

      // ---- TIER 1: Fast In-Place Undo / Sibling Switch (~100-250 ms) ----
      if (!options.disableTier1 && vs.lastTransition && vs.lastTransition.fromState === fromState) {
        const lt = vs.lastTransition;
        const fromSnap = vs.stateSnapshots.get(fromState);
        const curSnap = vs.currentStateKey ? vs.stateSnapshots.get(vs.currentStateKey) : undefined;
        let undoAttempted = false;

        if (curSnap && curSnap.modalSignature !== 'none' && fromSnap && fromSnap.modalSignature === 'none') {
          undoAttempted = true;
          await vs.page.keyboard.press('Escape').catch(() => {});
          await settlePage(vs.page, 100, usePlayClock);
        } else if (lt.targetRole === 'tab' && fromSnap && fromSnap.activeTabSelectors.length > 0) {
          undoAttempted = true;
          for (const prevTabSel of fromSnap.activeTabSelectors) {
            await safeClickSelector(vs.page, prevTabSel, branches, allowDangerousSelectors, usePlayClock);
          }
        } else if (
          (lt.hasAriaExpanded ||
            lt.hasAriaPressed ||
            lt.targetRole === 'switch' ||
            lt.targetTag === 'summary' ||
            lt.targetTag === 'details') &&
          lt.action.selector
        ) {
          undoAttempted = true;
          await safeClickSelector(vs.page, lt.action.selector, branches, allowDangerousSelectors, usePlayClock);
        }

        if (undoAttempted) {
          const afterUndo = await capturePageState({
            browser,
            canvas: canvas!,
            page: vs.page,
            viewport: vs.viewport,
            idleVolatileBoxes: vs.idleVolatileBoxes,
            maskSelectors,
            branches,
            allowDangerousSelectors,
          });
          // Fail-closed exact canonical_state_key verification!
          if (afterUndo.canonical.state_key === fromState) {
            vs.currentStateKey = fromState;
            vs.lastTransition = null;
            telemetry.tier1_hits += 1;
            return { ok: true, tier: 1 };
          }
          telemetry.tier1_fallbacks += 1;
        }
      }

      // ---- TIER 2: Cached-Asset Fresh Page + play_clock.js + Short Path Replay (~350-700 ms) ----
      if (!options.disableTier2 && vs.assetCache.size > 0) {
        let t2Ctx: any = null;
        try {
          const { context, page, shield } = await createIsolatedContextAndPage({
            browser,
            viewport: vs.viewport,
            targetUrl: navUrl,
            storageStatePath: options.storageStatePath,
            headers: options.headers,
            allowReadPost,
            playClockSrc,
            onBlocked,
            assetCache: vs.assetCache,
            onCacheHit: () => {
              telemetry.tier2_cache_hits += 1;
            },
          });
          t2Ctx = context;
          await page.goto(navUrl, { waitUntil: 'load', timeout: Math.min(20_000, Math.max(3_000, remainingMs())) });
          await settleToRootClock(page, vs.rootClockMs, usePlayClock);

          let replayOk = true;
          for (const stepAct of replayPath) {
            if (!stepAct.selector) continue;
            const res = await safeClickSelector(page, stepAct.selector, branches, allowDangerousSelectors, usePlayClock);
            if (!res.ok) {
              replayOk = false;
              break;
            }
          }

          if (replayOk) {
            const verifySnap = await capturePageState({
              browser,
              canvas: canvas!,
              page,
              viewport: vs.viewport,
              idleVolatileBoxes: vs.idleVolatileBoxes,
              maskSelectors,
              branches,
              allowDangerousSelectors,
            });
            if (verifySnap.canonical.state_key === fromState) {
              const oldCtx = vs.context;
              vs.context = context;
              vs.page = page;
              vs.shield = shield;
              vs.currentStateKey = fromState;
              vs.lastTransition = null;
              t2Ctx = null;
              await oldCtx.close().catch(() => {});
              telemetry.tier2_hits += 1;
              return { ok: true, tier: 2 };
            }
          }
          telemetry.tier2_fallbacks += 1;
        } catch {
          telemetry.tier2_fallbacks += 1;
        } finally {
          if (t2Ctx) {
            await t2Ctx.close().catch(() => {});
          }
        }
      }

      // ---- TIER 3: Full Clean Navigation Reload (~1.5-3.0 s) ----
      let t3Ctx: any = null;
      try {
        const { context, page, shield } = await createIsolatedContextAndPage({
          browser,
          viewport: vs.viewport,
          targetUrl: navUrl,
          storageStatePath: options.storageStatePath,
          headers: options.headers,
          allowReadPost,
          playClockSrc,
          onBlocked,
          assetCache: null,
        });
        t3Ctx = context;
        await page.goto(navUrl, { waitUntil: 'load', timeout: Math.min(25_000, Math.max(3_000, remainingMs())) });
        await settleToRootClock(page, vs.rootClockMs, usePlayClock);

        let replayOk = true;
        for (const stepAct of replayPath) {
          if (!stepAct.selector) continue;
          const res = await safeClickSelector(page, stepAct.selector, branches, allowDangerousSelectors, usePlayClock);
          if (!res.ok) {
            replayOk = false;
            break;
          }
        }

        const verifySnap = await capturePageState({
          browser,
          canvas: canvas!,
          page,
          viewport: vs.viewport,
          idleVolatileBoxes: vs.idleVolatileBoxes,
          maskSelectors,
          branches,
          allowDangerousSelectors,
        });

        const oldCtx = vs.context;
        vs.context = context;
        vs.page = page;
        vs.shield = shield;
        vs.currentStateKey = verifySnap.canonical.state_key;
        vs.lastTransition = null;
        t3Ctx = null;
        await oldCtx.close().catch(() => {});
        telemetry.tier3_hits += 1;

        if (!replayOk || verifySnap.canonical.state_key !== fromState) {
          telemetry.reset_verification_failures += 1;
          return { ok: false, tier: 3 };
        }
        return { ok: true, tier: 3 };
      } catch {
        telemetry.reset_verification_failures += 1;
        return { ok: false, tier: 3 };
      } finally {
        if (t3Ctx) {
          await t3Ctx.close().catch(() => {});
        }
      }
    };

    // Helper: encode frame inline (<= 3 MB) or upload via signed link fallback
    const framePayloadFor = async (
      buf: Buffer,
    ): Promise<{ frame_webp_b64?: string; upload_id?: string }> => {
      if (buf.length <= inlineThreshold) {
        return { frame_webp_b64: buf.toString('base64') };
      }
      // Try stepping down WebP quality first before signed upload
      for (const q of [0.6, 0.45]) {
        const re = await canvas!.decodeAndEncodeWebp(buf, 'image/webp', q);
        if (re.webpBuf.length <= inlineThreshold) {
          return { frame_webp_b64: re.webpBuf.toString('base64') };
        }
      }
      const uploadId = await uploadFrameViaSignedLink(
        options.apiUrl,
        uploadBase,
        options.authHeader,
        buf,
        extraSecrets,
      );
      return { upload_id: uploadId };
    };

    // Helper: submit one captured state (plus optional dwell burst) to POST /v1/sessions/{id}/states
    const submitCapturedState = async (params: {
      capture: Awaited<ReturnType<typeof capturePageState>>;
      viewport: 'desktop' | 'mobile';
      parentKey: string | null;
      viaAction: ViaAction | null;
      dwellFrames?: Array<{ dwell_t_s: number; webpBuf: Buffer }>;
      resetTier: number | null;
    }): Promise<any> => {
      const { capture, viewport, parentKey, viaAction, dwellFrames, resetTier } = params;
      const primaryFrame = await framePayloadFor(capture.webpBuf);
      const dwellPayloads: Array<Record<string, unknown>> = [];
      for (const df of dwellFrames ?? []) {
        const fp = await framePayloadFor(df.webpBuf);
        dwellPayloads.push({ dwell_t_s: df.dwell_t_s, ...fp });
      }

      const body: Record<string, unknown> = {
        state_key: capture.canonical.state_key,
        ...(parentKey ? { parent_key: parentKey } : {}),
        ...(viaAction ? { via_action: viaAction } : {}),
        viewport,
        url_path: capture.urlPath,
        ...(capture.query ? { query: capture.query } : {}),
        scroll_y: capture.scrollY,
        screen_w: capture.screenW,
        screen_h: capture.screenH,
        dom_elements: capture.domElements,
        clickables: capture.clickables,
        ...(dwellPayloads.length > 0 ? { dwell_frames: dwellPayloads } : {}),
        ...primaryFrame,
        volatile_mask_boxes: capture.canonical.volatile_boxes,
        structural_aria_digest: capture.canonical.structural_aria_state_digest,
        modal_signature: capture.canonical.modal_overlay_signature,
        dhash_64: capture.canonical.masked_visual_dhash_64,
      };

      const res = await runnerFetchJson(
        `${options.apiUrl}/v1/sessions/${encodeURIComponent(sessionId)}/states`,
        {
          method: 'POST',
          headers: { authorization: options.authHeader },
          body,
          timeoutMs: Math.min(90_000, Math.max(10_000, remainingMs())),
          extraSecrets,
        },
      );
      if (!res.ok) {
        const msg =
          res.data?.error?.message ||
          res.text.slice(0, 300) ||
          `POST /v1/sessions/${sessionId}/states returned HTTP ${res.status}`;
        throw new LocalCaptureError(
          res.data?.error?.code || `http_${res.status}`,
          stripControlChars(redactSecrets(String(msg), extraSecrets)),
        );
      }

      statesSubmitted += 1;
      lastStep = res.data;
      if (lastStep?.state_budget) stateBudget = lastStep.state_budget;
      statesVisited.push({
        state_key: String(lastStep.state_key || capture.canonical.state_key),
        viewport,
        parent_key: parentKey,
        via_action: viaAction,
        url_path: capture.urlPath,
        modal_signature: capture.canonical.modal_overlay_signature,
        structural_aria_digest: capture.canonical.structural_aria_state_digest,
        dhash_64: capture.canonical.masked_visual_dhash_64,
        reset_tier: resetTier,
      });
      return lastStep;
    };

    // 3. Capture & submit root S0 for primary viewport
    const primaryVp = viewports[0];
    const { rootCapture } = await initViewportSession(primaryVp);
    await submitCapturedState({
      capture: rootCapture,
      viewport: primaryVp,
      parentKey: null,
      viaAction: null,
      resetTier: null,
    });

    // 4. Wavefront Capture-on-Miss loop
    const attemptedEdges = new Set<string>();
    while (lastStep && lastStep.status === 'need_states') {
      if (remainingMs() <= 0) {
        stoppedReason = 'wall_clock_cap';
        break;
      }

      const requests: WavefrontRequestItem[] = Array.isArray(lastStep.requests) ? lastStep.requests : [];
      const nextReq = requests.find((r) => {
        const vp = r.viewport ?? primaryVp;
        const aid = r.target_action?.action_id || r.target_action?.selector || r.target_action?.type || '';
        return !attemptedEdges.has(`${vp}|${r.from_state ?? 'ROOT'}|${aid}`);
      });
      if (!nextReq) {
        stoppedReason = 'no_executable_requests';
        break;
      }

      const reqVp: 'desktop' | 'mobile' = nextReq.viewport === 'mobile' ? 'mobile' : 'desktop';
      const targetAct = nextReq.target_action ?? {};
      const edgeKey = `${reqVp}|${nextReq.from_state ?? 'ROOT'}|${targetAct.action_id || targetAct.selector || targetAct.type || ''}`;
      attemptedEdges.add(edgeKey);

      // Dual-viewport root capture request
      if (targetAct.type === 'capture_root' || nextReq.from_state === null) {
        const { rootCapture: vpRoot } = await initViewportSession(reqVp);
        await submitCapturedState({
          capture: vpRoot,
          viewport: reqVp,
          parentKey: null,
          viaAction: null,
          resetTier: null,
        });
        continue;
      }

      // Ensure viewport session exists
      let vs = vpSessions.get(reqVp);
      if (!vs) {
        vs = (await initViewportSession(reqVp)).vs;
      }

      // Reset to `from_state` using the 3-tier deterministic branch reset ladder
      const replayPath: ViaAction[] = Array.isArray(nextReq.replay_path) ? nextReq.replay_path : [];
      const resetRes = await resetViewportToState(vs, nextReq.from_state, replayPath);
      if (!resetRes.ok) {
        // Fail-closed: never submit corrupted cross-branch state
        continue;
      }

      const selector = targetAct.selector ? String(targetAct.selector) : '';
      if (!selector) continue;

      const clickRes = await safeClickSelector(
        vs.page,
        selector,
        branches,
        allowDangerousSelectors,
        usePlayClock,
      );
      if (!clickRes.ok) {
        continue;
      }

      const postClick = await capturePageState({
        browser,
        canvas: canvas!,
        page: vs.page,
        viewport: reqVp,
        idleVolatileBoxes: vs.idleVolatileBoxes,
        maskSelectors,
        branches,
        allowDangerousSelectors,
      });

      // Optional animation dwell burst (0.3s / 1.0s) when requested and within ONNX frame budget
      const dwellFrames: Array<{ dwell_t_s: number; webpBuf: Buffer }> = [];
      const onnxLeft =
        Number(stateBudget.max_onnx_frames ?? 60) - Number(stateBudget.onnx_frames_used ?? 0) - 1;
      if (dwellProbeEnabled && nextReq.dwell_probe !== false && onnxLeft >= 1 && remainingMs() > 2_000) {
        let prevRgba = postClick.rgba;
        let prevTMs = 0;
        for (const targetTMs of [300, 1000]) {
          if (dwellFrames.length >= onnxLeft || remainingMs() <= 1_500) break;
          await advanceVirtualOrRealDwell(vs.page, targetTMs - prevTMs, usePlayClock);
          prevTMs = targetTMs;
          const dSnap = await capturePageState({
            browser,
            canvas: canvas!,
            page: vs.page,
            viewport: reqVp,
            idleVolatileBoxes: vs.idleVolatileBoxes,
            maskSelectors,
            branches,
            allowDangerousSelectors,
          });
          const changed = frameChangedShare(prevRgba, dSnap.rgba, dSnap.width, dSnap.height, 12);
          if (changed >= 0.015) {
            dwellFrames.push({ dwell_t_s: targetTMs / 1000, webpBuf: dSnap.webpBuf });
            prevRgba = dSnap.rgba;
          } else {
            break;
          }
        }
      }

      const viaAction: ViaAction = {
        type: 'click',
        ...(targetAct.action_id ? { action_id: String(targetAct.action_id) } : {}),
        selector,
        ...(targetAct.text ? { text: String(targetAct.text).slice(0, 120) } : {}),
        ...(targetAct.box_vp ? { box_vp: targetAct.box_vp } : {}),
      };

      const stepRes = await submitCapturedState({
        capture: postClick,
        viewport: reqVp,
        parentKey: nextReq.from_state,
        viaAction,
        dwellFrames,
        resetTier: resetRes.tier,
      });

      const canonicalKey = String(stepRes.state_key || postClick.canonical.state_key);
      vs.currentStateKey = canonicalKey;
      vs.stateSnapshots.set(canonicalKey, {
        stateKey: canonicalKey,
        canonical: postClick.canonical,
        activeTabSelectors: postClick.activeTabSelectors,
        modalSignature: postClick.canonical.modal_overlay_signature,
        replayPath: [...replayPath, viaAction],
      });
      vs.lastTransition = {
        fromState: nextReq.from_state,
        toState: canonicalKey,
        action: viaAction,
        targetRole: (clickRes.target?.role ?? '').toLowerCase(),
        targetTag: (clickRes.target?.tag ?? '').toLowerCase(),
        hasAriaExpanded: clickRes.target?.aria_expanded !== undefined && clickRes.target?.aria_expanded !== null,
        hasAriaPressed: clickRes.target?.aria_pressed !== undefined && clickRes.target?.aria_pressed !== null,
      };
    }

    if (lastStep?.status !== 'done') {
      await cancelSessionBestEffort();
    }

    const wallS = Math.round(((Date.now() - startedMs) / 1000) * 1000) / 1000;
    const cleanedUp = cleanupHeatshotScratchDir(scratchDir);
    return {
      protocol: RUNNER_PROTOCOL,
      session_id: sessionId,
      survey_id: surveyId,
      status: sessionCancelled ? 'cancelled' : String(lastStep?.status ?? 'open'),
      simulation_id: lastStep?.simulation_id ?? null,
      viewports,
      states_submitted: statesSubmitted,
      states_captured: Number(stateBudget.states_used ?? statesSubmitted),
      unexplored_branch_mass: Number(lastStep?.unexplored_branch_mass ?? 0),
      state_budget: stateBudget,
      summary: lastStep?.summary ?? null,
      observation: lastStep?.observation ?? null,
      telemetry,
      blocked_mutations: allBlockedMutations,
      sandbox_fallback: sandboxFallback,
      cleaned_up: cleanedUp,
      stopped_reason: stoppedReason,
      wall_s: wallS,
      states_visited: statesVisited,
    };
  } catch (err) {
    await cancelSessionBestEffort();
    throw err;
  } finally {
    if (canvas) {
      await canvas.close().catch(() => {});
    }
    for (const vs of vpSessions.values()) {
      await vs.context.close().catch(() => {});
    }
    vpSessions.clear();
    if (browser) {
      await browser.close().catch(() => {});
    }
    cleanupHeatshotScratchDir(scratchDir);
  }
}
