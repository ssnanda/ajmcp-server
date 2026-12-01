import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { loadConfig } from '../src/config.js';
import { createAjmcpServer } from '../src/server.js';
import { FollowupStore, cleanSettings, effective, inQuietHours, cleanFollowup, followupBlock } from '../src/followups.js';

const NOON_NY = Date.parse('2026-06-15T16:00:00Z');   // 12:00 in New York (outside default quiet hours)
const clockAt = (start) => { let t = start; const now = () => t; now.add = (ms) => { t += ms; }; return now; };
const on = (extra = {}) => ({ enabled: true, ...extra });
const chatItem = (store, over = {}) => store.schedule({ site: 'nc', assistant: 'nc', channel: 'chat', sessionId: 7, ...over });
const HISTORY = [{ role: 'user', content: 'How do I form an LLC?' }, { role: 'assistant', content: 'We file it with the state for you.' }];

test('settings: off by default, per assistant and channel overrides, minutes fallback', () => {
  const d = cleanSettings({});
  assert.equal(d.enabled, false);
  assert.equal(d.minutes, 5);
  const s = cleanSettings({ enabled: true, minutes: 7, channels: { sms: false }, assistants: { office: { enabled: false }, nc: { minutes: 3, chat: false }, 'BAD ID': {} } });
  assert.deepEqual(effective(s, 'front', 'chat'), { enabled: true, minutes: 7 });
  assert.equal(effective(s, 'front', 'sms').enabled, false);
  assert.equal(effective(s, 'office', 'chat').enabled, false);
  assert.deepEqual(effective(s, 'nc', 'chat'), { enabled: false, minutes: 3 });
  assert.equal(Object.keys(s.assistants).includes('BAD ID'), false);
});

test('quiet hours wrap midnight in the configured time zone', () => {
  const q = { enabled: true, start: '21:00', end: '08:00', timezone: 'America/New_York' };
  assert.equal(inQuietHours(q, NOON_NY), false);
  assert.equal(inQuietHours(q, Date.parse('2026-06-16T02:00:00Z')), true);    // 22:00 NY
  assert.equal(inQuietHours(q, Date.parse('2026-06-16T11:30:00Z')), true);    // 07:30 NY
  assert.equal(inQuietHours({ ...q, enabled: false }, Date.parse('2026-06-16T02:00:00Z')), false);
});

test('nothing is scheduled while off; one pending item per conversation, due after the threshold', () => {
  const now = clockAt(NOON_NY);
  const store = new FollowupStore('', now);
  assert.equal(chatItem(store), null);
  store.updateSettings(on());
  const a = chatItem(store);
  const b = chatItem(store);
  assert.equal(a.id, b.id);
  assert.equal(store.due('nc').length, 0);
  now.add(5 * 60_000);
  assert.deepEqual(store.due('nc').map((x) => x.id), [a.id]);
  assert.equal(store.due('other').length, 0, 'a token only sees its own conversations');
});

test('a customer message cancels a pending follow-up and counts as a response to a sent one', () => {
  const now = clockAt(NOON_NY);
  const store = new FollowupStore('', now);
  store.updateSettings(on());
  const it = chatItem(store);
  store.customerActivity(it.key);
  assert.equal(it.status, 'cancelled');
  assert.equal(it.reason, 'customer_replied');

  const next = chatItem(store);
  now.add(6 * 60_000);
  store.due('nc');
  assert.ok(store.claim(next.id, 'nc', HISTORY).it);
  store.generated(next, { text: 'We can also guide you through the next steps after forming your LLC.', history: HISTORY });
  assert.equal(store.result(next.id, 'nc', 'sent').it.status, 'sent');
  store.customerActivity(next.key);
  assert.equal(next.responded, true);
  assert.equal(store.view().stats.responseRate, 100);
  store.outcome(next.key, { lead: true });
  assert.equal(next.outcome, 'lead');
});

test('at most one follow-up per conversation (SMS: per routing session)', () => {
  const now = clockAt(NOON_NY);
  const store = new FollowupStore('', now);
  store.updateSettings(on());
  const send = (it) => { now.add(6 * 60_000); store.due('front'); store.claim(it.id, 'front', HISTORY); store.generated(it, { text: 'Happy to explain how we handle your official documents.', history: HISTORY }); store.result(it.id, 'front', 'sent'); };
  const sms = (sessionStart) => store.schedule({ site: 'front', assistant: 'nc', channel: 'sms', sessionId: 1, conversationKey: '704|705', sessionStart });
  send(sms(1000));
  assert.equal(sms(1000), null, 'same session: never a second one');
  assert.ok(sms(2000), 'a new session (after the idle reset) may get one');
});

test('server-side eligibility closes items before any AI call', () => {
  const now = clockAt(NOON_NY);
  const store = new FollowupStore('', now);
  store.updateSettings(on());
  const spam = chatItem(store, { sessionId: 1 });
  const late = chatItem(store, { sessionId: 2 });
  const reset = store.schedule({ site: 'nc', channel: 'sms', sessionId: 3, conversationKey: '704|706', sessionStart: 5 });
  now.add(6 * 60_000);
  late.dueAt = now() - 20 * 60_000;
  const items = store.due('nc', { filterStatus: (k) => (k === spam.key ? 'spam' : 'ok'), sessionStartOf: () => 99 });
  assert.equal(items.length, 0);
  assert.equal(spam.reason, 'spam_filter');
  assert.equal(late.reason, 'expired');
  assert.equal(reset.reason, 'session_reset');

  const quiet = new FollowupStore('', clockAt(Date.parse('2026-06-16T02:00:00Z')));
  quiet.updateSettings(on({ minutes: 1 }));
  const q = chatItem(quiet);
  q.dueAt = quiet.now();
  assert.equal(quiet.due('nc').length, 0);
  assert.equal(q.reason, 'quiet_hours');
});

test('claim: declined, concluded or already-answered conversations never reach the AI; a claim is single-use', () => {
  const now = clockAt(NOON_NY);
  const store = new FollowupStore('', now);
  store.updateSettings(on());
  const mk = (sessionId) => { const it = chatItem(store, { sessionId }); return it; };
  const a = mk(1), b = mk(2), c = mk(3), d = mk(4);
  now.add(6 * 60_000);
  assert.equal(store.claim(a.id, 'nc', [{ role: 'user', content: 'No thanks' }, { role: 'assistant', content: 'OK!' }]).skip, 'concluded');
  assert.equal(store.claim(b.id, 'nc', [...HISTORY, { role: 'user', content: 'and the cost?' }]).skip, 'customer_replied');
  assert.equal(store.claim(c.id, 'nc', []).skip, 'no_history');
  assert.ok(store.claim(d.id, 'nc', HISTORY).it);
  assert.equal(store.claim(d.id, 'nc', HISTORY).skip, 'already_claimed');
  assert.equal(store.claim(d.id, 'other', HISTORY).error, 'not_found');
});

test('generated lines: one line, SKIP honoured, contact requests and offers dropped', () => {
  assert.equal(cleanFollowup('SKIP').text, null);
  assert.equal(cleanFollowup('"Happy to explain how we handle your official documents."\nMore text').text, 'Happy to explain how we handle your official documents.');
  assert.equal(cleanFollowup('Send me your email and I will follow up.').reason, 'unsafe_contact_request');
  assert.equal(cleanFollowup('Use promo code SAVE10 for 10% off!').reason, 'unsafe_offer');
  assert.ok(cleanFollowup('x '.repeat(200)).text.length <= 201);
  assert.match(followupBlock(5), /Never ask for a name, email or phone number/);
});

test('stuck claims and undelivered lines are dropped, never retried; admin cancel', () => {
  const now = clockAt(NOON_NY);
  const store = new FollowupStore('', now);
  store.updateSettings(on());
  const a = chatItem(store, { sessionId: 1 }), b = chatItem(store, { sessionId: 2 }), c = chatItem(store, { sessionId: 3 });
  now.add(6 * 60_000);
  store.claim(a.id, 'nc', HISTORY);
  store.claim(b.id, 'nc', HISTORY); store.generated(b, { text: 'Let me know if you would like help choosing the right service.', history: HISTORY });
  assert.equal(store.cancel(c.id), true);
  assert.equal(store.cancel(c.id), false);
  now.add(11 * 60_000);
  store.sweep();
  assert.equal(a.reason, 'generation_timeout');
  assert.equal(b.reason, 'delivery_unconfirmed');
  assert.equal(c.reason, 'admin');
});

test('end to end over HTTP: AI answer schedules, due/generate/result deliver one line into the transcript', async (t) => {
  const key = 'F'.repeat(64);
  const config = loadConfig({ SITES_JSON: JSON.stringify({ sites: [{ id: 'nc', token: key, provider: 'openai', model: 'gpt-test', systemPrompt: 'NC LLC AGENTS' }] }), OPENAI_API_KEY: 'openai-secret', ALLOWED_HOSTS: '127.0.0.1' });
  const now = clockAt(Date.now());
  const followupStore = new FollowupStore('', now);
  followupStore.updateSettings(on({ quiet: { enabled: false } }));
  const bodies = [];
  const server = createAjmcpServer(config, {
    followupStore,
    fetchFn: async (url, opts) => {
      const body = JSON.parse(opts.body); bodies.push(body);
      const followup = /INACTIVITY FOLLOW-UP/.test(body.instructions);
      return { ok: true, json: async () => ({ output_text: followup ? 'We can also guide you through the next steps after forming your LLC.' : 'We file it with the state for you.' }) };
    }
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => server.close());
  const url = `http://127.0.0.1:${server.address().port}`;
  const post = async (path, body) => { const r = await fetch(url + path, { method: 'POST', headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' }, body: JSON.stringify(body) }); return { status: r.status, body: await r.json() }; };

  assert.equal((await post('/v1/ajcore/reply', { sessionId: 9, message: 'How do I form an LLC?' })).status, 200);
  assert.equal((await post('/v1/followups/due', {})).body.items.length, 0, 'not due yet');
  now.add(5 * 60_000 + 1);
  const [item] = (await post('/v1/followups/due', {})).body.items;
  assert.equal(item.channel, 'chat');
  assert.equal(item.sessionId, 9);
  const gen = await post(`/v1/followups/${item.id}/generate`, { history: HISTORY });
  assert.equal(gen.body.text, 'We can also guide you through the next steps after forming your LLC.');
  assert.match(bodies.at(-1).instructions, /NC LLC AGENTS[\s\S]*INACTIVITY FOLLOW-UP/, 'the active assistant writes it, with its own instructions');
  assert.equal((await post(`/v1/followups/${item.id}/generate`, { history: HISTORY })).body.skip, 'already_claimed', 'no duplicate generation');
  assert.equal((await post(`/v1/followups/${item.id}/result`, { status: 'sent' })).body.status, 'sent');
  assert.equal((await post('/v1/followups/due', {})).body.items.length, 0);

  // The customer answers: counts as a response; the next AI answer does not schedule a second follow-up.
  assert.equal((await post('/v1/ajcore/reply', { sessionId: 9, message: 'Yes please' })).status, 200);
  assert.equal(followupStore.view().stats.responded, 1);
  now.add(6 * 60_000);
  assert.equal((await post('/v1/followups/due', {})).body.items.length, 0);
});
