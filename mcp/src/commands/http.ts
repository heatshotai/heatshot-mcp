/**
 * Lightweight stdlib HTTP helper for `@heatshotai/cli` REST commands.
 * Uses Node 22+ `fetch` with timeouts and HI-148 secret redaction on every error.
 */

import { redactSecrets, stripControlChars } from './auth-store.js';

export interface CliHttpResponse {
  ok: boolean;
  status: number;
  statusText: string;
  headers: Headers;
  text: string;
  data: any;
  latencyMs: number;
}

export async function cliFetchJson(
  url: string,
  options: {
    method?: 'GET' | 'POST';
    headers?: Record<string, string>;
    body?: unknown;
    formBody?: URLSearchParams;
    timeoutMs?: number;
    extraSecrets?: readonly string[];
  } = {},
): Promise<CliHttpResponse> {
  const method = options.method ?? 'GET';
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

  try {
    const response = await fetch(url, {
      method,
      headers,
      body: rawBody,
      signal: controller.signal,
    });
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
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    throw new Error(redactSecrets(`Network request failed (${method} ${url}): ${msg}`, options.extraSecrets));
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
