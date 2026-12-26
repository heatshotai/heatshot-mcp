/**
 * `@heatshotai/cli simulate`: direct non-interactive REST CLI command calling
 * `POST /v1/simulate/visit` with optional `--wait` polling of `GET /v1/jobs/{id}?answer=text`,
 * OR `--interactive` running the unified `heatshot-runner/1` Capture-on-Miss interactive client
 * (`POST /v1/sessions` -> `POST /v1/sessions/{id}/states`) with the 3-tier branch reset ladder
 * and T3 `safe_ui_only` + non-GET network mutation shield (E-020 S-257).
 */

import fs from 'node:fs';
import path from 'node:path';

import {
  resolveApiUrl,
  resolveAuthHeader,
  scrubSecrets,
  writeRedactedJson,
  writeRedactedLine,
} from './auth-store.js';
import {
  LocalCaptureError,
  parseHeaderFlags,
  recordSecretHeaderValues,
  recordStorageStateSecrets,
} from './capture-local.js';
import { cliFetchJson, extractApiError } from './http.js';
import { runInteractiveSession, RUNNER_PROTOCOL } from './runner.js';
import { enforceSafetyPolicy, SafetyPolicyError } from './safety.js';
import { type CliCommand, type CliCommandContext, lastOption, parseArgs } from './types.js';

const VALUE_FLAGS = new Set([
  'url',
  'survey-id',
  'local-survey-upload-id',
  'viewports',
  'preset',
  'goal',
  'persona',
  'panel',
  'overlays',
  'survey-mode',
  'max-seconds',
  'page-type',
  'renders',
  'priorities',
  'poll-ms',
  'timeout-s',
  'api-url',
  'auth-url',
  'home',
  // Interactive runner (heatshot-runner/1, E-020 S-257)
  'branches',
  'explore',
  'max-states',
  'max-depth',
  'max-onnx-frames',
  'max-clicks-per-state',
  'max-explore-wall-s',
  'storage-state',
  'header',
  'mask',
]);

function parseBoundedIntOpt(
  raw: string | undefined,
  flag: string,
  def: number,
  lo: number,
  hi: number,
): { value?: number; error?: { code: string; message: string; fix: string } } {
  if (raw === undefined) return { value: def };
  const n = Number(raw);
  if (!Number.isInteger(n) || n < lo || n > hi) {
    return {
      error: {
        code: 'invalid_argument',
        message: `--${flag} must be an integer between ${lo} and ${hi} (got "${raw}").`,
        fix: `Pass --${flag} as an integer in [${lo}, ${hi}] (default ${def}).`,
      },
    };
  }
  return { value: n };
}

function parseBranchesList(rawValues: readonly string[] | undefined): string[] {
  if (!rawValues || rawValues.length === 0) return [];
  const out: string[] = [];
  for (const raw of rawValues) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    if (trimmed.startsWith('[')) {
      try {
        const arr = JSON.parse(trimmed);
        if (Array.isArray(arr)) {
          for (const item of arr) {
            if (typeof item === 'string' && item.trim()) out.push(item.trim());
          }
          continue;
        }
      } catch {
        // fall through to comma split
      }
    }
    for (const part of trimmed.split(',')) {
      const p = part.trim();
      if (p) out.push(p);
    }
  }
  return out;
}

function parseMaskSelectors(rawValues: readonly string[] | undefined): {
  selectors?: string[];
  error?: { code: string; message: string; fix: string };
} {
  if (!rawValues || rawValues.length === 0) return { selectors: [] };
  const out: string[] = [];
  for (const raw of rawValues) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    if (trimmed.startsWith('[')) {
      try {
        const arr = JSON.parse(trimmed);
        if (!Array.isArray(arr) || !arr.every((x) => typeof x === 'string')) {
          return {
            error: {
              code: 'invalid_argument',
              message: '--mask JSON value must be an array of CSS selector strings.',
              fix: `Example: --mask '.secret-field' or --mask '[".secret-field", "#token"]'`,
            },
          };
        }
        for (const s of arr) {
          if (s.trim()) out.push(s.trim());
        }
        continue;
      } catch (err) {
        return {
          error: {
            code: 'invalid_argument',
            message: `--mask JSON parse error: ${err instanceof Error ? err.message : String(err)}`,
            fix: `Pass a CSS selector string or valid JSON array of selectors.`,
          },
        };
      }
    }
    out.push(trimmed);
  }
  return { selectors: out };
}

async function runInteractiveSimulate(
  ctx: CliCommandContext,
  parsed: ReturnType<typeof parseArgs>,
  apiUrl: string,
  auth: Awaited<ReturnType<typeof resolveAuthHeader>>,
  extraSecrets: string[],
): Promise<number> {
  const emitError = (error: { code: string; message: string; fix?: string }, code: 1 | 2): number => {
    if (ctx.flags.json) {
      writeRedactedJson(ctx.stdout, { ok: false, command: 'simulate', error }, extraSecrets);
    } else {
      writeRedactedLine(ctx.stderr, `[heatshot simulate] ${error.code}: ${error.message}`, extraSecrets);
      if (error.fix) writeRedactedLine(ctx.stderr, `Fix: ${error.fix}`, extraSecrets);
    }
    return code;
  };

  const rawHeaders = parsed.options.header ?? [];
  recordSecretHeaderValues(extraSecrets, rawHeaders);

  const rawStorageStateEarly = lastOption(parsed, 'storage-state');
  if (rawStorageStateEarly) {
    recordStorageStateSecrets(extraSecrets, path.resolve(ctx.cwd, rawStorageStateEarly));
  }

  const headerRes = parseHeaderFlags(rawHeaders);
  if (headerRes.error) return emitError(headerRes.error, 2);
  const headersMap = headerRes.headers!;

  const target = lastOption(parsed, 'url') ?? parsed.positional[0];
  if (!target || !target.trim()) {
    return emitError(
      {
        code: 'invalid_argument',
        message: '--interactive requires a target <url> or local .html file path.',
        fix: 'Example: heatshot simulate http://localhost:3000 --interactive --explore safe_controls --json',
      },
      2,
    );
  }
  if (lastOption(parsed, 'survey-id') || lastOption(parsed, 'local-survey-upload-id')) {
    return emitError(
      {
        code: 'invalid_argument',
        message: '--interactive cannot be combined with --survey-id or --local-survey-upload-id.',
        fix: 'Pass a live URL or local .html file path with --interactive.',
      },
      2,
    );
  }

  let resolvedTarget = target.trim();
  if (/^https?:\/\//i.test(resolvedTarget)) {
    try {
      new URL(resolvedTarget);
    } catch {
      return emitError(
        {
          code: 'invalid_argument',
          message: `Invalid target URL: ${resolvedTarget}`,
          fix: 'Pass a valid http(s):// URL or local .html file path.',
        },
        2,
      );
    }
  } else {
    const abs = path.resolve(ctx.cwd, resolvedTarget);
    if (!fs.existsSync(abs)) {
      return emitError(
        {
          code: 'invalid_argument',
          message: `No such local file: ${resolvedTarget}`,
          fix: 'Pass an http(s):// URL or an existing local .html file path.',
        },
        2,
      );
    }
    resolvedTarget = abs;
  }

  const rawVps = lastOption(parsed, 'viewports');
  const vpList = rawVps
    ? [...new Set(rawVps.split(',').map((v) => v.trim().toLowerCase()).filter(Boolean))]
    : ['desktop'];
  if (!vpList.length || vpList.some((v) => v !== 'desktop' && v !== 'mobile')) {
    return emitError(
      {
        code: 'invalid_argument',
        message: `--viewports must contain only 'desktop' and/or 'mobile' (got "${rawVps ?? ''}").`,
        fix: 'Use --viewports desktop, --viewports mobile, or --viewports desktop,mobile.',
      },
      2,
    );
  }
  const viewports = vpList as Array<'desktop' | 'mobile'>;

  const branches = parseBranchesList(parsed.options.branches);
  const rawExplore = lastOption(parsed, 'explore');
  let explore: 'none' | 'safe_controls';
  if (rawExplore === undefined) {
    explore = branches.length > 0 ? 'none' : 'safe_controls';
  } else if (rawExplore === 'none' || rawExplore === 'safe_controls') {
    explore = rawExplore;
  } else {
    return emitError(
      {
        code: 'invalid_argument',
        message: `--explore must be 'none' or 'safe_controls' (got "${rawExplore}").`,
        fix: 'Pass --explore none or --explore safe_controls.',
      },
      2,
    );
  }

  const maxStatesRes = parseBoundedIntOpt(lastOption(parsed, 'max-states'), 'max-states', 12, 1, 20);
  if (maxStatesRes.error) return emitError(maxStatesRes.error, 2);

  const maxDepthRes = parseBoundedIntOpt(lastOption(parsed, 'max-depth'), 'max-depth', 2, 0, 3);
  if (maxDepthRes.error) return emitError(maxDepthRes.error, 2);

  const maxWallRes = parseBoundedIntOpt(
    lastOption(parsed, 'max-explore-wall-s'),
    'max-explore-wall-s',
    60,
    1,
    120,
  );
  if (maxWallRes.error) return emitError(maxWallRes.error, 2);

  const rawMaxOnnx = lastOption(parsed, 'max-onnx-frames');
  const onnxCap = viewports.length === 1 && viewports[0] === 'mobile' ? 120 : 96;
  const maxOnnxRes =
    rawMaxOnnx !== undefined
      ? parseBoundedIntOpt(rawMaxOnnx, 'max-onnx-frames', Math.min(60, onnxCap), 1, onnxCap)
      : { value: undefined };
  if (maxOnnxRes.error) return emitError(maxOnnxRes.error, 2);

  const rawMaxClicks = lastOption(parsed, 'max-clicks-per-state');
  const maxClicksRes =
    rawMaxClicks !== undefined
      ? parseBoundedIntOpt(rawMaxClicks, 'max-clicks-per-state', 4, 1, 6)
      : { value: 4 };
  if (maxClicksRes.error) return emitError(maxClicksRes.error, 2);

  const maskRes = parseMaskSelectors(parsed.options.mask);
  if (maskRes.error) return emitError(maskRes.error, 2);
  const maskSelectors = maskRes.selectors!;

  let storageStatePath: string | undefined;
  const rawStorageState = lastOption(parsed, 'storage-state');
  if (rawStorageState) {
    storageStatePath = path.resolve(ctx.cwd, rawStorageState);
    if (!fs.existsSync(storageStatePath)) {
      return emitError(
        {
          code: 'invalid_argument',
          message: `No such --storage-state file: ${rawStorageState}`,
          fix: 'Pass a valid Playwright storage-state JSON file path.',
        },
        2,
      );
    }
  }

  const allowReadPost = Boolean(parsed.booleans['allow-read-post']);
  const allowDangerousSelectors = Boolean(parsed.booleans['allow-dangerous-selectors']);
  const allowNoSandbox = Boolean(parsed.booleans['no-sandbox']);
  const goal = lastOption(parsed, 'goal');
  const persona = lastOption(parsed, 'persona');

  // Enforce T3 safety policy upfront (e.g. --allow-read-post is strictly localhost-only!)
  try {
    enforceSafetyPolicy({
      runnerKind: 'cli',
      safetyMode: 'safe_ui_only',
      allowDangerousSelectors,
      allowReadPost,
      targetUrl: /^https?:\/\//i.test(resolvedTarget) ? resolvedTarget : null,
    });
  } catch (err) {
    if (err instanceof SafetyPolicyError) {
      return emitError(
        {
          code: err.code,
          message: err.message,
          fix:
            err.code === 'read_post_localhost_only'
              ? '--allow-read-post is permitted strictly on http(s)://127.0.0.1, localhost, or [::1].'
              : 'Keep safety_mode="safe_ui_only".',
        },
        2,
      );
    }
    throw err;
  }

  if (ctx.flags.dryRun) {
    const plan = {
      dry_run: true,
      interactive: true,
      protocol: RUNNER_PROTOCOL,
      method: 'POST',
      url: `${apiUrl}/v1/sessions`,
      target: resolvedTarget,
      viewports,
      safety_mode: 'safe_ui_only',
      explore,
      branches,
      max_states: maxStatesRes.value,
      max_depth: maxDepthRes.value,
      max_explore_wall_s: maxWallRes.value,
      allow_read_post: allowReadPost,
      allow_dangerous_selectors: allowDangerousSelectors,
      storage_state: storageStatePath ?? null,
      header_names: Object.keys(headersMap),
      mask_selectors: maskSelectors,
      ...(goal ? { goal } : {}),
      ...(persona ? { persona } : {}),
      authenticated: Boolean(auth),
      auth_source: auth?.source ?? 'none',
    };
    if (ctx.flags.json) {
      writeRedactedJson(ctx.stdout, { ok: true, command: 'simulate', data: plan }, extraSecrets);
    } else {
      writeRedactedLine(
        ctx.stdout,
        `Dry-run: interactive ${RUNNER_PROTOCOL} on ${resolvedTarget} (${viewports.join(', ')}, explore=${explore}, max_states=${maxStatesRes.value})`,
        extraSecrets,
      );
    }
    return 0;
  }

  if (!auth) {
    return emitError(
      {
        code: 'unauthorized',
        message: 'No Heatshot credentials found.',
        fix: 'Run `heatshot login` or set HEATSHOT_API_KEY.',
      },
      1,
    );
  }

  try {
    const result = await runInteractiveSession({
      target: resolvedTarget,
      apiUrl,
      authHeader: auth.header,
      viewports,
      branches,
      explore,
      maxStates: maxStatesRes.value,
      maxDepth: maxDepthRes.value,
      maxOnnxFrames: maxOnnxRes.value,
      maxClicksPerState: maxClicksRes.value,
      maxExploreWallS: maxWallRes.value,
      goal,
      persona,
      storageStatePath,
      headers: headersMap,
      maskSelectors,
      allowReadPost,
      allowDangerousSelectors,
      allowNoSandbox,
      dwellProbe: !parsed.booleans['no-dwell-probe'],
      usePlayClock: !parsed.booleans['no-play-clock'],
      extraSecrets,
      env: ctx.env,
      cwd: ctx.cwd,
      log: ctx.flags.json ? undefined : (line) => writeRedactedLine(ctx.stderr, `[heatshot simulate] ${line}`, extraSecrets),
    });

    const cleanResult = scrubSecrets(result, extraSecrets);
    if (ctx.flags.json) {
      writeRedactedJson(ctx.stdout, { ok: true, command: 'simulate', data: cleanResult }, extraSecrets);
    } else {
      const t = cleanResult.telemetry;
      writeRedactedLine(
        ctx.stdout,
        `Interactive simulation ${cleanResult.status} (session=${cleanResult.session_id}, states=${cleanResult.states_captured}, blocked_mutations=${cleanResult.blocked_mutations.length}, resets=T1:${t.tier1_hits}/T2:${t.tier2_hits}/T3:${t.tier3_hits}, wall=${cleanResult.wall_s}s)`,
        extraSecrets,
      );
      if (cleanResult.simulation_id) {
        writeRedactedLine(ctx.stdout, `simulation_id: ${cleanResult.simulation_id}`, extraSecrets);
      }
    }
    return 0;
  } catch (err) {
    if (err instanceof LocalCaptureError || err instanceof SafetyPolicyError) {
      return emitError(
        {
          code: err.code,
          message: err.message,
          ...('fix' in err && err.fix ? { fix: err.fix } : {}),
        },
        1,
      );
    }
    return emitError(
      {
        code: 'interactive_runner_failed',
        message: err instanceof Error ? err.message : String(err),
      },
      1,
    );
  }
}

async function sleep(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

export const simulateCommand: CliCommand = {
  name: 'simulate',
  summary:
    'Run a simulated human visit via POST /v1/simulate/visit (or --interactive heatshot-runner/1 state-graph exploration)',
  usage:
    'heatshot simulate [<url>] [--url <url>] [--interactive [--branches "<csv>"] [--explore none|safe_controls] [--max-states 12] [--max-depth 2] [--max-explore-wall-s 60] [--storage-state <file>] [--header "Name: Value"] [--mask "<sel>"] [--allow-read-post] [--allow-dangerous-selectors] [--no-sandbox]] [--survey-id <id>] [--local-survey-upload-id <id>] [--viewports desktop,mobile] [--survey-mode dynamic|static] [--preset <name>] [--goal <text>] [--wait] [--dry-run] [--json]',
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

    if (parsed.booleans.interactive) {
      return runInteractiveSimulate(ctx, parsed, apiUrl, auth, extraSecrets);
    }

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
    const surveyMode = lastOption(parsed, 'survey-mode');
    if (surveyMode !== undefined) {
      if (surveyMode !== 'dynamic' && surveyMode !== 'static') {
        const error = {
          code: 'invalid_argument',
          message: `--survey-mode must be 'dynamic' or 'static' (got '${surveyMode}').`,
        };
        if (ctx.flags.json) writeRedactedJson(ctx.stdout, { ok: false, command: 'simulate', error }, extraSecrets);
        else writeRedactedLine(ctx.stderr, `[heatshot simulate] ${error.message}`, extraSecrets);
        return 2;
      }
      body.survey_mode = surveyMode;
    }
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
