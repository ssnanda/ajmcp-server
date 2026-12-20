import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventEmitter } from 'node:events';
import { ATTEMPT_MS, clearHealth, healthView, noteFailure, openHealth, providerChain, withFallback } from '../src/fallback.js';
import { runCli, cliFailureCode } from '../src/cli.js';
import { limitInfo, parseResetTime } from '../src/reset-time.js';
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

const NOW = Date.parse('2026-12-12T04:52:00Z');
const iso = (text) => { const t = parseResetTime(text, NOW); return t ? new Date(t).toISOString().slice(0, 16) : ''; };
const HOUR = 3_600_000;

test('reads the reset time from what each CLI prints', () => {
  assert.equal(iso('You’ve hit your usage limit. Visit https://chatgpt.com/settings/usage to purchase more credits or try again at 7:11 AM.'), '2026-12-12T07:11');
  assert.equal(iso('You’ve hit your usage limit. Try again at Dec 14th, 2026 3:05 PM.'), '2026-12-14T15:05');
  assert.equal(iso("You've hit your 5-hour limit · resets 1:40am (America/New_York)"), '2026-12-12T06:40');
  assert.equal(iso("You've hit your weekly limit · resets Jan 2, 3pm (America/New_York)"), '2027-01-02T20:00');
  assert.equal(iso("You've hit your limit · resets 3am"), '2026-12-13T03:00'); // already past today
  assert.equal(iso('try again at 4:51 AM.'), '2026-12-12T04:51'); // seconds dropped: now, not tomorrow
  assert.equal(iso('Claude AI usage limit reached|1765500000'), new Date(1765500000000).toISOString().slice(0, 16));
  assert.equal(iso('Your quota will reset after 2h30m0s.'), '2026-12-12T07:22');
  assert.equal(iso('resets in 3 hours'), '2026-12-12T07:52');
  assert.equal(iso('or try again later.'), '');
});

test('no reset time means 5 hours; a plain rate limit does not', () => {
  assert.equal(limitInfo('You’ve hit your usage limit. Try again later.', NOW).until, NOW + 5 * HOUR);
  assert.equal(limitInfo('429 Too Many Requests', NOW).until, 0);
  assert.equal(limitInfo('You’ve hit your usage limit for gpt-x. Switch to another model now, or try again later.', NOW).modelOnly, true);
});

test('Codex: the limit is found behind a long echoed prompt, and prompt text is never taken for an error', async () => {
  const codex = { id: 'a', provider: 'codex-cli', model: '', systemPrompt: 'Our rate limit is 429 per day. '.repeat(600) };
  const config = { dataDir: '', maxCliConcurrent: 2, agentTimeoutMs: 5000, agentWorkspace: '/tmp' };
  const ask = (tail) => runCli(codex, [{ role: 'user', content: 'x' }], config, { spawnFn: () => {
    const child = new EventEmitter(); child.stdout = new EventEmitter(); child.stderr = new EventEmitter(); child.kill = () => {};
    child.stdin = { on() {}, end(prompt) { setImmediate(() => { child.stderr.emit('data', Buffer.from(`OpenAI Codex\n--------\nuser\n${prompt}\n${tail}`)); child.emit('close', 1); }); } };
    return child;
  } });
  await assert.rejects(ask('ERROR: You’ve hit your usage limit. Try again later.\n'), (e) => e.code === 'cli_usage_limit' && e.limit.until > Date.now() + 4.9 * HOUR);
  await assert.rejects(ask('ERROR: stream disconnected\n'), (e) => e.code === 'cli_failed' && !e.limit);
});

test('a used-up subscription is skipped until it resets, for every model and after a restart', () => {
  const config = setup(); const dir = mkdtempSync(join(tmpdir(), 'ajmcp-lim-'));
  openHealth(dir, NOW);
  noteFailure(site, { code: 'cli_usage_limit', limit: { until: NOW + 3 * HOUR, modelOnly: false } }, NOW);
  noteFailure(site, { code: 'provider_timeout' }, NOW + HOUR); // tried as the last resort: does not shorten the wait
  openHealth(dir, NOW + HOUR);
  assert.equal(names(providerChain({ ...site, model: 'haiku' }, config, NOW + 2 * HOUR))[0], 'copilot-cli');
  assert.equal(healthView(NOW + 2 * HOUR).claude.until, NOW + 3 * HOUR);
  assert.equal(names(providerChain(site, config, NOW + 3 * HOUR))[0], 'claude-cli');
  clearHealth('codex-cli'); // another AI's login leaves it alone
  assert.ok(healthView(NOW + 2 * HOUR).claude);
  clearHealth('claude-cli');
  openHealth(dir, NOW + HOUR);
  assert.deepEqual(healthView(NOW + HOUR), {});
  openHealth('');
});

test('insurance waits for the shared CLI slot and releases it after a failed spawn', async () => {
  const config = { ...setup(), maxCliConcurrent: 1, agentTimeoutMs: 1000, queueWaitMs: 500 };
  const order = [];
  const ask = (id) => runCli(site, [{ role: 'user', content: id }], config, { spawnFn() {
    order.push(id);
    if (id === 'second') throw new Error('spawn failed');
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    setImmediate(() => {
      child.stdout.emit('data', 'ok');
      child.emit('close', 0);
    });
    return child;
  } });
  const pending = Promise.all([ask('first'), assert.rejects(ask('second'), /spawn failed/), ask('third')]);
  await Promise.resolve();
  assert.deepEqual(order, ['first']);
  const replies = await pending;
  assert.deepEqual(order, ['first', 'second', 'third']);
  assert.equal(replies[2].text, 'ok');
});

test('without a fallback order a request waits longer for its only AI', async () => {
  const base = setup();
  const seen = [];
  const call = async (s, c) => { seen.push([s.provider, c.queueWaitMs, c.maxCallMs]); return { text: 'ok' }; };
  const only = { ...base, master: { ...base.master, fallback: [] } };
  await withFallback(site, only, call, { now: () => 0 });
  await withFallback(site, { ...only, longMs: 280_000 }, call, { now: () => 0 });
  assert.deepEqual(seen, [['claude-cli', 45_000, undefined], ['claude-cli', 120_000, 280_000]]);
  clearHealth();
});

test('long jobs wait longer for a CLI slot and leave time for the next AI', async () => {
  const config = { ...setup(), longMs: 280_000, timeouts: { 'claude-cli': 500 } };
  const seen = [];
  await withFallback(site, config, async (s, c) => { seen.push([s.provider, c.maxCallMs, c.queueWaitMs, c.requestLeftMs]); return { text: 'ok' }; }, { now: () => 0 });
  assert.deepEqual(seen, [['claude-cli', 220_000, 120_000, 280_000]]);
  clearHealth();
});

test('insurance queue expiry bypasses other CLIs and preserves the API timeout', async () => {
  const config = { ...setup(), longMs: 580_000, timeouts: { 'claude-cli': 500 } };
  const seen = [];
  await assert.rejects(withFallback(site, config, failing({
    'claude-cli': 'cli_queue_timeout', nvidia: 'provider_timeout'
  }, seen), { now: () => 0 }), /provider_timeout/);
  assert.deepEqual(seen, [['claude-cli', 500000], ['nvidia', 580000]]);
  assert.equal(providerChain(site, config)[0].provider, 'claude-cli');
  clearHealth();
});

test('Antigravity Claude and Antigravity Gemini can follow each other', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'ajmcp-agy-'));
  mkdirSync(join(dataDir, 'home', '.gemini'), { recursive: true });
  writeFileSync(join(dataDir, 'home', '.gemini', 'jetski-standalone-oauth-token'), '{}');
  const config = { ...setup({ provider: 'antigravity', fallback: ['antigravity', 'gemini', 'nvidia'] }), dataDir };
  const agy = { ...site, provider: 'antigravity-cli', model: 'claude-opus-5-5-medium' };
  assert.deepEqual(providerChain(agy, config).map((s) => s.model), ['claude-opus-5-5-medium', 'gemini-4-neon-medium', 'n']);
  const until = Date.now() + HOUR;
  const call = async (s) => { if (/^claude/.test(s.model)) throw Object.assign(new ProviderError('cli_usage_limit'), { limit: { until, modelOnly: false } }); return { text: s.model }; };
  assert.equal((await withFallback(agy, config, call)).text, 'gemini-4-neon-medium');
  assert.equal(healthView().antigravity.until, until);
  assert.equal(healthView().gemini, undefined);
  assert.match((await withFallback(agy, config, call)).fallback, /cli_usage_limit, skipped/);
  clearHealth();
});

test('a second NVIDIA model answers only when the first hit its own limit', async () => {
  const config = setup({ models: { nvidia: 'big' }, fallback: ['nvidia'] });
  const run = async (code) => {
    clearHealth(); const seen = [];
    const reply = await withFallback({ ...site, provider: 'nvidia', model: 'big' }, config, async (s) => { seen.push(s.model); if (s.model === 'big') throw new ProviderError(code); return { text: 'ok' }; }).catch((e) => e.code);
    return [seen, reply.text || reply];
  };
  assert.deepEqual(await run('provider_rate_limited'), [['big', 'n'], 'ok']);
  assert.deepEqual(await run('provider_timeout'), [['big'], 'provider_timeout']);
  clearHealth();
});

test('master quota promotion persists the winning model and moves exhausted choices last', async () => {
  const config = { ...setup(), sites: [], dataDir: mkdtempSync(join(tmpdir(), 'ajmcp-master-')) };
  const store = new SettingsStore(config);
  store.setMaster({ provider: 'claude', models: { claude: 'opus', nvidia: 'chosen' } });
  const active = { ...site, masterApplied: true };
  await withFallback(active, config, failing({ 'claude-cli': 'provider_timeout' }));
  assert.equal(config.master.provider, 'claude');
  clearHealth();
  await withFallback(active, config, failing({ 'claude-cli': 'cli_usage_limit', 'copilot-cli': 'cli_usage_limit' }));
  store.load();
  assert.equal(config.master.provider, 'nvidia');
  assert.equal(config.master.models.nvidia, 'chosen');
  assert.deepEqual(config.master.fallback, ['nvidia', 'claude', 'copilot']);
  clearHealth();
});

test('disabling the master keeps credentials and models and excludes stale selections', () => {
  const config = { ...setup(), sites: [], dataDir: mkdtempSync(join(tmpdir(), 'ajmcp-master-')) };
  const store = new SettingsStore(config);
  store.setMaster({ provider: 'claude', models: { claude: 'opus' } });
  store.setMaster({ toggle: { key: 'claude', enabled: false } });
  store.load();
  assert.equal(config.master.provider, 'copilot');
  assert.equal(config.claudeOauthToken, 't');
  assert.equal(config.master.models.claude, 'opus');
  assert.deepEqual(config.master.fallback, ['copilot', 'nvidia']);
  assert.throws(() => store.setMaster({ provider: 'claude' }), /master_provider_disabled/);
  store.setMaster({ toggle: { key: 'claude', enabled: true } });
  assert.deepEqual(config.master.disabled, []);
});
