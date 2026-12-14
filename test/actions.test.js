import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig } from '../src/config.js';
import { createAjmcpServer } from '../src/server.js';
import { SettingsStore } from '../src/store.js';
import { hashPassword } from '../src/password.js';
import { claimsUnconfirmed, validateAction, cleanOffer, allowedFor } from '../src/actions.js';
import { maskSensitive } from '../src/privacy.js';

const TOKEN = 'T'.repeat(64); const OTHER = 'U'.repeat(64);
const OFFER = {
  catalog: [
    { name: 'list_work_orders', description: 'Open work orders.', parameters: {}, effect: 'read' },
    { name: 'create_work_order', description: 'Creates one.', parameters: { type: 'object', properties: { issue: { type: 'string' } }, required: ['issue'] }, effect: 'write' }
  ],
  allow: { one: ['list_work_orders', 'create_work_order'], two: [] }
};
const ask = (name, args = {}) => `<action>${JSON.stringify({ name, args })}</action>`;

/** `script` = the model's replies in order (the last one repeats). */
async function fixture(script) {
  const config = loadConfig({
    DATA_DIR: mkdtempSync(join(tmpdir(), 'ajmcp-actions-')), ADMIN_USER: 'admin', ADMIN_PASSWORD_HASH: await hashPassword('correct horse battery'), OPENAI_API_KEY: 'sk-test-key-1234567890',
    SITES_JSON: JSON.stringify({ sites: [{ id: 'one', token: TOKEN, provider: 'openai', model: 'm', systemPrompt: 'ONE desk.' }, { id: 'two', token: OTHER, provider: 'openai', model: 'm', systemPrompt: 'TWO desk.' }] })
  });
  const store = new SettingsStore(config); store.load();
  const calls = [];
  const fetchFn = async (url, opts = {}) => { calls.push(JSON.parse(opts.body)); return { ok: true, json: async () => ({ output_text: script[Math.min(calls.length, script.length) - 1] }) }; };
  const server = createAjmcpServer(config, { store, fetchFn });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = async (path, body, token = TOKEN) => {
    const res = await fetch(base + path, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(body) });
    return { status: res.status, data: await res.json() };
  };
  const chat = (message, extra = {}) => post('/v1/ajcore/reply', { sessionId: 5, message, history: [], actions: OFFER, ...extra });
  const result = (id, body, token) => post(`/v1/actions/${id}/result`, body, token);
  return { server, calls, post, chat, result, store };
}

test('round trip: request, result, next action, confirmed answer', async (t) => {
  const f = await fixture([ask('list_work_orders'), ask('create_work_order', { issue: 'Leak under sink' }), "I've created work order #812 for the leak."]);
  t.after(() => f.server.close());
  const a = await f.chat('My kitchen sink leaks');
  assert.equal(a.data.reply, '');
  assert.equal(a.data.action.name, 'list_work_orders');
  assert.equal(a.data.state, 'awaiting_action');
  const b = await f.result(a.data.action.id, { status: 'success', message: 'None open', data: { workOrders: [] } });
  assert.deepEqual([b.data.action.name, b.data.action.args], ['create_work_order', { issue: 'Leak under sink' }]);
  const c = await f.result(b.data.action.id, { status: 'success', message: 'Created', data: { reference: '812' } });
  assert.equal(c.data.reply, "I've created work order #812 for the leak.");
  assert.equal(c.data.state, 'awaiting_customer');
  assert.match(f.calls[2].instructions, /create_work_order .*-> success/);
  // Reported twice: refused, nothing runs again.
  assert.equal((await f.result(b.data.action.id, { status: 'success' })).status, 409);
});

test('a claim without a confirmed result never reaches the customer', async (t) => {
  const f = await fixture([ask('create_work_order', { issue: 'Leak' }), "I've created your work order."]);
  t.after(() => f.server.close());
  const a = await f.chat('Leak!');
  const b = await f.result(a.data.action.id, { status: 'failed', message: 'Rentec unavailable' });
  assert.match(b.data.reply, /wasn't able to complete that/);
  assert.equal(b.data.state, 'human_requested');
  assert.equal(claimsUnconfirmed('The team has been notified.', [{ status: 'success', effect: 'read' }]), true);
  assert.equal(claimsUnconfirmed('Your work order was opened on Monday.', [{ status: 'success', effect: 'read' }]), false);
  assert.equal(claimsUnconfirmed('We can help with that.', []), false);
  const alerted = [{ status: 'success', effect: 'alert' }];
  assert.equal(claimsUnconfirmed("We've alerted our team. Call 911 if anyone is in danger.", alerted), false);
  assert.equal(claimsUnconfirmed("We've alerted our team and I've created a work order.", alerted), true);
  assert.equal(claimsUnconfirmed('Your work order was opened.', alerted), true);
});

test('the same write is never requested twice in a conversation', async (t) => {
  const f = await fixture([ask('create_work_order', { issue: 'Leak' }), 'Done, it is #812.', ask('create_work_order', { issue: ' leak ' }), 'It is already in as #812.']);
  t.after(() => f.server.close());
  const a = await f.chat('Leak');
  await f.result(a.data.action.id, { status: 'success', data: { reference: '812' } });
  const b = await f.chat('Did you get that?');
  assert.equal(b.data.action, undefined);
  assert.equal(b.data.reply, 'It is already in as #812.');
});

test('permissions: only offered actions, only for this assistant, results only from the site that asked', async (t) => {
  const f = await fixture([ask('notify_staff', { text: 'x' }), ask('create_work_order', { issue: 'Leak' })]);
  t.after(() => f.server.close());
  const bad = await f.chat('Hi there');
  assert.equal(bad.data.action, undefined);
  const ok = await f.chat('Leak');
  assert.equal((await f.result(ok.data.action.id, { status: 'success' }, OTHER)).status, 404);
  const two = await f.post('/v1/ajcore/reply', { sessionId: 9, message: 'Leak', history: [], actions: OFFER }, OTHER);
  assert.equal(two.data.action, undefined);
  const defs = allowedFor(cleanOffer(OFFER), 'one');
  assert.equal(validateAction({ name: 'create_work_order', args: {} }, defs).error, 'missing_issue');
  assert.deepEqual(validateAction({ name: 'create_work_order', args: { issue: 'x', property_id: 9 } }, defs).args, { issue: 'x' });
});

test('spam the assistant recognises: no reply, no lead, no handoff; the next message never reaches the AI', async (t) => {
  const f = await fixture(['<spam>unsolicited sales pitch</spam>']);
  t.after(() => f.server.close());
  const a = await f.chat('We help owners like you get more from every building, worth a quick look?');
  assert.deepEqual([a.data.reply, a.data.filtered?.kind, a.data.state, a.data.handoff], ['', 'ai_spam', 'spam', undefined]);
  await f.chat('Just checking back');
  assert.equal(f.calls.length, 1);
  // Restored by staff: the assistant answers again and is no longer asked to judge this sender.
  await f.post('/v1/filter/status', { sessionId: 5, status: 'restore' });
  await f.chat('Hello?');
  assert.equal(f.calls.length, 2);
  assert.doesNotMatch(f.calls[1].instructions, /<spam>/);
});

test('back-office work: no spam filter, no chat rules, no state', async (t) => {
  const f = await fixture(['Software']);
  t.after(() => f.server.close());
  const { data } = await f.chat('Review one group of bookkeeping transactions: business loan funding offer, reply STOP to opt out');
  assert.equal(data.reply, 'Software');
  assert.equal(data.state, undefined);
  assert.doesNotMatch(f.calls[0].instructions, /ACTIONS|<spam>/);
});

test('conversation state: callers report what only they see; other values are refused', async (t) => {
  const f = await fixture(['Hello.']);
  t.after(() => f.server.close());
  assert.equal((await f.post('/v1/conversations/state', { sessionId: 5, state: 'human_active', by: 'staff' })).status, 200);
  assert.equal((await f.post('/v1/conversations/state', { sessionId: 5, state: 'spam' })).status, 400);
  assert.equal((await f.post('/v1/conversations/state', { state: 'closed' })).status, 400);
});

test('a conversation our team started is answered by the business it belongs to', async (t) => {
  const f = await fixture(['Hi from two.']);
  t.after(() => f.server.close());
  const key = '7045550100|7045550199';
  assert.equal((await f.post('/v1/conversations/assign', { channel: 'sms', conversationKey: key, assistant: 'two' })).status, 400);   // not a transfer target
  f.store.updateSite('one', { transferTargets: ['two'] });
  assert.equal((await f.post('/v1/conversations/assign', { channel: 'sms', conversationKey: key, assistant: 'two', about: 'Office suite inquiry' })).status, 200);
  const { data } = await f.chat('Yes, still interested', { channel: 'sms', conversationKey: key, sessionId: 44 });
  assert.equal(data.assistant, 'two');
  assert.match(f.calls[0].instructions, /Office suite inquiry/);
});

test('card and social security numbers are masked in what is kept', () => {
  assert.equal(maskSensitive('ssn 123-45-6789 card 4111 1111 1111 1111 phone 704-555-0101').includes('6789 card'), false);
  assert.match(maskSensitive('phone 704-555-0101'), /704-555-0101/);
});
