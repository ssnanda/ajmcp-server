// NVIDIA NIM for the admin: the models the saved key can call, what NVIDIA says about each, and a direct test / playground
// call. Every call goes to NVIDIA's own hosted endpoint. Third-party partners are only ever named, never called.
import { generateReply, InputError, ProviderError } from './provider.js';

export const NVIDIA_BASE = 'https://integrate.api.nvidia.com/v1';
// The search behind build.nvidia.com: public, no key. Undocumented, so everything read from it is optional.
const CATALOG_URL = 'https://api.ngc.nvidia.com/v2/search/catalog/resources/ENDPOINT?q=' + encodeURIComponent(JSON.stringify({ query: '*:*', page: 0, pageSize: 500 }));
const LIST_TTL_MS = 60 * 60_000;

const slug = (value) => String(value || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
const strings = (value) => (Array.isArray(value) ? value.filter((v) => typeof v === 'string') : []);
// Only used when NVIDIA does not label the model: ids that are clearly not for chatting.
const NOT_CHAT = /embed|retriever|rerank|nvclip|guard|content-safety|topic-control|detector|-pii\b|translate/i;

/** "publisher/name" slug -> what build.nvidia.com shows for it. */
export function parseCatalog(data) {
  const out = new Map();
  for (const group of Array.isArray(data?.results) ? data.results : []) {
    for (const item of Array.isArray(group?.resources) ? group.resources : []) {
      const types = new Set(); const partners = []; const tags = []; let chat = false; let publisher = '';
      for (const label of Array.isArray(item?.labels) ? item.labels : []) {
        const shown = strings(label?.values);
        if (label?.key === 'publisher') { publisher = slug(shown[0]); continue; }
        strings(label?.unresolvedValues).forEach((raw, i) => {
          const text = (shown[i] || raw).slice(0, 40);
          if (raw.startsWith('nim_type_')) types.add(raw);
          else if (raw.startsWith('cloud_partner_type_')) partners.push(text);
          else if (raw === 'playgroundtype_chat') chat = true;
          else if (label?.key === 'general' && !/^(gpu_type_|playgroundtype_)/.test(raw)) tags.push(text);
        });
      }
      if (!item?.name || !publisher) continue;
      out.set(`${publisher}/${slug(item.name)}`, {
        free: types.has('nim_type_preview'), partner: types.has('nim_type_upgrade_available'), download: types.has('nim_type_run_anywhere'),
        chat, partners: [...new Set(partners)].sort(), tags: [...new Set(tags)], description: String(item.description || '').slice(0, 300)
      });
    }
  }
  return out;
}

/** One model as the screen shows it. `free`: true / false as labelled by NVIDIA, null = NVIDIA does not say. */
export function describeNvidiaModel(raw, catalog) {
  const id = String(raw.id);
  const [publisher, ...rest] = id.split('/');
  const known = catalog.get(`${slug(publisher)}/${slug(rest.join('/'))}`);
  const endpoints = strings(raw.supported_endpoints);
  const embeds = (known?.tags || []).some((tag) => /embedding/i.test(tag));
  const chat = endpoints.length ? endpoints.some((e) => /chat\/completions/.test(e)) : Boolean(known?.chat) || !(embeds || NOT_CHAT.test(id));
  const flags = [[raw.supports_tools, 'Tools'], [raw.supports_thinking, 'Thinking'], [raw.supports_structured_output, 'Structured output'], [raw.model_type === 'vlm', 'Vision']].filter(([on]) => on === true).map(([, name]) => name);
  const context = Number(raw.context_window);
  return {
    id, chat, context: Number.isSafeInteger(context) && context > 0 ? context : null,
    capabilities: [...new Set([...flags, ...(known?.tags || [])])].slice(0, 10),
    free: known ? known.free : null, partner: Boolean(known?.partner), partners: known?.partners || [], download: Boolean(known?.download),
    description: known?.description || ''
  };
}

export function createNvidia({ config, fetchFn = fetch, now = () => Date.now() }) {
  let cache = null; // { key, at, value }

  /** Models for the saved key, free endpoints first. Cached for an hour; a changed key or `refresh` asks again. */
  async function models(refresh = false) {
    if (!config.nvidiaApiKey) throw new ProviderError('provider_not_configured', 409);
    if (!refresh && cache && cache.key === config.nvidiaApiKey && now() - cache.at < LIST_TTL_MS) return cache.value;
    const key = config.nvidiaApiKey;
    const get = async (url, headers, ms) => {
      let response;
      try { response = await fetchFn(url, { headers: { Accept: 'application/json', ...headers }, signal: AbortSignal.timeout(ms) }); }
      catch { throw new ProviderError('provider_unreachable'); }
      if (!response.ok) throw new ProviderError([401, 403].includes(response.status) ? 'provider_auth_failed' : 'provider_request_failed', 502, `HTTP ${response.status}`);
      return response.json().catch(() => { throw new ProviderError('provider_invalid_response'); });
    };
    const [list, catalog] = await Promise.all([
      get(`${NVIDIA_BASE}/models`, { Authorization: `Bearer ${key}` }, 15_000),
      get(CATALOG_URL, {}, 10_000).then(parseCatalog).catch(() => new Map())
    ]);
    if (!Array.isArray(list?.data)) throw new ProviderError('provider_invalid_response');
    const rank = (m) => (m.free ? 0 : m.free === null ? 1 : 2);
    const value = {
      models: list.data.filter((m) => m && typeof m.id === 'string' && m.id).map((m) => describeNvidiaModel(m, catalog)).sort((a, b) => rank(a) - rank(b) || a.id.localeCompare(b.id)),
      labels: catalog.size > 0, checkedAt: new Date(now()).toISOString()
    };
    cache = { key, at: now(), value };
    return value;
  }

  /** One direct call to the given (or default) model: no assistant, no master switch, no fallback. */
  async function ask({ model, system = '', messages }) {
    const id = String(model || config.nvidiaModel || '').trim();
    if (id && !/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/.test(id)) throw new InputError('invalid_model');
    if (typeof system !== 'string' || system.length > 4000) throw new InputError('system_prompt_too_long');
    const start = now();
    try {
      const reply = await generateReply({ id: 'nvidia-playground', provider: 'nvidia', model: id, systemPrompt: system.trim(), strict: false }, messages,
        { ...config, master: { provider: '', models: {}, fallback: [] } }, fetchFn);
      return { ok: true, model: reply.model, reply: reply.text, ms: now() - start, usage: reply.usage ? { input: reply.usage.prompt_tokens || 0, output: reply.usage.completion_tokens || 0 } : null };
    } catch (error) {
      if (!(error instanceof ProviderError)) throw error;
      return { ok: false, model: id, error: error.code, detail: error.detail || '', ms: now() - start };
    }
  }

  return { models, ask };
}
