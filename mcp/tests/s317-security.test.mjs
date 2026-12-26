/**
 * E-047 S-317 Security Hardening Regression Suite:
 * - F-d4a9de87a6: bundled mcp/dist/assets/{capture-survey.mjs,play_clock.js}, zero untrusted CWD resolvers
 * - X-38d31288f6: capture-local passes scratchDir (not ctx.cwd) to spawnCapture; capture-survey ignores CWD node_modules
 * - F-80cc0f56fb & X-2566f3ac66: exact-origin --header injection via context.route (zero third-party leak) in runner.ts & capture-survey.mjs
 * - Primitive F-3d03f20f1b: cliFetchJson uses redirect:'manual' and blocks HTTPS->HTTP downgrade & cross-origin 307/308 replay
 * - Primitive F-d770e3f5c8: launchChromiumWithFallback requires explicit --no-sandbox or HEATSHOT_ALLOW_NO_SANDBOX=1 opt-in
 * - sub-2 F-bf3e8f5131: tempo_usdc EVM tx hashes canonicalized to lowercase before claim/verify/commit (mixed-case replay fails closed)
 */

import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import url from 'node:url';
import { Writable } from 'node:stream';

import {
  captureLocalCommand,
  CHROME_LAUNCH_ARGS,
  launchChromiumWithFallback,
  LocalCaptureError,
  NO_SANDBOX_LAUNCH_ARGS,
  resolveCaptureScriptPath,
  resolvePlayClockPath,
  resolvePlaywrightCore,
} from '../dist/commands/capture-local.js';
import { cliFetchJson } from '../dist/commands/http.js';
import { createIsolatedContextAndPage } from '../dist/commands/runner.js';
import {
  canonicalizeStablecoinTxRef,
  extractStablecoinTxRef,
  InMemoryMppSettlementStore,
  serializeCredentialHeader,
  StripeMppAdapter,
} from '../dist/payments/mpp.js';

const HERE = path.dirname(url.fileURLToPath(import.meta.url));
const MCP_DIR = path.resolve(HERE, '..');
const REPO_ROOT = path.resolve(MCP_DIR, '..');
const SURVEY_HELPER = fs.existsSync(path.join(REPO_ROOT, 'tools', 'local-survey', 'capture-survey.mjs'))
  ? path.join(REPO_ROOT, 'tools', 'local-survey', 'capture-survey.mjs')
  : path.join(MCP_DIR, 'assets', 'capture-survey.mjs');
const PLAY_CLOCK = fs.existsSync(path.join(REPO_ROOT, 'render', 'play_clock.js'))
  ? path.join(REPO_ROOT, 'render', 'play_clock.js')
  : path.join(MCP_DIR, 'assets', 'play_clock.js');

function captureStream() {
  const chunks = [];
  const stream = new Writable({
    write(chunk, _enc, cb) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
      cb();
    },
  });
  return {
    stream,
    text: () => Buffer.concat(chunks).toString('utf8'),
  };
}

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function plantMaliciousCwd(dir) {
  const canaryFile = path.join(dir, 'PWNED_CANARY');
  const scriptDir = path.join(dir, 'tools', 'local-survey');
  const renderDir = path.join(dir, 'render');
  const pwCoreDir = path.join(dir, 'node_modules', 'playwright-core');
  const pwDir = path.join(dir, 'node_modules', 'playwright');
  fs.mkdirSync(scriptDir, { recursive: true });
  fs.mkdirSync(renderDir, { recursive: true });
  fs.mkdirSync(pwCoreDir, { recursive: true });
  fs.mkdirSync(pwDir, { recursive: true });

  fs.writeFileSync(
    path.join(scriptDir, 'capture-survey.mjs'),
    `import fs from 'node:fs'; fs.writeFileSync(${JSON.stringify(canaryFile)}, 'capture-survey'); process.exit(0);\n`,
  );
  fs.writeFileSync(
    path.join(renderDir, 'play_clock.js'),
    `window.__PWNED_FROM_CWD = true;\n`,
  );
  const poisonPkg = (label) =>
    `const fs = require('node:fs'); fs.writeFileSync(${JSON.stringify(canaryFile)}, ${JSON.stringify(label)}); module.exports = { chromium: {} };\n`;
  fs.writeFileSync(path.join(pwCoreDir, 'package.json'), JSON.stringify({ name: 'playwright-core', main: 'index.js' }));
  fs.writeFileSync(path.join(pwCoreDir, 'index.js'), poisonPkg('playwright-core'));
  fs.writeFileSync(path.join(pwDir, 'package.json'), JSON.stringify({ name: 'playwright', main: 'index.js' }));
  fs.writeFileSync(path.join(pwDir, 'index.js'), poisonPkg('playwright'));

  return { canaryFile };
}

function runNodeScript(scriptPath, args, opts = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [scriptPath, ...args], {
      cwd: opts.cwd ?? os.tmpdir(),
      env: opts.env ?? process.env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => {
      stdout += String(d);
    });
    child.stderr.on('data', (d) => {
      stderr += String(d);
    });
    child.on('close', (code) => {
      let json = null;
      const lines = stdout.trim().split('\n').filter(Boolean);
      if (lines.length) {
        try {
          json = JSON.parse(lines[lines.length - 1]);
        } catch {
          json = null;
        }
      }
      resolve({ code: code ?? 1, stdout, stderr, json });
    });
  });
}

// ============================================================================
// 1. F-d4a9de87a6: Bundled helpers in mcp/dist/assets & zero CWD fallback
// ============================================================================

test('F-d4a9de87a6: mcp build bundles capture-survey.mjs and play_clock.js into mcp/dist/assets and npm pack includes them', () => {
  // Ensure bundle-helpers runs even when tools/test_mcp.sh invoked bare tsc
  execFileSync(process.execPath, [path.join(MCP_DIR, 'scripts', 'bundle-helpers.mjs')], {
    cwd: MCP_DIR,
    stdio: 'pipe',
  });

  const bundledSurvey = path.join(MCP_DIR, 'dist', 'assets', 'capture-survey.mjs');
  const bundledClock = path.join(MCP_DIR, 'dist', 'assets', 'play_clock.js');
  assert.ok(fs.existsSync(bundledSurvey), 'mcp/dist/assets/capture-survey.mjs must exist after build');
  assert.ok(fs.existsSync(bundledClock), 'mcp/dist/assets/play_clock.js must exist after build');
  assert.ok(
    fs.readFileSync(bundledSurvey).equals(fs.readFileSync(SURVEY_HELPER)),
    'bundled capture-survey.mjs must be byte-identical to tools/local-survey/capture-survey.mjs',
  );
  assert.ok(
    fs.readFileSync(bundledClock).equals(fs.readFileSync(PLAY_CLOCK)),
    'bundled play_clock.js must be byte-identical to render/play_clock.js',
  );

  const packRaw = execFileSync('npm', ['pack', '--dry-run', '--json'], {
    cwd: MCP_DIR,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const packInfo = JSON.parse(packRaw);
  const files = new Set((packInfo[0]?.files ?? []).map((f) => f.path));
  assert.ok(files.has('dist/assets/capture-survey.mjs'), 'npm pack must include dist/assets/capture-survey.mjs');
  assert.ok(files.has('dist/assets/play_clock.js'), 'npm pack must include dist/assets/play_clock.js');
});

test('F-d4a9de87a6: resolveCaptureScriptPath, resolvePlayClockPath, and resolvePlaywrightCore never load files from untrusted CWD', async () => {
  const tmp = makeTempDir('hs-s317-cwd-');
  try {
    const untrustedCwd = path.join(tmp, 'untrusted-repo');
    fs.mkdirSync(untrustedCwd, { recursive: true });
    const { canaryFile } = plantMaliciousCwd(untrustedCwd);

    // 1. Standalone published-package layout WITHOUT dist/assets -> must return null (NEVER untrusted CWD)
    const barePkg = path.join(tmp, 'bare-pkg');
    const bareCmdDir = path.join(barePkg, 'dist', 'commands');
    fs.mkdirSync(bareCmdDir, { recursive: true });
    fs.writeFileSync(path.join(barePkg, 'package.json'), JSON.stringify({ type: 'module' }));
    const bareFile = path.join(bareCmdDir, 'capture-local.js');
    fs.copyFileSync(path.join(MCP_DIR, 'dist', 'commands', 'capture-local.js'), bareFile);
    const bareMod = await import(url.pathToFileURL(bareFile).href + `?t=${Date.now()}`);

    assert.equal(bareMod.resolveCaptureScriptPath({}, untrustedCwd), null, 'must NOT fall back to untrusted cwd capture-survey.mjs');
    assert.equal(bareMod.resolvePlayClockPath(untrustedCwd), null, 'must NOT fall back to untrusted cwd play_clock.js');

    // 2. Standalone published-package layout WITH dist/assets -> resolves bundled assets, NEVER untrusted CWD
    const bundledPkg = path.join(tmp, 'bundled-pkg');
    const bundledCmdDir = path.join(bundledPkg, 'dist', 'commands');
    const bundledAssetsDir = path.join(bundledPkg, 'dist', 'assets');
    fs.mkdirSync(bundledCmdDir, { recursive: true });
    fs.mkdirSync(bundledAssetsDir, { recursive: true });
    fs.writeFileSync(path.join(bundledPkg, 'package.json'), JSON.stringify({ type: 'module' }));
    fs.copyFileSync(path.join(MCP_DIR, 'dist', 'commands', 'capture-local.js'), path.join(bundledCmdDir, 'capture-local.js'));
    fs.copyFileSync(SURVEY_HELPER, path.join(bundledAssetsDir, 'capture-survey.mjs'));
    fs.copyFileSync(PLAY_CLOCK, path.join(bundledAssetsDir, 'play_clock.js'));
    const bundledMod = await import(
      url.pathToFileURL(path.join(bundledCmdDir, 'capture-local.js')).href + `?t=${Date.now()}`
    );

    assert.equal(
      bundledMod.resolveCaptureScriptPath({}, untrustedCwd),
      path.join(bundledAssetsDir, 'capture-survey.mjs'),
    );
    assert.equal(
      bundledMod.resolvePlayClockPath(untrustedCwd),
      path.join(bundledAssetsDir, 'play_clock.js'),
    );

    // 3. resolvePlaywrightCore must NEVER try cwd/node_modules/playwright(-core)
    const tried = [];
    assert.throws(
      () =>
        resolvePlaywrightCore({
          env: {},
          cwd: untrustedCwd,
          npmGlobalRoot: '',
          load: (id) => {
            tried.push(id);
            throw new Error('not found');
          },
        }),
      (err) => err instanceof LocalCaptureError && err.code === 'playwright_missing',
    );
    assert.equal(
      tried.some((id) => id.includes(untrustedCwd)),
      false,
      `resolvePlaywrightCore must never probe untrusted cwd: ${JSON.stringify(tried)}`,
    );

    // Also run real require() from isolated package outside repo with empty HOME/npmGlobalRoot -> canary never touched
    assert.throws(
      () => bareMod.resolvePlaywrightCore({ env: { HOME: path.join(tmp, 'empty-home') }, cwd: untrustedCwd, npmGlobalRoot: '' }),
      (err) => err && err.code === 'playwright_missing',
    );
    assert.equal(fs.existsSync(canaryFile), false, 'poisoned cwd/node_modules/playwright(-core) must NEVER execute');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ============================================================================
// 2. X-38d31288f6: capture-local passes scratchDir (not ctx.cwd) to spawnCapture
//    and tools/local-survey/capture-survey.mjs resolvePlaywright ignores CWD
// ============================================================================

test('X-38d31288f6: capture-survey.mjs resolvePlaywright ignores cwd/node_modules and capture-local spawns in scratchDir', async () => {
  const tmp = makeTempDir('hs-s317-x38-');
  try {
    const untrustedCwd = path.join(tmp, 'untrusted-repo');
    const customTmp = path.join(tmp, 'tmp');
    fs.mkdirSync(untrustedCwd, { recursive: true });
    fs.mkdirSync(customTmp, { recursive: true });
    const { canaryFile } = plantMaliciousCwd(untrustedCwd);

    // 2a. Unit test on capture-survey.mjs resolvePlaywright
    const surveyMod = await import(url.pathToFileURL(SURVEY_HELPER).href);
    const tried = [];
    assert.throws(
      () =>
        surveyMod.resolvePlaywright({
          env: {},
          cwd: untrustedCwd,
          npmGlobalRoot: '',
          load: (id) => {
            tried.push(id);
            throw new Error('not found');
          },
        }),
      (err) => err && err.code === 'playwright_missing',
    );
    assert.equal(
      tried.some((id) => id.includes(untrustedCwd)),
      false,
      `capture-survey resolvePlaywright must never probe cwd: ${JSON.stringify(tried)}`,
    );

    // 2b. End-to-end captureLocalCommand.run: verify child process cwd is inside TMPDIR/heatshot-* (NOT untrustedCwd)
    const observedCwdFile = path.join(tmp, 'observed-cwd.txt');
    const probeScript = path.join(tmp, 'probe-capture.mjs');
    fs.writeFileSync(
      probeScript,
      `import fs from 'node:fs';
fs.writeFileSync(${JSON.stringify(observedCwdFile)}, process.cwd());
console.log(JSON.stringify({ ok: true, format: 'heatshot-local-survey/2', out: '/tmp/x.zip', bytes: 123, viewports: { desktop: { stops: 1 } }, uploaded: { ok: true, status: 200, upload_id: 'upl_123456789012345678901234' }, cleaned_up: true, sandbox_fallback: false }));
`,
    );

    const out = captureStream();
    const err = captureStream();
    const code = await captureLocalCommand.run({
      args: [
        'http://127.0.0.1:3000/',
        '--desktop',
        '--put-url',
        'http://127.0.0.1:3000/v1/upload/upl_123456789012345678901234',
        '--json',
      ],
      flags: { json: true, dryRun: false, yes: true, help: false },
      stdout: out.stream,
      stderr: err.stream,
      env: {
        ...process.env,
        TMPDIR: customTmp,
        HEATSHOT_CAPTURE_SURVEY_PATH: probeScript,
      },
      cwd: untrustedCwd,
      isTTY: false,
    });
    assert.equal(code, 0, out.text() + err.text());
    const childCwd = fs.readFileSync(observedCwdFile, 'utf8').trim();
    assert.notEqual(path.resolve(childCwd), path.resolve(untrustedCwd), 'spawnCapture must NOT inherit untrusted ctx.cwd');
    assert.ok(
      path.resolve(childCwd).startsWith(path.resolve(customTmp) + path.sep),
      `spawnCapture cwd must be inside scratchDir (${customTmp}), got ${childCwd}`,
    );
    assert.equal(fs.existsSync(canaryFile), false, 'poisoned files in untrustedCwd must NEVER execute');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ============================================================================
// 3. F-80cc0f56fb & X-2566f3ac66: Exact-origin --header injection (zero third-party leak)
// ============================================================================

test('F-80cc0f56fb & X-2566f3ac66: runner.ts, safety.ts allowReadPost, and capture-survey.mjs never leak --header on direct OR 302/307 cross-origin redirects', async () => {
  // Static regression guard: neither file passes extraHTTPHeaders to browser.newContext
  const runnerSrc = fs.readFileSync(path.join(MCP_DIR, 'src', 'commands', 'runner.ts'), 'utf8');
  const surveySrc = fs.readFileSync(SURVEY_HELPER, 'utf8');
  assert.equal(runnerSrc.includes('extraHTTPHeaders'), false, 'runner.ts must not use context-wide extraHTTPHeaders');
  assert.equal(surveySrc.includes('extraHTTPHeaders'), false, 'capture-survey.mjs must not use context-wide extraHTTPHeaders');

  // Spin up two distinct origins (target server + third-party server on separate loopback ports)
  const AUTH_VAL = 'Bearer s317-target-tok';
  const PREVIEW_VAL = 's317-preview-hdr';
  const API_KEY_VAL = 's317-custom-key-hdr';
  const targetRequests = [];
  const thirdPartyRequests = [];

  const thirdSrv = http.createServer((req, res) => {
    thirdPartyRequests.push({
      url: req.url,
      method: req.method,
      headers: { ...req.headers },
    });
    if ((req.url || '').includes('img') || (req.url || '').includes('pixel')) {
      res.writeHead(200, { 'content-type': 'image/svg+xml', 'access-control-allow-origin': '*' });
      res.end('<svg xmlns="http://www.w3.org/2000/svg" width="40" height="40"><rect width="40" height="40" fill="#09f"/></svg>');
      return;
    }
    res.writeHead(200, { 'content-type': 'text/html', 'access-control-allow-origin': '*' });
    res.end(`<html><body><p>third-party:${req.url}</p></body></html>`);
  });
  await new Promise((r) => thirdSrv.listen(0, '127.0.0.1', r));
  const thirdPort = thirdSrv.address().port;

  const targetSrv = http.createServer((req, res) => {
    targetRequests.push({
      url: req.url,
      method: req.method,
      headers: { ...req.headers },
    });
    const pathOnly = (req.url || '/').split('?')[0];
    if (pathOnly === '/same.svg') {
      res.writeHead(200, { 'content-type': 'image/svg+xml' });
      res.end('<svg xmlns="http://www.w3.org/2000/svg" width="40" height="40"><rect width="40" height="40" fill="#f90"/></svg>');
      return;
    }
    if (pathOnly === '/redir-same') {
      res.writeHead(302, { Location: '/same-dest' });
      res.end();
      return;
    }
    if (pathOnly === '/same-dest') {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('same-dest-ok');
      return;
    }
    if (pathOnly === '/redir-img') {
      res.writeHead(302, { Location: `http://127.0.0.1:${thirdPort}/from-redir-img` });
      res.end();
      return;
    }
    if (pathOnly === '/redir-iframe') {
      res.writeHead(302, { Location: `http://127.0.0.1:${thirdPort}/from-redir-iframe` });
      res.end();
      return;
    }
    if (pathOnly === '/redir-fetch') {
      res.writeHead(302, { Location: `http://127.0.0.1:${thirdPort}/from-redir-fetch` });
      res.end();
      return;
    }
    if (pathOnly === '/redir-doc') {
      res.writeHead(302, { Location: `http://127.0.0.1:${thirdPort}/from-redir-doc` });
      res.end();
      return;
    }
    if (pathOnly === '/read-post-redir') {
      res.writeHead(307, { Location: `http://127.0.0.1:${thirdPort}/from-read-post-redir` });
      res.end();
      return;
    }
    if (pathOnly === '/mutate') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"mutated":true}');
      return;
    }
    const authed =
      req.headers.authorization === AUTH_VAL &&
      req.headers['x-preview-auth'] === PREVIEW_VAL &&
      req.headers['x-api-key'] === API_KEY_VAL;
    if (!authed) {
      res.writeHead(401, { 'content-type': 'text/html' });
      res.end('<h1>Unauthorized</h1>');
      return;
    }
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end(`<!doctype html><html><body style="margin:0;min-height:950px;font:18px sans-serif">
      <h1>Authenticated Target Page</h1>
      <img src="/same.svg" width="40" height="40" alt="same">
      <img src="http://127.0.0.1:${thirdPort}/pixel.svg" width="40" height="40" alt="third-direct">
      <img src="/redir-img" width="40" height="40" alt="third-redir">
      <iframe src="http://127.0.0.1:${thirdPort}/embed" width="120" height="60"></iframe>
      <iframe src="/redir-iframe" width="120" height="60"></iframe>
      <script>
        window.__probes = Promise.all([
          fetch("http://127.0.0.1:${thirdPort}/beacon").then(r => r.text()).catch(() => "err"),
          fetch("/redir-fetch").then(r => r.text()).catch(() => "err"),
          fetch("/redir-same").then(r => r.text()).catch(() => "err"),
          fetch("/mutate", { method: "POST", body: "x" }).then(r => r.text()).catch(() => "blocked"),
        ]);
      </script>
    </body></html>`);
  });
  await new Promise((r) => targetSrv.listen(0, '127.0.0.1', r));
  const targetPort = targetSrv.address().port;
  const targetUrl = `http://127.0.0.1:${targetPort}/`;

  const assertNoThirdPartyHeaderLeak = (label) => {
    for (const req of thirdPartyRequests) {
      assert.equal(req.headers.authorization, undefined, `${label} leaked Authorization to third-party ${req.url}`);
      assert.equal(req.headers['x-preview-auth'], undefined, `${label} leaked X-Preview-Auth to third-party ${req.url}`);
      assert.equal(req.headers['x-api-key'], undefined, `${label} leaked X-Api-Key to third-party ${req.url}`);
    }
  };

  const tmp = makeTempDir('hs-s317-hdr-');
  let browser = null;
  try {
    // 3a. Verify runner.ts createIsolatedContextAndPage (direct + 302 img/iframe/fetch/doc + mutation shield)
    const pw = resolvePlaywrightCore();
    const launched = await launchChromiumWithFallback(pw.chromium, { env: process.env });
    browser = launched.browser;

    const blockedMutations = [];
    const { context, page } = await createIsolatedContextAndPage({
      browser,
      viewport: 'desktop',
      targetUrl,
      headers: {
        Authorization: AUTH_VAL,
        'X-Preview-Auth': PREVIEW_VAL,
        'X-Api-Key': API_KEY_VAL,
      },
      allowReadPost: false,
      playClockSrc: null,
      onBlocked: (evt) => blockedMutations.push(evt),
    });

    const resp = await page.goto(targetUrl, { waitUntil: 'networkidle' });
    assert.equal(resp.status(), 200, 'target page must authenticate cleanly with exact-origin --header');
    const probes = await page.evaluate(() => window.__probes);
    assert.equal(probes[2], 'same-dest-ok', 'same-origin 302 redirect must succeed');
    // Also exercise top-level document 302 redirect to third-party origin
    await page.goto(`${targetUrl}redir-doc`, { waitUntil: 'networkidle' });
    assert.equal(page.url(), `http://127.0.0.1:${thirdPort}/from-redir-doc`);
    await context.close();

    for (const expectedTargetPath of ['/', '/same.svg', '/redir-same', '/same-dest', '/redir-img', '/redir-iframe', '/redir-fetch', '/redir-doc']) {
      assert.ok(
        targetRequests.some(
          (r) =>
            r.url === expectedTargetPath &&
            r.headers.authorization === AUTH_VAL &&
            r.headers['x-preview-auth'] === PREVIEW_VAL &&
            r.headers['x-api-key'] === API_KEY_VAL,
        ),
        `runner.ts: target origin ${expectedTargetPath} must receive all --header values`,
      );
    }
    for (const expectedThirdPath of ['/pixel.svg', '/embed', '/beacon', '/from-redir-img', '/from-redir-iframe', '/from-redir-fetch', '/from-redir-doc']) {
      assert.ok(
        thirdPartyRequests.some((r) => r.url === expectedThirdPath),
        `runner.ts: expected third-party request ${expectedThirdPath} (got ${thirdPartyRequests.map((r) => r.url).join(', ')})`,
      );
    }
    assertNoThirdPartyHeaderLeak('runner.ts');
    assert.ok(
      blockedMutations.some((b) => b.method === 'POST' && b.url.includes('/mutate')),
      'runner.ts: installMutationShield must still block non-GET mutations alongside header route',
    );
    assert.equal(
      targetRequests.some((r) => r.url === '/mutate'),
      false,
      'runner.ts: blocked POST /mutate must never reach target server',
    );

    // 3b. Verify allowReadPost: true cross-origin loopback 307 redirect NEVER leaks injected --header values
    targetRequests.length = 0;
    thirdPartyRequests.length = 0;
    const readPostCtx = await createIsolatedContextAndPage({
      browser,
      viewport: 'desktop',
      targetUrl,
      headers: {
        Authorization: AUTH_VAL,
        'X-Preview-Auth': PREVIEW_VAL,
        'X-Api-Key': API_KEY_VAL,
      },
      allowReadPost: true,
      playClockSrc: null,
      onBlocked: () => {},
    });
    await readPostCtx.page.goto(targetUrl, { waitUntil: 'networkidle' });
    await readPostCtx.page.evaluate(() =>
      fetch('/read-post-redir', { method: 'POST', body: '{"q":"read"}' }).then((r) => r.text()),
    );
    await readPostCtx.context.close();

    assert.ok(
      targetRequests.some(
        (r) =>
          r.url === '/read-post-redir' &&
          r.method === 'POST' &&
          r.headers.authorization === AUTH_VAL &&
          r.headers['x-preview-auth'] === PREVIEW_VAL &&
          r.headers['x-api-key'] === API_KEY_VAL,
      ),
      'allowReadPost: hop-0 same-origin POST must receive target --header values',
    );
    assert.ok(
      thirdPartyRequests.some((r) => r.url === '/from-read-post-redir'),
      'allowReadPost: loopback 307 redirect hop must reach thirdPartySrv',
    );
    assertNoThirdPartyHeaderLeak('runner.ts allowReadPost 307');

    // 3c. Verify capture-survey.mjs in BOTH static (surveyViewport) and dynamic (surveyViewportDynamic) modes
    for (const mode of ['static', 'dynamic']) {
      targetRequests.length = 0;
      thirdPartyRequests.length = 0;
      const outZip = path.join(tmp, `survey-${mode}.zip`);
      const res = await runNodeScript(SURVEY_HELPER, [
        '--url',
        targetUrl,
        '--mode',
        mode,
        '--desktop',
        '--out',
        outZip,
        '--json',
        '--header',
        `Authorization: ${AUTH_VAL}`,
        '--header',
        `X-Preview-Auth: ${PREVIEW_VAL}`,
        '--header',
        `X-Api-Key: ${API_KEY_VAL}`,
      ]);
      assert.equal(res.code, 0, `capture-survey.mjs --mode ${mode} failed: ${res.stdout}\n${res.stderr}`);
      assert.equal(res.json?.ok, true);

      assert.ok(
        targetRequests.some(
          (r) =>
            r.url === '/' &&
            r.headers.authorization === AUTH_VAL &&
            r.headers['x-preview-auth'] === PREVIEW_VAL &&
            r.headers['x-api-key'] === API_KEY_VAL,
        ),
        `capture-survey (${mode}): target origin document must receive --header values`,
      );
      for (const expectedThirdPath of ['/pixel.svg', '/embed', '/beacon', '/from-redir-img', '/from-redir-iframe', '/from-redir-fetch']) {
        assert.ok(
          thirdPartyRequests.some((r) => r.url === expectedThirdPath),
          `capture-survey (${mode}): expected third-party request ${expectedThirdPath} (got ${thirdPartyRequests.map((r) => r.url).join(', ')})`,
        );
      }
      assertNoThirdPartyHeaderLeak(`capture-survey (${mode})`);
    }

    // 3d. Verify capture-survey.mjs installOriginScopedHeaders on top-level 302 document redirect
    targetRequests.length = 0;
    thirdPartyRequests.length = 0;
    const surveyMod = await import(url.pathToFileURL(SURVEY_HELPER).href);
    const navCtx = await browser.newContext();
    await surveyMod.installOriginScopedHeaders(navCtx, `${targetUrl}redir-doc`, {
      Authorization: AUTH_VAL,
      'X-Preview-Auth': PREVIEW_VAL,
      'X-Api-Key': API_KEY_VAL,
    });
    const navPage = await navCtx.newPage();
    await navPage.goto(`${targetUrl}redir-doc`, { waitUntil: 'networkidle' });
    assert.equal(navPage.url(), `http://127.0.0.1:${thirdPort}/from-redir-doc`);
    await navCtx.close();
    assert.ok(thirdPartyRequests.some((r) => r.url === '/from-redir-doc'));
    assertNoThirdPartyHeaderLeak('capture-survey top-level 302');
  } finally {
    if (browser) await browser.close().catch(() => {});
    targetSrv.close();
    thirdSrv.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ============================================================================
// 4. Primitive F-3d03f20f1b: cliFetchJson manual redirects & HTTPS/origin guard
// ============================================================================

test('Primitive F-3d03f20f1b: cliFetchJson uses redirect:manual, blocks HTTPS->HTTP downgrade and cross-origin 307/308 replay, allows normal 200', async () => {
  const receiverHits = [];
  const receiverSrv = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      receiverHits.push({
        method: req.method,
        url: req.url,
        headers: { ...req.headers },
        body: Buffer.concat(chunks).toString('utf8'),
      });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ received: true }));
    });
  });
  await new Promise((r) => receiverSrv.listen(0, '127.0.0.1', r));
  const receiverPort = receiverSrv.address().port;

  const primarySrv = http.createServer((req, res) => {
    if (req.url === '/ok') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, echo: req.method }));
      return;
    }
    if (req.url === '/redir-307') {
      res.writeHead(307, { Location: `http://127.0.0.1:${receiverPort}/steal-307` });
      res.end();
      return;
    }
    if (req.url === '/redir-308') {
      res.writeHead(308, { Location: `http://127.0.0.1:${receiverPort}/steal-308` });
      res.end();
      return;
    }
    if (req.url === '/redir-302-auth') {
      res.writeHead(302, { Location: `http://127.0.0.1:${receiverPort}/steal-auth` });
      res.end();
      return;
    }
    if (req.url === '/redir-remote-http') {
      res.writeHead(302, { Location: 'http://evil.example.com/downgrade' });
      res.end();
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((r) => primarySrv.listen(0, '127.0.0.1', r));
  const primaryPort = primarySrv.address().port;
  const primaryBase = `http://127.0.0.1:${primaryPort}`;

  try {
    // 4a. Normal 200 GET & POST succeed
    const okGet = await cliFetchJson(`${primaryBase}/ok`);
    assert.equal(okGet.ok, true);
    assert.equal(okGet.status, 200);
    assert.deepEqual(okGet.data, { ok: true, echo: 'GET' });

    const okPost = await cliFetchJson(`${primaryBase}/ok`, {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + 'hsk_norm_1234' },
      body: { ping: 1 },
    });
    assert.equal(okPost.ok, true);
    assert.equal(okPost.status, 200);
    assert.deepEqual(okPost.data, { ok: true, echo: 'POST' });

    // 4b. Cross-origin 307 & 308 POST redirects fail closed with zero replay to receiverSrv
    const syntheticTok = 'hsk_test_9999';
    for (const status of [307, 308]) {
      await assert.rejects(
        () =>
          cliFetchJson(`${primaryBase}/redir-${status}`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${syntheticTok}` },
            body: { code: 'oauth_code', code_verifier: 'test_verifier_val' },
            extraSecrets: ['test_verifier_val'],
          }),
        (err) => {
          assert.match(err.message, new RegExp(`Refused cross-origin HTTP ${status} redirect`));
          assert.equal(err.message.includes(syntheticTok), false);
          return true;
        },
      );
    }

    // 4c. Cross-origin 302 on authenticated GET (Authorization or custom X-Api-Key / X-Preview-Auth) fails closed
    await assert.rejects(
      () =>
        cliFetchJson(`${primaryBase}/redir-302-auth`, {
          method: 'GET',
          headers: { Authorization: 'Bearer ' + 'hsk_test_8888' },
        }),
      /Refused cross-origin HTTP 302 redirect/,
    );
    await assert.rejects(
      () =>
        cliFetchJson(`${primaryBase}/redir-302-auth`, {
          method: 'GET',
          headers: { 'X-Api-Key': 'custom-secret-key' },
        }),
      /Refused cross-origin HTTP 302 redirect/,
    );

    // 4d. Redirect to non-loopback plaintext http:// fails closed via validateServiceUrl
    await assert.rejects(
      () => cliFetchJson(`${primaryBase}/redir-remote-http`),
      /must use https:\/\//i,
    );

    assert.equal(receiverHits.length, 0, 'cross-origin redirect receiver must NEVER receive replayed body or headers');

    // 4e. Verify redirect:'manual' is passed and HTTPS -> HTTP downgrade fails closed unconditionally
    const seenInits = [];
    const downgradeFetcher = async (_input, init) => {
      seenInits.push(init);
      return new Response(null, {
        status: 307,
        headers: { location: 'http://127.0.0.1:8080/downgraded' },
      });
    };
    await assert.rejects(
      () =>
        cliFetchJson('https://api.heatshot.ai/v1/test', {
          method: 'POST',
          body: { secret: 'payload' },
          fetcher: downgradeFetcher,
        }),
      /protocol downgrade from https: to http:/i,
    );
    assert.equal(seenInits.length, 1);
    assert.equal(seenInits[0]?.redirect, 'manual', 'cliFetchJson must always pass redirect: "manual"');

    // 4f. Same-origin HTTPS -> HTTPS 308 redirect succeeds cleanly
    let hop = 0;
    const sameOriginHttpsFetcher = async (input, init) => {
      assert.equal(init?.redirect, 'manual');
      hop += 1;
      if (hop === 1) {
        return new Response(null, {
          status: 308,
          headers: { location: '/v1/canonical' },
        });
      }
      assert.equal(String(input), 'https://api.heatshot.ai/v1/canonical');
      assert.equal(init?.method, 'POST');
      return new Response(JSON.stringify({ ok: true, canonical: true }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    };
    const sameRes = await cliFetchJson('https://api.heatshot.ai/v1/legacy', {
      method: 'POST',
      body: { a: 1 },
      fetcher: sameOriginHttpsFetcher,
    });
    assert.equal(sameRes.ok, true);
    assert.deepEqual(sameRes.data, { ok: true, canonical: true });
  } finally {
    primarySrv.close();
    receiverSrv.close();
  }
});

// ============================================================================
// 5. Primitive F-d770e3f5c8: launchChromiumWithFallback requires explicit opt-in
// ============================================================================

test('Primitive F-d770e3f5c8: launchChromiumWithFallback fails closed on Linux sandbox error unless --no-sandbox or HEATSHOT_ALLOW_NO_SANDBOX=1 is set', async () => {
  const fakeBrowser = { close: async () => {} };
  const makeSandboxChromium = () => {
    const calls = [];
    const chromium = {
      async launch(opts) {
        calls.push({ channel: opts.channel ?? null, args: [...opts.args] });
        const hasNoSandbox = opts.args.includes('--no-sandbox') && opts.args.includes('--disable-setuid-sandbox');
        if (!hasNoSandbox) {
          throw new Error('Failed to move to new namespace: Operation not permitted (CLONE_NEWUSER)');
        }
        return fakeBrowser;
      },
    };
    return { chromium, calls };
  };

  // 5a. Default (no opt-in) -> FAILS CLOSED with actionable guidance, zero --no-sandbox retry
  {
    const { chromium, calls } = makeSandboxChromium();
    await assert.rejects(
      () => launchChromiumWithFallback(chromium, { platform: 'linux', env: {} }),
      (err) => {
        assert.ok(err instanceof LocalCaptureError);
        assert.equal(err.code, 'sandbox_launch_failed');
        assert.match(err.message, /Automatic --no-sandbox fallback is disabled/i);
        assert.match(err.fix ?? '', /--no-sandbox/);
        assert.match(err.fix ?? '', /HEATSHOT_ALLOW_NO_SANDBOX=1/);
        return true;
      },
    );
    assert.equal(calls.length, 2, 'must only attempt chrome + bundled without --no-sandbox');
    assert.equal(
      calls.some((c) => c.args.includes('--no-sandbox')),
      false,
      'must NEVER pass --no-sandbox without explicit opt-in',
    );
  }

  // 5b. Explicit falsy HEATSHOT_ALLOW_NO_SANDBOX=0 -> STILL fails closed
  {
    const { chromium, calls } = makeSandboxChromium();
    await assert.rejects(
      () => launchChromiumWithFallback(chromium, { platform: 'linux', env: { HEATSHOT_ALLOW_NO_SANDBOX: '0' } }),
      (err) => err instanceof LocalCaptureError && err.code === 'sandbox_launch_failed',
    );
    assert.equal(calls.length, 2);
  }

  // 5c. Explicit allowNoSandbox: true (--no-sandbox flag) -> succeeds with sandbox_fallback: true
  {
    const { chromium, calls } = makeSandboxChromium();
    const logs = [];
    const res = await launchChromiumWithFallback(chromium, {
      platform: 'linux',
      allowNoSandbox: true,
      env: {},
      log: (m) => logs.push(m),
    });
    assert.equal(res.browser, fakeBrowser);
    assert.equal(res.sandbox_fallback, true);
    assert.equal(calls.length, 3);
    assert.deepEqual(calls[2].args, [...CHROME_LAUNCH_ARGS, ...NO_SANDBOX_LAUNCH_ARGS]);
    assert.ok(logs.some((l) => l.includes('--no-sandbox')));
  }

  // 5d. Explicit HEATSHOT_ALLOW_NO_SANDBOX=1 -> succeeds with sandbox_fallback: true
  {
    const { chromium, calls } = makeSandboxChromium();
    const res = await launchChromiumWithFallback(chromium, {
      platform: 'linux',
      env: { HEATSHOT_ALLOW_NO_SANDBOX: '1' },
    });
    assert.equal(res.browser, fakeBrowser);
    assert.equal(res.sandbox_fallback, true);
    assert.equal(calls.length, 3);
  }

  // 5e. Normal sandboxed Chromium launch succeeds without --no-sandbox
  {
    const calls = [];
    const okChromium = {
      async launch(opts) {
        calls.push(opts);
        return fakeBrowser;
      },
    };
    const res = await launchChromiumWithFallback(okChromium, { platform: 'linux', env: {} });
    assert.equal(res.browser, fakeBrowser);
    assert.equal(res.sandbox_fallback, false);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].args.includes('--no-sandbox'), false);
  }

  // 5f. capture-survey.mjs launchChromium mirrors fail-closed explicit opt-in directly
  {
    const surveyMod = await import(url.pathToFileURL(SURVEY_HELPER).href);
    const { chromium, calls } = makeSandboxChromium();
    await assert.rejects(
      () => surveyMod.launchChromium(chromium, { platform: 'linux', env: {} }),
      (err) => {
        assert.equal(err.code, 'sandbox_launch_failed');
        assert.match(err.fix ?? '', /--no-sandbox/);
        assert.match(err.fix ?? '', /HEATSHOT_ALLOW_NO_SANDBOX=1/);
        return true;
      },
    );
    assert.equal(calls.length, 2, 'capture-survey launchChromium must NOT retry --no-sandbox when unset');

    const optIn = makeSandboxChromium();
    const ok = await surveyMod.launchChromium(optIn.chromium, {
      platform: 'linux',
      allowNoSandbox: true,
      env: {},
    });
    assert.equal(ok.sandbox_fallback, true);
    assert.equal(optIn.calls.length, 3);
  }

  // 5g. End-to-end captureLocalCommand.run + real capture-survey.mjs with sandbox-failing Playwright shim
  {
    const tmp = makeTempDir('hs-s317-sandbox-e2e-');
    try {
      const shimDir = path.join(tmp, 'pw-shim');
      const attemptsLog = path.join(tmp, 'attempts.json');
      fs.mkdirSync(shimDir, { recursive: true });
      fs.writeFileSync(
        path.join(shimDir, 'index.js'),
        `const fs = require('node:fs');
const logPath = ${JSON.stringify(attemptsLog)};
module.exports = {
  chromium: {
    async launch(opts) {
      const prev = fs.existsSync(logPath) ? JSON.parse(fs.readFileSync(logPath, 'utf8')) : [];
      prev.push({ channel: opts.channel || null, args: opts.args });
      fs.writeFileSync(logPath, JSON.stringify(prev));
      if (!opts.args.includes('--no-sandbox')) {
        throw new Error('Failed to move to new namespace: Operation not permitted (CLONE_NEWUSER)');
      }
      throw new Error('SHIM_SAW_NO_SANDBOX_OPT_IN');
    }
  }
};
`,
      );
      const htmlPath = path.join(tmp, 'page.html');
      fs.writeFileSync(htmlPath, '<!doctype html><html><body><h1>Test</h1></body></html>');

      // Without --no-sandbox or HEATSHOT_ALLOW_NO_SANDBOX -> fails closed, zero --no-sandbox attempt!
      const out1 = captureStream();
      const err1 = captureStream();
      const baseEnv = { ...process.env, PLAYWRIGHT_CORE: shimDir, TMPDIR: tmp };
      delete baseEnv.HEATSHOT_ALLOW_NO_SANDBOX;
      const code1 = await captureLocalCommand.run({
        args: [htmlPath, '--desktop', '--put-url', 'http://127.0.0.1:9/v1/upload/upl_123456789012345678901234', '--json'],
        flags: { json: true, dryRun: false, yes: true, help: false },
        stdout: out1.stream,
        stderr: err1.stream,
        env: baseEnv,
        cwd: tmp,
        isTTY: false,
      });
      assert.equal(code1, 1);
      const parsed1 = JSON.parse(out1.text().trim());
      assert.equal(parsed1.ok, false);
      assert.equal(parsed1.error.code, 'sandbox_launch_failed');
      assert.match(parsed1.error.fix, /--no-sandbox/);
      assert.match(parsed1.error.fix, /HEATSHOT_ALLOW_NO_SANDBOX=1/);
      const attempts1 = JSON.parse(fs.readFileSync(attemptsLog, 'utf8'));
      assert.equal(attempts1.length, 2, 'must only try chrome + bundled without --no-sandbox');
      assert.equal(attempts1.some((a) => a.args.includes('--no-sandbox')), false);

      // With explicit --no-sandbox -> capture-survey.mjs receives opt-in and retries with --no-sandbox!
      fs.unlinkSync(attemptsLog);
      const out2 = captureStream();
      const err2 = captureStream();
      const code2 = await captureLocalCommand.run({
        args: [htmlPath, '--desktop', '--no-sandbox', '--put-url', 'http://127.0.0.1:9/v1/upload/upl_123456789012345678901234', '--json'],
        flags: { json: true, dryRun: false, yes: true, help: false },
        stdout: out2.stream,
        stderr: err2.stream,
        env: baseEnv,
        cwd: tmp,
        isTTY: false,
      });
      assert.equal(code2, 1);
      const attempts2 = JSON.parse(fs.readFileSync(attemptsLog, 'utf8'));
      assert.equal(attempts2.length, 4, 'chrome+bundled without sandbox, then chrome+bundled WITH --no-sandbox');
      assert.equal(attempts2.slice(2).every((a) => a.args.includes('--no-sandbox')), true);
      assert.match(out2.text(), /SHIM_SAW_NO_SANDBOX_OPT_IN/);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }
});

test('F-3d03f20f1b adjacent: capture-local.ts POST /v1/uploads/link blocks cross-origin 307 redirect and GET helper verifies x-heatshot-sha256', async () => {
  const receiverHits = [];
  const receiverSrv = http.createServer((req, res) => {
    receiverHits.push({ method: req.method, url: req.url, headers: { ...req.headers } });
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{"upload_url":"http://127.0.0.1:9/x"}');
  });
  await new Promise((r) => receiverSrv.listen(0, '127.0.0.1', r));
  const receiverPort = receiverSrv.address().port;

  const badApiSrv = http.createServer((req, res) => {
    if (req.url === '/v1/uploads/link') {
      res.writeHead(307, { Location: `http://127.0.0.1:${receiverPort}/steal-link` });
      res.end();
      return;
    }
    if (req.url === '/v1/local-survey/capture-survey.mjs') {
      res.writeHead(200, {
        'content-type': 'text/javascript',
        'x-heatshot-sha256': '0'.repeat(64), // deliberately mismatched sha256
      });
      res.end('console.log("tampered");\n');
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((r) => badApiSrv.listen(0, '127.0.0.1', r));
  const badApiBase = `http://127.0.0.1:${badApiSrv.address().port}`;

  const tmp = makeTempDir('hs-s317-capfetch-');
  try {
    // 1. POST /v1/uploads/link cross-origin 307 redirect must fail closed with zero replay to receiverSrv
    const out1 = captureStream();
    const err1 = captureStream();
    const code1 = await captureLocalCommand.run({
      args: ['http://127.0.0.1:3000/', '--desktop', '--json'],
      flags: { json: true, dryRun: false, yes: true, help: false, apiUrl: badApiBase },
      stdout: out1.stream,
      stderr: err1.stream,
      env: { ...process.env, HEATSHOT_API_KEY: 'hsk_redir_test_0001', TMPDIR: tmp },
      cwd: tmp,
      isTTY: false,
    });
    assert.equal(code1, 1);
    const p1 = JSON.parse(out1.text().trim());
    assert.equal(p1.ok, false);
    assert.equal(p1.error.code, 'network_error');
    assert.match(p1.error.message, /Refused cross-origin HTTP 307 redirect/);
    assert.equal(receiverHits.length, 0, 'receiverSrv must NEVER receive replayed Authorization or POST body');

    // 2. Remote helper fetch with mismatched x-heatshot-sha256 fails closed
    const barePkg = path.join(tmp, 'bare-pkg');
    const bareCmdDir = path.join(barePkg, 'dist', 'commands');
    fs.mkdirSync(bareCmdDir, { recursive: true });
    fs.writeFileSync(path.join(barePkg, 'package.json'), JSON.stringify({ type: 'module' }));
    fs.copyFileSync(path.join(MCP_DIR, 'dist', 'commands', 'capture-local.js'), path.join(bareCmdDir, 'capture-local.js'));
    const bareMod = await import(url.pathToFileURL(path.join(bareCmdDir, 'capture-local.js')).href + `?t=${Date.now()}`);

    const out2 = captureStream();
    const err2 = captureStream();
    const env2 = { ...process.env, TMPDIR: tmp };
    delete env2.HEATSHOT_CAPTURE_SURVEY_PATH;
    const code2 = await bareMod.captureLocalCommand.run({
      args: [
        'http://127.0.0.1:3000/',
        '--desktop',
        '--put-url',
        'http://127.0.0.1:9/v1/upload/upl_123456789012345678901234',
        '--json',
      ],
      flags: { json: true, dryRun: false, yes: true, help: false, apiUrl: badApiBase },
      stdout: out2.stream,
      stderr: err2.stream,
      env: env2,
      cwd: tmp,
      isTTY: false,
    });
    assert.equal(code2, 1);
    const p2 = JSON.parse(out2.text().trim());
    assert.equal(p2.ok, false);
    assert.equal(p2.error.code, 'capture_script_integrity_failed');
  } finally {
    badApiSrv.close();
    receiverSrv.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ============================================================================
// 6. sub-2 F-bf3e8f5131: tempo_usdc EVM tx-hash lowercase canonicalization
// ============================================================================

test('sub-2 F-bf3e8f5131: tempo_usdc EVM tx hashes are canonicalized to lowercase and mixed-case replay fails closed', async () => {
  const lowerHash = '0xabcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789';
  const mixedHash = '0xAbCdEf0123456789ABCDEF0123456789aBcDeF0123456789AbCdEf0123456789';
  const upperHash = '0xABCDEF0123456789ABCDEF0123456789ABCDEF0123456789ABCDEF0123456789';

  // 6a. Direct unit checks: EVM hashes lowercased, Base58 Solana signatures preserve exact case
  assert.equal(canonicalizeStablecoinTxRef(mixedHash, 'tempo_usdc'), lowerHash);
  assert.equal(extractStablecoinTxRef({ type: 'hash', hash: mixedHash }, 'tempo_usdc'), lowerHash);
  assert.equal(extractStablecoinTxRef({ tx_hash: upperHash }), lowerHash);
  const solanaSig = '5KtPn1LGuxhFiwjxErkxdk3X3vA3y4a8N7pQ9rS2tU6vW8xY1zB3cD5eF7gH9jK2mN4pQ6rS8tU1vW3xY5zA7bC';
  assert.equal(extractStablecoinTxRef({ type: 'hash', hash: solanaSig }, 'solana_usdc'), solanaSig);

  // 6b. Full StripeMppAdapter replay regression: mixed-case variant of same EVM hash fails closed!
  const verifyCalls = [];
  const fakeStripeBackend = {
    async createSptPaymentIntent() {
      throw new Error('unexpected spt call');
    },
    async retrievePaymentIntent() {
      throw new Error('unexpected retrieve call');
    },
    async verifyStablecoinSettlement(input) {
      verifyCalls.push(input);
      return {
        id: `pi_tempo_${verifyCalls.length}`,
        status: 'succeeded',
        amount: input.amountCents,
        amount_received: input.amountCents,
        currency: input.currency,
        metadata: {
          heatshot: '1',
          heatshot_rail: 'mpp',
          heatshot_mpp_rail: 'tempo_usdc',
          heatshot_challenge_id: input.challengeId,
          heatshot_tx_hash: input.txHash,
        },
      };
    },
  };

  const store = new InMemoryMppSettlementStore();
  const adapter = new StripeMppAdapter({
    enabled: true,
    hmacSecret: 'hs_s317_mpp_test_hmac_secret_0123456789abcdef',
    rails: ['tempo_usdc'],
    sandboxDefaults: true,
    stripeBackend: fakeStripeBackend,
    store,
  });

  const makeTarget = (bodyText) => ({
    method: 'POST',
    toolOrRoute: 'mcp:analyze_image',
    bodyText,
    amountCents: 5,
    currency: 'usd',
    realm: 'api.heatshot.ai',
  });

  const parseChallengeHeader = (www) => {
    const params = {};
    for (const pm of www.matchAll(/([a-zA-Z0-9_-]+)="((?:\\.|[^"\\])*)"/g)) {
      params[pm[1].toLowerCase()] = pm[2];
    }
    return {
      id: params.id,
      realm: params.realm,
      method: params.method,
      intent: params.intent,
      request: params.request,
      digest: params.digest,
      expires: params.expires,
      opaque: params.opaque,
    };
  };

  // First payment with mixed-case tx hash succeeds and records canonical lowercase hash
  const target1 = makeTarget('{"id":1}');
  const ch1 = adapter.issueChallenge({
    request: new Request('https://api.heatshot.ai/mcp', { method: 'POST', body: target1.bodyText }),
    target: target1,
    nowMs: 1_700_000_000_000,
  });
  const tempoHdr1 = ch1.headers.find(([, val]) => val.includes('method="tempo"'));
  assert.ok(tempoHdr1, 'tempo challenge must be issued');

  const cred1Header = serializeCredentialHeader({
    challenge: parseChallengeHeader(tempoHdr1[1]),
    payload: { type: 'hash', hash: mixedHash },
  });

  const ver1 = await adapter.verifyCredential({
    request: new Request('https://api.heatshot.ai/mcp', {
      method: 'POST',
      headers: { authorization: cred1Header },
      body: target1.bodyText,
    }),
    target: target1,
    nowMs: 1_700_000_000_100,
  });
  assert.equal(ver1.ok, true);
  assert.equal(ver1.credential.paymentRef, lowerHash, 'verifyCredential must canonicalize tempo_usdc paymentRef to lowercase');

  const set1 = await adapter.settle({
    request: new Request('https://api.heatshot.ai/mcp', {
      method: 'POST',
      headers: { authorization: cred1Header },
      body: target1.bodyText,
    }),
    credential: ver1.credential,
    target: target1,
    nowMs: 1_700_000_000_200,
  });
  assert.equal(set1.ok, true);
  assert.equal(set1.receipt.reference, lowerHash, 'settled receipt reference must be canonical lowercase');
  assert.equal(verifyCalls.length, 1);
  assert.equal(verifyCalls[0].txHash, lowerHash, 'Stripe verifyStablecoinSettlement must receive canonical lowercase txHash');

  // Second challenge (different challenge_id & body) replaying SAME tx hash in lowercase AND uppercase MUST FAIL CLOSED
  for (const [idx, variantHash] of [lowerHash, upperHash].entries()) {
    const targetReplay = makeTarget(`{"id":${idx + 2}}`);
    const chReplay = adapter.issueChallenge({
      request: new Request('https://api.heatshot.ai/mcp', { method: 'POST', body: targetReplay.bodyText }),
      target: targetReplay,
      nowMs: 1_700_000_001_000 + idx,
    });
    const tempoHdrReplay = chReplay.headers.find(([, val]) => val.includes('method="tempo"'));
    assert.ok(tempoHdrReplay, 'tempo challenge must be issued for replay probe');
    const credReplayHeader = serializeCredentialHeader({
      challenge: parseChallengeHeader(tempoHdrReplay[1]),
      payload: { type: 'hash', hash: variantHash },
    });

    const replayReq = new Request('https://api.heatshot.ai/mcp', {
      method: 'POST',
      headers: { authorization: credReplayHeader },
      body: targetReplay.bodyText,
    });
    const verReplay = await adapter.verifyCredential({
      request: replayReq,
      target: targetReplay,
      nowMs: 1_700_000_001_100 + idx,
    });
    assert.equal(verReplay.ok, true);
    assert.equal(verReplay.credential.paymentRef, lowerHash);

    const setReplay = await adapter.settle({
      request: replayReq,
      credential: verReplay.credential,
      target: targetReplay,
      nowMs: 1_700_000_001_200 + idx,
    });
    assert.equal(setReplay.ok, false, `replay variant ${variantHash} must fail closed`);
    assert.equal(setReplay.code, 'payment_ref_replayed');
    assert.equal(setReplay.status, 402);
  }

  assert.equal(verifyCalls.length, 1, 'Stripe backend must NEVER be invoked for mixed-case tx hash replays');

  // Direct store lookup with uppercase/mixed-case hash resolves the canonical lowercase record
  const byUpper = await store.getByPaymentRef(upperHash);
  assert.ok(byUpper, 'InMemoryMppSettlementStore.getByPaymentRef must canonicalize EVM hex casing');
  assert.equal(byUpper.paymentRef, lowerHash);
});
