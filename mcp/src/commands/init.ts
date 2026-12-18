/**
 * `@heatshotai/cli init`: non-interactive cross-agent MCP configuration installer.
 * Detects and atomically updates (temp file + rename, `.bak` backup on modification, symlink-preserving)
 * all 6 clients:
 *   1. claude  — ~/.claude.json (`mcpServers.heatshot = { type: "http", url }`)
 *   2. codex   — ~/.codex/config.toml (`[mcp_servers.heatshot]` with `url = "..."`)
 *   3. cursor  — ~/.cursor/mcp.json (`mcpServers.heatshot = { url }`)
 *   4. muse    — ~/.config/muse/settings.json (MANDATORY `"schema_version": 1` + `mcp_servers.heatshot`)
 *   5. grok    — ~/.config/grok/config.toml (`[mcp_servers.heatshot]` with `url = "..."`)
 *   6. devin   — ~/.config/devin/mcp_config.json (`mcpServers.heatshot = { url }`)
 *
 * Security (HI-148): NEVER emits full raw user config files in JSON or text dry-run output.
 * Dry-run diffs and previews are scoped strictly to the Heatshot entry/section.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  DEFAULT_MCP_URL,
  validateServiceUrl,
  writeRedactedJson,
  writeRedactedLine,
} from './auth-store.js';
import { upsertHeatshotToml } from './toml.js';
import { type CliCommand, type CliCommandContext, lastOption, parseArgs } from './types.js';

export { upsertHeatshotToml } from './toml.js';

export type ClientId = 'claude' | 'codex' | 'cursor' | 'muse' | 'grok' | 'devin';

export const ALL_CLIENTS: readonly ClientId[] = ['claude', 'codex', 'cursor', 'muse', 'grok', 'devin'];

interface TransformOutput {
  next: string;
  changed: boolean;
  heatshotBefore: string | null;
  heatshotAfter: string;
}

interface ClientSpec {
  id: ClientId;
  label: string;
  format: 'json' | 'toml';
  configPath: (homeDir: string) => string;
  detectPaths: (homeDir: string) => string[];
  transform: (existing: string | null, mcpUrl: string) => TransformOutput;
}

export interface ClientInitResult {
  client: ClientId;
  label: string;
  path: string;
  format: 'json' | 'toml';
  detected: boolean;
  status: 'create' | 'update' | 'unchanged' | 'error';
  applied: boolean;
  backupPath?: string;
  heatshotBefore: string | null;
  heatshotAfter: string | null;
  diff: string;
  error?: string;
}

const VALUE_FLAGS = new Set(['client', 'home', 'url', 'api-url', 'auth-url']);

export function validateMcpUrl(raw: string): string {
  return validateServiceUrl(raw, 'MCP URL');
}

function parseJsonObject(existing: string | null, fileLabel: string): Record<string, unknown> {
  if (existing === null || existing.trim() === '') return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(existing);
  } catch (error) {
    throw new Error(`Existing ${fileLabel} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`Existing ${fileLabel} must be a top-level JSON object`);
  }
  return parsed as Record<string, unknown>;
}

const MASKED_MAP_KEYS = new Set(['headers', 'http_headers', 'env']);

/**
 * Recursively mask EVERY value under `headers`, `http_headers`, and `env` objects inside a Heatshot
 * entry before serializing `heatshotBefore` / `heatshotAfter` / scoped diffs, so arbitrary custom
 * headers or non-`hsk_` tokens in a pre-existing `heatshot` entry are never echoed in dry-run output.
 */
function maskEntryHeadersAndEnv(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => maskEntryHeadersAndEnv(item));
  }
  if (!value || typeof value !== 'object') {
    return value;
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (MASKED_MAP_KEYS.has(k.toLowerCase())) {
      if (v && typeof v === 'object' && !Array.isArray(v)) {
        const maskedMap: Record<string, unknown> = {};
        for (const innerKey of Object.keys(v as Record<string, unknown>)) {
          maskedMap[innerKey] = '[REDACTED]';
        }
        out[k] = maskedMap;
      } else {
        out[k] = '[REDACTED]';
      }
    } else {
      out[k] = maskEntryHeadersAndEnv(v);
    }
  }
  return out;
}

function updateStandardMcpServersJson(
  existing: string | null,
  fileLabel: string,
  entry: Record<string, unknown>,
): TransformOutput {
  const doc = parseJsonObject(existing, fileLabel);
  const rawServers = doc.mcpServers;
  if (rawServers !== undefined && (!rawServers || typeof rawServers !== 'object' || Array.isArray(rawServers))) {
    throw new Error(`Existing ${fileLabel} has a non-object "mcpServers" field`);
  }
  const servers: Record<string, unknown> = { ...((rawServers as Record<string, unknown>) ?? {}) };
  const prevEntry = servers.heatshot;
  const heatshotBefore =
    prevEntry !== undefined
      ? JSON.stringify({ mcpServers: { heatshot: maskEntryHeadersAndEnv(prevEntry) } }, null, 2) + '\n'
      : null;
  const heatshotAfter =
    JSON.stringify({ mcpServers: { heatshot: maskEntryHeadersAndEnv(entry) } }, null, 2) + '\n';

  const nextDoc = { ...doc, mcpServers: { ...servers, heatshot: entry } };
  const next = JSON.stringify(nextDoc, null, 2) + '\n';
  const sameEntry =
    existing !== null &&
    prevEntry !== undefined &&
    JSON.stringify(prevEntry) === JSON.stringify(entry);
  if (sameEntry) {
    return { next: existing, changed: false, heatshotBefore, heatshotAfter };
  }
  return { next, changed: existing !== next, heatshotBefore, heatshotAfter };
}

function updateMuseSettingsJson(existing: string | null, mcpUrl: string): TransformOutput {
  const doc = parseJsonObject(existing, 'Meta Muse Code settings.json');
  const rawServers = doc.mcp_servers;
  if (rawServers !== undefined && (!rawServers || typeof rawServers !== 'object' || Array.isArray(rawServers))) {
    throw new Error('Existing Meta Muse Code settings.json has a non-object "mcp_servers" field');
  }
  const servers: Record<string, unknown> = { ...((rawServers as Record<string, unknown>) ?? {}) };
  const entry = { transport: 'streamable_http', url: mcpUrl };
  const schemaVersion =
    typeof doc.schema_version === 'number' && Number.isInteger(doc.schema_version) && doc.schema_version >= 1
      ? doc.schema_version
      : 1;

  const prevEntry = servers.heatshot;
  const heatshotBefore =
    prevEntry !== undefined || doc.schema_version !== undefined
      ? JSON.stringify(
          {
            ...(doc.schema_version !== undefined ? { schema_version: doc.schema_version } : {}),
            ...(prevEntry !== undefined ? { mcp_servers: { heatshot: maskEntryHeadersAndEnv(prevEntry) } } : {}),
          },
          null,
          2,
        ) + '\n'
      : null;
  const heatshotAfter =
    JSON.stringify(
      {
        schema_version: schemaVersion,
        mcp_servers: { heatshot: maskEntryHeadersAndEnv(entry) },
      },
      null,
      2,
    ) + '\n';

  const nextDoc: Record<string, unknown> = {
    schema_version: schemaVersion,
    ...doc,
    mcp_servers: {
      ...servers,
      heatshot: entry,
    },
  };
  nextDoc.schema_version = schemaVersion;

  const next = JSON.stringify(nextDoc, null, 2) + '\n';
  const sameEntry =
    existing !== null &&
    doc.schema_version === schemaVersion &&
    servers.heatshot !== undefined &&
    JSON.stringify(servers.heatshot) === JSON.stringify(entry);
  if (sameEntry) {
    return { next: existing, changed: false, heatshotBefore, heatshotAfter };
  }
  return { next, changed: existing !== next, heatshotBefore, heatshotAfter };
}

export const CLIENT_SPECS: Record<ClientId, ClientSpec> = {
  claude: {
    id: 'claude',
    label: 'Claude Code',
    format: 'json',
    configPath: (h) => path.join(h, '.claude.json'),
    detectPaths: (h) => [path.join(h, '.claude.json'), path.join(h, '.claude')],
    transform: (existing, url) =>
      updateStandardMcpServersJson(existing, '~/.claude.json', { type: 'http', url }),
  },
  codex: {
    id: 'codex',
    label: 'OpenAI Codex',
    format: 'toml',
    configPath: (h) => path.join(h, '.codex', 'config.toml'),
    detectPaths: (h) => [path.join(h, '.codex', 'config.toml'), path.join(h, '.codex')],
    transform: (existing, url) => upsertHeatshotToml(existing, url),
  },
  cursor: {
    id: 'cursor',
    label: 'Cursor',
    format: 'json',
    configPath: (h) => path.join(h, '.cursor', 'mcp.json'),
    detectPaths: (h) => [path.join(h, '.cursor', 'mcp.json'), path.join(h, '.cursor')],
    transform: (existing, url) => updateStandardMcpServersJson(existing, '~/.cursor/mcp.json', { url }),
  },
  muse: {
    id: 'muse',
    label: 'Meta Muse Code',
    format: 'json',
    configPath: (h) => path.join(h, '.config', 'muse', 'settings.json'),
    detectPaths: (h) => [path.join(h, '.config', 'muse', 'settings.json'), path.join(h, '.config', 'muse')],
    transform: (existing, url) => updateMuseSettingsJson(existing, url),
  },
  grok: {
    id: 'grok',
    label: 'xAI Grok Build',
    format: 'toml',
    configPath: (h) => path.join(h, '.config', 'grok', 'config.toml'),
    detectPaths: (h) => [path.join(h, '.config', 'grok', 'config.toml'), path.join(h, '.config', 'grok')],
    transform: (existing, url) => upsertHeatshotToml(existing, url),
  },
  devin: {
    id: 'devin',
    label: 'Devin Desktop',
    format: 'json',
    configPath: (h) => path.join(h, '.config', 'devin', 'mcp_config.json'),
    detectPaths: (h) => [path.join(h, '.config', 'devin', 'mcp_config.json'), path.join(h, '.config', 'devin')],
    transform: (existing, url) =>
      updateStandardMcpServersJson(existing, '~/.config/devin/mcp_config.json', { url }),
  },
};

/** Compute a scoped diff strictly over Heatshot's own entry/section (never touches third-party keys). */
function computeScopedDiff(filePath: string, before: string | null, after: string): string {
  const beforeLines = before === null ? [] : before.replace(/\r\n/g, '\n').replace(/\n$/, '').split('\n');
  const afterLines = after.replace(/\r\n/g, '\n').replace(/\n$/, '').split('\n');

  if (before !== null && before === after) return '';

  const out: string[] = [
    `--- ${before === null ? '/dev/null' : `${filePath} (heatshot)`}`,
    `+++ ${filePath} (heatshot)`,
    `@@ -1,${beforeLines.length} +1,${afterLines.length} @@`,
  ];
  for (const line of beforeLines) out.push(`-${line}`);
  for (const line of afterLines) out.push(`+${line}`);
  return out.join('\n');
}

/**
 * Resolve symlinked dotfile configs (e.g. stow/chezmoi) to their real target so atomic rename
 * preserves the user's symlink instead of breaking it.
 */
function resolveWriteTarget(filePath: string): { targetPath: string; existed: boolean } {
  try {
    const lstat = fs.lstatSync(filePath);
    if (lstat.isSymbolicLink()) {
      try {
        const real = fs.realpathSync(filePath);
        return { targetPath: real, existed: fs.existsSync(real) };
      } catch {
        // Dangling symlink: write to its resolved link target if parent exists, otherwise replace path.
        const rawLink = fs.readlinkSync(filePath);
        const resolved = path.resolve(path.dirname(filePath), rawLink);
        return { targetPath: resolved, existed: false };
      }
    }
    return { targetPath: filePath, existed: true };
  } catch {
    return { targetPath: filePath, existed: false };
  }
}

function atomicWriteWithBackup(
  filePath: string,
  content: string,
): { backupPath?: string } {
  const { targetPath, existed } = resolveWriteTarget(filePath);
  const dir = path.dirname(targetPath);
  fs.mkdirSync(dir, { recursive: true });

  let mode = 0o600;
  let backupPath: string | undefined;
  if (existed) {
    const stat = fs.statSync(targetPath);
    mode = stat.mode & 0o777;
    backupPath = `${targetPath}.bak`;
    const bakTmp = path.join(
      dir,
      `.${path.basename(targetPath)}.bak.tmp.${process.pid}.${crypto.randomBytes(4).toString('hex')}`,
    );
    fs.copyFileSync(targetPath, bakTmp);
    try {
      fs.chmodSync(bakTmp, mode);
    } catch {
      // Best-effort.
    }
    fs.renameSync(bakTmp, backupPath);
  }

  const tmpPath = path.join(
    dir,
    `.${path.basename(targetPath)}.tmp.${process.pid}.${crypto.randomBytes(6).toString('hex')}`,
  );
  const fd = fs.openSync(tmpPath, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL, mode);
  try {
    fs.writeFileSync(fd, content, 'utf8');
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  try {
    fs.chmodSync(tmpPath, mode);
  } catch {
    // Best-effort.
  }
  fs.renameSync(tmpPath, targetPath);
  return { ...(backupPath ? { backupPath } : {}) };
}

function resolveRequestedClients(rawValues: string[] | undefined): ClientId[] | 'auto' {
  if (!rawValues || rawValues.length === 0) return 'auto';
  const out: ClientId[] = [];
  for (const raw of rawValues) {
    for (const part of raw.split(',')) {
      const name = part.trim().toLowerCase();
      if (!name) continue;
      if (name === 'all') return [...ALL_CLIENTS];
      if (!ALL_CLIENTS.includes(name as ClientId)) {
        throw new Error(`Unknown client "${name}". Supported clients: ${ALL_CLIENTS.join(', ')}, all`);
      }
      if (!out.includes(name as ClientId)) out.push(name as ClientId);
    }
  }
  return out.length > 0 ? out : 'auto';
}

export const initCommand: CliCommand = {
  name: 'init',
  summary: 'Detect and configure Heatshot MCP across Claude Code, Codex, Cursor, Meta Muse Code, xAI Grok Build, and Devin Desktop',
  usage:
    'heatshot init [--client claude|codex|cursor|muse|grok|devin|all] [--url <mcpUrl>] [--home <dir>] [--yes] [--dry-run] [--json]',
  async run(ctx: CliCommandContext): Promise<number> {
    const parsed = parseArgs(ctx.args, VALUE_FLAGS);
    if (ctx.flags.help || parsed.booleans.help) {
      if (ctx.flags.json) {
        writeRedactedJson(ctx.stdout, {
          ok: true,
          command: 'init',
          data: { usage: initCommand.usage, summary: initCommand.summary, clients: ALL_CLIENTS },
        });
      } else {
        writeRedactedLine(ctx.stdout, `Usage: ${initCommand.usage}`);
        writeRedactedLine(ctx.stdout, '');
        writeRedactedLine(ctx.stdout, initCommand.summary);
        writeRedactedLine(ctx.stdout, 'Clients: claude, codex, cursor, muse, grok, devin, all');
      }
      return 0;
    }

    let mcpUrl: string;
    let requested: ClientId[] | 'auto';
    try {
      mcpUrl = validateMcpUrl(lastOption(parsed, 'url') ?? ctx.env.HEATSHOT_MCP_URL ?? DEFAULT_MCP_URL);
      requested = resolveRequestedClients(parsed.options.client);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      if (ctx.flags.json) {
        writeRedactedJson(ctx.stdout, {
          ok: false,
          command: 'init',
          error: { code: 'invalid_argument', message: msg },
        });
      } else {
        writeRedactedLine(ctx.stderr, `[heatshot init] ${msg}`);
      }
      return 2;
    }

    const homeOverride = lastOption(parsed, 'home');
    if (homeOverride !== undefined && (!homeOverride.trim() || /\0/.test(homeOverride))) {
      const msg = '--home must be a non-empty valid directory path';
      if (ctx.flags.json) {
        writeRedactedJson(ctx.stdout, {
          ok: false,
          command: 'init',
          error: { code: 'invalid_argument', message: msg },
        });
      } else {
        writeRedactedLine(ctx.stderr, `[heatshot init] ${msg}`);
      }
      return 2;
    }
    const homeDir = path.resolve(homeOverride ?? ctx.env.HOME ?? os.homedir());

    const detectedMap = new Map<ClientId, boolean>();
    for (const id of ALL_CLIENTS) {
      const spec = CLIENT_SPECS[id];
      detectedMap.set(
        id,
        spec.detectPaths(homeDir).some((p) => fs.existsSync(p)),
      );
    }

    let targetClients: ClientId[];
    if (requested === 'auto') {
      const detected = ALL_CLIENTS.filter((id) => detectedMap.get(id));
      targetClients = ctx.flags.dryRun ? [...ALL_CLIENTS] : detected;
    } else {
      targetClients = requested;
    }

    if (targetClients.length === 0) {
      const msg =
        'No supported agent client configs were detected in this home directory. Pass --client all or --client <name> to create one.';
      if (ctx.flags.json) {
        writeRedactedJson(ctx.stdout, {
          ok: true,
          command: 'init',
          data: {
            mcp_url: mcpUrl,
            home: homeDir,
            dry_run: ctx.flags.dryRun,
            is_tty: ctx.isTTY,
            detected_clients: [],
            clients: [],
            note: msg,
          },
        });
      } else {
        writeRedactedLine(ctx.stdout, msg);
      }
      return 0;
    }

    const results: ClientInitResult[] = [];
    let hasError = false;

    for (const id of targetClients) {
      const spec = CLIENT_SPECS[id];
      const configPath = spec.configPath(homeDir);
      const detected = detectedMap.get(id) ?? false;
      const existed = fs.existsSync(configPath);
      const fullBefore = existed ? fs.readFileSync(configPath, 'utf8') : null;

      try {
        const { next, changed, heatshotBefore, heatshotAfter } = spec.transform(fullBefore, mcpUrl);
        const status: ClientInitResult['status'] = !existed ? 'create' : changed ? 'update' : 'unchanged';
        const diff = computeScopedDiff(configPath, heatshotBefore, heatshotAfter);
        let applied = false;
        let backupPath: string | undefined;

        if (!ctx.flags.dryRun && status !== 'unchanged') {
          const writeInfo = atomicWriteWithBackup(configPath, next);
          applied = true;
          backupPath = writeInfo.backupPath;
        }

        results.push({
          client: id,
          label: spec.label,
          path: configPath,
          format: spec.format,
          detected,
          status,
          applied,
          ...(backupPath ? { backupPath } : {}),
          heatshotBefore,
          heatshotAfter,
          diff,
        });
      } catch (error) {
        hasError = true;
        results.push({
          client: id,
          label: spec.label,
          path: configPath,
          format: spec.format,
          detected,
          status: 'error',
          applied: false,
          heatshotBefore: null,
          heatshotAfter: null,
          diff: '',
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }

    const detectedClients = ALL_CLIENTS.filter((id) => detectedMap.get(id));
    if (ctx.flags.json) {
      writeRedactedJson(ctx.stdout, {
        ok: !hasError,
        command: 'init',
        data: {
          mcp_url: mcpUrl,
          home: homeDir,
          dry_run: ctx.flags.dryRun,
          is_tty: ctx.isTTY,
          detected_clients: detectedClients,
          clients: results,
        },
        ...(hasError
          ? {
              error: {
                code: 'config_update_failed',
                message: 'One or more client configs failed validation; valid configs were unaffected.',
              },
            }
          : {}),
      });
    } else {
      const modeLabel = ctx.flags.dryRun ? 'dry-run' : 'applied';
      writeRedactedLine(ctx.stdout, `Heatshot MCP init (${modeLabel}) -> ${mcpUrl}`);
      for (const r of results) {
        const suffix =
          r.status === 'error'
            ? `ERROR: ${r.error}`
            : r.backupPath
              ? `${r.status} (backup: ${r.backupPath})`
              : r.status;
        writeRedactedLine(ctx.stdout, `  - ${r.label} [${r.client}] (${r.path}): ${suffix}`);
        if (ctx.flags.dryRun && r.diff) {
          for (const line of r.diff.split('\n')) {
            writeRedactedLine(ctx.stdout, `      ${line}`);
          }
        }
      }
    }

    return hasError ? 1 : 0;
  },
};
