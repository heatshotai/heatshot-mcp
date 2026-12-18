/**
 * `@heatshotai/cli simulate`: direct non-interactive REST CLI command calling
 * `POST /v1/simulate/visit` with optional `--wait` polling of `GET /v1/jobs/{id}?answer=text`.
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

const VALUE_FLAGS = new Set([
  'url',
  'survey-id',
  'local-survey-upload-id',
  'viewports',
  'preset',
  'goal',
  'panel',
  'overlays',
  'max-seconds',
  'page-type',
  'renders',
  'priorities',
  'poll-ms',
  'timeout-s',
  'api-url',
  'auth-url',
  'home',
]);

async function sleep(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

export const simulateCommand: CliCommand = {
  name: 'simulate',
  summary: 'Run a simulated human visit via POST /v1/simulate/visit (with optional --wait job polling)',
  usage:
    'heatshot simulate [<url>] [--url <url>] [--survey-id <id>] [--local-survey-upload-id <id>] [--viewports desktop,mobile] [--preset <name>] [--goal <text>] [--wait] [--dry-run] [--json]',
  async run(ctx: CliCommandContext): Promise<number> {
    const parsed = parseArgs(ctx.args, VALUE_FLAGS);
    if (ctx.flags.help || parsed.booleans.help) {
      if (ctx.flags.json) {
        writeRedactedJson(ctx.stdout, {
          ok: true,
          command: 'simulate',
          data: { usage: simulateCommand.usage, summary: simulateCommand.summary },
        });
      } else {
        writeRedactedLine(ctx.stdout, `Usage: ${simulateCommand.usage}`);
        writeRedactedLine(ctx.stdout, '');
        writeRedactedLine(ctx.stdout, simulateCommand.summary);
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
          command: 'simulate',
          error: { code: 'invalid_argument', message: msg },
        });
      } else {
        writeRedactedLine(ctx.stderr, `[heatshot simulate] ${msg}`);
      }
      return 2;
    }
    const auth = await resolveAuthHeader(ctx.env, homeDir ? { homeDir } : undefined);
    const extraSecrets = auth ? [auth.header, auth.header.replace(/^Bearer\s+/i, '')] : [];

    const url = lastOption(parsed, 'url') ?? parsed.positional[0];
    const surveyId = lastOption(parsed, 'survey-id');
    const localSurveyUploadId = lastOption(parsed, 'local-survey-upload-id');
    const sourceCount = [url, surveyId, localSurveyUploadId].filter(Boolean).length;
    if (sourceCount !== 1) {
      const error = {
        code: 'invalid_argument',
        message: 'Provide exactly one source: <url>, --url, --survey-id, or --local-survey-upload-id.',
      };
      if (ctx.flags.json) writeRedactedJson(ctx.stdout, { ok: false, command: 'simulate', error }, extraSecrets);
      else writeRedactedLine(ctx.stderr, `[heatshot simulate] ${error.message}`, extraSecrets);
      return 2;
    }

    const body: Record<string, unknown> = {
      ...(url ? { url } : {}),
      ...(surveyId ? { survey_id: surveyId } : {}),
      ...(localSurveyUploadId ? { local_survey_upload_id: localSurveyUploadId } : {}),
      renders: lastOption(parsed, 'renders') ?? 'none',
      answer: 'text',
    };

    const rawVps = lastOption(parsed, 'viewports');
    if (rawVps) {
      body.viewports = rawVps
        .split(',')
        .map((v) => v.trim())
        .filter(Boolean);
    } else if (!localSurveyUploadId) {
      body.viewports = ['desktop', 'mobile'];
    }

    const preset = lastOption(parsed, 'preset');
    if (preset) body.preset = preset;
    const goal = lastOption(parsed, 'goal');
    if (goal) body.goal = { text: goal };
    const panelRaw = lastOption(parsed, 'panel');
    if (panelRaw && Number.isFinite(Number(panelRaw))) body.panel = Number(panelRaw);
    const overlays = lastOption(parsed, 'overlays');
    if (overlays) body.overlays = overlays;
    const maxSecondsRaw = lastOption(parsed, 'max-seconds');
    if (maxSecondsRaw && Number.isFinite(Number(maxSecondsRaw))) body.max_seconds = Number(maxSecondsRaw);
    const pageType = lastOption(parsed, 'page-type');
    if (pageType) body.page_type = pageType;

    const rawPriorities = lastOption(parsed, 'priorities');
    if (rawPriorities) {
      try {
        body.priorities = JSON.parse(rawPriorities);
      } catch (err) {
        const error = {
          code: 'invalid_argument',
          message: `--priorities must be valid JSON: ${err instanceof Error ? err.message : String(err)}`,
        };
        if (ctx.flags.json) writeRedactedJson(ctx.stdout, { ok: false, command: 'simulate', error }, extraSecrets);
        else writeRedactedLine(ctx.stderr, `[heatshot simulate] ${error.message}`, extraSecrets);
        return 2;
      }
    }

    const wait = Boolean(parsed.booleans.wait);
    if (ctx.flags.dryRun) {
      const plan = {
        dry_run: true,
        method: 'POST',
        url: `${apiUrl}/v1/simulate/visit`,
        wait,
        authenticated: Boolean(auth),
        auth_source: auth?.source ?? 'none',
        body,
      };
      if (ctx.flags.json) writeRedactedJson(ctx.stdout, { ok: true, command: 'simulate', data: plan }, extraSecrets);
      else writeRedactedLine(ctx.stdout, `Dry-run: POST ${plan.url} (wait=${wait})`, extraSecrets);
      return 0;
    }

    if (!auth) {
      const error = {
        code: 'unauthorized',
        message: 'No Heatshot credentials found.',
        fix: 'Run `heatshot login` or set HEATSHOT_API_KEY.',
      };
      if (ctx.flags.json) writeRedactedJson(ctx.stdout, { ok: false, command: 'simulate', error }, extraSecrets);
      else writeRedactedLine(ctx.stderr, `[heatshot simulate] ${error.message} ${error.fix}`, extraSecrets);
      return 1;
    }

    try {
      const res = await cliFetchJson(`${apiUrl}/v1/simulate/visit`, {
        method: 'POST',
        headers: { authorization: auth.header },
        body,
        timeoutMs: 120_000,
        extraSecrets,
      });
      if (!res.ok) {
        const error = extractApiError(res, extraSecrets);
        if (ctx.flags.json) writeRedactedJson(ctx.stdout, { ok: false, command: 'simulate', error }, extraSecrets);
        else writeRedactedLine(ctx.stderr, `[heatshot simulate] ${error.code}: ${error.message}`, extraSecrets);
        return 1;
      }

      let finalData: any = res.data ?? {};
      const status = typeof finalData.status === 'string' ? finalData.status : '';
      const jobId = typeof finalData.job_id === 'string' ? finalData.job_id : '';

      if (wait && jobId && status !== 'done' && status !== 'completed' && status !== 'failed') {
        const pollMsOverride = lastOption(parsed, 'poll-ms');
        const pollMsDefault =
          pollMsOverride !== undefined && Number.isFinite(Number(pollMsOverride))
            ? Math.max(10, Number(pollMsOverride))
            : undefined;
        const timeoutSecRaw = Number(lastOption(parsed, 'timeout-s') ?? '180');
        const deadline = Date.now() + (Number.isFinite(timeoutSecRaw) && timeoutSecRaw > 0 ? timeoutSecRaw : 180) * 1_000;

        while (Date.now() < deadline) {
          const delayMs =
            pollMsDefault ??
            Math.max(50, Math.min(10_000, Math.round(Number(finalData.poll_after_s ?? 2) * 1_000)));
          await sleep(delayMs);

          const jobRes = await cliFetchJson(`${apiUrl}/v1/jobs/${encodeURIComponent(jobId)}?answer=text`, {
            method: 'GET',
            headers: { authorization: auth.header },
            timeoutMs: 30_000,
            extraSecrets,
          });
          if (!jobRes.ok) {
            const error = extractApiError(jobRes, extraSecrets);
            if (ctx.flags.json) writeRedactedJson(ctx.stdout, { ok: false, command: 'simulate', error }, extraSecrets);
            else writeRedactedLine(ctx.stderr, `[heatshot simulate] ${error.code}: ${error.message}`, extraSecrets);
            return 1;
          }
          finalData = jobRes.data ?? {};
          const jobStatus = typeof finalData.status === 'string' ? finalData.status : '';
          if (jobStatus === 'done' || jobStatus === 'completed') break;
          if (jobStatus === 'failed' || jobStatus === 'error') {
            const error = {
              code: 'simulation_failed',
              message:
                typeof finalData.error === 'string'
                  ? finalData.error
                  : typeof finalData.error?.message === 'string'
                    ? finalData.error.message
                    : 'Simulation job failed',
            };
            if (ctx.flags.json) writeRedactedJson(ctx.stdout, { ok: false, command: 'simulate', error }, extraSecrets);
            else writeRedactedLine(ctx.stderr, `[heatshot simulate] ${error.code}: ${error.message}`, extraSecrets);
            return 1;
          }
        }
      }

      const cleanData = scrubSecrets(finalData, extraSecrets);
      if (ctx.flags.json) {
        writeRedactedJson(ctx.stdout, { ok: true, command: 'simulate', data: cleanData }, extraSecrets);
      } else if (typeof cleanData?.text === 'string') {
        writeRedactedLine(ctx.stdout, cleanData.text, extraSecrets);
      } else if (typeof cleanData?.result?.text === 'string') {
        writeRedactedLine(ctx.stdout, cleanData.result.text, extraSecrets);
      } else {
        writeRedactedJson(ctx.stdout, cleanData, extraSecrets);
      }
      return 0;
    } catch (err) {
      const error = { code: 'request_failed', message: err instanceof Error ? err.message : String(err) };
      if (ctx.flags.json) writeRedactedJson(ctx.stdout, { ok: false, command: 'simulate', error }, extraSecrets);
      else writeRedactedLine(ctx.stderr, `[heatshot simulate] ${error.message}`, extraSecrets);
      return 1;
    }
  },
};
