// S-279: a refusal stays small and quick whatever a call holds: it names the first few problems and says how many more
// there are (300,000 wrong items stopped the event loop for 0.6 s and came back item by item, 9.5 MB). A normal wrong
// call reads word for word as before: every earlier case of argument-errors.json, and the texts below.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import listing from '../src/listing.json' with { type: 'json' };
import { refusal } from '../dist/validate.js';
import { argumentShape } from '../dist/api.js';
import { fakeApi, mcpServer, rpc } from './helpers.mjs';

const schemas = Object.fromEntries(listing.tools.map((t) => [t.name, t.inputSchema]));
const refuse = (tool, args) => refusal(tool, schemas[tool], args, listing.aliases);
const N = 300_000;
const numbers = Array.from({ length: N }, (_, i) => i);
const fields = (n) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`field${i}`, i]));

// The box is shared, so a time is held against how busy it is at that moment: `slowness` times a known piece of work right
// before each try (its wall time over its computing time), and `own` divides by it, by SLOWEST at most. On a quiet machine the
// 0.1 s holds; on one three times as slow or more 0.3 s passes and nothing longer. The Python tests do the same
// (service/accounts/tests/test_inspiration_multi.py `Gaps`).
const SLOWEST = 3;
const LIMIT_MS = 100;
const own = (ms, slow) => ms / Math.min(Math.max(slow, 1), SLOWEST);
function slowness() {
  const c0 = process.cpuUsage();
  const t0 = performance.now();
  let cpu = 0;
  for (let x = 0; cpu < 10; cpu = (({ user, system }) => (user + system) / 1000)(process.cpuUsage(c0))) for (let i = 0; i < 20_000; i++) x += Math.sqrt(i);
  return (performance.now() - t0) / cpu;
}

/** The refusal and its shortest time of five, the machine's own slowness taken off. */
function timed(tool, args) {
  let ms = Infinity;
  let text;
  for (let i = 0; i < 5; i++) {
    const slow = slowness();
    const t0 = performance.now();
    text = refuse(tool, args);
    ms = Math.min(ms, own(performance.now() - t0, slow));
  }
  return { text, ms };
}

test('what the allowance for a busy machine lets through', () => {
  assert.ok(own(110, 1) > LIMIT_MS && own(300, 1) > LIMIT_MS, 'a quiet machine: nothing is allowed for');
  assert.ok(own(290, 3) <= LIMIT_MS && own(290, 40) <= LIMIT_MS, 'a slow one: up to 0.3 s');
  assert.ok(own(310, 40) > LIMIT_MS && own(600, 40) > LIMIT_MS, 'never more, however slow it is');
  const slow = slowness();
  assert.ok(slow > 0.2 && Number.isFinite(slow), String(slow));
});

/** Every list argument of every tool, at any depth: [tool, name, a call with 300,000 items of the wrong type in it]. */
function* listArguments() {
  const wrong = (items) => (items?.type === 'object' || items?.type === 'array' ? numbers : items?.type === 'number' ? numbers.map(String) : numbers);
  function* walk(schema, path) {
    for (const s of [schema, ...(schema.anyOf ?? [])]) {
      if (s.type === 'array') {
        if (s.items?.type) yield [path, wrong(s.items)];
        if (s.items) for (const [p, v] of walk(s.items, `${path}[]`)) yield [p, [v]];
      }
      for (const [k, sub] of Object.entries(s.properties ?? {})) for (const [p, v] of walk(sub, `${path}.${k}`)) yield [p, { [k]: v }];
    }
  }
  for (const t of listing.tools) for (const [path, args] of walk(t.inputSchema, '')) yield [t.name, path, args];
}

test('300,000 wrong items in any list argument: at most 0.1 s and under 5 kB', () => {
  let lists = 0;
  for (const [tool, path, args] of listArguments()) {
    if (tool === 'analyze_session' || tool === 'analyze_video') args.upload_id = 'upl_1';   // else its own check answers first
    const { text, ms } = timed(tool, args);
    assert.ok(text.length < 5000, `${tool}${path}: ${text.length} characters`);
    assert.ok(ms <= LIMIT_MS, `${tool}${path}: ${ms.toFixed(0)} ms`);
    assert.match(text, /; and (at least )?[\d,]+ more\.\n/, `${tool}${path}`);
    lists += 1;
  }
  assert.ok(lists >= 30, `${lists} list arguments`);
});

test('many unknown arguments, broken and very long names among them', () => {
  const { text, ms } = timed('analyze_url', { url: 'https://example.com', ...fields(30_000), '\ud83d': 1, ['x'.repeat(1e6)]: 1, maxScreens: 2 });
  assert.ok(ms <= LIMIT_MS, `${ms.toFixed(0)} ms`);
  assert.ok(text.length < 5000);
  assert.match(text, /; and at least [\d,]+ more\.\nFix: analyze_url \{"url": "https:\/\/example.com"\} \(field0 left out .*; and the others left out\)\n/);
  assert.ok(refuse('analyze_url', { ['x'.repeat(1e6)]: 1 }).length < 1000);
  const dotted = Object.fromEntries(Array.from({ length: 5000 }, (_, i) => ['.'.repeat(700) + i, 1]));
  const slow = timed('analyze_url', { url: 'https://example.com', ...dotted });
  assert.ok(slow.ms <= LIMIT_MS, `names of 700 dots: ${slow.ms.toFixed(0)} ms`);
});

test('a wrong item far down a long list is still refused, and a long right one is taken', () => {
  const right = numbers.map(String);
  assert.equal(refuse('get_inspiration', { kind: 'hero', elements: right }), undefined);
  assert.match(refuse('get_inspiration', { kind: 'hero', elements: [...right, 7] }), /: elements\.300000 must be string\.\n/);
  // a required or known name behind thousands of unknown ones is not called missing
  assert.doesNotMatch(refuse('analyze_url', { ...fields(30_000), url: 'https://example.com' }), /url is required/);
  // a short list inside a cut one keeps its items: nothing right is called wrong
  const boxes = Array.from({ length: 4000 }, () => [0, 0, 1, 1]);
  assert.match(refuse('step_simulation', { session_id: 's', action: 5, state: { volatile_mask_boxes: boxes } }) ?? '', /^bad_arguments: step_simulation: (?!.*volatile)/);
});

test('a few wrong items read word for word as before', () => {
  assert.equal(refuse('get_inspiration', { kind: 'hero', elements: ['a', 1, 'b', null, {}] }), BEFORE.few);
  assert.equal(refuse('get_inspiration', { kind: 'hero', elements: [...Array(1500).fill('a'), 1, 'b', 2] }), BEFORE.far);
  assert.equal(refuse('analyze_url', { url: 'https://example.com', viewports: [1, 'mobile', 2], colour: 1, ...fields(6) }), BEFORE.ten);
});

test('the answer of a call with 300,000 wrong items is small on the wire, and its log record too', async (t) => {
  const api = await fakeApi(t, { 'POST /v1/mcp/refusals': () => [202, { ok: true }] });
  const url = await mcpServer(t, api.url);
  const r = await rpc(url, 'tools/call', { name: 'get_inspiration', arguments: { kind: 'hero', elements: numbers } });
  assert.equal(r.body.result.isError, true);
  assert.ok(JSON.stringify(r.body).length < 5000);
  assert.deepEqual(argumentShape({ a: 1, ...fields(30_000) })['(other names)'], String(30_001 - 40));
});

// the texts of the code before S-279 (0372f8d2a)
const BEFORE = {
  few: 'bad_arguments: get_inspiration: elements.1 must be string; elements.3 must be string; elements.4 must be string.\nFix: get_inspiration {"kind": "hero"} (elements left out (wrong value))\nRepeating this call unchanged will not help.',
  far: 'bad_arguments: get_inspiration: elements.1500 must be string; elements.1502 must be string.\nFix: get_inspiration {"kind": "hero"} (elements left out (wrong value))\nRepeating this call unchanged will not help.',
  ten: 'bad_arguments: analyze_url: colour is not an argument of this tool; field0 is not an argument of this tool; field1 is not an argument of this tool; field2 is not an argument of this tool; field3 is not an argument of this tool; field4 is not an argument of this tool; field5 is not an argument of this tool; viewports.0 must be string; viewports.2 must be string.\nFix: analyze_url {"url": "https://example.com"} (viewports left out (wrong value); colour left out (not an argument); field0 left out (not an argument); field1 left out (not an argument); field2 left out (not an argument); field3 left out (not an argument); field4 left out (not an argument); field5 left out (not an argument))\nRepeating this call unchanged will not help.',
};
