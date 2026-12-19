# AJMCP Server · v0.1.27

A single-container, OpenShift-ready, multi-tenant AI gateway and standards-based **Model Context Protocol** server for AJ WordPress sites. Includes separately versioned **OpenAI Codex CLI** and **Claude Code CLI**.

## Implemented

- `POST /v1/chat`: server-to-server AI answer through OpenAI, Anthropic, or a private remote Ollama instance.
- `POST /v1/ajcore/reply`: bridge response formatted for AJCore's chat automation; the WordPress connector must still post the reply to AJCore.
- `POST /mcp`: genuine stateless MCP Streamable HTTP, with site-scoped `site_info` and `ask_site_ai` tools.
- Per-website authentication, private site-specific provider/model/system instructions, separate admin token.
- Admin-only CLI operation (`/v1/agents/run`, opt-in) and installed CLI version inspection.
- Health endpoints, guardrails, tests, container definition, OpenShift Deployment/Service/Route.
- Admin Activity includes expandable, bounded in-memory chat transcripts showing visitor messages and AI responses; transcripts clear on restart or when an administrator selects Clear.
- CLI versions pinned separately in `tool-versions.json` and a workflow to propose one-tool updates.

## Local quick start (Node 22+)

1. `npm install`.
2. Generate two separate random tokens (admin and site), and edit a private copy of `examples/sites.example.json` with real tokens and a model ID your provider account supports.
3. Set `SITES_CONFIG_FILE=/absolute/path/sites.json`, one or more of `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, or `NVIDIA_NIM_API_KEY`, `ALLOWED_HOSTS=localhost,127.0.0.1` and `HOST=127.0.0.1`.
4. `npm start`.
5. Call `/health/ready`; invoke `/v1/chat` using `Authorization: Bearer SITE_TOKEN` from a backend, never browser JavaScript.
6. Run `npm test` and `npm run check`.

The `examples/sites.example.json` deliberately contains nonfunctional placeholder tokens/models. The server refuses to start with placeholder credentials.

NVIDIA NIM is provider `nvidia`. The admin can save its API key, discover hosted models, select one per assistant, or route all assistants through NVIDIA with the master switch. Hosted calls use NVIDIA's fixed OpenAI-compatible endpoint. Settings → Roadmap provides a persistent operator checklist; FCC review items are documented in `docs/ROADMAP.md`.

AI Providers → NVIDIA NIM:

- **Models** come from `GET /v1/models` with the saved key (cached 1 h, Refresh asks again). Free-endpoint, partner and capability labels come from the public search behind build.nvidia.com, matched by publisher and name; it is undocumented, so a missing answer only means missing labels. Context window is shown when NVIDIA sends it.
- **Default model** is saved in `DATA_DIR/settings.json` (over `NVIDIA_NIM_MODEL`) and is used by NVIDIA calls with no model of their own: the master switch on NVIDIA, assistants set to NVIDIA with a blank model, and the fallback order. Saving it moves nobody to NVIDIA.
- **Test Connection** makes a real one-word call, because NVIDIA's model list also answers for a wrong key. Test and playground ignore the master switch and the fallback order.
- **Usage** counts AJMCP's own calls per UTC day (`DATA_DIR/nvidia-usage.json`, 30 days); limits appear only if NVIDIA returns them in response headers.
- All calls go to `https://integrate.api.nvidia.com/v1`. Paid third-party partners are named, never called.

## Build one image with independently pinned CLIs

Run `CONTAINER_ENGINE=podman ./scripts/build-image.sh your-registry/ajmcp-server:0.1.0`. Docker works too with `CONTAINER_ENGINE=docker`.

This installs Codex, Claude Code, GitHub Copilot and Freebuff globally at the **exact independent versions** in `tool-versions.json`. CLI installation from npm is supported but Anthropic now recommends the native installer for local environments; versioned npm packages are used here to make reproducible container builds possible. Before production, confirm provider CLI distribution policies and your API-account entitlements.

AI Providers → CLI versions compares each pinned and installed version with npm's latest release. Use **Check now** to bypass its 15-minute cache. To update one CLI, use the GitHub Actions “Update one bundled AI CLI” workflow or run `npm run tools:update -- --tool codex|claude|copilot|freebuff`. This changes only `tool-versions.json`; review it, then rebuild/redeploy to activate. Updates are never run inside a live container.

`./bin/3-oc-deploy.sh` performs that stable-version check automatically before its version-bump prompt, updates only pins that are newer, and then builds with the resolved versions. Use `--keep-tool-versions` for a deliberate pinned rollback or reproducible rebuild without contacting npm.
Preview what deployment would update with `npm run tools:refresh -- --dry-run`.

`./bin/4-daily-cli-update.sh install` makes a Mac check npm once a day and deploy newer CLIs by itself (LaunchAgent; needs a valid `oc login`, and skips when the checkout has unreleased work). `status`, `check`, `run` and `uninstall` are the other commands.

## OpenShift

See [deploy/README.md](deploy/README.md), [deploy/openshift.yaml](deploy/openshift.yaml), and [deploy/secret.example.yaml](deploy/secret.example.yaml). The example runs one replica, TLS edge route, non-root image, read-only filesystem, and separate Secrets. Single-node OpenShift is appropriate for an initial deployment but not HA.

## API reference, integration status and security

- [HTTP and MCP endpoints](docs/API.md)
- [Security boundaries](SECURITY.md)
- [OpenShift deployment guide](deploy/README.md)

**AJCore integration is not yet end-to-end.** AJCore currently stores/serves chats through its own API and AJOps WebSocket service. The next phase is a WordPress-side AJMCP connector that forwards new visitor messages to `/v1/ajcore/reply`, sends responses to AJCore's existing `/ops/chat/sessions/{id}/auto-reply` endpoint, and respects human takeover/automation mute flags, deduplication and site identity. Neither AJCore nor AJOps has been modified by this server repository.

**Production recommendation:** use provider API keys for customer-facing chat. CLI jobs are opt-in and administrative only; this project does not circumvent subscription terms or share personal ChatGPT/Claude sessions with website visitors.
## Clone and deploy on OpenShift (AJ Ops-style)

Run `cp deploy/oc-deploy.env.example .env.local`, create a private `sites.json` from `examples/sites.example.json`, set the provider credentials and project, `oc login`, then `./bin/3-oc-deploy.sh`. The new script builds in OpenShift and deploys `https://ajmcp.ncllcagents.com` via cert-manager's existing `letsencrypt-ncllc` ClusterIssuer. See [deploy/README.md](deploy/README.md) for DNS, TLS, versioning and secret setup.


## Master AI switch

Admin UI > top of every screen: **Per assistant | Claude | Codex | Antigravity Claude | Antigravity Gemini | Copilot | Muse | NVIDIA | Ollama**. One click routes every model call (site chat, assistants,
lead capture, MCP, and agent jobs) through that tool's subscription login, whatever each assistant is set to. Assistants are not changed:
choose **Per assistant** to restore each one's own provider and model at once. A model can be set per AI.

- Saved in `DATA_DIR/settings.json`; the deploy default is the `AI_MASTER_PROVIDER` environment variable (`claude`, `codex`, `antigravity`, `gemini`, `copilot`, `muse`, `nvidia` or `ollama`).
- With the master on, no API key is used: Claude / Codex / Antigravity run on their saved logins (Settings → AI Providers). Antigravity (`agy`) signs in once inside the pod: `oc exec -it -n ajmcp deploy/ajmcp-server -c ajmcp -- env HOME=/data/home agy`, then complete the Google sign-in and paste the code. The login is stored in `/data/home/.gemini/jetski-standalone-oauth-token` (persistent volume). A token copied from a Mac usually does not work: the Mac keeps its current login in the macOS keyring and the file there is stale.
- Antigravity is also selectable per assistant (`antigravity-cli`). It runs `agy -p <prompt> --output-format text --sandbox` headless; Google
  documents no flag to turn its tools off, so the sandbox flag and the headless run's denied approvals are the guard.
- Google gives Gemini and Claude/GPT models separate allowances, so Antigravity is two choices on one sign-in: **Antigravity Claude** (`antigravity`) and **Antigravity Gemini** (`gemini`). Put one behind the other in the fallback order. Each takes only its own kind of model; any id from `agy models` can be typed. Per assistant it is one provider (`antigravity-cli`) and the model decides.
- Default model, when none is chosen (shown grey in the field): Claude `sonnet`; Codex the first in its own list; Antigravity the newest Opus medium and Gemini Neon medium; NVIDIA and Ollama their saved default; Copilot and Muse choose their own. The Codex and Antigravity lists are read at start and every 12 hours. An assistant without a model uses the one saved for its AI in the master switch, else this default. See `src/master.js`.
- NVIDIA limits each model by itself: when the chosen one hits its limit, the saved NVIDIA default (or the master switch's NVIDIA model) is tried next.
- Usage left (AI Providers, the status row and the fallback order; `GET /admin/api/usage?provider=claude|codex|antigravity`, see `src/ai-usage.js`): the server checks by itself and keeps the last numbers in `DATA_DIR/ai-usage.json`. Antigravity and Codex are asked every 10 minutes (no cost). Claude reports its limits only with an answer, so one tiny Haiku question is sent once an hour. Copilot, Muse, Freebuff and the API keys report no remaining amount. NVIDIA limits each model separately and reports nothing; AJMCP counts its own calls per model.
- The image includes `agy` by default (Google's installer script, unpinned, self-updating); build with `--build-arg INSTALL_ANTIGRAVITY=false` to leave it out.
- GitHub Copilot (`copilot-cli`, npm `@github/copilot`, version in `tool-versions.json`): paste a GitHub fine-grained token with the *Copilot Requests* permission under Settings → AI Providers → GitHub Copilot (or set `COPILOT_GITHUB_TOKEN`). Runs `copilot -s --no-ask-user --deny-tool=shell --deny-tool=write -p <prompt>`.
- Freebuff (npm `freebuff`, version in `tool-versions.json`) is available only as an admin-only interactive terminal under Settings → AI Providers → Freebuff. Start it there and complete its Google login; credentials persist under `/data/home/.config/manicode`. Freebuff has no supported headless/print interface, so it is intentionally not an automated site-chat provider. The terminal runs in `/workspace/freebuff`, allows one process at a time, and stops after 30 idle minutes or four hours total.
- Meta Muse (`muse-cli`): paste a **pay-as-you-go** API key from dev.meta.ai under Settings → AI Providers → Muse (or set `META_API_KEY`). Do not use a Muse subscription login: Meta limits it to its own apps and may train on the content. Runs `muse exec --prompt-file` in a folder of its own, with shell commands held, web tools off and at most 4 steps. The image includes the newest stable version (about 500 MB); build with `--build-arg INSTALL_MUSE=false` to leave it out. It is never in the default fallback order.
- **Internal tasks only** (assistant › AI Behavior, `"internal": true` in the package): the assistant's token works only on `POST /v1/assistant` with `task: true`. Chat, texts, MCP, leads, follow-ups and transfers answer `403 internal_assistant`.
- Insurance tasks (`purpose: insurance`) are checked against `src/insurance-output.js`; one correction is asked for. The answer carries `outcome` (`extracted` or `no_match`) and `attempts`; an unusable one is `422 task_output_malformed` or `422 task_output_schema`. A caller's `jobId` is logged and returned.
- Fallback order (in the AI master switch card; default Claude, Codex, Antigravity Claude, Antigravity Gemini): when the chosen AI fails for any reason (limit, login, timeout, error), the same question goes to the next one that is set up. It also covers **Per assistant**. A subscription that is out of usage is skipped until the reset time in its own message, or for 5 hours when it gives none (`src/reset-time.js`; kept in `DATA_DIR/ai-limits.json`, so a restart does not forget it). Other failures skip that AI for 10 minutes (rate limit, credit, login) or 1 minute (anything else). Skipped AIs are still tried last if all others fail. Saving that AI's login or key, or a passed CLI test, ends its skip. With another AI behind it, an attempt gets 40 s unless a timeout is set for it, and all attempts share 95 s because callers give up at about 100 s. Activity marks these answers `fallback`. Agent jobs do not use it. See `src/fallback.js`.
- Timeouts (dashboard, next to the AI master switch): seconds per model id or provider (e.g. `ollama` = 120). Lookup: model, then provider, then the default (`PROVIDER_TIMEOUT_MS` / `AGENT_TIMEOUT_MS`). Range 5-600.

## Remote Ollama

Ollama remains bound to `127.0.0.1:11434` on the Ubuntu host. AJMCP reaches it only through an SSH local-forward sidecar; port 11434 is never added to an OpenShift Service or Route. Configure the separate `ajmcp-ollama-ssh` Secret with `./bin/3-oc-deploy.sh --sync-ollama-ssh`, then select **Remote Ollama** per assistant or **Ollama** in the Master switch. Model discovery uses `/api/tags`; chat uses `/api/chat` with system and conversation messages.

SSH settings and credentials are deployment-owned. The admin shows host/user/port, key/host-key status, tunnel status, models, and a connection test, but never returns the private key or accepts an endpoint. Changing SSH settings requires a rollout.
