/**
 * `@heatshotai/cli analyze`: direct non-interactive REST CLI command calling
 * `POST /v1/analyze-url` (for live web pages) or `POST /v1/analyze` (for images / uploads / local files).
 */

import fs from 'node:fs';
import {
  resolveApiUrl,
  resolveAuthHeader,
  scrubSecrets,
  writeRedactedJson,
  writeRedactedLine,
} from './auth-store.js';
import { cliFetchJson, extractApiError } from './http.js';
import { type CliCommand, type CliCommandContext, lastOption, parseArgs } from './types.js';

const MAX_LOCAL_IMAGE_BYTES = 15 * 1024 * 1024;
const VALUE_FLAGS = new Set([
  'url',
  'image-url',
  'upload-id',
  'file',
  'viewport',
  'viewports',
  'content-type',
  'max-screens',
  'renders',
  'priorities',
  'api-url',
  'auth-url',
  'home',
]);

function isHttpUrl(value: string): boolean {
  return /^https?:\/\//i.test(value.trim());
}

export const analyzeCommand: CliCommand = {
  name: 'analyze',
  summary: 'Run attention analysis on a public URL, image URL, upload ID, or local screenshot file',
  usage:
    'heatshot analyze [<url-or-file>] [--url <url>] [--image-url <url>] [--upload-id <id>] [--file <path>] [--viewports desktop,mobile] [--content-type web] [--over-time] [--dry-run] [--json]',
  async run(ctx: CliCommandContext): Promise<number> {
    const parsed = parseArgs(ctx.args, VALUE_FLAGS);
    if (ctx.flags.help || parsed.booleans.help) {
      if (ctx.flags.json) {
        writeRedactedJson(ctx.stdout, {
          ok: true,
          command: 'analyze',
          data: { usage: analyzeCommand.usage, summary: analyzeCommand.summary },
        });
      } else {
        writeRedactedLine(ctx.stdout, `Usage: ${analyzeCommand.usage}`);
        writeRedactedLine(ctx.stdout, '');
        writeRedactedLine(ctx.stdout, analyzeCommand.summary);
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
          command: 'analyze',
          error: { code: 'invalid_argument', message: msg },
        });
      } else {
        writeRedactedLine(ctx.stderr, `[heatshot analyze] ${msg}`);
      }
      return 2;
    }
    const auth = await resolveAuthHeader(ctx.env, homeDir ? { homeDir } : undefined);
    const extraSecrets = auth ? [auth.header, auth.header.replace(/^Bearer\s+/i, '')] : [];

    let pageUrl = lastOption(parsed, 'url');
    const imageUrl = lastOption(parsed, 'image-url');
    const uploadId = lastOption(parsed, 'upload-id');
    let filePath = lastOption(parsed, 'file');

    const positional = parsed.positional[0];
    if (positional && !pageUrl && !imageUrl && !uploadId && !filePath) {
      if (isHttpUrl(positional)) pageUrl = positional;
      else filePath = positional;
    }

    const inputCount = [pageUrl, imageUrl, uploadId, filePath].filter(Boolean).length;
    if (inputCount !== 1) {
      const error = {
        code: 'invalid_argument',
        message: 'Provide exactly one target: <url>, --url, --image-url, --upload-id, or --file <path>.',
      };
      if (ctx.flags.json) writeRedactedJson(ctx.stdout, { ok: false, command: 'analyze', error }, extraSecrets);
      else writeRedactedLine(ctx.stderr, `[heatshot analyze] ${error.message}`, extraSecrets);
      return 2;
    }

    let priorities: unknown;
    const rawPriorities = lastOption(parsed, 'priorities');
    if (rawPriorities) {
      try {
        priorities = JSON.parse(rawPriorities);
      } catch (err) {
        const error = {
          code: 'invalid_argument',
          message: `--priorities must be valid JSON: ${err instanceof Error ? err.message : String(err)}`,
        };
        if (ctx.flags.json) writeRedactedJson(ctx.stdout, { ok: false, command: 'analyze', error }, extraSecrets);
        else writeRedactedLine(ctx.stderr, `[heatshot analyze] ${error.message}`, extraSecrets);
        return 2;
      }
    }

    const renders = lastOption(parsed, 'renders') ?? 'none';
    const overTime = Boolean(parsed.booleans['over-time']);

    let endpoint: string;
    let body: Record<string, unknown>;
    let dryRunBody: Record<string, unknown>;

    if (pageUrl) {
      endpoint = '/v1/analyze-url';
      const rawVps = lastOption(parsed, 'viewports') ?? lastOption(parsed, 'viewport');
      const viewports = rawVps
        ? rawVps
            .split(',')
            .map((v) => v.trim())
            .filter(Boolean)
        : ['desktop', 'mobile'];
      const maxScreensRaw = Number(lastOption(parsed, 'max-screens') ?? '2');
      body = {
        url: pageUrl,
        viewports,
        max_screens: Number.isFinite(maxScreensRaw) && maxScreensRaw > 0 ? maxScreensRaw : 2,
        renders,
        answer: 'text',
        ...(overTime ? { over_time: true } : {}),
        ...(priorities !== undefined ? { priorities } : {}),
      };
      dryRunBody = body;
    } else {
      endpoint = '/v1/analyze';
      const contentType = lastOption(parsed, 'content-type') ?? 'web';
      const viewport = lastOption(parsed, 'viewport');
      body = {
        content_type: contentType,
        renders,
        answer: 'text',
        ...(viewport ? { viewport } : {}),
        ...(overTime ? { over_time: true } : {}),
        ...(priorities !== undefined ? { priorities } : {}),
      };
      if (imageUrl) {
        body.image_url = imageUrl;
        dryRunBody = body;
      } else if (uploadId) {
        body.upload_id = uploadId;
        dryRunBody = body;
      } else {
        try {
          const stat = fs.statSync(filePath!);
          if (!stat.isFile()) throw new Error(`Not a regular file: ${filePath}`);
          if (stat.size > MAX_LOCAL_IMAGE_BYTES) {
            throw new Error(`File exceeds ${MAX_LOCAL_IMAGE_BYTES} byte limit (${stat.size} bytes)`);
          }
          const b64 = fs.readFileSync(filePath!).toString('base64');
          body.image_b64 = b64;
          dryRunBody = { ...body, image_b64: `<base64 ${stat.size} bytes>` };
        } catch (err) {
          const error = {
            code: 'file_error',
            message: err instanceof Error ? err.message : String(err),
          };
          if (ctx.flags.json) writeRedactedJson(ctx.stdout, { ok: false, command: 'analyze', error }, extraSecrets);
          else writeRedactedLine(ctx.stderr, `[heatshot analyze] ${error.message}`, extraSecrets);
          return 2;
        }
      }
    }

    if (ctx.flags.dryRun) {
      const plan = {
        dry_run: true,
        method: 'POST',
        url: `${apiUrl}${endpoint}`,
        authenticated: Boolean(auth),
        auth_source: auth?.source ?? 'none',
        body: dryRunBody,
      };
      if (ctx.flags.json) writeRedactedJson(ctx.stdout, { ok: true, command: 'analyze', data: plan }, extraSecrets);
      else writeRedactedLine(ctx.stdout, `Dry-run: POST ${plan.url} (${JSON.stringify(dryRunBody)})`, extraSecrets);
      return 0;
    }

    if (!auth) {
      const error = {
        code: 'unauthorized',
        message: 'No Heatshot credentials found.',
        fix: 'Run `heatshot login` or set HEATSHOT_API_KEY.',
      };
      if (ctx.flags.json) writeRedactedJson(ctx.stdout, { ok: false, command: 'analyze', error }, extraSecrets);
      else writeRedactedLine(ctx.stderr, `[heatshot analyze] ${error.message} ${error.fix}`, extraSecrets);
      return 1;
    }

    try {
      const res = await cliFetchJson(`${apiUrl}${endpoint}`, {
        method: 'POST',
        headers: { authorization: auth.header },
        body,
        timeoutMs: 120_000,
        extraSecrets,
      });
      if (!res.ok) {
        const error = extractApiError(res, extraSecrets);
        if (ctx.flags.json) writeRedactedJson(ctx.stdout, { ok: false, command: 'analyze', error }, extraSecrets);
        else writeRedactedLine(ctx.stderr, `[heatshot analyze] ${error.code}: ${error.message}`, extraSecrets);
        return 1;
      }

      const cleanData = scrubSecrets(res.data ?? {}, extraSecrets);
      if (ctx.flags.json) {
        writeRedactedJson(ctx.stdout, { ok: true, command: 'analyze', data: cleanData }, extraSecrets);
      } else if (typeof cleanData?.text === 'string') {
        writeRedactedLine(ctx.stdout, cleanData.text, extraSecrets);
      } else {
        writeRedactedJson(ctx.stdout, cleanData, extraSecrets);
      }
      return 0;
    } catch (err) {
      const error = { code: 'request_failed', message: err instanceof Error ? err.message : String(err) };
      if (ctx.flags.json) writeRedactedJson(ctx.stdout, { ok: false, command: 'analyze', error }, extraSecrets);
      else writeRedactedLine(ctx.stderr, `[heatshot analyze] ${error.message}`, extraSecrets);
      return 1;
    }
  },
};
