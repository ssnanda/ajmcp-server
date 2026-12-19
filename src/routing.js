// Routing for text-message conversations. A conversation starts on the assistant whose token the caller used (the
// front desk). That assistant may pass the customer to another assistant it is allowed to transfer to; the server
// validates every transfer, remembers who is active, and answers the same message as the new assistant so the
// customer never repeats themselves and only one assistant ever replies.
import { readFileSync, writeFileSync, renameSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { runChat } from './chat.js';

export const MAX_HOPS = 4;                       // transfers per conversation before further ones are ignored
// A conversation quiet this long starts a NEW SESSION: back at the front desk, and none of its earlier messages are used
// as context. Old transcripts must never leak into a new session (e.g. a tour discussed yesterday).
export const IDLE_RESET_MS = 2 * 60 * 60 * 1000;
const MAX_CONVERSATIONS = 5000;
export const KEY_RE = /^[A-Za-z0-9:|+._-]{4,80}$/;
const RESET_RE = /^\s*(menu|main menu|start over|restart)\s*[.!]*\s*$/i;

/**
 * Durable per-conversation state in DATA_DIR/conversations.json (atomic writes, bounded size, 2 h idle expiry).
 * A record is one SESSION: { active, hops, transfers, sessionStart (ms), fresh (drop unstamped history once) }.
 */
export class ConversationStore {
  constructor(dataDir, now = () => Date.now()) {
    this.file = dataDir ? join(dataDir, 'conversations.json') : '';
    this.now = now;
    this.map = new Map();
    this.assigned = new Map();   // conversations our team started: { assistant, about, until }
    this.timer = null;
  }

  /**
   * Our team wrote first (e.g. the automatic text to a new lead): the customer's answer belongs to that business, not to
   * the front desk. Holds for `days`, across the 2 h session reset. Returns false for a bad assistant id.
   */
  assign(entryId, key, { assistant, about = '', days = 14 }) {
    if (!assistant) return false;
    this.assigned.set(ConversationStore.id(entryId, key), { assistant, about: String(about).replace(/\s+/g, ' ').trim().slice(0, 300), until: this.now() + days * 24 * 3600_000 });
    this.map.delete(ConversationStore.id(entryId, key));   // the next message starts with the right business
    this.schedule();
    return true;
  }

  assignedTo(entryId, key) {
    const id = ConversationStore.id(entryId, key);
    const a = this.assigned.get(id);
    if (a && this.now() > a.until) { this.assigned.delete(id); return null; }
    return a || null;
  }

  load() {
    if (!this.file) return;
    try {
      const data = JSON.parse(readFileSync(this.file, 'utf8'));
      for (const [k, v] of Object.entries(data.conversations || {})) this.map.set(k, v);
      for (const [k, v] of Object.entries(data.assigned || {})) this.assigned.set(k, v);
    } catch (error) { if (error.code !== 'ENOENT') console.error('conversations.json unreadable, starting empty'); }
  }

  static id(entryId, key) { return `${entryId}|${key}`; }

  get(entryId, key) {
    const record = this.map.get(ConversationStore.id(entryId, key));
    if (!record) return null;
    if (this.now() - record.updatedAt > IDLE_RESET_MS) { this.map.delete(ConversationStore.id(entryId, key)); return null; }
    return record;
  }

  /** All live sessions (admin): [{ entryId, key, active, sessionStart, updatedAt }]. */
  list() {
    const out = [];
    for (const [id, r] of this.map) {
      if (this.now() - r.updatedAt > IDLE_RESET_MS) continue;
      const cut = id.indexOf('|');
      out.push({ entryId: id.slice(0, cut), key: id.slice(cut + 1), active: r.active, sessionStart: r.sessionStart || null, updatedAt: r.updatedAt });
    }
    return out;
  }

  /** End a session: the next message starts fresh at the front desk with no earlier context. Transcripts are kept. */
  end(entryId, key) {
    this.map.set(ConversationStore.id(entryId, key), { active: entryId, hops: 0, transfers: [], sessionStart: this.now(), fresh: true, updatedAt: this.now() });
    this.schedule();
  }

  /** Delete a session outright (its routing and context). Returns true when one existed. */
  remove(entryId, key) {
    const had = this.map.delete(ConversationStore.id(entryId, key));
    this.schedule();
    return had;
  }

  set(entryId, key, record) {
    this.map.set(ConversationStore.id(entryId, key), { ...record, updatedAt: this.now() });
    if (this.map.size > MAX_CONVERSATIONS) {
      const oldest = [...this.map.entries()].sort((a, b) => a[1].updatedAt - b[1].updatedAt).slice(0, this.map.size - MAX_CONVERSATIONS);
      for (const [k] of oldest) this.map.delete(k);
    }
    this.schedule();
  }

  schedule() {
    if (!this.file || this.timer) return;
    this.timer = setTimeout(() => { this.timer = null; this.flush(); }, 500);
    this.timer.unref?.();
  }

  flush() {
    if (!this.file) return;
    try {
      mkdirSync(join(this.file, '..'), { recursive: true });
      const tmp = `${this.file}.${process.pid}.tmp`;
      writeFileSync(tmp, JSON.stringify({ conversations: Object.fromEntries(this.map), assigned: Object.fromEntries(this.assigned) }) + '\n', { mode: 0o600 });
      renameSync(tmp, this.file);
    } catch (error) { console.error('could not save conversations.json', error.code || error.message); }
  }
}

const usable = (config, id) => config.sites.find((s) => s.id === id && !s.disabled && !s.internal) || null; // internal: never a customer's assistant

const routingFor = (config, site, arrivedFrom) => ({
  targets: (site.transferTargets || []).map((id) => usable(config, id)).filter(Boolean).map((s) => ({ id: s.id, label: s.routeLabel || '' })),
  arrivedFrom: arrivedFrom || null
});

/**
 * Answers one text message for a routed conversation. Returns the usual chat result plus `assistant` (who answered)
 * and, when the customer was moved on this message, `routed: { from, to, reason }`.
 */
export async function routeChat({ entry, convs, key, messages, context, config, fetchFn, limiter, log = () => {} }) {
  const lastUser = [...messages].reverse().find((m) => m.role === 'user')?.content || '';
  const now = convs.now();
  const previous = convs.get(entry.id, key);   // null after 2 h quiet or a Delete: a new session
  const assigned = convs.assignedTo(entry.id, key);
  const home = assigned && usable(config, assigned.assistant) ? assigned.assistant : entry.id;
  let state = previous ? { ...previous, transfers: [...(previous.transfers || [])] } : { active: home, hops: 0, transfers: [], sessionStart: now, fresh: true };
  if (RESET_RE.test(lastUser)) { state = { active: entry.id, hops: 0, transfers: [], sessionStart: now, fresh: true }; log('reset_to_front_desk'); }

  // Only this session's messages are context. History items stamped with `at` (ISO, sent by AJOps) count when they are
  // newer than the session start (a brand-new session: newer than the idle window); unstamped items are dropped for a
  // fresh session (new, ended, or reset) and kept otherwise. The current message is always kept.
  const history = messages.slice(0, -1);
  const cutoff = previous && !state.fresh ? (state.sessionStart || 0) : (previous ? state.sessionStart : now - IDLE_RESET_MS);
  const kept = history.filter((m) => {
    const at = m && m.at ? Date.parse(m.at) : NaN;
    return Number.isFinite(at) ? at >= cutoff : !state.fresh;
  });
  if (kept.length !== history.length) log(`history_cut:${history.length - kept.length}`);
  messages = [...kept, messages[messages.length - 1]];
  state.fresh = false;

  let active = usable(config, state.active);
  if (!active) { active = entry; state.active = entry.id; log('active_unavailable_reset'); }

  const ask = (site, arrivedFrom) => runChat({ site, messages, context: { ...context, routing: routingFor(config, site, arrivedFrom), ...(assigned && site.id === assigned.assistant ? { outbound: { about: assigned.about } } : {}) }, config, fetchFn, limiter });
  let result = await ask(active, null);
  const modelFailures = [...(result.modelFailures || [])];
  let routed;

  if (result.transfer) {
    const { target, reason } = result.transfer;
    const dest = usable(config, target);
    const allowed = (active.transferTargets || []).includes(target) && target !== active.id;
    if (!dest || !allowed) log(`transfer_refused:${target}`);
    else if (state.hops >= MAX_HOPS) log('transfer_refused:hop_limit');
    else {
      const from = active.id;
      state.hops += 1;
      state.transfers = [...state.transfers, { from, to: dest.id, reason, at: new Date(convs.now()).toISOString() }].slice(-10);
      state.active = dest.id;
      active = dest;
      routed = { from, to: dest.id, reason };
      log(`transferred:${from}->${dest.id}`);
      // The new assistant answers this same message. A second transfer in the same turn is ignored.
      try {
        result = await ask(dest, { from, reason });
        modelFailures.push(...(result.modelFailures || []));
      }
      catch (error) {
        if (modelFailures.length) error.modelFailures = [...modelFailures, ...(error.modelFailures || [])];
        state.active = from; active = usable(config, from) || entry; routed = undefined; convs.set(entry.id, key, state); throw error;
      }
    }
  }
  convs.set(entry.id, key, state);
  const { transfer, ...answer } = result;
  return { ...answer, ...(modelFailures.length ? { modelFailures } : {}), assistant: active.id, sessionStart: state.sessionStart || null, ...(routed ? { routed } : {}) };
}
