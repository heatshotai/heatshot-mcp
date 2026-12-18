/**
 * Frozen `@heatshotai/cli` subcommand plugin contract (E-030 S-223, shared with E-031 `capture-local`).
 * Keep these exported interfaces backward-compatible: sibling epics implement `CliCommand` against them.
 */

export interface CliGlobalFlags {
  json: boolean;
  yes: boolean;
  dryRun: boolean;
  apiUrl?: string;
  authUrl?: string;
  help: boolean;
}

export interface CliCommandContext {
  args: string[];
  flags: CliGlobalFlags;
  stdout: NodeJS.WritableStream;
  stderr: NodeJS.WritableStream;
  env: NodeJS.ProcessEnv;
  cwd: string;
  isTTY: boolean;
}

export interface CliCommand {
  name: string;
  summary: string;
  usage: string;
  run(ctx: CliCommandContext): Promise<number>;
}

export interface CliJsonError {
  code: string;
  message: string;
  fix?: string;
}

export interface CliJsonResult<T = unknown> {
  ok: boolean;
  command: string;
  data?: T;
  error?: CliJsonError;
}

export interface ParsedArgs {
  positional: string[];
  options: Record<string, string[]>;
  booleans: Record<string, boolean>;
}

/**
 * Determine whether the current invocation is an interactive TTY session.
 * Non-interactive invariant: CI=true / CI=1 or non-TTY stdin/stdout ALWAYS returns false,
 * so commands never block on interactive prompts.
 */
export function computeIsTTY(
  stdin: { isTTY?: boolean } = process.stdin,
  stdout: { isTTY?: boolean } = process.stdout,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return Boolean(stdin.isTTY && stdout.isTTY) && env.CI !== 'true' && env.CI !== '1';
}

/**
 * Lightweight, dependency-free flag parser supporting `--key=value`, `--key value`,
 * boolean flags, and `-y`/`-h` shorthands.
 */
export function parseArgs(argv: readonly string[], valueFlags: ReadonlySet<string>): ParsedArgs {
  const positional: string[] = [];
  const options: Record<string, string[]> = {};
  const booleans: Record<string, boolean> = {};

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === '--') {
      positional.push(...argv.slice(i + 1));
      break;
    }
    if (token === '-y') {
      booleans.yes = true;
      continue;
    }
    if (token === '-h') {
      booleans.help = true;
      continue;
    }
    if (token === '-v') {
      booleans.version = true;
      continue;
    }
    if (token.startsWith('--')) {
      const body = token.slice(2);
      const eq = body.indexOf('=');
      if (eq !== -1) {
        const key = body.slice(0, eq);
        const val = body.slice(eq + 1);
        (options[key] ??= []).push(val);
        continue;
      }
      if (valueFlags.has(body)) {
        const next = argv[i + 1];
        if (next !== undefined && !next.startsWith('--')) {
          (options[body] ??= []).push(next);
          i += 1;
        } else {
          (options[body] ??= []).push('');
        }
        continue;
      }
      booleans[body] = true;
      continue;
    }
    positional.push(token);
  }
  return { positional, options, booleans };
}

export function lastOption(parsed: ParsedArgs, name: string): string | undefined {
  const vals = parsed.options[name];
  if (!vals || vals.length === 0) return undefined;
  return vals[vals.length - 1];
}
