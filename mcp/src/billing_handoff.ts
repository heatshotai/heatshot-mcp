/**
 * Optional programmatic billing-handoff helper for MCP hosts and SDK callers (E-033 S-230).
 *
 * Calls the light-entry REST endpoints through `ApiClient` so the caller's `Authorization` and
 * `x-heatshot-client` headers flow unchanged (preserving S-047 ChatGPT checkout suppression end-to-end).
 * Kept outside `listing.json` so the 18-tool MCP catalog stays lean and honors honest-usage-maximization lint.
 */

import type { ApiClient } from './api.js';
import { UserError } from './runtime.js';

export type CheckoutLinkKind = 'subscription' | 'pack' | 'portal';

export type CheckoutLinkRequest =
  | { kind: 'subscription'; plan: 'pro' | 'scale'; success_url?: string; cancel_url?: string }
  | { kind: 'pack'; pack_id: 'starter' | 'builder'; success_url?: string; cancel_url?: string }
  | { kind: 'portal'; return_url?: string };

export type CheckoutLinkCreated = {
  suppressed?: false;
  session_id: string;
  kind: CheckoutLinkKind;
  target: string;
  checkout_url?: string;
  portal_url?: string;
  expires_at: string;
  poll: string;
  next_step?: string;
};

export type CheckoutLinkSuppressed = {
  suppressed: true;
  policy: 'chatgpt_no_direct_checkout';
  plans_url: string;
  account_url: string;
  message: string;
};

export type CheckoutLinkResponse = CheckoutLinkCreated | CheckoutLinkSuppressed;

export type CheckoutStatusResponse = {
  session_id: string;
  kind: CheckoutLinkKind;
  target: string;
  status: 'pending' | 'completed' | 'expired';
  credits_added: number;
  credits_remaining: number;
  expires_at: string;
  completed_at: string | null;
  timedOut?: boolean;
};

export type BillingHandoff402Extras = {
  code: string;
  credits?: Record<string, unknown>;
  upgrade_url?: string;
  plans_url?: string;
  account_url?: string;
  setup_url?: string;
  fix?: string;
  retryable?: boolean;
  next_step?: string;
  session_id?: string;
};

export type PollCheckoutStatusOptions = {
  intervalMs?: number;
  maxAttempts?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
};

/** Type guard for a 402 `UserError` raised by `ApiClient` with structured handoff metadata. */
export function isBillingHandoff402(
  error: unknown,
): error is UserError & { status: 402; code?: string; extras: BillingHandoff402Extras } {
  return (
    error instanceof UserError &&
    (error as UserError & { status?: number }).status === 402 &&
    typeof error.extras === 'object' &&
    error.extras !== null &&
    typeof error.extras.code === 'string'
  );
}

/** Request a caller-scoped Checkout or Billing Portal link (or S-047 suppressed `/plans` info for ChatGPT). */
export async function requestCheckoutLink(
  api: ApiClient,
  req: CheckoutLinkRequest,
): Promise<CheckoutLinkResponse> {
  return (await api.request('POST', '/v1/billing/checkout-link', req)) as CheckoutLinkResponse;
}

/** Read the current webhook-verified completion state of a caller-owned checkout handoff session. */
export async function getCheckoutStatus(
  api: ApiClient,
  sessionId: string,
): Promise<CheckoutStatusResponse> {
  const id = sessionId.trim();
  if (!id) throw new UserError('bad_request: session_id is required');
  return (await api.request(
    'GET',
    `/v1/billing/checkout-status/${encodeURIComponent(id)}`,
  )) as CheckoutStatusResponse;
}

function abortError(signal: AbortSignal): Error {
  const reason = signal.reason;
  if (reason instanceof Error) return reason;
  const err = new Error(typeof reason === 'string' && reason ? reason : 'polling aborted');
  err.name = 'AbortError';
  return err;
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Poll `GET /v1/billing/checkout-status/{session_id}` until the session reaches a terminal state
 * (`completed` or `expired`), `maxAttempts` is reached, `timeoutMs` elapses, or `signal` aborts.
 *
 * - A pre-aborted `AbortSignal` throws `AbortError` immediately with zero HTTP requests.
 * - Sleep duration is clamped to remaining deadline time and re-checked before every `GET`, so no
 *   request is ever issued past `timeoutMs`; on timeout, returns `{ ...latest, timedOut: true }`.
 */
export async function pollCheckoutStatus(
  api: ApiClient,
  sessionId: string,
  options: PollCheckoutStatusOptions = {},
): Promise<CheckoutStatusResponse> {
  if (options.signal?.aborted) {
    throw abortError(options.signal);
  }
  const intervalMs = Math.max(10, options.intervalMs ?? 3000);
  const maxAttempts = Math.max(1, options.maxAttempts ?? 40);
  const timeoutMs = options.timeoutMs !== undefined ? Math.max(1, options.timeoutMs) : undefined;
  const now = options.now ?? Date.now;
  const deadline = timeoutMs !== undefined ? now() + timeoutMs : undefined;
  const sleep = options.sleep
    ? (ms: number) => options.sleep!(ms)
    : (ms: number) => defaultSleep(ms, options.signal);

  let latest: CheckoutStatusResponse | undefined;
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    if (options.signal?.aborted) {
      throw abortError(options.signal);
    }
    latest = await getCheckoutStatus(api, sessionId);
    if (latest.status === 'completed' || latest.status === 'expired') {
      return latest;
    }
    if (attempt + 1 >= maxAttempts) break;
    if (options.signal?.aborted) {
      throw abortError(options.signal);
    }
    if (deadline !== undefined) {
      const remaining = deadline - now();
      if (remaining <= 0) {
        return { ...latest, timedOut: true };
      }
      await sleep(Math.min(intervalMs, remaining));
      if (options.signal?.aborted) {
        throw abortError(options.signal);
      }
      if (now() >= deadline) {
        return { ...latest, timedOut: true };
      }
    } else {
      await sleep(intervalMs);
      if (options.signal?.aborted) {
        throw abortError(options.signal);
      }
    }
  }
  return latest!;
}
