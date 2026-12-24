// Unit and integration tests for `@heatshotai/cli` subcommand framework, auth-store, init, login,
// doctor, analyze, simulate, credits, TOML fail-closed engine, and lazy capture-local plugin contract (E-030 S-223).
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  getCredentialsPath,
  readStoredCredentials,
  redactSecrets,
  resolveApiUrl,
  resolveAuthHeader,
  scrubSecrets,
  stripControlChars,
  writeStoredCredentials,
} from '../dist/commands/auth-store.js';
import { upsertHeatshotToml, validateMcpUrl } from '../dist/commands/init.js';
import { buildBrowserLaunchSpec, createPkcePair, selectLoginFlow } from '../dist/commands/login.js';
import { registerCliCommand, resolveCliCommand } from '../dist/commands/registry.js';
import { computeIsTTY } from '../dist/commands/types.js';

function makeTestJwt(sub, sig) {
  const enc = (o) => Buffer.from(JSON.stringify(o), 'utf8').toString('base64url');
  return [enc({ alg: 'RS256' }), enc({ sub }), sig].join('.');
}

test('auth-store writes credentials atomically with mode 0600, resolves precedence, and enforces HTTPS/loopback', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'heatshot-auth-store-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const env = { HOME: tmp };
  const fakeJwt = makeTestJwt('u_1', 'sig_secret_123456');
  const saved = writeStoredCredentials(
    {
      access_token: fakeJwt,
      refresh_token: 'hsr_refresh_secret_123456',
      scope: 'openid profile email offline_access',
      api_url: 'https://saved.example.com/',
      auth_method: 'device_code',
    },
    env,
  );
  assert.equal(saved.path, getCredentialsPath(env));
  assert.equal(fs.statSync(saved.path).mode & 0o777, 0o600);

  const loaded = readStoredCredentials(env);
  assert.equal(loaded?.access_token, fakeJwt);
  assert.equal(loaded?.refresh_token, 'hsr_refresh_secret_123456');

  const fromFile = await resolveAuthHeader(env);
  assert.equal(fromFile?.source, 'credentials');
  assert.equal(fromFile?.tokenType, 'oauth');

  const fromEnv = await resolveAuthHeader({ ...env, HEATSHOT_API_KEY: 'hsk_test_override_123456' });
  assert.equal(fromEnv?.source, 'env');
  assert.equal(fromEnv?.tokenType, 'api_key');
  assert.equal(fromEnv?.header, 'Bearer hsk_test_override_123456');

  assert.equal(resolveApiUrl({ apiUrl: 'https://flag.heatshot.ai/' }, env), 'https://flag.heatshot.ai');
  assert.equal(resolveApiUrl({}, { ...env, HEATSHOT_API_URL: 'https://env.heatshot.ai/' }), 'https://env.heatshot.ai');
  assert.equal(resolveApiUrl({}, env), 'https://saved.example.com');
  assert.equal(resolveApiUrl({}, { HOME: path.join(tmp, 'empty') }), 'https://api.heatshot.ai');

  // F2: fail closed on non-loopback plaintext HTTP
  assert.throws(() => resolveApiUrl({ apiUrl: 'http://127.0.0.2:8080' }, env), /https/);
  assert.throws(() => resolveApiUrl({}, { ...env, HEATSHOT_API_URL: 'http://evil.example' }), /https/);
  assert.equal(resolveApiUrl({ apiUrl: 'http://127.0.0.1:8787/' }, env), 'http://127.0.0.1:8787');
});

test('HI-148 redaction scrubs secrets and stripControlChars removes ANSI/C0/C1 terminal escapes', () => {
  const fakeJwt = makeTestJwt('u_1', 'sig_abcdef123456');
  const raw =
    `Authorization: Bearer secret_token_abc123 hsk_live_key_987654 ${fakeJwt} ` +
    'device_code=devcode999999 {"refresh_token":"hsr_ref_123456"}';
  const redacted = redactSecrets(raw, ['extra_secret_xyz']);
  assert.ok(!redacted.includes('secret_token_abc123'));
  assert.ok(!redacted.includes('hsk_live_key_987654'));
  assert.ok(!redacted.includes('sig_abcdef123456'));
  assert.ok(!redacted.includes('devcode999999'));
  assert.ok(!redacted.includes('hsr_ref_123456'));

  const obj = scrubSecrets({
    ok: true,
    nested: {
      access_token: 'secret_jwt',
      note: 'Saw hsk_secret_12345',
    },
  });
  assert.equal(obj.nested.access_token, '[REDACTED]');
  assert.equal(obj.nested.note, 'Saw hsk_[REDACTED]');

  const dirty = '\x1b[31mred\x1b[0m\x1b]0;title\x07ok\u009b2J';
  const clean = stripControlChars(dirty);
  assert.ok(!clean.includes('\x1b'));
  assert.ok(!clean.includes('\x07'));
  assert.ok(!clean.includes('\u009b'));
  assert.ok(clean.includes('red'));
  assert.ok(clean.includes('ok'));
});

test('F4: TOML updater preserves valid TOML, converts stdio blocks cleanly, and fails closed on malformed/conflicting TOML', () => {
  const original = [
    '# Top comment',
    'prompt = """',
    '[mcp_servers.heatshot]',
    'not a real section',
    '"""',
    '',
    '[mcp_servers.other]',
    'url = "https://other.example/mcp"',
    '',
  ].join('\n');

  const { next, changed, heatshotBefore, heatshotAfter } = upsertHeatshotToml(original, 'https://api.heatshot.ai/mcp');
  assert.equal(changed, true);
  assert.equal(heatshotBefore, null);
  assert.equal(heatshotAfter, '[mcp_servers.heatshot]\nurl = "https://api.heatshot.ai/mcp"\n');
  assert.ok(next.includes('not a real section\n"""'));
  assert.ok(next.includes('[mcp_servers.other]\nurl = "https://other.example/mcp"'));
  assert.ok(next.endsWith('[mcp_servers.heatshot]\nurl = "https://api.heatshot.ai/mcp"\n'));

  const again = upsertHeatshotToml(next, 'https://api.heatshot.ai/mcp');
  assert.equal(again.changed, false);

  // Fail closed on malformed/conflicting inputs
  assert.throws(() => upsertHeatshotToml('[profile\nmodel = "x"\n', 'https://api.heatshot.ai/mcp'), /Malformed TOML/);
  assert.throws(
    () => upsertHeatshotToml('[mcp_servers]\nheatshot.url = "https://old.example/mcp"\n', 'https://api.heatshot.ai/mcp'),
    /heatshot/,
  );
  assert.throws(
    () => upsertHeatshotToml('mcp_servers = { heatshot = { url = "https://old.example/mcp" } }\n', 'https://api.heatshot.ai/mcp'),
    /mcp_servers/,
  );
  assert.throws(
    () => upsertHeatshotToml('[[mcp_servers.heatshot]]\nurl = "https://old.example/mcp"\n', 'https://api.heatshot.ai/mcp'),
    /array of tables/,
  );
  assert.throws(
    () => upsertHeatshotToml('[mcp_servers.heatshot]\nurl = "https://a.example/mcp"\n"url" = "https://b.example/mcp"\n', 'https://api.heatshot.ai/mcp'),
    /Duplicate|conflicting/i,
  );
  // Security F2 + Skeptic F1: full-document tree & TOML 1.0 value fail-closed checks
  assert.throws(
    () =>
      upsertHeatshotToml(
        '[mcp_servers.heatshot]\nenabled = true\n[mcp_servers.heatshot.url]\nhref = "https://old.example/mcp"\n',
        'https://api.heatshot.ai/mcp',
      ),
    /url|conflict/i,
  );
  assert.throws(
    () =>
      upsertHeatshotToml(
        '[mcp_servers.heatshot]\nhttp_headers.Test = "a"\n[mcp_servers.heatshot.http_headers]\nTest = "b"\n',
        'https://api.heatshot.ai/mcp',
      ),
    /redefines|conflict/i,
  );
  assert.throws(
    () =>
      upsertHeatshotToml(
        '[mcp_servers.heatshot]\nheaders = { X = "1" }\n[mcp_servers.heatshot.headers]\nY = "2"\n',
        'https://api.heatshot.ai/mcp',
      ),
    /inline table|conflict/i,
  );
  assert.throws(
    () =>
      upsertHeatshotToml(
        '[mcp_servers.heatshot]\nurl = "https://old.example/mcp"\nhttp_headers = { X = "a", X = "b" }\n',
        'https://api.heatshot.ai/mcp',
      ),
    /Duplicate TOML key/i,
  );
  assert.throws(
    () =>
      upsertHeatshotToml(
        '[mcp_servers.heatshot]\nheaders = {\n  X = "1"\n}\n',
        'https://api.heatshot.ai/mcp',
      ),
    /multiline inline table/i,
  );
  assert.throws(
    () => upsertHeatshotToml('foo = bar baz\n', 'https://api.heatshot.ai/mcp'),
    /Malformed TOML value/i,
  );

  // Security F1: triple-quoted `#SECRET` values under env/headers NEVER leak in heatshotBefore/heatshotAfter
  const tripleToml = [
    '[mcp_servers.heatshot]',
    'url = "https://old.heatshot.ai/mcp"',
    'env.TRIPLE_DBL = """a"b#LEAK_VIA_TRIPLE_DOUBLE_HASH_8675309"""',
    "env.TRIPLE_SGL = '''a'b#LEAK_VIA_TRIPLE_SINGLE_HASH_9035768'''",
    '',
  ].join('\n');
  const tripleRes = upsertHeatshotToml(tripleToml, 'https://api.heatshot.ai/mcp');
  assert.equal(tripleRes.changed, true);
  assert.ok(!tripleRes.heatshotBefore?.includes('LEAK_VIA_TRIPLE_DOUBLE_HASH_8675309'));
  assert.ok(!tripleRes.heatshotBefore?.includes('LEAK_VIA_TRIPLE_SINGLE_HASH_9035768'));
  assert.ok(!tripleRes.heatshotAfter.includes('LEAK_VIA_TRIPLE_DOUBLE_HASH_8675309'));
  assert.ok(!tripleRes.heatshotAfter.includes('LEAK_VIA_TRIPLE_SINGLE_HASH_9035768'));

  // Quoted and literal-quoted url keys update cleanly without duplicating `url`
  const quoted = upsertHeatshotToml('[mcp_servers.heatshot]\n"url" = "https://old.example/mcp"\n', 'https://api.heatshot.ai/mcp');
  assert.equal(quoted.changed, true);
  assert.equal(quoted.next, '[mcp_servers.heatshot]\nurl = "https://api.heatshot.ai/mcp"\n');
  const literal = upsertHeatshotToml("[mcp_servers.heatshot]\n'url' = 'https://old.example/mcp'\n", 'https://api.heatshot.ai/mcp');
  assert.equal(literal.changed, true);
  assert.equal(literal.next, '[mcp_servers.heatshot]\nurl = "https://api.heatshot.ai/mcp"\n');

  // Existing stdio [mcp_servers.heatshot] strips command/args cleanly
  const stdio = '[mcp_servers.heatshot]\ncommand = "npx"\nargs = ["-y", "@heatshotai/mcp"]\n';
  const converted = upsertHeatshotToml(stdio, 'https://api.heatshot.ai/mcp');
  assert.equal(converted.changed, true);
  assert.ok(converted.next.includes('url = "https://api.heatshot.ai/mcp"'));
  assert.ok(!converted.next.includes('command'));
  assert.ok(!converted.next.includes('args'));
});

test('validateMcpUrl rejects non-HTTPS remote URLs, non-loopback 127.0.0.2, embedded credentials, and control chars', () => {
  assert.equal(validateMcpUrl('https://api.heatshot.ai/mcp/'), 'https://api.heatshot.ai/mcp');
  assert.equal(validateMcpUrl('http://127.0.0.1:8787/mcp'), 'http://127.0.0.1:8787/mcp');
  assert.throws(() => validateMcpUrl('http://127.0.0.2:8787/mcp'), /https/);
  assert.throws(() => validateMcpUrl('http://api.heatshot.ai/mcp'), /https/);
  assert.throws(() => validateMcpUrl('https://user:pass@api.heatshot.ai/mcp'), /credentials/);
  assert.throws(() => validateMcpUrl('https://api.heatshot.ai/mcp\n[evil]'), /control/);
});

test('F3: buildBrowserLaunchSpec uses rundll32.exe on win32 with zero cmd/shell invocation', () => {
  const url = 'https://heatshot.ai/api/auth/oauth2/authorize?client_id=abc&scope=openid%20profile&state=xyz';
  const win = buildBrowserLaunchSpec(url, 'win32');
  assert.equal(win.cmd, 'rundll32.exe');
  assert.deepEqual(win.args, ['url.dll,FileProtocolHandler', url]);
  assert.ok(!win.cmd.toLowerCase().includes('cmd'));

  const mac = buildBrowserLaunchSpec(url, 'darwin');
  assert.equal(mac.cmd, 'open');
  assert.deepEqual(mac.args, [url]);

  const lin = buildBrowserLaunchSpec(url, 'linux');
  assert.equal(lin.cmd, 'xdg-open');
  assert.deepEqual(lin.args, [url]);
});

test('login flow selection honors CI, SSH, non-TTY, and explicit flags; PKCE generates valid S256', () => {
  assert.equal(computeIsTTY({ isTTY: true }, { isTTY: true }, { CI: 'true' }), false);
  assert.equal(computeIsTTY({ isTTY: false }, { isTTY: true }, {}), false);
  assert.equal(computeIsTTY({ isTTY: true }, { isTTY: true }, {}), true);

  assert.equal(selectLoginFlow({}, { CI: 'true' }, true).flow, 'device_code');
  assert.equal(selectLoginFlow({}, { SSH_CONNECTION: '1.2.3.4 1 2 3' }, true).flow, 'device_code');
  assert.equal(selectLoginFlow({}, {}, false).flow, 'device_code');
  assert.equal(selectLoginFlow({}, {}, true).flow, 'pkce');
  assert.equal(selectLoginFlow({ device: true }, {}, true).flow, 'device_code');
  assert.equal(selectLoginFlow({ pkce: true }, { CI: 'true' }, false).flow, 'pkce');

  const pair = createPkcePair();
  assert.ok(pair.codeVerifier.length >= 43);
  assert.ok(pair.codeChallenge.length >= 43);
  assert.notEqual(pair.codeVerifier, pair.codeChallenge);
});

test('registry resolves registered commands, returns structured fallback for uninstalled capture-local, and --help lists it', async () => {
  registerCliCommand({
    name: 'test-plugin-cmd',
    summary: 'test',
    usage: 'test',
    async run() {
      return 0;
    },
  });
  const resolved = await resolveCliCommand('test-plugin-cmd');
  assert.equal(resolved?.name, 'test-plugin-cmd');

  const cap = await resolveCliCommand('capture-local');
  assert.equal(cap?.name, 'capture-local');

  const cliJs = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
  const helpText = execFileSync(process.execPath, [cliJs, '--help'], { encoding: 'utf8' });
  assert.ok(helpText.includes('capture-local'), '--help must list capture-local');
  const helpJson = JSON.parse(execFileSync(process.execPath, [cliJs, '--help', '--json'], { encoding: 'utf8' }));
  assert.equal(helpJson.ok, true);
  assert.ok(helpJson.data.commands.some((c) => c.name === 'capture-local'));
});

test('stdio MCP server allows credential-free introspection and refuses tools/call lazily with clear HEATSHOT_API_KEY error', async () => {
  const cliJs = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
  const child = spawn(process.execPath, [cliJs], {
    env: {
      PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin',
      // Point API URL at an unreachable port to prove introspection & lazy missing-key refusal make zero network calls.
      HEATSHOT_API_URL: 'http://127.0.0.1:1',
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  const responses = new Map();
  let stdoutBuf = '';
  let stderrBuf = '';
  const waiters = new Map();

  child.stdout.on('data', (chunk) => {
    stdoutBuf += chunk.toString('utf8');
    let nl;
    while ((nl = stdoutBuf.indexOf('\n')) !== -1) {
      const line = stdoutBuf.slice(0, nl).trim();
      stdoutBuf = stdoutBuf.slice(nl + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      if (msg.id !== undefined) {
        responses.set(msg.id, msg);
        const resolve = waiters.get(msg.id);
        if (resolve) {
          waiters.delete(msg.id);
          resolve(msg);
        }
      }
    }
  });
  child.stderr.on('data', (chunk) => {
    stderrBuf += chunk.toString('utf8');
  });

  const sendAndRead = (id, method, params = {}) =>
    new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        waiters.delete(id);
        reject(new Error(`Timed out waiting for stdio response id=${id} (${method}); stderr=${stderrBuf}`));
      }, 5_000);
      waiters.set(id, (msg) => {
        clearTimeout(timer);
        resolve(msg);
      });
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });

  try {
    const init = await sendAndRead(1, 'initialize', {
      protocolVersion: '2025-11-25',
      capabilities: {},
      clientInfo: { name: 'glama-inspector', version: '1.0.0' },
    });
    assert.equal(init.error, undefined, `initialize failed: ${JSON.stringify(init)}`);
    assert.equal(init.result.protocolVersion, '2025-11-25');
    assert.ok(init.result.capabilities.tools);
    assert.ok(init.result.capabilities.prompts);

    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);

    const tools = await sendAndRead(2, 'tools/list');
    assert.equal(tools.error, undefined);
    assert.equal(tools.result.tools.length, 20);
    assert.ok(tools.result.tools.some((t) => t.name === 'simulate_visit'));
    assert.ok(tools.result.tools.some((t) => t.name === 'analyze_url'));
    assert.ok(tools.result.tools.some((t) => t.name === 'get_credits'));

    const prompts = await sendAndRead(3, 'prompts/list');
    assert.equal(prompts.error, undefined);
    assert.ok(prompts.result.prompts.some((p) => p.name === 'design-loop'));

    const callNoKey = await sendAndRead(4, 'tools/call', { name: 'get_credits', arguments: {} });
    assert.equal(callNoKey.error, undefined);
    assert.equal(callNoKey.result.isError, true);
    assert.match(callNoKey.result.content[0].text, /HEATSHOT_API_KEY is not set/);
    assert.match(callNoKey.result.content[0].text, /https:\/\/heatshot\.ai\/account/);

    const badArgs = await sendAndRead(5, 'tools/call', { name: 'analyze_url', arguments: {} });
    assert.equal(badArgs.error, undefined);
    assert.equal(badArgs.result.isError, true);
    assert.equal(stderrBuf, '');
  } finally {
    child.stdin.end();
    child.kill('SIGTERM');
    await new Promise((resolve) => child.once('exit', resolve));
  }
});
