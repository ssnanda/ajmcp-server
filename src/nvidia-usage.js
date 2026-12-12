// What this server sent to NVIDIA: calls, failures, rate-limit refusals and tokens per UTC day (30 days, kept in
// DATA_DIR/nvidia-usage.json), plus whatever limit headers NVIDIA returned. NVIDIA has no usage API for these endpoints,
// so calls made with the same key elsewhere are not included.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const KEEP_DAYS = 30;
const MINUTE = 60_000;
const LIMIT_HEADER = /^(retry-after|(x-)?ratelimit[a-z-]*|x-[a-z-]*(quota|credit)[a-z-]*)$/i;
const empty = () => ({ requests: 0, errors: 0, limited: 0, input: 0, output: 0 });
const count = (value) => (Number.isFinite(Number(value)) && Number(value) > 0 ? Math.round(Number(value)) : 0);

export class NvidiaUsage {
  constructor(now = () => Date.now()) { this.now = now; this.days = {}; this.recent = []; this.limits = null; this.lastLimited = null; this.file = ''; this.timer = null; }

  /** Loads the saved days; '' = memory only. */
  open(dataDir) {
    this.file = dataDir ? join(dataDir, 'nvidia-usage.json') : '';
    this.days = {}; this.recent = []; this.limits = null; this.lastLimited = null;
    if (!this.file) return;
    try {
      for (const [day, row] of Object.entries(JSON.parse(readFileSync(this.file, 'utf8')).days || {})) {
        if (/^\d{4}-\d\d-\d\d$/.test(day)) this.days[day] = Object.fromEntries(Object.keys(empty()).map((k) => [k, count(row?.[k])]));
      }
    } catch { /* nothing saved yet */ }
  }

  today() {
    const day = new Date(this.now()).toISOString().slice(0, 10);
    if (!this.days[day]) {
      this.days[day] = empty();
      for (const old of Object.keys(this.days).sort().slice(0, -KEEP_DAYS)) delete this.days[old];
    }
    return this.days[day];
  }

  /** fetch that counts each call and reads NVIDIA's limit headers. */
  wrap(fetchFn) {
    return async (url, options) => {
      const row = this.today();
      row.requests += 1;
      this.recent = [...this.recent.filter((t) => this.now() - t < MINUTE), this.now()];
      this.save();
      let response;
      try { response = await fetchFn(url, options); } catch (error) { row.errors += 1; throw error; }
      if (!response.ok) row.errors += 1;
      if (response.status === 429) { row.limited += 1; this.lastLimited = new Date(this.now()).toISOString(); }
      const found = {};
      for (const [name, value] of response.headers?.entries?.() || []) if (LIMIT_HEADER.test(name)) found[name.toLowerCase()] = String(value).slice(0, 80);
      if (Object.keys(found).length) this.limits = { at: new Date(this.now()).toISOString(), headers: found };
      return response;
    };
  }

  tokens(usage) {
    const row = this.today();
    row.input += count(usage?.prompt_tokens);
    row.output += count(usage?.completion_tokens);
    this.save();
  }

  view() {
    const from = new Date(this.now() - 6 * 24 * 60 * MINUTE).toISOString().slice(0, 10);
    const week = empty();
    for (const [day, row] of Object.entries(this.days)) if (day >= from) for (const k of Object.keys(week)) week[k] += row[k];
    return { lastMinute: this.recent.filter((t) => this.now() - t < MINUTE).length, today: { ...this.today() }, week, limits: this.limits, lastLimited: this.lastLimited };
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
      writeFileSync(tmp, JSON.stringify({ days: this.days }) + '\n', { mode: 0o600 });
      renameSync(tmp, this.file);
    } catch { /* counters only */ }
  }
}

export const nvidiaUsage = new NvidiaUsage();
