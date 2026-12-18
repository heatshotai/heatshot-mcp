/**
 * `@heatshotai/cli login`: OAuth 2.1 PKCE (S256) loopback flow (with RFC 7591 Dynamic Client Registration
 * when `--client-id` is not explicitly supplied) with automatic RFC 8628 Device Authorization Grant fallback
 * for headless/SSH/CI/non-TTY environments or browser launch failure.
 * Stores credentials atomically (mode 0600) and NEVER prints raw tokens or device codes (HI-148).
 */

import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import http from 'node:http';
import {
  DEFAULT_AUTH_URL,
  getCredentialsPath,
  maskSecret,
  redactSecrets,
  resolveApiUrl,
  stripControlChars,
  validateServiceUrl,
  writeRedactedJson,
  writeRedactedLine,
  writeStoredCredentials,
} from './auth-store.js';
import { cliFetchJson, extractApiError } from './http.js';
import { type CliCommand, type CliCommandContext, lastOption, parseArgs } from './types.js';

export const DEFAULT_DEVICE_CLIENT_ID = 'heatshot-cli';
export const DEFAULT_SCOPE = 'openid profile email offline_access';
const DEVICE_GRANT_TYPE = 'urn:ietf:params:oauth:grant-type:device_code';
const VALUE_FLAGS = new Set(['scope', 'client-id', 'resource', 'api-url', 'auth-url', 'home', 'timeout-s']);

export interface OAuthEndpoints {
  issuer: string;
  authorizationEndpoint: string;
  tokenEndpoint: string;
  deviceAuthorizationEndpoint: string;
  registrationEndpoint: string;
  authorizationResponseIssParameterSupported: boolean;
}

export interface LoginFlowSelection {
  flow: 'device_code' | 'pkce';
  reason: string;
}

class PkceLaunchError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PkceLaunchError';
  }
}

export function selectLoginFlow(
  booleans: Record<string, boolean>,
  env: NodeJS.ProcessEnv,
  isTTY: boolean,
): LoginFlowSelection {
  if (booleans.device) return { flow: 'device_code', reason: 'explicit --device flag' };
  if (booleans.pkce) return { flow: 'pkce', reason: 'explicit --pkce flag' };
  if (env.CI === 'true' || env.CI === '1') return { flow: 'device_code', reason: 'CI environment detected' };
  if (env.SSH_CONNECTION || env.SSH_TTY) return { flow: 'device_code', reason: 'SSH session detected' };
  if (booleans['no-browser']) return { flow: 'device_code', reason: '--no-browser flag set' };
  if (!isTTY) return { flow: 'device_code', reason: 'non-TTY shell detected' };
  return { flow: 'pkce', reason: 'interactive local TTY session' };
}

export function createPkcePair(): { codeVerifier: string; codeChallenge: string; state: string } {
  const codeVerifier = crypto.randomBytes(32).toString('base64url');
  const codeChallenge = crypto.createHash('sha256').update(codeVerifier).digest('base64url');
  const state = crypto.randomBytes(24).toString('base64url');
  return { codeVerifier, codeChallenge, state };
}

/**
 * Build platform-safe browser launch command + argv with ZERO shell invocation.
 * On Windows, uses `rundll32.exe url.dll,FileProtocolHandler <url>` instead of `cmd /c start`
 * so `&` query separators are never interpreted by cmd.exe.
 */
export function buildBrowserLaunchSpec(
  url: string,
  platform: NodeJS.Platform = process.platform,
  customCmd?: string,
): { cmd: string; args: string[] } {
  const safeUrl = validateServiceUrl(url, 'Authorization URL');
  if (customCmd?.trim()) {
    return { cmd: customCmd.trim(), args: [safeUrl] };
  }
  if (platform === 'darwin') {
    return { cmd: 'open', args: [safeUrl] };
  }
  if (platform === 'win32') {
    return { cmd: 'rundll32.exe', args: ['url.dll,FileProtocolHandler', safeUrl] };
  }
  return { cmd: 'xdg-open', args: [safeUrl] };
}

function safeOAuthEndpoint(candidate: unknown, fallback: string): string {
  if (typeof candidate !== 'string' || !candidate.trim()) return fallback;
  try {
    return validateServiceUrl(candidate, 'OAuth endpoint');
  } catch {
    return fallback;
  }
}

function safeIssuer(candidate: unknown, authOrigin: string, fallback: string): string {
  if (typeof candidate !== 'string' || !candidate.trim()) return fallback;
  try {
    const validated = validateServiceUrl(candidate, 'OAuth issuer');
    if (new URL(validated).origin !== authOrigin) {
      return fallback;
    }
    return validated;
  } catch {
    return fallback;
  }
}

async function discoverEndpoints(authUrl: string): Promise<OAuthEndpoints> {
  const base = validateServiceUrl(authUrl, 'Auth URL');
  const authOrigin = new URL(base).origin;
  const fallback: OAuthEndpoints = {
    issuer: `${base}/api/auth`,
    authorizationEndpoint: `${base}/api/auth/oauth2/authorize`,
    tokenEndpoint: `${base}/api/auth/oauth2/token`,
    deviceAuthorizationEndpoint: `${base}/api/auth/oauth2/device/code`,
    registrationEndpoint: `${base}/api/auth/oauth2/register`,
    authorizationResponseIssParameterSupported: false,
  };
  try {
    const res = await cliFetchJson(`${base}/.well-known/oauth-authorization-server`, {
      method: 'GET',
      timeoutMs: 5_000,
    });
    if (res.ok && res.data && typeof res.data === 'object') {
      const d = res.data as Record<string, unknown>;
      return {
        issuer: safeIssuer(d.issuer, authOrigin, fallback.issuer),
        authorizationEndpoint: safeOAuthEndpoint(d.authorization_endpoint, fallback.authorizationEndpoint),
        tokenEndpoint: safeOAuthEndpoint(d.token_endpoint, fallback.tokenEndpoint),
        deviceAuthorizationEndpoint: safeOAuthEndpoint(
          d.device_authorization_endpoint,
          fallback.deviceAuthorizationEndpoint,
        ),
        registrationEndpoint: safeOAuthEndpoint(d.registration_endpoint, fallback.registrationEndpoint),
        authorizationResponseIssParameterSupported: d.authorization_response_iss_parameter_supported === true,
      };
    }
  } catch {
    // Fall back cleanly to standard Heatshot OAuth endpoints.
  }
  return fallback;
}

async function registerDynamicClient(
  registrationEndpoint: string,
  redirectUri: string,
  scope: string,
): Promise<string> {
  const res = await cliFetchJson(registrationEndpoint, {
    method: 'POST',
    body: {
      client_name: 'Heatshot CLI',
      redirect_uris: [redirectUri],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
      scope,
    },
    timeoutMs: 10_000,
  });
  if (!res.ok || !res.data || typeof res.data !== 'object' || typeof res.data.client_id !== 'string' || !res.data.client_id.trim()) {
    const err = extractApiError(res);
    throw new Error(`Dynamic client registration failed (${err.code}): ${err.message}`);
  }
  return res.data.client_id.trim();
}

function launchBrowser(url: string, env: NodeJS.ProcessEnv): Promise<void> {
  return new Promise((resolve, reject) => {
    const customCmd = env.HEATSHOT_CLI_BROWSER_CMD?.trim();
    if (customCmd === 'FAIL') {
      reject(new PkceLaunchError('Browser launch unavailable'));
      return;
    }

    let spec: { cmd: string; args: string[] };
    try {
      spec = buildBrowserLaunchSpec(url, process.platform, customCmd);
    } catch (error) {
      reject(new PkceLaunchError(error instanceof Error ? error.message : String(error)));
      return;
    }

    try {
      const child = spawn(spec.cmd, spec.args, {
        stdio: 'ignore',
        detached: process.platform === 'win32',
        shell: false,
        env,
      });
      if (process.platform === 'win32') child.unref();
      let settled = false;
      const timer = setTimeout(() => done(), 1_500);
      timer.unref();
      const done = (err?: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (err) reject(new PkceLaunchError(err.message));
        else resolve();
      };
      child.once('error', (err) => done(err));
      child.once('exit', (code) => {
        if (code === 0 || code === null) done();
        else done(new Error(`Browser launcher exited with code ${code}`));
      });
    } catch (error) {
      reject(new PkceLaunchError(error instanceof Error ? error.message : String(error)));
    }
  });
}

function timingSafeEqualString(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

interface TokenSuccess {
  access_token: string;
  refresh_token?: string;
  expires_in?: number;
  scope?: string;
  token_type?: string;
}

async function runPkceFlow(
  endpoints: OAuthEndpoints,
  explicitClientId: string | undefined,
  scope: string,
  resourceUrl: string,
  timeoutMs: number,
  ctx: CliCommandContext,
): Promise<{ token: TokenSuccess; clientId: string; registeredDynamically: boolean }> {
  const { codeVerifier, codeChallenge, state } = createPkcePair();
  const secrets = [codeVerifier, state];

  const setup = await new Promise<{
    server: http.Server;
    port: number;
    waitForCode: Promise<{ code: string; iss?: string }>;
    rejectCode: (err: Error) => void;
  }>((resolveSetup, rejectSetup) => {
    let settled = false;
    let resolveFn!: (val: { code: string; iss?: string }) => void;
    let rejectFn!: (err: Error) => void;
    const waitForCode = new Promise<{ code: string; iss?: string }>((res, rej) => {
      resolveFn = (v) => {
        if (settled) return;
        settled = true;
        res(v);
      };
      rejectFn = (e) => {
        if (settled) return;
        settled = true;
        rej(e);
      };
    });

    const server = http.createServer((req, res) => {
      try {
        const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
        if (reqUrl.pathname !== '/callback') {
          res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
          res.end('Not found');
          return;
        }

        // Security: ALWAYS verify `state` (timing-safe) BEFORE acting on `?error=` or `?code=`.
        const returnedState = reqUrl.searchParams.get('state') || '';
        if (!returnedState || !timingSafeEqualString(returnedState, state)) {
          res.writeHead(400, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
          res.end('Invalid state');
          return;
        }

        // RFC 9207: verify `iss` when present, and REQUIRE `iss` when discovery advertises support.
        const iss = reqUrl.searchParams.get('iss') || undefined;
        if (endpoints.authorizationResponseIssParameterSupported && !iss) {
          res.writeHead(400, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
          res.end('Missing iss parameter');
          rejectFn(new Error('invalid_issuer: OAuth callback missing required iss parameter (RFC 9207)'));
          return;
        }
        if (iss && endpoints.issuer && iss !== endpoints.issuer) {
          res.writeHead(400, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
          res.end('Issuer mismatch');
          rejectFn(
            new Error(
              `invalid_issuer: OAuth issuer mismatch (expected ${endpoints.issuer}, got ${stripControlChars(iss)})`,
            ),
          );
          return;
        }

        const errParam = reqUrl.searchParams.get('error');
        if (errParam) {
          const cleanErr = stripControlChars(errParam);
          const cleanDesc = stripControlChars(reqUrl.searchParams.get('error_description') || cleanErr);
          res.writeHead(400, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
          res.end('<!doctype html><html><body><h1>Sign-in denied</h1><p>You may close this window.</p></body></html>');
          rejectFn(new Error(`${cleanErr}: ${cleanDesc}`));
          return;
        }

        const code = reqUrl.searchParams.get('code') || '';
        if (!code) {
          res.writeHead(400, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
          res.end('Missing authorization code');
          rejectFn(new Error('invalid_callback: missing authorization code'));
          return;
        }

        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
        res.end('<!doctype html><html><body><h1>Heatshot CLI signed in</h1><p>You may close this window.</p></body></html>');
        resolveFn({ code, iss });
      } catch (err) {
        rejectFn(err instanceof Error ? err : new Error(String(err)));
      }
    });

    server.once('error', (err) => rejectSetup(new PkceLaunchError(err.message)));
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (!addr || typeof addr === 'string') {
        server.close();
        rejectSetup(new PkceLaunchError('Failed to bind loopback callback server'));
        return;
      }
      resolveSetup({ server, port: addr.port, waitForCode, rejectCode: rejectFn });
    });
  });

  const { server, port, waitForCode, rejectCode } = setup;
  waitForCode.catch(() => {});

  const redirectUri = `http://127.0.0.1:${port}/callback`;

  // ONE ref'd timeout handler: rejects promise FIRST so the event loop stays alive to format/return
  // the error cleanly (never silently exiting 0!), THEN closes the loopback server.
  const timeoutTimer = setTimeout(() => {
    rejectCode(new Error('pkce_timeout: timed out waiting for browser OAuth callback'));
    server.close();
  }, timeoutMs);

  try {
    let clientId = explicitClientId?.trim() || '';
    let registeredDynamically = false;
    if (!clientId) {
      clientId = await registerDynamicClient(endpoints.registrationEndpoint, redirectUri, scope);
      registeredDynamically = true;
    }

    const authTarget = new URL(endpoints.authorizationEndpoint);
    authTarget.searchParams.set('response_type', 'code');
    authTarget.searchParams.set('client_id', clientId);
    authTarget.searchParams.set('redirect_uri', redirectUri);
    authTarget.searchParams.set('scope', scope);
    authTarget.searchParams.set('state', state);
    authTarget.searchParams.set('code_challenge', codeChallenge);
    authTarget.searchParams.set('code_challenge_method', 'S256');
    authTarget.searchParams.set('resource', resourceUrl);

    await launchBrowser(authTarget.toString(), ctx.env);
    const { code } = await waitForCode;
    secrets.push(code);

    const form = new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      redirect_uri: redirectUri,
      client_id: clientId,
      code_verifier: codeVerifier,
      resource: resourceUrl,
    });
    const tokenRes = await cliFetchJson(endpoints.tokenEndpoint, {
      method: 'POST',
      formBody: form,
      timeoutMs: 15_000,
      extraSecrets: secrets,
    });
    if (!tokenRes.ok || !tokenRes.data?.access_token) {
      const err = extractApiError(tokenRes, secrets);
      throw new Error(`${err.code}: ${err.message}`);
    }
    return { token: tokenRes.data as TokenSuccess, clientId, registeredDynamically };
  } finally {
    clearTimeout(timeoutTimer);
    server.close();
  }
}

async function sleep(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

async function runDeviceFlow(
  endpoints: OAuthEndpoints,
  clientId: string,
  scope: string,
  resourceUrl: string,
  timeoutMs: number,
  ctx: CliCommandContext,
): Promise<{ token: TokenSuccess; userCode: string; verificationUri: string; polls: number; slowDownCount: number }> {
  const startForm = new URLSearchParams({
    client_id: clientId,
    scope,
    resource: resourceUrl,
  });
  const startRes = await cliFetchJson(endpoints.deviceAuthorizationEndpoint, {
    method: 'POST',
    formBody: startForm,
    timeoutMs: 15_000,
  });
  if (!startRes.ok || !startRes.data || typeof startRes.data !== 'object') {
    const err = extractApiError(startRes);
    throw new Error(`device_auth_failed: ${err.code}: ${err.message}`);
  }

  const d = startRes.data as Record<string, unknown>;
  const deviceCode = typeof d.device_code === 'string' ? d.device_code : '';
  const userCode = typeof d.user_code === 'string' ? stripControlChars(d.user_code) : '';
  const rawUri =
    typeof d.verification_uri_complete === 'string' && d.verification_uri_complete
      ? d.verification_uri_complete
      : typeof d.verification_uri === 'string'
        ? d.verification_uri
        : '';
  const verificationUri = stripControlChars(rawUri);
  const expiresInSec = typeof d.expires_in === 'number' && d.expires_in > 0 ? d.expires_in : 600;
  const serverIntervalSec = typeof d.interval === 'number' && d.interval >= 0 ? d.interval : 5;

  if (!deviceCode || !userCode || !verificationUri) {
    throw new Error('invalid_device_response: device authorization response was missing required RFC 8628 fields');
  }

  const secrets = [deviceCode];
  const noticeStream = ctx.flags.json ? ctx.stderr : ctx.stdout;
  writeRedactedLine(noticeStream, `Open ${verificationUri} and enter code: ${userCode}`, secrets);

  const slowDownStepMs =
    ctx.env.HEATSHOT_CLI_SLOW_DOWN_STEP_MS !== undefined && Number.isFinite(Number(ctx.env.HEATSHOT_CLI_SLOW_DOWN_STEP_MS))
      ? Math.max(10, Number(ctx.env.HEATSHOT_CLI_SLOW_DOWN_STEP_MS))
      : 5_000;

  let intervalMs = Math.max(10, Math.round(serverIntervalSec * 1_000));
  const deadline = Date.now() + Math.min(timeoutMs, expiresInSec * 1_000);
  let polls = 0;
  let slowDownCount = 0;

  while (Date.now() < deadline) {
    await sleep(intervalMs);
    polls += 1;

    const pollForm = new URLSearchParams({
      grant_type: DEVICE_GRANT_TYPE,
      device_code: deviceCode,
      client_id: clientId,
      resource: resourceUrl,
    });
    const pollRes = await cliFetchJson(endpoints.tokenEndpoint, {
      method: 'POST',
      formBody: pollForm,
      timeoutMs: 15_000,
      extraSecrets: secrets,
    });

    if (pollRes.ok && pollRes.data && typeof pollRes.data.access_token === 'string') {
      return {
        token: pollRes.data as TokenSuccess,
        userCode,
        verificationUri,
        polls,
        slowDownCount,
      };
    }

    const oauthError =
      pollRes.data && typeof pollRes.data === 'object'
        ? stripControlChars(String((pollRes.data as Record<string, unknown>).error ?? ''))
        : '';
    if (oauthError === 'authorization_pending') {
      continue;
    }
    if (oauthError === 'slow_down') {
      slowDownCount += 1;
      intervalMs += slowDownStepMs;
      continue;
    }
    if (oauthError === 'expired_token') {
      throw new Error('expired_token: device authorization code expired before approval');
    }
    if (oauthError === 'access_denied') {
      throw new Error('access_denied: authorization request was denied by the user');
    }
    const err = extractApiError(pollRes, secrets);
    throw new Error(`${err.code}: ${err.message}`);
  }

  throw new Error('expired_token: timed out waiting for device approval');
}

export const loginCommand: CliCommand = {
  name: 'login',
  summary: 'Authenticate the CLI via browser PKCE (with RFC 7591 DCR) and automatic RFC 8628 Device Flow fallback',
  usage:
    'heatshot login [--device] [--pkce] [--scope <scopes>] [--client-id <id>] [--resource <url>] [--auth-url <url>] [--dry-run] [--json]',
  async run(ctx: CliCommandContext): Promise<number> {
    const parsed = parseArgs(ctx.args, VALUE_FLAGS);
    if (ctx.flags.help || parsed.booleans.help) {
      if (ctx.flags.json) {
        writeRedactedJson(ctx.stdout, {
          ok: true,
          command: 'login',
          data: { usage: loginCommand.usage, summary: loginCommand.summary },
        });
      } else {
        writeRedactedLine(ctx.stdout, `Usage: ${loginCommand.usage}`);
        writeRedactedLine(ctx.stdout, '');
        writeRedactedLine(ctx.stdout, loginCommand.summary);
      }
      return 0;
    }

    const homeDir = lastOption(parsed, 'home');
    let authUrl: string;
    let apiUrl: string;
    let resourceUrl: string;
    try {
      authUrl = validateServiceUrl(
        lastOption(parsed, 'auth-url') ?? ctx.flags.authUrl ?? ctx.env.HEATSHOT_AUTH_URL ?? DEFAULT_AUTH_URL,
        'Auth URL',
      );
      apiUrl = resolveApiUrl(
        { apiUrl: lastOption(parsed, 'api-url') ?? ctx.flags.apiUrl },
        ctx.env,
        homeDir ? { homeDir } : undefined,
      );
      resourceUrl = validateServiceUrl(
        lastOption(parsed, 'resource') ?? ctx.env.HEATSHOT_MCP_URL ?? `${apiUrl}/mcp`,
        'Resource URL',
      );
    } catch (error) {
      const msg = stripControlChars(error instanceof Error ? error.message : String(error));
      if (ctx.flags.json) {
        writeRedactedJson(ctx.stdout, {
          ok: false,
          command: 'login',
          error: { code: 'invalid_argument', message: msg },
        });
      } else {
        writeRedactedLine(ctx.stderr, `[heatshot login] ${msg}`);
      }
      return 2;
    }

    const explicitClientId = lastOption(parsed, 'client-id') ?? ctx.env.HEATSHOT_CLI_CLIENT_ID;
    const deviceClientId = explicitClientId?.trim() || DEFAULT_DEVICE_CLIENT_ID;
    const scope = lastOption(parsed, 'scope') ?? DEFAULT_SCOPE;
    const timeoutSecRaw = Number(lastOption(parsed, 'timeout-s') ?? '300');
    const timeoutMs = Number.isFinite(timeoutSecRaw) && timeoutSecRaw > 0 ? timeoutSecRaw * 1_000 : 300_000;

    const selection = selectLoginFlow(parsed.booleans, ctx.env, ctx.isTTY);
    const credsPath = getCredentialsPath(ctx.env, homeDir ? { homeDir } : undefined);

    if (ctx.flags.dryRun) {
      const plan = {
        dry_run: true,
        flow: selection.flow,
        reason: selection.reason,
        is_tty: ctx.isTTY,
        auth_url: authUrl,
        api_url: apiUrl,
        resource: resourceUrl,
        client_id: selection.flow === 'pkce' && !explicitClientId ? 'dynamic (RFC 7591)' : deviceClientId,
        scope,
        registration_endpoint: `${authUrl}/api/auth/oauth2/register`,
        device_authorization_endpoint: `${authUrl}/api/auth/oauth2/device/code`,
        authorization_endpoint: `${authUrl}/api/auth/oauth2/authorize`,
        token_endpoint: `${authUrl}/api/auth/oauth2/token`,
        credentials_path: credsPath,
      };
      if (ctx.flags.json) {
        writeRedactedJson(ctx.stdout, { ok: true, command: 'login', data: plan });
      } else {
        writeRedactedLine(ctx.stdout, `Heatshot login dry-run: flow=${plan.flow} (${plan.reason})`);
        writeRedactedLine(ctx.stdout, `  auth_url: ${plan.auth_url}`);
        writeRedactedLine(ctx.stdout, `  resource: ${plan.resource}`);
        writeRedactedLine(ctx.stdout, `  scope: ${plan.scope}`);
        writeRedactedLine(ctx.stdout, `  credentials_path: ${plan.credentials_path}`);
      }
      return 0;
    }

    const endpoints = await discoverEndpoints(authUrl);
    let activeFlow: 'pkce' | 'device_code' = selection.flow;
    let fallbackReason: string | undefined;
    let token: TokenSuccess;
    let extraMeta: Record<string, unknown> = {};

    try {
      if (activeFlow === 'pkce') {
        try {
          const pkceOut = await runPkceFlow(endpoints, explicitClientId, scope, resourceUrl, timeoutMs, ctx);
          token = pkceOut.token;
          extraMeta = {
            client_id: pkceOut.clientId,
            registered_dynamically: pkceOut.registeredDynamically,
          };
        } catch (pkceError) {
          // Automatically fall back to RFC 8628 Device Flow when local loopback/browser launch is unavailable.
          // Do NOT mask callback timeout, user denial, or issuer/state errors behind a second wait.
          if (!(pkceError instanceof PkceLaunchError)) {
            throw pkceError;
          }
          fallbackReason = stripControlChars(redactSecrets(pkceError.message));
          activeFlow = 'device_code';
          const noticeStream = ctx.flags.json ? ctx.stderr : ctx.stdout;
          writeRedactedLine(
            noticeStream,
            `Browser PKCE unavailable (${fallbackReason}); falling back to RFC 8628 device flow.`,
          );
          const deviceOut = await runDeviceFlow(endpoints, deviceClientId, scope, resourceUrl, timeoutMs, ctx);
          token = deviceOut.token;
          extraMeta = { polls: deviceOut.polls, slow_down_count: deviceOut.slowDownCount };
        }
      } else {
        const deviceOut = await runDeviceFlow(endpoints, deviceClientId, scope, resourceUrl, timeoutMs, ctx);
        token = deviceOut.token;
        extraMeta = { polls: deviceOut.polls, slow_down_count: deviceOut.slowDownCount };
      }
    } catch (error) {
      const msg = stripControlChars(redactSecrets(error instanceof Error ? error.message : String(error)));
      const colonIdx = msg.indexOf(':');
      const code = colonIdx > 0 && /^[a-z0-9_]+$/i.test(msg.slice(0, colonIdx)) ? msg.slice(0, colonIdx) : 'login_failed';
      if (ctx.flags.json) {
        writeRedactedJson(ctx.stdout, {
          ok: false,
          command: 'login',
          error: { code, message: msg },
        });
      } else {
        writeRedactedLine(ctx.stderr, `[heatshot login] ${msg}`);
      }
      return 1;
    }

    const secrets = [token.access_token, ...(token.refresh_token ? [token.refresh_token] : [])];
    const expiresAt =
      typeof token.expires_in === 'number' && token.expires_in > 0
        ? new Date(Date.now() + token.expires_in * 1_000).toISOString()
        : undefined;

    const saved = writeStoredCredentials(
      {
        access_token: token.access_token,
        ...(token.refresh_token ? { refresh_token: token.refresh_token } : {}),
        ...(expiresAt ? { expires_at: expiresAt } : {}),
        scope: token.scope ?? scope,
        auth_url: authUrl,
        api_url: apiUrl,
        auth_method: activeFlow,
      },
      ctx.env,
      homeDir ? { homeDir } : undefined,
    );

    const summary = {
      authenticated: true,
      method: activeFlow,
      ...(fallbackReason ? { fallback_from: 'pkce', fallback_reason: fallbackReason } : {}),
      token_preview: maskSecret(token.access_token),
      has_refresh_token: Boolean(token.refresh_token),
      scope: token.scope ?? scope,
      resource: resourceUrl,
      ...(expiresAt ? { expires_at: expiresAt } : {}),
      credentials_path: saved.path,
      ...extraMeta,
    };

    if (ctx.flags.json) {
      writeRedactedJson(ctx.stdout, { ok: true, command: 'login', data: summary }, secrets);
    } else {
      writeRedactedLine(
        ctx.stdout,
        `Signed in via ${activeFlow}. Credentials saved (mode 0600) to ${saved.path}.`,
        secrets,
      );
    }
    return 0;
  },
};
