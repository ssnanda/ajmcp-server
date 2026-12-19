import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { applyMaster, agentProviderFor, defaultModel, learnModels, masterOf } from '../src/master.js';
import { runAgent } from '../src/agents.js';
import { SettingsStore } from '../src/store.js';

const site = { id: 'a', provider: 'anthropic', model: 'claude-sonnet-5-5' };

test('master off leaves the site as it is', () => {
  assert.equal(applyMaster(site, {}), site);
  assert.equal(applyMaster(site, { master: { provider: '', models: {} } }), site);
});

test('master on replaces provider and model for every site', () => {
  const eff = applyMaster(site, { master: { provider: 'codex', models: { codex: 'gpt-x' } } });
  assert.equal(eff.provider, 'codex-cli');
  assert.equal(eff.model, 'gpt-x');
  assert.equal(eff.masterApplied, true);
  assert.equal(applyMaster(site, { master: { provider: 'antigravity', models: {} } }).provider, 'antigravity-cli');
  assert.equal(applyMaster(site, { master: { provider: 'antigravity', models: {} } }).model, 'claude-opus-5-5-medium'); // its own default; a model id never carries over
  assert.equal(applyMaster(site, { master: { provider: 'gemini', models: { antigravity: 'claude-x' } } }).model, 'gemini-4-neon-medium');
  assert.equal(site.provider, 'anthropic'); // the site itself is not changed
});

test('ollama master uses its configured model and switching off restores the untouched site', () => {
  const config = { master: { provider: 'ollama', models: { ollama: 'qwen3:8b' } } };
  assert.deepEqual(applyMaster(site, config), { ...site, provider: 'ollama', model: 'qwen3:8b', masterApplied: true });
  config.master.provider = '';
  assert.equal(applyMaster(site, config), site);
  assert.deepEqual(site, { id: 'a', provider: 'anthropic', model: 'claude-sonnet-5-5' });
});

test('an unknown master provider is ignored', () => {
  assert.equal(masterOf({ master: { provider: 'nope', models: {} } }).provider, '');
});

test('agent jobs follow the master switch', () => {
  assert.equal(agentProviderFor('claude', { master: { provider: 'codex' } }), 'codex');
  assert.equal(agentProviderFor('claude', {}), 'claude');
});

test('runAgent runs Antigravity headless with the master model and no API key', async () => {
  let call;
  const spawnFn = (file, args, opts) => {
    call = { file, args, opts };
    const child = new EventEmitter();
    child.stdout = new EventEmitter(); child.stderr = { resume() {} }; child.kill = () => {};
    setImmediate(() => { child.stdout.emit('data', Buffer.from('done')); child.emit('close', 0); });
    return child;
  };
  const config = { enableAgentJobs: true, agentWorkspace: '/tmp', agentTimeoutMs: 5000, openaiApiKey: 'k', anthropicApiKey: 'k', dataDir: '', master: { provider: 'gemini', models: { gemini: 'gemini-test' } } };
  const result = await runAgent('claude', 'hello', config, spawnFn);
  assert.equal(result.provider, 'antigravity');
  assert.equal(call.file, 'agy');
  assert.deepEqual(call.args, ['--output-format', 'text', '--sandbox', '--model', 'gemini-test', '-p', 'hello']);
  assert.equal(call.opts.env.OPENAI_API_KEY, undefined);
  assert.equal(call.opts.env.ANTHROPIC_API_KEY, undefined);
});

test('the master setting is validated and saved', () => {
  const config = { dataDir: '', sites: [], master: { provider: '', models: {} }, openaiApiKey: '', anthropicApiKey: '', claudeOauthToken: '', adminPasswordHash: '' };
  const store = new SettingsStore(config);
  assert.throws(() => store.setMaster({ provider: 'bing' }), /invalid_master_provider/);
  assert.throws(() => store.setMaster({ provider: 'antigravity', models: { antigravity: 'gemini-4-neon-medium' } }), /choose_a_claude/);
  assert.throws(() => store.setMaster({ provider: 'gemini', models: { gemini: 'claude-opus-5-5-medium' } }), /choose_a_gemini/);
});

test('an assistant without a model gets the one of its AI', () => {
  const blank = { id: 'a', provider: 'claude-cli', model: '' };
  assert.equal(applyMaster(blank, {}).model, 'sonnet');
  assert.equal(applyMaster(blank, { master: { provider: '', models: { claude: 'opus' } } }).model, 'opus');
  learnModels('codex-cli', ['gpt-new', 'gpt-old']);
  assert.equal(applyMaster({ ...blank, provider: 'codex-cli' }, {}).model, 'gpt-new');
  learnModels('antigravity-cli', ['claude-opus-9-medium']);
  assert.equal(defaultModel('antigravity'), 'claude-opus-9-medium');
  assert.equal(defaultModel('gemini'), 'gemini-4-neon-medium');
});

test('a saved Antigravity choice that ran on Gemini becomes Antigravity Gemini', () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'ajmcp-ms-'));
  writeFileSync(join(dataDir, 'settings.json'), JSON.stringify({ master: { provider: 'antigravity', models: { antigravity: 'gemini-x' }, fallback: ['claude', 'antigravity'] } }));
  const config = { dataDir, sites: [], master: { provider: '', models: {} }, openaiApiKey: '', anthropicApiKey: '', claudeOauthToken: '', adminPasswordHash: '' };
  new SettingsStore(config).load();
  assert.equal(config.master.provider, 'gemini');
  assert.equal(config.master.models.gemini, 'gemini-x');
  assert.deepEqual(config.master.fallback, ['claude', 'gemini']);
});
