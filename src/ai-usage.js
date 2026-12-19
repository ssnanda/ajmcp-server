// What is left of the subscriptions, as each tool reports it, for the admin screen. All are reduced to
// { groups: [{ name, pool, limits: [{ window, left, resetAt }] }] }: `left` is a percentage, `window` 'weekly', '5h' or a name.
//   antigravity  `agy -p /usage`: no cost. Gemini and "Claude and GPT" models have separate allowances (`pool`).
//   codex        `codex app-server`, account/rateLimits/read: no cost.
//   claude       a setup-token login may not ask for its limits (/usage stays empty), but every answer carries them, so one
//                tiny Haiku question is sent; at most every 30 minutes, and only while the admin is open.
// Copilot, Muse, Freebuff, Ollama and the API keys report nothing that says what is left.
import { spawn } from 'node:child_process';
import { cliEnv, cliLoggedIn } from './cli.js';
import { poolOf } from './fallback.js';

const MINUTE = 60_000;
const RETRY_MS = MINUTE;
const READ_MS = 25_000; // below the 30 s of an OpenShift route

const json = (text) => { try { return JSON.parse(text); } catch { return null; } };
const lines = (text) => String(text).split(/\r?\n/).map(json).filter(Boolean);
const fraction = (v) => typeof v === 'number' && v >= 0;
const percent = (part) => Math.max(0, Math.min(100, Math.floor(part * 100 + 1e-6)));
const report = (groups) => { const out = groups.filter((g) => g.name && g.limits.length); return out.length ? { groups: out } : null; };

export function parseAgyUsage(text) {
  const groups = json(String(text))?.command?.data?.groups;
  if (!Array.isArray(groups)) return null;
  return report(groups.map((g) => ({
    name: String(g?.name || '').slice(0, 60),
    pool: poolOf('antigravity-cli', String(g?.name || '')),
    limits: (Array.isArray(g?.buckets) ? g.buckets : [])
      .filter((b) => b && fraction(b.remaining_fraction) && b.remaining_fraction <= 1) // absent = unknown, not 0
      .map((b) => {
        const reset = Date.parse(b.reset_time || '');
        return { window: String(b.window || b.name || '').slice(0, 40), left: percent(b.remaining_fraction), resetAt: reset > 0 ? reset : null };
      })
  })));
}

const span = (minutes) => (minutes === 300 ? '5h' : minutes === 10080 ? 'weekly' : minutes >= 1440 ? `${Math.round(minutes / 1440)} days` : `${Math.round(minutes / 60)} hours`);
export function parseCodexUsage(text) {
  const result = lines(text).find((m) => m.id === 2)?.result;
  if (!result) return null;
  const all = Object.values(result.rateLimitsByLimitId || {}).filter(Boolean);
  return report((all.length ? all : [result.rateLimits || {}]).map((r) => ({
    name: String(r.limitName || 'ChatGPT plan').slice(0, 60), pool: '',
    limits: [r.primary, r.secondary].filter((w) => w && fraction(w.usedPercent) && w.windowDurationMins > 0)
      .map((w) => ({ window: span(w.windowDurationMins), left: percent(1 - w.usedPercent / 100), resetAt: w.resetsAt > 0 ? w.resetsAt * 1000 : null }))
  })));
}

const CLAUDE_WINDOW = { five_hour: '5h', seven_day: 'weekly' };
export function parseClaudeUsage(text) {
  const info = lines(text).filter((m) => m.type === 'rate_limit_event').at(-1)?.rate_limit_info;
  if (!info) return null;
  const windows = Object.keys(info.unifiedWindows || {}).length ? info.unifiedWindows : { [info.rateLimitType]: info };
  return report([{ name: 'Claude plan', pool: '', limits: Object.entries(windows).filter(([, w]) => w && fraction(w.utilization))
    .map(([key, w]) => ({ window: CLAUDE_WINDOW[key] || key.replace(/_/g, ' ').slice(0, 40), left: percent(1 - w.utilization), resetAt: w.resetsAt > 0 ? w.resetsAt * 1000 : null })) }]);
}

/** stdout of one run ('' when it cannot start). `onLine(line, write)` can answer it and return true to end it early. */
function run(config, binary, args, { input, onLine } = {}) {
  return new Promise((resolve) => {
    let out = ''; let rest = '';
    const child = spawn(binary, args, { shell: false, cwd: config.agentWorkspace || undefined, env: cliEnv(config, binary), stdio: ['pipe', 'pipe', 'ignore'] });
    const done = () => { clearTimeout(timer); resolve(out); };
    const timer = setTimeout(() => child.kill('SIGKILL'), READ_MS);
    child.stdin.on('error', () => { /* it ended early */ });
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      out += chunk;
      if (out.length > 1_000_000) { child.kill('SIGKILL'); return; }
      if (!onLine) return;
      const parts = (rest + chunk).split('\n'); rest = parts.pop();
      for (const line of parts) if (onLine(line, (message) => child.stdin.write(JSON.stringify(message) + '\n'))) child.kill('SIGKILL');
    });
    child.once('error', done);
    child.once('close', done);
    if (onLine) child.stdin.write(input); else child.stdin.end(input || '');
  });
}

const READERS = {
  antigravity: { binary: 'agy', keep: 5 * MINUTE, read: async (config, call) => parseAgyUsage(await call(config, 'agy', ['--output-format', 'json', '-p', '/usage'])) },
  codex: { binary: 'codex', keep: 5 * MINUTE, read: async (config, call) => parseCodexUsage(await call(config, 'codex', ['app-server'], {
    input: JSON.stringify({ id: 1, method: 'initialize', params: { clientInfo: { name: 'ajmcp', version: '1' } } }) + '\n',
    onLine: (line, write) => {
      const id = json(line)?.id;
      if (id === 1) { write({ method: 'initialized' }); write({ id: 2, method: 'account/rateLimits/read' }); }
      return id === 2;
    }
  })) },
  claude: { binary: 'claude', keep: 30 * MINUTE, read: async (config, call) => parseClaudeUsage(await call(config, 'claude',
    ['-p', '--model', 'haiku', '--output-format', 'stream-json', '--verbose', '--tools', '', '--no-session-persistence', '--system-prompt', 'Reply with OK only.'], { input: 'OK' })) }
};
export const USAGE_PROVIDERS = Object.freeze(Object.keys(READERS));

const cache = new Map(); // name -> { at, ok, value }
const running = new Map();

/** What is left for 'claude', 'codex' or 'antigravity'; null when unknown. A failed read keeps the last good numbers (with their own time). */
export function aiUsage(config, name, { force = false, call = run, now = Date.now } = {}) {
  const reader = READERS[name];
  if (!reader || !cliLoggedIn(config, reader.binary)) return Promise.resolve(null);
  if (running.has(name)) return running.get(name);
  const hit = cache.get(name);
  if (!force && hit && now() - hit.at < (hit.ok ? reader.keep : RETRY_MS)) return Promise.resolve(hit.value);
  const job = reader.read(config, call).catch(() => null).then((parsed) => {
    const value = parsed ? { at: now(), ...parsed } : hit?.value || null;
    cache.set(name, { at: now(), ok: Boolean(parsed), value });
    return value;
  }).finally(() => running.delete(name));
  running.set(name, job);
  return job;
}
