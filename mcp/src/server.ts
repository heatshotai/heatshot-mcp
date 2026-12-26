/**
 * The Heatshot MCP server: the tool list the API defines (listing.json), each tool a thin call to the HTTP API with
 * the caller's own credential. Settings, all from the environment:
 *
 *   HEATSHOT_API_URL       the API the tools call (default https://api.heatshot.ai); in a deployment, the internal
 *                          address of the API service
 *   HEATSHOT_API_KEY       stdio only: the user's API key the local server calls with
 *   HEATSHOT_ACCOUNTS      "1" where credits are metered: with HEATSHOT_FEEDBACK_REFUND "1" too, send_feedback's
 *                          description ends with its refund disclosure (no tool names a price)
 *   HEATSHOT_STANDALONE    "1" (or HEATSHOT_SELF_HOSTED="1"): self-hosted / standalone mode; skips the hosted-Vercel
 *                          HEATSHOT_API_URL and VISION_INTERNAL_SECRET deployment guard and defaults to
 *                          https://api.heatshot.ai
 */

import { createHash } from 'node:crypto';
import type http from 'node:http';
import { ApiClient, argumentShape, baseFor, headerSafe } from './api.js';
import { namesChatGpt } from './client.js';
import { senderHeaders } from './sender.js';
import listing from './listing.json' with { type: 'json' };
import { type McpPrompt, loadPrompts } from './prompts.js';
import { createNodeHttpServer, type Logger, McpRuntime, type Tool, UserError, withCorsHeaders } from './runtime.js';
import { createCalls } from './tools.js';
import { isVisitCall, visitRefusal } from './tools_visit_compare.js';
import { refusal } from './validate.js';
import {
  DEFAULT_MCP_PROFILE,
  DEFAULT_MCP_VARIANT,
  MCP_PROFILES,
  MCP_RESOURCE_HEADER,
  MCP_RESOURCE_PATHS,
  MCP_VARIANTS,
  type McpProfile,
  type McpResourcePath,
  type McpVariant,
  parseMcpProfile,
  parseMcpVariant,
  resolveHttpRoute,
  resolveVariantListing,
  resourcePathFromPathname,
  unknownProfileResponse,
  unknownVariantResponse,
} from './variants.js';
import {
  HttpMppSettlementStore,
  MPP_INTERNAL_SETTLE_PATH,
  PaymentRegistry,
  type PaymentRequestTarget,
  type MppMiddlewareOptions,
  createMppAdapter,
  hasPaymentSchemeHeader,
} from './payments/index.js';

/** `forwardedFor`: the caller's address as Vercel's edge set it on this request (x-forwarded-for, first value),
 * passed on to the API so its per-sender limits (unknown API keys) count the caller, not this layer. */
export type Session = {
  authorization: string | undefined;
  kind: string;
  client?: string;
  forwardedFor?: string;
  resourcePath?: McpResourcePath;
  mppHeaders?: Record<string, string>;
};

export type ServerOptions = {
  apiUrl?: string;
  /** the API's light entry (HEATSHOT_LIGHT_URL, its binding); reads and links go there, analyses to apiUrl */
  lightUrl?: string;
  accounts?: boolean;
  logger?: Logger;
  /** stdio: the credential the local server calls with (Bearer <HEATSHOT_API_KEY>) */
  authorization?: string;
  /** the environment the deployment check reads (default process.env; tests pass their own) */
  env?: NodeJS.ProcessEnv;
  /** when a slow tool call over HTTP starts streaming, and its beat (runtime.ts STREAM_AFTER_MS; tests shorten them) */
  streamAfterMs?: number;
  beatMs?: number;
  /** the prompts offered (default loadPrompts(), mcp/src/prompts.ts; tests pass their own) */
  prompts?: McpPrompt[];
  /** MCP variant to serve (`v1` default; `v2` applies `listing.variants.v2` and forwards `x-heatshot-mcp-variant: v2`) */
  variant?: McpVariant;
  /** MCP toolset profile to serve (`full` default 20 tools; `core` applies `listing.profiles.core` 6 compact tools) */
  profile?: McpProfile;
  /** optional listing override (default imported listing.json; tests inject synthetic variant/profile overlays) */
  listing?: unknown;
  /**
   * Standalone / self-hosted mode (used by the public CLI and open-source installs): skips the hosted-Vercel
   * HEATSHOT_API_URL / VISION_INTERNAL_SECRET deployment guard and defaults to https://api.heatshot.ai.
   */
  standalone?: boolean;
  /**
   * Optional opt-in HTTP 402 Stripe MPP (`monetize-mcp`) middleware hook (E-033 S-231).
   * Strictly inert (byte-identical default behavior) unless provided AND `HEATSHOT_MPP_ENABLED` is on.
   */
  mpp?: {
    registry?: PaymentRegistry;
    adapterOptions?: MppMiddlewareOptions;
    resolveTarget?: (request: Request, bodyText: string) => PaymentRequestTarget | null;
  };
};

const SILENT: Logger = { debug() {}, info() {}, warn() {}, error: (...a) => console.error(...a) };
// Module-private channel carrying verified internal MPP execution headers from createHeatshotMcpRouter's
// payment gate into createHeatshotMcpServer's authenticate() callback — NEVER read from client headers!
const INTERNAL_MPP_EXEC_HEADERS = new WeakMap<Request, Record<string, string>>();
const INBOUND_MPP_EXEC_HEADER_NAMES = ['x-heatshot-mpp-exec', 'x-heatshot-mpp-exec-sig'] as const;

function stripInboundMppExecHeaders(request: Request): Request {
  const hasAny = INBOUND_MPP_EXEC_HEADER_NAMES.some((h) => request.headers.has(h));
  if (!hasAny) return request;
  const cleanHeaders = new Headers(request.headers);
  for (const h of INBOUND_MPP_EXEC_HEADER_NAMES) cleanHeaders.delete(h);
  return new Request(request, { headers: cleanHeaders });
}

/**
 * Synchronously pre-validate an MCP JSON-RPC `tools/call` BEFORE charging or settling any MPP payment.
 * Catches unknown tools, schema/teaching refusals, `simulate_visit` missing-input errors, and
 * `compare_variants` visit-goal refusals so invalid calls fail immediately with zero settlement and
 * zero `Payment-Receipt`.
 */
function preValidateMcpToolCall(
  bodyText: string,
  tools: readonly Tool<Session>[],
  aliases: Record<string, string>,
  profile: McpProfile = DEFAULT_MCP_PROFILE,
): Response | null {
  if (!bodyText.trim()) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(bodyText);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const msg = parsed as { jsonrpc?: unknown; id?: unknown; method?: unknown; params?: unknown };
  if (msg.method !== 'tools/call' || !msg.params || typeof msg.params !== 'object' || Array.isArray(msg.params)) {
    return null;
  }
  const params = msg.params as { name?: unknown; arguments?: unknown };
  const name = typeof params.name === 'string' ? params.name : '';
  const tool = tools.find((t) => t.name === name);
  let errText: string | undefined;
  if (!tool) {
    errText = `unknown_tool: ${name} is not a tool of this server; the tools are ${tools.map((t) => t.name).join(', ')}`;
  } else {
    const args =
      params.arguments && typeof params.arguments === 'object' && !Array.isArray(params.arguments)
        ? (params.arguments as Record<string, unknown>)
        : {};
    errText = refusal(name, tool.inputSchema, args, aliases, profile);
    if (!errText && name === 'simulate_visit' && !args.url && !args.survey_id && !args.local_survey_upload_id) {
      errText =
        profile === 'directory'
          ? 'bad_arguments: simulate_visit requires url or survey_id.\n' +
            'Fix: simulate_visit {"url": "https://example.com"}\n' +
            'Repeating this call unchanged will not help.'
          : 'bad_arguments: simulate_visit requires url, survey_id or local_survey_upload_id.\n' +
            'Fix: simulate_visit {"url": "https://example.com"} (a page on this machine: open_upload {"file_type": "zip"})\n' +
            'Repeating this call unchanged will not help.';
    }
    if (!errText && name === 'compare_variants' && isVisitCall(args)) {
      errText = visitRefusal(args);
    }
  }
  if (!errText) return null;
  return new Response(
    JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id ?? null,
      result: {
        content: [{ type: 'text', text: errText }],
        isError: true,
      },
    }),
    {
      status: 200,
      headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
    },
  );
}
// a credential that worked, for answering a connection or a tool list without asking the API again: keyed by a hash of
// the credential (never the credential), holding only that it is valid and its kind; every tool call is still checked
// by the API itself (the orchestrator's condition, 2026-11-14)
const VALID_FOR_MS = 60_000;
const valid = new Map<string, { kind: string; at: number }>();

function digest(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

/** True when the environment explicitly enables standalone / self-hosted mode. */
export function isStandaloneEnv(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.HEATSHOT_STANDALONE === '1' || env.HEATSHOT_SELF_HOSTED === '1';
}

function alignChallengeResourcePath(wwwAuthenticate: string, resourcePath: string): string {
  if (resourcePath === '/mcp') return wwwAuthenticate;
  return wwwAuthenticate.replace(
    /(\/\.well-known\/oauth-protected-resource)\/mcp(")/,
    `$1${resourcePath}$2`
  );
}

/**
 * What a deployment of the layer must have, or it does not start (the security read of 8f25a75): on Vercel,
 * HEATSHOT_API_URL (without it the layer fell back to the production API, so a staged build without its binding would
 * test and charge through production) and VISION_INTERNAL_SECRET (without it no caller's address is signed and every
 * MCP caller shares one limiter bucket). Off Vercel (a local layer, stdio) or in explicit standalone/self-hosted mode
 * (`options.standalone`, `HEATSHOT_STANDALONE=1`, or `HEATSHOT_SELF_HOSTED=1`) neither is required. Names only, never values.
 */
export function deploymentProblems(
  env: NodeJS.ProcessEnv = process.env,
  options: { standalone?: boolean } = {},
): string[] {
  const standalone = options.standalone ?? isStandaloneEnv(env);
  if (standalone) return [];
  if (!env.VERCEL) return [];
  const out: string[] = [];
  if (!env.HEATSHOT_API_URL?.trim()) out.push('HEATSHOT_API_URL is not set (the API service\'s binding)');
  if (!env.VISION_INTERNAL_SECRET?.trim()) out.push('VISION_INTERNAL_SECRET is not set (the sender signature)');
  return out;
}

/** "name/version" of the agent's client for the API's x-heatshot-client header, each part in printable ASCII; undefined
 * when the name leaves nothing (then the user-agent stands in). Places `/version` before any parenthetical surface
 * label (e.g. `openai-mcp (ChatGPT)` + `1.0.0` -> `openai-mcp/1.0.0 (ChatGPT)`) and never double-appends `/` when the
 * name already carries a `/version` segment. */
export function clientName(version: { name?: string; version?: string } | undefined): string | undefined {
  const name = headerSafe(version?.name);
  if (!name) return undefined;
  const ver = headerSafe(version?.version);
  if (!ver) return name.includes('/') ? name : `${name}/`;
  if (name.includes('/')) return name;
  const paren = name.match(/^([^\s(]+)\s*(\([^()]*\))$/);
  if (paren) return `${paren[1]}/${ver} ${paren[2]}`;
  return `${name}/${ver}`;
}

/** Resolve the client identifier forwarded to the Python API in `x-heatshot-client`, matching `isChatGptClient`
 * (E-029 S-047 canonical parity): preserves formatted ChatGPT `clientInfo` when agreeing with `User-Agent` or when
 * `User-Agent` is absent, and falls back to `incomingUserAgent` when `clientInfo` claims ChatGPT while `User-Agent`
 * identifies a different client. */
export function resolveForwardedClient(
  version: { name?: string; version?: string } | undefined,
  incomingUserAgent: string | undefined,
): string | undefined {
  const infoName = clientName(version);
  const ua = headerSafe(incomingUserAgent);
  if (infoName && ua && namesChatGpt(infoName) && !namesChatGpt(ua)) {
    return ua;
  }
  return infoName ?? ua;
}

export function createHeatshotMcpServer(options: ServerOptions = {}): McpRuntime<Session> {
  const env = options.env ?? process.env;
  const standalone = options.standalone ?? isStandaloneEnv(env);
  const problems = deploymentProblems(env, { standalone });
  if (problems.length) {
    const message = `heatshot-mcp: refusing to start: ${problems.join('; ')}`;
    console.error(message);
    throw new Error(message);
  }
  const variant = options.variant !== undefined ? parseMcpVariant(String(options.variant), 'variant') : DEFAULT_MCP_VARIANT;
  const profile = options.profile !== undefined ? parseMcpProfile(String(options.profile), 'profile') : DEFAULT_MCP_PROFILE;
  const rawListing = (options.listing ?? listing) as any;
  const resolved = resolveVariantListing(rawListing, variant, profile);
  const calls = createCalls(resolved.nextCalls);

  const apiUrl = options.apiUrl ?? (env.HEATSHOT_API_URL?.trim() || 'https://api.heatshot.ai');
  // the API's light entry (service/entries.py), through its own binding; absent: every call goes to apiUrl
  const lightUrl = options.lightUrl ?? (env.HEATSHOT_LIGHT_URL?.trim() || undefined);
  const accounts = options.accounts ?? env.HEATSHOT_ACCOUNTS === '1';

  const runtime = new McpRuntime<Session>({
    name: rawListing.product,
    version: '0.2.1',
    instructions: resolved.instructions,
    aliases: rawListing.aliases ?? {},
    onRefused: (tool, code, args, session, client) => {
      // Unauthenticated stdio introspection makes zero outbound network calls.
      if (session?.kind === 'unauthenticated_stdio') return;
      // into the API's refused-call log: names and JSON types only; never waits, never fails the answer
      const headers: Record<string, string> = { 'content-type': 'application/json' };
      if (session?.authorization) headers.authorization = session.authorization;
      if (session?.forwardedFor) {
        Object.assign(headers, { 'x-forwarded-for': session.forwardedFor }, senderHeaders(session.forwardedFor));
      }
      const body = { tool, code, client: client ?? session?.client, arguments: argumentShape((args ?? {}) as Record<string, unknown>) };
      fetch(`${baseFor('/v1/mcp/refusals', apiUrl, lightUrl)}/v1/mcp/refusals`, { method: 'POST', headers, body: JSON.stringify(body) }).catch(() => {});
    },
    logger: options.logger ?? SILENT,
    streamAfterMs: options.streamAfterMs,
    beatMs: options.beatMs,
    prompts: options.prompts ?? (profile === 'directory' ? [] : loadPrompts()),
    profile,
    authenticate: async (request) => {
      const authorization = request ? (request.headers.get('authorization') ?? undefined) : options.authorization;
      // Stdio without HEATSHOT_API_KEY: allow credential-free MCP introspection (initialize, tools/list, prompts/list)
      // with zero outbound network calls; enforce missing-key refusal lazily inside tools/call.
      if (!request && !authorization) {
        return { authorization: undefined, kind: 'unauthenticated_stdio', resourcePath: '/mcp' };
      }
      const client = request?.headers.get('user-agent') ?? undefined;
      // Read signed internal MPP execution headers STRICTLY from the module-private WeakMap
      // (never trusting any client-supplied x-heatshot-mpp-exec* HTTP header!).
      const mppHeaders = options.mpp && request ? INTERNAL_MPP_EXEC_HEADERS.get(request) : undefined;
      // Derive the closed MCP OAuth resource path strictly from the request pathname (never trust caller headers).
      const resourcePath: McpResourcePath = request ? resourcePathFromPathname(new URL(request.url).pathname) : '/mcp';
      // only on hosted Vercel (never standalone/self-hosted), whose edge always sets x-forwarded-for (overwriting what a
      // caller sent): off hosted Vercel there is no trusted edge, and a caller's own header is never passed on
      const forwardedFor = !standalone && env.VERCEL
        ? request?.headers.get('x-forwarded-for')?.split(',')[0].trim() || undefined
        : undefined;
      // Scope the 60s auth cache key by (resourcePath, authorization) so a token whose RFC 8707 `aud` is valid ONLY
      // for `/mcp/v2` can NEVER hit the cache and bypass audience enforcement on `/mcp/core` (or vice versa).
      const key = authorization && !mppHeaders ? digest(`${resourcePath}\0${authorization}`) : undefined;
      const hit = key ? valid.get(key) : undefined;
      if (hit && Date.now() - hit.at < VALID_FOR_MS) return { authorization, kind: hit.kind, client, forwardedFor, resourcePath };
      const headers: Record<string, string> = { accept: 'application/json', [MCP_RESOURCE_HEADER]: resourcePath };
      if (authorization) headers.authorization = authorization;
      if (mppHeaders) Object.assign(headers, mppHeaders);
      const safeClient = headerSafe(client);
      if (safeClient) headers['x-heatshot-client'] = safeClient;
      if (forwardedFor) Object.assign(headers, { 'x-forwarded-for': forwardedFor }, senderHeaders(forwardedFor));
      const r = await fetch(`${baseFor('/v1/whoami', apiUrl, lightUrl)}/v1/whoami`, { headers });
      if (r.status === 401 || r.status === 403 || r.status === 429) {
        // the API's own refusal, relayed as it is: a 401's WWW-Authenticate points the agent to sign in; a 429 (the
        // unknown-key limiter) keeps its Retry-After
        const out = new Headers({ 'content-type': r.headers.get('content-type') ?? 'application/json' });
        for (const h of ['www-authenticate', 'retry-after']) {
          const v = r.headers.get(h);
          if (v) out.set(h, h === 'www-authenticate' ? alignChallengeResourcePath(v, resourcePath) : v);
        }
        return new Response(await r.text(), { status: r.status, headers: out });
      }
      if (!r.ok) throw new Error(`the credential check answered ${r.status}`);
      const who = (await r.json()) as { kind: string };
      if (key) {
        valid.set(key, { kind: who.kind, at: Date.now() });
        if (valid.size > 10_000) valid.clear();
      }
      return { authorization, kind: who.kind, client, forwardedFor, resourcePath, ...(mppHeaders ? { mppHeaders } : {}) };
    },
  });

  // the description as served: send_feedback's refund disclosure where accounts and refunds are on (the same rule as
  // the Python server's strict_tools); no tool names a price
  const refunds = accounts && process.env[rawListing.refund_env] === '1';
  const describe = (name: string, text: string) =>
    name === 'send_feedback' && refunds ? `${text.trimEnd()} ${rawListing.refund_note}` : text;
  for (const def of resolved.tools as any[]) {
    const call = calls[def.name];
    if (!call) throw new Error(`no call for the tool ${def.name}`);
    const meta = { ...(def._meta ?? {}) };       // as exported: the five upfront tools carry anthropic/alwaysLoad
    runtime.addTool({
      name: def.name,
      title: def.title,
      description: describe(def.name, def.description),
      inputSchema: def.inputSchema,
      ...(def.outputSchema ? { outputSchema: def.outputSchema } : {}),
      annotations: def.annotations,
      // OpenAI's definitions for ChatGPT alone (exported from service/mcp_server.py chatgpt_annotations)
      ...(rawListing.chatgpt_annotations?.[def.name] ? { chatgptAnnotations: rawListing.chatgpt_annotations[def.name] } : {}),
      ...(Object.keys(meta).length ? { _meta: meta } : {}),
      execute: async (args, { session, client }) => {
        if (session?.kind === 'unauthenticated_stdio') {
          throw new UserError(
            'HEATSHOT_API_KEY is not set: create an API key at https://heatshot.ai/account and set HEATSHOT_API_KEY in your environment, or connect to the hosted Streamable HTTP endpoint https://api.heatshot.ai/mcp with OAuth 2.1.',
          );
        }
        try {
          return await call(args, new ApiClient(apiUrl, session?.authorization, resolveForwardedClient(client.version, session?.client),
            def.name, args, session?.forwardedFor, lightUrl, variant, session?.resourcePath ?? '/mcp', session?.mppHeaders, profile));
        } catch (error) {
          // the API refused the credential during the call (revoked, expired): a tool error with the API's words, as
          // the reference answers it (its recovery.ts, CREDENTIAL_INVALID), and the credential leaves the cache across
          // all resource paths, so the next request is checked again and answered 401 with the sign-in pointer
          if ((error as { status?: number })?.status === 401 && session?.authorization) {
            for (const rp of MCP_RESOURCE_PATHS) {
              valid.delete(digest(`${rp}\0${session.authorization}`));
            }
          }
          throw error;
        }
      },
    });
  }
  return runtime;
}

export type McpVariantRouter = {
  readonly defaultVariant: McpVariant;
  readonly defaultProfile: McpProfile;
  runtime(variant?: McpVariant, profile?: McpProfile): McpRuntime<Session>;
  fetch(request: Request, endpoint?: string): Promise<Response>;
  createNodeServer(options?: { endpoint?: string }): http.Server;
  startHttp(options: { port: number; host?: string; endpoint?: string }): Promise<number>;
  stop(): Promise<void>;
};

/**
 * Multi-variant & multi-profile MCP HTTP router (E-026 S-204, E-031 S-058): caches one `McpRuntime<Session>` per
 * `(variant, profile)` pair (`v1`/`v2` x `full`/`core`), sharing the module-level resource-scoped 60 s credential
 * hash cache, sender HMAC signing, rate-limit relay, ChatGPT annotations split, 2026-07-28 + 2025-11-25 handshakes,
 * prompts, and SSE keep-alive streaming.
 *
 * Routing contract (fail-closed):
 * - `/mcp`, `/mcp/` -> `X-Heatshot-Mcp-Variant` header override (400 on unknown/blank), else `defaultVariant` (`v1`);
 *   optional `?profile=core|full` or `X-Heatshot-Mcp-Profile: core|full` (400 on unknown/blank)
 * - `/mcp/v1`, `/mcp/v1/` -> `v1` + optional `?profile=` / header profile
 * - `/mcp/v2`, `/mcp/v2/` -> `v2` + optional `?profile=` / header profile
 * - `/mcp/core`, `/mcp/core/` -> `core` compact 6-tool profile + optional `X-Heatshot-Mcp-Variant` header override
 * - any other path or unknown subpath (e.g. `/mcp/v99`, `/mcp/foo`, `/mcp/core/extra`) -> 404
 */
export function createHeatshotMcpRouter(options: ServerOptions = {}): McpVariantRouter {
  const defaultVariant = options.variant !== undefined ? parseMcpVariant(String(options.variant), 'variant') : DEFAULT_MCP_VARIANT;
  const defaultProfile = options.profile !== undefined ? parseMcpProfile(String(options.profile), 'profile') : DEFAULT_MCP_PROFILE;
  const logger = options.logger ?? SILENT;
  const runtimes = new Map<string, McpRuntime<Session>>();
  for (const variant of MCP_VARIANTS) {
    for (const profile of MCP_PROFILES) {
      runtimes.set(`${variant}:${profile}`, createHeatshotMcpServer({ ...options, variant, profile }));
    }
  }
  const mppEnv = options.env ?? process.env;
  const routerApiUrl = options.apiUrl ?? mppEnv.HEATSHOT_API_URL ?? 'https://api.heatshot.ai';
  const routerLightUrl = options.lightUrl ?? mppEnv.HEATSHOT_LIGHT_URL ?? undefined;
  const mppRegistry = options.mpp
    ? (options.mpp.registry ?? (() => {
        const adapterOpts: MppMiddlewareOptions = {
          env: mppEnv,
          ...(options.mpp!.adapterOptions ?? {}),
        };
        const internalSecret = (mppEnv.VISION_INTERNAL_SECRET ?? '').trim();
        if (!adapterOpts.store && internalSecret) {
          adapterOpts.store = new HttpMppSettlementStore({
            baseUrl: baseFor(MPP_INTERNAL_SETTLE_PATH, routerApiUrl, routerLightUrl),
            internalSecret,
          });
        }
        return new PaymentRegistry().register(createMppAdapter(adapterOpts));
      })())
    : undefined;
  let httpServer: http.Server | undefined;

  const router: McpVariantRouter = {
    defaultVariant,
    defaultProfile,
    runtime(variant: McpVariant = defaultVariant, profile: McpProfile = defaultProfile): McpRuntime<Session> {
      const v = parseMcpVariant(String(variant), 'variant');
      const p = parseMcpProfile(String(profile), 'profile');
      return runtimes.get(`${v}:${p}`)!;
    },
    async fetch(rawRequest: Request, endpoint = '/mcp'): Promise<Response> {
      // Strip any inbound client-supplied x-heatshot-mpp-exec* headers on EVERY request to prevent header smuggling.
      const request = stripInboundMppExecHeaders(rawRequest);
      const url = new URL(request.url);
      const resolution = resolveHttpRoute(url, request.headers, endpoint, defaultVariant, defaultProfile);
      if (!resolution.ok) {
        if (resolution.status === 400) {
          return withCorsHeaders(
            resolution.kind === 'profile' ? unknownProfileResponse(resolution.raw) : unknownVariantResponse(resolution.raw),
          );
        }
        return withCorsHeaders(new Response('Not Found', { status: 404, headers: { 'Content-Type': 'text/plain' } }));
      }
      const variantRuntime = runtimes.get(`${resolution.variant}:${resolution.profile}`)!;
      const rawAliases = ((options.listing ?? listing) as { aliases?: Record<string, string> }).aliases ?? {};
      if (mppRegistry && options.mpp?.resolveTarget) {
        const hasNonPaymentAuth =
          Boolean((request.headers.get('authorization') ?? '').trim()) && !hasPaymentSchemeHeader(request);
        const mppActive = mppRegistry.enabledAdapters().length > 0;
        // Strictly inert when HEATSHOT_MPP_ENABLED is off: normal unauthenticated requests fall through to OAuth 401;
        // explicit Payment credentials while disabled fail closed with 403 mpp_disabled.
        if ((mppActive && !hasNonPaymentAuth) || hasPaymentSchemeHeader(request)) {
          const clone = request.clone();
          const bodyText = request.method === 'GET' || request.method === 'HEAD' ? '' : await clone.text();
          const target = options.mpp.resolveTarget(request, bodyText);
          if (target) {
            // When MPP is enabled, validate MCP tools/call tool name & argument schema BEFORE taking payment/settling.
            if (mppActive) {
              const invalidToolResponse = preValidateMcpToolCall(bodyText, variantRuntime.tools, rawAliases, resolution.profile);
              if (invalidToolResponse) {
                return withCorsHeaders(invalidToolResponse);
              }
            }
            const outcome = await mppRegistry.handlePaymentGate(
              request,
              target,
              async (settlement) => {
                if (settlement.internalExecHeaders) {
                  const fwdHeaders = new Headers(request.headers);
                  fwdHeaders.delete('authorization');
                  fwdHeaders.delete('payment-authorization');
                  for (const h of INBOUND_MPP_EXEC_HEADER_NAMES) fwdHeaders.delete(h);
                  const fwdReq = new Request(request.url, {
                    method: request.method,
                    headers: fwdHeaders,
                    body: request.method === 'GET' || request.method === 'HEAD' ? undefined : bodyText,
                  });
                  INTERNAL_MPP_EXEC_HEADERS.set(fwdReq, settlement.internalExecHeaders);
                  return variantRuntime.fetch(fwdReq);
                }
                return variantRuntime.fetch(request);
              },
            );
            return withCorsHeaders(outcome.response);
          }
        }
      }
      return variantRuntime.fetch(request);
    },
    createNodeServer({ endpoint = '/mcp' }: { endpoint?: string } = {}): http.Server {
      return createNodeHttpServer((request) => router.fetch(request, endpoint), logger);
    },
    async startHttp({ port, host = '127.0.0.1', endpoint = '/mcp' }: { port: number; host?: string; endpoint?: string }): Promise<number> {
      const server = router.createNodeServer({ endpoint });
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, host, () => {
          server.off('error', reject);
          resolve();
        });
      });
      httpServer = server;
      const address = server.address();
      return typeof address === 'object' && address ? address.port : port;
    },
    async stop(): Promise<void> {
      const server = httpServer;
      if (!server) return;
      httpServer = undefined;
      const closed = new Promise<void>((resolve) => server.close(() => resolve()));
      server.closeAllConnections();
      await closed;
    },
  };
  return router;
}
