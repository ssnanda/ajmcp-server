'use strict';
const app = document.getElementById('app');
let state = null;
let cli = null;             // installed CLI versions + login state
let freebuff = null;        // interactive-only CLI status
const usage = {};           // what is left per subscription that reports it: { claude | codex | antigravity: { tried, value } }
let toolVersions = null;    // pinned / installed / npm latest
const PROVIDERS = [['anthropic', 'Anthropic API'], ['openai', 'OpenAI API'], ['nvidia', 'NVIDIA NIM'], ['ollama', 'Remote Ollama'], ['claude-cli', 'Claude subscription (CLI)'], ['codex-cli', 'ChatGPT subscription (Codex CLI)'], ['antigravity-cli', 'Google Antigravity (CLI)'], ['copilot-cli', 'GitHub Copilot (CLI)'], ['muse-cli', 'Meta Muse (CLI)']];
const MASTER_CHOICES = [['', 'Per assistant'], ['claude', 'Claude'], ['codex', 'Codex'], ['antigravity', 'Antigravity Claude'], ['gemini', 'Antigravity Gemini'], ['copilot', 'Copilot'], ['muse', 'Muse'], ['nvidia', 'NVIDIA'], ['ollama', 'Ollama']];
const MASTER_PROVIDER = { claude: 'claude-cli', codex: 'codex-cli', antigravity: 'antigravity-cli', gemini: 'antigravity-cli', copilot: 'copilot-cli', muse: 'muse-cli', nvidia: 'nvidia', ollama: 'ollama' };
// Antigravity is two choices on one sign-in; Google counts their models and usage apart.
const fitsChoice = (key, id) => MASTER_PROVIDER[key] !== 'antigravity-cli' || /^(claude|gpt)/i.test(id) === (key === 'antigravity');
const choiceModels = (key) => (models[MASTER_PROVIDER[key]] || []).filter((id) => fitsChoice(key, id));
const blankModel = (id) => id ? `${id} (default)` : "Tool's own default";
const isCli = (p) => p.endsWith('-cli');
// Views: the dashboard plus focused Settings pages.
const VIEWS = ['dashboard', 'providers', 'smtp', 'connections', 'github', 'spam', 'followups', 'actions', 'roadmap', 'account'];
const fromHash = () => { const k = location.hash.slice(1); return k === 'logins' ? 'providers' : VIEWS.includes(k) ? k : 'dashboard'; };
let view = fromHash();
function go(v) {
  openSection = null;
  view = v; history.replaceState(null, '', v === 'dashboard' ? location.pathname + location.search : '#' + v); render();
  if (v !== 'dashboard') { const p = document.querySelector('.split .panel'); if (p) p.scrollIntoView({ block: 'nearest', behavior: 'smooth' }); }
}
let notice = null;           // { kind: 'err'|'ok', text, secret? }
const models = {};           // provider -> [ids]
const open = new Set();      // expanded site ids

function h(tag, attrs, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === false || v == null) continue;
    if (k === 'class') el.className = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'value') el.value = v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const kid of kids.flat()) if (kid != null && kid !== false) el.append(kid.nodeType ? kid : document.createTextNode(String(kid)));
  return el;
}

const words = (code) => String(code || 'error').replace(/_/g, ' ');

async function api(path, method = 'GET', body, signal) {
  const init = { method, signal, credentials: 'same-origin', headers: {} };
  if (method !== 'GET') { init.headers['content-type'] = 'application/json'; init.body = JSON.stringify(body ?? {}); }
  const res = await fetch('/admin/api' + path, init);
  let data = {};
  try { data = await res.json(); } catch { /* no body */ }
  if (res.status === 401 && path !== '/login') { state = null; renderLogin(); throw new Error('signed out'); }
  if (!res.ok) throw new Error(words(data.error || 'error ' + res.status));
  return data;
}

async function run(fn, okText) {
  try { const out = await fn(); if (okText) notice = { kind: 'ok', text: okText }; return out; }
  catch (e) { if (e.message !== 'signed out') notice = { kind: 'err', text: e.message }; }
  finally { if (state) render(); }
}

async function refresh() {
  state = await api('/state');
  try { cli = await api('/cli'); } catch { cli = null; }
  try { freebuff = await api('/freebuff'); } catch { freebuff = null; }
  loadUsage();
  // The server re-checks npm daily; loading it here lets the Settings menu flag updates on every page.
  if (!toolVersions) api('/tool-versions').then((data) => { toolVersions = data; if (state) render(); }).catch(() => {});
}

const USAGE_KEYS = ['claude', 'codex', 'antigravity'];
let usageLoading = false;
/** Reads what is left, one tool after the other in the background; `only` = that one, now. The server caches too. */
async function loadUsage(only = '') {
  if (usageLoading && !only) return;
  const due = USAGE_KEYS.filter((key) => cli && cli[key] && cli[key].loggedIn && (only ? key === only : !(usage[key] && Date.now() - usage[key].tried < 300_000)));
  if (!due.length) return;
  if (!only) usageLoading = true;
  for (const key of due) {
    usage[key] = { ...usage[key], tried: Date.now() };
    try {
      const before = state?.master;
      const result = await api(`/usage?provider=${key}${only ? '&refresh=1' : ''}`);
      usage[key].value = result.usage;
      if (state && state.master === before && result.master) state.master = result.master;
    } catch { /* keeps what was shown */ }
  }
  if (!only) usageLoading = false;
  // Not while a field is being filled in: a redraw would drop what was typed.
  if (state && !app.querySelector('.slot-picked') && (only || !/^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement?.tagName || ''))) render();
}
const limitName = (w) => ({ weekly: 'Week', '5h': '5 hours' }[w] || w);
const shortTime = (ms) => new Date(ms).toLocaleString([], { ...(new Date(ms).toDateString() === new Date().toDateString() ? {} : { month: 'short', day: 'numeric' }), hour: 'numeric', minute: '2-digit' });
const leftPill = (left, text, title) => h('span', { class: 'pill ' + (left >= 20 ? 'on' : left > 0 ? 'off' : 'bad'), title }, text);

const usageKey = (key) => key === 'gemini' ? 'antigravity' : key;
const usageGroups = (key) => { const u = usage[usageKey(key)]; return ((u && u.value && u.value.groups) || []).filter((g) => g.pool === (key === 'antigravity' ? 'claude' : '')); };
/** The tightest limit of a subscription: { left, title } or null. */
function usageLeft(key) {
  const limits = usageGroups(key).flatMap((g) => g.limits.map((l) => ({ ...l, name: g.name })));
  if (!limits.length) return null;
  return { left: Math.min(...limits.map((l) => l.left)), title: limits.map((l) => `${l.name}: ${limitName(l.window)} ${l.left}% left`).join(' · ') };
}
function usagePill(key) {
  const u = usageLeft(key);
  return u && leftPill(u.left, `${u.left}% left`, u.title);
}

function usageBox(key, note) {
  const u = usage[usageKey(key)] && usage[usageKey(key)].value;
  return h('div', { class: 'sub' },
    h('h3', null, 'Usage left'),
    u ? usageGroups(key).map((g) => h('div', { class: 'uselimit' }, h('strong', null, g.name),
      g.limits.map((l) => h('span', { class: 'meta' }, leftPill(l.left, `${limitName(l.window)} ${l.left}%`), l.resetAt ? ` resets ${shortTime(l.resetAt)}` : '')))) : h('div', { class: 'meta' }, 'Not available'),
    note ? h('div', { class: 'meta' }, note) : null,
    h('div', { class: 'actions mt' }, h('button', { type: 'button', onclick: (e) => { e.target.disabled = true; loadUsage(usageKey(key)); } }, 'Refresh'),
      u ? h('span', { class: 'meta' }, 'as of ' + shortTime(u.at)) : null));
}
const noUsageBox = (text) => h('div', { class: 'sub' }, h('h3', null, 'Usage left'), h('div', { class: 'meta' }, text));

const updateCount = () => Object.values(toolVersions && toolVersions.tools || {}).filter((x) => x.updateAvailable).length;

function copyButton(text, label = 'Copy') {
  const b = h('button', { type: 'button' }, label);
  b.addEventListener('click', async () => { try { await navigator.clipboard.writeText(text); b.textContent = 'Copied'; } catch { b.textContent = 'Select & copy'; } });
  return b;
}

function field(label, control) { return h('div', null, h('label', null, label), control); }

/* ---------- login ---------- */
function renderLogin(message) {
  document.querySelector('dialog.insurance-detail')?.close();
  const user = h('input', { name: 'username', autocomplete: 'username', required: true, autofocus: true });
  const pass = h('input', { name: 'password', type: 'password', autocomplete: 'current-password', required: true });
  const remember = h('input', { type: 'checkbox', name: 'remember', checked: true });
  const form = h('form', { onsubmit: async (e) => {
    e.preventDefault();
    try { await api('/login', 'POST', { username: user.value, password: pass.value, remember: remember.checked }); await refresh(); notice = null; render(); }
    catch (err) { renderLogin(err.message); }
  } },
    h('h2', null, 'AJMCP Admin'),
    message ? h('div', { class: 'notice err' }, message) : null,
    h('div', { class: 'row' }, field('User', user)),
    h('div', { class: 'row' }, field('Password', pass)),
    h('label', { class: 'check' }, remember, ' Keep me signed in'),
    h('button', { class: 'primary', type: 'submit' }, 'Sign in'));
  app.replaceChildren(h('section', { class: 'card login' }, form));
}

/* ---------- sites ---------- */
async function loadModels(provider, datalist) {
  if (!isCli(provider) && provider !== 'ollama' && !state.keys[provider]?.set) { datalist.replaceChildren(); return; }
  if (!models[provider] || !models[provider].length) {
    try { models[provider] = await modelIds(provider); } catch { models[provider] = []; }
  }
  datalist.replaceChildren(...models[provider].map((m) => modelOption(provider, m)));
}

const kb = (chars) => chars >= 1000 ? Math.round(chars / 1000) + ' KB' : chars + ' chars';
const providerLabel = (p) => (PROVIDERS.find(([k]) => k === p) || [0, p])[1];
const SECTIONS = [['general', 'AI Behavior'], ['knowledge', 'Knowledge'], ['tests', 'Tests'], ['leads', 'Leads'], ['access', 'Access']];

// Tree selection: which site and which part of it is shown on the right.
let sel = { id: null, section: 'general', add: false };
const treeOpen = new Set();

function modelPicker(site) {
  const provider = h('select', null, ...PROVIDERS.map(([p, label]) => h('option', { value: p, selected: p === (site ? site.provider : 'anthropic') }, label)));
  const list = h('datalist', { id: 'models-' + (site ? site.id : 'new') });
  const model = h('input', { value: site ? site.model : '', list: list.id, placeholder: blankModel(state.defaults[provider.value]) });
  const refreshList = () => {
    model.placeholder = blankModel(state.defaults[provider.value]);
    return loadModels(provider.value, list);
  };
  provider.addEventListener('change', refreshList);
  model.addEventListener('focus', refreshList, { once: true });
  return { provider, model, list };
}

/* ---------- right-hand panels ---------- */
function generalPanel(site) {
  const { provider, model, list } = modelPicker(site);
  const prompt = h('textarea', { rows: 8 });
  prompt.value = site.systemPrompt;
  // Routing: what this assistant handles (shown to the assistants that can pass customers to it) and who it may pass to.
  const routeLabel = h('input', { value: site.routeLabel || '', placeholder: 'What it handles, e.g. NC LLC Agents: registered agent, LLC formation' });
  const internal = h('input', { type: 'checkbox', checked: site.internal || null });
  const others = site.internal ? [] : state.sites.filter((s) => s.id !== site.id && !s.internal);
  const boxes = others.map((o) => ({ id: o.id, box: h('input', { type: 'checkbox', checked: (site.transferTargets || []).includes(o.id) || null }) }));
  return [
    h('div', { class: 'row' }, field('Provider', provider), field('Model', model), list),
    h('div', null, h('label', null, 'Instructions (system prompt)'), prompt),
    h('div', { class: 'mt' }, field('What this assistant handles', routeLabel)),
    h('label', { class: 'check' }, internal, ' Internal tasks only (no chat, texts or leads)'),
    others.length ? h('div', { class: 'mt' }, h('label', null, 'Can transfer customers to'),
      h('div', { class: 'meta' }, 'Text messages only. The AI asks the server to move a customer; the server checks this list.'),
      ...boxes.map(({ id, box }) => h('label', { class: 'check' }, box, ' ' + id))) : null,
    h('div', { class: 'actions mt' },
      h('button', { class: 'primary', type: 'button', onclick: () => run(() => api('/sites/' + site.id, 'PUT', { provider: provider.value, model: model.value, systemPrompt: prompt.value, routeLabel: routeLabel.value, internal: internal.checked, ...(site.internal ? {} : { transferTargets: boxes.filter((b) => b.box.checked).map((b) => b.id) }) }).then(refresh), 'Saved ' + site.id) }, 'Save'))
  ];
}

function knowledgePanel(site) {
  const strict = h('input', { type: 'checkbox', checked: site.strict || null });
  const fallback = h('input', { value: site.fallback, placeholder: 'Reply when the answer is not in the knowledge' });
  const title = h('input', { placeholder: 'Title (e.g. Pricing, FAQ, Services)' });
  const text = h('textarea', { placeholder: 'Paste text here, or choose a .txt / .md / .csv / .json file', rows: 6 });
  const file = h('input', { type: 'file', multiple: true, accept: '.txt,.md,.markdown,.csv,.json,.html,.htm,text/*' });
  // Several files selected: each becomes its own document (title = first line if short, else file name).
  let batch = [];
  file.addEventListener('change', async () => {
    const picked = [...file.files];
    batch = [];
    if (!picked.length) return;
    if (picked.some((f) => f.size > 1_000_000)) { notice = { kind: 'err', text: 'file too large (1 MB max)' }; render(); return; }
    if (picked.length === 1) {
      text.value = await picked[0].text();
      if (!title.value) title.value = picked[0].name.replace(/\.[^.]+$/, '');
      return;
    }
    for (const f of picked) {
      const raw = (await f.text()).replace(/^\uFEFF/, '').trim();
      const nl = raw.indexOf('\n');
      const first = (nl < 0 ? raw : raw.slice(0, nl)).trim();
      const useFirst = nl > 0 && first.length > 0 && first.length <= 80;
      batch.push({ title: useFirst ? first : f.name.replace(/\.[^.]+$/, ''), text: useFirst ? raw.slice(nl + 1).trim() : raw });
    }
    title.value = '';
    text.value = `${batch.length} files ready:\n` + batch.map((d) => '• ' + d.title).join('\n') + '\n\nClick Add document to add them all.';
  });
  const question = h('input', { placeholder: 'Try a visitor question', onkeydown: (e) => { if (e.key === 'Enter') askBtn.click(); } });
  const busy = testRun && testRun.siteId === site.id && !testRun.endedAt;
  const askBtn = h('button', { type: 'button', class: 'primary', disabled: busy || null, onclick: () => askTest(site, question.value.trim()) }, busy ? 'Asking…' : 'Ask');
  const docs = site.knowledge.length
    ? site.knowledge.map((d) => h('div', { class: 'doc' },
        h('span', { class: 'grow' }, d.title), h('span', { class: 'meta' }, kb(d.chars)),
        h('button', { class: 'danger', type: 'button', onclick: async () => {
          if (!confirm(`Remove "${d.title}"?`)) return;
          await run(() => api('/sites/' + site.id + '/knowledge/' + d.id, 'DELETE').then(refresh), 'Removed ' + d.title);
        } }, 'Remove')))
    : [h('div', { class: 'empty' }, 'No documents yet.')];
  const testBox = h('div', { id: 'test-box' });
  paintTest(testBox, site.id);
  const left = h('div', { class: 'kn-docs' },
    h('h3', null, 'Documents ', h('span', { class: 'pill' }, `${site.knowledge.length} docs · ${kb(site.knowledgeChars)}`)),
    ...docs);
  const right = h('div', { class: 'kn-side' },
    h('h3', null, 'Add documents'),
    h('div', { class: 'row' }, field('Files (select several)', file), field('Title (single file or pasted text)', title)),
    text,
    h('div', { class: 'actions mt' },
      h('button', { type: 'button', onclick: () => {
        if (batch.length) {
          const docsToAdd = batch;
          run(async () => { for (const d of docsToAdd) await api('/sites/' + site.id + '/knowledge', 'POST', d); await refresh(); }, `Added ${docsToAdd.length} documents`);
          return;
        }
        if (!title.value.trim() || !text.value.trim()) { notice = { kind: 'err', text: 'title and text are required' }; render(); return; }
        run(() => api('/sites/' + site.id + '/knowledge', 'POST', { title: title.value, text: text.value }).then(refresh), 'Added ' + title.value.trim());
      } }, 'Add')),
    h('h3', { class: 'mt' }, 'Behavior'),
    h('label', { class: 'check' }, strict, ' Answer only from this knowledge'),
    h('div', { class: 'actions mt' },
      h('div', { class: 'grow' }, fallback),
      h('button', { class: 'primary', type: 'button', onclick: () => run(() => api('/sites/' + site.id, 'PUT', { strict: strict.checked, fallback: fallback.value }).then(refresh), 'Saved ' + site.id) }, 'Save')),
    h('h3', { class: 'mt' }, 'Try it'),
    h('div', { class: 'actions' }, h('div', { class: 'grow' }, question), askBtn),
    testBox);
  return [h('div', { class: 'kn' }, left, right)];
}

/* ---------- "Try it" with a live timer; the answer shows right under the button ---------- */
let testRun = null;   // { siteId, question, startedAt, endedAt?, ok?, reply?, error? }
let testTimer = null;
const secs = (ms) => (ms / 1000).toFixed(ms < 10000 ? 1 : 0) + 's';

function paintTest(box, siteId) {
  box.replaceChildren();
  if (!testRun || testRun.siteId !== siteId) return;
  const done = !!testRun.endedAt;
  if (!done) {
    box.append(h('div', { class: 'testbox run' }, h('span', { class: 'spin' }), ` Thinking… ${secs(Date.now() - testRun.startedAt)}`, h('div', { class: 'meta' }, 'Q: ' + testRun.question)));
    return;
  }
  const took = secs(testRun.endedAt - testRun.startedAt);
  box.append(h('div', { class: 'testbox ' + (testRun.ok ? 'ok' : 'err') },
    h('div', { class: 'meta' }, `Q: ${testRun.question} · ${testRun.ok ? 'answered' : 'failed'} in ${took}`),
    h('div', { class: 'reply' }, testRun.ok ? testRun.reply : words(testRun.error))));
}

async function askTest(site, q) {
  if (!q) return;
  clearInterval(testTimer);
  testRun = { siteId: site.id, question: q, startedAt: Date.now() };
  const tick = () => { const b = document.getElementById('test-box'); if (b) paintTest(b, site.id); };
  render();
  testTimer = setInterval(tick, 200);
  try {
    const r = await api('/sites/' + site.id + '/test', 'POST', { question: q });
    testRun = { ...testRun, endedAt: Date.now(), ok: !!r.ok, reply: r.reply, error: r.error };
  } catch (e) {
    testRun = { ...testRun, endedAt: Date.now(), ok: false, error: e.message };
  } finally {
    clearInterval(testTimer); testTimer = null;
  }
  try { await refresh(); } catch { /* signed out */ }
  if (state) render();
}

/* ---------- Tests: upload a test-texts file; Expected is filled in, Actual waits for Ask ---------- */
// Accepts the ChatGPT format:  1. Customer: "text"  /  Expected: what should happen.  (also "Q:" and unnumbered blocks)
function parseTests(raw) {
  const text = String(raw).replace(/\r\n/g, '\n').replace(/^﻿/, '');
  let blocks = text.split(/\n(?=\s*\d+[.)]\s)/).map((b) => (/^\s*\d+[.)]\s*([\s\S]*)$/.exec(b.trim()) || [])[1]).filter(Boolean);
  if (!blocks.length) blocks = text.split(/\n\s*\n/).filter((b) => /expected\s*:/i.test(b));
  const out = [];
  for (const body of blocks) {
    const m = /(^|\n)\s*Expected\s*:\s*/i.exec(body);
    const q = (m ? body.slice(0, m.index) : body).replace(/^\s*(Customer|Q|Question|Text)\s*:\s*/i, '').trim().replace(/^["“”']+|["“”']+$/g, '').trim();
    const expected = m ? body.slice(m.index + m[0].length).replace(/\s+/g, ' ').trim() : '';
    if (q) out.push({ question: q, expected });
  }
  return out;
}

const testResults = {};   // 'site:testId' -> { sid, tid, startedAt, endedAt?, ok?, reply?, error? }
let testsTicker = null;
const actId = (sid, tid) => `act-${sid}-${tid}`;

function fillActual(el, r) {
  el.replaceChildren();
  el.className = 'tt-actual ' + (!r ? 'idle' : !r.endedAt ? 'run' : r.ok ? 'ok' : 'err');
  if (!r) { el.append('Waiting — click Ask'); return; }
  if (!r.endedAt) { el.append(h('span', { class: 'spin' }), ` Thinking… ${secs(Date.now() - r.startedAt)}`); return; }
  el.append(h('div', { class: 'meta' }, `${r.ok ? 'Answered' : 'Failed'} in ${secs(r.endedAt - r.startedAt)}`), h('div', { class: 'reply' }, r.ok ? r.reply : words(r.error)));
}
function repaintActual(r) { const el = document.getElementById(actId(r.sid, r.tid)); if (el) fillActual(el, r); }
function ensureTicker() {
  if (testsTicker) return;
  testsTicker = setInterval(() => {
    const running = Object.values(testResults).filter((r) => !r.endedAt);
    running.forEach(repaintActual);
    if (!running.length) { clearInterval(testsTicker); testsTicker = null; }
  }, 200);
}
async function askTestRow(site, t) {
  const key = `${site.id}:${t.id}`;
  if (testResults[key] && !testResults[key].endedAt) return;
  const r = (testResults[key] = { sid: site.id, tid: t.id, startedAt: Date.now() });
  repaintActual(r); ensureTicker();
  try {
    const out = await api('/sites/' + site.id + '/test', 'POST', { question: t.question });
    Object.assign(r, { endedAt: Date.now(), ok: !!out.ok, reply: out.reply, error: out.error });
  } catch (e) { Object.assign(r, { endedAt: Date.now(), ok: false, error: e.message }); }
  repaintActual(r);
}

function testsPanel(site) {
  const tests = site.tests || [];
  const file = h('input', { type: 'file', accept: '.txt,.md,text/*' });
  file.addEventListener('change', async () => {
    const f = file.files[0];
    if (!f) return;
    if (f.size > 200_000) { notice = { kind: 'err', text: 'file too large (200 KB max)' }; render(); return; }
    const parsed = parseTests(await f.text());
    if (!parsed.length) { notice = { kind: 'err', text: 'no tests found: use "1. Customer: … / Expected: …"' }; render(); return; }
    if (parsed.length > 30) { notice = { kind: 'err', text: `${parsed.length} tests found, 30 max` }; render(); return; }
    Object.keys(testResults).filter((k) => k.startsWith(site.id + ':')).forEach((k) => delete testResults[k]);
    run(() => api('/sites/' + site.id, 'PUT', { tests: parsed }).then(refresh), `Loaded ${parsed.length} tests`);
  });
  const rows = tests.length ? tests.map((t) => {
    const actual = h('div', { id: actId(site.id, t.id) });
    fillActual(actual, testResults[`${site.id}:${t.id}`]);
    return h('div', { class: 'tt-row' },
      h('div', { class: 'tt-q' }, h('span', { class: 'tt-n' }, t.id), h('span', { class: 'grow' }, t.question),
        h('button', { type: 'button', class: 'primary', onclick: () => askTestRow(site, t) }, 'Ask')),
      h('div', { class: 'tt-cols' },
        h('div', null, h('div', { class: 'meta' }, 'Expected'), h('div', { class: 'tt-expected' }, t.expected || '—')),
        h('div', null, h('div', { class: 'meta' }, 'Actual'), actual)));
  }) : [h('div', { class: 'empty' }, 'No tests yet. Upload a test-texts file.')];
  return [
    h('h3', null, 'Test texts ', h('span', { class: 'pill' }, `${tests.length} tests`)),
    h('div', { class: 'actions' }, h('div', { class: 'grow' }, file),
      h('button', { type: 'button', disabled: tests.length ? null : true, onclick: async () => { for (const t of tests) await askTestRow(site, t); } }, 'Ask all'),
      h('button', { class: 'danger', type: 'button', disabled: tests.length ? null : true, onclick: async () => {
        if (!confirm('Remove all tests for ' + site.id + '?')) return;
        Object.keys(testResults).filter((k) => k.startsWith(site.id + ':')).forEach((k) => delete testResults[k]);
        await run(() => api('/sites/' + site.id, 'PUT', { tests: [] }).then(refresh), 'Tests removed');
      } }, 'Remove all')),
    ...rows
  ];
}

function leadsPanel(site) {
  const capture = h('input', { type: 'checkbox', checked: site.leadCapture || null });
  const instructions = h('textarea', { rows: 6, placeholder: 'How to qualify visitors for this website (who to ask what, which services, when to offer a follow-up)…' });
  instructions.value = site.leadInstructions;
  return [
    h('div', { class: 'meta' }, 'The AI asks permission, then hands the lead to the website\'s AJMCP plugin, which saves it in AJCore. Leads are listed in WordPress under AJMCP → Leads.'),
    h('label', { class: 'check mt' }, capture, ' Capture leads from this chat'),
    h('div', { class: 'mt' }, h('label', null, 'Qualification instructions'), instructions),
    h('div', { class: 'actions mt' },
      h('button', { class: 'primary', type: 'button', onclick: () => run(() => api('/sites/' + site.id, 'PUT', { leadCapture: capture.checked, leadInstructions: instructions.value }).then(refresh), 'Saved ' + site.id) }, 'Save'))
  ];
}

function accessPanel(site) {
  const s = site.stats;
  return [
    h('div', { class: 'facts' },
      h('div', null, h('label', null, 'Server URL'), h('code', null, location.origin)),
      h('div', null, h('label', null, 'Assistant id'), h('code', null, site.id)),
      h('div', null, h('label', null, 'Token'), h('code', null, '…' + (site.tokenHint || '????'))),
      h('div', null, h('label', null, 'Since last restart'), h('span', null, s.requests ? `${s.requests} requests · ${s.errors} errors` + (s.lastErrorCode ? ` · last: ${s.lastErrorCode}` : '') : 'no requests yet'))),
    h('h3', { class: 'mt' }, 'Access tokens'),
    h('div', { class: 'meta' }, 'Each system that talks to this assistant (AJOps, a website) can have its own token, so one can be revoked without touching the others.'),
    h('div', { class: 'doc' }, h('span', { class: 'grow' }, 'Primary token'), h('span', { class: 'meta' }, '…' + (site.tokenHint || '????'))),
    ...(site.tokens || []).map((t) => h('div', { class: 'doc' },
      h('span', { class: 'grow' }, t.label), h('span', { class: 'meta' }, '…' + (t.hint || '????')),
      h('button', { class: 'danger', type: 'button', onclick: async () => {
        if (!confirm(`Revoke the "${t.label}" token? Whatever uses it stops working immediately.`)) return;
        await run(() => api('/sites/' + site.id + '/tokens/' + t.id, 'DELETE').then(refresh), 'Revoked ' + t.label);
      } }, 'Revoke'))),
    (() => {
      const label = h('input', { placeholder: 'Name (e.g. AJOps)' });
      return h('div', { class: 'actions mt' }, label, h('button', { type: 'button', onclick: () => {
        if (!label.value.trim()) { notice = { kind: 'err', text: 'give the token a name' }; render(); return; }
        run(async () => { const r = await api('/sites/' + site.id + '/tokens', 'POST', { label: label.value.trim() }); notice = { kind: 'ok', text: `Token "${r.label}" for ${site.id} (shown once):`, secret: r.token }; await refresh(); });
      } }, 'Add token'));
    })(),
    h('div', { class: 'actions mt' },
      h('button', { class: 'primary', type: 'button', onclick: () => run(async () => {
        const r = await api('/sites/' + site.id + '/test', 'POST');
        notice = r.ok ? { kind: 'ok', text: `${site.id}: model replied “${r.reply}” (${r.model})${r.fallback ? ` · fallback used, failed: ${words(r.fallback)}` : ''}` } : { kind: 'err', text: `${site.id}: test failed — ${words(r.error)}${r.detail ? ' — ' + r.detail : ''}` };
        await refresh();
      }) }, 'Test'),
      h('button', { type: 'button', onclick: () => run(() => api('/sites/' + site.id, 'PUT', { disabled: !site.disabled }).then(refresh), (site.disabled ? 'Enabled ' : 'Disabled ') + site.id) }, site.disabled ? 'Enable' : 'Disable'),
      h('button', { type: 'button', onclick: async () => {
        if (!confirm(`Rotate token for ${site.id}? The current token stops working.`)) return;
        await run(async () => { const r = await api('/sites/' + site.id + '/rotate', 'POST'); notice = { kind: 'ok', text: `New token for ${site.id} (shown once):`, secret: r.token }; await refresh(); });
      } }, 'Rotate token'),
      h('button', { class: 'danger', type: 'button', onclick: async () => {
        if (!confirm(`Delete assistant ${site.id}? Its token stops working immediately.`)) return;
        sel = { id: null, section: 'general', add: false };
        await run(() => api('/sites/' + site.id, 'DELETE').then(refresh), 'Deleted ' + site.id);
      } }, 'Delete'))
  ];
}

function addPanel() {
  const id = h('input', { placeholder: 'assistant-id', pattern: '[a-z0-9][a-z0-9_\\-]{1,63}', required: true });
  const { provider, model, list } = modelPicker(null);
  const prompt = h('textarea', { placeholder: 'Instructions (optional, can be added later)', rows: 5 });
  return [h('form', { onsubmit: (e) => {
    e.preventDefault();
    run(async () => {
      const r = await api('/sites', 'POST', { id: id.value.trim(), provider: provider.value, model: model.value.trim(), systemPrompt: prompt.value });
      sel = { id: r.site.id, section: 'access', add: false };
      treeOpen.add(r.site.id);
      notice = { kind: 'ok', text: `Assistant ${r.site.id} created. Token (shown once):`, secret: r.token };
      await refresh();
    });
  } },
    h('div', { class: 'row' }, field('Assistant id', id), field('Provider', provider), field('Model', model), list),
    h('div', null, prompt),
    h('div', { class: 'actions mt' }, h('button', { class: 'primary', type: 'submit', disabled: !state.storage || null }, 'Create assistant')))];
}

/* ---------- left-hand tree ---------- */
function treeNode(site) {
  const here = view === 'dashboard' && !sel.add && sel.id === site.id;
  const opened = treeOpen.has(site.id);
  return h('div', { class: 'tnode' },
    h('button', { type: 'button', class: 'tparent' + (here ? ' on' : ''), onclick: () => {
      if (here && opened) treeOpen.delete(site.id); else treeOpen.add(site.id);
      sel = { id: site.id, section: here ? sel.section : 'general', add: false };
      go('dashboard');
    } },
      h('span', { class: 'caret' }, opened ? '▾' : '▸'),
      h('span', { class: 'dot tone-' + site.provider + (site.disabled ? ' off' : '') }),
      h('span', { class: 'tname', title: site.name || site.id }, site.id),
      site.assistantVersion ? h('span', { class: 'count', title: 'Assistant version' }, 'v' + site.assistantVersion) : null,
      site.internal ? h('span', { class: 'pill' }, 'internal') : null,
      site.disabled ? h('span', { class: 'pill off' }, 'off') : null),
    opened ? h('div', { class: 'tkids' }, SECTIONS.map(([key, label]) => h('button', { type: 'button', class: 'tchild' + (here && sel.section === key ? ' on' : ''), onclick: () => { sel = { id: site.id, section: key, add: false }; go('dashboard'); } },
      label, key === 'knowledge' && site.knowledge.length ? h('span', { class: 'count' }, site.knowledge.length) : key === 'tests' && (site.tests || []).length ? h('span', { class: 'count' }, site.tests.length) : null))) : null);
}

// how: a hint string, or steps [[text, command?], …]; each command gets a Copy button.
function howView(how) {
  if (!Array.isArray(how)) return h('div', { class: 'meta' }, how);
  return h('ol', { class: 'steps' }, how.map(([text, cmd]) => h('li', null, text,
    cmd ? h('div', { class: 'cmdrow' }, h('code', { class: 'command' }, cmd), copyButton(cmd)) : null)));
}

// pasteAlt: put the paste box behind a collapsed fallback (logins that are best done inside the pod).
const testButton = (name, label) => h('button', { type: 'button', onclick: () => run(async () => {
  const r = await api('/cli/' + name + '/test', 'POST');
  await refresh(); // the fallback order shows what the test found
  notice = r.ok ? { kind: 'ok', text: `${label}: replied “${r.reply}”` } : { kind: 'err', text: `${label}: test failed — ${words(r.error)}${r.detail ? ' — ' + r.detail : ''}` };
}) }, 'Test');

function cliRow(name, label, how, field, pasteAlt) {
  const info = cli && cli[name];
  const isToken = ['claudeToken', 'copilotToken', 'museToken'].includes(field);
  const input = h(isToken ? 'input' : 'textarea', isToken
    ? { type: 'password', autocomplete: 'off', placeholder: 'Paste token' } : { placeholder: field === 'agyAuth' ? 'Paste oauth token file' : 'Paste auth.json' });
  const status = !info ? h('span', { class: 'pill bad' }, 'unavailable')
    : !info.version ? h('span', { class: 'pill bad' }, 'not installed')
    : h('span', { class: 'pill ' + (info.loggedIn ? 'on' : 'off') }, info.version);
  const instructions = info && info.loggedIn
    ? h('details', { class: 'inline-help' }, h('summary', null, 'Login instructions'), howView(how))
    : howView(how);
  return h('div', { class: 'sub' },
    h('h3', null, label, status),
    instructions,
    (() => {
      const save = h('button', { type: 'button', onclick: () => {
        if (!input.value.trim()) { notice = { kind: 'err', text: 'paste the login first' }; render(); return; }
        run(async () => { cli = await api('/cli', 'PUT', { [field]: input.value.trim() }); }, label + ' login saved');
      } }, 'Save login');
      return pasteAlt
        ? h('details', { class: 'inline-help mt' }, h('summary', null, pasteAlt), h('div', { class: 'row mt' }, input), save)
        : h('div', null, h('div', { class: 'row mt' }, input), save);
    })(),
    h('div', { class: 'actions mt' },
      testButton(name, label),
      isToken && info && info.tokenSet ? h('button', { class: 'danger', type: 'button', onclick: () => run(async () => { cli = await api('/cli', 'PUT', { [field]: null }); }, label + ' token removed') }, 'Remove') : null));
}

/* ---------- keys / password ---------- */
function keyRow(provider, label) {
  const info = state.keys[provider];
  const input = h('input', { type: 'password', autocomplete: 'off', placeholder: info.set ? 'Replace key' : 'Paste key' });
  return h('div', { class: 'sub' },
    h('h3', null, label, h('span', { class: 'pill ' + (info.set ? 'on' : 'off') }, info.set ? `set …${info.hint} (${info.source})` : 'not set')),
    h('div', { class: 'row' }, input),
    h('div', { class: 'actions' },
      h('button', { type: 'button', onclick: () => {
        if (!input.value.trim()) { notice = { kind: 'err', text: 'enter a key first' }; render(); return; }
        run(async () => { await api('/keys', 'PUT', { [provider]: input.value.trim() }); delete models[provider]; if (provider === 'nvidia') Object.assign(nv, { info: null, test: null, error: '' }); await refresh(); }, label + ' key saved');
      } }, 'Save'),
      info.source === 'admin' ? h('button', { class: 'danger', type: 'button', onclick: () => run(async () => { await api('/keys', 'PUT', { [provider]: null }); delete models[provider]; if (provider === 'nvidia') Object.assign(nv, { info: null, test: null, error: '' }); await refresh(); }, label + ' key removed') }, 'Remove') : null));
}

function passwordForm() {
  const current = h('input', { type: 'password', autocomplete: 'current-password', required: true });
  const next = h('input', { type: 'password', autocomplete: 'new-password', minlength: 12, required: true });
  return h('form', { onsubmit: (e) => {
    e.preventDefault();
    run(async () => { await api('/password', 'POST', { current: current.value, next: next.value }); }, 'Password changed');
  } },
    h('div', { class: 'row' }, field('Current password', current), field('New password (12+ chars)', next)),
    h('button', { type: 'submit' }, 'Change password'));
}

/* ---------- main ---------- */
/* ---------- master switch: every assistant, chat, SMS, lead and agent job through one tool ---------- */
/** Only AIs that are signed in (or have a key) are offered; set the others up under AI Providers. Unknown status = offered. */
function isSetUp(key) {
  if (!key || key === 'ollama') return true;
  if (key === 'nvidia') return Boolean(state.keys.nvidia.set);
  return !(cli && cli[key]) || Boolean(cli[key].loggedIn);
}

// Update only the switch so an automatic promotion cannot clear unsaved provider inputs.
setInterval(async () => {
  const bar = app.querySelector('.controls .master');
  const before = state?.master;
  if (!before || !bar || document.hidden || bar.querySelector('input:focus, select:focus, .slot-picked')) return;
  try {
    const latest = await api('/master');
    if (state?.master !== before || !bar.isConnected || bar.querySelector('input:focus, select:focus, .slot-picked')) return;
    if (JSON.stringify(before) === JSON.stringify(latest)) return;
    state.master = latest;
    for (const [key, value] of Object.entries(latest.usage || {})) usage[key] = { value, tried: Date.now() };
    app.querySelector('.quickbar')?.replaceWith(quickStatus());
    bar.replaceWith(masterBar());
    app.querySelectorAll('[data-master-rank]').forEach(el => el.replaceWith(providerRank(el.dataset.masterRank)));
  } catch { /* retry on the next refresh */ }
}, 30000);

function masterBar() {
  const m = state.master || { provider: '', models: {}, sites: [] };
  const saveMaster = (provider, mm, text) => run(async () => { state.master = await api('/master', 'PUT', { provider, models: mm }); await refresh(); }, text);
  const expanded = openSection === 'master';
  const toggle = () => {
    openSection = expanded ? null : 'master';
    if (!expanded) closeTimeouts();
    const panel = masterBar();
    card.replaceWith(panel);
    panel.querySelector('.master-toggle').focus();
  };
  const { row, fields } = fallbackRow(m, expanded);
  const heading = h('button', { type: 'button', class: 'master-toggle', 'aria-expanded': String(expanded), onclick: toggle },
    h('strong', null, 'MASTER SWITCH'), expanded ? collapseLabel() : row);
  const card = h('section', { class: 'card master' + (m.provider ? ' is-on' : '') },
    h('div', { class: 'mhead' }, heading, expanded ? row : null));
  if (!expanded) return card;
  const kids = [];
  if (m.provider) {
    const providerKey = MASTER_PROVIDER[m.provider];
    const ready = m.provider === 'ollama' ? state.ollama && state.ollama.tunnelConnected : m.provider === 'nvidia' ? state.keys.nvidia.set : cli && cli[m.provider] && cli[m.provider].loggedIn;
    const readyText = ready ? 'Ready' : (m.provider === 'ollama' ? 'Disconnected' : m.provider === 'nvidia' ? 'API key needed' : 'Login needed');
    const pick = h('input', { list: 'mmodels', placeholder: blankModel(m.defaults[m.provider]), 'aria-label': 'Model', value: m.models[m.provider] || '' });
    const list = h('datalist', { id: 'mmodels' });
    if (models[providerKey]) choiceModels(m.provider).forEach((id) => list.append(modelOption(providerKey, id)));
    else modelIds(providerKey).then((ids) => { models[providerKey] = ids; if (state && !app.querySelector('.slot-picked')) render(); }).catch(() => { models[providerKey] = []; });
    // Saves as soon as a model is picked or typed (change fires on selection and on leaving the field).
    pick.addEventListener('change', () => { if (pick.value.trim() !== (m.models[m.provider] || '')) saveMaster(m.provider, { ...m.models, [m.provider]: pick.value.trim() }, 'Master model saved'); });
    const diff = (m.sites || []).filter((s) => s.own !== s.running);
    kids.push(h('div', { class: 'mmodel' }, h('span', { class: 'meta' }, 'Model'), pick, list, h('span', { class: 'pill ' + (ready ? 'on' : 'off') }, readyText), h('span', { class: 'meta' }, `${(m.sites || []).length} on ${m.label}` + (diff.length ? ` · ${diff.length} switched` : ''))));
  }
  card.append(...kids, fields);
  return card;
}

function masterOrder(m) {
  return [m.provider, ...(m.fallback || []).filter(key => key !== m.provider)];
}

/** Fallback order: 1 = what the switch is set to, then who takes over, in order. Every change saves at once. */
function fallbackRow(m, expanded) {
  const name = (key) => (MASTER_CHOICES.find(([k]) => k === key) || [0, key])[1];
  const live = masterOrder(m);
  const order = live.slice(1);
  const preferred = masterOrder(m.preferred || m);
  const save = (slots) => run(async () => {
    state.master = await api('/master', 'PUT', { provider: slots[0], models: m.models, fallback: slots.filter(Boolean) });
    await refresh();
  }, 'Preferred order saved');
  const status = (key) => {
    const bad = m.health && m.health[key];
    if (bad) {
      const until = new Date(bad.until);
      const today = until.toDateString() === new Date().toDateString();
      const back = until.toLocaleString([], { ...(today ? {} : { month: 'short', day: 'numeric' }), hour: 'numeric', minute: '2-digit' });
      return h('span', { class: 'pill bad', title: `Skipped until ${until.toLocaleString()}. A passed test in AI Providers ends this sooner.` },
        bad.code === 'cli_usage_limit' ? `out of usage · back ${back}` : words(bad.code));
    }
    return m.ready && !m.ready[key] ? h('span', { class: 'pill off', title: 'Skipped until it is set up in AI Providers' }, 'not set up') : [usagePill(key), key === 'nvidia' && m.nvidiaBackup ? h('span', { class: 'meta', title: 'NVIDIA limits each model by itself' }, `at its limit: ${m.nvidiaBackup}`) : null];
  };
  // Model of a fallback step; the main AI's model has its own field above. The list loads on first focus.
  const modelBox = (key) => {
    const provider = MASTER_PROVIDER[key];
    const list = h('datalist', { id: 'fbmodels-' + key });
    const pick = h('input', { class: 'fbmodel', list: 'fbmodels-' + key, placeholder: blankModel(m.defaults[key]), 'aria-label': `${name(key)} model`, title: m.models[key] || blankModel(m.defaults[key]), value: m.models[key] || '' });
    const fill = () => list.replaceChildren(...choiceModels(key).map((id) => modelOption(provider, id)));
    fill();
    pick.addEventListener('focus', async () => {
      if (models[provider] && models[provider].length) return;
      try { models[provider] = await modelIds(provider); fill(); } catch { /* a model id can still be typed */ }
    });
    pick.addEventListener('change', () => {
      const value = pick.value.trim();
      if (value !== (m.models[key] || '')) run(async () => { state.master = await api('/master', 'PUT', { provider: m.provider, models: { ...m.models, [key]: value } }); await refresh(); }, `${name(key)} model saved`);
    });
    return [pick, list];
  };
  if (!expanded) return { row: h('span', { class: 'seg' }, live.map((key, i) =>
    h('span', { class: i ? 'ranked' : 'on' }, (i + 1) + ' ' + name(key)))) };

  const rest = MASTER_CHOICES.filter(([key]) => key && !preferred.includes(key) && !m.disabled?.includes(key) && isSetUp(key));
  const row = h('div', { class: 'master-slots' });
  const temporary = preferred.join() !== live.join();
  if (temporary) row.append(h('strong', { class: 'meta' }, 'Preferred'));
  let picked = null;
  const clear = () => {
    picked = null;
    row.querySelectorAll('.slot-picked,.drop-here').forEach(el => el.classList.remove('slot-picked', 'drop-here'));
  };
  const place = (index) => {
    const key = picked;
    clear();
    if (!key || preferred[index] === key) return;
    const next = preferred.filter(p => p !== key);
    if (!index && !next[0]) next.shift(); // replace Per assistant
    next.splice(index, 0, key);
    save(next);
  };
  function slot(key, index) {
    const ranked = index >= 0;
    const empty = key === null;
    const box = h('span', { class: 'master-slot' + (ranked ? '' : ' spare') });
    const pick = () => { clear(); picked = key; box.classList.add('slot-picked'); };
    const label = h('button', { type: 'button', class: 'slot-label', draggable: key ? 'true' : 'false',
      title: empty ? 'Drop a provider here' : key ? 'Drag or select ' + name(key) + ', then choose a slot' : 'Drop a provider here to enable the switch',
      onclick: () => {
        if (picked && ranked) place(index);
        else if (picked === key) clear();
        else if (key) pick();
      },
      ondragstart: e => {
        if (!key) return;
        pick();
        e.dataTransfer.effectAllowed = 'move';
        e.dataTransfer.setData('text/plain', key);
      },
      ondragend: clear
    }, ranked ? h('b', null, String(index + 1)) : null, empty ? 'Drop here' : name(key));
    box.append(label);
    if (ranked) {
      box.addEventListener('dragover', e => {
        if (!picked) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = 'move';
        box.classList.add('drop-here');
      });
      box.addEventListener('dragleave', e => { if (!box.contains(e.relatedTarget)) box.classList.remove('drop-here'); });
      box.addEventListener('drop', e => { e.preventDefault(); place(index); });
    }
    if (index > 0 && !empty) box.append(h('button', { type: 'button', class: 'fbtn', title: 'Remove ' + name(key),
      onclick: () => save(preferred.filter(p => p !== key)) }, '×'));
    if (!ranked) box.append(h('button', { type: 'button', class: 'fbtn', title: 'Add ' + name(key),
      onclick: () => save([...preferred, key]) }, '+'));
    row.append(box);
  }
  preferred.forEach(slot);
  if (rest.length) slot(null, preferred.length);
  if (preferred[0]) row.append(h('button', { type: 'button', class: 'per-assistant', onclick: () => save(['', ...preferred]) }, 'Per assistant'));
  rest.forEach(([key]) => slot(key, -1));
  if (temporary) row.append(h('span', { class: 'live-order' }, 'Live · ' + live.map((key, i) => (i + 1) + ' ' + name(key)).join(' · ')));
  const fields = h('div', { class: 'fborder' },
    m.provider ? status(m.provider) : null,
    order.length ? h('span', { class: 'meta' }, 'Fallback models') : null,
    order.map((key, i) => h('label', { class: 'fbstep' }, h('b', null, String(i + 2)), name(key), modelBox(key), status(key))));
  return { row, fields };
}

function quickStatus() {
  const total = state.sites.reduce((n, x) => n + x.stats.requests, 0);
  const errors = state.sites.reduce((n, x) => n + x.stats.errors, 0);
  const active = state.sites.filter((x) => !x.disabled).length;
  const keys = ['anthropic', 'openai', 'nvidia'].filter((p) => state.keys[p].set).length;
  const button = (label, value, ready, action, title) => h('button', { type: 'button', class: 'quick' + (ready === false ? ' warn' : ''), onclick: action, title },
    ready == null ? null : h('span', { class: 'qdot ' + (ready ? 'ok' : 'no') }),
    h('span', { class: 'qlabel' }, label), value == null ? null : h('strong', null, value));
  const provider = (label, key, info, name) => {
    const u = info && info.loggedIn && name ? usageLeft(name) : null;
    return button(label, u ? `${u.left}%` : null, Boolean(info && info.loggedIn), () => { vendor = key; go('providers'); }, u ? u.title : info && info.loggedIn ? `${label} ready` : `${label} login needed`);
  };
  return h('nav', { class: 'quickbar', 'aria-label': 'System status' },
    button('Assistants', `${active}/${state.sites.length}`, null, () => { sel.add = false; go('dashboard'); }),
    button('Requests', total, null, () => { activity.problems = false; setRailOpen(true); loadActivity(); }),
    button('Errors', errors, errors === 0, () => { activity.problems = true; setRailOpen(true); loadActivity(); }),
    provider('Claude', 'anthropic', cli && cli.claude, 'claude'),
    provider('Codex', 'openai', cli && cli.codex, 'codex'),
    provider('Antigravity Claude', 'google', cli && cli.antigravity, 'antigravity'),
    provider('Antigravity Gemini', 'gemini', cli && cli.gemini, 'gemini'),
    provider('Copilot', 'copilot', cli && cli.copilot),
    provider('Muse', 'muse', cli && cli.muse),
    provider('Freebuff', 'freebuff', freebuff && { loggedIn: freebuff.loggedIn }),
    button('API keys', `${keys}/3`, keys === 3, () => { vendor = 'openai'; go('providers'); }));
}

function sitesTab() {
  if (!sel.add && !state.sites.some((x) => x.id === sel.id)) {
    if (state.sites.length) { sel = { id: state.sites[0].id, section: 'general', add: false }; treeOpen.add(sel.id); }
    else sel = { id: null, section: 'general', add: true };
  }
  const site = state.sites.find((x) => x.id === sel.id);
  const tree = h('nav', { class: 'tree' },
    h('button', { type: 'button', class: 'tadd' + (view === 'dashboard' && sel.add ? ' on' : ''), onclick: () => { sel = { id: sel.id, section: sel.section, add: true }; go('dashboard'); } }, '+ Add assistant'),
    ...state.sites.map(treeNode),
    state.sites.length ? null : h('div', { class: 'empty' }, 'No assistants yet.'));
  const panel = view === 'smtp' ? smtpView() : view === 'providers' ? providersView() : view === 'connections' ? connectionsView() : view === 'github' ? githubView() : view === 'spam' ? spamView() : view === 'followups' ? followupsView() : view === 'actions' ? actionsView() : view === 'roadmap' ? roadmapView() : view === 'account' ? accountView() : sel.add ? [h('h2', null, 'Add assistant'), ...addPanel()]
    : [h('h2', null, h('span', { class: 'grow' }, `${site.id} · ${(SECTIONS.find(([k]) => k === sel.section) || [0, ''])[1]}`),
        h('span', { class: 'pill ' + (site.disabled ? 'off' : 'on') }, site.disabled ? 'disabled' : 'active'),
        h('span', { class: 'pill tone-' + site.provider }, providerLabel(site.provider))),
      ...(sel.section === 'knowledge' ? knowledgePanel(site) : sel.section === 'tests' ? testsPanel(site) : sel.section === 'leads' ? leadsPanel(site) : sel.section === 'access' ? accessPanel(site) : generalPanel(site))];
  return [h('div', { class: 'split' }, tree, h('section', { class: 'card panel' }, ...panel))];
}

let openSection = null; // Only one dashboard control can be expanded.

function closeMaster() {
  const master = app.querySelector('.controls .master');
  if (master && master.querySelector('.master-toggle[aria-expanded="true"]')) {
    const restoreFocus = master.contains(document.activeElement);
    const panel = masterBar();
    master.replaceWith(panel);
    if (restoreFocus) panel.querySelector('.master-toggle').focus();
  }
}

function closeTimeouts() {
  const timeouts = app.querySelector('.controls details.fold[open]');
  if (timeouts) {
    if (timeouts.contains(document.activeElement)) timeouts.querySelector('summary').focus();
    timeouts.open = false;
  }
}

function collapseLabel() {
  return h('span', { class: 'collapse-label' }, 'Collapse');
}

function collapsible(id, title, summary, ...children) {
  const d = h('details', { class: 'card fold', open: openSection === id },
    h('summary', null, h('span', { class: 'grow' }, title), summary, collapseLabel()), ...children);
  d.addEventListener('toggle', () => {
    if (!d.isConnected) return;
    if (d.open) {
      openSection = id;
      closeMaster();
    } else if (openSection === id) {
      openSection = null;
    }
  });
  return d;
}

/* ---------- timeouts: per model (or per provider), blank = default ---------- */
let tdraft = null;
function timeoutsPanel() {
  const rows = tdraft || Object.entries(state.timeouts || {}).map(([k, v]) => [k, String(v)]);
  const list = h('datalist', { id: 'tkeys' }, [...PROVIDERS.map(([k]) => k), ...Object.values(models).flat()].map((k) => h('option', { value: k })));
  const inputs = rows.map(([k, v]) => [h('input', { list: 'tkeys', 'aria-label': 'Model or provider', placeholder: 'Model or provider (e.g. ollama)', value: k }), h('input', { type: 'number', min: 5, max: 600, 'aria-label': 'Timeout in seconds', placeholder: 'sec', value: v })]);
  const collect = () => inputs.map(([a, b]) => [a.value.trim(), b.value.trim()]);
  const set = Object.entries(state.timeouts || {});
  return collapsible('timeouts', 'Timeouts',
    h('span', { class: 'sum' }, set.length ? h('span', { class: 'pill on', title: set.map(([k, v]) => `${k} ${v}s`).join(', ') }, String(set.length)) : h('span', { class: 'meta' }, 'defaults')),
    h('div', { class: 'sub' }, list,
      ...inputs.map(([a, b], i) => h('div', { class: 'mrow' }, a, b, h('button', { type: 'button', class: 'danger', onclick: () => { const c = collect(); c.splice(i, 1); tdraft = c; render(); } }, 'Remove'))),
      h('div', { class: 'actions mt' },
        h('button', { type: 'button', onclick: () => { tdraft = [...collect(), ['', '']]; render(); } }, 'Add'),
        h('button', { type: 'button', onclick: () => run(async () => {
          const out = {};
          for (const [k, v] of collect()) if (k) out[k] = Number(v);
          await api('/timeouts', 'PUT', { timeouts: out }); tdraft = null; await refresh();
        }, 'Timeouts saved') }, 'Save'))));
}

/* ---------- AI Providers: one entry per vendor; its subscription login, API key or connection on the right ---------- */
const VENDORS = [['openai', 'ChatGPT', 'OpenAI'], ['anthropic', 'Claude', 'Anthropic'], ['nvidia', 'NVIDIA NIM', 'NVIDIA'], ['google', 'Antigravity Claude', 'Google'], ['gemini', 'Antigravity Gemini', 'Google'], ['freebuff', 'Freebuff', 'Interactive CLI'], ['ollama', 'Ollama', 'Self-hosted'], ['copilot', 'GitHub Copilot', 'GitHub'], ['muse', 'Muse', 'Meta']];
let vendor = 'openai';
const masterKey = key => ({ openai: 'codex', anthropic: 'claude', google: 'antigravity' })[key] || key;
const disabledForMaster = key => state.master.disabled?.includes(masterKey(key));

function providerRank(key) {
  const rank = masterOrder(state.master).indexOf(masterKey(key)) + 1;
  return h('span', { class: 'provider-rank' + (rank === 1 ? ' primary-rank' : ''),
    'data-master-rank': key, title: rank ? 'MASTER SWITCH · ' + rank : null }, rank ? String(rank) : null);
}

function providerSwitch(key) {
  if (key === 'freebuff') return null;
  const disabled = !!disabledForMaster(key);
  return h('button', {
    type: 'button', role: 'switch', 'aria-label': 'AI master routing', 'aria-checked': String(!disabled),
    style: 'min-height:44px;padding:10px 20px;font-weight:700;font-size:15px;color:white;background:' + (disabled ? '#a32b30' : '#08764b'),
    onclick: () => run(async () => {
      await api('/master', 'PUT', { toggle: { key: masterKey(key), enabled: disabled } });
      await refresh();
    })
  }, disabled ? 'Master · Disabled' : 'Master · Enabled');
}
const cliTone = (i) => !i || !i.version ? 'bad' : i.loggedIn ? 'on' : 'off';

function vendorPills(key) {
  const sub = (name, label) => { const i = cli && cli[name]; return h('span', { class: 'pill ' + cliTone(i) }, label + (i && i.loggedIn ? ' ✓' : ' –')); };
  const apiKey = (p) => h('span', { class: 'pill ' + (state.keys[p].set ? 'on' : 'off') }, 'API key' + (state.keys[p].set ? ' ✓' : ' –'));
  if (key === 'openai') return [sub('codex', 'Subscription'), apiKey('openai')];
  if (key === 'anthropic') return [sub('claude', 'Subscription'), apiKey('anthropic')];
  if (key === 'nvidia') return [apiKey('nvidia')];
  if (key === 'google' || key === 'gemini') return [sub('antigravity', 'Subscription')];
  if (key === 'freebuff') return [h('span', { class: 'pill ' + (freebuff && freebuff.loggedIn ? 'on' : 'off') }, freebuff && freebuff.loggedIn ? 'Ready' : 'Login needed')];
  if (key === 'copilot') return [sub('copilot', 'Token')];
  if (key === 'muse') return [sub('muse', 'API key')];
  const o = state.ollama || {};
  return [h('span', { class: 'pill ' + (o.tunnelConnected ? 'on' : 'off') }, o.tunnelConnected ? 'Connected' : 'Disconnected')];
}
const vendorReady = (key) => vendorPills(key).some((p) => p.classList.contains('on'));

// Runs a command in the AJMCP pod with the persistent home, so logins survive restarts.
const POD = 'oc exec -it -n ajmcp deploy/ajmcp-server -c ajmcp -- env HOME=/data/home ';

function vendorBody(key) {
  if (key === 'openai') return [h('div', { class: 'grid2' },
    cliRow('codex', 'ChatGPT subscription (Codex CLI)', [
      ['In Terminal on your Mac, log in to OpenShift:', 'oc login'],
      ['Start the login inside the AJMCP pod:', POD + 'codex login --device-auth'],
      ['Open the URL it prints, sign in to ChatGPT and enter the code. (If device-code login is disabled, enable it in ChatGPT → Settings → Security.)'],
      ['Click Test below.']], 'codexAuth', 'Paste ~/.codex/auth.json instead (stops working when your Mac refreshes it)'),
    keyRow('openai', 'OpenAI API'),
    usageBox('codex', 'API key: billed per use, no remaining amount reported.'))];
  if (key === 'anthropic') return [h('div', { class: 'grid2' },
    cliRow('claude', 'Claude subscription (CLI)', [
      ['In Terminal on your Mac, run and sign in:', 'claude setup-token'],
      ['Paste the token it prints below, click Save login, then Test.']], 'claudeToken'),
    keyRow('anthropic', 'Anthropic API'),
    usageBox('claude', 'API key: billed per use, no remaining amount reported.'))];
  if (key === 'nvidia') return nvidiaPanel();
  if (key === 'google') return [h('div', { class: 'grid2' },
    cliRow('antigravity', 'Google sign-in (Claude and Gemini)', [
      ['In Terminal on your Mac, log in to OpenShift:', 'oc login'],
      ['Start the login inside the AJMCP pod:', POD + 'agy'],
      ['Complete the Google sign-in in the browser and paste the code back into Terminal.'],
      ['Click Test below.']], 'agyAuth', 'Paste the oauth token file instead (a Mac copy is usually stale)'),
    usageBox('antigravity'))];
  if (key === 'gemini') return [h('div', { class: 'grid2' },
    h('div', { class: 'sub' }, h('h3', null, 'Google sign-in'), h('div', { class: 'meta' }, 'Shared with Antigravity Claude.'),
      h('div', { class: 'actions mt' }, testButton('gemini', 'Antigravity Gemini'), h('button', { type: 'button', onclick: () => { vendor = 'google'; render(); } }, 'Open sign-in'))),
    usageBox('gemini'))];
  if (key === 'copilot') return [h('div', { class: 'grid2' },
    cliRow('copilot', 'GitHub Copilot', [
      ['On GitHub: Settings → Developer settings → Personal access tokens → Fine-grained tokens → create one with the Copilot Requests permission.'],
      ['Paste it below, click Save login, then Test.']], 'copilotToken'),
    noUsageBox('Not reported by Copilot.'))];
  if (key === 'muse') return [h('div', { class: 'grid2' },
    cliRow('muse', 'Meta Muse', [
      ['On dev.meta.ai: create a pay-as-you-go API key (not the subscription key).'],
      ['Paste it below, click Save login, then Test.']], 'museToken'),
    noUsageBox('Billed per use, no remaining amount reported.'))];
  if (key === 'freebuff') return [h('div', { class: 'stack' }, noUsageBox('Not reported by Freebuff.'), freebuffPanel())];
  return [h('div', { class: 'stack' }, noUsageBox('No limit: your own server.'), ...ollamaPanel())];
}

let fbTerm = null;
let fbEvents = null;
let fbInput = '';
let fbInputTimer = null;

function sendFreebuffInput(data) {
  fbInput += data;
  if (fbInputTimer) return;
  fbInputTimer = setTimeout(async () => {
    const pending = fbInput.slice(0, 8192); fbInput = fbInput.slice(pending.length); fbInputTimer = null;
    try { await api('/freebuff/input', 'POST', { data: pending }); }
    catch (error) { notice = { kind: 'err', text: error.message }; render(); }
    if (fbInput) sendFreebuffInput('');
  }, 20);
}

function mountFreebuffTerminal(host) {
  if (!window.Terminal) { host.textContent = 'Terminal component unavailable.'; return; }
  if (!fbTerm) {
    fbTerm = new window.Terminal({ cols: 120, rows: 36, cursorBlink: true, convertEol: false, scrollback: 5000,
      fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace', fontSize: 13,
      theme: { background: '#111418', foreground: '#e8edf2', cursor: '#65d46e', selectionBackground: '#32526b' } });
    fbTerm.onData(sendFreebuffInput);
    // Freebuff asks the terminal for its colours (OSC 10 = text, OSC 11 = background) to pick a light or dark palette.
    // xterm.js does not answer these, so Freebuff assumed a light background and drew dark text. Reply with our theme.
    const oscColor = (hex) => 'rgb:' + [1, 3, 5].map((i) => hex.slice(i, i + 2).repeat(2)).join('/');
    const answer = (code, hex) => fbTerm.parser.registerOscHandler(code, (data) => {
      if (data !== '?') return false;
      sendFreebuffInput(`\x1b]${code};${oscColor(hex)}\x1b\\`);
      return true;
    });
    answer(10, '#e8edf2');
    answer(11, '#111418');
  }
  if (!fbTerm.element) fbTerm.open(host);
  else host.append(fbTerm.element);
  if (!fbEvents) {
    fbEvents = new EventSource('/admin/api/freebuff/events');
    fbEvents.addEventListener('output', (event) => { try { fbTerm.write(JSON.parse(event.data)); } catch { /* malformed event */ } });
    fbEvents.addEventListener('exit', (event) => {
      try { const info = JSON.parse(event.data); fbTerm.writeln(`\r\n[Freebuff ${words(info.reason)}]`); } catch { /* malformed event */ }
      freebuff = { ...(freebuff || {}), running: false };
    });
  }
  fbTerm.focus();
}

const FREEBUFF_CMD = "oc exec -it -n ajmcp deploy/ajmcp-server -c ajmcp -- sh -c 'cd /workspace && HOME=/data/home freebuff'";

function freebuffPanel() {
  const installed = freebuff && freebuff.installed;
  const running = freebuff && freebuff.running;
  const host = h('div', { class: 'fbterm', role: 'application', 'aria-label': 'Freebuff terminal' });
  queueMicrotask(() => mountFreebuffTerminal(host));
  const start = h('button', { class: 'primary', type: 'button', disabled: !installed || running || null, onclick: async () => {
    try {
      freebuff = await api('/freebuff/start', 'POST', { cols: 120, rows: 36 });
      if (fbTerm) { fbTerm.reset(); fbTerm.focus(); }
      notice = { kind: 'ok', text: 'Freebuff terminal started' }; render();
    } catch (error) { notice = { kind: 'err', text: error.message }; render(); }
  } }, running ? 'Running' : 'Start Freebuff');
  const stop = h('button', { class: 'danger', type: 'button', disabled: !running || null, onclick: async () => {
    try { await api('/freebuff/stop', 'POST'); freebuff = await api('/freebuff'); render(); }
    catch (error) { notice = { kind: 'err', text: error.message }; render(); }
  } }, 'Stop');
  return h('div', { class: 'stack' },
    h('div', { class: 'sub' },
      h('h3', null, 'Freebuff CLI',
        h('span', { class: 'pill ' + (installed ? 'on' : 'bad') }, installed ? 'installed' : 'not installed'),
        h('span', { class: 'pill ' + (freebuff && freebuff.loggedIn ? 'on' : 'off') }, freebuff && freebuff.loggedIn ? 'logged in' : 'login required')),
      h('div', { class: 'actions' }, start, stop),
      h('div', { class: 'meta mt' }, 'Admin only. Freebuff can run commands and access container files. Sessions stop after 30 idle minutes or four hours total.'),
      host),
    // Same login as the terminal above (/data/home survives restarts); runs in /workspace so it never edits the server code in /app.
    h('div', { class: 'sub' },
      h('h3', null, 'Use from Terminal on your Mac'),
      howView([
        ['Log in to OpenShift:', 'oc login'],
        ['Open Freebuff in the AJMCP pod:', FREEBUFF_CMD],
        ['First time only: press Enter, press c to copy the login link, open it in your browser and sign in.'],
        ['After that, the same command opens Freebuff already logged in. Inside the pod, plain freebuff also works.']])));
}

function providersView() {
  if (!VENDORS.some(([k]) => k === vendor)) vendor = 'openai';
  if (!toolVersions) {
    toolVersions = { loading: true, tools: {} };
    api('/tool-versions').then((data) => { toolVersions = data; if (view === 'providers') render(); }).catch(() => { toolVersions = { error: true, tools: {} }; if (view === 'providers') render(); });
  }
  const [, name, by] = VENDORS.find(([k]) => k === vendor);
  const list = h('nav', { class: 'tree vlist' }, VENDORS.map(([key, label, sub]) =>
    h('button', { type: 'button', class: 'tparent' + (key === vendor ? ' on' : ''), onclick: () => { vendor = key; render(); } },
      h('span', { class: 'dot ' + (vendorReady(key) ? 'ok' : 'no') }),
      h('span', { class: 'tname' }, providerRank(key), label, h('span', { class: 'meta vsub' }, disabledForMaster(key) ? 'Master disabled' : sub)))));
  return [h('h2', null, h('span', { class: 'grow' }, 'AI Providers · ', providerRank(vendor), `${name} (${by})`), ...vendorPills(vendor), providerSwitch(vendor)),
    toolVersionsPanel(),
    h('div', { class: 'vsplit' }, list, h('div', { class: 'vbody' }, ...vendorBody(vendor)))];
}

function toolVersionsPanel() {
  const labels = { codex: 'Codex', claude: 'Claude', copilot: 'Copilot', freebuff: 'Freebuff' };
  const tools = toolVersions && toolVersions.tools || {};
  const rows = Object.keys(labels).map((key) => {
    const info = tools[key] || {};
    const update = `npm run tools:update -- --tool ${key}`;
    return h('tr', null,
      h('td', null, labels[key]),
      h('td', null, h('code', null, info.pinned || '—')),
      h('td', null, h('code', null, info.installed || '—')),
      h('td', null, h('code', null, info.latest || (toolVersions && !toolVersions.loading ? 'unavailable' : 'checking…'))),
      h('td', null, h('span', { class: 'pill ' + (info.updateAvailable ? 'bad' : info.latest ? 'on' : '') }, info.updateAvailable ? `${info.latest} available` : info.latest ? 'current' : 'unknown')),
      h('td', null, info.updateAvailable ? copyButton(update, 'Copy update') : null));
  });
  const all = 'npm run tools:update -- --tool codex\nnpm run tools:update -- --tool claude\nnpm run tools:update -- --tool copilot\nnpm run tools:update -- --tool freebuff';
  return h('details', { class: 'card fold versions' },
    h('summary', null, 'CLI versions', h('span', { class: 'sum' }, updateCount() ? h('span', { class: 'pill bad' }, `${updateCount()} update${updateCount() === 1 ? '' : 's'} available`) : h('span', { class: 'pill on' }, toolVersions && !toolVersions.loading ? 'checked' : 'checking…'),
      toolVersions && toolVersions.checkedAt ? h('span', { class: 'meta' }, ` · checked ${new Date(toolVersions.checkedAt).toLocaleString()}`) : null)),
    h('div', { class: 'tblwrap mt' }, h('table', { class: 'tbl' },
      h('thead', null, h('tr', null, ['Provider', 'Pinned', 'Installed', 'npm latest', 'Status', 'Command'].map((x) => h('th', null, x)))), h('tbody', null, ...rows))),
    h('div', { class: 'actions mt' },
      h('button', { type: 'button', onclick: async () => {
        try { toolVersions = await api('/tool-versions?refresh=1'); render(); }
        catch (error) { notice = { kind: 'err', text: error.message }; render(); }
      } }, 'Check now'),
      copyButton(all, 'Copy all update commands')),
    h('div', { class: 'meta mt' }, 'bin/3-oc-deploy.sh pins the latest versions and rebuilds the image. Live pods are never modified in place.'));
}

/* ---------- NVIDIA NIM: key, hosted endpoint, models, test, playground, usage ----------
   Panel state lives here because render() rebuilds the page; the parts below repaint on their own. */
const nv = { info: null, loading: false, error: '', key: '', picked: null, show: 'free', test: null, testing: false, chat: [], system: '', draft: '', asking: false };
const nvModel = (id) => ((nv.info && nv.info.models) || []).find((m) => m.id === id) || null;
const nvDefault = () => (state.nvidia && state.nvidia.model) || '';
const nvPicked = () => (nv.picked === null ? nvDefault() : nv.picked);
const tokensText = (n) => (n >= 1e6 ? (n / 1e6).toFixed(1).replace('.0', '') + 'M' : n >= 1000 ? Math.round(n / 1000) + 'K' : String(n));
const contextText = (n) => (n >= 1048576 ? (n / 1048576).toFixed(1).replace('.0', '') + 'M' : Math.round(n / 1024) + 'K');

async function loadNvidia(refreshList = false) {
  const key = state.keys.nvidia.hint;
  if (!state.keys.nvidia.set || nv.loading || (nv.info && nv.key === key && !refreshList)) return;
  nv.loading = true; nv.error = ''; nv.key = key;
  try { nv.info = await api('/nvidia/models' + (refreshList ? '?refresh=1' : '')); }
  catch (e) { nv.info = nv.info || { models: [] }; nv.error = e.message; }
  nv.loading = false;
}

/** Model ids for a picker. NVIDIA: chat models only, free endpoints first. */
async function modelIds(provider) {
  if (provider !== 'nvidia') return (await api('/models?provider=' + provider)).models || [];
  await loadNvidia();
  return ((nv.info && nv.info.models) || []).filter((m) => m.chat).map((m) => m.id);
}
function modelOption(provider, id) {
  const m = provider === 'nvidia' ? nvModel(id) : null;
  return h('option', { value: id, label: m ? [id, m.free ? 'free endpoint' : 'not labelled free', m.context ? contextText(m.context) : ''].filter(Boolean).join(' · ') : null });
}

function nvFreePill(m) {
  if (!m || m.free === null) return h('span', { class: 'pill', title: 'NVIDIA publishes no label for this model' }, 'No label');
  return m.free ? h('span', { class: 'pill on', title: 'NVIDIA labels this a Free Endpoint' }, 'Free endpoint') : h('span', { class: 'pill off', title: 'NVIDIA does not offer a free endpoint for this model' }, 'Not free');
}

const NV_HINTS = {
  provider_auth_failed: 'NVIDIA refused the API key', provider_not_configured: 'Save an API key first', model_not_configured: 'Pick a model first',
  provider_rate_limited: 'Rate limit reached, wait a minute', provider_out_of_credit: 'Out of credit', provider_unreachable: 'NVIDIA could not be reached',
  provider_timeout: 'No answer in time, the model may be busy', provider_empty_reply: 'The model returned no text'
};
const nvError = (r) => (r.detail === 'HTTP 404' || r.detail === 'HTTP 410' ? 'Model not available' : NV_HINTS[r.error] || words(r.error)) + (r.detail ? ` (${r.detail})` : '');

/** Searchable model dropdown; whatever is typed can also be used as it is (manual model id). */
function nvCombo(onPick) {
  const input = h('input', { role: 'combobox', 'aria-expanded': 'false', 'aria-label': 'NVIDIA model', autocomplete: 'off', spellcheck: 'false', placeholder: 'Search, or type any model ID', value: nvPicked() });
  const list = h('div', { class: 'combo-list', role: 'listbox', hidden: true });
  let hits = []; let at = -1; let typed = false;
  const close = () => { list.hidden = true; input.setAttribute('aria-expanded', 'false'); at = -1; };
  const pick = (id) => { input.value = id; typed = false; close(); onPick(id); };
  const paint = () => {
    const q = typed ? input.value.trim().toLowerCase() : '';
    const all = (nv.info && nv.info.models) || [];
    const shown = all.filter((m) => (nv.show === 'all' || (m.chat && (nv.show === 'chat' || m.free))) && (!q || `${m.id} ${m.capabilities.join(' ')}`.toLowerCase().includes(q)));
    const manual = typed && input.value.trim() && !all.some((m) => m.id === input.value.trim()) ? input.value.trim() : '';
    hits = [...shown.map((m) => m.id), ...(manual ? [manual] : [])];
    const row = (id, i, ...kids) => h('button', { type: 'button', role: 'option', tabindex: '-1', class: i === at ? 'at' : '', 'aria-selected': String(i === at), onmousedown: (e) => e.preventDefault(), onclick: () => pick(id) }, ...kids);
    list.replaceChildren(...shown.map((m, i) => row(m.id, i, h('span', { class: 'grow' }, m.id), m.context ? h('span', { class: 'meta' }, contextText(m.context)) : null, m.chat ? null : h('span', { class: 'pill' }, 'not chat'), nvFreePill(m))),
      ...(manual ? [row(manual, shown.length, h('span', { class: 'grow' }, 'Use “' + manual + '”'), h('span', { class: 'meta' }, 'manual ID'))] : []),
      ...(hits.length ? [] : [h('div', { class: 'empty' }, nv.loading ? 'Loading models…' : 'No match')]));
    list.hidden = false; input.setAttribute('aria-expanded', 'true');
    if (at >= 0 && list.children[at]) list.children[at].scrollIntoView({ block: 'nearest' });
  };
  input.addEventListener('focus', () => { typed = false; input.select(); paint(); });
  input.addEventListener('click', () => { if (list.hidden) paint(); });
  input.addEventListener('input', () => { typed = true; at = -1; paint(); });
  input.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); if (hits.length) at = (at + (e.key === 'ArrowDown' ? 1 : at < 0 ? 0 : -1) + hits.length) % hits.length; paint(); }
    else if (e.key === 'Enter') { e.preventDefault(); if (at >= 0) pick(hits[at]); else if (input.value.trim()) pick(input.value.trim()); }
    else if (e.key === 'Escape') { input.value = nvPicked(); close(); }
  });
  // Leaving the field keeps what was typed, so a pasted id needs no extra click.
  input.addEventListener('blur', () => { if (typed && input.value.trim() !== nvPicked()) pick(input.value.trim()); else { input.value = nvPicked(); close(); } });
  return { el: h('div', { class: 'combo' }, input, list), reload: () => { if (!list.hidden) paint(); } };
}

function nvidiaPanel() {
  const connection = h('div', { class: 'sub' });
  const details = h('div', { class: 'mt' });
  const usage = h('div', { class: 'sub' });
  const where = h('div', { class: 'sub' });
  const log = h('div', { class: 'conversation' });
  const status = h('div', { class: 'meta', 'aria-live': 'polite' });
  const hasKey = state.keys.nvidia.set;
  // The page was rebuilt while a call was running: show its result on the panel that is on screen now.
  const settle = () => { if (!log.isConnected && state && view === 'providers' && vendor === 'nvidia') render(); };

  const took2 = (r) => [took(r.ms), r.usage ? `${r.usage.input} in / ${r.usage.output} out tokens` : ''].filter(Boolean).join(' · ');
  const gotUsage = (r) => { if (r.usageView) { state.nvidia.usage = r.usageView; paintUsage(); } };

  const testBtn = h('button', { class: 'primary', type: 'button', onclick: async () => {
    nv.testing = true; nv.test = null; paintConnection();
    const model = nvPicked();
    try { nv.test = await api('/nvidia/test', 'POST', { model }); gotUsage(nv.test); }
    catch (e) { nv.test = { ok: false, model, error: e.message, ms: 0 }; }
    nv.testing = false; paintConnection(); settle();
  } });
  function paintConnection() {
    const t = nv.test;
    testBtn.textContent = nv.testing ? 'Testing…' : 'Test Connection';
    testBtn.disabled = nv.testing || !hasKey || !nvPicked();
    connection.replaceChildren(
      h('h3', null, 'Connection', h('span', { class: 'pill ' + (nv.testing || !t ? '' : t.ok ? 'on' : 'bad') }, nv.testing ? 'testing…' : !t ? 'not tested' : t.ok ? 'Connected' : 'Failed')),
      h('label', null, 'NVIDIA-hosted endpoint'),
      h('div', { class: 'cmdrow' }, h('code', { class: 'command' }, state.nvidia.endpoint), copyButton(state.nvidia.endpoint)),
      h('div', { class: 'facts mt' },
        field('Model', h('code', null, (t && t.model) || nvPicked() || 'none')),
        field('Response time', h('span', null, t ? took2(t) : '—'))),
      t && !t.ok ? h('div', { class: 'nv-error mt', role: 'alert' }, nvError(t)) : '',
      h('div', { class: 'actions mt' }, testBtn));
  }

  const saveBtn = h('button', { class: 'primary', type: 'button', onclick: () => run(async () => { state.nvidia = await api('/nvidia', 'PUT', { model: nvPicked() }); nv.picked = null; await refresh(); }, 'Default NVIDIA model saved') }, 'Save as default');
  const picked = () => { paintConnection(); paintDetails(); paintWhere(); sendBtn.disabled = nv.asking || !hasKey || !nvPicked(); };
  const combo = nvCombo((id) => { nv.picked = id; nv.test = null; picked(); });
  const filter = h('select', { 'aria-label': 'Models shown' }, [['free', 'Free endpoints'], ['chat', 'All chat models'], ['all', 'Everything']].map(([k, label]) => h('option', { value: k, selected: nv.show === k }, label)));
  filter.addEventListener('change', () => { nv.show = filter.value; combo.reload(); });
  const count = h('span', { class: 'pill' });
  const refreshBtn = h('button', { type: 'button', disabled: !hasKey, onclick: () => load(true) }, 'Refresh');
  function paintDetails() {
    const m = nvModel(nvPicked());
    const all = (nv.info && nv.info.models) || [];
    count.textContent = nv.loading ? 'loading…' : nv.info ? `${all.length} models · ${all.filter((x) => x.free).length} free` : hasKey ? 'not loaded' : 'API key needed';
    count.className = 'pill' + (nv.error ? ' bad' : all.length ? ' on' : '');
    refreshBtn.disabled = !hasKey || nv.loading;
    saveBtn.disabled = !nvPicked() || nvPicked() === nvDefault();
    details.replaceChildren(
      nv.error ? h('div', { class: 'nv-error' }, 'Models could not be loaded: ' + nv.error) : '',
      nv.info && all.length && !nv.info.labels ? h('div', { class: 'meta' }, "NVIDIA's catalog did not answer, so free labels are missing. Try Refresh.") : '',
      !nvPicked() ? '' : h('div', { class: 'facts' },
        field('Availability', h('div', { class: 'actions' }, nvFreePill(m), nvPicked() === nvDefault() ? h('span', { class: 'pill' }, 'default') : null, m && !m.chat ? h('span', { class: 'pill off' }, 'not a chat model') : null)),
        field('Context window', h('span', null, m && m.context ? contextText(m.context) + ' tokens' : 'not published')),
        field('Capabilities', m && m.capabilities.length ? h('div', { class: 'actions' }, m.capabilities.map((c) => h('span', { class: 'pill' }, c))) : h('span', null, 'not published')),
        m && m.partner ? field('Paid third parties (never used here)', h('div', { class: 'actions' }, (m.partners.length ? m.partners : ['Partner endpoint']).map((p) => h('span', { class: 'pill off' }, p)))) : null),
      m && m.description ? h('div', { class: 'meta mt' }, m.description) : '');
  }

  function paintUsage() {
    const u = state.nvidia.usage;
    const limits = u.limits ? Object.entries(u.limits.headers) : [];
    const line = (r) => `${r.requests} calls · ${r.errors} failed · ${tokensText(r.input)} in / ${tokensText(r.output)} out tokens`;
    usage.replaceChildren(
      h('h3', null, 'Usage and limits', u.today.limited ? h('span', { class: 'pill bad' }, `${u.today.limited} rate limited today`) : null),
      h('div', { class: 'facts' },
        field('Last minute', h('span', null, `${u.lastMinute} calls`)),
        field('Today (UTC)', h('span', null, line(u.today))),
        field('7 days', h('span', null, line(u.week))),
        field('Limits from NVIDIA', limits.length ? h('span', { title: 'Reported ' + new Date(u.limits.at).toLocaleString() }, limits.map(([k, v]) => `${k}: ${v}`).join(' · ')) : h('span', null, 'none reported')),
        u.lastLimited ? field('Last rate limit', h('span', null, new Date(u.lastLimited).toLocaleString())) : null),
      u.models.length ? h('div', { class: 'mt' }, h('label', null, 'By model, 7 days (NVIDIA limits each model separately)'),
        u.models.map((r) => h('div', { class: 'doc' }, h('span', { class: 'grow' }, r.id), h('span', { class: 'meta' }, `${r.lastMinute} last minute · ${r.requests} calls · ${r.errors} failed`), r.limited ? h('span', { class: 'pill bad' }, `${r.limited} rate limited`) : null))) : null,
      h('div', { class: 'meta mt' }, 'Calls made by AJMCP only.'));
  }

  function paintWhere() {
    const m = state.master; const id = nvPicked();
    const on = m.provider === 'nvidia';
    const users = state.sites.filter((s) => s.provider === 'nvidia');
    const target = h('select', { 'aria-label': 'Assistant' }, h('option', { value: '' }, 'Choose an assistant'), state.sites.map((s) => h('option', { value: s.id }, s.id)));
    where.replaceChildren(
      h('h3', null, 'Where it is used'),
      h('div', { class: 'doc' }, h('span', { class: 'grow' }, 'MASTER SWITCH ', h('span', { class: 'pill ' + (on ? 'on' : '') }, on ? 'on NVIDIA' : 'not on NVIDIA')), h('span', { class: 'meta' }, m.models.nvidia || 'default'),
        h('button', { type: 'button', disabled: !id || m.models.nvidia === id, title: 'Model for when the switch is on NVIDIA. Does not turn the switch.', onclick: () => run(async () => { state.master = await api('/master', 'PUT', { provider: m.provider, models: { ...m.models, nvidia: id } }); await refresh(); }, 'NVIDIA model set for the master switch') }, 'Use picked model')),
      ...users.map((s) => h('div', { class: 'doc' }, h('span', { class: 'grow' }, s.id), h('span', { class: 'meta' }, s.model || 'default'))),
      h('div', { class: 'cmdrow mt' }, target, h('button', { type: 'button', disabled: !id, onclick: () => {
        const s = state.sites.find((x) => x.id === target.value);
        if (!s) { target.focus(); return; }
        if (s.provider !== 'nvidia' && !confirm(`Switch ${s.id} from ${providerLabel(s.provider)} to NVIDIA (${id})?`)) return;
        run(async () => { await api('/sites/' + s.id, 'PUT', { provider: 'nvidia', model: id }); await refresh(); }, `${s.id} now uses ${id}`);
      } }, 'Assign picked model')));
  }

  const prompt = h('textarea', { rows: 3, placeholder: 'Ask something (Cmd/Ctrl + Enter to send)', 'aria-label': 'Prompt' });
  prompt.value = nv.draft; prompt.addEventListener('input', () => { nv.draft = prompt.value; });
  const system = h('textarea', { rows: 2, maxlength: 4000, 'aria-label': 'Instructions' });
  system.value = nv.system; system.addEventListener('input', () => { nv.system = system.value; });
  const sendBtn = h('button', { class: 'primary', type: 'button', disabled: !hasKey || !nvPicked(), onclick: () => send() }, 'Send');
  prompt.addEventListener('keydown', (e) => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); send(); } });
  function paintChat() {
    log.replaceChildren(...nv.chat.map((x) => h('div', { class: 'bubble ' + (x.error ? 'tool' : x.role) }, h('div', { class: 'bubble-role' }, x.error ? 'Error' : x.role === 'user' ? 'You' : x.model), h('div', { class: 'bubble-text' }, x.content), x.meta ? h('div', { class: 'meta' }, x.meta) : null)));
    sendBtn.disabled = nv.asking || !hasKey || !nvPicked();
    status.textContent = nv.asking ? 'Waiting for ' + nvPicked() + '…' : '';
  }
  async function send() {
    const content = prompt.value.trim();
    if (!content || sendBtn.disabled) return;
    const chat = nv.chat; // Clear starts a new list; a late answer then lands in the old one
    chat.push({ role: 'user', content }); nv.draft = prompt.value = ''; nv.asking = true; paintChat();
    // Answered turns only (a failed question is dropped), newest few, always starting with a question.
    const turns = chat.slice(0, -1).filter((x, i, a) => !x.error && !(x.role === 'user' && a[i + 1]?.error));
    let r;
    try { r = await api('/nvidia/chat', 'POST', { model: nvPicked(), system: nv.system, messages: [...turns.slice(-8), { role: 'user', content }].map(({ role, content: text }) => ({ role, content: text.slice(0, 2500) })) }); }
    catch (e) { r = { ok: false, error: e.message }; }
    chat.push(r.ok ? { role: 'assistant', model: r.model, content: r.reply, meta: took2(r) } : { role: 'assistant', error: true, content: nvError(r) });
    nv.asking = false; gotUsage(r); paintChat(); settle();
  }

  async function load(again) {
    const loading = loadNvidia(again);
    paintDetails();
    const before = nv.info;
    await loading;
    paintDetails(); combo.reload();
    if (nv.info !== before) settle();
  }
  paintConnection(); paintDetails(); paintUsage(); paintWhere(); paintChat();
  load(false);
  return [h('div', { class: 'stack' },
    h('div', { class: 'grid2' }, keyRow('nvidia', 'NVIDIA NIM API'), connection),
    h('div', { class: 'sub' }, h('h3', null, 'Model', count),
      h('div', { class: 'nv-pick' }, combo.el, filter, refreshBtn, saveBtn), details),
    h('div', { class: 'sub' }, h('h3', null, 'Playground'), log, status,
      h('details', { class: 'mmore', open: Boolean(nv.system) }, h('summary', null, 'Instructions'), system),
      h('div', { class: 'mt' }, prompt),
      h('div', { class: 'actions mt' }, sendBtn, h('button', { type: 'button', onclick: () => { nv.chat = []; paintChat(); } }, 'Clear'))),
    h('div', { class: 'grid2' }, where, usage))];
}

function ollamaPanel() {
  const o = state.ollama || {};
  const configured = o.sshHost && o.sshUser && o.keyConfigured && o.knownHostsConfigured;
  const status = (ok, yes, no) => h('span', { class: 'pill ' + (ok ? 'on' : 'off') }, ok ? yes : no);
  const host = h('input', { value: o.sshHost || '', placeholder: 'Ubuntu hostname or IP' });
  const user = h('input', { value: o.sshUser || '', placeholder: 'SSH username' });
  const port = h('input', { value: o.sshPort || 22, type: 'number', min: 1, max: 65535 });
  const keyFile = h('input', { type: 'file', accept: '.pem,.key,text/plain' });
  const hostsFile = h('input', { type: 'file', accept: 'text/plain' });
  const keyText = h('textarea', { rows: 5, placeholder: 'Or paste the complete private key, including BEGIN/END lines' });
  const hostsText = h('textarea', { rows: 4, placeholder: 'Or paste a known_hosts entry' });
  const fingerprint = h('input', { placeholder: 'Or paste SHA256:… to create known_hosts automatically' });
  const connection = h('div', { class: 'sub' },
    h('h3', null, 'SSH tunnel', status(o.tunnelConnected, 'SSH connected', 'SSH disconnected')),
    h('div', { class: 'row' }, field('Host / IP', host), field('User', user), field('Port', port)),
    h('div', { class: 'row' }, field('Upload private key', keyFile), field('Upload known_hosts', hostsFile)),
    h('div', { class: 'row' }, field('Paste private key', keyText), field('Paste known_hosts', hostsText)),
    field('Verified ED25519 fingerprint (automatic known_hosts)', fingerprint),
    h('details', { class: 'inline-help mt' },
      h('summary', null, 'How to get the fingerprint'),
      h('div', { class: 'meta mt' }, 'Run this on the Ubuntu server where Ollama is installed:'),
      h('code', { class: 'command' }, 'sudo ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub'),
      h('div', { class: 'meta mt' }, 'Copy only the value beginning with SHA256: and paste it above. AJMCP fetches the public host key and accepts it only if the fingerprints match.')),
    h('div', { class: 'facts mt' },
      field('Private key Secret', status(o.keyConfigured, 'mounted', 'missing')),
      field('known_hosts Secret', status(o.knownHostsConfigured, 'mounted', 'missing'))),
    h('div', { class: 'actions mt' }, h('button', { class: 'primary', type: 'button', onclick: () => run(async () => {
      const privateKey = keyFile.files[0] ? await keyFile.files[0].text() : keyText.value.trim();
      const knownHosts = hostsFile.files[0] ? await hostsFile.files[0].text() : hostsText.value.trim();
      if (!host.value.trim() || !user.value.trim() || !privateKey) throw new Error('host, user, and private key are required');
      if (!knownHosts && !fingerprint.value.trim()) throw new Error('upload/paste known_hosts or enter the verified fingerprint');
      const result = await api('/ollama', 'PUT', {
        host: host.value.trim(), user: user.value.trim(), port: Number(port.value),
        privateKey, knownHosts, fingerprint: fingerprint.value.trim()
      });
      notice = { kind: 'ok', text: result.restarting ? 'SSH Secret saved. AJMCP is restarting; refresh in about 30 seconds.' : 'SSH Secret saved.' };
    }) }, 'Save configuration'),
    h('button', { type: 'button', disabled: !configured || null, onclick: () => run(async () => {
      const r = await api('/ollama/test', 'POST');
      models.ollama = r.models || [];
      notice = r.ok ? { kind: 'ok', text: `Connected to Ollama · ${models.ollama.length} model(s)` } : { kind: 'err', text: `Connection failed — ${words(r.error)}` };
      await refresh();
    }) }, 'Connect')),
    h('div', { class: 'meta mt' }, 'Stored in OpenShift Secrets; saving triggers a rollout.'));
  const available = models.ollama || [];
  const modelPanel = h('div', { class: 'sub' },
    h('h3', null, 'Models', status(available.length, available.length + ' available', 'not loaded')),
    available.length ? h('div', { class: 'model-list' }, available.map((id) => h('code', { class: 'model-chip' }, id))) : h('div', { class: 'empty' }, 'Connect to discover models.'),
    h('div', { class: 'actions mt' }, h('button', { type: 'button', onclick: () => go('dashboard') }, 'Choose per assistant')));
  return [h('div', { class: 'stack' }, connection, modelPanel)];
}

/* ---------- Activity rail: did the request reach the server, and what happened ----------
   Closed until the "Activity" button (bottom right) or the Requests / Errors counts are clicked; Esc or × closes it.
   Open, it covers the right of the page with every column, filters and conversations. Auto-refresh repaints
   only the rail, so typing in an assistant panel is never interrupted. */
const activity = { entries: [], since: null, problems: false, kind: '', category: 'All', auto: true, loaded: false, timer: null, error: '', pinned: false };
let railEl = null;
// Remember only request IDs and completion state, never message contents.
let seenActivity = null;
try {
  const saved = sessionStorage.getItem('ajmcp.activity.seen');
  if (saved) seenActivity = new Set(JSON.parse(saved));
} catch { /* Storage unavailable: keep the marker in memory. */ }
const activityKey = e => e.requestId + (e.running ? ':running' : ':finished');
function markActivitySeen() {
  const keys = activity.entries.map(activityKey);
  // A problems-only response omits successful requests already seen.
  seenActivity = new Set([...new Set([...keys, ...(seenActivity || [])])].slice(0, 600));
  try { sessionStorage.setItem('ajmcp.activity.seen', JSON.stringify([...seenActivity])); } catch { /* memory only */ }
}

async function loadActivity() {
  try {
    const [d, ses] = await Promise.all([api('/activity' + (activity.problems ? '?problems=1' : '')), api('/sessions').catch(() => ({ sessions: [] }))]);
    activity.entries = d.entries || []; activity.since = d.since; activity.error = '';
    activity.sessions = ses.sessions || [];
    if (!seenActivity) markActivitySeen();
  } catch (e) { if (e.message !== 'signed out') activity.error = e.message; }
  activity.loaded = true;
  if (state) paintRail();
}

// Independent of history filters, clearing the table and pausing its auto-refresh.
let workload = null;
let checkedAt = 0;
let checking = false;
function workBadge() {
  const current = workload && Date.now() - checkedAt < 8000 ? workload : null;
  let label = checkedAt ? 'Status unavailable' : 'Checking…';
  let tone = 'unknown';
  if (current) {
    const { count, elapsed, queued, syncJobs, alerts } = current;
    const seconds = Math.floor(elapsed / 1000);
    const age = seconds < 60 ? seconds + 's' : seconds < 3600 ? Math.floor(seconds / 60) + 'm ' + seconds % 60 + 's' : Math.floor(seconds / 3600) + 'h ' + Math.floor(seconds / 60) % 60 + 'm';
    label = count ? count + ' active · ' + kindOf(current).slice(0, 28) + ' · ' + age : syncJobs || queued || alerts ? '0 active requests' : 'IDLE · ' + age;
    if (syncJobs) label += ' · GitHub syncing';
    if (queued) label += ' · ' + queued + ' pending sync';
    if (alerts) label += ' · Sending email';
    tone = count || syncJobs || queued || alerts ? 'busy' : 'idle';
  }
  return h('span', { class: 'work-status ' + tone,
    title: 'This server · oldest active request or time since requests finished · checked every 3 seconds' }, label);
}
function paintWork() {
  app.querySelectorAll('.work-status').forEach(el => el.replaceWith(workBadge()));
}
async function checkWork() {
  if (!state || checking || document.hidden) return;
  checking = true;
  const started = Date.now();
  try {
    const result = await api('/workload', 'GET', undefined, AbortSignal.timeout(4000));
    workload = Number.isInteger(result.count) ? result : null;
  } catch { workload = null; }
  finally { checking = false; checkedAt = started; paintWork(); }
}
document.addEventListener('visibilitychange', () => {
  workload = null;
  paintWork();
  if (!document.hidden) checkWork();
});
setInterval(() => {
  if (!state) { workload = null; return; }
  if (Date.now() - checkedAt >= 8000) paintWork();
  checkWork();
}, 3000);

function ensureActivityTimer() {
  if (activity.timer) return;
  checkWork();
  activity.timer = setInterval(() => {
    if (!state) { clearInterval(activity.timer); activity.timer = null; return; }
    if (activity.auto) loadActivity();
  }, 5000);
}

const ROUTE_NAMES = { '/v1/ajcore/reply': 'chat / text reply', '/v1/chat': 'chat', '/v1/assistant': 'assistant', '/mcp': 'mcp', '/v1/agents/run': 'agent' };
const clock = (iso) => new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
const took = (ms) => (ms < 1000 ? `${ms} ms` : `${(ms / 1000).toFixed(1)} s`);
const openActivity = new Set();
// Request type for the filter: the client's purpose (e.g. email triage), else the route (chat, mcp, agent…).
const kindOf = (e) => (e.purpose ? words(e.purpose) : ROUTE_NAMES[e.route] || e.route || 'other');
const isBad = (x) => !x.running && (x.status >= 400 || x.error || x.parseError);

function insuranceDetail(entry) {
  const content = h('div', null, 'Loading…');
  const dialog = h('dialog', { class: 'insurance-detail', 'aria-label': 'Insurance read', onclose: () => dialog.remove() },
    h('button', { onclick: () => dialog.close() }, 'Close'),
    h('strong', null, ' Insurance read · ', entry.subject || entry.requestId), content);
  document.body.append(dialog);
  dialog.showModal();
  const section = (title, text, open = false) => h('details', { open }, h('summary', null, title), h('pre', null, text));
  async function refresh() {
    try {
      const d = await api('/activity?insurance=' + encodeURIComponent(entry.requestId));
      const p = d.preview;
      const localError = {
        busy: 'AJMCP capacity reached',
        cli_queue_full: 'AJMCP CLI queue full',
        cli_queue_timeout: 'Timed out waiting for an AJMCP CLI slot',
      }[d.error];
      const result = d.running ? 'Running' : localError || d.error || p?.error || (p ? p.count ? p.count + ' policies' : 'No policy in it' : 'No reply');
      content.replaceChildren(
        h('p', { class: 'meta' }, [entry.requestId, d.provider, d.model, d.fallback && 'Fallback · ' + d.fallback].filter(Boolean).join(' · ')),
        h('strong', null, result),
        d.running ? h('button', { onclick: refresh }, 'Refresh') : '',
        section('System instructions', d.system ?? 'No prompt captured'),
        section('Model input · Task, email and extracted file text', d.prompt ?? 'No prompt captured', !p),
        section('Received · Model reply', d.reply ?? 'No reply received', !!p?.error),
        section('Checked answer', p?.fields ?? [result, ...(p?.issues || [])].join('\n'), !!p));
    } catch (error) { content.textContent = error.message; }
  }
  refresh();
}

function transcriptView(entry) {
  const messages = entry.transcript || [];
  return h('div', { class: 'audit' },
    h('div', { class: 'audit-meta' },
      h('span', null, 'Request ', h('code', null, entry.requestId || '—')),
      h('span', null, 'Provider ', h('code', null, entry.provider || '—')),
      h('span', null, 'Model ', h('code', null, entry.model || '—')),
      entry.fallback ? h('span', null, 'Failed first ', h('code', null, words(entry.fallback))) : null,
      entry.routedFrom ? h('span', null, 'Routed from ', h('code', null, entry.routedFrom)) : null),
    messages.length ? h('div', { class: 'conversation' }, messages.map((message) =>
      h('div', { class: 'bubble ' + message.role },
        h('div', { class: 'bubble-role' }, message.role === 'user' ? (entry.visitor || 'Visitor') : message.role === 'assistant' ? 'Assistant' : `Tool${message.name ? ` · ${message.name}` : ''}`),
        h('div', { class: 'bubble-text' }, message.content))))
      : h('div', { class: 'empty' }, entry.error ? `No transcript captured · ${words(entry.error)}` : 'No transcript captured for this request.'));
}

/** Text-message session actions. Reset: next message starts fresh at the front desk, earlier messages are no longer
 *  context. Delete: also forgets the session and removes its Activity rows (GitHub transcripts stay). */
async function sessionAction(kind, site, key) {
  if (kind === 'delete' && !confirm('Delete this session? Its routing, context and Activity rows are removed. GitHub transcripts are kept.')) return;
  try { await api(`/sessions/${kind}`, 'POST', { site, key }); notice = { kind: 'ok', text: kind === 'reset' ? 'Session reset: the next message starts fresh.' : 'Session deleted.' }; }
  catch (e) { if (e.message !== 'signed out') activity.error = e.message; }
  await loadActivity();
  if (typeof render === 'function') render();
}
const sessionButtons = (site, key) => [
  h('button', { type: 'button', class: 'audit-toggle', title: 'Start fresh at the front desk; earlier messages are no longer used', onclick: () => sessionAction('reset', site, key) }, 'Reset'),
  h('button', { type: 'button', class: 'audit-toggle danger', title: 'Forget this session and remove its Activity rows', onclick: () => sessionAction('delete', site, key) }, 'Delete')];
// "line|customer" digits (see AJOps phone-ai conversationKey) → the customer's number for display.
const sessionPeer = (key) => { const p = String(key).split('|').pop(); return p && /^\d{10,15}$/.test(p) ? '+' + p : key; };

/* Closed by default: a small "Activity" button (bottom right, with unseen and failed counts) opens the panel; Esc or × closes it.
 * activity.pinned = open. Nothing opens it by itself, whatever happens to the requests. */
let railLaunchEl = null;
function setRailOpen(open) {
  if (open) {
    activity.category = 'All';
    activity.kind = '';
    railEl.scrollTop = 0;
    checkWork();
  }
  activity.pinned = open;
  railEl?.classList.toggle('open', open);
  paintRail();
}
function openActivityPanel() {
  activity.problems = false;
  setRailOpen(true);
  loadActivity();
}
function activityShortcut() {
  return h('kbd', null, 'Shift + A');
}
document.addEventListener('keydown', (e) => {
  if (e.code === 'KeyA' && e.shiftKey && !e.metaKey && !e.ctrlKey && !e.altKey) {
    if (e.repeat || e.defaultPrevented || e.isComposing || activity.pinned || !railEl?.isConnected ||
        e.target.isContentEditable || e.target.closest?.('input, textarea, select, [role="textbox"], dialog')) return;
    e.preventDefault();
    openActivityPanel();
    return;
  }
  if (e.key !== 'Escape' || e.isComposing || document.querySelector('dialog[open]')) return;
  if (activity.pinned) setRailOpen(false);
  openSection = null;
  closeMaster();
  closeTimeouts();
});

function activityRail() {
  if (!activity.loaded) loadActivity();
  ensureActivityTimer();
  railEl = h('aside', { class: 'rail' + (activity.pinned ? ' open' : '') });
  railLaunchEl = h('button', { type: 'button', class: 'rail-launch', title: 'Show Activity (Shift + A)', onclick: openActivityPanel });
  paintRail();
  return h('div', { class: 'rail-slot' }, railLaunchEl, railEl);
}

function paintRail() {
  if (railLaunchEl) {
    const failed = activity.entries.filter(isBad).length;
    railLaunchEl.hidden = activity.pinned;
    if (activity.pinned && activity.loaded && !activity.error) markActivitySeen();
    const unseen = activity.entries.filter(e => !seenActivity?.has(activityKey(e))).length;
    railLaunchEl.replaceChildren('Activity', workBadge(), activityShortcut());
    if (unseen) railLaunchEl.append(h('span', { class: 'activity-new' }, unseen + ' new'));
    if (failed) railLaunchEl.append(h('span', { class: 'pill bad' }, failed + ' failed'));
  }
  if (!railEl || !activity.pinned) return;
  const top = railEl.scrollTop;
  railEl.replaceChildren(...activityContent().filter(Boolean));
  railEl.scrollTop = top;
}

const activityCategories = ['All', 'Insurance', 'AadOS', 'Chats', 'SMS', 'Email', 'Agents', 'Other'];
function activityCategory(e) {
  const ids = [e.site, e.assistant, e.purpose].map(value => String(value || '').toLowerCase());
  if (ids.includes('insurance')) return 'Insurance';
  if (ids.includes('aad') || ids.includes('aados')) return 'AadOS';
  if (e.purpose?.startsWith('email-')) return 'Email';
  if (e.route === '/v1/agents/run') return 'Agents';
  if (e.channel === 'sms') return 'SMS';
  if (e.channel === 'chat' || ['/v1/chat', '/v1/ajcore/reply'].includes(e.route)) return 'Chats';
  return 'Other';
}

function activityTiles() {
  const counts = new Map();
  for (const entry of activity.entries) {
    const key = activityCategory(entry);
    counts.set(key, (counts.get(key) || 0) + 1);
  }
  return h('div', { class: 'activity-tiles', role: 'group', 'aria-label': 'Recent requests by category' },
    activityCategories.map(category => {
      const count = category === 'All' ? activity.entries.length : counts.get(category) || 0;
      return h('button', { type: 'button', 'aria-pressed': String(activity.category === category),
        onclick: () => {
          activity.category = category;
          activity.kind = '';
          paintRail();
          railEl.querySelector('.activity-tiles [aria-pressed=true]').focus();
        } }, category, h('strong', null, count));
    }));
}

function activityContent() {
  // One row per conversation: requests on the same token (site) + channel + session are grouped (newest first), the
  // newest one leads. Not keyed by the answering assistant: AJPhone texts are routed between assistants (ajphone →
  // ncllcagents, then → officespace) but are still one conversation with one phone number.
  const groups = []; const byKey = new Map();
  const selected = activity.category === 'All' ? activity.entries : activity.entries.filter(e => activityCategory(e) === activity.category);
  const kinds = [...new Set(selected.map(kindOf))];
  if (activity.kind && !kinds.includes(activity.kind)) kinds.push(activity.kind);
  for (const e of selected) {
    if (activity.kind && kindOf(e) !== activity.kind) continue;
    // A new session (2 h quiet, Reset, Delete, "start over") starts a new row: sessionStart changes.
    const key = e.sessionId != null ? `${e.site}|${e.channel || ''}|${e.sessionId}|${e.sessionStart || ''}`
      : e.conversation ? `${e.site}|${e.channel || ''}|c:${e.conversation}` : e.requestId;
    let g = byKey.get(key);
    if (!g) { g = { key, e, items: [] }; byKey.set(key, g); groups.push(g); }
    g.items.push(e);
  }
  const rows = groups.flatMap(({ key, e, items }) => {
    const bad = isBad(e);
    const failed = items.filter(isBad).length;
    const modelsUsed = [...new Set(items.map((x) => x.model).filter(Boolean))];
    let withText = items.find((x) => x.transcript);
    // If the client sends only the newest message each time, stitch the turns together oldest first.
    if (withText && items.length > 1 && withText.transcript.length <= 2) {
      const turns = items.filter((x) => x.transcript).reverse().flatMap((x) => x.transcript);
      withText = { ...withText, transcript: turns };
    }
    // Every assistant that answered in this conversation, newest first (e.g. "ajphone → officespace, ncllcagents").
    const answered = [...new Set(items.map((x) => x.assistant).filter((a) => a && a !== e.site))];
    const who = answered.length ? `${e.site} → ${answered.join(', ')}` : (e.site || '—');
    const expanded = openActivity.has(key);
    const row = h('tr', { class: bad ? 'bad' : '', title: e.error ? words(e.error) : null },
      h('td', null, clock(e.t)),
      h('td', { class: 'lead' }, who, e.via && e.via !== 'primary' ? h('span', { class: 'meta' }, ' · ' + e.via) : null,
        e.purpose ? h('span', { class: 'pill purpose' }, words(e.purpose)) : null),
      h('td', { class: 'x' }, e.purpose ? words(e.purpose) : ROUTE_NAMES[e.route] || e.route, e.channel ? h('span', { class: 'meta' }, ' · ' + e.channel) : null, e.subject ? h('div', { class: 'meta' }, e.subject) : null),
      h('td', { class: 'x' }, modelsUsed.length ? modelsUsed.map((m, k) => [k ? ', ' : '', h('code', null, m)]).flat() : '—', e.provider ? h('span', { class: 'meta' }, ' · ' + e.provider) : null,
        e.fallback ? h('span', { class: 'pill off', title: 'Failed first: ' + words(e.fallback) }, 'fallback') : null),
      h('td', { class: 'x' }, e.sessionId != null ? '#' + e.sessionId : e.conversation ? h('code', { title: 'Chat id (no session sent by the client)' }, e.conversation) : '—', items.length > 1 ? h('span', { class: 'meta' }, ` · ${items.length} messages`) : (e.chars != null ? h('span', { class: 'meta' }, ` · ${e.chars} chars`) : null),
        // The customer, when the caller sent their details (name · email · phone).
        (items.find((x) => x.visitor) || {}).visitor ? h('div', { class: 'meta', title: 'Customer' }, (items.find((x) => x.visitor)).visitor) : null),
      h('td', null, h('span', { class: 'pill ' + (e.running ? 'off' : bad ? 'bad' : 'on') }, e.running ? 'running…' : String(e.status))),
      h('td', null, took(e.ms)),
      h('td', { class: 'x' }, e.error ? words(e.error) + (e.host ? ` (${e.host})` : '') : (e.parseError || (e.policyCount != null ? e.policyCount + (e.policyCount === 1 ? ' policy' : ' policies') : e.running ? '' : 'ok')), bad && e.fallback ? h('div', { class: 'meta' }, words(e.fallback)) : null, failed && !bad ? h('span', { class: 'meta' }, ` · ${failed} failed earlier`) : null,
        e.purpose === 'insurance' && e.route === '/v1/assistant' ? h('button', { class: 'audit-toggle', onclick: () => insuranceDetail(e) }, 'Details') : null,
        withText ? h('button', { type: 'button', class: 'audit-toggle', onclick: () => { expanded ? openActivity.delete(key) : openActivity.add(key); paintRail(); } }, expanded ? 'Hide' : 'View conversation') : null,
        e.conversationKey ? sessionButtons(e.site, e.conversationKey) : null,
        // Pre-AI filter decision (no AI call was made for it), and manual mark-as-spam for this conversation.
        items.some((x) => x.filtered) ? h('span', { class: 'pill purpose', title: 'Handled by the spam filter before the AI' }, (items.find((x) => x.filtered) || {}).filtered) : null,
        e.sessionId != null && e.route === '/v1/ajcore/reply' ? h('button', { type: 'button', class: 'audit-toggle', title: 'Mark this conversation as spam (no more AI replies)', onclick: () => run(async () => { await api('/spam/status', 'POST', { key: `${e.site}|${e.channel || 'chat'}|${e.conversationKey || e.sessionId}`, status: 'spam' }); spam = null; }, 'Marked as spam') }, 'Mark spam') : null));
    return expanded && withText ? [row, h('tr', { class: 'audit-row x' }, h('td', { colspan: 8 }, transcriptView(withText)))] : [row];
  });

  const problems = selected.filter(isBad).length;
  const cols = [['Time'], ['Assistant'], ['Request', 1], ['Model', 1], ['Session', 1], ['Status'], ['Took'], ['Result', 1]];
  return [
    h('h2', null, h('span', { class: 'grow' }, 'Activity'),
      problems ? h('span', { class: 'pill bad' }, `${problems} failed`) : null,
      workBadge(),
      h('button', { type: 'button', class: 'pin', title: 'Close (Esc)', onclick: () => setRailOpen(false) }, '×')),
    activityTiles(),
    h('div', { class: 'actions x' },
      h('button', { type: 'button', onclick: () => { checkWork(); loadActivity(); } }, 'Refresh'),
      h('button', { type: 'button', class: 'danger', disabled: activity.entries.length ? null : true, onclick: async () => {
        if (!confirm('Clear completed Activity history for all categories?')) return;
        try { await api('/activity', 'DELETE'); await loadActivity(); } catch (e) { if (e.message !== 'signed out') activity.error = e.message; }
        paintRail();
      } }, 'Clear all'),
      h('label', { class: 'check' }, h('input', { type: 'checkbox', checked: activity.auto || null, onchange: (e) => { activity.auto = e.target.checked; } }), ' Auto-refresh'),
      h('label', { class: 'check' }, h('input', { type: 'checkbox', checked: activity.problems || null, onchange: (e) => { activity.problems = e.target.checked; loadActivity(); } }), ' Problems only'),
      h('select', { class: 'kind', onchange: (e) => { activity.kind = e.target.value; paintRail(); } },
        h('option', { value: '', selected: !activity.kind || null }, 'All types'),
        kinds.map((k) => h('option', { value: k, selected: activity.kind === k || null }, k))),
      activity.since ? h('span', { class: 'meta' }, 'Latest 200 requests · Started ' + new Date(activity.since).toLocaleString()) : null),
    activity.error ? h('div', { class: 'notice err mt' }, activity.error) : null,
    // Every live text-message session (kept on disk, so also those from before a restart), each with Reset / Delete.
    ['All', 'SMS'].includes(activity.category) && !activity.kind && !activity.problems && (activity.sessions || []).length ? h('div', { class: 'tblwrap mt' }, h('table', { class: 'tbl' },
      h('thead', null, h('tr', null, ['Open sessions', 'With', 'Started', 'Last message', ''].map((c) => h('th', null, c)))),
      h('tbody', null, activity.sessions.map((x) => h('tr', null,
        h('td', { class: 'lead' }, `${x.entryId} · ${sessionPeer(x.key)}`),
        h('td', null, x.active || '—'),
        h('td', null, x.sessionStart ? clock(new Date(x.sessionStart).toISOString()) : '—'),
        h('td', null, clock(new Date(x.updatedAt).toISOString())),
        h('td', { class: 'x' }, sessionButtons(x.entryId, x.key))))))) : null,
    rows.length
      ? h('div', { class: 'tblwrap mt' }, h('table', { class: 'tbl' },
          h('thead', null, h('tr', null, cols.map(([c, x]) => h('th', { class: x ? 'x' : null }, c)))),
          h('tbody', null, rows)))
      : h('div', { class: 'empty mt' }, activity.loaded ? 'No matching requests.' : 'Loading…')];
}

/* ---------- dashboard / account / top bar ---------- */
function dashboard() {
  return [h('div', { class: 'dash' },
    h('div', { class: 'dash-main' },
      h('button', { type: 'button', class: 'work-banner', 'aria-keyshortcuts': 'Shift+A', onclick: openActivityPanel },
        workBadge(), h('span', null, 'Activity ', activityShortcut())),
      h('div', { class: 'controls' }, masterBar(), timeoutsPanel()),
      quickStatus(),
      ...sitesTab()),
    activityRail())];
}

function smtpView() {
  const s = state.smtp;
  const input = (label, value, type = 'text') => h('input', { type, value, 'aria-label': label, required: true });
  const user = input('Username and From email', s.username, 'email');
  const name = input('From name', s.name);
  const recipient = input('Alert and test recipient', s.recipient, 'email');
  const password = h('input', { type: 'password', autocomplete: 'new-password', 'aria-label': 'Zoho password',
    placeholder: s.passwordSet ? 'Saved · leave blank to keep' : 'Zoho app password' });
  const alerts = h('select', { 'aria-label': 'Failover alerts' },
    h('option', { value: 'off' }, 'Disabled'), h('option', { value: 'on' }, 'Enabled'));
  alerts.value = s.enabled ? 'on' : 'off';
  const test = h('button', { type: 'button', disabled: !s.passwordSet, onclick: () => {
    test.disabled = true;
    run(() => api('/smtp/test', 'POST'), 'Zoho accepted the test email');
  } }, 'Send Test');
  return [h('h2', null, 'Zoho SMTP'), h('form', { class: 'sub stack',
    oninput: () => { test.disabled = true; },
    onsubmit: e => {
      e.preventDefault();
      run(async () => {
        state.smtp = await api('/smtp', 'PUT', { username: user.value.trim(), name: name.value.trim(),
          password: password.value, recipient: recipient.value.trim(), enabled: alerts.value === 'on' });
      }, 'SMTP saved');
    } },
    h('strong', null, 'smtp.zoho.com · SSL/TLS · 465'),
    h('div', { style: 'display:grid;grid-template-columns:repeat(auto-fit,minmax(240px,1fr));gap:12px' },
      field('Username / From email', user), field('Password', password), field('From name', name),
      field('Alert and test recipient', recipient), field('Failover alerts', alerts)),
    h('div', { class: 'acct' }, h('button', { type: 'submit', class: 'primary' }, 'Save'), test))];
}

function roadmapView() {
  const items = state.roadmap || [];
  const save = async (next, message) => {
    const data = await api('/roadmap', 'PUT', { roadmap: next });
    state.roadmap = data.roadmap;
    notice = { kind: 'ok', text: message };
    render();
  };
  const input = h('input', { maxlength: 300, placeholder: 'Add roadmap item' });
  const rows = items.map((item) => {
    const box = h('input', { type: 'checkbox', checked: item.done || null });
    box.addEventListener('change', () => run(() => save(items.map((x) => x.id === item.id ? { ...x, done: box.checked } : x), 'Roadmap updated')));
    return h('li', { class: item.done ? 'done' : null }, h('label', { class: 'check' }, box, h('span', null, item.text)));
  });
  return [h('h2', null, 'Roadmap'),
    h('div', { class: 'sub roadmap' },
      rows.length ? h('ol', null, ...rows) : h('div', { class: 'empty' }, 'No roadmap items.'),
      h('div', { class: 'actions mt' }, input, h('button', { class: 'primary', type: 'button', onclick: () => {
        const text = input.value.replace(/\s+/g, ' ').trim();
        if (text) run(() => save([...items, { id: crypto.randomUUID().replace(/-/g, '').slice(0, 12), text, done: false }], 'Roadmap item added'));
      } }, 'Add')))];
}

function accountView() {
  return [h('h2', null, 'Account'),
    h('div', { class: 'acct' },
      h('div', { class: 'facts' }, field('User', h('code', null, state.user)), field('Version', h('code', null, 'v' + state.version))),
      h('h3', null, 'Change password'), passwordForm())];
}

/* ---------- connections: short-lived tokens for the assistant-management MCP (/assistants/mcp) ---------- */
let connections = null;   // [{ id, label, scope, tokenHint, createdAt, expiresAt, lastUsedAt }]
let lastConnection = null; // the just-created token (shown once)
function minutesLeft(iso) { return Math.max(0, Math.round((Date.parse(iso) - Date.now()) / 60000)); }
function connectionsView() {
  if (!connections) api('/connections').then((d) => { connections = d.connections; if (view === 'connections') render(); }).catch(() => { connections = []; });
  const label = h('input', { value: 'Claude Code', maxlength: 40, required: true });
  const scope = h('select', null, h('option', { value: 'write' }, 'Read & write'), h('option', { value: 'read' }, 'Read only'));
  const minutes = h('select', null, h('option', { value: '15' }, '15 minutes'), h('option', { value: '30' }, '30 minutes'));
  const form = h('form', { onsubmit: (e) => {
    e.preventDefault();
    run(async () => {
      lastConnection = await api('/connections', 'POST', { label: label.value.trim(), scope: scope.value, minutes: Number(minutes.value) });
      connections = null;
    }, 'Token created; copy it now, it is shown once');
  } }, h('div', { class: 'row' }, field('Name', label), field('Access', scope), field('Expires after', minutes)), h('button', { type: 'submit' }, 'Create token'));
  const created = lastConnection ? h('div', { class: 'acct' },
    h('h3', null, `${lastConnection.connection.label}: expires in ${minutesLeft(lastConnection.connection.expiresAt)} min`),
    field('Claude Code (run once in a terminal)', h('div', { class: 'secret' }, lastConnection.claudeCommand)), copyButton(lastConnection.claudeCommand),
    field('ChatGPT connector URL (no authentication)', h('div', { class: 'secret' }, lastConnection.urlWithToken)), copyButton(lastConnection.urlWithToken),
    h('details', null, h('summary', null, 'Other clients'),
      field('MCP URL', h('code', null, lastConnection.url)),
      field('Header', h('div', { class: 'secret' }, 'Authorization: Bearer ' + lastConnection.token)), copyButton(lastConnection.token, 'Copy token'))) : null;
  const rows = (connections || []).map((c) => h('tr', null,
    h('td', null, c.label), h('td', null, c.scope === 'write' ? 'Read & write' : 'Read only'),
    h('td', null, `…${c.tokenHint}`), h('td', null, `${minutesLeft(c.expiresAt)} min left`),
    h('td', null, c.lastUsedAt ? new Date(c.lastUsedAt).toLocaleTimeString() : '–'),
    h('td', null, h('button', { type: 'button', onclick: () => run(async () => { await api('/connections/' + c.id, 'DELETE'); connections = null; if (lastConnection && lastConnection.connection.id === c.id) lastConnection = null; }, 'Token revoked') }, 'Revoke'))));
  return [h('h2', null, 'Connections'),
    h('div', { class: 'acct' }, form),
    created,
    h('h3', null, 'Active tokens'),
    rows.length ? h('table', { class: 'tbl' }, h('thead', null, h('tr', null, ...['Name', 'Access', 'Token', 'Expires', 'Last used', ''].map((t) => h('th', null, t)))), h('tbody', null, ...rows)) : h('p', { class: 'muted' }, 'None.'),
    h('details', null, h('summary', null, 'What this is'),
      h('p', null, 'Lets an AI client (Claude Code, a ChatGPT connector) list, read, export, import and edit assistants and run their tests through /assistants/mcp. Tokens expire after 15 or 30 minutes and never reach provider keys, CLI logins or website tokens.')),
    ...integrationsSection()];
}

/* ---------- integration tokens: long-lived, revocable bearer tokens for apps such as AadOS ---------- */
let integrations = null;   // [{ id, label, tokenHint, createdAt, lastUsedAt }]
let lastIntegration = null; // { token, id, label } shown once
function integrationsSection() {
  if (!integrations) api('/integrations').then((d) => { integrations = d.tokens; if (view === 'connections') render(); }).catch(() => { integrations = []; });
  const label = h('input', { value: 'AadOS', maxlength: 40, required: true });
  const form = h('form', { onsubmit: (e) => { e.preventDefault(); run(async () => { lastIntegration = await api('/integrations', 'POST', { label: label.value.trim() }); integrations = null; }, 'Token created; copy it now, it is shown once'); } },
    h('div', { class: 'row' }, field('Name', label)), h('button', { type: 'submit' }, 'Create integration token'));
  const rows = (integrations || []).map((t) => h('tr', null, h('td', null, t.label), h('td', null, `…${t.tokenHint}`),
    h('td', null, t.createdAt ? new Date(t.createdAt).toLocaleDateString() : '–'), h('td', null, t.lastUsedAt ? new Date(t.lastUsedAt).toLocaleString() : '–'),
    h('td', null, h('button', { type: 'button', onclick: () => confirm(`Revoke ${t.label}? It stops working immediately.`) && run(async () => { await api('/integrations/' + t.id, 'DELETE'); integrations = null; if (lastIntegration && lastIntegration.id === t.id) lastIntegration = null; }, 'Token revoked') }, 'Revoke'))));
  return [h('h3', null, 'Integration tokens'),
    h('div', { class: 'acct' }, form,
      lastIntegration ? [field(`${lastIntegration.label} token (shown once)`, h('div', { class: 'secret' }, lastIntegration.token)), copyButton(lastIntegration.token, 'Copy token')] : null),
    rows.length ? h('table', { class: 'tbl' }, h('thead', null, h('tr', null, ...['Name', 'Token', 'Created', 'Last used', ''].map((x) => h('th', null, x)))), h('tbody', null, ...rows)) : h('p', { class: 'muted' }, 'None.'),
    h('details', null, h('summary', null, 'What this is'),
      h('p', null, 'For server-to-server apps (AadOS). Does not expire. Reads everything in this admin and can run: master switch, assistant on/off, spam restore/mark, cancel follow-up, reset session, clear activity, GitHub push/pull/push chats/tag. Cannot see or change keys, logins, website tokens, assistant settings or the password.'))];
}

/* ---------- GitHub sync: assistants <-> private repo, run by the server ---------- */
/* ---------- Spam filter (pre-AI spam / solicitation / abuse filter, src/filter.js) ---------- */
let spam = null;
const SPAM_CATS = [['solicitation', 'Solicitations (real estate, commission, insurance/financing, SEO, cold pitches)'], ['bulk', 'Bulk marketing (opt-out lines inside ads)'], ['phishing', 'Phishing and suspicious links'], ['scripted', 'Scripted reply choices ("Reply Self or Family")'], ['learned', 'Similar to messages staff marked as spam'], ['aiSpam', 'Spam the assistant recognises (no reply is sent)'], ['creditWaste', 'Credit-wasting requests'], ['gibberish', 'Gibberish'], ['repetition', 'Repeated identical messages'], ['flooding', 'Message flooding']];
const KIND_NAMES = { spam: 'Spam', blocklist: 'Blocklist', manual: 'Marked by staff', suspended: 'Suspended', learned: 'Like earlier spam', ai_spam: 'Caught by assistant', credit_waste: 'Credit wasting', gibberish: 'Gibberish', repetition: 'Repetition', flooding: 'Flooding', ai_flagged: 'Flagged by assistant' };

function spamView() {
  if (!spam) { api('/spam').then((d) => { spam = d; if (view === 'spam') render(); }).catch((e) => { spam = { error: e.message }; if (view === 'spam') render(); }); return [h('h2', null, 'Spam filter'), h('p', { class: 'muted' }, 'Loading…')]; }
  if (spam.error) return [h('h2', null, 'Spam filter'), h('div', { class: 'notice err' }, spam.error)];
  const st = spam.stats || {}; const set = spam.settings || {};
  const act = (path, body, ok) => run(async () => { spam = await api(path, 'POST', body); }, ok);
  const pill = (status) => h('span', { class: 'pill ' + (status === 'clarify' ? 'off' : 'bad') }, status === 'clarify' ? 'asked to clarify' : status);
  const inbox = (spam.inbox || []).length ? h('div', { class: 'tblwrap' }, h('table', { class: 'tbl' },
    h('thead', null, h('tr', null, ['Conversation', 'Status', 'Why', 'Since', ''].map((c) => h('th', null, c)))),
    h('tbody', null, spam.inbox.map((x) => h('tr', null,
      h('td', null, `${x.site} · ${x.channel}`, h('div', { class: 'meta' }, x.label || (x.conversationKey ? '+' + String(x.conversationKey).split('|').pop() : x.sessionId != null ? `session #${x.sessionId}` : '')),
        (x.recent || []).length ? h('details', null, h('summary', { class: 'meta' }, 'Last messages'), h('ul', { style: 'margin:4px 0 0;padding-left:18px' }, x.recent.map((m) => h('li', { class: 'meta' }, m.text)))) : null),
      h('td', null, pill(x.status), h('div', { class: 'meta' }, KIND_NAMES[x.kind] || x.kind || '')),
      h('td', null, x.reason || '—'),
      h('td', null, x.since ? new Date(x.since).toLocaleString() : '—', x.until ? h('div', { class: 'meta' }, 'until ' + new Date(x.until).toLocaleString()) : null),
      h('td', { style: 'white-space:nowrap' },
        h('button', { type: 'button', onclick: () => act('/spam/status', { key: x.key, status: 'restore' }, 'Restored: normal processing resumes') }, 'Restore'),
        x.status !== 'spam' ? h('button', { type: 'button', onclick: () => act('/spam/status', { key: x.key, status: 'spam' }, 'Marked as spam') }, 'Mark spam') : null,
        h('button', { type: 'button', class: 'danger', onclick: () => { if (confirm('Forget this sender\'s filter history?')) act('/spam/delete', { key: x.key }, 'Removed'); } }, 'Forget')))))))
    : h('p', { class: 'muted' }, 'Nothing filtered right now.');

  const box = (on) => { const c = h('input', { type: 'checkbox', style: 'width:auto;height:auto;min-height:0;margin:0 8px 0 0' }); c.checked = on; return c; };
  const enabled = box(set.enabled !== false);
  const cats = Object.fromEntries(SPAM_CATS.map(([k]) => [k, box(set.categories?.[k] !== false)]));
  const num = (v, min, max) => h('input', { type: 'number', min, max, value: String(v ?? '') });
  const spamThreshold = num(set.spamThreshold, 2, 5), repeatLimit = num(set.repeatLimit, 2, 20), floodPerMinute = num(set.floodPerMinute, 3, 60), gibberishLimit = num(set.gibberishLimit, 1, 10), suspendHours = num(set.suspendHours, 0, 2160);
  const clarifyText = h('input', { value: set.clarifyText || '', maxlength: 300 });
  const allow = h('textarea', { rows: 3, placeholder: 'One per line: phone number, email or @domain' }); allow.value = (set.allow || []).join('\n');
  const block = h('textarea', { rows: 3, placeholder: 'One per line: phone number, email or @domain' }); block.value = (set.block || []).join('\n');
  const rules = h('textarea', { rows: 3, placeholder: 'One per line — label: word, word (all words must appear; counts as one signal)' });
  rules.value = (set.customRules || []).map((r) => `${r.label}: ${r.words.join(', ')}`).join('\n');
  const check = (c, text) => h('label', { class: 'check', style: 'display:flex;align-items:center;font-weight:500;margin:4px 0' }, c, text);
  const save = h('form', { onsubmit: (e) => {
    e.preventDefault();
    const body = {
      enabled: enabled.checked, categories: Object.fromEntries(Object.entries(cats).map(([k, c]) => [k, c.checked])),
      spamThreshold: Number(spamThreshold.value), repeatLimit: Number(repeatLimit.value), floodPerMinute: Number(floodPerMinute.value), gibberishLimit: Number(gibberishLimit.value), suspendHours: Number(suspendHours.value),
      clarifyText: clarifyText.value, allow: allow.value, block: block.value,
      customRules: rules.value.split('\n').map((l) => { const i = l.indexOf(':'); return i > 0 ? { label: l.slice(0, i).trim(), words: l.slice(i + 1) } : null; }).filter(Boolean)
    };
    run(async () => { spam = await api('/spam/settings', 'PUT', body); }, 'Spam filter saved');
  } },
    check(enabled, 'Filter customer messages before the AI (all assistants, SMS and website chat)'),
    h('div', { class: 'row' },
      h('div', null, h('label', null, 'Detect'), ...SPAM_CATS.map(([k, label]) => check(cats[k], label))),
      h('div', null,
        field('Spam signals needed (min 2: one keyword is never spam)', spamThreshold),
        field('Identical messages in a row before clarifying (one more = suspend)', repeatLimit),
        field('Messages per minute that count as flooding', floodPerMinute),
        field('Meaningless messages after a clarification before suspending', gibberishLimit),
        field('Suspend for (hours, 0 = until restored)', suspendHours))),
    field('Clarification reply (sent once, no AI)', clarifyText),
    h('div', { class: 'row' }, field('Allowlist (always passes)', allow), field('Blocklist (always filtered)', block)),
    field('Extra rules', rules),
    h('button', { type: 'submit' }, 'Save'));

  const kinds = Object.entries(st.byKind || {}).map(([k, n]) => `${KIND_NAMES[k] || k} ${n}`).join(' · ');
  return [h('h2', null, 'Spam filter'),
    h('div', { class: 'facts' },
      field('Messages checked', h('span', null, String(st.checked || 0))),
      field('Filtered', h('span', null, String(st.filtered || 0))),
      field('Clarifications (no AI)', h('span', null, String(st.clarified || 0))),
      field('AI calls avoided', h('span', null, String(st.aiAvoided || 0))),
      field('Tokens avoided (estimate)', h('span', null, (st.tokensAvoided || 0).toLocaleString())),
      field('Caught by the assistant', h('span', null, String(st.aiCaught || 0))),
      field('Staff: marked · restored', h('span', null, `${st.feedback?.spam || 0} · ${st.feedback?.restored || 0}`)),
      field('Since', h('span', null, st.since ? new Date(st.since).toLocaleString() : '—'))),
    kinds ? h('p', { class: 'muted' }, kinds) : null,
    h('div', { class: 'actions' },
      h('button', { type: 'button', onclick: () => run(async () => { spam = await api('/spam'); }) }, 'Refresh'),
      h('button', { type: 'button', onclick: () => { if (confirm('Reset the statistics?')) act('/spam/stats/reset', {}, 'Statistics reset'); } }, 'Reset statistics')),
    h('h3', null, 'Spam inbox'), inbox,
    (spam.learned || []).length ? h('details', null, h('summary', null, `Learned from staff (${spam.learned.length})`),
      h('div', { class: 'tblwrap' }, h('table', { class: 'tbl' },
        h('thead', null, h('tr', null, ['Message', 'Matched', 'Marked', ''].map((c) => h('th', null, c)))),
        h('tbody', null, spam.learned.map((x) => h('tr', null, h('td', null, x.sample), h('td', null, String(x.hits)), h('td', null, new Date(x.at).toLocaleDateString()),
          h('td', null, h('button', { type: 'button', class: 'danger', onclick: () => act('/spam/learned/forget', { id: x.id }, 'Forgotten') }, 'Forget')))))))) : null,
    h('h3', null, 'Rules'), h('div', { class: 'acct' }, save),
    h('details', null, h('summary', null, 'How it works'),
      h('ul', null,
        h('li', null, 'Every customer message (website chat and SMS, all assistants) is checked here before routing or any AI call. Recognised spam and abuse never reach the AI, so no reply, no lead and no staff alert.'),
        h('li', null, 'Spam needs at least two different signals (e.g. a real-estate offer plus an opt-out line). One keyword is never enough.'),
        h('li', null, 'Gibberish or a repeated message first gets the fixed clarification (no AI). If it continues, the conversation is suspended. Asking to waste credits, flooding, or the assistant flagging abuse twice also suspends it.'),
        h('li', null, 'Emergencies, a bare STOP/HELP, asking for a person and allowlisted senders always pass. Restore resumes normal processing and stops content rules for that sender.'),
        h('li', null, 'Marking a message as spam teaches the filter: near-identical messages are then blocked, similar ones count as one signal. Restoring undoes it.'),
        h('li', null, 'Filtered messages and the decision stay in Activity and the GitHub chat transcripts.')))];
}

/* ---------- Business actions (src/actions.js, run by AJOps) and conversation states (src/lifecycle.js) ---------- */
let acts = null;
const STATE_NAMES = { ai_active: 'AI active', awaiting_customer: 'Awaiting customer', awaiting_action: 'Awaiting action result', human_requested: 'Human requested', human_active: 'Human active', spam: 'Spam', suspended: 'Suspended', resolved: 'Resolved', closed: 'Closed' };
const RESULT_NAMES = { requested: 'running', success: 'success', failed: 'failed', pending: 'pending', verification_required: 'needs verification' };

function actionsView() {
  const title = h('h2', null, 'Actions & conversations');
  if (!acts) { api('/actions').then((d) => { acts = d; if (view === 'actions') render(); }).catch((e) => { acts = { error: e.message }; if (view === 'actions') render(); }); return [title, h('p', { class: 'muted' }, 'Loading…')]; }
  if (acts.error) return [title, h('div', { class: 'notice err' }, acts.error)];
  const peer = (key) => { const id = String(key).split('|').slice(2).join('|'); return id.includes('/') ? `session #${id.split('/').pop()}` : id.includes('|') ? '+' + id.split('|').pop() : id; };
  const table = (cols, rows) => h('div', { class: 'tblwrap' }, h('table', { class: 'tbl' }, h('thead', null, h('tr', null, cols.map((c) => h('th', null, c)))), h('tbody', null, rows)));
  const counts = Object.entries(acts.actions.counts);
  return [title,
    h('div', { class: 'actions' }, h('button', { type: 'button', onclick: () => run(async () => { acts = await api('/actions'); }) }, 'Refresh')),
    h('h3', null, 'Actions (30 days)'),
    counts.length ? table(['Action', 'Total', 'Success', 'Failed', 'Needs verification'], counts.map(([n, c]) => h('tr', null, h('td', null, words(n)), h('td', null, String(c.total)), h('td', null, String(c.success || 0)), h('td', null, String(c.failed || 0)), h('td', null, String(c.verification_required || 0))))) : h('p', { class: 'muted' }, 'None yet. Actions are switched on per assistant in AJOps, Settings → AI.'),
    acts.actions.items.length ? table(['Action', 'Conversation', 'Result', 'When'], acts.actions.items.slice(0, 100).map((x) => h('tr', null,
      h('td', null, words(x.name), h('details', null, h('summary', { class: 'meta' }, 'Details'), h('div', { class: 'meta', style: 'white-space:pre-wrap;overflow-wrap:anywhere' }, JSON.stringify({ args: x.args, data: x.data }, null, 1)))),
      h('td', null, `${x.assistant} · ${x.channel}`, h('div', { class: 'meta' }, x.visitor || peer(x.conversation))),
      h('td', null, h('span', { class: 'pill ' + (x.status === 'success' ? 'on' : x.status === 'failed' ? 'bad' : 'off') }, RESULT_NAMES[x.status] || x.status), x.message ? h('div', { class: 'meta' }, x.message) : null),
      h('td', null, new Date(x.createdAt).toLocaleString())))) : null,
    h('h3', null, 'Conversation states'),
    Object.keys(acts.states.counts).length ? h('p', { class: 'muted' }, Object.entries(acts.states.counts).map(([k, n]) => `${STATE_NAMES[k] || k} ${n}`).join(' · ')) : null,
    acts.states.items.length ? table(['Conversation', 'State', 'Since'], acts.states.items.slice(0, 100).map((x) => h('tr', null,
      h('td', null, `${x.assistant || x.key.split('|')[0]} · ${x.channel || x.key.split('|')[1]}`, h('div', { class: 'meta' }, x.label || peer(x.key))),
      h('td', null, h('span', { class: 'pill ' + (['spam', 'suspended'].includes(x.state) ? 'bad' : x.state.startsWith('human') || x.state === 'awaiting_action' ? 'off' : 'on') }, STATE_NAMES[x.state] || x.state), x.reason ? h('div', { class: 'meta' }, x.reason) : null),
      h('td', null, new Date(x.since).toLocaleString())))) : h('p', { class: 'muted' }, 'None yet.')];
}

/* ---------- Inactivity follow-ups (src/followups.js) ---------- */
let fu = null;
const FU_REASONS = { customer_replied: 'Customer replied', admin: 'Cancelled by admin', disabled: 'Turned off', expired: 'Missed (too late)', quiet_hours: 'Quiet hours', spam_filter: 'Spam filter', session_reset: 'Session reset', already_followed_up: 'Already followed up', no_history: 'No history', concluded: 'Concluded / declined', ai_declined: 'AI skipped', knowledge_fallback: 'No useful answer', unsafe_contact_request: 'Blocked: asked for contact', unsafe_offer: 'Blocked: offer', generation_timeout: 'AI timeout', delivery_unconfirmed: 'Delivery unconfirmed', ai_error: 'AI error', rate_limited: 'Rate limited', caller_skipped: 'Skipped by caller', session_closed: 'Chat closed', visitor_left: 'Visitor left the page', awaiting_action: 'Action running', staff_claimed: 'Staff handling', human_queue: 'Human queue', opted_out: 'Opted out', no_consent: 'No consent', newer_message: 'Newer message', not_found: 'Conversation gone', send_failed: 'Send failed' };
const fuWhy = (r) => FU_REASONS[r] || words(r);

function followupsView() {
  if (!fu) { api('/followups').then((d) => { fu = d; if (view === 'followups') render(); }).catch((e) => { fu = { error: e.message }; if (view === 'followups') render(); }); return [h('h2', null, 'Follow-ups'), h('p', { class: 'muted' }, 'Loading…')]; }
  if (fu.error) return [h('h2', null, 'Follow-ups'), h('div', { class: 'notice err' }, fu.error)];
  const set = fu.settings || {}; const st = fu.stats || {};
  const box = (on) => { const c = h('input', { type: 'checkbox', style: 'width:auto;height:auto;min-height:0;margin:0 6px 0 0' }); c.checked = on; return c; };
  const check = (c, text) => h('label', { class: 'check', style: 'display:flex;align-items:center;font-weight:500;margin:2px 0' }, c, text);
  const num = (v, min, max, w = '5em') => h('input', { type: 'number', min, max, value: String(v ?? ''), style: `width:${w}` });
  const enabled = box(set.enabled === true), chat = box(set.channels?.chat !== false), sms = box(set.channels?.sms !== false);
  const minutes = num(set.minutes, 1, 240);
  const quietOn = box(set.quiet?.enabled !== false);
  const qStart = h('input', { type: 'time', value: set.quiet?.start || '21:00' }), qEnd = h('input', { type: 'time', value: set.quiet?.end || '08:00' });
  const tz = h('input', { value: set.quiet?.timezone || 'America/New_York', placeholder: 'America/New_York' });
  const rows = state.sites.map((x) => {
    const a = (set.assistants || {})[x.id] || {};
    return { id: x.id, on: box(a.enabled !== false), chat: box(a.chat !== false), sms: box(a.sms !== false), min: num(a.minutes || '', 0, 240, '4.5em') };
  });
  rows.forEach((r) => r.min.setAttribute('placeholder', String(set.minutes || 5)));
  const save = h('form', { onsubmit: (e) => {
    e.preventDefault();
    const body = { enabled: enabled.checked, minutes: Number(minutes.value), channels: { chat: chat.checked, sms: sms.checked },
      quiet: { enabled: quietOn.checked, start: qStart.value, end: qEnd.value, timezone: tz.value.trim() },
      assistants: Object.fromEntries(rows.map((r) => [r.id, { enabled: r.on.checked, chat: r.chat.checked, sms: r.sms.checked, minutes: Number(r.min.value) || 0 }])) };
    run(async () => { fu = await api('/followups/settings', 'PUT', body); }, 'Follow-ups saved');
  } },
    h('div', { class: 'row' },
      h('div', null, check(enabled, 'Send inactivity follow-ups'), check(chat, 'Website chat'), check(sms, 'SMS'),
        field('Minutes after the last AI answer', minutes)),
      h('div', null, check(quietOn, 'Quiet hours (no follow-ups)'),
        h('div', { class: 'row' }, field('From', qStart), field('To', qEnd)), field('Time zone', tz))),
    h('div', { class: 'tblwrap' }, h('table', { class: 'tbl' },
      h('thead', null, h('tr', null, ['Assistant', 'On', 'Chat', 'SMS', 'Minutes'].map((c) => h('th', null, c)))),
      h('tbody', null, rows.map((r) => h('tr', null, h('td', null, r.id), h('td', null, r.on), h('td', null, r.chat), h('td', null, r.sms), h('td', null, r.min)))))),
    h('button', { type: 'submit' }, 'Save'));

  const who = (x) => h('td', null, `${x.site} · ${x.channel}`, h('div', { class: 'meta' }, [x.visitor || (x.conversationKey ? '+' + String(x.conversationKey).split('|').pop() : x.sessionId != null ? `session #${x.sessionId}` : ''), x.assistant && x.assistant !== x.site ? `→ ${x.assistant}` : ''].filter(Boolean).join(' ')));
  const open = (fu.open || []).length ? h('div', { class: 'tblwrap' }, h('table', { class: 'tbl' },
    h('thead', null, h('tr', null, ['Conversation', 'Status', 'Due', ''].map((c) => h('th', null, c)))),
    h('tbody', null, fu.open.map((x) => h('tr', null, who(x),
      h('td', null, h('span', { class: 'pill off' }, x.status), x.text ? h('div', { class: 'meta' }, x.text) : null),
      h('td', null, new Date(x.dueAt).toLocaleTimeString()),
      h('td', null, h('button', { type: 'button', class: 'danger', onclick: () => run(async () => { fu = await api('/followups/cancel', 'POST', { id: x.id }); }, 'Cancelled') }, 'Cancel')))))))
    : h('p', { class: 'muted' }, 'None pending.');
  const done = (fu.done || []).length ? h('div', { class: 'tblwrap' }, h('table', { class: 'tbl' },
    h('thead', null, h('tr', null, ['Conversation', 'Result', 'Message', 'When'].map((c) => h('th', null, c)))),
    h('tbody', null, fu.done.slice(0, 100).map((x) => h('tr', null, who(x),
      h('td', null, h('span', { class: 'pill ' + (x.status === 'sent' ? 'on' : 'off') }, x.status), h('div', { class: 'meta' }, x.status === 'sent' ? (x.responded ? `replied${x.outcome ? ' · ' + x.outcome : ''}` : 'no reply') : fuWhy(x.reason))),
      h('td', null, x.text || '—', x.model ? h('div', { class: 'meta' }, `${x.model}${x.tokens ? ` · ${x.tokens} tokens` : ''}`) : null),
      h('td', null, new Date(x.updatedAt).toLocaleString()))))))
    : h('p', { class: 'muted' }, 'Nothing yet.');
  const skipped = Object.entries(st.skipped || {}).map(([k, n]) => `${fuWhy(k)} ${n}`).join(' · ');
  const cancelled = Object.entries(st.cancelled || {}).map(([k, n]) => `${fuWhy(k)} ${n}`).join(' · ');
  return [h('h2', null, h('span', { class: 'grow' }, 'Follow-ups'), h('span', { class: 'pill ' + (set.enabled ? 'on' : 'off') }, set.enabled ? (fu.quietNow ? 'quiet hours' : 'on') : 'off')),
    h('div', { class: 'facts' },
      field('Scheduled', h('span', null, String(st.scheduled || 0))),
      field('AI calls', h('span', null, String(st.aiCalls || 0))),
      field('Tokens', h('span', null, String((st.inputTokens || 0) + (st.outputTokens || 0)))),
      field('Sent', h('span', null, String(st.sent || 0))),
      field('Replied', h('span', null, `${st.responded || 0}${st.responseRate != null ? ` (${st.responseRate}%)` : ''}`)),
      field('Leads · handoffs after', h('span', null, `${st.leads || 0} · ${st.handoffs || 0}`)),
      field('Since', h('span', null, st.since ? new Date(st.since).toLocaleString() : '—'))),
    Object.keys(st.byAssistant || {}).length ? h('div', { class: 'tblwrap' }, h('table', { class: 'tbl' },
      h('thead', null, h('tr', null, ['Assistant', 'Sent', 'Replied', 'Rate', 'Leads'].map((c) => h('th', null, c)))),
      h('tbody', null, Object.entries(st.byAssistant).map(([id, a]) => h('tr', null, h('td', null, id), h('td', null, String(a.sent)), h('td', null, String(a.responded)), h('td', null, a.sent ? `${Math.round((a.responded / a.sent) * 100)}%` : '—'), h('td', null, String(a.leads))))))) : null,
    skipped ? h('p', { class: 'muted' }, 'Skipped: ' + skipped) : null,
    cancelled ? h('p', { class: 'muted' }, 'Cancelled: ' + cancelled) : null,
    h('div', { class: 'actions' },
      h('button', { type: 'button', onclick: () => run(async () => { fu = await api('/followups'); }) }, 'Refresh'),
      h('button', { type: 'button', onclick: () => { if (confirm('Reset the statistics?')) run(async () => { fu = await api('/followups/stats/reset', 'POST', {}); }, 'Statistics reset'); } }, 'Reset statistics')),
    h('h3', null, 'Pending'), open,
    h('h3', null, 'Settings'), h('div', { class: 'acct' }, save),
    h('h3', null, 'Recent'), done,
    h('details', null, h('summary', null, 'How it works'),
      h('ul', null,
        h('li', null, 'After an AI answer, one follow-up is scheduled for the conversation. Any customer message cancels it. At most one is sent per conversation (SMS: per session).'),
        h('li', null, 'Checked before any AI call: on/off, quiet hours, spam filter, session reset, declined or finished conversations. AJOps then checks chat still open, staff handling, human queue, opt-out and newer messages, and checks again just before sending.'),
        h('li', null, 'The active assistant writes one short line from the conversation, or skips. Lines asking for contact details or mentioning offers are dropped.'),
        h('li', null, 'Sent follow-ups appear in Activity and the GitHub chat transcript. A handoff to a person never schedules one.')))];
}

let gh = null;
let ghTags = null;   // [{ name, commit, url }] or { error }
const ghHistory = {};  // assistant id -> 'loading' | [{ sha, date, author, message, url }] | { error }
// What has been typed but not saved yet. The page re-renders as data arrives (models, activity, etc.); without this
// a re-render rebuilt the inputs empty and Save then stored blank values.
const ghDraft = {};
function when(iso) { return iso ? new Date(iso).toLocaleString() : 'never'; }
let githubSettingsOpen = false;
function githubView() {
  if (!gh) api('/github').then((d) => { gh = d; if (view === 'github') render(); }).catch(() => { gh = { error: true }; });
  if (!gh || gh.error) return [h('h2', null, 'GitHub sync'), h('p', { class: 'muted' }, gh ? 'Could not load.' : 'Loading…')];
  const keep = (key) => (e) => { ghDraft[key] = e.target.value; };
  const repo = h('input', { value: ghDraft.repo ?? gh.repo, placeholder: 'ssnanda/ajmcp-assistants or its GitHub URL', maxlength: 300, oninput: keep('repo') });
  const branch = h('input', { value: ghDraft.branch ?? gh.branch, maxlength: 100, oninput: keep('branch') });
  const token = h('input', { type: 'password', autocomplete: 'new-password', value: ghDraft.token ?? '', oninput: keep('token'), placeholder: gh.tokenSet ? `Saved (…${gh.tokenHint}); enter a new one to replace` : 'Fine-grained token: Contents read & write on this repo only' });
  const box = (on) => { const c = h('input', { type: 'checkbox', style: 'width:auto;height:auto;min-height:0;margin:0 8px 0 0' }); c.checked = on; return c; };
  const push = box(gh.pushOnSave);
  const pull = box(gh.pullOnWebhook);
  const chats = box(gh.syncChats);
  const check = (c, text) => h('label', { class: 'check', style: 'display:flex;align-items:center;font-weight:500;margin:6px 0 2px' }, c, text);
  const colHead = (text) => h('div', { style: 'font-weight:700;font-size:12px;text-transform:uppercase;letter-spacing:.05em;color:var(--muted);margin:4px 0 2px' }, text);
  const choose = (value, options) => { const sel = h('select', null, ...options.map(([v, t]) => h('option', { value: String(v) }, t))); sel.value = String(value); return sel; };
  const poll = choose(gh.pollMinutes ?? 15, [[0, 'Off'], [5, '5 minutes'], [15, '15 minutes'], [30, '30 minutes'], [60, '1 hour']]);
  const chatEvery = choose(gh.chatMinutes ?? 5, [[5, '5 minutes'], [15, '15 minutes'], [30, '30 minutes'], [60, '1 hour']]);
  const st = gh.status || {};
  const lastLine = (label, text) => h('p', { class: 'muted', style: 'margin:4px 0 0;font-size:12px' }, `${label}: ${text}`);
  const lastPush = st.lastPush ? `${when(st.lastPush.at)} · ${st.lastPush.committed ? `commit ${st.lastPush.commit}, ${st.lastPush.files} file${st.lastPush.files === 1 ? '' : 's'}` : 'nothing to save'}` : 'never';
  const pullSource = { manual: 'Pull all', check: 'automatic check', webhook: 'webhook' };
  const lastPull = st.lastPull ? `${when(st.lastPull.at)} (${pullSource[st.lastPull.source] || 'Pull all'}${st.lastPull.all === false ? ', some assistants' : ', all assistants'}) · ${(st.lastPull.imported || []).length ? `updated ${st.lastPull.imported.join(', ')}` : 'nothing new'}${(st.lastPull.created || []).length ? ` · new ${st.lastPull.created.join(', ')}` : ''}` : 'never';
  const syncAction = (fn) => run(async () => {
    try {
      notice = { githubSync: true, kind: 'ok', text: await fn() };
    } catch (e) {
      if (e.message !== 'signed out') notice = { githubSync: true, kind: 'err', text: e.message };
    }
  });
  const save = h('form', { id: 'github-settings', class: 'gh-settings', onsubmit: (e) => {
    e.preventDefault();
    const body = { repo: repo.value.trim(), branch: branch.value.trim() || 'main', pushOnSave: push.checked, pullOnWebhook: pull.checked, syncChats: chats.checked, pollMinutes: Number(poll.value), chatMinutes: Number(chatEvery.value) };
    if (token.value.trim()) body.token = token.value.trim();
    if (!body.repo) { notice = { githubSync: true, kind: 'err', text: 'Enter the repository, e.g. ssnanda/ajmcp-assistants or its GitHub URL.' }; render(); return; }
    if (!gh.tokenSet && !body.token) { notice = { githubSync: true, kind: 'err', text: 'Paste the access token (see "Which token to create").' }; render(); return; }
    syncAction(async () => {
      gh = await api('/github', 'PUT', body);
      for (const k of Object.keys(ghDraft)) delete ghDraft[k];
      if (!gh.repo || !gh.tokenSet) throw new Error('Not saved: repository or token missing');
      return 'GitHub sync saved';
    });
  } },
    h('div', null, colHead('Connection'),
      field('Repository or GitHub URL', repo), field('Branch', branch),
      field('Access token', token),
      h('details', null, h('summary', null, 'Which token to create'),
      h('ul', null,
        h('li', null, 'GitHub › Settings › Developer settings › Personal access tokens › Fine-grained tokens › Generate new token.'),
        h('li', null, 'Repository access: Only select repositories › ', h('code', null, gh.repo || 'owner/repo'), '.'),
        h('li', null, 'Repository permissions: Contents › Read and write. Metadata › Read-only is added automatically.'),
        h('li', null, 'Everything else: No access (no Webhooks, no account permissions).'),
        h('li', null, 'Expiration: your choice (e.g. 90 days). When it expires, a github 401 error appears here; paste a new token in this field.')))),
      h('div', null,
        colHead('Send to GitHub'),
        check(push, 'Save assistant edits made here to GitHub'),
        check(chats, 'Save chat transcripts to GitHub (customer data)'),
        field('Upload new chat transcripts every', chatEvery),
      ),
      h('div', null,
        colHead('Get from GitHub'),
        check(pull, 'Apply assistant changes made in GitHub (e.g. by ChatGPT)'),
        field('Look for assistant changes every', poll),
        lastLine('Last looked', st.lastPoll ? `${when(st.lastPoll.at)} · ${st.lastPoll.pulled ? 'changes found' : 'no changes'}` : 'not yet'),
      ));
  const actions = h('div', { class: 'row gh-actions' },
    h('div', null, h('button', { type: 'button', onclick: () => syncAction(async () => { const r = await api('/github/push-all', 'POST'); if (!r.ok) throw new Error(r.error); gh = r; return 'Pushed'; }) }, 'Push all to GitHub'), lastLine('Last saved', lastPush)),
    h('div', null, h('button', { type: 'button', onclick: () => syncAction(async () => { const r = await api('/github/pull-all', 'POST'); if (!r.ok) throw new Error(r.error); gh = r; return 'Pulled'; }) }, 'Pull all from GitHub'), lastLine('Last pulled', lastPull)),
    gh.syncChats ? h('div', null, h('button', { type: 'button', title: 'Send chat transcripts waiting for the timer now', onclick: () => syncAction(async () => { const r = await api('/github/push-chats', 'POST'); if (!r.ok) throw new Error(r.error); gh = r; return r.files ? `Pushed ${r.files} chat transcript${r.files === 1 ? '' : 's'}` : 'No chat transcripts waiting'; }) }, 'Push chats to GitHub'), lastLine('Last upload', st.lastChats ? `${when(st.lastChats.at)} · ${st.lastChats.files} file${st.lastChats.files === 1 ? '' : 's'}` : 'none yet')) : null);
  const webhook = h('div', { class: 'acct' },
    field('Webhook URL (GitHub › repo Settings › Webhooks › Add: content type application/json, push events)', h('code', null, gh.webhookUrl)), copyButton(gh.webhookUrl),
    h('p', null, gh.webhookSet ? 'Webhook secret is set.' : 'No webhook secret yet.'),
    h('button', { type: 'button', onclick: () => run(async () => { const r = await api('/github/secret', 'POST'); gh = r; notice = { kind: 'ok', text: 'Paste this secret into the GitHub webhook (shown once):', secret: r.secret }; }) }, gh.webhookSet ? 'Replace webhook secret' : 'Create webhook secret'));
  return [h('h2', null, 'GitHub sync'),
    actions,
    notice?.githubSync && notice.text !== st.lastError
      ? h('div', { class: 'notice ' + notice.kind, role: notice.kind === 'err' ? 'alert' : 'status' }, notice.text) : null,
    st.lastError ? h('div', { class: 'notice err' }, st.lastError) : null,
    (st.rejected || []).length ? h('div', { class: 'notice err' }, 'Rejected from GitHub: ' + st.rejected.map((r) => `${r.id} (${words(r.error)})`).join(', ')) : null,
    (st.unknownFolders || []).length ? h('div', { class: 'notice' }, 'Folders with no matching assistant (create it here first): ' + st.unknownFolders.join(', ')) : null,
    h('details', { class: 'gh-config', open: githubSettingsOpen || !gh.repo || !gh.tokenSet,
      ontoggle: (e) => { if (e.target.isConnected) githubSettingsOpen = e.target.open; } },
      h('summary', null, 'Sync settings', gh.repo ? ' · ' + gh.repo + ' · ' + gh.branch : ''),
      save, h('button', { type: 'submit', form: 'github-settings', class: 'primary' }, 'Save settings')),
    versionsPanel(webhook),
    h('details', null, h('summary', null, 'How it works'),
      h('p', null, 'One folder per assistant (<id>/), the same files as an export. Changes saved in AJMCP are committed a few seconds later; pushes to the branch are imported after validation (a folder is the whole assistant, including all manual knowledge). A package that fails validation is rejected and the assistant is left as it was. A new folder (e.g. one ChatGPT creates) becomes a new assistant with no website connection until you create a token for it under Access.'))];
}

function versionsPanel(webhook) {
  if (!gh || !gh.repo || !gh.tokenSet) return h('div', null, h('p', { class: 'muted' }, 'Save the repository and token first.'), h('h3', null, 'Webhook'), webhook);
  if (!ghTags) api('/github/tags').then((d) => { ghTags = d.ok ? d.tags : { error: d.error }; if (view === 'github') render(); }).catch(() => { ghTags = { error: 'could not load' }; });
  const today = new Date().toISOString().slice(0, 10);
  const name = h('input', { value: ghDraft.tagName ?? `v${today}`, maxlength: 100, oninput: (e) => { ghDraft.tagName = e.target.value; } });
  const message = h('input', { value: ghDraft.tagMessage ?? '', maxlength: 2000, placeholder: 'What this version is, e.g. "New VO pricing live"', oninput: (e) => { ghDraft.tagMessage = e.target.value; } });
  const form = h('form', { onsubmit: (e) => {
    e.preventDefault();
    run(async () => {
      const r = await api('/github/tags', 'POST', { name: name.value.trim(), message: message.value.trim() });
      if (!r.ok) throw new Error(words(r.error));
      ghTags = r.tags; delete ghDraft.tagName; delete ghDraft.tagMessage;
    }, 'Version tagged');
  } }, h('div', { class: 'row' }, field('Tag', name), field('Note', message)), h('button', { type: 'submit' }, 'Tag current version'));
  const list = !ghTags ? h('p', { class: 'muted' }, 'Loading…')
    : ghTags.error ? h('div', { class: 'notice err' }, words(ghTags.error))
    : ghTags.length ? h('table', { class: 'tbl' }, h('thead', null, h('tr', null, h('th', null, 'Tag'), h('th', null, 'Commit'))),
      h('tbody', null, ...ghTags.slice(0, 15).map((t) => h('tr', null, h('td', null, h('a', { href: t.url, target: '_blank', rel: 'noopener' }, t.name)), h('td', null, h('code', null, t.commit))))))
    : h('p', { class: 'muted' }, 'No versions yet.');
  const rows = (gh.assistants || []).map((a) => {
    const hist = ghHistory[a.id];
    return [h('tr', null,
      h('td', null, a.name ? `${a.name} ` : '', h('code', null, a.id)),
      h('td', null, a.version ? 'v' + a.version : h('span', { class: 'muted' }, '–')),
      h('td', null, h('button', { type: 'button', onclick: () => {
        if (hist) { delete ghHistory[a.id]; render(); return; }
        ghHistory[a.id] = 'loading'; render();
        api('/github/history?id=' + encodeURIComponent(a.id)).then((d) => { ghHistory[a.id] = d.ok ? d.commits : { error: d.error }; render(); }).catch(() => { ghHistory[a.id] = { error: 'could not load' }; render(); });
      } }, hist ? 'Hide history' : 'History'))),
      hist ? h('tr', null, h('td', { colspan: 3 }, hist === 'loading' ? 'Loading…' : hist.error ? words(hist.error)
        : hist.length ? h('ul', { style: 'margin:4px 0 8px 18px' }, ...hist.map((c) => h('li', null, h('code', null, c.sha), ' ', new Date(c.date).toLocaleString(), ' · ', c.author, ' · ', c.url ? h('a', { href: c.url, target: '_blank', rel: 'noopener' }, c.message) : c.message)))
        : 'No commits yet.')) : null];
  }).flat().filter(Boolean);
  const perAssistant = rows.length ? h('table', { class: 'tbl' }, h('thead', null, h('tr', null, h('th', null, 'Assistant'), h('th', null, 'Version'), h('th', null, ''))), h('tbody', null, ...rows)) : null;
  return h('div', { class: 'gh-versions' },
    h('div', null, h('h3', null, 'Versions'), perAssistant),
    h('div', null, h('h3', null, 'Repo tags'), form, list,
    h('details', null, h('summary', null, 'About versions'),
      h('p', null, 'A tag marks the repo as it is now (every assistant), so you can go back to it on GitHub. Changes still waiting to be committed are pushed first. Tag names: letters, numbers, dots, dashes, slashes, e.g. v2026-11-20 or ncllcagents-v3.')),
    h('h3', null, 'Webhook'), webhook));
}

async function signOut() {
  try { await api('/logout', 'POST'); } catch { /* already out */ }
  state = null; renderLogin();
}

// Settings opens on hover (desktop) or click/tap; Account sits at the bottom.
function topbar() {
  const menu = h('div', { class: 'menu' });
  const updates = updateCount();
  const badge = updates ? h('span', { class: 'pill bad', title: `${updates} CLI update${updates === 1 ? '' : 's'} available` }, String(updates)) : null;
  const item = (v, label, extra = null) => h('button', { type: 'button', role: 'menuitem', class: view === v ? 'on' : null, onclick: () => { menu.classList.remove('open'); go(v); } }, label, extra);
  menu.append(
    h('button', { type: 'button', 'aria-haspopup': 'menu', onclick: () => menu.classList.toggle('open') }, '⚙ Settings', badge && ' ', badge),
    h('div', { class: 'drop' }, h('div', { class: 'drop-in', role: 'menu' },
      item('dashboard', 'Dashboard'), item('providers', 'AI Providers', updates ? h('span', { class: 'pill bad', style: 'margin-left:6px' }, `${updates} update${updates === 1 ? '' : 's'}`) : null), item('smtp', 'SMTP'), item('connections', 'Connections'), item('github', 'GitHub sync'), item('spam', 'Spam filter'), item('followups', 'Follow-ups'), item('actions', 'Actions & conversations'), item('roadmap', 'Roadmap'), h('hr'), item('account', 'Account'))));
  return h('header', { class: 'topbar' },
    h('h1', null, h('a', { href: location.pathname, title: 'Dashboard', onclick: (e) => { e.preventDefault(); sel.add = false; go('dashboard'); } }, 'AJMCP Admin')),
    h('span', { class: 'who' }, `v${state.version} · ${state.user}`),
    menu,
    h('button', { type: 'button', onclick: signOut }, 'Sign out'));
}
document.addEventListener('click', (e) => {
  document.querySelectorAll('.menu.open').forEach((m) => { if (!m.contains(e.target)) m.classList.remove('open'); });
});

function render() {
  const body = dashboard();
  app.replaceChildren(...[
    topbar(),
    notice && !(notice.githubSync && view === 'github' && gh && !gh.error) ? h('div', { class: 'notice ' + notice.kind }, notice.text, notice.secret ? h('div', { class: 'secret' }, notice.secret) : null, notice.secret ? copyButton(notice.secret) : null) : null,
    !state.storage ? h('div', { class: 'notice err' }, 'No persistent storage: changes cannot be saved.') : null,
    ...body
  ].filter(Boolean));
}

(async () => {
  try { await refresh(); render(); } catch { renderLogin(); }
})();
