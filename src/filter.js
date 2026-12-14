// Pre-AI spam, solicitation and abuse filter. Runs on every customer message (website chat and SMS, all assistants)
// BEFORE routing or any AI provider call, using deterministic rules only — recognisable spam never reaches the AI.
//
// Decisions (classify()):
//   pass     — send to the AI as normal
//   clarify  — ambiguous/meaningless message: one fixed reply, no AI (e.g. "BBBD")
//   filter   — spam, abuse or a suspended/spam sender: no AI, no reply (unless the optional rejection text is set),
//              no lead, no staff alert
//
// Spam needs at least `spamThreshold` DISTINCT signals (never one keyword); a message that reads like an existing
// customer, tenant, vendor job or delivery needs one more. What the rules miss, the assistant may flag with
// <spam>reason</spam> (src/chat.js): check({ aiSpam }) records it and the reply is withheld. Staff decisions teach the
// filter: "Mark spam" stores the message as an example (near-copies from anyone are then caught), "Restore" removes
// that example and remembers the message as wanted (src/filter-learning.js). Abuse is conversation-level: credit-wasting
// phrases, repeated gibberish after a clarification, identical messages past a limit, and flooding. An assistant may
// also flag abuse with <abuse>reason</abuse>; AJMCP suspends only on a repeat flag or when a rule agrees.
// Emergencies, bare opt-out/opt-in/help words and allowlisted senders always pass. Staff restore resumes normal
// processing and marks the sender trusted (content rules no longer apply to it; abuse rules still do).
import { readFileSync, writeFileSync, renameSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { cleanLearned, learnFrom, unlearn, matchLearned } from './filter-learning.js';

export const DEFAULT_SETTINGS = {
  enabled: true,
  categories: { solicitation: true, phishing: true, bulk: true, creditWaste: true, gibberish: true, repetition: true, flooding: true, scripted: true, learned: true, aiSpam: true },
  spamThreshold: 2,        // distinct spam signals needed to call a message spam
  repeatLimit: 3,          // identical messages in a row: at this count one clarification, one more = suspend
  floodPerMinute: 8,       // messages from one sender within 60 s that count as flooding
  gibberishLimit: 2,       // meaningless messages after a clarification before suspension
  suspendHours: 0,         // 0 = suspended until staff restore it
  clarifyText: "Sorry, I didn't understand that. How can we help you today?",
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
  ['property', 'offer to buy or sell real estate', /\b((buy|buying|purchase|purchasing|acquire|acquiring|cash for|offer on|selling|sell|part with) (your|ur|one of your|any of your) ([\w']+ ){0,2}(home|house|property|properties|land|lot|building|portfolio)|(wholesale|assignment|fix (and|&|n) flip) (deal|contract|property|properties)|investment (deal|opportunity)|cash buyers?|arv)\b|\$?\d{2,4}(,\d{3}|k) cash\b/i],
  ['solicitation', 'commission / pay-per-lead marketing', /\b(commission[- ]based|pay per (lead|appointment|call)|guaranteed (leads|appointments|results)|book(ed)? (qualified )?appointments for you|appointment setting|lead generation (service|agency)|we (will|can) send you (leads|clients))\b/i],
  ['solicitation', 'insurance / financing offer', /\b((health|medical|dental|vision|group|life|final expense|burial|disability)[- ]+(insurance|coverage|plans?|benefits?)|health ?care (coverage|plans?)|medicare|aca (plan|coverage)|business (loans?|funding|financing)|merchant cash advance|working capital|line of credit|pre-?approved|funding (offer|approval)|sba loan)\b/i],
  ['solicitation', 'SEO / web marketing pitch', /\b(seo|search engine optimi[sz]ation|(rank|ranking) (on|in|higher on) google|first page of google|website (redesign|development|design)|web design (services|agency)|digital marketing|social media marketing|google (reviews|business profile) (management|service)|grow your (business|revenue|sales)|more (customers|clients) for your business)\b/i],
  ['solicitation', 'unsolicited quote or discount offer', /\b((can|may|could) (i|we) (send|get|give|offer|email|text) (you|u) (a |an |some )?(free |quick |new )?(quote|estimate|proposal|rate|offer|info|details)|discount(ed|s)? [^.?!\n]{0,40}\b(for|to) [^.?!\n]{0,30}\b(members?|owners?|realtors?|agents?|businesses)|(members?|owners?|realtors?|agents?) [^.?!\n]{0,30}\b(discount(ed|s)?|special (rate|pricing)|exclusive)|(mls|nar|realtor|association|chamber) members?\b)/i],
  ['solicitation', 'cold outreach wording', /\b((i('m| am)|we('re| are)) reaching out (because|to|about|regarding|from)|i came across your (business|website|company|listing|profile|page)|(hope|trust) this (message|email|text) finds you|(would|are) you (be )?(open|interested|available) (to|in|for) (a |an )?(quick |brief |short )?(call|chat|demo|meeting|partnership|collaborat\w+)|(schedule|book|hop on) a (quick |brief |free |short |\d+[- ]min\w* )?(call|demo|consultation) with (us|me|our)|partner(ship)? opportunity|we (help|work with) (businesses|companies|owners|realtors|agents|landlords|property managers) (like you|like yours|in|to|with))\b/i],
  ['solicitation', 'staffing / virtual assistant / outsourcing offer', /\b(virtual assistants? (service|for (your|hire))|offshore (team|staff)|outsourc(e|ing) (your|services)|we (offer|provide) (staffing|call center|bookkeeping|payroll|it support|app development|answering) services)\b/i],
  ['scripted', 'scripted reply choices', /\b(reply|respond|text back|txt back|answer)( back)?( with)?\s*[:\-–]?\s*["“'‘]?[a-z0-9]{1,15}["”'’]?\s*(,\s*["“'‘]?[a-z0-9]{1,15}["”'’]?\s*)*(,?\s*\bor\b|\/|\|)\s*["“'‘]?[a-z0-9]{1,15}\b|\b(reply|text|respond)( back)?( with)?\s*[:\-–]?\s*["“'‘]?(yes|y|info|interested|quote|1|more|go|call)["”'’]?\s+(for|to (get|learn|see|claim|receive|hear|qualify)|if (you|u))\b/i],
  ['solicitation', 'cold sales pitch', /\b(limited[- ]time offer|act now|special (offer|promotion)|exclusive (offer|deal)|free (trial|consultation|audit|quote) for your business|promo code|\d{1,2}% off|are you the (owner|decision maker)|quick question for the owner)\b/i],
  ['phishing', 'link shortener or suspicious link', /\b(bit\.ly|tinyurl\.com|t\.co|goo\.gl|is\.gd|ow\.ly|rebrand\.ly|cutt\.ly|shorturl\.at|rb\.gy)\/|https?:\/\/(\d{1,3}\.){3}\d{1,3}|https?:\/\/[^\s/]+\.(xyz|top|click|loan|work|buzz|rest|zip|mov|country|gq|tk|ml)\b/i],
  ['phishing', 'phishing / fraud wording', /\b(verify your (account|identity)|account (has been )?(suspended|locked|compromised)|confirm your (identity|details|payment)|you('ve| have)? won|claim your (prize|reward|gift)|gift cards?|wire transfer|send (bitcoin|crypto|btc)|irs (refund|penalty|notice)|unclaimed (funds|package)|package (delivery )?(failed|on hold))\b/i]
];
// Reads like someone we already serve or expect (tenant, client, hired contractor, courier): one more signal is needed.
const KNOWN_CONTEXT = /\b(my (unit|apartment|apt|lease|landlord|rent|suite|office|llc|order|account|invoice|portal|registered agent|mail|package)|work order|(our|the|your) invoice|invoice #?\d|(delivery|package|parcel|freight) (for|at|to)|(i('m| am)|we('re| are)) (at|outside|onsite|on site|on my way|here (for|to))|(maintenance|repair) (request|issue)|leak(ing|s)?|you (hired|called|asked|requested)|as (you )?(requested|discussed)|my (tenant|rental) )\b/i;
// Investors need our services too ("we flip houses and need an LLC"): a property signal then never counts as an offer.
const OUR_SERVICE = /\b(llc|registered agent|ein|dba|virtual office|office (space|suite)|conference room|reinstate\w*|annual report|articles of|non-?profit|hoa|dues|for rent|to rent|lease|tenant)\b/i;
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
  // Look-alike characters, zero-width characters and curly quotes must not hide a phrase.
  const t = String(text || '').normalize('NFKC').replace(/[\u200b-\u200f\u2060\ufeff\u00ad]/g, '').replace(/[‘’]/g, "'").replace(/[ \t]+/g, ' ');
  const on = settings.categories || {};
  const seen = new Map();
  for (const [group, label, re] of SIGNALS) {
    if (on[group] === false || (group === 'property' && on.solicitation === false) || seen.has(group + label)) continue;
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
export function classify({ text, sender = {}, rec, settings = DEFAULT_SETTINGS, learned = null, now = Date.now(), aiAbuse = false, aiSpam = '' }) {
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
    return { decision: { action: 'filter', kind, reason, text: '' }, rec: r };
  };

  // The assistant read this same message (already counted below on its way in) and called it spam.
  if (aiSpam) {
    if (!s.enabled || !s.categories.aiSpam || r.trusted || EMERGENCY.test(msg) || BARE_COMPLIANCE.test(msg) || listed(s.allow, sender)) return pass('ai_spam_overruled', 'Assistant flagged spam; sender is trusted or the message is protected');
    const out = spam('ai_spam', `Assistant: ${String(aiSpam).slice(0, 200)}`);
    delete out.decision.text;   // never a customer-facing reply
    return out;
  }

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
    const match = s.categories.learned ? matchLearned(learned, msg) : null;
    if (match && match.type === 'ham') { r.gibberish = 0; if (r.status === 'clarify') r.status = 'ok'; return pass('learned_ok', 'Matches a message staff restored'); }
    const need = s.spamThreshold + (KNOWN_CONTEXT.test(msg) ? 1 : 0);
    if (match && match.strong) { r.learnedId = match.id; return spam('learned', `Matches a message staff marked as spam (${Math.round(match.score * 100)}%)`); }
    if (match) signals.push({ group: 'learned', label: 'similar to a message staff marked as spam' });
    // Offers to buy or sell real estate are always unwanted here, so this signal is enough by itself (not for people we already serve).
    const enough = signals.some((x) => x.group === 'property') && !OUR_SERVICE.test(msg) ? need - 1 : need;
    if (signals.length >= enough) { if (match) r.learnedId = match.id; return spam('spam', signals.map((x) => x.label).join('; ')); }
  }

  // A real message clears clarification / gibberish counters.
  r.gibberish = 0;
  if (r.status === 'clarify') r.status = 'ok';
  return pass();
}

const emptyStats = (now) => ({ since: new Date(now).toISOString(), checked: 0, filtered: 0, clarified: 0, aiAvoided: 0, aiCaught: 0, aiCalls: 0, meteredCalls: 0, aiTokens: 0, feedback: { spam: 0, restored: 0 }, byKind: {} });

/** Durable filter state in DATA_DIR/filter.json: settings, per-sender records and counters (atomic, debounced). */
export class SpamFilter {
  constructor(dataDir, now = () => Date.now()) {
    this.file = dataDir ? join(dataDir, 'filter.json') : '';
    this.now = now;
    this.settings = { ...DEFAULT_SETTINGS };
    this.senders = new Map();
    this.learned = cleanLearned();
    this.stats = emptyStats(now());
    this.timer = null;
  }

  load() {
    if (!this.file) return;
    try {
      const data = JSON.parse(readFileSync(this.file, 'utf8'));
      this.settings = cleanSettings(data.settings);
      for (const [k, v] of Object.entries(data.senders || {})) this.senders.set(k, v);
      this.learned = cleanLearned(data.learned);
      if (data.stats && typeof data.stats === 'object') this.stats = { ...this.stats, ...data.stats, byKind: { ...(data.stats.byKind || {}) }, feedback: { ...this.stats.feedback, ...(data.stats.feedback || {}) } };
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
      writeFileSync(tmp, JSON.stringify({ settings: this.settings, senders: Object.fromEntries(this.senders), learned: this.learned, stats: this.stats }) + '\n', { mode: 0o600 });
      renameSync(tmp, this.file);
    } catch (error) { console.error('could not save filter.json', error.code || error.message); }
  }

  /** Stable id for one conversation/sender: site + channel + (SMS conversation key | chat session). */
  static key({ site, channel, conversationKey, sessionId }) {
    return `${site}|${channel || 'chat'}|${conversationKey || sessionId || ''}`;
  }

  /** Decide and record. meta = { site, channel, conversationKey, sessionId, label } for the admin list. */
  check({ text, sender, meta, aiAbuse = false, aiSpam = '', dryRun = false }) {
    const key = SpamFilter.key(meta);
    const { decision, rec } = classify({ text, sender, rec: this.senders.get(key), settings: this.settings, learned: this.learned, now: this.now(), aiAbuse, aiSpam });
    if (dryRun) return decision;
    this.senders.set(key, { ...rec, site: meta.site, channel: meta.channel || 'chat', conversationKey: meta.conversationKey || '', sessionId: meta.sessionId ?? null, label: String(meta.label || '').slice(0, 120) });
    if (aiSpam) {
      // The AI call was already spent, so this counts as caught, not as avoided.
      if (decision.action === 'filter') { this.stats.aiCaught += 1; this.stats.byKind.ai_spam = (this.stats.byKind.ai_spam || 0) + 1; }
    } else if (!aiAbuse) {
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

  /** One AI reply was paid for: the average size gives the "tokens avoided" estimate. */
  aiUsage(usage) {
    const tokens = usage ? (Number(usage.input_tokens ?? usage.prompt_tokens ?? 0) || 0) + (Number(usage.output_tokens ?? usage.completion_tokens ?? 0) || 0) : 0;
    this.stats.aiCalls += 1;
    if (tokens) { this.stats.meteredCalls += 1; this.stats.aiTokens += tokens; }
    this.schedule();
  }

  /** Statistics for the admin, with the estimate of what filtered messages would have cost. */
  statsView() {
    const avg = this.stats.meteredCalls ? Math.round(this.stats.aiTokens / this.stats.meteredCalls) : 0;
    return { ...this.stats, avgTokens: avg, tokensAvoided: avg * this.stats.aiAvoided };
  }

  /** What staff decisions taught the filter (admin list). */
  learnedView() { return this.learned.spam.map(({ id, sample, at, hits }) => ({ id, sample, at, hits: hits || 0 })).sort((a, b) => b.at - a.at); }
  forgetLearned(id) { const had = this.learned.spam.some((x) => x.id === id); this.learned.spam = this.learned.spam.filter((x) => x.id !== id); this.schedule(); return had; }

  /**
   * Staff actions. restore: normal processing, sender trusted. spam: mark as spam (meta creates an unseen sender).
   * `text` is the message staff judged, when the caller has it; otherwise the sender's recent messages are used.
   */
  setStatus(key, status, meta = null, text = '') {
    let rec = this.senders.get(key);
    if (!rec && status === 'spam' && meta) rec = { status: 'ok', recent: [], times: [], site: meta.site, channel: meta.channel || 'chat', conversationKey: meta.conversationKey || '', sessionId: meta.sessionId ?? null, label: String(meta.label || '').slice(0, 120) };
    if (!rec) return status === 'restore';   // nothing recorded = nothing to restore
    const texts = text ? [text] : (rec.recent || []).slice(-3).map((m) => m.text);
    const alreadyMarked = rec.status === 'spam' && rec.kind === 'manual';
    const wasFiltered = ['spam', 'suspended'].includes(rec.status);
    if (status === 'spam' && !alreadyMarked) { learnFrom(this.learned, 'spam', texts, { key, now: this.now() }); this.stats.feedback.spam += 1; }
    if (status === 'restore' && wasFiltered) { unlearn(this.learned, { key, id: rec.learnedId, texts }); if (rec.status === 'spam') learnFrom(this.learned, 'ham', texts, { key, now: this.now() }); this.stats.feedback.restored += 1; }
    if (status === 'restore') Object.assign(rec, { status: 'ok', trusted: true, gibberish: 0, repeats: 0, aiFlags: 0, kind: '', learnedId: '', reason: 'Restored by staff', until: null, since: this.now() });
    else if (status === 'spam') Object.assign(rec, { status: 'spam', kind: 'manual', reason: 'Marked as spam by staff', until: null, since: this.now() });
    else return false;
    this.senders.set(key, rec);
    this.schedule();
    return true;
  }

  remove(key) { const had = this.senders.delete(key); this.schedule(); return had; }

  /** Staff restored this sender: the assistant is no longer asked to judge it. */
  isTrusted(key) { return Boolean((this.senders.get(key) || {}).trusted); }

  /** Current status of one conversation ('ok' when unknown); read-only, used by follow-up eligibility. */
  statusOf(key) { return (this.senders.get(key) || {}).status || 'ok'; }

  /** Spam inbox: every non-ok sender (spam, suspended, awaiting clarification), newest first. */
  inbox() {
    return [...this.senders.entries()].filter(([, v]) => v.status && v.status !== 'ok')
      .map(([key, v]) => ({ key, status: v.status, kind: v.kind || '', reason: v.reason || '', since: v.since || v.lastAt, until: v.until || null, site: v.site, channel: v.channel, label: v.label || '', conversationKey: v.conversationKey || '', sessionId: v.sessionId ?? null, recent: (v.recent || []).slice(-5) }))
      .sort((a, b) => (b.since || 0) - (a.since || 0));
  }

  updateSettings(input) { this.settings = cleanSettings({ ...this.settings, ...input }); this.schedule(); return this.settings; }
  resetStats() { this.stats = emptyStats(this.now()); this.schedule(); }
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
    customRules: (Array.isArray(raw.customRules) ? raw.customRules : []).map((r) => ({ label: String(r.label || '').trim().slice(0, 60), words: list(r.words).slice(0, 8).map((w) => w.slice(0, 40)) })).filter((r) => r.label && r.words.length >= 2).slice(0, 100),
    allow: list(raw.allow),
    block: list(raw.block)
  };
}
