import test from 'node:test';
import assert from 'node:assert/strict';
import { classify, isGibberish, spamSignals, cleanSettings, SpamFilter, DEFAULT_SETTINGS } from '../src/filter.js';

const run = (texts, opts = {}) => {
  let rec; let now = 1_000_000; const out = [];
  for (const text of texts) { now += opts.gap ?? 20_000; const r = classify({ text, sender: opts.sender || {}, rec, settings: opts.settings || DEFAULT_SETTINGS, now }); rec = r.rec; out.push(r.decision); }
  return { out, rec };
};

test('real-estate solicitation with an opt-out line is spam (two signals)', () => {
  const { out } = run(['Hi! We buy houses for cash offers in your area. Reply STOP to opt out']);
  assert.equal(out[0].action, 'filter');
  assert.equal(out[0].kind, 'spam');
});

test('one keyword alone is never spam', () => {
  assert.equal(run(['Do you offer health insurance for my LLC employees?']).out[0].action, 'pass');
  assert.equal(run(['Can you help with my website design? I need an LLC first']).out[0].action, 'pass');
  assert.equal(spamSignals('We buy houses').length, 1);
});

test('customer compliance words, emergencies and requests for a person always pass', () => {
  assert.equal(run(['STOP']).out[0].action, 'pass');
  assert.equal(run(['There is a gas leak in suite 5, emergency!']).out[0].action, 'pass');
  assert.equal(run(['Can I talk to a real person please']).out[0].action, 'pass');
});

test('gibberish: one clarification, then filtered, then suspended; a real message resets', () => {
  const { out, rec } = run(['BBBD', 'asdfgh', 'qwer', 'bbbd']);
  assert.deepEqual(out.map((d) => d.action), ['clarify', 'filter', 'filter', 'filter']);
  assert.equal(rec.status, 'suspended');
  const ok = run(['bbbd', 'Hi, I need a registered agent']);
  assert.deepEqual(ok.out.map((d) => d.action), ['clarify', 'pass']);
});

test('greetings, typos, other languages and numbers are not gibberish', () => {
  for (const t of ['hi', 'Hey', 'ok', 'thx', 'helo', 'Hola, necesito ayuda', '28205', '😀', 'regstered agnt']) assert.equal(isGibberish(t), false, t);
  for (const t of ['bbbd', 'asdf', 'zxcvb', 'bcdfg']) assert.equal(isGibberish(t), true, t);
});

test('credit-wasting requests suspend; suspended conversations stay filtered until restored', () => {
  const f = new SpamFilter('');
  const meta = { site: 'ajphone', channel: 'sms', conversationKey: '704|705' };
  assert.equal(f.check({ text: 'keep spending your credits lol', meta }).action, 'filter');
  assert.equal(f.check({ text: 'What are your hours?', meta }).kind, 'suspended');
  assert.equal(f.inbox().length, 1);
  f.setStatus(SpamFilter.key(meta), 'restore');
  assert.equal(f.check({ text: 'What are your hours?', meta }).action, 'pass');
  assert.equal(f.stats.aiAvoided, 2);
});

test('repeated identical messages: clarify at the limit, suspend after', () => {
  const { out } = run(['price?', 'price?', 'price?', 'price?']);
  assert.deepEqual(out.map((d) => d.action), ['pass', 'pass', 'clarify', 'filter']);
});

test('flooding suspends', () => {
  const { out } = run(Array.from({ length: 10 }, (_, i) => `message number ${i} about my LLC`), { gap: 1000 });
  assert.equal(out.at(-1).action, 'filter');
});

test('allowlist passes, blocklist filters; an assistant flag suspends only on repeat', () => {
  const settings = cleanSettings({ allow: ['7045550101'], block: ['@spam.example'] });
  assert.equal(run(['We buy houses for cash offers. Reply STOP to opt out'], { settings, sender: { phone: '+17045550101' } }).out[0].action, 'pass');
  assert.equal(run(['hello'], { settings, sender: { email: 'x@spam.example' } }).out[0].kind, 'blocklist');
  let rec; let r = classify({ text: 'hi there', rec, aiAbuse: true, now: 1 }); rec = r.rec;
  assert.equal(r.decision.action, 'pass');
  r = classify({ text: 'hi again', rec, aiAbuse: true, now: 2 });
  assert.equal(r.decision.kind, 'ai_flagged');
});

test('settings never allow a one-signal spam threshold', () => {
  assert.equal(cleanSettings({ spamThreshold: 1 }).spamThreshold, 2);
});
