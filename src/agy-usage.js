// What is left of the Google subscription, as Antigravity itself reports it (`agy -p /usage`; costs no usage).
// Gemini and "Claude and GPT" models have separate allowances, each with a weekly and a 5-hour limit.
import { execFile } from 'node:child_process';
import { cliEnv, cliLoggedIn } from './cli.js';
import { poolOf } from './fallback.js';

const KEEP_MS = 5 * 60_000;
const RETRY_MS = 60_000;

/** The JSON report as { groups: [{ name, pool, limits: [{ window, left, resetAt }] }] }, or null when it is not one. `left` is a percentage. */
export function parseAgyUsage(text) {
  let groups;
  try { groups = JSON.parse(String(text)).command.data.groups; } catch { return null; }
  if (!Array.isArray(groups)) return null;
  const out = groups.map((g) => ({
    name: String(g?.name || '').slice(0, 60),
    pool: poolOf('antigravity-cli', String(g?.name || '')),
    limits: (Array.isArray(g?.buckets) ? g.buckets : [])
      .filter((b) => b && typeof b.remaining_fraction === 'number' && b.remaining_fraction >= 0 && b.remaining_fraction <= 1) // absent = unknown, not 0
      .map((b) => {
        const reset = Date.parse(b.reset_time || '');
        return { window: String(b.window || b.name || '').slice(0, 40), left: Math.floor(b.remaining_fraction * 100), resetAt: reset > 0 ? reset : null };
      })
  })).filter((g) => g.name && g.limits.length);
  return out.length ? { groups: out } : null;
}

let cache = { at: 0, value: null, ok: false };
let running = null;

/** Cached for 5 minutes. A failed read keeps the last good numbers (with their own time). */
export function agyUsage(config, { force = false, exec = execFile, now = Date.now } = {}) {
  if (!cliLoggedIn(config, 'agy')) return Promise.resolve(null);
  if (running) return running;
  if (!force && cache.at && now() - cache.at < (cache.ok ? KEEP_MS : RETRY_MS)) return Promise.resolve(cache.value);
  running = new Promise((resolve) => {
    exec('agy', ['--output-format', 'json', '-p', '/usage'], { timeout: 30_000, maxBuffer: 1_000_000, shell: false, cwd: config.agentWorkspace || undefined, env: cliEnv(config, 'agy') }, (err, out) => {
      const parsed = err ? null : parseAgyUsage(out);
      cache = { at: now(), ok: Boolean(parsed), value: parsed ? { at: now(), ...parsed } : cache.value };
      resolve(cache.value);
    });
  }).finally(() => { running = null; });
  return running;
}
