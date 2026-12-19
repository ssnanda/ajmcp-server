import test from 'node:test';
import assert from 'node:assert/strict';
import { loadConfig } from '../src/config.js';
import { ConversationStore, routeChat, MAX_HOPS } from '../src/routing.js';
import { extractTransfer, routingBlock } from '../src/chat.js';

const sites = (over = {}) => [
  { id: 'front', token: 'f'.repeat(64), provider: 'openai', model: 'm', systemPrompt: 'FRONT DESK', transferTargets: ['nc', 'office'], routeLabel: '', ...over.front },
  { id: 'nc', token: 'n'.repeat(64), provider: 'openai', model: 'm', systemPrompt: 'NC LLC AGENTS', routeLabel: 'NC LLC Agents: registered agent', transferTargets: ['front', 'office'], ...over.nc },
  { id: 'office', token: 'o'.repeat(64), provider: 'openai', model: 'm', systemPrompt: 'OFFICE SPACE', routeLabel: 'University Place Office Suites', transferTargets: ['front'], ...over.office }
];

function setup(script, over) {
  const config = loadConfig({ OPENAI_API_KEY: 'sk-test-key-1234567890', SITES_JSON: JSON.stringify({ sites: sites(over) }) });
  const seen = [];
  // The fake model decides by who is asking (its instructions) and what the customer last said.
  const fetchFn = async (url, opts) => {
    const body = JSON.parse(opts.body);
    const who = /FRONT DESK/.test(body.instructions) ? 'front' : /NC LLC AGENTS/.test(body.instructions) ? 'nc' : 'office';
    const last = body.input.at(-1).content;
    seen.push({ who, last, instructions: body.instructions });
    return { ok: true, json: async () => ({ output_text: script(who, last, body.instructions) }) };
  };
  const convs = new ConversationStore('');
  const ask = (text, key = '704|705', extra = {}) => routeChat({ entry: config.sites[0], convs, key, messages: [{ role: 'user', content: text }], context: { channel: 'sms', handoff: true }, config, fetchFn, ...extra });
  return { config, convs, seen, ask };
}

const script = (who, last) => {
  if (who === 'front') return /registered agent/i.test(last) ? 'Happy to help. <transfer>nc|wants registered agent</transfer>' : /office/i.test(last) ? 'One moment. <transfer>office|needs office</transfer>' : 'What do you need help with?';
  if (who === 'nc') return /office/i.test(last) ? 'Sure. <transfer>office|changed topic</transfer>' : 'NC LLC Agents here: registered agent is $98/year.';
  return /registered/i.test(last) ? 'Sure. <transfer>nc|changed topic</transfer>' : 'Office space: when would you like to tour?';
};

test('transfer tag is parsed and removed from the text', () => {
  assert.deepEqual(extractTransfer('Sure <transfer>NC | wants RA </transfer>'), { visible: 'Sure', transfer: { target: 'nc', reason: 'wants RA' } });
  assert.deepEqual(extractTransfer('plain'), { visible: 'plain', transfer: null });
});

test('the routing block lists only the allowed targets and tells a new assistant not to re-ask', () => {
  const text = routingBlock({ targets: [{ id: 'nc', label: 'NC LLC' }], arrivedFrom: { reason: 'wants RA' } });
  assert.match(text, /- nc: NC LLC/);
  assert.match(text, /do not ask again/i);
  assert.equal(routingBlock(null), '');
});

test('unclear first message: the front desk answers, nobody else, no transfer', async () => {
  const { ask, seen } = setup(script);
  const out = await ask('hi');
  assert.equal(out.assistant, 'front');
  assert.equal(out.routed, undefined);
  assert.equal(out.text, 'What do you need help with?');
  assert.deepEqual(seen.map((s) => s.who), ['front']);
});

test('clear first message routes straight to the right assistant and only the new one replies', async () => {
  const { ask, seen } = setup(script);
  const out = await ask('I need a registered agent');
  assert.equal(out.assistant, 'nc');
  assert.deepEqual(out.routed, { from: 'front', to: 'nc', reason: 'wants registered agent' });
  assert.equal(out.text, 'NC LLC Agents here: registered agent is $98/year.');
  assert.deepEqual(seen.map((s) => s.who), ['front', 'nc']);
  assert.match(seen[1].instructions, /NC LLC AGENTS/);
  assert.doesNotMatch(seen[1].instructions, /FRONT DESK/, 'no prompt mixing');
  assert.match(seen[1].instructions, /TRANSFERRED CUSTOMER/);
});

test('later messages stay with the active assistant; topic change moves them; menu goes back', async () => {
  const { ask, seen, convs } = setup(script);
  await ask('I need a registered agent');
  seen.length = 0;
  assert.equal((await ask('how much?')).assistant, 'nc');
  assert.deepEqual(seen.map((s) => s.who), ['nc']);
  const moved = await ask('actually I need an office');
  assert.equal(moved.assistant, 'office');
  assert.equal(moved.routed.from, 'nc');
  const back = await ask('menu');
  assert.equal(back.assistant, 'front');
  assert.equal(convs.get('front', '704|705').hops, 0);
});

test('conversations are separate per key', async () => {
  const { ask } = setup(script);
  await ask('I need a registered agent', 'a|1');
  assert.equal((await ask('hi', 'b|2')).assistant, 'front');
  assert.equal((await ask('hello', 'a|1')).assistant, 'nc');
});

test('a transfer to an assistant that is not allowed, missing or disabled is refused safely', async () => {
  const notAllowed = setup(script, { front: { transferTargets: ['nc'] } });
  const out = await notAllowed.ask('I need an office');
  assert.equal(out.assistant, 'front');
  assert.equal(out.routed, undefined);
  assert.doesNotMatch(out.text, /transfer/);
  const disabled = setup(script);
  disabled.config.sites = disabled.config.sites.map((x) => (x.id === 'nc' ? { ...x, disabled: true } : x));   // as saved by the admin UI
  assert.equal((await disabled.ask('I need a registered agent')).assistant, 'front');
});

test('ping-pong is stopped after the hop limit', async () => {
  const pingpong = (who) => (who === 'nc' ? 'x <transfer>office|swap</transfer>' : who === 'office' ? 'x <transfer>nc|swap</transfer>' : 'x <transfer>nc|go</transfer>');
  const { ask, convs } = setup(pingpong, { nc: { transferTargets: ['office'] }, office: { transferTargets: ['nc'] } });
  let last;
  for (let i = 0; i < 8; i += 1) last = await ask(`msg ${i}`);
  assert.ok(convs.get('front', '704|705').hops <= MAX_HOPS);
  assert.ok(['nc', 'office'].includes(last.assistant));
});

test('an assistant removed later resets the conversation to the front desk', async () => {
  const { ask, config } = setup(script);
  await ask('I need a registered agent');
  config.sites = config.sites.filter((s) => s.id !== 'nc');
  assert.equal((await ask('hello')).assistant, 'front');
});

test('a conversation idle for over 2 hours starts a new session at the front desk', async () => {
  const { ask, convs } = setup(script);
  let now = Date.now();
  convs.now = () => now;
  await ask('I need a registered agent');
  now += 3 * 3600_000;
  assert.equal((await ask('hello')).assistant, 'front');
});

// History as AJOps sends it: earlier texts, each stamped with when it was sent, then the current one.
const withHistory = (convs, config, fetchFn, items, text, key = '704|705') => routeChat({ entry: config.sites[0], convs, key, messages: [...items, { role: 'user', content: text }], context: { channel: 'sms', handoff: true }, config, fetchFn });

test('a new session never uses old texts as context; the same session keeps its own', async () => {
  const { config, convs } = setup(script);
  const inputs = [];
  const fetchFn = async (url, opts) => { const body = JSON.parse(opts.body); inputs.push(body.input.map((m) => m.content)); return { ok: true, json: async () => ({ output_text: 'ok' }) }; };
  let now = Date.now();
  convs.now = () => now;
  const old = [{ role: 'user', content: 'Tuesday tour?', at: new Date(now - 26 * 3600_000).toISOString() }, { role: 'assistant', content: 'Booked Tuesday', at: new Date(now - 26 * 3600_000).toISOString() }];
  await withHistory(convs, config, fetchFn, old, 'Hey');
  assert.deepEqual(inputs.at(-1), ['Hey'], 'yesterday is not context for a new session');
  now += 60_000;
  const recent = [{ role: 'user', content: 'Hey', at: new Date(now - 60_000).toISOString() }, { role: 'assistant', content: 'ok', at: new Date(now - 50_000).toISOString() }];
  await withHistory(convs, config, fetchFn, [...old, ...recent], 'Noah');
  assert.deepEqual(inputs.at(-1), ['Hey', 'ok', 'Noah'], 'this session\'s own messages stay');
});

test('Reset drops earlier context and returns to the front desk; Delete forgets the session', async () => {
  const { config, convs, ask } = setup(script);
  const inputs = [];
  const fetchFn = async (url, opts) => { const body = JSON.parse(opts.body); inputs.push(body.input.map((m) => m.content)); return { ok: true, json: async () => ({ output_text: 'ok' }) }; };
  let now = Date.now();
  convs.now = () => now;
  assert.equal((await ask('I need a registered agent')).assistant, 'nc');
  now += 60_000;
  convs.end('front', '704|705');
  now += 60_000;
  const before = [{ role: 'user', content: 'I need a registered agent', at: new Date(now - 120_000).toISOString() }];
  const out = await withHistory(convs, config, fetchFn, before, 'Hello again');
  assert.equal(out.assistant, 'front');
  assert.deepEqual(inputs.at(-1), ['Hello again']);
  assert.equal(convs.list().length, 1);
  assert.equal(convs.remove('front', '704|705'), true);
  assert.equal(convs.list().length, 0);
});

test('a failure on the new assistant leaves the customer on the one that asked', async () => {
  const { config, convs } = setup(script);
  const fetchFn = async (url, opts) => {
    const body = JSON.parse(opts.body);
    if (/NC LLC AGENTS/.test(body.instructions)) throw new Error('boom');
    return { ok: true, json: async () => ({ output_text: 'Sure <transfer>nc|ra</transfer>' }) };
  };
  await assert.rejects(routeChat({ entry: config.sites[0], convs, key: 'k|1', messages: [{ role: 'user', content: 'registered agent' }], context: { channel: 'sms' }, config, fetchFn }));
  assert.equal(convs.get('front', 'k|1').active, 'front');
});

import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SettingsStore } from '../src/store.js';

test('a new assistant starts with lead capture on and with transfers to and from the others', () => {
  const config = loadConfig({ DATA_DIR: mkdtempSync(join(tmpdir(), 'ajmcp-add-')), OPENAI_API_KEY: 'sk-test-key-1234567890' });
  const store = new SettingsStore(config);
  store.load();
  store.addSite({ id: 'one' });
  store.addSite({ id: 'two' });
  store.addSite({ id: 'three' });
  const byId = Object.fromEntries(store.sites().map((s) => [s.id, s]));
  assert.equal(byId.three.leadCapture, true);
  assert.deepEqual([...byId.three.transferTargets].sort(), ['one', 'two']);
  assert.deepEqual([...byId.one.transferTargets].sort(), ['three', 'two']);
  store.updateSite('two', { transferTargets: [] });   // can be switched off later
  assert.deepEqual(store.sites().find((s) => s.id === 'two').transferTargets, []);
  store.removeSite('three');
  assert.ok(!store.sites().find((s) => s.id === 'one').transferTargets.includes('three'));
});

test('an internal assistant is no transfer target, is not offered, and does not join new assistants', async () => {
  const config = loadConfig({ DATA_DIR: mkdtempSync(join(tmpdir(), 'ajmcp-int-')), OPENAI_API_KEY: 'sk-test-key-1234567890' });
  const store = new SettingsStore(config);
  store.load();
  store.addSite({ id: 'front' });
  store.addSite({ id: 'parser', internal: true });
  store.addSite({ id: 'later' });
  const byId = Object.fromEntries(store.sites().map((s) => [s.id, s]));
  assert.deepEqual([byId.parser.internal, byId.parser.leadCapture, byId.parser.transferTargets], [true, false, []]);
  assert.deepEqual([byId.front.transferTargets, byId.later.transferTargets], [['later'], ['front']]);

  const { ask, config: chat, seen } = setup(script);
  chat.sites = chat.sites.map((s) => (s.id === 'nc' ? { ...s, internal: true } : s));
  const out = await ask('I need a registered agent');
  assert.equal(out.assistant, 'front');
  assert.equal(seen.length, 1);
});
