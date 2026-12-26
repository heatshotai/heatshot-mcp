/**
 * Stripe Machine Payments Protocol (`MPP` / `monetize-mcp`) HTTP 402 middleware (E-033 S-231).
 *
 * Implements the `mppx@0.23.5` (`Payment` HTTP auth scheme) Challenge -> Credential -> Receipt flow
 * with ZERO deprecated `@stripe/*` agent packages (`@stripe/agent-toolkit`, `@stripe/mcp`,
 * `@stripe/ai-sdk`, `@stripe/token-meter` are strictly prohibited):
 *
 * - Feature gate: `HEATSHOT_MPP_ENABLED` (strictly OFF by default — fail closed).
 * - Pinned Stripe API preview header: `Stripe-Version: 2026-07-29.preview`.
 * - Dual rails on ONE HTTP 402 challenge (`WWW-Authenticate: Payment ...`):
 *     1. `spt` (`method="stripe"`, Shared Payment Tokens / Link Agent Wallet): minimum $0.50 USD (`>= 50` cents).
 *     2. `tempo_usdc` (`method="tempo"`, gasless Tempo USDC.e, `hostedFeePayer: true`): minimum $0.01 USD (`>= 1` cent).
 *     3. `solana_usdc` (`method="solana"`, gasless Solana USDC, `hostedFeePayer: true`): minimum $0.01 USD (`>= 1` cent).
 * - Prod-safe rail configuration: omits any unconfigured rail (never falls back to burn or mainnet placeholder
 *   addresses). Test-only `sandboxDefaults: true` enables testnet/devnet defaults explicitly.
 * - Automatic human browser fallback (`Accept: text/html`) redirecting to pack-aware Heatshot account/Checkout
 *   (`/account?source=mpp&pack=...` or explicit `checkoutFallbackUrl`), while enforcing S-047 ChatGPT
 *   suppression (`x-heatshot-client` first, then `User-Agent` -> `{siteBase}/plans`, `Vary: Accept, User-Agent, X-Heatshot-Client`).
 * - T3 cryptographic & replay security controls:
 *     - Challenge-binding HMAC-SHA256 (`HEATSHOT_MPP_HMAC_SECRET` primary + `HEATSHOT_MPP_HMAC_SECRET_PREV`
 *       rotation grace key), constant-time `timingSafeEqual`, strict expiry (`expires` top-level HMAC-bound),
 *       `_mpp_nonce` in `opaque` (preserving `mppx` `Challenge.isSamePayment` across retries), and canonical
 *       `request_hash` binding (`method + tool_or_route + body`).
 *     - Atomic rail-aware replay protection & idempotency keyed on BOTH `challenge_id` AND `payment_ref`
 *       (`InMemoryMppSettlementStore` for unit tests; `HttpMppSettlementStore` backed by Postgres
 *       `credits.mpp_settlements` via `POST /v1/internal/mpp/settle` for multi-instance production/router setups).
 *     - Fail-closed Stripe object isolation (`metadata.heatshot === "1"`, `metadata.heatshot_rail === "mpp"`,
 *       `metadata.heatshot_challenge_id === challengeId`, `metadata.heatshot_mpp_rail === rail`, and
 *       `metadata.heatshot_tx_hash === txHash` for stablecoins).
 *     - Strict HI-148 secret hygiene: redacts single- and double-underscore `sk_`/`rk_`/`pk_`/`whsec_`/`spt_`/`hsk_`,
 *       `Bearer ...`, and `Payment ...` tokens from public error messages.
 */

import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { namesChatGpt } from '../client.js';
import {
  type HtmlFallbackContext,
  type IssuedChallenge,
  type PaymentAdapter,
  type PaymentChallengeContext,
  type PaymentExecutionFailureContext,
  type PaymentRequestTarget,
  type PaymentSettleContext,
  type PaymentSettleResult,
  type PaymentVerifyContext,
  type PaymentVerifyResult,
  type VerifiedPaymentCredential,
} from './adapter.js';

export const STRIPE_MPP_API_VERSION = '2026-07-29.preview' as const;
export const MPP_ENABLED_ENV = 'HEATSHOT_MPP_ENABLED' as const;
export const MPP_HMAC_SECRET_ENV = 'HEATSHOT_MPP_HMAC_SECRET' as const;
export const MPP_HMAC_SECRET_PREV_ENV = 'HEATSHOT_MPP_HMAC_SECRET_PREV' as const;
export const MIN_HMAC_SECRET_LENGTH = 32;

export const SPT_MIN_CENTS = 50; // $0.50 USD minimum for Stripe SPT card charges
export const STABLECOIN_MIN_CENTS = 1; // $0.01 USD minimum for gasless Tempo / Solana USDC
export const STABLECOIN_ATOMIC_PER_CENT = 10_000; // 6-decimal USDC: $0.01 = 10,000 atomic units

export const DEFAULT_CHALLENGE_TTL_SECONDS = 300;
export const MAX_CHALLENGE_TTL_SECONDS = 900;

export const HEATSHOT_STATEMENT_DESCRIPTOR_SUFFIX = 'HEATSHOT.AI' as const;
export const DEFAULT_SITE_BASE = 'https://heatshot.ai' as const;

// Testnet/devnet-only sandbox defaults (used ONLY when explicit `sandboxDefaults: true` is passed by tests/dry-runs).
export const SANDBOX_TEMPO_CHAIN_ID = 42431; // Tempo Moderato testnet
export const SANDBOX_TEMPO_CURRENCY = '0x20c0000000000000000000000000000000000000' as const; // Moderato pathUSD (faucet token)
export const SANDBOX_TEMPO_RECIPIENT = '0x1111111111111111111111111111111111111111' as const; // Testnet-only placeholder
export const SANDBOX_SOLANA_DEVNET_USDC_MINT = '4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU' as const; // Solana Devnet USDC
export const SANDBOX_SOLANA_DEVNET_RECIPIENT = 'HeatshotDevnetSandbox11111111111111111111111' as const;
export const SANDBOX_STRIPE_NETWORK_ID = 'profile_heatshot_sandbox_pending_s030' as const;

export const MPP_INTERNAL_SETTLE_PATH = '/v1/internal/mpp/settle' as const;

export type MppRail = 'spt' | 'tempo_usdc' | 'solana_usdc';
export type MppWireMethod = 'stripe' | 'tempo' | 'solana';
export type MppReplayMode = 'reject' | 'idempotent';

/**
 * Opaque claims embedded in `challenge.opaque` (base64url canonical JSON).
 * Uses mppx's reserved `_mpp_nonce` key for per-issuance randomness and keeps `expires`
 * at top-level `challenge.expires` (HMAC-bound in `challenge.id`) so `mppx`'s
 * `Challenge.isSamePayment(approved, next)` returns `true` across retries.
 */
export interface MppOpaqueClaims {
  v: 1;
  _mpp_nonce: string;
  rail: MppRail;
  amount_cents: number;
  currency: string;
  tool_or_route: string;
  request_hash: string;
}

export interface MppWireChallenge {
  id: string;
  realm: string;
  method: MppWireMethod;
  intent: 'charge';
  request: Record<string, unknown>;
  digest: string;
  expires: string;
  opaque: string;
  description?: string;
}

export interface MppWireCredential {
  challenge: {
    id: string;
    realm: string;
    method: string;
    intent: string;
    request: string;
    digest?: string;
    expires?: string;
    opaque?: string;
    description?: string;
  };
  payload: Record<string, unknown>;
  source?: string;
}

export interface MppReceipt {
  status: 'success';
  method: MppWireMethod;
  rail: MppRail;
  reference: string;
  challengeId: string;
  amountCents: number;
  currency: string;
  timestamp: string;
  hostedFeePayer?: boolean;
}

export interface StripePaymentIntentRecord {
  id: string;
  status: string;
  amount: number;
  amount_received?: number;
  currency: string;
  metadata?: Record<string, string>;
}

export interface StripeMppBackend {
  /** Create and confirm a Heatshot-tagged Stripe PaymentIntent from a Shared Payment Token (SPT). */
  chargeSpt(input: {
    sptToken: string;
    amountCents: number;
    currency: string;
    challengeId: string;
    toolOrRoute: string;
    requestHash: string;
    accountId?: string;
  }): Promise<StripePaymentIntentRecord>;
  /** Fetch an existing Stripe PaymentIntent to verify settlement (strictly Heatshot-tagged). */
  retrievePaymentIntent(paymentIntentId: string): Promise<StripePaymentIntentRecord>;
  /**
   * Optional fee-payer broadcaster for pull-mode `{ type: "transaction", signature }` stablecoin credentials.
   * Submits the signed transaction on-chain and returns the REAL broadcast transaction hash (never a local hash!).
   * When omitted, pull-mode `{ type: "transaction" }` credentials fail closed (`402 pull_mode_broadcast_unconfigured`).
   */
  broadcastTransaction?(input: {
    rail: 'tempo_usdc' | 'solana_usdc';
    signedTransaction: string;
    challengeId: string;
    amountCents: number;
    currency: string;
    toolOrRoute: string;
    requestHash: string;
  }): Promise<{ txHash: string }>;
  /**
   * Verify/record a gasless stablecoin (Tempo USDC.e / Solana USDC) settlement backed by Stripe fiat settlement.
   * Returns the verified Stripe PaymentIntent record tagged with `metadata.heatshot = "1"`,
   * `metadata.heatshot_rail = "mpp"`, `metadata.heatshot_mpp_rail = rail`,
   * `metadata.heatshot_challenge_id = challengeId`, and `metadata.heatshot_tx_hash = txHash`.
   */
  verifyStablecoinSettlement(input: {
    rail: 'tempo_usdc' | 'solana_usdc';
    txHash: string;
    paymentIntentId?: string;
    amountCents: number;
    currency: string;
    challengeId: string;
    toolOrRoute: string;
    requestHash: string;
  }): Promise<StripePaymentIntentRecord>;
}

export interface MppSettlementRecord {
  challengeId: string;
  paymentRef: string;
  rail: MppRail;
  amountCents: number;
  currency: string;
  toolOrRoute: string;
  requestHash: string;
  accountId?: string;
  status: 'settled';
  receipt: MppReceipt;
  settledAt: string;
  cachedResult?: unknown;
  internalExecHeaders?: Record<string, string>;
}

export interface MppSettlementStore {
  /**
   * Atomically claim `(challengeId, paymentRefs)` before calling Stripe or executing the billable action.
   */
  claim(
    challengeId: string,
    paymentRefs: string | string[] | undefined,
  ): Promise<
    | { status: 'claimed' }
    | { status: 'settled'; record: MppSettlementRecord }
    | { status: 'payment_ref_replayed'; existingChallengeId: string }
    | { status: 'in_flight' }
  >;
  /** Record final settlement atomically, indexing BOTH `challengeId` and `paymentRef`. */
  commit(
    record: MppSettlementRecord,
    options?: { replayMode?: MppReplayMode },
  ): Promise<
    | { ok: true; idempotentReplay?: boolean; record?: MppSettlementRecord; internalExecHeaders?: Record<string, string> }
    | { ok: false; code: 'challenge_replayed' | 'payment_ref_replayed' | 'settlement_store_error'; message?: string }
  >;
  /** Release an in-flight claim when Stripe definitively did not settle. */
  release(challengeId: string, paymentRefs?: string | string[]): Promise<void>;
  /** Read a settled record by challengeId. */
  getByChallengeId(challengeId: string): Promise<MppSettlementRecord | undefined>;
  /** Read a settled record by paymentRef. */
  getByPaymentRef(paymentRef: string): Promise<MppSettlementRecord | undefined>;
}

export interface MppMiddlewareOptions {
  /** Environment object (defaults to `process.env`; tests inject isolated env maps). */
  env?: NodeJS.ProcessEnv;
  /** Explicit override for feature gate (when omitted, reads `env.HEATSHOT_MPP_ENABLED === "1" || "true"`). */
  enabled?: boolean;
  /** Primary HMAC signing & verification secret (>= 32 chars; defaults to `env.HEATSHOT_MPP_HMAC_SECRET`). */
  hmacSecret?: string;
  /** Optional previous HMAC secret for verification-only grace window during rotation (`env.HEATSHOT_MPP_HMAC_SECRET_PREV`). */
  hmacSecretPrev?: string;
  /** Server realm for `WWW-Authenticate` challenges (e.g. `"api.heatshot.ai"` or `"127.0.0.1"`). */
  realm?: string;
  /** Site origin for human fallback and ChatGPT `/plans` suppression (default `"https://heatshot.ai"`). */
  siteBase?: string;
  /**
   * Explicit human Checkout/top-up fallback URL for `Accept: text/html`.
   * When unset, defaults to `{siteBase}/account?source=mpp&pack={packId}&route={route}`
   * (avoiding bare `/upgrade` which defaults to a Pro subscription).
   */
  checkoutFallbackUrl?: string;
  /** Backward-compatible alias for `checkoutFallbackUrl`. */
  checkoutUrl?: string;
  /** Default credit pack slug for pack-aware human fallback (default `"starter"`). */
  defaultPackId?: string;
  /** Challenge TTL in seconds (default 300, max 900). */
  challengeTtlSeconds?: number;
  /** Enabled MPP rails (default `['spt', 'tempo_usdc', 'solana_usdc']`; unconfigured rails are omitted unless `sandboxDefaults: true`). */
  rails?: MppRail[];
  /** Stripe Business Network Profile ID (`profile_...`) for `method="stripe"` challenges (`env.HEATSHOT_STRIPE_PROFILE_ID`). */
  stripeNetworkId?: string;
  /** Tempo USDC.e ERC-20 token contract address (0x40 hex; `env.HEATSHOT_MPP_TEMPO_CURRENCY`). */
  tempoCurrencyAddress?: string;
  /** Tempo Stripe deposit recipient address (0x40 hex; `env.HEATSHOT_MPP_TEMPO_RECIPIENT`). */
  tempoRecipientAddress?: string;
  /** Tempo EVM chain ID (`env.HEATSHOT_MPP_TEMPO_CHAIN_ID`). */
  tempoChainId?: number;
  /** Solana USDC mint address (`env.HEATSHOT_MPP_SOLANA_MINT`). */
  solanaUsdcMint?: string;
  /** Solana network label (`"solana"` or `"solana-devnet"`; auto-selects `"solana-devnet"` for devnet mint / `sandboxDefaults`). */
  solanaNetwork?: string;
  /** Solana Stripe deposit recipient address (`env.HEATSHOT_MPP_SOLANA_RECIPIENT`). */
  solanaRecipientAddress?: string;
  /**
   * Test/dry-run ONLY: allow testnet/devnet placeholder recipients & profile IDs when env/options omit them.
   * Strictly `false` by default so production never emits burn or mainnet placeholder addresses.
   */
  sandboxDefaults?: boolean;
  /** Replay handling mode for exact same `(challenge_id, payment_ref, request_hash)` (default `'reject'`). */
  replayMode?: MppReplayMode;
  /** Stripe backend (defaults to REST client pinned to `Stripe-Version: 2026-07-29.preview`). */
  stripeBackend?: StripeMppBackend;
  /** Settlement / replay store (defaults to `InMemoryMppSettlementStore`). */
  store?: MppSettlementStore;
  /** Optional reconciliation / refund hook invoked when inner execution fails after payment settlement. */
  refundPayment?: (ctx: PaymentExecutionFailureContext) => Promise<void> | void;
  /** Alias for `refundPayment`. */
  onExecutionFailure?: (ctx: PaymentExecutionFailureContext) => Promise<void> | void;
}

const HEX_ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;
const EVM_TX_HASH_RE = /^0x[0-9a-fA-F]{64}$/;
const BASE58_ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const SOLANA_SIG_RE = /^[1-9A-HJ-NP-Za-km-z]{64,88}$/;
const BASE58_MAP: ReadonlyMap<string, bigint> = new Map(
  Array.from(BASE58_ALPHABET, (ch, idx) => [ch, BigInt(idx)]),
);
const BASE64URL_RE = /^[A-Za-z0-9_-]+$/;

/**
 * Validate a Solana transaction signature: Base58-encoded 64-byte non-zero Ed25519 signature
 * (https://solana.com/docs/rpc/http/gettransaction).
 */
export function isValidSolanaSignature(value: string): boolean {
  if (!SOLANA_SIG_RE.test(value)) return false;
  let leadingOnes = 0;
  while (leadingOnes < value.length && value[leadingOnes] === '1') {
    leadingOnes++;
  }
  if (leadingOnes >= 64) return false;
  let num = 0n;
  for (let i = leadingOnes; i < value.length; i++) {
    const digit = BASE58_MAP.get(value[i]);
    if (digit === undefined) return false;
    num = num * 58n + digit;
  }
  let nonZeroBytes = 0;
  let tmp = num;
  while (tmp > 0n) {
    tmp >>= 8n;
    nonZeroBytes++;
  }
  return leadingOnes + nonZeroBytes === 64;
}

/** Validate a stablecoin transaction reference for the given rail (`tempo_usdc` 64-hex EVM hash or `solana_usdc` 64-byte Base58 sig). */
export function isValidStablecoinTxHash(rail: 'tempo_usdc' | 'solana_usdc', txHash: string): boolean {
  if (rail === 'tempo_usdc') return EVM_TX_HASH_RE.test(txHash);
  return isValidSolanaSignature(txHash);
}
const OPENAI_MCP_ANY_RE = /^openai-mcp(?:\/[0-9A-Za-z.+_-]+)?(?:\s*\(([^()]*)\))?$/i;

/**
 * HI-148 secret sanitizer: redacts BOTH single-underscore (`spt_...`, `whsec_...`, `hsk_...`,
 * `sk_...`, `rk_...`, `pk_...`) and double-underscore (`sk_test_...`, `sk_live_...`, etc.) keys,
 * plus `Bearer <token>` and `Payment <credential>` values (including base64 `+`, `/`, `=`).
 */
const SECRET_LEAK_RE =
  /(?:sk|rk|pk|whsec|spt|hsk)_(?:(?:live|test)_)?[A-Za-z0-9]+|Bearer\s+[A-Za-z0-9._+/=-]+|Payment\s+[A-Za-z0-9._+/=-]+/gi;

/** Redact any accidental Stripe key, SPT token, API key, Bearer, or Payment credential from error text (HI-148). */
export function sanitizePublicMessage(message: string): string {
  return message.replace(SECRET_LEAK_RE, '[redacted]');
}

export function base64UrlEncode(input: string | Buffer): string {
  const buf = typeof input === 'string' ? Buffer.from(input, 'utf8') : input;
  return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

export function base64UrlDecode(encoded: string): string {
  if (!BASE64URL_RE.test(encoded)) {
    throw new Error('Invalid base64url encoding');
  }
  const padLen = (4 - (encoded.length % 4)) % 4;
  const padded = encoded.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat(padLen);
  return Buffer.from(padded, 'base64').toString('utf8');
}

/** Deterministic sorted-key compact JSON matching Python `json.dumps(obj, sort_keys=True, separators=(",", ":"))`. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(',')}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`;
}

/** Constant-time string comparison via `node:crypto.timingSafeEqual`. */
export function constantTimeEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) {
    timingSafeEqual(bufA, bufA);
    return false;
  }
  return timingSafeEqual(bufA, bufB);
}

/** Canonical SHA-256 request binding hash matching `service/accounts/mpp_fulfillment.py:compute_request_hash`. */
export function computeRequestHash(method: string, toolOrRoute: string, bodyText: string): string {
  const canonical = `${method.trim().toUpperCase()}\n${toolOrRoute.trim()}\n${bodyText}`;
  return createHash('sha256').update(canonical, 'utf8').digest('hex');
}

/** RFC 9530 `sha-256=:<base64>:` content digest header/parameter value. */
export function computeRfc9530Digest(bodyText: string): string {
  const b64 = createHash('sha256').update(bodyText, 'utf8').digest('base64');
  return `sha-256=:${b64}:`;
}

export function railToWireMethod(rail: MppRail): MppWireMethod {
  if (rail === 'spt') return 'stripe';
  if (rail === 'tempo_usdc') return 'tempo';
  return 'solana';
}

export function wireMethodToRail(method: string): MppRail | null {
  if (method === 'stripe') return 'spt';
  if (method === 'tempo') return 'tempo_usdc';
  if (method === 'solana') return 'solana_usdc';
  return null;
}

export function minCentsForRail(rail: MppRail): number {
  return rail === 'spt' ? SPT_MIN_CENTS : STABLECOIN_MIN_CENTS;
}

/**
 * Frozen S-047 ChatGPT detection precedence for HTTP fallback requests:
 * Checks explicit `clientName` / `x-heatshot-client` FIRST when set (so proxied requests with
 * `x-heatshot-client: openai-mcp/1.0.0` + `User-Agent: node` NEVER bypass ChatGPT suppression!),
 * allowing non-ChatGPT OpenAI surfaces (`Codex`, `Responses API`, `Agent Builder`) through,
 * and falls back to `User-Agent` when no explicit client header names an OpenAI surface.
 */
export function isChatGptHtmlRequest(
  clientHeader: string | undefined,
  userAgent: string | undefined,
): boolean {
  const client = clientHeader?.trim() || '';
  const ua = userAgent?.trim() || '';
  if (client) {
    if (namesChatGpt(client)) return true;
    // Explicit non-ChatGPT OpenAI client label (e.g. "openai-mcp/1.0.0 (Codex)") is not ChatGPT.
    if (OPENAI_MCP_ANY_RE.test(client)) return false;
  }
  if (ua && namesChatGpt(ua)) return true;
  return false;
}

/**
 * Canonicalize a stablecoin transaction reference: lowercases EVM `0x`-prefixed 64-hex hashes
 * (`tempo_usdc`) so mixed-case hex variants cannot bypass replay detection or idempotency keys
 * (E-047 S-317, sub-2 F-bf3e8f5131). Preserves case-sensitive Base58 Solana signatures verbatim.
 */
export function canonicalizeStablecoinTxRef(
  txHash: string,
  rail?: 'tempo_usdc' | 'solana_usdc',
): string {
  const trimmed = txHash.trim();
  if (!trimmed) return trimmed;
  if (rail === 'solana_usdc') return trimmed;
  if (EVM_TX_HASH_RE.test(trimmed)) {
    return trimmed.toLowerCase();
  }
  return trimmed;
}

/**
 * Extract a push-mode stablecoin transaction hash from a credential payload.
 * Supports real `mppx@0.23.5` push-mode `{ type: "hash", hash: "0x..." }` as well as explicit
 * `tx_hash` / `txHash` / `hash` / `signature` (when `type !== "transaction"`).
 * NEVER fabricates a SHA-256 hash from an unsubmitted pull-mode `{ type: "transaction", signature }` payload!
 */
export function extractStablecoinTxRef(
  payload: Record<string, unknown>,
  rail?: 'tempo_usdc' | 'solana_usdc',
): string | undefined {
  if (payload.type === 'transaction') {
    return undefined;
  }
  if (payload.type === 'hash' && typeof payload.hash === 'string' && payload.hash.trim()) {
    return canonicalizeStablecoinTxRef(payload.hash, rail);
  }
  for (const key of ['tx_hash', 'txHash', 'hash', 'signature'] as const) {
    const val = payload[key];
    if (typeof val === 'string' && val.trim()) {
      return canonicalizeStablecoinTxRef(val, rail);
    }
  }
  return undefined;
}

/** Extract the signed raw transaction blob from a pull-mode `{ type: "transaction", signature }` payload. */
export function extractPullModeSignedTx(payload: Record<string, unknown>): string | undefined {
  if (payload.type === 'transaction' && typeof payload.signature === 'string' && payload.signature.trim()) {
    return payload.signature.trim();
  }
  return undefined;
}

/** Compute the canonical HMAC-SHA256 challenge ID binding all security-sensitive challenge fields. */
export function computeChallengeId(
  secret: string,
  parts: {
    realm: string;
    method: string;
    intent: string;
    requestB64: string;
    expires: string;
    digest: string;
    opaque: string;
  },
): string {
  const binding = [
    'heatshot-mpp-v1',
    parts.realm,
    parts.method,
    parts.intent,
    parts.requestB64,
    parts.expires,
    parts.digest,
    parts.opaque,
  ].join('|');
  const mac = createHmac('sha256', secret).update(binding, 'utf8').digest();
  return `mpp_${base64UrlEncode(mac)}`;
}

/** Sign an internal MPP request (`POST /v1/internal/mpp/settle`) with `VISION_INTERNAL_SECRET`. */
export function signInternalMppRequest(
  bodyText: string,
  secret: string,
  nowMs = Date.now(),
): Record<string, string> {
  const ts = String(Math.floor(nowMs / 1000));
  const key = createHmac('sha256', secret).update('heatshot-mpp-internal-v1').digest();
  const sig = createHmac('sha256', key).update(`${ts}|${bodyText}`, 'utf8').digest('hex');
  return {
    'x-heatshot-mpp-ts': ts,
    'x-heatshot-mpp-sig': sig,
  };
}

function escapeQuotedParam(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

/** Serialize an MPP challenge to `mppx`-compliant `WWW-Authenticate: Payment ...` format. */
export function serializeChallengeHeader(challenge: MppWireChallenge, requestB64?: string): string {
  const reqEncoded = requestB64 ?? base64UrlEncode(canonicalJson(challenge.request));
  const parts = [
    `id="${escapeQuotedParam(challenge.id)}"`,
    `realm="${escapeQuotedParam(challenge.realm)}"`,
    `method="${escapeQuotedParam(challenge.method)}"`,
    `intent="${escapeQuotedParam(challenge.intent)}"`,
    `request="${escapeQuotedParam(reqEncoded)}"`,
    `digest="${escapeQuotedParam(challenge.digest)}"`,
    `expires="${escapeQuotedParam(challenge.expires)}"`,
    `opaque="${escapeQuotedParam(challenge.opaque)}"`,
  ];
  if (challenge.description) {
    parts.push(`description="${escapeQuotedParam(challenge.description)}"`);
  }
  return `Payment ${parts.join(', ')}`;
}

/** Serialize an MPP `Payment-Receipt` header value (unpadded base64url JSON matching `mppx` `Receipt.Schema`). */
export function serializeReceiptHeader(receipt: MppReceipt): string {
  return base64UrlEncode(canonicalJson(receipt));
}

/** Serialize an MPP `Authorization: Payment <b64url>` credential header (used by clients & tests). */
export function serializeCredentialHeader(credential: MppWireCredential): string {
  return `Payment ${base64UrlEncode(canonicalJson(credential))}`;
}

/** Extract the `Payment <token>` credential from `Authorization` or `Payment-Authorization`. */
export function extractPaymentCredentialToken(request: Request): string | null {
  const raw = request.headers.get('payment-authorization') ?? request.headers.get('authorization');
  if (!raw || raw.length > 64 * 1024) return null;
  const segments = raw.split(',');
  for (const seg of segments) {
    const trimmed = seg.trim();
    const match = /^Payment\s+([A-Za-z0-9_-]+)$/i.exec(trimmed);
    if (match?.[1]) return match[1];
  }
  if (/^\s*Payment\b/i.test(raw)) {
    return raw.replace(/^\s*Payment\s*/i, '');
  }
  return null;
}

export function hasPaymentSchemeHeader(request: Request): boolean {
  const raw = request.headers.get('payment-authorization') ?? request.headers.get('authorization');
  if (!raw) return false;
  return /(?:^|,)\s*Payment(?:\s|$)/i.test(raw);
}

/** Strict boolean flag parser: only `"1"` or `"true"` enables; everything else fails closed. */
export function isMppFeatureEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = (env[MPP_ENABLED_ENV] ?? '').trim().toLowerCase();
  return raw === '1' || raw === 'true';
}

/**
 * Validate a Stripe PaymentIntent against Heatshot's strict shared-account, challenge, rail,
 * tx-hash, and safe-integer amount invariants. FAILS CLOSED on every missing/mismatched metadata key.
 */
export function validateHeatshotPaymentIntent(
  pi: StripePaymentIntentRecord,
  expected: {
    amountCents: number;
    currency: string;
    challengeId?: string;
    rail?: MppRail;
    txHash?: string;
  },
): { ok: true } | { ok: false; code: string; message: string; status: number } {
  const meta = pi.metadata ?? {};
  if (meta.heatshot !== '1' || meta.heatshot_rail !== 'mpp') {
    return {
      ok: false,
      code: 'non_heatshot_stripe_object',
      message: 'Stripe payment object is not tagged for Heatshot MPP; refusing to touch non-Heatshot object.',
      status: 403,
    };
  }
  if (expected.challengeId !== undefined) {
    const piChallengeId = typeof meta.heatshot_challenge_id === 'string' ? meta.heatshot_challenge_id.trim() : '';
    if (!piChallengeId || !constantTimeEqual(piChallengeId, expected.challengeId)) {
      return {
        ok: false,
        code: 'challenge_mismatch',
        message: 'Stripe payment object is missing or mismatched on heatshot_challenge_id.',
        status: 402,
      };
    }
  }
  if (expected.rail !== undefined) {
    const piRail = typeof meta.heatshot_mpp_rail === 'string' ? meta.heatshot_mpp_rail.trim() : '';
    if (!piRail || !constantTimeEqual(piRail, expected.rail)) {
      return {
        ok: false,
        code: 'rail_mismatch',
        message: 'Stripe payment object is missing or mismatched on heatshot_mpp_rail.',
        status: 402,
      };
    }
  }
  if (expected.txHash !== undefined) {
    const rawPiTx = typeof meta.heatshot_tx_hash === 'string' ? meta.heatshot_tx_hash.trim() : '';
    const piTx = expected.rail === 'tempo_usdc' ? canonicalizeStablecoinTxRef(rawPiTx, 'tempo_usdc') : rawPiTx;
    const expTx = expected.rail === 'tempo_usdc' ? canonicalizeStablecoinTxRef(expected.txHash, 'tempo_usdc') : expected.txHash;
    if (!piTx || !constantTimeEqual(piTx, expTx)) {
      return {
        ok: false,
        code: 'tx_hash_mismatch',
        message: 'Stripe payment object is missing or mismatched on heatshot_tx_hash.',
        status: 402,
      };
    }
  }
  if (pi.status !== 'succeeded') {
    return {
      ok: false,
      code: 'payment_not_settled',
      message: `Stripe payment status is "${pi.status}", expected "succeeded".`,
      status: 402,
    };
  }
  if ((pi.currency ?? '').toLowerCase() !== expected.currency.toLowerCase()) {
    return {
      ok: false,
      code: 'currency_mismatch',
      message: 'Stripe payment currency does not match challenge currency.',
      status: 402,
    };
  }
  const received = pi.amount_received === undefined ? pi.amount : pi.amount_received;
  if (
    !Number.isSafeInteger(expected.amountCents) ||
    !Number.isSafeInteger(pi.amount) ||
    !Number.isSafeInteger(received) ||
    pi.amount !== expected.amountCents ||
    received < expected.amountCents
  ) {
    return {
      ok: false,
      code: 'amount_mismatch',
      message: 'Stripe payment amount does not match required challenge amount.',
      status: 402,
    };
  }
  return { ok: true };
}

/**
 * Direct REST Stripe MPP backend pinned to `Stripe-Version: 2026-07-29.preview`.
 * Aligned with `mppx@0.23.5`'s real Stripe wire contract:
 * - SPT (`stripe/server/Charge.js`): top-level `shared_payment_granted_token` +
 *   `automatic_payment_methods[enabled]=true` + `automatic_payment_methods[allow_redirects]=never`
 * - Stablecoins (`stripe/server/internal/record-payment.js`):
 *   `payment_method_options[crypto][mode]=transaction_verification` +
 *   `payment_method_options[crypto][transaction_verification_options][network|transaction_hash]`
 */
export class StripeRestMppBackend implements StripeMppBackend {
  private readonly secretKey: string;
  private readonly apiBase: string;
  private readonly fetcher: typeof fetch;

  constructor(options: { secretKey: string; apiBase?: string; fetcher?: typeof fetch }) {
    this.secretKey = options.secretKey;
    this.apiBase = (options.apiBase ?? 'https://api.stripe.com').replace(/\/+$/, '');
    this.fetcher = options.fetcher ?? globalThis.fetch;
  }

  private async request(
    method: 'GET' | 'POST',
    path: string,
    params?: Record<string, string>,
    idempotencyKey?: string,
  ): Promise<StripePaymentIntentRecord> {
    if (!this.secretKey) {
      throw new Error('Stripe secret key is not configured for MPP settlement');
    }
    const headers: Record<string, string> = {
      authorization: `Bearer ${this.secretKey}`,
      'stripe-version': STRIPE_MPP_API_VERSION,
      accept: 'application/json',
    };
    if (idempotencyKey) {
      headers['idempotency-key'] = idempotencyKey;
    }
    let body: string | undefined;
    if (method === 'POST' && params) {
      headers['content-type'] = 'application/x-www-form-urlencoded';
      body = new URLSearchParams(params).toString();
    }
    const res = await this.fetcher(`${this.apiBase}${path}`, { method, headers, body });
    const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (!res.ok) {
      const errObj = (data.error ?? {}) as Record<string, unknown>;
      const msg = typeof errObj.message === 'string' ? errObj.message : `Stripe API returned HTTP ${res.status}`;
      throw new Error(sanitizePublicMessage(msg));
    }
    return data as unknown as StripePaymentIntentRecord;
  }

  async chargeSpt(input: {
    sptToken: string;
    amountCents: number;
    currency: string;
    challengeId: string;
    toolOrRoute: string;
    requestHash: string;
    accountId?: string;
  }): Promise<StripePaymentIntentRecord> {
    if (input.amountCents < SPT_MIN_CENTS) {
      throw new Error(`SPT card charge amount ${input.amountCents} is below minimum ${SPT_MIN_CENTS} cents`);
    }
    const form: Record<string, string> = {
      amount: String(input.amountCents),
      currency: input.currency.toLowerCase(),
      confirm: 'true',
      'automatic_payment_methods[enabled]': 'true',
      'automatic_payment_methods[allow_redirects]': 'never',
      shared_payment_granted_token: input.sptToken,
      statement_descriptor_suffix: HEATSHOT_STATEMENT_DESCRIPTOR_SUFFIX,
      'metadata[heatshot]': '1',
      'metadata[heatshot_rail]': 'mpp',
      'metadata[heatshot_mpp_rail]': 'spt',
      'metadata[heatshot_challenge_id]': input.challengeId,
      'metadata[heatshot_tool_or_route]': input.toolOrRoute,
      'metadata[heatshot_request_hash]': input.requestHash,
      'metadata[machine_payment]': 'true',
    };
    if (input.accountId) {
      form['metadata[heatshot_account_id]'] = input.accountId;
    }
    return this.request('POST', '/v1/payment_intents', form, `heatshot-mpp-${input.challengeId}`);
  }

  async retrievePaymentIntent(paymentIntentId: string): Promise<StripePaymentIntentRecord> {
    if (!/^pi_[A-Za-z0-9_]+$/.test(paymentIntentId)) {
      throw new Error('Invalid Stripe PaymentIntent identifier format');
    }
    return this.request('GET', `/v1/payment_intents/${encodeURIComponent(paymentIntentId)}`);
  }

  async verifyStablecoinSettlement(input: {
    rail: 'tempo_usdc' | 'solana_usdc';
    txHash: string;
    paymentIntentId?: string;
    amountCents: number;
    currency: string;
    challengeId: string;
    toolOrRoute: string;
    requestHash: string;
  }): Promise<StripePaymentIntentRecord> {
    if (input.amountCents < STABLECOIN_MIN_CENTS) {
      throw new Error(`Stablecoin amount ${input.amountCents} is below minimum ${STABLECOIN_MIN_CENTS} cent`);
    }
    if (input.paymentIntentId) {
      return this.retrievePaymentIntent(input.paymentIntentId);
    }
    const stripeNetwork = input.rail === 'tempo_usdc' ? 'tempo' : 'solana';
    const canonicalTxHash = canonicalizeStablecoinTxRef(input.txHash, input.rail);
    const form: Record<string, string> = {
      amount: String(input.amountCents),
      currency: input.currency.toLowerCase(),
      confirm: 'true',
      'payment_method_types[0]': 'crypto',
      'payment_method_data[type]': 'crypto',
      'payment_method_options[crypto][mode]': 'transaction_verification',
      'payment_method_options[crypto][transaction_verification_options][network]': stripeNetwork,
      'payment_method_options[crypto][transaction_verification_options][transaction_hash]': canonicalTxHash,
      'metadata[heatshot]': '1',
      'metadata[heatshot_rail]': 'mpp',
      'metadata[heatshot_mpp_rail]': input.rail,
      'metadata[heatshot_challenge_id]': input.challengeId,
      'metadata[heatshot_tx_hash]': canonicalTxHash,
      'metadata[heatshot_tool_or_route]': input.toolOrRoute,
      'metadata[heatshot_request_hash]': input.requestHash,
      'metadata[hosted_fee_payer]': 'true',
      'metadata[machine_payment]': 'true',
    };
    return this.request('POST', '/v1/payment_intents', form, `heatshot-mpp-${canonicalTxHash}`);
  }
}

function normalizeRefList(refs: string | string[] | undefined): string[] {
  if (!refs) return [];
  const arr = Array.isArray(refs) ? refs : [refs];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const r of arr) {
    const canonical = r ? canonicalizeStablecoinTxRef(r) : '';
    if (canonical && !seen.has(canonical)) {
      seen.add(canonical);
      out.push(canonical);
    }
  }
  return out;
}

/**
 * In-memory atomic settlement & replay store keyed on BOTH `challenge_id` AND every claimed `payment_ref`.
 * Tracks every claimed ref per challenge in `inFlightRefsByChallenge` so `commit()` and `release()`
 * always clean up 100% of locks without leaks or cross-key poisoning.
 */
export class InMemoryMppSettlementStore implements MppSettlementStore {
  private readonly byChallenge = new Map<string, MppSettlementRecord>();
  private readonly byPaymentRef = new Map<string, MppSettlementRecord>();
  private readonly inFlightChallenges = new Set<string>();
  private readonly inFlightPaymentRefs = new Set<string>();
  private readonly inFlightRefsByChallenge = new Map<string, Set<string>>();

  private clearInFlight(challengeId: string, extraRefs?: string | string[]): void {
    this.inFlightChallenges.delete(challengeId);
    const tracked = this.inFlightRefsByChallenge.get(challengeId);
    if (tracked) {
      for (const ref of tracked) {
        this.inFlightPaymentRefs.delete(ref);
      }
      this.inFlightRefsByChallenge.delete(challengeId);
    }
    for (const ref of normalizeRefList(extraRefs)) {
      this.inFlightPaymentRefs.delete(ref);
    }
  }

  async claim(
    challengeId: string,
    paymentRefs: string | string[] | undefined,
  ): Promise<
    | { status: 'claimed' }
    | { status: 'settled'; record: MppSettlementRecord }
    | { status: 'payment_ref_replayed'; existingChallengeId: string }
    | { status: 'in_flight' }
  > {
    const refs = normalizeRefList(paymentRefs);
    const existingByChallenge = this.byChallenge.get(challengeId);
    if (existingByChallenge) {
      return { status: 'settled', record: existingByChallenge };
    }
    for (const ref of refs) {
      const existingByRef = this.byPaymentRef.get(ref);
      if (existingByRef) {
        return { status: 'payment_ref_replayed', existingChallengeId: existingByRef.challengeId };
      }
    }
    if (this.inFlightChallenges.has(challengeId) || refs.some((r) => this.inFlightPaymentRefs.has(r))) {
      return { status: 'in_flight' };
    }
    this.inFlightChallenges.add(challengeId);
    const tracked = new Set<string>();
    for (const ref of refs) {
      this.inFlightPaymentRefs.add(ref);
      tracked.add(ref);
    }
    this.inFlightRefsByChallenge.set(challengeId, tracked);
    return { status: 'claimed' };
  }

  async commit(
    record: MppSettlementRecord,
  ): Promise<
    | { ok: true; record?: MppSettlementRecord }
    | { ok: false; code: 'challenge_replayed' | 'payment_ref_replayed' }
  > {
    const canonicalPaymentRef = canonicalizeStablecoinTxRef(record.paymentRef);
    const normalizedRecord: MppSettlementRecord =
      canonicalPaymentRef === record.paymentRef ? record : { ...record, paymentRef: canonicalPaymentRef };
    const prevChallenge = this.byChallenge.get(normalizedRecord.challengeId);
    if (prevChallenge) {
      this.clearInFlight(normalizedRecord.challengeId, normalizedRecord.paymentRef);
      return { ok: false, code: 'challenge_replayed' };
    }
    const prevRef = this.byPaymentRef.get(normalizedRecord.paymentRef);
    if (prevRef) {
      this.clearInFlight(normalizedRecord.challengeId, normalizedRecord.paymentRef);
      return { ok: false, code: 'payment_ref_replayed' };
    }
    this.byChallenge.set(normalizedRecord.challengeId, normalizedRecord);
    this.byPaymentRef.set(normalizedRecord.paymentRef, normalizedRecord);
    this.clearInFlight(normalizedRecord.challengeId, normalizedRecord.paymentRef);
    return { ok: true, record: normalizedRecord };
  }

  async release(challengeId: string, paymentRefs?: string | string[]): Promise<void> {
    this.clearInFlight(challengeId, paymentRefs);
  }

  async getByChallengeId(challengeId: string): Promise<MppSettlementRecord | undefined> {
    return this.byChallenge.get(challengeId);
  }

  async getByPaymentRef(paymentRef: string): Promise<MppSettlementRecord | undefined> {
    return this.byPaymentRef.get(canonicalizeStablecoinTxRef(paymentRef));
  }
}

/**
 * Durable Postgres-backed MPP settlement store over Heatshot's light-entry internal route
 * (`POST /v1/internal/mpp/settle`, authenticated via `VISION_INTERNAL_SECRET` HMAC).
 * Shared across independent MCP router instances so replaying a credential on a second instance
 * hits Postgres `credits.mpp_settlements` atomically, and returns signed `x-heatshot-mpp-exec`
 * headers authorizing the paid backend API call.
 */
export class HttpMppSettlementStore implements MppSettlementStore {
  private readonly baseUrl: string;
  private readonly internalSecret: string;
  private readonly fetcher: typeof fetch;
  private readonly inFlightChallenges = new Set<string>();
  private readonly inFlightPaymentRefs = new Set<string>();
  private readonly inFlightRefsByChallenge = new Map<string, Set<string>>();

  constructor(options: { baseUrl: string; internalSecret: string; fetcher?: typeof fetch }) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, '');
    this.internalSecret = options.internalSecret;
    this.fetcher = options.fetcher ?? globalThis.fetch;
  }

  private clearInFlight(challengeId: string, extraRefs?: string | string[]): void {
    this.inFlightChallenges.delete(challengeId);
    const tracked = this.inFlightRefsByChallenge.get(challengeId);
    if (tracked) {
      for (const ref of tracked) this.inFlightPaymentRefs.delete(ref);
      this.inFlightRefsByChallenge.delete(challengeId);
    }
    for (const ref of normalizeRefList(extraRefs)) this.inFlightPaymentRefs.delete(ref);
  }

  async claim(
    challengeId: string,
    paymentRefs: string | string[] | undefined,
  ): Promise<
    | { status: 'claimed' }
    | { status: 'settled'; record: MppSettlementRecord }
    | { status: 'payment_ref_replayed'; existingChallengeId: string }
    | { status: 'in_flight' }
  > {
    const refs = normalizeRefList(paymentRefs);
    if (this.inFlightChallenges.has(challengeId) || refs.some((r) => this.inFlightPaymentRefs.has(r))) {
      return { status: 'in_flight' };
    }
    this.inFlightChallenges.add(challengeId);
    const tracked = new Set<string>();
    for (const ref of refs) {
      this.inFlightPaymentRefs.add(ref);
      tracked.add(ref);
    }
    this.inFlightRefsByChallenge.set(challengeId, tracked);
    return { status: 'claimed' };
  }

  async commit(
    record: MppSettlementRecord,
    options?: { replayMode?: MppReplayMode },
  ): Promise<
    | { ok: true; idempotentReplay?: boolean; record?: MppSettlementRecord; internalExecHeaders?: Record<string, string> }
    | { ok: false; code: 'challenge_replayed' | 'payment_ref_replayed' | 'settlement_store_error'; message?: string }
  > {
    try {
      const payload = JSON.stringify({
        challenge_id: record.challengeId,
        payment_ref: record.paymentRef,
        rail: record.rail,
        amount_cents: record.amountCents,
        currency: record.currency,
        tool_or_route: record.toolOrRoute,
        request_hash: record.requestHash,
        account_id: record.accountId ?? null,
        receipt: record.receipt,
        replay_mode: options?.replayMode ?? 'reject',
      });
      const sigHeaders = signInternalMppRequest(payload, this.internalSecret);
      const res = await this.fetcher(`${this.baseUrl}${MPP_INTERNAL_SETTLE_PATH}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json',
          ...sigHeaders,
        },
        body: payload,
      });
      const data = (await res.json().catch(() => ({}))) as Record<string, any>;
      this.clearInFlight(record.challengeId, record.paymentRef);
      if (!res.ok) {
        const code = data?.error?.code;
        if (code === 'challenge_replayed' || code === 'payment_ref_replayed') {
          return { ok: false, code, message: data?.error?.message };
        }
        return {
          ok: false,
          code: 'settlement_store_error',
          message: sanitizePublicMessage(String(data?.error?.message ?? `Internal MPP settle returned HTTP ${res.status}`)),
        };
      }
      const isIdempotent = Boolean(data.idempotent_replay);
      const execHeaders = !isIdempotent && data.exec_headers && typeof data.exec_headers === 'object'
        ? (data.exec_headers as Record<string, string>)
        : undefined;
      return {
        ok: true,
        idempotentReplay: isIdempotent,
        record: { ...record, ...(execHeaders ? { internalExecHeaders: execHeaders } : {}) },
        ...(execHeaders ? { internalExecHeaders: execHeaders } : {}),
      };
    } catch (err) {
      this.clearInFlight(record.challengeId, record.paymentRef);
      return {
        ok: false,
        code: 'settlement_store_error',
        message: sanitizePublicMessage(err instanceof Error ? err.message : 'Internal MPP settlement store unreachable'),
      };
    }
  }

  async release(challengeId: string, paymentRefs?: string | string[]): Promise<void> {
    this.clearInFlight(challengeId, paymentRefs);
  }

  async getByChallengeId(): Promise<MppSettlementRecord | undefined> {
    return undefined;
  }

  async getByPaymentRef(): Promise<MppSettlementRecord | undefined> {
    return undefined;
  }
}

/**
 * Stripe MPP (`monetize-mcp`) `PaymentAdapter` implementation.
 */
export class StripeMppAdapter implements PaymentAdapter {
  readonly scheme = 'Payment';
  private readonly options: MppMiddlewareOptions;
  private readonly store: MppSettlementStore;

  constructor(options: MppMiddlewareOptions = {}) {
    this.options = options;
    this.store = options.store ?? new InMemoryMppSettlementStore();
  }

  private env(): NodeJS.ProcessEnv {
    return this.options.env ?? process.env;
  }

  private primarySecret(): string | null {
    const raw = (this.options.hmacSecret ?? this.env()[MPP_HMAC_SECRET_ENV] ?? '').trim();
    return raw.length >= MIN_HMAC_SECRET_LENGTH ? raw : null;
  }

  private previousSecret(): string | null {
    const raw = (this.options.hmacSecretPrev ?? this.env()[MPP_HMAC_SECRET_PREV_ENV] ?? '').trim();
    return raw.length >= MIN_HMAC_SECRET_LENGTH ? raw : null;
  }

  private siteBase(): string {
    return (this.options.siteBase ?? this.env().HEATSHOT_SITE_URL ?? DEFAULT_SITE_BASE).replace(/\/+$/, '');
  }

  private configuredRails(): MppRail[] {
    return this.options.rails ?? ['spt', 'tempo_usdc', 'solana_usdc'];
  }

  private ttlSeconds(): number {
    const raw = this.options.challengeTtlSeconds ?? DEFAULT_CHALLENGE_TTL_SECONDS;
    if (!Number.isInteger(raw) || raw < 1 || raw > MAX_CHALLENGE_TTL_SECONDS) {
      throw new RangeError(`challengeTtlSeconds must be an integer between 1 and ${MAX_CHALLENGE_TTL_SECONDS}`);
    }
    return raw;
  }

  private resolveRealm(request: Request, override?: string): string {
    if (override?.trim()) return override.trim();
    if (this.options.realm?.trim()) return this.options.realm.trim();
    const forwarded = request.headers.get('x-forwarded-host')?.split(',')[0]?.trim();
    if (forwarded) {
      const host = forwarded.replace(/:\d+$/, '').trim();
      if (host) return host;
    }
    try {
      return new URL(request.url).hostname;
    } catch {
      return 'api.heatshot.ai';
    }
  }

  private resolveStripeNetworkId(): string | null {
    const v = (this.options.stripeNetworkId ?? this.env().HEATSHOT_STRIPE_PROFILE_ID ?? '').trim();
    if (v) return v;
    return this.options.sandboxDefaults === true ? SANDBOX_STRIPE_NETWORK_ID : null;
  }

  private resolveTempoConfig(): { currency: string; recipient: string; chainId: number } | null {
    const recipient = (this.options.tempoRecipientAddress ?? this.env().HEATSHOT_MPP_TEMPO_RECIPIENT ?? '').trim();
    const currency = (this.options.tempoCurrencyAddress ?? this.env().HEATSHOT_MPP_TEMPO_CURRENCY ?? '').trim();
    const chainIdRaw = this.options.tempoChainId ?? (this.env().HEATSHOT_MPP_TEMPO_CHAIN_ID ? Number(this.env().HEATSHOT_MPP_TEMPO_CHAIN_ID) : undefined);

    if (!recipient) {
      if (this.options.sandboxDefaults !== true) return null;
      return {
        currency: currency || SANDBOX_TEMPO_CURRENCY,
        recipient: SANDBOX_TEMPO_RECIPIENT,
        chainId: Number.isInteger(chainIdRaw) && (chainIdRaw as number) > 0 ? (chainIdRaw as number) : SANDBOX_TEMPO_CHAIN_ID,
      };
    }
    const resolvedCurrency = currency || (this.options.sandboxDefaults === true ? SANDBOX_TEMPO_CURRENCY : '');
    if (!resolvedCurrency || !HEX_ADDRESS_RE.test(resolvedCurrency) || !HEX_ADDRESS_RE.test(recipient)) {
      return null;
    }
    const chainId = Number.isInteger(chainIdRaw) && (chainIdRaw as number) > 0 ? (chainIdRaw as number) : SANDBOX_TEMPO_CHAIN_ID;
    return { currency: resolvedCurrency, recipient, chainId };
  }

  private resolveSolanaConfig(): { mint: string; recipient: string; network: string } | null {
    const recipient = (this.options.solanaRecipientAddress ?? this.env().HEATSHOT_MPP_SOLANA_RECIPIENT ?? '').trim();
    const mint = (this.options.solanaUsdcMint ?? this.env().HEATSHOT_MPP_SOLANA_MINT ?? '').trim();
    const explicitNetwork = (this.options.solanaNetwork ?? this.env().HEATSHOT_MPP_SOLANA_NETWORK ?? '').trim();
    if (!recipient) {
      if (this.options.sandboxDefaults !== true) return null;
      const resolvedMint = mint || SANDBOX_SOLANA_DEVNET_USDC_MINT;
      return {
        mint: resolvedMint,
        recipient: SANDBOX_SOLANA_DEVNET_RECIPIENT,
        network: explicitNetwork || (resolvedMint === SANDBOX_SOLANA_DEVNET_USDC_MINT ? 'solana-devnet' : 'solana'),
      };
    }
    const resolvedMint = mint || (this.options.sandboxDefaults === true ? SANDBOX_SOLANA_DEVNET_USDC_MINT : '');
    if (!resolvedMint) return null;
    const network = explicitNetwork || (resolvedMint === SANDBOX_SOLANA_DEVNET_USDC_MINT ? 'solana-devnet' : 'solana');
    return { mint: resolvedMint, recipient, network };
  }

  private resolveStripeBackend(): StripeMppBackend {
    if (this.options.stripeBackend) return this.options.stripeBackend;
    const key = (this.env().STRIPE_SECRET_KEY ?? '').trim();
    return new StripeRestMppBackend({ secretKey: key });
  }

  /**
   * Fail closed: enabled ONLY when `HEATSHOT_MPP_ENABLED` is explicitly on AND
   * `HEATSHOT_MPP_HMAC_SECRET` is present and at least 32 characters long.
   */
  isEnabled(): boolean {
    const flagOn = this.options.enabled ?? isMppFeatureEnabled(this.env());
    if (!flagOn) return false;
    return this.primarySecret() !== null;
  }

  /** Returns configuration errors when enabled flag is on without valid secrets. */
  configurationProblems(): string[] {
    const flagOn = this.options.enabled ?? isMppFeatureEnabled(this.env());
    if (!flagOn) return [];
    const problems: string[] = [];
    if (!this.primarySecret()) {
      problems.push(`${MPP_HMAC_SECRET_ENV} must be set and at least ${MIN_HMAC_SECRET_LENGTH} characters when ${MPP_ENABLED_ENV} is enabled`);
    }
    const prevRaw = (this.options.hmacSecretPrev ?? this.env()[MPP_HMAC_SECRET_PREV_ENV] ?? '').trim();
    if (prevRaw && prevRaw.length < MIN_HMAC_SECRET_LENGTH) {
      problems.push(`${MPP_HMAC_SECRET_PREV_ENV} must be at least ${MIN_HMAC_SECRET_LENGTH} characters when set`);
    }
    return problems;
  }

  hasCredential(request: Request): boolean {
    return hasPaymentSchemeHeader(request);
  }

  async onExecutionFailure(ctx: PaymentExecutionFailureContext): Promise<void> {
    await this.options.refundPayment?.(ctx);
    await this.options.onExecutionFailure?.(ctx);
  }

  /**
   * Automatic `Accept: text/html` browser fallback:
   * - S-047 ChatGPT suppression: checks `clientName` / `x-heatshot-client` FIRST, then `User-Agent`.
   *   ChatGPT ALWAYS redirects strictly to `{siteBase}/plans` (NEVER Checkout or `/account?pack=...`).
   * - Standard humans: redirect (303 See Other) to explicit `checkoutFallbackUrl` when configured, or
   *   pack-aware `{siteBase}/account?source=mpp&pack={packId}&route={route}` (never silently triggering
   *   a Pro subscription at bare `/upgrade`).
   */
  htmlFallback(ctx: HtmlFallbackContext): Response {
    const userAgent = ctx.request.headers.get('user-agent') ?? undefined;
    const clientHeader = ctx.clientName ?? ctx.request.headers.get('x-heatshot-client') ?? undefined;
    const isChatGpt = isChatGptHtmlRequest(clientHeader, userAgent);

    let location: string;
    if (isChatGpt) {
      location = `${this.siteBase()}/plans`;
    } else {
      const explicitUrl = (
        ctx.target.checkoutFallbackUrl ??
        this.options.checkoutFallbackUrl ??
        this.options.checkoutUrl ??
        ''
      ).trim();
      if (explicitUrl) {
        const targetUrl = new URL(explicitUrl);
        targetUrl.searchParams.set('source', 'mpp');
        targetUrl.searchParams.set('route', ctx.target.toolOrRoute);
        location = targetUrl.toString();
      } else {
        const targetUrl = new URL(`${this.siteBase()}/account`);
        targetUrl.searchParams.set('source', 'mpp');
        targetUrl.searchParams.set('pack', ctx.target.packId ?? this.options.defaultPackId ?? 'starter');
        targetUrl.searchParams.set('route', ctx.target.toolOrRoute);
        location = targetUrl.toString();
      }
    }

    return new Response(null, {
      status: 303,
      headers: {
        location,
        vary: 'Accept, User-Agent, X-Heatshot-Client',
        'cache-control': 'no-store',
        'x-heatshot-fallback': isChatGpt ? 'plans' : 'checkout',
      },
    });
  }

  /**
   * Build dual-rail HTTP 402 `WWW-Authenticate: Payment` challenges for the given target.
   * - Emits ONLY configured rails (never burn or mainnet placeholder defaults!).
   * - Includes `spt` (`method="stripe"`) ONLY when `amountCents >= 50` ($0.50 USD minimum) AND `stripeNetworkId` is set.
   * - Includes `tempo_usdc` / `solana_usdc` (`hostedFeePayer: true`) ONLY when `amountCents >= 1` AND recipient/currency are configured.
   * - Uses `_mpp_nonce` in `opaque` and top-level HMAC-bound `expires` so `mppx` `Challenge.isSamePayment` holds across retries.
   */
  issueChallenge(ctx: PaymentChallengeContext): IssuedChallenge {
    const secret = this.primarySecret();
    if (!this.isEnabled() || !secret) {
      throw new Error('MPP adapter is disabled or missing HMAC secret');
    }
    const { target } = ctx;
    const amountCents = target.amountCents;
    if (!Number.isSafeInteger(amountCents) || amountCents < STABLECOIN_MIN_CENTS) {
      throw new RangeError(`MPP amountCents must be an integer >= ${STABLECOIN_MIN_CENTS} (got ${amountCents})`);
    }
    const currency = (target.currency ?? 'usd').toLowerCase();
    if (currency !== 'usd') {
      throw new RangeError(`Unsupported MPP currency "${currency}"; only "usd" is supported`);
    }

    const nowMs = ctx.nowMs ?? Date.now();
    const expSec = Math.floor(nowMs / 1000) + this.ttlSeconds();
    const expiresIso = new Date(expSec * 1000).toISOString();
    const realm = this.resolveRealm(ctx.request, target.realm);
    const requestHash = computeRequestHash(target.method, target.toolOrRoute, target.bodyText);
    const digest = computeRfc9530Digest(target.bodyText);

    const networkId = this.resolveStripeNetworkId();
    const tempoCfg = this.resolveTempoConfig();
    const solanaCfg = this.resolveSolanaConfig();

    const headers: Array<[string, string]> = [];
    const offers: Array<Record<string, unknown>> = [];

    for (const rail of this.configuredRails()) {
      if (rail === 'spt') {
        if (amountCents < SPT_MIN_CENTS || !networkId) continue;
      } else if (rail === 'tempo_usdc') {
        if (!tempoCfg) continue;
      } else if (rail === 'solana_usdc') {
        if (!solanaCfg) continue;
      }

      const wireMethod = railToWireMethod(rail);
      let requestObj: Record<string, unknown>;
      if (rail === 'spt') {
        const stripeKey = (this.env().STRIPE_SECRET_KEY ?? '').trim();
        const livemode =
          stripeKey.startsWith('sk_live_') || stripeKey.startsWith('rk_live_')
            ? true
            : stripeKey.startsWith('sk_test_') || stripeKey.startsWith('rk_test_')
              ? false
              : undefined;
        requestObj = {
          amount: String(amountCents),
          currency: 'usd',
          methodDetails: {
            ...(livemode !== undefined ? { livemode } : {}),
            networkId: networkId!,
            paymentMethodTypes: ['card'],
            stripeVersion: STRIPE_MPP_API_VERSION,
          },
        };
      } else if (rail === 'tempo_usdc') {
        const hasPullBroadcaster = typeof this.options.stripeBackend?.broadcastTransaction === 'function';
        requestObj = {
          amount: String(amountCents * STABLECOIN_ATOMIC_PER_CENT),
          currency: tempoCfg!.currency,
          recipient: tempoCfg!.recipient,
          methodDetails: {
            chainId: tempoCfg!.chainId,
            ...(hasPullBroadcaster ? { feePayer: true } : {}),
            hostedFeePayer: true,
            stripeVersion: STRIPE_MPP_API_VERSION,
          },
        };
      } else {
        const hasPullBroadcaster = typeof this.options.stripeBackend?.broadcastTransaction === 'function';
        requestObj = {
          amount: String(amountCents * STABLECOIN_ATOMIC_PER_CENT),
          currency: solanaCfg!.mint,
          recipient: solanaCfg!.recipient,
          methodDetails: {
            network: solanaCfg!.network,
            ...(hasPullBroadcaster ? { feePayer: true } : {}),
            hostedFeePayer: true,
            stripeVersion: STRIPE_MPP_API_VERSION,
          },
        };
      }

      const opaqueClaims: MppOpaqueClaims = {
        v: 1,
        _mpp_nonce: base64UrlEncode(randomBytes(16)),
        rail,
        amount_cents: amountCents,
        currency,
        tool_or_route: target.toolOrRoute,
        request_hash: requestHash,
      };
      const opaque = base64UrlEncode(canonicalJson(opaqueClaims));
      const requestB64 = base64UrlEncode(canonicalJson(requestObj));
      const id = computeChallengeId(secret, {
        realm,
        method: wireMethod,
        intent: 'charge',
        requestB64,
        expires: expiresIso,
        digest,
        opaque,
      });

      const challenge: MppWireChallenge = {
        id,
        realm,
        method: wireMethod,
        intent: 'charge',
        request: requestObj,
        digest,
        expires: expiresIso,
        opaque,
        ...(target.description ? { description: target.description } : {}),
      };

      headers.push(['WWW-Authenticate', serializeChallengeHeader(challenge, requestB64)]);
      offers.push({
        id,
        rail,
        method: wireMethod,
        intent: 'charge',
        amount_cents: amountCents,
        currency,
        expires: expiresIso,
        ...(rail !== 'spt' ? { hostedFeePayer: true } : {}),
      });
    }

    if (headers.length === 0) {
      throw new Error(`No configured MPP rail satisfies amount ${amountCents} cents`);
    }

    return { scheme: this.scheme, headers, offers };
  }

  /**
   * Verify an incoming `Authorization: Payment <b64url>` (or `Payment-Authorization`) credential:
   * - Fail closed if disabled or primary secret missing/short.
   * - Verify challenge HMAC with primary secret OR previous rotation secret (`timingSafeEqual`).
   * - Verify realm, top-level HMAC-bound `expires`, tool/route, canonical `request_hash`, rail minimums,
   *   and rail-aware ref extraction.
   */
  async verifyCredential(ctx: PaymentVerifyContext): Promise<PaymentVerifyResult> {
    const primary = this.primarySecret();
    if (!this.isEnabled() || !primary) {
      return {
        ok: false,
        code: 'mpp_disabled',
        message: 'Stripe MPP is disabled or missing HMAC signing configuration.',
        status: 403,
        retryable: false,
      };
    }

    const token = extractPaymentCredentialToken(ctx.request);
    if (!token) {
      return {
        ok: false,
        code: 'missing_payment_credential',
        message: 'Missing Payment credential header.',
        status: 402,
      };
    }

    let parsed: MppWireCredential;
    try {
      const json = base64UrlDecode(token);
      const raw = JSON.parse(json) as unknown;
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        throw new Error('Credential must be a JSON object');
      }
      parsed = raw as MppWireCredential;
    } catch {
      return {
        ok: false,
        code: 'invalid_credential_encoding',
        message: 'Malformed Payment credential encoding; request a fresh 402 challenge.',
        status: 402,
      };
    }

    const ch = parsed.challenge;
    if (
      !ch ||
      typeof ch !== 'object' ||
      typeof ch.id !== 'string' ||
      typeof ch.realm !== 'string' ||
      typeof ch.method !== 'string' ||
      typeof ch.intent !== 'string' ||
      typeof ch.request !== 'string' ||
      typeof ch.expires !== 'string' ||
      typeof ch.digest !== 'string' ||
      typeof ch.opaque !== 'string' ||
      !parsed.payload ||
      typeof parsed.payload !== 'object' ||
      Array.isArray(parsed.payload)
    ) {
      return {
        ok: false,
        code: 'invalid_credential_shape',
        message: 'Payment credential is missing required challenge or payload fields.',
        status: 402,
      };
    }

    if (ch.intent !== 'charge') {
      return {
        ok: false,
        code: 'unsupported_intent',
        message: `Unsupported payment intent "${ch.intent}".`,
        status: 402,
      };
    }

    const expectedRealm = this.resolveRealm(ctx.request, ctx.target.realm);
    if (ch.realm.toLowerCase() !== expectedRealm.toLowerCase()) {
      return {
        ok: false,
        code: 'realm_mismatch',
        message: 'Challenge realm does not match this server.',
        status: 402,
      };
    }

    // 1. Verify HMAC-SHA256 challenge binding with primary key or rotation grace key (constant-time).
    const idParts = {
      realm: ch.realm,
      method: ch.method,
      intent: ch.intent,
      requestB64: ch.request,
      expires: ch.expires,
      digest: ch.digest,
      opaque: ch.opaque,
    };
    const expectedPrimary = computeChallengeId(primary, idParts);
    let usedPreviousSecret = false;
    let sigValid = constantTimeEqual(ch.id, expectedPrimary);
    if (!sigValid) {
      const prev = this.previousSecret();
      if (prev) {
        const expectedPrev = computeChallengeId(prev, idParts);
        if (constantTimeEqual(ch.id, expectedPrev)) {
          sigValid = true;
          usedPreviousSecret = true;
        }
      }
    }
    if (!sigValid) {
      return {
        ok: false,
        code: 'invalid_challenge_signature',
        message: 'Challenge HMAC signature verification failed.',
        status: 402,
      };
    }

    // 2. Decode opaque claims and request payload (both authenticated by HMAC above).
    let opaque: MppOpaqueClaims;
    let requestObj: Record<string, unknown>;
    try {
      opaque = JSON.parse(base64UrlDecode(ch.opaque)) as MppOpaqueClaims;
      requestObj = JSON.parse(base64UrlDecode(ch.request)) as Record<string, unknown>;
    } catch {
      return {
        ok: false,
        code: 'invalid_challenge_payload',
        message: 'Challenge opaque or request payload could not be decoded.',
        status: 402,
      };
    }

    const nonceVal = typeof opaque._mpp_nonce === 'string' ? opaque._mpp_nonce : '';
    if (opaque.v !== 1 || !nonceVal) {
      return {
        ok: false,
        code: 'invalid_opaque_claims',
        message: 'Challenge claims are malformed.',
        status: 402,
      };
    }

    // 3. Enforce strict expiry from top-level HMAC-bound `challenge.expires`.
    const nowSec = Math.floor((ctx.nowMs ?? Date.now()) / 1000);
    const expiresMs = Date.parse(ch.expires);
    if (!Number.isFinite(expiresMs)) {
      return {
        ok: false,
        code: 'invalid_challenge_expiry',
        message: 'Challenge expiration timestamp is invalid.',
        status: 402,
      };
    }
    const expSec = Math.floor(expiresMs / 1000);
    if (nowSec > expSec) {
      return {
        ok: false,
        code: 'challenge_expired',
        message: 'Payment challenge has expired; request a fresh 402 challenge.',
        status: 402,
      };
    }
    if (expSec - nowSec > MAX_CHALLENGE_TTL_SECONDS + 5) {
      return {
        ok: false,
        code: 'challenge_expiry_out_of_bounds',
        message: 'Challenge expiration exceeds maximum allowed lifetime.',
        status: 402,
      };
    }

    // 4. Enforce rail identity, minimums, and wire-method consistency.
    const railFromMethod = wireMethodToRail(ch.method);
    if (!railFromMethod || railFromMethod !== opaque.rail || !this.configuredRails().includes(opaque.rail)) {
      return {
        ok: false,
        code: 'unsupported_rail',
        message: 'Challenge payment rail is unsupported or inconsistent.',
        status: 402,
      };
    }

    const minCents = minCentsForRail(opaque.rail);
    if (!Number.isSafeInteger(opaque.amount_cents) || opaque.amount_cents < minCents) {
      return {
        ok: false,
        code: opaque.rail === 'spt' ? 'spt_below_minimum' : 'stablecoin_below_minimum',
        message: `Rail "${opaque.rail}" requires at least ${minCents} cents USD.`,
        status: 402,
      };
    }

    if (opaque.rail !== 'spt') {
      const md = requestObj.methodDetails as Record<string, unknown> | undefined;
      if (md?.hostedFeePayer !== true) {
        return {
          ok: false,
          code: 'hosted_fee_payer_required',
          message: 'Gasless stablecoin challenges must declare hostedFeePayer: true.',
          status: 402,
        };
      }
      const expectedAtomic = String(opaque.amount_cents * STABLECOIN_ATOMIC_PER_CENT);
      if (requestObj.amount !== expectedAtomic) {
        return {
          ok: false,
          code: 'amount_encoding_mismatch',
          message: 'Stablecoin request amount does not match bound amount_cents.',
          status: 402,
        };
      }
    } else if (requestObj.amount !== String(opaque.amount_cents)) {
      return {
        ok: false,
        code: 'amount_encoding_mismatch',
        message: 'Stripe SPT request amount does not match bound amount_cents.',
        status: 402,
      };
    }

    // 5. Enforce route, currency, amount, and canonical request_hash binding (prevents cross-call replay).
    const expectedCurrency = (ctx.target.currency ?? 'usd').toLowerCase();
    if (opaque.currency.toLowerCase() !== expectedCurrency) {
      return {
        ok: false,
        code: 'currency_mismatch',
        message: 'Challenge currency does not match endpoint currency.',
        status: 402,
      };
    }
    if (opaque.amount_cents !== ctx.target.amountCents) {
      return {
        ok: false,
        code: 'amount_mismatch',
        message: 'Challenge amount does not match required price for this call.',
        status: 402,
      };
    }
    if (opaque.tool_or_route !== ctx.target.toolOrRoute) {
      return {
        ok: false,
        code: 'route_mismatch',
        message: 'Challenge was issued for a different tool or route.',
        status: 402,
      };
    }
    const actualRequestHash = computeRequestHash(ctx.target.method, ctx.target.toolOrRoute, ctx.target.bodyText);
    const actualDigest = computeRfc9530Digest(ctx.target.bodyText);
    if (!constantTimeEqual(opaque.request_hash, actualRequestHash) || !constantTimeEqual(ch.digest, actualDigest)) {
      return {
        ok: false,
        code: 'request_hash_mismatch',
        message: 'Challenge request binding does not match this request body.',
        status: 402,
      };
    }

    // 6. Rail-aware paymentRef extraction (eliminates cross-key lock leaks & concurrent tx_hash races).
    const payload = parsed.payload;
    let paymentRef: string | undefined;
    const auxiliaryRefs: string[] = [];
    if (opaque.rail === 'spt') {
      const hasSptToken =
        (typeof payload.spt === 'string' && payload.spt.trim().length > 0) ||
        (typeof payload.shared_payment_granted_token === 'string' && payload.shared_payment_granted_token.trim().length > 0);
      // Only use caller-supplied payment_intent_id as initial paymentRef when charging via existing PI (no SPT token).
      if (!hasSptToken && typeof payload.payment_intent_id === 'string' && payload.payment_intent_id.trim()) {
        paymentRef = payload.payment_intent_id.trim();
      }
    } else {
      paymentRef = extractStablecoinTxRef(payload, opaque.rail);
      if (typeof payload.payment_intent_id === 'string' && payload.payment_intent_id.trim()) {
        auxiliaryRefs.push(payload.payment_intent_id.trim());
      }
    }

    const credential: VerifiedPaymentCredential = {
      scheme: this.scheme,
      challengeId: ch.id,
      rail: opaque.rail,
      amountCents: opaque.amount_cents,
      currency: opaque.currency,
      toolOrRoute: opaque.tool_or_route,
      requestHash: opaque.request_hash,
      ...(paymentRef ? { paymentRef } : {}),
      ...(auxiliaryRefs.length > 0 ? { auxiliaryRefs } : {}),
      payload,
      usedPreviousSecret,
    };
    return { ok: true, credential };
  }

  /**
   * Settle a verified MPP credential with Stripe (pinned `2026-07-29.preview`), enforcing:
   * - Atomic dual-key replay protection on BOTH `challenge_id` AND rail-aware `payment_ref`
   * - Fail-closed Heatshot metadata isolation (`heatshot="1"`, `heatshot_rail="mpp"`,
   *   `heatshot_challenge_id`, `heatshot_mpp_rail`, and `heatshot_tx_hash` for stablecoins)
   * - HI-148 secret hygiene
   */
  async settle(ctx: PaymentSettleContext): Promise<PaymentSettleResult> {
    if (!this.isEnabled()) {
      return {
        ok: false,
        code: 'mpp_disabled',
        message: 'Stripe MPP is disabled on this server.',
        status: 403,
        retryable: false,
      };
    }

    const { credential, target } = ctx;
    const rail = credential.rail as MppRail;
    const replayMode: MppReplayMode = this.options.replayMode ?? 'reject';
    const claimRefs = normalizeRefList([
      ...(credential.paymentRef ? [credential.paymentRef] : []),
      ...(credential.auxiliaryRefs ?? []),
    ]);

    const claim = await this.store.claim(credential.challengeId, claimRefs);
    if (claim.status === 'payment_ref_replayed') {
      return {
        ok: false,
        code: 'payment_ref_replayed',
        message: 'Payment reference has already been used for another challenge.',
        status: 402,
        retryable: false,
      };
    }
    if (claim.status === 'in_flight') {
      return {
        ok: false,
        code: 'payment_in_progress',
        message: 'This payment challenge is already being settled.',
        status: 402,
        retryable: true,
      };
    }
    if (claim.status === 'settled') {
      const prior = claim.record;
      const sameBinding =
        prior.requestHash === credential.requestHash &&
        prior.toolOrRoute === credential.toolOrRoute &&
        (!credential.paymentRef || prior.paymentRef === credential.paymentRef);
      if (replayMode === 'idempotent' && sameBinding) {
        return {
          ok: true,
          challengeId: prior.challengeId,
          paymentRef: prior.paymentRef,
          rail: prior.rail,
          amountCents: prior.amountCents,
          currency: prior.currency,
          idempotentReplay: true,
          receiptHeaders: [['Payment-Receipt', serializeReceiptHeader(prior.receipt)]],
          receipt: prior.receipt as unknown as Record<string, unknown>,
          cachedResult: prior.cachedResult,
        };
      }
      return {
        ok: false,
        code: 'challenge_replayed',
        message: 'Payment challenge has already been redeemed; request a fresh 402 challenge.',
        status: 402,
        retryable: false,
      };
    }

    const backend = this.resolveStripeBackend();
    try {
      let pi: StripePaymentIntentRecord;
      let resolvedPaymentRef: string;
      let expectedTxHash: string | undefined;
      const payload = credential.payload;

      if (rail === 'spt') {
        const sptToken =
          typeof payload.spt === 'string'
            ? payload.spt.trim()
            : typeof payload.shared_payment_granted_token === 'string'
              ? payload.shared_payment_granted_token.trim()
              : '';
        const piId = typeof payload.payment_intent_id === 'string' ? payload.payment_intent_id.trim() : '';
        if (sptToken) {
          pi = await backend.chargeSpt({
            sptToken,
            amountCents: credential.amountCents,
            currency: credential.currency,
            challengeId: credential.challengeId,
            toolOrRoute: credential.toolOrRoute,
            requestHash: credential.requestHash,
            accountId: target.accountId,
          });
          resolvedPaymentRef = pi.id;
        } else if (piId) {
          pi = await backend.retrievePaymentIntent(piId);
          resolvedPaymentRef = pi.id;
        } else {
          await this.store.release(credential.challengeId, claimRefs);
          return {
            ok: false,
            code: 'missing_spt_credential',
            message: 'SPT card credential requires payload.spt or payload.payment_intent_id.',
            status: 402,
          };
        }
      } else {
        const piId = typeof payload.payment_intent_id === 'string' ? payload.payment_intent_id.trim() : undefined;
        let txHash: string;
        if (payload.type === 'transaction') {
          const signedTx = extractPullModeSignedTx(payload);
          if (!signedTx) {
            await this.store.release(credential.challengeId, claimRefs);
            return {
              ok: false,
              code: 'missing_signed_transaction',
              message: `Pull-mode credential for rail "${rail}" requires a non-empty payload.signature.`,
              status: 402,
            };
          }
          if (typeof backend.broadcastTransaction !== 'function') {
            await this.store.release(credential.challengeId, claimRefs);
            return {
              ok: false,
              code: 'pull_mode_broadcast_unconfigured',
              message: `Pull-mode signed transaction for rail "${rail}" cannot be settled without a configured fee-payer broadcaster.`,
              status: 402,
              retryable: false,
            };
          }
          try {
            const broadcast = await backend.broadcastTransaction({
              rail,
              signedTransaction: signedTx,
              challengeId: credential.challengeId,
              amountCents: credential.amountCents,
              currency: credential.currency,
              toolOrRoute: credential.toolOrRoute,
              requestHash: credential.requestHash,
            });
            const rawHash = typeof broadcast?.txHash === 'string' ? broadcast.txHash.trim() : '';
            if (!rawHash || !isValidStablecoinTxHash(rail, rawHash)) {
              await this.store.release(credential.challengeId, claimRefs);
              return {
                ok: false,
                code: 'transaction_broadcast_failed',
                message: `Fee-payer broadcaster returned an invalid transaction hash for rail "${rail}".`,
                status: 402,
                retryable: false,
              };
            }
            txHash = canonicalizeStablecoinTxRef(rawHash, rail);
          } catch (broadcastErr) {
            await this.store.release(credential.challengeId, claimRefs);
            const rawMsg = broadcastErr instanceof Error ? broadcastErr.message : 'Transaction broadcast failed';
            return {
              ok: false,
              code: 'transaction_broadcast_failed',
              message: sanitizePublicMessage(rawMsg),
              status: 402,
              retryable: false,
            };
          }
        } else {
          txHash = extractStablecoinTxRef(payload, rail) ?? '';
          if (!txHash) {
            await this.store.release(credential.challengeId, claimRefs);
            return {
              ok: false,
              code: 'missing_tx_hash',
              message: `Stablecoin rail "${rail}" requires a transaction hash (payload.hash or payload.tx_hash).`,
              status: 402,
            };
          }
          if (!isValidStablecoinTxHash(rail, txHash)) {
            await this.store.release(credential.challengeId, claimRefs);
            return {
              ok: false,
              code: 'invalid_tx_hash',
              message: `Transaction hash for rail "${rail}" is malformed.`,
              status: 402,
              retryable: false,
            };
          }
        }
        pi = await backend.verifyStablecoinSettlement({
          rail,
          txHash,
          paymentIntentId: piId,
          amountCents: credential.amountCents,
          currency: credential.currency,
          challengeId: credential.challengeId,
          toolOrRoute: credential.toolOrRoute,
          requestHash: credential.requestHash,
        });
        resolvedPaymentRef = txHash;
        expectedTxHash = txHash;
      }

      const piCheck = validateHeatshotPaymentIntent(pi, {
        amountCents: credential.amountCents,
        currency: credential.currency,
        challengeId: credential.challengeId,
        rail,
        txHash: expectedTxHash,
      });
      if (!piCheck.ok) {
        await this.store.release(credential.challengeId, claimRefs);
        return {
          ok: false,
          code: piCheck.code,
          message: piCheck.message,
          status: piCheck.status,
          retryable: false,
        };
      }

      const settledAt = new Date(ctx.nowMs ?? Date.now()).toISOString();
      const receipt: MppReceipt = {
        status: 'success',
        method: railToWireMethod(rail),
        rail,
        reference: resolvedPaymentRef,
        challengeId: credential.challengeId,
        amountCents: credential.amountCents,
        currency: credential.currency,
        timestamp: settledAt,
        ...(rail !== 'spt' ? { hostedFeePayer: true } : {}),
      };

      const committed = await this.store.commit(
        {
          challengeId: credential.challengeId,
          paymentRef: resolvedPaymentRef,
          rail,
          amountCents: credential.amountCents,
          currency: credential.currency,
          toolOrRoute: credential.toolOrRoute,
          requestHash: credential.requestHash,
          accountId: target.accountId,
          status: 'settled',
          receipt,
          settledAt,
        },
        { replayMode },
      );
      if (!committed.ok) {
        return {
          ok: false,
          code: committed.code,
          message:
            committed.message ??
            (committed.code === 'payment_ref_replayed'
              ? 'Payment reference has already been redeemed for another challenge.'
              : 'Payment challenge has already been redeemed.'),
          status: committed.code === 'settlement_store_error' ? 503 : 402,
          retryable: committed.code === 'settlement_store_error',
        };
      }

      const finalReceipt = committed.record?.receipt ?? receipt;
      return {
        ok: true,
        challengeId: credential.challengeId,
        paymentRef: resolvedPaymentRef,
        rail,
        amountCents: credential.amountCents,
        currency: credential.currency,
        idempotentReplay: Boolean(committed.idempotentReplay),
        receiptHeaders: [['Payment-Receipt', serializeReceiptHeader(finalReceipt)]],
        receipt: finalReceipt as unknown as Record<string, unknown>,
        internalExecHeaders: committed.internalExecHeaders,
      };
    } catch (err) {
      await this.store.release(credential.challengeId, claimRefs);
      const rawMsg = err instanceof Error ? err.message : 'Stripe settlement verification failed';
      return {
        ok: false,
        code: 'settlement_failed',
        message: sanitizePublicMessage(rawMsg),
        status: 402,
        retryable: false,
      };
    }
  }
}

export function createMppAdapter(options: MppMiddlewareOptions = {}): StripeMppAdapter {
  return new StripeMppAdapter(options);
}

/**
 * Per-tool USD prices (in cents) eligible for Heatshot Stripe MPP pay-per-call on `/mcp`.
 * Tools priced below the $0.50 Stripe SPT minimum (`50` cents) are offered ONLY when a gasless
 * stablecoin rail (`HEATSHOT_MPP_TEMPO_RECIPIENT` or `HEATSHOT_MPP_SOLANA_RECIPIENT`) is
 * configured; on SPT-only deployments (`HEATSHOT_STRIPE_PROFILE_ID`), only `>= $0.50` tools
 * (`simulate_visit`) emit HTTP 402 challenges so lower-priced tools cleanly fall back to standard
 * OAuth / API-key auth.
 */
export const HEATSHOT_MPP_MCP_PRICES_CENTS: Readonly<
  Record<string, { amountCents: number; description: string; packId: string }>
> = Object.freeze({
  simulate_visit: {
    amountCents: 100,
    description: 'Heatshot full desktop and mobile simulated page visit ($1.00 USD)',
    packId: 'starter',
  },
  analyze_image: {
    amountCents: 5,
    description: 'Heatshot single-screen attention analysis ($0.05 USD)',
    packId: 'starter',
  },
  analyze_url: {
    amountCents: 10,
    description: 'Heatshot live page screen-by-screen attention analysis ($0.10 USD)',
    packId: 'starter',
  },
  compare_variants: {
    amountCents: 15,
    description: 'Heatshot multi-variant attention comparison ($0.15 USD)',
    packId: 'starter',
  },
});

/**
 * Resolve an incoming MCP Streamable HTTP request into an MPP `PaymentRequestTarget` when it is
 * a `POST` JSON-RPC `tools/call` for a priced tool whose amount is satisfied by at least one
 * configured MPP rail in `env`.
 *
 * Returns `null` for discovery / handshake methods (`initialize`, `tools/list`, `prompts/list`,
 * `server/discover`, notifications, `GET`, `DELETE`, invalid JSON) and for tools without an
 * eligible configured rail so standard OAuth 2.1 discovery and API-key flows stay untouched.
 */
export function resolveHeatshotMcpMppTarget(
  request: Request,
  bodyText: string,
  env: NodeJS.ProcessEnv = process.env,
): PaymentRequestTarget | null {
  if (request.method.toUpperCase() !== 'POST' || !bodyText.trim()) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(bodyText);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const msg = parsed as { method?: unknown; params?: unknown };
  if (msg.method !== 'tools/call' || !msg.params || typeof msg.params !== 'object' || Array.isArray(msg.params)) {
    return null;
  }
  const name =
    typeof (msg.params as { name?: unknown }).name === 'string'
      ? (msg.params as { name: string }).name.trim()
      : '';
  if (!name) return null;
  const spec = HEATSHOT_MPP_MCP_PRICES_CENTS[name];
  if (!spec) return null;

  const hasSpt = Boolean((env.HEATSHOT_STRIPE_PROFILE_ID ?? '').trim());
  const hasTempo =
    HEX_ADDRESS_RE.test((env.HEATSHOT_MPP_TEMPO_RECIPIENT ?? '').trim()) &&
    HEX_ADDRESS_RE.test((env.HEATSHOT_MPP_TEMPO_CURRENCY ?? '').trim());
  const hasSolana =
    Boolean((env.HEATSHOT_MPP_SOLANA_RECIPIENT ?? '').trim()) &&
    Boolean((env.HEATSHOT_MPP_SOLANA_MINT ?? '').trim());

  const railSatisfies =
    (spec.amountCents >= SPT_MIN_CENTS && hasSpt) ||
    (spec.amountCents >= STABLECOIN_MIN_CENTS && (hasTempo || hasSolana));
  if (!railSatisfies) {
    if (!isMppFeatureEnabled(env) && hasPaymentSchemeHeader(request)) {
      return {
        method: 'POST',
        toolOrRoute: `mcp:${name}`,
        bodyText,
        amountCents: spec.amountCents,
        currency: 'usd',
        description: spec.description,
        packId: spec.packId,
      };
    }
    return null;
  }

  return {
    method: 'POST',
    toolOrRoute: `mcp:${name}`,
    bodyText,
    amountCents: spec.amountCents,
    currency: 'usd',
    description: spec.description,
    packId: spec.packId,
  };
}
