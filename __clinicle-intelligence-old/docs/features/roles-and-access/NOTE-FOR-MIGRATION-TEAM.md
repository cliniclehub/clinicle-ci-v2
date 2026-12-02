# Note for the migration team: roles and access work in Node

Date: 2026-11-29. Rewritten once on 2026-11-30 for the whole branch, `roles/phase6` (Phases 0, 3, 4, the Phase 5 dry run and Phase 6), which is built in Node and not merged. It goes out with the one PR. From: Kareem Zalloum.

## What is planned
Plan: `docs/features/roles-and-access/PLAN.md`.

The clinic's go-live needs per-user permissions that admins configure in the app. This work is built **in the Node server now**, and Slice 8 ports it to Python later with parity tests.

- **A permission catalog:** every area × action (View, Create, Edit, Delete, Export, Print, Approve, Use), plus grants on single items (a bot, a knowledge base, a data source, an API tool).
- **Editable role templates:** Admin, Head and Staff are seeded to reproduce today's rules exactly, and the clinic can edit them. The Owner holds every permission and cannot be edited. The clinic can add roles.
- **Per-user edits:** an admin ticks or unticks single permissions on a user.
- **Fixed guard rails:**
  - Nobody can grant more than they hold.
  - Owner-only powers stay with the owner.
  - No permission exists to read another person's private conversation.
- **One check, `can(person, permission, item?)`,** replaces the fixed staff route rules and the scattered owner/admin checks. A test fails if a route declares no permission.

## What waits for Slice 8 (not built in Node)
- Username sign-in, with email optional.
- The admin-approved first-sign-in and forgot-password flow with a match code.
- A second sign-in factor for platform accounts.

## Small changes from branch `roles/phase1-gaps`, already merged into `roles/phase0`
- **The clinic server install keeps conversations local-only** through a new tighten-only setting, `OMB_DATA_PROTECTION_CONVERSATIONS`. The code default is unchanged, and the Python policy port matches.
- **Department walls apply to bot-to-bot hand-offs.**
- **`Principal.is_admin` is renamed `has_admin_scope`** (done, in `be/app/src/clinicle_app/core/principal.py`). Owner-only routes must use Node's signed owner decision.

## What Phase 0 built (Node only)
- **The catalog**: `be/ai/server/permissions/catalog.ts`. Each key is `area.action`, for example `bots.edit`. Keys are permanent and never renamed. A removed key moves to `RETIRED_PERMISSION_KEYS`, which is empty now. Scopes are `all`, `in`, `headed` and `own`.
- **The seeds**: `seed.ts`. They reproduce today's rules for Staff, Head of department and Admin. The Owner holds every key through `ownerAuthority`. Only the clinic's edits are stored.
- **`resolve.ts`**: the pure check. It takes a person's facts and the stored grants, and answers for a key and, optionally, an item.
- **The gate**: `gate.ts` and the route table `ROUTE_ACCESS` in `routes.ts`. A route that declares no permission needs the admin default (`system.unlisted`). Only a clinic person session goes through it.
- **The guard rails**: `guard.ts`. Nobody gives more than they hold. The owner's powers are never given. A set of keys is held only by admins (`adminsOnly`). The last role editor on an ownerless clinic cannot be removed (`last_role_editor`).
- **The API**: `/api/access/*`, in `routes/access.ts`. The screens are in `fe/desktop/src/components/access/`.
- **Heads' additions** to a department wait for an admin (`department_requests`). **Routines** have an author record (`routine_authors`).

## What changes for you in Phase 0
- **New tables in `people.db`.** `permission_roles`, `permission_role_members`, `permission_grants` (a role's or a person's ticks and unticks, with an optional item), `department_requests` and `routine_authors`. Two new `people_meta` rows: `permissions_schema` = `1` and `permissions_generation` = `0` (it goes up on every write). The tables are added next to the old ones; nothing existing changes. The writers are still only Node: the server and `openmausbot people`. Slice 8 moves `people.db` whole, these tables included.
- **Nothing else changes for the Python child.** The signed principal keeps its fields. Node still decides every role question and signs the result. `scopes` in the header are now the gate's scopes for this request. An admin unticked on a route that declares `full` arrives without `admin`. A person elevated on a route arrives with it. `isAdmin` in the platform reads keeps its formula (admin scope after the gate, and app role admin), and `/v1/kb-rights` keeps its shape. Your contract seeds (`clinic_people_seed.ts`, `platform_people_seed.ts`) answer the same while the roles are as seeded.
- **The audiences** on knowledge spaces and mapping sets stay in `agent-platform.db`, written by Node through the platform's write path. Phase 0 adds no writer. A person's personal untick of one is stored in `permission_grants`.
- **Files we changed that may meet yours**: `request-auth.ts` (the gate hook), `people-store.ts`, `host/people-host.ts`, `routes/people.ts`, `routes/team-roles.ts`, `host/bot-access-gate.ts`, `agent-platform/authorization.ts`. Phase 0 itself changed nothing under `be/app` or `python-app/`, but `roles/phase0` carries the `roles/phase1-gaps` changes there: `core/principal.py` (the `has_admin_scope` rename; a call to `principal.is_admin` breaks), `dataprotection/policy.py`, `shadow.py`, and their tests, including the cross-language policy harness in `be/app/tests/crosslang/`.

## What Slice 8 must port, with parity
- The catalog keys.
- The seeds, as `be/ai/server/permissions/goldens/seeded-roles.json`: for Owner, Admin, Head and Staff, the keys each holds.
- `can()` (`resolve.ts`) and the guard rails (`guard.ts`).
- The parity fixtures. `goldens/access-cases.json` has made-up people, grants and items, and 83 cases, each `{subject, key, item, expected}` with the decision and its reason. A Python port must give the same answers.
- The route samples and the actor grid in `be/ai/server/testing/permissions-legacy/`, so Python's front door can be compared on the same matrix.

## What Phase 3 built (Node only): Clinicle support
- **A fixed platform role**, `permissions/platform.ts`: `PLATFORM_GRANTS` (what it holds) and `PLATFORM_ROUTES` (the only routes a platform session reaches, each with its scopes and whether it is logged). Every other request is refused with `serverError.platform.noContent`. Nothing is stored for the role.
- **A new table in `people.db`**: `support_log`, with the meta row `('support_log','1')`. Written before each support request runs; support cannot change or delete it. Retention is `clinic.supportLogRetentionDays` (365, 30 to 3650).
- **A new owner-only catalog area**, `owner-support-log`, action `view` only. The owner reads the log at `GET /api/support-log`.
- **New projections for support**: `GET /api/platform/engines`, `/bots`, `/people` and `PATCH /api/platform/bots/:id/model`; traces for support carry an error class and a detail length, never text. Support's own app has the tabs Overview, Bots, Engines, People, Traces and Updates.
- Rolling back to Phase 0 code ignores the table, and support's reach falls back to the old list.
- **To port in Slice 8**: `support_log` and its meta row, `PLATFORM_ROUTES` and `PLATFORM_GRANTS`, the `owner-support-log` area, support's content-free projections (the error classifier in `usage-trace/support-view.ts`), and the rule that a request is logged before it runs and refused when the log cannot be written (`support_log_unavailable`).

## What Phase 4 built (Node only): data access by role
- **New tables in `people.db`** (in `PERMISSIONS_SCHEMA`, `permissions/schema.ts`; `permissions_schema` stays `1`), each with its own meta row, `INSERT OR IGNORE`:
  - `permission_role_items` (`permissions_role_items` = `1`): a clinic role's allow on a Knowledge Base (`knowledge.use`, kind `knowledge-space`) or a mapping set (`clinic-data.use`, kind `mapping-set`). App roles and people never have a row here. A person's untick stays in `permission_grants`. The Slice 8 `can()` port reads it.
  - `permission_api_tools` (`permissions_api_tools` = `1`): the registered API tool ids (`tool_…`, `mcp:SERVER`, `mcp:SERVER:TOOL`). A registered id is held only through `clinic-data.use` on it.
- **Settings** (in `clinic.*`, owner only, `clinic-config.ts`): `access.apiToolsMax` (100), `access.checkNewApiTools` (true), `access.heldAreas` (`["medical-records"]`).
- **Audit rows** (category `people`): `role.import`, `api-tool.register`, `api-tool.unregister`.
- **The role import** (`POST /api/access/roles/import`, `permissions/role-import.ts`, `shared/role-mapping.ts`) is pure planning plus one store batch. A Python port can reuse the plan rules. Role names in the file match live role names ignoring case, and the Phase 5 check uses the same names.
- **Row filters** `department` and `clinic_role` in a mapping set's object (`agent-platform/schemas.ts`, `sql-guard.ts`, `sql-connectors.ts`). Python must learn them before it runs governed SQL for a clinic that uses one:
  - `stored.py` `_ROW_FILTER` gains the two sources, with `values` and `allRows`.
  - `sqlguard.py` gains the `IN (…)` form (a fixed count of parameters; unused ones are bound NULL).
  - `authorization.py` gains `granted` (the role-item allow), asked after `denied`. It also lacks Phase 0's `denied` today.
  - `platform-read` must stay off on an install with a department or role filter. It is off in the image.
- **`Principal.room`** (`agent-platform/principal.ts`, optional, set only by `turnPrincipal` for a turn in a room). The Phase 4 hooks treat a room as nobody.
- **Conversation marks**: task field `roleData` (person keys) beside `lockedData` in `host/conversation-data.ts`. It is set before a call that uses role-granted data, a department or role filter or a registered API tool. Data tools refuse anyone behind the conversation who is not in it (`data.refused`, reason `role_data_shared`). A child's mark merges into its parent on hand-back.
- **Until Slice 8:** shadow `sql` and `grants` comparisons skip or differ for clinic people with role grants (shadow is demo-only). A registered custom MCP server's own tool calls run in the engine with no hop through this server, so they cannot be marked, only kept off a turn whose asker does not hold them.
- **Rollback to Phase 0 code:** the two tables are ignored, role-granted items close again, registered API tools open again, and a mapping set holding a department or role filter fails to parse (fail closed).

## What Phase 5 built (Node only): the staff-list check
- **Dry run only.** `POST /api/people/import/dry-run` (`people.create` at `all`) and `openmausbot people import FILE --dry-run` read an .xlsx and answer counts and problems: no names, no phone numbers. Nothing is stored, no admin-activity row, no live frame. Code: `be/ai/server/people-import/` (`sheet.ts`, `split.ts`, `plan.ts`, `cli.ts`) and `routes/people-import.ts`; the wire type is `be/ai/shared/people-import.ts`. The command line opens `people.db` read-only.
- **No tables.** `POST /api/people/import` answers 409 `import_needs_usernames` without reading the body.
- **The role names** the check matches are the clinic's live role names, which the role mapping import (P4) creates. Run that import first.
- **Role aliases (leftover L8, after Phase 5).** One more `people.db` table in `PERMISSIONS_SCHEMA`, additive with its own meta row (`permissions_role_aliases` = `1`): `permission_role_aliases(name, role_id, created_at, created_by)`, primary key `(name, role_id)`. A version-2 role mapping file's `aliases` (a staff-list role name for several of its roles); the role import replaces every row in its batch, and a deleted role's rows stay so the staff-list check reports the alias. It grants nothing by itself; only the staff-list planner reads it. Rolling back ignores the table. Phase 6 classifies it with the other `people.db` tables.
- **To port in Slice 8:** the planner (`people-import/plan.ts`, `split.ts`), the sheet reader's limits (2 MiB, 200 zip entries, 20 MiB unzipped) and the wire type `shared/people-import.ts`. The apply tables are not created in Node.
- **Slice 8 builds the apply path** after username sign-in, from the notes in SPEC-P34.md P5 §3.8: the request with `expect`, the order of steps, the two tables, the pilot hold per account and the activate route. The planner is pure and can be ported as is.

## What Phase 6 built (Node only): organisation ids, hand-overs, sites
Spec: `SPEC-P6.md` (kept outside the repo with the design notes). Python code changes: none.

### Organisation ids
- **The organisation id is the existing workspace id** (`ws_<uuid>`, `agent-platform.db` `platform_meta.workspace_id`). Nothing new is minted. Your `PlatformDB.workspace_id` is the organisation id.
- **`agent-platform.db`: no schema change.** Python reads and writes it as today.
- **`people.db`: 13 old tables.** They are the 12 from Phases 0, 3 and 4 plus `permission_role_aliases` (leftover L8):
  - `people`, `people_meta`, `support_notices`, `support_notice_seen`, `support_log`;
  - `permission_roles`, `permission_role_members`, `permission_grants`, `department_requests`, `routine_authors`;
  - `permission_role_items`, `permission_api_tools`, `permission_role_aliases`.

  Each gains a nullable `workspace_id` column, and `people_meta` gains the rows `workspace_id` and `tenancy = '1'`. NULL means "written by an older server"; Node labels such rows at its next start.
- **Two new tables, born scoped:** `permission_delegations` and `sites`. Their `workspace_id` is `NOT NULL` with a length check, and every index starts with it. That makes 15 `people.db` tables, all classified in `server/tenancy/tables.ts`.
- **Unique rules stay file-wide** (email, one owner, role names, `people_meta.key`) until several clinics share a process.
- **Every Node statement on `people.db` filters by `workspace_id = :ws`.** When Slice 8 moves `people.db`, keep the column and the filter.
- **Restoring another install's backup:** `people.db` adopts the restored `agent-platform.db` id at the next start. Every row, hand-overs and sites included, is relabelled, and the old id is kept in `people_meta.workspace_previous`.
- **`people.db` is not in workspace backups.** Before testing on real data, back it up: `sqlite3 <data>/people.db ".backup '<data>/.backups/people-<date>.db'"`.
- **Nothing changes for the Python child.** The signed principal has the same fields. One clinic per process means Python's workspace is the one in `platform_meta`.

### The scoped-query checker (Slice 8 must port it)
Node refuses a statement before it runs when it breaks one of these rules. Code and tests: `be/ai/server/tenancy/scoped.ts` and its tests. It is a structural check of the SQL text, not a parser.

| Rule | In plain words |
|---|---|
| C1 | No quoted identifiers (`"name"`). Comments and string contents are ignored. |
| C2 | `CREATE`, `ALTER`, `DROP`, `PRAGMA` and transaction statements pass. |
| C3 | Tables come from `FROM`, `JOIN`, `UPDATE` and `INTO`. A table function must be on the short allowed list. |
| C4 | A table that is not in the table map is refused. |
| C5 | No comma joins. Use `JOIN`. |
| C6 | Each tenant table reference needs its own `workspace_id = :ws` in its own sub-select and compound arm. A join's `ON` filter counts for the table it joins. |
| C7 | No `OR` beside the filter, unless the alternatives are in parentheses. |
| C8 | `workflow_steps` and `workflow_checkpoints` are reached only through their run. Read or update: `run_id IN (SELECT id FROM workflow_runs WHERE … workspace_id = :ws)`, or an inner join `ON workflow_runs.id = child.run_id`. Insert: `INSERT … SELECT id, … FROM workflow_runs WHERE … workspace_id = :ws`. A conflict on a child must name `run_id`. A rewritten insert adds nothing when the run is missing, so Node checks `changes` and throws what it threw before. |
| C9 | An insert into a tenant table lists `workspace_id` and gives it `:ws` in every row. |
| C10 | No numbered parameters (`?1`). |
| C11 | In `agent-platform.db`, where `= ?` is allowed, the workspace id must be among the parameters. |
| C12 | No `INSERT OR REPLACE` or `REPLACE INTO` on a tenant table. An `ON CONFLICT … DO UPDATE` ends with `WHERE <table>.workspace_id = :ws`. `INSERT OR IGNORE` is fine. |
| C13 (new SET rule) | A `SET` never writes `workspace_id` of a tenant row, or `run_id` of a child row. It would move the row to another organisation or run. |

Why this matters in Python:
- **Two Python statements would fail C8.** `be/app/src/clinicle_app/agentplatform/reads.py:656` reads `workflow_steps` and `:689` reads `workflow_checkpoints`, each by `run_id` alone. They are safe today because the caller read a scoped run first, but the checker cannot see that.
- **Six Python writes would fail C12.** They name `workspace_id`, but no upsert ends with the `WHERE` that C12 asks for, and one replaces. All are in `be/app/src/clinicle_app/agentplatform/semantic/`:
  - upserts with no `WHERE <table>.workspace_id = :ws`: `registry.py:862` and `roles.py:100` (`platform_settings`), `retrieval.py:110` (`semantic_index`), `onboarding_graph.py:330` (`semantic_proposals`) and `checkpoint.py:244` (`graph_checkpoints_py`);
  - `checkpoint.py:271` builds `INSERT OR REPLACE INTO graph_writes_py` for a special write (an interrupt, a resume, an error). Node's copy of this statement in `checkpointer.ts` became an upsert in P6-4; the Python copy needs the same change.

  The checker refused each of these when run on its text. The `INSERT OR IGNORE` form of `checkpoint.py:271` passes.
- **The unscoped Python mirrors.** About 55 Node statements lacked the filter, mostly `UPDATE … WHERE id = ?` after a scoped read (the list is in SPEC-P6 §S6-4: `workflows`, `memory-gateway`, `registry`, `sql-connectors`, `metadata-agent`, `clarifications`, `retrieval`, `actions`, the publications stamp). Node now filters them all, with the same results on one workspace. The eight Python statements above are the ones we checked. The checker has not been run over all of Python's SQL, so there may be more. When Slice 8 ports the checker, run it over every Python SQL string (read multi-line statements whole) and fix what it reports.
- **Also classified `tenant`:** `graph_checkpoints_py` and `graph_writes_py` (defined in `semantic/checkpoint.py`, created by nothing yet). A new Python table fails the classification test until it is added to the map.

### Status codes and the mirrored checks
- An id of another organisation answers the ordinary 404 (the scoped by-id lookups).
- **Eleven checks on "a principal of another workspace" are unchanged** and cannot be reached with one clinic per process (decisions R-C2 and R-T4):
  - **Six Node-only 403s:** builder policy, semantic resolve, semantic overview, glossary, and group managers (two sites).
  - **Five that Python mirrors, kept as they are:** `authorization.py` (two), `semantic/roles.py` (two) and `onboarding_graph.py`.
- Slice 8 moves all eleven to 404 together, on both sides, so Node and Python keep answering alike until then.

### Approvals handed over
- **What can be handed over:** department requests only (`departments.approve`; `DELEGABLE_KEYS` has one entry). Bot cards, data sources, the finance second approver and owner powers are never handed over. There is no amount cap.
- **The table:** `permission_delegations` (delegator, delegate, key, start, end, revoked time), with the meta row `permissions_delegations = '1'`. Rows are never deleted.
- **The rules, D1-D12:**
  - the delegate decides what the delegator may decide, read live;
  - it is not passed on, never makes anyone an admin, and is never part of `resolve()` or its cache;
  - a delegate never decides their own request;
  - it counts only while the delegator still holds the key and both people are active clinic people;
  - times need a zone; the server stores epoch milliseconds;
  - the same pair and key cannot overlap;
  - each use is logged with both names.
- **The longest hand-over** is 30 days unless the owner sets it (1 to 365) in People, "Approvals handed over". It is the meta row `delegation_max_days`, written only when the owner changes it. There is **no `config.json` key** for it.
- **Unticks, about the delegate:**
  - a delegate whose role simply lacks the key may still receive a hand-over (the role-level untick is allowed);
  - a delegate whose own personal row unticks the key gets nothing from any hand-over, and creating one for them is refused (409 `delegate_removed`);
  - so a hand-over never undoes a personal untick, such as the owner's on an admin.
- **Delegator side:** a delegator who loses the key (unticked, demoted, disabled) grants nothing, and the row shows as paused. It counts again if they regain the key before it ends.
- **Only a clinic person session** creates, ends or lists hand-overs, and sets the limit. A script token or the local loopback is refused (403 `access_forbidden`).
- **Routes:** `GET` and `POST /api/access/delegations`, `POST /api/access/delegations/dl_…/revoke`, `PUT /api/access/delegations/limit` (owner only). On two existing rows, `GET /api/access/requests` and `POST /api/access/requests/:id/approve|deny`, a `delegated` field lets a delegate through the gate with their own scopes.
- **Audit (admin activity, category `people`):** `delegation.create`, `delegation.revoke`, `delegation.limit`, and `after.delegation` on the existing request approve and deny rows.
- **To port in Slice 8:** the table, `DELEGABLE_KEYS`, D1-D12, the gate fallback on the two routes, and the audit fields. Phase 0's equivalence test gains only the delegation rows (decision 2).

### Sites (the model only)
- **Table `sites`** (born scoped; meta row `sites = '1'`): `id` (`s_…`), `name` (1 to 60 characters after trim), `created_at`, `created_by`. Nothing reads it for access.
- **One default site, "Main branch"**, created once at open, and never a second one after a rename or after adopting another install's id.
- **Rename:** `GET /api/sites` and `PUT /api/sites/default` `{ name }`, both on the `settings-server` key (admins only), audited as `site.rename` (before and after). The Settings row is "Branch name". The name is the clinic's own text and is not translated.
- No limits, time zones or links to people or departments are built. They plug in later.

### Rolling back to the code before Phase 6 (or to `main`)
1. **Remove `clinic.access.*` and `clinic.supportLogRetentionDays` from `config.json` first (R-C1).** Older code has strict schemas and rejects the whole file when it meets those keys, then runs on defaults. This hazard comes from Phases 0 to 4; Phase 6 adds no key.
2. Start the older code. It opens `people.db` and ignores the new column, the two new tables and the meta rows. Its inserts leave `workspace_id` empty.
3. Hand-overs stop working (the old code has no such table, so it fails closed). Sites are unused either way.
4. Starting the new code again labels the empty rows. Nothing is lost.
5. The data format stays `{writes:1, reads:1}`. `agent-platform.db` is untouched either way.

## What we ask of you
- Tell us if an open slice touches people, team roles, route rules or the agents peer roster.
- Before Slice 8 resumes, agree with us on the signed `access` claim in the spec (§B-3.16). It carries: the schema version `v`, the generation, the person id, `ownerAuthority`, the keys held with their scopes, the app role, the departments they head and the departments they are in, and the viewer kind (`all` or `member`). Questions about one item go to the server over the host socket. Phase 0 sends none of this. We recommend keeping `scopes` as the per-request elevation too, so Python never re-derives a decision Node made.
