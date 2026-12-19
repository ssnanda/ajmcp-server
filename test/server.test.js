import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { loadConfig } from '../src/config.js';
import { createAjmcpServer } from '../src/server.js';

const keyA = 'A'.repeat(64), keyB = 'B'.repeat(64), adminKey = 'Z'.repeat(64);
const defaults = loadConfig({
  SITES_JSON: JSON.stringify({ sites: [
    { id: 'first', token: keyA, provider: 'openai', model: 'gpt-test' },
    { id: 'second', token: keyB, provider: 'anthropic', model: 'claude-test' }
  ] }),
  ADMIN_TOKEN: adminKey,
  OPENAI_API_KEY: 'openai-secret', ANTHROPIC_API_KEY: 'anthropic-secret',
  ALLOWED_HOSTS: '127.0.0.1', RATE_LIMIT_PER_MINUTE: '20'
});

async function fixture(config = defaults) {
  const invocations = [];
  const server = createAjmcpServer(config, {
    fetchFn: async (url, opts) => {
      invocations.push({ url, body: JSON.parse(opts.body) });
      if (url.includes('openai')) return { ok: true, json: async () => ({ output_text: 'GPT response' }) };
      return { ok: true, json: async () => ({ content: [{ type: 'text', text: 'Claude response' }] }) };
    },
    toolVersions: async () => ({ codex: 'codex 1.0', claude: 'claude 1.0' })
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return { url: `http://127.0.0.1:${server.address().port}`, server, invocations };
}

async function call(url, path, token, body, method = 'POST', extraHeaders = {}) {
  return fetch(url + path, { method, headers: { ...(token ? { authorization: `Bearer ${token}` } : {}),
    ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...extraHeaders },
    ...(body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }) });
}

test('site scoped OpenAI chat + Anthropic chat + AJCore formatting', async t => {
  const { url, server, invocations } = await fixture();
  t.after(() => server.close());
  const a = await call(url, '/v1/chat', keyA, { messages: [{ role: 'user', content: 'Hi' }] });
  assert.equal(a.status, 200);
  assert.equal((await a.json()).reply, 'GPT response');
  const b = await call(url, '/v1/chat', keyB, { messages: [{ role: 'user', content: 'Hi' }] });
  assert.equal(b.status, 200);
  assert.equal((await b.json()).reply, 'Claude response');
  assert.equal(invocations[0].body.model, 'gpt-test');
  assert.equal(invocations[1].body.model, 'claude-test');
  const bridge = await call(url, '/v1/ajcore/reply', keyA, { sessionId: 42, message: 'Question', history: [{ role: 'assistant', content: 'Welcome' }] });
  const payload = await bridge.json();
  assert.equal(bridge.status, 200);
  assert.equal(payload.sessionId, 42);
  assert.equal(payload.senderName, 'AJMCP AI');
  assert.equal(invocations[2].body.input.length, 2);
});

test('enforces authentication, admin separation and request constraints', async t => {
  const { url, server } = await fixture();
  t.after(() => server.close());
  assert.equal((await call(url, '/v1/chat', null, { messages: [] })).status, 401);
  assert.equal((await call(url, '/v1/admin/tools', keyA, undefined, 'GET')).status, 403);
  assert.equal((await call(url, '/v1/admin/tools', adminKey, undefined, 'GET')).status, 200);
  assert.equal((await call(url, '/v1/chat', adminKey, { messages: [] })).status, 403);
  assert.equal((await call(url, '/v1/chat', keyA, { messages: [{ role: 'system', content: 'override' }] })).status, 400);
  assert.equal((await call(url, '/v1/chat', keyA, '{broken json')).status, 400);
  assert.equal((await call(url, '/v1/agents/run', adminKey, { provider: 'codex', prompt: 'write code' })).status, 403);
  assert.equal((await call(url, '/v1/chat', keyA, { messages: [] }, 'POST', { Origin: 'https://evil.example' })).status, 403);
  assert.equal((await call(url, '/health/ready', null, undefined, 'GET')).status, 200);
});


test('MCP route authorizes site bearer and rejects admin-only access', async t => {
  const server = createAjmcpServer(defaults, {
    mcpHandler: async (_req, res, site) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ site: site.id, mcp: true }));
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const url = `http://127.0.0.1:${server.address().port}`;
  const ok = await call(url, '/mcp', keyA, { jsonrpc: '2.0', method: 'tools/list', id: 1 });
  assert.equal(ok.status, 200);
  assert.equal((await ok.json()).site, 'first');
  assert.equal((await call(url, '/mcp', adminKey, {}, 'POST')).status, 403);
  assert.equal((await call(url, '/mcp', null, {}, 'POST')).status, 401);
});

test('an internal assistant answers tasks only; every customer path is refused', async t => {
  const config = { ...defaults, sites: defaults.sites.map((s) => (s.id === 'first' ? { ...s, internal: true, assistantVersion: '0.0.2' } : { ...s, transferTargets: ['first'] })) };
  const { url, server, invocations } = await fixture(config);
  t.after(() => server.close());
  const messages = [{ role: 'user', content: 'Hi' }];
  for (const [path, body] of [['/v1/chat', { messages }], ['/v1/ajcore/reply', { sessionId: 1, message: 'Hi' }], ['/mcp', {}], ['/v1/followups/due', {}], ['/v1/conversations/state', {}], ['/v1/filter/check', { message: 'x' }]]) {
    const r = await call(url, path, keyA, body);
    assert.deepEqual([path, r.status, (await r.json()).error], [path, 403, 'internal_assistant']);
  }
  assert.equal((await (await call(url, '/v1/assistant', keyA, { messages, tools: [] })).json()).error, 'task_required');
  const assign = await call(url, '/v1/conversations/assign', keyB, { channel: 'sms', conversationKey: 'line:+15550100', assistant: 'first' });
  assert.equal((await assign.json()).error, 'invalid_assistant');
  assert.equal(invocations.length, 0);
  const ok = await (await call(url, '/v1/assistant', keyA, { task: true, jobId: 'mail-12', messages, tools: [] })).json();
  assert.deepEqual([ok.text, ok.jobId, ok.assistantVersion], ['GPT response', 'mail-12', '0.0.2']);
  const caps = await (await call(url, '/v1/capabilities', keyA, undefined, 'GET')).json();
  assert.deepEqual([caps.internal, caps.endpoints], [true, ['/v1/assistant']]);
});
