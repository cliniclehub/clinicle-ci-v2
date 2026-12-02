# Python backend migration: analysis and plan

Status (2026-11-27): **plan approved; Slices 0 to 7 are merged but for what follows**, in `main` of the private repo `Ahmad-Zaid-Abudalhoum/clinicle-intelligence-pr49` (pull requests #1 to #55, `48f9e3d7`; then 4d2 with this record), each independently reviewed. 4d2 (the owner chose on 2026-11-27 to build it, DECISIONS 95) is off unless `OMB_PYTHON_VECTORS=1`; uploaded PDFs are read by the app only when `OMB_PYTHON_PDF=1` (`/internal/kb-pdf`; Node's reader takes over whenever the app cannot answer); 5g and 5i are deferred (DECISIONS 66, 69); 5h and 7g are out of scope (DECISIONS 31); the audit writer stays in Node (no 6c); Slices 8 to 10 wait until Slices 0 to 7 have been stable for a release (DECISIONS 40). The server always uses its own answer for a shadow. Each route group moves only when an operator names it in `OMB_PYTHON_ROUTES`, and a library is shadowed only when named in `OMB_PYTHON_SHADOW`; with the settings unset, nothing has changed. What is open (the owner's questions, what to settle before anything is turned on, security items) is in [docs/migration/CONTINUE.md](../../../docs/migration/CONTINUE.md); the progress documents are in [`docs/migration/`](../../../docs/migration/STATUS.md). In the status sections below, branch states, test counts and "not run" notes are as of when each was written.

**Since 2026-11-29:** two batches of fixes to what the status notes below record followed (not slices): PR #84 and PR #85,
both merged (`main` `b74efbc6`). Notes marked **Since** say what changed. Slices 8 to 10 and 5g are
paused (DECISIONS 119). What is open: [CONTINUE.md](../../../docs/migration/CONTINUE.md) and
[BLOCKERS.md](../../../docs/migration/BLOCKERS.md).

- Snapshot analysed: `main` at `64d5e18a` (the PR #51 merge). This is two merges ahead of the PR #49 merge (`7a50bef1`), which seeds the private repo `Ahmad-Zaid-Abudalhoum/clinicle-intelligence-pr49`. The two differ only in approval and data-room fixes.
- Method: the repository was read by five read-only review passes: HTTP and auth, persistence, AI systems, background work and integrations, and delivery and tests. The load-bearing claims were then spot-checked by hand. Counts come from `find`, `wc` and `grep` over the tree.
- Labels used throughout:
  - **[V] Verified:** read in the source. The file is named.
  - **[I] Inferred:** from naming, comments or general knowledge, not traced end to end.
  - **[R] Recommendation:** a proposal, not a fact.

---

## 0. The short version

1. **The backend is large and Node-shaped.**
   - It is a single Node 24 process with no framework: `node:http`, `node:sqlite`, one SSE stream. **[V]**
   - About **282k lines of TypeScript** in 1,488 source files under `be/ai/server`. **[V]**
   - About **600 HTTP endpoints** on one port. **[V]**
   - **29 engine drivers**, most of which spawn agent CLIs as child processes. **[V]**
   - Owns one data folder: 6 SQLite databases plus JSON and NDJSON files. **[V]**
2. **A literal 100% replacement is not achievable without changing the product.**
   - Node must stay on every host. The engines are npm CLIs, and they launch the harness's own MCP/stdio proxies with `process.execPath`. **[V]** `be/ai/server/proxy-paths.ts`, `engine-install.ts`
   - The desktop shell talks to the server through Electron's `utilityProcess` `parentPort`, which a Python process cannot be. **[V]** `index.ts:1611`
   - The Cloudflare Workers run on workerd. **[V]**
   - **[R]** The realistic end state is a **Python application server**: HTTP API, business logic, data access, AI orchestration, Knowledge Base, data protection, analytics. Beside it sits a **small, permanent Node host runtime**: the engine drivers and process lifecycle, the spawned proxies, and Electron IPC. Choosing this end state is open question Q1.
3. **There is no language-neutral contract today.**
   - The wire contract exists only as TypeScript types (`be/ai/shared`, 182 modules) and zod schemas (212 server files). There is no OpenAPI. **[V]**
   - About **85% of test cases are white-box**: they import TS modules, patch Node load hooks, or touch the data folder directly. **[V/I]** See §6.1.
   - So a contract suite has to be **built before** any Python code can be shown equivalent.
4. **The data folder has exactly one owner at a time.** It is enforced by a lease. **[V]** `be/ai/shared/host/data-dir-lease.mjs`
   - Whole-file registries are rewritten from memory, three SQLite stores set no `busy_timeout`, and caches do not watch for outside writes. **[V]** §2.6
   - Python and Node therefore **must never write the same store at the same time**.
   - Coexistence has to work by moving **ownership** of a store wholesale, with Node proxying, rather than by sharing files.
5. **The code is moving very fast.**
   - All 411 commits are from 2026-11-16 to 11-19. **[V]**
   - `index.ts` is now 16,202 lines, 687 lines past its own size ratchet of 15,515 in `devops/scripts/agent-app/testing/file-size-ratchet.test.ts:19`. **[V]**
   - CI has never run on this tree because of a GitHub billing limit. **[V]** `docs/v1-v2-audit/REGRESSION_REPORT.md:68`
   - A port will chase a moving target unless change control is agreed. See Q4 and Q5.
6. **[R] Recommended first slice:**
   - **Slice 0** builds the black-box contract harness and an empty Python service, with no user-visible change.
   - **Slice 1** then moves `GET /api/announcements` as a tracer bullet: stateless, read-only, public data, has tests, about 370 lines.
   - See §10.

---

## 1. Executive architecture summary

### 1.1 What the system is

**Clinicle Intelligence V2** is a local-first agent workspace built on OpenMausBot (Apache-2.0). **[V]** `README.md`
- Each chat is a bot backed by an AI engine on the user's machine: an agent CLI such as Claude Code, Codex or an ACP engine, or an OpenAI-compatible endpoint such as Ollama.
- People approve risky steps through approval cards.
- V2 adds per-bot Knowledge Bases, a data-protection layer for PHI, clinic roles with department walls, and SQL-answering "data bots" over SQL Server.

### 1.2 Current stack (verified)

| Layer | Technology | Evidence |
|---|---|---|
| Server runtime | Node ≥ 24, TS run directly with `--experimental-strip-types`; esbuild bundle for distribution | `package.json`, `devops/scripts/agent-app/bundle-server.mjs` |
| HTTP | `node:http`, hand-written ordered first-match routing; `ws` for 4 WebSocket paths; SSE for events | `be/ai/server/index.ts:13185` (`handleRequest`), `routes/table.ts:30` (`dispatchRoutes`) |
| Validation | zod 4 (212 non-test server files); ajv only for MCP/tool schemas | `harness/http.ts`, `mcp-schema-validator.ts` |
| Persistence | `node:sqlite` (6 DBs), JSON/NDJSON files in `~/.openmausbot`, DuckDB per bot, Milvus over REST, SQL Server read-only via `tedious` | §2.6 |
| AI | 29 drivers (`drivers/builtIn.ts`); LangGraph JS only in `agent-platform/semantic/` | §3 |
| Frontend | React + Vite (`fe/desktop`), served by the Node server in production (`OMB_STATIC_DIR`, `static-files.ts`) | `index.ts:691` |
| Edge | 2 Cloudflare Workers (`be/ai/cloudflare/*`), separate deploy | `wrangler.jsonc` |
| Sibling services | `companion` (phone sidecar), `relay`, `connector`, `enterprise` (in-process license layer) | §2.5 |
| Delivery | npm package `openmausbot`, Docker images (amd64/arm64), Ubuntu installer, Fly cloud home | `.github/workflows/*`, `devops/deploy/*` |
| Tests | Vitest: 1,681 server test files (349 e2e), about 18,900 cases; behavioural evals | §6 |

### 1.3 Runtime shape

```
Browser / desktop shell / phone companion / headless CLI / Slack worker
        │  HTTP + 1 SSE stream (+4 WS paths)          ▲ Electron parentPort (owner token, phone keys)
        ▼                                             │
┌──────────────────── Node server, 127.0.0.1:8799 (one process, one data-folder lease) ─────────────────┐
│ handleRequest: pre-auth routes → sign-in → auth gate → visibility/access gates → ~60 route factories  │
│               (131 route modules) → ~110 inline guards → 404                                         │
│ EventBus ─► SSE fan-out (replay buffer, per-member narrowing)                                         │
│ ProviderRegistry ─► data-protection guard ─► drivers ─► child processes (claude, codex, ACP CLIs…)    │
│ Routines / webhooks (:8800) / app triggers / waits / proactive / watchdogs (in-process timers)         │
│ Stores: messages.db, people.db, agent-platform.db, runtime.db, bursts.db, sync/index.db,             │
│         bots.json, config.json, sessions.json, routines.json, … events/*.ndjson, audit/*.jsonl        │
└───────────────────────────────────────────────────────────────────────────────────────────────────────┘
   │ Ollama :11434   │ Milvus :19530   │ SQL Server (read-only)   │ hosted AI APIs (policy-gated)
```

---

## 2. Backend inventory

### 2.1 HTTP surface

- **Listeners [V]:**
  - 8799 is the main server (`OMB_PORT`). It binds `127.0.0.1` unless `OMB_LAN=1`.
  - 8800 is webhook ingress plus the Bot API "door" (`webhook-ingress.ts:189`, `bot-api-host.ts`).
  - Optional tunnel Unix socket, tailnet listener, and phone relay feeding `handleRequest`.
  - Ephemeral loopback OAuth callback listeners.
- **Endpoint count [V/I]:**
  - 487 unique `/api/...` literals and patterns, and about 675 `method ===` checks.
  - 346 distinct `/api` templates are called by the frontend.
  - An exact count isn't possible from the source, because paths are matched by literals, regexes and segment parsing. The **estimate is 600 ± 100 method+path pairs**.
  - On top of that: about 35 `/api/internal/*` per-turn capability routes, 2 SSE streams and 4 WS paths.
- **Dispatch [V]:**
  - `index.ts` pushes route factories in order: 57 `ROUTES.push`/`unshift` calls, 66 `create*Routes(` calls.
  - It also keeps about 110 inline `if` guards (ratcheted by `index-route-ratchet.test.ts`).
  - Order is semantic. Two guards are `unshift`ed to run first (`createMoveFreezeRoutes`, `teamMoveIn.guard`), and several routes run before auth.
  - *Correction:* one review pass reported "~130 route factories". That figure is the 131 route **module files**, not 130 factory calls.
- **Areas [V]** (main files in `routes/`):

  | Area | Main route files |
  |---|---|
  | Bots | `bot-messages.ts`, `bot-patch.ts`, `bots-create.ts`, `bot-lifecycle.ts`, `bot-settings.ts`, `tasks.ts` |
  | Threads | `threads.ts`, `undo.ts`, `reactions.ts` |
  | Rooms (wire name "groups") | `channels.ts`, `groups.ts` |
  | Auth | `email-sign-in.ts`, `password-sign-in.ts`, `oauth-sign-in.ts`, plus inline `/api/auth/*` |
  | People and clinic | `people.ts`, `platform.ts`, `me.ts`, `team-roles.ts`, `clinic-conversations.ts` |
  | Team Cloud | `teams.ts`, `inbox.ts`, `presence.ts`, `team-move-in.ts` |
  | Knowledge Base | `bot-knowledge.ts` |
  | Agent platform and SQL | `agent-platform.ts`, `agent-platform-semantic.ts`, `access-map.ts`, `sqlserver-connections.ts` |
  | Settings | `config.ts`, `tts.ts`, `image-settings.ts` |
  | Engines | `instances.ts` |
  | MCP | `mcp-servers.ts`, `own-mcp-http.ts` |
  | Routines and webhooks | inline, plus `webhooks.ts` |
  | Devices | `phones.ts`, `phone-screen.ts`, `shared-computers.ts`, `desktop-viewer.ts`, `computers.ts` |
  | Credentials | `logins.ts`, `vault.ts` |
  | Admin and ops | `status.ts`, `usage.ts`, `workspace-backup-http.ts`, `cloud-sync.ts`, `cloud-signed.ts` |
- **Conventions [V]:**
  - Bodies are read by `harness/http.ts` `readBody`: 1 MB default limit, 413 when exceeded, 400 `"invalid JSON body"`, and an empty body parses to `{}`.
  - Responses are plain `JSON.stringify` with no envelope.
  - Errors are `{error, errorKey?, errorParams?, code?, cloudLimit?}` (`user-errors.ts:286`).
  - **404 also means "you may not see this"** (`bot-visibility.ts` `notFoundFor`).
  - 202 means accepted async work.
  - `onJsonBody` hooks rewrite **every** JSON response for members (`index.ts:13355`).
- **SSE [V]:** `GET /api/events`.
  - Envelope: `id: <STREAM_ID>:<seq>`, then `data: {...,kind,seq}`.
  - A `hello` frame on connect (`index.ts:15420`), and a 15 s `: keepalive` plus `{"kind":"ping"}`.
  - Replay from `Last-Event-ID` or `?since=`, out of a 500-frame / 8M-char `ReplayBuffer` (`host/sse-replay.ts`). A gap means `resumed:false` and the client refetches.
  - A client is dropped above 4 MB of buffered data. `screen` frames are skipped under backpressure (`sse-fanout.ts`).
  - Frames are narrowed per member, and member streams are force-closed when an audience changes.
  - `ServerFrame` in `be/ai/shared/wire.ts` has about 30 kinds.
- **WebSockets [V]** (`ws`, `noServer`, upgraded through the full auth path in `routes/upgrades.ts`):
  - Browser viewer stream.
  - noVNC/RFB proxy.
  - USB phone screen.
  - Shared-computer link.

### 2.2 Authentication, authorization, modes

- **Credentials [V]** (`request-auth.ts` `resolveRequestAuth`, line 692):
  - Bearer `omb_sess_…`.
  - `?ticket=omb_tick_…`, accepted only on `/api/events`.
  - Cookie `omb_session_<port>_<envId12>`. It is HttpOnly, SameSite=Lax, Secure over https, and its expiry slides on use.
  - Sessions are stored as sha256 hashes in `sessions.json`: 30-day TTL, 180-day maximum.
- **Scope [V]:** default-deny. A path is admin-only unless it matches one of about 120 `CLIENT_ALLOW` regex rules (`request-auth.ts:319–549`).
- **Loopback trust [V]:**
  - A request with no credential gets owner or service trust only when the peer is loopback, the Host and Origin are loopback, there are no proxy headers, and there are no browser `Sec-Fetch-*` headers.
  - The desktop owner token arrives over Electron `parentPort`. The CLI owner token arrives over stdin.
- **Other sign-in [V]:**
  - Email OTP: control plane or SMTP.
  - Password: `scrypt$17$8$1$salt$key` with NFC-normalized input and an explicit `maxmem` (`password-hash.ts:36–39`).
  - Google and Microsoft OIDC with PKCE, verified with `jose`.
  - HMAC-signed Cloud Admin requests (`cloud-home.ts`).
  - Per-turn in-memory capability bearers on `/api/internal/*`.
- **Roles [V]:**
  - `people.db` roles are `platform|owner|admin|staff`. "Head" means staff who manage a department (`host/people-host.ts`).
  - Department walls and bot audiences are enforced in `bot-visibility.ts` and `host/visibility-host.ts`. PR #49 added the published Bot Builder audience.
  - Per-bot `view|chat|edit` access is enforced in `host/bot-access-gate.ts`.
- **Modes [V]:** single-user, desktop-managed, clinic (switched on by the second person and kept on), cloud home (personal or Team), and hosted workspace (enterprise portal). Each changes the trust rules.
- **CSRF/CORS [V]:**
  - No CORS except `/api/page-files/*`.
  - Same-origin proof is required for cookie mutations.
  - `frame-ancestors 'none'`.
  - Rate limits are local to each route: sign-in lockouts, webhooks 10/min, Bot API 10/min. There is no global limiter.

### 2.3 Data access and persistence

**SQLite [V].** All stores use `node:sqlite` `DatabaseSync`, which is synchronous.

| DB | Opener | Purpose / key tables | Notes |
|---|---|---|---|
| `messages.db` | `message-db.ts` | messages (whole Message as JSON + `json_extract`), thread_state, chat_followups, notification_log, conversation_people, memory_files; FTS5 `messages_fts`/`memory_fts` (unicode61) with triggers | WAL, `BEGIN IMMEDIATE` + savepoints, **no busy_timeout**; upsert (never `INSERT OR REPLACE`) so FTS triggers fire; `search_text` built by `cjk-search.ts` |
| `people.db` | `people-store.ts` | people, people_meta, support notices | WAL, busy_timeout 5000; **only store that polls `PRAGMA data_version`** for outside writes |
| `agent-platform.db` | `agent-platform/db.ts` | 24 platform tables (publications, access teams, sql connectors/mappings, memory, workflows, audit_events…) + semantic tables incl. LangGraph `graph_checkpoints`/`graph_writes` BLOBs | WAL, `synchronous=FULL`, FKs on, busy_timeout 5000 |
| `runtime.db` | `runtime/store.ts` | assignments, assignment_events, inbox | no busy_timeout |
| `bursts.db` | `burst/store.ts` | bursts, burst_children | plain `BEGIN` |
| `sync/index.db` | `cloud-sync-store.ts` | files, trash | default journal |

- **No versioned migrations [V].** Nothing uses `user_version`. The schema is built by `CREATE … IF NOT EXISTS` plus `PRAGMA table_info` and `ALTER TABLE ADD COLUMN` at open. Legacy JSON is imported once and renamed to `.imported` or `.migrated`. A folder-level format gate lives in `data-format.ts` (`DATA_FORMAT {writes:1, reads:1}`).
- **Files [V]:**
  - `DATA_DIR = OMB_DATA_DIR || ~/.openmausbot` (`config.ts:716`).
  - Registries: `config.json`, `bots.json`, `groups.json`, `sessions.json`, `routines.json`, `webhooks.json`, `app-triggers.json`, `waits.json` and more.
  - Knowledge Base: `knowledge-base/<bot>.json` plus PDFs.
  - Logs: `events/<thread>.ndjson`, `usage/YYYY-MM.jsonl`, `decisions/YYYY-MM.ndjson`, `audit/ai-outbound.jsonl`.
  - Atomic writes use temp file, fsync, then rename (`atomic.ts`). `OwnedFile` assumes it is the only writer.
- **DuckDB [V]** (`data/engine.ts`):
  - One file per bot, plus one per conversation on clinic servers.
  - Locked down with `enable_external_access=false` and `lock_configuration`.
  - One instance per process.
- **SQL Server [V]** (`agent-platform/mssql-driver.ts`):
  - Uses `tedious` only. The `mssql` package is declared but never imported.
  - Connections use `readOnlyIntent`. Every statement runs inside a transaction that is always rolled back.
  - Logins with any write or DDL rights are refused.
  - Statements are fenced by `sql-guard.ts`: a single SELECT or CTE, approved objects only, injected row filters.
  - Grants come from `sql-snapshot-gate.ts`.
- **Milvus [V]:** REST v2 over `fetch`, with no SDK.
  - Knowledge Base collections are `knowledge_<model>`, IP metric on unit vectors.
  - Platform collections are `semantic_glossary_*` and `semantic_catalog_*`, COSINE metric.
  - The embedding dimension is fixed by the first write.
- **Secrets [V]:**
  - The vault is `logins.json.enc` and `member-secrets.json.enc`, AES-256-GCM with the key `sha256(key file)`, laid out as `nonce12|ct|tag16`.
  - Provider API keys sit in plain text in `config.json` (mode 0600).
  - 1Password is read through its SDK on demand.
  - HPKE is used for phone secrets (`phone-secret.ts`).
  - The keychain is only read, never written.
- **Backups [V]** (`workspace-backup.ts`):
  - Magic `OMB-WORKSPACE-1`; key from scrypt with N=131072; content is AES-GCM over a tar.
  - SQLite files are copied with online backup.
  - Restore runs at boot, before any store opens.

### 2.4 Background work

- **Scheduler [V]:**
  - `RoutineManager` (`routines.ts`) persists to `routines.json`. Croner is only a date calculator (`shared/routine-schedule.ts`).
  - `due-timer.ts` arms a single `setTimeout`, plus a 60 s wall-clock interval because macOS sleep stops Node timers.
  - Missed runs are caught up for up to 12 h, with overlap rules applied.
  - State is persisted before anything is published.
  - On boot, a run left in progress is requeued once or failed.
  - Started inside `server.listen`, under `moveFreeze.hold`.
- **Other loops [V]:**
  - Proactive brief (60 s), bot waits, calendar call joins, memory upkeep, limit-reset clock.
  - Engine auto-updates, turn watchdog (20 min turn stall, 2 h tool stall), handoff ticks, retention sweeps.
  - Decision and audit prune (every 6 h), Drive Data Room sync, model manifest refresh (hourly), Ollama keep-alive, Claude cache keep-warm (every 50 min).
- **Queues [V]:**
  - In memory: steer, channel and room queues.
  - Durable: `chat_followups` in `messages.db`, `runtime.db` assignments (admitted only by `tick()`), `bursts.db`.
- **Double-fire protection [V]:** the data-folder lease plus in-process guards. There is no distributed lock, so the design relies on a single process per data folder.
- **Sentinel [V]:** a separate CLI run every 2 min by launchd or systemd. It reads `messages.db` and `runtime.db` read-only.

### 2.5 Sibling services and integrations

| Component | Runtime / deploy | In migration scope? |
|---|---|---|
| `be/ai/companion` | Node, Electron utilityProcess; Noise_NKpsk0 **P-256**, yamux; server **imports its code** (`phone-relay.ts`, `request-auth.ts`) | **No** (keep TS). The server's imports of it must become a protocol boundary |
| `be/ai/relay` | Node + `ws`, own Docker image | No (wire is language-neutral) |
| `be/ai/connector` | Node, own image on customer VPS | No |
| `be/ai/cloudflare/*` | workerd, D1; control plane uses JS-only `better-auth` | No |
| `be/ai/enterprise` | In-process, loaded by `server/enterprise.ts`; **source-available, non-Apache licence** | Yes, but see Q7 (licence) |
| Email (imapflow/mailparser/nodemailer) | `email/*` | Yes: aioimaplib / `email` / aiosmtplib **[I]** |
| Composio, Postiz (MCP), Fish/ElevenLabs/OpenAI/Gemini TTS, image generation, Drive Data Room, Tailscale, Caddy | various | Yes. HTTP APIs or CLIs, Python clients exist **[I]** |
| Browser automation | Own CDP driver over Chrome's DevTools **pipe** (`browser/cdp/*`), no Playwright | Late / possibly host runtime |
| Computer use, phones, desktop viewer | cua-driver over MCP, adb + scrcpy, RFB WS proxy | Host runtime (process- and socket-heavy) |
| Meetings (`meetings/meetbot.ts`) | Copied to remote machine and run with `node` | No (stays Node) |
| Payments | **None in this repo.** Dodo checkout lives in the external Cloud Admin; plans arrive as HMAC-signed `POST /api/cloud/plan` (`routes/cloud-signed.ts`) | Out of scope (confirm Q11) |
| Analytics | PostHog is frontend-only | N/A |

Searches for Stripe or Paddle match only the connector catalogue and secret-redaction patterns, not a payment integration. **[V]**

### 2.6 Config, logging, deployment

- **Configuration [V]:**
  - 145 distinct `process.env` reads, and 297 distinct `OMB_*` names (47 of them `OMB_CLOUD_*`).
  - Environment variables override the file for credentials.
  - Feature flags live in `config.json` under `features` (`devops/docs/agent-app/feature-flags.md`).
- **Logging [V]:**
  - `console.*` only, plain text. There are no levels and no `uncaughtException` handler.
  - The parent process captures stdout and stderr.
  - Structured telemetry is the NDJSON and JSONL files. There is no OpenTelemetry.
- **Delivery [V]:**
  - An esbuild bundle of about 30 entry points, which are separately spawned Node processes.
  - An npm package with an OIDC publish configured for `milind-soni/OpenMausBot`.
  - Multi-stage Docker builds on `node:24-bookworm-slim` for amd64 and arm64.
  - The Ubuntu x86-64 installer and the digest-pinned update runner keep an exit-code contract with the connector.
  - The Electron shell is **not in this repo** (`README.md:64`).

---

## 3. AI functionality inventory

| Area | Verified facts | Port risk |
|---|---|---|
| **Driver contract** | `contracts.ts` `ProviderDriver`/`ProviderInstance` (`sendTurn`, `interruptTurn`, `respondToRequest`, `steer`, keep-warm, `generateText`…); registry wraps every instance in data-protection `guard` (`harness/registry.ts`) | Medium: interface is clean |
| **Engine transports** | Claude: `claude -p --output-format stream-json …` one process per thread, reused while `argsKey` unchanged (`drivers/claude.ts`). Codex: `codex app-server` JSON-RPC (`drivers/codex.ts`). 16 ACP CLIs, protocolVersion 1 (`drivers/acp/core.ts`). API drivers via `drivers/openai-chat.ts` (hand-rolled SSE, 2 MB frame cap, 64 rounds / 200 tool calls), Responses API fallback, Ollama `/api/*` | **High**: NDJSON lines > 64 KiB, process groups, exit-vs-drain ordering, Windows `taskkill /T` |
| **Lifecycle** | `procs.ts` `spawnCli` detached; `killCliTree` SIGTERM→5 s→SIGKILL with Linux `/proc` capture; retries 3× with 1/3/8 s ±25% (`drivers/retry.ts`); idle close 10 min; watchdogs | High |
| **Event model** | `RuntimeEvent` (`shared/runtime-events.ts`); `EventBus` merges `content.delta` for 50 ms per thread, `turn.progress` gated 400 ms, synchronous listeners inside `batchSaves` (`harness/bus.ts`) | **High**: ordering semantics depend on synchronous emit |
| **Prompts** | All inline TS strings; `system-prompt.ts` `buildSystemPrompt` splits a byte-stable prefix from a volatile half for provider caching; ~35 named prompt parts assembled in `index.ts:8632-8685`; 6 bundled skills (`be/ai/skills/*/SKILL.md`) | **High**: byte-identical output is required for cache hits and `argsKey` hashing |
| **Tools** | `agents` MCP server hand-written JSON-RPC (`drivers/agents-mcp.ts`), 60 tools (golden: `drivers/agents-catalog-goldens/full.tools-list.json`); platform MCP `platform_*` (`agent-platform/runtime-tools.ts`); user MCP via `mcp-registry.ts` + `mcp-gate.ts` | Medium: goldens exist |
| **Approvals** | Modes ask/edits/auto/full/custom (`shared/approval-mode.ts`); permission broker over unix socket, 15 min auto-deny; `auto-approve.ts` verdict order; `safety-floor.ts` shell never-list | **High (safety)** |
| **Orchestration** | Chief router (`chief-router/router.ts`, IDF shortlist); job runtime (`runtime/runtime.ts`, limits depth 4 / 24 requests / 48 executions); rooms; decider | Medium–High |
| **LangGraph** | Only `agent-platform/semantic/{analytics-graph,onboarding-graph,checkpointer}.ts`; checkpoints are LangGraph-JS serde BLOBs in SQLite | **Checkpoints not portable**; drain required |
| **Knowledge Base / RAG** | Chunking 1,100 chars (`knowledge-base/store.ts`); lexical IDF with Arabic folding/CJK bigrams (`answer.ts`); `qwen3-embedding:0.6b` via Ollama, floors 0.49/0.6/0.75, z ≥ 2.2 (`embeddings.ts`); Milvus; quote verification (`locateQuote`), conflict detection | **High**: thresholds on Float32 vectors, UTF-16 lengths |
| **Data protection** | `data-protection/policy.ts`, `guard.ts`, `destination.ts`, `deidentify.ts` (EN/AR, `\p{Script=Arabic}`), hash-chained audit (`audit.ts`) | **Critical (PHI)**: regex semantics differ between JS and Python |
| **Analytics / SQL bots** | `agent-platform/analytics/*` planner/compiler; Ollama JSON-schema format at temp 0; `sql-guard.ts` | High |
| **Metering** | `usage-ledger.ts` one row per turn; cost from engine or price tables (`model-prices.ts`); budgets only with enterprise entitlement (`spend.ts`) | Medium: rounding/`toFixed` |
| **Evals** | Tier 1 offline (6 scenarios, scripted engine), golden replay, Tier 3 live (judge prompts pinned by sha256, minScore 0.75), routing 69 + 44 held-out cases (`be/ai/evals`) | Useful as behavioural baseline |

### 3.1 Where a Python port will change behaviour unless handled explicitly

Each item is **[V]** for the TS side, with the file named. The Python-side behaviour is standard language semantics.

1. **Regex (PHI-critical).**
   - Files: `data-protection/deidentify.ts`, `knowledge-base/privacy.ts`, `knowledge-base/answer.ts`, `chief-router/tokens.ts`, `shared/redact.ts`.
   - Python's `re` has no `\p{…}` classes.
   - Python's `\d`, `\w` and `\b` are Unicode-aware, while JS's are ASCII-only. Arabic-Indic digits would start matching `PHONE`/`LONG_ID`, so masking would broaden.
   - Python's `$` also matches before a final `\n`. JS `.` excludes `\r` and U+2028/2029, Python's excludes only `\n`. `\s` sets differ.
   - **Mitigation [R]:** use the `regex` module with an ASCII-scoped class written for every JS `\d`, `\w` and `\b`, and run a differential fuzz against the TS implementation (§6.3).
2. **String length.** JS counts UTF-16 code units, Python counts code points. This shifts chunk boundaries, `«redacted N chars»` markers, the 200-character summaries and the `characters` fields. *Mitigation:* a `js_len` / `js_slice` helper used at every limit.
3. **JSON bytes.**
   - `ensure_ascii` would escape Arabic, so prompt and cache-prefix bytes would change, and so would `argsKey`, the prompt-split receipts and the audit chain `hashOf`.
   - JS drops `undefined` keys. Python prints `5.0` where JS prints `5`, and JS orders integer-like keys first.
   - *Mitigation:* a single `js_json_dumps` (`ensure_ascii=False`, `separators=(",",":")`, JS number formatting, key-order rules), plus a golden-bytes test.
4. **Async ordering.** Adapters emit synchronously before `sendTurn` resolves (`index.ts:2528`). Listeners can answer synchronously (`chat-tool-approval.ts`). The bus drains with `queueMicrotask`.
5. **Timeouts.** `Promise.race` leaves the losing work running (`harness/registry.ts`). `asyncio.wait_for` cancels it.
6. **Streams.** asyncio's `readline` limit is 64 KiB by default. Split UTF-8 sequences need an incremental decoder.
7. **Numbers and time.**
   - `Math.round` rounds halves up. Python's `round` rounds halves to even (`drivers/retry.ts`).
   - Cost uses `toFixed(10)`.
   - Vectors are Float32 in TS and float64 in Python, which matters at the thresholds.
   - `toISOString()` and `isoformat()` produce different strings.
8. **Sorting.** `localeCompare` sorts differently from Python's code-point order (`active-routines-context.ts`).
9. **SQLite builds.** Python's `sqlite3` must have FTS5 and JSON1. Check this at startup and refuse to run without them.
10. **Passwords.** `hashlib.scrypt` needs `maxmem` raised to match `256*N*r*p` (`password-hash.ts:37`, about 256 MB for logN 17), and the password needs NFC normalization first.

---

## 4. TypeScript → Python mapping

| Concern | Today | Proposed Python | Rationale / caveat |
|---|---|---|---|
| HTTP | `node:http` + ordered handlers | **FastAPI** on Starlette + **uvicorn** (uvloop) | Prompt's preference, and Pydantic fits. An explicit ordered router layer is still needed where order is semantic. Bind to a Unix socket during coexistence |
| Validation / wire types | zod + TS types in `be/ai/shared` | **Pydantic v2** models **generated** from JSON Schema emitted by zod 4 (`z.toJSONSchema`) for the shared wire types | One source of truth during coexistence, so models are not hand-copied. Strict mode where zod is strict |
| SSE | hand-written | Starlette `StreamingResponse` with a hand-written frame writer | Exact `id:` / `hello` / ping / replay semantics. Library defaults would differ |
| WebSocket | `ws` noServer | Starlette WebSocket / `websockets` | Upgrades must pass the same auth path |
| SQLite | `node:sqlite` sync | stdlib `sqlite3` (or `apsw`) on a dedicated thread per DB | Same files, same SQL. Assert FTS5/JSON1. Keep upsert patterns |
| DuckDB | `@duckdb/node-api` 1.5.6 | `duckdb` Python **pinned to the same minor** | Storage-format and extension-folder compatibility **[I]** |
| SQL Server | `tedious` | `pyodbc` + msodbcsql18 (`ApplicationIntent=ReadOnly`) or `pymssql` | Native driver on hosts. Re-run `validate()` permission checks verbatim |
| Milvus | REST v2 via fetch | `httpx` against the same REST v2 | Do **not** switch to pymilvus (gRPC); keep the wire identical |
| Ollama / OpenAI-compatible | fetch | `httpx` (HTTP/1.1, streaming, explicit long timeouts) | Match the undici 300 s header-timeout workaround |
| LangGraph | `@langchain/langgraph` 1.7 | `langgraph` (Python) | Graph definitions port. **Checkpoints don't**; drain or discard waiting runs |
| JWT/OIDC | `jose` | `joserfc` or PyJWT + JWKS cache | Verify-only |
| Crypto | node:crypto, `@hpke/core` | `cryptography`, `pyhpke` **[I]** | AES-GCM and scrypt formats are standard |
| Context | `AsyncLocalStorage` | `contextvars` | Direct analogue |
| Workers | `worker_threads` | thread pool / process pool | Search worker and PDF text extraction |
| Scheduling | croner (date calc) + own dispatcher | a line-for-line port of croner for date calculation (croniter resolves DST folds differently; Slice 3d discovery) + port of `RoutineManager` | **Differential-test cron edge cases** (DST, `L`, `W`, seconds field) **[I]** |
| Email | imapflow/mailparser/nodemailer | `aioimaplib`, stdlib `email`, `aiosmtplib` **[I]** | |
| JSON Schema | ajv | `jsonschema` | MCP tool schema checks |
| Charts | vega/vega-lite + resvg | **Keep as Node helper** or evaluate `vl-convert-python` | Rendering output may differ **[I]** |
| JSX pages | `sucrase` (`jsx-compile.ts`) | **Keep as Node helper** (or esbuild binary) | No Python equivalent |
| Engines, spawned proxies, Electron IPC, companion e2e | Node | **Stay Node: "host runtime"** | See §0.2 |
| Tooling | pnpm, tsc, oxlint, vitest | **uv** (lockfile), Python 3.12+, **pyright strict**, **ruff**, **pytest** + pytest-asyncio + Hypothesis | Pinned versions via `uv.lock` |

---

## 5. Dependency and risk matrix

### 5.1 Module inventory

Complexity (C) and risk (R) are each rated L, M, H or X (extreme). "Existing tests" are mostly white-box TS. "Black-box tests needed" means language-neutral HTTP or SSE tests that run against either server.

| # | Module (main files) | Depends on | State touched | C / R | Existing tests | Black-box tests needed | Python target |
|---|---|---|---|---|---|---|---|
| 1 | Announcements, update check, model manifest (`announcements/feed.ts`, `update-check.ts`, `model-manifest/*`) | config | cache file | L / L | `feed.test.ts` | GET shapes, TTL, offline fallback | `app/feeds/` |
| 2 | Usage, decisions, admin-activity reports (`routes/usage.ts`, `usage-ledger.ts`, `usage-trace/*`, `decision-log.ts`, `admin-activity.ts`) | auth, viewer narrowing (`host/private-records.ts`), prices | append-only JSONL (read) | M / L | `usage-traces.e2e`, `usage-attribution.e2e` | CSV bytes, groupBy, 400 rules, member narrowing | `app/reports/` |
| 3 | Data protection (`data-protection/*`) | config, registry | policy files, `audit/ai-outbound.jsonl` | M / **X** | `PHI_MATRIX` (`deidentify-matrix.ts`) | differential fuzz, audit chain bytes | `app/protection/` |
| 4 | Knowledge Base (`knowledge-base/*`, `routes/bot-knowledge.ts`) | data protection, engines (`generateText`), Ollama, Milvus | `knowledge-base/*.json`, PDFs, Milvus | H / H | many unit + `semantic-eval.integration` | ingest, retrieve, answer on fixed corpus with scripted engine | `app/knowledge/` |
| 5 | Agent platform, semantic, analytics, Live SQL (`agent-platform/**`) | people, publications, SQL Server, Ollama, Milvus, LangGraph | `agent-platform.db`, Milvus | X / H | many + live integration (env-gated) | access-map, publish, analytics ask with fake SQL | `app/platform/` |
| 6 | Data engine, DuckDB (`data/*`) | platform grants, SQL Server copy | `bots/*/data.duckdb` | H / H | `clinic-sqlserver.integration` | query, lockdown, limits | `app/data/` (+ Node chart helper) |
| 7 | Routines, webhooks, app triggers, waits (`routines.ts`, `due-timer.ts`, `webhook*.ts`, `app-triggers.ts`, `waits.ts`) | turn runtime | `routines.json` etc. | H / H | many e2e | schedule calc, catch-up, overlap, webhook dedupe | `app/automation/` |
| 8 | People, roles, visibility (`people-store.ts`, `host/people-host.ts`, `bot-visibility.ts`, `host/visibility-host.ts`, `host/bot-access-gate.ts`) | sessions | `people.db`, `team-roles.json` | H / **X** | `department-walls.e2e`, `access-map.e2e` | role × endpoint matrix, 404-as-hidden | `app/identity/` |
| 9 | Auth and sessions (`request-auth.ts`, `sessions.ts`, sign-in routes, `password-hash.ts`) | people, Electron and CLI tokens | `sessions.json` | H / **X** | many | credential matrix, lockouts, cookie name and slide, loopback trust | `app/auth/` |
| 10 | Bot, room and config registry (`store.ts`, `config.ts`, `save-batch.ts`) | everything | `bots.json`, `groups.json`, `config.json` | H / H | many | CRUD, ordering, frames | `app/registry/` |
| 11 | Messages, threads, search (`message-db.ts`, `cjk-search.ts`, `thread-cache.ts`, `conversation-people.ts`) | registry, people | `messages.db` | X / **X** | many | paging, `around`, search incl. CJK/Arabic, privacy | `app/messages/` |
| 12 | Event bus and SSE (`harness/bus.ts`, `sse-fanout.ts`, `host/sse-replay.ts`) | all producers | `events/*.ndjson` | H / **X** | `testing/sse.ts` users | frame grammar, replay, narrowing, backpressure | `app/events/` |
| 13 | Turn runtime, prompts, approvals (`system-prompt.ts`, `auto-approve.ts`, `safety-floor.ts`, broker, `turn-watchdog.ts`) | registry, drivers, KB, memory | many | X / **X** | evals T1–T3, goldens | scripted-engine scenarios, prompt golden bytes | `app/turns/` or host runtime |
| 14 | Delegation and coordination (`runtime/*`, `coordinator.ts`, `burst/*`, `chief-router/*`, `decider/*`) | turn runtime | `runtime.db`, `bursts.db` | X / H | goldens, routing evals | handoff trees (eval golden) | `app/runtime/` |
| 15 | Engine drivers and registry (`drivers/**`, `harness/registry.ts`, `procs.ts`) | OS processes | `native/*.ndjson`, engine homes | X / H | `claude.test.ts`, `codex.test.ts`, fake CLIs | driver contract suite with fake CLIs | **Node host runtime** (R) |
| 16 | Agent tools, MCP and proxies (`drivers/agents-mcp.ts`, `agents-proxy.ts`, `proxy-paths.ts`, `mcp-*.ts`) | `/api/internal/*` | none | H / H | tool-list goldens | tools/list golden, call round trips | MCP server in Python; **proxies stay Node** |
| 17 | Devices: browser, computer use, phones, viewers | OS, sockets | evidence files | X / M | many | stream protocols | **Node host runtime** (R) |
| 18 | Integrations: email, TTS, image, Composio, Postiz, Data Room | vault, config | per-feature JSON | M / M | unit | per-integration with mocked upstream | `app/integrations/` |
| 19 | Secrets and vault (`vault-store.ts`, `vault/*`, `onepassword.ts`, `secret-vault.ts`, `phone-secret.ts`) | Electron IPC (phone key) | `*.enc`, key files | M / **X** | unit | decrypt and encrypt round trip with TS-written fixtures | `app/vault/` |
| 20 | Backup, restore, data format, lease (`workspace-backup.ts`, `data-format.ts`, `shared/host/data-dir-lease.mjs`) | all stores | whole folder | H / **X** | unit + e2e | TS-made backup restores under Python and back | `app/ops/` (lease shared with Node) |
| 21 | Cloud, Team and hosted modes, enterprise (`cloud-*.ts`, `enterprise.ts`, `be/ai/enterprise`) | auth | cloud JSON files | H / H | e2e | signed-request matrix | `app/cloud/` (licence: Q7) |
| 22 | Static SPA serving (`static-files.ts`) | none | none | L / M | `docker.yml` smoke | MIME, SPA fallback, headers, traversal | `app/static/` |

### 5.2 Dependency order (simplified)

```
lease/data-format ─┐
config/registry ───┼─► auth/sessions ─► people/visibility ─► messages/threads ─► event bus/SSE ─► turn runtime ─► drivers
                   │                        │                                                         ▲
announcements ─────┘ (independent)          ├─► reports (read-only)                                   │
                                            ├─► data protection ─► knowledge base ───────────────────┤ (via generateText)
                                            └─► agent platform / semantic / analytics ─► data engine ─┘
routines/webhooks ──► turn runtime
```

### 5.3 Critical failure points

1. **The single-owner data folder** (§2.3, `data-dir-lease.mjs`). Two writers mean lost writes or SQLITE_BUSY errors.
2. **`index.ts` as the composition root.** About 16k lines; every route and gate is wired here, and it is the most frequently changed file (71 changes in 4 days).
3. **Authentication and visibility.** Any mismatch is a data leak across departments, people or tenants.
4. **De-identification and the outbound guard.** Any mismatch can send PHI to a hosted provider.
5. **SSE narrowing.** The same leak risk, but in push form.
6. **The approval broker and safety floor.** A mismatch can run a tool without the approval it needs.

---

## 6. Compatibility test plan

### 6.1 What exists, and what is reusable

| Asset | Count | Reusable against Python? |
|---|---|---|
| Server `*.test.ts` | 1,681 files, about 18,900 cases | About 75% of files and 85% of cases are **white-box**, so not reusable **[V/I]** |
| `*.e2e.test.ts` (boot a real server) | 349 | 335 boot over HTTP, but 138 import server TS, 255 touch data-dir internals, and 29 rely on Node load hooks. About **140 files / 410 cases** are clean black-box **[I]** |
| Fake engine CLIs (`testing/fake-claude-cli.ts`, `fake-codex-app-server.ts`, `fake-acp-cli.ts`, …) | used by 208 e2e files | **Yes.** They are subprocesses, so engine-side and language-neutral |
| JSON goldens: `drivers/agents-catalog-goldens/*.json`, `data-format-released.json`, `browser/viewers/testing/v1-golden.json`, `be/ai/evals/golden/*` | — | **Yes**, as data |
| `PHI_MATRIX` (`data-protection/deidentify-matrix.ts`), routing cases (69 + 44) | — | **Yes**, extracted to JSON |
| Shell or black-box smokes: `docker.yml`, `npm-package.yml`, `smoke-packaged-server.mjs`, `devops/deploy/e2e/*.sh` | — | **Yes** |
| Live-service tests (MSSQL, Milvus, Ollama) | 6–7 files, env-gated | Scenarios are reusable; the code is not |

### 6.2 The contract harness (built in Slice 0)

**[R]** Build it in Python, at `be/app/tests/contract/`, using pytest, httpx and a small SSE client. It points at a **base URL**, so the same suite runs against the TS server today and the Python path later.

- **Launcher:** a Python port of `verificationServerEnvironment` / `launchVerificationServer` (`devops/scripts/agent-app/control-omb.ts:124-400`). It creates a temporary `OMB_DATA_DIR`, seeds `config.json` with the fake engines, and polls `/api/health`.
- **Normalisers:** replace volatile ids, timestamps, `STREAM_ID` and session tokens with stable placeholders before comparing.
- **Record and replay:** record golden HTTP and SSE transcripts from the TS server for each scenario. Python must reproduce them after normalisation.
- **State oracles:** after each scenario, compare the resulting data folder through a TS-agnostic reader: SQLite rows, and JSON with key order ignored where TS ignores it.
- **Differential mode:** run the same scenario against two servers on separate data folders, then diff the responses, the SSE frames and the final state.

### 6.3 Compatibility matrix

Each behaviour area is listed with the TS code that defines it, what exists now, and the new Python test.

**HTTP routes, status codes and error payloads**
- Source of truth: `routes/*`, `user-errors.ts`, `harness/http.ts`.
- Existing coverage: route e2e, white-box.
- New test: contract scenarios per endpoint group, covering 400/401/403/404/409/413/415/429 and the error shape.

**Authentication**
- Source of truth: `request-auth.ts`, `sessions.ts`, sign-in routes.
- Existing coverage: many e2e, mostly coupled to TS.
- New test: a credential × mode matrix (bearer, ticket, cookie, loopback owner/service, desktop token, companion headers) × 5 modes.

**Authorization and tenant separation**
- Source of truth: `bot-visibility.ts`, `host/visibility-host.ts`, `host/bot-access-gate.ts`, `people-rules.ts`.
- Existing coverage: `department-walls.e2e`, `access-map.e2e`, `clinic-hardening.e2e`, `cloud-team-privacy-holes.e2e`.
- New test: a role (owner/admin/head/staff/member) × resource × endpoint matrix, asserting **404-as-hidden**. The same matrix runs on SSE frames.

**Validation, coercion, defaults and nulls**
- Source of truth: zod schemas.
- Existing coverage: unit.
- New tests:
  - Schema conformance: zod JSON Schema compared with the Pydantic models.
  - Hypothesis fuzzing of request bodies.
  - Explicit cases for an empty body becoming `{}`, unknown keys, and `undefined` being omitted versus `null`.

**Dates, numbers and ids**
- Source of truth: `toISOString` everywhere; `Math.round`.
- Existing coverage: none.
- New test: golden-bytes tests on `js_json_dumps`, ISO formatting, `js_round` and `js_len`.

**Database reads, writes, transactions and rollback**
- Source of truth: the stores in §2.3.
- Existing coverage: unit.
- New tests:
  - A state oracle after each scenario.
  - Crash-injection tests: kill the server mid-transaction, then verify the data and boot recovery.

**Pagination, sorting, filtering and search**
- Source of truth: `threads.ts` (`before`/`around`), `message-db.ts` FTS5, `cjk-search.ts`.
- Existing coverage: unit.
- New tests:
  - Corpus-based search tests in English, Arabic, CJK and mixed text.
  - Paging-boundary tests.

**Queues, events and background work**
- Source of truth: `routines.ts`, `runtime/*`, `webhooks.ts`.
- Existing coverage: e2e.
- New tests:
  - Clock-controlled scheduler scenarios: catch-up, overlap, restart requeue.
  - Webhook dedupe.
  - A differential test of cron date calculation over random expressions, comparing croner with its Python port (not croniter: Slice 3d discovery found it resolves repeated wall times differently).

**SSE and WebSocket**
- Source of truth: `index.ts:15378+`, `sse-fanout.ts`, `host/sse-replay.ts`.
- Existing coverage: `testing/sse.ts` users.
- New tests:
  - Frame-grammar tests.
  - Replay and gap tests.
  - Backpressure (slow reader).
  - Per-member narrowing.
  - Forced close on an audience change.

**AI output structure and tools**
- Source of truth: drivers, `agents-mcp.ts`, evals.
- Existing coverage: goldens, evals T1–T3, routing evals.
- New tests:
  - The tool-list golden must match byte for byte.
  - Scripted-engine scenarios must match.
  - Live evals scored with minScore ≥ 0.75, with no regression against the TS baseline.

**Prompt bytes**
- Source of truth: `system-prompt.ts`, `prompt-split.ts`.
- Existing coverage: unit.
- New test: golden **byte** snapshots of the assembled system prompt for about 30 representative bot configurations.

**De-identification**
- Source of truth: `deidentify.ts`.
- Existing coverage: `PHI_MATRIX`.
- New test: differential fuzzing with 100k+ generated strings (Arabic-Indic digits, astral characters, CRLF, U+2028, mixed scripts). The gate is **zero diffs**.

**Audit log**
- Source of truth: `data-protection/audit.ts`.
- Existing coverage: unit.
- New test: chain continuity across a TS→Python ownership handover, with byte equality per line.

**Crypto formats**
- Source of truth: `vault-store.ts`, `workspace-backup.ts`, `password-hash.ts`.
- Existing coverage: unit.
- New test: round trips in both directions using fixtures written by TS.

**Performance and concurrency**
- Source of truth: the `bench:*` scripts.
- Existing coverage: benchmarks.
- New tests:
  - p50/p95 latency for the hot GETs (`/api/bots`, thread messages).
  - SSE fan-out to 50 clients.
  - Memory ceiling.

---

## 7. Target Python architecture

**[R]** Put it in `be/app/`, which is where `be/README.md` already says a Python FastAPI app will live. No "target stack" document exists in either repo's history, so this section proposes one.

```
be/app/
  pyproject.toml, uv.lock            # Python 3.12+, pinned
  clinicle/
    main.py                          # FastAPI app factory; UDS bind; lifespan
    core/
      jscompat.py                    # js_json_dumps, js_len/js_slice, js_round, iso_ms, js_regex helpers
      principal.py                   # verifies Node-forwarded principal (HMAC, per-boot key over stdin)
      errors.py                      # {error, errorKey, errorParams, code} shape + status helpers
      config.py                      # DATA_DIR resolution identical to config.ts:716; env precedence
      sqlite.py                      # one writer thread per DB, BEGIN IMMEDIATE, FTS5/JSON1 assertion
      files.py                       # atomic write identical to atomic.ts (tmp+fsync+rename, modes)
      node_bridge.py                 # client for Node /api/internal/py/* (broadcast, flush, generateText)
    wire/                            # Pydantic models generated from zod JSON Schema (do not hand-edit)
    feeds/  reports/  protection/  knowledge/  platform/  data/  automation/
    identity/  auth/  registry/  messages/  events/  integrations/  vault/  ops/  static/
  tests/
    contract/                        # black-box, runs against either server
    differential/                    # TS vs Python on twin data folders
    unit/
```

### Design decisions

- **Async model [R].** Use FastAPI async for I/O-bound work (HTTP, Ollama, Milvus, SSE). SQLite and DuckDB run on dedicated threads, one writer per database, which matches today's single-writer assumption. CPU-heavy work such as PDF extraction and search goes to a process pool with memory caps, mirroring the 1 GB / 60 s limits in `knowledge-base/pdf.ts`.
- **Transactions [R].** Port the `BEGIN IMMEDIATE` and savepoint discipline exactly, and keep the upsert patterns. Set `busy_timeout` only where TS does: adding it elsewhere changes failure behaviour, so treat that as a separate, approved change.
- **Coexistence topology (phase A) [R].**
  - **Node stays the front door** on 8799. It keeps auth, the gates, SSE and the data-folder lease.
  - Python runs as a **child of Node** on a Unix socket in the data folder, mode 0600. It is spawned like the existing helpers and is restarted by Node.
  - A new Node route handler (built in Slice 0 as `be/ai/server/python-app/forward.ts`) sits **after** the auth, visibility and access gates. It forwards only the route groups named in `OMB_PYTHON_ROUTES`, which is empty by default. The groups are defined in `python-app/groups.ts`. The setting is an operator-only environment variable rather than `config.json`, so no API call can change which runtime answers a route.
  - Each forwarded request carries a **signed principal**: an HMAC-SHA256 over the auth kind, scopes, person, role, departments, request id and timestamp. The key is per boot and passed to Python over stdin, following the same pattern as the per-turn capability bearers.
  - **Python never grants trust on its own** and never listens on TCP.
  - Python sends events to the bus through `POST /api/internal/py/broadcast` on Node, so SSE ordering and narrowing stay in one place.
- **State ownership [R].** Every slice says which stores Python owns. A store is owned by **exactly one** runtime at a time.
  - Ownership moves in a single release step, guarded by `data-format.ts` (bump `writes` so an older binary refuses to write).
  - Before ownership moves, Python reads Node-owned state through Node internal endpoints, never by opening the file directly. The exception is append-only logs after a flush handshake.
- **Phase B (late) [R].** Python becomes the front door and proxies the remaining routes to Node. This only happens after auth, people and sessions have moved. It is the riskiest inversion, so it gets its own slice and rollback plan.
- **Config and secrets [R].** Read the same `config.json` and environment variables with the same precedence. Python never writes `config.json` until the registry slice moves; until then config writes go through Node.
- **Observability [R].** Structured JSON logs to stderr, captured the same way as today's logs. Add a request id that Node generates and forwards. Optional OpenTelemetry stays off by default.
- **Static analysis [R].** pyright strict, ruff, and no `Any` in `wire/` or `core/`.
- **Packaging [R].** Docker: add a `python:3.12-slim`-derived stage, or a uv-managed venv, to the `server` and `cloud-home` images. npm and desktop distribution are **open (Q3)**, because Python cannot ship inside the npm package without a bundled interpreter.

---

## 8. Phased migration roadmap

Rules for every slice:
- One branch per slice.
- Characterisation tests against TS first.
- Python implementation second.
- Differential tests must be green before any traffic.
- A flag-gated rollout, with the TS handler kept until the slice is retired, which happens two releases after it reaches 100%.

### Slice 0: Foundations (no user-visible change)

- **Sources:** `control-omb.ts` launcher, `testing/fake-*.ts`, `routes/table.ts`, `index.ts` route wiring, `data-format.ts`.
- **Build:**
  1. The contract harness (§6.2), with its first scenarios for health, auth matrix basics, `GET /api/bots` and SSE `hello`/ping, recorded against TS.
  2. The `be/app` skeleton with `core/jscompat.py` and its golden-bytes tests.
  3. The Python child process plus the Node `forwardToPython` handler, with an empty allow-list.
  4. The principal-signing protocol, with tests for tampering and replay.
  5. A CI job for the Python suite. CI must be working (Q5).
- **Contracts unchanged:** all of them. The allow-list is empty, so no traffic moves.
- **State:** none.
- **Acceptance:**
  - The contract suite is green against TS on Linux and macOS.
  - The Python child starts and stops with Node and leaves no orphan processes.
  - With no Python installed, Node behaves exactly as before.
  - `pnpm test` is unaffected.
- **Rollback:** remove the flag or the binary. Node ignores a missing Python.

#### Slice 0 status: merged (PR #1 in `Ahmad-Zaid-Abudalhoum/clinicle-intelligence-pr49`, `da0a9d4a`)

**What was built**

| Piece | Where | Notes |
|---|---|---|
| Python app skeleton | `be/app/` (`pyproject.toml`, `uv.lock`, `src/clinicle_app/`) | Python 3.13 via uv, FastAPI, uvicorn. Serves only `GET /api/python/health` |
| JS-compatible helpers | `be/app/src/clinicle_app/core/jscompat.py` | `js_json_dumps` (byte-identical `JSON.stringify`, including key order, number layout and lone surrogates), `js_len`/`js_slice` (UTF-16), `js_round` (`Math.round`), `iso_ms` (`toISOString`) |
| Principal protocol | `be/ai/server/python-app/principal.ts` (sign), `be/app/src/clinicle_app/core/principal.py` (verify) | HMAC-SHA256 with a new 32-byte key at each launch, sent on stdin only. Bound to method and path, ±30 s skew, single-use request ids. No token or hash crosses |
| Child process | `be/ai/server/python-app/sidecar.ts`, `be/app/src/clinicle_app/sidecar.py` | Unix socket only (folder 0700, socket 0600), ready line, restart with backoff (1/3/8/15/30 s), exits when its stdin closes, small environment with no credentials |
| Forwarding route | `be/ai/server/python-app/forward.ts`, `groups.ts`, `index.ts` | Runs after the gate and the move guards. JSON replies go back through `ctx.json`, so member narrowing still applies. Bodies are read with `readBody`, so the gates' body checks run. Fallback only for bodiless requests. 503, 504 and 502 use the server's error shape |
| Server wiring | `be/ai/server/index.ts` (3 lines: import, `ROUTES.unshift`, shutdown step) | `OMB_PYTHON_APP` unset: `routes` declines everything and nothing starts |
| Contract harness | `be/app/tests/contract/` | Launches the real Node server with the fake Claude CLI, normalizes ids, times and cursors, and records goldens (`--record`) |
| CI | `.github/workflows/python-app.yml` | Ubuntu 24.04 and macOS: ruff, pyright, pytest (unit, cross-language, contract), and the server-side vitest files |

**Settings** (server-only, classified in `bot-box/env.test.ts`):
- `OMB_PYTHON_APP=1` turns the app on.
- `OMB_PYTHON_BIN` and `OMB_PYTHON_APP_DIR` choose the interpreter and folder.
- `OMB_PYTHON_ROUTES` names the route groups to forward. Slice 0 defines none beyond the always-on `python-health`.

**Acceptance as checked on macOS (arm64, Node 24.22, Python 3.13.18)**

Everything below was first checked on top of `64d5e18a`. After the slice moved onto the private repo's `main` (`7a50bef1`, two approval and data-room merges behind), every check below was run again there with the same results. The contract suite was run once there, not three times.

| Criterion | Result |
|---|---|
| Contract suite green against TS | **Pass**: 7 scenarios (health, auth session plus 4 refusals, brand, unknown routes, bots shape, SSE hello and heartbeat, SSE foreign cursor), stable over 3 consecutive runs |
| Child starts and stops with Node, no orphans | **Pass**: graceful stop and `SIGKILL` of the server both leave no Python process (`test_python_forwarding.py`). A crashed child is restarted with a new key |
| Without Python, Node behaves as before | **Pass**: with `OMB_PYTHON_APP` unset, `/api/python/health` is the usual `404 no route` (golden `unknown-routes`), and every other golden was recorded in that mode |
| Gate before the app | **Pass**: proxied and bad-bearer requests are refused by Node (403/401) and never reach Python. A request sent straight to the socket gets 401 |
| Python ↔ Node agreement | **Pass**: Node-signed principals verify in Python, including non-ASCII claims. jscompat matches Node-generated goldens (101 cases, 109 tests) |
| Python unit, lint, types | **Pass**: 165 pytest tests, ruff clean, pyright strict (app) clean |
| Server side | **Pass**: 35 vitest tests (`python-app/*`, `bot-box/env.test.ts`), `tsc -p be/ai/tsconfig.server.json` clean, oxlint clean, CI's 27 source-guard test files pass, `pnpm test:packaged-server` passes |
| `pnpm test` unaffected | **Not run in full** (hours with one worker). Run instead: the touched tests above, the source guards, the packaged-server smoke, and `be/ai/server/index.test.ts` (340 of 340 passed, the server's main HTTP suite) |
| Linux | **Pass in CI**: the Python app workflow passed on Ubuntu 24.04 on PR #1 and again on `main` after the merge. Its macOS job never got a runner ("not acquired by Runner of type hosted", a GitHub capacity limit), so macOS rests on the local runs above. In `mohammadob-clinicle/clinicle-intelligence-V2`, Actions cannot start jobs until the billing limit is fixed (Q5) |

**Findings made while building it (not fixed in this slice)**
- **The size ratchets check nothing.** `devops/scripts/agent-app/testing/file-size-ratchet.test.ts` lists `server`, `shared`, `src`, … at the repository root. Since the move to `be/ai/`, those paths match no files, so the test passes without checking anything. `index.ts` is 16,192 lines on this branch (16,205 on top of `64d5e18a`) against its pin of 15,515. `index-route-ratchet.test.ts` is worth checking for the same problem. **Since batch 1 (PR #84):** the file-size check reads the moved folders again; the `electron` folder is not covered.
- **A fresh checkout needs `pnpm install` before the server boots.** This worktree's `node_modules` lacked `@langchain/langgraph`.

#### Coexistence hardening status: merged (PR #24, `ab87d0fa`)

Branch `migration/coexistence-hardening`, on `main` (`4656fb59`). Not a slice: a whole-system security review of the
Node/Python layer at `main` (2026-11-25) found nine problems, and this change fixes them, then two independent reviews
of the fix and what they found. With `OMB_PYTHON_APP`, `OMB_PYTHON_ROUTES` and `OMB_PYTHON_SHADOW` unset, nothing
changes.

**What changed**

| Area | Now | Where |
|---|---|---|
| The app's replies | Never trusted: every reply header is checked as Node would write it before the response is touched (obs-text refused in every header, since Node 24 re-encodes some as latin1, nodejs/node#46528); a reply Node refuses is a whole, framed 502; only a status-200 `text/csv` from a CSV group is piped raw, with `nosniff`; no-store groups get `private, no-store`; a malformed reply never crashes Node or hangs a request; a response is destroyed if writing fails part-way | `python-app/forward.ts` |
| Host questions | Tied to the request's group and reader: titles only for roots the reader may see, kb-readiness and prepare-vectors only for an agent the reader may ask; the scrub question is bounded per request (2 questions, 200,000 texts, 32 MiB, at most the decision log's size plus 4,096 UTF-16 units); the body is read only after the signature is checked | `python-app/host.ts`, `core/host.py` |
| Node-only endpoints | Signed with an internal principal (`s1.`, a domain-separated MAC) that a forwarded request cannot mint; the shadow and other `/internal/*` endpoints refuse anything else | `principal.ts`, `core/principal.py`, `app.py` |
| Ask bridge | Shape and limits are checked before held text; a held text is reported as a failed call; the first held text the app puts in a prompt or query marks the app distrusted for the life of the process, and Node then answers every Ask itself (DECISIONS 36) | `routes/knowledge-ask-bridge.ts` |
| Liveness | A ping every 10 s; 4 missed in a row and the app is taken for hung and restarted. Records, usage and traces are built in threads (2 at once, 16 waiting, then 503 busy), so a busy app still answers pings; a cancelled request waits for its thread before its slot is reused | `sidecar.ts`, `core/reports.py`, `core/threads.py` |
| The child | Exits 1 s after its stdin closes (an orphan stops writing); per-launch socket names; Node refuses to launch over a live earlier child of this data folder, known by the folder's inode and the child's arguments. `python-app/child.json` is read only when the app is about to launch, never with the app off, and only if it is a regular file this user owns (`lstat` first, `O_NOFOLLOW|O_NONBLOCK`, fsynced on write); an empty record counts as none | `sidecar.ts`, `sidecar.py`, `python-app/index.ts` |
| Keep-alive | Each client lets an idle connection go at least 1 s before the other side's server closes it (Node's agent and uvicorn; httpx and Node's host server), and an unread GET is retried once | `forward.ts`, `host.ts`, `sidecar.py`, `core/host.py` |
| Shadow | A held secret split across chunk passages (CSV and table headers stripped) is skipped; text comparisons run off the app's event loop; the `served` counter is keyed by route template | `answer.ts`, `python-app/shadow.ts`, `shadow.py`, `app.py` |
| Errors | A host failure in records, usage or traces gives a generic 500 with no internal text; a busy year's export asks the scrub in batches within the host's limits | `records/`, `usage/`, `traces/` routes, `core/host.py` |
| Builds | The bundled build has no default app dir, and the app refuses to start on Team Cloud or a hosted workspace | `python-app/index.ts`, `sidecar.ts` |

**How it was checked**

| Check | Result |
|---|---|
| Tests | Each fix has tests that fail before it; about 60 planted bugs in the first review and 54 in the second, every non-equivalent one now caught |
| Malformed replies | 25 raw-byte replies (obs-fold, NUL, bare CR, obs-text, duplicate lengths, a 15,000-character value, a body that is itself a response, and more): each a whole 502, the caller's next request framed correctly, nothing left in flight |
| Load | 12 concurrent busy-year CSV exports (100,800 rows, 52.8 MB) against the real app and host: all 200, the app never restarted; 300 randomized rounds of cancellations and gone callers: no report slot lost or invented |
| The child record | A FIFO, a symlink, a folder, mode 000, another version's record, an empty file, a case-variant or renamed path, a FIFO swapped in under the name: none hangs a start; a live earlier app of the same folder is always found |
| Orphans | Node SIGKILLed while its child was busy: the child gone 1.1 s later |
| Independent reviews | Two, after the original. The first: 7 of the 9 fixes held; it found a mis-framed 502, liveness killing a busy app, `child.json` able to block every start (also with the app off), a one-bit held-secret answer in the Ask bridge, and host error text reaching callers. The second: those fixes held or partly held; it found the Ask bit still visible through outcome and timing, a case-variant data-folder path, a cancelled report freeing its slot early, and a 204 CSV keeping a length. All fixed |
| Everything else | 960 pytest; full vitest 2,576 files and 36,737 tests passed, 1 failed (a phone-screen test, a known load flake untouched here, 24 of 24 alone); ruff, strict pyright, tsc and oxlint clean; CI's source guards (105 tests) and `pnpm test:packaged-server` pass; `index.ts` keeps its line count. Checked on macOS |

**Known differences and gaps**
- **The scrub oracle (Q14).** Within one records request the app can still test guesses against held secrets, up to
  the decision log's size: about 100,000 short guesses per MB of log, enough on a 7 MB log for every 6-digit one-time
  code. It needs a compromised app; such an app can already read the vault and its key file as the same OS user, so
  what the oracle adds is what lives only in Node's memory (passwords filled this run, codes of the last 5 minutes).
  An exact fix (Node scrubs only strings from its own log rows) is not built.
- **Concurrent exports.** Only 2 or 3 busy-year exports finish inside Node's 30 s records timeout; the rest get 504.
  There is no fairness between admins in the report queue. Both are addressed by the served-routes performance work
  below.
- An export of more than about 400,000 distinct texts still fails (500) in Python mode, where TS mode succeeds.
- The Knowledge Base routes still pass Node's host error text through.
- Python-mode CSV replies carry `nosniff`; TS mode's do not.
- CI does not run on this account; checked on macOS.

**Rollback:** unset `OMB_PYTHON_APP` (nothing here runs without it), or revert the commits.

#### Served-routes performance status: merged (PR #41, `b80aa584`)

On the coexistence hardening (PR #24), merged with `main` at `73cfa94f`. The served route groups answer exactly as
before (the contract tests, 1518 unit and cross-language tests, and property tests of every fast path against the
code it replaced); what changed is how much work each request does. With `OMB_PYTHON_APP` unset nothing changes, and no Node code changed.

**What changed**

| Area | Now | Where |
|---|---|---|
| Parsed files | Kept while unchanged: a file is known by device, inode, size and both times, from `fstat` on the descriptor it is read from before and after the read; a file that changed mid-read (an append) is used once and not kept. Where a filesystem keeps coarse times (HFS+ seconds), a parse read within 3 s of the later of the file's modification and change times is kept with a digest of its bytes and checked against them on every read until it settles, as Git does for a racy index entry. A parse without a digest is dropped once the clock is found set back by more than a second since it was read (against a steady clock). Nothing is kept on a filesystem without a change time of its own (exFAT, FAT, network and FUSE: DECISIONS 57). A file that is gone or unreadable is forgotten, and every report's read first sweeps every cache: a kept parse whose file is gone, has another identity or no longer has the digest's bytes goes (a parse whose bytes it finds unchanged after the window drops its digest), as does a trace month whose file is gone or shorter than what was read. The decision log, admin activity, the usage ledger (only the fields its report reads, in tuples), the trace ledger's times, and the Knowledge Base stores. Kept rows share equal strings and small objects within their own parse, and that table goes with it | `core/filecache.py`, `core/changetime.py`, `core/shared.py`, `records/files.py`, `usage/ledger.py`, `traces/files.py`, `knowledgebase/store.py` |
| JavaScript emulation | Exact fast paths: numbers (`repr` where it writes no exponent), JSON strings and objects (json's C string encoder, key orders cached by shape), `JSON.parse` (one decoder; plain integers where no 16-digit run exists), UTF-16 lengths and sort keys, `Date.parse` of `toISOString`'s form, `encodeURIComponent` of unreserved text, `+` and `Number()` of numbers, CSV cells | `core/jscompat.py`, `core/jsvalues.py`, `records/common.py` |
| Redaction | A text holding none of the patterns' literals skips them; each distinct text is redacted once per report; credential-key names are cached; the activity list scrubs and redacts only the decisions it shows | `core/redact.py`, `records/` |
| Host questions | The scrub question is written by json's C encoder whenever each run of texts fits one body | `core/host.py` |
| Reports | The traces list summarizes each root once; the usage report works out each row's amounts once | `traces/`, `usage/summary.py` |
| Report queue | Waiting reports take turns round their callers (the signed-in person, else the session, else the kind of caller): between two turns of one caller every other waiting caller has at most one, so the n-th turn a caller waits for comes within n x 16 slots. When the 16 waiting places are full, a caller holding more than one place beyond the newcomer's gives up its newest (answered busy, as a full queue answers), so a caller is refused only while no other holds more than one place beyond its own | `core/reports.py` |

**How it was checked**

| Check | Result |
|---|---|
| Fast paths | `tests/unit/test_fast_paths.py`: each against the code it replaced (`tests/unit/slow_paths.py`, copied from `main` at `73cfa94f`) over seeded adversarial inputs: lone and split surrogates, -0, NaN, the infinities, integers past 2**53 and past a double, every edge of the number layouts, keys that are array indexes, the secret patterns' own shapes cut and mixed with noise. It found two differences while being written (an integer past a double in `clean` and `finite_or_null`), both fixed |
| Caches | Unchanged file parsed once; an append, an in-place rewrite of the same size, a rename over it, a deletion and a folder each read again; an append that lands between the two `fstat`s used but not kept; the budget keeps the most recent. On HFS+ and exFAT images, same-size rewrites within one tick, truncate-and-append, a modification time put back (at once and after the parse settled), a clock set back (the cache's clock moved, not the system's), rename over, delete-and-create and rotation all read fresh, and the decision log answers as TS mode after an in-place rewrite within the second. A deleted month's rows, and the patient text in them, are held by nothing after the next report; a rewritten file's parse goes at the next report of any kind. Not covered: the trace ledger, as Node's, knows a month by its size alone, so a rewrite leaving it as long or longer keeps its rows; a sweep passes by a trace ledger that is being read; a clock set back and then forward again between two looks at a file is not seen; between reports nothing is swept. A ledger row whose times cannot be read leaves the trace cache as it was. The usage report from its kept fields equals the report from whole rows over random ledgers, views and price lists. Reports never change the rows they read |
| Queue | Turns go round the callers; over random arrivals no caller who waited is passed twice by another (recorded where each turn is given), and no slot is lost; a caller filling every waiting place no longer keeps two others out |
| Contract | The records, usage, traces, announcements and Knowledge Base contract tests: byte for byte TS mode; every benchmark cell's answer equals TS mode's |
| Soak (10 min, everything on, beside everything off) | Before (load 5 to 14): served routes' p95 3.9 to 10.6x off; app RSS 78 to 195 MB, growing 24 MB/min in the second half; its health p95 29 ms at the end. After (load 2 to 4): 3.1 to 7.4x off (the app also runs every shadow comparison on its one core); RSS 77 to 142 MB, 9 MB/min; health 1.2 ms. After the review's fixes (load 6 to 10): 2.2 to 5.6x off; RSS 80 to 138 MB (the reviewer's 20-round growth script, an append between rounds, ends at 520 to 529 MiB both before and after the fixes). All three: 0 shadow differences, every parity read the same, no connection to the shared Milvus or Ollama |

**Measured** (`be/app/scripts/bench_budgets.py`, every cell, before at `d0e81539` and after, interleaved A/B with
bootstrap 95% CIs over block pairs; the machine was shared with other agents: load average median 8.4 (2.8 to 20.3)
before, 7.4 (2.3 to 23.2) after; the usage cells after were measured again on the last commit, at load 2 to 3). p95
ratio is Python mode over TS mode; "pass" is a CI wholly at or under 1.10, "pass?" a ratio under it whose CI is not.

| route | size | c=1: TS p95 ms | Py p95 before → after | ratio before → after | c=8: TS p95 ms | Py p95 before → after | ratio before → after |
|---|---|---|---|---|---|---|---|
| `/api/announcements` | realistic | 0.4 | 1.1 → 0.9 | 2.69 → **2.39** FAIL | 1.1 | 2.0 → 1.9 | 2.66 → **1.69** FAIL |
| `/api/announcements` | large | 0.5 | 4.1 → 1.2 | 6.71 → **2.57** FAIL | 2.2 | 22.7 → 4.4 | 12.76 → **1.99** FAIL |
| `/api/decisions` | realistic | 4.1 | 17.8 → 4.2 | 4.32 → **1.01** pass | 45.5 | 140.3 → 22.9 | 3.17 → **0.50** pass |
| `/api/decisions.csv` | realistic | 64.5 | 302.6 → 63.4 | 4.67 → **0.98** pass | 509.4 | 2443.3 → 460.4 | 4.45 → **0.90** pass |
| `/api/admin-activity` | realistic | 32.2 | 197.3 → 28.8 | 5.90 → **0.90** pass | 408.0 | 1380.8 → 193.7 | 5.94 → **0.47** pass |
| `/api/admin-activity.csv` | realistic | 33.0 | 198.4 → 42.2 | 5.64 → **1.28** FAIL | 353.8 | 1475.5 → 297.3 | 5.46 → **0.84** pass |
| `/api/decisions` | large | 11.1 | 46.1 → 13.6 | 4.12 → **1.22** FAIL | 124.9 | 314.4 → 66.6 | 2.49 → **0.53** pass |
| `/api/decisions.csv` | large | 1830.0 | 6367.4 → 1638.9 | 3.53 → **0.90** pass? | 8876.6 | 30002.0 → 8191.1 (non-200: 8 → 0) | 3.35 → **0.92** pass |
| `/api/admin-activity` | large | 484.7 | 2043.9 → 435.4 | 5.89 → **0.90** pass | 3715.4 | 16878.0 → 3204.2 | 6.21 → **0.86** pass |
| `/api/admin-activity.csv` | large | 548.4 | 2382.4 → 619.1 | 6.08 → **1.13** fail? | 4090.5 | 18009.7 → 3677.2 | 5.74 → **0.90** pass |
| `/api/usage` | realistic | 32.4 | 161.0 → 21.9 | 4.96 → **0.68** pass | 410.0 | 1285.4 → 156.1 | 5.07 → **0.38** pass |
| `/api/usage?groupBy=day` | realistic | 31.6 | 182.1 → 21.7 | 5.20 → **0.69** pass | 408.7 | 1310.8 → 160.8 | 5.07 → **0.39** pass |
| `/api/usage.csv` | realistic | 39.5 | 226.9 → 42.4 | 5.15 → **1.07** pass? | 492.6 | 1782.3 → 302.2 | 4.99 → **0.61** pass |
| `/api/usage` | large | 237.1 | 1440.8 → 225.1 | 5.29 → **0.95** pass | 1771.3 | 11536.0 → 1688.6 | 5.89 → **0.95** pass |
| `/api/usage?groupBy=day` | large | 246.3 | 1418.4 → 222.4 | 5.58 → **0.90** pass | 1757.0 | 13062.6 → 1794.3 | 6.20 → **1.02** pass |
| `/api/usage.csv` | large | 340.1 | 2369.2 → 443.7 | 5.18 → **1.30** FAIL | 2630.6 | 19434.9 → 4011.6 | 6.56 → **1.52** FAIL |
| `/api/usage/traces` | realistic | 19.3 | 395.8 → 95.7 | 17.51 → **4.95** FAIL | 144.9 | 3026.7 → 665.0 | 18.63 → **4.59** FAIL |
| `/api/usage/traces/:id` | realistic | 6.4 | 54.2 → 23.5 | 7.65 → **3.68** FAIL | 43.1 | 405.9 → 167.4 | 9.52 → **3.88** FAIL |
| `/api/usage/traces` | large | 274.0 | 4758.8 → 1407.4 | 19.63 → **5.14** FAIL | 1893.6 | 30003.7 → 11339.3 (non-200: 10 → 0) | 17.40 → **5.99** FAIL |
| `/api/usage/traces/:id` | large | 6.7 | 53.0 → 24.3 | 7.97 → **3.64** FAIL | 43.8 | 457.7 → 198.1 | 10.73 → **4.52** FAIL |
| `/api/knowledge-bases` | realistic | 3.3 | 4.4 → 2.9 | 1.40 → **0.88** pass | 30.7 | 22.1 → 15.5 | 0.76 → **0.51** pass |
| `/api/bots/:id/knowledge` | realistic | 3.1 | 7.9 → 7.7 | 2.63 → **2.49** FAIL | 13.8 | 139.6 → 57.6 | 4.31 → **4.17** FAIL |
| `/api/bots/:id/knowledge/:file` | realistic | 0.9 | 5.1 → 3.3 | 4.11 → **3.60** FAIL | 6.6 | 33.3 → 16.3 | 4.55 → **2.46** FAIL |
| `/api/knowledge-bases` | large | 55.1 | 43.7 → 1.8 | 0.63 → **0.03** pass | 679.2 | 315.2 → 11.9 | 0.62 → **0.02** pass |
| `/api/bots/:id/knowledge` | large | 23.3 | 52.5 → 27.3 | 1.57 → **1.17** FAIL | 129.5 | 340.2 → 128.2 | 1.33 → **0.99** pass |
| `/api/bots/:id/knowledge/:file` | large | 7.1 | 13.2 → 2.7 | 1.58 → **0.38** pass | 88.9 | 83.0 → 15.5 | 0.88 → **0.17** pass |

Cells within the latency budget: before 4 of 52, after 30 of 52

After the review's fixes (`aa7ecea3`, merged with `main`), the records, usage, traces and Knowledge Base groups were
measured again at load 4 to 12: 29 of 52 within the budget, the same cells failing except three that crossed 1.10
under load (`/api/usage.csv` realistic at both concurrencies, the Knowledge Base view large at c=8) and two that came
under it (`/api/decisions` and `/api/admin-activity.csv` large at c=1). Those cells measured again on the code before
the fixes and after them, back to back at load 5 to 10, answer alike within their CIs (`/api/usage.csv` realistic
1.12 and 0.99 before, 1.08 and 1.05 after; the view large 1.29 and 1.01 before, 1.17 and 1.02 after), and in one
process the kept rows of a busy year take 107.6 MiB before and 106.3 after.

Memory (phys_footprint, MiB, Node plus the child against TS mode's Node, the median over the run):

| group | size | footprint, median of the run: TS node | Py node + child before | after | ratio before → after |
|---|---|---|---|---|---|
| announcements | realistic | 508 → 505 | 520 + 55 | 514 + 56 | 1.13 → **1.13** pass |
| announcements | large | 517 → 507 | 540 + 57 | 533 + 56 | 1.15 → **1.16** pass |
| records | realistic | 416 → 531 | 377 + 81 | 380 + 98 | 1.09 → **0.91** pass |
| records | large | 502 → 736 | 474 + 245 | 484 + 265 | 1.43 → **1.08** pass |
| usage | realistic | 402 → 426 | 611 + 156 | 343 + 72 | 1.85 → **0.97** pass |
| usage | large | 1062 → 1185 | 255 + 584 | 406 + 234 | 0.79 → **0.55** pass |
| traces | realistic | 793 → 1130 | 510 + 167 | 354 + 130 | 0.85 → **0.43** pass |
| traces | large | 1638 → 1406 | 208 + 703 | 239 + 410 | 0.56 → **0.48** pass |
| knowledge-read | realistic | 472 → 496 | 569 + 61 | 495 + 61 | 1.33 → **1.11** pass |
| knowledge-read | large | 936 → 709 | 761 + 295 | 575 + 94 | 1.13 → **0.94** pass |

**Still over the budget, and why**

- **Announcements (4 cells, 1.7 to 2.6x).** The app's own work is gone (the reply's bytes are reused while the
  feed's cards are the same), but a forwarded request still crosses Node, the Unix socket, uvicorn, the principal check
  and Node's re-read of the JSON reply, about 0.5 ms, against a TS answer of 0.4 to 0.5 ms at p95. Within 10% of TS
  is out of reach for any forwarded route this small; Slice 1's own acceptance was 5 ms.
- **Traces (8 cells, 3.6 to 6x).** Each request still builds a node for every ledger row of the range and summarizes
  every root with JavaScript's `+` and `Math.max`; that is about 10 µs a row in Python, where V8 takes about 2. Keeping
  each row's node and summary between requests would take about 1 KB a row (120 MB for a busy year). No more 504s.
- **Knowledge Base view and file text** (realistic both concurrencies, the view large at c=1, 1.2 to 4x): three
  host questions per view (facts, readiness, the vectors' preparation) at about 0.5 ms each, on a TS answer of 1 to
  3 ms. The preparation cannot be left running past the answer; folding it into the readiness question
  is a host protocol change, not built.
- **Records**: `/api/decisions` large at c=1 (1.22: the p50 is 0.63x TS, the p95 is a tail at load 15),
  `/api/admin-activity.csv` at c=1 (1.28 realistic, 1.13 large). Every other records cell passes, and eight busy-year
  exports at once all finish (before: 8 cut off at the 30 s timeout).
- **`/api/usage.csv` large (1.30, 1.52).** 120,000 rows of 14 cells each, about 3 µs a row in Python; TS builds the
  whole reply in 340 ms.
- **Memory** passes in every group at the median of the run and after it. Right after the warm-up it fails for records
  large (1.66: the kept year of decisions, about 70 MB, and what pymalloc keeps of the warm-up's 20 busy-year exports)
  and usage realistic (1.28).

**Rollback:** revert the commits; nothing here has a switch of its own.

### Slice 1: Tracer bullet, `GET /api/announcements`

- **Sources:** `routes/announcements.ts` (14 lines), `announcements/feed.ts` and its test (370 lines together), the `CLIENT_ALLOW` rule at `request-auth.ts:496`, the bundled `be/ai/announcements/announcements.json` and its schema.
- **Why this one:**
  - It is GET-only and stateless apart from a cache file.
  - The data is public, the same for everyone.
  - It makes outbound HTTP calls with a TTL, a timeout, a size cap and an offline fallback.
  - It already has unit tests.
  - It exercises the whole forwarding, principal, error and flag path at zero data risk.
- **State:** the cache file `announcementsCachePath(dataDir)`. Only the owning handler writes it, and Python uses a separate `…-py` cache path, so there is never a second writer.
- **Tests:** TS cases ported to contract scenarios (fresh cache, stale cache, network down, oversized feed, disabled by `OMB_DISABLE_ANNOUNCEMENTS`, 405 on other methods), plus a differential run.
- **Acceptance:** responses are identical byte for byte after normalisation across all scenarios; there is no added p95 latency beyond 5 ms on loopback; behaviour matches when Python is down (falls back to TS).
- **Rollback:** take `announcements` out of `OMB_PYTHON_ROUTES` and restart.

#### Slice 1 status: merged (PR #2 in `Ahmad-Zaid-Abudalhoum/clinicle-intelligence-pr49`, `a9bdd035`)

**What was built**

| Piece | Where | Notes |
|---|---|---|
| Feed format | `be/app/src/clinicle_app/announcements/schema.py` | Port of `shared/announcements.ts`, lenient reading (the one an install applies to a download). Every limit, character rule, URL and date rule, key order and skip message is the same |
| zod semantics | `be/app/src/clinicle_app/core/zodlike.py` | zod 4.6.7's rules for the schemas ported: fatal and non-fatal issues, which checks still run, union choice, object modes, `__proto__`, first-issue messages |
| WHATWG URLs | `ada-url==4.0.0` | The parser Node itself runs (Node 24.22 bundles ada 4.0.0) |
| Store | `be/app/src/clinicle_app/announcements/store.py` | Port of `server/announcements/feed.ts`: bundled copy, disk cache, hourly download, 5-minute back-off, 3 s first wait, 10 s timeout, 64 KiB cap, a stale CDN copy never wins, never throws |
| Download | `be/app/src/clinicle_app/announcements/transport.py`, `core/outbound.py` | httpx with no environment trust (no ~/.netrc, cookies or referrer), redirects refused as fetch refuses them, and the proxy Node's fetch would use (undici's EnvHttpProxyAgent rules) |
| Route | `be/app/src/clinicle_app/announcements/routes.py` | `GET` → `{cards, disabled?}`; any other method → 405 `{"error":"Use GET."}`; replies in `JSON.stringify` bytes (`core/js_response.py`) |
| JS helpers | `core/jscompat.py` | Added `JSON.parse`, `Object.keys` order, JavaScript whitespace and `trim`, `Number()` of a string, `TextDecoder` and `Buffer.toString` decoding, `Date.UTC` days |
| Route group | `be/ai/server/python-app/groups.ts` | `announcements`: every method but HEAD, no body, falls back to TypeScript while the app is down, 10 s timeout |
| Child settings | `be/ai/server/python-app/sidecar.ts` (`childEnvironment`) | Adds `OMB_DISABLE_ANNOUNCEMENTS`, and the proxy settings only while the server's own fetch uses them (`NODE_USE_ENV_PROXY=1` or `--use-env-proxy`) |
| Health | `GET /api/python/health` | Now reports `served`: requests answered by path, so a test can tell the app, not the fallback, answered |

**State:** the app writes only `providers/announcements/announcements-py.json`. Node's `announcements.json` stays Node's. While the app is down, the route falls back to Node, and the two never write one file.

**How parity was checked**

| Check | Result |
|---|---|
| Feed parsing, Node vs Python (`tests/crosslang/test_announcements_parity.py`) | **Identical bytes for 22,994 feeds**: each of the 71 positions in a three-card feed replaced by each of 314 edge values or removed, 600 seeded random combinations, and 27 hand-written JSON texts (duplicate keys, huge numbers, deep nesting, a BOM, invalid JSON). The parse result, skipped-card messages and live cards are all compared |
| Addresses, dates, text helpers | 67 URLs (`isHttpsUrl`, `isAnnouncementImageUrl`), 36 date strings (zod's acceptance and `Date.parse`), UTF-8 decoding, `Number()`, `trim` and `/\s/`, `JSON.parse` texts: all identical |
| Store, Node vs Python | **35 scripted scenarios** with identical answers, cache-file bytes and log lines. They cover first download and restart, hourly refresh, force and `ttlMs`, 14 failure kinds, a timeout, an older CDN copy, skipped and expiring cards, Unicode, switched off, bundled while offline, and 13 kinds of cache file. One log text is normalized: the JSON parser's own error message when a cached copy cannot be read |
| TypeScript's own tests, ported | All 7 cases of `feed.test.ts` (13 Python cases), plus the route, transport and proxy-rule tests |
| Black-box contract, TS mode vs Python mode (`tests/contract/test_announcements_contract.py`) | **5 scenarios, identical status, headers and body bytes**: a fresh cache (GET, GET with a query, POST/PUT/PATCH/DELETE, HEAD, and the gate's three refusals), a stale cache offline, no cache offline, switched off, and the Python app down (Node answers). The Python app's `served` count confirms it answered. Goldens recorded from TS mode |
| Latency (`be/app/scripts/bench_announcements.py`) | **+0.19 ms and +0.45 ms at p95** over two runs of 1,000 sequential GETs on loopback (Apple M5 Pro). The limit is 5 ms |
| The plan's budgets (`bench_budgets.py` from `wip/perf-budgets`, run at `4656fb59` on 2026-11-25 on a shared, loaded macOS machine; load average 5.6 to 5.9) | **p95 fails TS + 10%** at both sizes, TS vs Python at concurrency 1 and 8: a cached feed of 3 cards 0.40 vs 1.03 ms (x2.57) and 0.81 vs 2.14 ms (x2.66); the largest feed (20 cards in 12 languages) 0.43 vs 3.02 ms (x7.06) and 1.75 vs 24.34 ms (x13.88). **Memory** (Python mode's Node plus the app vs TS mode's Node) **passes TS + 25% at steady state**: RSS x1.14 and x1.13, footprint x1.12 and x1.11; after the run on the largest feed both are x1.26 |
| Python down | **Pass**: with no interpreter, every reply is TS mode's |
| Everything else | 260 pytest (Slice 0's included), 38 vitest (`python-app/*`, `env.test.ts`), `index.test.ts` and `feed.test.ts` 349 of 349, `tsc` and oxlint clean, CI's 27 source-guard files pass, `pnpm test:packaged-server` passes, ruff and strict pyright clean. Checked on macOS; the Python app workflow passed on Ubuntu 24.04 in PR #2's CI (its macOS job was cancelled at the merge without having run) |

**Known differences, kept on purpose**
- **HEAD stays with Node.** A HEAD reply has no body for `ctx.json` to re-send, so the group does not take it.
- **Request headers to GitHub** are httpx's defaults where Node's are undici's (for example `accept-encoding`; undici adds `accept-language: *`). Both send only `accept` and `user-agent` of their own and nothing of the person's. Not compared byte for byte.
- **A feed nested deeper than about 1,000 levels** is refused by Python's JSON reader, so the current copy stays. V8 reads it. No real feed is close to that.
- **The first page after the group is turned on** may wait up to 3 s for a download, as after a fresh install, because the Python app has its own cache. Until that download, it serves the bundled copy rather than Node's cached one.
- **The bundled file** is read at run time from `be/ai/announcements/announcements.json`, where Node compiles it in. Packaging the app is still open (Q3).
- **Only the lenient reading** is ported. The strict one is CI's file check and Node's start check: a bundle that fails it stops Node before the app runs.

**Findings made while building it (not fixed in this slice)**
- **Node's fetch loops on a proxy that hangs up.** With `NODE_USE_ENV_PROXY=1` and a proxy that closes the connection without answering, the server's announcements download reconnects in a tight loop (about 76,000 CONNECTs in under a second here) until its 10 s abort, and a first page with no cache waits the full 3 s. A proxy that answers (502) gets one try. The Python app tries once either way. This is Node behaviour today, and the contract test does not depend on it.
- **zod 4.6.7 counts string length in code points, not UTF-16 units.** So "at most 60 characters" admits up to 120 UTF-16 units of emoji, which differs from `.length`. The port matches zod. Anyone reading the limits in `shared/announcements.ts` as `.length` should know.
- **The private repo's main CI was already red before Slice 0.** On `7a50bef1`, all 16 vitest shards and the offline behaviour evals failed. On `main` after Slice 0, the failing jobs so far are a subset of those. GitHub's macOS runners were not available for the Python app job.

**Rollback:** take `announcements` out of `OMB_PYTHON_ROUTES` and restart, and Node's handler answers again. The TypeScript handler stays until the slice is retired, two releases after it reaches 100%.

### Slice 2: Read-only reports

- **Endpoints:** `/api/usage`, `/api/usage.csv`, `/api/usage/traces[/:id]`, `/api/decisions[.csv]`, `/api/admin-activity[.csv]`.
- **Sources:** `routes/usage.ts`, `usage-ledger.ts`, `usage-trace/*`, `decision-log.ts`, `admin-activity.ts`, `host/private-records.ts`, `prices.ts`, `spend.ts`.
- **New mechanisms:**
  - A **flush handshake**: Node flushes its pending ledger writes before it forwards, as `flushUsageLedger` does today in `routes/usage.ts:68`.
  - Viewer-narrowing claims in the principal.
  - `canSee(thread)` answered by a Node internal endpoint.
- **State:** read-only over append-only files. Node remains the only writer.
- **Acceptance:** CSV is identical byte for byte; JSON is identical after normalisation; the 400 messages match; member narrowing matches across the full role matrix.
- **Rollback:** the flag.

#### Slice 2 plan of work

Slice 2 is three steps, each its own branch and PR, so each is reviewable alone:
- **2a, the decision log and admin activity** (`/api/decisions[.csv]`, `/api/admin-activity[.csv]`): merged, below.
- **2b, usage** (`/api/usage`, `/api/usage.csv`): the ledger, prices, the budget, and the usage row narrowing. It needs the flush handshake (Node flushes its pending ledger writes before it forwards) and the routine facts on the host socket. Merged, below.
- **2c, traces** (`/api/usage/traces[/:id]`): these read the live turn recorder, thread messages and live bot state, which are Node memory. They need host questions of their own. Merged, below.

#### Slice 2a status: merged (PR #3 in `Ahmad-Zaid-Abudalhoum/clinicle-intelligence-pr49`, `dd37ed12`)

**What was built**

| Piece | Where | Notes |
|---|---|---|
| Host socket | `be/ai/server/python-app/host.ts`, `be/app/src/clinicle_app/core/host.py` | A second owner-only Unix socket where the app asks Node its questions while it answers a forwarded request. Each question is signed with the launch key (`host-v1.` HMAC over rid, nonce, time, path and body digest) and must name a request Node is still answering, so the answer is always about that request's reader. Nonces are single use and the skew is 30 s. Questions: `/v1/visibility` (hidden threads; each bot's existence and sight) and `/v1/scrub-held` (the held-secret scrub; the values never leave Node) |
| In-flight register and group context | `python-app/forward.ts`, `groups.ts`, `principal.ts` | `forward.ts` holds each forwarded request's auth by request id until its answer is sent. A group may name a `context`, facts Node puts into the signed principal (`ctx`) |
| Route group | `groups.ts` `records` | GET only, on the four paths. Context: retention days and whether recording is on. Falls back to TypeScript while the app is down |
| Readers and views | `be/app/src/clinicle_app/records/` | Ports of the read side of `decision-log.ts` and `admin-activity.ts`, of `host/private-records.ts` (decision rows and admin rows), of the merged activity list and of both CSV exports. Same 400 messages, same headers. CSVs go out chunked, as Node's do |
| Redaction | `core/redact.py` | Port of `shared/redact.ts` and `server/redact.ts` with JavaScript's regex meaning (ASCII `\b`/`\w`/`\d`/case, JavaScript's `\s`, UTF-16 lengths). The held scrub runs first, answered by Node |
| Shared helpers | `core/urlencoded.py`, `core/jscompat.py`, `records/common.py` | WHATWG query parsing, `Date.parse` for the ISO format (with V8's day rollover), `String()`, truthiness, UTF-16 ordering, the report range (`parseUsageRange`, including `Date.UTC`'s 1900+ years), `csvCell` |

**State:** read-only. The logs are append-only and only Node writes them. A CSV download is still recorded by Node's always-on audit, which watches the answer Node sends.

**How parity was checked**

| Check | Result |
|---|---|
| Node's own code vs the port (`tests/crosslang/test_records_parity.py`) | Identical for redaction of 131 values and 119 texts with a held secret registered, 33 dates, 19 queries, 13 ranges, 17 CSV cells, reading the logs (4 limits, 3 ranges), and 72 reader views. The views cover 3 visibility cases × 6 `what` × 4 `who`, each with its narrowed decisions, entries, activity CSV and decisions CSV, over logs holding legacy files, corrupt lines, a BOM, invalid UTF-8 and malformed rows |
| Black-box, TS mode vs Python mode (`tests/contract/test_records_contract.py`) | **30 requests with identical status, headers (chunked CSVs included) and body bytes**: every parameter edge, the 400s, the gate's refusals, the unforwarded methods, and a request on which Node's handler throws (Python answers the same 500). The always-on audit wrote the same 3 `records.export` rows in both modes. The Python app's `served` count confirms it answered the 25 forwarded GETs. Python down: Node answers as before |
| Node side | Host socket: signature, rid binding, replay, skew, path and body binding, refusals while not ready, handler failure. The forward's in-flight register and signed context. The host's facts read exactly as `private-records.ts` reads a VisibleSet (`host.test.ts`, `forward.test.ts`) |
| Everything else | 276 pytest, 45 vitest (`python-app/*`, `env.test.ts`), `tsc` and oxlint clean, CI's 27 source-guard files pass, `pnpm test:packaged-server` passes, ruff and strict pyright clean. Checked on macOS |

**Known differences and gaps**
- **The role matrix was not run black-box.** A Team Cloud needs the managed cloud-home setup, which the contract harness cannot build yet. Narrowing is checked three ways instead: against Node's own `private-records.ts` over the same facts, the host's facts function against `private-records.ts`, and black-box for the owner. A member test against a real Team Cloud is still owed before this group serves one.
- **`Date.parse` reads the ISO format only.** V8 also reads other shapes with an older, lenient parser, as local time. Node writes every log time with `toISOString`, so its logs hold only the ISO format; a hand-edited row in another shape would be filtered differently.
- **A host failure fails the report** with a 500 rather than guessing what the reader may see. Node itself has no such step.

**Rollback:** take `records` out of `OMB_PYTHON_ROUTES` and restart.

#### Slice 2b status: merged (PR #4 in `Ahmad-Zaid-Abudalhoum/clinicle-intelligence-pr49`, `09c3b2a1`)

**What was built**

| Piece | Where | Notes |
|---|---|---|
| Route group | `groups.ts` `usage` | GET only, on `/api/usage` and `/api/usage.csv`. The traces under `/api/usage/traces` stay with TypeScript (2c). Falls back to TypeScript while the app is down |
| Flush handshake | `forward.ts` (`prepare`), `index.ts` | A group may name a step this server finishes before it forwards. For `usage` it is `flushUsageLedger(DATA_DIR)`, the call the TypeScript handler makes before it reads. A missing or failing step falls back to TypeScript (or answers 503 for a group that does not fall back) |
| Host questions | `python-app/host.ts`, `core/host.py` | `/v1/visibility` also answers each routine a row names (does this server have it, and does `routineVisible` show it to the reader) and `VisibleSet.hides` of any thread id that is not a string, as the app found it in the row. New `/v1/usage-facts` answers `prices`, `budget` and `currency`, each computed only when asked and in the order asked, so they are read in the handler's order: the prices before the groups, the budget and the currency after them. The budget is still `spendState`, with its 15 s cache and its pending-spend count, in Node |
| Shared sources | `index.ts` `usageFactSources` | The TypeScript route and the host socket read the prices, the budget and the currency from the same object, so the two cannot drift. `index.ts` is 2 lines shorter |
| Ports | `be/app/src/clinicle_app/usage/` | `ledger.py` (isUsageRow, monthsBetween, readUsage), `prices.py` (priceFor, billableFor), `summary.py` (triggerKey, triggerLabel, personOf, groupOf, summarizeUsage, usageCsv), `routes.py` (the handler). `records/views.py` gains `usage_row`, the port of `private-records.ts` usageRow. Same 400 messages, same headers. The CSV goes out chunked, as Node's does |

**State:** read-only. The ledger is append-only and only Node writes it. A CSV download is still recorded by Node's always-on audit.

**How parity was checked**

| Check | Result |
|---|---|
| Node's own code vs the port (`tests/crosslang/test_usage_parity.py`) | Identical for reading the ledger (5 ranges over files holding a BOM, invalid UTF-8, CRLF lines, corrupt and non-row lines, `1e400`, a folder where a month file would be), 6 month spans, 25 triggers (keys and labels, and the two TypeErrors), 36 price and billable cases, 406 single-row groupings and CSVs (every groupBy, with and without prices) and 112 reader views. Each view is a reader's world × range × groupBy × prices. The facts come from Node's real `visibilityFacts` over the question the Python app itself builds. The narrowed rows, the groups and the CSV are compared. 56 views narrow rows and 8 throw, as Node does. Five deliberate bugs in the port (no sort, no truncation, cached input at the input rate, a routine never hidden, an odd thread id never hidden) each made the comparison fail |
| Black-box, TS mode vs Python mode (`tests/contract/test_usage_contract.py`) | **29 requests with identical status, headers (the chunked CSV included) and body bytes**, in two setups: a plain server, and one whose stand-in enterprise layer grants `billing` and `budgets`, with prices, a currency and a monthly budget configured. The requests cover every groupBy, the 400s, a repeated and a percent-encoded parameter, the CSV with and without `billable_usd`, the budget, the default range (to now; its `to` is checked to be the time it was asked and then masked), a request on which Node's handler throws, and 6 the server keeps (POST, HEAD, the traces list, and the gate's refusals). The always-on audit wrote the same 3 `records.export` rows in both modes. The app's `served` count confirms it answered the 23 forwarded GETs. Python down: Node answers as before |
| Node side | The flush finishes before the request is forwarded; a missing or failing step falls back. The host answers routines as `routineVisible` does and odd thread ids as `hides` does, and `private-records.ts` narrows a routine row alike from those facts. The usage facts are read in the order asked; bad questions get a 400. The group forwards GET on the two paths only, never the traces (`forward.test.ts`, `host.test.ts`, `principal.test.ts`) |
| Everything else | 285 pytest, ruff and strict pyright clean. The bridge tests and the existing usage tests (ledger, usage API, spend and spend cap, attribution, plan usage, room usage, `private-records.ts`, and the usage-traces, attribution, spend-cap and room-usage e2e tests): 147 of 147. `index.test.ts` and `feed.test.ts` 349 of 349. `tsc` and oxlint clean, CI's 27 source-guard files pass, `pnpm test:packaged-server` passes. Checked on macOS |

**Found while characterizing the TypeScript code**
- **A hand-edited ledger row can fail the report.** A row whose `trigger.email` is a number (or, with no email, whose `label` is one) makes `groupBy=user` answer 500: `email.toLowerCase is not a function` or `(trigger.email ?? trigger.label ?? "").toLowerCase is not a function`. Node writes only strings there. The port fails the same way, with the same message.
- **That 500 carries `cache-control: no-store`,** because the handler sets it before grouping. The port does too.

**Known differences and gaps**
- **The role matrix was not run black-box,** as in 2a. Narrowing is checked against Node's own `private-records.ts` over four reader worlds, with facts from Node's own `visibilityFacts`. A member test against a real Team Cloud is still owed before this group serves one.
- **`Date.parse` reads the ISO format only** (as in 2a). A ledger row whose time is in another shape is dropped by the port, where V8's lenient parser may read it as local time. Node writes every time with `toISOString`. The "day" grouping sorts by code unit, which orders the keys of ISO times as ICU's `localeCompare` does.
- **Lowercasing a person's email** uses Python's Unicode 15.1 tables, where Node 24's ICU has Unicode 16. A letter new in Unicode 16 may group differently.
- **When the ledger is read.** Node's handler reads right after its flush. The app reads a moment later, so a row Node books in between is included. Both read a consistent append-only file.
- **A host failure fails the report** with a 500 (as in 2a). A thread id that is not a string travels to Node as JSON, so a value JSON cannot carry (`Infinity`, from `1e400`) reaches it as null.

**Rollback:** take `usage` out of `OMB_PYTHON_ROUTES` and restart.

#### Slice 2c status: merged (PR #5 in `Ahmad-Zaid-Abudalhoum/clinicle-intelligence-pr49`, `407cc97b`)

**What was built**

| Piece | Where | Notes |
|---|---|---|
| Route group | `groups.ts` `traces` | GET only, on `/api/usage/traces` and on exactly the one-trace paths `routes/usage.ts` answers (its `TRACE` pattern, now exported, which the group's test checks against). Flushes the ledger first (`usage`), as the route does. Falls back to TypeScript while the app is down |
| Host questions | `python-app/host.ts`, `core/host.py` | `/v1/threads-shown` (the route's `canSee` for each thread a trace names, a non-string id asked as the row holds it), `/v1/trace-live` (`recorder.liveTurns()` read once, as a request reads it, since the read also closes turns gone quiet; and each one's bot), `/v1/trace-titles` (each root's title from its conversation, which stays in Node; it answers the titles up to a conversation the store cannot read, with that error's message) |
| Shared code | `usage-trace/service.ts`, `index.ts` | `askedTitle` is now a function both the TypeScript service and the host call. `index.ts` builds one `traceSources` object for the route and the host. `index.ts` is 3 lines shorter than before the migration |
| Ports | `be/app/src/clinicle_app/traces/` | `files.py` (ledger.ts's reader with its per-month cache and byte arithmetic, spans.ts's reader, readline's line endings), `look.py` (traceToolLook, toolSurfaceKind), `build.py` (build.ts), `service.py` (service.ts), `routes.py` (the two routes: same 400 and 404 messages; no-store set before the list and after one trace, as Node sets it) |
| JavaScript semantics | `core/jsvalues.py`, `core/jssort.py` | A row is checked only for what isUsageRow names, so the builder computes on whatever else a file holds: `+` that concatenates, `Number()`, `Math.max`/`min` with NaN and -0, Set equality, a lookup that reaches `Object.prototype`, and `encodeURIComponent`/`decodeURIComponent`. One sort's comparator says each of two steps starting in the same millisecond comes first, so `core/jssort.py` runs V8's own TimSort |

**State:** read-only. The ledger and span files are append-only and only Node writes them. Titles still come from Node's message store, which imports a legacy conversation file on first read in either mode.

**How parity was checked**

| Check | Result |
|---|---|
| V8's sort (`tests/crosslang/test_jssort_parity.py`) | The same order as V8 for 210 arrays of up to 2,048 items: comparators that contradict themselves, ties, presorted runs, and the trace items' own comparator. Python's own sort, galloping removed, and a smaller minimum run were each caught |
| Node's own code vs the port (`tests/crosslang/test_traces_parity.py`) | Identical for 51 tool names, 28 URI components (9 refused), 4 day spans, the titles, and the ledger read 13 times across appends, a torn line, CRLF and lone-CR lines, invalid UTF-8, rewrites (one in place at the same size, which the cache serves stale, as Node's does), a removal and a folder. 28 list and detail requests are compared for each of two readers, over a ledger and span files with: delegations; a resumed turn whose cached-input count is a string; live turns, one still running; loops and a self-parent; hidden and non-string thread ids; routine roots; untimed and corrupt rows; two steps starting in the same millisecond; and a tool name that is not a string. Errors match too: URIError, TypeError, EISDIR. A wrong item sort, numeric token sums, a changed grouping threshold and a readline that ignores a lone CR were each caught |
| Black-box, TS mode vs Python mode (`tests/contract/test_traces_contract.py`) | **37 requests with identical status, headers and body bytes**. They cover every page parameter edge, the range, `at` and id refusals, ids with `%7E`, a malformed id after its first decode (500 `URI malformed`), a trace whose tool name is a number (500), a span day that is a folder (500 `EISDIR`), titles from seeded conversations, and the default range to now (its `to` masked). They include a list and a trace showing a non-string thread id: Node's message store cannot read that conversation, and both modes answer the same 500 with the store's own message. The 7 requests the server keeps (POST, HEAD, the trailing slash, a nested or 601-character id, the gate's refusals) are kept in both modes. The app's `served` count confirms the 30 forwarded GETs. Python down: Node answers as before |
| Node side | The host's trace questions (canSee of each thread and odd id; the live turns read once; titles that stop at an unreadable conversation, with its message) and the group's paths, checked against the route's own pattern (`host.test.ts`, `principal.test.ts`) |
| Everything else | 293 pytest, ruff and strict pyright clean. 124 vitest for the bridge, usage and traces (`usage-trace/*` and the traces e2e included). `index.test.ts` and `feed.test.ts` 349 of 349. `tsc` and oxlint clean, CI's 27 source-guard files pass, `pnpm test:packaged-server` passes. Checked on macOS |

**Found while characterizing the TypeScript code**
- **A row whose thread id is not a string fails the trace list.** The store cannot bind it in SQLite, so any list showing such a root answers 500 (`Provided value cannot be bound to SQLite parameter 1.`). Node writes only strings there. The port fails the same way, with the same message.
- **A turn id containing `~` cannot be opened.** The id `traceRootId` builds leaves `~` unescaped, and `detail` splits on it, so such a trace answers 404. The port does the same.
- **A month file or span day that is a folder fails the request** with `EISDIR` (500), where `readUsage` skips it.
- **The ledger cache counts one byte for a line ending,** so a CRLF file is re-read from its last line ending each time it grows. This parses no row twice, and the port keeps the same arithmetic.

**Known differences and gaps**
- **The role matrix was not run black-box,** as in 2a and 2b. Narrowing by `canSee` is checked against Node's own service over two reader worlds. A member test against a real Team Cloud is still owed before this group serves one.
- **`Date.parse` reads the ISO format only** (as in 2a and 2b). A row whose `startedAt` is in another shape is untimed in the port, where V8 may read it.
- **Live turns cross to the app whole:** the app links and prunes them as the service does, so it is told every running turn, including ones in threads the reader cannot see. It shows only what Node's service would.
- **A title the store fails on mid-page:** the app asks every page title in one question, so Node's store reads those conversations in the same order but within one request rather than interleaved with the summaries. Nothing a client sees differs.
- **A host failure fails the trace** with a 500, as in 2a and 2b.
- **The CI run of Slice 2b never started:** GitHub refused the job for the account's billing. Slices 2b and 2c are so far checked on macOS only.

**Rollback:** take `traces` out of `OMB_PYTHON_ROUTES` and restart.

### Slice 3: Shadow libraries (no traffic)

- **Libraries:** de-identification, Knowledge Base chunking and lexical ranking, chief-router scoring, redaction, and cron date calculation.
- **How it runs:** Node calls Python in **shadow** mode on real inputs from the demo workspace and synthetic corpora only. It logs any mismatch, without content, and **always uses the TS result**.
- **Acceptance:**
  - Zero de-identification diffs over 100k fuzz cases plus `PHI_MATRIX`.
  - Ranking diffs: none on the fixed corpora.
- **Rollback:** the flag. Nothing ever depended on the Python output.

#### Slice 3 plan of work

Slice 3 is four steps, each its own branch and PR:
- **3a, the shadow mechanism, de-identification and redaction**: merged, below. Redaction was ported in 2a; de-identification carries the slice's own acceptance (zero diffs over 100k fuzz cases plus `PHI_MATRIX`).
- **3b, chief-router scoring** (`chief-router/*`): merged, below.
- **3c, Knowledge Base chunking and lexical ranking** (`knowledge-base/store.ts`, `answer.ts`), in three steps after
  discovery ([specifications](../../../docs/migration/specs/)): **3c-1, chunking** (`chunk`), and **3c-2, ranking**
  (`rank`: 3c-2a briefs and Data Room search, 3c-2b the answer's retrieval stage): both merged, below.
- **3d, cron dates** (`routine-schedules.ts`, `routine-due.ts`), in two steps: **3d-1, time zones and local-time
  schedules** (`schedule`, `due`): merged, below; and **3d-2, cron** (a line-for-line port of croner 10.0.1): merged, below.

#### Slice 3a status: merged (PR #6 in `Ahmad-Zaid-Abudalhoum/clinicle-intelligence-pr49`, `f2511660`)

**What was built**

| Piece | Where | Notes |
|---|---|---|
| The seam | `be/ai/server/shadow-hook.ts` | `shadowed(library, input, output)` shows a hook the input and the answer, then returns the answer unchanged. A hook that throws changes nothing, and with no hook it costs one check. `deidentify` and the server's `redactSecretsInText` pass their answers through it; the latter wraps `shared/redact.ts`'s, so the renderer's copy is untouched |
| The shadow client | `be/ai/server/python-app/shadow.ts`, `index.ts`, `sidecar.ts` | Off unless `OMB_PYTHON_SHADOW` names a library (`deidentify`, `redact`) and the app runs. Each answer is posted, with its input, to `POST /internal/shadow/<library>` on the app's socket, signed as this server (loopback, service trust). The input goes as `scrubHeldSecrets` leaves it, with whether the scrub changed it, so a held secret never leaves Node. At most 8 at a time: the rest are dropped, not queued. Inputs over 256 KB are skipped, nothing waits on a comparison, and a failure is only counted. A mismatch is logged as library, part and counts, without content, at most once per 10 s per library |
| The comparison | `be/app/src/clinicle_app/shadow.py` | Recomputes with the port, answers `{match, differs}` (`text`, `found`), and counts per library in `/api/python/health` (`shadow`). Never served: Node uses its own answer |
| De-identification | `be/app/src/clinicle_app/dataprotection/deidentify.py` | The patterns are `deidentify.ts`'s, character for character, compiled with Node's meaning by `core/jsregex.py` |
| JavaScript regular expressions | `core/jsregex.py`, `core/jsunicode.py`, `tests/fixtures/gen-jsunicode.mjs` | A translator for the subset the ports use: ASCII `\d`/`\w`/`\b`, JavaScript's `\s`, `$` as the end, and case folding as Node folds (under `iu` `s` also matches U+017F, `k` U+212A, `µ` Greek mu). Python's IGNORECASE is never used. It refuses anything else at import. `\p{L}`, `\p{Lu}`, `\p{N}`, `\p{Script=Arabic}`, `\w` under `iu` and the folding table are written by Node itself from its own Unicode tables (Node 24.22: ICU 79.1, Unicode 18.0), which Python's `re` lacks (`\p`) or has older (Unicode 15.1) |

**State:** nothing is stored or served. The settings are read at start. Rollback is taking a library out of `OMB_PYTHON_SHADOW`, or leaving it unset.

**How parity was checked**

| Check | Result |
|---|---|
| De-identification, Node's own code vs the port (`tests/crosslang/test_deidentify_parity.py`) | **Zero differences** over Node's own `PHI_MATRIX`, `KEEP_MATRIX` and `NOT_REMOVED` (45 texts), **100,000 seeded fuzz cases**, and 2,012 cases with a held secret registered (Node's held scrub vs the port given the same scrub). The fuzz cases put every kind of identifier the patterns find (all ten kinds occur) beside clinical labels in English and Arabic. They also include JavaScript's whitespace, Arabic-Indic digits, U+017F, U+212A, U+0130, the micro sign and Greek mu, and characters outside the BMP. Two deliberate bugs (an ASCII-only word class under `iu`, no Greek mu) were each caught. A third (code-point windows instead of UTF-16) is equivalent here: only BMP whitespace and punctuation sit between a keyword and the window's edge |
| Node's character classes (`tests/crosslang/test_jsunicode.py`) | `core/jsunicode.py` is exactly what Node writes |
| Black-box (`tests/contract/test_shadow_contract.py`) | A Knowledge Base is switched on and given a synthetic clinical note and a guide, with and without the shadow: **every answer identical**. The app compared every de-identification and redaction it was shown and differed on none. The log says what is shadowed and holds no content. With the shadow named but no app able to start, the answers are identical too |
| Node side (`python-app/shadow.test.ts`) | The answer is unchanged even when the hook throws. The held secret is scrubbed before it is sent and never appears in a request. The principal is signed for the path. Matches and mismatches are counted, and the mismatch log holds no content. Calls are dropped beyond 8 in flight or while the app is not ready, and a refusal or a missing socket is counted, never thrown |
| Everything else | Unit tests of the translator (folding, boundaries, properties, `$`, refusals) and the comparison (the held composition, the differing parts, the endpoint). 313 pytest, ruff and strict pyright clean. 315 vitest across the bridge, data protection, redaction, the Knowledge Base and the chief router, whose code de-identifies through the seam, unchanged. `index.test.ts` and `feed.test.ts` 349 of 349. `tsc` and oxlint clean, CI's 27 source-guard files pass, `pnpm test:packaged-server` passes. Checked on macOS |

**Known differences and gaps**
- **The held-secret composition** takes for granted that redacting the scrubbed text never gives back the original, which a held secret could do only by reading like a redaction mask. The port then counts the held change as the one `secret` `deidentify.ts` counts.
- **Shadow inputs reach the Python app,** as the text a library was given, which may be a patient's. The setting is for the demo workspace and synthetic data only, as this slice specifies; it is not detected automatically.
- **Most comparisons are dropped, and none is retried.** One request shows many texts at once (an upload's passages, the passages an answer ranks, each streamed reply delta), past the 8 in flight, so this happens one request at a time as well as under load. Soak harness (`wip/soak-all-on`) at `4656fb59`, every library shadowed, 2026-11-25, on a shared, loaded macOS machine: one request at a time for 8 min (load average 5 to 18), deidentify compared 211 of 1,002 (79% dropped) and redact 1,650 of 7,272 (77% dropped, 5 failed); under the soak's mixed load for 10 min (12 workers, load average 4 to 11), deidentify 1,849 of 7,711 (76% dropped) and redact 25,520 of 87,577 (71% dropped). None differed. The black-box test above checks only that at least two of each were compared and none differed. The counts say how many, and nothing depends on them.
- **The CI run of Slices 2b and 2c never started:** GitHub refused the jobs for the account's billing. Slices 2b to 3a are so far checked on macOS only.

**Rollback:** take the library out of `OMB_PYTHON_SHADOW` (or leave it unset) and restart.

#### Slice 3b status: merged (PR #7, review fixes PR #8)

Branch `migration/slice-3b-chief-router`. PR #7 merged as `a45ec3c0` before the review; the review's fixes (`b08c302b`)
merged as PR #8 (`595438a1`).

**What was built**

| Piece | Where | Notes |
|---|---|---|
| The router port | `be/app/src/clinicle_app/chiefrouter/router.py`, `clauses.py`, `decision.py`, `tokens.py` | `routeQuestion` and everything it decides with: scoring with IDF rarity, named subjects, shortlists and tournament rounds, the rotation check, follow-ups, rules and learned priors, compound parts, list clauses, the routing prompt and its JSON payload, and reading the model's reply as zod reads it (a finite safe whole number, at least 0). `plannedHandoffs` and `looksLikeQuestion` too. The model is a callback, so a replay can answer it. The regular expressions are the TypeScript literals: the router's, the clauses', the decision's and the reply fence character for character, and the 15 patterns of `tokens.py` (its `_ARTICLE` is written with `\u` escapes: the same pattern, not the same characters), compiled with Node's meaning by `core/jsregex.py`. Every sort is V8's (`core/jssort.py`). The documents' token index is kept per process with Node's rules: by id while name and passage count stay the same, 512 entries, oldest evicted first, a refreshed entry keeping its place as `Map.set` keeps it |
| What it is built on | `knowledgebase/privacy.py`, `core/cjk.py`, `core/jsmath.py` | `knowledgeModelText` and `searchableText`, CJK bigrams, and `Math.log` as V8 computes it: fdlibm's, in the two ways a compiler builds it (each operation rounded, or `a*b+c` fused as clang's `-ffp-contract=on` does on Apple Silicon). `math.log` rounds differently for one value in twelve, and the router's thresholds compare logarithms |
| `Math.log` calibration | `python-app/sidecar.ts`, `be/app/src/clinicle_app/sidecar.py` | The handshake carries the server's own `Math.log` of twelve probes (`mathLog`) on which the two builds round apart; the app uses the build that reproduces them and logs which (`math-log`) |
| The router's shadow | `chief-router/router.ts`, `shadow-hook.ts` | `routeQuestion` keeps each model call (prompt, token budget, reply) only while a hook says it compares `route` (`shadowing("route")`), then shows the hook the request as data, the calls, and the decision, or that the model never named a specialist (`InvalidKnowledgeReply`, still thrown). An abort or a model failure shows nothing, and so does a request that cannot be read as data (habits whose priors are not maps): the router then answers exactly as without the shadow. The recording wrapper around `generate` is not `async`, so each call behaves as the caller's own `generate` does, even one that breaks its type. The decision returned is the router's own either way |
| The shadow client | `python-app/shadow.ts` | `route` joins `deidentify` and `redact`. A structured input is scrubbed string by string (keys too) with `scrubHeldSecrets`; one the scrub changed is not sent at all, only counted as skipped. Up to 8 MB of JSON (bigger is dropped and counted), a 30 s timeout, and the mismatch log names the part and the size in bytes, never content. A 503 from the app (busy with another replay) is counted as dropped, not failed. A comparison skipped, dropped or failed is logged as counts only (`python-app: shadow route not compared (skipped S, dropped D, failed F so far)`), at most once in 10 s per library. `createPythonApp` returns `shadowCounts()`, the server's own counts (`null` when nothing is shadowed) |
| The comparison | `be/app/src/clinicle_app/shadow.py` | `POST /internal/shadow/route` replays the routing with the server's replies, in order, and never asks a model. It differs on `calls` (it would ask more or fewer times), `prompts` (a prompt or budget not byte for byte the server's), `decision`, or `raised` (a fault in the port, counted, never a crash). One router per app, one replay at a time off the event loop, so the index changes in the order the routes are compared. A route that arrives during a replay is refused at once (503 `busy`, which the server counts as dropped), never queued, and a replay does not start once the server has stopped waiting. The body limit (16 MB for routes, 1 MB for the text libraries) is enforced while the body is read. Only the server itself may ask: the principal must be loopback with service trust, as `shadow.ts` signs it, else 403 |

**State:** nothing is stored or served. The app's document index is memory only. Rollback is taking `route` out of `OMB_PYTHON_SHADOW`, or leaving it unset.

**How parity was checked**

| Check | Result |
|---|---|
| The router, Node's own code vs the port (`tests/crosslang/test_router_parity.py`, corpus `router_corpus.py`) | **Zero differences** in decisions, prompts and token budgets, and hand-off plans, over **4,130 routed questions**: 8 edge routes, 2 pinned ones, 120 hand-written ones and 4,000 seeded random ones. Fifteen synthetic teammates in English, Arabic, Spanish and Japanese, one with a de-identifiable passage and one with a phone number in its description. The random questions draw on the teammates' words and on 361 everyday English words (many of them five-letter `-ing` words the router stems to two letters), and a quarter of them add teammates described in some of the question's own words. Look-alike teammates force further rounds, and history, rules, priors and notes are included. Each case's model is scripted: a schedule of 36 kinds of reply (fenced, padded, `-0`, `1.5`, `"1"`, `1e400`, `2^53`, duplicate keys, `NaN`, arrays) or a pick by name. Every decision kind occurs, with follow-ups, rules, clauses and unrouted parts; 1,134 end in `InvalidKnowledgeReply`, and up to twelve model calls are made for one question. The index fills to 512 and evicts. The pinned routes assert Node's own decisions: "What is everyone doing today?" goes to a Rota bot that says what each staff member is doing on shift, and a compound question whose parts both go to a botId of `""` is routed nowhere |
| The functions under it | 2,264 texts (the everyday vocabulary among them) through `terms`, `searchKey`, `stem`, `searchTerms`, `stems`, `routingTerms`, `normalizeRoutingQuestion`, `questionParts`, `knowledgeModelText`, `searchableText` (both modes), `listItems`, `looksLikeQuestion` and the CJK functions: **zero differences**. 2,154 `Math.log` values, all the rarities 64 teammates can give: identical, and the probes pick the build in use and tell the builds apart |
| Deliberate bugs | **15 of 15 caught** (rerun on the corpus above): a tie ratio of 0.51, libm's log in the rarity, one word of the prompt, a string accepted as a number, a refreshed index entry moved to the end, an index that is never stale, a shortlist of 5, a clause join, a fan-out of 3, the unfused fdlibm, one rotation instead of two, the retry first, an index of 511, and the review's two: routing terms filtered after stemming (7 decisions, among them a pinned route, 14 prompt sequences and 178 texts differ) and a botId of `""` taken as a bot. Three were missed by the random corpus at first; the edge routes were added for them: a document refreshed under its id, the index at exactly 512, stale text under the same name and size, and 2 × log(3)/log(9), which V8 rounds just under the tie floor of 1 and libm does not |
| End to end (`tests/contract/test_route_shadow_contract.py`) | The server's python-app module starts the real app with `OMB_PYTHON_SHADOW=route`, and the real router routes 528 questions of the corpus with their habits (43 with learned priors, as `Map`s) and notes (27), one comparison at a time, plus one holding a held secret, routed in the middle. **The app compared all 528 and differed on none**. The held one was never sent: the server counted route skipped 1, dropped 0, failed 0 (`shadowCounts()`) and logged that summary, and the app compared exactly 528; with the skip taken out of `shadow.ts`, the app compared 529. The handshake calibrated `Math.log`, and nothing logged holds a question's text. With the shortlist planted at 5 in the app, 314 of 528 differed |
| Node side | `router.test.ts`: the decision is the same with the shadow on, the hook sees the request, every call with its reply and the decision, or the error (still thrown); nothing on an abort, a model failure, a hook that does not want `route`, or a hook that throws; habits whose priors are not maps decide (or throw `InvalidKnowledgeReply`) as without the shadow and show nothing; a `generate` that answers with no promise fails alike with and without it. `shadow.test.ts`: routes go as data, a held secret in a question, a reply or a key means skipped and nothing sent, 8 MB is dropped, a cycle is counted as failed, a 503 is counted as dropped, and a comparison not made is logged as counts only, once in 10 s per library, never in place of a difference. `sidecar.test.ts`: the handshake carries this process's `Math.log` of each probe |
| Everything else | Unit tests of the route comparison (match, each part that differs, malformed bodies, a fault in the port, the body limits read part by part, a route refused as busy during a replay or with the lock held, none replayed once the server stopped waiting, any principal but the server's refused), `routingTerms`, the handshake and the calibration. 351 pytest (unit, cross-language, contract), ruff and strict pyright clean. 676 vitest pass (2 skipped) across the bridge, the chief router and chief routing, the Knowledge Base, data protection, redaction, `index.test.ts` and `feed.test.ts`. `tsc` and oxlint clean, CI's 27 source-guard files pass, `pnpm test:packaged-server` passes, `index.ts` unchanged. Checked on macOS |
| Independent review | 8 findings, **all fixed**: 1 high, 1 medium, 4 low, 2 nits. High: `routing_terms` stemmed before it dropped words shorter than three, Node the other way round, so "doing" was lost (Node keeps "do"); the random questions used only the teammates' own words, which is why no parity test saw it. Medium: replays waited on a blocking lock in the thread pool, each holding its body, past Node's 30 s timeout, and woke in no set order; now a route is refused as busy (counted dropped) and none starts after the server stopped waiting. Low: the contract test could not see a held secret being sent (the held route came last and was not waited for); habits that could not be read as data turned a decided route into a rejection only while shadowing, and the recording `generate` was `async`; skipped, dropped and failed comparisons were never logged; this account said fourteen teammates and eleven checked patterns, and claimed the body limit, the held-secret check and the index order more strongly than the code held them. Nits: a compound route to a botId of `""` was decided as a bot; the body was read whole before its size was checked, and any signed principal could ask. Each code fix has a test that fails without it (6 pytest and 4 vitest added, the contract test tightened) |

**Known differences and gaps**
- **Unicode versions:** lower-casing and NFD/NFC in `terms` run on Python's Unicode 15.1, Node's on 18.0 (ICU 79.1). A character added since 15.1 may fold or decompose differently; the `\p{…}` classes are Node's own tables and do not differ.
- **`terms` on malformed UTF-16:** a lone surrogate half separated from its partner by a combining mark. Node's mark removal rejoins the two halves into one character, Python's does not, so the words differ. No well-formed text has one.
- **The app's document index sees only the compared questions.** A dropped comparison (a route that arrives while another is being replayed is refused as busy and counted dropped by the server), or questions routed while the app restarts, leaves the two indexes holding different entries. They then read a document whose text changed under the same id, name and passage count differently (the port copies Node's index, which keeps the old text until the entry is evicted). Such a difference is reported, never served.
- **Node's stale index is copied, not fixed:** a document edited without a new name or passage count keeps routing on its old words until 512 newer entries evict it. That is the TypeScript behaviour; changing it is not this slice's work.
- **Only the recorded path is compared:** the replay answers each call with the server's reply, so it cannot say what another reply would have led to. The random corpus covers that, against Node's own code.
- **The two indexes may change in different orders.** The app is shown routes in the order their routing finishes, while Node's index is updated as each route is scored, so concurrent routes can update the two in different orders. Replays run one at a time, and one that arrives during another is refused rather than queued.
- **Skipped, dropped and failed routes are counted on the Node side only** (`shadow.counts()`, `createPythonApp`'s `shadowCounts()`, and the log's `not compared` summary); `/api/python/health` counts what the app compared.
- **The cost while `route` is shadowed:** each routed question's candidates, with their documents, are serialised on Node's event loop. Demo and synthetic data only, as for the other libraries.
- **`Math.log` depends on how Node was built.** The two fdlibm builds are covered and calibrated at start; a Node whose values neither reproduces is logged (`none matched`) and would show as differences.
- **Not ported here:** `chief-routing.ts` (the harness that calls the router and hands off), `candidates.ts` (who may be routed to) and `passages.ts` (Slice 3c, with the Knowledge Base's ranking). The harness passes no habits or notes today; the port and the shadow carry them anyway.
- **CI:** GitHub still refuses the account's jobs for billing, so Slices 2b to 3b are checked on macOS only.

**Rollback:** take `route` out of `OMB_PYTHON_SHADOW` (or leave it unset) and restart.

#### Slice 3c-1 status: merged (PR #9, in main by PR #17)

Branch `migration/slice-3c1-kb-chunking` (`bef52e79`), stacked on the 3b fixes (PR #8); PR #9 merged into the 3b
branch, and PR #17 (`23a52c47`) brought it into `main`.

**What was built**

| Piece | Where | Notes |
|---|---|---|
| The chunker port | `be/app/src/clinicle_app/knowledgebase/chunks.py`, `tables.py` | `store.ts:52-168` (`chunk`, segments, packing, balanced packing, repeated headers), `tables.ts` (CSV records and fields, labelled rows, Markdown tables) and `pdf.ts:59-101` (running headers and footers, `pagePassages`). Lengths are UTF-16 and tracked as passages grow; the last fallback cuts by code points as `[\s\S]{1,1100}` does under `u`; a surrogate pair is one character, as JavaScript sees it; `extname` is Node's POSIX one. Node's CSV record join is quadratic after a stray quote; the port counts quotes line by line, with the same output |
| `\p{Nd}` | `core/jsregex.py`, `core/jsunicode.py`, `tests/fixtures/gen-jsunicode.mjs` | Node writes the decimal-digit table, as for the other properties |
| The Node hooks | `knowledge-base/store.ts`, `pdf.ts`, `shadow-hook.ts` | `chunk` shows the shadow a file's name, text and passages; `pagePassages` shows a PDF's page texts, passages and pages once for the whole file (a per-page hook would send one comparison a page). Both go through `shadowing("chunk")` first, so nothing is built with the shadow off; the passages returned are the chunker's own |
| The shadow client | `python-app/shadow.ts` | `chunk` is structured: scrubbed string by string, skipped when a held secret was in it, at most 8 MB of JSON (a 2 M-character file is about 5 MB in ASCII). Each library now has its own budget of 8 in flight: a file's passages are de-identified and redacted, both shadowed, before its chunks are shown, so a shared budget dropped the chunk comparison of every file of four or more passages (the review's first finding) |
| The comparison | `be/app/src/clinicle_app/shadow.py` | `compare_chunk` answers `passages` or `pages`, or `raised` for a fault in the port. At most two run at a time off the event loop (chunking is CPU work under one interpreter lock); a third is refused at once as busy (503, counted dropped by the server), and none starts once the server stopped waiting |
| A speed guard in de-identification | `dataprotection/deidentify.py` | The e-mail pattern runs only when the text holds an `@`, which every address needs: Python's `re` took quadratic time on a long run of letters (a 2 M-character run of CJK letters with no space: 124 s, now 4.3 s), with the same output (3a's parity test passes) |

**State:** nothing is stored or served. Rollback is taking `chunk` out of `OMB_PYTHON_SHADOW`, or leaving it unset.

**How parity was checked**

| Check | Result |
|---|---|
| The chunker, Node's own code vs the port (`tests/crosslang/test_kb_chunk_parity.py`, corpus `kb_chunk_corpus.py`, driver `kb_chunk_driver.ts`) | **Zero differences** over 21,300 chunked texts (5,000 each of prose, CSV and Markdown tables, 5,224 balanced pages with 224 exact ties, 600 balanced-against-unbalanced pairs, 462 edge cases and Node's own 14 test inputs) and 2,005 PDFs of up to 10 pages, plus every `tables.ts` export and `extname` over about 20,000 more inputs. Node threw on none. The test asserts the variety it needs occurred in Node's answers (repeated CSV and table headers, headers over 550, the code-point fallback, balanced cuts, running lines with page numbers in other scripts, PDFs where `ceil(3n/5)` is not whole) |
| More fuzz | The implementer's own 12,459 cases, and the reviewer's 19,000 adversarial and boundary cases (JavaScript whitespace, separators, surrogates, digits of eight scripts, odd quotes, table rules and names, lengths at 548-552, 1097-1102 and 2199-2201 units): **zero differences** |
| Deliberate bugs | **8 of 8 caught**: code-point lengths; `str.strip` (in each module); `os.path.splitext`; balanced packing's `<=` as `<`; no `؛` among the sentence ends; ASCII `\d` for `\p{Nd}`; `n*6//10` for `ceil(n*0.6)` |
| Characterization | 58 vitest cases (`knowledge-base/chunk-characterization.test.ts`) pin today's TypeScript on the edge cases, and 136 unit tests (`tests/unit/test_kb_chunks.py`) hold the port to values taken from Node |
| Black-box (`tests/contract/test_shadow_contract.py`) | With `deidentify`, `redact` and `chunk` shadowed, a Knowledge Base is given a clinical note, a short and an eight-passage Markdown file, a CSV and a four-page PDF: **every answer identical** to the server alone, the app compared all 5 chunkings and differed on none, and the server logged no comparison it did not make. With the old shared budget the app compared only 3 |
| Independent review | 8 findings: 2 medium (the shared budget; unbounded concurrent chunk comparisons), 3 low (the contract test could not see either, the Node tests were thin, a conditional assertion), 3 notes. All fixed in this slice except three TypeScript behaviours outside it, listed below |
| Everything else | 505 pytest (unit, cross-language, contract), ruff and strict pyright clean. 768 vitest (2 skipped) across the bridge, the chief router and chief routing, the Knowledge Base, the Data Room, data protection, redaction, `index.test.ts` and `feed.test.ts`. `tsc` and oxlint clean, CI's 27 source-guard files pass, `pnpm test:packaged-server` passes, `index.ts` unchanged. Checked on macOS |

**Known differences and gaps**
- **Node throws where the port does not:** one paragraph, sentence and line of about 124,000 or more pieces overflows Node's stack (`parts.push(...segments(...))`), so such an upload fails in Node before the shadow sees it. Once Python serves, it would accept that file.
- **Speed:** Node's CSV record join is quadratic after a stray quote (a 1 MB CSV: 25 s); the port is linear. The port is slower elsewhere: a 2 M-character file takes 2.6 to 4.3 s against Node's 0.1 to 0.4 s, mostly the de-identification of each passage. The de-identification patterns of both runtimes are slow on a very long table or CSV header that holds an `@`.
- **Too large to compare:** a file whose JSON passes 8 MB (a 2 M-character file in a script of three UTF-8 bytes a character) is dropped and counted.
- **A held secret split across two PDF pages** was scrubbed page by page, so each half was sent. Since fixed only where the halves read straight on (nothing, or only stripped running lines, between them: `python-app/shadow.ts` `heldInBody` with `heldAcrossPassages`); still sent where other text, such as a page number, stands between the halves (BLOCKERS, 3c-1).
- **Unicode versions:** as in 3b, Python's lower-casing and normalization tables are 15.1, Node's 18.0.
- **The PDF extraction itself** (pdf.js in a child process, the Arabic reading order) is not ported: the shadow starts from the page texts.
- **CI:** GitHub still refuses the account's jobs for billing, so this slice is checked on macOS only.

**Rollback:** take `chunk` out of `OMB_PYTHON_SHADOW` (or leave it unset) and restart.

#### Slice 3c-2 status: merged (PR #11, in main by PR #17)

Branch `migration/slice-3c2a-kb-ranking` (`e101ee5e`), stacked on 3c-1; PR #11 merged into the 3c-1 branch, and PR #17
(`23a52c47`) brought it into `main`.

3c-2a (briefs and Data Room search) and 3c-2b (the answer's retrieval stage) were built and reviewed as two steps and
land as one slice: both are the `rank` library.

**What was built**

| Piece | Where | Notes |
|---|---|---|
| The lexical ranking port | `be/app/src/clinicle_app/knowledgebase/ranking.py`, `language.py`, `chiefrouter/passages.py` | The lexical half of `answer.ts` (stop words, stems with the Arabic article, feminine ending and doubled consonants, terms, `questionParts`, the two maskings, prepared passages, `lexicalScores` with left-to-right sums and V8's `Math.log`, editions and superseded documents, `retrieve`, follow-up evidence, the ranking pool, `strongest`), `asciiDigits`, `passagesForBrief` (UTF-16 600 cut and 2,400 budget), and the Data Room search core. A prepared-passage cache with Node's rules (id and masking, name and every passage equal, 256 entries and 64 M units, oldest first) |
| The retrieval stage | `knowledgebase/retrieval.py` | `retrieval_trace`: from what the model and the embeddings returned (parts, translations, cached flags, similarity rows, which parts got a second look), what was searched and found: superseded, evidence, requests, lexical rows, the pool, the rank queries, the rows and the follow-ups |
| The Node hooks | `chief-router/passages.ts`, `data-room/sync.ts`, `knowledge-base/answer.ts` | A brief and a search (for the two built-in maskings and a limit JSON carries) show their documents and answer. `answerFromKnowledge` runs `answerTraced` with a write-only trace and shows it once retrieval ran, on a normal return or `InvalidKnowledgeReply`. Before showing, each checks size first (`tooLargeToShadow`, counted dropped), then whether a held secret would appear once passages are labelled or their whitespace collapsed (`heldInLabelledPassages`), or the ranking returned values JSON cannot carry: those are counted skipped (`shadowSkipped`) and nothing is sent. Every check is guarded, so a fault in one never changes an answer |
| The shadow client | `python-app/shadow.ts`, `shadow-hook.ts` | `rank` is structured; `skipped(library, reason)` counts what a library did not show; a structured input whose strings alone pass 8 MB is dropped before it is scrubbed |
| The comparison | `be/app/src/clinicle_app/shadow.py` | `compare_rank`: `brief`, `hits`, or for an answer `superseded`, `evidence`, `parts`, `requests`, `lexical`, `pool`, `rank`, `rows`, `followUps`; `raised` for a fault. One at a time (a large library's first comparison prepares every passage) |
| Surrogate pairs in CSV fields | `knowledgebase/tables.py`, `core/jscompat.py` | Dropping a quote can bring two lone halves together, which a JavaScript string holds as one character |

**How parity was checked**

| Check | Result |
|---|---|
| Lexical ranking, Node's own code vs the port (`tests/crosslang/test_kb_rank_parity.py`, corpus `kb_rank_corpus.py`) | **Zero differences** over 10,144 questions (both maskings) on 30 libraries of 5,937 passages (Node's own test inputs; English, Arabic, Spanish and CJK; editions; four wide libraries of tied scores; one file of 3,120 passages), with briefs and searches for 9,336 of them, and direct cases of every function. Node's private helpers are reached through a load hook that exports them from answer.ts's own source. 24 of 24 deliberate bugs caught |
| The retrieval stage (`tests/crosslang/test_kb_answer_parity.py`, corpus `kb_answer_corpus.py`) | **Zero differences** in every field over 5,918 traced answers from Node's own `answerFromKnowledge` (scripted models and rankings: plans, translations, follow-ups, ragged rows, the 0.49 gate, cached flags, pools cut at 96, InvalidKnowledgeReply). Each case also runs with the shadow off: the answer and every model, ranking and cached call are identical. 6 of 6 deliberate bugs caught |
| Implementers' and reviewers' own runs | 134,840 and 20,526 cases (implementers), and the reviewers' adversarial fuzz (2 x 1,500 and 4 x 3,000 cases, two alternate seeds): zero differences outside the known gaps below |
| End to end (`tests/contract/test_rank_shadow_contract.py`) | The real app beside the server's own brief writer, a Data Room synced from a fake Drive and `answerFromKnowledge` (scripted model and ranker, a wide library for the cached path): 253 briefs, 121 searches and 186 answers; **558 compared, none differ**, a held-secret question and a held-secret Data Room file skipped. With the shadow off every brief, hit and whole answer is the same. A brief-length bug planted in the app: 25 differ; a retrieval bug: 177 |
| Independent reviews | 3c-2a: 2 medium (no prepared cache, so large comparisons outlasted the timeout; a held secret rebuilt by CSV labelling), 4 low and 2 notes. 3c-2b: 1 medium (the held-secret check missed a secret rebuilt by whitespace collapsing, which also revealed a Node leak, below), 4 low, 1 note. All fixed in this slice |
| Everything else | 661 pytest; 806 vitest (2 skipped); ruff, strict pyright, tsc and oxlint clean; CI's 27 source-guard files pass; `pnpm test:packaged-server` passes; `index.ts` unchanged. Checked on macOS |

**A security fix found in review (PR #10, also in this branch):** `searchableText` scrubbed held secrets inside the
masking, then collapsed whitespace, so a secret stored with a tab or a double or no-break space came out whole in the
passages quoted to a hosted model, in briefs and in search hits. It is now scrubbed once more after the collapse.

**Known differences and gaps**
- **Unicode versions:** letters added after Unicode 15.1 (for example U+A7CB, U+1C89, Garay, Tulu-Tigalari) change
  terms, editions and briefs.
- **Held secrets:** the port prepares passages without them, so any input that holds one, raw, labelled or once its
  whitespace is collapsed, is skipped; a held secret split exactly at a join the port makes and Node never sends (a part
  and its translation) is not checked.
- **What JSON cannot carry:** a ranking row holding NaN, an infinity or a hole, an infinite cached flag, a search limit
  that is not finite, or a custom masking: not shown (counted skipped).
- **The recorded path only:** model and embedding results are inputs; Python never asks a model.
- **Cost while `rank` is shadowed:** each brief, search and answer checks and serialises its library on Node's event
  loop (about 20 ms at 2 MB, 55 ms at 7 MB); a library over 8 MB is dropped first. Python's first comparison of a large
  library prepares every passage (up to about 20 s for 8 MB), later ones reuse them.
- **Documents are shown after the last model call:** a library whose access changed during that call is still compared
  (demo data only, on the owner-only socket).
- **Node's own cache** holds 256 documents: a library of more than 256 misses it on every call (outside this slice).
- **Coverage:** `rank` compares one at a time and refuses one that arrives meanwhile as busy (counted dropped). Soak
  harness at `4656fb59`, every library shadowed, 2026-11-25, on a shared, loaded macOS machine: one request at a time
  for 8 min (load average 5 to 18), 31 of 33 compared (2 refused busy); under the soak's mixed load for 10 min (12
  workers, load average 4 to 11), 1,698 of 1,760 (62 refused busy, 4%). None differed.
- **CI:** still refused for the account's billing; checked on macOS only.

**Rollback:** take `rank` out of `OMB_PYTHON_SHADOW` (or leave it unset) and restart.

#### Slice 3d-1 status: merged (PR #12, in main by PR #17)

Branch `migration/slice-3d-schedules` (`2c1b6fe1`), stacked on 3c-2; PR #12 merged into the 3c-2 branch, and PR #17
(`23a52c47`) brought it into `main`.

**What was built**

| Piece | Where | Notes |
|---|---|---|
| Node's zone rules | `be/app/tests/fixtures/gen-jszones.mjs` writes `core/jszones.py` | Node's own Intl (ICU 79.1, tz 2026e): every name Intl accepts by lower case (Intl folds ASCII case) with its canonical spelling, the ICU-only ones, and each of 462 zones' offsets 1970-2101 (38,674 changes, found by 12 h steps bisected to the millisecond). No tzdata package and no system zone files: the system's tz 2026f already differs for America/Havana |
| JavaScript Date in Python | `core/jstime.py` | Local fields, ES `UTC(t)` (ICU's FORMER: zoneinfo fold 0), `setDate`/`setHours`, `Date.UTC` with month carry, TimeClip, for an explicit zone (never Python's own); `DomainError` outside the rules' years; the windows around pairs of changes less than 19 days apart, where V8's date cache makes Node's own answers depend on what it read before |
| The ports | `routines/intervals.py`, `schedules.py`, `due.py`, `_coerce.py` | `routine-intervals.ts`, `routine-schedules.ts` (once, daily, interval, limit reset; cleaning with every error message byte for byte; cron raised `CronNotPorted` until 3d-2), `routine-due.ts` with `activeMs` and the limit-reset helpers; JS `Number()`/`String()` and double-precision floor and divide |
| The Node hooks | `routine-shadow.ts`, `routine-schedules.ts`, `routine-intervals.ts`, `routine-due.ts` | `cleanSchedule`, `nextOccurrence`, `latestIntervalOccurrence` show their input, the zone Intl names and Date's own offset at the call's instant (a canary), and their answer (`schedule`); the three due functions show projected routines and runs (`due`: enabled, times, checks as a length, a run's status and times, `asked.since`; never a prompt), with `schedulerDueOf`'s skip answers recorded so the port asks nothing. Cron was not shown until 3d-2. An input JSON cannot carry (an undefined own key, a non-finite number) is counted skipped |
| The comparison | `be/app/src/clinicle_app/shadow.py`, `sidecar.py` | `compare_schedule` and `compare_due`, on the event loop. Answered `skipped` (counted by Node, not compared): a zone outside Node's rules, or whose rules disagree with Date's own offset (TZ=PST: Intl names Los Angeles while Date runs at UTC), or when the handshake's tz or ICU version is not the generated rules'; a date outside the rules' years or near a pair of close changes; a schedule cleanSchedule would not return as it is; nesting past 1,000 levels; cron (until 3d-2) |
| The handshake | `python-app/sidecar.ts`, `sidecar.py` | Carries `process.versions.tz` and `icu`; the app logs `zone-rules` once with both sides |

**How parity was checked**

| Check | Result |
|---|---|
| Zone rules (`tests/crosslang/test_tz_parity.py`) | The generated file is what this Node writes; every one of the 38,674 changes is where Intl's offset changes; 3,198 names in random ASCII case and invalid ones; 200,000 seeded (zone, instant) local fields; 1,136,040 Date answers under 473 TZ values (fields, walls 90 minutes either side of every change, setDate, setHours): **zero differences**. The reviewer also stepped every zone at 1 h, 28 unusual zones at 5 min, and compared all 449 system zone files: no change missed |
| Schedules and due dates (`tests/crosslang/test_schedule_parity.py`) | 108,000 schedule cases across 52 zones and the daylight-saving changes of 2024-2030 (78,942 local-time, 29,058 inputs valid and not, every error message), plus targeted cases from zones that skipped a calendar day (Apia 2011, Kwajalein 1993, Kiritimati 1994) and nesting to 1,000 levels; 21,750 due cases with the recorded skip calls: **zero differences** |
| Deliberate bugs | 12 of 12 caught by the parity tests (fold 1, a case-sensitive zone lookup, a table an hour off, `//` for the interval floor, three `[]`-is-falsy bugs, Python's own zone, `endsAt: null` as missing, Unicode `\d`, Python's `$`, `str.strip`), and every review fix has a test that fails on the old code (the daily loop's ninth day among them) |
| End to end (`tests/contract/test_schedule_shadow_contract.py`) | The real app beside the server's own shadow client and routine functions, TZ set per batch: 2,958 schedule and 584 due comparisons over 52 zones, **none differ**; under TZ=PST, JST, IST, GMT+5, Factory and "" every local-time comparison is skipped (84 differed before the canary). A daily-schedule bug planted in the app is caught |
| Independent review | 2 medium (Intl's zone is not Date's for some TZ values; the rules depend on Node's ICU build), 6 low (deep nesting, a missing alias, the ninth day untested, the date-cache windows, unbounded loops on uncleaned input, a latent generator limit), nits; all fixed or recorded below |
| Everything else | 794 pytest; 1,096 vitest (2 skipped) across the routine, schedule, due, time-zone, python-app, Knowledge Base, chief-router, data-protection and index suites; ruff, strict pyright, tsc and oxlint clean; CI's 27 source-guard files and `pnpm test:packaged-server` pass; `index.ts` unchanged. Checked on macOS |

**Known differences and gaps**
- **The years 1970-2101 only:** outside them, and within 19 days of the 19 pairs of close changes (El_Aaiun 1976, Brazil 2000, Tucuman 2004, Gaza and Hebron from the 2040s), comparisons are skipped.
- **Zone names Intl accepts that the port refuses:** ES2024 offset ids (`+05:30`, `-08:00`, `-00`) are skipped. They matter for cron's `timeZone` (3d-2).
- **A TZ whose Date and Intl disagree** (three-letter ICU ids, `GMT+5`, `Factory`, an empty TZ) gives no shadow coverage: its comparisons are skipped.
- **A Node built with other ICU or tz data** skips every local-time comparison until the generator is rerun under it.
- **The generator steps 12 h:** a change and its reversal inside one step would be missed (none exists in this data; checked at 1 h and 5 min).
- **Nesting:** past 1,000 levels Python refuses (skipped) where Node goes on to about 2,800.
- **`Date.UTC` for years below -399,999** differs by a day (unused here).
- **Cron** is Slice 3d-2 (below).
- **CI:** still refused for the account's billing; checked on macOS only.

**Rollback:** take `schedule` and `due` out of `OMB_PYTHON_SHADOW` (or leave it unset) and restart.

#### Slice 3d-2 status: merged (PR #15, in main by PR #17)

Branch `migration/slice-3d2-cron` (`3aa116e9`), stacked on 4b1; PR #15 merged into the 4b1 branch, and PR #17
(`23a52c47`) brought it into `main`.

The cron half of 3d ([spec](../../../docs/migration/specs/slice-3d-schedules.md)): croner 10.0.1 ported line for line,
and the server's cron schedule functions **shadowed** within library `schedule`. Nothing is served.

**What was built**

| Piece | Where | Notes |
|---|---|---|
| The croner port | `be/app/src/clinicle_app/routines/croner.py` | Five-part mode with a timezone: the parser with every message five-part mode can reach (star flags set before `?` becomes `*`, nth, `L`, `W`, names with ASCII-only case folding, numeric step prefixes refused), CronDate's search with the non-leap day table and the year-3000 stop, as a loop that counts the calls croner would recurse, fromTZ `k()` literally (the one-hour probe, the later instant for a gap), toTZ on the Node-written zone rules |
| The schedule layer | `routines/cron_schedule.py`, `routines/schedules.py` | cronCalculator (its messages, the 256-unit limit, JS `\s` and `trim()`, the zone pattern and Intl's acceptance table), futureRuns (over-request doubling to count + 1,440, strictly increasing), normalizeCronSchedule, nextCronRuns (count 1 to 1,000); cleanSchedule's and nextOccurrence's cron branches |
| What Node shows | `be/ai/server/routine-shadow.ts`, `routine-schedules.ts`, `routine-requests.ts` (:281, :698, :853), `routine-request-schemas.ts` (:94) | cleanSchedule and nextOccurrence now show cron schedules too; `normalizeCronScheduleShown` and `nextCronRunsShown` show the other two functions where the server calls them (its "Next 3 runs" preview included) and rethrow the same error unchanged. `be/ai/shared/routine-schedule.ts` (renderer-bundled) is unchanged |
| The comparison | `shadow.py` | Cron comparisons run off the event loop in their own slot (`CRON_AT_ONCE`), one more refused at once (503, counted dropped); they differ on "schedule", "error", "next" or "runs". Skips: "date" (an expression croner reads as one date with V8's `Date.parse`, not ported), "depth" (a cron search Node's own answer says ran out of stack, "Maximum call stack size exceeded", checked before any search; every other search the port follows to the year 3000, as croner does), "domain" (an instant outside the zone rules' 1970 to 2101, except the year-3000 window, which the port answers) |

**How parity was checked**

| Check | Result |
|---|---|
| Cron parity (`tests/crosslang/test_cron_parity.py`, corpus `cron_corpus.py`, driver `cron_driver.ts`) | 52 zones (the spec's 19 and 33 more), croner's quirks, the Lord Howe and Troll folds, every change of every zone 2024 to 2030, deep searches, year-3000 cursors, padding with characters only one of JS `trim()` and Python's `strip()` removes, counts 1, 3, 1,000 and invalid ones: **124,704 compared, 0 differ** (nextCronRuns 62,441, normalizeCronSchedule 18,752, nextOccurrence 22,599, cleanSchedule and loadSchedule 20,912), each at the same search depth as Node's croner; 65 of them go past 4,000 calls. 1,811 skipped (date 1,098, domain 660, depth 53), each backed by a second, instrumented Node run |
| Black-box (`tests/contract/test_schedule_shadow_contract.py`) | The real server with `OMB_PYTHON_SHADOW=schedule,due` and TZ set per batch: 4,430 schedule and 584 due comparisons, 0 differed, 0 dropped or failed; of them 1,576 cron (21 skipped), and 89 cron under a TZ Intl does not resolve (none skipped for it); no cron expression in the log |
| Deliberate bugs | The spec's 10, each applied alone: fold=0 for `k()` (1,673 cases differ), no over-request (2,177), `?` replaced first (214), year limit 3001 (380), leap-aware day table (135), strict parseInt (608), numeric step prefixes accepted (2,748), case-sensitive zone lookup (2,364), `#` defaulting to 1 (58), a 30-minute probe (2,556): 10 of 10 caught, re-run on this branch. The reviewer's own: `L` off by one, the earlier instant for a skipped wall time, Python's `\s`: caught; `str.strip()` for `trim()` was missed, and the corpus was widened until it is caught (`str.strip()` planted for the expression: 479 of 126,515 cases differ; for the zone: 1,358) |
| Independent review | No correctness defect over about 350,000 of the reviewer's own differential cases (valid grammar, Unicode digits and letters, odd whitespace, every zone in random case, every zone change 1970 to 2100 that is not one hour). 4 low: searches Node finishes were skipped past a 4,000-call cap; a worst case cost 0.5 s and slowed the app's event loop under the GIL with two at once; the corpus missed `str.strip()`; cron was skipped under a TZ Intl does not resolve, though cron never reads local time. 1 low process note (deliberate-bug results unrecorded) and nits: all fixed with tests (searches are followed to the end and skipped only on Node's own overflow; nearest weekdays worked out once a month; the corpus widened; cron shows no local time; latestIntervalOccurrence of a cron schedule answered "input" off the event loop) |
| Timings | Python, warm: the slowest search Node finishes (31 nearest weekdays in three months, 6,813 calls) 64 ms, where Node takes 92 to 118 ms; the slowest at all (23,357 calls, which Node overflows on and the shadow skips before searching) 0.21 s; the whole corpus of 126,515 cases 10.8 s. The "Next 3 runs" preview 0.04 ms (Node 0.30 ms). Node: the shadow wrappers add about 56 µs to `nextCronRuns(3)` (335 µs) and 68 µs to normalize (158 µs) |
| Everything else | 921 pytest; 770 vitest across the routine, cron, time-zone and python-app files; ruff, strict pyright, tsc and oxlint clean; CI's source guards and `pnpm test:packaged-server` pass; `index.ts` and `be/ai/shared/routine-schedule.ts` unchanged. Checked on macOS |

**Known differences and gaps**
- **Expressions croner reads as one date** (any `:` after the first character: `0 9:30 * * *`, `Jan 1 2030 10:00 GMT`)
  are skipped "date": they go through V8's lenient `Date.parse` and the process TZ, which are not ported.
- **Node's own stack:** croner recurses once per month or day it tries; Node overflows at about 5,700 to 6,900 calls
  (it varies with JIT state) and then answers "Maximum call stack size exceeded", which cleanSchedule hands the user as
  a 400 (a Node bug, recorded in BLOCKERS). Those are skipped "depth". The shadow wrappers add one to three stack
  frames, so a search right at the limit could overflow only with the shadow on (not reproduced).
- **Instants outside 1970 to 2101** are skipped "domain", except cursors from 3000-01-02Z, which the port answers ([]).
- **Not shown:** four call sites outside the spec's wire list (`drivers/agents-call-triggers.ts:79`,
  `server/new-bot-defaults.ts:74`, `shared/grok-import.ts:325`, `shared/package-format.ts:126`).
- **Coverage:** a cron comparison that finds both slots taken is refused busy (counted dropped), with or without load.
  Soak harness at `4656fb59`, every library shadowed, 2026-11-25, on a shared, loaded macOS machine: one request at a
  time for 8 min (load average 5 to 18), `schedule` compared 40 of 76 (30 refused busy, 35 dropped in all, 1 skipped);
  under the soak's mixed load for 10 min (12 workers, load average 4 to 11), 397 of 601 (168 refused busy, 198 dropped
  in all, 6 skipped). None differed. `schedule` also counts 3d-1's local-time comparisons, which are never refused busy,
  so the share of cron comparisons refused is higher.
- **Cost:** cron comparisons run off the event loop, two at once (a cleanSchedule and its loadSchedule arrive together); while a search runs the app's event loop is slower (a 1 ms sleep took 14 ms with one 0.21 s search, 26 ms with two), for no longer than the search, at most about 65 ms for any search the shadow runs.
- **CI:** still refused for the account's billing; checked on macOS only.

**Since batch 1 (PR #84):** Node makes croner's calls in a loop (`shared/routine-schedule.ts`), to the year 3000, and
answers a schedule with no run "This cron expression has no future runs. Choose dates that exist." (BLOCKERS #11), so
Node no longer overflows as said above. Cron parity over the same 126,515 cases: 124,757 compared, 0 wrong, 660
"domain" and 1,098 "date" skipped, none "depth"; the shadow still skips an answer saying Node ran out of stack. A
crafted expression can now take up to 422 ms, synchronously, on a save or preview.

**Rollback:** take `schedule` out of `OMB_PYTHON_SHADOW` (that also stops 3d-1's local-time comparisons).

#### Slice 4b2a status: merged (PR #16, in main by PR #17)

Branch `migration/slice-4b2a-bridge` (`928d4af5`), stacked on 3d-2; PR #16 merged into the 3d-2 branch, and PR #17
(`23a52c47`, whose head is `928d4af5`) brought it into `main`.

The Node half of Slice 4 step b2 ([spec](../../../docs/migration/specs/slice-4b2-ask-bridge.md)): the Ask route split
into a session the TypeScript route, `chat.ask` and a bridge share, and the bridge itself, **not reachable**: no
`knowledge-ask` group exists, so `OMB_PYTHON_ROUTES=knowledge-ask` names no group and forwards nothing. Behaviour is
unchanged in every mode.

**What was built**

| Piece | Where | Notes |
|---|---|---|
| The session | `be/ai/server/routes/bot-knowledge.ts` (in `createBotKnowledge`, one lock) | `beginAnswer` (the refusals before an answer) returns an outcome or a session (question, scoped files, masking, `individual`, generate, rank, the asker's and the time limit's signals, `finish`, `failure`, `close`); `answerOn(session)` runs the local pipeline raced by the deadline; `answer()` is the two, and the route and `chat.ask` both run on it. The route is split into `prelude` (before the body is read), `askRequest`, `askReply` |
| The test-only time limit | `bot-knowledge.ts` `knowledgeAskTimeoutMs` | `OMB_TEST_KNOWLEDGE_ASK_TIMEOUT_MS`, honoured only with `OMB_TEST_SEALED_PATH=1` (set only by test launchers), whole milliseconds clamped to 1 to 120 s: it can only shorten the limit |
| Forwarding hooks | `python-app/forward.ts` | Optional group fields `prelude` (run before the body is read; readiness checked again after it) and `bridge` (the in-flight entry also holds the parsed body, a signal aborted by `done()`, and `respond`, which writes once, privately, then ends the request). No group uses them |
| The host questions | `python-app/host.ts`, `routes/knowledge-ask-bridge.ts` | `/v1/kb-ask-begin` (takes nothing: Node uses the body it read), `-generate {prompt}`, `-rank {queries, passages}`, `-finish {answer}`, bound to a request in the `knowledge-ask` group on Ask's path; begin once, one call at a time, 128 calls at most (the pipeline makes at most 105), nothing after a failure or the finish; the first failure fixes the outcome and answers the request at once, as Ask does; at the time limit Node answers itself (504); the lock is held until every started call settles |
| What the app may send | `knowledge-ask-bridge.ts`, `knowledge-base/answer.ts` (exported checks) | A prompt opens as one of the pipeline's own (the builders' first lines, now shared constants), is no longer than any it builds over these files (329,408 units for the store's limits) and has no longer run of unbroken text than they have; a masked answer's prompts and rank queries must be ones de-identifying leaves unchanged (else Ask's 422), whatever the model; rank only passages Node prepared under this answer's masking; a reply holding a held secret, as is, folded or once parsed, is never handed to the app; finish only an answer whose parts are ones the pipeline could form for this question (`questionParts`, or a plan it keeps), with no held secret, every source a scoped file's passage and quote as Node masks it |

**How it was checked**

| Check | Result |
|---|---|
| TS mode, before and after (route and `chat.ask`) | The reviewer's differential harness, 117 scenarios (every refusal in order, store errors, 200s for each scope and masking, ranked, 502, 503, 422, 403, 504 honoured, ignored and with ranking cut, changes mid-answer, the client closing at each stage, the lock shared with chat, the drain): statuses, bodies, headers, prompts, call options and audit events identical, run on the commit before, the first build and the fixed tree; the one difference is a microtask (the lock is free one microtask before the reply is written), visible only in process |
| The real server, before and after | 37 Ask requests, 20 model-stub calls, 47 `ai-outbound.jsonl` rows and 16 usage rows byte-identical (run-specific values masked): a guest's 403 with invalid JSON and with a 1,000,001-byte body, an owner's 400 and 413, 409 switched off, the hosted 403, 502, 503, 409 while answering, a client leaving mid-call; the Knowledge Base contract tests pass in TS mode |
| Nothing reachable | No group uses `prelude` or `bridge`; a real server with `OMB_PYTHON_ROUTES=knowledge-ask,knowledge-read` logs that `knowledge-ask` names no group and keeps Ask in TS; the host socket needs the per-launch key, a request in flight, the group, and the entry's signal and respond |
| Deliberate bugs | The builder's 8 of 8 (the lock released early, begin twice, another group, an unprepared passage, the prelude after the body in forward and in the route, the time-limit gate, `index.ts` reading the variable); the reviewer's 21: 19 caught, 2 equivalent (a begin taking the app's body is unreachable, as begin refuses any field first; the time-limit handler on the asker's signal never runs, as the request's end closes the answer before that signal fires); the fixer's 19 of 19 for the fixes |
| Independent review | TS mode identical and nothing reachable. 2 medium (a masked answer's prompt with identifiers sent to a clinic's local model, which the guard checks only for hosted ones; the masking of the rank and quote checks untested), 1 low-medium (finish showed any part question and any number of parts), 3 low (a reply holding a held secret handed to the app; any prompt text sent; begin's held-library path and a decided failure waited on the app): all fixed with tests |
| Everything else | 921 pytest (the Knowledge Base contract tests in TS mode among them); 1,876 vitest (7 skipped) across python-app, the Knowledge Base, the routes, the chief router, the Data Room, `index.test.ts` and the chat and access tests that reach Ask; tsc and oxlint clean; CI's source guards and `pnpm test:packaged-server` pass; `index.ts` unchanged in length (three wiring lines edited in place). Checked on macOS |

**Known differences and gaps (for 4b2b)**
- **The bridge fails closed where TS mode carries on:** a masked answer whose next prompt de-identifying would change
  is refused (422) where TS would send it to a clinic's local model; a held secret in a reply or a part is 503 where TS
  masks it and goes on.
- **One audit row:** in TS mode a ranking cut by an abort, or a model reply after the deadline, lets the pipeline write
  one more `knowledge-base/text` row for a prompt it never sends; the bridge does not (kept as a known difference:
  DECISIONS 29).
- **Python's host-question timeout** must be raised above Node's 120 s (to the spec's 150 s) in 4b2b: begin waits for
  Node's own answer of a library holding a held secret.
- **CI:** still refused for the account's billing; checked on macOS only.

**Rollback:** nothing to switch: no group exists. Reverting the commit restores the route as it was.

#### Slice 4b2b status: merged (PR #52, `9af4dcc4`)

Branch `migration/slice-4b2b-ask`: the builder's `migration/slice-4b2b-knowledge-ask` (head `fd8f066d`), four tests
the verification asked for, and `main` with the prepared-cache fix (`fix/prepared-cache-held`, `b18eef4e`) merged in.

The Python half of Slice 4 step b2 ([spec](../../../docs/migration/specs/slice-4b2-ask-bridge.md)): the group
`knowledge-ask` forwards Ask (`POST /api/bots/<id>/knowledge/ask`) to the app, which runs the answer's pipeline on the
Node session 4b2a built: begin, one model call or ranking at a time, then finish. **Node keeps every step that decides,
sends, records or answers**: it writes the asker's answer itself and never sends the app's reply on. Off unless
`OMB_PYTHON_ROUTES` names `knowledge-ask`.

**What was built**

| Piece | Where | Notes |
|---|---|---|
| The group | `be/ai/server/python-app/groups.ts`, `index.ts` | `knowledge-ask`: Ask's path only, the 4b2a prelude before the body is read, bridged (Node answers through `respond`), private; the app must ask begin within 10 s (504 after) |
| The port's side | `be/app/src/clinicle_app/knowledgebase/ask.py`, `ranking.py`, the host client | The pipeline over the session Node gives at begin, each model call and ranking asked back; at most 16 answers at once (more are answered by Node, as TS mode answers them); its prepared cache, once it serves Ask, keeps at most 96 files and 8 Mi units, drops a file gone from every library and everything once the server's held epoch changes, and keeps no preparation begun before such a drop |
| Node answers it itself | `routes/knowledge-ask-bridge.ts`, `python-app/forward.ts` | When the app is distrusted or busy, the question, a query written from its parts or a file holds a held secret, or checking them for one takes longer than `HELD_CHECK_MS` (the next begin goes on from the verdicts kept); the app's connection failing then does not end the request (`answersItself`) |
| The prompt sent | `knowledge-ask-bridge.ts`, `knowledge-base/answer.ts` | The app's prompt is read into the pipeline's structured arguments and written again by TS mode's own builders; sent only when it is byte for byte what they write and every value comes from this Ask (the question and its parts as masked, the plans and translations the model gave, the prepared passages and pieces of them, the files' language) |
| Held secrets | `knowledge-ask-bridge.ts`, `answer.ts`, `shared/redact.ts` | A held value in a prompt (as written, folded, in the strings its JSON holds) or a model reply makes Node distrust the app for the life of the process, unless one of the Ask's own texts (question, parts, prepared passages, translations) shows it whole, or it is let go at once (a value held since it began: that Ask fails, `held-since`). A rank query that is not the pipeline's distrusts it whether it holds one or not. No query Node accepts holds one when written (`part (context)` and `translation (prior)` too: answered by Node at begin, or the plan or translation reply stops the Ask, `held-since`), so a pipeline query holding one at the ranking was held since (`held-since`); the checks fold nothing while nothing is held and keep each file's verdict while it and the held secrets' generation stay the same |
| Node's lower-casing and normalisation in the port | `core/jscasetable.py`, `core/jsnormaltable.py`, `tests/fixtures/gen-jsnormal.mjs` | Python's Unicode 15.1 tables fold 75 code points and decompose 20 unlike Node's; the port uses Node-generated tables (the case table byte-identical to Slice 5a's) |
| The prepared-cache fix, reconciled | `answer.ts`, `shared/redact.ts`, `vault-store.ts`, `secret-vault.ts` | One mechanism, `main`'s held-secrets generation (`heldSecretsGeneration`), for every cache and verdict and for the epoch the app is sent; it now also moves when a value is let go (a one-time code's time up, a login removed, a Secret Vault value expired), so the epoch still changes whenever what is held does. The builder's digest key (`heldSecretsKey`) is gone |

**How it was checked**

| Check | Result |
|---|---|
| Contract | Ask through the real app and server against TS mode at the build (`d0fe0631`): 63 steps identical, 18 concurrent answers alike. On this branch the Ask and bridge contract tests (refusals, failures, held secrets, the app distrusted, Node answering itself) pass |
| Parity | The Ask corpus and the ask functions' parity tests pass, Unicode 16 letters in names, editions and texts among them (they fail on the old port) |
| Deliberate bugs | The verification planted 22 in the bridge, `answer.ts`, `forward.ts` and `index.ts`: the suites caught 12. It asked for tests for four of the ten survivors, added on this branch and each failing on its bug: any earlier reply taken to explain a later held text, a check cut short while it reads prepared passages counted clean, `index.ts` not giving forward.ts `answersItself` (through `createPythonApp`), a "not held" verdict kept across a new held value. The other six still survive the suites (no test was asked for them) |
| Independent review and verification | The review (on `d0fe0631`): a folded-guess oracle through a model's echo, a partial generate binding (the app's own text before a model), an honest app distrusted for a value held mid-answer, Node's prepared cache keeping a value held since (a leak in `main` too, fixed by its own PR), the app's connection failure ending Node's own answer: all fixed. The verification (on `fd8f066d`): ready, two low findings left open (BLOCKERS) |
| Second security review (on `4d12ad30`) | One medium: a guess joined to one of the answer's own texts passed as explained, so a hostile app was never distrusted; fixed (an own text explains only the held values it shows whole). Two low: the quote's folded check and the JSON-escaped removal had no test that failed without them; both tested. One low: a comment on how removed texts could join; the code it described is gone. 13 deliberate bugs in the fix fail the suite; one more is equivalent (a speed-up) |
| Cost | The review's measurements (on `d0fe0631`): begin with nothing held about 0.8 ms warm; the first begin after 200 values are held about 50 ms, then about 0.8 ms; p95 over the contract run is Python 34.8 ms against TS mode's 9.9 ms (Q12) |
| Everything else | Not recorded here: this line was left unfilled |

**Since batch 2 (PR #85), additions to the bridge of the spec:** the app asks which passages already have a vector,
by their hashes (`/v1/kb-ask-cached`; an unknown hash is answered 503); a ranking whose passage texts are too large to
send back names them by hash (the `ids` form of rank and rank-permit; the server takes no more hashes than the answer
has passages); and a lookup naming a passage that holds a value held since the answer began is answered 503 and looks
nothing up.

**Known differences and gaps**
- **Slower than TS mode:** p95 about 3.5x TS mode's in the contract run (Q12, DECISIONS 31).
- **The bridge fails closed where TS carries on** (from 4b2a): a masked answer's prompt de-identifying would change is
  refused (422); a held secret in a reply or part is 503.
- **Timing:** how long a begin takes shows whether anything is held (not what).
- **A stop for a held value** reads every prepared passage in every fold once, on Node's event loop: about 0.7 s for
  5,000 passages of 1,000 units (about 0.15 s for 1,000), only for an answer already being stopped.
- **Open (low), from the verification:** a held one-time code can be probed through substring pieces of a prepared
  passage cut at digit boundaries; the pieces the bridge accepts are looser than the ones the pipeline makes.
- **CI:** still refused for the account's billing; checked on macOS only.

**Rollback:** take `knowledge-ask` out of `OMB_PYTHON_ROUTES`; Ask is then answered by TS mode as before.

#### Slice 4a status: merged (PR #13, in main by PR #17)

Branch `migration/slice-4a-knowledge-read` (`979218b6`), stacked on 3d-1; PR #13 merged into the 3d-1 branch, and PR #17
(`23a52c47`) brought it into `main`.

The first of Slice 4's steps ([spec](../../../docs/migration/specs/slice-4-knowledge-base.md)): the Knowledge Base's
read routes **served** by the Python app behind the flag, with Node still the only writer.

**What was built**

| Piece | Where | Notes |
|---|---|---|
| The route group | `python-app/groups.ts` | `knowledge-read`: GET only, on `/api/knowledge-bases`, `/api/bots/<id>/knowledge` and `/api/bots/<id>/knowledge/<64-hex>`, no body, 30 s, falls back to the TypeScript handler while the app is down. HEAD, `/original`, `/ask` and every write stay in Node. `runsToEnd`: a reader who leaves does not cut the request, so the app still asks Node to prepare vectors as TS mode does; `noStore`: Node's own 502/503/504 here carry `cache-control: private, no-store` |
| The host questions | `python-app/host.ts`, `routes/bot-knowledge.ts` | `/v1/kb-facts`, `/v1/kb-bots`, `/v1/kb-store`, `/v1/kb-readiness`, `/v1/kb-prepare-vectors`, answered by a `host` object the TS route itself now runs (rights, the overview's filter, the store read that quarantines, readiness from one data-protection decision with the Ollama and Milvus checks staying in Node, `prepareVectors`). Each is bound to the forwarded request: its group must be `knowledge-read` and its agent the path's (or, for the overview, one the overview lists for that reader); `kb-facts` applies the gate's visibility |
| The Python routes | `be/app/src/clinicle_app/knowledgebase/routes.py`, `store.py`, `core/host.py` | Byte for byte as `bot-knowledge.ts` answers (status, body and key order, `no-store` on every match, the 404 before the method, the 409/503 store errors). Python reads `<bot>.json` itself with zod's rules (unknown keys stripped, the 32-document cap, the pages/revision refine) off its event loop, and hands every file it cannot read to Node's own list, which sets damaged files aside: Python never writes, renames or deletes anything |
| A forwarding fix (predates 4a) | `python-app/forward.ts` | A JSON reply over 32 MiB left the Node request pending forever (and so every workspace backup refused); Node now answers 502 and settles on `close` when no `end` came |

**State:** Node remains the only writer of `knowledge-base/*`; Python reads. Rollback: take `knowledge-read` out of
`OMB_PYTHON_ROUTES`.

**How parity was checked**

| Check | Result |
|---|---|
| The store reader (`tests/crosslang/test_kb_store_parity.py`, corpus `kb_store_corpus.py`) | 2,128 generated agent folders of 77 kinds (BOMs, invalid UTF-8, version 2, unknown keys, the refine, 33 documents, damaged copies, lone surrogates, deep nesting): Python read 1,249 itself, refused 60 as newer and handed 819 to Node, each exactly as Node's own `createKnowledgeStore` reads it; damaged copies counted and timed alike. 5 routes x 2,128 folders, status, cache-control and body bytes **identical** through the real host socket; the vectors asked for identical |
| Black-box (`tests/contract/test_knowledge_contract.py`) | The real server in TS and Python mode with stub Ollama (with and without the model, failing, closed) and an in-memory Milvus: 67 steps identical (owner, paired guest, missing, deleted and hidden agents, a refused hosted engine, switched off and on, Milvus down, damaged files, version 2, a folder for a file, editions, a PDF, the paths TS keeps); a Team Cloud owner and member with agents shared at chat, edit, view and none (rights from access settings, the 404, narrowing, access changed mid-run); a reader who leaves mid-view (the same embed batches as TS mode); the app killed mid-view (502 with no-store, then TS answers, then the new app); the host socket gone (500, private, never a fallback); the app's `served` count equals the forwarded GETs |
| Deliberate bugs | 6 of 6 caught (unknown keys kept, a 33-document cap, the refine dropped, cache-control missing on a 404, prepareVectors not asked, canSwitch computed in Python) |
| Independent review | No way found to reach anything TS mode refuses. 1 medium (the 32 MiB hang), 1 low-medium (host questions not bound to the request's group and agent), 4 low (vectors skipped when a reader leaves, no-store on Node's own errors, 500 bodies, coverage), 1 note (synchronous reads): all fixed |
| Timings | Contract p95 2.7 ms TS, 5.6 ms Python (6.2 vs 11.7 ms over the first run's steps); on a store of 32 documents of 128 KiB the view is 13.6 ms TS and 8.2 ms Python |
| The plan's budgets (`bench_budgets.py` from `wip/perf-budgets`, run at `4656fb59` on 2026-11-25 on a shared, loaded macOS machine; load average 4.7 to 9.2) | p95, TS vs Python at concurrency 1 and 8. **A realistic store** (3 agents of 8 documents of 24 KiB) **fails TS + 10%** but for the overview at 8: overview 3.59 vs 4.20 ms (x1.17) and 31.19 vs 27.67 ms (x0.89); an agent's view 3.27 vs 7.59 ms (x2.32) and 13.36 vs 56.56 ms (x4.23); a document 0.93 vs 3.38 ms (x3.64) and 5.77 vs 21.14 ms (x3.67). **The largest store** (4 agents of 32 documents of 128 KiB) passes but for a document at 1: overview x0.50 and x0.33, view x0.94 and x0.75, document 9.15 vs 13.57 ms (x1.48) and x0.96. **Memory passes TS + 25% at steady state**: RSS x1.09 and x0.98, footprint x1.06 and x0.95; during the run on the realistic store RSS was x1.27 at the median (footprint x1.06) |
| Everything else | 823 pytest; 674 vitest (2 skipped) across python-app, the Knowledge Base routes and store and `index.test.ts`; ruff, strict pyright, tsc and oxlint clean; CI's 27 source-guard files and `pnpm test:packaged-server` pass; `index.ts` unchanged (one wiring line edited in place). Checked on macOS |

**Known differences and gaps**
- **The host socket down** fails closed (500), where TS mode answers.
- **One read, not two:** Python reads each file once, where Node reads it twice (files, then the switch); a write landing
  between Node's two reads would show differently.
- **Unicode versions:** edition names are lower-cased with Python's 15.1 tables, as in 3c-2.
- **`no-model` readiness and the Data Room view** are not reachable black-box (every local engine has a text call; no
  Drive); covered by the parity driver and Node's unit tests.
- **An overview agent id that fails Node's pattern** answers Node's own message, as TS does.
- **CI:** still refused for the account's billing; checked on macOS only.

**Rollback:** take `knowledge-read` out of `OMB_PYTHON_ROUTES` (or leave it unset) and restart.

#### Slice 4b1 status: merged (PR #14, in main by PR #17)

Branch `migration/slice-4b1-answer-shadow` (`017c64ef`), stacked on 4a; PR #14 merged into the 4a branch, and PR #17
(`23a52c47`) brought it into `main`.

The second of Slice 4's steps ([spec](../../../docs/migration/specs/slice-4-knowledge-base.md), step b1): the whole
Knowledge Base answer **shadowed** as library `answer`, beside 3c-2's retrieval trace (`rank`). Nothing is served.

**What was built**

| Piece | Where | Notes |
|---|---|---|
| What Node shows | `be/ai/server/knowledge-base/answer.ts` | While `answer` is shadowed, `answerFromKnowledge` records every model, `cached` and `rank` call in order with what it returned (`watched`: a synchronous throw stays synchronous, the same error object rejects, a failed call shows nothing), and shows the question, documents, masking, `individual`, `ranking`, the calls (passage lists as SHA-256 digests) and the answer, or that a reply never parsed. One trace serves both shadows |
| The gate | `answer.ts` `heldInRanking` (shared by both shadows, and by briefs and Data Room search) | An answer is skipped (counted) when the port could hold a held secret Node never shows: in a passage once labelled or whitespace-collapsed, in the question or any reply or parsed string, in a name or its edition family, in a located or trimmed quote, in any of `terms()`' folds (ASCII digits, lower case, Arabic fold, marks stripped, stems), or wherever Node's own masking put the mask (a prepared passage, the masked question, a part, a context or a query). Also skipped: a ranking that is not JSON-safe, and a reply that is not a string |
| The port | `be/app/src/clinicle_app/knowledgebase/answer.py`, `months.py`, `language.py`, `core/zodlike.py` additions | answer.ts's whole model path: zod 4.6's schemas (code-point lengths, trim, safe integers, `.strict()`), parseModelJson and askForJson with its retry, locateQuote (UTF-16) and looselyLocated (the eight-unit floor), COORDINATION, planQuestions, translatedQueries (the float step), numberDisagreements (0.75, years, pinned numbers), quotedSentence, findConflict and confirmConflict, supportedAlone, answerOne, the single-source retry, withStatus; months.ts; dominantScript and textLanguage. jsunicode gains Cc, Cf, Co and the seven scripts (Node-generated; P and S, which the Slice 4 spec listed, are not used by the answer and come with 4d, whose embedding floor needs them) |
| The comparison | `shadow.py` `compare_answer` | Replays the recorded calls through the port and asks no model: differs on "calls" (more, fewer or other calls), "prompts" (any prompt not byte for byte), "rank" (what it would ask `cached` or `rank`), "answer", or "raised". One at a time (`ANSWERING_AT_ONCE`), beside rank's own slot; a document both need is prepared once (`ranking.py` `_in_flight`) |

**How parity was checked**

| Check | Result |
|---|---|
| Whole answers (`tests/crosslang/test_kb_ask_parity.py`, corpus `kb_ask_corpus.py`) | 9,400 cases (conflicts, months and years, CSV and tables, ties, samples, editions, hosted and local, one part at a time, ranking with and without `cached`, replies that never parse, retries, replies nested past the recursion limit) through Node's own `answerFromKnowledge` with a scripted model: every answer shown is replayed alike (at least 5,000 asserted); each case also identical with the shadow off; the `rank` traces shown beside them still match |
| Functions (`test_kb_ask_functions_parity.py`) | locateQuote, looselyLocated, parseModelJson and every schema (with extra keys nested 2,000 and 20,000 deep), COORDINATION, numberDisagreements, quotedSentence, translatedQueries' prompt, dominantScript, textLanguage, the months: Node's answer for every seeded input |
| Black-box (`tests/contract/test_answer_shadow_contract.py`) | The real server with `OMB_PYTHON_SHADOW=rank,answer` and the real app: 211 answers, 204 compared by both libraries, 0 differed; the 7 that hold a held value (as typed, case-folded, in Arabic-Indic digits, in a passage, in a translation reply, hidden by Node's masking, hosted and local) skipped by both, never sent; answers identical with the shadow off; nothing logged holds a question or a held value |
| Deliberate bugs | 12 of 12 from the spec, each applied alone to the port and caught by the parity suites: locateQuote by code points, Python's `\s`, looselyLocated `<=8`, a missing SAME_PUNCTUATION entry, "may" missing from AMBIGUOUS, 0.7 for 0.75, the year rule dropped, askForJson without its retry, zod lengths in UTF-16, textLanguage `>=`, an integer step, no single-source retry |
| Independent review | 1 medium (with both shadows on, a cold library was prepared twice at once and each comparison took twice as long), 3 low (held secrets rebuilt by folding; held secrets only Node's masking hid; a RecursionError on replies nested about 1,000 to 3,000 deep, a false difference), 1 nit (the trimmed locate target): all fixed with tests. The reviewer's own fuzz (about 9,200 answers, 30k to 80k function cases a seed over 6 seeds) found no other difference; all 24 character classes match Node's in `u` and `iu` over every code point |
| Timings | Cold, 30 documents of 90 passages (7.3 M units): `compare_answer` 13.1 s alone; `rank` and `answer` together 13.3 s each (26.3 s each before the fix); warm 0.05 s. Node per answer with the shadow: off 10 ms, `rank` 63 ms, `answer` 88 ms, both 138 ms; the held-secret checks with 240 held forms add about 135 ms warm on that library |
| Everything else | 887 pytest; 780 vitest (2 skipped) across python-app, the Knowledge Base, the chief router, the Data Room, the routine shadow, the KB routes and `index.test.ts`; ruff, strict pyright, tsc and oxlint clean; CI's source guards and `pnpm test:packaged-server` pass; `index.ts` unchanged. Checked on macOS |

**Known differences and gaps**
- **Unicode versions:** lower-casing and NFD/NFC use Python's 15.1 tables, Node's 18 (as in 3c-2); the regex classes are
  Node's own.
- **Held secrets:** the scrubbers mask exact substrings, so a fold is caught only when it rebuilds the value as held; a
  value held with capitals or other digits is not looked for in folded form (Python never builds that value either). A
  file holding the mask itself ("••••••") is never shown. A document prepared while a value was held stays skipped
  after the value is removed, until the document changes.
- **`cached`:** the Ask route never asks it (spec problem 6), so only tests reach that path.
- **Coverage:** `answer` compares one at a time and refuses one that arrives meanwhile as busy (counted dropped). Soak
  harness at `4656fb59`, every library shadowed, 2026-11-25, on a shared, loaded macOS machine: one request at a time
  for 8 min (load average 5 to 18), 23 of 23 compared; under the soak's mixed load for 10 min (12 workers, load average
  4 to 11), 1,585 of 1,622 (37 refused busy, 2%). None differed.
- **Cost:** the shadow's checks run on Node's event loop (above); Python's cold preparation of a library near the 8 MB
  cap can approach the 30 s comparison timeout on a slower host (counted failed, never a wrong answer).
- **CI:** still refused for the account's billing; checked on macOS only.

**Rollback:** take `answer` out of `OMB_PYTHON_SHADOW`.

### Slice 4: Knowledge Base subsystem

- **Scope:** `/api/bots/:id/knowledge*` and `/api/knowledge-bases`.
- **Ownership moves:** `knowledge-base/*.json`, the PDF stores, and the Milvus `knowledge_*` collections all move to Python.
- **Engine calls:** `generateText` goes through `node_bridge`, so the Node registry and the data-protection guard still enforce outbound policy. Python adds `guardKnowledgeText` as a second check.
- **Acceptance:**
  - Answers are identical on a fixed corpus with the scripted engine.
  - Live evals show no regression.
  - The data-protection audit lines are unchanged.
- **Rollback:** the flag. Python must write the same on-disk format (verified by state oracles), so TS can take ownership back.

#### Slice 4c1 status: merged (PR #27, `73cfa94f`)

Branch `migration/slice-4c1-writer`, on Slice 7a (PR #26) and `main`.

The first of step (c)'s two parts ([spec](../../../docs/migration/specs/slice-4c-knowledge-write.md), DECISIONS 30 and
33): the groundwork for Python to write the Knowledge Base, with **no behaviour change**. `knowledge-write` is not a
route group yet (4c2 adds it), so the writer is always Node ("here"), whatever the flags.

**What was built**

| Piece | Where | Notes |
|---|---|---|
| Node's store, "app" mode | `be/ai/server/knowledge-base/store.ts` | Never sets a file aside and refuses writes; used only when the app is the writer |
| One writer value and the write prelude | `index.ts` (line count unchanged), `routes/bot-knowledge.ts`, `routes/move-freeze.ts` | `knowledgeWriter` computed once at launch; a move freeze knows who writes |
| Host write questions | `python-app/host.ts` | Rights asked for the request's own agent; the PDF op never asks Data Room rights |
| The writer RPC | `python-app/knowledge-writer.ts` | A PDF's bytes raw with its metadata in a small JSON header (DECISIONS 33), signed with Node's internal principal; the app's reply capped at 32 MiB, and anything but a 200 result is a 502 |
| Python's writer | `be/app/src/clinicle_app/knowledgebase/writer.py`, `write_routes.py` | Node's store, write for write: an flock lease on the lock file itself (its device and inode, not its path), per-agent locks shielded from cancellation, a lock token that raises instead of deadlocking, digest- and inode-confirmed set-aside, libuv's macOS fsync order. Only Node's internal principal reaches `/internal/kb-write/*`; the body is refused by its Content-Length (411/413) before any byte is read, held only as it arrives, and the PDF copied out before the write. Refused unless the app was launched as the writer |

**How parity was checked**

| Check | Result |
|---|---|
| Against Node's store (`tests/crosslang/test_kb_write_parity.py`, corpus `kb_write_corpus.py`) | 3,128 sequences (13,250 steps), plus replace-with-itself and UTF-16 order sets: every file, index and set-aside identical; an independent reviewer's 1,200 sequences (22,915 steps: shared revisions, replace chains, the 32-file edge, CSV and tables, U+2028/9, 4-byte characters at 128 KiB, damage between steps) 0 differences |
| The RPC (`test_kb_write_rpc.py`) | Python's header and PDF caps equal Node's; the header cap (703,813,085 bytes) is derived from what `pagePassages` can make of 512 KiB and checked against it |
| No behaviour change | Every changed line of `index.ts`, `store.ts`, `bot-knowledge.ts`, `move-freeze.ts`, `sidecar.ts`, `forward.ts`, `host.ts` and `groups.ts` read; the Knowledge Base contract test with `OMB_PYTHON_ROUTES=knowledge-read,knowledge-write` passes, Node logging that it names no group and the app `writer:false` |
| Trust boundary | Forwarded principals, an `s1.` token signed for another path or method, replays, expired or future tokens, encodings and traversal (`%2F`, `/api/../internal`, `%00`): all refused |
| Framing | Header lengths past the body, a truncated body, nested JSON, chunked or two Content-Lengths, `replaces: null`, duplicate keys (last wins, as `JSON.parse`): refused before any write, or read as Node reads them |
| Deliberate bugs | 27 of 27 from the build, then every mutant two reviews left (the lease, the lock table, set-aside checks, the late 504, a non-200 body), each caught by a test |
| Independent reviews | Two, after the 4c design review. The first: reads could not set a damaged file aside before the first write, the endpoints took any loopback service principal, the RPC body had no real cap, the client buffered the reply without limit, test gaps. The second: the PDF view kept the header alive, the body was allocated before it arrived, the lease followed the lock file's path, a write cut off by its server's end left its PDF original. All fixed |
| Memory | A 237 MiB header: the app's peak 1,759 -> 1,441 MiB; a Content-Length at the cap with no body: 74 -> 74 MiB (was 775) |
| Everything else | 1,442 pytest; full vitest 2,584 files and 36,801 tests passed (115 skipped); ruff, strict pyright, tsc and oxlint clean; CI's source guards (105 tests) and `pnpm test:packaged-server` pass; `index.ts` keeps its line count. Checked on macOS |

**Known gaps (for 4c2, before `knowledge-write` is a group)**
- **One legal PDF makes a large RPC.** `pagePassages` repeats a table's header in every passage, so 512 KiB of page text
  can become about 237 MiB of passages; the app then peaks at 1.4 GB for one write and more for several. 4c2 must hold
  the PDF upload slot until the RPC settles (today nothing bounds how many run at once); a cap on Node's passages is a
  product decision.
- **Node's PDF chunking is near-cubic on a crafted page** (the e-mail pattern in de-identification); fixed in its own PR.
- `forward.ts` puts no `method` on inflight entries, so every forwarded write question is refused (fails closed); in app
  mode the read group's `/v1/kb-store` should answer a damaged file as `{damaged: true}`.
- A write whose index save runs past the 1 s exit grace when its server goes away leaves its PDF original; the agent's
  next save prunes it.
- CI does not run on this account; checked on macOS.

**Rollback:** nothing changes until 4c2; revert the commits.

#### Slice 4c2 status: merged (PR #46, `00103a75`)

Branch `migration/slice-4c2-writes`, built on `main` at `73cfa94f` (Slice 4c1 merged) and since brought up to date with
`main` at `09de1ab0`. Reviewed, its findings fixed and verified; merged in PR #46.

The second of step (c)'s two parts ([spec](../../../docs/migration/specs/slice-4c-knowledge-write.md), DECISIONS 30, 33
and 43 to 47): **the `knowledge-write` group**. With `OMB_PYTHON_APP=1` and `OMB_PYTHON_ROUTES` naming both
`knowledge-write` and `knowledge-read`, the Python app is the Knowledge Base's only writer for the life of the process.
`knowledge-write` alone is refused at start (logged, nothing forwarded); with either flag off nothing changes.

**What was built**

| Piece | Where | Notes |
|---|---|---|
| The group and the pairing rule | `python-app/groups.ts` | Two entries under one name: PUT `.../enabled`, POST `.../knowledge` and PATCH `.../<id>` with their JSON body; DELETE `.../<id>` and `.../damaged` with none (a body sent with one is never read). `fallback: false`, `runsToEnd`, `noStore`, the write prelude, 30 s. `activeGroups` drops `knowledge-write` without `knowledge-read` and says so once at start |
| The forward | `python-app/forward.ts` | In-flight entries carry the method (without it every write question was refused); a write the app said it commits gets one timeout more and a whole one from each later commit, and the socket's idle timeout does not end it; a request that timed out leaves flight before its connection is dropped |
| The commit handshake | `python-app/host.ts`, `knowledgebase/write_routes.py` | Before each rename or removal the app asks `/v1/kb-commit` for its request; Node answers only while it still holds the request in flight (forwarded reads and writes, the PDF's RPC) and marks it committing. A write Node already answered 504 never lands |
| Quiesce | `python-app/knowledge-writer.ts`, `write_routes.py`, `routes/move-freeze.ts`, `index.ts` (line count unchanged) | `{hold: true}` finishes every write begun or queued and gives no agent's lock again (writes 503, reads read without setting anything aside) until `{hold: false}`. Node counts who holds it (backup, move; a frozen copy always holds), says `{hold: false}` only once nobody does, holds a restarted app again, and logs and retries a release the app did not confirm. The backup's flush holds and its resume lets go; a move's freeze and forget hold, lifting the freeze lets go; a hold the app does not confirm refuses the backup (409) or the freeze |
| The PDF route | `routes/bot-knowledge.ts` | In app mode the PDF read here goes to the writer RPC, which checks the right and the switch again under the agent's lock; the upload's slot is held until the RPC settles; the same-name id is the app's; passages too long for JSON answer 503 as the store does when it cannot save such an index |
| Agent deletion | `index.ts`, `knowledge-writer.ts` | `deleteKnowledgeFiles`: synchronous as before in TypeScript mode; in app mode the RPC, awaited, and Node's own removal once the app is gone |
| The write routes | `knowledgebase/write_api.py` | bot-knowledge.ts's five write routes: the schema's 400 first, then under the lock the right again (403; 404 for a DELETE of an agent gone meanwhile), the store read (a damaged file set aside once Node confirms its bytes), the write, the vectors where TypeScript prepares them, the view's reads; readiness after the lock. A host failure after the write landed does not fail it |
| Reads in writer mode | `knowledgebase/routes.py`, `write_api.py`; `bot-knowledge.ts` (`host.store`, `host.inspect`) | The read routes read each agent under its lock and set damaged files aside (Node confirms by digest through the read group's `/v1/kb-store`); held still or without the lease they read as Node's app-mode read reads (`{damaged: true}`: empty, on, no copies) |
| Backups with the app on | `workspace-backup.ts` | `python-app/` (sockets, child record, writer's lease) is left out as `box/` is: before this, any backup failed while the app ran |
| Sealed-test pause points | `writer.py` `pause_points`, `sidecar.ts`, `sidecar.py` | `OMB_TEST_KB_WRITE_PAUSE=1` reaches the app only in a sealed run (`OMB_TEST_SEALED_PATH=1`); a write waits at a point the test armed |

**How it was checked**

| Check | Result |
|---|---|
| Contract, every write route (`tests/contract/test_knowledge_write_contract.py`, `kb_write_harness.py`) | 128 steps, TypeScript vs the app as the writer: status, headers and body byte for byte; after each step the folder (bytes, modes, set-aside copies by order, no temp file) identical; the audit and usage rows identical; the stub Ollama sent the same embeddings. Adds, replaces (missing, itself, freeing a slot at 32), same-name by case, NFKC, a soft hyphen and the Kelvin sign, same content, unsearchable, the 32-file edge, every schema edge, 413 and invalid JSON, guests refused before their body, edits, PDFs through the RPC, deletes with an invalid body, the switch, damaged files (BOM, bad UTF-8, 33 documents, nesting past Python's reader, a copy that is a folder), newer and folder-for-file stores, agent deletion with files. 200 seeded sequences of up to 25 writes (2,370 writes, 2,679 steps), an agent apiece deleted at the end, compared after each step |
| Nothing moves unless the app is the writer | The same steps with no app, with `knowledge-read` alone and with `knowledge-write` alone: identical to TypeScript |
| Rollback | Phases app, TypeScript, app, TypeScript over one folder: every view and the folder equal an all-TypeScript run's after each switch; a file left damaged is set aside by TypeScript at its first read |
| Concurrency (`test_knowledge_write_faults.py`) | 32 uploads at once: 32 files; 33: exactly one 422 full; 8 under one name: one added, seven told the winner's id; 8 agents at once; edits, a delete, the switch and uploads mixed with no write lost; two PDFs, text uploads and a PDF's delete at once: the originals are exactly the files' revisions; TypeScript replaying the app's order writes the same bytes |
| Faults | The app killed between commit and rename (502, private; the old index), between a PDF's original and its index (502; the orphan pruned at the next save) and during an agent's deletion (Node removes the rest); while no app is ready writes 503, reads Node's, a PDF 503, a deletion Node's own; a write held past 30 s before its commit is 504 and never lands, after its commit it answers 200; the server killed during a write (nothing committed, the app gone within its grace, a new server writes on); the writer's lease lost (nothing committed, the next write takes the new lease) |
| Backup and move | A backup started while a 504'd write still holds its lock waits for it and backs up without it; a freeze waits for a committed write, writes are then refused (409 moved), lifting it lets them in |
| Deliberate bugs | 28 planted alone in the new code, each caught by a test: the forward (no method, no extra timeout, the idle timeout ending a committing write), the groups (a TypeScript fallback, a DELETE body read, the writes without the reads), the host (any group committing, a read that hides a damaged file), the PDF route (the slot let go early, the same-name id read after the lock, passages too long for JSON), the client (a quiesce not confirmed, no extra timeout), a move and a backup not holding the app, the pause switch outside a sealed run, the write routes (no second rights check, 403 for a DELETE of a gone agent, vectors while off, `editedId` first, no commit asked, the hold not waiting or not refusing, no set-aside before an upload body, a host failure after landing failing the write) and reads not under the lock. Two survived the first run: a duplicated hold check (removed) and a read the contract never made (a view of a damaged file added) |
| Memory | Before the passage limit: the largest legal PDF (30 MiB, 946 passages, 237 MiB of them) through the RPC took the app to a peak of 1,566 MiB with one in flight, 2,617 MiB with two (the slot cap), 2,650 MiB with four (not reachable through the route). With the limit, see the known differences |
| Timings | A write (44 of the contract, macOS, F_FULLFSYNC in both), two runs: TypeScript p50 27.6-29.5 ms, p95 41.4-55.6 ms; the app as the writer p50 34.4-35.6 ms, p95 58.1-144.3 ms. 32 uploads at once to one agent: 0.85 s with the app, 0.65 s TypeScript |
| Everything else | Python: ruff, ruff format and strict pyright clean; `pytest tests/unit tests/crosslang -k "kb or knowledge or writer"` 486 passed, 5 skipped (the live Ollama tests); the Knowledge Base contract tests (reads, writes, faults) 18 passed. Node: tsc and oxlint clean; the vitest gate (python-app, knowledge-base, bot-knowledge, move-freeze, the environment list, index) 847 passed, 2 skipped, one failed: index.test.ts "shares one team computer across direct and room turns", which fails the same way on `73cfa94f`; the workspace backup tests pass; `index.ts` keeps its 16,189 lines. Checked on macOS |

**Known differences (kept)**

- A damaged file is set aside at the app's next read or write of that agent; Node's own reads (chat, Ask, the PDF
  view, the agent platform) show it as empty and on until then.
- The PDF reply's view is read after the app's lock is let go, so a concurrent write can show in it.
- A write that does not answer within 30 s of its last commit, and at least 60 s after it was sent, is answered 504 and
  may have landed (the app hung after its commit).
- A host failure after a write landed answers the view without its readiness (logged); TypeScript has no such state.
- Warnings the app logs come prefixed `python-app:`.
- A deleted agent's files stay when the app is held still (a backup, a move) or its RPC fails while it stays ready, as
  today's failure path (warned).
- Node's sequences of reads are no longer snapshots while the app writes (`damaged()` can throw ENOENT between
  `readdirSync` and `statSync` if the app clears copies then): design review #9, recorded.
- A PDF whose passages come to more than 16 MiB (UTF-8; a long table header repeated in each can make them hundreds
  of times the 512 KiB of text) is refused with the 422 `knowledge_pdf_too_much_text`, whose words speak of 512 KB of
  text, while the app writes; TypeScript takes it, as before. The user approved a limit (2026-11-26). Files already
  stored are not affected. Node still builds the passages before it counts them.
- Peak memory with two PDFs at that limit in flight (30 MiB each, the slot cap): the app about 350 MiB and Node about
  390 MiB for a table's passages; about 1.0 GiB and 0.9 GiB for passages of control characters in as many pieces as
  the page text allows, which JSON writes six bytes long (a 97 MiB header). Before the limit: about 2.6 GB.

**Review fixes** (branch `migration/slice-4c2-writes`)

| Finding | Fix | Test that fails without it |
|---|---|---|
| A commit was granted between a timeout's `destroy()` and the later `error`, so a write landed and was answered 504 | `forward.ts` (the idle timeout) and `knowledge-writer.ts` (`timeOut`) take the request out of flight before dropping the connection | `forward.test.ts`, `knowledge-writer.test.ts` |
| The extra timeout counted from the first commit only | `host.ts` records when each commit was granted (`committedAt`); both deadlines run a whole timeout from the last one | `forward.test.ts`, `knowledge-writer.test.ts`, `host-write.test.ts` |
| A write's view failed with 500 after the write landed when a damaged copy's name is not UTF-8 | The write questions answer `/v1/kb-store` for `want: ["damaged"]` alone, as the route reads them | `host-write.test.ts` (and `test_kb_write_api.py` for the app's side) |
| The hold was one switch with no owner: a backup's release lifted a move's hold, a lost release left writes 503, a restarted app held nothing | `createKnowledgeHolds`: holders counted, a frozen copy always held, a new child held again (`sidecar.onReady`), a failed release logged and retried (1 s, 5 s, then every 30 s) | `knowledge-writer.test.ts`, `sidecar.test.ts`, `test_knowledge_write_faults.py` (a frozen copy's app killed) |
| Surviving mutants: who may edit but not ask, a right removed between the prelude and the lock, the hold set after its wait | Tests only | `test_kb_write_api.py` |

**Verification fixes** (after the review fixes)

| Finding | Fix | Test that fails without it |
|---|---|---|
| Two freezes at once: one whose hold was not confirmed let the app go although the other then froze the copy | `routes/move-freeze.ts` lets the app go only when no other freeze still waits on its hold | `move-freeze.knowledge-writer.test.ts` |
| No test that a later commit's time replaces the earlier one | Test only | `host-write.test.ts` |
| Naming a move's holder "backup" in `index.ts` passed every test | Nothing to fix: the request gate keeps a move's routes and a backup apart, and `frozen` holds a frozen copy's app whoever lets go (said at `KnowledgeHolder`) | The gate, on the real server: `test_knowledge_write_faults.py` |
| Two of the largest legal PDFs took the app to about 2.6 GB | The 16 MiB limit above; the longest header both sides take is 6 times it, plus 7 bytes for each of 512 Ki passages and 4 KiB | `bot-knowledge.pdf-writer.test.ts` (at the limit and a byte past, both modes), `knowledge-writer.test.ts` (the longest header), `test_kb_write_rpc.py` (both sides' limit equal) |

**Rollback:** take `knowledge-write` out of `OMB_PYTHON_ROUTES` and restart: Node writes the store again and its reads
set damaged files aside (checked above). Leftovers either runtime can leave: a `.tmp` beside an index after a crash,
an orphan original pruned at that agent's next save.

#### Slice 4d1 status: merged (PR #22, `c619d4d5`)

Branch `migration/slice-4d1-vectors`, on `main` (`4656fb59`).

The first of step (d)'s two parts ([spec](../../../docs/migration/specs/slice-4d-embeddings-milvus.md)): a Python
embeddings and Milvus client that does byte for byte what Node's does, **used by nothing yet**. 4d2 would switch it on
behind a flag (it does now, below, under `OMB_PYTHON_VECTORS`). Nothing is served or shadowed; the one behaviour change is in the announcements download (below).

**What was built**

| Piece | Where | Notes |
|---|---|---|
| The client | `be/app/src/clinicle_app/knowledgebase/vectors.py` | Node's store (has, put, similarities, ping), embedBatch, unitVector, the profiles, distinctive, minimumFor, the ranking, prepareKnowledgeVectors and embeddingModelStatus: the same request bytes (undici's headers, V8's number layout), the same reading of replies, the same errors |
| One fetch for both Python clients | `be/app/src/clinicle_app/core/outbound.py` (`fetch_client`, `FetchReply`) | Shared with the announcements download (Slice 1): no cookie jar; a new connection per request; a request Node would send through a proxy refused before anything is sent (Node tunnels, httpx would forward); `NO_PROXY` read as undici reads it; gzip and deflate read as Node's zlib reads them (several members, NUL padding); 204, 205 and 304 read as empty; a reply head Node refuses (Content-Length with Transfer-Encoding, 16 KiB or more, control bytes in a value) refused |
| Unicode | `core/jsunicode.py` (Node-generated), `core/jsregex.py`, `core/jscompat.py` | `\p{P}` and `\p{S}` for the embedding floor; `js_utf8` |
| Node's live tests (test files only) | `be/ai/server/knowledge-base/vector-store.test.ts`, `semantic-eval.integration.test.ts` | Each run makes one uniquely named collection, checks it did not exist, and drops only that one; the prefix sweep that could drop other runs' collections, and the eval's writes to the production collection, are gone |

**How parity was checked**

| Check | Result |
|---|---|
| Against Node's own client (`tests/crosslang/test_kb_vectors_parity.py`, corpus `kb_vectors_corpus.py`, a scripted stub server) | 1,673 cases (rank 903, prepare 315, status 213, store 242), 12,759 requests: request bytes, replies, errors and results all equal to Node's, including cookies set by either service, bytes past a reply's end, gzip tails and members, and reply heads written byte for byte |
| Reply reading against Node 24.22.3 (undici 7.30.2), the independent reviewer's harness | 341 hand-written replies: 12 differ, each listed below; 4,000 random gzip and deflate bodies and 132 at zlib's 16 KiB buffer edges: 0 differ. The announcements download differed on 49 of the 341 before and on the same 12 after |
| Proxy settings | 43 environment forms x 4 targets: 168 agree; the other 4 are a scheme-less `HTTP_PROXY`, where Node fails at start and Python refuses, so neither sends anything |
| Live | `vector-store.test.ts` against the local Milvus 2.5 on unique collections (7 passed), left holding only the collections it found; `test_kb_vectors_live.py` skipped (no Ollama on this machine); the semantic eval run against the local Milvus with a stand-in embedder |
| Deliberate bugs | The reviewer's 52 (34 in the client, 14 in `outbound.py`, 4 in the transport): 48 caught; of the 4 survivors, 3 were equivalent and 1 (a failed reply read to its end) is now caught by a test |
| Independent reviews | First: cookies replayed between Ollama and Milvus (also in the announcements download in `main`), a loopback check never called, proxies forwarded where Node tunnels, 204/205 bodies and gzip tails, test gaps, Node's live tests dropping collections they had not made: all fixed. Second: the six fixes hold; `NO_PROXY` matching, reply heads, and the announcements download without the reply fixes (low): fixed |
| Cost | A new connection per request adds about 0.3 ms a call on a stub and 1.3 ms on Milvus (about 5% of a prepare). Python is slower than Node mostly in pure-Python JSON: a 480-passage prepare 620-640 ms against 98 ms; an upsert of 100 vectors of 1,024 to Milvus 124 ms against 51-55 ms |
| Everything else | 1,011 pytest (5 live tests skipped: no Ollama); full vitest 2,576 files and 36,684 tests passed (115 skipped); ruff, strict pyright, tsc and oxlint clean; CI's source guards (105 tests) and `pnpm test:packaged-server` pass; `index.ts` unchanged. Checked on macOS |

**Known differences and gaps**
- **Reply framing is h11's.** Python reads a `100 Continue` before the reply, LF-only line endings, obs-fold, a chunk
  size followed by a space and a repeated or listed Content-Length (h11 merges them before httpx sees them), all of
  which Node refuses; it refuses lenient Transfer-Encoding (`identity`, `gzip`, two headers) that Node reads. Only a
  misbehaving loopback server sends these. `br` and `zstd` bodies are refused; Node decodes them.
- **The URL is not checked.** Node checks it only where it picks it (`index.ts:12690`, `:12716`). 4d2 must check it
  where it enters Python, and refuse `data:` URLs, which Node's fetch serves (4d2 does).
- **Speed** (above): 4d2 stays off while a Milvus token is set (DECISIONS 31); the JSON cost is 4d2's to weigh.
- **The announcements download changed** toward Node's reading of replies and proxy settings (Slice 1, in `main`):
  several gzip members, garbage after a member, `x-gzip`, a 205's body, and `NO_PROXY` forms now read as Node reads
  them. Slice 1's contract tests pass.
- A killed run of Node's live tests leaves its `knowledge_it_*` collection; nothing sweeps them.
- CI does not run on this account; checked on macOS.

**Rollback:** nothing uses the client; revert the commit (the announcements download returns to httpx's reading).

#### Slice 4d2 status: merged, off by default

Branch `migration/slice-4d2`, on `main` (`48f9e3d7`). The second of step (d)'s two parts
([spec](../../../docs/migration/specs/slice-4d-embeddings-milvus.md)); the owner decided to build it on 2026-11-27
(DECISIONS 95). **Off unless `OMB_PYTHON_VECTORS=1`**, and off while a Milvus token is configured or the server's fetch
takes its proxy from the environment.

**What moves while it is on** (DECISIONS 96 to 98)

| Work | Where it runs | What stays in Node |
|---|---|---|
| An Ask the app answers, ranked | The app: Node's ranking ported (4d1's `vectors.py`), its embedding and Milvus requests byte for byte Node's | The permit (every check `/v1/kb-ask-rank` makes, the asker's rights, the switch, the files, `heldCutSince`) and a check before each batch and before the vectors are stored |
| A preparation, while the app writes the Knowledge Base | The app, in a call of Node's own (`/internal/kb-vectors`) | The texts, their masking, the held checks, which rows may be stored, one preparation per agent; the whole preparation when the app is not ready, once it is distrusted, or for a library a held value could be rebuilt from |
| Conversations' rankings, readiness, the warm-up | Node, as before | |

The app is given the Milvus address's origin on its launch line and never a token; it embeds only at a loopback
Ollama's `/api/embed`. With the switch off, the launch line, the host socket's answers and Node's rankings and
preparations are as before.

**Held values.** Nothing crosses in a ranking's permit or checks but places and yes or no. A preparation's texts are
given to the app a batch at a time, masked then, with the passages a value held since cuts left out, and one holding a
value only folded withheld. Stricter than TypeScript mode, failing closed: a value held mid-ranking that the chunker
cut across two passages (TypeScript's ranking sends the pieces: BLOCKERS), a query holding one only folded, and a
passage holding one only folded mid-preparation.

**How it was checked**

| Check | Result |
|---|---|
| Black-box, the real server: every Ask step with the app ranking against TypeScript mode, the 2 s time limit and a configured token (`test_knowledge_ask_contract.py`) | Identical: status, headers, bytes, model calls, embedding requests, ids searched, upserts, audit and usage rows |
| Black-box: every Knowledge Base write with the app preparing, and switching runtimes back and forth (`test_knowledge_write_contract.py`) | Identical answers, files, embeddings and upserts; nothing embedded again after a switch |
| Values held at a named request, both runtimes on stub Ollama and Milvus (`test_knowledge_vectors_contract.py`) | Identical sends and answers but the stricter cases; no held text reaches a stub or the app once held |
| The preparation's steps against `prepareKnowledgeVectors` (`vectors.test.ts`) | 150 seeded libraries with values held as batches embed: identical |
| The ported client (4d1's parity, unchanged) | `test_kb_vectors_parity.py` passes with the loop shared between `prepare` and the served path |
| Deliberate bugs | 42 planted (26 in Node, 16 in the app), each alone: all caught |

**Cost** (one machine, stub Ollama and Milvus in a process of their own, 1,024-dimension vectors, 30 Asks a case, two
rounds agreeing; `bridge` is 4b2b alone: the app answers and Node ranks)

| Case | TypeScript | Bridge | App ranks and prepares |
|---|---|---|---|
| Ask, 96 passages none stored: p50 (p95) ms | 27 (31) | 156 (160) | 217 (220) |
| Node CPU for it, ms an Ask | 24-28 | 27-29 | 11-12 |
| App CPU for it, ms an Ask | 0 | 129 | 201 |
| Ask, all stored: p50 ms | 2.2 | 21.5 | 24.5 |
| Preparing 960 passages (40 batches), to the last row, ms | 245-257 | as TypeScript | 870 |
| Node CPU for that preparation, ms | 239-269 | as TypeScript | 113-115 |
| Node's longest event-loop delay meanwhile, ms | 5-6 | as TypeScript | 2 |

The app's own loop answered its liveness ping within 40 ms through every ranking (p99 33 ms against the bridge's 25:
the JSON of an upsert of 96 vectors runs under the one interpreter, DECISIONS 18) and within 57 ms through a
preparation. No fast path was
added. The gain is Node's CPU (the embedding JSON); the price is latency: about 60 ms more than the bridge for an Ask
that embeds 96 passages, and a preparation about 3.5 times as long.

**Known differences and gaps**
- **A check and its send are two steps.** A value held while a check's answer travels back to the app (milliseconds) is
  sent; TypeScript checks and sends in one step. Closing it needs Node on the data path (QK3 option A).
- Node's lock no longer waits for the app's ranking: its tail can overlap the next question on the Ollama.
- A passage holding a value held since only folded is not stored by that preparation; the next one finds the library
  holding it and runs in Node.
- A library whose held check takes more than 10 ms is prepared by Node (as the bridge answers such an Ask): its
  verdicts are kept, so a later preparation gets further, but a large library may stay in Node.
- Each runtime backs off and caches alone; both write `knowledge_*` (DECISIONS 95).
- No proxy: the app refuses a request Node would send through one, so under `NODE_USE_ENV_PROXY=1` or `--use-env-proxy`
  the server keeps the switch off and says so once at start (`usesEnvProxy`; it reads neither the proxy variables nor
  `NO_PROXY`, so it is off where no proxy would have been used too). A review finding, fixed after the table above.
- Not run against the real Milvus and Ollama (stubs only). Not run on Linux when written (its Python unit tests ran on
  Linux 2026-11-28); CI does not run on this account; checked on macOS.

**Review:** the tables above are the builder's runs. An independent review at `bf5c010e`: ready, 3 low findings. Two were
fixed afterwards: the switch stays off under an environment proxy (`cca2edee`, with a `vectors.test.ts` case that fails
without the line) and a docstring that named a file that does not exist (`247f11f6`); the third, the milliseconds between Node's check and the app's
send or store (A18, C28 in CONTINUE.md), stays open until the owner accepts it. `bot-box/env.test.ts` failed on `bf5c010e` (and passes on `main`): the new setting had no
decision there; `b9ee1176` lists it as server-only. None of these three commits was re-reviewed when this was written.
What the owner settles before the switch is turned on: [CONTINUE.md](../../../docs/migration/CONTINUE.md#the-vectors-switch-omb_python_vectors-4d2).

**Rollback:** unset `OMB_PYTHON_VECTORS` and restart: Node's client was never removed, and each runtime reads the rows
the other stored.

### Slice 5: Agent platform, semantic layer and Live SQL

- **Ownership moves:** `agent-platform.db` moves to Python.
- **Sources:** `agent-platform/**`, `routes/agent-platform*.ts`, `access-map.ts`, `sqlserver-connections.ts`, and the platform MCP tools.
- **LangGraph:** port the graphs to Python LangGraph. Before cutover, **drain or fail waiting runs**, because the checkpoints are not portable (Q10).
- **SQL Server:** pyodbc with `ApplicationIntent=ReadOnly`. Port `validate()` and `sql-guard.ts` verbatim, with differential tests on a few thousand SQL strings.
- **Acceptance:**
  - The access-map, publication and analytics e2e scenarios match.
  - The SQL guard accepts and rejects exactly the same statements.
  - Live integration passes against the test SQL Server.

#### Slice 5a status: merged (PR #30, `9c482c01`)

Branch `migration/slice-5a-sql-shadow`, on Slice 5b.

The first of Slice 5's steps ([spec](../../../docs/migration/specs/slice-5-agent-platform.md), step a): the Live SQL
guard **shadowed** as library `sql`. Nothing is served; Node's guard decides every statement. Live SQL is demo only
(the user, 2026-11-25).

**What was built**

| Piece | Where | Notes |
|---|---|---|
| The port | `be/app/src/clinicle_app/agentplatform/sqlguard.py` | `guardSqlQuery` and `sqlObjectKey` line for line, with the rules of the SQL guard fix (PR #19) and the same refusal messages; lower-casing with Node's own case table (`core/jscase.py`) |
| What Node shows | `be/ai/server/agent-platform/sql-guard.ts` | The statement, the policy and the decision. Through 5b's gate: room is asked first, so a statement the shadow would drop costs only the guard; then the sent copy is checked for held secrets, written as typed, with a T-SQL escape undone (`''`, `]]`, `""`), case-folded, and in every name the port derives (each word, bracketed or quoted name, dotted name and its `sqlObjectKey`, CTE names, the policy's views, columns and parameters, a final sigma as the guard reads it) |
| The comparison | `shadow.py` | At most 2 at once (`SQL_AT_ONCE`); up to 8 more wait up to 2 s for a slot before a 503 |

**How parity was checked**

| Check | Result |
|---|---|
| Against Node's guard (`tests/crosslang/test_sql_guard_parity.py`, corpus `sql_guard_corpus.py`) | 30,803 corpus statements and about 1,040,000 generated ones (the SQL guard review's fuzzers among them), 0 differences; an independent reviewer's own 256,000 statements and 5,000 `sqlObjectKey` names, 0 differences |
| Deliberate bugs | 22 in the port and 7 in Node's held check, each caught; every surviving mutant of the review caught by a test |
| Held secrets | A privacy oracle replays each sent body through the port under `sys.settrace` and records every string it builds: across 88 cases (ready, queued while the app starts with the secret saved meanwhile, every fold and escape) the port builds a held value only for a one-time code with a digit touching it, which Node's own code scrubber leaves alone everywhere |
| Bursts | Compared = min(N, 8) for N = 1 to 32; the rest dropped and counted |
| Independent reviews | Two, after the build: the port's rules and corpus; then privacy (the port derived names, policy names and a final sigma Node never checked; a burst compared only 2). All fixed |
| Cost | A statement the shadow drops: 0.021 ms (1.46 ms before room was asked first); a sent one pays a second lexing, about 0.04 ms for a realistic statement, at most about 9 ms for the 20,000-unit worst case, 8 at most in flight |
| Everything else | Gated together with Slice 5b and the de-identification fix (one merge of all three on `main`): 1,522 pytest (two vector-parity tests first failed to bind a local port while the machine was loaded, and passed alone); full vitest 2,588 files and 36,917 tests passed; ruff, strict pyright, tsc and oxlint clean; CI's source guards and `pnpm test:packaged-server` pass; `index.ts` keeps its line count. Checked on macOS |

**Known differences and gaps**
- A held value split in the statement (`'ab' + 'cd'`, `CONCAT`, `CHAR()`, `0x`, a comment between its halves), in NFD,
  or held in mixed case and written in another case is sent: the port never rebuilds it, and no substring scrub could
  match it (DECISIONS 26 covers what the port builds).
- Live SQL is demo only; no clinic's database is behind it yet.
- CI does not run on this account; checked on macOS.

**Rollback:** take `sql` out of `OMB_PYTHON_SHADOW`.

#### Slice 5b status: merged (PR #28, `29eecd70`)

Branch `migration/slice-5b-analytics`, on Slice 7a (PR #26).

The second of Slice 5's steps ([spec](../../../docs/migration/specs/slice-5-agent-platform.md), step b): the analytics
pipeline **shadowed** as library `analytics` (planning, compiling and rendering an analytics question), and one gate for
every shadow comparison. Nothing is served; Node always uses its own answer. **It shows clinic rows to the Python app:
demo workspace and synthetic data only.**

**What was built**

| Piece | Where | Notes |
|---|---|---|
| What Node shows | `be/ai/server/agent-platform/analytics/analytics-shadow.ts`, `answers.ts` | Each question's planning (its calls and what they returned), the compiled query and the render, with the rows; a planning or compile that failed is counted skipped (`planning-failed`, `compile-failed`) |
| The port | `be/app/src/clinicle_app/agentplatform/` analytics modules, `shadow.py` | Plans, compiles and renders from the recorded calls and asks no model; lower- and upper-cases with Node's own case table (`core/jscase.py`) |
| The held-secret gate | `analytics-shadow.ts` | Folds only what the port folds; a catalog's verdict cached per mapping set, version, name, granted objects and held-secrets generation; a finite number's text checked as JSON writes it; render's own row labels (both languages, the no-rate ones included) |
| One gate for every comparison | `be/ai/server/shadow-hook.ts`, `python-app/shadow.ts` | A comparison's costly work runs only once the app has room for it (ready or able to queue while it starts, a free slot, under the size cap); then the JSON actually sent is scrubbed and the library's own held check, run on that sent copy, comes last, for queued comparisons too. A queued comparison with no check of its own is skipped if a secret was held meanwhile. Clean texts are remembered as SHA-256 digests while the held secrets stay the same, so no text is kept |
| Held-secret checks of other libraries | `knowledge-base/answer.ts`, `chief-router/router.ts`, `chief-router/passages.ts`, `data-room/sync.ts` | `rank`, `answer`, briefs and Data Room search check the copy sent; `route` checks every token the router itself builds (a leak that was in `main` since Slice 3b) |
| Scrubbers | `shared/redact.ts`, `vault-store.ts`, `secret-vault.ts`, `email/` | Each says whether it holds anything and gives a generation that moves when a new held form appears (and, since 4b2b, when one is let go), never when a login is only marked used; a Secret Vault value is dropped for good once its time is up |

**How parity was checked**

| Check | Result |
|---|---|
| Recorded questions (`tests/crosslang/` analytics parity) | 6,300 cases, 14,170 comparisons (plan 6,110, compile 3,994, render 4,014), 0 differences; renders of a metric with a non-numeric filter now compared too; UTC-stored catalogs on DST days in nine zones |
| Driver and contract | 128 driver-level questions identical; the analytics and every other shadow contract test (tick, rank, route, answer, schedule) pass |
| Held secrets | Probes with the real HeldSecrets, Vault, Secret Vault and email scrubbers: a secret in any fold, any source (reply, refused reply, feedback, rows, numbers), saved while the app starts, or added after a text was found clean, is never sent |
| Counting | 600 fuzzed calls and the real pipelines: every comparison counted once (compared, differed, dropped, skipped or failed) through the queue, expiry, app stop, the size cap and room |
| Deliberate bugs | Every mutant four reviews planted that would leak or miscount is caught; one (`ans-noted-ignored`) survives, a check kept though no input could be shown to need it |
| Independent reviews | Four. The first: the held-secret gate blocked Node's loop for up to 11 s and missed no-rate labels, numbers and a malformed row. The second: comparisons queued while the app starts were re-checked only exactly, the deferred check read live objects, and the `route` shadow leaked in `main`. The third: the router's own fold, the Secret Vault's clock, an unbounded cache. All fixed |
| Cost | An analytics question at 300 held forms and 60,000 catalog values: 23.6 s -> 0.34 s with a plain hook, 26.6 s -> 0.95 s through the app client; 0.26 s with the shadow off |
| Everything else | Gated together with the de-identification fix and Slice 5a (one merge of all three on `main`): 1,522 pytest (two vector-parity tests first failed to bind a local port while the machine was loaded, and passed alone); full vitest 2,588 files and 36,917 tests passed; ruff, strict pyright, tsc and oxlint clean; CI's source guards and `pnpm test:packaged-server` pass; `index.ts` keeps its line count. Checked on macOS |

**Known differences and gaps**
- **Patient data:** the comparison carries clinic rows; `OMB_PYTHON_SHADOW` is for the demo workspace only.
- The answer check's evidence and `noted.held` come from the pipeline's own records, which nothing changes after the
  call returns; all else is checked on the copy sent.
- A Secret Vault value past its time is no longer masked even if the clock steps back (it was before).
- Coverage: comparisons past the in-flight cap are dropped and counted, as for every library.
- CI does not run on this account; checked on macOS.

**Rollback:** take `analytics` out of `OMB_PYTHON_SHADOW`; the gate applies only to shadowed libraries.

#### Slice 5c status: merged (PR #37, `2f73cca7`)

Built on Slice 5b (`12245b00`).

The third of Slice 5's steps ([spec](../../../docs/migration/specs/slice-5-agent-platform.md), step c): the agent
platform's authorizer, configuration hash, Access Map view and discovery fingerprint **shadowed** as library `grants`,
through 5b's gate. Nothing is served; Node always uses its own answer. **It shows names, e-mail addresses and SQL object
names to the Python app: demo workspace and synthetic data only.**

**What was built**

| Piece | Where | Notes |
|---|---|---|
| What Node shows | `be/ai/server/agent-platform/grants-shadow.ts`; `authorization.ts`, `access-map.ts`, `registry.ts`, `analytics/discovery.ts` | `evaluate` (grantsFor, simulate, evaluate) and `invokable` with every source they read, first asks only, in order, and of each only what the authorizer reads: the principal's workspace, kind, id and address; the whole configuration only of the bot an unpinned decision is about, and of every other publication its type, audience and whether it answers from documents; of a group its id and whether the principal is a member (Node's own `includes`); a space's name, archived flag and audience; a connection's disabled and credential flags; a tool's name and disabled flag; a mapping set's name, connection, audience and object names. The Access Map's view with its reads (groups, the directory's bots as id, name and description, people, each bot's publication, the configuration fields the map reads and draft flag, the orchestrator order, the layout rows); `configHash`'s configuration; `fingerprint`'s objects (name, type and each column's name, type, size and nullability). The live path asks `shadowRoom` first and is unchanged; the recorded path answers exactly as the live one. A pinned version JSON cannot carry (NaN, an infinity) is counted skipped |
| The held-secret check | the same files | The gate scrubs every string sent; the library check, last and on the copy sent, refuses what only the port's folds and joins would rebuild: an approved or allowed object's `sqlObjectKey`, a memory scope list joined (whole and without `team`, as the port may word it), a bot's name lower-cased and joined to its id, a column's name, type and signature, and each JSON text the port hashes (canonical, the fingerprint's structure; a fold the structure holds verbatim is checked there once, one JSON escapes is checked alone). The library checks may hold Node's loop for 50 ms in any second; past that a computation is refused unchecked, counted skipped |
| The port | `be/app/src/clinicle_app/agentplatform/` (`authorization.py`, `principal.py`, `registry.py`, `access_map.py`, `discovery.py`, `replay.py`), `shadow.py` | Line for line, with JavaScript's `&&`, `??`, `===` and own-key order; delegates and object keys sorted by V8's own sort (`core/jssort.py`) with Node's collation; reads answered from what Node showed, and a read Node did not make differs on `calls`; a principal's groups read once per decision. Off the event loop, `GRANTS_AT_ONCE` (4) at a time, and one body past 1 MB at a time in a slot of its own |
| Collation | `core/jscollate.py`, `python-app/sidecar.ts` (`collationHandshake`), `sidecar.py` | ICU's C API (`ucol_strcoll`) in the ICU library of exactly Node's version (`libicui18n.79`, functions `_79`; another minor is never opened), with Node's locale (one ICU has data for), tertiary strength and normalization on, as V8 opens its default collator; used only once it signs the handshake's 24 probes as Node did (locale, version, normalization, case and width, the ASCII fast path), never on an empty probe list, and a collator it does not use is freed. Otherwise an order the port needs answers `skipped: collation`. A `collation` field the app cannot read turns only the collation off. The launch line carries the probes only while `grants` is shadowed. On this machine (Homebrew `node@24`) it is the very file Node links |

**How parity was checked**

| Check | Result |
|---|---|
| Collation (`tests/crosslang/test_collation_parity.py`, `tests/unit/test_jscollate.py`) | 0 differences: all 1,114,112 code points alone, in Node's order (1,114,111 neighbours, 5,117 equal, lone surrogates included); 536,900 neighbour pairs over every two-character Latin-1 string, every contraction (1,155) and expansion (15,042) ICU lists with a letter before and after and a mark after, every Hangul syllable beside its jamo and 10,000 jamo runs, two combining marks in both orders on six letters and a mark on every BMP code point, every completely ignorable character between letters, and 60,000 random strings; 102,500 random pairs; the probes pick Node's collation and refuse a flipped probe, Swedish, no probes, an unknown locale (`zz-ZZ`), ICU 79.2, 79.0, 79, 78.2 and no version; a refused collator is freed |
| The port, Node's own code vs Python (`tests/crosslang/test_grants_parity.py`, `grants_driver.ts`) | 0 differences over 126,352 computations (66,893 evaluate, 50,221 invokable, 3,718 configHash, 3,519 Access Map views, 2,001 fingerprints, one of 20,000 columns) and 10,000 canonical texts: 2,000 synthetic source states (odd and Unicode names, e-mail addresses in mixed case, deleted people and bots, missing and archived references, host and shared-clinic rules), 120 real platforms written through `platform.testkit.ts` with Access Map changes applied (orchestrators reordered, then one disabled or archived: stale ranks), and 3,000 Access Maps over sources that answer anything (members, audiences and people whose UTF-16 order is not their code points' in 1,740 views, stale or unknown orchestrator ranks in 2,498, integer-like layout keys in 2,637); keys `a_x`, `a-x`, `10`, `2`, integer-like and canonically equivalent keys, exponents and large numbers. Every Node answer was made with and without the shadow and was the same |
| Deliberate bugs | 26 of 26 caught: the spec's six (code-point sort, integer-like keys not first, `ensure_ascii`, Python's number text, team order, e-mail case in an audience), delegates by code point and without their tie-break, `??` as `or`, the shared-clinic rule ignored, system principals keeping memory scopes, the map's sort key without its NUL and with Python's lower-casing, the revision's full hex, stale orchestrator ranks kept, members sorted by code point, a fingerprint with Python's lower-casing and with names by code point, object keys not folded, runtime tools reordered, pinned versions without a live publication, a host rule's answer coerced, archived groups kept on the map, a group membership kept for another decision's groups; and two collators Node does not run (normalization off, Swedish). The review's own Python mutants: P3 to P23 and P8, P9 caught; P1, P22, P24 and P25 survive, each equivalent on what the stores can hold (a boolean compared with a number, a retention the schema always sets, `==` on strings, an empty group id) |
| Driver contract (`tests/contract/test_grants_shadow_contract.py`, `grants_shadow_driver.ts`) | The module's own client and the real app: 375 compared, 0 differed, 0 dropped, 0 failed; the 22 that a held value could be rebuilt from skipped and never sent, and exactly those (with nothing held, 397 compared); the app's count is the client's; answers identical with the shadow off; nothing logged holds content |
| Real server, black box | `OMB_PYTHON_SHADOW=grants`, 86 requests (Unicode bots, groups and a tool made over HTTP; drafts, publications with audiences, delegation and memory; simulations; the Access Map read, changed twice and laid out; a bot disabled, one rolled back, a group archived): every answer identical to the server with the shadow off; 66 compared, 0 differed, 0 skipped, 0 failed, 1 dropped by the in-flight cap; the app's collation is the server's ICU; no name or address in a shadow or app log line. With another library shadowed the app logs no collation at all |
| Node side (`grants-shadow.test.ts`, `sidecar.test.ts`) | The decision is the same with and without the shadow, with a hook that throws and with no room (then sources are read exactly as without); each read is shown once, in Node's order, and every source's and the map's every read's projected answer is pinned, with fields no computation reads (a space's sources, a tool's URL, a connection's host, another bot's settings, other members' addresses, the principal's admin flags, a bot's soul) asserted absent; a failing source is the caller's error and counted; a source answering two ways, null then an object included, and a NaN or infinite pinned version are skipped; each held fold and hashed text is refused with that one value held (a mapping set's object, a pinned configuration's object, the scopes without `team`, an escaped object key, column name and type, the map's revision text alone); nothing is checked while nothing is held, and past the budget nothing is checked; through the app client a held fold is counted skipped and never sent; the collation rides the launch line only when asked |
| The review's probes | `privacy_5c.ts`: no body carries a field its computation never reads (it found eight); `held_5c.ts` and `escaped_5c.ts`: all ten held folds sent 0, skipped 1; `probe_flags_off.ts`: byte for byte the 5b base's output with no hook; `probe_driver.ts`: 0 of 27 adversarial cases differ; its Node mutants matched to the fixed code plus seven of the fix's own (29 in all, among them N1, N2, N5, N7, N10, N11, N14, N15, N22, N23 and N26 that survived before): all killed by vitest (N22 also by the launch-line contract test); its collation mutants with four of the fix's own (7): all killed |
| Everything else | Not recorded here: this line was left unfilled |

**Cost on Node's event loop** (the synchronous part, median, a workspace of 50 bots and 20 groups of 100): with the
shadow off, nothing measurable (one check); `evaluate` of one bot 155 us -> 195 us shadowed (300 us with a held
secret registered; 1.1 ms before the review's fixes), an orchestrator with 49 accessible candidates 1.8 -> 1.7 ms
(2.1 ms; 4.3 before), `invokable` 91 -> 114 us (148 us; 1.1 ms before), the Access Map view (200 people) 3.2 -> 3.9
ms (7.3 ms), `configHash` 8 -> 21 us (53 us), a 20,000-column fingerprint 3.2 -> 19 ms (79 ms). Under the review's
large probe (1,500 bots, 40 groups of 1,000, 100,000 columns): the decision's body 3.3 MB -> 0.56 MB, its replay in
Python 19.6 s -> 0.08 s, a 1,500-bot roster with a held secret 430 -> 303 ms (281 ms plain), the fingerprint 393 ms
with a held secret (108 ms shadowed, 43 plain), of which the library's own check is 49 ms and the rest 5b's gate.
The app replays a decision in 0.13 ms (median), a view in 0.7 ms and a 7.6 MB fingerprint in 1 s, off its event loop.

**Decided differently**
- **Collation through ICU's C API, not the PyICU package** (DECISIONS 31 says PyICU). The same ICU library and
  version, checked by the same handshake, without a native build against this machine's headers, a download, or a
  `uv sync` that fails where ICU's development files are missing. For the user to confirm.
- **The port reads no store.** The spec's step c has Python recompute "from a read-only connection (QP1) plus the facts
  in the shadow input"; here every read is in the input. A direct read would bring the store's unscrubbed names and
  descriptions into Python (DECISIONS 13, 26), and a write between Node's decision and Python's read would show as a
  difference. The store readers (`registry.published`, `teams.list`, mapping sets, connections) are 5d's work.
- **A large body takes a slot of its own** rather than a size budget that skips: a comparison past 1 MB runs one at a
  time beside the four small slots, and one more is refused as busy (counted dropped). Bursts of small decisions keep
  their slots, the costliest body Node can send (a 7.6 MB fingerprint, 1 s) never holds them, and nothing that fits
  is skipped by size.
- **Held checks get a time budget** rather than a memo: 50 ms of Node's loop in any second, then refused unchecked
  (counted skipped). A memo would first have to serialize the input to digest it, which costs about as much as the
  checks it saves on views and fingerprints.

**Review (2026-11-26)** of `eddfd6fb` and `190a8476`, all findings fixed in `af71f7fe` and `e2550704`: unread fields
crossed (other bots' whole configurations, the principal's admin flags; and other members' addresses, found while
fixing it); the guards that keep raw records out of Python were not pinned by tests; a 3.3 MB decision took 19.6 s in
Python against 0.2 s in Node (now 0.56 MB and 0.08 s); held checks redid work with no bound; single-value held tests
were missing; the collation accepted another minor version, no probes and unknown locales, kept collators it did not
use, and a malformed `collation` field stopped the app; a NaN pin and a null-then-object source gave false
differences; stale orchestrator ranks and UTF-16 sorts were not in the corpus.

**Verification (2026-11-26):** the review's fixes were verified on `272f1362`; the slice is reviewed and verified.

**Known differences and gaps**
- **Data:** names, e-mail addresses and SQL object names cross; `OMB_PYTHON_SHADOW` is for the demo workspace only.
- **ICU must be there:** a Node with an ICU this machine has no library of (an official Node build with its own ICU, or
  Electron's) skips every comparison that orders strings, counted; `invokable` and the rest still compare. The CI
  runner (Ubuntu, setup-node's Node) has none, so the grants and collation tests skip there and say why.
- A source asked twice within one computation is recorded once (the store and directory answer synchronously); two
  object answers are not compared.
- ICU compares in its own C buffers, normalizing a non-FCD segment there; Python itself builds no text from it.
- **Held-mode cost is mostly 5b's gate:** while any secret is held, the gate scrubs every string of a body before the
  library's own check runs, and a body it refuses takes no slot. For a 100,000-column fingerprint that is about 240 ms
  of the 390 ms; the library's own check is 49 ms and budgeted. Bounding the gate is a change to every shadow, not this
  slice's.
- Coverage: comparisons past the in-flight cap are dropped and counted, as for every library.
- CI does not run on this account; checked on macOS.

**Rollback:** take `grants` out of `OMB_PYTHON_SHADOW`.

#### Slice 5d status: merged (PR #42, `fa501289`)

Built on a local train at `84bbb4a6` (`main`, the prepared-cache fix, the Python regex port and Slice 5c).

The fourth of Slice 5's steps ([spec](../../../docs/migration/specs/slice-5-agent-platform.md), step d): the agent
platform's reads **served** by Python, behind three groups that are off unless `OMB_PYTHON_ROUTES` names them. Node
stays the only writer of `agent-platform.db`. **The answers carry clinic data (memory, workflow goals, action
summaries, catalog values and column profiles, people's names and addresses): the user, the data-protection reviewer
(DECISIONS 31, Q13), reviews it before a group is turned on for real data.**

| Group | Serves (GET only) |
|---|---|
| `platform-read` | `/api/agent-platform/` `me/sql-agents`, `me/memory`, `me/actions`, `me/runs`, `me/follow-ups`, `me/access/<bot>`, `audit`, `builder-policy`, `capability-types`, `overview`, `bots/<id>`, `bots/<id>/versions`, `bots/<id>/published`, `knowledge-spaces`, `sql/connectors`, `sql/connectors/<id>/snapshots`, `sql/snapshots/<id>`, `sql/snapshots/<id>/profiles/<object>`, `sql/proposals`, `sql/mapping-sets`, `tools`, `teams`, `analytics/settings`, `analytics/history`, `runs`, `runs/<id>`, `actions` |
| `access-map-read` | `/api/agent-platform/access-map` |
| `sqlserver-read` | `/api/sqlserver-connections` |

**Not in this step** (Node answers them as before): every `semantic/*` GET (a follow-up of 5d; `semantic/overview` and
`semantic/index` read index state in Node's memory and stay until 5i); `analytics/alias-suggestions` and
`sql/mapping-sets/<id>/index` (Node's memory); `people` and `libraries/<id>` (Node's facts alone); the group managers'
paths; every method but GET; every path the handlers answer 404.

**What was built**

| Piece | Where | Notes |
|---|---|---|
| The groups | `python-app/groups.ts` | GET only, exact paths, no body, `fallback`, `noStore`, a signed `ctx`, and `defers`: the app may hand a request back |
| Handing back | `python-app/forward.ts` | A reply with `x-clinicle-defer: 1` to a bodiless GET of a `defers` group: nothing of it is written and Node's own handler answers. The app hands back every refusal (so Node writes the audit row), missing item, stored value it will not read as Node would, missing fact, reply over 32 MiB and failure of its own, a host failure included. It answers nothing but 200 |
| What Node tells | `python-app/platform-read.ts`, `host.ts`, `host/agent-platform-host.ts` | Signed with the request: workspace, principal, `isAdmin` (the route's own `isPlatformAdmin`) and `ownOnly`. One host question, `/v1/platform-facts`, for the three groups only, each group its own facts, an administrator's facts for an administrator only: bots, the host's `usable` rule for this reader, **whether** each connection and task tool has a stored secret (by their ids: no value and no Vault id), knowledge space counts, people, the map's people, libraries, default analytics settings, connections not migrated |
| The reads | `be/app/src/clinicle_app/agentplatform/` (`read_routes.py`, `reads.py`, `platformdb.py`, `stored.py`, `builder.py`; 5c's `authorization.py`, `principal.py`, `access_map.py`) | The database opened `mode=ro` and `query_only`, one read transaction a request, off the event loop. A value Node's SQLite binding reads otherwise (blob, NUL, bad UTF-8, integer past 2^53) is handed back. A stored configuration, mapping definition and policy are accepted only when already zod's own parse (reordered and defaults filled in); anything a transform would change is Node's |
| Collation | `python-app/index.ts` | 5c's handshake is also sent while a read group is on. Without Node's ICU version here the Access Map, the connection list and an `accessible` orchestrator's decisions are handed back |
| Log | `read_routes.py` | A hand-back is logged by route and a fixed reason or exception type, never a message or a value; counts in `/api/python/health` `platformReads` |

**How parity was checked**

| Check | Result |
|---|---|
| Black box, real server (`tests/contract/test_platform_read_contract.py`) | Every status, header (but the date) and body byte alike, TS mode against Python mode, over two copies of one seeded data folder, with no normalizing (only the `at` of audit rows each run writes itself), and the database ends the same. Local server: 258 requests (this computer's owner, a paired admin and client, a revoked session, a bad bearer, a foreign origin), 167 reaching a group's route, 147 answered by Python and 20 handed back (404s, the 500 of `limit=2.5`, the two odd configurations); a service-trust server; a clinic server, 309 requests (owner, admin, staff, support; own-only masking); a Team Cloud, 234 requests (owner, admin, member). Every route in the three groups was answered by Python. A knowledge library saved by a newer version refuses the member's access reads, the spaces and the overview alike (the first version of this step answered the access reads 200 there: they now ask the space counts too). With the app unable to start the answers are TS mode's; each group alone answers only its own paths, and none named answers none |
| The port, the server's own handlers against Python (`tests/crosslang/test_platform_reads_parity.py`) | 0 differences: 30,667 answers over 160 seeded databases (the server's own schema; collation-sensitive names, ties in the orderings, another workspace's rows, shuffled keys and left-out defaults, restricted connections, missing secrets, a demoted clinic admin, odd queries, more audit rows than a list answers), every reader on every served path; nothing the server answers 200 was handed back. 14 rows no platform writes are each handed back for the named reason; the database's bytes are unchanged and a missing one is not created. `groups.ts` and `read_routes.py` name the same paths. The builder defaults and capability list equal the shared module's |
| Deliberate bugs, the port | 35 of 35 caught (the spec's: `hasCredential` from `credential_ref` alone, connections sorted by code point, own-only masking dropped; and others). The first run caught 32: the corpus had no list past 500 rows, no ranked orchestrators out of id order and no memory under a system principal's id; it does now |
| Deliberate bugs, the rest | 13 of 13 Node-side (the spec's `isAdmin` from scopes alone and no-store missing among them) caught by `platform-read.test.ts` and `principal.test.ts`; 13 of 13 in the endpoint, the database opening and the stored-shape checks caught by `tests/unit/test_platform_reads.py`. The spec's "no audit on a refusal" cannot happen in this design: the app answers no refusal, and the black box compares the audit rows |
| Everything else | vitest over `agent-platform`, `python-app`, `host`, the SQL Server connection route and `data`: 2,836 passed, 55 skipped; the two platform e2e files: 11 passed, 5 skipped; the documents and speech unit files: 226 passed, 7 skipped, 4 failed in `test_documents_service.py` (they fail without this change too), without `test_documents_sandbox.py` (hangs on macOS, on a clean `main` too) and `test_documents_engine.py` (no `libgobject` here); `tests/unit` without the documents and speech files: 1,316 passed; forwarding, core, grants shadow, records, usage, traces, Knowledge Base and announcements contract tests and principal parity: 37 passed; tsc, oxlint, ruff and pyright clean; `build:server` builds. The full suites were not run |

The clinic's "an administrator demoted while signed in" is checked in `platform-read.test.ts` only: on a real server the
session ends within a poll of `people.db`, so a black-box step for it was racy.

**Decided differently** (DECISIONS 58 to 60)
- **No host question writes refusal audit rows** (the spec's step d lists one): a refused request is handed back and the
  TypeScript handler writes the row itself. The app has no write of any kind.
- **The app answers only 200.** No error body, status or message is ported.
- **`semantic/*` is not in `platform-read`.**
- **No conflict between the spec and 5c:** 5c's `grants` shadow still reads no store (DECISIONS 41); this step reads
  the database read only, as the spec's step d and DECISIONS 31 (QP1) allow.

**Known differences and gaps**
- **Data:** while a group is on, the Python process reads the platform database itself: clinic data, names and
  addresses, and the Vault *ids* (`credential_ref`, `secretRef`) and webhook URLs it holds. It is not scrubbed of
  secrets the server holds by value that someone typed into a platform field, as no read of a store is (the Knowledge
  Base read group is the same). No SQL password or signing secret crosses.
- **Slower, not faster.** p95 of the forwarded reads on the contract's small seeded data (one machine, with other
  work running): TypeScript 2.6 to 4.6 ms, Python 4.7 to 8.2 ms over two runs. Node still reads the Vault for the credential flags
  and the Knowledge Base for counts and libraries. Large workspaces were not measured.
- A read is one snapshot, but the facts are asked a moment before it; an item the facts do not cover is handed back.
- The app killed mid-request answers 502 (as `knowledge-read`), though a GET could be retried by Node.
- ORDER BY ties follow each SQLite's plan (Node 3.54.1, Python 3.53.1 here): equal over the seeded corpus, not proven.
- On a platform without Node's ICU the parity tests skip and say why. The CI job now installs that library
  (`python-app.yml`: `build-icu.sh` on Linux; Homebrew's `icu4c@78` on macOS, which serves only while its version is
  Node's). The job has not run on GitHub with it.
- Team Cloud and hosted workspaces keep the app off outside sealed tests, as for every group.

**Rollback:** take the group's name out of `OMB_PYTHON_ROUTES` and restart. No store changes.

#### Slice 5e status: merged (PR #44, `9e820e38`)

Built in an agent worktree on `main` (`73cfa94f`); merged in PR #44. The last review (2026-11-27, `8c0d8ab4`): ready, with
low findings; merge train 2 was merged into the branch after it. A security review found nothing reachable
and nothing changed in TS mode, but holes a future store writer (the app, from 5g) could use to make Node send a Vault
value elsewhere, run SQL as someone else or call a webhook again (H1, H2, M1-M3, L1, L3), and three lines no test held
(T1, T2, T19). The fix round is on `migration/slice-5e-groundwork` (see **Review fixes** below). Its verification
found that round's holes A to G and 14 lines no test held; the second fix round (**Verification fixes** below, on the
same branch after main was merged in) fixes each, with a test that fails without it.

The fifth of Slice 5's steps ([spec](../../../docs/migration/specs/slice-5-agent-platform.md), step e): the Node-only
groundwork for Python to write `agent-platform.db`, with **no behaviour change**. No platform write or tick route
group exists (`platform-write` and `platform-tick` are names, not groups; Slice 5d's `platform-read` serves reads only),
so `platformWriterOf` is always "here" and nothing below is reachable whatever `OMB_PYTHON_ROUTES` says.

**What was built**

| Piece | Where | Notes |
|---|---|---|
| The store's "app" mode | `agent-platform/db.ts`, `platform.ts`, `audit.ts`, constructors in `sql-connectors.ts`, `analytics/answers.ts`, `analytics/value-index.ts`, `group-managers.ts` | `openPlatformDb(path, { writer: "app" })`: `readOnly` and `query_only`, no mkdir, chmod, DDL or workspace id (a store its writer has not made is `PlatformStoreNotReady`); `run` and `transaction` throw `PlatformStoreNotWriter`. The platform's constructors skip their start-time DDL and slug backfill; `start()` refuses; an audit row Node still records goes to the writer (`auditForward`) |
| One writer value | `python-app/groups.ts` `platformWriterOf`, `python-app/index.ts` `platformWriterFor`, `sidecar.ts` (launch line `platformWriter`), `index.ts` (line count unchanged, seven lines edited in place) | The store's mode, the launch line, the forward and the host socket take this one value; `assertPlatformWriter` checks the store at start |
| The writer RPC | `python-app/platform-writer.ts`, `internal-call.ts`; the app's end `be/app/src/clinicle_app/agentplatform/write_routes.py` | Every Node writer outside the routes: a deleted bot (`forget-bot`), the SQL Agent draft, a leaver (`person-left`), audit rows (delegation refusals, `sqlserver://` loads), the old connections file (`save-connector`, the password kept in Node's Vault and only its reference sent). JSON of typed values, 64 KiB cap before sending, reply 64 KiB, `s1.` principal; the app refuses unless launched as the writer, refuses by Content-Length (411/413) before reading, checks each op's fields as the client builds them, and answers 501 (it holds no platform writer yet) |
| Node-driven ticks | `python-app/platform-ticks.ts`, `host/agent-platform-host.ts` | `start` once per app that becomes ready, `work` (1 s, workflow steps and index builds) and `semantic` (60 s) on their own timers, the memory sweep and the audit prune on index.ts's existing timers; each tick held in flight under its own rid (`platform-tick`), one of a kind at a time, `more` ticks again in 200 ms |
| The lazy body | `python-app/forward.ts` (`body: "lazy"`), `held-body.ts`, `host.ts` `/v1/body` | Nothing is read before the app asks, so a caller the app refuses first is refused whatever they sent (403 before 400, the refusal audit first); read once through `readBody` (the gates' body checks); the fields that carry a secret this server keeps are stand-ins of the same JSON type whose length (code points, as zod 4 counts) is the least of its class: under 1, under 16, at most 512, longer (`HELD_LENGTHS`), so every check answers as for the value and the length stays in Node |
| Host questions | `python-app/host.ts` `/v1/platform-sql-run`, `-sql-connector`, `-action-webhook`, `-action-approval`, `-secret`; `host/agent-platform-host.ts` `hostSources`, `witnessRun`; `sql-connectors.ts` `execute`, `checkOnly`, `credentialRefOf`, `credentialHeld`; `actions.ts` `deliverExecuting`, `secretRefOf`; `workflows.ts` `runningSqlStep` | Only for a `platform-write` request or a `platform-tick`, only while the app writes the store, bound to the request's method, path and caller, capped: a compiled plan on the two analytics routes, run under the policy Node computes for the caller and bot with the guard run again; a work tick's leased step of a run Node saw start, its statement read from the store but its principal, orchestrator and pins Node's own; a connection's test, discovery or checks for an administrator, the connection the path names; an approval of the action the path approves, by someone allowed to decide it; the webhook of that action, or a tick's executing action Node saw approved, signed in Node, never again once delivered and at most 3 tries; a secret kept from the request's own body as a new Vault entry Node names and binds, bound again by an edit that keeps it, removed only while the path's connection holds it, by a PUT that kept the new one or a DELETE of an unused connection. `sql.run` is now `prepareQuery` + the driver + its audit row, `execute` the same without the row |
| The Node-side record | `host/platform-ledger.ts` (`<dataDir>/agent-platform-node.json` and the append-only `agent-platform-node.deliveries`, 0600, written only by Node, app mode only), `agent-platform/secret-owner.ts` | Each Vault entry kept for the platform and its owner (a connection's id, host, port, database, login, encrypt and certificate check, or a tool's id and URL), read only for that row as it is now; each run Node saw start; each approval Node saw, with the action's tool and a digest of its request, requester and tool row; each webhook try and answer, one line each, never let go. Runs and approvals are capped at 10,000 each, oldest first (runs with no agent pinned apart, at 100). Both files missing are a new record (both made at once); a file that cannot be read, or one without the other, is a lost record: nothing is answered from it or written over it (DECISIONS 51) |
| Restamp | `python-app/forward.ts` (`restamp` group flag), `index.ts` | After each answered non-GET of a group marked `restamp`, as `restampAfter`; a request handed back to TypeScript is its handler's to restamp |
| The app's host client | `be/app/src/clinicle_app/agentplatform/host_questions.py` | `body`, `run_compiled`, `run_step`, `check_connector`, `approve`, `deliver`, `keep_secret` (a creation names its new id), `rebind_secret`, `remove_secret`, each answer checked for its shape |

**How no behaviour change was checked**

| Check | Result |
|---|---|
| Differential harness, in process (index.ts's wiring of the host, the four route modules with `restampAfter`, `sqlServerSourceFor`, a recording SQL driver and a webhook server), 132 steps: 117 requests (owner, admin, two members, a service caller, an ended session; every refusal class), the platform's own tools, a workflow with SQL and an action, approvals and rejections, delegation, the SQL Agent draft, a bot deleted, a leaver, the sweep, the prune, a `sqlserver://` load, the legacy file, a restart re-executing an action | Statuses, cache-control, bodies, all 38 tables, 68 audit rows, the 5 statements sent (with their parameters, limits and connection) and both outbound webhook calls **identical** before (`73cfa94f`) and after, with the app off and with the app on and every platform group named; the only difference is the app's own new log line `platform-writer: false` |
| Black-box contract (`tests/contract/test_agent_platform_contract.py`, the real server) | 45 steps over the platform, the Access Map and Settings → Databases (a closed port as the SQL Server), the platform's audit read through its route: identical with the app off and on with every platform group named; the golden passes on `73cfa94f` too. Before merge train 2 the app served nothing but its health; since, it is sent Slice 5d's 19 read GETs of the run and nothing else, with the same answers |
| The suites | The agent platform, data, python-app, platform and SQL Server route suites, `env.test.ts`, `index.test.ts`: pass (1,419 tests, 50 skipped); three exact-shape assertions of the in-flight entry now also check its `method` |

**Security checks**: bound to group, path and caller (`python-app/host-platform.test.ts`, `host/agent-platform-host-app-mode.test.ts`, `tests/crosslang/test_platform_rpc.py`); `s1.` required (`tests/unit/test_platform_write_routes.py`); no SQL password, signing secret or Vault value in any host answer, RPC body or tick (byte checks in all three).

**Deliberate bugs**: 32 of 32 caught, each applied alone: app mode minting a workspace id, writing through `run`, a constructor's DDL, `start()` still called, a deleted bot forgotten here, an audit row written here; model text or an unguarded statement on the SQL question; a platform question for any group or while this server writes; a check of another connection; a webhook for someone who did not approve, or twice; a secret kept from another field or another connection's removed; a SQL step that is not running; the body read before the app asks, read twice, or its secret sent; a stand-in by UTF-16 length; no restamp; the write group forwarded to a non-writer; the RPC one byte past the cap; ticks sent in "here" mode, held in flight after they settle, or before the app started; a moved password handed over; the app's cap, principal, password, Content-Length and answer-shape checks.

**Review fixes** (each with a test that fails without it; TS mode unchanged, checked with the differential harness)

| Finding | What changed |
|---|---|
| H1: the store picked which Vault value Node sends, and where | Every entry Node keeps for the app is bound in the Node-side record to its owner; in app mode `SecretKeeper.read` takes the row it reads for (`sql-connectors.ts` `connection` and `hasCredential`, `actions.ts` `deliver` and `hasSigningSecret`) and answers nothing unless the binding matches the row as it is now. The binding comes from the request's own body read with the route's schema (Settings → Databases' edit keeps what it leaves out from a row whose binding matches), never from the app; an edit that keeps the password asks `{rebind}` and is bound again only from a matching row. A webhook whose tool names a secret Node does not hold for it is not called at all (never unsigned) |
| H2: `keepSecret` took the app's name and the Vault replaced a same-named entry | The app sends only the field (and for a creation the new id); Node names the entry as `saveConnector` does and creates it with `VaultStore.addSecret`, which never replaces |
| M1: the legacy move could delete a live connection's password | Each attempt keeps a new entry under an id Node mints and sends with `save-connector`; a refused save lets it go only if no connection holds it (`credentialHeld`) |
| M2: a tick trusted the store's principal, pins and status, and could redeliver every tick | A tick runs a step only of a run Node recorded at its start (`witnessRun`, for the internal MCP route's hook), under the recorded principal, orchestrator and pins, and only for an agent in it; a tick calls a webhook only of an action Node saw approved (`/v1/platform-action-approval`, or the approval's own webhook question) by its requester or an administrator; a delivered action answers its recorded status and is never called again; at most 3 tries; one call at a time. A record kept by Node replaces the signatures the brief suggested: the store has no column to hold one without a format change (QP3), and a record proves the same |
| M3: removing a secret skipped TS's preconditions | A PUT removes the old password only after it kept the new one; a DELETE only while nothing uses the connection; and only an entry Node kept for that connection |
| L1: ticks re-armed after `stop()` | No tick is sent after `stop()`, including the one a tick in flight asks for, until `start()` |
| L3: stand-ins kept the exact length | Bucketed to the schema boundaries (above); the routes answer every value as before (`held-body.test.ts`) |
| T1, T2, T19 | Tests: a row filter's value (workspace or the asker's address) beats a compiled plan's; a cancelled run's running step is not run; the department rule refuses a forwarded data question |

**Verification fixes** (second round; each with a test that fails without it, `host/agent-platform-host-app-mode-verified.test.ts` unless named; TS mode unchanged: every changed line runs only in app mode, and the suites that hold TS mode pass)

| Finding | What changed |
|---|---|
| A (high): keeping, binding again or removing a Vault entry never checked the asker is an administrator, so a member's forwarded request could point a tool's signing secret or a connection's password at a URL or host they chose | `keepSecret`, `rebindSecret` and `removeSecret` take the request's caller and answer only an administrator as the routes decide one (`ownerOrAdmin`, and for a session the principal Node computes now, so a clinic's disabled administrator is refused too); `host.ts` passes the caller of the request in flight (DECISIONS 50). Also at the socket (`python-app/host-platform.test.ts`) |
| B: a Settings → Databases edit of a connection whose row holds no password Node kept took the port, encryption and certificate check it leaves out from the store's row | Refused unless the body names all three; a row holding the password Node kept for it, as it was kept, still gives what the edit leaves out (DECISIONS 53) |
| C: an approval was of an action id only, so the store could change the request after it | The approval records the action's tool and a SHA-256 of its request and requester (`actions.ts` `approvalTerms`); a webhook is called only while the action still matches, checked again on the very row `deliverExecuting` sends; an action is approved on one set of terms only (DECISIONS 52) |
| D: the shared clinic's own-only rule was skipped | In a shared clinic only the action's requester's approval is recorded, as `routes/agent-platform.ts` decides it |
| E: a lost or evicted record allowed a delivered webhook to be called again | Webhook tries and answers are appended to their own log and never let go; a record that cannot be read (torn, empty, another version, a partial log line) or one file without the other is lost: every question that needs it is refused, nothing is written over it, and the server says so at start (DECISIONS 51) |
| F: an entry kept for a write that failed was never let go | When a forwarded request ends (`forward.ts` runs its entry's `onEnd` once it left flight), each entry kept for it that no connection or tool holds then is removed and unbound (`releaseKept`); one kept as its request ended is let go at once (DECISIONS 54). `python-app/host-platform.test.ts`, `forward-lazy.test.ts` |
| G: a tick could run after `stop()` | `tick()` itself refuses after `stop()` until `start()` (`{ran: false, reason: "stopped"}`): index.ts's sweep and prune, and a timed tick whose start tick was in flight (`python-app/platform-writer.test.ts`) |
| Tests the verification named | An entry read only for its own id; no entry kept for an edit of a missing connection or tool; one webhook call at a time; a kept entry's name clipped to the Vault's; a tick's step run for the person and under the versions Node saw (a store's principal and pins changed); no password kept for an old connection that cannot be saved; the record's caps (oldest first, refreshed when set again), every try and answer kept and read back after a restart, and approvals on one set of terms. Two lines the verification listed cannot be reached: an approval asked by a tick (a tick's path names no action) and an edit of a missing row inside `describedBy` (the callers check the row first; kept against a concurrent writer) |

**Deliberate bugs, second round**: each fix reverted alone caught (19 of 19), 16 of 16 deliberate bugs planted in the fixes caught (two only after a test and the log reader were tightened: a log line cut short and a lost record asked directly), and the 9 lines the verification named now held (9 of 9)

**Second verification's fixes** (2026-11-27; app mode only; each with a test in
`host/agent-platform-host-app-mode-verified.test.ts` that failed before its fix)

| Finding | What changed |
|---|---|
| Medium: D was passed by the store's writer naming the administrator in `principal_json` of someone else's action, while the digest and the webhook used `requested_by` | An action whose two columns disagree has no approval terms (`actions.ts` `approvalTermsOf`), so it is neither approved nor sent; the host checks a decision on one read of the row (`asDecided`), and in a shared clinic requires both the id and the name to be the person's (DECISIONS 52) |
| Low: a delivered webhook was called again when its answer's append failed | `delivered` knows the answer before it writes the line; after a restart it may be called again (DECISIONS 51) |
| Low: after an approval the tool row could be repointed and its signing secret dropped, sending the approved payload unsigned elsewhere | The terms cover the tool's name, kind and configuration, computed on the very row sent (DECISIONS 52) |
| Low: runs that never started could push live runs out of the record | Runs with no agent pinned are capped apart, at 100. The record's other costs are in [BLOCKERS](../../../docs/migration/BLOCKERS.md) |

Other places where Node decides by a column the app writes were read again. `requested_by` against `principal_json` was
the one pair it can compare, and a tick's run already goes by Node's own record. What rests on the store alone (the
policy, a connection's name, the workspace id, who asked an action) is listed in
[BLOCKERS](../../../docs/migration/BLOCKERS.md).

**Deliberate bugs, third round**: 19 of 19 planted in these fixes caught, each alone (one, the requester's id read apart
from the decision, only after a case was added to its test)

**Known gaps (for 5f and 5g)**
- **Boot order:** app mode needs the store made by its writer before Node opens it (else `PlatformStoreNotReady` at boot);
  the legacy file waits up to 60 s for the app; 5g must order the boot.
- **The internal MCP route's forward hook** (spec step e) is not built: in app mode Node's runtime tools would still
  run here.
- **Trusted statements** (profiling, value-index builds, column metadata) are not behind host questions yet.
- **Restamp after a late write:** a forwarded write Node answered 502/504 that the app still commits is seen at the
  stamp's next poll.
- **Work latency:** the `work` tick runs every second (TS runs a step on `setImmediate`).
- **Secret removal on a connection's DELETE:** the app must ask before its delete commits.
- **Entries kept before the move:** a connection's or tool's entry Node kept while it wrote the store has no binding;
  5g's handover must bind each one to its row (Node still the writer) before the app takes the store, or it reads as
  no credential.
- **Runs:** only the internal MCP route's forward hook (not built) calls `witnessRun`; until it exists a tick runs no
  workflow SQL step in app mode. Who asked an action (for who may approve it) is still the store's say.
- **The Node-side record and backups:** `agent-platform-node.json` and its deliveries log are not excluded from a
  workspace backup, though the Vault entries they name are; 5g decides. A copy restored over a newer record forgets the
  deliveries made after it (the webhook's idempotency key still names the action).
- **A lost record** stays lost until an operator restores both files or moves both aside (then everything it held is
  refused or forgotten, and its deliveries are not known).
- **Bound ahead of the row:** a rebind is bound before the app's write commits; a write that then fails leaves the
  connection reading as having no credential until the next edit. A new entry kept for a request no row holds when it
  ends is let go then, so a write that commits after Node answered 502/504 is left with no password (fail closed).
- **An audit row forwarded in app mode answers id 0** (only `sql.run`'s evidence reads it).

#### Slice 5e2 status: merged (PR #45, `c89619ae`)

The internal MCP route's forward hook that step (e) asks for and Slice 5e did not build, on
`migration/slice-5e-groundwork` (`f2c5676d`, with `main` at `09de1ab0` merged). **No behaviour change:** the hook is
taken only while the app writes the store, and no platform write group exists (Slice 5d's `platform-read` serves reads
only). The last review (`dc74a63e`): ready, with 3 low findings; Slice 5e and merge train 2 were merged in after it.

| Piece | Where | Notes |
|---|---|---|
| The hook | `routes/agent-platform-internal.ts` `forward`, wired in `host/agent-platform-host.ts` only in app mode; one argument added in place in `index.ts` | After the route's own steps, in their order: method, the body (`readInternalBody`: the turn still live, its bot and conversation), `requireActive`, the department rule (asked before, told of a success). Node's runtime, which writes the store, is not asked; with no client the call is answered 503 |
| The client | `python-app/platform-mcp.ts`, `internal-call.ts` (`ctx`) | `POST /internal/platform-mcp` under the `s1.` principal. The signed `ctx` is `{turn, principal, run?}`, field by field; the body is the model's `{method, params}` (none for `tools/list`), capped at 2 MiB; the reply is read up to 32 MiB within 150 s, and only a 200 `{result}` that is an MCP result of the method over the platform's tool names is passed on. No capability, session or Vault value is sent, and a call whose parameters hold a held secret (also as JSON text) is answered as a tool error in Node. No request is held in flight |
| A workflow's record | `agent-platform-host.ts` `forwardTool`, `runtime-tools.ts` `workflowCallAgents` | Node reads a `start_workflow` call's steps as the tool does, names the run id and records it with `witnessRun` before forwarding; when the app ran nothing (413, 503, 4xx, 501) or answered a tool error, the record is rewritten with no agent pinned, under which no tick runs a step |
| The app's end | `agentplatform/mcp_route.py` | Refused unread unless the app is the platform's writer and the principal is the server's own (a forwarded principal is refused by the middleware too); claims, body and framing checked; then 501, as the writer RPC: no platform runtime is in the app yet (5f, 5g) |

**Checked:** a black-box golden of 19 turn calls (tools, workflows, every refusal), recorded from the server before the
hook, identical after it with the app off and with the app on and every platform group named; the app served only its
health. 38 of 38 deliberate bugs (26 in Node, 12 in the app), each applied alone, were caught.
Merging Slice 5e's second fix round: this slice leaves `platform-ledger.ts` and `host.ts` as they were.

**Known gaps (for 5f and 5g)**
- **No host question answers a forwarded call:** `recentMessages` (`conversation_context`), SQL for `sql_query` and
  `data_ask` (`/v1/platform-sql-run` still takes only the analytics routes and ticks), connector reads, embeddings and
  Knowledge Base reads. Each needs a request in flight under a group of its own, bound to the call's turn, checking
  `requireActive` and the department rule again.
- **The app's runtime** (5g) must hold the per-turn version pins and taint, create a `start_workflow` run only under
  `ctx.run` (without one, refuse), and answer exactly the shapes Node passes on.
- **A call that outlives 150 s** is answered 504 where TS mode waits; a run answered 500, 502 or 504 stays recorded
  though it may not exist.
- **The record's cap** (10,000 runs) counts runs that were never started too.
- **Held secrets** are looked for as the scrubbers match them, not in folded or split forms.

**Since batch 1 (PR #84):** the record is no longer rewritten as the table above says. A start Node refuses is answered
by Node as a tool error, audited as denied and not forwarded, also under a lost record; a start the app did not run is
forgotten (`forgetRun`). The in-flight window is kept.

#### Slice 5f status: merged (PR #53, `266cdd5c`), not served

On `migration/slice-5f-semantic`, from `migration/slice-5e2-mcp-forward` (`0daed81d`), with merge train 5's
`9b9fd073` merged in; in merge train 6. **Not served:** no
TypeScript production file changes, no module the app runs imports the package, and there is no flag (DECISIONS 81).
LangGraph is an optional extra, `semantic`, that no image installs (DECISIONS 83, 87).

| Piece | Python (`be/app/src/clinicle_app/agentplatform/semantic/`) | TypeScript |
|---|---|---|
| The writing store | `store.py` | `db.ts`'s transaction and statements, `PlatformError`, `principalLabel`; opens an existing database only |
| The run index, roles | `runs.py`, `roles.py` | `semantic/runs.ts`, `roles.ts` |
| The registry | `registry.py`; `profiling.py` (`strategyFor`, `looksLikeTenant`); `analytics/catalog.py` `validate_semantics` | `semantic/registry.ts`, `analytics/profiling.ts`, `analytics/catalog.ts` |
| Questions, answers, conflicts, decisions | `clarifications.py` | `semantic/clarifications.ts` |
| Interpretation | `interpret.py` | `semantic/interpret.ts` |
| Ambiguity detection, the readiness gate | `ambiguity.py`, `readiness.py` | `semantic/ambiguity.ts`, `readiness.ts` |
| The knowledge index, keyword path | `retrieval.py` | `semantic/retrieval.ts` without vectors (DECISIONS 94) |
| The checkpoint saver | `checkpoint.py`: tables `graph_checkpoints_py`, `graph_writes_py`, JSON only (DECISIONS 85, 86) | `semantic/checkpointer.ts` |
| The two graphs | `analytics_graph.py`, `onboarding_graph.py` on LangGraph 1.2.21: the same nodes, edges, interrupts, durability, retry, limits and waits | `semantic/analytics-graph.ts`, `onboarding-graph.ts` on LangGraph 1.7.5 |
| Schemas, sentences | `schemas.py`; `analytics/zod.py`, `analytics/language.py` | the zod schemas; `analytics/language.ts` |

Injected, never ported here: the audit log, the held-secret scrub (Node's), the SQL connections, discovery, profiling,
the metadata agent, the analytics engine, the models, and `service.ts`'s wiring.

**How it was checked** (synthetic data, scratch databases)

| Check | Result |
|---|---|
| `test_semantic_replay.py`: Node's semantic tests (48 layers) and a fuzz of 24 seeds and 5 scripted scenarios, recorded and replayed: every call to what is not ported with its arguments, every answer and refusal, every row of the semantic tables, each waiting thread's state and interrupts, the checkpoints saved at each call | 75 databases, about 11,000 operations, no difference (DECISIONS 88) |
| Functions: 12,000 explanations, 6,000 columns, 4,000 names, 6,000 catalogs, 4,000 definitions, 6,000 saver operations | No difference |
| 113 deliberate bugs in the new modules, each alone in a copy of the package; the 71 of the earlier part | All caught. `test_semantic_replay.py` takes 16 to 27 minutes on this Mac with them; CI's Python job now allows 150 for the whole suite (DECISIONS 88) |
| `test_semantic_graphs.py`: nothing sent with tracing asked for; the serialiser reads data only; the saver keeps to its tables; each graph's durability and limit are the TypeScript's; the app that serves loads no LangGraph | Passes; the first two also shown on the replayed flows, with a control that does send |

The recursion limits (60, 200) are reached by no flow, so they are compared with the TypeScript's text. Not replayed:
layers with an embedding model, and the rest of two recovery tests from where they put their own code inside the
readiness gate.

**Cost** (this Mac, median of 7): the app imports in 339 ms at 60 MiB peak; with both graphs 509 ms at 93 MiB. Nothing
that serves imports them.

**Independent review** (of `c02c3cbd`): one medium and two low findings. Medium: four places where a held value is
masked (a compile error sent back to the planner, an example's question, a document's version, an asked question)
could be removed with every test still passing, though the code matched the TypeScript. A scripted scenario now sends
a held value through each, and a planted bug removes each mask and is caught. Low: orjson's advisory (below), and the
CI timeout (DECISIONS 88). The second review, of `101145de`, found it ready.

**Open questions**
- orjson 3.11.5 has GHSA-hx9q-6w63-j58v; the fixed versions add MPL-2.0. The pin waits for the user's decision
  (DECISIONS 83). **Since batch 1 (PR #84):** moved to 3.13.0; the licence was accepted by the lead on the owner's
  delegation, for the owner to confirm (DECISIONS 123).
- Who calls `create_tables`, and how a restored backup fails Python's waits.
- Found in TypeScript, ported as it is: see [BLOCKERS](../../../docs/migration/BLOCKERS.md), row 5f.

**For 5g:** port or ask `service.ts`'s wiring; ask the held-secret scrub of Node; the vector queue (5i) or no embedding
model. 5f touches nothing of Settings -> Databases or the Vault: the rebinding by connection name that Slice 5e's
review noted is as it was.

### Slice 6: Data protection policy and audit writer

- **Change:** the audit writer moves to Python, so the hash chain has one writer.
- **Handover:** Node stops writing and Python continues from the last `seq` and `prev`.
- **Acceptance:** the chain is continuous and the syslog anchors are continuous.

#### Slice 6a status: merged (PR #23, `607251ba`)

Branch `migration/slice-6a-audit`, on `main` (`4656fb59`).

The first of Slice 6's steps ([spec](../../../docs/migration/specs/slice-6-data-protection-audit.md), recommendation C,
DECISIONS 31): the audit writer ported to Python byte for byte, and a chain verifier. **No Node change, nothing served,
nothing writes the live chain from Python:** the chain stays in Node (D1), with today's defects ported as they are (D5)
and no data-format bump (D7).

**What was built**

| Piece | Where | Notes |
|---|---|---|
| The writer | `be/app/src/clinicle_app/dataprotection/audit.py` (`last_entry`, the writer) | Node's `outboundAuditLog` row for row: the same bytes, `seq` and SHA-256 `prev`, the same rotation to `.1` (one kept; see **Since** below), the same anchors, the same tail reading after a torn line. Thread-safe within one process (a lock); two processes on one file fork the chain, as two Node writers would (6c, if ever, needs the spec's flock) |
| The verifier | `audit.py` `verify_chain`; command `be/app/scripts/verify_audit_chain.py` | Three verdicts: **intact** (exit 0) only when every row was checked and every anchor Node would have sent from the first anchored line on was given and agrees; **broken** (exit 1) when something provably contradicts the chain; **cannot be fully verified** (exit 3) otherwise; exit 2 is usage only. It says how far anchors cover the chain ("intact through seq S; N later rows covered by no anchor", N below 50). Without anchors the best verdict is 3 |
| Numbers | `core/jscompat.py` `js_number` | An integer past the double range becomes an infinity, so JSON writes `null` as Node does (it raised before, and the row was lost); shared by every port |

**How parity was checked**

| Check | Result |
|---|---|
| Rows (`tests/crosslang/test_audit_parity.py`, corpus `audit_corpus.py`) | 521 cases, 44,230 rows, byte-identical to Node's writer, including integers past the double range |
| Round trip (`test_audit_roundtrip.py`) | TS writes, the port continues, TS continues, a rotation inside each leg and one leg starting on a torn tail: one chain |
| Deliberate bugs, writer | 35 planted in the port, each caught |
| Deliberate bugs, verifier | 93 planted in `verify_chain` and 4 in the command (`tests/unit/test_audit_verifier.py`, 100+ synthetic folders), each caught |
| Node's own states | Node's real writer through rotations, restarts, torn tails, unreadable logs, short writes under `RLIMIT_FSIZE`, a disk that fills and frees, power-loss truncation and backup restores: 500 runs (two seeds) gave 0 broken of 1,000 verdicts; 80 random walks gave 0 broken with the folder's own anchors and 0 broken with a second and third folder's anchors interleaved (28 before the last fixes); every fault-free run is intact, with two or more rotations too (`tests/crosslang/test_audit_verifier_node.py`, 81 states and 24 interleaved cases) |
| Independent reviews | Three attack reviews. The first: tampered chains called intact (an edit plus a junk byte, deleted runs, forged restarts, anchors that never failed, missing logs giving 0), a writer that was not thread-safe, anchors with timestamps dropped, a non-UTF-8 anchors file, huge integers. The second: missing anchors never required (forged rows past seq 50 intact), every two-rotation chain unverifiable (so a rewritten one hid among them), a real Node state called broken, the unanchored tail not said, a rebuilt chain intact without anchors, invalid UTF-8 and non-canonical rows counted as checked, quadratic time. The third: a deleted or emptied `.1` intact, other folders' anchors giving false breaks, a restore before the next write broken, a row edit passed as a short write, forged rotations, memory. All fixed |
| Cost | Linear; logs over 16 MiB (Node rotates at 5 MiB) are not read and give 3; a 15 MB adversarial line peaks at 77 MB |
| Everything else | 1,228 pytest; full vitest 2,576 files and 36,684 tests passed (115 skipped); ruff, strict pyright, tsc and oxlint clean; CI's source guards (105 tests) and `pnpm test:packaged-server` pass; `index.ts` unchanged. Checked on macOS |

**Known differences and gaps**
- **Forgery.** Anyone who can run `logger` as the server's user can append anchors. Forged anchors can only add false
  alarms, except that a forger who rewrites rows and appends a burst of periodic anchors up to a forged `rotated`
  anchor, then anchors for the forged rows, can reach "intact"; only the OS-log times of that burst give it away. A
  log-only attacker can always lower "broken" to "cannot be fully verified", as a torn tail plus a restart looks.
- **Other data folders.** Anchors name no folder (BLOCKERS #30), so on a machine with several servers their anchors mix;
  they lower a verdict to 3. One false break remains: this folder's own periodic anchor at a seq is lost and another
  folder's periodic anchor has the same seq. (Outdated since batch 2: see below.)
- **The tail.** Up to 49 rows after the last anchor are covered by no anchor; the command says how many.
- **A cut row between anchors** that a writer went on past reads as "a row between anchors may have been replaced" (3):
  a disk that fills and frees leaves the same bytes as an edit.
- **Node's defects ported as they are** (D5): one rotated generation kept; a torn last line restarts the chain;
  `writeSync` can write a row partly with no error while the chain moves on (BLOCKERS #15-#18, #29).
- `log show --style json` output is reported unreadable; use the default style or `journalctl`.
- CI does not run on this account; checked on macOS.

**Since batch 2 (PR #85),** Node's writer and the port and verifier changed together (BLOCKERS #15 to #20, #29,
#30), so the "No Node change" above and the gaps on other data folders and Node's defects describe the slice as built:

- Twenty rotated logs are kept (about 105 MiB, in backups). A torn last line no longer restarts the chain, a row written
  partly no longer lets the chain move on, and the chain continues from `.1`. Each row is flushed to disk before the
  model call goes on, which blocks Node's event loop for it (median 3.0 ms on macOS; Linux not measured).
- Anchors carry `folder=`, a hash of the folder's path; the verifier's `--other-folder` names another folder.
- Two false breaks remain without any forger (`verify_chain`'s docstring). With anchors that name no folder (older
  servers'): this folder's own periodic anchor at a seq is lost and another folder on the machine sent one at the same
  seq. With a log an older server wrote: a row cut short, a restart, a next write cut to the first 1 to 6 bytes, and
  that same process then writing whole rows.
- New gaps: deleting the whole live log (with no 50th row in it) and restarting can verify intact; once all twenty logs
  are full, removing the oldest and moving `.19` up can pass. The rest:
  [BLOCKERS, Open items](../../../docs/migration/BLOCKERS.md#open-items-after-the-fix-all-batches-2026-11-29).

**Rollback:** nothing uses the port or the verifier; revert the commit (the `js_number` change goes with it).

#### Slice 6b status: merged (PR #49, `abc29d8c`), off by default

On Slice 5b (`12245b00`), which has Slice 6a and the one gate for every shadow comparison.

The second of Slice 6's steps ([spec](../../../docs/migration/specs/slice-6-data-protection-audit.md), step 6b, T7):
the data-protection policy, trust and destination code ported to Python, and the policy's reads and the guard's
decisions **shadowed** as library `policy`. **The guard stays in Node, at the engine boundary, and always uses its own
answer;** the Python reader reads nothing in the app. **PHI reviewer: the user (Q13, DECISIONS 31).**

**What was built**

| Piece | Where | Notes |
|---|---|---|
| The port | `be/app/src/clinicle_app/dataprotection/policy.py`, `trust.py`, `destination.py`, `core/jspath.py` | `parseAdministratorPolicy`, `parseRestriction`, `parsePolicy`, `tighten`, `restrictionOnly`, one read of `policyReader` from what it found (`read_policy`) and the reader itself, `decide`, `authorizeSpeech` over its hops (`authorize_speech`), `destinationOf`, `readAdministratorFile`, `enforcingCodeProtected`, `serverIdentity`, and Node's `path.posix` `dirname`, `normalize` and `join` (audit.py now takes `dirname` from there). Groups are getgroups(2) plus the effective group when missing, as `process.getgroups()` adds it (Python's `os.getgroups()` calls another function on macOS); paths are resolved by libc realpath(3) through ctypes (`realpath$DARWIN_EXTSN`, which libuv calls), which takes each component's case from the volume, where `os.path.realpath` does not |
| What Node shows | `be/ai/server/data-protection/policy-shadow.ts`, called from `policy.ts` (each read) and `guard.ts` (each decision, the Knowledge Base text guard's own included) | A read: the administrator file's trust and text, whether it was the override, the enforcing code's protection (without its path), the data-folder file's state and text, the restriction kept from before, and the policy, change and kept restriction it gave. A decision: the policy, purpose, instance, the entry as only its `driver`, `displayName` and the URL `destinationOf` reads rebuilt from what it reads of it (`protocol//host/`, a blob URL's inner origin, `x:` for any URL with an opaque origin, `""` for one that does not parse; under its own key), the model, and what `destinationOf` and `decide` answered. Inside the guarded call only the room check and the projection run; serialising and the held checks run on the next turn, so neither the answer nor the audit row's `at` waits on them |
| The held-secret gate | `policy-shadow.ts`, through the one gate (`shadowRoom`, `shadowed(…, held)`) | Skipped and counted: a decision whose URL holds `@` (a user name or password in any reading, the scheme-less `user:pw@host` included); whose host to be sent is not as the URL writes it (lower-cased, made punycode, percent-decoded or otherwise rewritten by URL parsing, so a held value in it would match no check) while any secret is held or the URL shows a credential's shape; whose instance, model, driver or display name, or a pinned or approved instance's name in its policy, holds `@`, `://`, `?` or `#`; whose policy pins an origin while any secret is held (a pinned origin's host is lower-case or punycode, as URL parsing writes it, so a held value in it matches no check); where its instance, model, driver, display name or rebuilt URL holds a held secret or a credential's shape, in its text or any part `new URL` gives it; or where the policy's pinned and approved names and pinned origins, checked as one text, do. A recording is skipped for any such hop or policy. A read with the administrator file's text is skipped while any secret is held, whatever the text says. "Held" includes a scrubber that cannot say what it holds. A read is skipped when either file's text or the restriction kept from before, a string JSON.parse decodes from them (read on past any point it refuses, checked joined) or an origin as URL parsing reads it (origins are the only strings the port parses as URLs) holds a held secret or a credential's shape; when a string, or the text as written (a quote ending a URL there, for what malformed text holds outside any string), holds `@` or a URL with a path, query or fragment; or when an origin is more than a scheme and host. A model that is not a string is skipped; a read whose files hold more than 256 K units is dropped. Verdicts are remembered by SHA-256 digest while the held secrets stay the same. All of it runs on the next turn, on the copy that is sent (the host check also reads the raw URL, which stays in Node). The trust port looks libc up on first use, not at import |
| The app's comparison | `be/app/src/clinicle_app/shadow.py` `compare_policy` | Differs on `policy`, `fingerprint`, `change`, `kept`, `destination`, `decision` or `instance` (a recording's audit row); off the event loop, four at a time, one more refused as busy |

**Merge with `main` (2026-11-26): what PR #33 added to data protection** ([DECISIONS 48 and 49](../../../docs/migration/DECISIONS.md))

| Added by PR #33 | How 6b handles it |
|---|---|
| The `speech` purpose and allowance: local-only by default and while a policy file is unreadable or untrusted; set by the administrator file, only lowered by the data-folder file, held to local-only while the enforcing code is unprotected | Ported (`policy.py`), compared with every read |
| `decide` looks its allowance up by purpose; an unknown purpose has none (before, it was judged as a conversation) | Ported, unknown purposes included |
| The administrator file's `documents` block (`retentionDays` 1 to 3650, `sandbox` only `false`), kept through tightening, an unusable data-folder file and unprotected code, dropped from an untrusted file | Ported (`zodlike.literal` takes a boolean), compared with every read |
| `speech-local` sends to its configured URL: local on loopback | Ported (`destination.py`) |
| `speechHops` and `authorizeSpeech`: every hop judged, one `speech/transcribe` audit row | Hops built in Node only; the aggregation ported (`authorize_speech`) and compared as one `speech` comparison; a hop with `@` skips it, counted; `guard.ts` keeps `main`'s row writer (`writeRow`) under the shadow's `decideFor` |
| The speech status's and Test's per-hop `decide` calls | Compared as `decide` calls, like any other |
| The audit row's `transcribe` call | The audit port writes records as given; its parity corpus now holds these rows |
| Consumers of the policy (`documents-config.ts`, `describeStt`'s first refused hop, `routes/speech.ts`), the refusal wording "recordings" | Node only: neither compared nor counted |

**How parity was checked** (rerun after the merge)

| Check | Result |
|---|---|
| T7 (`tests/crosslang/test_policy_parity.py`, Node's own functions through `policy_driver.ts`) | 0 differences: 20,000 policy files through both parsers (40,000 answers: BOM, versions, strict keys, 128/129-unit ids in astral text, the origin refine, escapes, broken JSON, 200/201 items, `speech` and `documents` blocks), 10,000 `tighten`, 20,724 `destinationOf` (loopback spellings and lookalikes, IPv6, percent-encoded and full-width hosts, blob, backslashes, ports, user info, lone surrogates, `-cloud` and `/cloud` models, every JavaScript space in display names, odd values), 30,000 `decide` and 10,000 `decide` over `destinationOf`'s own answers, every purpose and unknown ones; 10,000 `authorizeSpeech` over the hops Node builds (the decision and the row's instance and destination, every reason, each hop and Fish Audio); 8,256 `readAdministratorFile` and 3,648 `enforcingCodeProtected` over 24 folder trees (modes, symlinks, world-writable symlinks, case variants, `..`, NFD names, loops, NULs, lone surrogates) for eight identities; `serverIdentity` against this process's own; 2,608 `policyReader` reads with the changes they report over files that change between reads; 2,035 `dirname` and `join` |
| The rebuilt URL | `destinationOf` of the URL the shadow sends equals Node's own answer for the raw one on 28,795 entries; 1,929 with `@` held back. No URL in any comparison carries a path, query, fragment or user name |
| The comparisons Node would send | Every one the shadow would send during those reads and the guard's own decisions and recordings, checked by the app's `compare_policy`: 21,000 sent (12,208 reads, 6,569 decisions, 2,223 recordings), 0 differ, 808 held back |
| Deliberate bugs | 54 in the port (`policy_mutants.py`: parsing, limits, tightening, the reader, decisions, speech and documents, destinations, trust, paths), each caught. Before the merge, the review's 19 port mutants were each caught by the parity corpus or, for the root folder and the effective group, by `tests/unit/test_policy_trust.py`, and its 22 Node mutants and 5 more by `policy-shadow.test.ts` |
| Driver-level contract (`tests/contract/test_policy_shadow_contract.py`) | The real app through the server's python-app module and shadow client: 1,654 decisions and recordings, 3,187 comparisons, 0 differ, 0 failed or dropped, 121 skipped, the app's count the client's, the decisions those of a run with no shadow, nothing logged with content |
| The real server, black box | `OMB_PYTHON_SHADOW=policy`, the default policy and an untrusted administrator file, a recording and the speech Test among the requests: 1,159 and 1,191 compared, 0 differ, 0 failed (242 and 208 dropped with every slot busy; the counts vary by run); answers and audit rows identical to the same script with the shadow off; the URL with credentials never sent; no file text, URL (the speech paths included), key or engine name in the shadow's log lines, and no more of them anywhere in the log than without the shadow |
| Cost (Node's event loop), measured before the merge | Shadow off: a guarded decision (read and decide) 33-35 µs before and after the change (no difference). Shadow on, inside the guarded call: p50 0.026 ms, p95 0.05 ms, as with it off; in the review's worst case (a 200 K-unit policy of `"a:b"` strings changed every read, 200 held forms) 0.82 ms, Node's own read of the file (0.84 ms with the shadow off), where it took 75 ms. On the loop after the call: 0.12-0.13 ms a decision; the worst case 18 ms per changed read (91 ms before), its held check 5-7 ms (79-87 ms before). The 18 ms worst case per changed read is low by up to about what the later checks add: see **Since** below |
| Independent review, before the merge | No high-severity finding. Five fixed: URLs crossed whole (now rebuilt), names unchecked for credential shapes, the held check inside the guarded call and parsing every string as a URL, libc looked up at import, surviving mutants. The merge and the speech additions were not reviewed when this was written (later review rounds: PR #49) |
| Gates after the merge, targeted (the full suites are the lead's, not yet run) | pytest: the policy, audit, announcements, Knowledge Base write and ask-function, speech-default and grants parity files, 192 passed; the policy contract with the shadow's unit tests, 192 passed. Vitest (data protection, the shadow client, the speech route and settings, the documents settings): 225 passed. `pnpm typecheck`, `pnpm lint`, ruff and pyright pass; `be/ai/server/index.ts` is as `main` has it |

**Verification (2026-11-26):** the slice is reviewed and verified (on `76cdcd7c`). The verification's small findings are fixed: a
URL with an opaque origin crosses as `x:`, so neither its scheme nor its host does; a held or credential-shaped host in
`config.baseUrl` is tested; and a call given room whose next turn has not come when the shadow is taken away (the app
stopping) is counted dropped (`shadowLater` in `shadow-hook.ts`).

**Second review (2026-11-27, on `0a36eb9c`), fixed:** a held value in a URL's host crossed lower-cased or as punycode,
since only the rebuilt URL was checked (medium); a read's text was checked for held values only, not for credential
shapes or URL paths, queries and user names, and neither was the kept restriction or a decision's policy; a label could
hold a URL (both low). Failing-first tests in `policy-shadow.test.ts` and 17 planted mutants of the new checks, each
caught. The check of one changed 256 K-unit policy text was given here as 2-7 ms; the third review's figure below replaces
that.
Reruns: the policy unit, parity and contract pytest files, 84 passed; the driver-level contract, 3,159 compared, 0
differ, 149 skipped (121 before); the real server, 1,191 and 1,244 compared, none differ.

**Third review (2026-11-27, on `15202f32`), fixed:** a held value in a pinned origin's host still crossed lower-cased or
as punycode, in the administrator file's text and the policy's pinned instances (medium). The fix is a rule that skips, not
a matcher: while any secret is held, a read with the administrator file's text and every decision or recording whose policy
pins an origin are counted skipped. Also: a pinned or approved instance's name with URL syntax crossed with every decision,
and `@` and URLs in malformed policy text outside any string were not looked for (both low). Failing-first tests; 17
planted mutants of the new checks, each caught. Two earlier tests that show an administrator file with a scrubber
registered keep every expectation, with the scrubber saying nothing is held, so they still reach the text checks behind the
new rule. Cost of the check of one changed policy text of 256 K units, on the turn after the read (Node alone, medians of
9, load about 3, one synthetic scrubber): a file full of origins is the worst, 39 ms with about 10,000 origins and nothing
held and 47 ms (50 ms at most) for a data-folder file of them while a value is held; other crafted texts 0.4-10 ms
(10-18 ms for about 16,000 origins of two characters); a file of one long string about 3 ms; an administrator file while a value
is held is held back at once (under 0.1 ms). The cap bounds it, and a verdict is remembered until the text or the held
values change. Reruns: the policy unit, parity and contract pytest files, 84 passed; T7's comparisons Node would send,
20,493 sent, 0 differ, 1,315 held back (1,137 before: the check of the text as written also holds back a text with a
backslash escape right after a URL's host, which costs a comparison); the driver-level contract, 3,159 compared, 0
differ, 149 skipped (as before); the real server, 1,133 and 1,195 compared, none differ. `policy-shadow.test.ts`, the
rest of `data-protection`, the speech route and settings, the documents settings and the shadow client: 235 passed;
`pnpm typecheck`, `pnpm lint`, ruff and pyright pass. Not yet independently re-reviewed.

**Known differences and gaps**
- For the PHI reviewer: the policy shadow sends instance ids, model names, drivers and display names as they are unless
  the checks above hold them back, and a policy file's other text; free text in them, a person's name or a record number
  say, is not recognised and crosses. Synthetic data only.
- While a secret is held, a URL whose host is written with capitals or non-ASCII letters is skipped, not compared; the
  port's reading of such hosts is covered by T7.
- While a secret is held (the email password or a Vault value is enough), an administrator policy's reads are not
  compared, nor are the decisions and recordings under one that pins an origin: all are counted skipped.
- For the PHI reviewer: a host already written in lower case or punycode, in an engine's URL under a policy that pins no
  origin, or any lower-cased copy in the data-folder file, matches no held-value check and crosses as free text does.
- Only reads and decisions are compared; the trust checks run only in T7, since the app must not read the
  administrator file or vouch for the enforcing code itself (the spec's "not safe").
- A read is shown on every read; past eight in flight they are dropped and counted, as for every library.
- CI does not run on this account; checked on macOS (getgroups and realpath differ elsewhere).

**Since batch 1 (PR #84):** the figures above were measured before three later checks. While a value is held, later
checks add to the turn after the call (no decision waits on it): the check across a list of texts about 5 to 22 ms
median for inputs of many short texts or lists near the 256 KiB cap (1, 30 and 200 held forms; 50 ms at most), and the
check for a held value spelled another way up to about 33 ms more on text not seen before and 13 ms on a repeated
comparison. The 18 ms worst case per changed read is low by up to about that much. The figures above are for small
inputs. A 5.5 MB answer input (cap 8 MiB) holds the Node loop about 0.5 s with 1 held value, 0.6 s with 30 and 1.2 to
1.4 s with 200 (0.15, 0.19 and 0.45 to 0.6 s before these checks); only with `OMB_PYTHON_SHADOW` set.

**Rollback:** take `policy` out of `OMB_PYTHON_SHADOW`; with it out, the reader and guard do what they did.

### Slice 7: Automation (routines, webhooks, app triggers, waits)

- **Ownership moves:** `routines.json`, `webhooks.json`, `app-triggers.json`, `waits.json` and the 8800 listener move to Python. Turn starts call Node.
- **Acceptance:**
  - Clock-controlled scenarios match.
  - No double-firing across a TS→Python restart.
  - `moveFreeze` is honoured.
- **App triggers (Slice 7f, DECISIONS 31 and 90):** `app-triggers.json` moves behind `automation-app-events`; the
  connected-apps service's token, its long-poll and reconciliation stay in Node, which acks only the cursor the owner
  saved.

#### Slice 7a status: merged (PR #26, `60b6bd04`)

Branch `migration/slice-7a-tick`, on the coexistence hardening (PR #24).

The first of Slice 7's steps ([spec](../../../docs/migration/specs/slice-7-automation.md), step a): the routine
scheduler's tick decisions **shadowed** as library `tick`. Nothing is served and nothing moves; Node always uses its own
answer.

**What was built**

| Piece | Where | Notes |
|---|---|---|
| What Node shows | `be/ai/server/routine-tick-shadow.ts`, `routines.ts` | While `tick` is shadowed, recording wrappers note each decision of the constructor's recovery, the startup runs and every tick (which routines are due; starts, skips, time limits, cancels and deferrals, in order; the alert a failure carries), with the rows they read and the manager's own clock reads. The wrappers keep `this`, arguments, return objects, sync throws and the `ticking` guard; a fault in recording counts the decision skipped and runs it unshadowed. Nothing records when the shadow is off, and nothing records when the app has no room (`shadowRoom`) |
| Start-up and restarts | `index.ts` (`createPythonApp` moved before the `RoutineManager`, the line count unchanged), `python-app/shadow.ts` | Structured comparisons made while the app starts or restarts are held (8 a library, 8 MiB, 30 s) and sent one at a time once it is ready, so the recovery after a restart is compared; what expires is counted dropped |
| The port | `be/app/src/clinicle_app/routines/scheduler.py`, `shadow.py` | Replays each decision and compares type-strictly (a bool is never a number; NaN or infinity never equals null) |
| Privacy | `routine-tick-shadow.ts` | The input carries no prompt, name, error or attention text and no bot, thread or delivery id; it carries schedules, engine names, the local zone and run ids. Labels are redacted with the unshadowed redaction, so `tick` asks the `redact` shadow nothing |

**How parity was checked**

| Check | Result |
|---|---|
| Recorded states (`tests/crosslang/test_tick_parity.py`, `tick_states.ts`) | 3,000 states, 25,256 decisions shown, 25,112 compared alike, 0 differ (skipped: 62 clock, 45 detached, 37 thrown); every state identical with the shadow off, moving clocks included; 19 targeted states (the no-start turn-off, `endsAt` boundaries, 40 routines queued at once) all alike |
| The driver (`tests/contract/test_tick_shadow_contract.py`) | 1,303 compared, 0 differed |
| The real server | 655 ticks compared, 0 differed; a restart over a running run and a routine 13 h late: recovery, startup and catch-up compared, 0 differed; the app SIGKILLed and a run started while it was down: 2 compared after it came back, 0 differed |
| Deliberate bugs | The port's 28 and the wrappers' 10 from the first review, the hold's and the recorder's from the second: every one not judged equivalent is caught |
| Independent reviews | Two. The first: restarts never compared on a real server, Python `==` hiding bool/int differences, the cost paid before knowing a comparison could be sent, the recorder asking the `redact` shadow, unguarded recorder setup, the alert not compared. The second: the hold's wait could give up, a timer's clock reads widened a segment, a test that passed by order, a recorder kept alive while checks ran. All fixed |
| Cost on Node's loop | A quiet tick at 200 routines: 0.34 ms off, 2.3 ms recording, 0.24 ms with the app down; 5.9 ms with the app ready at 200 routines and 2,000 runs, 8.5 ms at 1,000; a busy tick about 3-5 ms more per started run |
| Everything else | 989 pytest; full vitest 2,578 files and 36,764 tests passed (115 skipped); ruff, strict pyright, tsc and oxlint clean; CI's source guards (105 tests) and `pnpm test:packaged-server` pass; `index.ts` keeps its line count. Checked on macOS |

**Known differences and gaps**
- **Boot order** (with `OMB_PYTHON_APP=1` only): the app is created before the `RoutineManager`, so a refused start (a
  live earlier app, an unreadable `child.json`) now happens before restart recovery writes anything, and `bootedAt` can
  be up to about 6 s later.
- **Coverage:** on the real server 265 of 920 ticks were dropped at the 8-in-flight cap while comparisons ran; nothing
  differed among those compared.
- The hold applies to every structured library, not only `tick` (Slice 5b reworks it into one gate).
- CI does not run on this account; checked on macOS.

**Rollback:** take `tick` out of `OMB_PYTHON_SHADOW`.

#### Slice 7b status: merged (PR #50, `acbbdf47`), off by default

Built on Slice 5b (`12245b00`); then merged with `main` (`09de1ab0`) and Slice 6b (`0a36eb9c`).

**Second review (2026-11-27, on `f57e3300`), fixed,** after merging Slice 6b's `15202f32` (with `main` `7c5fe2cd`): one
filter path over a long list still added 10 to 20 ms inside the decision, each item costing one unit of the budget
(medium; list places are now charged, DECISIONS 55); a connected account's or remote trigger's id inside an app event's
data shown whole crossed (low). Failing-first tests, 15 planted mutants of the new checks and the earlier 18 of the
shadow's Node side, each caught. Rerun: the admit and policy unit, parity and contract pytest files, 102 passed, with
the recorded-state, driver-level and secret counts below unchanged (the real server: 79 compared, 1 dropped).

**Third review (2026-11-27, on `b798b8df`), fixed,** after merging Slice 6b's `33b87cbc`: ten paths over deep object
chains in a list still added about 6.5 ms inside the decision, past the 1 to 3 ms recorded (medium; the budget is now
64 Ki units and a step into an object is charged more, DECISIONS 55, measured values under "Cost on Node's loop"). A
failing-first test of that case and a case in `admit_cost.ts`. Test sizes that pin the budget follow it down to a
quarter; one more test pins that app data shown whole past the cap is never serialised, which the smaller budget left
the older payload test no longer reaching. The low finding (listing the keys of a very wide object) stands as a known gap.
Reruns: the policy and admit unit, parity and contract pytest files, 102 passed (recorded states 3,600, 75,106 decisions,
1,309 held and none differing, as before the smaller budget; driver level 3,762 compared, 60 skipped; the real server 78
compared, 1 dropped; the 37 port and 22 recorder bugs caught); the admit shadow's vitest with webhooks, app triggers,
waits, the shadow client, data protection and the routine shadow, 271 passed; 11 planted mutants of the new budget and
the earlier 33 of the shadow's Node side, each caught; `pnpm typecheck`, `pnpm lint`, ruff and pyright pass. Not yet
independently re-reviewed.

The second of Slice 7's steps ([spec](../../../docs/migration/specs/slice-7-automation.md), step b): webhook admission,
app-event batches and wait settling **shadowed** as library `admit`. Nothing is served and nothing moves; Node always
uses its own answer. **It shows webhook payloads and app-event data to the Python app while a filter reads them: demo
workspace and synthetic data only.**

**What was built**

| Piece | Where | Notes |
|---|---|---|
| What Node shows | `be/ai/server/automation-admit-shadow.ts`; `webhooks.ts`, `app-triggers.ts`, `waits.ts` | Recorders for `WebhookManager.admit`, `AppTriggerManager.receive` (each batch: `handle` of each event, the in-memory failure count, the cursor) and `WaitManager.settle`. Each decision is shown with what it read (a trigger's switches, event types, payload filter and limit, its delivery receipts, room posts in flight and rate times; an automation's switch, app, filter and counters; a wait's kind and times and the probes' verdicts) and, in order, each callback it asked with the answer (`botState`, `findRun`, `pendingRuns`, `receipt`, `merge` with the merge's own measure, `pending`, `enqueue`, `post`) and each attempt, save, frame, follow-up and card. Every id is a small number. The managers' options are swapped for recording ones only while a decision runs, as 7a's are; a method the recorder does not wrap is bound to the manager's own options |
| The gate | the same, `shadow-hook.ts`, `python-app/shadow.ts` | `shadowRoom("admit")` first (off: one check, no recorder built). Inside the decision only the projection and one `JSON.stringify` run; parsing, the held checks, counting and sending run on the next turn (`shadowLater`, Slice 6b's), through `shadowed(..., held)`: a hook taken away before then (the app stopping) is never shown the call and counts it dropped (`settled()` waits that turn). A comparison past 256 KiB is counted dropped (one whose texts alone pass it is not serialised), and so is one whose projection spends its budget inside the decision (DECISIONS 55). A recorder that cannot be made, or fails, counts the decision skipped and gives the manager its own options back |
| The port | `be/app/src/clinicle_app/automation/` (`webhooks.py`, `app_events.py`, `waits.py`, `replay.py`), `shadow.py` | Replays each decision in lockstep with the recorded calls, with JavaScript's lower-casing (Node's case table), trimming, `String()`, `JSON.stringify`, ASCII `\d`, `Math.round`, `Math.max`/`min` and `2 **`; off the event loop, 8 at once |
| Privacy | `automation-admit-shadow.ts` | No secret, hash, sealed copy, webhook key or broker token is read into an input. Of a payload only what its filter's paths read is sent (a list on the way keeps its places; the rest is `null` or `{}`); of an app event's data only the fields the set filter keys name, and all of it only for a `text` filter; an event name only while event types are set. Skipped and counted: a comparison holding `whsec_` in any case, the delivery's own secret with or without that mark (case-insensitively), a text of 12 or more characters that is a part of that secret, a held secret as it is or lower-cased (and app data as JSON), or any run of 32 or more base64url characters (which covers other webhooks' unmarked secrets and webhook ids without unsealing anything); and one whose payload, event name, filter or event data holds an endpoint id, this webhook's id, this delivery's or batch event's id, a trigger's, connected account's or remote trigger's id (an app batch's data, shown whole under a `text` filter, among them; one of eight characters or more anywhere in a text), or (as a whole text) an earlier delivery's id of the endpoint |

**How parity was checked**

| Check | Result |
|---|---|
| Recorded states (`tests/crosslang/test_admit_parity.py`, `admit_states.ts`) | 3,600 states, 75,106 decisions shown (61,439 webhook, 7,043 app batches, 6,624 wait checks), none differing; 6 app batches skipped `thrown` (an event poisoned by an error text the shadow does not show); 1,309 not shown, counted held; every state identical with the shadow off. The 32-character run rule skips none of these that another check does not (1,309 with and without it) |
| Deliberate bugs | The port's 37 and the recorders' 22 (leaks, wrong answers, a lost `this`, a swallowed throw, a callback called twice, an unmeasured merge, a filtered value or a text filter's data not kept) each caught. Three more port mutants were dropped as equivalent: the rate list kept on a 429 (a full list is never older than its window), the filter read for the person's Run now (no filter is shown for it), and expiry at the check instant (a due wait always has a verdict) |
| Driver level (`tests/contract/test_admit_shadow_contract.py`) | 3,762 compared over the real app socket, 0 differed, 0 dropped, 0 failed, 60 skipped; the app's count equal |
| The real server | Webhooks on its own port (202, 401, 409, 413, 429; duplicates, filters, event types, the pending and rate limits), app events through the connected-apps service's own code with a fake Composio, waits fired, gone, expired and followed up: 78 or 79 compared, 0 differed, 0 failed, 0 skipped, 1 dropped (traced: queued while the setup launch's app was still starting, dropped as that server stopped); no secret, token, name, prompt or label in the log |
| Secrets (`be/ai/server/automation-admit-shadow.test.ts`) | The real `WebhookManager`, its `webhooks.json` and `webhook-key`, its receiver and the shadow client: no secret (marked or not), hash, sealed copy, key, endpoint, webhook or delivery id, unfiltered field, nor a held secret, in any byte sent; the 7 deliveries carrying one under a filtered field or as the event name were skipped |
| Cost on Node's loop | Measured 2026-11-27 with the 64 Ki budget on a shared Mac at load 3 to 5. **The shadow's own work, timed directly** (opening the recorder and `decided`, then the next turn with a hook that only runs the held check; 41 rounds), at the most that fits each of 25 payload shapes (chains of objects 1 to 99 deep under one or ten paths, lists, numbers, texts, indexes): inside the decision at most 1.7 ms median (ten paths over 38 items of ten 28-deep chains, 64 KB: 1.4, and 1.6 with 30 held forms; at 256 Ki the most that fitted, 151 items and 255 KB, took 7.1, 12 at most), 2.1 ms in the slowest round but for one of 6.3; payloads of 255 KB past the budget, at most 1.6 ms median; the next turn at most 2.1 ms median with nothing held, and up to 13 ms (20 at most) with 30 held forms. App events: a named field's list of 1,900 values 0.1 ms or less inside, 0.2 on the next turn (2 with held forms); data of 20,000 keys under a field filter 1.3 to 1.6 ms inside; of 55,000 keys (the most that fits) 4.3 to 5.1 ms, 3.9 of it listing the keys; data shown whole under a `text` filter, 80,000 empty lists, about 1 ms inside and 3.4 to 3.9 on the next turn (7.3 at most). **Through the managers** (`tests/crosslang/admit_cost.ts`, 300 rounds, the server's shadow client; off and on take turns, and the managers' own work, up to 22 ms a delivery, varies so that differences of 3 ms either way are noise), added inside / with the next turn, with a held secret registered in brackets: a webhook delivery 0.1 / 0.2 (0.2 / 1.2); a 200 KiB payload its filter reads, now dropped, about 0; one path over 85,000 items (dropped) about 0; one path over 2,000 items 0.5 / 0.8 (0.6 / 0.9); ten paths over 38 items of deep chains 1.9 / 5.7 (2.5 / 9.5), over 150 items (dropped) 1.1 / 1.2 (1.5 / 1.5), where the 256 Ki budget measured 7.6 / 22.9 (7.6 / 36.5); an app-event batch of 8 and a check of 50 waits, under 0.1 / about 0.2 (their held runs were within the noise) |

**Known differences and gaps**
- **Patient data:** payloads and event data are shown while a filter reads them; `OMB_PYTHON_SHADOW` is for the demo
  workspace only.
- Another webhook's secret in a payload is caught by its `whsec_` mark or as a run of 32 or more base64url characters:
  Node keeps other webhooks' secrets sealed, and the recorder unseals none. A secret split by other characters is not,
  nor one split across fields, items or keys. Of the delivery's own, a text that is nothing but a part of it is held from
  12 characters on (DECISIONS 56): a shorter part passes, and so does a part with other characters around it unless
  another rule catches that text.
- A projection stops at 64 Ki units (one for each node and path it reads and each character it keeps, 31 for each
  place in a list, charged for the whole list before it is walked, and 4 more for each step into a payload's object; one
  budget a decision), and that comparison is counted dropped. A payload or event data with more than about 2,000 list
  places, 10,000 object steps or 64 Ki characters of text under its filter's paths, or many paths over many items,
  reaches it with a body under 256 KiB, so larger payloads are not compared.
- With values held, the check on the next turn of the most that fits takes up to about 13 ms (30 synthetic forms,
  measured before the later checks: see **Since** below).
  App data shown whole under a `text` filter is not budgeted: only the 256 KiB cap bounds it.
- The budget does not bound listing an object's keys: the second review's probe measured 44 to 49 ms added for an app
  event's data of 500,000 keys, listed before the budget stops (and 4 to 5 ms for 55,000 keys, which fit). Whether the
  broker ever sends such data is unverified.
- The run rule also skips any comparison with a long token, hash or dashed UUID in a filtered value, a filter or an app
  event's shown data. On the synthetic corpus it skips nothing the other checks do not; real traffic will skip more.
- An id shorter than eight characters is looked for only as a whole text.
- A notice's text is not compared beyond its status and an expiry's hours; a fired or stopped notice names the wait.
- An error a callback throws is shown only when it is one of the routine manager's three fixed texts; a batch whose
  poisoned event needs another text is skipped (`thrown`).
- CI does not run on this account; checked on macOS.

**Since batch 1 (PR #84):** the cost figures recorded above, up to about 13 ms (20 at most) with 30 held forms, were
measured before three later checks. The search for part of the delivery's secret (12 or more characters in a row, now
anywhere inside a text) and for secrets split across fields adds about 7 to 8 ms on 200 KB of texts with nothing or one
value held, 12 ms with 30 held forms and 33 ms with 200, and nothing measurable on a small decision; while a value is
held, the check across a list of texts adds about 5 to 22 ms median, 50 at most, and the check for a held value spelled
another way up to about 33 ms on text not seen before. The figures above are for small inputs. A 5.5 MB answer input
(cap 8 MiB) holds the Node loop about 0.5 s with 1 held value, 0.6 s with 30 and 1.2 to 1.4 s with 200 (0.15, 0.19 and
0.45 to 0.6 s before these checks); only with `OMB_PYTHON_SHADOW` set.

**Rollback:** take `admit` out of `OMB_PYTHON_SHADOW`.

#### Slice 7c status: merged (PR #40, `9e9588b7`), off by default

Built on `main` at `73cfa94f`; merged by PR #40. The third of Slice 7's steps ([spec](../../../docs/migration/specs/slice-7-automation.md), step c):
the automation reads **served** by the Python app behind the group `automation-read`. Node keeps the routines, runs
and webhooks in memory and stays their only writer; the app reads no file of them.

**What was built**

| Piece | Where | Notes |
|---|---|---|
| The route group | `python-app/groups.ts` | `automation-read`: GET only, on `/api/routines`, `/api/routines/wake` and `/api/webhooks`; no body, 10 s, falls back to the TypeScript handlers while the app is down. HEAD, every write and `GET /api/webhooks/<id>/address` (it hands out the secret) stay in Node |
| The host question | `python-app/host.ts`, `core/host.py` | `/v1/auto-state`, answered only for an `automation-read` request and taking nothing: Node picks the state from the request's path. The routine list gets every routine (cloned as `listRoutines` starts, the installed package left out) and run in the manager's order, its clock and platform, and the reader's view from the same synchronous read: `routineVisible` of each routine and run, which of the threads they name the view hides, and `filtersThreads`. The wake hold gets the due projections and the horizon, or only `frozen`. The webhook list gets the manager's public list, the attempts, the listener's status, and `webhookVisible` of each webhook with `everything` |
| The manager | `routines.ts`, `routine-due.ts` | `readState()` and `wakeState()`; the due projections exported. A run `listRuns` cannot copy (hand-edited `denials`) is named with what it threw (`uncloned`), and the app answers that 500 only when the list takes it. An infinity (a hand-edited `1e400`) crosses the socket as `1e400`, not `null` (`automationStateJson`) |
| The ports | `be/app/src/clinicle_app/automation/` | `routineWithHealth` (failure streak, the week's outcomes, the foreign-path warning with V8's regexes and TypeErrors), `listRuns`, `appRunWindow`, `routineRunsFor`, `routineForViewer`, the threads part of `routineRunVisible`, the webhook list's filter; the wake hold through `routines/due.py`. One thread hop per request, in the report routes' slots (`core/reports.py`, DECISIONS 37: 2 built at once across records, usage, traces and these). The reply's values and key order are what count: Node parses it and writes the bytes with its own JSON.stringify |
| `index.ts` | one line edited in place | the host's `automation` sources; line count unchanged |

**How parity was checked**

| Check | Result |
|---|---|
| Node's own reads vs the port (`tests/crosslang/test_automation_parity.py`, `automation_driver.ts`) | Through the real host socket: 28,805 asks over 2,921 snapshots (tick_states.ts's scheduler states after build, start and each tick, and 200 hand-edited files with wrong types, missing ids, foreign paths, stored health fields, index-like keys, ties, the week's edge and 400-run routines), every query shape (since, from/to, thread, none, malformed), three readers (sees everything, a member, a Team Cloud reader with filtered threads and private routines), frozen or not: **0 differ**, the TypeErrors V8 throws included (2,808 answers are 500s with its message) |
| Black-box, TS mode vs Python mode (`tests/contract/test_automation_contract.py`) | A desktop run: an empty state, then a seeded routines.json of 200 routines (every schedule kind: daily, weekly, interval with a window and an end, once, cron in two zones, limit reset) and 2,000 runs of every status and trigger (waits' and app events' follow-ups included), a restricted bot, 10 queries, read by the owner, a paired admin and a paired guest; then routines made through the TypeScript routes, a run held running, then waiting on a sign-in, cancelled, a 401 and a test delivery on the webhook port, a freeze and a thaw. A Team Cloud run read by its owner, an admin and two members (one's private routine and its run hidden from the others). Status, headers and bodies identical, ids and times masked; the app's `served` count equals what was forwarded |
| Failing closed | The app SIGKILLed with a request it had taken: Node's 502; Node's own answers, identical, until a new app is ready, which then answers; the host socket gone: 500 `The report could not be built.`, never a guess |
| Flags off | With the group not named, the app unable to start, or `OMB_PYTHON_APP` unset: answers identical to TS mode and nothing forwarded |
| Secrets | A vitest over real managers (three webhooks, one rotated, a refused and a test delivery, a stamped package): no secret, its SHA-256, the seal, the key file's key, `secretHash`/`sealedSecret` or the package stamp in any answer of the host. Black-box: the secrets the creation answers gave never appear in a read or in the app's log |
| Deliberate bugs | 20 in the port, replayed against recorded host answers, and 11 in Node (vitest): **all caught** |
| Timings (`scripts/bench_automation.py`, interleaved A/B, 60 rounds, shared macOS machine at load 5 to 7) | p95 TS vs Python: a realistic store (20 routines, 200 runs): the list 2.60 vs 8.40 ms (x3.2) and 9.47 vs 37.08 ms at 8 at once (x3.9), wake 1.46 vs 3.54 ms (x2.4), webhooks 0.97 vs 2.97 ms (x3.1). The largest (200 routines, 2,000 runs): the list 20.64 vs 50.93 ms (x2.5), 136 vs 302 ms at 8 (x2.2), wake 1.97 vs 7.02 ms, webhooks 1.28 vs 3.59 ms. **Fails TS + 10% throughout.** Accepted for now behind the flag (DECISIONS 41, p95 only). The memory overshoot was not accepted with it; since DECISIONS 124 (the lead, on the owner's delegation) it is accepted for trials with synthetic data only, and is to be measured again before production (CONTINUE A11). RSS (Node, plus the child in Python mode) x1.37 realistic, x2.04 largest. The state crosses the socket as JSON and the reply is parsed and written again by Node: about 2 ms of fixed cost, then the bytes (1.8 MB of state for the largest) |

**Known differences and gaps**
- **The clock:** TS reads it once per routine while it lists them; the app has one reading per request.
- **Busy:** these three reads share the report slots, so with the reports two requests build at once, 16 wait, then 503
  busy; TS never refuses. A report being built (a busy year's takes seconds) can hold up the list and the wake hold.
- **A host failure fails the read** with a 500, where TS mode answers.
- **Arrays nested deeper than 1,000** in a hand-edited routines.json: 500 with the port's own message, where V8 may answer.
- The parity driver repeats index.ts's two-line composition of the routine list; the black-box tests run the real one.
- No call of Node's own goes to the app for this group, so the internal principal does not apply.
- CI does not run on this account; checked on macOS.

**Decided differently from the spec:** visibility comes in the state answer, as Node's own `routineVisible` and
`webhookVisible` of each row, not through `/v1/visibility`: its routines are looked up by id through `listRoutines`
(the health of every routine, per id asked), it cannot answer a run's own view, and one answer keeps state and view
from the same read as TS mode's handler. The webhook address route stays in Node (DECISIONS 31).

**Rollback:** take `automation-read` out of `OMB_PYTHON_ROUTES` and restart.

#### Slice 7d status: merged (PR #51, `174d8170`), off by default

On a local merge of `main` (`09de1ab0`), Slice 7c (`21e3bcd5`) and Slice 7b (`2f54f104`), neither merged then. The fourth of Slice 7's steps
([spec](../../../docs/migration/specs/slice-7-automation.md), step d): the Python app **owns `waits.json`** behind the
group `automation-waits`, off by default. Off, the server builds its own `WaitManager` as before.

**What was built**

| Piece | Where | Notes |
|---|---|---|
| The owner | `be/app/src/clinicle_app/automation/waits_store.py`, `waits_owner.py` | `WaitManager`'s state and decisions, method for method; the file byte for byte (atomic.ts's temp, fsync, rename at 0600). `POST /internal/auto-wait/<op>`: only when launched as owner (`waitsOwner` on the launch line) and only the server's `s1.` principal; an flock lease (`python-app/waits-owner.lock`); one operation at a time; no rename once stdin closed, the lease is lost or the server stopped waiting |
| The server's side | `python-app/waits-owner.ts`, `groups.ts`, `index.ts`, `sidecar.ts` | `createWaits` returns the server's manager, or a client that keeps the timer, the probes (SSRF guard and `ps` stay in Node), posts, cards and follow-ups, one operation at a time, and a copy of the records for the synchronous readers. Node's clock is the only clock (every operation carries `now`) |
| The questions | `python-app/host.ts` | `/v1/auto-wait-alive`, `-post`, `-follow-up`, `-card`, `-show-card`, answered only for the operation in flight, only for what it does, each once, from Node's own copy of the record |
| Callers | `waits.ts` (`WaitProber`, `Waits`), `routes/waits.ts`, `wait-host.ts`, `bot-moves.ts`, `move-freeze.ts`, `bot-automations.ts`; two lines of `index.ts` edited in place (and the import) | A cancel may be a promise; a move cancels through the owner; orphans are removed once the records are loaded. Line count unchanged |

**The ending order** is TypeScript's: endings saved, post, removal saved, follow-up, card (compared in parity with the file as
each callback found it).

**How parity was checked**

| Check | Result |
|---|---|
| Node's manager vs the client and the real endpoint (`tests/crosslang/test_waits_parity.py`, `waits_driver.ts`, `waits_owner_stdio.py`) | On the final code: 1,200 seeded sequences, 32,076 steps (6,480 waits made, 6,800 ticks, 1,215 with something else happening during the checks, 1,418 server and 844 app restarts, 1,040 damaged files, 750 failed saves): **no difference**. An earlier build ran 2,400 sequences with none; the run before it found 5 (the client refused the app's follow-up for one of two identical hand-written records), fixed. The test runs 150 sequences |
| Crash points (`waits_crash_driver.ts`: a settle of two waits, a new wait and a cancel cut at every question, the app or the server dying, then a Python-owner or TypeScript server) | 48 cuts. The app dying: every wait posted, followed up and its card settled exactly once. The server dying: posted once; nothing twice; lost only what TypeScript loses between a removal and its follow-up or card (BLOCKERS #13) |
| Real server, TS mode vs owner (`tests/contract/test_waits_owner_contract.py`) | The same answers, chat messages, cards, notifications and file; the server killed with an ending saved, over TS, owner, TS, owner and owner, owner, TS, owner: each wait posted and followed up once; the app killed: 503, nothing written, then once |
| Deliberate bugs | 19 in the port and 6 in the client, each alone: **all caught** (`test_waits_parity.py`, 27 passed) |
| The owner's refusals and crash safety (`tests/unit/test_waits_owner.py`), the client (`python-app/waits-owner.test.ts`) | 22 and 25 tests |

**Known differences while the group is on** (none while it is off)
- The server's copy is one reply behind: readers (the wake time, a bot's warm-up hold) see a change when its reply lands.
- While the app is down: a new wait, a cancel, the list and a card's Cancel answer 503, no wait is checked (TypeScript never
  pauses), and at start waits pause until the app is ready.
- Settling a tick is not one synchronous step: other server events may fall between a post and the next.
- A removal or a busy note whose save fails is logged, where TypeScript throws it to its caller. A failed save answers with
  another message than Node's file error.
- The app dying inside a new wait, after its save: the bot is told 503 though the wait stands, perhaps with no card settled
  later (as TypeScript's crash there).
- A new wait holding a held secret is refused (DECISIONS 64); held values already in the file are read by the app.
- A file only Python cannot parse is refused, never overwritten (DECISIONS 65).
- Slice 7b's `admit` shadow records no wait check, since the server's manager does not run.
- The server's stop waits at most 2 s for operations already asked.
- Not measured: the added latency of a new wait and a tick (two round trips and the same fsyncs). CI does not run; macOS only.

**Gates run (targeted, on a shared machine):** ruff, pyright, tsc, oxlint, the CI source guards, the packaged server;
`index.ts`'s line count equals main's; Python unit tests 1,500 passed, 4 failed (`test_documents_service.py`, as on
`main`), without `test_documents_sandbox.py` (hangs on macOS) and `test_documents_engine.py` (no `libgobject` here);
the wait, automation, python-app and guard vitest files 822 passed, 1 failed under load (`warm-summary.e2e`, 4 of 4
alone); the waits, automation, tick and admit shadow, forwarding and core contract files 27 passed, 1 failed under load
(7c's desktop reads: a wake answer taken as the thaw's run began; passed alone).

**Not done when it was built:** no independent review; the full vitest, crosslang and contract suites were not run. Since: reviewed ready (4 low; the two code findings fixed with Slice 7e), and merged in PR #51 after merge train 4's gates ([CONTINUE.md](../../../docs/migration/CONTINUE.md#last-gates)).

**Rollback:** take `automation-waits` out of `OMB_PYTHON_ROUTES` and restart; Node's manager loads the file.

#### Slice 7e status: merged (PR #54, `92e8c5bc`), off by default

Branch `migration/slice-7e`, on Slice 7d (`8060c93e`), then under review; every change is additive to it. The fifth of
Slice 7's steps ([spec](../../../docs/migration/specs/slice-7-automation.md), step e, with DECISIONS 31 over its text):
the Python app **owns `webhooks.json`** behind the group `automation-webhooks`, off by default. Off, the server builds
its own `WebhookManager` as before and every change answers at once.

**What was built**

| Piece | Where | Notes |
|---|---|---|
| The owner | `be/app/src/clinicle_app/automation/webhooks_store.py`, `webhooks_owner.py` | `WebhookManager`'s state and decisions (pause, bot, event type, filter, duplicate, both limits, capture, chat and room posts, retention, the 401 burst record, unreadable file), the file byte for byte at 0600. `POST /internal/auto-hook/<op>`: only when launched as owner (`webhooksOwner` on the launch line) and only the server's `s1.` principal; an flock lease (`python-app/webhooks-owner.lock`); one operation at a time; no rename once stdin closed, the lease is lost or the server stopped waiting. Never reads `webhook-key` |
| The server's side | `python-app/webhooks-owner.ts`, `groups.ts`, `index.ts`, `sidecar.ts`; `waits-owner.ts` (its link takes the owner it goes to) | `createWebhooks` returns the server's manager, or a client that keeps every secret and its check, the input checks, prompts, posts, room posts and runs, one operation at a time, and a copy of the records for the synchronous readers |
| The questions | `python-app/host.ts` | `/v1/auto-hook-bot-state`, `-find-run`, `-pending-runs`, `-enqueue`, `-cancel-queued`, `-resolve-thread`, `-post`: only for the operation in flight, each once, answered from Node's own event and copy |
| Shared code and callers | `webhooks.ts` (helpers moved out of the class, `Webhooks` interface), `routes/webhooks.ts`, `webhook-ingress.ts` (types), `webhook-requests.ts`, `webhook-address.ts`, `app-trigger-host.ts`, `move-freeze.ts`, `bot-moves.ts`, `bot-automations.ts`, `cloud-send-kinds.ts`, `cloud-send-arrived.ts`; four lines of `index.ts` edited in place | A change may be a promise; with the manager it is not. `index.ts`'s line count equals main's |

**The order** is TypeScript's: a run is enqueued (routines.json committed) before its receipt is saved, a post is made
before its record, queued runs are cancelled before the save (compared in parity with the file as each callback found
it). 8800, its socket and the claim stay in Node; the secret is checked before the body is read.

**How parity was checked**

| Check | Result |
|---|---|
| Node's manager vs the client and the real endpoint (`tests/crosslang/test_webhooks_parity.py`, `webhooks_driver.ts`, `webhooks_owner_stdio.py`): file bytes, both lists, answers, frames and every callback with the file as it found it | On the final code: 1,150 seeded sequences, 31,926 steps (14,598 deliveries, 633 room steps with something else happening during a post, 837 server restarts, 1,105 damaged files, 867 failed saves): **no difference**. Differences found on the way and fixed: a byte-order mark read as damage; a room post's record with its keys reordered, or on the wrong one of two records with one id; a refusal after a waited-on post not recorded once the webhook was gone; a bot's removal refused where a file holds one id twice. The test runs 150 sequences |
| Real server, TS mode vs owner (`tests/contract/test_webhooks_owner_contract.py`) | The same answers, chat and room messages, runs and prompts, and file; TS, owner, TS, owner, owner over one data folder (two of them after a kill): the same address, secret and receipt, one run each; the app killed: 503, nothing written, then one run |
| Deliberate bugs | 27 in the port and 12 in the client, each alone: **all caught** (`test_webhooks_parity.py`, 40 passed). Spec section 4's "body read before authorize" is held by the unchanged receiver (`webhook-ingress.test.ts`), "a write by a child not launched as owner" by the unit tests, "fallback: true" by the group forwarding no path |
| The owner's refusals and crash safety (`tests/unit/test_webhooks_owner.py`), the client (`python-app/webhooks-owner.test.ts`) | 38 and 29 tests |
| Delivery latency, real server, 200 chat-post deliveries, one run on a shared machine | Small file: TS p50 58 ms, p95 89; owner 57, 96. Full 2,000-attempt log (4 MB): TS 77, 131; owner 123, 167 |

**Where this differs from the spec's step (e)** (DECISIONS 73 to 76): the routes are not forwarded; the app is asked no
`authorize` and is given no secret and no body; new and changed webhooks are checked in Node.

**Known differences while the group is on** (none while it is off)
- The server's copy is one reply behind; a change is made a round trip later, and a delivery is not one synchronous step
  (a run may finish between the app's questions).
- While the app is down or not yet loaded: deliveries (a wrong secret too), changes, chat requests and the routes answer
  503. The receiver listens before the app is ready. Wrong-secret records of that time are lost. A bot move's own switch
  fails with it; a move freeze's switching off and a bot's removal are kept.
- A delivery whose reply is lost answers 503 though its run may stand; the retry finds it. A room message posted while
  the app is away answers 503 and is recorded when it returns.
- The rate window restarts when the app does (TypeScript: when the server does).
- Held secrets and webhook secrets are masked in new previews, names, types and reasons; a new definition or a delivery
  id holding one, plain or percent-encoded, is refused (400). A held event type is compared masked.
- Wrong secrets that arrive while one waits are one record with one frame (the count is the same). More than 64 waiting
  deliveries or refusal records answer 503 busy; the person's changes never do, and go ahead of those waiting.
- Records of room posts that end together, with saves failing, are ordered by operation, not by TypeScript's microtasks.
- A rotation whose key cannot be written changes nothing, in TypeScript too (DECISIONS 105).
- A failed save answers with another message than Node's file error.
- A removal whose save fails is logged, where TypeScript throws it to its caller.
- Slice 7b's `admit` shadow records no webhook decision, since the server's manager does not run.

**Open questions for the owner** (not decided by this slice)
1. The app reads and writes each webhook's `secretHash` and `sealedSecret` as the file holds them (never the key or a
   secret). Is that within "webhook keys stay in Node" (DECISIONS 31)?
2. Event previews, which may hold patient text, are written by the app: the PHI review (DECISIONS 31, Q13) comes before
   the group is enabled.
3. Refusing a delivery id that holds a held secret, and masking previews, differ from TypeScript (DECISIONS 75): accept?

**Gates run (targeted, on a shared machine):** ruff, pyright, tsc, oxlint; `index.ts`'s line count equals main's
(16,218); the webhook, python-app, move, cloud-send, trigger, wait, admit-shadow and guard vitest files 760 passed
(78 files); the packaged-server smoke passed; Python unit tests 1,538 passed, 4 failed (`test_documents_service.py`, as
on `main`), without `test_documents_sandbox.py` (hangs on macOS) and `test_documents_engine.py` (no `libgobject`
here); the webhooks, waits, automation, admit and tick shadow, forwarding and core contract files with the waits,
automation and admit parity checks 41 passed; after the last fixes the webhooks and waits contract files and the
related unit files 130 passed.

**Not done when it was built:** no independent review; no PR; the full vitest, crosslang and contract suites were not run;
CI does not run; macOS only. Since: the reviews below, a second one at `674cde8b` (ready, 2 low, open), and merged in
PR #54 after merge train 7's gates.

**Review of `aa531c29` (2 medium, 3 low), fixed** after merging Slice 7d's `121f8e11`:
- One cap held for every operation, so a flood of deliveries refused the person's pause, delete and rotate: only
  outside operations are counted now, and everything else goes ahead of them (a room message's record included, which
  also keeps it ahead of a retry that was already waiting its turn).
- A new definition holding a webhook secret was accepted: refused, as DECISIONS 75 says.
- A change answered with the app's own record: it answers from the server's copy, records keep only the file's fields,
  and a delivery answers with the result's own fields; of a failure only a message, an error status and a file's code.
- A chat message was posted twice if the app died before saving its record: not posted again while the server runs.
- A swapped seal (BLOCKERS, 7e): recorded, not changed.

With it, Slice 7d's two code findings: the held-secret guard reads each percent escape on its own and the words
together (DECISIONS 64); a tick checks only conditions the server's copy holds, an operation's result must have its
shape, and no code but a file's is taken from a failure.

Reruns on the fixed code (`a24259d0`): the webhooks and waits unit, contract and parity pytest files, 134 passed; the
python-app, webhook, wait, routine, move, cloud-send, trigger, app-event and admit-shadow vitest files 1,551 passed, 1
skipped (110 files); the CI source guards, tsc, oxlint, ruff and pyright pass; 39 planted mutants of the new checks,
each caught; `index.ts`'s line count equals `main`'s (16,218). The full suites were not run, and it had not been
re-reviewed then (reviewed ready at `674cde8b` since).

**Rollback:** take `automation-webhooks` out of `OMB_PYTHON_ROUTES` and restart; Node's manager loads the file.

#### Slice 7f status: merged (PR #55, `48f9e3d7`), off by default

Branch `migration/slice-7f`, built on Slice 7e (`aa531c29`) and since merged with its review fixes (`674cde8b`); every
change is additive to it. The sixth of
Slice 7's steps ([spec](../../../docs/migration/specs/slice-7-automation.md), step f, with DECISIONS 31): the Python app
**owns `app-triggers.json`** behind the group `automation-app-events`, off by default. Off, the server builds its own
`AppTriggerManager` as before. The connected-apps service's token and its long-poll stay in Node in both modes. Step g
(`routines.json`) is not part of this: it moves in Slice 10.

**What was built**

| Piece | Where | Notes |
|---|---|---|
| The owner | `be/app/src/clinicle_app/automation/app_events_store.py`, `app_events_owner.py` | The file as TypeScript's schema reads it, byte for byte at 0600; a batch's decisions (`receive`: paused, bot gone, filter, receipt, join, the limit of 3 waiting runs, reconnect, the given-up event after 5 failures, the cursor); the server's other changes applied. `POST /internal/auto-app/<op>`: only when launched as owner (`appEventsOwner` on the launch line) and only the server's `s1.` principal; an flock lease (`python-app/app-triggers-owner.lock`); one operation at a time; no rename once stdin closed, the lease is lost or the server stopped waiting |
| The server's side | `python-app/app-triggers-owner.ts`, `groups.ts`, `index.ts`, `sidecar.ts`; `waits-owner.ts` (one type) | `createAppTriggers` returns the server's manager, or a subclass that keeps its service calls and control flow, sends each change as an operation and holds a copy of the records for the synchronous readers |
| The questions | `python-app/host.ts` | `/v1/auto-app-bot-state`, `-matches`, `-receipt`, `-merge`, `-pending`, `-enqueue`: only for the batch in flight, by the event's and the automation's places, each once, answered from Node's own event and copy |
| Shared code and callers | `app-triggers.ts` (`AppTriggers` type; the points where a change is written are methods, the manager's the same steps as before), `app-events.ts` (the preview takes a mask), `app-trigger-host.ts`, `app-trigger-requests.ts`, `bot-automations.ts`, `move-freeze.ts`, `webhooks-owner.ts` (one export); one line of `index.ts` edited in place | `index.ts`'s line count equals main's |

**The order** is TypeScript's: a run is enqueued (routines.json committed) before the cursor is saved, Node acks only
the cursor a reply holds, a change made around a call to the service is on the record before the call where TypeScript's
is, and a batch arriving during such a call sees it.

**How parity was checked**

| Check | Result |
|---|---|
| Node's manager vs the client and the real endpoint (`tests/crosslang/test_app_events_parity.py`, `app_events_driver.ts`, `app_events_owner_stdio.py`): file bytes, both lists, answers, frames, runs and every call with the file as it found it | On the final code: 2,000 seeded sequences, 50,517 steps (37,462 event records, 4,294 batches delivered while a call to the service was under way, 2,254 restarts, 1,757 damaged files, 1,328 failed saves): **no difference**. Differences found on the way and fixed: a deleted bot's removal asked twice; a reconciled record told as it was before a later batch; two records under one id removed otherwise than TypeScript removes them; a value the file's reader had let go kept in its old place after an update. The test runs 150 sequences |
| Real server and the repository's broker fake, TS mode vs owner (`tests/contract/test_app_events_owner_contract.py`, `app_events_broker.ts`) | The same route answers, chat cards and Undo, runs and prompts, service copies and file; TS, owner, TS, owner, owner over one data folder with events queued while stopped: one poller, a cursor that only grows, each event in one run; the app killed: 503, nothing written, the queued event handled once by the next app |
| The existing `app-events.e2e.test.ts`, run once by hand with the owner (the fixture's environment passed through and a wait for the app added for that run only; neither committed) | passed |
| Deliberate bugs | 27 in the port and 12 in the client against the parity suite, 26 in the client and host socket against its unit tests, 12 in the owner's refusals and crash safety against the Python unit tests, each alone: **all caught**. The 12 and 26 were planted with one-off scripts that are not committed; the 39 run with the parity test. First runs missed three of the parity ones (one changed nothing observable and was replaced; the driver now reaches the other two) and three of the client ones (their tests were strengthened) |
| The owner's refusals and crash safety (`tests/unit/test_app_events_owner.py`), the client (`python-app/app-triggers-owner.test.ts`) | 48 and 26 tests. Found while writing them, and fixed: a batch the app kept failing was polled again at once, about a thousand times in 300 ms, since each reload cut the poll's backoff; and a refusal made while an operation was prepared answered 503 instead of its own error |

**Where this differs from the spec's step (f)** (DECISIONS 90 to 93): beside `receive`, the owner applies the changes
Node decides (create, update, delete, restore, reconciliation), since each is made around calls to the service; the app
asks about a batch instead of being sent event data.

**Known differences while the group is on** (none while it is off)
- The server's copy is one reply behind; a change is made a round trip later, and a batch is not one synchronous step (a
  run may finish between the app's questions). Each question is a round trip.
- While the app is down or not yet loaded the app-trigger routes (reads too), changes, a bot move's own switch and a
  bot's chat requests answer 503 and nothing is polled. A server that has just started answers so until the app is
  ready; until then a bot's list of its triggers shows no app automation, and a move's listing none.
- A deleted bot's automations and a move's switching off wait for the app and are lost if the server stops first.
- A batch whose reply is lost is read again; one cut short saves nothing (TypeScript saves what it had reached unless
  the process died), and its events come back, each run's receipt stopping a second run.
- The clock is read once for each operation; failure counts of an event restart with the app; frames are told once the
  file is saved.
- Held secrets and webhook secrets are masked in new previews, event ids and the service's words; a new definition
  holding one, as written or percent-encoded, or settings nested deeper than 64, is refused (400). A file nested deeper
  than 200 is unreadable to the app alone: it writes nothing and reconciliation is refused.
- A pause, or a move's switching off, asked while a batch is in flight cancels the queued runs before the app has
  answered the batch: a run the batch then enqueues stays queued. TypeScript handles a batch in one synchronous step.
  Not fixed.
- A failed save answers with another message than Node's file error.
- Slice 7b's `admit` shadow records no app-event decision, since the server's manager does not run.

**Open questions for the owner** (not decided by this slice)
1. Event previews, which may hold patient text, and the instructions, filters and settings of each automation are
   written by the app: the PHI review (DECISIONS 31, Q13) comes before the group is enabled.
2. Refusing a new definition that holds a held secret, or nests too deep, differs from TypeScript (DECISIONS 92):
   accept?
3. A move's switching off made while the app is down is held in memory only (as 7e's): is that enough for a move, or
   should the move be refused while the app is down?
4. Found in `main`: "sync" with a damaged `app-triggers.json` removes every service copy (BLOCKERS #38). Fix it, in
   which mode first?

**Gates run (targeted, on a shared machine):** ruff, pyright, tsc, `oxlint --deny-warnings .`; `index.ts`'s line count equals main's
(16,218); CI's source-guard files; the python-app, app-trigger, app-event end-to-end, move, bot, admit-shadow,
cloud-send and guard vitest files (85 files passed, 43 skipped there; 738 tests passed, 69 skipped); the
packaged-server smoke; Python unit tests 1,586 passed, 4 failed (`test_documents_service.py`, as on `main`), without
`test_documents_sandbox.py` (hangs on macOS) and `test_documents_engine.py` (no `libgobject` here); the app-events,
webhooks, waits, automation, forwarding, core, launcher, admit and tick shadow contract files and the principal check.
An earlier, wider vitest run (69 files, 1,106 passed) failed one `index.test.ts` test, "shares one team computer
across direct and room turns", which also fails and passes on its own here and failed in another branch's full run the
same hour; the whole file then passed but for it (340 of 341). One other run of that file lost its server partway (319
failures) while another full suite ran on the machine; the next run did not

**Not done when it was built:** no independent review; no PR; the full vitest, crosslang and contract suites were not run;
CI does not run; macOS only. Since: the review below; what 7f took in after it was checked with the merges of train 7
(ready); merged in PR #55 after that train's gates.

**Review of `2186f6d6`: ready, 4 low, open:** a deeply nested file taken as unreadable rather than too deep before
reconciliation; the cursor not bounded by the ack; the enqueue order not enforced; a frame's bot id unchecked.

**Slice 7e's two review rules, carried** after merging its `674cde8b` (merge `9d44ba94`):
- A percent-encoded webhook secret in a definition was accepted: refused, as DECISIONS 75 and 92 say (`90ebfb3c`; a
  plain one was refused already). Its test failed before the change.
- No queue cap refuses a person's own changes here: this owner caps nothing, and the one poll loop has at most one batch
  waiting. No change.
- Found while checking that, not fixed: the pause during a batch under "Known differences" (run once with a throwaway
  test: the owner cancelled, then enqueued; TypeScript's manager enqueued nothing).

Reruns on the merged code with the change (`90ebfb3c`): the app-events unit, contract and parity pytest files, 48, 3
and 40 passed; the webhooks and waits unit, contract and parity files and the sidecar unit file, 97 unit, 7 contract
and 67 parity passed; the platform and Knowledge Base write-route unit files, 134 passed; the python-app, webhook, wait,
routine, move, cloud-send, trigger, app-event, admit-shadow, bot-automation, held-value, redact and guard vitest files,
2,134 passed, 3 skipped (174 files passed, 3 skipped); the CI source guards (105 passed), the packaged-server smoke,
tsc, oxlint, ruff and pyright pass; two planted mutants of the new check, each caught; `index.ts`'s line count
equals `main`'s (16,218). The core, launcher, forwarding, automation and admit shadow contract files and the admit
parity's two port tests passed (25); that run was stopped by hand in the admit recorders' mutants, which were waiting
on the disk for over 14 minutes on a shared machine (each of the 22 mutants' texts is there once), so those and the
file's last test were not run. A 500-sequence app-events parity run stopped at sequence 30 on the driver's bound of
20,000 event-loop turns for an operation to reach the service: a timing limit, not a difference (the 150 default
sequences passed; sequences 30 and 31 alone passed in two of three runs, the third stopping at 31 on the same bound; and
with a 20 s bound instead, operations over 20,000 turns went on after 0.3 to 0.5 s). Not changed. The full suites were
not run.

**Rollback:** take `automation-app-events` out of `OMB_PYTHON_ROUTES` and restart; Node's manager loads the file.

### Slice 8: Identity, people and auth, then the Phase B inversion

- **Scope:**
  - `people.db`, `sessions.json`, the sign-in routes and `request-auth.ts` semantics move to Python.
  - Python becomes the front door, and Node runs behind it on a Unix socket.
  - Loopback-trust heuristics are re-implemented. Electron delivers the owner token to Python through Node or a new channel (Q3).
- **Acceptance:** the full credential × mode × role matrix is green, and penetration-style negative tests pass.
- **Note:** this is the highest-risk slice. Run it only after Slices 0–7 have been stable for at least one release.

### Slice 9: Registry, messages and threads, then event bus and SSE

- **Ownership moves:** `bots.json`, `groups.json`, `config.json`, `messages.db`, the bus and SSE.
- **Acceptance:**
  - SSE grammar, replay, narrowing and backpressure suites pass.
  - Search corpora match.
  - Crash-recovery tests pass.

### Slice 10: Turn runtime, prompts and approvals (Python) over the Node host runtime

- **Shape:** prompt assembly and approval decisions move to Python. Drivers stay in Node, behind a narrow, versioned driver RPC: the existing `contracts.ts` SPI over a socket.
- **Acceptance:**
  - Prompt golden bytes match.
  - Evals T1–T3 show no regression.
  - The approval matrix matches.
  - `safety-floor` diffs are zero.

### Not planned for Python (R)

- Engine drivers and process lifecycle.
- The spawned stdio and MCP proxies.
- Browser, computer and phone device code.
- `meetbot`.
- `jsx-compile`.
- The companion, relay, connector and Cloudflare Workers.

Revisit after Slice 10, if Q1 says so.

---

## 9. Production cutover and rollback

- **Environments:**
  - Use isolated data folders with synthetic data only. The README says V2 is not approved for real patient data.
  - Use the existing demo workspace as staging.
  - **Never** replay sends, emails, webhooks to third parties, or SQL writes against live systems. SQL Server is read-only by construction, but fixtures should still use the test instance.
- **Per-slice rollout:**
  1. Differential tests in CI.
  2. Shadow mode where the slice allows it.
  3. The flag on in the demo workspace.
  4. The flag on by default in a release, with the TS handler still present.
  5. The TS handler removed two releases later.
- **Go/no-go criteria for each slice:**
  - Zero contract diffs.
  - Zero authorization-matrix diffs.
  - Error rate at most the TS baseline.
  - p95 latency at most TS + 10%, and memory at most TS + 25% (to be agreed, Q12).
  - No new open findings from a security review of the slice.
  - Evals show no regression.
- **Rollback:**
  - Routes: the flag gives instant rollback.
  - Store ownership: the old owner's code stays, and the on-disk format must be identical, so a rollback is only a flag flip plus a restart.
  - Any slice that **cannot** keep the format identical (only LangGraph checkpoints are known) must state up front what data is lost on rollback, and needs explicit approval.
- **Release gating:** the packaged-server smoke, `docker.yml` boot smokes and the installer and update e2e must all pass with Python included.

---

## 10. Open questions and blockers (your decisions)

| # | Question | Why it matters | Recommendation |
|---|---|---|---|
| Q1 | **End state:** a full replacement, or a Python application server plus a permanent Node host runtime? | Node is required on hosts for the engines and proxies, and Electron IPC is Node-only (§0.2) | Python app server plus Node host runtime |
| Q2 | **Which repo or branch is home:** this repo (`mohammadob-clinicle/clinicle-intelligence-V2`), or the new private repo `clinicle-intelligence-pr49` (frozen at PR #49, now 2 merges behind)? | The private repo will drift from active development | Decide before Slice 0. If it's the private repo, define how fixes from `main` get merged across |
| Q3 | **Distribution:** must Python ship in the npm package, the desktop app (Electron, not in this repo) and Windows? | Python cannot ride inside `npm i openmausbot`. Desktop needs a bundled interpreter. Windows is in the CI shards, but the README says macOS/Linux only | Docker and Linux first; decide desktop and npm before Slice 8 |
| Q4 | **Change control:** freeze or slow `index.ts` and the areas being migrated? | 411 commits in 4 days; 71 changes to `index.ts` | A per-slice code-owner rule. Changes to a migrating area must update both implementations or wait |
| Q5 | **CI:** restore GitHub Actions (billing limit) | No gate has ever run on this tree. Slice 0 acceptance needs it | Fix before Slice 0 |
| Q6 | **Upstream OpenMausBot:** keep taking upstream fixes? | A port ends cheap upstream merges. Every delivery channel still points at `milind-soni/*` artifacts | Decide explicitly. It affects the value of a port |
| Q7 | **Enterprise licence:** `be/ai/enterprise` is source-available and non-Apache | A Python port is a derivative work | Get the copyright holder's agreement, or do a clean-room re-implementation |
| Q8 | **Python version and tooling** | Pinning and CI images | Python 3.12+, uv, pyright, ruff, pytest |
| Q9 | **Windows server support** for Python? | Process-group and `taskkill` semantics, plus CI cost | Linux and macOS only unless you need Windows |
| Q10 | **LangGraph checkpoints** can't be read by Python. May waiting semantic workflows be drained or failed at Slice 5? | It is a one-time data loss for in-flight workflows | Drain with notice |
| Q11 | **Billing** is in the external Cloud Admin, not this repo. Confirm it is out of scope | Scope | Out of scope |
| Q12 | **Performance budgets** (p95 latency, memory, cold start) | Go/no-go criteria | TS + 10% p95, TS + 25% RSS |
| Q13 | **Who reviews PHI-related slices** (3, 4 and 6)? | De-identification equivalence is safety-critical | Name a data-protection owner |

---

## 11. Recommended first slice and why

**Start with Slice 0 (foundations), then Slice 1 (`GET /api/announcements`).**

Slice 0 is a prerequisite for everything else:
- **Equivalence can't be proven without it.** Today the only tests that would run against a Python server are about 8% of test files, so the contract harness has to exist first.
- **It is useful even if the migration stops.** The harness is the first language-neutral specification of the API, which today exists only in TypeScript. That has value on its own.
- **It doesn't touch users or data.** The forwarding allow-list ships empty, Python is optional at runtime, and Node behaves exactly as today when Python is absent.

Slice 1 is the safest first live slice:
- **The real path, at the lowest risk.** It sends a request through the complete forwarding chain: Node auth, the signed principal, Python handling, the error shape, rollback and packaging.
- **No sensitive data.** The endpoint is GET-only, has no user-specific data, never writes a store Node owns, never touches PHI and has no side effects outside the server, and it already has tests to port.
- **Failures are cheap.** If the coexistence design is flawed, it fails on something nobody depends on, and the flag turns it off at once.

What makes slices harder, in order:
1. Read-only reports.
2. Shadow libraries, which compare outputs and never serve them.
3. Store ownership moves for the Knowledge Base, the agent platform, the audit log and automation.
4. Only then identity and auth, followed by the front-door inversion.
5. Messages and SSE.
6. The turn runtime, last.

Each step is independently testable and reversible, and none replaces two critical subsystems at once.

**Slices 0 to 4b2a are merged: see the status line at the top and [`docs/migration/STATUS.md`](../../../docs/migration/STATUS.md).**
