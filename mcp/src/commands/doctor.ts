/**
 * `@heatshotai/cli doctor`: checks API reachability (`/v1/health`), credential validity (`/v1/whoami`),
 * account credits (`/v1/credits`), and local Chrome/Playwright readiness without leaking secrets.
 */

import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import {
  resolveApiUrl,
  resolveAuthHeader,
  scrubSecrets,
  writeRedactedJson,
  writeRedactedLine,
} from './auth-store.js';
import { cliFetchJson, extractApiError } from './http.js';
import { type CliCommand, type CliCommandContext, lastOption, parseArgs } from './types.js';

const VALUE_FLAGS = new Set(['api-url', 'auth-url', 'home']);
const CHROME_CANDIDATES = ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser', 'chrome'];

function findExecutableInPath(names: readonly string[], envPath: string | undefined): string | null {
  if (!envPath) return null;
  const dirs = envPath.split(path.delimiter).filter(Boolean);
  for (const dir of dirs) {
    for (const name of names) {
      const full = path.join(dir, name);
      try {
        fs.accessSync(full, fs.constants.X_OK);
        return full;
      } catch {
        // continue
      }
    }
  }
  return null;
}

function checkBrowserReadiness(env: NodeJS.ProcessEnv): {
  ready: boolean;
  chrome_path: string | null;
  playwright_installed: boolean;
  playwright_browsers_path: string | null;
} {
  const chromePath = findExecutableInPath(CHROME_CANDIDATES, env.PATH);
  let playwrightInstalled = false;
  try {
    const req = createRequire(import.meta.url);
    req.resolve('playwright-core');
    playwrightInstalled = true;
  } catch {
    try {
      const req = createRequire(import.meta.url);
      req.resolve('playwright');
      playwrightInstalled = true;
    } catch {
      playwrightInstalled = false;
    }
  }
  const browsersPath = env.PLAYWRIGHT_BROWSERS_PATH?.trim() || null;
  const hasPlaywrightBrowsersDir = Boolean(browsersPath && fs.existsSync(browsersPath));
  return {
    ready: Boolean(chromePath || (playwrightInstalled && hasPlaywrightBrowsersDir)),
    chrome_path: chromePath,
    playwright_installed: playwrightInstalled,
    playwright_browsers_path: hasPlaywrightBrowsersDir ? browsersPath : null,
  };
}

export const doctorCommand: CliCommand = {
  name: 'doctor',
  summary: 'Check Heatshot API reachability, credentials, credits, and local browser/Playwright readiness',
  usage: 'heatshot doctor [--api-url <url>] [--home <dir>] [--dry-run] [--json]',
  async run(ctx: CliCommandContext): Promise<number> {
    const parsed = parseArgs(ctx.args, VALUE_FLAGS);
    if (ctx.flags.help || parsed.booleans.help) {
      if (ctx.flags.json) {
        writeRedactedJson(ctx.stdout, {
          ok: true,
          command: 'doctor',
          data: { usage: doctorCommand.usage, summary: doctorCommand.summary },
        });
      } else {
        writeRedactedLine(ctx.stdout, `Usage: ${doctorCommand.usage}`);
        writeRedactedLine(ctx.stdout, '');
        writeRedactedLine(ctx.stdout, doctorCommand.summary);
      }
      return 0;
    }

    const homeDir = lastOption(parsed, 'home');
    let apiUrl: string;
    try {
      apiUrl = resolveApiUrl(
        { apiUrl: lastOption(parsed, 'api-url') ?? ctx.flags.apiUrl },
        ctx.env,
        homeDir ? { homeDir } : undefined,
      );
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      if (ctx.flags.json) {
        writeRedactedJson(ctx.stdout, {
          ok: false,
          command: 'doctor',
          error: { code: 'invalid_argument', message: msg },
        });
      } else {
        writeRedactedLine(ctx.stderr, `[heatshot doctor] ${msg}`);
      }
      return 2;
    }
    const auth = await resolveAuthHeader(ctx.env, homeDir ? { homeDir } : undefined);
    const extraSecrets = auth ? [auth.header, auth.header.replace(/^Bearer\s+/i, '')] : [];
    const browser = checkBrowserReadiness(ctx.env);

    if (ctx.flags.dryRun) {
      const data = {
        dry_run: true,
        api_url: apiUrl,
        is_tty: ctx.isTTY,
        checks: {
          api: { status: 'skipped', endpoint: `${apiUrl}/v1/health` },
          auth: {
            status: auth ? 'configured' : 'missing',
            source: auth?.source ?? 'none',
            token_type: auth?.tokenType ?? null,
            expired: auth?.expired ?? false,
          },
          credits: { status: 'skipped', endpoint: `${apiUrl}/v1/credits` },
          browser,
        },
      };
      if (ctx.flags.json) {
        writeRedactedJson(ctx.stdout, { ok: true, command: 'doctor', data }, extraSecrets);
      } else {
        writeRedactedLine(ctx.stdout, `Heatshot doctor (dry-run) -> ${apiUrl}`, extraSecrets);
        writeRedactedLine(ctx.stdout, `  auth: ${auth ? `configured (${auth.source})` : 'missing'}`, extraSecrets);
        writeRedactedLine(ctx.stdout, `  browser: ${browser.ready ? 'ready' : 'not detected'}`, extraSecrets);
      }
      return 0;
    }

    // 1. API reachability
    let apiCheck: Record<string, unknown>;
    try {
      const healthRes = await cliFetchJson(`${apiUrl}/v1/health`, {
        method: 'GET',
        timeoutMs: 10_000,
        extraSecrets,
      });
      apiCheck = {
        ok: healthRes.ok,
        status: healthRes.status,
        latency_ms: healthRes.latencyMs,
        ...(healthRes.ok ? {} : { error: extractApiError(healthRes, extraSecrets) }),
      };
    } catch (error) {
      apiCheck = {
        ok: false,
        status: 0,
        error: { code: 'unreachable', message: error instanceof Error ? error.message : String(error) },
      };
    }

    // 2. Credential validity via GET /v1/whoami
    let authCheck: Record<string, unknown>;
    if (!auth) {
      authCheck = {
        ok: false,
        authenticated: false,
        source: 'none',
        fix: 'Run `heatshot login` or set HEATSHOT_API_KEY.',
      };
    } else {
      try {
        const whoRes = await cliFetchJson(`${apiUrl}/v1/whoami`, {
          method: 'GET',
          headers: { authorization: auth.header },
          timeoutMs: 10_000,
          extraSecrets,
        });
        if (whoRes.ok) {
          const payload =
            whoRes.data && typeof whoRes.data === 'object' ? scrubSecrets(whoRes.data, extraSecrets) : {};
          authCheck = {
            ok: true,
            authenticated: true,
            source: auth.source,
            token_type: auth.tokenType,
            ...(payload.kind !== undefined ? { account_kind: payload.kind } : {}),
            ...(payload.account_kind !== undefined ? { account_kind: payload.account_kind } : {}),
            ...(payload.plan !== undefined ? { plan: payload.plan } : {}),
            ...(payload.scopes !== undefined ? { scopes: payload.scopes } : {}),
            ...(payload.user_id !== undefined ? { user_id: payload.user_id } : {}),
          };
        } else {
          authCheck = {
            ok: false,
            authenticated: false,
            source: auth.source,
            token_type: auth.tokenType,
            status: whoRes.status,
            error: extractApiError(whoRes, extraSecrets),
          };
        }
      } catch (error) {
        authCheck = {
          ok: false,
          authenticated: false,
          source: auth.source,
          error: { code: 'unreachable', message: error instanceof Error ? error.message : String(error) },
        };
      }
    }

    // 3. Credits via GET /v1/credits (only when authenticated)
    let creditsCheck: Record<string, unknown>;
    if (!authCheck.ok || !auth) {
      creditsCheck = { ok: false, skipped: true, reason: 'unauthenticated' };
    } else {
      try {
        const credRes = await cliFetchJson(`${apiUrl}/v1/credits`, {
          method: 'GET',
          headers: { authorization: auth.header },
          timeoutMs: 10_000,
          extraSecrets,
        });
        if (credRes.ok) {
          creditsCheck = {
            ok: true,
            status: credRes.status,
            ...(credRes.data && typeof credRes.data === 'object' ? scrubSecrets(credRes.data, extraSecrets) : {}),
          };
        } else {
          creditsCheck = {
            ok: false,
            status: credRes.status,
            error: extractApiError(credRes, extraSecrets),
          };
        }
      } catch (error) {
        creditsCheck = {
          ok: false,
          error: { code: 'unreachable', message: error instanceof Error ? error.message : String(error) },
        };
      }
    }

    const overallOk = Boolean(apiCheck.ok && authCheck.ok && creditsCheck.ok);
    const data = {
      api_url: apiUrl,
      is_tty: ctx.isTTY,
      checks: {
        api: apiCheck,
        auth: authCheck,
        credits: creditsCheck,
        browser,
      },
    };

    if (ctx.flags.json) {
      writeRedactedJson(ctx.stdout, { ok: overallOk, command: 'doctor', data }, extraSecrets);
    } else {
      writeRedactedLine(ctx.stdout, `Heatshot doctor (${apiUrl}): ${overallOk ? 'OK' : 'ISSUES FOUND'}`, extraSecrets);
      writeRedactedLine(ctx.stdout, `  api: ${apiCheck.ok ? `ok (${apiCheck.latency_ms}ms)` : 'FAIL'}`, extraSecrets);
      writeRedactedLine(
        ctx.stdout,
        `  auth: ${authCheck.ok ? `ok (${authCheck.source}, kind=${authCheck.account_kind ?? 'unknown'})` : `FAIL (${authCheck.source ?? 'none'})`}`,
        extraSecrets,
      );
      writeRedactedLine(
        ctx.stdout,
        `  credits: ${creditsCheck.ok ? 'ok' : creditsCheck.skipped ? 'skipped' : 'FAIL'}`,
        extraSecrets,
      );
      writeRedactedLine(
        ctx.stdout,
        `  browser: ${browser.ready ? `ready (${browser.chrome_path ?? 'playwright'})` : 'not detected (optional for local capture)'}`,
        extraSecrets,
      );
    }

    return overallOk ? 0 : 1;
  },
};
