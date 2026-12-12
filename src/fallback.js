// Fallback order: when the AI an assistant runs on fails, the same question goes to the next one in the order set under
// the AI master switch. A model that just failed is skipped for a while, so the next customer does not wait for it again.
import { MASTER_PROVIDERS, PROVIDER_OF, masterOf } from './master.js';
import { CLI_PROVIDERS, cliLoggedIn, isCliProvider } from './cli.js';

/** Callers (AJOps, the website plugins) give up after about 100 s: all attempts together must fit in this. */
export const TOTAL_MS = 95_000;
/** Limit for an attempt that has another AI behind it, unless a timeout is set for that model or provider. */
export const ATTEMPT_MS = 40_000;
const MIN_ATTEMPT_MS = 8_000;

const MINUTE = 60_000;
// Out of credit or logged out does not fix itself within seconds; anything else may be a one-off.
const LONG = new Set(['cli_usage_limit', 'cli_login_expired', 'provider_out_of_credit', 'provider_auth_failed', 'provider_not_configured', 'cli_unavailable']);
const health = new Map(); // "provider|model" -> { provider, code, at, until }; in memory only
const keyOf = (site) => `${site.provider}|${site.model || ''}`;
const modelOf = (site, config) => site.model
  || (site.provider === 'openai' ? config.openaiModel : site.provider === 'anthropic' ? config.anthropicModel : site.provider === 'nvidia' ? config.nvidiaModel : site.provider === 'ollama' ? config.ollamaModel : '')
  || 'default';
const publicFailure = (site, error, config) => ({ provider: site.provider, model: modelOf(site, config), code: error.code });

export function noteFailure(site, code, now = Date.now()) {
  if (code === 'busy') return; // our own concurrency cap, says nothing about the AI
  health.set(keyOf(site), { provider: site.provider, code, at: now, until: now + (LONG.has(code) ? 10 * MINUTE : MINUTE) });
}
export const noteSuccess = (site) => { health.delete(keyOf(site)); };
/** After a new login or key: try everything again at once. */
export const clearHealth = () => health.clear();
const cooling = (site, now) => (health.get(keyOf(site))?.until || 0) > now;

/** Last failure per master choice ('claude', 'codex' ...) that is still being skipped, for the admin screen. */
export function healthView(now = Date.now()) {
  const out = {};
  for (const h of health.values()) {
    const name = MASTER_PROVIDERS.find((p) => PROVIDER_OF[p] === h.provider);
    if (name && h.until > now && !(out[name]?.at > h.at)) out[name] = { code: h.code, at: h.at, until: h.until };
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

/**
 * The AIs to try for this call, in order. `site` already has the master switch applied and is always first unless it
 * failed a moment ago; those that did go last instead of being dropped, so an answer is still attempted.
 */
export function providerChain(site, config, now = Date.now()) {
  const m = masterOf(config);
  const chain = [site];
  for (const name of m.fallback) {
    const next = { ...site, provider: PROVIDER_OF[name], model: m.models[name] || '' };
    if (!chain.some((s) => s.provider === next.provider) && isReady(next.provider, config, next.model)) chain.push(next);
  }
  return [...chain.filter((s) => !cooling(s, now)), ...chain.filter((s) => cooling(s, now))];
}

/** Runs `call(site, config)` down the chain. The result (or the thrown first error) carries `fallback`: what failed before it. */
export async function withFallback(site, config, call, { now = Date.now } = {}) {
  const start = now();
  const chain = providerChain(site, config, start);
  const failed = [];
  const skipped = chain[0].provider !== site.provider ? `${site.provider} (${health.get(keyOf(site))?.code || 'failed'}, skipped)` : '';
  const trail = () => [skipped, ...failed.map((f) => `${f.site.provider} (${f.error.code})`)].filter(Boolean).join(' → ');
  for (const [i, candidate] of chain.entries()) {
    const left = TOTAL_MS - (now() - start);
    if (i > 0 && left < MIN_ATTEMPT_MS) break;
    const own = config.timeouts && (config.timeouts[candidate.model] || config.timeouts[candidate.provider]);
    const last = i === chain.length - 1;
    // A single AI keeps its normal time limit; so does one with a limit set by hand.
    const limit = chain.length === 1 || (own && i === 0) ? undefined : last ? left : Math.min(own ? own * 1000 : ATTEMPT_MS, left);
    try {
      const reply = await call(candidate, limit ? { ...config, maxCallMs: limit } : config);
      noteSuccess(candidate);
      return trail() ? { ...reply, fallback: trail(), modelFailures: failed.map((item) => publicFailure(item.site, item.error, config)) } : reply;
    } catch (error) {
      if (!error || typeof error.code !== 'string' || error.name === 'InputError') throw error;
      noteFailure(candidate, error.code, now());
      failed.push({ site: candidate, error });
      if (!last) console.info(JSON.stringify({ event: 'ai_fallback', site: site.id, from: candidate.provider, error: error.code, to: chain[i + 1].provider }));
    }
  }
  const { error } = failed[0];
  error.modelFailures = failed.map((item) => publicFailure(item.site, item.error, config));
  if (failed.length > 1) error.fallback = trail();
  throw error;
}
