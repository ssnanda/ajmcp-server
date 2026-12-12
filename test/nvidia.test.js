import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createNvidia } from '../src/nvidia.js';
import { NvidiaUsage } from '../src/nvidia-usage.js';
import { SettingsStore } from '../src/store.js';

const item = (name, publisher, raw, values = raw) => ({ name, description: name, labels: [{ key: 'general', values, unresolvedValues: raw }, { key: 'publisher', values: [publisher], unresolvedValues: [publisher] }] });
const catalog = { results: [{ resources: [
  item('kimi-k3-1-pro', 'moonshotai', ['nim_type_preview', 'nim_type_upgrade_available', 'cloud_partner_type_together', 'playgroundtype_chat', 'Reasoning'], ['Free Endpoint', 'Partner Endpoint', 'Together AI', 'Chat', 'Reasoning']),
  item('topic-control', 'nvidia', ['nim_type_run_anywhere'], ['Download Available']), { name: 'no-labels' }
] }] };
const list = { data: [{ id: 'zeta/plain' }, { id: 'nvidia/topic-control' }, { id: 'nvidia/embed-qa-4' }, { id: 'moonshotai/kimi-k3.1-pro', context_window: 1048576, model_type: 'vlm', supports_tools: true }] };
const base = { nvidiaApiKey: 'nvapi-secret', nvidiaModel: 'a/default', maxMessages: 20, maxMessageChars: 6000, providerTimeoutMs: 1000, timeouts: {} };
const web = (over = {}) => { const calls = []; const fn = async (url, options) => { calls.push({ url, options }); const key = url.includes('api.ngc') ? 'catalog' : url.endsWith('/models') ? 'list' : 'chat'; const r = over[key] ?? { catalog, list, chat: { choices: [{ message: { content: 'OK' } }], usage: { prompt_tokens: 5, completion_tokens: 1 } } }[key]; if (typeof r === 'number') return { ok: false, status: r }; return { ok: true, status: 200, json: async () => r }; }; return { calls, fn }; };

test('models carry NVIDIA labels, free first, and the key never goes to the catalog', async () => {
  const { calls, fn } = web();
  const nvidia = createNvidia({ config: { ...base }, fetchFn: fn });
  const { models, labels } = await nvidia.models();
  assert.equal(labels, true);
  const [kimi] = models;
  assert.equal(kimi.id, 'moonshotai/kimi-k3.1-pro');
  assert.deepEqual([kimi.free, kimi.partner, kimi.partners, kimi.context, kimi.chat], [true, true, ['Together AI'], 1048576, true]);
  assert.deepEqual(kimi.capabilities, ['Tools', 'Vision', 'Reasoning']);
  const of = (id) => models.find((m) => m.id === id);
  assert.equal(of('zeta/plain').free, null); // unknown is never shown as free
  assert.equal(of('nvidia/topic-control').free, false);
  assert.equal(of('nvidia/embed-qa-4').chat, false);
  assert.equal(JSON.stringify(calls.find((c) => c.url.includes('api.ngc'))).includes('nvapi-secret'), false);
  await nvidia.models(); assert.equal(calls.length, 2);
  await nvidia.models(true); assert.equal(calls.length, 4);
});

test('a missing catalog only costs the labels; no key is an error', async () => {
  const out = await createNvidia({ config: { ...base }, fetchFn: web({ catalog: 500 }).fn }).models();
  assert.equal(out.labels, false); assert.equal(out.models.length, 4);
  await assert.rejects(createNvidia({ config: { ...base, nvidiaApiKey: '' }, fetchFn: web().fn }).models(), /provider_not_configured/);
});

test('a test call uses the picked or default model and ignores the master switch and fallback', async () => {
  const config = { ...base, claudeOauthToken: 't', master: { provider: 'claude', models: {}, fallback: ['claude'] } };
  const { calls, fn } = web();
  const messages = [{ role: 'user', content: 'Hi' }];
  const ok = await createNvidia({ config, fetchFn: fn }).ask({ messages });
  assert.deepEqual([ok.ok, ok.model, ok.reply, ok.usage], [true, 'a/default', 'OK', { input: 5, output: 1 }]);
  assert.equal(calls[0].url, 'https://integrate.api.nvidia.com/v1/chat/completions');
  const bad = await createNvidia({ config, fetchFn: web({ chat: 404 }).fn }).ask({ model: 'x/y', messages });
  assert.deepEqual([bad.ok, bad.model, bad.error, bad.detail], [false, 'x/y', 'provider_request_failed', 'HTTP 404']);
  assert.equal((await createNvidia({ config, fetchFn: web({ chat: 401 }).fn }).ask({ model: 'x/z', messages })).error, 'provider_auth_failed');
});

test('usage is counted, limit headers are kept, and days survive a restart', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ajmcp-nv-'));
  const usage = new NvidiaUsage(); usage.open(dir);
  await usage.wrap(async () => ({ ok: false, status: 429, headers: new Headers({ 'x-ratelimit-remaining': '0', 'x-request-id': 'r' }) }))('u');
  usage.tokens({ prompt_tokens: 10, completion_tokens: 4 }); usage.flush();
  assert.deepEqual(usage.view().limits.headers, { 'x-ratelimit-remaining': '0' });
  const again = new NvidiaUsage(); again.open(dir);
  assert.deepEqual(again.view().today, { requests: 1, errors: 1, limited: 1, input: 10, output: 4 });
});

test('the default model is saved over the deployment value and changes no routing', () => {
  const make = (dataDir) => ({ dataDir, sites: [], nvidiaModel: 'env/model', master: { provider: 'claude', models: {}, fallback: ['codex'] } });
  const dir = mkdtempSync(join(tmpdir(), 'ajmcp-nv-'));
  const store = new SettingsStore(make(dir));
  store.setNvidiaModel('moonshotai/kimi-k3.1-pro');
  const config = make(dir); new SettingsStore(config).load();
  assert.equal(config.nvidiaModel, 'moonshotai/kimi-k3.1-pro');
  assert.equal(store.config.master.provider, 'claude');
  assert.throws(() => store.setNvidiaModel('bad model!'), /invalid_model/);
  store.setNvidiaModel(''); assert.equal(store.config.nvidiaModel, 'env/model');
});
