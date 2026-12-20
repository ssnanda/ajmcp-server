import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SettingsStore } from '../src/store.js';
import { aiUsage, remainingUsage, openUsage, startUsageChecks, parseAgyUsage, parseClaudeUsage, parseCodexUsage } from '../src/ai-usage.js';
import { agyPicks } from '../src/cli.js';
import { NvidiaUsage } from '../src/nvidia-usage.js';
import { clearHealth, healthView, noteFailure, providerChain } from '../src/fallback.js';

const bucket = (window, remaining_fraction, reset_time) => ({ window, name: 'x', remaining_fraction, reset_time });
const report = JSON.stringify({ status: 'SUCCESS', command: { name: 'usage', data: { groups: [
  { name: 'Gemini Models', buckets: [bucket('weekly', 0.5329, '2026-12-25T23:37:12Z'), bucket('5h', 1, '1970-01-01T00:00:00Z')] },
  { name: 'Claude and GPT models', buckets: [bucket('weekly', 1), { window: '5h' }] }] } } });

test('reads each allowance; unknown amounts are left out, never shown as 0', () => {
  const { groups } = parseAgyUsage(report);
  assert.deepEqual(groups[0], { name: 'Gemini Models', pool: '', limits: [{ window: 'weekly', left: 53, resetAt: Date.parse('2026-12-25T23:37:12Z') }, { window: '5h', left: 100, resetAt: null }] });
  assert.deepEqual(groups[1], { name: 'Claude and GPT models', pool: 'claude', limits: [{ window: 'weekly', left: 100, resetAt: null }] });
  for (const bad of ['', 'Gemini 53%', '{}', '{"command":{"data":{"groups":[]}}}']) assert.equal(parseAgyUsage(bad), null);
});

test('is cached, and a failed read keeps the last numbers', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'ajmcp-agy-'));
  let calls = 0; let fail = false; let time = 1_000_000;
  const options = { now: () => time, call: async (config, binary, args) => { calls += 1; assert.equal(args.at(-1), '/usage'); return fail ? '' : report; } };
  assert.equal(await aiUsage({ dataDir }, 'antigravity', options), null); // not signed in: not started
  assert.equal(calls, 0);
  mkdirSync(join(dataDir, 'home', '.gemini'), { recursive: true });
  writeFileSync(join(dataDir, 'home', '.gemini', 'jetski-standalone-oauth-token'), 'x');
  const first = await aiUsage({ dataDir }, 'antigravity', options);
  assert.equal(first.groups.length, 2);
  await aiUsage({ dataDir }, 'antigravity', options);
  assert.equal(calls, 1);
  time += 11 * 60_000; fail = true;
  assert.equal(await aiUsage({ dataDir }, 'antigravity', options), first);
  assert.equal(calls, 2);
});

test('a used-up Gemini allowance does not stop Claude in Antigravity, and the other way round', () => {
  clearHealth();
  const config = { dataDir: '', claudeOauthToken: 't', master: { provider: '', models: {}, fallback: ['claude'] } };
  const gemini = { provider: 'antigravity-cli', model: '' };
  const opus = { provider: 'antigravity-cli', model: 'claude-opus-5-5-high' };
  const sonnet = { provider: 'antigravity-cli', model: 'claude-sonnet-5-5-low' };
  const limit = { code: 'cli_usage_limit', limit: { until: Date.now() + 3_600_000, modelOnly: false } };
  const first = (site) => providerChain(site, config)[0].provider;
  noteFailure(gemini, limit);
  assert.equal(first(gemini), 'claude-cli');
  assert.equal(first(opus), 'antigravity-cli');
  assert.ok(healthView().gemini); // shown at Antigravity Gemini only
  assert.equal(healthView().antigravity, undefined);
  clearHealth();
  noteFailure(opus, limit);
  assert.equal(first(sonnet), 'claude-cli'); // same allowance
  assert.equal(first(gemini), 'antigravity-cli');
  clearHealth();
});

test('reads Codex and Claude limits', () => {
  const codex = [{ id: 1, result: {} }, { method: 'account/updated' }, { id: 2, result: { rateLimitsByLimitId: { codex: { limitName: null, primary: { usedPercent: 7, windowDurationMins: 300, resetsAt: 1797704959 }, secondary: { usedPercent: 41, windowDurationMins: 10080, resetsAt: 1798050563 } } } } }];
  assert.deepEqual(parseCodexUsage(codex.map((m) => JSON.stringify(m)).join('\n')).groups[0].limits, [{ window: '5h', left: 93, resetAt: 1797704959000 }, { window: 'weekly', left: 59, resetAt: 1798050563000 }]);
  const claude = { type: 'rate_limit_event', rate_limit_info: { rateLimitType: 'seven_day', utilization: 0.91, resetsAt: 5, unifiedWindows: { five_hour: { utilization: 0.5, resetsAt: 4 }, seven_day: { utilization: 0.91, resetsAt: 5 } } } };
  assert.deepEqual(parseClaudeUsage('noise\n' + JSON.stringify(claude)).groups[0].limits, [{ window: '5h', left: 50, resetAt: 4000 }, { window: 'weekly', left: 9, resetAt: 5000 }]);
  assert.equal(parseCodexUsage('{"id":2,"error":{}}'), null);
  assert.equal(parseClaudeUsage(''), null);
});

test('NVIDIA calls are counted per model', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ajmcp-nv-'));
  const usage = new NvidiaUsage(); usage.open(dir);
  const reply = (status) => async () => ({ ok: status === 200, status, headers: new Headers() });
  await usage.wrap(reply(200), 'a/one')('u'); await usage.wrap(reply(200), 'a/one')('u'); await usage.wrap(reply(429), 'b/two')('u');
  usage.tokens({ prompt_tokens: 3 }, 'a/one'); usage.flush();
  const again = new NvidiaUsage(); again.open(dir);
  assert.deepEqual(again.view().models.map((m) => [m.id, m.requests, m.limited, m.input]), [['a/one', 2, 0, 3], ['b/two', 1, 1, 0]]);
  assert.equal(usage.view().models[0].lastMinute, 2);
  assert.equal(usage.view().today.requests, 3);
});

test('the server checks by itself, only when due, and knows the numbers after a restart', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'ajmcp-agy-'));
  mkdirSync(join(dataDir, 'home', '.gemini'), { recursive: true });
  writeFileSync(join(dataDir, 'home', '.gemini', 'jetski-standalone-oauth-token'), 'x');
  let calls = 0; let time = 5_000_000;
  const options = { now: () => time, call: async () => { calls += 1; return report; } };
  const checks = startUsageChecks({ dataDir }, options);
  await checks.tick(); await checks.tick();
  assert.equal(calls, 1); // Claude and Codex are not signed in here
  time += 11 * 60_000; await checks.tick();
  assert.equal(calls, 2);
  checks.stop();
  openUsage(dataDir);
  assert.equal((await aiUsage({ dataDir }, 'antigravity', options)).at, time);
  assert.equal(calls, 2);
  openUsage('');
});

test('Antigravity offers one Claude and one Gemini model', () => {
  assert.deepEqual(agyPicks(['gemini-4-neon-high', 'gemini-4-neon-medium', 'gemini-4-carbon-medium', 'gemini-pro-orchestrator-neon', 'claude-opus-5-5-low', 'claude-opus-5-5-medium', 'claude-sonnet-5-5-medium']),
    ['claude-opus-5-5-medium', 'gemini-4-neon-medium']);
  assert.deepEqual(agyPicks(['new-a', 'new-b', 'new-a']), ['new-a', 'new-b']);
});

test('temporary ranks follow usage, preserve model edits and restore the latest preferred order', () => {
  clearHealth();
  const dataDir = mkdtempSync(join(tmpdir(), 'ajmcp-order-'));
  for (const [dir, file] of [['.codex', 'auth.json'], ['.gemini', 'jetski-standalone-oauth-token']]) {
    mkdirSync(join(dataDir, 'home', dir), { recursive: true });
    writeFileSync(join(dataDir, 'home', dir, file), 'x');
  }
  const config = { sites: [], dataDir, claudeOauthToken: 't' };
  const store = new SettingsStore(config);
  const fallback = ['antigravity', 'claude', 'codex'];
  store.setMaster({ provider: 'antigravity', fallback });
  config.updateUsage({ antigravity: 1, claude: 4, codex: 60, gemini: 53 });
  assert.equal(config.master.provider, 'codex');
  assert.deepEqual(config.master.fallback, ['codex', 'antigravity', 'claude']);
  store.setMaster({ provider: 'codex', models: { codex: 'custom' } });
  assert.equal(store.state.master.provider, 'antigravity');
  config.updateUsage({ claude: 5 });
  assert.deepEqual(config.master.fallback, ['claude', 'codex', 'antigravity']);
  config.updateUsage({ antigravity: 100 });
  assert.equal(config.master.provider, 'antigravity');
  assert.deepEqual(config.master.fallback, fallback);
  assert.equal(config.master.models.codex, 'custom');
  config.updateUsage({ antigravity: 2, claude: 1, codex: 0 });
  assert.deepEqual(config.master.fallback, fallback);
  store.setMaster({ provider: 'claude', fallback: ['claude', 'antigravity', 'codex'] });
  config.updateUsage({ codex: 50 });
  assert.equal(config.master.provider, 'codex');
  config.updateUsage({ claude: 90, antigravity: 70 });
  assert.equal(config.master.provider, 'claude');
  store.setMaster({ provider: '', fallback: ['claude', 'codex'] });
  config.updateUsage({ claude: 1 });
  assert.equal(config.master.provider, '');
  assert.deepEqual(config.master.fallback, ['codex', 'claude']);
});

test('a low window is rechecked at reset and a failed read does not restore priority', async () => {
  openUsage('');
  let time = 100000;
  let calls = 0;
  const config = { claudeOauthToken: 't' };
  const options = { now: () => time, call: async () => {
    calls++;
    if (calls === 2) return '';
    return JSON.stringify({ type: 'rate_limit_event', rate_limit_info: {
      unifiedWindows: { five_hour: { utilization: calls === 1 ? 0.96 : 0.2, resetsAt: 110 }, seven_day: { utilization: 0.4 } }
    } });
  } };
  await aiUsage(config, 'claude', options);
  assert.equal(remainingUsage().claude, 4);
  time = 110000;
  await aiUsage(config, 'claude', options);
  assert.equal(calls, 2);
  assert.equal(remainingUsage().claude, 4);
  await aiUsage(config, 'claude', { ...options, force: true });
  assert.equal(remainingUsage().claude, 60);
  openUsage('');
});
