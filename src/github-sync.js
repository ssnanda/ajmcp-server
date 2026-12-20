// Two-way sync between AJMCP assistants and a private GitHub repo, run inside the server (GitHub REST API,
// no git binary). Layout 1:1 with the package format: one folder per assistant, `<id>/<package files>`.
//
//   Server -> GitHub: whenever an assistant's package changes, its folder is committed (debounced, one commit
//                     per change). Files are compared by git blob hash first, so unchanged content never commits.
//   GitHub -> Server: a signed push webhook (or "Pull all") imports changed folders through the normal validated
//                     import. A folder is the COMPLETE package: it replaces all manual knowledge. A package that
//                     fails validation is rejected and reported; the assistant stays as it was.
//
// Loop safety: our commits carry COMMIT_MARK and webhooks for them are skipped; content comparison stops any echo.
// A folder without a matching assistant creates it (no website token is handed out; create one under Access).
import { createHash, createHmac, timingSafeEqual, randomBytes } from 'node:crypto';
import { siteToPackage, parsePackage } from './package.js';

export const COMMIT_MARK = '[ajmcp-sync]';
const blobSha = (text) => {
  const body = Buffer.from(String(text), 'utf8');
  return createHash('sha1').update(`blob ${body.length}\0`).update(body).digest('hex');
};
const README = `# AJMCP assistants

Synced two ways with AJMCP (ajmcp-server). One folder per assistant, named by its id; the files
are the assistant's package (see the AJMCP package format):

    <id>/<id>-assistant.json
    <id>/<id>-01-ai-behavior-instructions.txt
    <id>/<id>-02-ai-behavior-what-it-handles.txt
    <id>/<id>-03-leads-instructions.txt
    <id>/<id>-04-knowledge-fallback-reply.txt
    <id>/<id>-05-test-texts.txt
    <id>/<id>-knowledge-NN-<topic>.txt

A folder is the complete assistant: pushing a change here updates AJMCP (after validation), and
edits made in AJMCP are committed here. Never put keys, tokens, provider or model in these files.
`;

export class GitHubSync {
  constructor({ store, fetchFn = fetch, log = () => {} }) {
    this.store = store;
    this.fetchFn = fetchFn;
    this.log = log;
    this.pending = new Map();      // siteId -> reason
    this.timer = null;
    this.busy = Promise.resolve();
    this.syncJobs = 0;
    // lastPush / lastPull / lastPoll / lastChats are kept in the store (remember()) so they survive a restart.
    this.status = { lastPush: null, lastPull: null, lastChats: null, lastError: '', unknownFolders: [], rejected: [], ...(store.githubStatus ? store.githubStatus() : {}) };
    this.chats = new Map();        // chat file path -> markdown (latest full transcript wins)
    this.chatAssistants = new Map(); // chat file path -> assistants that answered in it, oldest first
    this.chatTimer = null;
    this.lastHead = '';            // branch head seen by the periodic check
    this.lastPollAt = 0;
    this.ticker = null;
  }

  /**
   * Periodic jobs (one 60-second ticker): every `pollMinutes` check whether the branch head moved and, if so, pull
   * (only folders that differ are imported; our own commits find identical files) — a safety net for missed or
   * unconfigured webhooks. Chat transcripts are pushed on their own `chatMinutes` timer (see queueChat).
   */
  start() {
    if (this.ticker) return;
    this.ticker = setInterval(() => this.tick().catch((error) => { this.status.lastError = String(error.message || error); }), 60_000);
    if (this.ticker.unref) this.ticker.unref();
  }

  async tick() {
    const { pollMinutes, pullOnWebhook } = this.settings;
    if (!this.configured || !pollMinutes || !pullOnWebhook) return;
    if (Date.now() - this.lastPollAt < pollMinutes * 60_000) return;
    this.lastPollAt = Date.now();
    let head = '';
    try { head = (await this.api('GET', `/git/ref/heads/${encodeURIComponent(this.settings.branch)}`)).object.sha; }
    catch (error) { if (error.status === 404 || error.status === 409) return; throw error; }
    this.status.lastPoll = { at: new Date().toISOString(), head: head.slice(0, 7) };
    if (head === this.lastHead) { this.remember(); return; }
    this.lastHead = head;
    // The first check after a restart also pulls: anything committed while the server was down is picked up.
    await this.serial(() => this.pull([], 'check'));
    this.status.lastPoll.pulled = (this.status.lastPull?.imported?.length || 0) + (this.status.lastPull?.created?.length || 0) > 0;
    this.remember();
  }

  /**
   * When an assistant has no assistantVersion, take it from the latest commit message for its folder that reads
   * "<id> x.y.z: ..." (how ChatGPT labels changes). Saved normally, so the version is then committed into
   * <id>-assistant.json and the repo carries it from then on. Returns the version adopted, or ''.
   */
  async adoptCommitVersion(id) {
    try {
      const commits = await this.history(id, 10);
      const pattern = new RegExp(`^${id.replace(/[-_]/g, '[-_]')}\\s+v?(\\d{1,4}\\.\\d{1,4}\\.\\d{1,6})\\b`, 'i');
      for (const c of commits) {
        const match = pattern.exec(c.message);
        if (match) { this.store.updateSite(id, { assistantVersion: match[1] }); return match[1]; }
      }
    } catch { /* best effort */ }
    return '';
  }

  /** Recent commits touching one assistant's folder: [{ sha, date, author, message }]. */
  async history(id, limit = 15) {
    if (!this.configured) throw new Error('github_not_configured');
    const commits = await this.api('GET', `/commits?path=${encodeURIComponent(id)}&sha=${encodeURIComponent(this.settings.branch)}&per_page=${Math.min(50, Math.max(1, limit))}`);
    return (commits || []).map((c) => ({ sha: String(c.sha).slice(0, 7), date: c.commit?.author?.date || '', author: c.commit?.author?.name || '', message: String(c.commit?.message || '').split('\n')[0].replace(` ${COMMIT_MARK}`, '').slice(0, 200), url: c.html_url || '' }));
  }

  /**
   * Chat transcripts (only when "Also save chat transcripts" is on): one Markdown file per conversation under
   * chats/<YYYY-MM-DD>/<assistant>-<session>.md, rewritten with the full transcript each turn and committed in
   * batches every `chatMinutes` (default 5), or at once with "Push chats to GitHub". One-way: the server never reads chats back. Customer data, so off by default.
   */
  queueChat(entry) {
    if (!this.configured || !this.settings.syncChats) return;
    const day = String(entry.t || new Date().toISOString()).slice(0, 10);
    const clean = (v) => String(v || '').replace(/[^a-z0-9-_]/gi, '').slice(0, 64);
    // Named after the token the conversation came in on (e.g. ajphone), not the assistant that answered: AJPhone texts
    // are routed between assistants mid-conversation and must stay one file (one phone number, one transcript).
    const source = clean(entry.site) || clean(entry.assistant) || 'unknown';
    const assistant = clean(entry.assistant) || source;
    const conversation = String(entry.sessionId ?? entry.conversation ?? entry.requestId).replace(/[^A-Za-z0-9-_]/g, '').slice(0, 64);
    const path = `chats/${day}/${source}-${entry.channel || 'chat'}-${conversation}.md`;
    const answered = this.chatAssistants.get(path) || [];
    if (!answered.includes(assistant)) answered.push(assistant);
    this.chatAssistants.set(path, answered);
    const who = entry.visitor || 'Visitor';
    const lines = [
      `# ${source} · ${entry.channel || 'chat'} · ${entry.sessionId != null ? `session ${entry.sessionId}` : conversation}`,
      '',
      `- Customer: ${who}`,
      `- Answered by: ${answered.join(' → ')}`,
      `- Updated: ${entry.t || new Date().toISOString()}`,
      `- Model: ${entry.model || ''}${entry.routedFrom ? ` · routed from ${entry.routedFrom}` : ''}`,
      '',
      '---',
      ''
    ];
    for (const m of entry.transcript) {
      const role = m.role === 'user' ? who : m.role === 'assistant' ? 'Assistant' : `Tool${m.name ? ` (${m.name})` : ''}`;
      lines.push(`**${role}:**`, '', String(m.content || '').trim(), '');
    }
    this.queueChatFile(path, lines.join('\n'));
  }

  queueChatFile(path, markdown) {
    if (!this.configured || !this.settings.syncChats) return;
    this.chats.set(path, markdown);
    if (!this.chatTimer) this.chatTimer = setTimeout(() => { this.chatTimer = null; this.serial(() => this.pushChats()); }, (this.settings.chatMinutes || 5) * 60_000);
  }

  /** Sends waiting chat transcripts now instead of at the next timer ("Push chats to GitHub"). Returns files sent. */
  async flushChats() {
    clearTimeout(this.chatTimer);
    this.chatTimer = null;
    const before = this.status.lastChats?.at;
    await this.serial(() => this.pushChats());
    return this.status.lastChats && this.status.lastChats.at !== before ? this.status.lastChats.files : 0;
  }

  async pushChats() {
    if (this.chatAssistants.size > 500) this.chatAssistants.clear();   // bounded; only used for the header line
    if (!this.chats.size) return;
    const batch = new Map(this.chats);
    this.chats.clear();
    for (let attempt = 0; attempt < 2; attempt += 1) {
      let snap = await this.snapshot();
      if (!snap) { await this.initialize(); snap = await this.snapshot(); }
      const changes = [...batch].filter(([path, text]) => snap.files[path] !== blobSha(text)).map(([path, content]) => ({ path, mode: '100644', type: 'blob', content }));
      if (!changes.length) return;
      const tree = await this.api('POST', '/git/trees', { base_tree: snap.treeSha, tree: changes });
      const commit = await this.api('POST', '/git/commits', { message: `Chat transcripts (${changes.length}) ${COMMIT_MARK}`, tree: tree.sha, parents: [snap.commitSha] });
      try { await this.api('PATCH', `/git/refs/heads/${encodeURIComponent(this.settings.branch)}`, { sha: commit.sha }); }
      catch (error) { if (error.status === 422 && attempt === 0) continue; throw error; }
      this.status.lastChats = { at: new Date().toISOString(), files: changes.length, commit: commit.sha.slice(0, 7) };
      this.remember();
      return;
    }
  }

  /** Saves the "last ran" records; best effort (no storage = they just stay in memory). */
  remember() {
    try { this.store.setGithubStatus?.({ lastPush: this.status.lastPush, lastPull: this.status.lastPull, lastPoll: this.status.lastPoll, lastChats: this.status.lastChats }); }
    catch { /* not persisted */ }
  }

  get settings() { return this.store.githubSettings(); }
  get configured() { const s = this.settings; return Boolean(s.repo && s.token && s.branch); }

  async api(method, path, body) {
    const { repo, token } = this.settings;
    const response = await this.fetchFn(`https://api.github.com/repos/${repo}${path}`, {
      method,
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'ajmcp-server', ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(20000)
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      const error = new Error(`github_${response.status}: ${String(data.message || 'request failed').slice(0, 160)}`);
      error.status = response.status;
      throw error;
    }
    return data;
  }

  /** Head commit and full file list ({ path: blobSha }) of the branch; null when the repo is still empty. */
  async snapshot() {
    const { branch } = this.settings;
    let ref;
    try { ref = await this.api('GET', `/git/ref/heads/${encodeURIComponent(branch)}`); }
    catch (error) { if (error.status === 404 || error.status === 409) return null; throw error; }
    const commit = await this.api('GET', `/git/commits/${ref.object.sha}`);
    const tree = await this.api('GET', `/git/trees/${commit.tree.sha}?recursive=1`);
    if (tree.truncated) throw new Error('github_tree_truncated');
    const files = {};
    for (const entry of tree.tree || []) if (entry.type === 'blob') files[entry.path] = entry.sha;
    return { commitSha: ref.object.sha, treeSha: commit.tree.sha, files };
  }

  /** An empty repo has no branch yet; the Contents API can create the first commit (the README). */
  async initialize() {
    const { branch } = this.settings;
    await this.api('PUT', '/contents/README.md', { message: `Initialize AJMCP assistants ${COMMIT_MARK}`, content: Buffer.from(README).toString('base64'), branch });
  }

  /** Queue a push for assistants whose package changed (called by the store after every save). */
  queuePush(ids, reason = 'save') {
    if (!this.configured || !this.settings.pushOnSave) return;
    for (const id of ids) this.pending.set(id, reason);
    clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      const batch = new Map(this.pending);
      this.pending.clear();
      this.serial(() => this.push([...batch.keys()], [...new Set(batch.values())].join(', ')));
    }, 3000);
  }

  serial(task) {
    this.syncJobs++;
    this.busy = this.busy.then(task).finally(() => { this.syncJobs--; }).catch((error) => { this.status.lastError = String(error.message || error); this.log('github_sync_error', this.status.lastError); });
    return this.busy;
  }

  /** Commit the given assistants' folders (all when ids is empty). Returns { committed, files }. */
  async push(ids = [], reason = 'push') {
    if (!this.configured) throw new Error('github_not_configured');
    const sites = this.store.sites().filter((s) => !ids.length || ids.includes(s.id));
    for (let attempt = 0; attempt < 2; attempt += 1) {
      let snap = await this.snapshot();
      if (!snap) { await this.initialize(); snap = await this.snapshot(); }
      const changes = [];
      for (const site of sites) {
        const desired = {};
        for (const [name, text] of Object.entries(siteToPackage(site))) desired[`${site.id}/${name}`] = text;
        for (const [path, text] of Object.entries(desired)) {
          if (snap.files[path] !== blobSha(text)) changes.push({ path, mode: '100644', type: 'blob', content: text });
        }
        for (const path of Object.keys(snap.files)) {
          if (path.startsWith(`${site.id}/`) && !(path in desired)) changes.push({ path, mode: '100644', type: 'blob', sha: null });
        }
      }
      if (!changes.length) { this.status.lastPush = { at: new Date().toISOString(), committed: false, assistants: sites.map((s) => s.id) }; this.remember(); return { committed: false, files: 0 }; }
      const tree = await this.api('POST', '/git/trees', { base_tree: snap.treeSha, tree: changes });
      const names = sites.length > 3 ? `${sites.length} assistants` : sites.map((s) => s.id).join(', ');
      const commit = await this.api('POST', '/git/commits', { message: `Update ${names} (${reason}) ${COMMIT_MARK}`, tree: tree.sha, parents: [snap.commitSha] });
      try {
        await this.api('PATCH', `/git/refs/heads/${encodeURIComponent(this.settings.branch)}`, { sha: commit.sha });
      } catch (error) {
        if (error.status === 422 && attempt === 0) continue;   // someone pushed meanwhile: rebuild on the new head once
        throw error;
      }
      this.status.lastPush = { at: new Date().toISOString(), committed: true, commit: commit.sha.slice(0, 7), files: changes.length, assistants: sites.map((s) => s.id) };
      this.status.lastError = '';
      this.remember();
      return { committed: true, files: changes.length, commit: commit.sha };
    }
    throw new Error('github_push_conflict');
  }

  /** Recent version tags, newest first: [{ name, commit, url }]. */
  async listTags() {
    if (!this.configured) throw new Error('github_not_configured');
    const tags = await this.api('GET', '/tags?per_page=50');
    return (tags || []).map((t) => ({ name: t.name, commit: String(t.commit?.sha || '').slice(0, 7), url: `https://github.com/${this.settings.repo}/tree/${encodeURIComponent(t.name)}` }));
  }

  /**
   * Tags the current head of the branch as a version (annotated tag with a message). Any assistant changes still
   * waiting for their debounced commit are pushed first, so the tag includes them.
   */
  async createTag(name, message = '') {
    if (!this.configured) throw new Error('github_not_configured');
    const tag = String(name || '').trim();
    if (!/^[A-Za-z0-9][A-Za-z0-9._\/-]{0,99}$/.test(tag) || tag.includes('..') || tag.endsWith('.lock') || tag.endsWith('/')) throw new Error('invalid_tag_name');
    if (this.pending.size) {
      clearTimeout(this.timer);
      const batch = new Map(this.pending);
      this.pending.clear();
      await this.push([...batch.keys()], 'before tag');
    }
    const snap = await this.snapshot();
    if (!snap) throw new Error('github_repo_empty');
    const note = String(message || '').trim().slice(0, 2000) || `Version ${tag}`;
    const object = await this.api('POST', '/git/tags', { tag, message: note, object: snap.commitSha, type: 'commit' });
    try {
      await this.api('POST', '/git/refs', { ref: `refs/tags/${tag}`, sha: object.sha });
    } catch (error) {
      if (error.status === 422) throw new Error('tag_exists');
      throw error;
    }
    return { name: tag, commit: snap.commitSha.slice(0, 7), url: `https://github.com/${this.settings.repo}/tree/${encodeURIComponent(tag)}` };
  }

  /**
   * Import the given folders from GitHub (all folders when ids is empty). Only differing folders are applied.
   * source: what started it — 'manual' (Pull all), 'check' (periodic), 'webhook' — shown on the admin page.
   */
  async pull(ids = [], source = 'manual') {
    if (!this.configured) throw new Error('github_not_configured');
    const snap = await this.snapshot();
    if (!snap) { this.status.lastPull = { at: new Date().toISOString(), source, all: !ids.length, imported: [], unchanged: [], rejected: [], unknown: [], created: [] }; this.remember(); return { imported: [], unchanged: [], rejected: [], unknown: [] }; }
    const folders = {};
    for (const [path, sha] of Object.entries(snap.files)) {
      const slash = path.indexOf('/');
      if (slash < 1 || path.indexOf('/', slash + 1) !== -1) continue;   // only <id>/<file>
      const id = path.slice(0, slash);
      if (ids.length && !ids.includes(id)) continue;
      (folders[id] ||= {})[path.slice(slash + 1)] = sha;
    }
    const sites = new Map(this.store.sites().map((s) => [s.id, s]));
    const result = { imported: [], unchanged: [], rejected: [], unknown: [], created: [], versioned: [] };
    for (const [id, files] of Object.entries(folders)) {
      let site = sites.get(id);
      if (!site) {
        // A new assistant folder (e.g. written by ChatGPT): create the assistant, then import its files below.
        // Its own transferTargets are kept as written (none if absent), so other assistants are not changed.
        // It has no website connection until a token is created for it under Access.
        if (!/^[a-z0-9][a-z0-9-_]{1,63}$/.test(id) || !files[`${id}-assistant.json`]) { result.unknown.push(id); continue; }
        try {
          const meta = parsePackage({ [`${id}-assistant.json`]: Buffer.from(String((await this.api('GET', `/git/blobs/${files[`${id}-assistant.json`]}`)).content || ''), 'base64').toString('utf8') });
          ({ site } = this.store.addSite({ id, transferTargets: meta.fields.transferTargets || [], leadCapture: meta.fields.leadCapture ?? true, internal: meta.fields.internal === true }));
          result.created.push(id);
        } catch (error) { result.rejected.push({ id, error: `create_failed: ${String(error.code || error.message)}` }); continue; }
      }
      const current = siteToPackage(site);
      const same = Object.keys(files).length === Object.keys(current).length && Object.entries(files).every(([name, sha]) => current[name] !== undefined && blobSha(current[name]) === sha);
      if (same) {
        // Versions written only in commit messages ("<id> 0.0.1: ..."): adopt the latest one once.
        if (!site.assistantVersion && await this.adoptCommitVersion(id)) result.versioned.push(id);
        else result.unchanged.push(id);
        continue;
      }
      const contents = {};
      for (const [name, sha] of Object.entries(files)) {
        const blob = await this.api('GET', `/git/blobs/${sha}`);
        contents[name] = Buffer.from(String(blob.content || ''), 'base64').toString('utf8');
      }
      const parsed = parsePackage(contents);
      try {
        // The folder is the whole assistant: knowledge is always the complete manual set (possibly empty).
        this.store.importPackage(id, { fields: pickFields(parsed.fields), knowledge: parsed.knowledge }, { source: 'github' });
        result.imported.push(id);
        if (!parsed.fields.assistantVersion && !site.assistantVersion && await this.adoptCommitVersion(id)) result.versioned.push(id);
      } catch (error) {
        result.rejected.push({ id, error: String(error.code || error.message) });
      }
    }
    this.status.lastPull = { at: new Date().toISOString(), source, all: !ids.length, ...result };
    this.remember();
    this.status.unknownFolders = result.unknown;
    this.status.created = result.created;
    this.status.rejected = result.rejected;
    if (!result.rejected.length) this.status.lastError = '';
    return result;
  }

  /** GitHub push webhook: verify the signature, skip our own commits, pull the touched folders. */
  handleWebhook(headers, raw) {
    const { webhookSecret, branch, pullOnWebhook } = this.settings;
    if (!this.configured || !webhookSecret) return { status: 404, body: { error: 'not_configured' } };
    const given = String(headers['x-hub-signature-256'] || '');
    const expected = 'sha256=' + createHmac('sha256', webhookSecret).update(raw).digest('hex');
    if (given.length !== expected.length || !timingSafeEqual(Buffer.from(given), Buffer.from(expected))) return { status: 401, body: { error: 'bad_signature' } };
    const event = String(headers['x-github-event'] || '');
    if (event === 'ping') return { status: 200, body: { ok: true } };
    if (event !== 'push') return { status: 202, body: { ignored: event } };
    let payload;
    try { payload = JSON.parse(raw.toString('utf8')); } catch { return { status: 400, body: { error: 'invalid_json' } }; }
    if (payload.ref !== `refs/heads/${branch}`) return { status: 202, body: { ignored: 'other_branch' } };
    if (!pullOnWebhook) return { status: 202, body: { ignored: 'pull_disabled' } };
    const commits = (payload.commits || []).filter((c) => !String(c.message || '').includes(COMMIT_MARK));
    if (!commits.length) return { status: 202, body: { ignored: 'own_commit' } };
    const ids = new Set();
    for (const c of commits) for (const p of [...(c.added || []), ...(c.modified || []), ...(c.removed || [])]) { const s = p.indexOf('/'); if (s > 0) ids.add(p.slice(0, s)); }
    if (!ids.size) return { status: 202, body: { ignored: 'no_assistant_folders' } };
    this.serial(() => this.pull([...ids], 'webhook'));
    return { status: 202, body: { pulling: [...ids] } };
  }
}

const EDITABLE = ['name', 'assistantVersion', 'systemPrompt', 'routeLabel', 'leadCapture', 'leadInstructions', 'fallback', 'strict', 'internal', 'transferTargets', 'tests'];
function pickFields(fields) { return Object.fromEntries(EDITABLE.filter((k) => fields[k] !== undefined).map((k) => [k, fields[k]])); }

export const newWebhookSecret = () => randomBytes(24).toString('hex');
