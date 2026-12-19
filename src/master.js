// Master AI switch: one setting that routes every model call (site chat, assistants, leads, MCP, agent jobs) through
// one subscription tool, whatever each site is set to. Off = every site uses its own provider and model.
// The sites are not changed: switching back restores each site's own choice at once.
// Google Antigravity is two choices on one sign-in, because Google counts their usage apart: 'antigravity' (Claude) and 'gemini'.
export const MASTER_PROVIDERS = Object.freeze(['claude', 'codex', 'antigravity', 'gemini', 'copilot', 'muse', 'nvidia', 'ollama']);
export const MASTER_LABELS = Object.freeze({ claude: 'Claude', codex: 'Codex (ChatGPT)', antigravity: 'Antigravity Claude', gemini: 'Antigravity Gemini', copilot: 'GitHub Copilot', muse: 'Meta Muse', nvidia: 'NVIDIA NIM', ollama: 'Ollama' });
export const PROVIDER_OF = Object.freeze({ claude: 'claude-cli', codex: 'codex-cli', antigravity: 'antigravity-cli', gemini: 'antigravity-cli', copilot: 'copilot-cli', muse: 'muse-cli', nvidia: 'nvidia', ollama: 'ollama' });

/** Who answers when the chosen AI fails, in order (see fallback.js). Used until an order is saved in the admin. */
export const DEFAULT_FALLBACK_ORDER = Object.freeze(['claude', 'codex', 'antigravity', 'gemini']);

export const emptyMaster = () => ({ provider: '', models: { claude: '', codex: '', antigravity: '', gemini: '', copilot: '', muse: '', nvidia: '', ollama: '' } });

/** Google counts Claude and GPT models apart from Gemini: one being used up does not stop the other. '' = the provider's only (or Gemini) allowance. */
export const poolOf = (provider, model = '') => (provider === 'antigravity-cli' && /^\*?(claude|gpt)/i.test(model) ? 'claude' : '');
/** Does this model belong to this choice? Only the two Antigravity choices are limited. */
export const fitsChoice = (name, model) => !model || PROVIDER_OF[name] !== 'antigravity-cli' || (poolOf('antigravity-cli', model) === 'claude') === (name === 'antigravity');

// The model of an AI that has none chosen. The lists of the signed-in tools (learnModels) replace these, so a newer
// version is picked up by itself. Copilot and Muse choose their own.
const DEFAULT_MODELS = { claude: 'sonnet', codex: '', antigravity: 'claude-opus-5-5-medium', gemini: 'gemini-4-neon-medium' };
const listed = new Map();
/** The model list a tool reported, its recommended one first. */
export function learnModels(provider, ids) { if (ids.length) listed.set(provider, ids); }
/** Built-in default model of a master choice ('' = the tool chooses). */
export function defaultModel(name, config = {}) {
  if (name === 'nvidia') return config.nvidiaModel || '';
  if (name === 'ollama') return config.ollamaModel || '';
  const ids = listed.get(PROVIDER_OF[name]) || [];
  if (name === 'codex') return ids[0] || '';
  if (PROVIDER_OF[name] === 'antigravity-cli') return ids.find((id) => fitsChoice(name, id)) || DEFAULT_MODELS[name];
  return DEFAULT_MODELS[name] || '';
}
/** The model a master choice runs on: the saved one, else its default. */
export const choiceModel = (name, config) => masterOf(config).models[name] || defaultModel(name, config);
/** An assistant with no model of its own gets its AI's. API providers fill in theirs at the call. */
function withModel(site, config) {
  const name = !site.model && String(site.provider).endsWith('-cli') && MASTER_PROVIDERS.find((p) => PROVIDER_OF[p] === site.provider);
  const model = name && choiceModel(name, config);
  return model ? { ...site, model } : site;
}

/** The master setting from config (never undefined). */
export function masterOf(config) {
  const m = config && config.master;
  const provider = m && MASTER_PROVIDERS.includes(m.provider) ? m.provider : '';
  const fallback = m && Array.isArray(m.fallback) ? [...new Set(m.fallback.filter((p) => MASTER_PROVIDERS.includes(p)))] : [];
  const models = { ...emptyMaster().models, ...(m && m.models ? m.models : {}) };
  for (const name of MASTER_PROVIDERS) if (!fitsChoice(name, models[name])) models[name] = '';
  return { provider, models, fallback };
}

/** The site as this call must see it: provider (and model) replaced by the master's when the master is on. */
export function applyMaster(site, config) {
  const m = masterOf(config);
  if (!m.provider) return withModel(site, config);
  // A model id of another provider never carries over: the master's own model (or that AI's default) is used.
  return { ...site, provider: PROVIDER_OF[m.provider], model: choiceModel(m.provider, config), masterApplied: true };
}

/** Agent jobs: the tool name the job must run with ('codex' | 'claude' | 'antigravity' | 'copilot' | 'muse'). */
export function agentProviderFor(requested, config) {
  const m = masterOf(config);
  return m.provider === 'gemini' ? 'antigravity' : m.provider || requested;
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
