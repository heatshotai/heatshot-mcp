/**
 * Atomic credential storage (mode 0600) and HI-148 secret redaction for `@heatshotai/cli`.
 * Never prints or leaks raw `hsk_` keys, Bearer tokens, OAuth access/refresh tokens,
 * device codes, PKCE verifiers, or claim tokens to stdout, stderr, or JSON output.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import type { CliGlobalFlags } from './types.js';

export const DEFAULT_API_URL = 'https://api.heatshot.ai';
export const DEFAULT_AUTH_URL = 'https://heatshot.ai';
export const DEFAULT_MCP_URL = 'https://api.heatshot.ai/mcp';

export interface StoredCredentials {
  version: 1;
  token_type: 'Bearer';
  access_token: string;
  refresh_token?: string;
  expires_at?: string;
  scope?: string;
  auth_url?: string;
  api_url?: string;
  auth_method?: 'pkce' | 'device_code' | 'api_key';
  updated_at: string;
}

export interface AuthStoreOptions {
  homeDir?: string;
  credentialsPath?: string;
}

export interface ResolvedAuth {
  header: string;
  source: 'env' | 'credentials';
  envVar?: 'HEATSHOT_API_KEY' | 'HEATSHOT_ACCESS_TOKEN';
  tokenType: 'api_key' | 'oauth';
  credentialsPath?: string;
  expired?: boolean;
}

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
]);

/** Resolve `${XDG_CONFIG_HOME || ~/.config}/heatshot/credentials.json`. */
export function getCredentialsPath(
  env: NodeJS.ProcessEnv = process.env,
  options?: AuthStoreOptions,
): string {
  if (options?.credentialsPath) return options.credentialsPath;
  if (!options?.homeDir && env.XDG_CONFIG_HOME?.trim()) {
    return path.join(env.XDG_CONFIG_HOME.trim(), 'heatshot', 'credentials.json');
  }
  const home = options?.homeDir || env.HOME || os.homedir();
  return path.join(home, '.config', 'heatshot', 'credentials.json');
}

/** Read stored credentials from disk. Returns null if absent or invalid. */
export function readStoredCredentials(
  env: NodeJS.ProcessEnv = process.env,
  options?: AuthStoreOptions,
): StoredCredentials | null {
  const filePath = getCredentialsPath(env, options);
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    const parsed = JSON.parse(raw) as Partial<StoredCredentials>;
    if (!parsed || typeof parsed !== 'object') return null;
    if (typeof parsed.access_token !== 'string' || !parsed.access_token.trim()) return null;
    return {
      version: 1,
      token_type: 'Bearer',
      access_token: parsed.access_token.trim(),
      ...(typeof parsed.refresh_token === 'string' && parsed.refresh_token.trim()
        ? { refresh_token: parsed.refresh_token.trim() }
        : {}),
      ...(typeof parsed.expires_at === 'string' ? { expires_at: parsed.expires_at } : {}),
      ...(typeof parsed.scope === 'string' ? { scope: parsed.scope } : {}),
      ...(typeof parsed.auth_url === 'string' ? { auth_url: parsed.auth_url } : {}),
      ...(typeof parsed.api_url === 'string' ? { api_url: parsed.api_url } : {}),
      ...(parsed.auth_method === 'pkce' ||
      parsed.auth_method === 'device_code' ||
      parsed.auth_method === 'api_key'
        ? { auth_method: parsed.auth_method }
        : {}),
      updated_at: typeof parsed.updated_at === 'string' ? parsed.updated_at : new Date().toISOString(),
    };
  } catch {
    return null;
  }
}

/**
 * Atomically write credentials to `${XDG_CONFIG_HOME || ~/.config}/heatshot/credentials.json`
 * with strict 0700 directory permissions and 0600 file permissions (temp file + rename).
 */
export function writeStoredCredentials(
  creds: Omit<StoredCredentials, 'version' | 'token_type' | 'updated_at'> & {
    version?: 1;
    token_type?: 'Bearer';
    updated_at?: string;
  },
  env: NodeJS.ProcessEnv = process.env,
  options?: AuthStoreOptions,
): { path: string } {
  const filePath = getCredentialsPath(env, options);
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    fs.chmodSync(dir, 0o700);
  } catch {
    // Best-effort on filesystems that ignore POSIX chmod.
  }

  const record: StoredCredentials = {
    version: 1,
    token_type: 'Bearer',
    access_token: creds.access_token.trim(),
    ...(creds.refresh_token ? { refresh_token: creds.refresh_token.trim() } : {}),
    ...(creds.expires_at ? { expires_at: creds.expires_at } : {}),
    ...(creds.scope ? { scope: creds.scope } : {}),
    ...(creds.auth_url ? { auth_url: creds.auth_url } : {}),
    ...(creds.api_url ? { api_url: creds.api_url } : {}),
    ...(creds.auth_method ? { auth_method: creds.auth_method } : {}),
    updated_at: creds.updated_at ?? new Date().toISOString(),
  };

  const payload = JSON.stringify(record, null, 2) + '\n';
  const tmpPath = path.join(
    dir,
    `.credentials.json.tmp.${process.pid}.${crypto.randomBytes(6).toString('hex')}`,
  );
  const fd = fs.openSync(tmpPath, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL, 0o600);
  try {
    fs.writeFileSync(fd, payload, 'utf8');
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  try {
    fs.chmodSync(tmpPath, 0o600);
  } catch {
    // Best-effort.
  }
  fs.renameSync(tmpPath, filePath);
  try {
    fs.chmodSync(filePath, 0o600);
  } catch {
    // Best-effort.
  }
  return { path: filePath };
}

/**
 * Validate a Heatshot API / Auth / MCP service URL:
 * requires `https://` for remote hosts, or `http://` strictly on loopback (`localhost`, `127.0.0.1`, `[::1]`).
 * Rejects control characters and embedded credentials.
 */
export function validateServiceUrl(raw: string, label = 'URL'): string {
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
  const isStrictLoopback = host === 'localhost' || host === '127.0.0.1' || host === '[::1]' || host === '::1';
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && isStrictLoopback)) {
    throw new Error(
      `${label} must use https:// (or http:// strictly on localhost / 127.0.0.1 / [::1]); refused ${parsed.protocol}//${parsed.hostname}`,
    );
  }
  return parsed.toString().replace(/\/+$/, '');
}

/**
 * Strip ANSI escape sequences and C0/C1 control characters from untrusted server strings
 * to prevent terminal escape injection.
 */
export function stripControlChars(text: string, options: { keepNewlines?: boolean } = {}): string {
  if (!text) return text;
  // Strip CSI, OSC, and 2-byte ESC sequences first.
  let out = text
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '')
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '')
    .replace(/\x1b[@-Z\\-_]/g, '');
  if (options.keepNewlines) {
    out = out.replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, '');
  } else {
    out = out.replace(/[\x00-\x1f\x7f-\x9f]/g, '');
  }
  return out;
}

/**
 * Resolve and validate the Heatshot API base URL from explicit CLI flags, environment (`HEATSHOT_API_URL`),
 * stored credentials (`api_url`), or the default production endpoint (`https://api.heatshot.ai`).
 * Fails closed on non-loopback plaintext `http://` URLs or embedded credentials.
 */
export function resolveApiUrl(
  flags?: Partial<Pick<CliGlobalFlags, 'apiUrl'>>,
  env: NodeJS.ProcessEnv = process.env,
  options?: AuthStoreOptions,
): string {
  const fromFlag = flags?.apiUrl?.trim();
  if (fromFlag) return validateServiceUrl(fromFlag, 'API URL');
  const fromEnv = env.HEATSHOT_API_URL?.trim();
  if (fromEnv) return validateServiceUrl(fromEnv, 'HEATSHOT_API_URL');
  const stored = readStoredCredentials(env, options);
  if (stored?.api_url?.trim()) return validateServiceUrl(stored.api_url.trim(), 'stored API URL');
  return DEFAULT_API_URL;
}

/**
 * Resolve an `Authorization` header from environment (`HEATSHOT_API_KEY`, `HEATSHOT_ACCESS_TOKEN`)
 * or the stored credentials file. Frozen cross-epic contract (E-030 / E-031):
 * returns `Promise<{ header: string; source: 'env' | 'credentials'; ... } | null>`.
 */
export async function resolveAuthHeader(
  env: NodeJS.ProcessEnv = process.env,
  options?: AuthStoreOptions,
): Promise<ResolvedAuth | null> {
  const apiKey = env.HEATSHOT_API_KEY?.trim();
  if (apiKey) {
    const header = /^Bearer\s+/i.test(apiKey) ? apiKey : `Bearer ${apiKey}`;
    return { header, source: 'env', envVar: 'HEATSHOT_API_KEY', tokenType: 'api_key' };
  }
  const envToken = env.HEATSHOT_ACCESS_TOKEN?.trim();
  if (envToken) {
    const header = /^Bearer\s+/i.test(envToken) ? envToken : `Bearer ${envToken}`;
    return {
      header,
      source: 'env',
      envVar: 'HEATSHOT_ACCESS_TOKEN',
      tokenType: apiKeyLike(envToken) ? 'api_key' : 'oauth',
    };
  }
  const stored = readStoredCredentials(env, options);
  if (!stored) return null;
  const expired = Boolean(
    stored.expires_at && Number.isFinite(Date.parse(stored.expires_at)) && Date.parse(stored.expires_at) <= Date.now(),
  );
  const token = stored.access_token;
  return {
    header: /^Bearer\s+/i.test(token) ? token : `Bearer ${token}`,
    source: 'credentials',
    tokenType: apiKeyLike(token) ? 'api_key' : 'oauth',
    credentialsPath: getCredentialsPath(env, options),
    expired,
  };
}

function apiKeyLike(token: string): boolean {
  return token.replace(/^Bearer\s+/i, '').startsWith('hsk_');
}

/** Never expose raw secret characters — return a safe scheme label only. */
export function maskSecret(value: string | undefined | null): string {
  if (!value) return '[none]';
  const cleaned = value.replace(/^Bearer\s+/i, '').trim();
  if (cleaned.startsWith('hsk_')) return 'hsk_[REDACTED]';
  if (cleaned.startsWith('clm_')) return 'clm_[REDACTED]';
  if (cleaned.split('.').length === 3 && cleaned.startsWith('eyJ')) return '[REDACTED_JWT]';
  return '[REDACTED]';
}

/**
 * Scrub raw secrets from any string before printing to stdout, stderr, or JSON logs (HI-148).
 */
export function redactSecrets(text: string, extraSecrets: readonly string[] = []): string {
  if (!text) return text;
  let out = text;

  for (const secret of extraSecrets) {
    if (typeof secret === 'string' && secret.length >= 6) {
      out = out.split(secret).join('[REDACTED]');
    }
  }

  // Known Heatshot prefixes and JWTs
  out = out.replace(/\bhsk_[A-Za-z0-9._-]{4,}/g, 'hsk_[REDACTED]');
  out = out.replace(/\bclm_[A-Za-z0-9._-]{4,}/g, 'clm_[REDACTED]');
  out = out.replace(/\bhs[dr]_[A-Za-z0-9._-]{4,}/g, '[REDACTED_TOKEN]');
  out = out.replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{6,}\b/g, '[REDACTED_JWT]');

  // Bearer headers / tokens
  out = out.replace(/(\bBearer\s+)([A-Za-z0-9._~+/=-]{6,})/gi, '$1[REDACTED]');

  // JSON key-value pairs for sensitive keys
  out = out.replace(
    /("(?:access_token|refresh_token|id_token|device_code|client_secret|api_key|authorization|code_verifier|claim_token)"\s*:\s*")([^"]+)(")/gi,
    '$1[REDACTED]$3',
  );

  // Form / query-string secret parameters
  out = out.replace(
    /(\b(?:access_token|refresh_token|id_token|device_code|client_secret|api_key|code_verifier|claim_token|token)=)([^&\s"']+)/gi,
    '$1[REDACTED]',
  );

  // URL embedded credentials https://user:pass@host
  out = out.replace(/(https?:\/\/)([^/\s:@]+):([^/\s@]+)@/gi, '$1[REDACTED]:[REDACTED]@');

  return out;
}

/** Recursively scrub sensitive keys and secret-shaped strings from an arbitrary value. */
export function scrubSecrets<T>(value: T, extraSecrets: readonly string[] = []): T {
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

/** Write redacted JSON to a stream (guarantees zero raw secrets ever reach stdout/stderr). */
export function writeRedactedJson(
  stream: NodeJS.WritableStream,
  payload: unknown,
  extraSecrets: readonly string[] = [],
): void {
  const scrubbed = scrubSecrets(payload, extraSecrets);
  const serialized = redactSecrets(JSON.stringify(scrubbed, null, 2), extraSecrets);
  stream.write(serialized + '\n');
}

/** Write a redacted, terminal-safe text line to a stream. */
export function writeRedactedLine(
  stream: NodeJS.WritableStream,
  line: string,
  extraSecrets: readonly string[] = [],
): void {
  stream.write(stripControlChars(redactSecrets(line, extraSecrets), { keepNewlines: true }) + '\n');
}
