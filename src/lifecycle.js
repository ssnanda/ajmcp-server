// One state per conversation, shared by AJMCP, AJOps and AJCore (same names everywhere). AJMCP sets what it decides
// (spam, awaiting an action, human requested…); AJOps reports what only it sees (a person took over, closed, AI switched
// back on) with POST /v1/conversations/state. The state drives inactivity follow-ups and the admin list. It never blocks a
// reply by itself: AJOps asking for one means it is the AI's turn, so a lost update can never leave a customer unanswered.
import { readFileSync, writeFileSync, renameSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

export const STATES = ['ai_active', 'awaiting_customer', 'awaiting_action', 'human_requested', 'human_active', 'spam', 'suspended', 'resolved', 'closed'];
/** States the caller may report. spam / suspended go through the filter (/v1/filter/status), which owns them. */
export const CALLER_STATES = ['ai_active', 'human_requested', 'human_active', 'resolved', 'closed'];
/** A follow-up only makes sense while the assistant is waiting for the customer. */
export const FOLLOWUP_STATES = ['ai_active', 'awaiting_customer'];
const RETAIN_MS = 30 * 24 * 3600_000;
const MAX = 5000;

export class StateStore {
  constructor(dataDir, now = () => Date.now()) {
    this.file = dataDir ? join(dataDir, 'states.json') : '';
    this.now = now;
    this.map = new Map();
    this.timer = null;
  }

  load() {
    if (!this.file) return;
    try { for (const [k, v] of Object.entries(JSON.parse(readFileSync(this.file, 'utf8')).states || {})) if (v && STATES.includes(v.state)) this.map.set(k, v); }
    catch (error) { if (error.code !== 'ENOENT') console.error('states.json unreadable, starting empty'); }
  }

  get(key) { return (this.map.get(key) || {}).state || ''; }

  set(key, state, { by = 'ajmcp', reason = '', label = '', channel = '', assistant = '' } = {}) {
    if (!STATES.includes(state)) return false;
    const prev = this.map.get(key) || { history: [] };
    const now = this.now();
    const changed = prev.state !== state;
    const history = changed ? [...(prev.history || []), { state, by, at: now, ...(reason ? { reason: String(reason).slice(0, 160) } : {}) }].slice(-20) : prev.history || [];
    this.map.delete(key);   // re-inserted: the map stays ordered by last change, so the oldest is dropped first
    this.map.set(key, { ...prev, state, by, reason: String(reason || '').slice(0, 160), since: changed ? now : prev.since, updatedAt: now, history, label: String(label || prev.label || '').slice(0, 120), channel: channel || prev.channel || '', assistant: assistant || prev.assistant || '' });
    while (this.map.size > MAX) this.map.delete(this.map.keys().next().value);
    this.schedule();
    return true;
  }

  /** Same, for the spam inbox, whose ids have no website part ("site|chat|12" for "site|chat|<website>/12"). */
  setByFilterKey(filterKey, state, meta = {}) {
    const keys = [...this.map.keys()].filter((k) => k.replace(/\|[^|/]+\/(?=[^/]*$)/, '|') === filterKey);
    for (const k of keys) this.set(k, state, meta);
    return keys.length;
  }

  view() {
    const cutoff = this.now() - RETAIN_MS;
    for (const [k, v] of this.map) if ((v.updatedAt || 0) < cutoff) this.map.delete(k);
    const rows = [...this.map.entries()].map(([key, v]) => ({ key, ...v })).sort((a, b) => b.updatedAt - a.updatedAt);
    const counts = {};
    for (const r of rows) counts[r.state] = (counts[r.state] || 0) + 1;
    return { counts, items: rows.slice(0, 200) };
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
      writeFileSync(tmp, JSON.stringify({ states: Object.fromEntries(this.map) }) + '\n', { mode: 0o600 });
      renameSync(tmp, this.file);
    } catch (error) { console.error('could not save states.json', error.code || error.message); }
  }
}
