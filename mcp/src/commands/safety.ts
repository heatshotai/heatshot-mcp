/**
 * T3 fail-closed interactive click guardrail, Playwright context-level non-GET Network Mutation
 * Shield (covering popups, OOPIFs, workers, and 307/308 redirects under `--allow-read-post`),
 * and ADR 0045 secret painting/text-nulling helpers for `@heatshotai/cli` (E-020 S-256).
 *
 * Parity contract: `classifyClick` MUST return identical `{allowed, reason, matched_rule}`
 * verdicts to `service/simulate/safety.py:classify_click` on every vector in
 * `service/simulate/safety_vectors.json`.
 *
 * Zero new npm dependencies: uses structural interfaces compatible with `playwright-core`.
 */

export const SAFETY_MODE_SAFE_UI_ONLY = "safe_ui_only" as const;
export const SAFE_HTTP_METHODS = new Set<string>(["GET", "HEAD", "OPTIONS"]);
export const MUTATING_HTTP_METHODS = new Set<string>(["POST", "PUT", "PATCH", "DELETE"]);
export const MASK_COLOR = "#9ca3af";

// Byte-identical to render/dom.js, render/play.js, tools/local-survey/capture-survey.mjs,
// and service/simulate/safety.py.
export const SECRET_INPUTS =
  'input[type="password" i], input[autocomplete~="current-password" i], input[autocomplete~="new-password" i], input[autocomplete~="one-time-code" i], input[autocomplete~="cc-number" i], input[autocomplete~="cc-csc" i], input[autocomplete~="cc-exp" i], input[autocomplete~="cc-exp-month" i], input[autocomplete~="cc-exp-year" i]';

// ADR 0045 sticky secret-field registry init-script (installed in every frame before page scripts).
export const SECRET_REG_JS = `(() => {
  if (window.__hsSecret) return;
  const SECRET = ${JSON.stringify(SECRET_INPUTS)};
  const WAS = /(^|\\s)(current-password|new-password|one-time-code|cc-number|cc-csc|cc-exp|cc-exp-month|cc-exp-year)(\\s|$)/i;
  const seen = new Set(), values = new Set(), watched = new WeakSet();
  const isField = e => e.tagName === "INPUT" || e.tagName === "TEXTAREA";
  const holds = e => isField(e) && typeof e.value === "string" && e.value !== "";
  function isSecret(e) {
    try { if (e.matches(SECRET)) return true; } catch (x) {}
    if (e.tagName !== "INPUT" && e.tagName !== "TEXTAREA") return false;
    const cs = getComputedStyle(e);
    const ts = cs.getPropertyValue("-webkit-text-security") || cs.webkitTextSecurity || "none";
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
  function has(e) {
    scan();
    return seen.has(e) || isSecret(e) || (holds(e) && values.has(e.value));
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
  function all() {
    scan();
    const out = [];
    for (const e of seen) {
      if (!e.isConnected) continue;
      const r = e.getBoundingClientRect();
      out.push([e.tagName.toLowerCase(), r.left, r.top, r.width, r.height]);
    }
    return out;
  }
  Object.defineProperty(window, "__hsSecret", {value: Object.freeze({scan, has, boxes, all}), enumerable: false});
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", scan, {once: true});
  else scan();
})()`;

const LOCAL_RUNNERS = new Set<string>(["cli"]);
const SERVER_RUNNERS = new Set<string>(["browser_run", "server", "agent"]);
const KNOWN_RUNNERS = new Set<string>([...LOCAL_RUNNERS, ...SERVER_RUNNERS]);
const TEXT_INPUT_ROLES = new Set<string>(["textbox", "searchbox", "combobox", "spinbutton"]);
const NON_TEXT_INPUT_TYPES = new Set<string>(["radio", "checkbox", "button"]);
const SUBMITTER_INPUT_TYPES = new Set<string>(["submit", "image", "reset"]);
const SAFE_WIDGET_KINDS = new Set<string>(["accordion", "carousel", "filter"]);
const UNSAFE_SCHEMES = new Set<string>([
  "mailto",
  "tel",
  "javascript",
  "data",
  "blob",
  "vbscript",
  "file",
  "sms",
  "ftp",
  "gopher",
]);
const SECRET_AUTOCOMPLETE_TOKENS = new Set<string>([
  "current-password",
  "new-password",
  "one-time-code",
  "cc-number",
  "cc-csc",
  "cc-exp",
  "cc-exp-month",
  "cc-exp-year",
]);

const MAX_URL_LEN = 4096;
const MAX_READ_POST_REDIRECTS = 5;
const INVISIBLE_RE = /[\p{Cf}\u034F]/gu;
const SEP_RE = /[\s_-]+/g;
const CTRL_WS_RE = /[\x00-\x20]+/g;
const SCHEME_RE = /^([a-zA-Z][a-zA-Z0-9+.-]*):/;
const STRICT_LOOPBACK_RE =
  /^https?:\/\/(\[::1\]|127\.0\.0\.1|localhost)(?::([1-9][0-9]{0,4}))?(?:[/?#]|$)/i;

export const DESTRUCTIVE_VERB_RE = new RegExp(
  "\\b(" +
    "place order|close account|log out|sign out|turn on|turn off|copy config|leave out|check out|" +
    "delete|remove|destroy|revoke|cancel|unsubscribe|buy|purchase|checkout|pay|order|subscribe|" +
    "upgrade|downgrade|charge|transfer|send|publish|post|submit|confirm|reset|logout|deactivate|" +
    "create|make|generate|regenerate|mint|enable|disable|add|save|invite" +
    ")\\b",
  "i",
);

export const CHECKOUT_ACCOUNT_CONTEXT_RE = new RegExp(
  "\\b(" +
    "checkout|check out|payment|billing|card|credit card|cart|order|account|profile|security|" +
    "auth|login|sign in|sign up|register|password|token|api key|apikey|settings|admin|delete|danger" +
    ")\\b",
  "i",
);

export type RunnerKind = "cli" | "browser_run" | "agent" | string;

export interface ClickTarget {
  tag?: string;
  role?: string;
  type?: string;
  text?: string;
  aria_label?: string;
  title?: string;
  value?: string;
  href?: string;
  resolved_href?: string;
  page_url?: string;
  aria_controls?: string;
  aria_expanded?: string | boolean | null;
  aria_pressed?: string | boolean | null;
  in_form?: boolean;
  form?: string;
  in_checkout_or_account_form?: boolean;
  form_context?: string;
  has_data_hs_explore?: boolean;
  explicit_branch?: boolean;
  ui_kind?: string;
  is_contenteditable?: boolean;
  formaction?: string;
  action_kind?: string;
  selector?: string;
}

export interface ClickPolicyOptions {
  runner_kind?: RunnerKind;
  safety_mode?: string;
  allow_dangerous_selectors?: boolean;
  runnerKind?: RunnerKind;
  safetyMode?: string;
  allowDangerousSelectors?: boolean;
}

export interface SafetyDecision {
  allowed: boolean;
  reason: string;
  matched_rule: string;
}

export interface BlockedMutationEvent {
  kind: "blocked_mutation";
  method: string;
  url: string;
  resource_type: string;
  action: "abort" | "fulfill_204";
  reason?: string;
  timestamp_ms: number;
}

export interface EnforcedSafetyPolicy {
  runner_kind: string;
  safety_mode: typeof SAFETY_MODE_SAFE_UI_ONLY;
  allow_dangerous_selectors: boolean;
  allow_read_post: boolean;
}

export class SafetyPolicyError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "SafetyPolicyError";
    this.code = code;
  }

  toJSON(): { ok: false; code: string; message: string } {
    return { ok: false, code: this.code, message: this.message };
  }
}

// ---------------------------------------------------------------------------
// Minimal structural Playwright interfaces (zero npm dependency coupling)
// ---------------------------------------------------------------------------

export interface PlaywrightRequestLike {
  method(): string;
  url(): string;
  resourceType?: () => string;
  headers?: () => Record<string, string>;
  postDataBuffer?: () => Buffer | null;
}

export interface PlaywrightAPIResponseLike {
  status(): number;
  headers(): Record<string, string>;
  body(): Promise<Buffer>;
}

export interface PlaywrightRouteLike {
  request(): PlaywrightRequestLike;
  continue(overrides?: Record<string, unknown>): Promise<void>;
  abort(errorCode?: string): Promise<void>;
  fetch?: (options?: {
    url?: string;
    method?: string;
    headers?: Record<string, string>;
    postData?: string | Buffer;
    maxRedirects?: number;
  }) => Promise<PlaywrightAPIResponseLike>;
  fulfill(response: {
    response?: PlaywrightAPIResponseLike;
    status?: number;
    headers?: Record<string, string>;
    body?: string | Buffer;
  }): Promise<void>;
}

export interface PlaywrightElementHandleLike {
  evaluate<R, A = unknown>(fn: (el: any, arg?: A) => R, arg?: A): Promise<R>;
}

export interface PlaywrightFrameLike {
  evaluate<R, A = unknown>(fn: ((arg?: A) => R) | string, arg?: A): Promise<R>;
  parentFrame(): PlaywrightFrameLike | null;
  frameElement(): Promise<PlaywrightElementHandleLike>;
  isDetached(): boolean;
}

export interface PlaywrightContextLike {
  route(
    url: string | RegExp,
    handler: (route: PlaywrightRouteLike, request: PlaywrightRequestLike) => Promise<void> | void,
  ): Promise<void>;
  unroute(
    url: string | RegExp,
    handler?: (route: PlaywrightRouteLike, request: PlaywrightRequestLike) => Promise<void> | void,
  ): Promise<void>;
  on?: (event: string, listener: (...args: any[]) => void) => void;
  off?: (event: string, listener: (...args: any[]) => void) => void;
  addInitScript?: (script: string | { content?: string; path?: string }) => Promise<void>;
}

export interface PlaywrightPageLike {
  route(
    url: string | RegExp,
    handler: (route: PlaywrightRouteLike, request: PlaywrightRequestLike) => Promise<void> | void,
  ): Promise<void>;
  unroute(
    url: string | RegExp,
    handler?: (route: PlaywrightRouteLike, request: PlaywrightRequestLike) => Promise<void> | void,
  ): Promise<void>;
  context?: () => PlaywrightContextLike;
  addInitScript(script: string | { content?: string; path?: string }): Promise<void>;
  frames(): PlaywrightFrameLike[];
  mainFrame(): PlaywrightFrameLike;
  viewportSize(): { width: number; height: number } | null;
  evaluate<R, A = unknown>(fn: ((arg?: A) => R) | string, arg?: A): Promise<R>;
}

export interface PlaywrightBrowserLike {
  newPage(options?: Record<string, unknown>): Promise<{
    evaluate<R, A>(fn: ((arg: A) => R | Promise<R>) | string, arg: A): Promise<R>;
    close(): Promise<void>;
  }>;
}

export interface MutationShieldOptions {
  runnerKind?: RunnerKind;
  allowReadPost?: boolean;
  pageUrl?: string;
  action?: "abort" | "fulfill_204";
  onBlocked?: (event: BlockedMutationEvent) => void;
  /** Optional custom --header values injected ONLY on exact target-origin hops of allowed requests (never cross-origin redirects). */
  targetHeaders?: Record<string, string>;
}

export interface MutationShieldHandle {
  getBlockedMutations(): BlockedMutationEvent[];
  clearBlockedMutations(): void;
  uninstall(): Promise<void>;
}

export interface PaintSecretBoxesOptions {
  dpr?: number;
  viewport?: { width: number; height: number } | null;
  maskColor?: string;
}

// Viewport metadata remembered per boxes array returned by collectSecretBoxes so HiDPI
// screenshots (deviceScaleFactor > 1) are automatically scaled to device pixels.
const SECRET_BOX_META = new WeakMap<
  Array<[number, number, number, number]>,
  { viewportWidth: number; viewportHeight: number }
>();

// ---------------------------------------------------------------------------
// Normalization & URL helpers (100% parity with service/simulate/safety.py)
// ---------------------------------------------------------------------------

function asStr(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function asBool(value: unknown): boolean {
  if (typeof value === "boolean") return value;
  if (typeof value === "string") {
    const v = value.trim().toLowerCase();
    return v === "true" || v === "1" || v === "yes";
  }
  return Boolean(value);
}

function hasAriaState(value: unknown): boolean {
  if (typeof value === "boolean") return true;
  if (typeof value === "string") {
    const v = value.trim().toLowerCase();
    return v === "true" || v === "false" || v === "mixed";
  }
  return false;
}

function hasControlChars(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    const code = s.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

export function normalizeAccessibleText(text: string): string {
  if (!text) return "";
  return text.normalize("NFKC").replace(INVISIBLE_RE, "").replace(SEP_RE, " ").trim();
}

function stripIpv6Brackets(host: string): string {
  return host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
}

function defaultPort(scheme: string): number | null {
  if (scheme === "http") return 80;
  if (scheme === "https") return 443;
  return null;
}

function originTuple(url: string): [string, string, number] | null {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return null;
  }
  const scheme = u.protocol.replace(/:$/, "").toLowerCase();
  if ((scheme !== "http" && scheme !== "https") || !u.hostname) return null;
  const port = u.port ? Number(u.port) : defaultPort(scheme);
  if (!port || !Number.isFinite(port)) return null;
  return [scheme, stripIpv6Brackets(u.hostname.toLowerCase()), port];
}

/**
 * True strictly for canonical http(s)://localhost, 127.0.0.1, or [::1]:
 * rejects whitespace, control chars, credentials/empty `@`, backslashes, port `:0`,
 * and non-canonical IP representations (octal, hex, decimal, abbreviated, expanded IPv6).
 */
export function isStrictLoopbackUrl(url: string | null | undefined): boolean {
  if (typeof url !== "string" || !url || url.length > MAX_URL_LEN) {
    return false;
  }
  if (url !== url.trim() || hasControlChars(url)) {
    return false;
  }
  const head = url.split("?", 1)[0].split("#", 1)[0];
  if (head.includes("\\")) {
    return false;
  }
  const m = STRICT_LOOPBACK_RE.exec(url);
  if (!m) return false;
  if (m[2] !== undefined) {
    const port = Number(m[2]);
    if (!Number.isInteger(port) || port < 1 || port > 65535) return false;
  }
  return true;
}

function extractRawScheme(rawHref: string): string | null {
  const cleaned = rawHref.replace(CTRL_WS_RE, "");
  const m = SCHEME_RE.exec(cleaned);
  return m ? m[1].toLowerCase() : null;
}

function analyzeHref(
  rawHref: string,
  pageUrl: string,
  resolvedHref = "",
): ["none" | "unsafe_scheme" | "cross_origin" | "same_origin_anchor" | "same_origin_nav", string] {
  const href = rawHref.trim();
  const res = resolvedHref.trim();
  if (!href && !res) return ["none", ""];

  for (const rawVal of [href, res]) {
    if (!rawVal) continue;
    const rawScheme = extractRawScheme(rawVal);
    if (rawScheme !== null) {
      if (UNSAFE_SCHEMES.has(rawScheme) || (rawScheme !== "http" && rawScheme !== "https")) {
        return ["unsafe_scheme", rawScheme];
      }
    }
  }

  // Only short-circuit pure #anchor when resolved_href is absent; if resolved_href is present
  // (e.g. under <base href="https://example.com/">), validate resolved_href's origin against page_url.
  if (href.startsWith("#") && !res) {
    const frag = href.slice(1).trim();
    if (frag) return ["same_origin_anchor", frag];
    return ["same_origin_nav", "empty_fragment"];
  }

  const pageOrigin = originTuple(pageUrl);
  if (!pageOrigin) return ["cross_origin", "unverifiable_page_origin"];

  // Normalize all backslashes to forward slashes (matching WHATWG browser URL resolution)
  const candidate = (res ? res : href).replace(/\\/g, "/");
  const candScheme = extractRawScheme(candidate);
  if (candScheme !== null && candScheme !== "http" && candScheme !== "https") {
    return ["unsafe_scheme", candScheme];
  }

  let fullUrl: URL;
  try {
    fullUrl = new URL(candidate, pageUrl);
  } catch {
    return ["cross_origin", "malformed_href"];
  }

  const targetOrigin = originTuple(fullUrl.href);
  if (!targetOrigin) return ["cross_origin", "non_http_target"];

  if (
    targetOrigin[0] !== pageOrigin[0] ||
    targetOrigin[1] !== pageOrigin[1] ||
    targetOrigin[2] !== pageOrigin[2]
  ) {
    return ["cross_origin", `${targetOrigin[0]}://${targetOrigin[1]}:${targetOrigin[2]}`];
  }

  const pu = new URL(pageUrl);
  const pPath = pu.pathname || "/";
  const tPath = fullUrl.pathname || "/";
  const pQuery = pu.search.replace(/^\?/, "");
  const tQuery = fullUrl.search.replace(/^\?/, "");
  const tFrag = fullUrl.hash.replace(/^#/, "").trim();
  if (tPath === pPath && tQuery === pQuery && tFrag) {
    return ["same_origin_anchor", tFrag];
  }
  return ["same_origin_nav", tPath];
}

// ---------------------------------------------------------------------------
// Policy enforcement & fail-closed click classifier
// ---------------------------------------------------------------------------

export function enforceSafetyPolicy(options: {
  runnerKind?: RunnerKind;
  safetyMode?: string;
  allowDangerousSelectors?: boolean;
  allowReadPost?: boolean;
  targetUrl?: string | null;
}): EnforcedSafetyPolicy {
  const rk = (typeof options.runnerKind === "string" ? options.runnerKind : "browser_run")
    .trim()
    .toLowerCase();
  const sm = (typeof options.safetyMode === "string" ? options.safetyMode : SAFETY_MODE_SAFE_UI_ONLY)
    .trim()
    .toLowerCase();
  const allowDangerous = Boolean(options.allowDangerousSelectors);
  const allowReadPost = Boolean(options.allowReadPost);

  if (!KNOWN_RUNNERS.has(rk)) {
    throw new SafetyPolicyError(
      "immutable_safety_mode",
      `Unknown or empty runner_kind='${rk}' is rejected (fail-closed)`,
    );
  }

  if (sm !== SAFETY_MODE_SAFE_UI_ONLY) {
    if (!LOCAL_RUNNERS.has(rk)) {
      throw new SafetyPolicyError(
        "immutable_safety_mode",
        `safety_mode is immutable ('safe_ui_only') on runner_kind='${rk}'`,
      );
    }
    throw new SafetyPolicyError(
      "invalid_safety_mode",
      `Unsupported safety_mode='${options.safetyMode}'; only 'safe_ui_only' is permitted`,
    );
  }

  if (!LOCAL_RUNNERS.has(rk)) {
    if (allowDangerous) {
      throw new SafetyPolicyError(
        "immutable_safety_mode",
        `allow_dangerous_selectors is forbidden on runner_kind='${rk}' (safe_ui_only is immutable)`,
      );
    }
    if (allowReadPost) {
      throw new SafetyPolicyError(
        "read_post_localhost_only",
        `allow_read_post is forbidden on runner_kind='${rk}' (strictly localhost CLI only)`,
      );
    }
  } else if (allowReadPost && !isStrictLoopbackUrl(options.targetUrl)) {
    throw new SafetyPolicyError(
      "read_post_localhost_only",
      "allow_read_post is strictly restricted to http(s)://127.0.0.1, localhost, or [::1]",
    );
  }

  return {
    runner_kind: rk,
    safety_mode: SAFETY_MODE_SAFE_UI_ONLY,
    allow_dangerous_selectors: Boolean(allowDangerous && LOCAL_RUNNERS.has(rk)),
    allow_read_post: Boolean(allowReadPost && LOCAL_RUNNERS.has(rk)),
  };
}

export function classifyClick(
  target: ClickTarget,
  options: ClickPolicyOptions = {},
): SafetyDecision {
  const rawRk =
    options.runner_kind !== undefined
      ? options.runner_kind
      : options.runnerKind !== undefined
        ? options.runnerKind
        : "cli";
  const rawSm =
    options.safety_mode !== undefined
      ? options.safety_mode
      : options.safetyMode !== undefined
        ? options.safetyMode
        : SAFETY_MODE_SAFE_UI_ONLY;
  const rk = (typeof rawRk === "string" ? rawRk : "").trim().toLowerCase();
  const sm = (typeof rawSm === "string" ? rawSm : "").trim().toLowerCase();
  const allowDangerousSelectors = Boolean(
    options.allow_dangerous_selectors ?? options.allowDangerousSelectors ?? false,
  );

  // 1. Policy gates (fail closed — empty/unknown runner_kind NEVER defaults to cli)
  if (sm !== SAFETY_MODE_SAFE_UI_ONLY) {
    return {
      allowed: false,
      reason: "Only safety_mode='safe_ui_only' is permitted",
      matched_rule: "policy:invalid_safety_mode",
    };
  }
  if (!KNOWN_RUNNERS.has(rk)) {
    return {
      allowed: false,
      reason: "Unknown or empty runner_kind is not permitted (fail-closed)",
      matched_rule: "policy:immutable_safe_ui_only",
    };
  }
  if (allowDangerousSelectors && !LOCAL_RUNNERS.has(rk)) {
    return {
      allowed: false,
      reason:
        "allow_dangerous_selectors is forbidden on non-CLI runners (safe_ui_only is immutable)",
      matched_rule: "policy:immutable_safe_ui_only",
    };
  }

  const tag = asStr(target.tag).trim().toLowerCase();
  const role = asStr(target.role).trim().toLowerCase();
  const inputType = asStr(target.type).trim().toLowerCase();
  const text = asStr(target.text);
  const ariaLabel = asStr(target.aria_label);
  const title = asStr(target.title);
  const valueAttr = asStr(target.value);
  const href = asStr(target.href);
  const resolvedHref = asStr(target.resolved_href);
  const pageUrl = asStr(target.page_url);
  const ariaControls = asStr(target.aria_controls).trim();
  const ariaExpanded = target.aria_expanded;
  const ariaPressed = target.aria_pressed;
  const inForm = asBool(target.in_form ?? false) || Boolean(asStr(target.form).trim());
  const inCheckoutOrAccount = asBool(target.in_checkout_or_account_form ?? false);
  const formContext = asStr(target.form_context);
  const hasDataHsExplore = asBool(target.has_data_hs_explore ?? false);
  const explicitBranch = asBool(target.explicit_branch ?? false);
  const uiKind = asStr(target.ui_kind).trim().toLowerCase();
  const isContentEditable = asBool(target.is_contenteditable ?? false);
  const formaction = asStr(target.formaction).trim();
  const actionKind = asStr(target.action_kind).trim().toLowerCase() || "click";

  const canOverrideDangerous =
    LOCAL_RUNNERS.has(rk) && allowDangerousSelectors && (hasDataHsExplore || explicitBranch);

  // 2A. NON-OVERRIDABLE Hard Denylist (MUST execute before any CLI dangerous-selector override!)
  if (actionKind !== "click") {
    return {
      allowed: false,
      reason: `Non-click action '${actionKind}' is blocked in safe_ui_only`,
      matched_rule: "denylist:action_type",
    };
  }

  const isTextInput =
    tag === "textarea" ||
    isContentEditable ||
    TEXT_INPUT_ROLES.has(role) ||
    (tag === "input" &&
      !NON_TEXT_INPUT_TYPES.has(inputType) &&
      !SUBMITTER_INPUT_TYPES.has(inputType));

  if (isTextInput) {
    return {
      allowed: false,
      reason: "Text input or editable element is blocked (zero text entry in safe_ui_only)",
      matched_rule: "denylist:input_typing",
    };
  }

  const [hrefKind, hrefDetail] = analyzeHref(href, pageUrl, resolvedHref);
  if (hrefKind === "unsafe_scheme") {
    return {
      allowed: false,
      reason: `Unsafe URI scheme '${hrefDetail}:' is blocked in safe_ui_only`,
      matched_rule: "denylist:unsafe_scheme",
    };
  }
  if (hrefKind === "cross_origin") {
    return {
      allowed: false,
      reason: `Cross-origin link (${hrefDetail}) is blocked in safe_ui_only`,
      matched_rule: "denylist:cross_origin_link",
    };
  }

  if (formaction) {
    const [faKind, faDetail] = analyzeHref(formaction, pageUrl, "");
    if (faKind === "unsafe_scheme") {
      return {
        allowed: false,
        reason: `Unsafe URI scheme '${faDetail}:' is blocked in safe_ui_only`,
        matched_rule: "denylist:unsafe_scheme",
      };
    }
    if (faKind === "cross_origin") {
      return {
        allowed: false,
        reason: `Cross-origin link (${faDetail}) is blocked in safe_ui_only`,
        matched_rule: "denylist:cross_origin_link",
      };
    }
  }

  // 2B. CLI-Overridable Hard Denylist
  const isFormSubmitter =
    Boolean(formaction) ||
    (tag === "button" && (inputType === "submit" || inputType === "reset")) ||
    (tag === "input" && SUBMITTER_INPUT_TYPES.has(inputType)) ||
    (tag === "button" && inForm && inputType !== "button");

  if (isFormSubmitter) {
    if (canOverrideDangerous) {
      return {
        allowed: true,
        reason: "Allowed by explicit local CLI --allow-dangerous-selectors override",
        matched_rule: "override:allow_dangerous_selectors",
      };
    }
    return {
      allowed: false,
      reason: "Form submitter or reset control is blocked in safe_ui_only",
      matched_rule: "denylist:form_submitter",
    };
  }

  const isRadioOrSwitch =
    role === "radio" || role === "switch" || (tag === "input" && inputType === "radio");
  const normFormCtx = normalizeAccessibleText(formContext);
  if (
    isRadioOrSwitch &&
    (inCheckoutOrAccount || (normFormCtx !== "" && CHECKOUT_ACCOUNT_CONTEXT_RE.test(normFormCtx)))
  ) {
    if (canOverrideDangerous) {
      return {
        allowed: true,
        reason: "Allowed by explicit local CLI --allow-dangerous-selectors override",
        matched_rule: "override:allow_dangerous_selectors",
      };
    }
    return {
      allowed: false,
      reason: "Radio or switch control inside a checkout or account form is blocked",
      matched_rule: "denylist:checkout_or_account_form",
    };
  }

  const nameParts = [text, ariaLabel, title];
  if ((tag === "input" || tag === "button") && valueAttr) {
    nameParts.push(valueAttr);
  }
  const combinedName = normalizeAccessibleText(nameParts.filter(Boolean).join(" "));
  const m = combinedName ? DESTRUCTIVE_VERB_RE.exec(combinedName) : null;
  if (m) {
    const matchedVerb = m[1].toLowerCase();
    if (canOverrideDangerous) {
      return {
        allowed: true,
        reason: "Allowed by explicit local CLI --allow-dangerous-selectors override",
        matched_rule: "override:allow_dangerous_selectors",
      };
    }
    return {
      allowed: false,
      reason: `Blocked by hard denylist verb: '${matchedVerb}'`,
      matched_rule: "denylist:destructive_verb",
    };
  }

  // 3. Fail-Closed Explicit Allowlist
  if (role === "tab") {
    return {
      allowed: true,
      reason: "Allowed safe UI control (role=tab)",
      matched_rule: "allowlist:role_tab",
    };
  }
  if (ariaControls) {
    return {
      allowed: true,
      reason: "Allowed safe UI control ([aria-controls])",
      matched_rule: "allowlist:aria_controls",
    };
  }
  if (hasAriaState(ariaExpanded)) {
    return {
      allowed: true,
      reason: "Allowed safe UI control ([aria-expanded])",
      matched_rule: "allowlist:aria_expanded",
    };
  }
  if (tag === "details" || tag === "summary") {
    return {
      allowed: true,
      reason: "Allowed safe UI control (<details>/<summary>)",
      matched_rule: "allowlist:details_summary",
    };
  }
  if (role === "switch") {
    return {
      allowed: true,
      reason: "Allowed safe UI control ([role=switch])",
      matched_rule: "allowlist:role_switch",
    };
  }
  if (role === "radio" || (tag === "input" && inputType === "radio")) {
    return {
      allowed: true,
      reason: "Allowed safe UI control ([role=radio] outside checkout/account form)",
      matched_rule: "allowlist:role_radio",
    };
  }
  if (SAFE_WIDGET_KINDS.has(uiKind)) {
    return {
      allowed: true,
      reason: `Allowed safe UI widget control (${uiKind})`,
      matched_rule: "allowlist:safe_widget_control",
    };
  }
  if (hasAriaState(ariaPressed)) {
    return {
      allowed: true,
      reason: "Allowed safe UI toggle filter ([aria-pressed])",
      matched_rule: "allowlist:aria_pressed",
    };
  }
  if ((tag === "a" || role === "link") && hrefKind === "same_origin_anchor") {
    return {
      allowed: true,
      reason: "Allowed same-origin in-page #anchor link",
      matched_rule: "allowlist:same_origin_anchor",
    };
  }
  if (hasDataHsExplore) {
    return {
      allowed: true,
      reason: "Allowed caller-annotated [data-hs-explore] control",
      matched_rule: "allowlist:data_hs_explore",
    };
  }
  if (explicitBranch) {
    return {
      allowed: true,
      reason: "Allowed caller-declared explicit branch target",
      matched_rule: "allowlist:explicit_branch",
    };
  }

  // 4. Default Deny
  return {
    allowed: false,
    reason: "Element does not match any safe_ui_only allowlist pattern (fail-closed)",
    matched_rule: "default_deny:not_in_allowlist",
  };
}

// ---------------------------------------------------------------------------
// Playwright Context-Level Non-GET Network Mutation Shield
// ---------------------------------------------------------------------------

export function shouldBlockHttpRequest(
  method: string,
  url: string,
  options: { runnerKind?: RunnerKind; allowReadPost?: boolean } = {},
): { blocked: boolean; reason: string } {
  const m = (method || "").trim().toUpperCase();
  if (SAFE_HTTP_METHODS.has(m)) {
    return { blocked: false, reason: "safe_method" };
  }
  const rk = (typeof options.runnerKind === "string" ? options.runnerKind : "browser_run")
    .trim()
    .toLowerCase();
  if (
    m === "POST" &&
    Boolean(options.allowReadPost) &&
    LOCAL_RUNNERS.has(rk) &&
    isStrictLoopbackUrl(url)
  ) {
    return { blocked: false, reason: "allow_read_post_localhost" };
  }
  return { blocked: true, reason: "blocked_mutation" };
}

function getHeaderCaseInsensitive(headers: Record<string, string>, name: string): string | null {
  const lower = name.toLowerCase();
  for (const [k, v] of Object.entries(headers || {})) {
    if (k.toLowerCase() === lower) return v;
  }
  return null;
}

export async function installMutationShield(
  page: PlaywrightPageLike,
  options: MutationShieldOptions = {},
): Promise<MutationShieldHandle> {
  const runnerKind = (options.runnerKind ?? "cli").trim().toLowerCase();
  const allowReadPost = Boolean(options.allowReadPost);
  const action = options.action ?? "abort";

  if (action !== "abort" && action !== "fulfill_204") {
    throw new SafetyPolicyError("invalid_shield_action", `Unsupported shield action: ${String(action)}`);
  }

  // Enforce strict --allow-read-post policy upfront (forbidden on remote URLs and Browser Run)
  if (allowReadPost) {
    enforceSafetyPolicy({
      runnerKind,
      safetyMode: SAFETY_MODE_SAFE_UI_ONLY,
      allowReadPost: true,
      targetUrl: options.pageUrl ?? null,
    });
  }

  const blocked: BlockedMutationEvent[] = [];

  const recordAndBlock = async (
    route: PlaywrightRouteLike,
    method: string,
    url: string,
    resourceType: string,
    reason?: string,
  ): Promise<void> => {
    const evt: BlockedMutationEvent = {
      kind: "blocked_mutation",
      method,
      url,
      resource_type: resourceType,
      action,
      ...(reason ? { reason } : {}),
      timestamp_ms: Date.now(),
    };
    blocked.push(evt);
    options.onBlocked?.(evt);

    if (action === "fulfill_204") {
      await route.fulfill({
        status: 204,
        headers: { "x-heatshot-blocked-mutation": "1" },
        body: "",
      });
    } else {
      await route.abort("blockedbyclient");
    }
  };

  const targetHeaders =
    options.targetHeaders && Object.keys(options.targetHeaders).length > 0
      ? options.targetHeaders
      : null;
  let targetOrigin: string | null = null;
  if (options.pageUrl) {
    try {
      const pu = new URL(options.pageUrl);
      if ((pu.protocol === "http:" || pu.protocol === "https:") && pu.origin !== "null") {
        targetOrigin = pu.origin;
      }
    } catch {
      targetOrigin = null;
    }
  }
  const targetHeaderLower = new Set(
    targetHeaders ? Object.keys(targetHeaders).map((k) => k.toLowerCase()) : [],
  );

  const buildScopedHeaders = (
    base: Record<string, string>,
    hopUrl: string,
    isCrossOriginHop: boolean,
  ): Record<string, string> => {
    let hopOrigin: string | null = null;
    try {
      const hu = new URL(hopUrl);
      if ((hu.protocol === "http:" || hu.protocol === "https:") && hu.origin !== "null") {
        hopOrigin = hu.origin;
      }
    } catch {
      hopOrigin = null;
    }
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(base || {})) {
      const lk = k.toLowerCase();
      if (isCrossOriginHop) {
        if (
          lk === "host" ||
          lk === "authorization" ||
          lk === "cookie" ||
          lk === "proxy-authorization" ||
          targetHeaderLower.has(lk)
        ) {
          continue;
        }
      }
      out[k] = v;
    }
    if (!isCrossOriginHop && targetHeaders && targetOrigin && hopOrigin === targetOrigin) {
      const lowerToKey = new Map(Object.keys(out).map((k) => [k.toLowerCase(), k]));
      for (const [k, v] of Object.entries(targetHeaders)) {
        const prev = lowerToKey.get(k.toLowerCase());
        if (prev && prev !== k) delete out[prev];
        out[k] = v;
      }
    }
    return out;
  };

  const handler = async (route: PlaywrightRouteLike, request: PlaywrightRequestLike): Promise<void> => {
    const req = request ?? route.request();
    const method = (req.method() || "").trim().toUpperCase();
    const url = req.url() || "";
    const resourceType = typeof req.resourceType === "function" ? req.resourceType() : "";
    const verdict = shouldBlockHttpRequest(method, url, { runnerKind, allowReadPost });

    if (verdict.blocked) {
      await recordAndBlock(route, method, url, resourceType);
      return;
    }

    // For strict-loopback --allow-read-post, NEVER let Chromium silently follow 307/308
    // redirects to a non-loopback target (Playwright route handlers do not re-fire on redirects),
    // and NEVER carry injected --header / Authorization / Cookie across cross-origin loopback hops.
    if (verdict.reason === "allow_read_post_localhost" && typeof route.fetch === "function") {
      try {
        let currentUrl = url;
        let currentMethod = method;
        const postData = typeof req.postDataBuffer === "function" ? req.postDataBuffer() ?? undefined : undefined;
        const baseReqHeaders = typeof req.headers === "function" ? req.headers() : {};
        let initialOrigin: string | null = null;
        try {
          initialOrigin = new URL(url).origin;
        } catch {
          initialOrigin = null;
        }

        for (let hop = 0; hop <= MAX_READ_POST_REDIRECTS; hop++) {
          if (currentMethod !== "GET" && !isStrictLoopbackUrl(currentUrl)) {
            await recordAndBlock(
              route,
              currentMethod,
              currentUrl,
              resourceType,
              "allow_read_post_redirect_blocked",
            );
            return;
          }
          let curOrigin: string | null = null;
          try {
            curOrigin = new URL(currentUrl).origin;
          } catch {
            curOrigin = null;
          }
          const isCrossOriginHop = hop > 0 && (!initialOrigin || curOrigin !== initialOrigin);
          const hopHeaders = buildScopedHeaders(baseReqHeaders, currentUrl, isCrossOriginHop);
          const resp = await route.fetch({
            url: currentUrl,
            method: currentMethod,
            headers: hopHeaders,
            ...(currentMethod === "POST" && postData !== undefined ? { postData } : {}),
            maxRedirects: 0,
          });
          const status = resp.status();
          if (status === 301 || status === 302 || status === 303 || status === 307 || status === 308) {
            const loc = getHeaderCaseInsensitive(resp.headers(), "location");
            if (!loc) {
              await recordAndBlock(
                route,
                currentMethod,
                currentUrl,
                resourceType,
                "allow_read_post_redirect_blocked",
              );
              return;
            }
            let nextUrl: string;
            try {
              nextUrl = new URL(loc, currentUrl).href;
            } catch {
              await recordAndBlock(
                route,
                currentMethod,
                loc,
                resourceType,
                "allow_read_post_redirect_blocked",
              );
              return;
            }
            // Fail closed if ANY redirect from an allowReadPost POST leaves strict loopback
            if (!isStrictLoopbackUrl(nextUrl)) {
              await recordAndBlock(
                route,
                status === 307 || status === 308 ? currentMethod : "POST",
                nextUrl,
                resourceType,
                "allow_read_post_redirect_blocked",
              );
              return;
            }
            currentUrl = nextUrl;
            if (status === 301 || status === 302 || status === 303) {
              currentMethod = "GET";
            }
            if (hop === MAX_READ_POST_REDIRECTS) {
              await recordAndBlock(
                route,
                currentMethod,
                currentUrl,
                resourceType,
                "allow_read_post_too_many_redirects",
              );
              return;
            }
            continue;
          }
          await route.fulfill({ response: resp });
          return;
        }
      } catch {
        await recordAndBlock(
          route,
          method,
          url,
          resourceType,
          "allow_read_post_fetch_failed",
        );
        return;
      }
    }

    await route.continue();
  };

  // Install at CONTEXT level when available so popups (window.open / target="_blank"),
  // OOPIFs, and workers inherit the shield automatically before their first request.
  const ctx = typeof page.context === "function" ? page.context() : null;
  if (ctx && typeof ctx.route === "function") {
    await ctx.route("**/*", handler);
  } else {
    await page.route("**/*", handler);
  }

  return {
    getBlockedMutations: () => blocked.slice(),
    clearBlockedMutations: () => {
      blocked.length = 0;
    },
    uninstall: async () => {
      if (ctx && typeof ctx.unroute === "function") {
        await ctx.unroute("**/*", handler);
      } else {
        await page.unroute("**/*", handler);
      }
    },
  };
}

// ---------------------------------------------------------------------------
// ADR 0045 Secret Painting & Text Nulling Helpers (for S-257 Playwright runner)
// ---------------------------------------------------------------------------

export async function installSecretRegistry(page: PlaywrightPageLike): Promise<void> {
  const ctx = typeof page.context === "function" ? page.context() : null;
  if (ctx && typeof ctx.addInitScript === "function") {
    await ctx.addInitScript(SECRET_REG_JS);
  } else {
    await page.addInitScript(SECRET_REG_JS);
  }
}

export async function scanSecrets(page: PlaywrightPageLike): Promise<void> {
  for (const frame of page.frames()) {
    try {
      await frame.evaluate(() => {
        const hs = (globalThis as any).__hsSecret;
        if (hs && typeof hs.scan === "function") hs.scan();
      });
    } catch {
      // detached or navigating frame
    }
  }
}

interface FramePlacement {
  x: number;
  y: number;
  clip: [number, number, number, number];
}

async function resolveFrameRect(
  page: PlaywrightPageLike,
  frame: PlaywrightFrameLike,
  memo: Map<PlaywrightFrameLike, FramePlacement>,
): Promise<FramePlacement> {
  const cached = memo.get(frame);
  if (cached) return cached;

  let rect: FramePlacement;
  if (frame === page.mainFrame()) {
    const vs = page.viewportSize() ?? { width: 0, height: 0 };
    rect = { x: 0, y: 0, clip: [0, 0, vs.width, vs.height] };
  } else {
    const parentFrame = frame.parentFrame();
    if (!parentFrame) {
      throw new SafetyPolicyError("secret_frame_unplaceable", "Detached child frame has no parentFrame");
    }
    const parent = await resolveFrameRect(page, parentFrame, memo);
    const el = await frame.frameElement();
    const r = await el.evaluate((e: any) => {
      const b = e.getBoundingClientRect();
      const cs = getComputedStyle(e);
      const pl = parseFloat(cs.paddingLeft) || 0;
      const pt = parseFloat(cs.paddingTop) || 0;
      const pr = parseFloat(cs.paddingRight) || 0;
      const pb = parseFloat(cs.paddingBottom) || 0;
      return [
        b.left + e.clientLeft + pl,
        b.top + e.clientTop + pt,
        e.clientWidth - pl - pr,
        e.clientHeight - pt - pb,
      ] as [number, number, number, number];
    });
    const x = parent.x + r[0];
    const y = parent.y + r[1];
    const [cx0, cy0, cx1, cy1] = parent.clip;
    rect = {
      x,
      y,
      clip: [Math.max(cx0, x), Math.max(cy0, y), Math.min(cx1, x + r[2]), Math.min(cy1, y + r[3])],
    };
  }
  memo.set(frame, rect);
  return rect;
}

/**
 * Collect top-viewport `[x0, y0, x1, y1]` boxes of every remembered secret field currently
 * holding a value across ALL frames (including same-origin & cross-origin iframes).
 * Fails closed if a frame holding a filled secret field cannot be read or placed on screen.
 */
export async function collectSecretBoxes(
  page: PlaywrightPageLike,
): Promise<Array<[number, number, number, number]>> {
  const out: Array<[number, number, number, number]> = [];
  const memo = new Map<PlaywrightFrameLike, FramePlacement>();

  for (const frame of page.frames()) {
    let boxes: Array<[number, number, number, number]>;
    try {
      boxes = await frame.evaluate(() => {
        const hs = (globalThis as any).__hsSecret;
        return hs && typeof hs.boxes === "function" ? hs.boxes() : [];
      });
    } catch (err) {
      if (frame.isDetached()) continue;
      throw new SafetyPolicyError(
        "secret_frame_unreadable",
        `A frame's secret fields could not be read: ${String((err as Error)?.message ?? err).split("\n")[0]}`,
      );
    }
    if (!boxes || !boxes.length) continue;

    let rect: FramePlacement;
    try {
      rect = await resolveFrameRect(page, frame, memo);
    } catch (err) {
      throw new SafetyPolicyError(
        "secret_frame_unplaceable",
        `A frame holding a filled secret field could not be placed: ${String((err as Error)?.message ?? err).split("\n")[0]}`,
      );
    }
    const [cx0, cy0, cx1, cy1] = rect.clip;
    for (const [l, t, w, h] of boxes) {
      const x0 = Math.max(cx0, rect.x + l);
      const y0 = Math.max(cy0, rect.y + t);
      const x1 = Math.min(cx1, rect.x + l + w);
      const y1 = Math.min(cy1, rect.y + t + h);
      if (x1 > x0 && y1 > y0) out.push([x0, y0, x1, y1]);
    }
  }

  const vs = page.viewportSize();
  if (vs && vs.width > 0 && vs.height > 0) {
    SECRET_BOX_META.set(out, { viewportWidth: vs.width, viewportHeight: vs.height });
  }
  return out;
}

export async function collectRememberedSecretFields(
  page: PlaywrightPageLike,
): Promise<Array<[string, number, number, number, number]>> {
  const res = await page.mainFrame().evaluate(() => {
    const hs = (globalThis as any).__hsSecret;
    return hs && typeof hs.all === "function" ? hs.all() : [];
  });
  return Array.isArray(res) ? res : [];
}

export interface ScrubbableDomElement {
  tag?: string;
  type?: string;
  autocomplete?: string;
  webkit_text_security?: string;
  is_secret_input?: boolean;
  full?: [number, number, number, number];
  bbox?: [number, number, number, number];
  box_vp?: [number, number, number, number];
  text?: string | null;
  aria_label?: string | null;
  value?: string | null;
  lines?: unknown[];
  text_len?: number;
  has_text?: boolean;
  [key: string]: unknown;
}

function isElementSecretByAttrs(el: ScrubbableDomElement): boolean {
  if (el.is_secret_input) return true;
  const tag = asStr(el.tag).trim().toLowerCase();
  if (tag !== "input" && tag !== "textarea") return false;
  const t = asStr(el.type).trim().toLowerCase();
  if (tag === "input" && t === "password") return true;
  const ac = asStr(el.autocomplete).trim().toLowerCase();
  if (ac && ac.split(/\s+/).some((tok) => SECRET_AUTOCOMPLETE_TOKENS.has(tok))) return true;
  const ts = asStr(el.webkit_text_security).trim().toLowerCase();
  if (ts && ts !== "none") return true;
  return false;
}

/**
 * ADR 0045 DOM text nulling:
 * - Remembered secret fields (`[tag, left, top, width, height]`) blank by IDENTITY (`tag` + box ±1 px),
 *   preserving floating labels and "Show password" toggle buttons drawn inside the field's box.
 * - Explicit `--mask` boxes (`[left, top, width, height]`) blank by CONTAINMENT.
 */
export function blankSecretElementText<T extends ScrubbableDomElement>(
  elements: T[],
  rememberedSecretFields: Array<[string, number, number, number, number]> = [],
  maskBoxes: Array<[number, number, number, number]> = [],
): T[] {
  return elements.map((orig) => {
    const el = { ...orig };
    const tag = asStr(el.tag).trim().toLowerCase();
    const box = el.full ?? el.bbox ?? el.box_vp;
    let blank = isElementSecretByAttrs(el);

    if (!blank && Array.isArray(box) && box.length === 4 && rememberedSecretFields.length > 0) {
      const [eL, eT, eW, eH] = box;
      blank = rememberedSecretFields.some(
        ([fTag, fL, fT, fW, fH]) =>
          String(fTag).trim().toLowerCase() === tag &&
          Math.abs(eL - fL) <= 1 &&
          Math.abs(eT - fT) <= 1 &&
          Math.abs(eW - fW) <= 1 &&
          Math.abs(eH - fH) <= 1,
      );
    }

    if (!blank && Array.isArray(box) && box.length === 4 && maskBoxes.length > 0) {
      const [eL, eT, eW, eH] = box;
      blank = maskBoxes.some(
        ([mL, mT, mW, mH]) =>
          eL >= mL - 1 && eT >= mT - 1 && eL + eW <= mL + mW + 1 && eT + eH <= mT + mH + 1,
      );
    }

    if (blank) {
      el.text = null;
      if ("aria_label" in el) el.aria_label = null;
      if ("value" in el) el.value = null;
      if ("lines" in el) el.lines = [];
      if ("text_len" in el) el.text_len = 0;
      if ("has_text" in el) el.has_text = false;
    }
    return el;
  });
}

/**
 * Paint solid mask rectangles over `[x0, y0, x1, y1]` CSS-pixel secret boxes on a captured
 * screenshot buffer using an isolated blank browser page canvas (never mutating the target DOM).
 *
 * Automatically scales boxes for HiDPI (`deviceScaleFactor > 1`) screenshots using explicit
 * `dpr`, explicit `viewport`, or the viewport metadata captured by `collectSecretBoxes(page)`,
 * with `Math.floor`/`Math.ceil` rounding to eliminate 1 px fractional slivers.
 */
export async function paintSecretBoxes(
  browser: PlaywrightBrowserLike,
  imageBuffer: Buffer,
  format: "png" | "jpeg" | "webp",
  boxes: Array<[number, number, number, number]>,
  maskColorOrOpts: string | PaintSecretBoxesOptions = MASK_COLOR,
): Promise<Buffer> {
  if (!boxes.length) return imageBuffer;
  const opts: PaintSecretBoxesOptions =
    typeof maskColorOrOpts === "string" ? { maskColor: maskColorOrOpts } : maskColorOrOpts || {};
  const maskColor = opts.maskColor ?? MASK_COLOR;
  const meta = SECRET_BOX_META.get(boxes);
  const vpW = opts.viewport?.width ?? meta?.viewportWidth ?? 0;
  const vpH = opts.viewport?.height ?? meta?.viewportHeight ?? 0;
  const explicitDpr = typeof opts.dpr === "number" && opts.dpr > 0 ? opts.dpr : 0;

  const mime = format === "png" ? "image/png" : format === "webp" ? "image/webp" : "image/jpeg";
  const quality = format === "jpeg" ? 0.82 : format === "webp" ? 0.75 : undefined;
  const p = await browser.newPage();
  try {
    const b64 = await p.evaluate(
      async ({
        src,
        boxes: rects,
        outMime,
        outQuality,
        color,
        dpr,
        viewportW,
        viewportH,
      }: {
        src: string;
        boxes: Array<[number, number, number, number]>;
        outMime: string;
        outQuality?: number;
        color: string;
        dpr: number;
        viewportW: number;
        viewportH: number;
      }) => {
        const im = new Image();
        im.src = src;
        await im.decode();
        const c = document.createElement("canvas");
        c.width = im.naturalWidth;
        c.height = im.naturalHeight;
        const g = c.getContext("2d")!;
        g.drawImage(im, 0, 0);
        const scaleX = dpr > 0 ? dpr : viewportW > 0 ? im.naturalWidth / viewportW : 1;
        const scaleY = dpr > 0 ? dpr : viewportH > 0 ? im.naturalHeight / viewportH : 1;
        g.fillStyle = color;
        for (const [x0, y0, x1, y1] of rects) {
          const sx0 = Math.max(0, Math.floor(x0 * scaleX));
          const sy0 = Math.max(0, Math.floor(y0 * scaleY));
          const sx1 = Math.min(c.width, Math.ceil(x1 * scaleX));
          const sy1 = Math.min(c.height, Math.ceil(y1 * scaleY));
          if (sx1 > sx0 && sy1 > sy0) {
            g.fillRect(sx0, sy0, sx1 - sx0, sy1 - sy0);
          }
        }
        const dataUrl = outQuality !== undefined ? c.toDataURL(outMime, outQuality) : c.toDataURL(outMime);
        return dataUrl.split(",")[1];
      },
      {
        src: `data:${mime};base64,${imageBuffer.toString("base64")}`,
        boxes,
        outMime: mime,
        outQuality: quality,
        color: maskColor,
        dpr: explicitDpr,
        viewportW: vpW,
        viewportH: vpH,
      },
    );
    return Buffer.from(b64, "base64");
  } finally {
    await p.close();
  }
}

/**
 * In-page DOM helper for S-257 runner: extracts normalized `ClickTarget` descriptors for
 * candidate interactive elements on the current page.
 *
 * ADR 0045 secret hygiene: NEVER extracts `.value` on non-button inputs and nulls all text,
 * aria_label, title, and value fields for any element matching `SECRET_INPUTS`, computed
 * `-webkit-text-security != "none"`, or remembered by `window.__hsSecret`.
 * Also resolves `aria-labelledby`, `img[alt]`, `svg > title`, external `form="<id>"`, and
 * SPA checkout/account route path context so hidden labels cannot evade the denylist.
 */
export const EXTRACT_CLICKABLES_JS = `() => {
  const SECRET = ${JSON.stringify(SECRET_INPUTS)};
  const pageUrl = window.location.href;
  const pagePath = (window.location && window.location.pathname) ? window.location.pathname : "";
  const routeCtx = /(checkout|billing|payment|account|settings|security|admin|cart)/i.test(pagePath) ? pagePath : "";
  const out = [];
  const isSecretEl = el => {
    try { if (window.__hsSecret && typeof window.__hsSecret.has === "function" && window.__hsSecret.has(el)) return true; } catch (x) {}
    try { if (el.closest && el.closest(SECRET)) return true; } catch (x) {}
    const t = el.tagName ? el.tagName.toLowerCase() : "";
    if (t === "input" || t === "textarea") {
      const cs = getComputedStyle(el);
      const ts = cs.getPropertyValue("-webkit-text-security") || cs.webkitTextSecurity || "none";
      if (ts && ts !== "none") return true;
    }
    return false;
  };
  const formCtx = el => {
    let f = el.closest ? el.closest("form, [role='form'], [data-checkout], [data-billing]") : null;
    if (!f && el.getAttribute && el.getAttribute("form")) {
      f = document.getElementById(el.getAttribute("form"));
    }
    const parts = [];
    if (f) {
      parts.push(
        f.id || "",
        f.getAttribute("name") || "",
        f.getAttribute("action") || "",
        f.getAttribute("aria-label") || "",
        typeof f.className === "string" ? f.className : "",
      );
    }
    if (routeCtx) parts.push(routeCtx);
    return parts.filter(Boolean).join(" ").trim();
  };
  const uiKind = el => {
    if (el.closest && el.closest("[aria-roledescription='carousel'], [data-carousel]")) return "carousel";
    if (el.closest && el.closest("[data-accordion], .accordion")) return "accordion";
    if (el.closest && el.closest("[data-filter], [role='toolbar']")) return "filter";
    return "";
  };
  const accessibleExtra = el => {
    const bits = [];
    const ariaLabel = el.getAttribute("aria-label") || "";
    if (ariaLabel) bits.push(ariaLabel);
    const lby = (el.getAttribute("aria-labelledby") || "").trim();
    if (lby) {
      for (const id of lby.split(/\\s+/)) {
        const ref = document.getElementById(id);
        if (ref && !isSecretEl(ref)) {
          const txt = (ref.innerText || ref.textContent || "").replace(/\\s+/g, " ").trim();
          if (txt) bits.push(txt);
        }
      }
    }
    for (const img of el.querySelectorAll("img[alt]")) {
      const alt = (img.getAttribute("alt") || "").trim();
      if (alt) bits.push(alt);
    }
    for (const st of el.querySelectorAll("svg title")) {
      const t = (st.textContent || "").replace(/\\s+/g, " ").trim();
      if (t) bits.push(t);
    }
    return bits.join(" ").trim();
  };
  const nodes = document.querySelectorAll("a[href], button, summary, details, input, textarea, [role], [aria-controls], [aria-expanded], [aria-pressed], [data-hs-explore], [contenteditable]");
  for (const el of nodes) {
    const r = el.getBoundingClientRect();
    if (r.width < 1 || r.height < 1) continue;
    const tag = el.tagName.toLowerCase();
    const role = (el.getAttribute("role") || "").toLowerCase();
    const type = (el.getAttribute("type") || "").toLowerCase();
    const secret = isSecretEl(el);
    const ctx = formCtx(el);
    const allowBtnValue = !secret && (tag === "button" || (tag === "input" && (type === "button" || type === "submit" || type === "reset")));
    out.push({
      tag,
      role,
      type,
      text: secret ? "" : (el.innerText || "").replace(/\\s+/g, " ").trim(),
      aria_label: secret ? "" : accessibleExtra(el),
      title: secret ? "" : (el.getAttribute("title") || ""),
      value: allowBtnValue ? (el.getAttribute("value") || "") : "",
      href: el.getAttribute("href") || "",
      resolved_href: tag === "a" && typeof el.href === "string" ? el.href : "",
      page_url: pageUrl,
      aria_controls: el.getAttribute("aria-controls") || "",
      aria_expanded: el.getAttribute("aria-expanded"),
      aria_pressed: el.getAttribute("aria-pressed"),
      in_form: Boolean(el.closest && el.closest("form")) || Boolean(el.getAttribute("form")),
      form: el.getAttribute("form") || "",
      form_context: ctx,
      has_data_hs_explore: el.hasAttribute("data-hs-explore") && (el.getAttribute("data-hs-explore") || "").toLowerCase() !== "false",
      ui_kind: uiKind(el),
      is_contenteditable: Boolean(el.isContentEditable),
      formaction: el.getAttribute("formaction") || "",
      action_kind: "click",
    });
  }
  return out;
}`;
