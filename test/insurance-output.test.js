import test from 'node:test';
import assert from 'node:assert/strict';
import { checkInsurance, fileCount } from '../src/insurance-output.js';
import { runAssistantTurn } from '../src/assistant.js';
import { loadConfig } from '../src/config.js';

const reply = (...policies) => JSON.stringify({ policies });
const good = { carrier: 'Sample Mutual', policy_no: 'TEST-001', policy_type: 'renters', effective_date: '2026-01-01', expiry_date: null, premium: 120.5, interested_party: null, file: 1, event: 'renewal' };

test('valid answers: full, thin, empty', () => {
  assert.equal(checkInsurance(reply(good), 1).data.policies.length, 1);
  assert.ok(checkInsurance(reply({ account_no: 'ACC-1', event: 'bill' }), 0).data, 'an account-only bill is valid');
  assert.deepEqual(checkInsurance('{"policies":[]}').data, { policies: [] });
});

test('malformed, schema, enum, date, number and file problems are named without their values', () => {
  assert.equal(checkInsurance('There is no policy here.').error, 'task_output_malformed');
  assert.equal(checkInsurance('{"items":[]}').error, 'task_output_schema');
  const bad = checkInsurance(reply({ ...good, policy_type: 'secret-type', expiry_date: '2026-02-30', premium: '$5', file: 3, interested_party: 'yes' }), 2);
  assert.equal(bad.error, 'task_output_schema');
  assert.equal(bad.issues.length, 5);
  assert.equal(/secret-type|\$5|02-30/.test(bad.issues.join()), false);
  assert.equal(fileCount('<<<EMAIL\nx\n\n<<<FILE 1: a.pdf\ntext\n\n<<<FILE 2: b.pdf'), 2);
});

const config = loadConfig({ SITES_JSON: JSON.stringify({ sites: [{ id: 'parser', token: 'P'.repeat(64), provider: 'openai', model: 'm' }] }), OPENAI_API_KEY: 'sk-test-key-1234567890' });
const body = { task: true, purpose: 'insurance', tools: [], messages: [{ role: 'user', content: 'Read this\n\n<<<FILE 1: a.pdf\ntext\nFILE>>>' }] };
const answers = (...texts) => { const seen = []; return { seen, fn: async (_url, opts) => { seen.push(JSON.parse(opts.body)); return { ok: true, json: async () => ({ output_text: texts[Math.min(seen.length, texts.length) - 1] }) }; } }; };

test('one correction is asked for, then the answer is refused', async () => {
  const site = config.sites[0];
  const fixed = answers('Sorry, here is prose', reply(good));
  const out = await runAssistantTurn(site, body, config, fixed.fn);
  assert.deepEqual([out.outcome, out.attempts, fixed.seen.length], ['extracted', 2, 2]);
  const none = await runAssistantTurn(site, body, config, answers('{"policies":[]}').fn);
  assert.deepEqual([none.outcome, none.attempts], ['no_match', 1]);
  const bad = answers('prose');
  await assert.rejects(runAssistantTurn(site, body, config, bad.fn), (e) => e.status === 422 && e.message === 'task_output_malformed');
  assert.equal(bad.seen.length, 2);
});
