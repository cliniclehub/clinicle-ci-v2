# Intelligence Workspace — Software Design Document

Status: full feature-parity migration (Python runtime + Next.js UI)  
Last updated: 2026-12-03 (P10 ui-domain parity)  
Business requirements: [`10-intelligence-workspace-BRD.md`](../BRD/10-intelligence-workspace-BRD.md)  
UI system tests: [`10-intelligence-workspace-ST-UI.md`](../ST-UI/10-intelligence-workspace-ST-UI.md)  
API system tests: [`intelligence-ST-API.md`](../ST-API/intelligence-ST-API.md)  
Parity matrix: [`.cursor/plans/intelligence-parity-matrix.md`](../../../../.cursor/plans/intelligence-parity-matrix.md)

## Architecture and boundaries

```text
FE intelligence routes (Next.js / shadcn)
  → server actions (fe/lib/actions/*)
  → HTTP /api/v1/*
  → be/app/v1/<domain>/ + be/app/intelligence_runtime/
  → PostgreSQL schema app only
  → optional Milvus (KB semantic search when INTELLIGENCE_VECTORS=1)
```

Primary processes: **FastAPI** and **Next.js**. PostgreSQL is the source of truth for KB documents/chunks. **Milvus** is an optional vector sidecar for Knowledge Base `mode=semantic` (feature flag `INTELLIGENCE_VECTORS`); when off or unreachable, semantic falls back to hybrid token fingerprints. No SQLite, DuckDB, FE DB client, Node harness/sidecar, or Vite product mount.

Legacy `__clinicle-intelligence-old/be/ai/server` is the behavioral specification for the Python runtime; it is not executed in this deployment.

## Backend packages

| Domain | Path | Notes |
|---|---|---|
| Knowledge base + ask | `be/app/v1/knowledge_base/` | `001_knowledge_base.sql`; hybrid hints in `050`; optional Milvus via `vectors.py` / `embeddings.py` (`INTELLIGENCE_VECTORS`) |
| Data protection | `be/app/v1/data_protection/` | `002` + preview |
| Agents | `be/app/v1/agents/` | `002` + `003_agents_parity.sql` |
| Intelligence runtime | `be/app/intelligence_runtime/` | turns, tools, SSE |
| Automation | `be/app/v1/automation/` + cron | schedules + runs + **action dispatch** (`agent_turn`/`workflow_run`/…) + run-now |
| Insights | `be/app/v1/intelligence_insights/` | analytics, alerts, traces + **alert evaluator cron** + firings (`013`) |
| Conversations | `be/app/v1/conversations/` | store + runtime hook; room mode, participant routing/queue, pins, find (`011_rooms_channels.sql`) |
| Channels | `be/app/v1/channels/` | Slack/webhook outbound hooks; vault secret refs only; delivery audit |
| Workflows | `be/app/v1/workflows/` | definition + **Python step runner** (memory/KB/agent_prompt) |
| Memory / teams / graph / meetings / tasks / review / edits / worktrees / system | respective `be/app/v1/*` | memory revisions + tree; review inbox; pending apply; meetings join/transcribe/cards; org-graph apply-auth; worktree hosted actions (`013` + `050_ui_domain_parity_depth.sql`) |
| Bot builder | `be/app/v1/bot_builder/` | typed engines (`005_bot_builder_engines.sql`) + **live SQL** (`mssql_driver.py`: test/introspect/query via vault `credential_ref`, optional `pymssql`) + **webhook execute** (`POST /tools/{id}/execute`); catalog live snapshot; FE Test / live scan / Run |
| Intelligence settings | `be/app/v1/intelligence_settings/` | typed sections + **usage-webhook delivery** (`POST /usage-hooks/deliver` dry-run or live); consumed by `settings_resolution.py` |
| Companion | `be/app/v1/companion/` | pairing + **command inbox** (`012_companion_commands.sql`: staff enqueue, device poll/ack); FE notify; `/companion/setup` |
| Computer | `be/app/v1/computer/` | Playwright browser + **hosted desktop worker** (`intelligence_runtime/desktop/`, `INTELLIGENCE_DESKTOP_ENABLED`: hold/release, evidence); FE artifact download proxy |

Model provider: `knowledge_base/model_provider.py` (shared stub / OpenAI-compatible).

## Permissions

`org.knowledge_base.*`, `org.data_protection.*`, `org.agents.*`, `org.automation.*`,
`org.insights.*`, `org.conversations.*`, `org.workflows.*`, `org.intelligence.*`
mirrored in `fe/lib/types/permission-schema.ts`.

## Frontend

Intelligence routes under `fe/app/(main)/(intelligence)/` with components in `fe/components/*`.
Agent settings use a multi-section detail page (legacy Bot Settings IA). Middleware gates use domain permissions.
`/intelligence-settings` is a tabbed structured page (`fe/components/intelligence-settings/`: AI & engines, Bot defaults, Desktops, Vault, Usage, Transfer). `/companion` (`fe/components/companion/`) manages paired devices. `/companion/setup` is a public hosted pairing page (no mdns) where a device enters the code and calls `POST /api/v1/companion/pair`.

### Unit tests (P3 Bot Builder)

- `test_unit_be/tests/v1/bot_builder/test_capabilities.py` — capability contract, policy defaults/issues, validation against references, config hash.
- `test_unit_be/tests/v1/bot_builder/test_sql_definitions.py` — mapping parsing/issues, column inference, snapshot fingerprint, semantic definitions.
- `test_unit_be/tests/v1/bot_builder/test_engines_integration.py` — DB-backed lifecycle (approve/retire, second approver, tenant isolation, secrets never returned, publish/rollback/conflict, policy revision).

### Unit tests (P6)

- `test_unit_be/tests/v1/intelligence_settings/test_settings_service.py` — validation, legacy normalization, cross-refs, vault resolution without value exposure, export.
- `test_unit_be/tests/v1/companion/test_companion_service.py` — code hashing, pair/expiry, device auth, revoke/regenerate, throttle.
- `test_unit_be/tests/intelligence_runtime/test_settings_resolution.py` — org engine/model/budget defaults vs agent overrides.
- `test_unit_fe/tests/utils/intelligence-settings-types.test.ts` — client helpers/validation.

### Bot Settings depth, skills, memory, computer (P1 / P2 / P4)

- **Agents** (`009_agents_settings_depth.sql`): typed JSONB sections validated in `agents/settings_schema.py` (computer "works on", MCP servers, connector grants, tool scope, outbound policy, chief of staff, avatar, Slack, data room). Only vault *references* are accepted — raw-secret prefixes are rejected. Every update writes an `agent_revisions` row (before/after of changed fields) powering history, undo (`before`) and rollback (`after`). `prompt-preview` renders what the model sees (no model call); `usage` aggregates usage events per agent.
- **Skills / memory** (`006_skills_memory.sql`): `skills` (+ `agent_skills`) are hosted equivalents of skill folders with a staged enable: a skill is live only when `status = approved` **and** assigned+enabled for the agent. Static review flags block credentials and warn on prompt-injection/destructive commands. Memory supports org/agent scope, topics and a journal; `agent_context` injects soul, scoped memory and live skills into the system prompt (`prompt.py`), and `skill_list`/`skill_read`/`memory_*` tools expose them to the loop.
- **Computer / browser** (`007_computer_runtime.sql`): `intelligence_runtime/browser/` runs Playwright on one dedicated thread. Policy: feature flag `INTELLIGENCE_BROWSER_ENABLED` (default off), SSRF guard (private/link-local blocked unless `INTELLIGENCE_BROWSER_ALLOW_PRIVATE`), per-request route interception, domain allow-list from the Desktops profile (fail-closed when the profile is missing), per-session action budget, evidence artifacts capped at 2 MB, typed text never persisted. Install with `pip install -r be/requirements-browser.txt && playwright install chromium`.
- **Model fallback**: `intelligence_runtime/providers.py` `FallbackProvider` walks `agent.model_fallback` (engine id or `providerId:model`) then org bot-default fallbacks when the primary degrades; API keys resolve via vault env references only.

Unit tests: `tests/v1/agents/` (service + settings schema), `tests/v1/skills/`, `tests/v1/computer/` (browser + desktop worker), `tests/v1/bot_builder/test_mssql_driver.py`, `test_tool_execute.py`, `tests/v1/intelligence_settings/test_usage_webhook.py`, `tests/intelligence_runtime/test_browser_policy.py`, `test_providers.py`.

### P8 runtime deepen

- **SQL**: connectors resolve passwords only from Intelligence Settings vault env refs; every live statement is SELECT-only and rolled back; write-capable logins are refused.
- **Desktop**: hosted subset only — no Electron/cua-driver OS input; screenshots are placeholder PNGs with audited step evidence.
- **Slack**: vault bot tokens; `xoxb-mock-*` / `xoxb-test-*` short-circuit for integration-ready mocks without a workspace.

## Requirement-to-component map

| BRD ID | Status |
|---|---|
| INT-01…INT-11 | Scaffold landed; deepening to parity |
| INT-12…INT-14 | In progress (Python runtime, builder, computer) |

## Unit test plan

| Area | Location |
|---|---|
| KB service (including ask citations) + ingest/hybrid | `test_unit_be/tests/v1/knowledge_base/` |
| Data protection (+ PHI matrix) | `test_unit_be/tests/v1/data_protection/` |
| Skills builtins | `test_unit_be/tests/v1/skills/test_builtins_catalog.py` |
| Meetings join stub | `test_unit_be/tests/v1/meetings/test_meeting_join_stub.py` |
| Worktree hosted actions | `test_unit_be/tests/v1/worktrees/test_worktree_actions.py` |
| Agents | `test_unit_be/tests/v1/agents/` |
| Intelligence runtime (P0: tool loop, budgets, approval modes/holds, resume, tools, SSE persistence) | `test_unit_be/tests/intelligence_runtime/` (`test_tool_loop.py`, `test_approval_policy.py`, `test_tools.py`, `test_tool_approval_service.py`, `test_conversation_stream.py`, `test_model_provider_tools.py`) |
| Rooms / routing (P5) | `test_unit_be/tests/v1/conversations/test_room_routing.py` |
| Channels / Slack outbound (P5) | `test_unit_be/tests/v1/channels/test_channel_outbound.py` |
| Chat SSE client parser | `test_unit_fe/tests/utils/sse-client.test.ts` |
| Chat markdown renderer | `test_unit_fe/tests/utils/chat-markdown.test.ts` |
| Automation cron parse | `test_unit_be/tests/v1/automation/` |
| Insights | `test_unit_be/tests/v1/intelligence_insights/` |
| Permission catalog | `test_unit_be/tests/v1/auth/test_permissions_catalog.py` |
