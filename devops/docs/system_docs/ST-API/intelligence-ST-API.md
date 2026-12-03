# Intelligence domains — API system tests (inventory)

Last updated: 2026-12-03  
Related: [`10-intelligence-workspace-SDD.md`](../SDD/10-intelligence-workspace-SDD.md)

Pytest modules should live under `test_st_api/tests/<service>/` when authored.
This document inventories the migrated HTTP surfaces.

## Auth and tenancy

- All routes require JWT + corresponding `org.*` permission.
- Rows are filtered by `organization_id` from the token.
- `super_admin` is not an org bypass.

## Endpoint inventory

| Method | Path | Permission |
|---|---|---|
| * | `/api/v1/knowledge-base/*` | `org.knowledge_base.read/write` |
| POST | `/api/v1/knowledge-base/{id}/ask` | `org.knowledge_base.read` |
| GET/PATCH | `/api/v1/data-protection/policy` | `org.data_protection.read/write` |
| GET | `/api/v1/data-protection/audit` | `org.data_protection.read` |
| POST | `/api/v1/data-protection/preview` | `org.data_protection.write` |
| * | `/api/v1/agents/*` | `org.agents.read/write` |
| * | `/api/v1/automation/schedules/*` | `org.automation.read/write` |
| POST | `/api/v1/automation/schedules/{id}/run` | run-now dispatch (`agent_turn` / `workflow_run` / …) |
| * | `/api/v1/insights/*` | `org.insights.read/write` |
| GET | `/api/v1/insights/usage/grouped` | usage buckets by event/resource type |
| POST | `/api/v1/insights/alerts/evaluate` | evaluate alert rules for org |
| GET | `/api/v1/insights/alert-firings` | alert firing ledger |
| * | `/api/v1/conversations/*` | `org.conversations.read/write` |
| POST | `/api/v1/conversations/` | create direct or `mode=room` with `participantAgentIds` + `routingMode` |
| PATCH | `/api/v1/conversations/{id}` | update participants / routing / channel hook |
| GET | `/api/v1/conversations/{id}/search?q=` | find messages in a conversation |
| POST | `/api/v1/conversations/{id}/messages/{messageId}/pin` | pin / unpin |
| POST | `/api/v1/conversations/{id}/messages/stream` | `org.conversations.write` (SSE: user_message → room_route/room_queue → tool_call/tool_result/approval_required → assistant_delta → assistant_saved → done) |
| * | `/api/v1/channels/hooks*` | channel hook CRUD (`org.conversations.*`) |
| POST | `/api/v1/channels/hooks/{id}/deliver` | Slack/webhook outbound (vault token refs) |
| GET | `/api/v1/channels/deliveries` | delivery audit |
| GET | `/api/v1/tool-approvals/` (`status`, `conversation_id`) | `org.conversations.read` |
| POST | `/api/v1/tool-approvals/{id}/approve`, `/deny` | `org.conversations.write` |
| GET | `/api/v1/intelligence-runtime/tools` | `org.conversations.read` |
| POST | `/api/v1/intelligence-runtime/turns` | `org.conversations.write` |
| POST | `/api/v1/intelligence-runtime/turns/stream` | `org.conversations.write` |
| * | `/api/v1/workflows/*` | `org.workflows.read/write` (Python step runner on run) |
| * | `/api/v1/memory/*` | `org.intelligence.read/write` |
| GET/POST | `/api/v1/memory/{id}/revisions`, `/revisions/{revId}/revert` | memory revision history / revert |
| * | `/api/v1/intelligence-teams/*` | `org.intelligence.read/write` |
| DELETE | `/api/v1/intelligence-teams/{id}/members/{memberId}` | remove member |
| * | `/api/v1/org-graph/*` | `org.intelligence.read/write` |
| PATCH/DELETE | `/api/v1/org-graph/nodes/{id}`, `/edges/{id}` | node update / edge delete |
| * | `/api/v1/meetings/*` | `org.intelligence.read/write` |
| POST | `/api/v1/meetings/{id}/notes` | structured notes |
| * | `/api/v1/task-board/*` | `org.intelligence.read/write` |
| POST | `/api/v1/task-board/reorder` | batch status + sort_order |
| * | `/api/v1/review-queue/*` | `org.intelligence.read/write` |
| GET/POST | `/api/v1/review-queue/inbox`, `/sync-approvals` | unified inbox + tool-approval sync |
| * | `/api/v1/pending-edits/*` | `org.intelligence.read/write` |
| POST | `/api/v1/pending-edits/{id}/apply` | typed apply (agent/memory/KB) |
| * | `/api/v1/worktrees/*` | `org.intelligence.read/write` |
| * | `/api/v1/bot-builder/` (legacy artifacts) | `org.intelligence.read/write` |
| GET/PUT | `/api/v1/bot-builder/overview`, `/policy`, `/runs`, `/audit`, `/teams` | `org.intelligence.read` / write for policy (org admin) |
| * | `/api/v1/bot-builder/sql/*`, `/catalog/*`, `/meaning`, `/tools`, `/templates`, `/bots`, `/bot-types` | `org.intelligence.read/write` |
| POST | `/api/v1/bot-builder/sql/connectors/{id}/test`, `/introspect`, `/query` | live SQL (vault credential; `org.intelligence.write`) |
| POST | `/api/v1/bot-builder/catalog/snapshots/live` | live catalog snapshot from introspection |
| POST | `/api/v1/bot-builder/tools/{id}/execute` | webhook tool execute / dry-run |
| GET/PATCH | `/api/v1/intelligence-settings/` | `org.intelligence.read/write` |
| GET | `/api/v1/intelligence-settings/catalog`, `/usage-summary`, `/export` | `org.intelligence.read` |
| POST | `/api/v1/intelligence-settings/import` | `org.intelligence.write` |
| POST | `/api/v1/intelligence-settings/usage-hooks/deliver?dryRun=` | usage webhook outbound |
| GET | `/api/v1/companion/devices` | `org.intelligence.read` |
| POST | `/api/v1/companion/pairings`, `/devices/{id}/pairing`, `/devices/{id}/revoke` | `org.intelligence.write` |
| POST/GET | `/api/v1/companion/devices/{id}/commands` | staff enqueue / list command inbox |
| PATCH/DELETE | `/api/v1/companion/devices/{id}` | `org.intelligence.write` |
| POST | `/api/v1/companion/pair` | public (one-time code, throttled) |
| POST | `/api/v1/companion/heartbeat` | device bearer token (`ccd_…`) |
| GET/POST | `/api/v1/companion/commands`, `/commands/ack` | device poll / ack |
| * | `/api/v1/computer/sessions/*` (start/stop/status/actions/artifacts) | `org.intelligence.read/write` |
| * | `/api/v1/skills/*` (library, import, **import-url**, review/submit/approve/reject, `agent/{id}` assignment) | `org.intelligence.*`, `org.agents.*` for assignment |
| PATCH/POST | `/api/v1/knowledge-base/{id}/documents/{docId}`, `/reindex` | document update + reindex |
| GET | `/api/v1/agents/{id}/prompt-preview`, `/revisions`, `/usage` | `org.agents.read` |
| POST | `/api/v1/agents/{id}/revisions/{revId}/restore` | `org.agents.write` |
| * | `/api/v1/memory/*` (topics, journal, upkeep; org/agent scope) | `org.intelligence.read/write` |
| GET | `/api/v1/system-status/` | `org.intelligence.read` |

## Suggested ST cases

1. Cross-tenant isolation for agents, schedules, conversations, memory, bot-builder, computer.
2. Ask returns citations and stubbed provider when no API key.
3. Agent PATCH persists soul/model/approval/access fields (`003_agents_parity.sql`).
4. Runtime turn uses agent soul; `manual_only` returns approval_required.
5. Settings (P6): structured PATCH round-trip (`test_st_api/tests/intelligence_settings/`), dangling refs and raw-secret locators → 422, export has no org id/values.
6. Companion (P6): pairing lifecycle, single-use code, heartbeat, revoke → 401 (`test_st_api/tests/companion/`). Public `POST /companion/pair` is also exercised by the hosted FE `/companion/setup` page. Needs a server running the P6 code and org-admin creds.
6b. Settings runtime (P6): turns with `platform-default` agent model pick up org default engine model when configured; agent `model_choice` override still wins.
5. SSE `/intelligence-runtime/turns/stream` emits turn_start → deltas → turn_end.
6. Document create writes content-free data-protection audit; preview redacts sample text.
7. Automation cron job processes due schedules; list runs for a schedule.
8. Insights analytics summary aggregates usage events.
9. P0 runtime (`test_st_api/tests/tool_approvals/`): agent in `ask` mode + stub `!tool memory_write` → pending `/tool-approvals/` row; `approve` resumes and appends an assistant message; `deny` skips; second decision → 409; cross-tenant approval id → 404. Approval modes `ask|edits|auto|full|custom` (+ legacy `require_approval` → `ask`) round-trip on agent PATCH. Conversation `messages/stream` emits `user_message` → `approval_required` → `assistant_saved` → `done` (skips if a live model provider ignores the stub directive).
10. P1/P2/P4 (`test_st_api/tests/skills_agents/`): skill staged review (draft → in_review → approved) and credential-bearing skills cannot be approved; agent revisions record create/update, restore undoes a change, prompt-preview shows instructions, usage envelope; raw secrets in structured agent sections → 422; computer session is not live until `/start` (feature-flag `INTELLIGENCE_BROWSER_ENABLED`, off by default); unauthenticated → 401.
11. Bot Builder engines (unit: `test_unit_be/tests/v1/bot_builder/`; ST when DB up): connector never returns credentials; mapping draft → approve → retire; catalog snapshot proposals; semantic metric needs approved mapping; webhook tools reject private hosts; policy revision conflict → 409.
12. Computer deepen (unit: `test_unit_be/tests/v1/computer/` with fake driver): `/status` + `/artifacts` after screenshot/extract; domain allow-list + private host rejection; action budget exhaustion; feature flag off → 400.
13. P5 rooms/channels (unit: `test_unit_be/tests/v1/conversations/`, `tests/v1/channels/`; ST when DB up): create room with ≥2 agents; `@mention` routes to one member; round-robin advances `turn_cursor`; pin + search; channel hook create rejects raw `xoxb-` token; deliver with vault env ref; cross-tenant hook id → 404 (`011_rooms_channels.sql`).
14. P7 closeout: focused offline units for intelligence_runtime / rooms routing / channels / agents / bot_builder (non-DB) / computer / skills are green. Live ST modules under `test_st_api/tests/{skills_agents,tool_approvals,intelligence_settings,companion}/` **skip or fail without** a running API, org-admin creds, and migrations through `011`. Dedicated `test_st_api/tests/rooms_channels/` module is still inventory-only (case 13) until DB is up — do not mark rooms/channels matrix row `done` on unit coverage alone.
15. P8 must-close (unit: `test_mssql_driver`, `test_tool_execute`, `test_desktop_worker`, `test_usage_webhook`, channels mock token): SQL SELECT-only guard; injected driver test/query; webhook dry-run/execute; desktop hold blocks actions + screenshot evidence; usage webhook dry-run/post; `xoxb-mock-*` short-circuit. Live SQL/`pymssql`, Slack workspace, and migrations through `012` remain external blockers.
