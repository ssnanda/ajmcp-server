import http from 'node:http';
import { randomUUID, createHash } from 'node:crypto';
import { identityForBearer, authorizeSite } from './auth.js';
import { Limiter } from './limits.js';
import { InputError } from './provider.js';
import { describeModel } from './master.js';
import { runChat, runFollowup } from './chat.js';
import { FollowupStore, ID_RE as FOLLOWUP_ID_RE, cleanHistory } from './followups.js';
import { routeChat, ConversationStore, KEY_RE } from './routing.js';
import { LeadLimiter } from './leads.js';
import { runAgent, installedToolVersions } from './agents.js';
import { handleMcp } from './mcp.js';
import { handleAssistantMcp, connectionForToken, connectionTokenFrom } from './assistant-mcp.js';
import { GitHubSync } from './github-sync.js';
import { APP_VERSION } from './version.js';
import { createAdmin, Stats } from './admin.js';
import { handleSiteApi } from './siteapi.js';
import { runAssistantTurn } from './assistant.js';
import { SettingsStore } from './store.js';
import { ActivityLog } from './activity.js';
import { SpamFilter } from './filter.js';
import { ActionStore, ACTION_ID_RE, cleanOffer, packOffer, actionLine } from './actions.js';
import { StateStore, CALLER_STATES } from './lifecycle.js';
import { maskSensitive } from './privacy.js';

function json(res, status, data, requestId) {
  if (res.headersSent) return;
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'X-Request-ID': requestId
  });
  res.end(JSON.stringify(data));
}

async function readBody(req, maxBytes) {
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > maxBytes) throw new InputError('request_too_large', 413);
    chunks.push(chunk);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); }
  catch { throw new InputError('invalid_json'); }
}

function validateHostHeader(req, config) {
  if (config.allowedHosts.size) {
    const host = String(req.headers.host || '').replace(/:\d+$/, '').toLowerCase();
    if (!config.allowedHosts.has(host)) return false;
  }
  return true;
}

function validateHost(req, config) {
  if (!validateHostHeader(req, config)) return false;
  const origin = req.headers.origin;
  if (origin && !config.allowedOrigins.has(origin)) return false;
  return true;
}

function prepareAjcoreChat(body, config) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new InputError('invalid_request');
  if (!(Number.isSafeInteger(body.sessionId) && body.sessionId > 0)) throw new InputError('invalid_session_id');
  if (typeof body.message !== 'string' || !body.message.trim() || body.message.length > config.maxMessageChars) {
    throw new InputError('invalid_message');
  }
  const history = body.history === undefined ? [] : body.history;
  if (!Array.isArray(history) || history.length > config.maxMessages - 1) throw new InputError('invalid_history');
  const messages = [...history, { role: 'user', content: body.message }];
  return { sessionId: body.sessionId, messages };
}

/** What a request is for (Activity label/filter). Clients send `purpose` in the body or an X-AJMCP-Purpose header,
 *  e.g. "email-triage". Until a client does, a prompt with an <<<EMAIL block is recognised as email triage. */
const PURPOSE_RE = /^[A-Za-z0-9][A-Za-z0-9 _-]{0,31}$/;
function requestPurpose(req, body) {
  const given = String((body && body.purpose) || req.headers['x-ajmcp-purpose'] || '').trim();
  if (PURPOSE_RE.test(given)) return given.toLowerCase();
  const msgs = body && Array.isArray(body.messages) ? body.messages : [];
  const text = typeof (body && body.message) === 'string' ? body.message : (msgs.find((m) => m && m.role === 'user') || {}).content;
  if (typeof text !== 'string') return undefined;
  // Older AJOps versions sent these through a customer assistant without saying so.
  if (text.includes('<<<EMAIL')) return 'email-triage';
  if (body.visitor || body.channel || body.leadTool) return undefined;   // a customer typed this: never taken for our own work
  if (text.startsWith('Review one group of bookkeeping transactions')) return 'bookkeeping';
  if (text.startsWith('Write the first text message our team sends to this lead')) return 'lead-outreach';
  if (text.startsWith('A staff member is preparing a follow-up')) return 'lead-draft';
  return undefined;
}
/** Back-office AI work, not a customer talking: no spam filter, follow-up, routing, actions or chat transcript. */
const INTERNAL_PURPOSES = new Set(['email-triage', 'bookkeeping', 'insurance', 'lead-outreach', 'lead-draft', 'internal', 'email-review']);

/** What an internal assistant's token may reach: its tasks, and its own settings. Everything else talks to customers. */
const internalRoute = (path) => ['/v1/assistant', '/v1/capabilities', '/v1/access-token'].includes(path) || path.startsWith('/v1/site/');
const JOB_RE = /^[A-Za-z0-9][A-Za-z0-9:._-]{0,63}$/;

/** Short stable id for one chat, used only to group Activity rows. Never contains message text. */
function conversationTag(conversationId, messages) {
  const first = Array.isArray(messages) ? messages.find((m) => m && m.role === 'user' && typeof m.content === 'string') : null;
  const seed = conversationId || (first ? first.content : '');
  return seed ? createHash('sha256').update(String(seed)).digest('hex').slice(0, 8) : undefined;
}

/** Facts the plugin passes along with a chat message; all optional, all length-limited. */
const channelIsSms = (body) => body.channel === 'sms';

/** Who the filter tracks: one conversation per site + channel + (SMS conversation key | chat session). */
function filterMeta(site, body) {
  const v = body.visitor && typeof body.visitor === 'object' ? body.visitor : {};
  const label = [v.name, v.email, v.phone].filter((x) => typeof x === 'string' && x.trim()).join(' · ');
  return {
    site: site.id,
    channel: body.channel === 'sms' ? 'sms' : 'chat',
    conversationKey: body.channel === 'sms' && KEY_RE.test(String(body.conversationKey || '')) ? String(body.conversationKey) : '',
    sessionId: Number.isSafeInteger(body.sessionId) ? body.sessionId : null,
    label
  };
}
/** The follow-up id of a conversation: the filter's id plus the caller's website (siteUuid), see FollowupStore.key. */
const followupSiteUuid = (body) => (/^[A-Za-z0-9-]{8,100}$/.test(String(body.siteUuid || '')) ? String(body.siteUuid) : '');
const followupKey = (meta, body) => FollowupStore.key({ ...meta, siteUuid: followupSiteUuid(body) });
const filterSender = (body) => { const v = body.visitor && typeof body.visitor === 'object' ? body.visitor : {}; return { phone: String(v.phone || ''), email: String(v.email || '') }; };

function chatContext(body, sessionId) {
  const text = (value, max) => (typeof value === 'string' ? value.replace(/[\u0000-\u001f]+/g, ' ').trim().slice(0, max) : '');
  const page = text(body.page, 300);
  const visitor = body.visitor && typeof body.visitor === 'object' ? body.visitor : {};
  const siteUuid = text(body.siteUuid, 100);
  return {
    conversationId: sessionId ? String(sessionId) : text(body.conversationId, 64),
    siteUuid: /^[A-Za-z0-9-]{8,100}$/.test(siteUuid) ? siteUuid : '',
    page: /^https?:\/\//.test(page) ? page : '',
    visitor: { name: text(visitor.name, 120), email: text(visitor.email, 254), phone: text(visitor.phone, 30) },
    // The website's plugin saves leads in AJCore; it says so with leadTool: true.
    leadTool: body.leadTool === true,
    // Which channel the visitor is on (text messages get short plain replies) and whether the caller can act on a human handoff.
    channel: body.channel === 'sms' ? 'sms' : 'chat',
    handoff: body.handoff === true,
    // Things the caller knows to be true right now, e.g. that its team was already alerted to an emergency.
    facts: (Array.isArray(body.facts) ? body.facts : []).slice(0, 3).map((f) => text(f, 300)).filter(Boolean),
    // Text-message conversations: a stable id (line + customer) so the server can remember which assistant is active.
    conversationKey: channelIsSms(body) && KEY_RE.test(String(body.conversationKey || '')) ? String(body.conversationKey) : ''
  };
}

export function createAjmcpServer(config, { fetchFn = fetch, agentRunner = runAgent, mcpHandler = handleMcp, toolVersions = installedToolVersions, store = new SettingsStore(config), followupStore = null } = {}) {
  const limiter = new Limiter(config);
  const stats = new Stats();
  const activity = new ActivityLog();
  const leadLimiter = new LeadLimiter();
  const convs = new ConversationStore(config.dataDir);
  convs.load();
  // Pre-AI spam / solicitation / abuse filter (src/filter.js): every customer message passes through it first.
  const filter = new SpamFilter(config.dataDir);
  filter.load();
  // Inactivity follow-ups (src/followups.js): scheduled after AI answers, generated here, delivered by the caller.
  const followups = followupStore || new FollowupStore(config.dataDir);
  if (!followupStore) followups.load();
  // Business actions the assistants ask for (src/actions.js) and the shared conversation states (src/lifecycle.js).
  const actions = new ActionStore(config.dataDir);
  actions.load();
  const states = new StateStore(config.dataDir);
  states.load();
  // Server-side follow-up eligibility: the spam filter's verdict and, for SMS, the routing session still being the same.
  const followupDeps = { stateOf: (key) => states.get(key), filterStatus: (key) => filter.statusOf(key), sessionStartOf: (site, key) => (convs.get(site, key) || {}).sessionStart || null };
  // The admin UI exists only when ADMIN_USER / ADMIN_PASSWORD_HASH are configured (see DATA_DIR).
  // Two-way GitHub sync of assistants: every saved change is queued for a commit (an import that came FROM
  // GitHub is skipped; it would only find identical files anyway).
  const github = new GitHubSync({ store, fetchFn, log: (code, detail) => console.warn(JSON.stringify({ t: new Date().toISOString(), event: code, detail })) });
  store.onSitesChanged = (ids, reason) => { if (reason !== 'github') github.queuePush(ids, reason); };
  github.start();   // periodic GitHub check + pull (Settings › GitHub sync › Check GitHub every)
  const admin = config.adminUser
    ? createAdmin({ config, store, stats, activity, convs, filter, followups, actions, states, fetchFn, readBody, github })
    : null;

  /** Runs the model until it answers the customer or needs an action AJOps has not run yet. A write that already
   *  succeeded with the same arguments is answered from its earlier result, so it can never run twice. */
  async function converse(run, acts, ckey) {
    for (;;) {
      const reply = await run();
      filter.aiUsage(reply.usage);
      const dup = reply.action && reply.action.effect === 'write' ? actions.duplicateOf(ckey, reply.action.name, reply.action.args) : null;
      if (!dup) return reply;
      acts.done.push({ name: reply.action.name, args: reply.action.args, status: dup.status === 'requested' ? 'pending' : dup.status, message: `Already done earlier in this conversation. ${dup.message}`.trim(), data: dup.data });
    }
  }

  /** Records one finished AI turn of a customer conversation (filter, state, follow-up, transcript) and builds the response. */
  function finishTurn({ site, body, meta, ckey, reply, note, context, messages, acts, hop, requestId, entryReply = {} }) {
    const base = { requestId, site: site.id, ...(meta.sessionId != null ? { sessionId: meta.sessionId } : {}), senderName: 'AJMCP AI', provider: reply.provider, model: reply.model, usage: reply.usage, ...entryReply,
      ...(Array.isArray(reply.modelFailures) && reply.modelFailures.length ? { modelFailures: reply.modelFailures } : {}) };
    const assistant = reply.assistant || site.id;
    const info = { channel: meta.channel, label: note.visitor || meta.label, assistant };
    const add = (line) => { if (Array.isArray(note.transcript)) note.transcript.push(line); };
    const suppressed = (decision, text) => {
      note.filtered = `${decision.action}:${decision.kind}`;
      add({ role: 'tool', name: 'filter', content: `${text} · ${decision.kind}: ${decision.reason}` });
      followups.cancelConversation(ckey, 'spam_filter');
      states.set(ckey, filter.statusOf(SpamFilter.key(meta)) === 'suspended' ? 'suspended' : 'spam', { ...info, reason: decision.reason });
      return { ...base, assistant, reply: '', filtered: { action: 'filter', kind: decision.kind, reason: decision.reason }, state: states.get(ckey) };
    };
    const message = [...messages].reverse().find((m) => m.role === 'user')?.content || '';
    let { text = '', handoff } = reply;
    if (reply.spam) {
      const decision = filter.check({ text: message, sender: context.visitor, meta, aiSpam: reply.spam });
      if (decision.action === 'filter') return suppressed(decision, 'Flagged as spam by the assistant, no reply sent');
      handoff = 'The assistant was unsure about this message';   // protected sender or wording: a person looks at it
    }
    if (reply.abuse) {
      const decision = filter.check({ text: message, sender: context.visitor, meta, aiAbuse: true });
      if (decision.action === 'filter') return suppressed(decision, 'Suspended after repeated abuse, no reply sent');
      note.filtered = 'ai_flagged';
    }
    if (reply.action) {
      const rec = actions.request({ conversation: ckey, site: site.id, siteUuid: followupSiteUuid(body), assistant, channel: meta.channel, ...reply.action, visitor: info.label, hop,
        turn: { messages, hop, context: { ...context, actions: undefined, routing: undefined }, offer: packOffer(acts.offer), done: acts.done, meta, siteUuid: followupSiteUuid(body), sessionStart: reply.sessionStart || null } });
      add(actionLine(rec));
      states.set(ckey, 'awaiting_action', { ...info, reason: rec.name });
      return { ...base, assistant, ...(reply.routed ? { routed: reply.routed } : {}), reply: '', action: { id: rec.id, name: rec.name, args: reply.action.args }, state: 'awaiting_action' };
    }
    if (reply.actionError) note.actionError = reply.actionError;
    add({ role: 'assistant', content: text });
    followups.outcome(ckey, { lead: Boolean(reply.lead), handoff: handoff !== undefined });
    states.set(ckey, handoff !== undefined ? 'human_requested' : 'awaiting_customer', { ...info, reason: handoff || '' });
    // A plain answer schedules one inactivity follow-up; a handoff (waiting for a person), an abuse flag or an empty reply never does.
    if (text && handoff === undefined && !reply.abuse) {
      followups.schedule({ site: site.id, assistant, channel: meta.channel, sessionId: meta.sessionId, conversationKey: meta.conversationKey, siteUuid: followupSiteUuid(body), sessionStart: reply.sessionStart || null, visitor: info.label });
    }
    return { ...base, assistant, reply: text, ...(reply.lead ? { lead: reply.lead } : {}), ...(reply.leadError ? { leadError: reply.leadError } : {}), ...(handoff !== undefined ? { handoff } : {}), ...(reply.routed ? { routed: reply.routed } : {}), state: states.get(ckey) };
  }

  return http.createServer(async (req, res) => {
    const id = randomUUID();
    const start = Date.now();
    const path = new URL(req.url || '/', 'http://localhost').pathname;
    // /assistants/mcp/<token> carries a token in the path: logs and the activity list only ever see the bare route.
    const isAssistantMcp = path === '/assistants/mcp' || path.startsWith('/assistants/mcp/');
    const logRoute = isAssistantMcp ? '/assistants/mcp' : path;
    let status = 500;
    const note = {};   // bounded admin audit details; never credentials or arbitrary request bodies
    const adminTest = req.method === 'POST' && path.startsWith('/admin/api/') && path.endsWith('/test');
    const live = adminTest ? activity.start({ t: new Date().toISOString(), requestId: id, route: 'admin test' }, note)
      : path.startsWith('/v1/') || path === '/mcp' || isAssistantMcp || path === '/github/webhook' ? activity.start({ t: new Date().toISOString(), requestId: id, method: req.method, route: logRoute }, note) : null;
    try {
      // Health probes reach the pod using its internal IP/Host, not the public OpenShift Route.
      // No secrets or tenant information are exposed by these probe endpoints.
      if (req.method === 'GET' && path === '/health/live') {
        status = 200; return json(res, status, { status: 'live', version: APP_VERSION }, id);
      }
      if (req.method === 'GET' && path === '/health/ready') {
        status = 200; return json(res, status, { status: 'ready' }, id);
      }
      // The admin UI is a same-origin browser app: it has its own session login and Origin check.
      if (admin && (path === '/admin' || path.startsWith('/admin/'))) {
        if (!validateHostHeader(req, config)) { status = 403; return json(res, status, { error: 'untrusted_origin_or_host' }, id); }
        await admin(req, res, path);
        status = res.statusCode; return;
      }
      // GitHub push webhook for the assistants repo: authenticated by its HMAC signature, not a bearer token.
      if (req.method === 'POST' && path === '/github/webhook') {
        if (!validateHostHeader(req, config)) { status = 403; return json(res, status, { error: 'untrusted_origin_or_host' }, id); }
        const chunks = [];
        let size = 0;
        for await (const chunk of req) { size += chunk.length; if (size > 2_000_000) { status = 413; return json(res, status, { error: 'request_too_large' }, id); } chunks.push(chunk); }
        const out = github.handleWebhook(req.headers, Buffer.concat(chunks));
        note.site = 'github'; if (out.body.error) note.error = out.body.error;
        status = out.status; return json(res, status, out.body, id);
      }
      // Assistant-management MCP: short-lived connection tokens from admin › Connections. Server-to-server clients
      // (Claude Code, ChatGPT connectors) send no browser Origin, so only the Host is checked here.
      if (isAssistantMcp && ['POST', 'GET', 'DELETE'].includes(req.method)) {
        if (!validateHostHeader(req, config)) { status = 403; note.error = 'untrusted_host'; return json(res, status, { error: 'untrusted_origin_or_host' }, id); }
        const connection = connectionForToken(connectionTokenFrom(req, path), store);
        if (!connection) { status = 401; note.error = 'bad_or_expired_connection_token'; return json(res, status, { error: 'unauthorized' }, id); }
        note.site = 'connection'; note.via = `${connection.label} (${connection.scope})`;
        store.touchConnection(connection.id);
        await handleAssistantMcp(req, res, { store, config, limiter, connection, fetchFn, github });
        status = res.statusCode; return;
      }
      if (!validateHost(req, config)) { status = 403; note.error = 'untrusted_origin_or_host'; note.host = String(req.headers.host || ''); return json(res, status, { error: 'untrusted_origin_or_host' }, id); }
      const identity = identityForBearer(req.headers.authorization, config);
      if (!identity) { status = 401; note.error = req.headers.authorization ? 'bad_or_disabled_token' : 'no_token'; return json(res, status, { error: 'unauthorized' }, id); }
      note.site = identity.id; note.via = identity.via;
      if (identity.site?.internal && !internalRoute(path)) { status = 403; note.error = 'internal_assistant'; return json(res, status, { error: 'internal_assistant' }, id); }

      if (path === '/mcp' && ['POST', 'GET', 'DELETE'].includes(req.method)) {
        const site = authorizeSite(identity);
        if (!site) { status = 403; return json(res, status, { error: 'site_token_required' }, id); }
        await mcpHandler(req, res, site, config, limiter, fetchFn);
        status = res.statusCode; return;
      }
      if (req.method === 'GET' && path === '/v1/capabilities') {
        const effective = identity.kind === 'site' ? describeModel(identity.site, config) : null;
        status = 200;
        return json(res, status, {
          version: APP_VERSION, id: identity.id,
          kind: identity.kind, provider: effective?.provider || null, model: effective?.model || null,
          ...(identity.site?.internal ? { internal: true } : {}),
          endpoints: identity.site?.internal ? ['/v1/assistant'] : ['/v1/chat', '/v1/ajcore/reply', '/v1/actions', '/v1/conversations', '/v1/assistant', '/v1/followups', '/mcp'],
          agentsEnabled: identity.kind === 'admin' && config.enableAgentJobs
        }, id);
      }
      // A named integration token may revoke itself during Disconnect. Primary site tokens remain admin-managed.
      if (req.method === 'DELETE' && path === '/v1/access-token') {
        const site = authorizeSite(identity);
        if (!site) { status = 403; return json(res, status, { error: 'site_token_required' }, id); }
        if (!identity.tokenId) { status = 403; return json(res, status, { error: 'named_token_required' }, id); }
        store.removeToken(site.id, identity.tokenId);
        status = 200; return json(res, status, { ok: true }, id);
      }
      if (req.method === 'GET' && path === '/v1/admin/tools') {
        if (identity.kind !== 'admin') { status = 403; return json(res, status, { error: 'admin_required' }, id); }
        status = 200; return json(res, status, { tools: await toolVersions() }, id);
      }
      // The website's plugin edits its own site's behavior and knowledge here (a site token can only reach its own site).
      if (path.startsWith('/v1/site/')) {
        const site = authorizeSite(identity);
        if (!site) { status = 403; return json(res, status, { error: 'site_token_required' }, id); }
        const result = await handleSiteApi({ req, path, site, store, config, readBody, limiter, identity });
        if (!result) { status = 404; return json(res, status, { error: 'not_found' }, id); }
        status = result.status; return json(res, status, result.body, id);
      }
      // Pre-AI filter for the website's own integration (AJOps): a read-only verdict for a message (no AI, nothing recorded),
      // e.g. to skip the staff alert for spam; and staff status for one of the site's own conversations
      // (status: restore = "Not spam", resume normal processing | spam = mark as spam).
      if (req.method === 'POST' && (path === '/v1/filter/check' || path === '/v1/filter/status')) {
        const site = authorizeSite(identity);
        if (!site) { status = 403; return json(res, status, { error: 'site_token_required' }, id); }
        const body = (await readBody(req, 16_384)) || {};
        const meta = filterMeta(site, body);
        if (path.endsWith('/status')) {
          if (!['restore', 'spam'].includes(body.status)) { status = 400; return json(res, status, { error: 'invalid_status' }, id); }
          const ok = filter.setStatus(SpamFilter.key(meta), body.status, meta, typeof body.message === 'string' ? body.message.slice(0, 2000) : '');
          const ckey = followupKey(meta, body);
          if (body.status === 'spam') followups.cancelConversation(ckey, 'spam_filter');
          states.set(ckey, body.status === 'spam' ? 'spam' : 'ai_active', { by: 'staff', channel: meta.channel, label: meta.label, reason: body.status === 'spam' ? 'Marked as spam' : 'Restored' });
          status = 200; return json(res, status, { ok }, id);
        }
        if (typeof body.message !== 'string' || !body.message.trim()) { status = 400; return json(res, status, { error: 'invalid_message' }, id); }
        // A customer message is arriving on this conversation: a pending follow-up is cancelled now (the filter itself stays read-only).
        followups.customerActivity(followupKey(meta, body));
        const decision = filter.check({ text: body.message, sender: filterSender(body), meta, dryRun: true });
        status = 200; return json(res, status, { action: decision.action, kind: decision.kind, reason: decision.reason }, id);
      }
      // What only the caller sees: a person took over, the conversation was closed or handed back to the AI; and which
      // business a conversation our team started belongs to.
      if (req.method === 'POST' && (path === '/v1/conversations/state' || path === '/v1/conversations/assign')) {
        const site = authorizeSite(identity);
        if (!site) { status = 403; return json(res, status, { error: 'site_token_required' }, id); }
        const body = (await readBody(req, 16_384)) || {};
        const meta = filterMeta(site, body);
        if (!meta.conversationKey && meta.sessionId == null) { status = 400; return json(res, status, { error: 'invalid_conversation' }, id); }
        if (path.endsWith('/assign')) {
          const target = config.sites.find((x) => x.id === body.assistant && !x.disabled && !x.internal);
          if (!meta.conversationKey || !target || !(target.id === site.id || (site.transferTargets || []).includes(target.id))) { status = 400; return json(res, status, { error: 'invalid_assistant' }, id); }
          status = 200; return json(res, status, { ok: convs.assign(site.id, meta.conversationKey, { assistant: target.id, about: typeof body.about === 'string' ? body.about : '' }) }, id);
        }
        if (!CALLER_STATES.includes(body.state)) { status = 400; return json(res, status, { error: 'invalid_state' }, id); }
        const ckey = followupKey(meta, body);
        if (body.state !== 'ai_active') followups.cancelConversation(ckey, body.state === 'human_active' ? 'staff_claimed' : body.state === 'human_requested' ? 'human_queue' : 'session_closed');
        states.set(ckey, body.state, { by: body.by === 'staff' ? 'staff' : 'ajops', reason: typeof body.reason === 'string' ? body.reason : '', label: meta.label, channel: meta.channel });
        status = 200; return json(res, status, { ok: true, state: body.state }, id);
      }
      // The outcome of an action the caller ran (src/actions.js). The assistant continues the same turn: the response is
      // shaped like /v1/ajcore/reply and may ask for the next action.
      if (req.method === 'POST' && path.startsWith('/v1/actions/')) {
        const site = authorizeSite(identity);
        if (!site) { status = 403; return json(res, status, { error: 'site_token_required' }, id); }
        const m = /^\/v1\/actions\/([a-f0-9]{24})\/result$/.exec(path);
        if (!m || !ACTION_ID_RE.test(m[1])) { status = 404; return json(res, status, { error: 'not_found' }, id); }
        const body = (await readBody(req, 32_768)) || {};
        note.purpose = 'action';
        // Taken before the result is accepted, so a busy server can be retried without losing the turn.
        const slot = limiter.acquire(identity);
        if (!slot.ok) { status = slot.status; note.error = slot.code; return json(res, status, { error: slot.code }, id); }
        try {
        const out = actions.complete(m[1], site.id, body);
        if (out.error) { status = out.error === 'not_found' ? 404 : out.duplicate ? 409 : 400; note.error = out.error; return json(res, status, { error: out.error }, id); }
        const { it, turn } = out;
        Object.assign(note, { channel: it.channel, assistant: it.assistant, visitor: it.visitor });
        if (!turn) { status = 200; return json(res, status, { ok: true, reply: '' }, id); }
        const { messages, context, meta } = turn;
        const ckey = it.conversation;
        if (meta.sessionId != null) note.sessionId = meta.sessionId;
        if (meta.conversationKey) note.conversationKey = meta.conversationKey;
        const active = config.sites.find((x) => x.id === it.assistant && !x.disabled && !x.internal) || site;
        Object.assign(note, describeModel(active, config));
        const acts = { offer: cleanOffer(turn.offer), done: [...(turn.done || []), it], earlier: [] };
        acts.earlier = actions.earlier(ckey, acts.done.map((d) => d.id).filter(Boolean));
        note.transcript = [...messages.map(({ role, content }) => ({ role, content })), ...acts.done.map(actionLine)];
          let reply;
          try { reply = await converse(() => runChat({ site: active, messages, context: { ...context, actions: acts }, config, fetchFn, limiter: leadLimiter }), acts, ckey); }
          catch (error) { stats.fail(site.id, error.code || error.message); throw error; }
          stats.ok(site.id);
          Object.assign(note, { provider: reply.provider, model: reply.model, fallback: reply.fallback });
          status = 200;
          return json(res, status, finishTurn({ site, body: { siteUuid: turn.siteUuid }, meta, ckey, reply: { ...reply, assistant: active.id, sessionStart: turn.sessionStart }, note, context, messages, acts, hop: turn.hop + 1, requestId: id }), id);
        } finally { slot.release(); }
      }
      // Inactivity follow-ups for the caller's own conversations (see src/followups.js for the flow).
      if (req.method === 'POST' && path.startsWith('/v1/followups/')) {
        const site = authorizeSite(identity);
        if (!site) { status = 403; return json(res, status, { error: 'site_token_required' }, id); }
        const body = (await readBody(req, 64_000)) || {};
        note.purpose = 'followup';
        if (path === '/v1/followups/due') { status = 200; return json(res, status, { items: followups.due(site.id, followupDeps, 20, followupSiteUuid(body)) }, id); }
        const m = /^\/v1\/followups\/([a-f0-9]{16})\/(generate|result|skip)$/.exec(path);
        if (!m || !FOLLOWUP_ID_RE.test(m[1])) { status = 404; return json(res, status, { error: 'not_found' }, id); }
        const [, fid, op] = m;
        if (op === 'generate') {
          const peek = followups.items.get(fid);
          const history = cleanHistory(body.history, { since: peek && peek.channel === 'sms' ? peek.sessionStart || 0 : 0 });
          const claimed = followups.claim(fid, site.id, history, followupDeps);
          if (claimed.error) { status = 404; note.error = claimed.error; return json(res, status, { error: claimed.error }, id); }
          if (claimed.skip) { status = 200; note.filtered = `followup:${claimed.skip}`; return json(res, status, { skip: claimed.skip }, id); }
          const it = claimed.it;
          // The conversation's active assistant answers (SMS can be routed away from the token's own assistant).
          const usable = (sid) => config.sites.find((x) => x.id === sid && !x.disabled && !x.internal);
          const active = (it.channel === 'sms' && it.conversationKey && usable((convs.get(site.id, it.conversationKey) || {}).active)) || usable(it.assistant) || site;
          Object.assign(note, describeModel(active, config), { channel: it.channel, assistant: active.id });
          if (it.sessionId != null) note.sessionId = it.sessionId;
          if (it.conversationKey) note.conversationKey = it.conversationKey;
          const slot = limiter.acquire(identity);
          if (!slot.ok) { followups.generated(it, { text: null, reason: 'rate_limited' }); status = slot.status; note.error = slot.code; return json(res, status, { error: slot.code }, id); }
          try {
            const out = await runFollowup({ site: active, history, channel: it.channel, minutes: it.minutes, config, fetchFn });
            note.provider = out.provider; note.model = out.model; note.fallback = out.fallback;
            const ready = followups.generated(it, { ...out, history });
            stats.ok(site.id);
            status = 200;
            if (!ready) { note.filtered = `followup:${out.reason || it.reason || 'cancelled'}`; return json(res, status, { skip: out.reason || it.reason || 'cancelled' }, id); }
            return json(res, status, { text: ready.text, assistant: active.id }, id);
          } catch (error) {
            followups.generated(it, { text: null, reason: 'ai_error' });
            stats.fail(site.id, error.code || error.message);
            throw error;
          } finally { slot.release(); }
        }
        const out = followups.result(fid, site.id, op === 'skip' ? 'skipped' : body.status === 'sent' ? 'sent' : 'skipped', body.reason);
        if (out.error) { status = out.error === 'not_found' ? 404 : 409; note.error = out.error; return json(res, status, { error: out.error }, id); }
        const it = out.it;
        Object.assign(note, { channel: it.channel, assistant: it.assistant, provider: it.provider, model: it.model });
        if (it.sessionId != null) note.sessionId = it.sessionId;
        if (it.conversationKey) note.conversationKey = it.conversationKey;
        if (it.status === 'sent') {
          // Kept in the conversation's own transcript (Activity + the same GitHub chat file as the rest of the conversation).
          if (it.visitor) note.visitor = it.visitor;
          note.transcript = [...(it.history || []), { role: 'tool', name: 'followup', content: `Inactivity follow-up after ${it.minutes} min without a reply` }, { role: 'assistant', content: it.text }];
        } else note.filtered = `followup:${it.reason}`;
        status = 200; return json(res, status, { ok: true, status: it.status }, id);
      }
      if (req.method === 'POST' && (path === '/v1/chat' || path === '/v1/ajcore/reply')) {
        const site = authorizeSite(identity);
        if (!site) { status = 403; return json(res, status, { error: 'site_token_required' }, id); }
        const body = await readBody(req, config.maxRequestBytes);
        Object.assign(note, describeModel(site, config)); // known up front, so a slow or failed call still shows its model
        note.channel = body && body.channel === 'sms' ? 'sms' : 'chat';
        if (body && Number.isSafeInteger(body.sessionId)) note.sessionId = body.sessionId;
        if (body && typeof body.message === 'string') note.chars = body.message.length;
        note.purpose = requestPurpose(req, body);
        const slot = limiter.acquire(identity);
        if (!slot.ok) { status = slot.status; note.error = slot.code; return json(res, status, { error: slot.code }, id); }
        try {
          const ajcore = path === '/v1/ajcore/reply' ? prepareAjcoreChat(body, config) : null;
          if (!ajcore && (!body || typeof body !== 'object' || Array.isArray(body))) throw new InputError('invalid_request');
          // Clients cannot choose provider, model, system instructions or another tenant.
          let reply;
          try {
            const context = chatContext(body, ajcore ? ajcore.sessionId : 0);
            const messages = ajcore ? ajcore.messages : body.messages;
            if (Array.isArray(messages)) note.transcript = messages.map(({ role, content }) => ({ role, content }));
            // Who the customer is, when the caller knows (chat form or SMS number): "name · email · phone". Admin-only.
            const who = context.visitor || {};
            const label = [who.name, who.email, who.phone].filter(Boolean).join(' · ');
            if (label) note.visitor = label.slice(0, 120);
            // Activity groups one chat into one row. Clients without a sessionId (e.g. aados) resend the full history each turn,
            // so their conversationId, else a hash of the first user message, stays the same for the whole chat.
            if (note.sessionId == null) note.conversation = conversationTag(context.conversationId, messages);
            // Pre-AI filter: customer messages only (website chat + SMS). A filtered message never reaches routing or
            // the AI: no lead, no handoff; the caller gets an empty (or fixed) reply plus `filtered`. The message and
            // the decision stay in Activity and the GitHub transcript.
            const customer = ajcore && !INTERNAL_PURPOSES.has(note.purpose);
            if (ajcore && !customer) { note.internal = true; context.conversationKey = ''; }
            if (customer) {
              const meta = filterMeta(site, body);
              const ckey = followupKey(meta, body);
              followups.customerActivity(ckey);   // the customer replied: no follow-up now
              const decision = filter.check({ text: body.message, sender: context.visitor, meta });
              if (decision.action !== 'pass') {
                stats.ok(site.id);
                status = 200;
                note.filtered = `${decision.action}:${decision.kind}`;
                if (decision.action === 'filter') states.set(ckey, filter.statusOf(SpamFilter.key(meta)) === 'suspended' ? 'suspended' : 'spam', { channel: meta.channel, label: note.visitor, reason: decision.reason });
                if (Array.isArray(note.transcript)) {
                  note.transcript.push({ role: 'tool', name: 'filter', content: `${decision.action === 'clarify' ? 'Clarification sent (no AI)' : 'Filtered before AI'} · ${decision.kind}: ${decision.reason}` });
                  if (decision.text) note.transcript.push({ role: 'assistant', content: decision.text });
                }
                return json(res, status, { requestId: id, site: site.id, sessionId: ajcore.sessionId, reply: decision.text || '', senderName: 'AJMCP AI', filtered: { action: decision.action, kind: decision.kind, reason: decision.reason }, ...(states.get(ckey) ? { state: states.get(ckey) } : {}) }, id);
              }
              context.abuseSignal = true;   // a customer turn: the assistant may flag spam or abuse (see chat.js)
              context.trustedSender = filter.isTrusted(SpamFilter.key(meta));
              const acts = { offer: cleanOffer(body.actions), done: [], earlier: actions.earlier(ckey) };
              if (acts.offer || acts.earlier.length) context.actions = acts;
              // Earlier actions stay visible in the transcript of every later turn.
              if (acts.earlier.length && Array.isArray(note.transcript)) note.transcript.splice(-1, 0, ...acts.earlier.map(actionLine));
              states.set(ckey, 'ai_active', { channel: meta.channel, label: note.visitor });
              if (context.conversationKey) note.conversationKey = context.conversationKey;   // lets the admin End / Delete this session
              const run = () => (context.conversationKey
                ? routeChat({ entry: site, convs, key: context.conversationKey, messages, context, config, fetchFn, limiter: leadLimiter, log: (m) => console.info(`[routing] ${site.id} ${m}`) })
                : runChat({ site, messages, context, config, fetchFn, limiter: leadLimiter }));
              reply = await converse(run, acts, ckey);
              stats.ok(site.id);
              status = 200;
              note.assistant = reply.assistant || site.id; note.routedFrom = reply.routed && reply.routed.from; note.provider = reply.provider; note.model = reply.model; note.fallback = reply.fallback;
              if (reply.sessionStart) note.sessionStart = reply.sessionStart;
              return json(res, status, finishTurn({ site, body, meta, ckey, reply, note, context, messages, acts, hop: 1, requestId: id }), id);
            }
            reply = await runChat({ site, messages, context, config, fetchFn, limiter: leadLimiter });
          }
          catch (error) { stats.fail(site.id, error.code || error.message); throw error; }
          stats.ok(site.id);
          status = 200;
          note.assistant = site.id; note.provider = reply.provider; note.model = reply.model; note.fallback = reply.fallback;
          if (Array.isArray(note.transcript)) note.transcript.push({ role: 'assistant', content: reply.text });
          return json(res, status, {
            requestId: id, site: site.id,
            ...(ajcore ? { sessionId: ajcore.sessionId, reply: reply.text, senderName: 'AJMCP AI' } : { reply: reply.text }),
            provider: reply.provider, model: reply.model, usage: reply.usage,
            ...(Array.isArray(reply.modelFailures) && reply.modelFailures.length ? { modelFailures: reply.modelFailures } : {}),
            ...(reply.lead ? { lead: reply.lead } : {}), ...(reply.leadError ? { leadError: reply.leadError } : {}),
            ...(reply.handoff !== undefined ? { handoff: reply.handoff } : {}),
            ...(reply.assistant ? { assistant: reply.assistant } : {}), ...(reply.routed ? { routed: reply.routed } : {})
          }, id);
        } finally { slot.release(); }
      }
      if (req.method === 'POST' && path === '/v1/assistant') {
        const site = authorizeSite(identity);
        if (!site) { status = 403; return json(res, status, { error: 'site_token_required' }, id); }
        const allowPages = site.internal && req.headers['x-ajmcp-purpose'] === 'insurance';
        const body = await readBody(req, config.maxAssistantChars + 40000 + (allowPages ? 6000000 : 0));
        if (body?.pages !== undefined && !allowPages) throw new InputError('insurance_pages_forbidden', 403);
        Object.assign(note, describeModel(site, config));
        note.purpose = requestPurpose(req, body);
        if (site.internal && body?.task !== true) throw new InputError('task_required');
        // The caller's own id of this job: the same on every attempt, so its attempts can be found together.
        if (JOB_RE.test(String(body?.jobId || ''))) note.job = String(body.jobId);
        if (site.assistantVersion) note.assistantVersion = site.assistantVersion;
        const slot = limiter.acquire(identity);
        if (!slot.ok) { status = slot.status; note.error = slot.code; return json(res, status, { error: slot.code }, id); }
        try {
          let turn;
          const audit = note.purpose === 'insurance' && body?.task === true ? note : undefined;
          try { turn = await runAssistantTurn(site, body, config, fetchFn, audit); }
          catch (error) { stats.fail(site.id, error.code || error.message); throw error; }
          stats.ok(site.id);
          const { fallback, ...answer } = turn; // admin activity only, not for the caller
          Object.assign(note, { provider: turn.provider, model: turn.model, fallback });
          status = 200; return json(res, status, { requestId: id, site: site.id, ...(note.assistantVersion ? { assistantVersion: note.assistantVersion } : {}), ...(note.job ? { jobId: note.job } : {}), ...answer }, id);
        } finally { slot.release(); }
      }
      if (req.method === 'POST' && path === '/v1/agents/run') {
        if (identity.kind !== 'admin') { status = 403; return json(res, status, { error: 'admin_required' }, id); }
        const body = await readBody(req, config.maxRequestBytes);
        if (!body || typeof body !== 'object' || Array.isArray(body)) throw new InputError('invalid_request');
        const slot = limiter.acquire(identity);
        if (!slot.ok) { status = slot.status; return json(res, status, { error: slot.code }, id); }
        try {
          const result = await agentRunner(body.provider, body.prompt, config);
          status = 200; return json(res, status, { requestId: id, ...result }, id);
        } finally { slot.release(); }
      }
      status = 404; return json(res, status, { error: 'not_found' }, id);
    } catch (error) {
      status = Number.isInteger(error.status) && error.status >= 400 && error.status < 600 ? error.status : 500;
      const message = error instanceof InputError ? error.message
        : error.code && typeof error.code === 'string' ? error.code
        : ['agent_jobs_disabled', 'unknown_agent', 'invalid_prompt', 'agent_provider_not_configured',
          'agent_workspace_unavailable', 'agent_timeout', 'agent_unavailable', 'agent_failed',
          'agent_output_too_large', 'agent_empty_output'].includes(error.message) ? error.message
        : 'internal_error';
      note.error = note.error || message;
      if (error.fallback) note.fallback = error.fallback; // every AI in the order failed
      return json(res, status, {
        error: message, requestId: id,
        ...((path === '/v1/ajcore/reply' || path === '/v1/chat') && Array.isArray(error.modelFailures) && error.modelFailures.length
          ? { modelFailures: error.modelFailures }
          : {})
      }, id);
    } finally {
      if (live) activity.end(live);
      // Container logs contain metadata only. The optional transcript export is queued below.
      if (Array.isArray(note.transcript)) note.transcript = maskSensitive(note.transcript);   // no SSN or card number is kept
      const entry = { t: new Date().toISOString(), requestId: id, method: req.method, route: logRoute, status: res.statusCode || status, ms: Date.now() - start, ...note };
      console.info(JSON.stringify({ t: entry.t, requestId: id, method: req.method, route: logRoute, status: entry.status, durationMs: entry.ms,
        site: note.site, channel: note.channel, sessionId: note.sessionId, provider: note.provider, model: note.model, fallback: note.fallback, error: note.error,
        purpose: note.purpose, job: note.job, assistantVersion: note.assistantVersion, outcome: note.outcome, attempts: note.attempts }));
      // Only the API routes matter here; browser page loads, favicon and probes would only add noise.
      // A successful /v1/filter/check is a read-only verdict polled by AJOps (no AI, nothing saved): it would bury the real
      // rows, so only a failed one is listed.
      // Same for the follow-up poll (/v1/followups/due, every 30 s): only generate/result rows matter.
      const quietCheck = (path === '/v1/filter/check' || path === '/v1/followups/due') && entry.status < 400;
      if ((path.startsWith('/v1/') || path === '/mcp' || isAssistantMcp || path === '/github/webhook') && !quietCheck) activity.add(entry);
      // Optional (GitHub sync › "Also save chat transcripts"): one file per conversation, batched commits.
      if (entry.insurance && entry.purpose === 'insurance') {
        const { system, prompt, reply, preview } = entry.insurance;
        const lines = [
          '# Insurance read', '',
          `- Subject: ${entry.subject || '(no subject)'}`,
          `- Request: ${entry.requestId}`,
          `- Time: ${entry.t}`,
          `- Assistant: ${entry.site}`,
          `- Model: ${entry.model || 'unknown'}`,
          `- HTTP status: ${entry.status}`,
        ];
        if (entry.error) lines.push(`- Error: ${entry.error}`);
        if (preview?.error) lines.push(`- Parse error: ${preview.error}: ${preview.issues.join('; ')}`);
        lines.push('', '## Instructions', '', system, '', '## Input', '', prompt);
        if (reply) lines.push('', '## Response', '', reply);
        if (preview?.fields) lines.push('', `## Extracted policies (${preview.count})`, '', preview.fields);
        github.queueChatFile(`chats/${entry.t.slice(0, 10)}/insurance-${id}.md`, maskSensitive(lines.join('\n')));
      } else if (Array.isArray(entry.transcript) && entry.transcript.length && !entry.internal) github.queueChat(entry);
    }
  });
}
