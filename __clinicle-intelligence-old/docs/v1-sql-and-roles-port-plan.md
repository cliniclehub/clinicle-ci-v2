# Porting V1's roles and SQL agent engine into V2: plan

Source: `cliniclehub/Clinicle-Intelligence-V1`, `main` at 54c3d1c plus open PR #39 (b36e94e).
Target: this V2 branch, `claude/database-sql-agent-config-80687b`.
The four research reports (file:line references for every claim) are in the session scratchpad under `research/`.

## What V1 actually has

### Roles (who may do what)
- **Base layer, already identical in V2.**
  - Session scopes `admin` / `client`.
  - Team Cloud roles `owner` / `admin` / `member`, shown as **Super admin / Admin / User**.
  - Per-bot sharing `none` / `view` / `chat` / `edit`.
- **V1 agent platform (PR #5, #11, #12–#24; missing in V2):**
  - A server-built **Principal** (`owner` / `person` / `system`, with an `admin` flag).
  - A published, versioned per-bot **Audience** (`everyone` / groups / people).
  - **Access groups** (`access_teams`).
  - One **authorizer** (`createAuthorizer().evaluate`) that intersects the bot's audience with each resource's audience and gives exact deny reasons.
  - **Effective access / View-as**, the **Access Map**, and an **audit_events** log.
  - Super admin and Admin have the same server powers in V1 main.
- **Only in open PR #39:**
  - **Platform owner** (`OMB_AGENT_PLATFORM_OWNER_EMAIL`, or the desktop owner).
  - **Organization owner** (the Team Cloud owner).
  - **Group managers**.
  - A per-capability **publishing policy** (publish / review / hidden).
  - The owner-enabled **SQL Agent template**.

  This is the only place V1 has a "super user" above admins and an "organization" role.
- `super_admin`, `org_owner`, `org_admin` and `user` as role keys are **not in V1**. They come from the separate clinicle-ci repo.

### SQL engine (`be/ai/server/agent-platform/`)
- **Connections:** connection settings are admin-only.
  - Defaults: port 1433, encrypt on, 500 rows (max 5000), 30 s timeout.
  - The password is kept in the Vault, which is byte-identical in V2.
- **Test, Read the schema and 8 connection checks:** each runs read-only inside a transaction that is always rolled back.
- **Mapping sets:** approved views and columns, row filters (workspace or the asking person's email), entities, relationships, definitions, status mappings, query templates, metrics and values. They are saved as versioned drafts, and approval is a separate recorded step.
- **Bot capabilities:**
  - "Live SQL queries": connection, mapping sets, allowed views, row limit, timeout.
  - "SQL schema knowledge".
- **A query in a turn:** the `sql_query` / `sql_schema` / `data_ask` tools re-check access on every call.
  - The **T-SQL guard** (434 lines) allows one SELECT over approved views and columns, injects the row filters and a TOP, and refuses everything else.
  - The query runs read-only, always rolled back, with a row cap and timeout.
  - The audit stores a hash of the SQL, never the rows.

### Data Context Engine (`analytics/`, PR #8, 1,312 lines)
- **Discovery:** reads `INFORMATION_SCHEMA` plus the `MS_Description` column descriptions. Snapshots are fingerprinted and diffed, with an impact check against published catalogs.
- **Profiling (value sampling):** reads the first 10,000 rows. It keeps the null rate, distinct count, min/max/average and the top 20 values, for short code columns only. Personal, identifier and free-text columns contribute no values.
- **Metadata agent:** local Ollama with JSON output and temperature 0. It proposes descriptions, roles, synonyms, values and metrics, and the server drops anything the profile doesn't support. A person accepts the proposal, edits it and approves it, which publishes it.
- **Answering:** the resolver is deterministic. It produces a typed plan (Ollama only as a fallback). The plan compiles to parameterised T-SQL, the guard re-checks it, and the answer text is built without a model.
- **V1 bugs found by running V1's code:**
  - "this year" / "in 2026" mean all time.
  - "since <date>" means that single day.
  - Arabic matches nothing.
  - On the clinic data, clinic and department names are dropped as personal, doctor names are sampled, and `paid` is treated as an identifier.
  - Profiling ignores row filters.

### UI (`fe/desktop/src/components/bot-builder/`, about 1,830 lines; about 2,070 with PR #39)
- **Settings → Bot Builder**, admin-only, with tabs: Bots, Knowledge, SQL Server, Data catalog, Task tools, Teams, Runs and approvals, Audit.
- PR #39 adds Publishing policy, Bot templates and the readers' **SQL Agent panel**.
- **Access Map**: about 3,800 lines.

## What V2 has today
- **Same base roles, plus departments** (members, managers, access level).
- **Saved SQL Server connections** (Settings → Databases, from this branch), but:
  - the password is stored as plain JSON;
  - any bot may copy whole views into its DuckDB, with no per-bot, per-person, per-view or per-column gate;
  - `data_describe` sends 3 raw values from every column to the model.
- **None** of the V1 platform layer.

## Plan, step by step
Each step lands as its own commit with its tests.

1. **Shared contracts and store:**
   - files: `be/ai/shared/agent-platform.ts`, `agent-platform/db.ts` (`agent-platform.db`; tables for config versions, publications, groups, managers, SQL connectors, mapping sets, snapshots, settings, audit), `schemas.ts`, `principal.ts`, `audit.ts`;
   - add the database to the backup list.
2. **Roles:**
   - Principal from sessions and turns (including PR #39 platform owner / organization owner);
   - access groups and group managers;
   - registry (draft / validate / publish / rollback);
   - authorizer and simulator, people directory, leaver cleanup;
   - routes `/api/agent-platform/*` and `CLIENT_ALLOW`.
3. **SQL guard:** `sql-guard.ts` copied unchanged, with its 13 tests.
4. **Driver and connections:**
   - V1 `mssql-driver.ts` (tedious; verified 9/9 on a real SQL Server).
   - One connection list: Settings → Databases gains V1's fields (row limit, timeout, encryption, turn off), the 8 checks, and Read the schema.
   - The password moves into the Vault.
   - `sqlserver://` snapshot loads become limited to bots granted that connection.
5. **Mapping sets:** drafts, approval, retirement and row filters, plus the bot capabilities "Live SQL queries" and "SQL schema knowledge".
6. **Bot tools in a turn:**
   - a `platform` tool server with `sql_schema`, `sql_query` and `data_ask`;
   - plumbing through the harness MCP proxy;
   - reader answers without SQL or provenance (PR #39).
7. **Data Context Engine:** discovery and snapshots, profiling, the metadata agent on V2's Ollama, the catalog, resolver, planner (with PR #39's refusal of changes), compiler and answers. The listed V1 bugs get fixed, with tests.
8. **UI:**
   - Settings → Bot Builder (Bots, Teams/groups, Runs and approvals, Audit, Publishing policy, Bot templates);
   - a per-bot Capabilities section;
   - Schema mappings and the Data catalog on Settings → Databases;
   - the readers' SQL Agent panel;
   - strings in English and Arabic.
9. **Access Map** (visual canvas, View-as), last.
10. **End-to-end test** on the local SQL Server demo (`sqlserver://clinic`) and qwen2.5 7B: admin, reader and someone without access.

**Out of scope unless asked:**
- governed Knowledge Base spaces (they need V1 Knowledge Base files V2 lacks);
- durable workflows;
- memory gateway;
- task tools;
- Chief of Staff memory;
- the V1 Clinic Orchestrator import.

**Size:** about 5,500 lines of backend and 2,100 of UI, plus about 3,800 for the Access Map and about 2,500 of tests. Steps 3, 7 and 8 can run in parallel once steps 1–2 are in.

## Status (2026-11-19)

Steps 1–10 are in the working tree (one change, not yet committed). Differences from the plan:

- **Came along with PR #39's platform**, since its routes and runtime use them: the memory gateway (`memory-gateway.ts`
  with V2's `cjk-search`), durable workflows, task tools and approvals. Knowledge spaces keep V1's access checks and
  audit but retrieve nothing: creating one answers 501, and Bot Builder hides the document-knowledge capability.
- **Schema mappings and the Data catalog** live in Settings → Bot Builder (as in V1), not on Settings → Databases;
  Databases links there.
- **Done after the port (V1 remaining work #10 and #11):** `agent-platform.db` is in the online backup list, team
  exports leave out personal memory and findings, a restore does not resume its workflows or actions, and the audit
  keeps the decision log's retention window (`devops/docs/agent-app/sqlserver.md`, Backups and the audit).
- **Still open:** the `sqlserver-connections.json.migrated` file left by the move still holds the old passwords
  (delete it once the connections work); `mssql` and `@types/mssql` are unused now that the driver is tedious.
- **Verified live** on the local ClinicDemo and qwen2.5 7B: the eight connection checks, a snapshot, profiling
  without person names or patient ids, a model proposal, review and approval, a published bot, and answers in English
  and Arabic that match hand-written SQL, through the API, the readers' SQL Agent panel and a chat with a bot made from
  the SQL Agent template (it called `data_ask`). A bot with a long chat history full of its own DuckDB queries kept
  using those and once made numbers up: the governed prompt now says to ask the catalog first, and a fresh bot did.
