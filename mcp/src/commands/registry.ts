/**
 * Subcommand registry for `@heatshotai/cli` (frozen plugin contract with E-031).
 * Supports static registration and a lazy dynamic import hook for `./capture-local.js`
 * (owned exclusively by E-031 S-225).
 */

import { writeRedactedJson, writeRedactedLine } from './auth-store.js';
import type { CliCommand, CliCommandContext } from './types.js';

const commands = new Map<string, CliCommand>();

export function registerCliCommand(cmd: CliCommand): void {
  commands.set(cmd.name, cmd);
}

export function listCliCommands(): CliCommand[] {
  return Array.from(commands.values());
}

function isCliCommand(value: unknown): value is CliCommand {
  if (!value || typeof value !== 'object') return false;
  const v = value as Partial<CliCommand>;
  return typeof v.name === 'string' && typeof v.run === 'function';
}

const CAPTURE_LOCAL_NOT_INSTALLED: CliCommand = {
  name: 'capture-local',
  summary: 'Capture a local or signed-in page survey for visit simulation (E-031 plugin)',
  usage: 'heatshot capture-local [options]',
  async run(ctx: CliCommandContext): Promise<number> {
    const error = {
      code: 'command_not_installed',
      message: 'The `capture-local` plugin module (./capture-local.js) is not installed in this build yet.',
      fix: 'Use the MCP `open_upload` tool with `file_type: "zip"` to obtain the local survey capture command, or install a build that includes the E-031 capture-local plugin.',
    };
    if (ctx.flags.json) {
      writeRedactedJson(ctx.stdout, { ok: false, command: 'capture-local', error });
    } else {
      writeRedactedLine(ctx.stderr, `[heatshot] ${error.code}: ${error.message}`);
      writeRedactedLine(ctx.stderr, `Fix: ${error.fix}`);
    }
    return 1;
  },
};

/**
 * Resolve a CLI command by name. For `capture-local`, lazily attempts to dynamically import
 * `./capture-local.js` (accepting `captureLocalCommand` or default export) and falls back to
 * a structured non-zero error command when not yet installed.
 */
export async function resolveCliCommand(name: string): Promise<CliCommand | undefined> {
  const existing = commands.get(name);
  if (existing) return existing;

  if (name === 'capture-local') {
    const specifier = './capture-local.js';
    try {
      const mod = (await import(specifier)) as Record<string, unknown>;
      const candidate = mod.captureLocalCommand ?? mod.default;
      if (isCliCommand(candidate)) {
        commands.set(candidate.name, candidate);
        return candidate;
      }
    } catch (error) {
      const err = error as NodeJS.ErrnoException | undefined;
      const code = err?.code;
      const msg = String(err?.message ?? '');
      // Only treat as "not installed" when `./capture-local.js` itself is missing from `registry.js`;
      // propagate any real import/syntax/runtime failure inside an installed `capture-local.js`.
      const isSelfMissing =
        (code === 'ERR_MODULE_NOT_FOUND' || code === 'MODULE_NOT_FOUND') &&
        /capture-local\.js\b/.test(msg) &&
        (/registry\.js\b/.test(msg) || !msg.includes('imported from'));
      if (!isSelfMissing) {
        throw error;
      }
    }
    return CAPTURE_LOCAL_NOT_INSTALLED;
  }

  return undefined;
}
