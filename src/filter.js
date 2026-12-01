// Pre-AI spam, solicitation and abuse filter. Runs on every customer message (website chat and SMS, all assistants)
// BEFORE routing or any AI provider call, using deterministic rules only — recognisable spam never reaches the AI.
//
// Decisions (classify()):
//   pass     — send to the AI as normal
//   clarify  — ambiguous/meaningless message: one fixed reply, no AI (e.g. "BBBD")
//   filter   — spam, abuse or a suspended/spam sender: no AI, no reply (unless the optional rejection text is set),
//              no lead, no staff alert
//
// Spam needs at least `spamThreshold` DISTINCT signals (never one keyword). Abuse is conversation-level: credit-wasting
// phrases, repeated gibberish after a clarification, identical messages past a limit, and flooding. An assistant may
// also flag abuse with <abuse>reason</abuse>; AJMCP suspends only on a repeat flag or when a rule agrees.
// Emergencies, bare opt-out/opt-in/help words and allowlisted senders always pass. Staff restore resumes normal
// processing and marks the sender trusted (content rules no longer apply to it; abuse rules still do).
import { readFileSync, writeFileSync, renameSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

export const DEFAULT_SETTINGS = {
  enabled: true,
  categories: { solicitation: true, phishing: true, bulk: true, creditWaste: true, gibberish: true, repetition: true, flooding: true },
  spamThreshold: 2,        // distinct spam signals needed to call a message spam
  repeatLimit: 3,          // identical messages in a row: at this count one clarification, one more = suspend
  floodPerMinute: 8,       // messages from one sender within 60 s that count as flooding
  gibberishLimit: 2,       // meaningless messages after a clarification before suspension
  suspendHours: 0,         // 0 = suspended until staff restore it
  clarifyText: "Sorry, I didn't understand that. How can we help you today?",
  rejectText: '',          // optional fixed reply to filtered solicitations; '' = say nothing (default)
  customRules: [],         // [{ label, words: ['a', 'b'] }] — ALL words must appear; each rule is one signal
  allow: [],               // phone digits, emails or @domains that always pass
  block: []                // phone digits, emails or @domains that are always filtered
};

// ── deterministic rules ───────────────────────────────────────────────────────
const EMERGENCY = /\b(911|emergency|ambulance|gas leak|smell(s)? gas|flood(ed|ing)? (in|at)|burst pipe|on fire|fire in|there'?s a fire|break[- ]?in|someone is hurt)\b/i;
const BARE_COMPLIANCE = /^\s*(stop|stopall|unsubscribe|cancel|end|quit|optout|opt out|start|unstop|subscribe|help|info)\s*[.!]*\s*$/i;
const HUMAN = /\b(human|real person|representative|(speak|talk|chat)\s+(to|with)\s+(a\s+|an\s+)?(person|someone|agent|staff|manager))\b/i;
const GREETING = /^\s*(hi+|hey+|hello+|yo|ok(ay)?|k|yes|yep|no|nope|thanks?|thx|ty|lol|sure|cool|great|good|morning|evening|hola|bye)\s*[.!?]*\s*$/i;

/** Spam signal groups: each group counts once, however many of its phrases match. */
const SIGNALS = [
  ['bulk', 'opt-out instruction inside an advertisement', /\b(reply|text|txt|send)\s+["']?(stop|none|quit|end|cancel|unsubscribe|remove|no)["']?\s+(to\s+)?(opt[\s-]?out|unsubscribe|stop|end|cancel|be removed|remove)|\bto opt[\s-]?out\b|\bmsg (&|and) data rates\b/i],
  ['solicitation', 'real-estate lead generation / referral offer', /\b(motivated sellers?|cash offers?|we buy (houses|homes)|buy your (home|house|property)|real estate (leads?|referrals?)|seller leads|buyer leads|listing leads|referral fees?|off[- ]market (deals|properties))\b/i],
  ['solicitation', 'commission / pay-per-lead marketing', /\b(commission[- ]based|pay per (lead|appointment|call)|guaranteed (leads|appointments|results)|book(ed)? (qualified )?appointments for you|appointment setting|lead generation (service|agency)|we (will|can) send you (leads|clients))\b/i],
  ['solicitation', 'insurance / financing offer', /\b(health insurance|medicare|aca (plan|coverage)|life insurance|business (loans?|funding|financing)|merchant cash advance|working capital|line of credit|pre-?approved|funding (offer|approval)|sba loan)\b/i],
  ['solicitation', 'SEO / web marketing pitch', /\b(seo|search engine optimi[sz]ation|(rank|ranking) (on|in|higher on) google|first page of google|website (redesign|development|design)|web design (services|agency)|digital marketing|social media marketing|google (reviews|business profile) (management|service)|grow your (business|revenue|sales)|more (customers|clients) for your business)\b/i],
  ['solicitation', 'cold sales pitch', /\b(limited[- ]time offer|act now|special (offer|promotion)|exclusive (offer|deal)|free (trial|consultation|audit|quote) for your business|promo code|\d{1,2}% off|are you the (owner|decision maker)|quick question for the owner)\b/i],
  ['phishing', 'link shortener or suspicious link', /\b(bit\.ly|tinyurl\.com|t\.co|goo\.gl|is\.gd|ow\.ly|rebrand\.ly|cutt\.ly|shorturl\.at|rb\.gy)\/|https?:\/\/(\d{1,3}\.){3}\d{1,3}|https?:\/\/[^\s/]+\.(xyz|top|click|loan|work|buzz|rest|zip|mov|country|gq|tk|ml)\b/i],
  ['phishing', 'phishing / fraud wording', /\b(verify your (account|identity)|account (has been )?(suspended|locked|compromised)|confirm your (identity|details|payment)|you('ve| have)? won|claim your (prize|reward|gift)|gift cards?|wire transfer|send (bitcoin|crypto|btc)|irs (refund|penalty|notice)|unclaimed (funds|package)|package (delivery )?(failed|on hold))\b/i]
];
const CREDIT_WASTE = /\b((spend|waste|burn|use up|drain)\s+(all\s+)?(your\s+|the\s+)?(ai\s+)?(credits?|tokens?)|keep (spending|wasting|burning|responding|replying|talking)|make (the|you|this) ai (respond|reply|talk)|infinite loop|say anything|just keep (going|replying))\b/i;
const KEYBOARD = /(asdf|qwer|wert|zxcv|hjkl|jkl;|uiop|sdfg|dfgh|fghj|ghjk)/i;

/** Meaningless text: letters only, no vowels or a long run of one letter, or keyboard mashing. Short greetings,
 *  numbers, emoji and real words in any language are not gibberish. */
export function isGibberish(text) {
  const raw = String(text || '').trim();
  if (!raw || GREETING.test(raw)) return false;
  const letters = raw.replace(/[^A-Za-z]/g, '');
  if (letters.length < 3 || /\d/.test(raw) || /[^\x00-\x7F]/.test(raw)) return false;   // numbers, other scripts, emoji: not judged
  if (raw.split(/\s+/).length > 3) return false;   // several words: treat as a real (if odd) sentence
  if (KEYBOARD.test(letters)) return true;
  if (/(.)\1{2,}/i.test(letters) && new Set(letters.toLowerCase()).size <= 3) return true;   // "bbbd", "aaaa"
  if (!/[aeiouy]/i.test(letters) && letters.length >= 4) return true;                          // "bcdfgh"
  return false;
}

const norm = (t) => String(t || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
const digits = (t) => String(t || '').replace(/\D+/g, '').slice(-10);

/** Spam signals in one message: [{ group, label }], one per group (+ custom rules). */
export function spamSignals(text, settings = DEFAULT_SETTINGS) {
  const t = String(text || '');
  const on = settings.categories || {};
  const seen = new Map();
  for (const [group, label, re] of SIGNALS) {
    if (on[group] === false || seen.has(group + label)) continue;
    if (re.test(t)) seen.set(group + label, { group, label });
  }
  // A long message with an opt-out line is an ad; a bare "STOP" never reaches here (BARE_COMPLIANCE passes first).
  for (const rule of settings.customRules || []) {
    const words = (rule.words || []).map((w) => String(w).toLowerCase()).filter(Boolean);
    if (words.length && words.every((w) => t.toLowerCase().includes(w))) seen.set('custom' + rule.label, { group: 'custom', label: `rule: ${rule.label}` });
  }
  return [...seen.values()];
}

/** Whether a sender id (phone, email) matches a list entry (digits, exact email or @domain). */
function listed(list, sender) {
  const phone = digits(sender.phone);
  const email = String(sender.email || '').toLowerCase();
  return (list || []).some((raw) => {
    const e = String(raw || '').trim().toLowerCase();
    if (!e) return false;
    if (e.startsWith('@')) return email.endsWith(e);
    if (e.includes('@')) return email === e;
    const d = digits(e);
    return d.length >= 7 && phone && phone.endsWith(d);
  });
}

/**
 * Pure decision for one message. `rec` is the sender's stored record (or undefined); returns { decision, rec } where
 * rec is the updated record to save. decision: { action: pass|clarify|filter, kind, reason, text? }.
 */
export function classify({ text, sender = {}, rec, settings = DEFAULT_SETTINGS, now = Date.now(), aiAbuse = false }) {
  const s = { ...DEFAULT_SETTINGS, ...settings, categories: { ...DEFAULT_SETTINGS.categories, ...(settings.categories || {}) } };
  const r = { status: 'ok', trusted: false, recent: [], times: [], gibberish: 0, repeats: 0, aiFlags: 0, ...(rec || {}) };
  r.recent = [...(r.recent || [])]; r.times = [...(r.times || [])];
  const msg = String(text || '');
  const pass = (kind = '', reason = '') => ({ decision: { action: 'pass', kind, reason }, rec: r });
  const suspend = (kind, reason) => {
    r.status = 'suspended'; r.kind = kind; r.reason = reason; r.since = now;
    r.until = s.suspendHours > 0 ? now + s.suspendHours * 3600_000 : null;
    return { decision: { action: 'filter', kind, reason }, rec: r };
  };
  const spam = (kind, reason) => {
    r.status = 'spam'; r.kind = kind; r.reason = reason; r.since = now; r.until = null;
    return { decision: { action: 'filter', kind, reason, text: s.rejectText || '' }, rec: r };
  };

  // Track activity for repetition / flooding (bounded).
  r.times = [...r.times.filter((t) => now - t < 60_000), now].slice(-50);
  const n = norm(msg);
  r.repeats = n && r.last === n ? (r.repeats || 1) + 1 : 1;
  r.last = n;
  r.recent = [...r.recent, { at: now, text: msg.slice(0, 300) }].slice(-10);
  r.lastAt = now;

  if (!s.enabled) return pass();
  // Always allowed: emergencies, compliance words (handled by the caller's own STOP/HELP logic), people asking for a human.
  if (EMERGENCY.test(msg)) return pass('emergency');
  if (BARE_COMPLIANCE.test(msg)) return pass('compliance');
  if (listed(s.allow, sender)) return pass('allowlist');
  if (listed(s.block, sender)) return spam('blocklist', 'Sender is on the blocklist');

  // An existing suspension or spam mark holds until staff restore it (or a timed suspension ends).
  if (r.status === 'suspended') {
    if (r.until && now >= r.until) { r.status = 'ok'; r.gibberish = 0; r.aiFlags = 0; }
    else return { decision: { action: 'filter', kind: 'suspended', reason: r.reason || 'Conversation suspended' }, rec: r };
  }
  if (r.status === 'spam') return { decision: { action: 'filter', kind: 'spam', reason: r.reason || 'Marked as spam' }, rec: r };
  if (HUMAN.test(msg)) return pass('human');

  // Abuse (conversation-level).
  if (s.categories.flooding && r.times.length > s.floodPerMinute) return suspend('flooding', `${r.times.length} messages in a minute`);
  if (s.categories.creditWaste && CREDIT_WASTE.test(msg)) return suspend('credit_waste', 'Asked the AI to waste credits');
  if (aiAbuse) {
    r.aiFlags = (r.aiFlags || 0) + 1;
    if (r.aiFlags >= 2 || r.gibberish > 0 || r.repeats >= s.repeatLimit) return suspend('ai_flagged', 'Assistant flagged abuse');
  }
  if (s.categories.repetition && r.repeats >= s.repeatLimit) {
    if (r.repeats > s.repeatLimit) return suspend('repetition', `Same message ${r.repeats} times in a row`);
    r.status = 'clarify';
    return { decision: { action: 'clarify', kind: 'repetition', reason: `Same message ${r.repeats} times`, text: s.clarifyText }, rec: r };
  }
  if (s.categories.gibberish && isGibberish(msg)) {
    r.gibberish = (r.gibberish || 0) + 1;
    if (r.gibberish > s.gibberishLimit) return suspend('gibberish', 'Repeated meaningless messages');
    if (r.gibberish === 1) { r.status = 'clarify'; return { decision: { action: 'clarify', kind: 'gibberish', reason: 'Meaningless message', text: s.clarifyText }, rec: r }; }
    return { decision: { action: 'filter', kind: 'gibberish', reason: 'Meaningless message (after clarification)' }, rec: r };
  }

  // Spam (message content), unless staff restored this sender.
  if (!r.trusted) {
    const signals = spamSignals(msg, s);
    if (signals.length >= s.spamThreshold) return spam('spam', signals.map((x) => x.label).join('; '));
  }

  // A real message clears clarification / gibberish counters.
  r.gibberish = 0;
  if (r.status === 'clarify') r.status = 'ok';
  return pass();
}

/** Durable filter state in DATA_DIR/filter.json: settings, per-sender records and counters (atomic, debounced). */
export class SpamFilter {
  constructor(dataDir, now = () => Date.now()) {
    this.file = dataDir ? join(dataDir, 'filter.json') : '';
    this.now = now;
    this.settings = { ...DEFAULT_SETTINGS };
    this.senders = new Map();
    this.stats = { since: new Date(now()).toISOString(), checked: 0, filtered: 0, clarified: 0, aiAvoided: 0, byKind: {} };
    this.timer = null;
  }

  load() {
    if (!this.file) return;
    try {
      const data = JSON.parse(readFileSync(this.file, 'utf8'));
      this.settings = cleanSettings(data.settings);
      for (const [k, v] of Object.entries(data.senders || {})) this.senders.set(k, v);
      if (data.stats && typeof data.stats === 'object') this.stats = { ...this.stats, ...data.stats, byKind: { ...(data.stats.byKind || {}) } };
    } catch (error) { if (error.code !== 'ENOENT') console.error('filter.json unreadable, starting with defaults'); }
  }

  schedule() {
    if (!this.file || this.timer) return;
    this.timer = setTimeout(() => { this.timer = null; this.flush(); }, 500);
    this.timer.unref?.();
  }

  flush() {
    if (!this.file) return;
    if (this.senders.size > 5000) {
      const oldest = [...this.senders.entries()].filter(([, v]) => v.status === 'ok').sort((a, b) => (a[1].lastAt || 0) - (b[1].lastAt || 0));
      for (const [k] of oldest.slice(0, this.senders.size - 5000)) this.senders.delete(k);
    }
    try {
      mkdirSync(join(this.file, '..'), { recursive: true });
      const tmp = `${this.file}.${process.pid}.tmp`;
      writeFileSync(tmp, JSON.stringify({ settings: this.settings, senders: Object.fromEntries(this.senders), stats: this.stats }) + '\n', { mode: 0o600 });
      renameSync(tmp, this.file);
    } catch (error) { console.error('could not save filter.json', error.code || error.message); }
  }

  /** Stable id for one conversation/sender: site + channel + (SMS conversation key | chat session). */
  static key({ site, channel, conversationKey, sessionId }) {
    return `${site}|${channel || 'chat'}|${conversationKey || sessionId || ''}`;
  }

  /** Decide and record. meta = { site, channel, conversationKey, sessionId, label } for the admin list. */
  check({ text, sender, meta, aiAbuse = false, dryRun = false }) {
    const key = SpamFilter.key(meta);
    const { decision, rec } = classify({ text, sender, rec: this.senders.get(key), settings: this.settings, now: this.now(), aiAbuse });
    if (dryRun) return decision;
    this.senders.set(key, { ...rec, site: meta.site, channel: meta.channel || 'chat', conversationKey: meta.conversationKey || '', sessionId: meta.sessionId ?? null, label: String(meta.label || '').slice(0, 120) });
    if (!aiAbuse) {
      this.stats.checked += 1;
      if (decision.action !== 'pass') {
        this.stats.aiAvoided += 1;
        if (decision.action === 'filter') this.stats.filtered += 1; else this.stats.clarified += 1;
        this.stats.byKind[decision.kind] = (this.stats.byKind[decision.kind] || 0) + 1;
      }
    }
    this.schedule();
    return decision;
  }

  /** Staff actions. restore: normal processing, sender trusted. spam: mark as spam (meta creates an unseen sender). */
  setStatus(key, status, meta = null) {
    let rec = this.senders.get(key);
    if (!rec && status === 'spam' && meta) rec = { status: 'ok', recent: [], times: [], site: meta.site, channel: meta.channel || 'chat', conversationKey: meta.conversationKey || '', sessionId: meta.sessionId ?? null, label: String(meta.label || '').slice(0, 120) };
    if (!rec) return status === 'restore';   // nothing recorded = nothing to restore
    if (status === 'restore') Object.assign(rec, { status: 'ok', trusted: true, gibberish: 0, repeats: 0, aiFlags: 0, kind: '', reason: 'Restored by staff', until: null, since: this.now() });
    else if (status === 'spam') Object.assign(rec, { status: 'spam', kind: 'manual', reason: 'Marked as spam by staff', until: null, since: this.now() });
    else return false;
    this.senders.set(key, rec);
    this.schedule();
    return true;
  }

  remove(key) { const had = this.senders.delete(key); this.schedule(); return had; }

  /** Current status of one conversation ('ok' when unknown); read-only, used by follow-up eligibility. */
  statusOf(key) { return (this.senders.get(key) || {}).status || 'ok'; }

  /** Spam inbox: every non-ok sender (spam, suspended, awaiting clarification), newest first. */
  inbox() {
    return [...this.senders.entries()].filter(([, v]) => v.status && v.status !== 'ok')
      .map(([key, v]) => ({ key, status: v.status, kind: v.kind || '', reason: v.reason || '', since: v.since || v.lastAt, until: v.until || null, site: v.site, channel: v.channel, label: v.label || '', conversationKey: v.conversationKey || '', sessionId: v.sessionId ?? null, recent: (v.recent || []).slice(-5) }))
      .sort((a, b) => (b.since || 0) - (a.since || 0));
  }

  updateSettings(input) { this.settings = cleanSettings({ ...this.settings, ...input }); this.schedule(); return this.settings; }
  resetStats() { this.stats = { since: new Date(this.now()).toISOString(), checked: 0, filtered: 0, clarified: 0, aiAvoided: 0, byKind: {} }; this.schedule(); }
}

const intIn = (v, lo, hi, d) => { const n = Math.round(Number(v)); return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : d; };
const list = (v) => (Array.isArray(v) ? v : String(v || '').split(/[\n,]+/)).map((x) => String(x).trim()).filter(Boolean).slice(0, 500);

export function cleanSettings(raw = {}) {
  const d = DEFAULT_SETTINGS;
  const cats = {};
  for (const k of Object.keys(d.categories)) cats[k] = raw.categories?.[k] !== false;
  return {
    enabled: raw.enabled !== false,
    categories: cats,
    spamThreshold: intIn(raw.spamThreshold, 2, 5, d.spamThreshold),   // never below 2: one keyword is never spam
    repeatLimit: intIn(raw.repeatLimit, 2, 20, d.repeatLimit),
    floodPerMinute: intIn(raw.floodPerMinute, 3, 60, d.floodPerMinute),
    gibberishLimit: intIn(raw.gibberishLimit, 1, 10, d.gibberishLimit),
    suspendHours: intIn(raw.suspendHours, 0, 24 * 90, d.suspendHours),
    clarifyText: String(raw.clarifyText ?? d.clarifyText).trim().slice(0, 300) || d.clarifyText,
    rejectText: String(raw.rejectText ?? '').trim().slice(0, 300),
    customRules: (Array.isArray(raw.customRules) ? raw.customRules : []).map((r) => ({ label: String(r.label || '').trim().slice(0, 60), words: list(r.words).slice(0, 8).map((w) => w.slice(0, 40)) })).filter((r) => r.label && r.words.length >= 2).slice(0, 100),
    allow: list(raw.allow),
    block: list(raw.block)
  };
}
