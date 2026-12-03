# Clinicle Intelligence — living parity matrix

Architecture: **Python FastAPI + Next.js only**. Old Node/Vite code is reference, not shipped.

Status key: `stub` | `api` | `ui` | `runtime` | `done`

| Domain | Old reference | New BE | New FE | Status |
|---|---|---|---|---|
| Agents / Bot settings | `fe/desktop/.../bot-settings/*`, `WireBot` | `be/app/v1/agents/` + typed sections + revisions; VoiceConfig in `access_config.voice`; Data Room sync target KB | `/agents/[id]` embedded Knowledge/Memory/Data Room/Voice editors | **runtime** |
| Chat + turn runtime | `be/ai/server` turns/tools | `be/app/intelligence_runtime/` (+ `todo_write`/`todo_update`) | `/chat` | runtime |
| Knowledge base | bot KB + org KB | PDF/office + hybrid + **Milvus semantic** when `INTELLIGENCE_VECTORS=1` + Data Room sync (`050`) | `/knowledge-base` (+ agent embedded search/sync) | **runtime** |
| Data protection | clinic/data policies | speech/refuse/instances (`013`) + **PHI matrix + admin overlay** (`050`) | `/data-protection` matrix + overlay UX | **runtime** |
| Memory | MemorySection / MEMORY.md | team kind + revisions (`013`) + **tree overview** | `/memory` (+ agent tree/tidy) | **runtime** |
| Skills | skills folders + staged enable | HTTPS import + **builtins catalog/import** (Postgres-backed) | `/skills` builtins + URL import + review flags | **runtime** |
| Automation / routines | routines/* | action dispatch + run-now | `/scheduled` | runtime |
| Workflows | Bot Builder workflows | Python step runner | `/workflows` | runtime |
| Insights / alerts | usage panels | alert evaluator + firings | `/analytics`, `/alerts` | runtime |
| Teams + TeamMap | Bot Builder teams + `TeamMapPage` / `/api/team-map` | members CRUD + **agent membership** + map projection + instructions + compose (`051`) + **import/export packages** (`052`) | `/teams` directory + **TeamMap canvas** + import/export | **runtime** |
| Org graph / AccessMap | AccessMap + apply | typed nodes/edges + apply-auth ledger (`050`) + view-as preview + **staged grant/revoke apply + layout + department ACL** (`052`) | `/org-graph` canvas + Apply auth + preview + grant/revoke + dept ACL | **runtime** |
| Orchestrator | `me/orchestrator` + roster | **`/orchestrator/me` + `/orchestrator/roster`** (`052`) | `/orchestrator` | **runtime** |
| Published apps | `/api/published-apps` | **`published_apps` catalog + framing** (`052`) | `/published-apps` | **runtime** |
| Files browser | `/api/files` + FilesView | **`intelligence_files` browser + media asset listing** (`052`) | `/files` | **runtime** |
| Calendar multi-bot rooms | `/api/calendar-calls` | **`calendar_calls` + room join → conversation** (`052`) | `/calendar-calls` | **runtime** |
| Meetings | meetbot tools | platform/url/notes + **join/transcribe/live cards** (external join stubbed) | `/meetings` full product flow | **runtime** |
| Task board | TodoWrite (chat) | reorder API + **todo tools** | `/task-board` DnD + reorder | **runtime** |
| Review queue | ApprovalCard / inbox | inbox + sync-approvals | `/review-queue` | runtime |
| Pending edits | SOUL/profile confirms | typed apply | `/pending-edits` | runtime |
| Worktrees | git shadow checkpoints | metadata + **hosted actions** (`050`); no git harness | `/worktrees` checkpoint/archive | **ui** (honest) |
| System status | install health | `be/app/v1/system_status/` | `/system` | done |
| Bot Builder | agent-platform | engines + live SQL + webhook execute | `/bot-builder` | runtime |
| App settings | settings/* | usage-webhook delivery | `/intelligence-settings` | runtime |
| Computer / browser | ComputerPanel | Playwright + desktop worker | `/computer` | runtime |
| Channels / group chat | GroupView | rooms + Slack/webhook mock | `/chat` | runtime |
| Companion / phone | PhonePage | pairing + command inbox | `/companion` | runtime |
| Tool approvals | ApprovalCard | hold/approve/deny + resume | Chat approval cards | runtime |

Migrations: `003`–`013` under `devops/db-migrations/` plus **`050_ui_domain_parity_depth.sql`**, **`051_team_map.sql`**, **`052_hostable_parity_gaps.sql`** (AccessMap layout/orchestrators, published apps, intelligence files, calendar calls).

**Migration status (P11, 2026-12-03):** Applied locally via direct `psql` (Compose migrator still blocked without Docker container): through **`052_hostable_parity_gaps.sql`** recorded in `ci.schema_migrations`. `make migrate-db TARGET=local` still errors with “Local Postgres container not found” even when port 5432 answers.

**P10 TeamMap closeout** (unchanged): Teams → runtime with TeamMap canvas; Worktrees → ui (honest).

**P11 hostable gaps closeout:**
1. **AccessMap staged apply / grant-revoke** — `GET/POST /org-graph/access-map` (+ layout, revision conflict).
2. **Department → bot ACL** — `POST /org-graph/access-map/department-acl` publishes team id into agent audience from membership.
3. **Team import/export** — `POST /intelligence-teams/export|import` package JSON.
4. **Published apps** — hosted catalog + framing check.
5. **Files browser** — folder entries + media asset listing.
6. **Calendar multi-bot rooms** — schedule calls and open room conversations.
7. **Orchestrator page** — my orchestrator + roster preview.

### Remaining hostable gaps

| Gap | Notes |
|---|---|
| *(none deferred from the P11 list)* | Prior deferred hostable gaps above are now at **runtime** |
| Worktrees git harness | Still **ui** only — see Electron leftovers |

### Electron / local-only leftovers (cannot mark hosted `done`)

- **Git worktree harness** — create/checkout/pull/push, on-disk paths, agent cwd scout (`/api/teams/scout?cwd=`)
- **Live meetbot guest join** — desktop Electron guest; hosted join stays stubbed
- **mdns / local companion discovery** — hosted uses pairing + command inbox only
- **OS computer-use / local VM / Boat team computers** — CanvasComputers, map-computers, human desktop control; hosted Computer uses Playwright/desktop worker only
- **ConeShare / Docling binary pipeline** — hosted uses extracted text + stub Data Room sync
- **Desktop shell** — `window.ogb`, caption chrome, remote-client mode, local browser profiles / PiP, OS audio capture
- **Netlify / mausbot.page publish pipeline** — hosted published-apps is a registry; does not deploy Netlify sites
- **Compose-based `make migrate-db` without Docker Desktop** — infra leftover

**Hosted feature parity verdict:** Core intelligence domains that can run on FastAPI+Next are at **runtime** (or `done` for system status), with Worktrees honestly at **ui**. Electron/local-only leftovers stay documented and are **not** faked as done.

P11 verification (offline units): AccessMap audience helpers, team package export shape, published framing host check, files path normalize, calendar schedule clean, orchestrator may-access → `test_unit_be/tests/v1/{org_graph,intelligence_teams,published_apps,intelligence_files,calendar_calls,orchestrator}/`.

Last updated: 2026-12-03 (P11 deferred hostable gaps)
