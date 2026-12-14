// Inactivity follow-ups: at most ONE short, assistant-written line per conversation after the customer goes quiet
// following an AI answer. Website chat and SMS, every assistant.
//
// Who does what (AJMCP never delivers messages itself):
//   - AJMCP (this file): settings, scheduling, the eligibility checks it can make without AI (on/off per assistant and
//     channel, quiet hours, spam filter, SMS session reset, one per conversation, customer already replied, declined or
//     concluded), the AI call, duplicate control, history and statistics.
//   - The caller (AJOps) polls for due items, checks what only it knows (chat still open, staff claim, human queue,
//     opt-out, a newer message), delivers, and reports the outcome.
//
// Caller flow with a site token:
//   POST /v1/followups/due              -> { items: [{ id, channel, sessionId, conversationKey, assistant, minutes }] }  (no AI)
//   POST /v1/followups/<id>/generate    -> { text } | { skip }   body: { history }   (claims the item; one AI call at most)
//   POST /v1/followups/<id>/result      -> { ok }                body: { status: 'sent' | 'skipped', reason }
//   POST /v1/followups/<id>/skip        -> same as result with status 'skipped' (caller-side eligibility failed)
//
// A customer message on the conversation (/v1/ajcore/reply or /v1/filter/check) cancels a pending item at once and
// counts as a response to a sent one. Stored in DATA_DIR/followups.json (atomic writes, 7-day retention).
import { readFileSync, writeFileSync, renameSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { FOLLOWUP_STATES } from './lifecycle.js';

export const ID_RE = /^[a-f0-9]{16}$/;
const ASSISTANT_RE = /^[a-z0-9][a-z0-9-_]{1,63}$/;
const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
// Conversation states (src/lifecycle.js) in which nobody is waiting for the customer to answer the assistant.
const STATE_REASONS = { awaiting_action: 'awaiting_action', human_requested: 'human_queue', human_active: 'staff_claimed', spam: 'spam_filter', suspended: 'spam_filter', resolved: 'concluded', closed: 'session_closed' };
const RETAIN_MS = 7 * 24 * 3600_000;
const MAX_ITEMS = 5000;
const LATE_MS = 15 * 60_000;           // a due item not picked up within 15 min (caller down) is dropped, never sent late
const GENERATING_MS = 3 * 60_000;      // claimed but no answer from the AI step: dropped, never retried (no duplicates)
const READY_MS = 10 * 60_000;          // generated but the caller never reported delivery
const HISTORY_KEEP = 12;
const MAX_TEXT = 200;

export const DEFAULT_SETTINGS = Object.freeze({
  enabled: false,
  minutes: 5,
  channels: { chat: true, sms: true },
  quiet: { enabled: true, start: '21:00', end: '08:00', timezone: 'America/New_York' },
  assistants: {}   // id -> { enabled, minutes (0 = global), chat, sms }
});

const intIn = (v, lo, hi, d) => { const n = Math.round(Number(v)); return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : d; };
const validZone = (tz) => { try { new Intl.DateTimeFormat('en-US', { timeZone: tz }); return true; } catch { return false; } };

export function cleanSettings(raw = {}) {
  const d = DEFAULT_SETTINGS;
  const q = raw.quiet || {};
  const assistants = {};
  for (const [id, a] of Object.entries(raw.assistants && typeof raw.assistants === 'object' ? raw.assistants : {}).slice(0, 200)) {
    if (!ASSISTANT_RE.test(id) || !a || typeof a !== 'object') continue;
    assistants[id] = { enabled: a.enabled !== false, minutes: intIn(a.minutes, 0, 240, 0), chat: a.chat !== false, sms: a.sms !== false };
  }
  const tz = String(q.timezone ?? d.quiet.timezone).trim();
  return {
    enabled: raw.enabled === true,
    minutes: intIn(raw.minutes, 1, 240, d.minutes),
    channels: { chat: raw.channels?.chat !== false, sms: raw.channels?.sms !== false },
    quiet: {
      enabled: q.enabled !== false,
      start: TIME_RE.test(String(q.start)) ? String(q.start) : d.quiet.start,
      end: TIME_RE.test(String(q.end)) ? String(q.end) : d.quiet.end,
      timezone: tz && validZone(tz) ? tz : d.quiet.timezone
    },
    assistants
  };
}

/** Effective rule for one assistant on one channel: { enabled, minutes }. */
export function effective(settings, assistant, channel) {
  const a = settings.assistants[assistant];
  const ch = channel === 'sms' ? 'sms' : 'chat';
  const enabled = settings.enabled && settings.channels[ch] !== false && (!a || (a.enabled && a[ch] !== false));
  return { enabled, minutes: (a && a.minutes) || settings.minutes };
}

/** True when `now` falls in the quiet hours (start..end, wrapping midnight) in the configured time zone. */
export function inQuietHours(quiet, now = Date.now()) {
  if (!quiet || !quiet.enabled || quiet.start === quiet.end) return false;
  const parts = new Intl.DateTimeFormat('en-US', { timeZone: quiet.timezone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(new Date(now));
  const hh = Number(parts.find((p) => p.type === 'hour')?.value) % 24;
  const mm = Number(parts.find((p) => p.type === 'minute')?.value);
  const cur = hh * 60 + mm;
  const toMin = (t) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3, 5));
  const s = toMin(quiet.start); const e = toMin(quiet.end);
  return s < e ? cur >= s && cur < e : cur >= s || cur < e;
}

// The customer closed the conversation or declined help: never followed up. Checked on their LAST message, no AI.
const DECLINED = /^\s*(no+|nope|no thanks?|no thank you|not interested|i'?m not interested|stop|unsubscribe|leave me alone|don'?t (text|message|contact) me( again)?|remove me|bye+|goodbye|good bye|that'?s all|that'?s it|all set|i'?m (all )?set|i'?m good|we'?re good|ok(ay)?,? thanks?|thanks?,? (that'?s all|bye|i'?m good)|thank you,? (that'?s all|bye|i'?m good)|got it,? thanks?|perfect,? thanks?|great,? thanks?)\s*[.!]*\s*$/i;
// Generated lines that would break the conversation-style rules are dropped, not sent.
const ASKS_CONTACT = /\b(your|share|send|provide|leave|give)\b[^.?!]{0,30}\b(e-?mail|phone|number|name|contact)\b/i;
const OFFER = /\b(discount|coupon|promo(tion|tional)?|promo code|% off|percent off|special offer|limited[- ]time|free trial|deal)\b/i;

export const FOLLOWUP_NOTE = (minutes) => `(System note, not from the customer: no reply for ${minutes} minutes since your last message. Write the inactivity follow-up now, or SKIP.)`;

/** The instruction block added to the active assistant's own system prompt for a follow-up turn. */
export function followupBlock(minutes) {
  return [
    'INACTIVITY FOLLOW-UP',
    `- The customer has not replied for ${minutes} minutes after your last message. The final user turn is a system note, not the customer.`,
    '- Write exactly ONE short line (under 160 characters) that adds something useful the conversation has not covered yet, based on what they asked about, their concerns and anything still unanswered: a relevant next step, how something works, or an offer to connect them with the team.',
    '- Styles that fit (examples, not fixed text): "We can also guide you through the next steps after forming your LLC." / "Happy to explain how we handle your official documents." / "Let me know if you\'d like help choosing the right service."',
    '- Do not repeat earlier answers. Prefer a statement; do not end with a question unless offering to connect them with a person.',
    '- Never ask for a name, email or phone number. No pressure to buy. Never mention discounts, promotions or offers. Do not say they went quiet. No greeting, no sign-off.',
    '- Reply with exactly SKIP if: the conversation is finished, the customer declined help or opted out, a team member is already handling it, they do not look like a genuine prospect (spam, testing, nonsense), or there is nothing useful to add.'
  ].join('\n');
}

/** One generated line, cleaned; null = do not send. */
export function cleanFollowup(text) {
  const line = String(text || '').split('\n').map((l) => l.trim()).find(Boolean) || '';
  const out = line.replace(/^["'“”]+|["'“”]+$/g, '').replace(/\s+/g, ' ').trim();
  if (!out || /^skip\b/i.test(out) || /\bSKIP\b/.test(out)) return { text: null, reason: 'ai_declined' };
  if (ASKS_CONTACT.test(out)) return { text: null, reason: 'unsafe_contact_request' };
  if (OFFER.test(out)) return { text: null, reason: 'unsafe_offer' };
  if (out.length > MAX_TEXT) {
    const cut = out.slice(0, MAX_TEXT);
    const end = Math.max(cut.lastIndexOf('. '), cut.lastIndexOf('! '));
    return { text: end > 60 ? cut.slice(0, end + 1) : cut.slice(0, cut.lastIndexOf(' ')).trim() + '…', reason: '' };
  }
  return { text: out, reason: '' };
}

/** History as the caller sent it, cleaned for the model: user/assistant only, bounded, oldest first. */
export function cleanHistory(raw, { since = 0 } = {}) {
  if (!Array.isArray(raw)) return [];
  return raw.filter((m) => m && (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string' && m.content.trim())
    .filter((m) => { const at = m.at ? Date.parse(m.at) : NaN; return !since || !Number.isFinite(at) || at >= since; })
    .slice(-HISTORY_KEEP)
    .map((m) => ({ role: m.role, content: m.content.trim().slice(0, 1500) }));
}

const emptyStats = (now) => ({ since: new Date(now).toISOString(), byAssistant: {}, scheduled: 0, aiCalls: 0, inputTokens: 0, outputTokens: 0, sent: 0, responded: 0, leads: 0, handoffs: 0, skipped: {}, cancelled: {} });
const bump = (bag, key) => { bag[key] = (bag[key] || 0) + 1; };

export class FollowupStore {
  constructor(dataDir, now = () => Date.now()) {
    this.file = dataDir ? join(dataDir, 'followups.json') : '';
    this.now = now;
    this.settings = cleanSettings(DEFAULT_SETTINGS);
    this.items = new Map();
    this.stats = emptyStats(now());
    this.timer = null;
  }

  load() {
    if (!this.file) return;
    try {
      const data = JSON.parse(readFileSync(this.file, 'utf8'));
      this.settings = cleanSettings(data.settings || {});
      for (const it of Array.isArray(data.items) ? data.items : []) if (it && ID_RE.test(String(it.id))) this.items.set(it.id, it);
      if (data.stats && typeof data.stats === 'object') this.stats = { ...emptyStats(this.now()), ...data.stats };
    } catch (error) { if (error.code !== 'ENOENT') console.error('followups.json unreadable, starting empty'); }
  }

  /** One conversation: token site + channel + caller website (siteUuid) + SMS key | chat session. Two websites sharing one
   *  assistant have overlapping chat session numbers, hence the website. */
  static key({ site, channel, conversationKey, sessionId, siteUuid = '' }) { return `${site}|${channel || 'chat'}|${siteUuid ? `${siteUuid}/` : ''}${conversationKey || sessionId || ''}`; }
  /** The spam filter's id for the same conversation (it has no website part). */
  static filterKey({ site, channel, conversationKey, sessionId }) { return `${site}|${channel || 'chat'}|${conversationKey || sessionId || ''}`; }

  /** Effectiveness per assistant (admin). */
  perAssistant(id, what) { const a = ((this.stats.byAssistant ||= {})[id] ||= { sent: 0, responded: 0, leads: 0 }); a[what] += 1; }

  /** The conversation moved on without the customer (person took over, closed, spam): drop anything not delivered. */
  cancelConversation(key, reason) {
    for (const it of this.items.values()) if ((it.key === key || it.filterKey === key) && ['pending', 'generating', 'ready'].includes(it.status)) this.setStatus(it, 'cancelled', reason);
  }

  byKey(key) { return [...this.items.values()].filter((it) => it.key === key); }

  setStatus(it, status, reason = '') {
    it.status = status; it.reason = reason; it.updatedAt = this.now();
    if (status === 'skipped') bump(this.stats.skipped, reason || 'other');
    if (status === 'cancelled') bump(this.stats.cancelled, reason || 'other');
    this.persist();
  }

  /**
   * After an AI answer on a conversation. Creates (or re-times) its pending item when follow-ups are on for this
   * assistant and channel. Never a second one: a conversation (SMS: one routing session) with a sent follow-up is done.
   */
  schedule({ site, assistant, channel, sessionId = null, conversationKey = '', siteUuid = '', sessionStart = null, visitor = '' }) {
    const ch = channel === 'sms' ? 'sms' : 'chat';
    const who = assistant || site;
    const rule = effective(this.settings, who, ch);
    if (!rule.enabled) return null;
    const key = FollowupStore.key({ site, channel: ch, conversationKey, sessionId, siteUuid });
    const existing = this.byKey(key);
    if (existing.some((it) => it.status === 'sent' && (ch === 'chat' || (it.sessionStart || null) === (sessionStart || null)))) return null;
    const now = this.now();
    let it = existing.find((x) => x.status === 'pending');
    if (!it) {
      it = { id: randomBytes(8).toString('hex'), key, filterKey: FollowupStore.filterKey({ site, channel: ch, conversationKey, sessionId }), site, siteUuid, channel: ch, sessionId, conversationKey, createdAt: now, responded: false };
      this.items.set(it.id, it);
      this.stats.scheduled += 1;
    }
    Object.assign(it, { assistant: who, sessionStart: sessionStart || null, visitor: String(visitor || '').slice(0, 120), minutes: rule.minutes, dueAt: now + rule.minutes * 60_000, status: 'pending', reason: '', updatedAt: now });
    this.prune();
    this.persist();
    return it;
  }

  /** A customer message arrived: cancel anything not yet delivered; a sent one counts as answered. */
  customerActivity(key) {
    const now = this.now();
    for (const it of this.byKey(key)) {
      if (['pending', 'generating', 'ready'].includes(it.status)) this.setStatus(it, 'cancelled', 'customer_replied');
      else if (it.status === 'sent' && !it.responded) { it.responded = true; it.respondedAt = now; this.stats.responded += 1; this.perAssistant(it.assistant, 'responded'); this.persist(); }
    }
  }

  /** What happened right after a follow-up was answered (a lead or a handoff on the next AI turn). */
  outcome(key, { lead = false, handoff = false } = {}) {
    for (const it of this.byKey(key)) {
      if (it.status !== 'sent' || !it.responded || it.outcome) continue;
      if (lead) { it.outcome = 'lead'; this.stats.leads += 1; this.perAssistant(it.assistant, 'leads'); } else if (handoff) { it.outcome = 'handoff'; this.stats.handoffs += 1; } else continue;
      this.persist();
    }
  }

  /** Drops stuck claims and old records. */
  sweep() {
    const now = this.now();
    for (const it of this.items.values()) {
      if (it.status === 'generating' && now - it.updatedAt > GENERATING_MS) this.setStatus(it, 'skipped', 'generation_timeout');
      else if (it.status === 'ready' && now - it.updatedAt > READY_MS) this.setStatus(it, 'skipped', 'delivery_unconfirmed');
    }
    this.prune();
  }

  prune() {
    const now = this.now();
    for (const [id, it] of this.items) if (now - (it.updatedAt || it.createdAt || 0) > RETAIN_MS && it.status !== 'pending') this.items.delete(id);
    if (this.items.size > MAX_ITEMS) {
      const old = [...this.items.values()].sort((a, b) => a.updatedAt - b.updatedAt).slice(0, this.items.size - MAX_ITEMS);
      for (const it of old) this.items.delete(it.id);
    }
  }

  /**
   * Server-side eligibility (no AI). deps: { filterStatus(key) -> 'ok'|'spam'|..., sessionStartOf(site, key) -> ms|null }.
   * Returns '' when eligible, else the reason.
   */
  blockedReason(it, deps = {}) {
    const now = this.now();
    if (!effective(this.settings, it.assistant, it.channel).enabled) return 'disabled';
    if (now - it.dueAt > LATE_MS) return 'expired';
    if (inQuietHours(this.settings.quiet, now)) return 'quiet_hours';
    const state = deps.stateOf ? deps.stateOf(it.key) : '';
    if (state && !FOLLOWUP_STATES.includes(state)) return STATE_REASONS[state] || state;
    const fs = deps.filterStatus ? deps.filterStatus(it.filterKey || it.key) : 'ok';
    if (fs && fs !== 'ok') return 'spam_filter';
    if (it.channel === 'sms' && it.conversationKey && deps.sessionStartOf) {
      const start = deps.sessionStartOf(it.site, it.conversationKey);
      if (!start || (it.sessionStart && start !== it.sessionStart)) return 'session_reset';
    }
    if (this.byKey(it.key).some((x) => x.status === 'sent' && x.id !== it.id && (it.channel === 'chat' || x.sessionStart === it.sessionStart))) return 'already_followed_up';
    return '';
  }

  /** Due items for one token site (and caller website, when given), after the server-side checks. Ineligible ones are closed. */
  due(site, deps = {}, limit = 20, siteUuid = '') {
    this.sweep();
    const now = this.now();
    const out = [];
    for (const it of [...this.items.values()].sort((a, b) => a.dueAt - b.dueAt)) {
      if (it.site !== site || it.status !== 'pending' || it.dueAt > now || (siteUuid && it.siteUuid && it.siteUuid !== siteUuid)) continue;
      const reason = this.blockedReason(it, deps);
      if (reason) { this.setStatus(it, 'skipped', reason); continue; }
      out.push({ id: it.id, channel: it.channel, siteUuid: it.siteUuid || '', sessionId: it.sessionId, conversationKey: it.conversationKey, assistant: it.assistant, minutes: it.minutes });
      if (out.length >= limit) break;
    }
    return out;
  }

  /** Checks before the AI call and claims the item (pending -> generating). Returns { it } or { skip }. */
  claim(id, site, history, deps = {}) {
    const it = this.items.get(id);
    if (!it || it.site !== site) return { error: 'not_found' };
    if (it.status !== 'pending') return { skip: it.status === 'cancelled' ? it.reason || 'cancelled' : 'already_claimed' };
    const reason = this.blockedReason(it, deps)
      || (!history.length ? 'no_history' : '')
      || (history.at(-1).role !== 'assistant' ? 'customer_replied' : '')
      || (DECLINED.test([...history].reverse().find((m) => m.role === 'user')?.content || '') ? 'concluded' : '');
    if (reason) { this.setStatus(it, reason === 'customer_replied' ? 'cancelled' : 'skipped', reason); return { skip: reason }; }
    this.setStatus(it, 'generating');
    return { it };
  }

  /** The AI step finished: text ready for delivery, or closed with a reason. */
  generated(it, { text, reason, provider, model, usage, history }) {
    this.stats.aiCalls += 1;
    if (usage) {
      this.stats.inputTokens += Number(usage.input_tokens ?? usage.prompt_tokens ?? 0) || 0;
      this.stats.outputTokens += Number(usage.output_tokens ?? usage.completion_tokens ?? 0) || 0;
    }
    Object.assign(it, { provider: provider || '', model: model || '', usage: usage || null });
    if (it.status !== 'generating') return null;   // cancelled meanwhile (customer replied): never delivered
    if (!text) { this.setStatus(it, 'skipped', reason || 'ai_declined'); return null; }
    it.text = text; it.history = history;
    this.setStatus(it, 'ready');
    return it;
  }

  /** The caller's delivery report. 'sent' is recorded even if the customer replied in between: it was really sent. */
  result(id, site, status, reason = '') {
    const it = this.items.get(id);
    if (!it || it.site !== site) return { error: 'not_found' };
    const why = String(reason || '').replace(/[^a-z0-9_]/gi, '').slice(0, 40);
    if (status === 'sent') {
      if (!['ready', 'cancelled'].includes(it.status) || !it.text) return { error: 'not_ready' };
      it.sentAt = this.now(); this.stats.sent += 1; this.perAssistant(it.assistant, 'sent');
      this.setStatus(it, 'sent');
      return { it };
    }
    if (['pending', 'generating', 'ready'].includes(it.status)) this.setStatus(it, 'skipped', why || 'caller_skipped');
    return { it };
  }

  /** Admin: cancel a pending (or generated, undelivered) item. */
  cancel(id) {
    const it = this.items.get(id);
    if (!it || !['pending', 'generating', 'ready'].includes(it.status)) return false;
    this.setStatus(it, 'cancelled', 'admin');
    return true;
  }

  updateSettings(input) { this.settings = cleanSettings({ ...this.settings, ...input }); this.persist(); return this.settings; }
  resetStats() { this.stats = emptyStats(this.now()); this.persist(); }

  /** Admin view: settings, pending first, then the latest finished ones, and the statistics. Never the history. */
  view() {
    this.sweep();
    const row = ({ history, usage, ...it }) => ({ ...it, tokens: usage ? (Number(usage.input_tokens ?? usage.prompt_tokens ?? 0) || 0) + (Number(usage.output_tokens ?? usage.completion_tokens ?? 0) || 0) : 0 });
    const all = [...this.items.values()];
    const open = all.filter((it) => ['pending', 'generating', 'ready'].includes(it.status)).sort((a, b) => a.dueAt - b.dueAt).map(row);
    const done = all.filter((it) => !['pending', 'generating', 'ready'].includes(it.status)).sort((a, b) => b.updatedAt - a.updatedAt).slice(0, 200).map(row);
    const s = this.stats;
    return { settings: this.settings, open, done, stats: { ...s, responseRate: s.sent ? Math.round((s.responded / s.sent) * 100) : null }, quietNow: inQuietHours(this.settings.quiet, this.now()) };
  }

  /** Saves soon (debounced). Not named schedule(): a second method of that name once replaced the one above. */
  persist() {
    if (!this.file || this.timer) return;
    this.timer = setTimeout(() => { this.timer = null; this.flush(); }, 500);
    this.timer.unref?.();
  }

  flush() {
    if (!this.file) return;
    try {
      mkdirSync(join(this.file, '..'), { recursive: true });
      const tmp = `${this.file}.${process.pid}.tmp`;
      writeFileSync(tmp, JSON.stringify({ settings: this.settings, items: [...this.items.values()], stats: this.stats }) + '\n', { mode: 0o600 });
      renameSync(tmp, this.file);
    } catch (error) { console.error('could not save followups.json', error.code || error.message); }
  }
}
