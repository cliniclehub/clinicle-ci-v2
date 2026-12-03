# Clinicle Intelligence — living parity matrix

Architecture: **Python FastAPI + Next.js only**. Old Node/Vite code is reference, not shipped.

Status key: `stub` | `api` | `ui` | `runtime` | `done`

| Domain | Old reference | New BE | New FE | Status |
|---|---|---|---|---|
| Agents / Bot settings | `fe/desktop/.../bot-settings/*`, `WireBot` | `be/app/v1/agents/` + typed sections + revisions (`009_agents_settings_depth.sql`); prompt-preview / usage / history APIs | `/agents`, `/agents/[id]` (full BOT_SECTIONS IA) | ui |
| Chat + turn runtime | `be/ai/server` turns/tools | `be/app/intelligence_runtime/` (tool loop, budgets, approvals, KB/memory/skills/webhook/browser tools, org settings resolution) | `/chat` (SSE + approval cards + tool digests) | runtime |
| Knowledge base | bot KB + org KB | `be/app/v1/knowledge_base/` | `/knowledge-base` | ui |
| Data protection | clinic/data policies | `be/app/v1/data_protection/` | `/data-protection` (+ preview) | ui |
| Memory | MemorySection / MEMORY.md | `be/app/v1/memory/` (org/agent scopes, journal) | `/memory` | ui |
| Skills | skills folders + staged enable | `be/app/v1/skills/` (`006_skills_memory.sql`) | `/skills` + agent Skills section | ui |
| Automation / routines | routines/* | `be/app/v1/automation/` | `/scheduled` (+ runs) | ui |
| Workflows | Bot Builder workflows | `be/app/v1/workflows/` | `/workflows` (+ runs) | ui |
| Insights / alerts | usage panels | `be/app/v1/intelligence_insights/` | `/analytics`, `/alerts` | ui |
| Teams | Bot Builder teams | `be/app/v1/intelligence_teams/` | `/teams` (+ members) | ui |
| Org graph | TeamMap / AccessMap | `be/app/v1/org_graph/` | `/org-graph` (nodes+edges) | ui |
| Meetings | — | `be/app/v1/meetings/` | `/meetings` | ui |
| Task board | — | `be/app/v1/task_board/` | `/task-board` | ui |
| Review queue | ApprovalCard / inbox | `be/app/v1/review_queue/` | `/review-queue` | ui |
| Pending edits | — | `be/app/v1/pending_edits/` | `/pending-edits` | ui |
| Worktrees | — | `be/app/v1/worktrees/` | `/worktrees` | ui |
| System status | install health | `be/app/v1/system_status/` | `/system` | done |
| Bot Builder | `agent-platform/*` + bot-builder UI | `be/app/v1/bot_builder/` engines (`005_bot_builder_engines.sql`: SQL connectors/mappings approve-retire with second-approver rule, catalog snapshots/proposals, semantic meaning, tools, typed bot capability configs with draft/validate/publish/rollback, teams, runs, audit, templates, policy) | `/bot-builder` tabs Bots, SQL, Catalog, Meaning, Tools, Teams, Runs, Audit, Templates, Policy call engine APIs; legacy artifacts tab remains. Gaps: no live SQL Server introspection/execution driver (snapshots are pasted); builder does not execute webhooks | ui |
| App settings (AI/keys/desktops/vault) | `settings/*` | `be/app/v1/intelligence_settings/` + `settings_resolution` into TurnEngine (`008_settings_companion.sql`); desktop profiles include maxActions | `/intelligence-settings` (tabbed structured IA, Desktops section) | runtime |
| Computer / browser | ComputerPanel / BrowserPanel | `be/app/v1/computer/` + Playwright driver/tools (`007_computer_runtime.sql`); feature-flagged via `INTELLIGENCE_BROWSER_ENABLED` | `/computer` (CRUD + start/stop + live status + evidence list) | runtime |
| Channels / group chat | GroupView / channels / room-* | `conversations/` room mode + routing/queue (`011_rooms_channels.sql`); `channels/` Slack/webhook hooks (vault secret refs) | `/chat` (rooms, markdown, pins/find, queue, outbound) | runtime |
| Companion / phone | PhonePage | `be/app/v1/companion/` (pairing code → device token, heartbeat, revoke) | `/companion` (+ device setup UI) | ui |
| Tool approvals | ApprovalCard | `be/app/v1/tool_approvals/` hold/approve/deny + turn resume (`010_runtime_approvals.sql`) | Chat approval cards | runtime |

Migrations to apply locally: `003`–`011` under `devops/db-migrations/` (especially `006`–`011`; `011_rooms_channels.sql` for rooms/pins/channel hooks).

**Migration status (P7, 2026-12-03):** **not applied on this machine — blocked.** Docker Desktop CLI is present but the engine never stays up: backend crashes with `opening tray: starting electron: unmarshaling start request: unexpected EOF`, then closes `~/.docker/run/docker.sock`. Exact compose failure: `unable to get image 'postgres:16': failed to connect to the docker API at unix:///Users/ammaralbadarneh/.docker/run/docker.sock`. Port `5432` closed; Homebrew `postgresql@14/15/16` services are `none`. Migrations `003`–`011` therefore not applied; schema smoke tests not run. Retry after fixing Docker Desktop (or another local Postgres), then `make start-db && make migrate-db TARGET=local`. File present: `devops/db-migrations/011_rooms_channels.sql`.

P0 notes: multi-step tool loop + budgets, expanded tools, approval APIs/modes, chat SSE, and `test_unit_be/tests/intelligence_runtime/` are in place. TurnEngine injects hosted soul/memory/skills via `agent_context` + `prompt`.

P3 notes: typed engine routes + FE tabs for SQL / catalog / meaning / tools / activity / templates / policy; mapping editor supports structured row filters; legacy JSON artifacts kept as a compatibility tab.

P4 notes: Playwright adapters + SSRF/allow-list/action budget policy; agent browser tools gated by deployment flag + agent browser enablement; computer UI surfaces live status and evidence artifacts; desktop profiles structured (domains, viewport, headless, record steps, max actions).

P5 notes: conversation `mode=room` with `participant_agent_ids` + routing (`mention` / `round_robin` / `all` / `primary`); sequential room queue SSE (`room_route` / `room_queue`); message pins + find; Slack/webhook channel hooks under `/api/v1/channels/*` resolving vault refs only. Chat FE: markdown, pins/find, room create, richer tool digests. Room `@mention` parse is single-token (`Ada` / `Ben`, not `Ada and`).

P6 notes: org settings can resolve model/provider/limits into TurnEngine; companion staff + device setup UI landed. Usage-webhook delivery still stubbed.

P7 notes: sandbox/secrets hardening doc at `.cursor/plans/intelligence-sandbox-secrets-hardening.md`; browser/sandbox env vars documented in `be/config/.env.example`. ST-UI/ST-API inventories cover bot-builder engines, computer session control, rooms/channels, approvals. Focused offline unit suites green (see verification). Live ST skipped without Docker + org-admin creds.

Remaining gaps (honest — keep domains at `ui`/`runtime`, not `done`): live SQL Server driver execution (definitions/catalog only); computer-use desktop worker (non-browser) not configured; artifact content download UI (API exists); live Slack e2e against a real workspace; live ST automation for rooms/channels + approval resume + browser sessions (inventories + unit coverage only until DB/creds up); usage-webhook delivery; local migrations through `011` blocked on Docker Desktop.

P1/P2/P4 notes: Bot Settings sections are typed + revisioned (history/undo/rollback, prompt preview, usage); skills use a staged review (draft → in_review → approved + per-agent enable) and memory has org/agent scope, topics, journal and upkeep (`/memory` UI exposes all of it); computer sessions drive a sandboxed Playwright browser (flag `INTELLIGENCE_BROWSER_ENABLED`, SSRF/domain allow-list/action budget/evidence artifacts); `FallbackProvider` walks `agent.model_fallback` when the primary model degrades.

P7 verification (local, offline units): room routing + intelligence_runtime + channels + agents + bot_builder (non-integration) + computer + skills → **177 passed** (8 integration deselected). ST-API modules for skills/agents/computer (`test_st_api/tests/skills_agents/`), tool approvals (`test_st_api/tests/tool_approvals/`), settings, companion exist but need a running server + org-admin creds + applied migrations. No domain left at `stub`; only **System status** is `done` (true e2e). Chat/runtime, computer, channels, settings stay `runtime`; FE-heavy domains stay `ui`.

Last updated: 2026-12-03 (P7 closeout)
