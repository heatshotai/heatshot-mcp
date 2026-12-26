/**
 * The MCP serving layer, built on the official TypeScript SDK (`@modelcontextprotocol/server`).
 *
 * Adapted from the reference MCP server's `src/mcp/runtime.ts` (version 3.40.0; MIT License, Copyright (c) 2025
 * vrknetha; the full notice is in THIRD_PARTY_NOTICES.md). Taken: one server definition behind every transport
 * (stdio and stateless Streamable HTTP, the `initialize` handshake of revisions 2024-11-05 through 2025-11-25), the
 * tool registry with its `tools/list` and `tools/call` handlers, the `UserError` whose text reaches the agent as it is,
 * argument validation before a tool runs with the issues named by path, and the Node bridge for local HTTP serving.
 * Adapted: a tool's input schema is a JSON schema served exactly as given (our tool list is exported from the API's
 * own definitions, mcp/src/listing.json) and validated with the SDK's `fromJsonSchema`; the HTTP entry is a
 * Web-standard `fetch(Request): Response` (a Vercel function takes it as it is); the caller's credential is checked
 * by an `authenticate` hook that may answer with a ready `Response` (the API's own 401 with its sign-in pointer).
 * Also taken (its `modern` setting, src/mcp/runtime.ts 1119): revision 2026-07-28 on HTTP, without tasks: a request
 * the SDK's `isLegacyRequest` does not flag goes to its `createMcpHandler` (`legacy: 'reject'`) over the same server
 * factory; every 2025-era request is served as before. Claude Code opens every connection with a 2026-07-28
 * `server/discover` and falls back on a 400, so without it each connection took five requests instead of two. The client's name comes
 * from the request's own `clientInfo` on that path, where there is no `initialize`.
 * Dropped: the legacy HTTP+SSE transport (stateful connections do not fit stateless functions), the extensions of
 * 2026-07-28 (tasks: no tool needs one; submit_batch and get_job do the background work), resources, output schemas
 * (analyses answer in compact text and pictures), and their Hono route table.
 */

import http from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  CLIENT_INFO_META_KEY,
  createMcpHandler,
  isLegacyRequest,
  type McpHttpHandler,
  ProtocolError,
  Server,
  type StandardSchemaV1,
  WebStandardStreamableHTTPServerTransport,
} from '@modelcontextprotocol/server';
import { StdioServerTransport } from '@modelcontextprotocol/server/stdio';
import { isChatGptClient } from './client.js';
import type { McpPrompt } from './prompts.js';
import { refusal } from './validate.js';
import type { McpProfile } from './variants.js';

type JsonObject = Record<string, unknown>;

/** An error whose message reaches the agent as the tool's text, as it is. */
export class UserError extends Error {
  extras?: Record<string, unknown>;

  constructor(message: string, extras?: Record<string, unknown>) {
    super(message);
    this.name = new.target.name;
    this.extras = extras;
  }
}

export type Content =
  | { type: 'text'; text: string }
  | { type: 'image'; data: string; mimeType: string };

export type ContentResult = {
  content: Content[];
  isError?: boolean;
  structuredContent?: Record<string, unknown>;
};

export interface Logger {
  debug(...args: unknown[]): void;
  error(...args: unknown[]): void;
  info(...args: unknown[]): void;
  warn(...args: unknown[]): void;
}

export type ToolExecuteContext<Auth> = {
  client: { version?: { name?: string; version?: string } };
  session: Auth | undefined;
};

export interface Tool<Auth> {
  name: string;
  title?: string;
  description?: string;
  /** The JSON schema of the arguments, served in `tools/list` exactly as given and enforced before `execute`. */
  inputSchema: JsonObject;
  /** Served as given (the API's dict answers declare an open object); our analyses declare none. */
  outputSchema?: JsonObject;
  annotations?: { title?: string; [key: string]: unknown };
  /** The annotations ChatGPT is served instead (OpenAI's definitions; mcp/src/client.ts); every other client gets
   * `annotations`. */
  chatgptAnnotations?: { title?: string; [key: string]: unknown };
  _meta?: Record<string, unknown>;
  execute: (args: any, context: ToolExecuteContext<Auth>) => Promise<ContentResult>;
}

export interface RuntimeOptions<Auth> {
  name: string;
  version: string;
  instructions?: string;
  logger: Logger;
  /**
   * The caller of one HTTP request (or of the stdio connection, with no request). Returns the session the tools run
   * with, or a `Response` to answer the request with as it is (a 401 that sends the agent to sign in).
   */
  authenticate?: (request: Request | undefined) => Promise<Auth | Response>;
  /** Other names callers use for an argument (the API's alias list), for the example call of a refusal. */
  aliases?: Record<string, string>;
  /** Told of a call this layer refused itself (its arguments did not fit the schema), for the refused-call log. */
  onRefused?: (tool: string, code: string, args: unknown, session: Auth | undefined, client?: string) => void;
  /** A tool call over HTTP still running after this long is answered as a stream (default STREAM_AFTER_MS). */
  streamAfterMs?: number;
  /** ... whose comment frames then follow at this interval until the answer (default BEAT_MS). */
  beatMs?: number;
  /** The prompts offered (`prompts/list`, `prompts/get`; mcp/src/prompts.ts). None: no prompts capability is declared
   * and no prompt handler registered, so the handshake is as it was. */
  prompts?: McpPrompt[];
  /** MCP profile active for this runtime (`full`, `core`, or `directory`), used for profile-clean argument refusals. */
  profile?: McpProfile;
}

/** JSON-RPC's invalid params, the code `prompts/get` answers an unknown prompt or a missing argument with. */
export const INVALID_PARAMS = -32602;

/** A params schema that takes any value as it is: `prompts/get` checks its own params (`#setUpPrompts`). */
const ANY_PARAMS: StandardSchemaV1 = {
  '~standard': { version: 1, vendor: 'heatshot', validate: (value: unknown) => ({ value }) },
};

/**
 * A slow tool call over HTTP (F5, S-099/S-106): Claude Code stops waiting for an HTTP MCP server's answer 60 seconds
 * into each request unless the first byte of the response has arrived by then (code.claude.com/docs/en/mcp, "Time
 * limits on MCP tool calls": a per-request timer through to the server's first response byte, at least 60 s; after it,
 * only the idle window of five minutes and the wall-clock tool timeout apply). A comparison of five new images or a
 * heavy page can take longer than that (run 1: 11 calls lost at 60 s, compare_variants p90 34 s). So a tool call still
 * running after STREAM_AFTER_MS is answered as Server-Sent Events, which Streamable HTTP lets a server send for any
 * POST whose client accepts them: the stream opens at once with a comment frame (`: measuring`), sends another every
 * BEAT_MS, and ends with the JSON-RPC answer as one `message` event, exactly the message a quick call gets as its JSON
 * body. A call that answers sooner, and every other request, is answered as before, byte for byte.
 */
export const STREAM_AFTER_MS = 10_000;
export const BEAT_MS = 15_000;

/**
 * Frozen stateless CORS headers for the Heatshot MCP HTTP layer (E-029 S-218; shared seam with E-031).
 * NEVER emits `Access-Control-Allow-Credentials` (stateless token auth only).
 */
export const MCP_CORS_HEADERS: Readonly<Record<string, string>> = Object.freeze({
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, HEAD, OPTIONS',
  'Access-Control-Allow-Headers':
    'Authorization, Content-Type, Accept, MCP-Protocol-Version, MCP-Method, MCP-Name, X-Heatshot-Mcp-Variant, X-Heatshot-Mcp-Profile',
  'Access-Control-Expose-Headers': 'WWW-Authenticate, Retry-After, MCP-Protocol-Version',
  'Access-Control-Max-Age': '86400',
});

/** Attach `MCP_CORS_HEADERS` to any Response (preserving status, headers, and streaming body) and strip credentials. */
export function withCorsHeaders(response: Response): Response {
  const headers = new Headers(response.headers);
  for (const [key, value] of Object.entries(MCP_CORS_HEADERS)) {
    headers.set(key, value);
  }
  headers.delete('access-control-allow-credentials');
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

export function formatIssues(issues: ReadonlyArray<StandardSchemaV1.Issue>): string {
  return issues
    .map((issue) => {
      const path =
        issue.path?.map((segment) => (typeof segment === 'object' ? segment.key : segment)).join('.') || '';
      return path ? `${path}: ${issue.message}` : issue.message;
    })
    .join(', ');
}

function jsonRpcError(code: number, message: string, id: unknown = null): string {
  return JSON.stringify({ error: { code, message }, id, jsonrpc: '2.0' });
}

const HTML_REDIRECT_URL = 'https://heatshot.ai/mcp';

function wantsHtmlRedirect(accept: string | null): boolean {
  if (!accept) return false;
  const lower = accept.toLowerCase();
  return lower.includes('text/html') && !lower.includes('text/event-stream') && !lower.includes('application/json');
}

function isResponse(value: unknown): value is Response {
  return value instanceof Response;
}

/** The id of a single JSON-RPC `tools/call` request (read from a clone; the request stays readable), else undefined. */
async function toolCallOf(request: Request): Promise<{ id: unknown } | undefined> {
  try {
    const message = (await request.clone().json()) as { method?: unknown; id?: unknown } | unknown[];
    if (Array.isArray(message) || !message || message.method !== 'tools/call' || message.id === undefined) return undefined;
    return { id: message.id };
  } catch {
    return undefined;
  }
}

/** Where the session of a 2026-07-28 request rides to the server factory (the handler's pass-through authInfo). */
const SESSION_KEY = Symbol('heatshot.session');
/** ... and its User-Agent, which names the client where there is no clientInfo (mcp/src/client.ts). */
const AGENT_KEY = Symbol('heatshot.userAgent');

/** Tool registry that serves MCP. */
export class McpRuntime<Auth> {
  readonly #options: RuntimeOptions<Auth>;
  readonly #tools: Tool<Auth>[] = [];
  #httpServer: http.Server | undefined;
  #stdio: { close(): Promise<void> } | undefined;
  /** The 2026-07-28 entry: a fresh server per request, built by the same factory as the 2025-era one. */
  readonly #modern: McpHttpHandler;

  constructor(options: RuntimeOptions<Auth>) {
    this.#options = options;
    this.#modern = createMcpHandler(
      (context) => {
        const extra = context.authInfo?.extra as Record<symbol, unknown> | undefined;
        return this.createServer(extra?.[SESSION_KEY] as Auth | undefined, extra?.[AGENT_KEY] as string | undefined);
      },
      { legacy: 'reject', onerror: (error) => options.logger.error('[mcp error] modern request failed', error) }
    );
  }

  addTool(tool: Tool<Auth>): void {
    this.#tools.push(tool);
  }

  get tools(): readonly Tool<Auth>[] {
    return this.#tools;
  }

  /** A server instance for one HTTP request (its User-Agent with it) or one stdio connection. */
  createServer(session: Auth | undefined, userAgent?: string): Server {
    const options = this.#options;
    const prompts = options.prompts ?? [];
    const server = new Server(
      { name: options.name, version: options.version },
      {
        capabilities: { tools: {}, logging: {}, ...(prompts.length ? { prompts: {} } : {}) },
        instructions: options.instructions,
      }
    );
    server.onerror = (error) => options.logger.error('[mcp error]', error);
    server.setRequestHandler('logging/setLevel', async () => ({}));
    this.#setUpTools(server, session, userAgent);
    if (prompts.length) this.#setUpPrompts(server, prompts);
    return server;
  }

  /** `prompts/list` and `prompts/get` over the given prompts: an unknown name, or a required argument missing, is
   * answered with JSON-RPC invalid params (-32602) naming the known prompts or the missing arguments. */
  #setUpPrompts(server: Server, prompts: McpPrompt[]): void {
    const byName = new Map(prompts.map((p) => [p.name, p]));
    const listed = prompts.map((p) => ({
      name: p.name,
      ...(p.title ? { title: p.title } : {}),
      ...(p.description ? { description: p.description } : {}),
      ...(p.arguments?.length ? { arguments: p.arguments } : {}),
    }));
    server.setRequestHandler('prompts/list', async () => ({ prompts: listed }) as never);
    // The params are checked here, not by the SDK's own GetPromptRequest schema: that one answers a JSON null or a
    // number for an argument with an internal error (-32603) carrying its validator's dump; ours is invalid params
    // (-32602) naming the argument, like a missing one (S-171 skeptic, round 1).
    server.setRequestHandler('prompts/get', { params: ANY_PARAMS }, async (params) => {
      const p = (params ?? {}) as { name?: unknown; arguments?: unknown };
      const name = typeof p.name === 'string' ? p.name : '';
      const prompt = byName.get(name);
      if (!prompt) {
        throw new ProtocolError(INVALID_PARAMS, `unknown prompt ${name || '(no name)'}; the prompts are ${[...byName.keys()].join(', ')}`);
      }
      const given = p.arguments;
      if (given !== undefined && given !== null && (typeof given !== 'object' || Array.isArray(given))) {
        throw new ProtocolError(INVALID_PARAMS, `prompt ${name}: arguments must be an object of strings`);
      }
      const raw = (given ?? {}) as Record<string, unknown>;
      // absent, null or empty: a required argument not given (JSON null is no value)
      const missing = (prompt.arguments ?? []).filter(
        (a) => a.required && (raw[a.name] === undefined || raw[a.name] === null || raw[a.name] === '')
      );
      if (missing.length) {
        throw new ProtocolError(INVALID_PARAMS, `prompt ${name}: missing required argument(s) ${missing.map((a) => a.name).join(', ')}`);
      }
      const wrong = Object.entries(raw).filter(([, v]) => v !== null && v !== undefined && typeof v !== 'string');
      if (wrong.length) {
        throw new ProtocolError(INVALID_PARAMS, `prompt ${name}: argument(s) ${wrong.map(([k]) => k).join(', ')} must be strings`);
      }
      const args = Object.fromEntries(Object.entries(raw).filter(([, v]) => typeof v === 'string')) as Record<string, string>;
      return {
        ...(prompt.description ? { description: prompt.description } : {}),
        messages: prompt.messages(args),
      } as never;
    });
  }

  #setUpTools(server: Server, session: Auth | undefined, userAgent: string | undefined): void {
    const tools = new Map(this.#tools.map((tool) => [tool.name, tool]));
    const define = (tool: Tool<Auth>, annotations: Tool<Auth>['annotations']) => ({
      name: tool.name,
      ...(tool.title ? { title: tool.title } : {}),
      description: tool.description,
      inputSchema: tool.inputSchema,
      ...(tool.outputSchema ? { outputSchema: tool.outputSchema } : {}),
      ...(annotations ? { annotations } : {}),
      ...(tool._meta ? { _meta: tool._meta } : {}),
    });
    const listed = this.#tools.map((tool) => define(tool, tool.annotations));
    // ChatGPT reads the hints by OpenAI's definitions: the same list with its annotations (the founder, 2026-11-15);
    // every other client, and any client we cannot place, gets `listed` exactly as before
    const forChatGpt = this.#tools.map((tool) => define(tool, tool.chatgptAnnotations ?? tool.annotations));
    server.setRequestHandler('tools/list', async (_request, context) => {
      // the client names itself in a 2026-07-28 request's own envelope (there is no initialize), at initialize on a
      // stdio connection; a stateless 2025-era request has neither, and its User-Agent stands in
      const envelope = (context as { mcpReq?: { envelope?: Record<string, unknown> } } | undefined)?.mcpReq?.envelope;
      const info = (envelope?.[CLIENT_INFO_META_KEY] as { name?: string } | undefined) ?? server.getClientVersion();
      return { tools: isChatGptClient(info?.name, userAgent) ? forChatGpt : listed } as never;
    });

    server.setRequestHandler('tools/call', async (request, context) => {
      const { name } = request.params;
      // the caller: a 2026-07-28 call names itself in its own envelope (there is no initialize); a 2025-era one at
      // initialize (the reference's practice, src/mcp/runtime.ts 686)
      const envelope = (context as { mcpReq?: { envelope?: Record<string, unknown> } } | undefined)?.mcpReq?.envelope;
      const clientVersion =
        (envelope?.[CLIENT_INFO_META_KEY] as { name?: string; version?: string } | undefined) ?? server.getClientVersion();
      const tool = tools.get(name);
      if (!tool) {
        return {
          content: [{ type: 'text', text: `unknown_tool: ${name} is not a tool of this server; the tools are ${[...tools.keys()].join(', ')}` }],
          isError: true,
        } as never;
      }
      const args = request.params.arguments ?? {};
      const refused = refusal(name, tool.inputSchema, args, this.#options.aliases ?? {}, this.#options.profile);
      if (refused) {
        this.#options.onRefused?.(name, 'bad_arguments', args, session, clientVersion?.name);
        return { content: [{ type: 'text', text: refused }], isError: true } as never;
      }
      try {
        return (await tool.execute(args, {
          client: { version: clientVersion },
          session,
        })) as never;
      } catch (error) {
        if (error instanceof UserError) {
          return {
            content: [{ type: 'text', text: error.message }],
            isError: true,
            ...(error.extras ? { structuredContent: error.extras } : {}),
          } as never;
        }
        this.#options.logger.error(`[mcp error] tool ${name} failed`, error);
        const message = error instanceof Error ? error.message : String(error);
        return { content: [{ type: 'text', text: `internal: ${name} failed (${message})` }], isError: true } as never;
      }
    });
  }

  /**
   * The Web-standard HTTP entry: stateless Streamable HTTP, a fresh server for every request, JSON responses (no
   * Mcp-Session-Id; a tool call still running after `streamAfterMs` is answered as a stream: STREAM_AFTER_MS). POST
   * only; GET and DELETE have no session to serve, except browser/crawler GET requests accepting `text/html` without
   * `text/event-stream` or `application/json` (which receive a 301 redirect to `https://heatshot.ai/mcp`). The caller is
   * checked first; then a 2026-07-28 request (one `isLegacyRequest` does not flag) goes to the modern entry, any other
   * to the 2025-era transport, as before.
   */
  async fetch(request: Request): Promise<Response> {
    return withCorsHeaders(await this.#fetchInner(request));
  }

  async #fetchInner(request: Request): Promise<Response> {
    if (request.method === 'OPTIONS') return new Response(null, { status: 204 });
    if (request.method === 'GET' && wantsHtmlRedirect(request.headers.get('accept'))) {
      return new Response(null, {
        status: 301,
        headers: { Location: HTML_REDIRECT_URL, Vary: 'Accept' },
      });
    }
    if (request.method !== 'POST') {
      return new Response(jsonRpcError(-32000, 'Method not allowed: this server is stateless; send POST'), {
        status: 405,
        headers: { Allow: 'POST', 'Content-Type': 'application/json' },
      });
    }
    let session: Auth | undefined;
    if (this.#options.authenticate) {
      try {
        const auth = await this.#options.authenticate(request);
        if (isResponse(auth)) return auth;
        session = auth;
      } catch (thrown) {
        if (isResponse(thrown)) return thrown;
        this.#options.logger.error('[mcp error] authentication error', thrown);
        return new Response(jsonRpcError(-32603, 'temporarily_unavailable: the credential could not be checked; try again in a minute'), {
          status: 503,
          headers: { 'Content-Type': 'application/json', 'Retry-After': '30' },
        });
      }
    }
    const call = request.headers.get('accept')?.includes('text/event-stream') ? await toolCallOf(request) : undefined;
    const answer = this.#answer(request, session);
    return call ? this.#streamIfSlow(answer, call.id) : answer;
  }

  /** The answer to one authenticated request (2026-07-28 or 2025-era), as the SDK makes it. */
  async #answer(request: Request, session: Auth | undefined): Promise<Response> {
    try {
      if (!(await isLegacyRequest(request))) {
        return await this.#modern.fetch(request, {
          authInfo: { token: '', clientId: '', scopes: [], extra: { [SESSION_KEY]: session,
                                                                    [AGENT_KEY]: request.headers.get('user-agent') ?? undefined } } as never,
        });
      }
    } catch (error) {
      this.#options.logger.error('[mcp error] request failed', error);
      return new Response(jsonRpcError(-32603, 'Internal Server Error'), {
        status: 500,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    const server = this.createServer(session, request.headers.get('user-agent') ?? undefined);
    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    try {
      await server.connect(transport);
      return await transport.handleRequest(request);
    } catch (error) {
      this.#options.logger.error('[mcp error] request failed', error);
      return new Response(jsonRpcError(-32603, 'Internal Server Error'), {
        status: 500,
        headers: { 'Content-Type': 'application/json' },
      });
    } finally {
      server.close().catch(() => {});
    }
  }

  /**
   * The answer of a tool call as it is if it comes within `streamAfterMs`; else a stream that opens now and carries it
   * when it comes (STREAM_AFTER_MS above).
   */
  async #streamIfSlow(answer: Promise<Response>, id: unknown): Promise<Response> {
    const after = this.#options.streamAfterMs ?? STREAM_AFTER_MS;
    const every = this.#options.beatMs ?? BEAT_MS;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const slow = new Promise<'slow'>((resolve) => { timer = setTimeout(() => resolve('slow'), after); });
    const first = await Promise.race([answer, slow]);
    clearTimeout(timer);
    if (first !== 'slow') return first;
    const logger = this.#options.logger;
    const encoder = new TextEncoder();
    let beat: ReturnType<typeof setInterval> | undefined;
    let open = true;
    const body = new ReadableStream<Uint8Array>({
      start: (controller) => {
        const write = (frame: string) => {
          if (!open) return;
          try {
            controller.enqueue(encoder.encode(frame));
          } catch {
            open = false;
          }
        };
        write(': measuring\n\n');
        beat = setInterval(() => write(': measuring\n\n'), every);
        void (async () => {
          try {
            const response = await answer;
            clearInterval(beat);
            const type = response.headers.get('content-type') ?? '';
            if (type.includes('text/event-stream') && response.body) {
              // the SDK streamed this one itself (it sent a related message first): its frames follow as they are
              const reader = response.body.getReader();
              for (;;) {
                const { done, value } = await reader.read();
                if (done) break;
                if (!open) {
                  await reader.cancel().catch(() => {});
                  break;
                }
                controller.enqueue(value);
              }
            } else {
              const text = await response.text();
              let message: string;
              try {
                message = JSON.stringify(JSON.parse(text));      // one line: an SSE data field ends at a line break
              } catch {
                logger.error(`[mcp error] a streamed tool call got a non-JSON answer (${response.status})`);
                message = jsonRpcError(-32603, 'Internal Server Error', id);
              }
              write(`event: message\ndata: ${message}\n\n`);
            }
          } catch (error) {
            logger.error('[mcp error] streamed tool call failed', error);
            write(`event: message\ndata: ${jsonRpcError(-32603, 'Internal Server Error', id)}\n\n`);
          } finally {
            clearInterval(beat);
            if (open) {
              open = false;
              try {
                controller.close();
              } catch {}
            }
          }
        })();
      },
      cancel: () => {
        open = false;
        clearInterval(beat);
      },
    });
    return new Response(body, {
      status: 200,
      headers: { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform', 'X-Accel-Buffering': 'no' },
    });
  }

  async startStdio(): Promise<void> {
    let session: Auth | undefined;
    if (this.#options.authenticate) {
      const auth = await this.#options.authenticate(undefined);
      if (isResponse(auth)) {
        throw new Error(`Authentication failed for stdio transport: ${auth.status} ${await auth.text()}`);
      }
      session = auth;
    }
    const server = this.createServer(session);
    await server.connect(new StdioServerTransport());
    this.#stdio = server;
  }

  /** Node's HTTP server in front of `fetch`, not yet listening (a function host takes it as it is). */
  createNodeServer({ endpoint = '/mcp' }: { endpoint?: string } = {}): http.Server {
    const cleanEndpoint = endpoint.replace(/\/$/, '') || '/';
    return createNodeHttpServer(async (request) => {
      const path = new URL(request.url).pathname.replace(/\/$/, '') || '/';
      if (path !== cleanEndpoint) {
        return withCorsHeaders(new Response('Not Found', { status: 404, headers: { 'Content-Type': 'text/plain' } }));
      }
      return this.fetch(request);
    }, this.#options.logger);
  }

  /** Local HTTP serving (development and tests). */
  async startHttp({ port, host = '127.0.0.1', endpoint = '/mcp' }: { port: number; host?: string; endpoint?: string }): Promise<number> {
    const server = this.createNodeServer({ endpoint });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, host, () => {
        server.off('error', reject);
        resolve();
      });
    });
    this.#httpServer = server;
    const address = server.address();
    return typeof address === 'object' && address ? address.port : port;
  }

  async stop(): Promise<void> {
    await this.#stdio?.close();
    const server = this.#httpServer;
    if (!server) return;
    const closed = new Promise<void>((resolve) => server.close(() => resolve()));
    server.closeAllConnections();
    await closed;
  }
}

/**
 * Node `http.Server` bridge in front of any Web-standard `fetch(Request) -> Promise<Response>` handler,
 * preserving unbuffered SSE streaming (flushHeaders + backpressure + disconnect cancellation) so both single-variant
 * `McpRuntime` and the multi-variant `McpVariantRouter` share one identical HTTP transport.
 */
export function createNodeHttpServer(handler: (request: Request) => Promise<Response>, logger: Logger): http.Server {
  return http.createServer((req, res) => {
    serveNodeRequest(req, res, handler).catch((error) => {
      logger.error('[mcp error] request failed', error);
      if (!res.headersSent) {
        res.writeHead(500, { 'Content-Type': 'application/json', ...MCP_CORS_HEADERS }).end(jsonRpcError(-32603, 'Internal Server Error'));
      }
      else res.destroy();
    });
  });
}

async function serveNodeRequest(
  req: IncomingMessage,
  res: ServerResponse,
  handler: (request: Request) => Promise<Response>
): Promise<void> {
  const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  const headers = new Headers();
  for (const [key, value] of Object.entries(req.headers)) {
    if (Array.isArray(value)) for (const v of value) headers.append(key, v);
    else if (value !== undefined) headers.set(key, value);
  }
  const method = req.method || 'GET';
  const response = await handler(
    new Request(url, { method, headers, ...(method === 'GET' || method === 'HEAD' ? {} : { body: Buffer.concat(chunks) }) })
  );
  res.statusCode = response.status;
  response.headers.forEach((value, key) => res.setHeader(key, value));
  if (!response.body || !(response.headers.get('content-type') ?? '').includes('text/event-stream')) {
    res.end(Buffer.from(await response.arrayBuffer()));
    return;
  }
  // a stream leaves as it is written (a slow tool call's first byte within Claude Code's 60 s: STREAM_AFTER_MS);
  // buffering it here held every answer to its end
  res.flushHeaders();
  const reader = response.body.getReader();
  res.on('close', () => void reader.cancel().catch(() => {}));
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (res.destroyed) {
      await reader.cancel().catch(() => {});
      break;
    }
    if (!res.write(value)) await new Promise<void>((resolve) => { res.once('drain', resolve); res.once('close', resolve); });
  }
  res.end();
}
