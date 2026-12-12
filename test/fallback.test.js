import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventEmitter } from 'node:events';
import { ATTEMPT_MS, clearHealth, healthView, providerChain, withFallback } from '../src/fallback.js';
import { runCli, cliFailureCode } from '../src/cli.js';
import { generateReply, ProviderError } from '../src/provider.js';
import { SettingsStore } from '../src/store.js';

const site = { id: 'a', provider: 'claude-cli', model: 'opus', systemPrompt: '' };
const setup = (master = {}) => {
  clearHealth();
  return { dataDir: '', nvidiaApiKey: 'k', nvidiaModel: 'n', ollamaModel: 'o', timeouts: {}, claudeOauthToken: 't', copilotToken: 'c', master: { provider: '', models: {}, fallback: ['claude', 'copilot', 'nvidia'], ...master } };
};
const names = (chain) => chain.map((s) => s.provider);
const failing = (bad, seen = []) => async (s, c) => { seen.push([s.provider, c.maxCallMs]); if (bad[s.provider]) throw new ProviderError(bad[s.provider]); return { text: 'ok', provider: s.provider }; };

test('the chosen AI is first, then the order, each once and only when set up', () => {
  const config = setup();
  assert.deepEqual(names(providerChain(site, config)), ['claude-cli', 'copilot-cli', 'nvidia']);
  assert.equal(providerChain(site, config)[0].model, 'opus');
  assert.equal(providerChain(site, config)[1].model, ''); // a model id never carries over to another AI
  config.copilotToken = '';
  assert.deepEqual(names(providerChain(site, config)), ['claude-cli', 'nvidia']);
  assert.deepEqual(names(providerChain(site, setup({ fallback: [] }))), ['claude-cli']);
});

test('moves down the order until one answers, and says what failed', async () => {
  const seen = [];
  const reply = await withFallback(site, setup(), failing({ 'claude-cli': 'cli_usage_limit', 'copilot-cli': 'cli_failed' }, seen));
  assert.equal(reply.provider, 'nvidia');
  assert.equal(reply.fallback, 'claude-cli (cli_usage_limit) → copilot-cli (cli_failed)');
  assert.deepEqual(reply.modelFailures, [
    { provider: 'claude-cli', model: 'opus', code: 'cli_usage_limit' },
    { provider: 'copilot-cli', model: 'default', code: 'cli_failed' },
  ]);
  assert.equal(seen[0][1], ATTEMPT_MS);
});

test('a failed AI is skipped for a while, then tried first again', async () => {
  const config = setup(); let now = 1_000_000;
  await withFallback(site, config, failing({ 'claude-cli': 'cli_usage_limit' }), { now: () => now });
  assert.equal(healthView(now).claude.code, 'cli_usage_limit');
  now += 60_000;
  const seen = [];
  const reply = await withFallback(site, config, failing({}, seen), { now: () => now });
  assert.deepEqual(seen.map(([p]) => p), ['copilot-cli']);
  assert.match(reply.fallback, /^claude-cli \(cli_usage_limit, skipped\)/);
  now += 10 * 60_000;
  assert.equal((await withFallback(site, config, failing({}), { now: () => now })).provider, 'claude-cli');
});

test('all failing throws the first error; no order keeps the normal time limit', async () => {
  const all = { 'claude-cli': 'cli_login_expired', 'copilot-cli': 'cli_failed', nvidia: 'provider_request_failed' };
  await assert.rejects(withFallback(site, setup(), failing(all)), (e) => e.code === 'cli_login_expired' && /nvidia/.test(e.fallback)
    && e.modelFailures.length === 3 && e.modelFailures[2].provider === 'nvidia');
  const seen = [];
  await withFallback(site, setup({ fallback: [] }), failing({}, seen));
  assert.equal(seen[0][1], undefined);
});

test('attempts stop before callers give up', async () => {
  let now = 0; const seen = [];
  const slow = async (s) => { seen.push(s.provider); now += 90_000; throw new ProviderError('provider_timeout'); };
  await assert.rejects(withFallback(site, setup(), slow, { now: () => now }), /provider_timeout/);
  assert.deepEqual(seen, ['claude-cli']);
});

test('generateReply falls back from an API key that is out of credit', async () => {
  const config = { ...setup({ fallback: ['nvidia'] }), maxMessages: 5, maxMessageChars: 100, anthropicApiKey: 'k', providerTimeoutMs: 1000 };
  const fetchFn = async (url) => url.includes('anthropic')
    ? { ok: false, status: 400, text: async () => 'Your credit balance is too low to access the Anthropic API' }
    : { ok: true, json: async () => ({ choices: [{ message: { content: 'Hello' } }] }) };
  const reply = await generateReply({ id: 'a', provider: 'anthropic', model: 'm', strict: false }, [{ role: 'user', content: 'Hi' }], config, fetchFn);
  assert.equal(reply.text, 'Hello');
  assert.equal(reply.fallback, 'anthropic (provider_out_of_credit)');
});

test('a limit notice printed as an answer is a failure, a reply that mentions a limit is not', async () => {
  const say = (text) => () => {
    const child = new EventEmitter(); child.stdout = new EventEmitter(); child.stderr = new EventEmitter(); child.stdin = { on() {}, end() {} }; child.kill = () => {};
    setImmediate(() => { child.stdout.emit('data', Buffer.from(text)); child.emit('close', 0); });
    return child;
  };
  const config = { dataDir: '', maxCliConcurrent: 2, agentTimeoutMs: 5000, agentWorkspace: '/tmp' };
  const ask = (text) => runCli(site, [{ role: 'user', content: 'x' }], config, { spawnFn: say(text) });
  await assert.rejects(ask("You've hit your weekly limit · resets 3pm"), (e) => e.code === 'cli_usage_limit');
  assert.equal((await ask('There is a usage limit of 2 hours for the room.')).text, 'There is a usage limit of 2 hours for the room.');
  assert.equal(cliFailureCode('Credit balance is too low'), 'cli_usage_limit');
});

test('the order is validated, saved, and kept when only the switch changes', () => {
  const config = { dataDir: mkdtempSync(join(tmpdir(), 'ajmcp-fb-')), sites: [], master: { provider: '', models: {}, fallback: ['claude', 'codex', 'antigravity'] }, openaiApiKey: '', anthropicApiKey: '', claudeOauthToken: '', adminPasswordHash: '' };
  const store = new SettingsStore(config);
  assert.throws(() => store.setMaster({ provider: '', fallback: ['bing'] }), /invalid_fallback_order/);
  store.setMaster({ provider: 'codex' });
  assert.deepEqual(config.master.fallback, ['claude', 'codex', 'antigravity']);
  store.setMaster({ provider: 'codex', fallback: ['antigravity', 'claude'] });
  store.setMaster({ provider: 'claude' });
  store.load();
  assert.deepEqual(config.master.fallback, ['antigravity', 'claude']);
});
