/**
 * `@heatshotai/cli credits`: fetches current account credits via `GET /v1/credits`
 * with zero secret leakage.
 */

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

export const creditsCommand: CliCommand = {
  name: 'credits',
  summary: 'Check Heatshot account credits via GET /v1/credits',
  usage: 'heatshot credits [--api-url <url>] [--home <dir>] [--dry-run] [--json]',
  async run(ctx: CliCommandContext): Promise<number> {
    const parsed = parseArgs(ctx.args, VALUE_FLAGS);
    if (ctx.flags.help || parsed.booleans.help) {
      if (ctx.flags.json) {
        writeRedactedJson(ctx.stdout, {
          ok: true,
          command: 'credits',
          data: { usage: creditsCommand.usage, summary: creditsCommand.summary },
        });
      } else {
        writeRedactedLine(ctx.stdout, `Usage: ${creditsCommand.usage}`);
        writeRedactedLine(ctx.stdout, '');
        writeRedactedLine(ctx.stdout, creditsCommand.summary);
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
          command: 'credits',
          error: { code: 'invalid_argument', message: msg },
        });
      } else {
        writeRedactedLine(ctx.stderr, `[heatshot credits] ${msg}`);
      }
      return 2;
    }
    const auth = await resolveAuthHeader(ctx.env, homeDir ? { homeDir } : undefined);
    const extraSecrets = auth ? [auth.header, auth.header.replace(/^Bearer\s+/i, '')] : [];

    if (ctx.flags.dryRun) {
      const plan = {
        dry_run: true,
        method: 'GET',
        url: `${apiUrl}/v1/credits`,
        authenticated: Boolean(auth),
        auth_source: auth?.source ?? 'none',
      };
      if (ctx.flags.json) writeRedactedJson(ctx.stdout, { ok: true, command: 'credits', data: plan }, extraSecrets);
      else writeRedactedLine(ctx.stdout, `Dry-run: GET ${plan.url}`, extraSecrets);
      return 0;
    }

    if (!auth) {
      const error = {
        code: 'unauthorized',
        message: 'No Heatshot credentials found.',
        fix: 'Run `heatshot login` or set HEATSHOT_API_KEY.',
      };
      if (ctx.flags.json) writeRedactedJson(ctx.stdout, { ok: false, command: 'credits', error }, extraSecrets);
      else writeRedactedLine(ctx.stderr, `[heatshot credits] ${error.message} ${error.fix}`, extraSecrets);
      return 1;
    }

    try {
      const res = await cliFetchJson(`${apiUrl}/v1/credits`, {
        method: 'GET',
        headers: { authorization: auth.header },
        timeoutMs: 15_000,
        extraSecrets,
      });
      if (!res.ok) {
        const error = extractApiError(res, extraSecrets);
        if (ctx.flags.json) writeRedactedJson(ctx.stdout, { ok: false, command: 'credits', error }, extraSecrets);
        else writeRedactedLine(ctx.stderr, `[heatshot credits] ${error.code}: ${error.message}`, extraSecrets);
        return 1;
      }

      const cleanData = scrubSecrets(res.data ?? {}, extraSecrets);
      if (ctx.flags.json) {
        writeRedactedJson(ctx.stdout, { ok: true, command: 'credits', data: cleanData }, extraSecrets);
      } else {
        const remaining = cleanData.remaining ?? cleanData.balance ?? cleanData.credits ?? 'unknown';
        const plan = cleanData.plan ?? 'unknown';
        writeRedactedLine(ctx.stdout, `Heatshot credits: remaining=${remaining} (plan=${plan})`, extraSecrets);
      }
      return 0;
    } catch (err) {
      const error = { code: 'request_failed', message: err instanceof Error ? err.message : String(err) };
      if (ctx.flags.json) writeRedactedJson(ctx.stdout, { ok: false, command: 'credits', error }, extraSecrets);
      else writeRedactedLine(ctx.stderr, `[heatshot credits] ${error.message}`, extraSecrets);
      return 1;
    }
  },
};
