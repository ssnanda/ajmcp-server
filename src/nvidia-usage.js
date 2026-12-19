// What this server sent to NVIDIA: calls, failures, rate-limit refusals and tokens per UTC day (30 days, kept in
// DATA_DIR/nvidia-usage.json), plus whatever limit headers NVIDIA returned. NVIDIA has no usage API for these endpoints,
// so calls made with the same key elsewhere are not included. NVIDIA's limits are per model, so calls are also counted per model.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const KEEP_DAYS = 30;
const MINUTE = 60_000;
const LIMIT_HEADER = /^(retry-after|(x-)?ratelimit[a-z-]*|x-[a-z-]*(quota|credit)[a-z-]*)$/i;
const empty = () => ({ requests: 0, errors: 0, limited: 0, input: 0, output: 0 });
const count = (value) => (Number.isFinite(Number(value)) && Number(value) > 0 ? Math.round(Number(value)) : 0);

export class NvidiaUsage {
  constructor(now = () => Date.now()) { this.now = now; this.days = {}; this.models = {}; this.recent = []; this.limits = null; this.lastLimited = null; this.file = ''; this.timer = null; }

  /** Loads the saved days; '' = memory only. */
  open(dataDir) {
    this.file = dataDir ? join(dataDir, 'nvidia-usage.json') : '';
    this.days = {}; this.models = {}; this.recent = []; this.limits = null; this.lastLimited = null;
    if (!this.file) return;
    try {
      const saved = JSON.parse(readFileSync(this.file, 'utf8'));
      const row = (value) => Object.fromEntries(Object.keys(empty()).map((k) => [k, count(value?.[k])]));
      for (const [day, value] of Object.entries(saved.days || {})) {
        if (!/^\d{4}-\d\d-\d\d$/.test(day)) continue;
        this.days[day] = row(value);
        this.models[day] = Object.fromEntries(Object.entries(saved.models?.[day] || {}).map(([id, v]) => [id, row(v)]));
      }
    } catch { /* nothing saved yet */ }
  }

  today() {
    const day = new Date(this.now()).toISOString().slice(0, 10);
    if (!this.days[day]) {
      this.days[day] = empty();
      for (const old of Object.keys(this.days).sort().slice(0, -KEEP_DAYS)) { delete this.days[old]; delete this.models[old]; }
    }
    return this.days[day];
  }

  /** Today's rows to count in: all models together and this one. */
  rows(model) {
    const all = this.today();
    const day = Object.keys(this.days).sort().at(-1);
    const models = (this.models[day] ??= {});
    return model ? [all, (models[model] ??= empty())] : [all];
  }

  /** fetch that counts each call and reads NVIDIA's limit headers. */
  wrap(fetchFn, model = '') {
    return async (url, options) => {
      const rows = this.rows(model);
      const add = (key) => { for (const row of rows) row[key] += 1; };
      add('requests');
      this.recent = [...this.recent.filter((r) => this.now() - r.at < MINUTE), { at: this.now(), model }];
      this.save();
      let response;
      try { response = await fetchFn(url, options); } catch (error) { add('errors'); throw error; }
      if (!response.ok) add('errors');
      if (response.status === 429) { add('limited'); this.lastLimited = new Date(this.now()).toISOString(); }
      const found = {};
      for (const [name, value] of response.headers?.entries?.() || []) if (LIMIT_HEADER.test(name)) found[name.toLowerCase()] = String(value).slice(0, 80);
      if (Object.keys(found).length) this.limits = { at: new Date(this.now()).toISOString(), headers: found };
      return response;
    };
  }

  tokens(usage, model = '') {
    for (const row of this.rows(model)) {
      row.input += count(usage?.prompt_tokens);
      row.output += count(usage?.completion_tokens);
    }
    this.save();
  }

  view() {
    const from = new Date(this.now() - 6 * 24 * 60 * MINUTE).toISOString().slice(0, 10);
    const week = empty();
    for (const [day, row] of Object.entries(this.days)) if (day >= from) for (const k of Object.keys(week)) week[k] += row[k];
    const recent = this.recent.filter((r) => this.now() - r.at < MINUTE);
    const byModel = {};
    for (const [day, rows] of Object.entries(this.models)) if (day >= from) for (const [id, row] of Object.entries(rows)) {
      const sum = (byModel[id] ??= empty());
      for (const k of Object.keys(sum)) sum[k] += row[k];
    }
    const models = Object.entries(byModel).map(([id, row]) => ({ id, lastMinute: recent.filter((r) => r.model === id).length, ...row })).sort((a, b) => b.requests - a.requests);
    return { models, lastMinute: recent.length, today: { ...this.today() }, week, limits: this.limits, lastLimited: this.lastLimited };
  }

  save() {
    if (!this.file || this.timer) return;
    this.timer = setTimeout(() => { this.timer = null; this.flush(); }, 2000);
    this.timer.unref?.();
  }

  flush() {
    if (!this.file) return;
    try {
      mkdirSync(join(this.file, '..'), { recursive: true });
      const tmp = `${this.file}.${process.pid}.tmp`;
      writeFileSync(tmp, JSON.stringify({ days: this.days, models: this.models }) + '\n', { mode: 0o600 });
      renameSync(tmp, this.file);
    } catch { /* counters only */ }
  }
}

export const nvidiaUsage = new NvidiaUsage();
