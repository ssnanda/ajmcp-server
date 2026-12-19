// Master AI switch: one setting that routes every model call (site chat, assistants, leads, MCP, agent jobs) through
// one subscription tool, whatever each site is set to. Off = every site uses its own provider and model.
// The sites are not changed: switching back restores each site's own choice at once.
export const MASTER_PROVIDERS = Object.freeze(['claude', 'codex', 'antigravity', 'copilot', 'muse', 'nvidia', 'ollama']);
export const MASTER_LABELS = Object.freeze({ claude: 'Claude', codex: 'Codex (ChatGPT)', antigravity: 'Google Antigravity', copilot: 'GitHub Copilot', muse: 'Meta Muse', nvidia: 'NVIDIA NIM', ollama: 'Ollama' });
export const PROVIDER_OF = Object.freeze({ claude: 'claude-cli', codex: 'codex-cli', antigravity: 'antigravity-cli', copilot: 'copilot-cli', muse: 'muse-cli', nvidia: 'nvidia', ollama: 'ollama' });

/** Who answers when the chosen AI fails, in order (see fallback.js). Used until an order is saved in the admin. */
export const DEFAULT_FALLBACK_ORDER = Object.freeze(['claude', 'codex', 'antigravity']);

export const emptyMaster = () => ({ provider: '', models: { claude: '', codex: '', antigravity: '', copilot: '', muse: '', nvidia: '', ollama: '' } });

/** The master setting from config (never undefined). */
export function masterOf(config) {
  const m = config && config.master;
  const provider = m && MASTER_PROVIDERS.includes(m.provider) ? m.provider : '';
  const fallback = m && Array.isArray(m.fallback) ? [...new Set(m.fallback.filter((p) => MASTER_PROVIDERS.includes(p)))] : [];
  return { provider, models: { ...emptyMaster().models, ...(m && m.models ? m.models : {}) }, fallback };
}

/** The site as this call must see it: provider (and model) replaced by the master's when the master is on. */
export function applyMaster(site, config) {
  const m = masterOf(config);
  if (!m.provider) return site;
  // A model id of another provider never carries over: the master's own model (blank = that tool's default) is used.
  return { ...site, provider: PROVIDER_OF[m.provider], model: m.models[m.provider] || '', masterApplied: true };
}

/** Agent jobs: the tool name the job must run with ('codex' | 'claude' | 'antigravity' | 'copilot' | 'muse'). */
export function agentProviderFor(requested, config) {
  const m = masterOf(config);
  return m.provider || requested;
}

/** Call time limit in ms: the model's own entry, else its provider's, else the given default; never above config.maxCallMs (set per attempt by fallback.js). */
export function timeoutMs(config, provider, model, fallbackMs) {
  const t = (config && config.timeouts) || {};
  const sec = (model && t[model]) || t[provider];
  const ms = sec ? sec * 1000 : fallbackMs;
  return config && config.maxCallMs ? Math.min(ms, config.maxCallMs) : ms;
}

/** Provider and model a call will use (master switch applied; the provider's configured default when none is set), for the activity log. */
export function describeModel(site, config) {
  const s = applyMaster(site, config);
  const dflt = s.provider === 'openai' ? config.openaiModel : s.provider === 'nvidia' ? config.nvidiaModel : s.provider === 'ollama' ? config.ollamaModel : s.provider === 'anthropic' ? config.anthropicModel : '';
  return { provider: s.provider, model: s.model || dflt || 'default' };
}
