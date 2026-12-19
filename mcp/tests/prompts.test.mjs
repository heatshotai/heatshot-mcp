// The MCP prompts seam (mcp/src/prompts.ts, S-171 for E-023's S-176): with no prompts (`options.prompts: []`) the
// server declares no prompts capability and answers no prompt method, so every handshake is as before; with prompts
// given (here a one-prompt fixture through `options.prompts`, so E-023 replacing loadPrompts' body never breaks this),
// prompts/list lists them and prompts/get builds one, refusing an unknown name or a missing required argument with
// JSON-RPC invalid params (-32602).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fakeApi, mcpServer, rpc } from './helpers.mjs';

const { INVALID_PARAMS } = await import('../dist/runtime.js');

const FIXTURE = [{
  name: 'measure_a_page',
  title: 'Measure a page',
  description: 'Measure a live page against the elements it is for.',
  arguments: [{ name: 'url', description: 'the page', required: true }, { name: 'goal', description: 'what it is for' }],
  messages: (args) => [{ role: 'user', content: { type: 'text', text: `Measure ${args.url}${args.goal ? ` for ${args.goal}` : ''}.` } }],
}];

async function initialize(url) {
  return rpc(url, 'initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'test', version: '0' } });
}

test('with no prompts: no prompts capability, and prompts/list is not a method', async (t) => {
  const api = await fakeApi(t);
  const url = await mcpServer(t, api.url, { prompts: [] });
  const init = await initialize(url);
  assert.deepEqual(Object.keys(init.body.result.capabilities).sort(), ['logging', 'tools']);
  const list = await rpc(url, 'prompts/list');
  assert.equal(list.body.error?.code, -32601);              // method not found: nothing registered
});

test('given prompts: the capability is declared, prompts/list lists them, prompts/get builds one', async (t) => {
  const api = await fakeApi(t);
  const url = await mcpServer(t, api.url, { prompts: FIXTURE });
  const init = await initialize(url);
  assert.deepEqual(init.body.result.capabilities.prompts, {});
  assert.ok(init.body.result.capabilities.tools);           // the tools as before
  const list = await rpc(url, 'prompts/list');
  assert.deepEqual(list.body.result.prompts, [{
    name: 'measure_a_page', title: 'Measure a page', description: 'Measure a live page against the elements it is for.',
    arguments: FIXTURE[0].arguments,
  }]);
  const got = await rpc(url, 'prompts/get', { name: 'measure_a_page', arguments: { url: 'https://example.com', goal: 'sign-ups' } });
  assert.deepEqual(got.body.result, {
    description: FIXTURE[0].description,
    messages: [{ role: 'user', content: { type: 'text', text: 'Measure https://example.com for sign-ups.' } }],
  });
  const tools = await rpc(url, 'tools/list');
  assert.equal(tools.body.result.tools.length, 19);         // prompts change nothing of the tool list
});

test('prompts/get refuses an unknown name and a missing required argument with -32602, naming what to send', async (t) => {
  assert.equal(INVALID_PARAMS, -32602);
  const api = await fakeApi(t);
  const url = await mcpServer(t, api.url, { prompts: FIXTURE });
  const unknown = await rpc(url, 'prompts/get', { name: 'nope' });
  assert.equal(unknown.body.error.code, -32602);
  assert.match(unknown.body.error.message, /unknown prompt nope; the prompts are measure_a_page/);
  const missing = await rpc(url, 'prompts/get', { name: 'measure_a_page', arguments: { goal: 'x' } });
  assert.equal(missing.body.error.code, -32602);
  assert.match(missing.body.error.message, /missing required argument\(s\) url/);
  for (const value of [null, '']) {          // JSON null and an empty string are no value either
    const r = await rpc(url, 'prompts/get', { name: 'measure_a_page', arguments: { url: value, goal: 'x' } });
    assert.equal(r.body.error?.code, -32602, JSON.stringify(value));
    assert.match(r.body.error.message, /missing required argument\(s\) url/);
  }
  const num = await rpc(url, 'prompts/get', { name: 'measure_a_page', arguments: { url: 3 } });
  assert.equal(num.body.error?.code, -32602);
  assert.match(num.body.error.message, /argument\(s\) url must be strings/);
  const ok = await rpc(url, 'prompts/get', { name: 'measure_a_page', arguments: { url: 'https://example.com', goal: null } });
  assert.equal(ok.body.result.messages[0].content.text, 'Measure https://example.com.');   // an optional null: left out
});
