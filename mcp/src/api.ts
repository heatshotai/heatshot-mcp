/**
 * The client of the Heatshot HTTP API the tools call. The layer holds no credential of its own: every call carries the
 * caller's `Authorization` header unchanged (a sign-in token, a user's API key or a service key), and the API alone
 * validates it, meters credits and words answers and errors. The relay of an API refusal follows the reference MCP
 * server's practice (src/tool-helpers.ts): the code and the message reach the agent as the tool's text, with whether
 * repeating helps when the API says so.
 */

import listing from './listing.json' with { type: 'json' };
import { UserError } from './runtime.js';
import { senderHeaders } from './sender.js';
import {
  DEFAULT_MCP_PROFILE,
  DEFAULT_MCP_VARIANT,
  MCP_PROFILE_HEADER,
  MCP_RESOURCE_HEADER,
  MCP_VARIANT_HEADER,
  type McpProfile,
  type McpResourcePath,
  type McpVariant,
} from './variants.js';

/** The API's heavy entry answers these paths, the routes that run the models (service/entries.py, exported in
 * listing.json as heavyPaths), one request per instance. Every other path (reads, upload links, credits, whoami, job
 * status) goes to the light entry, as the platform's own routing sends it. Without a light address (a local layer, a
 * build without the light service) everything goes to the one API address. */
const HEAVY_PATHS: RegExp[] = (((listing as any).heavyPaths ?? []) as string[]).map((r) => new RegExp(r));

export function baseFor(path: string, apiUrl: string, lightUrl?: string): string {
  const base = lightUrl && !HEAVY_PATHS.some((r) => r.test(path)) ? lightUrl : apiUrl;
  return base.replace(/\/+$/, '');
}

export type ApiErrorBody = {
  code?: string;
  message?: string;
  fix?: string;
  retryable?: boolean;
  upgrade_url?: string;
  plans_url?: string;
  account_url?: string;
  setup_url?: string;
  next_step?: string;
  session_id?: string;
  key_limit?: number;
  key_used?: number;
  credits?: unknown;
};

export type ApiUserError = UserError & {
  status?: number;
  code?: string;
  fix?: string;
  retryable?: boolean;
  upgrade_url?: string;
  plans_url?: string;
  account_url?: string;
  setup_url?: string;
  next_step?: string;
  session_id?: string;
  key_limit?: number;
  key_used?: number;
  credits?: unknown;
  retryAfter?: number | string;
};

export class ApiClient {
  readonly base: string;
  readonly #lightBase: string | undefined;
  readonly #authorization: string | undefined;
  readonly #client: string | undefined;

  readonly #tool: string | undefined;
  readonly #shape: string | undefined;

  /** `tool` and `args`: the call this client serves, named to the API (tool name; argument names with JSON types,
   * never values) so a refusal lands in the API's refused-call log. */
  readonly #forwardedFor: string | undefined;
  readonly #variant: McpVariant;
  readonly #profile: McpProfile;
  readonly #resourcePath: McpResourcePath;
  readonly #extraHeaders: Record<string, string> | undefined;

  constructor(base: string, authorization: string | undefined, client?: string, tool?: string, args?: Record<string, unknown>,
              forwardedFor?: string, lightBase?: string, variant: McpVariant = DEFAULT_MCP_VARIANT,
              resourcePath: McpResourcePath = '/mcp', extraHeaders?: Record<string, string>,
              profile: McpProfile = DEFAULT_MCP_PROFILE) {
    this.#forwardedFor = forwardedFor;
    this.#variant = variant;
    this.#profile = profile;
    this.#resourcePath = resourcePath;
    this.#extraHeaders = extraHeaders;
    this.base = base.replace(/\/+$/, '');
    this.#lightBase = lightBase;
    this.#authorization = authorization;
    this.#client = client;
    this.#tool = tool;
    this.#shape = args ? Object.entries(argumentShape(args)).map(([k, t]) => `${k}:${t}`).join(',') : undefined;
  }

  get profile(): McpProfile {
    return this.#profile;
  }

  async request(method: 'GET' | 'POST' | 'DELETE', path: string, body?: unknown, query?: Record<string, unknown>): Promise<any> {
    return (await this.requestRaw(method, path, body, query)).data;
  }

  /** The answer's body text exactly as the API sent it (relayed unchanged by the JSON tools), and its parsed value. */
  async requestRaw(method: 'GET' | 'POST' | 'DELETE', path: string, body?: unknown, query?: Record<string, unknown>): Promise<{ text: string; data: any }> {
    const url = new URL(baseFor(path, this.base, this.#lightBase) + path);
    for (const [k, v] of Object.entries(query ?? {})) if (v !== undefined && v !== null) url.searchParams.set(k, String(v));
    const headers: Record<string, string> = { accept: 'application/json' };
    if (this.#authorization) headers.authorization = this.#authorization;
    if (this.#extraHeaders) Object.assign(headers, this.#extraHeaders);
    const client = headerSafe(this.#client);         // a header carries Latin-1 only: a client named клиент/1 made
    if (client) headers['x-heatshot-client'] = client; // fetch throw on every call (the security read of 8f25a75)
    headers['x-heatshot-surface'] = 'mcp';            // the API names next calls by tool name for this caller
    // Non-v1 MCP variants forward `x-heatshot-mcp-variant` to the Python API; omitted on v1 so v1 traffic stays byte-identical.
    if (this.#variant !== DEFAULT_MCP_VARIANT) headers[MCP_VARIANT_HEADER] = this.#variant;
    // Non-full MCP profiles forward `x-heatshot-mcp-profile` to the Python API; omitted on full so /mcp traffic stays byte-identical.
    if (this.#profile !== DEFAULT_MCP_PROFILE) headers[MCP_PROFILE_HEADER] = this.#profile;
    // Non-canonical MCP resource paths (`/mcp/v1`, `/mcp/v2`, `/mcp/core`, `/mcp/directory`) forward `x-heatshot-mcp-resource` so RFC 8707 aud binding holds on downstream calls too.
    if (this.#resourcePath !== '/mcp') headers[MCP_RESOURCE_HEADER] = this.#resourcePath;
    if (this.#tool) headers['x-heatshot-tool'] = this.#tool;
    if (this.#forwardedFor) {                       // the caller's address, for per-sender limits (signed: see server.ts)
      Object.assign(headers, { 'x-forwarded-for': this.#forwardedFor }, senderHeaders(this.#forwardedFor));
    }
    if (this.#shape) headers['x-heatshot-arguments'] = this.#shape;
    if (body !== undefined) headers['content-type'] = 'application/json';
    // the request is built here, outside the network call: a local fault (a bad header value) is this layer's own
    // error, never worded as the service being unreachable
    const request = new Request(url, { method, headers, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    let response: Response;
    try {
      response = await fetch(request);
    } catch (error) {
      throw new UserError(
        `temporarily_unavailable: the service could not be reached (${error instanceof Error ? error.message : String(error)})\nSafe to repeat.`
      );
    }
    const text = await response.text();
    let data: any;
    try {
      data = text ? JSON.parse(text) : {};
    } catch {
      data = undefined;
    }
    if (!response.ok) {
      const e: ApiErrorBody = (data && typeof data === 'object' && data.error) || {};
      const code = e.code || (response.status === 401 ? 'unauthorized' : `http_${response.status}`);
      const msg = e.message || text.slice(0, 300) || response.statusText;
      const lines = [`${code}: ${msg}`];
      if (e.fix && !/(?:^|\s)Fix:\s/i.test(msg)) lines.push(`Fix: ${e.fix}`);
      const after = response.headers.get('retry-after');
      if (typeof e.retryable === 'boolean') {
        lines.push(e.retryable ? (after ? `Safe to repeat after ${after} s.` : 'Safe to repeat.') : 'Repeating this call unchanged will not help.');
      } else if (response.status === 429 || response.status === 503) {
        lines.push(after ? `Safe to repeat after ${after} s.` : 'Safe to repeat in a minute.');   // a limit or a pause
      }
      const credits = (data && typeof data === 'object' && data.credits !== undefined) ? data.credits : e.credits;
      const retryAfter = after !== null && /^\d+$/.test(after.trim()) ? Number(after.trim()) : after ?? undefined;
      const sessionId =
        typeof e.session_id === 'string'
          ? e.session_id
          : data && typeof data === 'object' && typeof data.session_id === 'string'
            ? data.session_id
            : undefined;
      const extras: Record<string, unknown> = { code, message: msg, status: response.status };
      if (e.fix !== undefined) extras.fix = e.fix;
      if (typeof e.retryable === 'boolean') extras.retryable = e.retryable;
      if (e.upgrade_url !== undefined) extras.upgrade_url = e.upgrade_url;
      if (e.plans_url !== undefined) extras.plans_url = e.plans_url;
      if (e.account_url !== undefined) extras.account_url = e.account_url;
      if (e.setup_url !== undefined) extras.setup_url = e.setup_url;
      if (e.next_step !== undefined) extras.next_step = e.next_step;
      if (sessionId !== undefined) extras.session_id = sessionId;
      if (e.key_limit !== undefined) extras.key_limit = e.key_limit;
      if (e.key_used !== undefined) extras.key_used = e.key_used;
      if (credits !== undefined) extras.credits = credits;
      if (retryAfter !== undefined) extras.retryAfter = retryAfter;
      const refused = new UserError(lines.join('\n'), extras) as ApiUserError;
      refused.status = response.status;            // a 401 drops the credential from the layer's cache (server.ts)
      refused.code = code;
      if (e.fix !== undefined) refused.fix = e.fix;
      if (typeof e.retryable === 'boolean') refused.retryable = e.retryable;
      if (e.upgrade_url !== undefined) refused.upgrade_url = e.upgrade_url;
      if (e.plans_url !== undefined) refused.plans_url = e.plans_url;
      if (e.account_url !== undefined) refused.account_url = e.account_url;
      if (e.setup_url !== undefined) refused.setup_url = e.setup_url;
      if (e.next_step !== undefined) refused.next_step = e.next_step;
      if (sessionId !== undefined) refused.session_id = sessionId;
      if (e.key_limit !== undefined) refused.key_limit = e.key_limit;
      if (e.key_used !== undefined) refused.key_used = e.key_used;
      if (credits !== undefined) refused.credits = credits;
      if (retryAfter !== undefined) refused.retryAfter = retryAfter;
      throw refused;
    }
    if (data === undefined) throw new UserError(`internal: the service answered something that is not JSON (${response.status})`);
    return { text, data };
  }
}

/** A value for an HTTP header: printable ASCII only (anything else dropped), at most 120 characters; undefined when
 * nothing is left. */
export function headerSafe(value: string | undefined): string | undefined {
  const out = (value ?? '').replace(/[^\x20-\x7e]/g, '').trim().slice(0, 120);
  return out || undefined;
}

/** JSON type names as the API's refusal log takes them (service/core.py json_type). */
export function jsonType(v: unknown): string {
  if (v === null || v === undefined) return 'null';
  if (typeof v === 'boolean') return 'boolean';
  if (typeof v === 'number') return Number.isInteger(v) ? 'integer' : 'number';
  if (typeof v === 'string') return 'string';
  return Array.isArray(v) ? 'array' : 'object';
}

/** The top-level argument names and their JSON types (core.argument_shape): never a value. */
export function argumentShape(args: Record<string, unknown>): Record<string, string> {
  const out: Record<string, string> = {};
  let odd = 0;
  let kept = 0;
  for (const [k, v] of Object.entries(args ?? {})) {
    if (kept < 40 && /^[A-Za-z0-9_]{1,64}$/.test(k)) {
      out[k] = jsonType(v);
      kept += 1;
    }
    else odd += 1;
  }
  if (odd) out['(other names)'] = String(odd);
  return out;
}
