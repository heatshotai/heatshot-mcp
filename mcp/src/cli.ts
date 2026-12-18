#!/usr/bin/env node
/**
 * Unified `@heatshotai/cli` + `heatshot-mcp` entrypoint.
 *
 * Backward-compatible MCP server invocation:
 * - `heatshot-mcp [--variant v1|v2]` serves stdio (with HEATSHOT_API_KEY);
 * - `heatshot-mcp --http [--port N] [--host H] [--variant v1|v2]` serves stateless Streamable HTTP;
 * - `heatshot serve|mcp [...]` invokes the same MCP server entrypoint.
 *
 * Non-interactive CLI subcommands (`--yes`, `--dry-run`, `--json`; never blocks on TTY when CI=true):
 * - `heatshot init`      — configure MCP across Claude Code, Codex, Cursor, Meta Muse Code, xAI Grok Build, Devin Desktop
 * - `heatshot login`     — OAuth PKCE with automatic RFC 8628 Device Flow fallback
 * - `heatshot doctor`    — verify API reachability, credentials, credits, and browser/Playwright readiness
 * - `heatshot analyze`   — run attention analysis on a URL, image URL, upload ID, or local file
 * - `heatshot simulate`  — run a simulated human visit (with optional --wait polling)
 * - `heatshot credits`   — check account credits
 * - `heatshot capture-local` — lazy plugin slot (owned by E-031 S-225)
 */

import fs from 'node:fs';
import {
  DEFAULT_API_URL,
  computeIsTTY,
  listCliCommands,
  redactSecrets,
  registerBuiltinCommands,
  resolveCliCommand,
  writeRedactedJson,
  writeRedactedLine,
  type CliGlobalFlags,
} from './commands/index.js';
import { createHeatshotMcpRouter, createHeatshotMcpServer } from './server.js';
import { DEFAULT_MCP_VARIANT, type McpVariant, parseMcpVariant } from './variants.js';

function loadPackageInfo(): { name: string; version: string } {
  try {
    const raw = fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8');
    const parsed = JSON.parse(raw) as { name?: string; version?: string };
    return {
      name: typeof parsed.name === 'string' ? parsed.name : '@heatshotai/mcp',
      version: typeof parsed.version === 'string' ? parsed.version : '0.1.0',
    };
  } catch {
    return { name: '@heatshotai/mcp', version: '0.1.0' };
  }
}

const pkg = loadPackageInfo();

const SERVER_FLAGS = new Set(['--http', '--port', '--host', '--variant']);

function getArgValue(argv: readonly string[], name: string): string | undefined {
  const prefix = `--${name}=`;
  const eq = argv.find((a) => a.startsWith(prefix));
  if (eq !== undefined) return eq.slice(prefix.length);
  const i = argv.indexOf(`--${name}`);
  return i !== -1 && i + 1 < argv.length ? argv[i + 1] : undefined;
}

function resolveCliVariant(argv: readonly string[], env: NodeJS.ProcessEnv): McpVariant {
  const eq = argv.find((a) => a.startsWith('--variant='));
  if (eq !== undefined) return parseMcpVariant(eq.slice('--variant='.length), 'variant');
  const idx = argv.indexOf('--variant');
  if (idx !== -1) {
    const val = idx + 1 < argv.length && !argv[idx + 1].startsWith('--') ? argv[idx + 1] : '';
    return parseMcpVariant(val, 'variant');
  }
  if (env.HEATSHOT_MCP_VARIANT !== undefined) {
    return parseMcpVariant(env.HEATSHOT_MCP_VARIANT, 'variant (HEATSHOT_MCP_VARIANT)');
  }
  return DEFAULT_MCP_VARIANT;
}

function extractGlobalFlags(argv: readonly string[]): CliGlobalFlags {
  const hasFlag = (name: string, short?: string) =>
    argv.includes(`--${name}`) || (short ? argv.includes(short) : false);
  const explicitApiUrl = getArgValue(argv, 'api-url');
  const explicitAuthUrl = getArgValue(argv, 'auth-url');
  return {
    json: hasFlag('json'),
    yes: hasFlag('yes', '-y'),
    dryRun: hasFlag('dry-run'),
    ...(explicitApiUrl !== undefined ? { apiUrl: explicitApiUrl.replace(/\/+$/, '') } : {}),
    ...(explicitAuthUrl !== undefined ? { authUrl: explicitAuthUrl.replace(/\/+$/, '') } : {}),
    help: hasFlag('help', '-h'),
  };
}

function printHelp(stdout: NodeJS.WritableStream, json: boolean): void {
  const commands = listCliCommands().map((c) => ({ name: c.name, summary: c.summary, usage: c.usage }));
  commands.push({
    name: 'capture-local',
    summary: 'Capture a local or signed-in page survey for visit simulation (plugin)',
    usage: 'heatshot capture-local [options]',
  });
  commands.push({
    name: 'serve',
    summary: 'Run the Heatshot MCP server (stdio or --http)',
    usage: 'heatshot serve [--http] [--port N] [--host H] [--variant v1|v2]',
  });

  if (json) {
    writeRedactedJson(stdout, {
      ok: true,
      command: 'help',
      data: {
        name: pkg.name,
        version: pkg.version,
        commands,
      },
    });
    return;
  }

  writeRedactedLine(stdout, `heatshot (${pkg.name} v${pkg.version}) — Heatshot CLI & MCP Server`);
  writeRedactedLine(stdout, '');
  writeRedactedLine(stdout, 'Usage:');
  writeRedactedLine(stdout, '  heatshot <command> [options]');
  writeRedactedLine(stdout, '  heatshot-mcp [--http] [--port N] [--host H] [--variant v1|v2]');
  writeRedactedLine(stdout, '');
  writeRedactedLine(stdout, 'Commands:');
  for (const c of commands) {
    writeRedactedLine(stdout, `  ${c.name.padEnd(15)} ${c.summary}`);
  }
  writeRedactedLine(stdout, '');
  writeRedactedLine(stdout, 'Global options: --json, --yes (-y), --dry-run, --api-url <url>, --auth-url <url>, --help (-h), --version (-v)');
}

async function startMcpServer(serverArgs: readonly string[], env: NodeJS.ProcessEnv): Promise<void> {
  const variant = resolveCliVariant(serverArgs, env);
  if (serverArgs.includes('--http')) {
    const router = createHeatshotMcpRouter({ logger: console, variant, standalone: true, env });
    const port = await router.startHttp({
      port: Number(getArgValue(serverArgs, 'port') ?? env.PORT ?? 8787),
      host: getArgValue(serverArgs, 'host') ?? '127.0.0.1',
    });
    console.error(
      `heatshot-mcp: http://127.0.0.1:${port}/mcp (default=${variant}; /mcp/v1, /mcp/v2) -> ${redactSecrets(env.HEATSHOT_API_URL ?? DEFAULT_API_URL)}`,
    );
    return;
  }
  const key = env.HEATSHOT_API_KEY?.trim();
  if (!key) {
    throw new Error('HEATSHOT_API_KEY is not set: create an API key on your account page and put it in the environment');
  }
  await createHeatshotMcpServer({ authorization: `Bearer ${key}`, variant, standalone: true, env }).startStdio();
}

function isLeadingServerFlag(arg: string): boolean {
  if (SERVER_FLAGS.has(arg)) return true;
  for (const f of SERVER_FLAGS) {
    if (arg.startsWith(`${f}=`)) return true;
  }
  return false;
}

async function main(): Promise<void> {
  registerBuiltinCommands();

  const argv = process.argv.slice(2);
  const env = process.env;

  // 100% backward-compatible MCP server startup: no args, leading MCP server flags, or explicit `serve`/`mcp`.
  if (argv.length === 0 || isLeadingServerFlag(argv[0])) {
    await startMcpServer(argv, env);
    return;
  }

  const first = argv[0];
  if (first === 'serve' || first === 'mcp') {
    await startMcpServer(argv.slice(1), env);
    return;
  }

  const flags = extractGlobalFlags(argv);
  if (first === '--version' || first === '-v' || first === 'version') {
    if (flags.json) {
      writeRedactedJson(process.stdout, {
        ok: true,
        command: 'version',
        data: { name: pkg.name, version: pkg.version },
      });
    } else {
      writeRedactedLine(process.stdout, pkg.version);
    }
    return;
  }

  if (first === 'help' || first === '--help' || first === '-h') {
    printHelp(process.stdout, flags.json);
    return;
  }

  // If the first arg is another leading `--` flag (unknown server flag), keep server fallback behavior.
  if (first.startsWith('-')) {
    await startMcpServer(argv, env);
    return;
  }

  const cmd = await resolveCliCommand(first);
  if (!cmd) {
    const error = {
      code: 'unknown_command',
      message: `Unknown command: ${first}`,
      fix: 'Run `heatshot --help` to see available commands.',
    };
    if (flags.json) {
      writeRedactedJson(process.stdout, { ok: false, command: first, error });
    } else {
      writeRedactedLine(process.stderr, `[heatshot] ${error.message}. ${error.fix}`);
    }
    process.exit(2);
  }

  const subArgs = argv.slice(1);
  const subFlags = extractGlobalFlags(subArgs);
  const exitCode = await cmd.run({
    args: subArgs,
    flags: subFlags,
    stdout: process.stdout,
    stderr: process.stderr,
    env,
    cwd: process.cwd(),
    isTTY: computeIsTTY(process.stdin, process.stdout, env),
  });
  process.exit(exitCode);
}

main().catch((error) => {
  console.error('[heatshot-mcp] failed to start:', redactSecrets(error instanceof Error ? error.message : String(error)));
  process.exit(1);
});
