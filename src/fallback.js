// Fallback order: when the AI an assistant runs on fails, the same question goes to the next one in the order set under
// the AI master switch. A model that just failed is skipped for a while, so the next customer does not wait for it again;
// a subscription that ran out of usage is skipped until it resets (reset-time.js), also across restarts.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { MASTER_PROVIDERS, PROVIDER_OF, choiceModel, masterOf, poolOf } from './master.js';
import { CLI_PROVIDERS, cliLoggedIn, isCliProvider } from './cli.js';

/** Callers (AJOps, the website plugins) give up after about 100 s: all attempts together must fit in this. */
export const TOTAL_MS = 95_000;
/** Limit for an attempt that has another AI behind it, unless a timeout is set for that model or provider. */
export const ATTEMPT_MS = 40_000;
const MIN_ATTEMPT_MS = 8_000;
/** Wait for a CLI slot when no other AI could answer instead. */
const ONLY_AI_WAIT_MS = 45_000;
/** Long jobs (config.longMs) keep this much for the next AI when one hangs. */
const LONG_RESERVE_MS = 60_000;

const MINUTE = 60_000;
// Out of credit or logged out does not fix itself within seconds; anything else may be a one-off.
const LONG = new Set(['cli_usage_limit', 'cli_login_expired', 'provider_out_of_credit', 'provider_auth_failed', 'provider_not_configured', 'cli_unavailable']);
const health = new Map(); // "provider|model", or "provider|*" (Antigravity's Claude/GPT allowance: "|*claude") when all of it is used up -> { provider, code, at, until }
const keyOf = (site) => `${site.provider}|${site.model || ''}`;
const wholeKey = (site) => `${site.provider}|*${poolOf(site.provider, site.model)}`;
/** The entry that keeps this AI out the longest. */
const entryOf = (site) => [health.get(keyOf(site)), health.get(wholeKey(site))].filter(Boolean).sort((a, b) => b.until - a.until)[0];

let file = ''; // '' = memory only
/** Loads the saved usage limits. Other failures are short and stay in memory. */
export function openHealth(dataDir, now = Date.now()) {
  health.clear();
  file = dataDir ? join(dataDir, 'ai-limits.json') : '';
  if (!file) return;
  try {
    for (const [key, h] of Object.entries(JSON.parse(readFileSync(file, 'utf8')))) {
      if (key.includes('|') && h && typeof h.provider === 'string' && h.until > now && h.at <= now) health.set(key, { provider: h.provider, code: 'cli_usage_limit', at: h.at, until: h.until });
    }
  } catch { /* nothing saved yet */ }
}
function save() {
  if (!file) return;
  try {
    mkdirSync(join(file, '..'), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(Object.fromEntries([...health].filter(([, h]) => h.code === 'cli_usage_limit'))) + '\n', { mode: 0o600 });
    renameSync(tmp, file);
  } catch { /* the limit is still known in memory */ }
}
const modelOf = (site, config) => site.model
  || (site.provider === 'openai' ? config.openaiModel : site.provider === 'anthropic' ? config.anthropicModel : site.provider === 'nvidia' ? config.nvidiaModel : site.provider === 'ollama' ? config.ollamaModel : '')
  || 'default';
const publicFailure = (site, error, config) => ({ provider: site.provider, model: modelOf(site, config), code: error.code });

/** `error`: { code, limit } of a failed call. */
export function noteFailure(site, { code, limit }, now = Date.now()) {
  if (code === 'busy') return; // our own concurrency cap, says nothing about the AI
  const until = limit?.until || now + (LONG.has(code) ? 10 * MINUTE : MINUTE);
  const key = limit?.until && !limit.modelOnly ? wholeKey(site) : keyOf(site);
  // A used-up AI is still tried when everything else fails; a timeout then must not shorten its wait.
  if (code !== 'cli_usage_limit' && (entryOf(site)?.until || 0) > until) return;
  health.set(key, { provider: site.provider, code, at: now, until });
  if (code === 'cli_usage_limit') save();
}
export function noteSuccess(site) {
  const limited = entryOf(site)?.code === 'cli_usage_limit';
  health.delete(keyOf(site)); health.delete(wholeKey(site));
  if (limited) save();
}
/** After a new login or key, or a passed test: try that AI again at once. No provider = all of them. */
export function clearHealth(provider = '') {
  for (const [key, h] of health) if (!provider || h.provider === provider) health.delete(key);
  save();
}
const cooling = (site, now) => (entryOf(site)?.until || 0) > now;

/** Failure per master choice ('claude', 'codex' ...) that keeps it skipped the longest, for the admin screen. `models`: NVIDIA limits each model apart, so only its chosen one counts. */
export function healthView(now = Date.now(), models = {}) {
  const out = {};
  for (const [key, h] of health) {
    const model = key.slice(h.provider.length + 1);
    const name = MASTER_PROVIDERS.find((p) => PROVIDER_OF[p] === h.provider && (p !== 'antigravity' || poolOf(h.provider, model) === 'claude'));
    if (name === 'nvidia' && model && models.nvidia && model !== models.nvidia) continue;
    if (name && h.until > now && !(out[name]?.until > h.until)) out[name] = { code: h.code, at: h.at, until: h.until };
  }
  return out;
}

/** Can this fallback be called at all (signed in, or key and model set)? */
export function isReady(provider, config, model = '') {
  if (isCliProvider(provider)) return cliLoggedIn(config, CLI_PROVIDERS[provider]);
  if (provider === 'nvidia') return Boolean(config.nvidiaApiKey && (model || config.nvidiaModel));
  if (provider === 'ollama') return Boolean(model || config.ollamaModel);
  return true;
}

/** NVIDIA limits each model by itself: the saved default and the model of the master switch stand in for each other. '' = no second one. */
export function nvidiaBackup(model, config) {
  const first = model || config.nvidiaModel;
  return [config.nvidiaModel, masterOf(config).models.nvidia].find((id) => id && id !== first) || '';
}
const USED_UP = new Set(['provider_rate_limited', 'provider_out_of_credit']);

/**
 * The AIs to try for this call, in order. `site` already has the master switch applied and is always first unless it
 * failed a moment ago; those that did go last instead of being dropped, so an answer is still attempted.
 */
export function providerChain(site, config, now = Date.now()) {
  const m = masterOf(config);
  const chain = [site];
  for (const name of m.fallback) {
    const next = { ...site, provider: PROVIDER_OF[name], model: choiceModel(name, config) };
    // Once per allowance: Antigravity Claude and Antigravity Gemini can follow each other.
    if (!chain.some((s) => s.provider === next.provider && poolOf(s.provider, s.model) === poolOf(next.provider, next.model)) && isReady(next.provider, config, next.model)) chain.push(next);
  }
  const at = chain.findIndex((s) => s.provider === 'nvidia');
  const backup = at >= 0 && nvidiaBackup(chain[at].model, config);
  // An explicit master order takes priority over NVIDIA's implicit second model.
  if (backup) chain.splice(site.masterApplied ? chain.length : at + 1, 0, { ...chain[at], model: backup, standInFor: chain[at] }); // used only when the first one hit its limit
  return [...chain.filter((s) => !cooling(s, now)), ...chain.filter((s) => cooling(s, now))];
}

/** Runs `call(site, config)` down the chain. The result (or the thrown first error) carries `fallback`: what failed before it. */
export async function withFallback(site, config, call, { now = Date.now } = {}) {
  const start = now();
  const chain = providerChain(site, config, start).filter(s => !config.visionPages ||
    ['claude-cli', 'codex-cli', 'openai', 'anthropic'].includes(s.provider));
  // Prefer an independent second read within the ready portion of the configured order.
  if (config.visionPages && config.visionPrevious) {
    const index = chain.findIndex(s => s.provider === config.visionPrevious && !cooling(s, start));
    const end = chain.filter(s => !cooling(s, start)).length;
    if (index >= 0 && index < end - 1) chain.splice(end - 1, 0, chain.splice(index, 1)[0]);
  }
  if (!chain.length) throw Object.assign(new Error('vision_not_configured'), { code: 'vision_not_configured', status: 422 });
  const expected = config.master;
  const routing = masterOf(config);
  const exhausted = new Set();
  const choice = s => MASTER_PROVIDERS.find(p => PROVIDER_OF[p] === s.provider && poolOf(s.provider, choiceModel(p, config)) === poolOf(s.provider, s.model));
  const trackLimit = (s, code) => {
    if (!s.standInFor && (code === 'cli_usage_limit' || USED_UP.has(code))) exhausted.add(choice(s));
  };
  for (const s of chain) if (cooling(s, start)) trackLimit(s, entryOf(s).code);
  const failed = [];
  const total = config.longMs || TOTAL_MS;
  let queueError;
  const main = chain.filter((s) => !s.standInFor);
  const skipped = (by) => (by !== site && !failed.some((f) => f.site === site) ? `${site.provider} (${config.visionPages ? 'vision routing' : entryOf(site)?.code || 'failed'}, skipped)` : '');
  const trail = (by) => [skipped(by), ...failed.map((f) => `${f.site.provider} (${f.error.code})`)].filter(Boolean).join(' → ');
  for (const [i, candidate] of chain.entries()) {
    if (queueError && isCliProvider(candidate.provider)) continue;
    if (candidate.standInFor && !(cooling(candidate.standInFor, now()) && USED_UP.has(entryOf(candidate.standInFor).code))) continue;
    const left = total - (now() - start);
    if (i > 0 && left < MIN_ATTEMPT_MS) break;
    const own = config.timeouts && (config.timeouts[candidate.model] || config.timeouts[candidate.provider]);
    const last = !chain.slice(i + 1).some((s) => !s.standInFor);
    // A single AI keeps its normal time limit; so does one with a limit set by hand.
    const limit = main.length === 1 || (own && i === 0) ? undefined : last ? left : Math.min(own ? own * 1000 : ATTEMPT_MS, left);
    try {
      const limits = limit ? { ...config, maxCallMs: limit } : { ...config };
      if (config.longMs) limits.maxCallMs = Math.min(last ? left : Math.max(MIN_ATTEMPT_MS, left - LONG_RESERVE_MS), own ? own * 1000 : left);
      if (isCliProvider(candidate.provider)) {
        limits.queueWaitMs = Math.max(0, Math.min(config.longMs ? 120_000 : main.length === 1 ? ONLY_AI_WAIT_MS : 15_000, left - MIN_ATTEMPT_MS));
        if (config.longMs || limit) limits.requestLeftMs = left;
      }
      const reply = await call(candidate, limits);
      noteSuccess(candidate);
      // Persist only after a replacement answers. Never rotate on a timeout or a per-assistant call.
      if (!config.visionPages && site.masterApplied && exhausted.has(routing.provider) && !candidate.standInFor && config.promoteMaster) {
        const winner = choice(candidate);
        if (winner !== routing.provider && routing.fallback.includes(winner)) {
          const rest = [...new Set([routing.provider, ...routing.fallback])].filter(p => p !== winner);
          const order = [winner, ...rest.filter(p => !exhausted.has(p)), ...rest.filter(p => exhausted.has(p))];
          try { config.promoteMaster(expected, winner, order); }
          catch (error) { console.error('Master promotion failed', error.code || error.message); }
        }
      }
      return trail(candidate) ? { ...reply, fallback: trail(candidate), modelFailures: failed.map((item) => publicFailure(item.site, item.error, config)) } : reply;
    } catch (error) {
      if (!error || typeof error.code !== 'string' || error.name === 'InputError') throw error;
      if (error.code === 'cli_queue_full' || error.code === 'cli_queue_timeout') {
        queueError = error;
        failed.push({ site: candidate, error });
        continue;
      }
      trackLimit(candidate, error.code);
      // Image rejection is not evidence that regular text requests should be skipped.
      if (!config.visionPages || error.code === 'cli_usage_limit' || USED_UP.has(error.code)) noteFailure(candidate, error, now());
      failed.push({ site: candidate, error });
      if (!last) console.info(JSON.stringify({ event: 'ai_fallback', site: site.id, from: candidate.provider, model: candidate.model, error: error.code, to: chain[i + 1].provider, ...(error.limit?.until ? { until: new Date(error.limit.until).toISOString() } : {}) }));
    }
  }
  const { error } = failed.find(f => f.error !== queueError) || failed[0];
  error.modelFailures = failed.map((item) => publicFailure(item.site, item.error, config));
  if (failed.length > 1) error.fallback = trail(site);
  throw error;
}
