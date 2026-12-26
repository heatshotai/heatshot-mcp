/**
 * Lightweight stdlib HTTP helper for `@heatshotai/cli` REST commands.
 * Uses Node 22+ `fetch` with timeouts and HI-148 secret redaction on every error.
 */

import { redactSecrets, stripControlChars, validateServiceUrl } from './auth-store.js';

export interface CliHttpResponse {
  ok: boolean;
  status: number;
  statusText: string;
  headers: Headers;
  text: string;
  data: any;
  latencyMs: number;
}

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const MAX_CLI_REDIRECTS = 5;

const SAFE_CROSS_ORIGIN_HEADERS = new Set([
  'accept',
  'accept-encoding',
  'accept-language',
  'cache-control',
  'pragma',
  'user-agent',
  'x-heatshot-surface',
]);

function hasSensitiveAuthHeader(headers: Record<string, string>): boolean {
  // Treat Authorization, Cookie, Proxy-Authorization, and ANY custom caller header
  // (e.g. X-Api-Key, X-Preview-Auth, X-Auth-Token) as sensitive on cross-origin redirects.
  return Object.keys(headers).some((k) => !SAFE_CROSS_ORIGIN_HEADERS.has(k.toLowerCase()));
}

function deleteHeaderCaseInsensitive(headers: Record<string, string>, name: string): void {
  const lower = name.toLowerCase();
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === lower) {
      delete headers[key];
    }
  }
}

export async function cliFetchJson(
  url: string,
  options: {
    method?: 'GET' | 'POST' | 'DELETE';
    headers?: Record<string, string>;
    body?: unknown;
    formBody?: URLSearchParams;
    timeoutMs?: number;
    extraSecrets?: readonly string[];
    fetcher?: typeof fetch;
  } = {},
): Promise<CliHttpResponse> {
  const initialMethod = options.method ?? 'GET';
  const headers: Record<string, string> = {
    accept: 'application/json',
    'x-heatshot-surface': 'cli',
    ...(options.headers ?? {}),
  };

  let rawBody: string | undefined;
  if (options.formBody) {
    headers['content-type'] = 'application/x-www-form-urlencoded';
    rawBody = options.formBody.toString();
  } else if (options.body !== undefined) {
    headers['content-type'] = 'application/json';
    rawBody = JSON.stringify(options.body);
  }

  const controller = new AbortController();
  const timeoutMs = options.timeoutMs ?? 30_000;
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const started = Date.now();
  const fetcher = options.fetcher ?? globalThis.fetch;

  try {
    // Validate initial request URL against Heatshot HTTPS/strict-loopback service-URL policy.
    validateServiceUrl(url, 'Request URL');

    let currentUrl = url;
    let currentParsed = new URL(currentUrl);
    let currentMethod: 'GET' | 'POST' | 'DELETE' = initialMethod;
    let currentBody = rawBody;
    const currentHeaders: Record<string, string> = { ...headers };

    for (let hop = 0; hop <= MAX_CLI_REDIRECTS; hop += 1) {
      const response = await fetcher(currentUrl, {
        method: currentMethod,
        headers: currentHeaders,
        body: currentBody,
        redirect: 'manual',
        signal: controller.signal,
      });

      if (REDIRECT_STATUSES.has(response.status)) {
        // Consume/cancel body to avoid leaking sockets before following or failing closed.
        await response.body?.cancel?.().catch(() => {});

        const location = response.headers.get('location')?.trim();
        if (!location) {
          throw new Error(`Refused HTTP ${response.status} redirect with missing Location header`);
        }
        if (hop >= MAX_CLI_REDIRECTS) {
          throw new Error(`Refused redirect: exceeded maximum of ${MAX_CLI_REDIRECTS} hops`);
        }

        let nextParsed: URL;
        try {
          nextParsed = new URL(location, currentUrl);
        } catch {
          throw new Error(`Refused HTTP ${response.status} redirect to invalid Location URL`);
        }

        // Re-validate redirect target against HTTPS / strict-loopback policy (E-047 S-317, F-3d03f20f1b).
        validateServiceUrl(nextParsed.toString(), 'Redirect URL');

        // Unconditionally block HTTPS -> HTTP protocol downgrade (even to loopback).
        if (currentParsed.protocol === 'https:' && nextParsed.protocol !== 'https:') {
          throw new Error(
            `Refused HTTP ${response.status} redirect: protocol downgrade from https: to ${nextParsed.protocol} is forbidden`,
          );
        }

        const crossOrigin = nextParsed.origin !== currentParsed.origin;
        if (crossOrigin) {
          // Block cross-origin 307/308 redirects unconditionally (prevents POST body and credential replay).
          if (response.status === 307 || response.status === 308) {
            throw new Error(
              `Refused cross-origin HTTP ${response.status} redirect from ${currentParsed.origin} to ${nextParsed.origin}`,
            );
          }
          // Block cross-origin redirects carrying Authorization/Cookie credentials or a request body.
          if (hasSensitiveAuthHeader(currentHeaders) || currentBody !== undefined || currentMethod !== 'GET') {
            throw new Error(
              `Refused cross-origin HTTP ${response.status} redirect for authenticated or body-bearing request from ${currentParsed.origin} to ${nextParsed.origin}`,
            );
          }
        }

        // Per RFC 9110, 301/302/303 downgrade POST -> GET and drop request body.
        if (
          (response.status === 301 || response.status === 302 || response.status === 303) &&
          currentMethod !== 'GET'
        ) {
          currentMethod = 'GET';
          currentBody = undefined;
          deleteHeaderCaseInsensitive(currentHeaders, 'content-type');
        }

        currentUrl = nextParsed.toString();
        currentParsed = nextParsed;
        continue;
      }

      const text = await response.text();
      const latencyMs = Date.now() - started;
      let data: any;
      try {
        data = text ? JSON.parse(text) : {};
      } catch {
        data = undefined;
      }
      return {
        ok: response.ok,
        status: response.status,
        statusText: response.statusText,
        headers: response.headers,
        text,
        data,
        latencyMs,
      };
    }

    throw new Error(`Refused redirect: exceeded maximum of ${MAX_CLI_REDIRECTS} hops`);
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    throw new Error(redactSecrets(`Network request failed (${initialMethod} ${url}): ${msg}`, options.extraSecrets));
  } finally {
    clearTimeout(timer);
  }
}

export function extractApiError(
  res: CliHttpResponse,
  extraSecrets: readonly string[] = [],
): { code: string; message: string; fix?: string } {
  const errObj =
    res.data && typeof res.data === 'object' && res.data.error && typeof res.data.error === 'object'
      ? (res.data.error as Record<string, unknown>)
      : res.data && typeof res.data === 'object'
        ? (res.data as Record<string, unknown>)
        : {};
  const code =
    typeof errObj.code === 'string'
      ? errObj.code
      : typeof errObj.error === 'string'
        ? errObj.error
        : res.status === 401
          ? 'unauthorized'
          : `http_${res.status}`;
  const rawMessage =
    typeof errObj.message === 'string'
      ? errObj.message
      : typeof errObj.error_description === 'string'
        ? errObj.error_description
        : res.text.slice(0, 300) || res.statusText || `HTTP ${res.status}`;
  const fix =
    typeof errObj.fix === 'string'
      ? stripControlChars(redactSecrets(errObj.fix, extraSecrets), { keepNewlines: true })
      : undefined;
  return {
    code: stripControlChars(code),
    message: stripControlChars(redactSecrets(rawMessage, extraSecrets), { keepNewlines: true }),
    ...(fix ? { fix } : {}),
  };
}
