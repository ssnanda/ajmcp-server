# AJMCP HTTP and MCP API (v0.1.0)

All API calls (except `/health/*`) require `Authorization: Bearer <token>`.
Tokens belong to exactly one **site** or the **admin**. WordPress must store its token server-side, never in front-end JavaScript. The service ignores caller-supplied site/provider/model overrides.

## Public probe endpoints

- `GET /health/live` — liveness
- `GET /health/ready` — readiness

## Website APIs (site token)

- `GET /v1/capabilities` — show authenticated tenant ID plus the effective provider and model (including the master switch)
- `DELETE /v1/access-token` — let a named integration token revoke itself during disconnect; primary site tokens remain admin-managed
- `POST /v1/chat` — body `{ "messages": [{ "role":"user", "content":"What are your hours?" }] }`; response includes `{ "reply", "site", "provider", "model", "usage", "requestId" }`
- `POST /v1/ajcore/reply` — body `{ "sessionId": 123, "message":"Hello", "history":[{"role":"assistant","content":"Welcome"}] }`; response includes `{ "sessionId", "reply", "senderName":"AJMCP AI", "site" }`. **The WordPress connector must deliver the reply through AJCore's existing automated-reply endpoint; this API does not post to AJCore itself.**
- `POST /mcp` — MCP 2026 protocol Streamable HTTP (stateless). Tools: `site_info` and `ask_site_ai`. Authenticate with the same per-site bearer token. Clients requiring full OAuth discovery/authorization are not supported yet.

The API uses the provider/model/system prompt configured for that site in `sites.json`. `history` is trusted only from the authenticated WordPress server, and it is validated as text-only user/assistant turns.

Supported API providers are OpenAI (`openai`), Anthropic (`anthropic`), and NVIDIA NIM (`nvidia`). NVIDIA uses a fixed hosted endpoint and an admin- or environment-managed API key; callers cannot supply provider URLs or credentials.

## Pre-AI spam and abuse filter

Every `POST /v1/ajcore/reply` message (website chat and SMS, all assistants) is checked by `src/filter.js` before routing
or any AI call, with deterministic rules only. Spam needs at least two distinct signals; one keyword is never enough.
Emergencies, bare STOP/HELP words, requests for a person and allowlisted senders always pass.

- Filtered or clarified replies carry `"filtered": { "action": "clarify" | "filter", "kind", "reason" }`. `reply` is the
  fixed clarification text, or `""` for spam: nothing is ever sent to a filtered sender. There is no lead and no handoff.
  The caller must not reply, alert staff or create a lead for `action: "filter"`.
- Spam the rules miss: the assistant answers `<spam>reason</spam>` instead of a reply. The caller gets the same empty
  response with `kind: "ai_spam"`, and later messages are stopped before the AI. Staff-restored and allowlisted senders,
  emergencies and compliance words are never suppressed this way: they become a handoff.
- Learning (`src/filter-learning.js`): a message staff mark as spam becomes an example. Near-identical messages are then
  blocked; similar ones count as one signal. Restoring removes the example and protects similar messages.
- An assistant may add `<abuse>reason</abuse>` to a reply (stripped before it is returned). AJMCP suspends the
  conversation on a repeat flag, or when a rule agrees.
- `POST /v1/filter/check` (site token): body like `/v1/ajcore/reply` (`message`, `channel`, `sessionId`,
  `conversationKey`, `visitor`). Returns a read-only verdict `{ action, kind, reason }`: no AI, nothing recorded. AJOps
  uses it to skip the staff alert for spam chats.
- `POST /v1/filter/status` (site token): `{ status: "restore" | "spam", channel, sessionId, conversationKey, siteUuid, message? }`
  for one of the site's own conversations. `message` = the text staff judged (used for learning).
- Admin: `GET /admin/api/spam`, `PUT /admin/api/spam/settings`, `POST /admin/api/spam/status|delete|stats/reset`
  (Settings › Spam filter). State lives in `DATA_DIR/filter.json`.

## Business actions (site token)

AJMCP decides, the caller (AJOps) executes, AJMCP answers. AJMCP holds no integration credentials and knows no business
system; the caller sends its registry with each message. Code: `src/actions.js`; history in `DATA_DIR/actions.json` (30 days).

- Request: `/v1/ajcore/reply` takes `actions: { catalog: [{ name, description, parameters, effect: "read" | "write" }],
  allow: { "<assistant id>": ["name"] } }`. `parameters` is a JSON schema; only listed properties are passed on.
- Response when the assistant wants one: `reply: ""`, `action: { id, name, args }`, `assistant`, `state: "awaiting_action"`.
- `POST /v1/actions/<id>/result` `{ status: "success" | "failed" | "pending" | "verification_required", message, data }`
  continues the same turn. The response has the shape of `/v1/ajcore/reply`: the answer, or the next `action` (at most 6
  per customer message). A result is accepted once (then 409), only from the site token that got the action, within 10 min.
- `facts: ["…"]` (max 3) on `/v1/ajcore/reply`: things the caller already did, e.g. alerting its team to an emergency. The
  assistant may tell the customer.
- The caller must check permission again before it runs anything, and treat `args` as untrusted.
- A write with the same arguments is not requested again within 24 h of succeeding; its earlier result is reused. A reply
  that claims something was done without a successful result is replaced and becomes a handoff.

## Conversation state and assignment (site token)

`ai_active`, `awaiting_customer`, `awaiting_action`, `human_requested`, `human_active`, `spam`, `suspended`, `resolved`,
`closed`. Replies carry `state`. Follow-ups are only sent in `ai_active` / `awaiting_customer`. Code: `src/lifecycle.js`.

- `POST /v1/conversations/state` `{ channel, sessionId, conversationKey, siteUuid, state, by: "staff" | "system", reason }`
  with `ai_active`, `human_requested`, `human_active`, `resolved` or `closed`. Spam goes through `/v1/filter/status`.
- `POST /v1/conversations/assign` `{ conversationKey, assistant, about }`: a text conversation our team started belongs to
  this assistant, so the customer's answer goes straight to it (14 days). It must be the site itself or a transfer target.

## Back-office work

Requests with header `X-AJMCP-Purpose: bookkeeping | lead-outreach | lead-draft | internal | email-review` (or `purpose` in the body) are not
customer conversations: no filter, follow-up, actions or chat transcript. `/v1/assistant` with `task: true` uses a neutral
role instead of the assistant's persona. Add `ownInstructions: true` for a dedicated back-office assistant (e.g. `insurance`):
its own instructions and knowledge then follow the neutral role.

`insurance` and `email-review` tasks may wait up to 120 s for a CLI slot (customers go first) and run up to 580 s and 280 s in total. Set the client timeout above that.

## Inactivity follow-ups (site token)

At most one short, assistant-written line per conversation after the customer goes quiet following an AI answer
(website chat and SMS). Off by default: admin › Settings › Follow-ups (global on/off, channels, minutes — default 5,
quiet hours + time zone, per-assistant on/channels/minutes; pending/recent lists, Cancel, statistics). Code:
`src/followups.js`; state in `DATA_DIR/followups.json`.

- Scheduled after every successful `/v1/ajcore/reply` answer (not after a handoff, abuse flag, filtered message or
  empty reply). Any customer message (`/v1/ajcore/reply` or `/v1/filter/check`) cancels a pending one and counts as a
  response to a sent one. The conversation id includes `siteUuid`, so callers must send it on both endpoints.
- `POST /v1/followups/due` `{ siteUuid }` → `{ items: [{ id, channel, siteUuid, sessionId, conversationKey, assistant, minutes }] }`.
  No AI. Items failing server checks (turned off, quiet hours, spam filter, SMS session reset, already followed up,
  more than 15 min late) are closed with that reason. Successful polls are not listed in Activity.
- `POST /v1/followups/<id>/generate` `{ history: [{ role, content, at? }] }` → `{ text, assistant }` or `{ skip }`.
  Claims the item once (a second call gets `already_claimed`). Checks before the AI: last message must be the AI's,
  last customer message not a decline/close ("no thanks", "bye", "that's all"…). The conversation's active assistant
  writes it (one line; may answer SKIP); lines asking for contact details or mentioning offers are dropped.
- `POST /v1/followups/<id>/result` `{ status: "sent" | "skipped", reason }` (or `/skip`). A sent follow-up is added to
  Activity and the conversation's GitHub chat transcript. Claimed-but-unanswered items close after 3 min, undelivered
  ones after 10 min; nothing is retried.

## Admin-only APIs (separate admin token)

- `GET /v1/admin/tools` — installed `codex` and `claude` CLI versions
- `POST /v1/agents/run` — body `{ "provider":"codex|claude", "prompt":"..." }`. Disabled by default. Requires `ENABLE_AGENT_JOBS=true` AND admin token. Commands are fixed, no user-supplied flags, shell, command names, or filesystem paths.

Agent runs are deliberately basic one-shot tasks and **must not** be exposed to public visitors or WordPress site tokens. The CLI commands require separately valid provider API keys; personal ChatGPT/Claude subscription tokens are not used for the gateway.

## Admin API with an integration token (AadOS)

Admin › Connections › **Integration tokens** creates a long-lived, revocable token (`ajmcpi_…`, shown once, stored as a
hash in `DATA_DIR/settings.json`, max 5). Send `Authorization: Bearer ajmcpi_…` to `/admin/api/*`:

- Every `GET` except `/admin/api/integrations` and `/admin/api/freebuff/events`.
- Writes: `PUT /master` (optional `fallback`: ordered list such as `["claude","codex","antigravity"]`, `[]` = off, left out = unchanged), `PUT /sites/{id}` (body reduced to `{ "disabled": true|false }`), `POST /spam/status`,
  `POST /followups/cancel`, `POST /sessions/reset`, `DELETE /activity`, `POST /github/push-all|pull-all|push-chats|tags`.
- Anything else is `403 not_allowed_for_integration_token`; a bearer that is not a live token is `401` (no cookie fallback).
- Writes still need `content-type: application/json`. Token management (`/admin/api/integrations`) is session-only.

## Assistant-management MCP (connection token)

`POST|GET|DELETE /assistants/mcp`: MCP Streamable HTTP, stateless. It lets an AI client read and
edit assistants.

**Authentication.** Use a connection token created in the admin under **Settings › Connections**:
- **Expiry:** 15 minutes by default, 30 at most.
- **Scope:** *read* or *read & write*.
- **Storage:** shown once and stored as a hash.

The token goes in one of two places:
- `Authorization: Bearer ajmcp_…`, used by Claude Code. Set it up once with:
  `claude mcp add --transport http ajmcp-assistants https://<host>/assistants/mcp --header "Authorization: Bearer <token>"`
- `https://<host>/assistants/mcp/<token>`, for clients that cannot send headers, such as a
  ChatGPT "no authentication" connector.

Only the Host is checked; server-to-server clients send no browser Origin. Logs and the Activity list
record the route as `/assistants/mcp`, never the token.

**Tools.** Write tools need a *read & write* token.

| Tool | Scope | What it does |
|---|---|---|
| `list_assistants` | read | Ids, route label, lead capture, transfer targets, knowledge size |
| `get_assistant` | read | Every editable field, the tests and all knowledge documents |
| `export_assistant` | read | Package files `{ fileName: text }`, in the same layout as the ChatGPT zip and `assistants/<id>/` |
| `import_assistant` | read (preview), write (apply) | Loads package files. Fields change only when their file is present. Knowledge files replace all manual knowledge; website-synced documents are kept. `apply: false` shows the changes and limit problems; `apply: true` saves in one write, or changes nothing if any check fails. |
| `update_assistant` | write | `systemPrompt`, `routeLabel`, `leadCapture`, `leadInstructions`, `fallback`, `strict`, `transferTargets`, `tests` |
| `add_knowledge`, `update_knowledge`, `delete_knowledge` | write | Manual documents only |
| `list_versions` | read | Version tags of the assistants repo, newest first |
| `tag_version` | write | Tags the repo's current state (every assistant) as a version; commits pending changes first |
| `run_tests` | read | Asks the live AI the saved tests (10 per call, use `offset` for more) or one custom question; returns reply and expected result side by side |

**Never exposed:** provider keys, CLI logins, website tokens, the admin password. Packages never set
provider or model.

The package format is described in `src/package.js`.

## GitHub sync (assistants repo)

Set up under **Settings › GitHub sync**. It runs inside the server, using the GitHub REST API (no git
binary).

**Settings:**
- **Repository and branch,** e.g. `ssnanda/ajmcp-assistants` on `main`.
- **A fine-grained token** with *Contents: read & write* on that one repo only, stored in
  `settings.json` (mode 600).

**Layout.** One folder per assistant, `<id>/`, holding exactly the package files that
`export_assistant` returns.

**Server → GitHub.** A saved change (admin, MCP or import) is committed a few seconds later, one
commit per change, with commit messages tagged `[ajmcp-sync]`.
- Files are compared by git blob hash, so unchanged content is never committed.
- Files for removed knowledge documents are deleted from the repo.
- The first push to an empty repo creates a README.
- **Push all** commits every assistant.

**GitHub → server.** `POST /github/webhook` receives a GitHub push webhook (content type
`application/json`). The request is verified by its `X-Hub-Signature-256` HMAC; the secret is created
in the admin and shown once.
- Commits tagged `[ajmcp-sync]` are skipped.
- Changed `<id>/` folders are imported through the normal validated import. A folder is the
  complete assistant, including all manual knowledge.
- A folder that fails validation is rejected and listed, and the assistant is left as it was.
- Folders without a matching assistant are reported, never created.
- **Pull all** imports every folder that differs.

**Assistant versions.** Each assistant has an `assistantVersion` (x.y.z) in `<id>-assistant.json`.
- It is stored in AJMCP and shown next to the assistant, and in Settings › GitHub sync › Versions, which
  also has a **History** of the commits that touched that folder.
- Editors bump it on every change.

**Periodic jobs.**
- Every *Check GitHub every* minutes (default 15; off disables it), the server compares the branch head
  and pulls when it moved. This covers missed or unconfigured webhooks, and the first check after a
  restart pulls too.
- Queued chat transcripts are committed every *Push chats every* minutes (default 15).

**Versions.** Settings › GitHub sync › Versions, or the `tag_version` MCP tool, creates an annotated
tag on the branch head with a note.
- Changes still waiting to be committed are pushed first.
- The same token is enough: *Contents: read & write* covers tags.

**Chat transcripts** are optional and **off** by default, because they are customer data.
- **Where:** one Markdown file per conversation at `chats/<YYYY-MM-DD>/<assistant>-<channel>-<session>.md`.
- **Content:** the customer label (name · email · phone, when the caller sent them), then the full
  transcript, rewritten each turn.
- **Commits:** batched, at most once a minute.
- **Direction:** one-way; the server never reads chats back.

## Limits and security

- Max JSON request: 64 KB by default.
- Social security and card numbers are masked in stored transcripts and action history.
- Max 20 messages, 6000 characters each by default.
- In-memory rate limit per identity and global concurrency cap; **not distributed across replicas**.
- No raw errors, prompts, API keys or messages are written to normal request logs.
- User cannot select arbitrary URLs, models or tools.
- HTTPS termination must be configured at the OpenShift Route/ingress.
- AI output is untrusted; it must never be treated as permission to execute WordPress operations.

## Intentionally not yet implemented

- AJCore WordPress connector/event hook, callback delivery, or live-chat takeover synchronization.
- OAuth for ChatGPT custom MCP clients.
- Durable chat queue, message deduplication, persistent conversation database, audit dashboard, cost accounting, per-site billing, automatic key rotation, cluster-wide rate limiting.
