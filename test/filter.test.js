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

// ── solicitations, learning and the assistant's own spam flag ─────────────────
const decide = (text, extra = {}) => classify({ text, sender: {}, settings: DEFAULT_SETTINGS, now: 1, ...extra }).decision;

test('unsolicited offers with a scripted reply are spam without exact keywords', () => {
  for (const t of [
    'Good morning! Can I send you a quote for MLS members for discounted health coverage?   -Ann\n\nFor a quote, reply: Self or Family',
    'Hi, discounted dental plans for realtors this month. Reply YES for details',
    'We help businesses like yours get working capital fast. Reply 1 or 2',
    'I came across your website. Would you be open to a quick call about our lead generation service?'
  ]) assert.equal(decide(t).action, 'filter', t);
});

test('customers, tenants, vendors, deliveries and contractors are not solicitations', () => {
  for (const t of [
    'Can you send me a quote for registered agent service?',
    'Does the LLC setup cost include health insurance for my employees?',
    'My kitchen faucet is leaking and the cabinet is wet',
    'I am outside with a delivery for suite 12, where do I leave it?',
    'This is the plumber you called, I am on my way. Invoice #204 to follow',
    'Are you interested in renting the office to a small team? We need a tour on Tuesday or Wednesday',
    'Can I pay by card or check?',
    'Do you want me to reply with my name or email?',
    'I need a tour, morning or afternoon both work'
  ]) assert.equal(decide(t).action, 'pass', t);
});

test('staff marking spam teaches the filter; restoring undoes it', () => {
  const f = new SpamFilter('');
  const a = { site: 's', channel: 'sms', conversationKey: '1|2' };
  const text = 'Hello neighbor, our crew paints fences and decks around Charlotte at low prices, want us to stop by tomorrow?';
  assert.equal(f.check({ text, meta: a }).action, 'pass');
  f.setStatus(SpamFilter.key(a), 'spam', a);
  const copy = 'Hello neighbor, our crew paints fences and decks around Concord at low prices, want us to stop by Friday?';
  const b = { ...a, conversationKey: '1|3' };
  assert.equal(f.check({ text: copy, meta: b }).kind, 'learned');
  assert.equal(f.check({ text: 'How much is office space for two people with parking included?', meta: { ...a, conversationKey: '1|4' } }).action, 'pass');
  f.setStatus(SpamFilter.key(b), 'restore');
  assert.equal(f.check({ text: copy, meta: { ...a, conversationKey: '1|5' } }).action, 'pass');
  assert.deepEqual(f.stats.feedback, { spam: 1, restored: 1 });
});

test('the assistant flagging spam suppresses without a text, but never a trusted sender or an emergency', () => {
  const f = new SpamFilter('');
  const m = { site: 's', channel: 'sms', conversationKey: '1|9' };
  f.check({ text: 'Interesting proposal for your roof', meta: m });
  const d = f.check({ text: 'Interesting proposal for your roof', meta: m, aiSpam: 'roofing pitch' });
  assert.deepEqual([d.action, d.kind, d.text], ['filter', 'ai_spam', undefined]);
  assert.equal(f.check({ text: 'hello?', meta: m }).action, 'filter');
  f.setStatus(SpamFilter.key(m), 'restore');
  assert.equal(f.check({ text: 'Interesting proposal for your roof', meta: m, aiSpam: 'roofing pitch' }).action, 'pass');
  assert.equal(decide('There is a gas leak, emergency', { aiSpam: 'x' }).action, 'pass');
  assert.equal(f.stats.aiCaught, 1);
});

test('offers to buy or sell real estate are spam; renters, owners and buyers of our services are not', () => {
  for (const t of [
    '12 Example Oak Dr, Charlotte\n\n185k cash. Vacant. Lmk if you are interested. Corner lot',
    'Hi, would you consider selling your property on Example Oak Dr?',
    'I have a wholesale deal in Charlotte, interested?',
    'We are cash buyers in your area'
  ]) assert.equal(decide(t).action, 'filter', t);
  for (const t of [
    'Are you selling this house or is it for rent?',
    'Is the apartment off market now?',
    'I own an investment property in the community. How do I pay dues?',
    'We buy a house next month and need to end my lease early',
    'We buy houses and need an LLC for it',
    'I do wholesale deals and want a registered agent',
    'Can I pay my rent in cash?',
    'I want to set up an LLC for my rental property',
    'What does your building offer for small teams?'
  ]) assert.equal(decide(t).action, 'pass', t);
});
