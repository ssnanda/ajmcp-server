import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { agyUsage, parseAgyUsage } from '../src/agy-usage.js';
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
  const options = { now: () => time, exec: (file, args, opts, done) => { calls += 1; assert.equal(args.at(-1), '/usage'); done(fail ? new Error('x') : null, report); } };
  assert.equal(await agyUsage({ dataDir }, options), null); // not signed in: not started
  assert.equal(calls, 0);
  mkdirSync(join(dataDir, 'home', '.gemini'), { recursive: true });
  writeFileSync(join(dataDir, 'home', '.gemini', 'jetski-standalone-oauth-token'), 'x');
  const first = await agyUsage({ dataDir }, options);
  assert.equal(first.groups.length, 2);
  await agyUsage({ dataDir }, options);
  assert.equal(calls, 1);
  time += 6 * 60_000; fail = true;
  assert.equal(await agyUsage({ dataDir }, options), first);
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
  assert.ok(healthView().antigravity);
  assert.equal(healthView(Date.now(), { antigravity: opus.model }).antigravity, undefined);
  clearHealth();
  noteFailure(opus, limit);
  assert.equal(first(sonnet), 'claude-cli'); // same allowance
  assert.equal(first(gemini), 'antigravity-cli');
  clearHealth();
});
