/**
 * `@heatshotai/cli capture-local` subcommand plugin (E-031 S-225).
 *
 * Implements E-030's frozen `CliCommand` plugin contract (`mcp/src/commands/types.ts` + `registry.ts`)
 * with zero static dependency on E-030 files so this module compiles and runs standalone before
 * E-030 merges and integrates seamlessly once E-030's `registry.ts` dynamically imports `./capture-local.js`.
 */

import { execFileSync, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// ---- Frozen E-030 CLI plugin interfaces (structurally identical to mcp/src/commands/types.ts) ----

export interface CliGlobalFlags {
  json: boolean;
  yes: boolean;
  dryRun: boolean;
  apiUrl?: string;
  authUrl?: string;
  help: boolean;
}

export interface CliCommandContext {
  args: string[];
  flags: CliGlobalFlags;
  stdout: NodeJS.WritableStream;
  stderr: NodeJS.WritableStream;
  env: NodeJS.ProcessEnv;
  cwd: string;
  isTTY: boolean;
}

export interface CliCommand {
  name: string;
  summary: string;
  usage: string;
  run(ctx: CliCommandContext): Promise<number>;
}

export interface CliJsonError {
  code: string;
  message: string;
  fix?: string;
}

export interface CliJsonResult<T = unknown> {
  ok: boolean;
  command: string;
  data?: T;
  error?: CliJsonError;
}

export interface ResolvedAuth {
  header: string;
  source: 'env' | 'credentials';
  envVar?: 'HEATSHOT_API_KEY' | 'HEATSHOT_ACCESS_TOKEN';
  tokenType?: 'api_key' | 'oauth';
  credentialsPath?: string;
  expired?: boolean;
}

interface DynamicAuthStore {
  resolveAuthHeader?: (env?: NodeJS.ProcessEnv) => Promise<ResolvedAuth | null>;
  resolveApiUrl?: (flags?: Partial<Pick<CliGlobalFlags, 'apiUrl'>>, env?: NodeJS.ProcessEnv) => string;
  redactSecrets?: (text: string, extraSecrets?: readonly string[]) => string;
}

const DEFAULT_API_URL = 'https://api.heatshot.ai';
const LINK_ID_RE = /\b(upl_[0-9]{24}|upu_l[0-9]{23})\b/;
const SENSITIVE_KEYS = new Set([
  'access_token',
  'refresh_token',
  'id_token',
  'device_code',
  'client_secret',
  'api_key',
  'apikey',
  'authorization',
  'token',
  'code_verifier',
  'claim_token',
  'secret',
  'password',
  'upload_url',
  'put_url',
]);

let cachedAuthStore: DynamicAuthStore | null | undefined;

async function loadAuthStore(): Promise<DynamicAuthStore | null> {
  if (cachedAuthStore !== undefined) return cachedAuthStore;
  const specifier = './auth-store.js';
  try {
    const mod = (await import(specifier)) as DynamicAuthStore;
    cachedAuthStore = mod && typeof mod === 'object' ? mod : null;
  } catch {
    cachedAuthStore = null;
  }
  return cachedAuthStore;
}

export function stripControlChars(text: string, keepNewlines = false): string {
  if (!text) return text;
  let out = text
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '')
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '')
    .replace(/\x1b[@-Z\\-_]/g, '');
  out = keepNewlines
    ? out.replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, '')
    : out.replace(/[\x00-\x1f\x7f-\x9f]/g, '');
  return out;
}

function recordSecretValue(extraSecrets: string[], raw: string | undefined | null): void {
  if (typeof raw !== 'string') return;
  const trimmed = raw.trim();
  if (trimmed.length >= 6) {
    extraSecrets.push(trimmed);
  }
  const bare = trimmed.replace(/^(?:Bearer|Basic|Token)\s+/i, '').trim();
  if (bare.length >= 6 && bare !== trimmed) {
    extraSecrets.push(bare);
  }
}

/**
 * Redact API keys, Bearer tokens, JWTs, URL credentials, and signed upload query parameters (HI-148).
 */
export function redactSecrets(text: string, extraSecrets: readonly string[] = []): string {
  if (!text) return text;
  let out = text;

  const sortedSecrets = [...new Set(extraSecrets.filter((s) => typeof s === 'string' && s.length >= 6))].sort(
    (a, b) => b.length - a.length,
  );
  for (const secret of sortedSecrets) {
    out = out.split(secret).join('[REDACTED]');
  }

  out = out.replace(/\bhsk_[A-Za-z0-9._-]{4,}/g, 'hsk_[REDACTED]');
  out = out.replace(/\bclm_[A-Za-z0-9._-]{4,}/g, 'clm_[REDACTED]');
  out = out.replace(/\bhs[dr]_[A-Za-z0-9._-]{4,}/g, '[REDACTED_TOKEN]');
  out = out.replace(/\bvk_[A-Za-z0-9._-]{4,}/g, 'vk_[REDACTED]');
  out = out.replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{6,}\b/g, '[REDACTED_JWT]');
  out = out.replace(/(\bBearer\s+)([A-Za-z0-9._~+/=-]{6,})/gi, '$1[REDACTED]');
  out = out.replace(
    /("(?:access_token|refresh_token|id_token|device_code|client_secret|api_key|authorization|code_verifier|claim_token|upload_url|put_url)"\s*:\s*")([^"]+)(")/gi,
    '$1[REDACTED]$3',
  );
  out = out.replace(
    /(\b(?:access_token|refresh_token|id_token|device_code|client_secret|api_key|code_verifier|claim_token|token|sig|signature|vercel-blob-signature|vercel-blob-delegation|vercel-blob-client-token)=)([^&\s"'`<>]+)/gi,
    '$1[REDACTED]',
  );
  out = out.replace(/(https?:\/\/)([^/\s:@]+):([^/\s@]+)@/gi, '$1[REDACTED]:[REDACTED]@');
  return out;
}

function scrubSecrets<T>(value: T, extraSecrets: readonly string[] = []): T {
  if (typeof value === 'string') {
    return redactSecrets(value, extraSecrets) as unknown as T;
  }
  if (Array.isArray(value)) {
    return value.map((item) => scrubSecrets(item, extraSecrets)) as unknown as T;
  }
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (SENSITIVE_KEYS.has(k.toLowerCase()) && typeof v === 'string' && v.length > 0) {
        out[k] = '[REDACTED]';
      } else {
        out[k] = scrubSecrets(v, extraSecrets);
      }
    }
    return out as T;
  }
  return value;
}

function validateUrlCommon(raw: string, label: string): { trimmed: string; parsed: URL } {
  const trimmed = raw.trim();
  if (!trimmed || /[\r\n\0\x01-\x1f\x7f]/.test(trimmed)) {
    throw new Error(`${label} must be a single-line https:// URL without control characters`);
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Invalid ${label}: ${stripControlChars(trimmed)}`);
  }
  if (parsed.username || parsed.password) {
    throw new Error(`${label} must not contain embedded credentials`);
  }
  const host = parsed.hostname.toLowerCase();
  const isLoopback = host === 'localhost' || host === '127.0.0.1' || host === '[::1]' || host === '::1';
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && isLoopback)) {
    throw new Error(
      `${label} must use https:// (or http:// strictly on localhost / 127.0.0.1 / [::1]); refused ${parsed.protocol}//${parsed.hostname}`,
    );
  }
  return { trimmed, parsed };
}

function validateApiUrl(raw: string, label: string): string {
  return validateUrlCommon(raw, label).parsed.toString().replace(/\/+$/, '');
}

/**
 * Validate an opaque signed upload URL without mutating trailing slashes or query encoding.
 */
function validateUploadUrl(raw: string, label: string): string {
  return validateUrlCommon(raw, label).trimmed;
}

const SAFE_CROSS_ORIGIN_FETCH_HEADERS = new Set([
  'accept',
  'accept-encoding',
  'accept-language',
  'cache-control',
  'pragma',
  'user-agent',
  'x-heatshot-surface',
]);
const MANUAL_REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const MAX_MANUAL_REDIRECTS = 5;

/**
 * Self-contained manual-redirect fetch helper matching `http.ts:cliFetchJson` policy
 * (keeps `capture-local.js` standalone-importable without sibling modules; E-047 S-317, F-3d03f20f1b).
 */
async function safeManualFetch(
  url: string,
  options: {
    method: 'GET' | 'POST';
    headers?: Record<string, string>;
    body?: string;
    signal?: AbortSignal;
    fetcher?: typeof fetch;
  },
): Promise<Response> {
  validateUrlCommon(url, 'Request URL');
  const fetcher = options.fetcher ?? globalThis.fetch;
  let currentUrl = url;
  let currentParsed = new URL(currentUrl);
  let currentMethod: 'GET' | 'POST' = options.method;
  let currentBody = options.body;
  const currentHeaders: Record<string, string> = { ...(options.headers ?? {}) };

  for (let hop = 0; hop <= MAX_MANUAL_REDIRECTS; hop += 1) {
    const res = await fetcher(currentUrl, {
      method: currentMethod,
      headers: currentHeaders,
      body: currentBody,
      redirect: 'manual',
      ...(options.signal ? { signal: options.signal } : {}),
    });

    if (!MANUAL_REDIRECT_STATUSES.has(res.status)) {
      return res;
    }

    await res.body?.cancel?.().catch(() => {});
    const location = res.headers.get('location')?.trim();
    if (!location) {
      throw new Error(`Refused HTTP ${res.status} redirect with missing Location header`);
    }
    if (hop >= MAX_MANUAL_REDIRECTS) {
      throw new Error(`Refused redirect: exceeded maximum of ${MAX_MANUAL_REDIRECTS} hops`);
    }
    let nextParsed: URL;
    try {
      nextParsed = new URL(location, currentUrl);
    } catch {
      throw new Error(`Refused HTTP ${res.status} redirect to invalid Location URL`);
    }
    validateUrlCommon(nextParsed.toString(), 'Redirect URL');
    if (currentParsed.protocol === 'https:' && nextParsed.protocol !== 'https:') {
      throw new Error(
        `Refused HTTP ${res.status} redirect: protocol downgrade from https: to ${nextParsed.protocol} is forbidden`,
      );
    }
    const crossOrigin = nextParsed.origin !== currentParsed.origin;
    if (crossOrigin) {
      if (res.status === 307 || res.status === 308) {
        throw new Error(
          `Refused cross-origin HTTP ${res.status} redirect from ${currentParsed.origin} to ${nextParsed.origin}`,
        );
      }
      const hasSensitive = Object.keys(currentHeaders).some(
        (k) => !SAFE_CROSS_ORIGIN_FETCH_HEADERS.has(k.toLowerCase()),
      );
      if (hasSensitive || currentBody !== undefined || currentMethod !== 'GET') {
        throw new Error(
          `Refused cross-origin HTTP ${res.status} redirect for authenticated or body-bearing request from ${currentParsed.origin} to ${nextParsed.origin}`,
        );
      }
    }
    if ((res.status === 301 || res.status === 302 || res.status === 303) && currentMethod !== 'GET') {
      currentMethod = 'GET';
      currentBody = undefined;
      for (const k of Object.keys(currentHeaders)) {
        if (k.toLowerCase() === 'content-type') delete currentHeaders[k];
      }
    }
    currentUrl = nextParsed.toString();
    currentParsed = nextParsed;
  }

  throw new Error(`Refused redirect: exceeded maximum of ${MAX_MANUAL_REDIRECTS} hops`);
}

function getFallbackCredentialsPath(env: NodeJS.ProcessEnv): string {
  if (env.XDG_CONFIG_HOME?.trim()) {
    return path.join(env.XDG_CONFIG_HOME.trim(), 'heatshot', 'credentials.json');
  }
  const home = env.HOME || os.homedir();
  return path.join(home, '.config', 'heatshot', 'credentials.json');
}

function readFallbackCredentials(env: NodeJS.ProcessEnv): { access_token: string; api_url?: string } | null {
  try {
    const raw = fs.readFileSync(getFallbackCredentialsPath(env), 'utf8');
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object') return null;
    if (typeof parsed.access_token !== 'string' || !parsed.access_token.trim()) return null;
    return {
      access_token: parsed.access_token.trim(),
      ...(typeof parsed.api_url === 'string' && parsed.api_url.trim() ? { api_url: parsed.api_url.trim() } : {}),
    };
  } catch {
    return null;
  }
}

async function resolveAuth(env: NodeJS.ProcessEnv): Promise<ResolvedAuth | null> {
  const store = await loadAuthStore();
  if (store?.resolveAuthHeader) {
    return store.resolveAuthHeader(env);
  }
  const apiKey = env.HEATSHOT_API_KEY?.trim();
  if (apiKey) {
    return {
      header: /^Bearer\s+/i.test(apiKey) ? apiKey : `Bearer ${apiKey}`,
      source: 'env',
      envVar: 'HEATSHOT_API_KEY',
      tokenType: 'api_key',
    };
  }
  const token = env.HEATSHOT_ACCESS_TOKEN?.trim();
  if (token) {
    return {
      header: /^Bearer\s+/i.test(token) ? token : `Bearer ${token}`,
      source: 'env',
      envVar: 'HEATSHOT_ACCESS_TOKEN',
    };
  }
  const stored = readFallbackCredentials(env);
  if (!stored) return null;
  return {
    header: /^Bearer\s+/i.test(stored.access_token) ? stored.access_token : `Bearer ${stored.access_token}`,
    source: 'credentials',
    credentialsPath: getFallbackCredentialsPath(env),
  };
}

async function resolveApiBaseUrl(
  flags: Partial<Pick<CliGlobalFlags, 'apiUrl'>>,
  env: NodeJS.ProcessEnv,
): Promise<string> {
  const store = await loadAuthStore();
  if (store?.resolveApiUrl) {
    return store.resolveApiUrl(flags, env);
  }
  if (flags.apiUrl?.trim()) return validateApiUrl(flags.apiUrl, 'API URL');
  if (env.HEATSHOT_API_URL?.trim()) return validateApiUrl(env.HEATSHOT_API_URL, 'HEATSHOT_API_URL');
  const stored = readFallbackCredentials(env);
  if (stored?.api_url) return validateApiUrl(stored.api_url, 'stored API URL');
  return DEFAULT_API_URL;
}

export const CHROME_LAUNCH_ARGS: readonly string[] = [
  '--hide-scrollbars',
  '--mute-audio',
  '--disable-dev-shm-usage',
  '--disable-threaded-animation',
  '--autoplay-policy=no-user-gesture-required',
];

export const NO_SANDBOX_LAUNCH_ARGS: readonly string[] = ['--no-sandbox', '--disable-setuid-sandbox'];

const SANDBOX_LAUNCH_ERROR_RE =
  /no usable sandbox|clone_newuser|setuid|suid_sandbox|chrome_sandbox|operation not permitted|failed to move to new namespace|user\s*namespaces?|zygote_host_impl_linux|zygote.*failed|running as root without --no-sandbox|namespace.*sandbox|landlock/i;

export class LocalCaptureError extends Error {
  readonly code: string;
  readonly fix?: string;

  constructor(code: string, message: string, fix?: string) {
    super(message);
    this.name = 'LocalCaptureError';
    this.code = code;
    this.fix = fix;
  }
}

export function isSandboxLaunchError(err: unknown): boolean {
  const msg = String((err && typeof err === 'object' && 'message' in err ? (err as Error).message : err) || '');
  return SANDBOX_LAUNCH_ERROR_RE.test(msg);
}

/**
 * Resolve `playwright-core` (or `playwright`) from `$PLAYWRIGHT_CORE`, package-anchored
 * dependencies, npm global root, or `$HOME/.local/lib/node_modules`.
 * Never resolves from untrusted `cwd/node_modules` (E-047 S-317, F-d4a9de87a6).
 */
export function resolvePlaywrightCore(opts: {
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  npmGlobalRoot?: string;
  load?: (id: string) => any;
} = {}): any {
  const env = opts.env ?? process.env;
  const req = createRequire(import.meta.url);
  const load = opts.load ?? ((id: string) => req(id));
  const tries: Array<string | undefined> = [
    env.PLAYWRIGHT_CORE,
    'playwright-core',
    'playwright',
  ];
  if (typeof opts.npmGlobalRoot === 'string') {
    if (opts.npmGlobalRoot) {
      tries.push(
        path.join(opts.npmGlobalRoot, 'playwright-core'),
        path.join(opts.npmGlobalRoot, 'playwright'),
      );
    }
  } else {
    try {
      const g = execFileSync('npm', ['root', '-g'], {
        cwd: os.tmpdir(),
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim();
      if (g) {
        tries.push(path.join(g, 'playwright-core'), path.join(g, 'playwright'));
      }
    } catch {
      // ignore npm lookup failure
    }
  }
  if (env.HOME) {
    tries.push(path.join(env.HOME, '.local/lib/node_modules/playwright-core'));
  }
  for (const t of tries) {
    if (!t) continue;
    try {
      return load(t);
    } catch {
      // try next
    }
  }
  throw new LocalCaptureError(
    'playwright_missing',
    'playwright-core is not installed or could not be resolved.',
    'Install Playwright and Chromium: npm i -g playwright-core && npx playwright-core install chromium (or set PLAYWRIGHT_CORE to an existing playwright-core directory).',
  );
}

function isNoSandboxOptIn(
  allowNoSandbox?: boolean,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (allowNoSandbox === true) return true;
  const raw = (env.HEATSHOT_ALLOW_NO_SANDBOX ?? '').trim().toLowerCase();
  return raw === '1' || raw === 'true';
}

/**
 * Launch headless Chromium, failing closed on Linux sandbox errors unless the caller
 * explicitly opts in via `--no-sandbox` (`allowNoSandbox: true`) or `HEATSHOT_ALLOW_NO_SANDBOX=1`
 * (E-047 S-317, Primitive F-d770e3f5c8).
 */
export async function launchChromiumWithFallback(
  chromium: { launch(opts: Record<string, unknown>): Promise<any> },
  opts: {
    platform?: NodeJS.Platform;
    args?: readonly string[];
    allowNoSandbox?: boolean;
    env?: NodeJS.ProcessEnv;
    log?: ((msg: string) => void) | null;
  } = {},
): Promise<{ browser: any; sandbox_fallback: boolean }> {
  const platform = opts.platform ?? process.platform;
  const baseArgs = [...(opts.args ?? CHROME_LAUNCH_ARGS)];
  const errors: unknown[] = [];
  for (const channelOpt of [{ channel: 'chrome' }, {}]) {
    try {
      const browser = await chromium.launch({ ...channelOpt, headless: true, args: baseArgs });
      return { browser, sandbox_fallback: false };
    } catch (e) {
      errors.push(e);
    }
  }
  const firstLine = (e: unknown) =>
    String((e && typeof e === 'object' && 'message' in e ? (e as Error).message : e) || 'unknown error').split('\n')[0];

  if (platform === 'linux' && errors.some(isSandboxLaunchError)) {
    const sandboxErr = errors.find(isSandboxLaunchError) ?? errors[errors.length - 1];
    if (!isNoSandboxOptIn(opts.allowNoSandbox, opts.env)) {
      throw new LocalCaptureError(
        'sandbox_launch_failed',
        `Chromium sandbox launch failed on Linux (${firstLine(sandboxErr)}). Automatic --no-sandbox fallback is disabled by default.`,
        'Enable Linux user namespaces or configure the Chromium SUID sandbox. If running inside an isolated container where Chromium sandboxing is unavailable, explicitly opt in with --no-sandbox or HEATSHOT_ALLOW_NO_SANDBOX=1.',
      );
    }
    const retryArgs = [...baseArgs, ...NO_SANDBOX_LAUNCH_ARGS];
    let lastRetry: unknown = null;
    for (const channelOpt of [{ channel: 'chrome' }, {}]) {
      try {
        const browser = await chromium.launch({ ...channelOpt, headless: true, args: retryArgs });
        if (opts.log) opts.log('browser launched with --no-sandbox (explicit opt-in)');
        return { browser, sandbox_fallback: true };
      } catch (e) {
        lastRetry = e;
      }
    }
    throw new LocalCaptureError(
      'sandbox_launch_failed',
      `Chromium failed to launch even after explicit --no-sandbox retry: ${firstLine(lastRetry)}`,
      'Install Chromium and its system libraries: npx playwright-core install chromium && npx playwright-core install-deps chromium (or install Google Chrome).',
    );
  }
  const last = errors[errors.length - 1];
  throw new LocalCaptureError(
    'browser_missing',
    `No browser could be started: ${firstLine(last)}`,
    'Install Chromium for Playwright: npx playwright-core install chromium (or install Google Chrome).',
  );
}

/**
 * Create a private `0o700` scratch directory under `${TMPDIR:-os.tmpdir()}/heatshot-*`
 * so local captures and runners never leave files in CWD.
 */
export function createHeatshotScratchDir(env: NodeJS.ProcessEnv = process.env): string {
  const tmpRoot = path.resolve((env.TMPDIR && env.TMPDIR.trim()) || os.tmpdir());
  fs.mkdirSync(tmpRoot, { recursive: true });
  const scratchDir = fs.mkdtempSync(path.join(tmpRoot, 'heatshot-'));
  try {
    fs.chmodSync(scratchDir, 0o700);
  } catch {
    // best-effort on platforms without POSIX chmod
  }
  return scratchDir;
}

/**
 * Remove a private scratch directory cleanly (best-effort, recursive).
 */
export function cleanupHeatshotScratchDir(scratchDir: string | null | undefined): boolean {
  if (!scratchDir) return true;
  try {
    fs.rmSync(scratchDir, { recursive: true, force: true });
    return !fs.existsSync(scratchDir);
  } catch {
    return false;
  }
}

/**
 * Record user-supplied `--header` values (including individual Cookie pairs) into `extraSecrets`
 * so HI-148 redaction scrubs them from stdout, stderr, and JSON output.
 */
export function recordSecretHeaderValues(extraSecrets: string[], headers: readonly string[]): void {
  for (const h of headers) {
    const idx = h.indexOf(':');
    if (idx !== -1) {
      const hName = h.slice(0, idx).trim().toLowerCase();
      const hv = h.slice(idx + 1).trim();
      recordSecretValue(extraSecrets, hv);
      if (hName === 'cookie') {
        for (const pair of hv.split(';')) {
          const eq = pair.indexOf('=');
          if (eq !== -1) recordSecretValue(extraSecrets, pair.slice(eq + 1).trim());
        }
      }
    }
  }
}

/**
 * Best-effort parse a Playwright `--storage-state` JSON file and register all non-empty
 * `cookies[].value` and `origins[].localStorage[].value` entries in `extraSecrets` so
 * `redactSecrets` scrubs them everywhere (HI-148).
 */
export function recordStorageStateSecrets(
  extraSecrets: string[],
  storageStatePath: string | undefined | null,
): void {
  if (!storageStatePath || typeof storageStatePath !== 'string') return;
  let parsed: unknown;
  try {
    const raw = fs.readFileSync(storageStatePath, 'utf8');
    parsed = JSON.parse(raw);
  } catch {
    return;
  }
  if (!parsed || typeof parsed !== 'object') return;
  const obj = parsed as Record<string, unknown>;
  if (Array.isArray(obj.cookies)) {
    for (const cookie of obj.cookies) {
      if (cookie && typeof cookie === 'object') {
        const val = (cookie as Record<string, unknown>).value;
        if (typeof val === 'string') recordSecretValue(extraSecrets, val);
      }
    }
  }
  if (Array.isArray(obj.origins)) {
    for (const origin of obj.origins) {
      if (!origin || typeof origin !== 'object') continue;
      const ls = (origin as Record<string, unknown>).localStorage;
      if (!Array.isArray(ls)) continue;
      for (const item of ls) {
        if (item && typeof item === 'object') {
          const val = (item as Record<string, unknown>).value;
          if (typeof val === 'string') recordSecretValue(extraSecrets, val);
        }
      }
    }
  }
}

/**
 * Parse repeated `--header 'Name: Value'` flags into a header map, failing closed on bad syntax.
 */
export function parseHeaderFlags(headers: readonly string[]): {
  headers?: Record<string, string>;
  error?: CliJsonError;
} {
  const out: Record<string, string> = {};
  for (const h of headers) {
    const m = /^([^:\s]+)\s*:\s*(.*)$/.exec(h);
    if (!m) {
      return {
        error: {
          code: 'invalid_args',
          message: `--header must use 'Name: value' format.`,
          fix: `Example: --header 'X-Preview-Auth: secret'`,
        },
      };
    }
    const name = m[1].trim();
    const val = m[2].trim();
    if (/[\r\n\0]/.test(name) || /[\r\n\0]/.test(val)) {
      return {
        error: {
          code: 'invalid_args',
          message: `--header must not contain control or newline characters.`,
          fix: `Provide a single-line 'Name: value' header.`,
        },
      };
    }
    out[name] = val;
  }
  return { headers: out };
}

/**
 * Resolve `play_clock.js` strictly from package-bundled `mcp/dist/assets/` or monorepo-relative
 * paths anchored to `import.meta.url`. Never searches untrusted `cwd` (E-047 S-317, F-d4a9de87a6).
 */
export function resolvePlayClockPath(_cwd?: string): string | null {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(here, '../assets/play_clock.js'),
    path.resolve(here, '../../assets/play_clock.js'),
    path.resolve(here, '../../../render/play_clock.js'),
    path.resolve(here, '../../render/play_clock.js'),
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return null;
}

/**
 * Resolve `capture-survey.mjs` from explicit `HEATSHOT_CAPTURE_SURVEY_PATH` override,
 * package-bundled `mcp/dist/assets/`, or monorepo-relative paths anchored to `import.meta.url`.
 * Never searches untrusted `cwd` (E-047 S-317, F-d4a9de87a6).
 */
export function resolveCaptureScriptPath(env: NodeJS.ProcessEnv, cwd?: string): string | null {
  const override = env.HEATSHOT_CAPTURE_SURVEY_PATH?.trim();
  if (override) {
    const resolved = path.resolve(cwd ?? process.cwd(), override);
    return fs.existsSync(resolved) ? resolved : null;
  }
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(here, '../assets/capture-survey.mjs'),
    path.resolve(here, '../../assets/capture-survey.mjs'),
    path.resolve(here, '../capture-survey.mjs'),
    path.resolve(here, '../../../tools/local-survey/capture-survey.mjs'),
    path.resolve(here, '../../tools/local-survey/capture-survey.mjs'),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

interface ParsedCaptureArgs {
  url?: string;
  uploadId?: string;
  putUrl?: string;
  putUrlFile?: string;
  viewports?: string;
  desktop: boolean;
  mobile: boolean;
  both: boolean;
  selectors?: string;
  doActions?: string;
  storageState?: string;
  headers: string[];
  mask?: string;
  label?: string;
  keepZip: boolean;
  noSandbox: boolean;
  out?: string;
  json: boolean;
  dryRun: boolean;
  yes: boolean;
  help: boolean;
  apiUrl?: string;
  authUrl?: string;
}

const VALUE_FLAGS = new Set([
  'url',
  'upload',
  'target-id',
  'put-url',
  'put',
  'put-url-file',
  'viewports',
  'selectors',
  'do',
  'storage-state',
  'header',
  'mask',
  'label',
  'out',
  'api-url',
  'auth-url',
]);

const BOOL_FLAGS = new Set(['desktop', 'mobile', 'both', 'keep-zip', 'no-sandbox', 'json', 'dry-run', 'yes', 'help']);

function parseCaptureArgs(
  argv: readonly string[],
  globalFlags: Partial<CliGlobalFlags>,
): { parsed?: ParsedCaptureArgs; error?: CliJsonError } {
  const out: ParsedCaptureArgs = {
    desktop: false,
    mobile: false,
    both: false,
    headers: [],
    keepZip: false,
    noSandbox: false,
    json: Boolean(globalFlags.json),
    dryRun: Boolean(globalFlags.dryRun),
    yes: Boolean(globalFlags.yes),
    help: Boolean(globalFlags.help),
    apiUrl: globalFlags.apiUrl,
    authUrl: globalFlags.authUrl,
  };
  const positional: string[] = [];

  for (let i = 0; i < argv.length; i += 1) {
    const tok = argv[i];
    if (tok === '--') {
      positional.push(...argv.slice(i + 1));
      break;
    }
    if (tok === '-h') {
      out.help = true;
      continue;
    }
    if (tok === '-y') {
      out.yes = true;
      continue;
    }
    if (!tok.startsWith('--')) {
      positional.push(tok);
      continue;
    }
    const body = tok.slice(2);
    const eq = body.indexOf('=');
    const key = eq === -1 ? body : body.slice(0, eq);
    const hasInlineVal = eq !== -1;

    if (BOOL_FLAGS.has(key)) {
      if (hasInlineVal) {
        return {
          error: {
            code: 'invalid_args',
            message: `Flag --${key} does not take a value.`,
            fix: 'Remove =<value> from boolean flag --' + key + '.',
          },
        };
      }
      if (key === 'desktop') out.desktop = true;
      else if (key === 'mobile') out.mobile = true;
      else if (key === 'both') out.both = true;
      else if (key === 'keep-zip') out.keepZip = true;
      else if (key === 'no-sandbox') out.noSandbox = true;
      else if (key === 'json') out.json = true;
      else if (key === 'dry-run') out.dryRun = true;
      else if (key === 'yes') out.yes = true;
      else if (key === 'help') out.help = true;
      continue;
    }

    if (!VALUE_FLAGS.has(key)) {
      return {
        error: {
          code: 'invalid_args',
          message: `Unknown option --${key}.`,
          fix: `Run "heatshot capture-local --help" to inspect supported options.`,
        },
      };
    }

    let val: string;
    if (hasInlineVal) {
      val = body.slice(eq + 1);
    } else {
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('--')) {
        return {
          error: {
            code: 'invalid_args',
            message: `Option --${key} requires a value.`,
            fix: `Provide a value after --${key}.`,
          },
        };
      }
      val = next;
      i += 1;
    }

    if (key === 'url') out.url = val;
    else if (key === 'upload' || key === 'target-id') out.uploadId = val;
    else if (key === 'put-url' || key === 'put') out.putUrl = val;
    else if (key === 'put-url-file') out.putUrlFile = val;
    else if (key === 'viewports') out.viewports = val;
    else if (key === 'selectors') out.selectors = val;
    else if (key === 'do') out.doActions = val;
    else if (key === 'storage-state') out.storageState = val;
    else if (key === 'header') out.headers.push(val);
    else if (key === 'mask') out.mask = val;
    else if (key === 'label') out.label = val;
    else if (key === 'out') out.out = val;
    else if (key === 'api-url') out.apiUrl = val;
    else if (key === 'auth-url') out.authUrl = val;
  }

  if (positional.length > 1) {
    return {
      error: {
        code: 'invalid_args',
        message: `Unexpected positional arguments: ${positional.slice(1).join(' ')}`,
        fix: 'Pass a single <url> or local .html file path followed by named flags.',
      },
    };
  }
  if (positional.length === 1) {
    if (out.url) {
      return {
        error: {
          code: 'invalid_args',
          message: 'Pass either a positional <url> or --url, not both.',
          fix: 'Provide the page target once: heatshot capture-local <url> [options].',
        },
      };
    }
    out.url = positional[0];
  }

  return { parsed: out };
}

function resolveViewports(p: ParsedCaptureArgs): { viewports?: string[]; error?: CliJsonError } {
  let vps: string[];
  if (p.viewports) {
    vps = p.viewports
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
  } else if (p.both || (p.desktop && p.mobile)) {
    vps = ['desktop', 'mobile'];
  } else if (p.desktop) {
    vps = ['desktop'];
  } else if (p.mobile) {
    vps = ['mobile'];
  } else {
    vps = ['desktop', 'mobile'];
  }
  vps = [...new Set(vps)];
  if (!vps.length) {
    return {
      error: {
        code: 'invalid_args',
        message: '--viewports must name at least one viewport (desktop, mobile).',
        fix: 'Use --viewports desktop,mobile, --desktop, or --mobile.',
      },
    };
  }
  for (const v of vps) {
    if (v !== 'desktop' && v !== 'mobile') {
      return {
        error: {
          code: 'invalid_args',
          message: `Unknown viewport "${v}" (expected desktop or mobile).`,
          fix: 'Use --viewports desktop,mobile, --desktop, or --mobile.',
        },
      };
    }
  }
  return { viewports: vps };
}

function validateJsonArrayArg(raw: string | undefined, name: string): CliJsonError | null {
  if (raw === undefined) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (e) {
    return {
      code: 'invalid_args',
      message: `--${name} is not valid JSON: ${(e as Error).message}`,
      fix: `Pass a valid JSON array for --${name}.`,
    };
  }
  if (!Array.isArray(parsed)) {
    return {
      code: 'invalid_args',
      message: `--${name} must be a JSON array.`,
      fix: `Wrap values in a JSON array, e.g. --${name} '[...]'`,
    };
  }
  return null;
}

function writeOutputJson(
  stream: NodeJS.WritableStream,
  result: CliJsonResult,
  extraSecrets: readonly string[],
  externalRedact?: (text: string, extra?: readonly string[]) => string,
): void {
  const scrubbed = scrubSecrets(result, extraSecrets);
  let serialized = JSON.stringify(scrubbed);
  if (externalRedact) serialized = externalRedact(serialized, extraSecrets);
  serialized = redactSecrets(serialized, extraSecrets);
  stream.write(serialized + '\n');
}

function writeOutputLine(
  stream: NodeJS.WritableStream,
  line: string,
  extraSecrets: readonly string[],
  externalRedact?: (text: string, extra?: readonly string[]) => string,
): void {
  let safe = line;
  if (externalRedact) safe = externalRedact(safe, extraSecrets);
  safe = stripControlChars(redactSecrets(safe, extraSecrets), true);
  stream.write(safe + '\n');
}

function spawnCapture(
  scriptPath: string,
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [scriptPath, ...args], {
      cwd,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => {
      stdout += String(chunk);
    });
    child.stderr.on('data', (chunk) => {
      stderr += String(chunk);
    });
    child.on('error', reject);
    child.on('close', (code) => {
      resolve({ code: code ?? 1, stdout, stderr });
    });
  });
}

function readPutUrlFile(filePath: string): { url?: string; uploadId?: string; error?: CliJsonError } {
  if (!fs.existsSync(filePath)) {
    return {
      error: {
        code: 'invalid_args',
        message: `No such --put-url-file: ${filePath}`,
        fix: 'Pass the path to an existing file containing the signed upload_url (plain text or open_upload JSON).',
      },
    };
  }
  const raw = fs.readFileSync(filePath, 'utf8').trim();
  if (!raw) {
    return {
      error: {
        code: 'invalid_args',
        message: '--put-url-file is empty.',
        fix: 'Write the signed upload_url returned by open_upload(file_type="zip") into the file.',
      },
    };
  }
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (typeof parsed === 'string' && parsed.trim()) {
      return { url: parsed.trim() };
    }
    if (parsed && typeof parsed === 'object') {
      const rec = parsed as Record<string, unknown>;
      const u = typeof rec.upload_url === 'string' ? rec.upload_url.trim() : '';
      const id = typeof rec.upload_id === 'string' ? rec.upload_id.trim() : undefined;
      if (u) return { url: u, uploadId: id };
    }
    return {
      error: {
        code: 'invalid_args',
        message: '--put-url-file JSON does not contain an "upload_url" string.',
        fix: 'Store the open_upload(file_type="zip") JSON or plain upload_url string in the file.',
      },
    };
  } catch {
    return { url: raw };
  }
}

export const CAPTURE_LOCAL_USAGE =
  'heatshot capture-local <url> [--upload <upload_id> | --target-id <upload_id>] ' +
  '[--put-url <url> | --put-url-file <file>] [--viewports desktop,mobile | --desktop | --mobile] ' +
  "[--selectors '<json>'] [--do '<json>'] [--storage-state <file>] [--header 'Name: value'] " +
  "[--mask '<json>'] [--label '<text>'] [--keep-zip] [--no-sandbox] [--out <path>] [--json] [--dry-run] [--yes] [--api-url <url>]";

export const captureLocalCommand: CliCommand = {
  name: 'capture-local',
  summary: 'Capture a localhost or signed-in page survey in /tmp and upload it in one non-interactive command',
  usage: CAPTURE_LOCAL_USAGE,

  async run(ctx: CliCommandContext): Promise<number> {
    const store = await loadAuthStore();
    const externalRedact = store?.redactSecrets;
    const extraSecrets: string[] = [];

    const parsedRes = parseCaptureArgs(ctx.args, ctx.flags);
    const jsonMode = Boolean(parsedRes.parsed?.json ?? ctx.flags.json);

    const emitError = (error: CliJsonError, exitCode: 1 | 2): number => {
      if (jsonMode) {
        writeOutputJson(ctx.stdout, { ok: false, command: 'capture-local', error }, extraSecrets, externalRedact);
      } else {
        writeOutputLine(ctx.stderr, `[heatshot] ${error.code}: ${error.message}`, extraSecrets, externalRedact);
        if (error.fix) {
          writeOutputLine(ctx.stderr, `Fix: ${error.fix}`, extraSecrets, externalRedact);
        }
      }
      return exitCode;
    };

    if (parsedRes.error) {
      return emitError(parsedRes.error, 2);
    }
    const p = parsedRes.parsed!;

    // Track user-supplied sensitive header values (full + bare token) and put-url immediately so they are never echoed
    recordSecretHeaderValues(extraSecrets, p.headers);
    if (p.putUrl) extraSecrets.push(p.putUrl);

    if (p.help) {
      if (jsonMode) {
        writeOutputJson(
          ctx.stdout,
          {
            ok: true,
            command: 'capture-local',
            data: { name: captureLocalCommand.name, summary: captureLocalCommand.summary, usage: captureLocalCommand.usage },
          },
          extraSecrets,
          externalRedact,
        );
      } else {
        writeOutputLine(ctx.stdout, `${captureLocalCommand.summary}\n\nUsage:\n  ${captureLocalCommand.usage}`, extraSecrets, externalRedact);
      }
      return 0;
    }

    if (!p.url || !p.url.trim()) {
      return emitError(
        {
          code: 'missing_url',
          message: 'Missing target page URL or local .html file path.',
          fix: 'Pass a localhost/staging URL or local .html file: heatshot capture-local http://localhost:3000 --json',
        },
        2,
      );
    }

    // Validate viewport, JSON array flags, header format, storage-state
    const vpRes = resolveViewports(p);
    if (vpRes.error) return emitError(vpRes.error, 2);
    const viewports = vpRes.viewports!;

    for (const [val, name] of [
      [p.selectors, 'selectors'],
      [p.doActions, 'do'],
      [p.mask, 'mask'],
    ] as const) {
      const err = validateJsonArrayArg(val, name);
      if (err) return emitError(err, 2);
    }

    for (const h of p.headers) {
      if (!/^([^:\s]+)\s*:\s*(.*)$/.test(h)) {
        return emitError(
          {
            code: 'invalid_args',
            message: `--header must use 'Name: value' format.`,
            fix: `Example: --header 'X-Preview-Auth: secret'`,
          },
          2,
        );
      }
    }

    let resolvedStorageState: string | undefined;
    if (p.storageState) {
      resolvedStorageState = path.resolve(ctx.cwd, p.storageState);
      if (!fs.existsSync(resolvedStorageState)) {
        return emitError(
          {
            code: 'invalid_args',
            message: `No such --storage-state file: ${p.storageState}`,
            fix: 'Pass a valid Playwright storage-state JSON file path.',
          },
          2,
        );
      }
      recordStorageStateSecrets(extraSecrets, resolvedStorageState);
    }

    // Validate target URL or local file
    let resolvedTarget = p.url.trim();
    if (/^https?:\/\//i.test(resolvedTarget)) {
      try {
        new URL(resolvedTarget);
      } catch {
        return emitError(
          {
            code: 'invalid_args',
            message: `Invalid page URL: ${stripControlChars(resolvedTarget)}`,
            fix: 'Pass a valid http(s):// URL or path to a local .html file.',
          },
          2,
        );
      }
    } else {
      const localPath = path.resolve(ctx.cwd, resolvedTarget);
      if (!fs.existsSync(localPath)) {
        return emitError(
          {
            code: 'invalid_args',
            message: `No such local file: ${p.url}`,
            fix: 'Pass an http(s):// URL or an existing local .html file path.',
          },
          2,
        );
      }
      resolvedTarget = localPath;
    }

    // Validate pre-opened upload URL options
    if (p.putUrl && p.putUrlFile) {
      return emitError(
        {
          code: 'invalid_args',
          message: 'Pass either --put-url or --put-url-file, not both.',
          fix: 'Keep only one of --put-url or --put-url-file.',
        },
        2,
      );
    }

    let preOpenedUrl: string | undefined;
    let fileUploadId: string | undefined;
    if (p.putUrl) {
      try {
        preOpenedUrl = validateUploadUrl(p.putUrl, '--put-url');
      } catch (e) {
        return emitError(
          {
            code: 'invalid_args',
            message: (e as Error).message,
            fix: 'Pass the https upload_url returned by open_upload(file_type="zip").',
          },
          2,
        );
      }
    } else if (p.putUrlFile) {
      const res = readPutUrlFile(path.resolve(ctx.cwd, p.putUrlFile));
      if (res.error) return emitError(res.error, 2);
      extraSecrets.push(res.url!);
      try {
        preOpenedUrl = validateUploadUrl(res.url!, '--put-url-file');
      } catch (e) {
        return emitError(
          {
            code: 'invalid_args',
            message: (e as Error).message,
            fix: 'Ensure --put-url-file holds the https upload_url returned by open_upload(file_type="zip").',
          },
          2,
        );
      }
      fileUploadId = res.uploadId;
    }

    // --upload / --target-id without --put-url / --put-url-file -> crisp exit 2 with actionable fix
    if (p.uploadId && !preOpenedUrl) {
      return emitError(
        {
          code: 'missing_put_url',
          message: '--upload / --target-id requires the signed upload URL (--put-url or --put-url-file) from open_upload(file_type="zip").',
          fix: 'Pass --put-url <upload_url> or --put-url-file <file> alongside --upload, or omit --upload so capture-local opens a fresh upload link automatically using HEATSHOT_API_KEY.',
        },
        2,
      );
    }

    // Resolve API base URL (even for --dry-run so invalid --api-url fails fast)
    let apiUrl: string;
    try {
      apiUrl = await resolveApiBaseUrl({ apiUrl: p.apiUrl }, ctx.env);
    } catch (e) {
      return emitError(
        {
          code: 'invalid_args',
          message: (e as Error).message,
          fix: 'Pass a valid https:// URL to --api-url (or http://localhost:<port> for local testing).',
        },
        2,
      );
    }

    // Resolve capture-survey.mjs location: local monorepo/override first, otherwise remote fallback from apiUrl
    const explicitScriptOverride = ctx.env.HEATSHOT_CAPTURE_SURVEY_PATH?.trim();
    const localCaptureScript = resolveCaptureScriptPath(ctx.env, ctx.cwd);
    if (explicitScriptOverride && !localCaptureScript) {
      return emitError(
        {
          code: 'capture_script_missing',
          message: `HEATSHOT_CAPTURE_SURVEY_PATH does not exist: ${explicitScriptOverride}`,
          fix: `Point HEATSHOT_CAPTURE_SURVEY_PATH to an existing capture-survey.mjs or unset it to fetch from ${apiUrl}/v1/local-survey/capture-survey.mjs.`,
        },
        1,
      );
    }
    const remoteScriptUrl = `${apiUrl}/v1/local-survey/capture-survey.mjs`;
    const scriptSource: 'local' | 'remote' = localCaptureScript ? 'local' : 'remote';
    const resolvedScriptRef = localCaptureScript ?? remoteScriptUrl;

    const mode: 'put_url' | 'auto_upload' = preOpenedUrl ? 'put_url' : 'auto_upload';
    const auth = mode === 'auto_upload' ? await resolveAuth(ctx.env) : null;
    if (auth?.header) recordSecretValue(extraSecrets, auth.header);

    // Dry-run mode: validate everything without launching Chromium or hitting the network
    if (p.dryRun) {
      const inferredId =
        p.uploadId ?? fileUploadId ?? (preOpenedUrl ? LINK_ID_RE.exec(preOpenedUrl)?.[1] ?? null : null);
      const plan = {
        dry_run: true,
        mode,
        target: resolvedTarget,
        viewports,
        api_url: apiUrl,
        upload_id: inferredId,
        keep_zip: p.keepZip,
        out: p.out ? path.resolve(ctx.cwd, p.out) : null,
        script: resolvedScriptRef,
        script_source: scriptSource,
        capture_script: resolvedScriptRef,
        auth_configured: mode === 'auto_upload' ? Boolean(auth) : null,
        auth_source: auth?.source ?? null,
      };
      if (jsonMode) {
        writeOutputJson(ctx.stdout, { ok: true, command: 'capture-local', data: plan }, extraSecrets, externalRedact);
      } else {
        writeOutputLine(
          ctx.stdout,
          `[dry-run] Would capture ${resolvedTarget} (${viewports.join(', ')}) via ${mode} using ${resolvedScriptRef} (${scriptSource})`,
          extraSecrets,
          externalRedact,
        );
      }
      return 0;
    }

    // Resolve upload URL (either pre-opened or via POST /v1/uploads/link)
    let uploadUrl = preOpenedUrl;
    let uploadId: string | null = p.uploadId ?? fileUploadId ?? null;
    let nextToolCall: { name: string; arguments: Record<string, unknown> } | null = null;

    if (!uploadUrl) {
      if (!auth) {
        return emitError(
          {
            code: 'missing_auth',
            message: 'No Heatshot credentials found to open an upload link.',
            fix: 'Set HEATSHOT_API_KEY, run `heatshot login`, or pass --put-url / --put-url-file from MCP open_upload(file_type="zip").',
          },
          2,
        );
      }

      if (!jsonMode) {
        writeOutputLine(ctx.stderr, `Opening upload link on ${apiUrl}...`, extraSecrets, externalRedact);
      }

      let linkRes: Response;
      try {
        linkRes = await safeManualFetch(`${apiUrl}/v1/uploads/link`, {
          method: 'POST',
          headers: {
            Authorization: auth.header,
            'Content-Type': 'application/json',
            Accept: 'application/json',
          },
          body: JSON.stringify({ file_type: 'zip' }),
          signal: AbortSignal.timeout(30_000),
        });
      } catch (e) {
        return emitError(
          {
            code: 'network_error',
            message: `Failed to reach ${apiUrl}/v1/uploads/link: ${(e as Error).message}`,
            fix: 'Check network connectivity and --api-url, or pass a pre-opened --put-url.',
          },
          1,
        );
      }

      const rawText = await linkRes.text();
      let linkJson: Record<string, unknown> | null = null;
      try {
        linkJson = JSON.parse(rawText) as Record<string, unknown>;
      } catch {
        linkJson = null;
      }

      if (!linkRes.ok) {
        const apiErr = (linkJson?.error ?? {}) as Record<string, unknown>;
        const code = typeof apiErr.code === 'string' ? apiErr.code : `http_${linkRes.status}`;
        const msg =
          typeof apiErr.message === 'string'
            ? apiErr.message
            : `POST /v1/uploads/link returned HTTP ${linkRes.status}`;
        const fix =
          typeof apiErr.fix === 'string'
            ? apiErr.fix
            : linkRes.status === 401
              ? 'Check HEATSHOT_API_KEY or run `heatshot login`.'
              : 'Retry or inspect API status.';
        return emitError({ code, message: msg, fix }, 1);
      }

      const returnedUrl = typeof linkJson?.upload_url === 'string' ? linkJson.upload_url.trim() : '';
      if (!returnedUrl) {
        return emitError(
          {
            code: 'invalid_api_response',
            message: 'POST /v1/uploads/link did not return an upload_url.',
            fix: 'Verify --api-url points to a Heatshot API server.',
          },
          1,
        );
      }
      extraSecrets.push(returnedUrl);
      try {
        uploadUrl = validateUploadUrl(returnedUrl, 'returned upload_url');
      } catch (e) {
        return emitError(
          {
            code: 'invalid_api_response',
            message: (e as Error).message,
            fix: 'Verify --api-url points to a trusted Heatshot API server.',
          },
          1,
        );
      }

      if (typeof linkJson?.upload_id === 'string' && linkJson.upload_id.trim()) {
        uploadId = linkJson.upload_id.trim();
      }
      if (linkJson?.next_tool_call && typeof linkJson.next_tool_call === 'object') {
        const ntc = linkJson.next_tool_call as Record<string, unknown>;
        if (typeof ntc.name === 'string' && ntc.arguments && typeof ntc.arguments === 'object') {
          nextToolCall = {
            name: ntc.name,
            arguments: ntc.arguments as Record<string, unknown>,
          };
        }
      }
    }

    if (!uploadId) {
      uploadId = LINK_ID_RE.exec(uploadUrl)?.[1] ?? null;
    }

    // Write signed upload_url into a private 0700 temp dir (0600 file), never touching CWD
    const scratchDir = createHeatshotScratchDir(ctx.env);
    try {
      const urlFile = path.join(scratchDir, 'upload-url.txt');
      const fd = fs.openSync(urlFile, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL, 0o600);
      try {
        fs.writeFileSync(fd, uploadUrl, 'utf8');
      } finally {
        fs.closeSync(fd);
      }

      const scriptArgs: string[] = [
        '--url',
        resolvedTarget,
        '--put-url-file',
        urlFile,
        '--viewports',
        viewports.join(','),
        '--json',
      ];
      if (p.out) scriptArgs.push('--out', path.resolve(ctx.cwd, p.out));
      if (p.keepZip) scriptArgs.push('--keep-zip');
      if (p.noSandbox) scriptArgs.push('--no-sandbox');
      if (p.selectors) scriptArgs.push('--selectors', p.selectors);
      if (p.doActions) scriptArgs.push('--do', p.doActions);
      if (resolvedStorageState) scriptArgs.push('--storage-state', resolvedStorageState);
      for (const h of p.headers) scriptArgs.push('--header', h);
      if (p.mask) scriptArgs.push('--mask', p.mask);
      if (p.label) scriptArgs.push('--label', p.label);

      if (!jsonMode) {
        writeOutputLine(ctx.stderr, `Capturing ${resolvedTarget} (${viewports.join(', ')})...`, extraSecrets, externalRedact);
      }

      let scriptToRun = localCaptureScript;
      if (!scriptToRun) {
        if (!jsonMode) {
          writeOutputLine(ctx.stderr, `Downloading capture helper from ${remoteScriptUrl}...`, extraSecrets, externalRedact);
        }
        let scriptRes: Response;
        try {
          scriptRes = await safeManualFetch(remoteScriptUrl, {
            method: 'GET',
            headers: { Accept: 'text/javascript, application/javascript, */*' },
            signal: AbortSignal.timeout(30_000),
          });
        } catch (e) {
          return emitError(
            {
              code: 'capture_script_fetch_failed',
              message: `Failed to download capture helper from ${remoteScriptUrl}: ${(e as Error).message}`,
              fix: 'Check network connectivity and --api-url, or set HEATSHOT_CAPTURE_SURVEY_PATH to a local capture-survey.mjs.',
            },
            1,
          );
        }
        const scriptBuf = Buffer.from(await scriptRes.arrayBuffer());
        const scriptBody = scriptBuf.toString('utf8');
        if (!scriptRes.ok || !scriptBody.trim()) {
          return emitError(
            {
              code: 'capture_script_fetch_failed',
              message: `GET ${remoteScriptUrl} returned HTTP ${scriptRes.status}${scriptBody.trim() ? '' : ' (empty body)'}.`,
              fix: 'Verify --api-url serves /v1/local-survey/capture-survey.mjs or set HEATSHOT_CAPTURE_SURVEY_PATH.',
            },
            1,
          );
        }
        const expectedSha = scriptRes.headers.get('x-heatshot-sha256')?.trim().toLowerCase();
        if (expectedSha) {
          const actualSha = crypto.createHash('sha256').update(scriptBuf).digest('hex');
          if (!/^[0-9a-f]{64}$/.test(expectedSha) || actualSha !== expectedSha) {
            return emitError(
              {
                code: 'capture_script_integrity_failed',
                message: `Downloaded capture helper failed x-heatshot-sha256 integrity check (expected ${expectedSha}, got ${actualSha}).`,
                fix: 'Retry against a trusted --api-url or upgrade @heatshotai/mcp so the bundled helper is used.',
              },
              1,
            );
          }
        }
        const downloadedPath = path.join(scratchDir, 'capture-survey.mjs');
        const sfd = fs.openSync(
          downloadedPath,
          fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL,
          0o600,
        );
        try {
          fs.writeFileSync(sfd, scriptBody, 'utf8');
        } finally {
          fs.closeSync(sfd);
        }
        scriptToRun = downloadedPath;
      }

      let runResult: { code: number; stdout: string; stderr: string };
      const spawnEnv: NodeJS.ProcessEnv = p.noSandbox
        ? { ...ctx.env, HEATSHOT_ALLOW_NO_SANDBOX: '1' }
        : ctx.env;
      try {
        // Isolate child process in private scratchDir rather than untrusted ctx.cwd (E-047 S-317, X-38d31288f6).
        // All file arguments (--url, --put-url-file, --out, --storage-state) are already absolute paths.
        runResult = await spawnCapture(scriptToRun, scriptArgs, scratchDir, spawnEnv);
      } catch (e) {
        return emitError(
          {
            code: 'capture_spawn_failed',
            message: `Failed to execute capture-survey.mjs: ${(e as Error).message}`,
            fix: 'Verify Node 18+ is available and capture-survey.mjs is readable.',
          },
          1,
        );
      }

      let captureJson: Record<string, unknown> | null = null;
      const lines = runResult.stdout
        .trim()
        .split('\n')
        .map((l) => l.trim())
        .filter(Boolean);
      if (lines.length > 0) {
        try {
          captureJson = JSON.parse(lines[lines.length - 1]) as Record<string, unknown>;
        } catch {
          captureJson = null;
        }
      }

      if (runResult.code !== 0 || !captureJson || captureJson.ok !== true) {
        const code =
          typeof captureJson?.code === 'string' && captureJson.code
            ? captureJson.code
            : 'capture_failed';
        const message =
          typeof captureJson?.error === 'string' && captureJson.error
            ? captureJson.error
            : runResult.stderr.trim() || `capture-survey.mjs exited with code ${runResult.code}`;
        const fix =
          typeof captureJson?.fix === 'string' && captureJson.fix
            ? captureJson.fix
            : 'Check the target URL, Playwright/Chromium installation, and upload link validity.';
        return emitError({ code, message, fix }, 1);
      }

      const uploadedObj =
        captureJson.uploaded && typeof captureJson.uploaded === 'object'
          ? (captureJson.uploaded as Record<string, unknown>)
          : null;
      const finalUploadId =
        uploadId ?? (typeof uploadedObj?.upload_id === 'string' ? uploadedObj.upload_id : null);
      const finalNextCall =
        nextToolCall ??
        (finalUploadId ? { name: 'simulate_visit', arguments: { local_survey_upload_id: finalUploadId } } : null);

      const data: Record<string, unknown> = {
        upload_id: finalUploadId,
        bytes: captureJson.bytes,
        format: captureJson.format,
        viewports: captureJson.viewports,
        uploaded: uploadedObj,
        cleaned_up: Boolean(captureJson.cleaned_up),
        sandbox_fallback: Boolean(captureJson.sandbox_fallback),
        ...(p.keepZip || p.out ? { out: captureJson.out } : {}),
        next_tool_call: finalNextCall,
      };

      if (jsonMode) {
        writeOutputJson(ctx.stdout, { ok: true, command: 'capture-local', data }, extraSecrets, externalRedact);
      } else {
        const mb = typeof captureJson.bytes === 'number' ? (captureJson.bytes / 2 ** 20).toFixed(2) : '?';
        writeOutputLine(
          ctx.stdout,
          `Captured & uploaded ${finalUploadId ?? '(uploaded)'} (${mb} MB, cleaned_up=${Boolean(captureJson.cleaned_up)})`,
          extraSecrets,
          externalRedact,
        );
        if (finalNextCall) {
          writeOutputLine(
            ctx.stdout,
            `Next: ${finalNextCall.name} ${JSON.stringify(finalNextCall.arguments)}`,
            extraSecrets,
            externalRedact,
          );
        }
      }
      return 0;
    } finally {
      cleanupHeatshotScratchDir(scratchDir);
    }
  },
};

export default captureLocalCommand;
