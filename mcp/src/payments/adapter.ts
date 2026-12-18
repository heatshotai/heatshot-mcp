/**
 * Pluggable HTTP 402 payment adapter & registry (E-033 S-231).
 *
 * Scheme-agnostic interface so Stripe Machine Payments Protocol (MPP / `monetize-mcp`,
 * scheme `"Payment"`) runs as the primary pay-per-call rail while future Tier-3 standalone
 * x402 (Base USDC, scheme `"x402"`) or other HTTP 402 rails can plug into the exact same
 * middleware pipeline with zero Coinbase CDP facilitator coupling today.
 *
 * Design invariants:
 * - Zero deprecated `@stripe/*` agent packages.
 * - Fail closed whenever no enabled adapter handles a request or a gate is disabled.
 * - Automatic human browser fallback (`Accept: text/html`) with strict S-047 ChatGPT
 *   suppression (handled by each adapter's `htmlFallback`).
 * - Never returns 500 on malformed payment credentials (returns 402 with fresh challenges
 *   so compliant clients such as `mppx validate` can recover cleanly).
 * - Never attaches `Payment-Receipt` to a failed (`401`/`403`/`5xx`/non-2xx) inner response.
 */

export type HttpHeadersLike = Headers | Record<string, string | undefined>;

export interface PaymentRequestTarget {
  /** Logical tool or route identifier bound into the payment challenge (e.g. `"POST /v1/analyze"` or `"mcp:analyze_image"`). */
  toolOrRoute: string;
  /** HTTP method (e.g. `"POST"`). */
  method: string;
  /** Canonical request body string (or empty string for bodyless requests) hashed into the challenge binding. */
  bodyText: string;
  /** Expected price in USD cents (integer >= 1). */
  amountCents: number;
  /** Three-letter ISO currency code (lowercase, default `"usd"`). */
  currency?: string;
  /** Optional server realm override (defaults to request URL host). */
  realm?: string;
  /** Optional human-readable description for challenge / Checkout hint (ASCII, never contains secrets). */
  description?: string;
  /** Optional caller account ID when an authenticated account is topping up via MPP. */
  accountId?: string;
  /** Optional explicit human Checkout fallback URL for this target (overrides adapter default; ChatGPT still sees /plans). */
  checkoutFallbackUrl?: string;
  /** Optional credit pack slug for pack-aware human fallback (default `"starter"`). */
  packId?: string;
}

export interface PaymentChallengeContext {
  request: Request;
  target: PaymentRequestTarget;
  nowMs?: number;
}

export interface IssuedChallenge {
  /** Adapter scheme name (e.g. `"Payment"`, `"x402"`). */
  scheme: string;
  /** HTTP response headers to attach to the 402 response (supports repeated headers via tuples). */
  headers: Array<[string, string]>;
  /** Machine-readable challenge summary for the 402 JSON body (never contains secrets). */
  offers: Array<Record<string, unknown>>;
}

export interface PaymentVerifyContext {
  request: Request;
  target: PaymentRequestTarget;
  nowMs?: number;
}

export interface VerifiedPaymentCredential {
  scheme: string;
  challengeId: string;
  rail: string;
  amountCents: number;
  currency: string;
  toolOrRoute: string;
  requestHash: string;
  /** Rail-aware primary payment reference provided by client (e.g. tx hash for stablecoins, PaymentIntent ID for SPT lookup). */
  paymentRef?: string;
  /** Additional unique ref keys (e.g. secondary PaymentIntent ID on stablecoins) to lock atomically during claim/release. */
  auxiliaryRefs?: string[];
  /** Adapter-private opaque payload forwarded to `settle` (never logged or echoed in errors). */
  payload: Record<string, unknown>;
  /** True when verified with the previous rotation secret (still valid during grace window). */
  usedPreviousSecret?: boolean;
}

export type PaymentVerifyResult =
  | { ok: true; credential: VerifiedPaymentCredential }
  | { ok: false; code: string; message: string; status?: number; retryable?: boolean };

export interface PaymentSettleContext {
  request: Request;
  target: PaymentRequestTarget;
  credential: VerifiedPaymentCredential;
  nowMs?: number;
}

export type PaymentSettleResult =
  | {
      ok: true;
      challengeId: string;
      paymentRef: string;
      rail: string;
      amountCents: number;
      currency: string;
      /** True when this request already settled previously and was satisfied idempotently without re-execution. */
      idempotentReplay: boolean;
      /** Response headers confirming settlement (e.g. `Payment-Receipt`). */
      receiptHeaders: Array<[string, string]>;
      /** Structured receipt metadata (safe to serialize, zero secrets). */
      receipt: Record<string, unknown>;
      /** Optional signed internal execution headers forwarded to backend API routes after durable settlement. */
      internalExecHeaders?: Record<string, string>;
      /** Optional cached response body when an idempotent replay returns the prior settled payload. */
      cachedResult?: unknown;
    }
  | {
      ok: false;
      code: string;
      message: string;
      status?: number;
      retryable?: boolean;
    };

export interface HtmlFallbackContext {
  request: Request;
  target: PaymentRequestTarget;
  /** Optional MCP clientInfo.name when invoked over MCP HTTP transport. */
  clientName?: string;
}

export interface PaymentExecutionFailureContext {
  request: Request;
  target: PaymentRequestTarget;
  settlement: Extract<PaymentSettleResult, { ok: true }>;
  status: number;
}

export interface PaymentAdapter {
  /** Unique HTTP authentication/payment scheme identifier (e.g. `"Payment"` for MPP, `"x402"` for x402). */
  readonly scheme: string;
  /** Whether this adapter is currently enabled (must fail closed when false). */
  isEnabled(): boolean;
  /** True if the incoming HTTP request carries a credential intended for this adapter. */
  hasCredential(request: Request): boolean;
  /** Build HTTP 402 challenge headers & offers for the requested paid action. */
  issueChallenge(ctx: PaymentChallengeContext): IssuedChallenge;
  /** Cryptographically validate the incoming credential, binding, expiry, and minimums. */
  verifyCredential(ctx: PaymentVerifyContext): Promise<PaymentVerifyResult>;
  /** Verify/execute settlement with replay & idempotency enforcement. */
  settle(ctx: PaymentSettleContext): Promise<PaymentSettleResult>;
  /** Optional `Accept: text/html` browser redirect fallback (enforcing S-047 ChatGPT policy). */
  htmlFallback(ctx: HtmlFallbackContext): Response | null;
  /** Optional reconciliation / refund hook invoked when inner execution fails after settlement. */
  onExecutionFailure?(ctx: PaymentExecutionFailureContext): Promise<void> | void;
}

export interface PaymentGateOutcome {
  /** HTTP Response ready to return to the caller (either 303 fallback, 402 challenge, 403 disabled, or 200 fulfilled). */
  response: Response;
  /** True iff the protected `execute` callback actually ran on this request. */
  executed: boolean;
  /** Settlement result when payment succeeded or replayed idempotently. */
  settlement?: Extract<PaymentSettleResult, { ok: true }>;
}

/**
 * True when an HTTP `Accept` header indicates a human browser expecting HTML rather than
 * a programmatic JSON / MCP Streamable HTTP / SSE client.
 * Matches Heatshot's `mcp/src/runtime.ts` content-negotiation rule (`html-redirect.test.mjs`).
 */
export function wantsHtmlFallback(acceptHeader: string | null | undefined): boolean {
  const raw = (acceptHeader ?? '').toLowerCase();
  if (!raw.includes('text/html')) return false;
  if (raw.includes('application/json') || raw.includes('text/event-stream')) return false;
  return true;
}

function hasJsonRpcFailure(value: unknown): boolean {
  if (Array.isArray(value)) {
    return value.some(hasJsonRpcFailure);
  }
  if (!value || typeof value !== 'object') return false;
  const obj = value as Record<string, unknown>;
  if ('error' in obj && obj.error !== undefined && obj.error !== null) {
    return true;
  }
  const result = obj.result;
  if (result && typeof result === 'object' && !Array.isArray(result) && (result as Record<string, unknown>).isError === true) {
    return true;
  }
  return false;
}

function inspectJsonRpcPayload(contentType: string, text: string): boolean {
  if (contentType.includes('application/json')) {
    const trimmed = text.trim();
    if (!trimmed) return true;
    try {
      return !hasJsonRpcFailure(JSON.parse(trimmed));
    } catch {
      return true;
    }
  }
  if (contentType.includes('text/event-stream')) {
    const events = text.replace(/\r\n|\r/g, '\n').split('\n\n');
    for (const block of events) {
      const dataLines: string[] = [];
      for (const line of block.split('\n')) {
        if (line.startsWith('data:')) {
          dataLines.push(line.slice(5).trimStart());
        }
      }
      if (!dataLines.length) continue;
      const joined = dataLines.join('\n').trim();
      if (!joined) continue;
      try {
        if (hasJsonRpcFailure(JSON.parse(joined))) {
          return false;
        }
      } catch {
        // Non-JSON SSE comment or frame; ignore.
      }
    }
    return true;
  }
  return true;
}

/**
 * Determine whether an inner HTTP/MCP execution response genuinely succeeded.
 * Returns `false` if:
 * - HTTP status is non-2xx (`!response.ok`), OR
 * - `application/json` / `text/event-stream` MCP JSON-RPC payload contains top-level `error`, OR
 * - MCP tool result contains `result.isError === true` (e.g. `bad_arguments` or `501 capture_unavailable`).
 */
export async function isExecutionResponseSuccessful(response: Response): Promise<boolean> {
  if (!response.ok) return false;
  const contentType = (response.headers.get('content-type') ?? '').toLowerCase();
  if (!contentType.includes('application/json') && !contentType.includes('text/event-stream')) {
    return true;
  }
  const text = await response.clone().text();
  return inspectJsonRpcPayload(contentType, text);
}

/**
 * Build a problem-details JSON 402 response carrying all enabled adapters' challenge headers.
 */
export function buildChallengeResponse(
  issued: IssuedChallenge[],
  error?: { code: string; message: string; retryable?: boolean },
): Response {
  const headers = new Headers({
    'content-type': 'application/problem+json',
    'cache-control': 'no-store',
    vary: 'Accept, Authorization, Payment-Authorization',
  });
  const offers: Array<Record<string, unknown>> = [];
  for (const item of issued) {
    for (const [k, v] of item.headers) {
      headers.append(k, v);
    }
    offers.push(...item.offers);
  }
  const body = {
    type: 'https://heatshot.ai/errors/payment-required',
    title: 'Payment Required',
    status: 402,
    error: {
      code: error?.code ?? 'payment_required',
      message: error?.message ?? 'Payment is required to execute this request.',
      retryable: error?.retryable ?? true,
    },
    offers,
  };
  return new Response(JSON.stringify(body), { status: 402, headers });
}

/**
 * Registry of pluggable HTTP 402 payment adapters.
 * Register Stripe MPP (`scheme: "Payment"`) as the primary rail; a future Tier-3 standalone
 * x402 adapter (`scheme: "x402"`) plugs into the same registry without changing callers.
 */
export class PaymentRegistry {
  private readonly adapters: PaymentAdapter[] = [];

  register(adapter: PaymentAdapter): this {
    if (this.adapters.some((a) => a.scheme.toLowerCase() === adapter.scheme.toLowerCase())) {
      throw new Error(`Payment adapter already registered for scheme "${adapter.scheme}"`);
    }
    this.adapters.push(adapter);
    return this;
  }

  get(scheme: string): PaymentAdapter | undefined {
    const key = scheme.toLowerCase();
    return this.adapters.find((a) => a.scheme.toLowerCase() === key);
  }

  list(): readonly PaymentAdapter[] {
    return this.adapters;
  }

  enabledAdapters(): PaymentAdapter[] {
    return this.adapters.filter((a) => a.isEnabled());
  }

  /**
   * Execute an HTTP 402 payment-gated request across all registered, enabled adapters.
   *
   * Ordering:
   * 1. Fail closed (403 `mpp_disabled`) if zero adapters are enabled or credential targets a disabled adapter.
   * 2. If `Accept: text/html` (human browser without payment credential), delegate to the first
   *    enabled adapter's `htmlFallback` (enforcing S-047 ChatGPT `/plans` suppression).
   * 3. If a credential is present for a registered adapter:
   *    - Verify credential -> settle (with replay/idempotency protection).
   *    - On failure -> 402 with fresh challenges (never 500 on malformed/tampered credentials).
   *    - On idempotent replay -> return 200 + `Payment-Receipt` WITHOUT calling `execute()`.
   *    - On fresh settlement -> call `execute()` ONCE; attach `Payment-Receipt` headers ONLY when
   *      the inner response succeeds (`inner.ok`, 2xx) — NEVER attach `Payment-Receipt` to a 401/403/5xx!
   * 4. If no credential is present -> emit 402 with fresh challenges from all enabled adapters.
   */
  async handlePaymentGate(
    request: Request,
    target: PaymentRequestTarget,
    execute: (settlement: Extract<PaymentSettleResult, { ok: true }>) => Promise<Response>,
    options: {
      nowMs?: number;
      clientName?: string;
      onExecutionFailure?: (ctx: PaymentExecutionFailureContext) => Promise<void> | void;
    } = {},
  ): Promise<PaymentGateOutcome> {
    const enabled = this.enabledAdapters();

    // Check if request supplied a credential for a disabled adapter first -> fail closed (403).
    const credentialOwner = this.adapters.find((a) => a.hasCredential(request));
    if (credentialOwner && !credentialOwner.isEnabled()) {
      return {
        executed: false,
        response: new Response(
          JSON.stringify({
            error: {
              code: 'mpp_disabled',
              message: `Payment scheme "${credentialOwner.scheme}" is disabled on this server.`,
              retryable: false,
            },
          }),
          {
            status: 403,
            headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
          },
        ),
      };
    }

    if (enabled.length === 0) {
      return {
        executed: false,
        response: new Response(
          JSON.stringify({
            error: {
              code: 'mpp_disabled',
              message: 'Machine payments are disabled on this server.',
              retryable: false,
            },
          }),
          {
            status: 403,
            headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
          },
        ),
      };
    }

    // Automatic human browser fallback when no payment credential is attached.
    if (!credentialOwner && wantsHtmlFallback(request.headers.get('accept'))) {
      for (const adapter of enabled) {
        const fallback = adapter.htmlFallback({
          request,
          target,
          clientName: options.clientName,
        });
        if (fallback) {
          return { executed: false, response: fallback };
        }
      }
    }

    const issueAll = (): IssuedChallenge[] => {
      const issued: IssuedChallenge[] = [];
      for (const adapter of enabled) {
        issued.push(adapter.issueChallenge({ request, target, nowMs: options.nowMs }));
      }
      return issued;
    };

    if (!credentialOwner) {
      return {
        executed: false,
        response: buildChallengeResponse(issueAll()),
      };
    }

    const verified = await credentialOwner.verifyCredential({
      request,
      target,
      nowMs: options.nowMs,
    });
    if (!verified.ok) {
      const status = verified.status ?? 402;
      if (status === 402) {
        return {
          executed: false,
          response: buildChallengeResponse(issueAll(), {
            code: verified.code,
            message: verified.message,
            retryable: verified.retryable ?? true,
          }),
        };
      }
      return {
        executed: false,
        response: new Response(
          JSON.stringify({
            error: {
              code: verified.code,
              message: verified.message,
              retryable: verified.retryable ?? false,
            },
          }),
          {
            status,
            headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
          },
        ),
      };
    }

    const settled = await credentialOwner.settle({
      request,
      target,
      credential: verified.credential,
      nowMs: options.nowMs,
    });
    if (!settled.ok) {
      const status = settled.status ?? 402;
      if (status === 402) {
        return {
          executed: false,
          response: buildChallengeResponse(issueAll(), {
            code: settled.code,
            message: settled.message,
            retryable: settled.retryable ?? false,
          }),
        };
      }
      return {
        executed: false,
        response: new Response(
          JSON.stringify({
            error: {
              code: settled.code,
              message: settled.message,
              retryable: settled.retryable ?? false,
            },
          }),
          {
            status,
            headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
          },
        ),
      };
    }

    if (settled.idempotentReplay) {
      const headers = new Headers({
        'content-type': 'application/json',
        'cache-control': 'no-store',
        'x-heatshot-mpp-idempotent': 'true',
      });
      for (const [k, v] of settled.receiptHeaders) headers.append(k, v);
      return {
        executed: false,
        settlement: settled,
        response: new Response(
          JSON.stringify({
            idempotent: true,
            challenge_id: settled.challengeId,
            payment_ref: settled.paymentRef,
            receipt: settled.receipt,
            result: settled.cachedResult ?? null,
          }),
          { status: 200, headers },
        ),
      };
    }

    const inner = await execute(settled);
    const outHeaders = new Headers(inner.headers);
    const contentType = (inner.headers.get('content-type') ?? '').toLowerCase();
    let outBody: BodyInit | null = inner.body;
    let succeeded = inner.ok;

    // Inspect JSON / SSE MCP responses so HTTP 200 JSON-RPC `error` or `result.isError === true`
    // NEVER receives a misleading `Payment-Receipt` header.
    if (inner.ok && (contentType.includes('application/json') || contentType.includes('text/event-stream'))) {
      const text = await inner.text();
      outBody = text;
      succeeded = inspectJsonRpcPayload(contentType, text);
    }

    if (succeeded) {
      for (const [k, v] of settled.receiptHeaders) {
        outHeaders.append(k, v);
      }
    } else {
      const failCtx: PaymentExecutionFailureContext = {
        request,
        target,
        settlement: settled,
        status: inner.status,
      };
      try {
        await credentialOwner.onExecutionFailure?.(failCtx);
      } catch {
        // Never turn a reconciliation/refund hook failure into an unhandled 500.
      }
      try {
        await options.onExecutionFailure?.(failCtx);
      } catch {
        // Never turn a reconciliation/refund hook failure into an unhandled 500.
      }
    }
    return {
      executed: true,
      settlement: settled,
      response: new Response(outBody, {
        status: inner.status,
        statusText: inner.statusText,
        headers: outHeaders,
      }),
    };
  }
}
