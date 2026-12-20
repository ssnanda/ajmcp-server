import { readFileSync, writeFileSync, renameSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { tokenHash } from './auth.js';
import { LIMITS } from './knowledge.js';
import { sendSmtp, smtpProfile, smtpView } from './smtp.js';
import { isReady, healthView } from './fallback.js';
import { PROVIDER_OF, MASTER_PROVIDERS, DEFAULT_FALLBACK_ORDER, emptyMaster, fitsChoice } from './master.js';
import { siteToPackage } from './package.js';

export class StoreError extends Error {
  constructor(code, status = 400) { super(code); this.name = 'StoreError'; this.code = code; this.status = status; }
}

const ID_RE = /^[a-z0-9][a-z0-9-_]{1,63}$/;
const MODEL_RE = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/;
export const KEY_PROVIDERS = ['openai', 'anthropic', 'nvidia'];
export const PROVIDERS = [...KEY_PROVIDERS, 'ollama', 'claude-cli', 'codex-cli', 'antigravity-cli', 'copilot-cli', 'muse-cli'];

// Saved test texts (question + what we expect), used by the admin "Tests" tab. Small on purpose: admin request bodies are capped.
function cleanTests(raw) {
  if (!Array.isArray(raw)) throw new StoreError('invalid_tests');
  if (raw.length > 30) throw new StoreError('too_many_tests');
  return raw.map((t, i) => ({ id: String(i + 1), question: String(t?.question ?? '').trim().slice(0, 300), expected: String(t?.expected ?? '').trim().slice(0, 500) })).filter((t) => t.question);
}

function cleanSite(input, existing = {}) {
  const provider = input.provider ?? existing.provider ?? 'openai';
  const model = String(input.model ?? existing.model ?? '').trim();
  const systemPrompt = String(input.systemPrompt ?? existing.systemPrompt ?? '');
  if (!PROVIDERS.includes(provider)) throw new StoreError('invalid_provider');
  if (model && !MODEL_RE.test(model)) throw new StoreError('invalid_model');
  if (systemPrompt.length > 12000) throw new StoreError('system_prompt_too_long');
  const fallback = String(input.fallback ?? existing.fallback ?? '').trim();
  if (fallback.length > 500) throw new StoreError('fallback_too_long');
  const leadInstructions = String(input.leadInstructions ?? existing.leadInstructions ?? '');
  if (leadInstructions.length > 4000) throw new StoreError('lead_instructions_too_long');
  const routeLabel = String(input.routeLabel ?? existing.routeLabel ?? '').replace(/\s+/g, ' ').trim();
  if (routeLabel.length > 200) throw new StoreError('route_label_too_long');
  const rawTargets = input.transferTargets ?? existing.transferTargets ?? [];
  if (!Array.isArray(rawTargets) || rawTargets.length > 10) throw new StoreError('invalid_transfer_targets');
  const transferTargets = [...new Set(rawTargets.map((t) => String(t).trim()))];
  if (!transferTargets.every((t) => ID_RE.test(t))) throw new StoreError('invalid_transfer_targets');
  const tests = cleanTests(input.tests ?? existing.tests ?? []);
  // Display name (e.g. "NC LLC Agents Inc."), carried in the package's assistant.json; '' = use the id.
  const name = String(input.name ?? existing.name ?? '').replace(/\s+/g, ' ').trim().slice(0, 80);
  // The assistant's own release number (e.g. 0.0.1), bumped by whoever edits it; '' = not versioned yet.
  const assistantVersion = String(input.assistantVersion ?? existing.assistantVersion ?? '').trim();
  if (assistantVersion && !/^\d{1,4}\.\d{1,4}\.\d{1,6}$/.test(assistantVersion)) throw new StoreError('invalid_assistant_version');
  return { name, assistantVersion, provider, model, systemPrompt, tests, leadCapture: Boolean(input.leadCapture ?? existing.leadCapture), leadInstructions, disabled: Boolean(input.disabled ?? existing.disabled), strict: Boolean(input.strict ?? existing.strict ?? true), internal: Boolean(input.internal ?? existing.internal), fallback, routeLabel, transferTargets };
}

// Assistant-management connection tokens (for /assistants/mcp). Short-lived on purpose: 15 minutes by default,
// 30 at most. Stored as hashes; the token is shown once. Expired tokens are dropped on the next read/write.
export const CONNECTION_SCOPES = ['read', 'write'];
export const CONNECTION_MINUTES = [15, 30];
const live = (c) => c.expiresAt && Date.parse(c.expiresAt) > Date.now();
function cleanConnections(raw) {
  if (!Array.isArray(raw)) return [];
  return raw.slice(0, 20).map((c) => ({
    id: String(c.id), label: String(c.label || '').slice(0, 40), scope: c.scope === 'write' ? 'write' : 'read',
    tokenHash: String(c.tokenHash || ''), tokenHint: String(c.tokenHint || ''), createdAt: c.createdAt || null,
    expiresAt: c.expiresAt || null, lastUsedAt: c.lastUsedAt || null
  })).filter((c) => c.id && /^[0-9a-f]{64}$/.test(c.tokenHash) && live(c));
}

// Integration API tokens (e.g. AadOS): long-lived, revocable bearer tokens for a fixed set of admin API routes
// (all reads plus a short list of everyday actions; see INTEGRATION_ROUTES in admin.js). Stored as hashes on the data
// volume so they survive redeploys without a Secret change; the token is shown once. At most 5.
function cleanApiTokens(raw) {
  if (!Array.isArray(raw)) return [];
  return raw.slice(0, 5).map((t) => ({
    id: String(t.id), label: String(t.label || '').slice(0, 40), tokenHash: String(t.tokenHash || ''), tokenHint: String(t.tokenHint || ''),
    createdAt: t.createdAt || null, lastUsedAt: t.lastUsedAt || null
  })).filter((t) => t.id && /^[0-9a-f]{64}$/.test(t.tokenHash));
}

// GitHub sync settings (see github-sync.js). The token and webhook secret stay in settings.json (mode 600).
const REPO_RE = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/;
const BRANCH_RE = /^[A-Za-z0-9._/-]{1,100}$/;
function cleanGithub(raw = {}) {
  return {
    repo: REPO_RE.test(String(raw.repo || '')) ? String(raw.repo) : '',
    branch: BRANCH_RE.test(String(raw.branch || '')) ? String(raw.branch) : 'main',
    token: String(raw.token || ''),
    webhookSecret: /^[0-9a-f]{32,128}$/.test(String(raw.webhookSecret || '')) ? String(raw.webhookSecret) : '',
    pushOnSave: raw.pushOnSave !== false,
    pullOnWebhook: raw.pullOnWebhook !== false,
    syncChats: Boolean(raw.syncChats),
    // Periodic jobs, in minutes: check GitHub for new commits and pull (0 = off), and push queued chat transcripts.
    pollMinutes: [0, 5, 15, 30, 60].includes(Number(raw.pollMinutes)) ? Number(raw.pollMinutes) : 15,
    chatMinutes: [5, 15, 30, 60].includes(Number(raw.chatMinutes)) ? Number(raw.chatMinutes) : 5
  };
}

// Only the "last ran" records are kept (each a small plain object with an ISO `at`); errors stay in memory.
function cleanGithubStatus(raw = {}) {
  const out = {};
  for (const key of ['lastPush', 'lastPull', 'lastPoll', 'lastChats']) {
    const v = raw && raw[key];
    if (v && typeof v === 'object' && typeof v.at === 'string') out[key] = JSON.parse(JSON.stringify(v));
  }
  return out;
}

// The master switch as stored: '' (off) or one of MASTER_PROVIDERS, an optional model per provider, and the fallback order
// ([] = no fallback). An input without an order (older settings file, or a client that only flips the switch) keeps `order`.
function cleanMaster(input, order = DEFAULT_FALLBACK_ORDER, disabled = input?.disabled || []) {
  const provider = String(input?.provider ?? '').trim().toLowerCase();
  if (provider && !MASTER_PROVIDERS.includes(provider)) throw new StoreError('invalid_master_provider');
  const models = emptyMaster().models;
  for (const p of MASTER_PROVIDERS) {
    const m = String(input?.models?.[p] ?? '').trim();
    if (m && !MODEL_RE.test(m)) throw new StoreError('invalid_model');
    models[p] = m;
  }
  const fallback = input?.fallback === undefined ? order : input.fallback;
  if (!Array.isArray(fallback) || !fallback.every((p) => MASTER_PROVIDERS.includes(p))) throw new StoreError('invalid_fallback_order');
  if (!Array.isArray(disabled) || disabled.some(p => !MASTER_PROVIDERS.includes(p))) throw new StoreError('invalid_master_provider');
  if (disabled.includes(provider)) throw new StoreError('master_provider_disabled');
  return { provider, models, disabled, fallback: [...new Set(fallback)].filter(p => !disabled.includes(p)) };
}
/** Settings from before Antigravity became two choices: one that ran on a Gemini model is now 'gemini'. */
function loadMaster(saved) {
  const m = cleanMaster(saved);
  if (saved.models?.gemini !== undefined || fitsChoice('antigravity', m.models.antigravity)) return m;
  const rename = (p) => (p === 'antigravity' ? 'gemini' : p);
  return { provider: rename(m.provider), models: { ...m.models, antigravity: '', gemini: m.models.antigravity }, fallback: m.fallback.map(rename) };
}

// Per-model / per-provider call time limits in seconds. Key = model id (e.g. qwen3:14b) or provider (ollama, claude-cli ...).
export const TIMEOUT_MIN = 5;
export const TIMEOUT_MAX = 600;
function cleanTimeouts(raw) {
  const out = {};
  if (raw == null) return out;
  if (typeof raw !== 'object' || Array.isArray(raw) || Object.keys(raw).length > 40) throw new StoreError('invalid_timeouts');
  for (const [k, v] of Object.entries(raw)) {
    const key = String(k).trim();
    const sec = Number(v);
    if (!MODEL_RE.test(key) || !Number.isInteger(sec) || sec < TIMEOUT_MIN || sec > TIMEOUT_MAX) throw new StoreError('invalid_timeouts');
    out[key] = sec;
  }
  return out;
}

function cleanRoadmap(raw) {
  if (!Array.isArray(raw)) return [];
  if (raw.length > 100) throw new StoreError('roadmap_full');
  return raw.map((item) => ({
    id: /^[a-f0-9]{12}$/.test(String(item?.id || '')) ? String(item.id) : randomBytes(6).toString('hex'),
    text: String(item?.text || '').replace(/\s+/g, ' ').trim().slice(0, 300),
    done: item?.done === true
  })).filter((item) => item.text);
}

const DEFAULT_ROADMAP = Object.freeze([
  { id: 'fcc1e6a10001', text: 'Obtain written vendor approval before using ChatGPT or Claude subscription OAuth as a server-side AJMCP provider.', done: false },
  { id: 'fcc5ec0a0001', text: 'Design encrypted OAuth token storage, refresh rotation, revocation, audit logging, and per-admin consent.', done: false },
  { id: 'fcca6a970001', text: 'Implement subscription OAuth adapters only after vendor approval and a security review.', done: false }
]);

// Normalizes a runtime site (seed file token or stored hash) to the persisted shape. Never keeps a plain token.
function toStored(site) {
  return {
    id: site.id,
    tokenHash: site.tokenHash || tokenHash(site.token),
    tokenHint: site.tokenHint || String(site.token || '').slice(-4),
    name: site.name ? String(site.name).slice(0, 80) : '',
    assistantVersion: site.assistantVersion ? String(site.assistantVersion).slice(0, 20) : '',
    provider: site.provider || 'openai',
    model: site.model || '',
    systemPrompt: site.systemPrompt || '',
    disabled: Boolean(site.disabled),
    strict: site.strict !== false,
    // Back-office tasks only (/v1/assistant with task: true): no chat, texts, leads, follow-ups, MCP or transfers.
    internal: site.internal === true,
    fallback: site.fallback || '',
    leadCapture: Boolean(site.leadCapture),
    // Routing: a short description other assistants see, and which assistants this one may pass a customer to.
    routeLabel: site.routeLabel || '',
    transferTargets: Array.isArray(site.transferTargets) ? site.transferTargets.map(String) : [],
    tests: Array.isArray(site.tests) ? site.tests.map((t) => ({ id: String(t.id), question: String(t.question), expected: String(t.expected || '') })) : [],
    // Extra named access tokens (for example one for AJOps), alongside the primary token above.
    tokens: Array.isArray(site.tokens) ? site.tokens.map((t) => ({ id: String(t.id), label: String(t.label), tokenHash: String(t.tokenHash), tokenHint: String(t.tokenHint || ''), createdAt: t.createdAt || null })) : [],
    leadInstructions: site.leadInstructions || '',
    knowledge: Array.isArray(site.knowledge) ? site.knowledge.map((d) => ({ id: String(d.id), title: String(d.title), text: String(d.text), source: d.source === 'website' ? 'website' : 'manual', ref: d.ref ? String(d.ref) : '', updatedAt: d.updatedAt || null })) : [],
    createdAt: site.createdAt || new Date().toISOString()
  };
}

/**
 * Settings edited in the admin UI, kept in DATA_DIR/settings.json (mode 600, atomic writes).
 * Applied onto the live config object in place, so changes take effect without a restart.
 * Until something is saved, the seed sites file and environment keys stay in force.
 */
export class SettingsStore {
  remaining = {};

  // Rebuild from the administrator's preference, never from the previous temporary order.
  applyUsage() {
    const preferred = this.state.master || this.envMaster;
    const { provider, fallback, models } = preferred;
    const order = [...new Set([provider, ...fallback].filter(Boolean))];
    const low = order.filter(key => this.remaining[key] < 5);
    let next = preferred;
    if (low.length) {
      const limits = healthView(Date.now(), models);
      const available = order.filter(key => !low.includes(key) && !limits[key] &&
        isReady(PROVIDER_OF[key], this.config, models[key]));
      if (available.length) {
        const ranked = [...available, ...order.filter(key => !available.includes(key) && !low.includes(key)), ...low];
        next = { ...preferred, provider: provider ? ranked[0] : '', fallback: ranked };
      }
    }
    const current = this.config.master;
    if (current?.models !== next.models || current?.disabled !== next.disabled || current?.provider !== next.provider ||
        current?.fallback?.join() !== next.fallback.join()) this.config.master = next;
  }

  pendingAlerts = 0;

  constructor(config) {
    this.config = config;
    config.updateUsage = remaining => {
      this.remaining = { ...this.remaining, ...remaining };
      this.applyUsage();
    };
    config.promoteMaster = (expected, provider, fallback) => {
      // Ignore late completions after an admin edit or another request's promotion.
      if (config.master !== expected) return;
      // A failover during a temporary rotation must not save the low choices at the end.
      if (fallback.some(key => this.remaining[key] < 5)) {
        this.applyUsage();
      } else {
        this.write({ ...this.state, master: { ...expected, provider, fallback } });
      }
      if (this.state.smtp?.enabled) {
        const change = { from: expected.provider, provider, fallback, model: expected.models?.[provider] };
        this.pendingAlerts++;
        void sendSmtp(this.state.smtp, change)
          .catch(() => console.error('SMTP failover alert failed'))
          .finally(() => { this.pendingAlerts--; });
      }
    };
    this.file = config.dataDir ? join(config.dataDir, 'settings.json') : '';
    this.env = { openai: config.openaiApiKey, anthropic: config.anthropicApiKey, nvidia: config.nvidiaApiKey, claude: config.claudeOauthToken, copilot: config.copilotToken, muse: config.museToken, nvidiaModel: config.nvidiaModel || '', passwordHash: config.adminPasswordHash };
    this.envMaster = { provider: config.master ? config.master.provider : '', models: { ...emptyMaster().models, ...(config.master ? config.master.models : {}) }, fallback: [...((config.master && config.master.fallback) || [])] };
    this.state = { sites: undefined, keys: {}, passwordHash: '', passwordBase: '', master: undefined, nvidiaModel: '', timeouts: {}, connections: [], apiTokens: [], github: cleanGithub(), roadmap: cleanRoadmap(DEFAULT_ROADMAP) };
    this.onSitesChanged = null;   // (ids, reason) => void; set by the GitHub sync
  }

  get enabled() { return Boolean(this.file); }

  load() {
    if (!this.file) return;
    let raw;
    try { raw = readFileSync(this.file, 'utf8'); } catch (error) { if (error.code === 'ENOENT') return; throw error; }
    const data = JSON.parse(raw);
    this.state = {
      sites: Array.isArray(data.sites) ? data.sites.map(toStored) : undefined,
      keys: { openai: String(data.keys?.openai || ''), anthropic: String(data.keys?.anthropic || ''), nvidia: String(data.keys?.nvidia || ''), claude: String(data.keys?.claude || ''), copilot: String(data.keys?.copilot || ''), muse: String(data.keys?.muse || '') },
      passwordHash: String(data.passwordHash || ''),
      passwordBase: String(data.passwordBase || ''),
      master: data.master && typeof data.master === 'object' ? loadMaster(data.master) : undefined,
      nvidiaModel: MODEL_RE.test(String(data.nvidiaModel || '')) ? String(data.nvidiaModel) : '',
      timeouts: cleanTimeouts(data.timeouts),
      connections: cleanConnections(data.connections),
      apiTokens: cleanApiTokens(data.apiTokens),
      github: cleanGithub(data.github),
      githubStatus: cleanGithubStatus(data.githubStatus),
      smtp: smtpProfile(data.smtp) || undefined,
      roadmap: cleanRoadmap(data.roadmap ?? DEFAULT_ROADMAP)
    };
    this.apply();
  }

  apply() {
    const { config, state, env } = this;
    if (state.sites) config.sites = state.sites;
    config.openaiApiKey = state.keys.openai || env.openai;
    config.anthropicApiKey = state.keys.anthropic || env.anthropic;
    config.nvidiaApiKey = state.keys.nvidia || env.nvidia;
    config.nvidiaModel = state.nvidiaModel || env.nvidiaModel; // for NVIDIA calls with no model of their own
    config.claudeOauthToken = state.keys.claude || env.claude;
    config.copilotToken = state.keys.copilot || env.copilot;
    config.museToken = state.keys.muse || env.muse;
    config.timeouts = state.timeouts || {};
    this.applyUsage();
    // A password changed in the UI wins, unless the deploy script later issued a new one (--reset-admin).
    config.adminPasswordHash = state.passwordHash && state.passwordBase === env.passwordHash ? state.passwordHash : env.passwordHash;
  }

  write(next) {
    if (!this.file) throw new StoreError('storage_unavailable', 503);
    try {
      mkdirSync(this.config.dataDir, { recursive: true });
      const tmp = `${this.file}.${process.pid}.tmp`;
      writeFileSync(tmp, JSON.stringify({ sites: next.sites, keys: next.keys, passwordHash: next.passwordHash, passwordBase: next.passwordBase, master: next.master, smtp: next.smtp, nvidiaModel: next.nvidiaModel || '', timeouts: next.timeouts, connections: next.connections || [], apiTokens: next.apiTokens || [], github: next.github || cleanGithub(), githubStatus: cleanGithubStatus(next.githubStatus), roadmap: next.roadmap || [] }, null, 2) + '\n', { mode: 0o600 });
      renameSync(tmp, this.file);
    } catch (error) {
      if (error instanceof StoreError) throw error;
      console.error(`settings write failed: ${error.code || error.message}`); // e.g. ENOSPC when /data is full
      throw new StoreError(error.code === 'ENOSPC' ? 'storage_full' : 'storage_unavailable', 503);
    }
    const before = this.state.sites || this.config.sites;
    this.state = next;
    this.apply();
    this.notifySitesChanged(before, next.sites);
  }

  /** Tells the GitHub sync which assistants' package files changed (or appeared) with this write. */
  notifySitesChanged(before, after) {
    if (!this.onSitesChanged || !Array.isArray(after)) return;
    const old = new Map((before || []).map((s) => [s.id, JSON.stringify(siteToPackage(toStored(s)))]));
    const ids = after.filter((s) => old.get(s.id) !== JSON.stringify(siteToPackage(s))).map((s) => s.id);
    if (ids.length) { try { this.onSitesChanged(ids, this.writeReason || 'save'); } catch { /* sync is best effort */ } }
  }

  sites() { return (this.state.sites || this.config.sites).map(toStored); }

  keyInfo(provider) {
    const stored = this.state.keys[provider];
    const value = stored || this.env[provider] || '';
    return { set: Boolean(value), hint: value ? value.slice(-4) : '', source: stored ? 'admin' : value ? 'environment' : 'none' };
  }

  addSite(input) {
    const id = String(input.id || '').trim();
    if (!ID_RE.test(id)) throw new StoreError('invalid_site_id');
    const sites = this.sites();
    if (sites.some((s) => s.id === id)) throw new StoreError('site_exists', 409);
    const token = randomBytes(32).toString('hex');
    // Defaults for a new assistant: lead capture on, and it can transfer to every other assistant (and they to it). Internal ones take no part.
    const internal = input.internal === true;
    const others = internal ? [] : sites.filter((s) => !s.internal).map((s) => s.id);
    const site = toStored({ id, token, ...cleanSite({ ...input, leadCapture: input.leadCapture ?? !internal, transferTargets: input.transferTargets ?? others.slice(0, 10) }) });
    const updated = sites.map((s) => (!internal && !s.internal && input.transferTargets === undefined && !s.transferTargets.includes(id) && s.transferTargets.length < 10 ? { ...s, transferTargets: [...s.transferTargets, id] } : s));
    this.write({ ...this.state, sites: [...updated, site] });
    return { site, token };
  }

  updateSite(id, input) {
    const sites = this.sites();
    const index = sites.findIndex((s) => s.id === id);
    if (index < 0) throw new StoreError('site_not_found', 404);
    const cleaned = cleanSite(input, sites[index]);
    cleaned.transferTargets = cleaned.transferTargets.filter((t) => t !== id);   // never to itself
    sites[index] = { ...sites[index], ...cleaned };
    this.write({ ...this.state, sites });
    return sites[index];
  }

  addDoc(id, input) {
    const title = String(input.title || '').trim().slice(0, 120);
    const text = String(input.text || '').replace(/\r\n/g, '\n').trim();
    if (!title) throw new StoreError('title_required');
    if (!text) throw new StoreError('text_required');
    if (text.length > LIMITS.docChars) throw new StoreError('document_too_large', 413);
    const sites = this.sites();
    const index = sites.findIndex((s) => s.id === id);
    if (index < 0) throw new StoreError('site_not_found', 404);
    const docs = sites[index].knowledge;
    if (docs.length >= LIMITS.docs) throw new StoreError('too_many_documents');
    if (docs.reduce((n, d) => n + d.text.length, 0) + text.length > LIMITS.totalChars) throw new StoreError('knowledge_full', 413);
    const doc = { id: randomBytes(6).toString('hex'), title, text, source: 'manual', ref: '', updatedAt: new Date().toISOString() };
    sites[index] = { ...sites[index], knowledge: [...docs, doc] };
    this.write({ ...this.state, sites });
    return doc;
  }

  getDoc(id, docId) {
    const site = this.sites().find((x) => x.id === id);
    if (!site) throw new StoreError('site_not_found', 404);
    const doc = site.knowledge.find((d) => d.id === docId);
    if (!doc) throw new StoreError('document_not_found', 404);
    return doc;
  }

  /** Edit a document's title and/or text in place. */
  updateDoc(id, docId, input) {
    const sites = this.sites();
    const index = sites.findIndex((x) => x.id === id);
    if (index < 0) throw new StoreError('site_not_found', 404);
    const docs = sites[index].knowledge;
    const at = docs.findIndex((d) => d.id === docId);
    if (at < 0) throw new StoreError('document_not_found', 404);
    const title = String(input.title ?? docs[at].title).trim().slice(0, 120);
    const text = String(input.text ?? docs[at].text).replace(/\r\n/g, '\n').trim();
    if (!title) throw new StoreError('title_required');
    if (!text) throw new StoreError('text_required');
    if (text.length > LIMITS.docChars) throw new StoreError('document_too_large', 413);
    const others = docs.reduce((n, d, i) => n + (i === at ? 0 : d.text.length), 0);
    if (others + text.length > LIMITS.totalChars) throw new StoreError('knowledge_full', 413);
    docs[at] = { ...docs[at], title, text, updatedAt: new Date().toISOString() };
    sites[index] = { ...sites[index], knowledge: docs };
    this.write({ ...this.state, sites });
    return docs[at];
  }

  /**
   * Replace every document of one source (the website's own pages) with a fresh set, in a single write.
   * Documents are matched by ref so ids stay stable; anything not in `docs` is removed. Manual documents are untouched.
   */
  syncDocs(id, source, docs) {
    if (source !== 'website') throw new StoreError('invalid_source');
    const sites = this.sites();
    const index = sites.findIndex((x) => x.id === id);
    if (index < 0) throw new StoreError('site_not_found', 404);
    const keep = sites[index].knowledge.filter((d) => d.source !== source);
    const previous = new Map(sites[index].knowledge.filter((d) => d.source === source).map((d) => [d.ref, d]));
    const seen = new Set();
    const next = [];
    for (const input of docs) {
      const ref = String(input.ref || '').slice(0, 80);
      const title = String(input.title || '').trim().slice(0, 120);
      const text = String(input.text || '').replace(/\r\n/g, '\n').trim().slice(0, LIMITS.siteDocChars);
      if (!ref || !title || !text || seen.has(ref)) continue;
      seen.add(ref);
      const old = previous.get(ref);
      next.push({ id: old ? old.id : randomBytes(6).toString('hex'), title, text, source, ref, updatedAt: old && old.text === text && old.title === title ? old.updatedAt : new Date().toISOString() });
    }
    if (keep.length + next.length > LIMITS.docs) throw new StoreError('too_many_documents');
    const total = [...keep, ...next].reduce((n, d) => n + d.text.length, 0);
    if (total > LIMITS.totalChars) throw new StoreError('knowledge_full', 413);
    sites[index] = { ...sites[index], knowledge: [...keep, ...next] };
    this.write({ ...this.state, sites });
    return { count: next.length, removed: [...previous.keys()].filter((r) => !seen.has(r)).length };
  }

  /**
   * Applies a parsed assistant package in ONE write: the given fields (validated exactly like the admin form)
   * and, when `knowledge` is an array, it replaces every manual document. Website-synced documents stay.
   * Throws (and changes nothing) if any limit is exceeded.
   */
  importPackage(id, { fields = {}, knowledge } = {}, { dryRun = false, source = '' } = {}) {
    const sites = this.sites();
    const index = sites.findIndex((s) => s.id === id);
    if (index < 0) throw new StoreError('site_not_found', 404);
    const site = sites[index];
    const cleaned = cleanSite(fields, site);
    cleaned.transferTargets = cleaned.transferTargets.filter((t) => t !== id);
    let docs = site.knowledge;
    if (Array.isArray(knowledge)) {
      const now = new Date().toISOString();
      const previous = new Map(site.knowledge.filter((d) => d.source !== 'website').map((d) => [d.title.toLowerCase(), d]));
      const manual = knowledge.map((input) => {
        const title = String(input.title || '').trim().slice(0, 120);
        const text = String(input.text || '').replace(/\r\n/g, '\n').trim();
        if (!title) throw new StoreError('title_required');
        if (!text) throw new StoreError('text_required');
        if (text.length > LIMITS.docChars) throw new StoreError('document_too_large', 413);
        const old = previous.get(title.toLowerCase());   // same title keeps its id (and date, if unchanged)
        return { id: old ? old.id : randomBytes(6).toString('hex'), title, text, source: 'manual', ref: '', updatedAt: old && old.text === text ? old.updatedAt : now };
      });
      docs = [...site.knowledge.filter((d) => d.source === 'website'), ...manual];
      if (docs.length > LIMITS.docs) throw new StoreError('too_many_documents');
      if (docs.reduce((n, d) => n + d.text.length, 0) > LIMITS.totalChars) throw new StoreError('knowledge_full', 413);
    }
    const next = { ...site, ...cleaned, knowledge: docs };
    if (dryRun) return next;   // fully validated, nothing written
    sites[index] = next;
    this.writeReason = source || 'import';
    try { this.write({ ...this.state, sites }); } finally { this.writeReason = ''; }
    return next;
  }

  githubSettings() { return { ...(this.state.github || cleanGithub()) }; }

  /** Last GitHub push / pull / check / chat upload, kept so the admin page still shows them after a restart. */
  githubStatus() { return cleanGithubStatus(this.state.githubStatus); }
  setGithubStatus(status) { this.write({ ...this.state, sites: this.state.sites ?? this.sites(), githubStatus: cleanGithubStatus(status) }); }

  /** Saves GitHub sync settings. token: undefined keeps it, null/'' clears it. */
  setGithub(input) {
    const current = this.githubSettings();
    const token = input.token === undefined ? current.token : String(input.token || '').trim();
    if (token && (token.length < 20 || token.length > 300 || /\s/.test(token))) throw new StoreError('invalid_github_token');
    // Accepts owner/repo, https://github.com/owner/repo(.git), git@github.com:owner/repo.git
    const repo = input.repo === undefined ? current.repo : String(input.repo || '').trim()
      .replace(/^git@github\.com:/i, '').replace(/^https?:\/\/(www\.)?github\.com\//i, '').replace(/\.git$/i, '').replace(/\/+$/, '');
    if (repo && !REPO_RE.test(repo)) throw new StoreError('invalid_github_repo');
    const branch = input.branch === undefined ? current.branch : String(input.branch || '').trim() || 'main';
    if (!BRANCH_RE.test(branch)) throw new StoreError('invalid_github_branch');
    const next = cleanGithub({ ...current, ...input, repo, branch, token, webhookSecret: input.webhookSecret ?? current.webhookSecret });
    this.write({ ...this.state, sites: this.state.sites ?? this.sites(), github: next });
    return next;
  }

  /** Unexpired connection tokens. */
  connections() { return (this.state.connections || []).filter(live).map((c) => ({ ...c })); }

  /** New assistant-management token (shown once). scope: read | write; minutes: 15 (default) or 30. */
  addConnection(label, scope, minutes = 15) {
    const name = String(label || '').trim();
    if (!/^[A-Za-z0-9][A-Za-z0-9 ._-]{0,39}$/.test(name)) throw new StoreError('invalid_token_label');
    if (!CONNECTION_SCOPES.includes(scope)) throw new StoreError('invalid_scope');
    const lifetime = Number(minutes);
    if (!CONNECTION_MINUTES.includes(lifetime)) throw new StoreError('invalid_lifetime');
    const list = this.connections();
    if (list.length >= 20) throw new StoreError('too_many_tokens');
    const token = `ajmcp_${randomBytes(32).toString('hex')}`;
    const now = Date.now();
    const entry = { id: randomBytes(6).toString('hex'), label: name, scope, tokenHash: tokenHash(token), tokenHint: token.slice(-4), createdAt: new Date(now).toISOString(), expiresAt: new Date(now + lifetime * 60_000).toISOString(), lastUsedAt: null };
    this.write({ ...this.state, sites: this.state.sites ?? this.sites(), connections: [...list, entry] });
    return { token, entry };
  }

  removeConnection(connectionId) {
    const list = this.connections();
    if (!list.some((c) => c.id === connectionId)) throw new StoreError('token_not_found', 404);
    this.write({ ...this.state, sites: this.state.sites ?? this.sites(), connections: list.filter((c) => c.id !== connectionId) });
  }

  /** Records when a connection token was last used (at most once a minute, to keep writes rare). */
  /** Integration API tokens (hashes only). */
  apiTokens() { return (this.state.apiTokens || []).map((t) => ({ ...t })); }

  /** New integration token (shown once). */
  addApiToken(label) {
    const name = String(label || '').trim();
    if (!/^[A-Za-z0-9][A-Za-z0-9 ._-]{0,39}$/.test(name)) throw new StoreError('invalid_token_label');
    const list = this.apiTokens();
    if (list.length >= 5) throw new StoreError('too_many_tokens');
    const token = `ajmcpi_${randomBytes(32).toString('hex')}`;
    const entry = { id: randomBytes(6).toString('hex'), label: name, tokenHash: tokenHash(token), tokenHint: token.slice(-4), createdAt: new Date().toISOString(), lastUsedAt: null };
    this.write({ ...this.state, sites: this.state.sites ?? this.sites(), apiTokens: [...list, entry] });
    return { token, entry };
  }

  removeApiToken(id) {
    const list = this.apiTokens();
    if (!list.some((t) => t.id === id)) throw new StoreError('token_not_found', 404);
    this.write({ ...this.state, sites: this.state.sites ?? this.sites(), apiTokens: list.filter((t) => t.id !== id) });
  }

  /** Records when an integration token was last used (at most once a minute). */
  touchApiToken(id) {
    const list = this.apiTokens();
    const at = list.findIndex((t) => t.id === id);
    if (at < 0) return;
    if (Date.now() - (list[at].lastUsedAt ? Date.parse(list[at].lastUsedAt) : 0) < 60_000) return;
    list[at] = { ...list[at], lastUsedAt: new Date().toISOString() };
    try { this.write({ ...this.state, sites: this.state.sites ?? this.sites(), apiTokens: list }); } catch { /* best effort */ }
  }

  touchConnection(connectionId) {
    const list = this.connections();
    const at = list.findIndex((c) => c.id === connectionId);
    if (at < 0) return;
    const last = list[at].lastUsedAt ? Date.parse(list[at].lastUsedAt) : 0;
    if (Date.now() - last < 60_000) return;
    list[at] = { ...list[at], lastUsedAt: new Date().toISOString() };
    try { this.write({ ...this.state, sites: this.state.sites ?? this.sites(), connections: list }); } catch { /* best effort */ }
  }

  removeDoc(id, docId) {
    const sites = this.sites();
    const index = sites.findIndex((s) => s.id === id);
    if (index < 0) throw new StoreError('site_not_found', 404);
    if (!sites[index].knowledge.some((d) => d.id === docId)) throw new StoreError('document_not_found', 404);
    sites[index] = { ...sites[index], knowledge: sites[index].knowledge.filter((d) => d.id !== docId) };
    this.write({ ...this.state, sites });
  }

  rotateToken(id) {
    const sites = this.sites();
    const index = sites.findIndex((s) => s.id === id);
    if (index < 0) throw new StoreError('site_not_found', 404);
    const token = randomBytes(32).toString('hex');
    sites[index] = { ...sites[index], tokenHash: tokenHash(token), tokenHint: token.slice(-4) };
    this.write({ ...this.state, sites });
    return { site: sites[index], token };
  }

  /** Adds a named access token (shown once). With replace, older tokens with the same label are removed first. */
  addToken(id, label, { replace = false } = {}) {
    const name = String(label || '').trim();
    if (!/^[A-Za-z0-9][A-Za-z0-9 ._-]{0,39}$/.test(name)) throw new StoreError('invalid_token_label');
    const sites = this.sites();
    const index = sites.findIndex((s) => s.id === id);
    if (index < 0) throw new StoreError('site_not_found', 404);
    const existing = replace ? sites[index].tokens.filter((t) => t.label !== name) : sites[index].tokens;
    if (existing.length >= 10) throw new StoreError('too_many_tokens');
    const token = randomBytes(32).toString('hex');
    const entry = { id: randomBytes(6).toString('hex'), label: name, tokenHash: tokenHash(token), tokenHint: token.slice(-4), createdAt: new Date().toISOString() };
    sites[index] = { ...sites[index], tokens: [...existing, entry] };
    this.write({ ...this.state, sites });
    return { token, entry };
  }

  removeToken(id, tokenId) {
    const sites = this.sites();
    const index = sites.findIndex((s) => s.id === id);
    if (index < 0) throw new StoreError('site_not_found', 404);
    if (!sites[index].tokens.some((t) => t.id === tokenId)) throw new StoreError('token_not_found', 404);
    sites[index] = { ...sites[index], tokens: sites[index].tokens.filter((t) => t.id !== tokenId) };
    this.write({ ...this.state, sites });
  }

  removeSite(id) {
    const sites = this.sites();
    if (!sites.some((s) => s.id === id)) throw new StoreError('site_not_found', 404);
    // A deleted assistant can no longer be a transfer target of the others.
    this.write({ ...this.state, sites: sites.filter((s) => s.id !== id).map((s) => ({ ...s, transferTargets: (s.transferTargets || []).filter((t) => t !== id) })) });
  }

  setKey(provider, value) {
    if (![...KEY_PROVIDERS, 'claude', 'copilot', 'muse'].includes(provider)) throw new StoreError('invalid_provider');
    const key = value === null ? '' : String(value).trim();
    if (key && (key.length < 20 || key.length > 2000 || /\s/.test(key))) throw new StoreError('invalid_api_key');
    this.write({ ...this.state, sites: this.state.sites ?? this.sites(), keys: { ...this.state.keys, [provider]: key } });
  }

  /** The master AI switch: provider '' (off) or one of MASTER_PROVIDERS, plus an optional model for each. */
  setMaster(input) {
    const current = this.state.master || this.envMaster;
    if (input?.toggle) {
      const { key, enabled } = input.toggle;
      if (!MASTER_PROVIDERS.includes(key) || typeof enabled !== 'boolean') throw new StoreError('invalid_master_provider');
      const disabled = (current.disabled || []).filter(p => p !== key);
      if (!enabled) disabled.push(key);
      const fallback = current.fallback.filter(p => !disabled.includes(p));
      const provider = disabled.includes(current.provider) ? fallback[0] || '' : current.provider;
      this.write({ ...this.state, master: { ...current, disabled, provider, fallback } });
      return;
    }
    for (const p of MASTER_PROVIDERS) if (!fitsChoice(p, String(input?.models?.[p] ?? '').trim())) throw new StoreError(p === 'gemini' ? 'choose_a_gemini_model_here' : 'choose_a_claude_or_gpt_model_here');
    // Editing only a model in the live order must not pin a temporary primary.
    const modelEdit = input?.fallback === undefined && input?.provider === this.config.master?.provider;
    const master = cleanMaster(modelEdit ? { ...input, provider: current.provider } : input, current.fallback, current.disabled || []);
    this.write({ ...this.state, sites: this.state.sites ?? this.sites(), master });
  }

  /** Default NVIDIA model; '' = back to NVIDIA_NIM_MODEL from the deployment. Never changes who uses NVIDIA. */
  setNvidiaModel(value) {
    const model = String(value ?? '').trim();
    if (model && !MODEL_RE.test(model)) throw new StoreError('invalid_model');
    this.write({ ...this.state, sites: this.state.sites ?? this.sites(), nvidiaModel: model });
  }

  /** Time limits in seconds, keyed by model id or provider; {} clears them all. */
  setTimeouts(input) {
    this.write({ ...this.state, sites: this.state.sites ?? this.sites(), timeouts: cleanTimeouts(input) });
  }

  smtp() { return smtpView(this.state.smtp); }

  setSmtp(input) {
    const smtp = smtpProfile(input, this.state.smtp);
    if (!smtp) throw new StoreError('check_smtp_addresses_name_and_password');
    this.write({ ...this.state, smtp });
    return this.smtp();
  }

  async testSmtp() {
    if (!this.state.smtp?.password) throw new StoreError('save_smtp_password_first');
    try { await sendSmtp(this.state.smtp); }
    catch (e) { throw new StoreError(e.code === 'EAUTH' ? 'smtp_authentication_failed' : 'smtp_send_failed', 502); }
  }

  roadmap() { return cleanRoadmap(this.state.roadmap); }

  setRoadmap(input) {
    this.write({ ...this.state, sites: this.state.sites ?? this.sites(), roadmap: cleanRoadmap(input) });
    return this.roadmap();
  }

  setPasswordHash(hash) {
    this.write({ ...this.state, sites: this.state.sites ?? this.sites(), passwordHash: hash, passwordBase: this.env.passwordHash });
  }
}
