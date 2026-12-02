# Roles and access, Phases 3, 4 and 5 (dry run): merged spec

Written 2026-11-30 by the completeness and safety critic, from `design-p34/design_p3.md`, `design_p4.md` and
`design_p5.md`, checked against the decisions and the code of `roles/phase0` (`~/pr49-roles-p0`, HEAD `8da2e145`,
read-only). Phase 0 (SPEC.md) is built and is not redesigned here.

How to read this file:
- §0 holds the decisions verbatim. §1 is how to build. §2 is the shared contract. §S holds the critic's cross-cutting
  fixes: **every part honours them, and where a part's text disagrees, §S and the part's own "X-0 Corrections" win.**
- Parts P3, P4 and P5 keep the designers' text, with the corrections applied in place where they were simple (marked
  `[fix S34-n]`) and listed at the top of each part.
- §R lists the decisions the user may revisit.

Not in scope (wait for Slice 8): username identity, the admin-approved password flow with match code, the second
sign-in factor (A1–A4), and P2's support-reset change. Patient medical records stay off (PHI review). The real staff
list never enters the repo, tests, logs or prompts; dry runs and tests use made-up people.

---

## 0. Decisions (verbatim)

### 0.1 `~/clinicle-intelligence-pr49-notes/rbac/decisions-2026-11-29.md`

# Roles and access: user decisions (2026-11-29)

Inputs: C:\Users\pc\Desktop\User List.xlsx (179 active people, 22 departments, 49 role strings, several roles per person glued together, no emails, 2 duplicate names)
and C:\Users\pc\Desktop\Role List.zip (47 PDFs of the clinic management system: 313 screens x create/read/update/delete/print/export).
Role names in the user list that have no PDF: Super Admin, SysAdmin, Store Manager, Warehouse Manager, ID Verification.

1. Two layers. The app's roles (owner/admin/head/staff) run the app; management-system roles decide which clinic data each person's AI may answer from. The mapping is per-clinic data, not code.
2. Sign-in by username + password; email optional later ("Username or Email").
3. Admin never sees a password. First sign-in and forgot-password use one flow: user requests on the login page -> one pending request per account (server-side, no new one until denied/expired) -> the requesting browser shows a match code the person reads to the admin -> admin verifies and approves -> only that browser sets the password, within a time limit. Another browser sees only "a request is pending, contact your admin".
4. Conversations local-only by default; only the owner can allow named hosted models.
5. Data the AI will use: APIs (mostly), the management-system database, Knowledge Bases, patient medical records (records wait for the PHI review, owner question A3).
6. Owner = CEO; admins = IT (Super Admin, SysAdmin).
7. Rollout: import all 179, switch on one or two departments first (pilot), then the rest.
8. Several roles per person: union of all roles.
9. Heads adding people: takes effect only after an admin approves.
10. Bot-to-bot hand-off: department walls apply (only bots the asking person could use; General bots stay reachable).
11. Shared routines: only the author, the bot's editors or an admin change/delete. Rooms: left as is (admins read every room).
12. Platform admin (Clinicle support): power over everything about how the system behaves (settings, bots, people, engines, logs, health, updates, debugging). No patient data and no personal conversations.
    The owner sees a support log of every support session and action. No acting as users (no view-as, no impersonation; support uses its own account and the Access Map's effective-access view).
    Held only by named Clinicle staff accounts with a second sign-in factor; the clinic cannot create one.
    Follows from this: today's path where support resets the owner's or an admin's password and could sign in as them must close (same approval flow as decision 3).
13. APIs: connection not known yet; the role check must work for any tool.
14. Sign-in work (username identity, approval flow, 2FA) waits for migration Slice 8 (built in Python there).
15. Pilot: Reception, Finance, Nurse (Nurse after the PHI review).
16. Kareem reviews the role-to-data mapping draft himself.
Plan: ~/clinicle-intelligence-pr49/docs/features/roles-and-access/PLAN.md (uncommitted on main).
17. Configure from the app; very granular. One permission system: catalog of feature x action plus per-item grants; editable role templates (seeded = today's behaviour; clinic can add roles); per-user ticks and unticks (an untick wins); guard rails fixed: no granting above yourself, owner-only powers stay, no private-chat read. "Patient data needs the owner" NOT chosen. Build in Node now (tell the migration team), Slice 8 ports it.
18. G1: conversations default local-only for every install now; unlocking a hosted model stays in the root-owned server file until bot shells are isolated (A10), then an owner in-app switch capped by that file.
19. G1 revised: no code default change. The clinic install sets conversations local-only (tighten-only), other installs unchanged; unlock later via the administrator file, then the owner's in-app switch.
20. Mockups (docs/features/roles-and-access/mockups/): keep the five box states and legend; actions = View, Create, Edit, Delete, Export, Print, Approve, Use (Print added); a person's permissions open as their own page from People; add bulk edit (select several people, change a permission for all); layout otherwise approved.
21. Standing approval (2026-11-29 evening): continue through the phases while the user is out — build and verify only; no push/PR/merge/live systems; decisions with a sensible default are taken and listed for review.

### 0.2 `docs/features/roles-and-access/PLAN.md`: Phases 3, 4, 5, the open-question decisions and "Decisions made while you were away" (verbatim)

#### Phase 3: platform admin (Clinicle support)
| # | Change | Size |
|---|---|---|
| P1 | **Powers:** everything about how the system behaves (settings, bots, people, engines, logs, health, updates, debugging). **No** patient data, personal conversations, files or Knowledge Base contents. The content routes refuse the platform role on the server, with tests per route. | M |
| P2 | **No acting as a user:** no view-as and no sign-in as someone else. Support's direct reset of an owner's or admin's password is removed. Support uses the A2 flow like everyone else, plus the Access Map's effective-access view for "why can't they?". | S |
| P3 | **A support log the owner can read:** every support session and action. Support cannot delete or prune it; it has its own retention setting. The admin activity log (`admin-activity.ts`) is the base. | M |
| P4 | **Only named Clinicle accounts:** the clinic cannot create or promote a platform account. A4's second factor is required. | S |
| P5 | **Debugging without content:** first check what errors, traces and turn records show today. Then hide message text and file contents from support's views where they appear. | M (after the check) |

#### Phase 4: data access by management-system role
| # | Change | Size |
|---|---|---|
| R1 | Each management-system role becomes a role in the permission system (47), holding its data grants. Import gives each person all their roles. | S |
| R2 | **Grants per team.** These exist today: mapping sets (SQL views and columns) and knowledge spaces already check team audiences (`agent-platform/authorization.ts:119,127`). New: API tools get the same audience check on every call. How the APIs connect is still open (Q1). | M–L |
| R3 | **Row filters by role or department** (e.g. a doctor sees their own appointments), in addition to the existing workspace and person filters (`sql-guard.ts:13`) | M |
| R4 | **A first mapping draft from the 47 sheets.** Each role's read rights on report and data screens become a proposed list of what that role may ask about. The clinic reviews it; the mapping is data the clinic edits, not code. | M (my work, clinic reviews) |
| R5 | Patient medical records stay off until the PHI review (owner question A3) | — |

#### Phase 5: import and pilot
| # | Change | Size |
|---|---|---|
| I1 | **Import from the Excel list** with a dry run:<br>- split the glued role names against the known role list;<br>- map departments;<br>- create accounts waiting for first sign-in (A2);<br>- flag the 2 duplicate names and the 5 role names that have no sheet (Super Admin, SysAdmin, Store Manager, Warehouse Manager, ID Verification).<br>The dry run reports counts and problems, never names. | M |
| I2 | **Top roles:** the CEO is owner, and the IT people (Super Admin, SysAdmin) are admins | XS |
| I3 | **Pilot:** import all 179, but only the pilot departments' accounts are active. The rest are switched on by department later. | S |

#### Decisions on the open questions (2026-11-29)
- Q1, APIs: not known yet. R2 builds the role check so it works on every tool call, whatever the connection (MCP, HTTP or a connector). The connection is decided later.
- Q2, Slice 8: **wait for Slice 8.** A1 (username identity), A2 (approval flow) and A4 (2FA) are built in Python as part of Slice 8, not in Node.
  Consequences:
  - The real-list import (I1) and the pilot (I3) wait for Slice 8, because the staff list has no emails.
  - P2 needs A2 to replace support's direct reset. Until then, removing support's direct reset leaves only the owner's own reset.
  - Phases 1, 3 (except P2), 4 and an import dry run on a made-up list can go ahead now.
- Q3, pilot: Reception (19), Finance (6) and Nurse (50). Nurses work with clinical data, so their pilot also waits for the PHI review (owner question A3). Nurse bots get no patient-record access before that review.
- Q4, mapping review: Kareem reviews the R4 draft before it goes to the clinic.

#### Decisions made while you were away (2026-11-29, standing approval "continue through the phases")
- The Phase 0 spec is `SPEC.md`, written by the design workflow: 4 designers and a safety critic, then checked by the lead. Its §R lists 26 defaults taken without asking. The ones that change what you see:
  - **S-2:** the risky permissions stay admins-only for now (password reset, bot tools, Settings except Devices, data sources, Access Map, Bot Builder), because they could hand over an account or run code on the server.
  - **S-6:** bot grants don't open rooms.
  - **S-7:** a routine's author is its creator.
  - **S-5:** routines run as Staff with no departments.
  - Print shows "—" in Phase 0.
  - Admins can edit roles.
  - Nobody edits their own permissions.
  - Heads' additions wait for approval; their removals apply at once.
- Build order: SPEC §D-3.4, steps 0–9, on branch `roles/phase0` (worktree `~/pr49-roles-p0`). Each step is built on its own branch and merged into `roles/phase0` after review. Nothing is pushed.
- **Clinic data export through a bot (step 5c review):** today any staff member's bot can export clinic data through `data_export`, but the Staff seed held no `clinic-data.export`. Default taken: give Staff `clinic-data.export` at their own scope (`in`), so day one is unchanged and an admin can untick export for one person or for a whole role. The fixer's interim rule only honoured personal unticks; step 6 replaces it with the literal check.
- **A head adding a sign-in-list address with no account** is told that an admin adds it (403 `admin_only`). Before, the address was added at once.
- **A conversation's raw events (`GET /api/threads/:id/events`, the Inspector):** checked against your rule that nobody reads another person's private conversation. On a shared clinic the route already answers 404 to everyone but the conversation's own people, admins and the owner included, by the same check the messages route uses; staff never reach it. T-S1 now asks it for every actor. No behaviour changed.
- **Pairing a device and signing a device out (`settings-devices.create`, `settings-devices.delete`) are admins-only (S-2):** signing out reaches every session but the owner's, so a non-admin given `.delete` could sign out any admin. Pairing is admins-only as a cautious default, not to close a takeover: admin-scope codes were already owner-only on a shared clinic, so a non-admin given `.create` could only make chat-and-approvals (client-scope) codes, which the spec had kept grantable. You can let `.create` be granted again (SPEC §R item 1). Seeing the device list stays grantable.

### 0.3 Inputs (from the workflow brief)
- Phase 0 is built on `roles/phase0` per SPEC.md: permission catalog, roles as editable templates (clinic roles
  included), per-person ticks and unticks, per-item grants on bots, knowledge spaces, mapping sets and API tools,
  `can()` / `allows()` / `toolRefusal`, guard rails, the editor UI, audit rows under `people`, live frames.
- The 47 role sheets: `C:\Users\pc\Desktop\Role List.zip`, extracted at `<scratchpad>/roles-in/zip/Role List/`,
  parsed to `<scratchpad>/roles-in/perms.json`; the action columns recovered by p4 to
  `<scratchpad>/p4tools/perms-actions.json` (scripts `extract.py`, `areas.py`, `cols.py` beside it). The scratchpad can
  be cleared by a reboot: step P4-8 copies them to `~/clinicle-intelligence-pr49-notes/rbac/mapping-draft/` first.
  The sheets contain no personal data.
- The real staff list: `C:\Users\pc\Desktop\User List.xlsx` (179 rows, names and mobiles). Never in the repo, tests,
  logs or prompts.

---

## 1. Commands and rules

### 1.1 Branches and commits
- Cut one branch, `roles/phase34`, from `roles/phase0` at `8da2e145`; tag the cut point `roles/phase34-base`.
  Each step of §2.2 is built on its own branch from `roles/phase34` and merged back into it after review.
  Never push. Never open a PR. Never merge into `main`, `roles/phase0`, `roles/phase1-gaps` or `migration/*`. Merging
  `roles/phase34` anywhere is the user's call (decision 21: build and verify only).
- One commit per reviewed change, each with an adversarial review (Opus for P3 steps 1–3 and P4 steps 2–6, which are
  security boundaries). A pure move out of `index.ts` is **its own commit** with byte-identical bodies and no behaviour
  change (`server/host/README.md` rule 3).
- Every commit message ends with:
  ```
  Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>
  ```
- No Python code change (`be/app/src/clinicle_app`, `python-app/*`). Anything the Python side needs goes into
  `docs/features/roles-and-access/NOTE-FOR-MIGRATION-TEAM.md` (one section per part, step D of §2.2). If a step finds a
  Python change unavoidable (see S34-12), it stops and asks.
- The clinic's staff list (names, mobiles) never enters the repo, tests, logs, prompts, commit messages or review
  briefs. Tests and review instances use made-up people built in code. The role sheets' role and screen names are not
  personal and may appear in tests and in the draft.

### 1.2 Test and lint commands (run from the repo root)
`node_modules` in this worktree is a **symlink** to `~/clinicle-intelligence-pr49/node_modules`. Never run
`pnpm install`, `pnpm exec` or any `pnpm` script here (pnpm auto-installs and breaks the shared tree). Call the
binaries directly.

| What | Command |
|---|---|
| TS tests for one area | `node_modules/.bin/vitest run --config fe/desktop/vite.config.ts --root . <paths>` |
| Node e2e (one file) | `OMB_VITEST_E2E=1 node_modules/.bin/vitest run --config fe/desktop/vite.config.ts --root . be/ai/server/<file>.e2e.test.ts` |
| TS types | `node_modules/.bin/tsc -b fe/desktop && node_modules/.bin/tsc -p be/ai/tsconfig.server.json` |
| Lint | `node_modules/.bin/oxlint --deny-warnings .` |
| Locales | `node devops/scripts/agent-app/generate-locale.mjs --check` |
| Ratchets | `node_modules/.bin/vitest run --config fe/desktop/vite.config.ts --root . devops/scripts/agent-app/testing/file-size-ratchet.test.ts devops/scripts/agent-app/testing/index-route-ratchet.test.ts` |
| Phase 0 equivalence (must stay green, unchanged) | `node_modules/.bin/vitest run --config fe/desktop/vite.config.ts --root . be/ai/server/permissions be/ai/server/testing/permissions-legacy` |
| Full suite | `node_modules/.bin/vitest run --config fe/desktop/vite.config.ts --root .` plus the Python suite (in `be/app`: `uv run ruff check . && uv run pyright && uv run pytest -ra`): **once**, at the end, right before the user decides on the merge |

Tests: only what a change reaches, run once per step. A test is written before the change it covers.

### 1.3 Forbidden actions (live systems on this box)
- Do not stop, restart, reconfigure or load-test: live V2 (:8799/:8800/:5199, `~/.openmausbot`), the placeholder app
  (:3650/:8650), `clinicle-stt` (:8651), `vllm`, `llm-gateway` (:8080), `clinicle-sqltest`, `clinicle-intelligence-db`,
  `ci_db`. These phases need none of them.
- No GPU work. No real patient data. No real staff names. Never open the real `User List.xlsx` from a test, a review
  instance or a subagent brief; the user checks the real list on the clinic machine himself (P5 hands-on).
- Never open, copy or edit a live `people.db`. Review instances use a temp data folder.

### 1.4 Throwaway infrastructure
- Node e2e: `OMB_VITEST_E2E`, a temp data folder, made-up people (owner, two admins, an ownerless-admin variant, a head
  of `Ops`, staff in `Reception`, staff in `Finance`, a platform account), a made-up SQL connection through the existing
  test driver (`agent-platform/platform.testkit.ts`), a made-up custom MCP server (a stub stdio server in the test).
- Hands-on review instance (end of each part): a server on a free loopback port with a temp data folder and the made-up
  clinic. Back up its `people.db` with `sqlite3 <data>/people.db ".backup '<data>/.backups/people-<date>.db'"` before a
  rollback check. Stop and remove everything you started; list it in the step report.

### 1.5 File-size ratchets
- `be/ai/server/index.ts` is at 16,155 of 16,226 lines (`file-size-ratchet.test.ts:19`): **71 lines of room**, and path
  guards in it are counted by `index-route-ratchet.test.ts`. Budget: P3 +3, P4 −5 (after the pure move of
  `toolScopeForTurn`, step P4-1) then +2, P5 +1. New code goes into modules. No new path test in `index.ts`: new route
  modules join existing `ROUTES.push(...)` calls.
- `be/ai/server/config.ts` is at 1,272 of 1,280: **no new key in `config.ts`** (S34-7 moves P3's setting under
  `clinic.*` in `clinic-config.ts`).
- Every new module stays under 1,500 lines (HARD_CAP 2,000, listed from 1,000).

---

## 2. Shared contract (all parts use these names; a part's own spelling is superseded)

| Thing | Name / value | Owner | Used by |
|---|---|---|---|
| New `people.db` tables (all additive, `CREATE TABLE IF NOT EXISTS`; no table rebuild; `schema` and `permissions_schema` stay `'1'`) | `support_log` (P3, in `people-store.ts` SCHEMA), `permission_role_items`, `permission_api_tools` (P4, in `permissions/schema.ts` `PERMISSIONS_SCHEMA`). P5 adds **no** table [fix S34-8] | P3, P4 | Slice 8 port |
| Meta rows marking what exists [fix S34-9] | one key per extension, `INSERT OR IGNORE`: `('support_log','1')`, `('permissions_role_items','1')`, `('permissions_api_tools','1')`. p4's single `permissions_extensions` row is cut (an `OR IGNORE` row could never record a later extension) | P3, P4 | Slice 8 |
| Platform route list | `PLATFORM_ROUTES` + `PLATFORM_GRANTS` in `permissions/platform.ts`; `PLATFORM_ALLOW` / `platformAllowed` are deleted. Every route added by P4 or P5 is **not** in it, so support is refused them by default | P3 | P4, P5 tests |
| `ROUTE_ACCESS` rows added (`permissions/routes.ts`) | P3: `/api/platform/(engines\|bots\|people)` client rows `need: "self"` (+ `UNSERVED` alternation), `GET /api/support-log` `owner-support-log.view`. P4: `POST /api/access/roles/import` (`access.create`), `GET /api/access/api-tools` (`access.view`), `PUT\|DELETE /api/access/api-tools/:id` (`data-sources.edit`), **placed before** the `/api/access/roles/:id` rows. P5: `POST /api/people/import/dry-run` (`people.create`), placed **before** the `/api/people/:id` rows. S-8's tripwire proves each | each | D matrix |
| Catalog change | one new owner-only area `owner-support-log`, actions **`["view"]` only** [fix S34-7]. No other key. Golden updated once (P3 step 4) | P3 | — |
| Settings (all under `clinic.*` in `clinic-config.ts`, so owner-only through the existing `patch.clinic` rule, `host/people-host.ts:506`) | `clinic.supportLogRetentionDays` 365 (30–3650) [fix S34-7]; `clinic.access.apiToolsMax` 100 (1–200); `clinic.access.checkNewApiTools` true [fix S34-2]; `clinic.access.heldAreas` `["medical-records"]` (≤40 ids) [fix S34-6]. `clinic.access` is replaced whole on a patch (as Phase 0), so the patch schema gains the three keys inside `access` | P3, P4 | C editor |
| Audit (admin activity, category `people`) | P4: `role.import`, `api-tool.register`, `api-tool.unregister` (+ existing `role.create` / `role.update`). P3: support's own actions go to `support_log`; the model change also writes `bot.update` as today. P5 dry run: none | P3, P4 | — |
| Live frames | none new. P3's `{ kind: "support-log" }` is cut [fix S34-7]; P4 writes fire the existing `{kind:"people"}` / `{kind:"access"}` | — | — |
| Principal | `agent-platform/principal.ts` `Principal` gains one optional field `room?: true` (a turn in a room) [fix S34-1]. Set only by `turnPrincipal`. Nothing that exists today reads it | P4 | P4 hooks, Slice 8 |
| Conversation marks | `host/conversation-data.ts` task field `roleData?: string[]` (person keys) beside `lockedData` [fix S34-1] | P4 | data tools |
| Role names across P4 and P5 | the draft's role `name` is the sheet's role title exactly as it is printed; P5's split matches case-insensitively (NFKC, folded) against live clinic role names. So P4's import must run before a P5 check finds any data role | P4 | P5 |
| Shared wire types | `be/ai/shared/role-mapping.ts` (P4), `be/ai/shared/people-import.ts` (P5), `be/ai/shared/access.ts` `RoleDetail.readOnlyReason` gains `"support"` (P3) | each | FE |
| Error envelope | `{ error, errorKey, errorParams?, code }` as Phase 0 §B-3.11 | all | FE |

### 2.1 Migration order
All new tables are additive and independent; there is no migration step and no order between them. Rollback to
`roles/phase0` code: the tables are ignored. Consequences (said in the merge note):
- `support_log` stops being written, and support's reach falls back to `PLATFORM_ALLOW`.
- role-granted items close again (fail closed); registered API tools open again (as on Phase 0 day one).
- department and role row filters: Phase 0's `schemas.ts` rejects the new `rowFilter` shape, so a mapping set holding
  one fails to parse and is unusable (fail closed). Test P4-34 checks this.

### 2.2 Build order (one step = one branch, reviewed, merged into `roles/phase34`)
1. **P3-1** `permissions/platform.ts`, the gate, `allows` and `toolRefusal` branches, `PLATFORM_ALLOW` folded in.
2. **P3-2** projections, the model-change extraction, support trace mode with error classes (S34-7).
3. **P3-3** `support_log`, its wiring, sign-in and CLI hooks, `clinic.supportLogRetentionDays`.
4. **P3-4** Roles view row, catalog area, frontend. **P3-5** docs.
5. **P4-1** pure move: `toolScopeForTurn` out of `index.ts` into `permissions/api-tools.ts` (own commit, no behaviour).
6. **P4-2** tables, store, guard (G9 + S34-3). **P4-3** authorizer `granted` + spaces + semantic + `Principal.room`.
7. **P4-4** API tool registry, `narrowToolScope`, `turnToolScope`, auto-registration (S34-2).
8. **P4-5** row filters (schema, guard `IN` form, connectors, profiling S34-4). **P4-6** conversation marks (S34-1).
9. **P4-7** import route and planner, frontend. **P4-8** draft generator in the notes folder (not the repo).
10. **P5-1** `sheet.ts`, `split.ts`, `plan.ts`. **P5-2** CLI. **P5-3** route and dialog.
11. **D** docs (`clinic-roles-guide.md`, `NOTE-FOR-MIGRATION-TEAM.md`, PLAN.md state blocks), then the full suites once.

P3, P4 and P5 touch some of the same files (`permissions/access-host.ts`, `permissions/routes.ts`,
`host/people-host.ts`, `index.ts`), so they are built in this order, not in parallel.

---

## S. Cross-cutting fixes from the critic (every part honours them)

### S34-1. Role-scoped data stays with the people who hold it: shared conversations, rooms, hand-back [new]
p4 checks the turn's asker only. Three paths would let someone read data their roles do not grant:
- **A shared conversation.** A loads a role-granted (or department-filtered) view into the conversation's DuckDB
  (`host/conversation-data.ts`: one database per conversation, kept 7 days), then shares the conversation. B's later
  turn runs `data_sql` / `data_export` over A's loaded tables, which no authorizer sees again.
- **A room.** The turn's principal is the message's sender (`turnPrincipal` → `provenPerson`, `index.ts:12672`), and the
  answer is posted where every room reader sees it. `toolScopeForTurn` for a room (`index.ts:10663`) would mount A's
  registered MCP servers for a room answer.
- **Hand-back.** A child conversation's result returns to its parent.

Fix, reusing the existing locked-data machinery (`conversation-data.ts` `mark` / `refusalFor` / hand-back merge):
1. `turnPrincipal` sets `room: true` when `store.groupByThread(threadId)` is set. The Phase 4 hooks treat a room
   principal as **nobody** for what Phase 4 adds: `granted` → false; department/role row filters → the "no person"
   denial; registered API tools → denied; `turnToolScope(scope, null)` for room turns (registered MCP not mounted).
   Phase 0 behaviour (audiences, `person_email` filters) is unchanged, so day one stays byte-identical.
2. A conversation gets a sticky `roleData` mark (the asker's person key) when a turn in it (a) runs a governed SQL call or
   a `sqlserver://` load that used a mapping set the asker holds **only** through `granted` (not its audience), or an
   object with a `department` / `clinic_role` filter (fenced or exempt); or (b) runs a registered API tool.
   The mark is set **before** the call starts (as `tools.refusal` does for locked bots, EK-C4).
3. `conversationData.tools.refusal(botId, threadId)` also refuses — for every Data tool, governed SQL tool and registered
   API tool — when `peopleBehind(threadId)` holds a key that is not in `roleData`, or is null (a room, nobody's).
   Words (model-facing, `user-errors.ts` `serverError.data.roleDataShared`): "This conversation holds data that not
   everyone who can read it may see, so its data tools are off here. Ask in a new conversation of your own." No names.
   Audited as the existing `data.refused` row with `reason: "role_data_shared"`.
4. Hand-back: the parent takes the child's `roleData` with its `lockedData` (same merge function).
5. What this does not cover, by design: messages already written before a share. Sharing is the starter's own act;
   listed in §R.

Tests (in P4 §4, added as 35–39):
35. A (Finance role holding `ms_income` only through the role) loads it; the conversation is shared with B (Reception);
    B's `data_sql` and `data_export` are refused with the words above; A's own next turn in that conversation is refused
    too (the conversation is shared now).
36. The same with a department-filtered object, and with a registered API tool.
37. A room turn: a registered MCP server the sender holds is not in the driver's config; a role-only mapping set is
    "not granted"; a department-filtered object gets the no-person sentence; an audience-granted set still works as today.
38. A child conversation that used role data hands back: the parent holds the mark.
39. Day one: with no role grants, no registered tools and no new filters, no conversation is ever marked and every
    Phase 0 data test passes unchanged.

### S34-2. A new API connection is checked from its first day [fix to p4 F2 / decision 13]
p4 checks only registered tools, so the clinic's API arriving later as a new MCP server or task tool would be open to
every staff member until an admin remembered to register it. Decision 13 asks for a check that works for any tool.
- With `clinic.access.checkNewApiTools` true (default) on an active clinic:
  - a custom MCP server name **added** to `mcpServers` (a `configSaveListeners` listener in `access-host.ts` diffing the
    keys, so no route changes) is registered as `mcp:<name>`;
  - a task tool **created** through the agent platform (`actions` create path, one `onCreated` dep) is registered as its
    `tool_…` id.
  Nobody but holders of `clinic-data.use` at `all` (Admin, the owner) can use it until a role or person is given it.
- Existing servers and tools are untouched, so day one is unchanged. The registration writes the same
  `api-tool.register` audit row with `actor: { kind: "system" }` and `changed: ["auto"]`.
- What "any connector" cannot cover: a bot with a shell, computer or browser tool can reach any HTTP API whose
  credentials it is given. Rule for the docs and the API connection when it is decided: the clinic API's credentials
  live only in a Vault-bound task tool or an MCP server's env, never in a skill, a bot folder or a shell environment.
  Shell, computer and browser tools stay `bot-tools.*` (adminsOnly, S-2). Listed in §R.
- Tests (P4 §4, 40–42): 40. Adding a custom MCP server on a clinic registers it; a staff turn does not mount it; an
    admin's does. 41. With the setting false, nothing is registered. 42. Off a clinic, nothing is registered.

### S34-3. A finance or restricted mapping set opens to a clinic role only by the owner [fix to p4 §6 item 1]
A role grant bypasses R6's second approver (a change to the set's audience needs one). Instead of building a second
approval flow, the guard (G9 extension in `guard.ts`) refuses an `allow` of a mapping set whose connector tier is in
`LOCKED_TIERS` (`shared/clinic-data.ts`) to a clinic role unless the editor has `ownerAuthority`:
403 `access_owner_tier`, "Only the owner can open finance or restricted data to a role." (ar: «لا يفتح بيانات المالية أو
البيانات المقيّدة لدور إلا المالك.»). The import runs every grant through the same guard, so an admin's import that
binds a locked set is refused as a whole (all or nothing); the owner runs that import, or binds the locked sets
afterwards. Locked bots keep E-D1 (everyone behind the conversation in the bot's department) on top.
Test (P4 §4, 43): an admin's grant of a finance set to a clinic role → 403 `access_owner_tier`; the owner's → ok; an
ownerless admin (ownerAuthority) → ok.

### S34-4. Profiling never samples rows a department or role filter fences [fix to p4 §3.2 "profiling ignores them"]
`analytics/profiling.ts` builds top values and the value index (`value-index.ts`) that later resolve names in anyone's
questions. Profiling a department-filtered view across all rows would put other departments' values into every
person's resolution. Rule: an object with a `department` or `clinic_role` filter is profiled `schema_only` for every
column (as a restricted connection is, `profiling.ts:231`), reason "rows differ by department or role: structure
only", and adds nothing to the value index. Test (P4 §4, 22, replaced): such an object's profile has no values and the
value index gains no entry; a `person_email` object profiles as today.

### S34-5. Row-filter exemptions are exact
`rowScope.owner` is `ownerAuthority` (the owner, or an admin while no owner is set). Admins are not exempt.
A no-person turn, a room turn (S34-1) and a person with no mapped key are denied with p4's sentences. The audit row
holds no values and no department names other than the caller's own count.

### S34-6. The PHI hold does not depend on a flag in the file [fix to p4 §3.3]
p4 refuses an import whose `phi: true` area is approved or bound. An edited file could clear the flag. Also refused:
any area whose id is in `clinic.access.heldAreas` (default `["medical-records"]`, owner-only). The server checks both.
Changing the list is the owner's act after the PHI review (owner question A3). Test (P4 §4, 24, extended): a file with
`medical-records` and `phi: false`, approved and bound → 400 `area_phi`, nothing written.

### S34-7. Phase 3 simplifications and gaps
- **Retention setting** moves to `clinic.supportLogRetentionDays` (owner-only through `clinic.*`; no `config.ts` edit,
  no special case in `configRefusal`). The catalog area `owner-support-log` keeps `view` only; `.edit` and its strings
  are cut.
- **No live frame** for the support log (B-3.13 frames go to every session; telling staff that support is active is
  not theirs). The page loads on open and has a Refresh button.
- **`support_log.path`** is cut to 300 characters before the insert (the trace detail route allows 600).
- **Support's audit view** (`GET /api/platform/audit`) drops `target` and `actor` from rows of the `conversation` and
  `data` categories (who shared which conversation, who exported what): `{ at, category, action }` only. Test P3-27.
- **Debugging needs a reason, not text.** Support traces add `errorClass` to tools and `reasonClass` to turns, derived
  at read time by a fixed classifier (`usage-trace/support-view.ts`, pure): `timeout`, `rate_limited`, `auth_failed`,
  `engine_unavailable`, `context_too_long`, `policy_refused`, `cancelled`, `tool_failed`, `other`. The text is read
  only to classify and never returned. Also returned: `detailChars` (the length of the dropped `detail`), so support
  sees that a tool had input without seeing it. Test P3-28: a planted `CANARY-` error yields a class and no canary.
- **Every support session is logged, whatever signed it in.** Test P3-29: email sign-in and OAuth sign-in never issue a
  session for a platform row (if one does, it is refused in `platformOf`, which already requires password-session
  shape); and the first logged request of a `session_ref` with no `sign-in` row writes one (`kind = 'sign-in'`,
  `action = 'session.first-seen'`).

### S34-8. Phase 5 cuts and fixes
- **Cut: the apply path's tables and routes** (`people_imports`, `people_import_people`, `POST /api/people/import`,
  `POST /api/people/import/activate`). Apply is built with Slice 8 in Python; designing Node tables now would be ported
  or thrown away. p5 §3.8 is kept as notes for Slice 8 only. The plan's `apply: { available: false, code:
  "import_needs_usernames" }` and the CLI's refusal without `--dry-run` stay; the dialog's Import button is disabled.
- **The CLI opens `people.db` read-only** (`new Database(path, { readonly: true, fileMustExist: true })` with plain
  SELECTs of `permission_roles` (live rows), the owner and the clinic account count), never `createPeopleStore`, whose
  schema DDL writes. A missing file → an empty world. Test P5-32 stands (byte-identical data folder).
- **Zip bomb.** Before `read-excel-file` runs, `sheet.ts` reads the zip's central directory from the bytes in memory
  (end-of-central-directory scan, ~30 lines, no temp file): more than 200 entries or more than 20 MiB uncompressed in
  total → `import_too_large`. Constants `IMPORT_UNZIPPED_MAX_BYTES`, `IMPORT_ZIP_ENTRIES_MAX`. Test P5-4b.
- `PLATFORM_ALLOW` → `PLATFORM_ROUTES` everywhere in P5 (C6, §3.5, test 24); a support session's attempt writes a
  `refused` support log row (path only).

### S34-9. Shared names fixed
See §2: meta rows, settings, ROUTE_ACCESS placement, no new frames, the `Principal.room` field.

### S34-10. The four unmatched screens get default rules (for Kareem's review, not final)
Before the draft goes out (p4 §3.5): `Doctor services` → `services-offers` (the rule list already names "Doctor
Services"; the miss is a spelling case); `Credit invoice approval` → `income`; `Operating expense request` →
`accounting`; `Activities log report` → system (no data, never proposed). Each is marked `"rule": "critic default"`
in the draft so Kareem sees it.

### S34-11. A session reused across turns never keeps another asker's tools
Narrowed scopes differ per asker. Every driver that keeps a live engine session across turns of one conversation must
key the reuse on the narrowed scope (as the room session does at `index.ts:10667`), or restart when it changes.
Test (P4 §4, 16b): in a shared conversation, A's turn mounts registered server `srv`; B's next turn, without it,
runs in a session whose MCP config has no `srv` (pi and claude drivers).

### S34-12. The Python child and the new row filters
No Python change is planned. `stored.py:301 _ROW_FILTER` is a strict `obj`, so a definition with the new shape fails to
parse there: the Python side refuses it (fail closed). Build step P4-5 first checks **which side writes the agent
platform store on the clinic install** (`pythonApp.platformWriter`, `index.ts:12655`). If Python writes it, a mapping
set with a department or role filter cannot be saved until Slice 8 (or until the `stored.py` change, which is a Python
change: stop and ask). The Node side answers 409 `row_filter_needs_port` with "Rows by department or role need the
newer data service; this server can't save them yet." in that case, and the Bot Builder panel says so.

### S34-13. Over-engineering cut (beyond S34-7 and S34-8)
- p4's `ApiToolRow.present` is kept; its separate `candidates` list is folded into `tools` with `registered: false`.
- p5's `rowsMore` beside every list becomes one `truncated: true` flag on the plan (row lists capped at 50).

---

## P3. Phase 3: platform admin (P1, P3, P4 without 2FA, P5)

### P3-0. Corrections to design_p3 (the critic's; they win over the text below)
1. Retention is `clinic.supportLogRetentionDays` (S34-7). §3.2's area has `view` only; §3.5 and the
   `permissions.help.owner-support-log.edit` string are replaced; test 20 sends `PATCH /api/config { clinic: {
   supportLogRetentionDays: 90 } }`.
2. No `{ kind: "support-log" }` frame (S34-7). §3.4 "Events" is cut; test 25's frame line becomes "Refresh reloads".
3. `path` is cut to 300 characters before insert (S34-7).
4. Support's audit view drops `target` and `actor` on `conversation` and `data` rows (S34-7). New test 27.
5. Support traces carry `errorClass`, `reasonClass` and `detailChars`, never text (S34-7). New test 28.
6. Every platform session is logged, whatever issued it (S34-7). New test 29.
7. `support_log` gets its meta row `('support_log','1')` (S34-9).
8. Verified: `toolRefusal` returns null for a platform asker (`permissions/access-host.ts:222`); §3.1's fix stands and
   test 7 pins it. Verified: `/api/platform/audit` already omits `before`/`after` (`routes/platform.ts:121-123`).
9. Kept from the design and confirmed against decision 12: no view-as, no impersonation, no token minting. The one
   exception left, support's reset of the owner's or an admin's password (which hands support a temporary password),
   stays until P2 in Slice 8 because the brief puts P2 out of scope; it is now logged with its reason, and listed first
   in §R.

New tests (added to §4):
27. `GET /api/platform/audit` as support: a `conversation.share` row and a `data.export` row come back as
    `{ at, category, action }` only; a `bot.update` row keeps `target` and `changed`.
28. Support trace detail of a turn whose span `error` and turn `reason` hold `CANARY-timeout after 30s` returns
    `errorClass: "timeout"`, `reasonClass`, `detailChars` > 0, and no `CANARY-` anywhere.
29. Email sign-in and OAuth sign-in for a platform row's address issue no session (or the session gets no platform
    reach); a platform session whose first request is not preceded by a `sign-in` row writes `session.first-seen`.


Worktree read: `/home/clinicle/pr49-roles-p0` (branch `roles/phase0`). Paths are relative to `be/ai/server/` unless they start with `be/`, `fe/` or `docs/`.
Built on Phase 0 as it is. Not in scope (Slice 8): username identity, the approval flow, 2FA (A1–A4), and P2's change to support's password reset. Patient records stay off.

### 0. What our code does today (checked)

- **Making an account.** A platform account is made only on the server's command line: `openmausbot platform add EMAIL [--name NAME] | list | remove EMAIL | reset-password EMAIL` (`cli-people.ts:346-390`). The clinic cannot make one in the app:
  - `people-rules.ts:52` `createRefusal`: role must be admin or staff.
  - `people-rules.ts:70` `changeRefusal`: a platform target is refused `admin_only`.
  - `people-rules.ts:88` `resetRefusal`: a platform target is refused.
  - `people-store.ts:300-301` refuses a role change to or from platform.
  - `permissions/guard.ts:114-115` refuses a platform person or member with 404 `person_not_found`.
  - `--name` is optional today.
- **Where a platform session can go.**
  - It reaches only `PLATFORM_ALLOW` (`routes/platform.ts:23-33`), through `host/people-host.ts:460-465` `platformRefusal`, which index.ts:13345 passes as request-auth's `restricted` hook. That list is: session, logout, health, edition, brand, own password, `/api/platform/overview|audit`, assign owner, and reset the owner's or an admin's password.
  - The session has the `client` scope only (`people-store.ts:65`) and no email (`routes/password-sign-in.ts:84-86`).
  - Its viewer is `NO_PERSON` (`host/visibility-host.ts:79`).
- **Phase 0 leaves the platform account out.**
  - `permissions/access-host.ts:115` `personOf` returns null for platform (S-9), so the gate answers `legacy`.
  - `permissions/resolve.ts:49` makes platform `fixed: "nobody"`.
  - `permissions/views.ts:27` and `routes/access.ts:143` hide platform rows.
  - `host/clinic-principal.ts:16` refuses `system:platform`.
- **Hole (latent).** `permissions/access-host.ts:222` `toolRefusal` returns **null (allowed)** when the asker is a platform account. No platform turn exists today, but nothing stops one.
- **Audit today.**
  - `admin-activity.ts` writes NDJSON per month, fire-and-forget (`:52-66`). A failed write is dropped.
  - It prunes by the decision retention, `boundRetentionDays()` (`:47-50`, `:71-73`; `decision-log.ts:80-81` default 180, max 3650).
  - It records only routes that `adminAuditPlan` knows, with status below 400, and only while `adminActivityRecording()` is true (index.ts:1409-1416, 1470-1471).
  - Sign-ins are not recorded at all (`routes/password-sign-in.ts` has no record call).
- **Debugging sources and the content in them (P5 inventory).** The full list is §3.6. In short:
  - Trace titles **are the asking message's text** (`usage-trace/service.ts:30-35` `askedTitle`).
  - A span `detail` holds the query, URL, file path or shell command, up to 80 characters (`usage-trace/detail.ts:6`, `:43-60`). A span `error` holds up to 120 characters (`:7`).
  - `turn.reason` is free text (`usage-trace/recorder.ts:389`).
  - Decision rows carry tool `summary` (`decision-log.ts:59`).
  - Incidents carry `lastRequest` and `lastReply` (`incidents.ts:21-30`).
  - The system prompt preview carries "About the user" (index.ts:3207-3238).
  - `wireBot` carries the soul and task titles (index.ts:3187-3196).

### 1. Rules worth keeping (exact constants)

| Rule | Where |
|---|---|
| Support's changes need a written reason: `REASON_MIN = 10`, `REASON_MAX = 500`, no control or bidi characters (`CONTROL`), `BODY_MAX = 16_384` | `routes/platform.ts:41-46` |
| The reason goes to `support_notices` (owner and admins see the card) and never to the admin activity row (`changed: ["reason"]` only) | `routes/platform.ts:148,157,179,183`; `people-store.ts:156-166` |
| `/api/platform/*` answers 403 `platform_only` to anyone else and sends `cache-control: no-store` | `routes/platform.ts:92-93` |
| Support's activity view: admin rows only, no `before` or `after` values; default 29 days back, `limit` 500 by default and 5,000 at most | `routes/platform.ts:117-126` |
| Assigning an owner is weighed again inside the transaction | `routes/platform.ts:143-150` |
| A platform session has no email, so it is in no list, department or conversation | `routes/password-sign-in.ts:84-86` |
| A removed platform row's session is refused by the `PERSON_SESSION_PREFIX` test while it is being signed out | `host/people-host.ts:462` |
| A platform account uses an address of its own | `cli-people.ts:356-359` |
| Platform rows are the only people rows ever deleted (`removePlatform`) | `people-store.ts:3, 328` |
| `shared()` and the counts never count platform rows | `people-store.ts:263-270` |
| Owner-only config keys live in `configRefusal` (`decisions.retentionDays`, `threads.eventLog*`, `clinic.*`, `signIn.admins`) | `host/people-host.ts:506-511` |
| Admin activity value redaction (`SECRET_PARTS`, `OPAQUE_MAP`, `MAX_VALUE_CHARS = 2_000`) and soul digests | `admin-activity.ts:81-85`, `:244` textDigest |
| Span lines never hold arguments or outputs; `SPAN_RETENTION_DAYS = 90` | `usage-trace/spans.ts:3, 39` |
| The clinic conversation list refuses platform (K11) | `routes/clinic-conversations.ts:1-4` |
| A JSON body hook (`onJsonBody`) and the parsed body (`parsedBodyOf`) | `harness/http.ts:11-18` |

### 2. Flaws in the reference, and what we do instead

1. **PLAN P1: "the content routes refuse the platform role, with tests per route."** This is a deny list, so a new content route would be open to support by default.
   *Instead:* support stays default-deny. A single allow list, `PLATFORM_ROUTES`, is the only way in. Two kinds of test guard it:
   - a canary sweep over every allowed route (T-3);
   - a check that no allowed route is a `content: true` route or a conversation route (T-2).
2. **P1's "settings, bots, people" as whole families.** The Phase 0 route families mix configuration with content:
   - `BOT_SETUP` (`permissions/routes.ts:37`) includes `messages`, `history`, `memory`, `threads`, `tasks`, `queue`, `soul` and `system-prompt`, and the system prompt carries "About the user".
   - `wireBot` carries the soul and conversation titles.
   - The `settings-ai` family includes `/api/images` (generated pictures).
   - `settings-desktops` hands out screen viewers.
   - `settings-connections` hands out logins.
   - The admin view of `GET /api/config` includes the profile.

   *Instead:* support reaches a short list of existing routes that are content-free, plus `/api/platform/*` projections built field by field. Writes that could carry content out are kept off support in this phase: tools, MCP servers, skills, connections, souls, every-bot rules and shell allow lists. That choice is listed for review in §6.
3. **P3: "the admin activity log is the base."** The admin activity log does not meet P3:
   - It drops rows on a write failure.
   - It records only planned routes, with status below 400, and only while recording is on.
   - It prunes by the decision retention.
   - Its actor is an email, which loses its meaning once a platform row is deleted.

   *Instead:* a separate append-only table, `support_log`, in `people.db`. It is written before the handler runs: no row, no action. It has its own owner-only retention, and it snapshots the account's name and address.
4. **P5: "hide message text and file contents where they appear."** Hiding after the fact misses content in fields that do not look like content (trace titles, span details, turn reasons).
   *Instead:* for a support caller the content is never read at the source. The trace service never calls `messages()` and never emits `detail`, `error` or `reason`. A canary test proves this.
5. **P4: "the clinic cannot create a platform account."** This is already true in the app. But anyone with a shell on the server can run the command line, and decision 6 makes the clinic's admins its IT staff.
   *Instead:* a shell is root, so we cannot stop it. We make it visible: every `platform add`, `remove` and `reset-password` writes a `support_log` row the owner reads, and `--name` becomes required, so each account names a person.
6. **docs/clinic-roles-guide.md §"What the platform admin can and cannot do"** says support "cannot use bots, open settings". It also says support "has no row in the permissions screens". Both change: support now has a fixed, read-only role shown on the Roles page. The guide is updated.
7. **`toolRefusal` lets a platform asker through** (`permissions/access-host.ts:222`).
   *Instead:* a platform asker is refused every tool.

### 3. The design

#### 3.1 The platform role in the permission system (P1)

New module `permissions/platform.ts` (pure; no I/O):

```ts
/** Clinicle support's fixed role (decision 12): system behaviour only. Never stored, never edited, never granted. */
export const PLATFORM_GRANTS: readonly PermissionKey[] = [
  "bots.view",            // the roster: names, departments, engines (GET /api/platform/bots)
  "people.view",          // the clinic's people and their departments (GET /api/platform/people)
  "access.view",          // roles and a person's effective access, read-only
  "access-map.view",      // the Access Map's effective-access view (decision 12)
  "activity.view",        // support's own activity view and the redacted traces
  "settings-ai.view",     // engines and their state
  "settings-ai.edit",     // a bot's engine and model only
  "settings-server.view", // version, health, update status
  "settings-server.edit", // running the server update
];
export const PLATFORM_ROLE_ID = "platform";
export function platformResolved(facts: PersonFacts): Resolved;   // scopes: each key at "all"; items, denied: empty; fixed: null
export interface PlatformRoute { id: SupportAction; methods: readonly string[]; path: RegExp; need: PermissionKey | "self";
  admin?: true;        // runs with ["admin","client"]; else ["client"]
  log?: false;         // polled reads not written to the support log
  target?: (path: string) => { kind: "bot" | "person" | "engine"; id: string } | undefined; reason?: true }
export const PLATFORM_ROUTES: readonly PlatformRoute[];        // §3.3, in this order; the only way in
export function platformRoute(method: string, path: string): PlatformRoute | null;
```

- **No change to resolve.ts.** A platform person stays `fixed: "nobody"` in `resolveGrants`. `platformResolved` is the only source of what the platform role holds, and it never reads stored rows. Its facts have `appRole: "platform"` and `ownerAuthority: false`. So under `resolve()`:
  - the default route key answers `not_granted` (only an admin holds it, `resolve.ts:109`);
  - owner-only keys answer `owner_only`;
  - nothing else is held.
- **`permissions/access-host.ts`.** A new private `platformOf(session)` returns the row when all of these hold:
  - the server is `active()`;
  - the session has no `token` and no `moveIn`;
  - the row's role is `platform`;
  - the session's scopes are exactly `["client"]`.

  The host uses it in four places:
  - `routeAccess` (gate): for a platform session it returns `{kind:"allow", scopes: route.admin ? ["admin","client"] : ["client"]}` when `platformRoute` matches. Otherwise it returns `{kind:"refuse", status:403, code:"permission_denied"}`, which `platformRefusal` has already caught earlier.
  - `allows(auth, key, item, legacy)`: for a platform session, `PLATFORM_GRANTS.includes(key)`. Items are not weighed: the routes already limit what support reaches.
  - `viewerKind` / `wallsOf`: unchanged (null, so the viewer stays `NO_PERSON`).
  - `toolRefusal`: when `personOfKey(asker)` is a platform row, it returns `ACCESS_TOOL_REFUSED` instead of null. This closes the hole in §2.7.
- **`host/people-host.ts` `platformRefusal`** keeps its shape:
  - It now answers from `platformRoute(method, path)` instead of `platformAllowed`. `PLATFORM_ALLOW` and `platformAllowed` are deleted from `routes/platform.ts`, and their entries move into `PLATFORM_ROUTES`.
  - A refused platform request also writes a support log row with status 403.
- **Display.**
  - `permissions/views.ts` lists a role `{ id: "platform", name: "Clinicle support", kind: "app", fixed: true, people: <platform accounts>, personalChanges: 0 }` after Owner.
  - Its detail returns boxes from `PLATFORM_GRANTS` and `editable: false`.
  - It has a new `readOnlyReason: "support"`, added to the union in `be/ai/shared/access.ts` `RoleDetail`.
  - `GET /api/access/roles/platform/people` answers 404 `role_not_found`: platform accounts are not clinic people.
  - `PATCH` and `DELETE` on `/api/access/roles/platform` answer 403 `access_role_fixed`, the same code Owner uses.
- **`routes/access.ts` `editorOf`.** A platform session gets `{ resolved: platformResolved(...), facts: null }`. Reads work. Every write fails `access.edit` and is refused 403 `access_forbidden` by the existing guard path. `facts: null` is safe here because `views.ts:68` only compares `editor.facts?.id`.
- **`routes/access-map.ts:34`.** `GET` is also allowed when `deps.isPlatform(auth)`, alongside `actor.admin`. `POST /apply` and `PUT /layout` stay admin-only, because support holds no `access-map.edit`.

#### 3.2 New owner-only catalog area (P3)

In `permissions/catalog.ts` `AREA_TABLE`, after `owner-ownership`, add:

`{ id: "owner-support-log", group: "owner", actions: ["view"], scopes: [], ownerOnly: true }` [fix S34-7: no `edit`]

- `view` reads the support log. Its retention is `clinic.supportLogRetentionDays`, owner-only through `clinic.*` [fix S34-7].
- Owner-only areas are never stored (`resolve.ts:56`). The owner holds the area, and so does an admin while no owner is set (ownerAuthority).
- `goldens/` updates through the catalog test's golden.

#### 3.3 Routes

`PLATFORM_ROUTES`, in order. "Log" means a row is written to the support log (§3.4).

| id | Method, path | Need | Scopes | Log | Notes |
|---|---|---|---|---|---|
| `session.view` | GET `/api/auth/session` | self | client | no | existing |
| `sign-out` | POST `/api/auth/logout` | self | client | yes | existing |
| `health.view` | GET `/api/health` | self | client | no | existing |
| `edition.view` | GET `/api/edition` | self | client | no | existing |
| `brand.view` | GET `/api/brand` | self | client | no | existing |
| `own-password` | POST `/api/me/password` | self | client | yes | existing |
| `overview.view` | GET `/api/platform/overview` | settings-server.view | client | yes | existing |
| `audit.view` | GET `/api/platform/audit` | activity.view | client | yes | existing |
| `owner.assign` | POST `/api/platform/owner` | self (platform-only power) | client | yes, `reason` | existing; target person |
| `password.reset` | POST `/api/platform/people/u_…/password-reset` | self (platform-only power) | client | yes, `reason` | existing until P2 (Slice 8); target person |
| `updates.check` | GET `/api/updates/check` | settings-server.view | admin | yes | existing handler |
| `updates.view` | GET `/api/updates/server` | settings-server.view | admin | yes | `mayUpdateServer` is scope-based (`routes/update-check.ts:23-25`) |
| `updates.run` | POST `/api/updates/server` | settings-server.edit | admin | yes | |
| `engines.view` | GET `/api/platform/engines` | settings-ai.view | client | yes | **new** projection |
| `bots.view` | GET `/api/platform/bots` | bots.view | client | yes | **new** projection |
| `bots.model` | PATCH `/api/platform/bots/:id/model` | settings-ai.edit | client | yes | **new**; target bot |
| `people.view` | GET `/api/platform/people` | people.view | client | yes | **new** projection |
| `access.catalog` | GET `/api/access/catalog` | self | client | yes | existing handler |
| `access.roles` | GET `/api/access/roles`, `/api/access/roles/r_[\w-]{16}\|owner\|admin\|head\|staff\|platform` | access.view | client | yes | not `/people`, `/history` or P4's `/import` [fix: exact ids] |
| `access.person` | GET `/api/access/people/u_[\w-]{16}` | access.view | client | yes | target person; read-only |
| `access-map.view` | GET `/api/agent-platform/access-map` | access-map.view | admin | yes | |
| `traces.list` | GET `/api/usage/traces` | activity.view | admin | yes | redacted at the source (§3.6) |
| `traces.detail` | GET `/api/usage/traces/[^/]{1,600}` | activity.view | admin | yes | redacted at the source |

Every other request from a platform session gets 403 with today's sentence, `serverError.platform.noContent`. It is written to the support log as a refused request. That covers conversation routes, `/api/events`, exports (CSV, backups, `threads/:id/export`, records), Python feature routes, WebSocket upgrades, `/api/internal/*`, `/api/admin-activity`, `/api/decisions`, `/api/usage(.csv)`, `/api/config`, `/api/instances*` and every settings family.

**`ROUTE_ACCESS` (`permissions/routes.ts`) follow-up.**
- The new `/api/platform/(engines|bots|people)` paths join the existing "Clinicle support's routes" client rows (`routes.ts:275-277`) with `need: "self"`. They are also added to `UNSERVED`'s `platform\/(?:overview|audit|owner)` alternation, so S-8's tripwire stays quiet.
- `GET /api/support-log` gets `{ methods: ["GET"], path: /^\/api\/support-log$/, need: "owner-support-log.view" }`. It is placed before the area rows. It is not a client row.

**New handlers** (all in `routes/platform.ts`, which answers 403 `platform_only` to non-platform callers, as now):

1. **GET `/api/platform/engines`** → `{ engines: SupportEngine[] }`.
   - Each engine is `{ instanceId, driverKind, displayName, state, hidden, models: number }`.
   - It is read from the same `describeInstances()` snapshot that `/api/health/engines` uses (`routes/instances.ts:154-158`), and only these fields are copied.
2. **GET `/api/platform/bots`** → `{ roster: SupportBot[] }`.
   - The key is `roster`, not `bots`, so `memberBody` (`bot-visibility.ts:583`) leaves it alone.
   - Each bot is `{ id, name, department, chief, personal, hidden, engine: { instanceId, model, effort? }, busy, approvalMode, computer: "none"|"local"|"vm"|"cloud", createdAt }`.
   - It is built from the store with these fields only. It never passes through `wireBot`.
3. **PATCH `/api/platform/bots/:id/model`**, body `{ instanceId, model, effort?, variant? }` (strict) → `{ bot: SupportBot }`.
   - The model-change block of `routes/bot-settings.ts:134-171` moves into a shared function: `changeBotModel(botId, body): { ok: true; bot } | { ok: false; status; body }`.
   - The clinic route calls it and answers `wireBot` as today. The platform route calls it and answers `SupportBot`.
   - Errors:
     - 400 `invalid_body` for unknown fields;
     - 404 `not_found`;
     - 409 while an approval change is pending (today's sentence);
     - the `checkedModelSelection` refusals as today, which include the data-protection model policy (G1), so a clinic install stays local-only;
     - 400 when the engine is switched under elevated permissions (today's sentence).
   - It writes the admin activity row `bot.update` with `changed: ["modelSelection"]`.
4. **GET `/api/platform/people`** → `{ people: SupportPerson[] }`.
   - Each person is `{ id, name, email, role, status, lastSignInAt, departments, heads, clinicRoles: [{id,name}] }`.
   - Clinic rows only (`role <> 'platform'`). Departments come from `PeopleHost`'s team-roles source, clinic roles from `people.permissions.rolesOf`.
5. **GET `/api/support-log`** (new file `routes/support-log.ts`). Its need is `owner-support-log.view`, checked by the gate and again in the handler with `allows(auth, "owner-support-log.view", undefined, () => ownerAuthority(auth))`.
   - Query: `from`, `to` (YYYY-MM-DD; default the last 30 days; `parseUsageRange` rules), `account` (a people id, optional), `before` (a `seq`, optional), `limit` (1–500, default 200).
   - Response: `{ entries: SupportLogEntry[], more: boolean, retentionDays: number, accounts: Array<{ id, email, name, present: boolean }> }`. `present` is false once the row was removed.
   - Errors: 400 `bad_query`; 403 `permission_denied` (gate) or `owner_only` (handler); 503 `access_unavailable`.
   - It sends `cache-control: no-store`.
   - Target names are resolved at read time: a bot's current name, else its id; a person's email; an engine's display name.

The retention setting is changed through the existing `PATCH /api/config` (§3.5). No other route can delete, prune or change support log rows.

#### 3.4 The support log (P3)

**Table** in `people-store.ts` SCHEMA (additive `IF NOT EXISTS`, `schema` meta stays '1'; the older `main` code ignores it):

```sql
CREATE TABLE IF NOT EXISTS support_log (
  seq           INTEGER PRIMARY KEY AUTOINCREMENT,
  at            INTEGER NOT NULL,
  account_id    TEXT NOT NULL,                       -- people.id at the time; the row may be removed later
  account_email TEXT NOT NULL CHECK (length(account_email) BETWEEN 3 AND 254),
  account_name  TEXT NOT NULL DEFAULT '' CHECK (length(account_name) <= 120),
  session_ref   TEXT CHECK (session_ref IS NULL OR length(session_ref) = 16),  -- sha256(session.id) hex, first 16
  kind          TEXT NOT NULL CHECK (kind IN ('sign-in','sign-in-refused','request','account')),
  action        TEXT NOT NULL CHECK (length(action) BETWEEN 1 AND 64),     -- a PLATFORM_ROUTES id, 'refused', or an account verb
  method        TEXT CHECK (method IS NULL OR method IN ('GET','POST','PUT','PATCH','DELETE','HEAD','OPTIONS')),
  path          TEXT CHECK (path IS NULL OR length(path) <= 300),           -- pathname only, never the query; cut to 300 before insert [fix S34-7]
  target_kind   TEXT CHECK (target_kind IS NULL OR target_kind IN ('bot','person','engine')),
  target_id     TEXT CHECK (target_id IS NULL OR length(target_id) <= 128),
  status        INTEGER CHECK (status IS NULL OR status BETWEEN 100 AND 599),  -- NULL: still running or the server stopped
  reason        TEXT CHECK (reason IS NULL OR length(reason) BETWEEN 1 AND 500),
  changed       TEXT CHECK (changed IS NULL OR length(changed) <= 2000)       -- JSON array of the body's top-level keys
);
CREATE INDEX IF NOT EXISTS support_log_at ON support_log(at);
CREATE INDEX IF NOT EXISTS support_log_account ON support_log(account_id, at);
INSERT OR IGNORE INTO people_meta (key, value) VALUES ('support_log', '1');  -- [fix S34-9]
```

**Module** `support-log.ts`:

```ts
export const SUPPORT_LOG_DEFAULT_DAYS = 365;
export const SUPPORT_LOG_MIN_DAYS = 30;
export const SUPPORT_LOG_MAX_DAYS = 3650;
export function supportLogRetentionDays(configured: unknown): number;   // integer within MIN..MAX, else DEFAULT; no env override
export interface SupportLog {
  /** A platform request reached the routes: its row, written now. False when the write failed: the caller answers 503. */
  begin(req: IncomingMessage, res: ServerResponse, auth: RequestAuth, route: PlatformRoute): boolean;
  refused(session: SessionRecord, method: string, path: string): void;   // never throws
  signIn(person: Person, session: SessionRecord): void;
  signInRefused(person: Person, code: "wrong" | "temporary_expired" | "busy"): void;
  account(person: Pick<Person, "id" | "email" | "name">, action: "platform.add" | "platform.remove" | "platform.reset-password"): void;
  list(query: { from: number; to: number; account?: string; before?: number; limit: number }): { rows: SupportLogRow[]; more: boolean };
  prune(days: number, now?: number): number;   // the server's timer only
}
export function createSupportLog(db: Database, options: { now?: () => number }): SupportLog;
```

**`begin` rules**:
- It inserts the row before the handler runs, with `status` NULL. A failed insert returns false, and index.ts answers 503 `{ ...userError("serverError.platform.logUnavailable"), code: "support_log_unavailable" }`. No action happens without a row.
- On `res` `finish`, `status = res.statusCode`.
- On `close` without `finish`, the status stays NULL, which shows as "Unknown".
- `changed` is the top-level keys of `parsedBodyOf(req)`: at most 20 keys of at most 64 characters each, names only.
- `reason` is set only on routes flagged `reason: true`. It is the trimmed reason that was accepted (status below 400), never a refused one.
- Routes with `log: false` write nothing.

**Where it is called:**
- **index.ts:13371**, the line that already chains `beginAdminAudit(...); beginAlwaysOnAudit(...)`. It adds one guarded call:
  `if (peopleHost.isPlatform(auth) && !supportLog.begin(req, res, auth, platformRoute(method, path)!)) return json(res, 503, …);`
  Below that, one line creates the log and one line prunes it. About +3 lines, inside the ratchet (16,155 of 16,226).
- `host/people-host.ts` `platformRefusal` calls `refused` when it refuses.
- `routes/password-sign-in.ts` gets a dep `supportLog?: Pick<SupportLog, "signIn" | "signInRefused">`:
  - It calls `signIn` after `sessions.issue` when the person is platform.
  - On a refused password for an address whose row is platform, it calls `signInRefused` inside `res.once("finish")`, so the answer's timing does not change.
- `cli-people.ts` `runPlatform` calls `account(...)` next to each `record(...)`, through its open people store.

**Not recorded:** request bodies, queries, response bodies, IP addresses or user agents.

**Retention job.** The existing prune call at index.ts:15956-15957 gains `supportLog.prune(supportLogRetentionDays(cfg.clinic?.supportLogRetentionDays))` [fix S34-7]. It runs at most hourly, like its neighbours.

**Events.** None [fix S34-7]: the owner's page loads on open and has a Refresh button.

#### 3.5 Settings

| Name | Where | Default | Range | Who changes it |
|---|---|---|---|---|
| `clinic.supportLogRetentionDays` [fix S34-7] | `clinic-config.ts` `clinicConfigSchema` and `clinicPatchSchema` (no `config.ts` change) | 365 | integer 30–3650 | owner only, through the existing `patch.clinic` rule (`host/people-host.ts:506`, asked as `owner-clinic-rules.edit`) |

There is no environment override: whoever sets the environment is not the owner. Support cannot reach `PATCH /api/config` at all.

#### 3.6 Debugging without content (P5): inventory and redaction

| # | Source | File, field | Content it holds | Support sees |
|---|---|---|---|---|
| 1 | Usage ledger `<data>/usage/*.ndjson` | `usage-ledger.ts:22-53` | `trigger.email`, `trigger.label` (routine name), `outcome.reason` (free text) | only through traces (#2); never `/api/usage` or the CSV |
| 2 | Trace roots | `usage-trace/service.ts:39-42` `titleOf` | **the asking message's text** | a routine's name for routine roots, `""` for all others. In support mode `deps.messages` is never called. |
| 3 | Spans `<data>/usage/spans/*.jsonl` | `spans.ts:23-35` `detail`, `error` | queries, URLs, paths, commands; error text | `name`, `icon`, `app`, `server`, times, `status`, `timedBy`; **no** `detail` or `error` |
| 4 | Turn outcome | `recorder.ts:389`; `shared/usage-trace.ts:97` `reason` | free text from the engine | `status` only, **no** `reason` |
| 5 | Decision log `<data>/decisions` | `decision-log.ts:52-73` `summary`, `rule` | tool summaries | nothing (route refused) |
| 6 | Admin activity `<data>/admin-activity` | `admin-activity.ts:18-30` `before`, `after` | config values, bot fields | `GET /api/platform/audit` as today: at, category, action, target, changed, actor; no values |
| 7 | Incidents ("Problems to look at" thread) | `incidents.ts:21-30` | `lastRequest`, `lastReply`, `title` | nothing: it is a conversation; failed turns show in traces with their status |
| 8 | Thread events (Inspector) | `/api/threads/:id/events` | everything | nothing (refused before the handler) |
| 9 | Server log `<data>/logs/*.log`, `service.log` | `cli.ts:769-772`, `service-unit.ts:100` | console lines | no route; shell only (as the guide says) |
| 10 | Health | `/api/health`, the overview | pid, version, counts | as today |
| 11 | Engines | `describeInstances()` | engine configuration | `GET /api/platform/engines` fields only |
| 12 | Agent platform audit | `/api/agent-platform/audit` | questions, SQL | nothing (route refused) |

**Change in `usage-trace/service.ts`.** `list` and `detail` take `mode: "viewer" | "support"`.
- In `support` mode, `titleOf` returns `root.trigger?.kind === "routine" ? (root.trigger.label ?? "") : ""`.
- The output is passed through `supportTrace(node)` (new pure module `usage-trace/support-view.ts`), which deletes `detail` and `error` from tools and `reason` from turns, and adds `errorClass`, `reasonClass` and `detailChars` [fix S34-7]. It builds new objects, so the shared live nodes are not changed.
- `routes/usage.ts` gets a dep `support(auth): boolean`. When it is true it uses `mode: "support"` and `canSee = () => true`: every thread, with no titles, person or text. That trade-off is listed in §6.

#### 3.7 Named Clinicle accounts (P4 without 2FA)

- **`cli-people.ts` `runPlatform add`.** `--name` becomes required: 2–120 characters, trimmed, no control characters.
  - Missing: exit 2, "platform admin not added: give the person's name with --name (one account per Clinicle person)".
  - The usage line in `cli-usage.ts:45` and `cli-people.ts:14,55` becomes `openmausbot platform add EMAIL --name NAME | list | remove EMAIL | reset-password EMAIL`.
- **Every `add`, `remove` and `reset-password`** writes `support_log` `kind = 'account'` with the account snapshot. The owner sees, for example, "Support account added on the server's command line: Sara (sara@…)".
- **The app's refusals stay as they are** (§0). New tests pin them (T-12).
- `openmausbot people …` still refuses platform rows (`cli-people.ts:224-226`, `257-258`).

#### 3.8 Prompts and tool descriptions

- No tool or system prompt changes. Support starts no turns.
- `toolRefusal`'s platform branch returns the existing `ACCESS_TOOL_REFUSED` text unchanged (`permissions/tool-words.ts:7`).

#### 3.9 Frontend

**Support's own app** (`fe/desktop/src/platform/`). It stays store-free, with plain `fetch` (`PlatformHome.tsx:32`). The page gets tabs: **Overview** (today's page) | **Bots** | **Engines** | **People** | **Traces** | **Updates**.

- New `SupportBots.tsx` lists the roster with a "Change engine" control per bot. The control picks from engines whose `state === "available"` and calls `PATCH /api/platform/bots/:id/model`.
- New `SupportEngines.tsx` is a read-only table.
- New `SupportPeople.tsx` lists people. Opening a person shows their effective access read-only from `GET /api/access/people/:id`, using `components/access/PermissionTable.tsx` in read-only mode (it imports no store).
- New `SupportTraces.tsx` is a plain list of roots and a step list per root. `TraceWaterfall` needs the store (`components/usage/TraceWaterfall.tsx:10,96`), so it is not reused.
- **Updates** shows `GET /api/updates/check` and `/api/updates/server`, with the Update button.
- The Activity list stays on Overview.

**Owner's Support log page.** In `components/settings/pages/DataPages.tsx`, next to Activity, add **Settings → Data → Support log** (new `components/SupportLogSection.tsx`).
- It is shown only when the session holds `owner-support-log.view`, through `/api/access/me`.
- At the top: intro text, then the retention control (a number field, 30–3650, and Save, which sends `PATCH /api/config { clinic: { supportLogRetentionDays } }` [fix S34-7]).
- Then filters (from, to, account) and a table grouped by `session_ref`. Each group has a header such as "Signed in 10:02"; rows show When | Who | What | On | Result | Reason.
- "Load more" pages by `before`. RTL works with logical properties.

**Roles page.** `RolesPage.tsx:93` gains `readOnlyReason === "support"` → `t("access.roles.supportFixed")`. The People tab is hidden for the `platform` role.

**Strings** (`fe/desktop/src/locales/en.json` and `ar.json`; server strings in `user-errors.ts` and its Arabic pack):

| Key | en | ar |
|---|---|---|
| `access.role.platform` | Clinicle support | دعم Clinicle |
| `access.roles.supportFixed` | Clinicle support's permissions are fixed. Nobody can change them, and support never sees conversations, files, Knowledge Base contents or patient data. | صلاحيات دعم Clinicle ثابتة. لا يمكن لأحد تغييرها، ولا يرى الدعم المحادثات أو الملفات أو محتوى قواعد المعرفة أو بيانات المرضى. |
| `permissions.area.owner-support-log` | Support log | سجل الدعم |
| `permissions.help.owner-support-log.view` | See everything Clinicle support did here | الاطلاع على كل ما فعله دعم Clinicle هنا |
| `supportLog.title` | Support log | سجل الدعم |
| `supportLog.intro` | Everything Clinicle support did on this server: each sign-in, each page they opened and each change. Support can't change or delete this log. | كل ما فعله دعم Clinicle على هذا الخادم: كل تسجيل دخول، وكل صفحة فتحها، وكل تغيير. لا يستطيع الدعم تعديل هذا السجل أو حذفه. |
| `supportLog.retention.label` | Keep the support log for | الاحتفاظ بسجل الدعم لمدة |
| `supportLog.retention.days` | {count} days | {count} يومًا |
| `supportLog.retention.range` | Choose 30 to 3,650 days. | اختر من 30 إلى 3650 يومًا. |
| `supportLog.retention.save` | Save | حفظ |
| `supportLog.empty` | Clinicle support hasn't signed in here in this period. | لم يسجّل دعم Clinicle الدخول هنا خلال هذه الفترة. |
| `supportLog.session` | Signed in {time} | سجّل الدخول {time} |
| `supportLog.col.when` / `.who` / `.what` / `.on` / `.result` / `.reason` | When / Who / What / On / Result / Reason | الوقت / مَن / ماذا / على / النتيجة / السبب |
| `supportLog.result.done` / `.refused` / `.failed` / `.unknown` | Done / Refused / Failed / Unknown (the server stopped) | تم / مرفوض / فشل / غير معروف (توقف الخادم) |
| `supportLog.kind.sign-in` / `.sign-in-refused` | Signed in / Sign-in refused | سجّل الدخول / رُفض تسجيل الدخول |
| `supportLog.account.platform.add` / `.platform.remove` / `.platform.reset-password` | Support account added / removed / password reset on the server's command line | أُضيف حساب دعم / أُزيل حساب دعم / أُعيد تعيين كلمة مرور حساب دعم من سطر أوامر الخادم |
| `supportLog.action.refused` | Tried to open something support can't see | حاول فتح شيء لا يمكن للدعم رؤيته |
| `supportLog.action.<id>` (one per PLATFORM_ROUTES id) | e.g. `bots.model` "Changed a bot's engine", `updates.run` "Updated the server", `traces.detail` "Opened a trace", `access.person` "Looked at someone's access", `owner.assign` "Made someone the owner", `password.reset` "Reset a password", `sign-out` "Signed out" | "غيّر محرك روبوت"، "حدّث الخادم"، "فتح سجل تتبّع"، "اطّلع على صلاحيات شخص"، "عيّن مالكًا"، "أعاد تعيين كلمة مرور"، "سجّل الخروج" |
| `serverError.platform.logUnavailable` | The support log can't be written right now, so nothing was done. Try again in a minute. | تعذّرت الكتابة في سجل الدعم الآن، لذلك لم يُنفَّذ أي شيء. حاول مرة أخرى بعد دقيقة. |
| `platform.tab.overview` / `.bots` / `.engines` / `.people` / `.traces` / `.updates` | Overview / Bots / Engines / People / Traces / Updates | نظرة عامة / الروبوتات / المحركات / الأشخاص / التتبّع / التحديثات |
| `platform.bots.changeEngine` | Change engine | تغيير المحرك |
| `platform.traces.noText` | Clinicle support sees timings, tools and errors' status here, never what was asked or answered. | يرى دعم Clinicle هنا الأوقات والأدوات وحالة الأخطاء، ولا يرى أبدًا ما طُلب أو ما أُجيب به. |

The existing `serverError.platform.noContent` sentence is reworded: "Clinicle support looks after how this clinic's system runs, never its conversations, files, Knowledge Bases or patient data." The Arabic is updated to match.

**Docs.** In `docs/clinic-roles-guide.md`:
- §3: the support row now lists the tabs.
- §4: the support vs owner table, and a new "Support log" paragraph.
- §"What the platform admin can and cannot do": rewritten from `PLATFORM_ROUTES`.

`docs/features/roles-and-access/NOTE-FOR-MIGRATION-TEAM.md` gains: `support_log`, `PLATFORM_ROUTES`/`PLATFORM_GRANTS`, and `owner-support-log`, all to port in Slice 8.

### 4. Tests

**Gate and role**

1. **`permissions/platform.test.ts`.**
   - `PLATFORM_GRANTS` holds no owner-only or adminsOnly-content key and no `system.unlisted`.
   - It holds none of `conversations.*`, `documents.*`, `knowledge.*`, `clinic-data.*`, `rooms.*`, `routines.*`, `webhooks.*`, `bot-tools.*`, `data-sources.*` or `*.export`.
   - Every route's `need` is in `PLATFORM_GRANTS` or is `"self"`.
2. **Same file.** For a sample path of each `PLATFORM_ROUTES` entry, `routeAccess(...)` from `ROUTE_ACCESS`:
   - is never `content: true`;
   - never matches the S-1 conversation regex (`routes.ts:298`), `/api/events`, `/api/internal/` or a `.csv`, `export` or `download` path.
3. **Canary sweep (e2e, `platform-content.e2e.test.ts`).** A made-up clinic, three people, plus a support account. `CANARY-` strings are planted in:
   - a message, a file name and body, a KB document title and text, bot memory, soul and system prompt;
   - the profile's `aboutMe`, a routine prompt, a span `detail` and `error`, a turn `reason`;
   - a decision `summary`, an admin activity `before`/`after`, an incident `lastRequest`.

   Every `PLATFORM_ROUTES` GET with the support session answers 2xx JSON with no `/CANARY-/` in the body. The PATCH `bots.model` response contains none either.
4. **Same file.** For a sample path of **every** `ROUTE_ACCESS` entry not in `PLATFORM_ROUTES` (the Phase 0 sample list), a support session gets 403 with `serverError.platform.noContent`. This includes WebSocket upgrade GETs (`/api/bots/:id/browser/stream`, `/api/usb-phones/:id/stream`) and Python feature routes.
5. **Elevation.** A support session gets the admin scope only on `admin: true` routes (`/api/updates/server` answers 200, not `admin_only`). `/api/platform/bots` runs with the client scope.
6. **`allows`.** For a platform auth it is true for each `PLATFORM_GRANTS` key and false for `bots.edit`, `access.edit`, `owner-support-log.view` and `system.unlisted`.
7. **`toolRefusal`.** An asker key of a platform account gets `ACCESS_TOOL_REFUSED`. A removed platform account's key is refused too.
8. **A removed platform account's live session** is refused on every route, including session (`people-host.ts:462` kept). A session with `token` or `moveIn`, or with scopes other than `["client"]`, gets no platform reach.
9. **Roles view.**
   - `GET /api/access/roles` lists `platform` as fixed.
   - Its detail is `editable: false`, `readOnlyReason: "support"`, with boxes exactly `PLATFORM_GRANTS`.
   - PATCH or DELETE on it → 403 `access_role_fixed`. `…/platform/people` → 404.
10. **Support as access reader.** `GET /api/access/people/:id` answers 200 read-only (`editable: false`). Every `PATCH` or `POST /api/access/*` from support → 403. `GET /api/agent-platform/access-map` → 200. `POST …/apply` → 403.
11. **`PATCH /api/platform/bots/:id/model`.**
    - 200 with `SupportBot`; an admin activity `bot.update` row is written.
    - An unknown field → 400 `invalid_body`.
    - A hosted model under `local-only` is refused with today's policy sentence.
    - An owner or admin calling it → 403 `platform_only`.
    - The clinic route `PATCH /api/bots/:id/model` behaves byte-identically before and after the extraction (existing tests unchanged).

**Named accounts (P4)**

12. In-app refusals:
    - `POST /api/people {role:"platform"}` → 400 `invalid_role`.
    - `PATCH /api/people/:platformId` → 403 `admin_only`.
    - `PATCH` to `role: "platform"` → 400 `invalid_role`.
    - The admin's password reset of a platform row → 403.
    - Access bulk and role members naming a platform id → 404 `person_not_found`.
    - All of these as owner, as admin and as an ownerless admin.
13. `openmausbot platform add` without `--name` → exit 2, no row. With `--name` → a row and a `support_log` `account`/`platform.add` row. `remove` and `reset-password` write their rows.

**Support log (P3)**

14. Each logged support request writes one row before the handler, with `status` filled on finish. A handler that throws leaves status 500. A closed connection leaves NULL ("unknown").
15. Insert failure (the table made read-only in the test) → 503 `support_log_unavailable`, and the handler did not run: a `POST /api/updates/server` stub is not called.
16. A refused support request writes a row with `action: "refused"` and status 403.
17. Sign-in writes a `sign-in` row with `session_ref`. A wrong password for a support address writes `sign-in-refused`. A wrong password for a clinic address writes nothing. Logout writes `sign-out`.
18. `reason` is stored only for `owner.assign` and `password.reset` when accepted. A refused reason (too short) stores none. `changed` holds body key names only. No query string or body value is stored, which the test asserts by a planted `CANARY-` in the query and body.
19. `GET /api/support-log`:
    - The owner gets 200.
    - An ownerless admin gets 200.
    - An admin with an owner set gets 403.
    - Staff get 403.
    - Support gets 403 (not in `PLATFORM_ROUTES`).
    - Bad `from`/`to`/`limit` → 400 `bad_query`.
    - Paging by `before` works.
    - `accounts[].present` is false after `platform remove`, and the rows keep the snapshot name and address.
20. Retention:
    - `PATCH /api/config {clinic:{supportLogRetentionDays:90}}` is accepted from the owner and refused 403 `owner_only` from an admin.
    - Values 29 and 3651 → 400.
    - `prune` deletes only rows older than the setting.
    - The admin activity prune and the decision retention never touch `support_log`.
    - No route deletes rows: every method on `/api/support-log` except GET → 405 or 403.
21. Rollback: `main`'s people-store opens a `people.db` that has `support_log` and starts. This follows the Phase 0 rollback check.

**Debugging without content (P5)**

22. `usage-trace/service` in `support` mode never calls `deps.messages` (spy). Its titles are `""`, or the routine label for routine roots. Its tools have no `detail` or `error`, and its turns no `reason`. `viewer` mode output is unchanged (existing tests).
23. The support trace list includes another person's private conversation's root, with an empty title and no person.

**Frontend**

24. `PlatformHome.dom.test.ts`: the tabs render. Bots → Change engine sends the PATCH. People → a person opens read-only. Traces show no title or detail fields. Arabic renders RTL.
25. `SupportLogSection.dom.test.ts`:
    - It is hidden without `owner-support-log.view`.
    - Rows are grouped by session.
    - Retention outside 30–3650 disables Save; Save sends the config PATCH.
    - Refresh reloads the list (no live frame, S34-7).
    - The en and ar keys exist (locale parity test).
26. The catalog golden is updated for `owner-support-log` (one owner-only box, `view`). Seeded roles' goldens are unchanged. The Phase 0 `equivalence.test.ts` and auth-matrix tests pass unchanged.

### 5. Order of the build (each step reviewed adversarially)

1. `permissions/platform.ts` and the gate, `allows` and `toolRefusal` branches, with `PLATFORM_ALLOW` folded in. Tests 1, 2, 4–8.
2. The projections, the model-change extraction and the support trace mode. Tests 3, 10, 11, 22, 23.
3. The `support_log` table, its module, its wiring, the sign-in and CLI hooks, and the retention setting. Tests 12–21.
4. The Roles view row and the frontend. Tests 9, 24–26.
5. Docs.

### 6. Decisions you may want to revisit

Merged into §R of this spec (items 1–7).


---

## P4. Phase 4: data access by management-system role (R1–R4; R5 stays off)

### P4-0. Corrections to design_p4 (the critic's; they win over the text below)
1. Shared conversations, rooms and hand-back (S34-1): `Principal.room`, the `roleData` mark, the refusal, tests 35–39.
2. New MCP servers and task tools are registered automatically on a clinic (S34-2): tests 40–42; setting
   `clinic.access.checkNewApiTools`.
3. Locked-tier mapping sets open to a clinic role only with ownerAuthority (S34-3): test 43; §6 item 1 changes.
4. Profiling: department and role filtered objects are `schema_only` (S34-4): test 22 replaced.
5. PHI hold by id as well as by flag (S34-6): setting `clinic.access.heldAreas`; test 24 extended.
6. Meta rows: one key per table (S34-9); §3.1's `permissions_extensions` row is cut; test 1 checks the two keys.
7. `toolRefusal`'s platform branch is P3's (refused); K10 below describes Phase 0 as built.
8. `candidates` is folded into `tools` with `registered: false` (S34-13).
9. Session reuse keyed on the narrowed scope (S34-11): test 16b.
10. The Python writer check (S34-12) runs first in step P4-5.
11. The four unmatched screens get critic defaults (S34-10) before the draft goes to Kareem.
12. The import is the only way a draft reaches the app, and only areas with `status: "approved"` and bound items add
    grants: the draft file, as generated, holds `proposed` everywhere, so importing it unchanged adds nothing (test 24
    already asserts `proposed` adds nothing; test 44 adds: the generated draft imported as is → `grants: 0`).
13. Confirm in step P4-4 that `handoffWalls.asker(threadId, generation)` is set when `index.ts:7893` runs; if not, pass
    the generation the turn is about to claim; never fall back to "unchanged" (fail closed), as the design says.


Written 2026-11-30 against `roles/phase0` (`~/pr49-roles-p0`, HEAD `8da2e145`). Read-only on that worktree. It builds on
Phase 0 as SPEC.md describes it. The catalog, the seeds, `resolve()`, the guard rails, the store, the editor and the
audit rows stay as they are, apart from the few lines this file lists.

Inputs: decisions 1–21 (`decisions-2026-11-29.md`), PLAN.md Phase 4, SPEC.md (§A-3.1, §B-3.2–3.13, §D-3.1, §R), the code
cited below, and the 47 role sheets.

Not in this part:
- Username identity, the approval flow, 2FA and P2 (Slice 8).
- The Excel import and the pilot (I1–I3, Phase 5).
- Platform-admin rules (part p3).
- Patient medical records (R5): they stay off.
- The real staff list. I did not open it, and nothing here needs it. Every test uses made-up people.

---

### 1. Reference rules worth keeping (verified in our code; exact constants)

| # | Rule | Where |
|---|---|---|
| K1 | A row filter is `[column] = @parameter`, put around **every** reference to the object as `(SELECT * FROM <obj> WHERE [col] = @p) AS alias`. The model never writes it and cannot avoid it. | `agent-platform/sql-guard.ts:13`, `:688-693` |
| K2 | Row-filter sources today: `z.enum(["workspace", "person_email"])`. The parameter name is `rf_<object key with non-[a-z0-9] → _>`, cut to 60 characters. Values are bound by the server: `principal.email` or `principal.workspaceId`. With no person, the query is refused: "`<object>` is filtered by the person asking, and this request has no person." | `schemas.ts:127`, `sql-connectors.ts:777`, `:387-395`, `:683-685` |
| K3 | Every guard call is shown to the Python shadow (`shadowRoom("sql")` / `shadowed`). A call that cannot be shown is counted with `shadowSkipped("sql")`. | `sql-guard.ts:258-266` |
| K4 | The authorizer decides every governed read. For a knowledge space or mapping set, the order is: the bot's capability is on → the item exists or is approved → `denied?` (personal untick, "Removed for this person.") → the audience. Task tools: `denied?`, then allow ("Each action needs approval"). | `authorization.ts:120-147` (PLAN cites `:119,127`; they are now `:123,:131`) |
| K5 | A mapping-set change, the audience included, opens a new **draft** version. Approval is a separate recorded step, with a second approver on finance and restricted tiers when the clinic has 2+ admins (R6). | `sql-connectors.ts:545-604` |
| K6 | Access teams key on **email** (`teamsOf`). An audience holds at most **32** teams (`refs = z.array(refId).max(32)`). The Python port has the same cap (`stored.py:206 _REFS maximum=32`). | `principal.ts:30-33`, `schemas.ts:9` |
| K7 | Phase 0 item kinds are `bot, knowledge-space, mapping-set, api-tool`. `clinic-data.use` takes items `mapping-set` and `api-tool`; `knowledge.use` takes `knowledge-space`. Staff hold `clinic-data.{view,export,use}` at `in`. | `catalog.ts:18,46-52`, `seed.ts:22` |
| K8 | Allows on knowledge spaces and mapping sets are refused in `permission_grants`, which holds only a person's untick of them. This is the table CHECK plus G9 (409 `audience_item`). | `schema.ts:42`, `store.ts:175-177`, `guard.ts:107-109` |
| K9 | A clinic role's allows are read into `items` for every member: `for (const role of facts.clinicRoles) … take(row)`. An `api-tool` item answers yes only for `all`, or an allow on that tool. | `resolve.ts:67`, `:143` |
| K10 | `toolRefusal(asker, key, item)`: with nobody proven, the Staff template with no departments (S-5); the platform account gets null today (P3 changes it to refused); the words are `ACCESS_TOOL_REFUSED` / `ACCESS_TOOL_UNPROVEN`. | `access-host.ts:214-226`, `tool-words.ts` |
| K11 | `itemRemoved(email, item)` is today's only api-tool rule. It says removed when the person was unticked, or holds no `clinic-data.use` at all. So every task tool is open to staff on day one. It is wired as the authorizer's `denied`, for `principal.kind === "person"` only. | `access-host.ts:227-235`, `index.ts:12667` |
| K12 | Tool scope selectors are `mcp:<server>:<tool|*>`; server `^[a-z][a-z0-9_-]{0,31}$`; at most **256** selectors; a deny-only scope keeps the catalog (`allow` undefined); `canUseMcpServer` drops a server denied `mcp:<s>:*`. Every engine's MCP builder applies the turn's scope. | `shared/tool-scope.ts:14,18,64-110`, `drivers/pi-mcp-servers.ts:36-38` |
| K13 | One function gives every turn its tool scope: `toolScopeForTurn(botId)`. Thread turns, room turns and the pre-claim re-check all call it. The room session's reuse key includes the scope. | `index.ts:3199`, `:7893`, `:10172`, `:10663-10667` |
| K14 | Limits are `clinic.access.*` settings: `rolesMax 500`, `grantsPerSubjectMax 2000`, `pendingRequestsMax 1000`. | `permissions/store.ts:13-14`, `index.ts:726` |
| K15 | Permission writes are audited under `people`, with key lists only (`role.create`, `role.update` with `added: ["clinic-data.use@api-tool:t_x"]` …). Every people.db commit fires `{kind:"people"}` and `{kind:"access"}`, with no ids. | SPEC §B-3.12, §B-3.13 |
| K16 | Departments are names, read live from team-roles by email (`departmentsOf(email)`). Clinic role ids match `^r_[\w-]{16}$`. | `team-roles.ts:171`, `store.ts:18` |
| K17 | The sheets: 47 roles, each listing the same **313** rows in the same order (303 distinct names: Inventory and Pharmacy repeat `Item> Item List` and others), with actions Create, Read, Update, Delete, Print, Export. | parsed below (§3.5) |

### 2. The reference's flaws, and what we do instead

| # | Flaw | Instead |
|---|---|---|
| F1 | **PLAN R2 "grants per team, the same audience check"**, and SPEC §R-10 ("roles in audiences wait for Phase 4"). Putting role ids in audiences breaks in three places. (a) The cap is 32, in Node and Python (K6), but the widest areas of the draft are read by 30–35 roles (patients 35, appointments 30, medical-records 30). (b) A mapping-set audience changes only through a new draft and an approval (K5), so every tick in the Roles page would make a draft. (c) Access teams key on email (K6). | A clinic role's allow on a knowledge space or mapping set lives in **people.db**: one new additive table, `permission_role_items`. The authorizer asks it **beside** the audience (audience **or** a clinic role's grant). It is edited in the Roles page like any other box. Audiences stay as they are, and so does their Python shape. |
| F2 | **PLAN R2 "API tools get the same audience check"**. Task tools have no audience. Phase 0's literal `api-tool` rule (K9) never runs, because `itemRemoved` only honours unticks (K11). And `toolRefusal` reaches only Clinicle's own `/api/internal/*` hops. Custom MCP servers are run by the engine itself ("runs as the bot", `routes.ts:368`), so no server hop exists to check them. | A **registry of checked API tools** (`permission_api_tools`). A registered tool is used only by people who hold `clinic-data.use` on it (scope `all`, or an item grant from a role or themselves). There are two places to enforce it, whatever the transport: (1) the authorizer's `denied` for task tools; (2) `toolScopeForTurn` adds deny selectors for registered MCP servers and tools the turn's asker does not hold (K12, K13), so the engine never mounts them. Unregistered tools keep today's rules, so day one is unchanged. |
| F3 | **PLAN R3's example** "a doctor sees their own appointments" needs a key from the person to the management-system database. People have no such key, the staff list has no emails, and A1 (Slice 8) moves the person filter from email to person id. | R3 delivers row filters **by department** and **by clinic role**, with a value map set per mapping set. The person-key filter waits for A1 (listed in §6). |
| F4 | **sql-guard has one parameter per filter** (`=`, K1), so it cannot express "any of my departments". The Python guard port and the shadow expect that shape. | An `IN (@rf_x_0 … @rf_x_n)` form with a **fixed** parameter count per object (the number of distinct values in its map). Values the person lacks are bound to NULL, which never matches. A guard call with this form is not shown to the shadow (`shadowSkipped("sql")`, K3). The Python guard is not changed (Slice 8 note). |
| F5 | **perms.json lost the action columns.** | Recovered from the text positions of each `✓` against each table's own header x positions. The tick count per row matches perms.json for 47/47 roles, with 0 mismatches. Output: `scratchpad/p4tools/perms-actions.json`. Script: `scratchpad/p4tools/extract.py`, to be copied to the notes directory (§3.5). |
| F6 | **The sheets name rows, not ids**, and 10 names repeat across modules. | Screens are keyed by position, `s001`–`s313`, the same in every sheet (checked). |
| F7 | **PLAN R1 "47 roles … Import gives each person all their roles"**. Membership is I1 (Phase 5). Five role strings in the user list have no sheet (Super Admin, SysAdmin, Store Manager, Warehouse Manager, ID Verification). Two of them are ambiguous: there are separate Inventory and Pharmacy sheets. | R1 imports **roles and their data grants only**, from an approved mapping file. The five names are listed in the file under `unmatched` for Kareem. Super Admin and SysAdmin are app admins (decision 6, I2), not data roles. |
| F8 | **R4 as a static file loses the binding.** Most target mapping sets and API tools do not exist yet: the management-system connection and the APIs are not known (decision 13). | The proposal maps screens → **data areas** (topic names). In the app's import dialog, an admin binds each area to existing items. The bound mapping can be downloaded and imported again: re-import only adds grants, and does not repeat what is already granted. So when new mapping sets arrive, the admin binds them and imports again. |
| F9 | Management-system **write** rights (Create, Update, Delete) say nothing about what an AI may **read**. | An area is proposed when a role holds **Read, Print or Export** on any screen of it. Write rights are shown only as evidence in the review table. |

### 3. Design

#### 3.1 Storage (people.db, additive under §D-3.1 R2; executed in `PERMISSIONS_SCHEMA`, `permissions/schema.ts`)

```sql
-- A clinic role's allow on a knowledge space or mapping set (F1). App roles and people never have one here:
-- a person's allow is the item's audience, a person's untick stays in permission_grants (K8).
CREATE TABLE IF NOT EXISTS permission_role_items (
  role_id    TEXT NOT NULL CHECK (role_id GLOB 'r_*' AND length(role_id) = 18),
  permission TEXT NOT NULL CHECK (permission IN ('knowledge.use','clinic-data.use')),
  item_kind  TEXT NOT NULL CHECK (item_kind IN ('knowledge-space','mapping-set')),
  item_id    TEXT NOT NULL CHECK (length(item_id) BETWEEN 1 AND 128),
  created_at INTEGER NOT NULL,
  created_by TEXT NOT NULL,
  PRIMARY KEY (role_id, permission, item_kind, item_id),
  CHECK ((permission = 'knowledge.use') = (item_kind = 'knowledge-space'))
);
CREATE INDEX IF NOT EXISTS permission_role_items_item ON permission_role_items(item_kind, item_id);

-- API tools checked by role (F2). An id is a task tool's (tool_…) or an MCP server's / one MCP tool's.
CREATE TABLE IF NOT EXISTS permission_api_tools (
  id         TEXT PRIMARY KEY CHECK (length(id) BETWEEN 5 AND 128 AND (id GLOB 'mcp:*' OR id GLOB 'tool_*')),
  name       TEXT NOT NULL CHECK (length(trim(name)) BETWEEN 1 AND 100),
  created_at INTEGER NOT NULL,
  created_by TEXT NOT NULL
);
INSERT OR IGNORE INTO people_meta (key, value) VALUES ('permissions_role_items', '1');   -- [fix S34-9]
INSERT OR IGNORE INTO people_meta (key, value) VALUES ('permissions_api_tools', '1');
```

- `permissions_schema` stays `'1'` (only new tables). The two meta rows tell the Slice 8 port which tables exist.
- **Rollback** to Phase 0 code: the new tables are ignored.
  - Role-granted items close again (fail closed).
  - Registered API tools open again, as on day one.
  - The rollback note in the PR says this.
- `role.delete` deletes the role's `permission_role_items` rows in the same transaction (store.ts `case "role.delete"`).

#### 3.2 Modules and functions

**`permissions/store.ts`** (edits)
- `grantsOf("role", id)` returns the union of `permission_grants` rows and `permission_role_items` rows, each as
  `{ key, scope: "all", item: { kind, id }, effect: "allow" }`.
- `write({kind:"grants"})` on a **clinic** role (not an app role):
  - an `allow` or `clear` of an item of kind `knowledge-space` / `mapping-set` inserts into or deletes from `permission_role_items`;
  - a `deny` is refused, as today;
  - persons and app roles keep the `store.ts:175-177` refusal.
  - These rows count toward `grantsPerSubjectMax`.
- New write kinds, both in `PermissionWrite` and `batch`. Each bumps `permissions_generation`, which empties the cache and fires `{kind:"access"}`:
  - `{ kind: "apiTool.set"; id: string; name: string }`: insert, or update the name. Refused with `limit_reached` past `apiToolsMax`.
  - `{ kind: "apiTool.delete"; id: string }`: refused with `api_tool_unknown` if there is no such row.
- `apiTools(): Array<{ id; name; createdAt; createdBy }>`.
- `AccessLimits` gains `apiToolsMax` (default **100**, §3.9).

**`permissions/guard.ts`** (edit to G9 only): allow `allow` / `clear` of an audience-kind item when `role !== null && !APP_ROLES.includes(role)`.
- Persons keep `audience_item` 409 for allows. App roles keep it for everything.
- G6 already requires the editor to hold the key at `all`, or the item. G6d already checks the item exists.

**`permissions/api-tools.ts`** (new, about 120 lines)
```ts
/** An API tool's item id: a task tool, a whole custom MCP server, or one of its tools. ≤128 characters. */
export const API_TOOL_ID = /^(?:tool_[\w-]{1,40}|mcp:[a-z][a-z0-9_-]{0,31}(?::[^\s:*\x00-\x1f\x7f]{1,90})?)$/u;
export type ApiToolRef = { kind: "task"; id: string } | { kind: "mcp-server"; server: string } | { kind: "mcp-tool"; server: string; tool: string };
export function parseApiToolId(id: string): ApiToolRef | null;
/** Held: clinic-data.use on the tool's id; an MCP tool is also held through its server's id. */
export function holdsApiTool(resolved: Resolved, id: string): boolean;
/** The turn's scope with a deny selector for each registered MCP id the asker does not hold:
 * `mcp:<s>:*` for a server, `mcp:<s>:<t>` for one tool.
 * Over 256 selectors, one server's tool denies are folded into its `mcp:<s>:*` (narrower, never wider).
 * Still over: { refused: true }. */
export function narrowToolScope(scope: ToolScope | undefined, registered: readonly string[], holds: (id: string) => boolean):
  { scope: ToolScope | undefined } | { refused: true };
```
`holdsApiTool` is `resolve(resolved, "clinic-data.use", { kind: "api-tool", id }).allowed`, or the same on `mcp:<server>` for an `mcp-tool`. It reads only Phase 0's literal rule (K9).

**`permissions/access-host.ts`** (additions)
- `itemRemoved(email, item)`: for `item.kind === "api-tool"` and a **registered** id, returns `!holdsApiTool(held, id)`. Otherwise it is unchanged.
- `itemDenied(principal, item)` (new) replaces the inline lambda on `index.ts:12667` (same line):
  - a person principal → `itemRemoved`;
  - **any other principal** (system or unproven) → `true` for a registered api-tool, which is S-5's Staff template with no item grants; `false` otherwise (today).
- `itemGranted(email, item: { kind: "knowledge-space" | "mapping-set"; id })`:
  `held.fixed === null && resolve(held, key, item).allowed && held.items.get(key)?.has(itemKey(item))`, where key is
  `knowledge.use` for a space and `clinic-data.use` for a set. Only a clinic role's row can put an audience-kind item in
  `items` (§3.1), so neither the owner's fixed set nor a person allow ever widens through it.
- `turnToolScope(scope, asker: string | null)`: `narrowToolScope` with the asker's `Resolved`. With nobody proven, the S-5 template. With a key no clinic person has, `scope` unchanged. Inactive (`!deps.active()`): unchanged.
- `rowScopeOf(email)`: `{ owner: boolean; departments: string[]; roles: string[] } | null`, from `PersonFacts` (`ownerAuthority`, `departments`, `clinicRoles`). Null when no active person has the address.
- `apiToolItems()`: the editor's api-tool list. It is the platform's task tools (today, `index.ts:734`), plus every registered `mcp:` id under its stored name.

**`agent-platform/authorization.ts`**
- `AuthorizationSources.granted?(principal, kind: "knowledge-space" | "mapping-set", id): boolean`: "a clinic role this person holds grants this item (host/clinic-principal.ts)".
- At `:123` and `:131`: `… : sources.denied?.(…) ? deny(REMOVED) : audienceIncludes(…) || sources.granted?.(principal, kind, id) === true ? allow() : deny(<unchanged text>)`.
- The file's security invariant comment gains: "…and a clinic role's own grant of an item, which only adds to that item's audience."
- `grants-shadow.ts recordedSources` records `granted` like `denied` (`:152`).

**`agent-platform/knowledge-spaces.ts`** (`:95`, `:166`) and **`semantic/service.ts:259`** take an optional `granted(principal, id)` and OR it with their `audienceIncludes`. `platform.ts` passes `deps.granted` to the three.

**R3: `agent-platform/schemas.ts:127`**
```ts
const ROW_FILTER_VALUES_MAX = 50;            // distinct database values per object, next to 300 columns / 100 objects
const filterKey = z.string().trim().min(1).max(80);
rowFilter: z.union([
  z.object({ column: sqlName, source: z.enum(["workspace", "person_email"]) }).strict(),
  z.object({
    column: sqlName,
    source: z.enum(["department", "clinic_role"]),
    /** department name, or clinic role id (r_…) → the database values its people may see */
    values: z.record(filterKey, z.array(z.string().min(1).max(200)).min(1).max(ROW_FILTER_VALUES_MAX)),
    /** departments / roles whose people see every row */
    allRows: z.array(filterKey).max(200).default([]),
  }).strict().refine(({ values }) => Object.keys(values).length <= 200 && new Set(Object.values(values).flat()).size <= ROW_FILTER_VALUES_MAX,
    `At most 200 keys and ${ROW_FILTER_VALUES_MAX} distinct values per row filter.`),
]).optional(),
```
- `validateSemantics`: when the column is declared as an integer type (`int|bigint|smallint|tinyint|numeric|decimal`), every value must match `^-?\d+(\.\d+)?$`. Otherwise: error "The row filter's values must be numbers: `<column>` is numeric."
- The constant is not a setting, because a definition saved on one install must read the same on another (and in the Python port).

**`agent-platform/sql-guard.ts`**
- `ApprovedSqlObject.rowFilter` becomes `{ column; parameter: string } | { column; parameters: readonly string[] }`.
- The injection writes `WHERE [col] IN (@p0, @p1, …)` for `parameters`.
- `derivedNames` adds each parameter.
- `shownInput` / the shadow: if any object has `parameters`, `shadowSkipped("sql")` and no show (F4).

**`agent-platform/sql-connectors.ts`**
- New dep `rowScope?(principal): { owner: boolean; departments: string[]; roles: string[] } | null`.
- One helper replaces both copies (`:387-395` and `:683-685`):
  ```ts
  function rowFilterBindings(objects, principal): { values: Record<string, string | null>; exempt: Set<string> } | { denied: string }
  ```
- For a `department` / `clinic_role` filter:
  - parameters are `${filterParameter(name).slice(0, 56)}_${i}`, for i in 0..n−1, where n is the number of distinct values;
  - the person's values (the union over their departments or roles) are bound first, the rest are `null`.
- An object is **exempt** (no fence; `toApproved` without `rowFilter`) for `rowScope.owner`, or when any of the person's keys is in `allRows`.
- `rowFilterParameters(objects)` lists the n names, so templates are checked at save with the fence, as today (`:554`).
- Exact denials (the model reads them; no values, no names of other departments):
  - no person or no scope: "`<object>` shows rows by department, and no person is behind this request." / "… by clinic role, …"
  - no key of theirs is mapped: "`<object>` shows rows by department, and none of this person's departments is given rows here. An admin can change it in the mapping set." (role: "…none of this person's clinic roles…")
- `analytics/profiling.ts`: an object with a `department` / `clinic_role` filter is profiled `schema_only` for every column and adds nothing to the value index [fix S34-4]. `rowFiltersOf` keeps only `workspace` / `person_email` as fences. Profiling stays an admin step (`data-sources.*`, S-2).
- `routes/agent-platform.ts:57` (proposal accept) keeps the two old sources. The new ones are set in the mapping form (§3.6).

**Wiring** (deps on existing factory lines; `index.ts` is at its ratchet)
- `index.ts:12667`: `denied: (p, kind, id) => peopleHost.itemDenied(p, { kind, id }), granted: (p, kind, id) => p.kind === "person" && p.email !== null && peopleHost.itemGranted(p.email, { kind, id })`.
- The platform factory line passes `rowScope: (p) => p.email ? peopleHost.rowScopeOf(p.email) : null`.
- `index.ts:3199 toolScopeForTurn(botId, threadId?)`: after parsing, `const narrowed = peopleHost.turnToolScope(parsed.scope, threadId === undefined ? null : handoffWalls.asker(threadId))`. `{ refused }` throws 409 `tool_scope`: "This conversation's tools can't be limited to your permissions: too many API tools are checked. An admin can remove some in Roles → APIs checked by role."
  - The three call sites (`:7893`, `:10172`, `:10663`) pass `threadId`.
  - With no proven asker the S-5 template applies, so registered MCP tools are denied (fail closed).
  - Build step: confirm that `handoffWalls.asker(threadId)` is set when `:7893` runs. If it is not, pass the generation the turn is about to claim. Never fall back to "unchanged".
- `people-host.ts` exposes `itemDenied`, `itemGranted`, `turnToolScope`, `rowScopeOf`, `apiTools` from `access`, as at `:486-487`.

#### 3.3 Routes (all in a new `routes/access-import.ts`, pushed beside `createAccessRoutes`; declared in `ROUTE_ACCESS` before `routes.ts:288`)

Off a clinic, every route answers 404 `no_people`. Refusals are `{ error, errorKey, errorParams?, code }`, as in §B-3.11. Writes need a person session, or local loopback with ownerAuthority.

| # | Method, path | Need (gate, then handler) | Body → answer | Errors |
|---|---|---|---|---|
| P4-1 | `POST /api/access/roles/import` | gate `access.create`; handler also `access.edit` | `{ mapping: RoleMapping, version?: string, dryRun?: true }` → `{ plan: ImportPlan, version, applied: boolean }` | 400 `bad_mapping` (zod; `errorParams.path`), 400 `area_phi` (an approved phi area has items), 403 `access_forbidden`, `access_above_own`, `access_admins_only`; 404 `unknown_item` (no name); 409 `access_stale` (fresh plan), `role_name_taken` (an app role's name), `limit_reached`; 413 `too_large` (>1,000,000 bytes) |
| P4-2 | `GET /api/access/api-tools` | `access.view` | → `{ tools: ApiToolRow[] }` (registered and candidates, `registered` tells which; S34-13) | 403 |
| P4-3 | `PUT /api/access/api-tools/:id` (`:id` URI-encoded, `[^/]{5,400}`) | `data-sources.edit` (adminsOnly, S-2) | `{ name }` → `ApiToolRow` | 400 `api_tool_invalid` (not `API_TOOL_ID`); 404 `api_tool_unknown` (an `mcp:` server not in Settings → MCP servers, or a `tool_` that is not a task tool); 409 `limit_reached` |
| P4-4 | `DELETE /api/access/api-tools/:id` | `data-sources.edit` | → 204 | 404 `api_tool_unknown` |

`ApiToolRow = { id; name; kind: "task" | "mcp-server" | "mcp-tool"; registered: boolean; present: boolean }`.
- `present` is false when the server or task tool is gone. The row stays, and still denies.
- Rows with `registered: false` are the configured custom MCP servers (`cfg.mcpServers`, by name) and the task tools that are not registered.

Import semantics (P4-1), one module function `planImport(mapping, editor, world) → ImportPlan`, pure:
- A role is matched by `lower(trim(name))` against the live clinic roles. No match: `create` (id `r_` + 16 base64url, description from the file). A match: `update`, which never renames, never changes the description and never removes a grant.
- A name equal to `Owner | Admin | Head | Staff` (case-insensitive) → that role's result is `refused` / `role_name_taken`.
- Grants: for each role area with `status: "approved"`, for each `item` of that area, `knowledge.use` (space) or `clinic-data.use` (set or api-tool) on the item. A grant already held is listed as `same`. `proposed` and `rejected` add nothing.
- If a `phi: true` area, **or an area whose id is in `clinic.access.heldAreas`** [fix S34-6], has `status: "approved"` on any role, or has any items, the whole request answers 400 `area_phi`. That is R5 held at the data layer, by the file's own flag; no code guesses what is clinical.
- Each write passes `writeRefusal` (G1–G10) as the editor, then `lastEditorRefusal` over the batch.
- **All or nothing.** If any result is `refused`, nothing is written (as bulk edit, §R item 26). Otherwise one store `batch` holds every `role.create` and `grants` write, under `version` (409 `access_stale` if it moved since the dry run).
- `ImportPlan = { roles: Array<{ name; roleId?; action: "create" | "update" | "same" | "refused"; add: string[]; code?: string }>; totals: { create; update; same; refused; grants } }`, where `add` holds `"clinic-data.use@mapping-set:ms_x"` keys as in §B-3.12.

#### 3.4 Audit rows, events

- Per role, the existing `role.create` and `role.update` rows (§B-3.12), plus one summary:
  `{ category: "people", action: "role.import", target: { kind: "role", id: "import" }, after: { created, updated, grants, mapping: <sha256 of the canonical JSON, 16 hex> } }`.
  It contains no names of people, data values or item names.
- `api-tool.register` / `api-tool.unregister`: `{ category: "people", target: { kind: "api-tool", id, name } }`.
- Clinic-role item grants are ordinary `role.update` `added` / `removed` keys.
- A row-filter denial is the existing `sql.query` `denied` row (`detail.reason` is the sentence above). It holds no values.
- Events: none new. Every write is a people.db commit, so `{kind:"people"}` and `{kind:"access"}` fire (K15). The editor re-reads.

#### 3.5 R4: the draft mapping (Kareem's review), and its file format

Where it lives: the clinic's data, **not the repo**: `~/clinicle-intelligence-pr49-notes/rbac/mapping-draft/`.
- `extract.py`: today's `scratchpad/p4tools/extract.py`. It reads the sheets in an isolated Python, with pypdf passed as a path and not installed.
- `draft.py`: the area rules → `role-mapping.draft.json`, `role-mapping.draft.csv` (role, area, status, evidence) and `role-mapping.draft.html`, a sortable table per role: areas, the screens and rights that imply each, and PHI and personal flags.

The sheets hold no personal data. Only role and screen names go in.

Rules (first match wins, on `"<group>> <menu>"`):

| Area id | en / ar | Screens (examples) | Flags |
|---|---|---|---|
| `medical-records` | Medical records / السجلات الطبية | Doctor Screens>* (Prescription, Diagnosis, Initial Assessment, Symptom Study, medical notes, consent, gallery), Patient File, Patient Symptom, Lab> lab Test Request and Reports, clinical templates | **phi: true** (off, R5) |
| `appointments` | Appointments / المواعيد | Appointment List, booking, archive, Schedule, Reports> Appointment Details, Appointment> *, OR Manager> * | |
| `recall` | Recall lists / قوائم المتابعة | Recall lists> * | personal |
| `patients` | Patient lists and balances / قوائم المرضى وأرصدتهم | Patient List, Search Patient list, Patient Ticket or Interaction, patient statement or receivables, Contact List | personal |
| `income` | Income and revenue / الإيرادات والدخل | **Reports> Income Details Report**, Revenue reports, Cashier income, Collections | |
| `doctor-pay` | Doctor revenue and commission / إيرادات وعمولات الأطباء | Doctor Commission, Incentives, Credit by Doctor | |
| `accounting` | Accounting / المحاسبة | vouchers, chart of accounts, ledgers, trial balance, P&L, cost centres, VAT, zakat | |
| `services-offers` | Services and offers / الخدمات والعروض | Doctor Services, Offers, Packages, Quotation, points | |
| `inventory` | Inventory / المخزون | Item, Stock Balance, Transfer, Warehouse, Consumption | |
| `purchasing` | Purchasing and suppliers / المشتريات والموردون | Purchase>*, Supplier>*, supplier reports | |
| `pharmacy` | Pharmacy sales / مبيعات الصيدلية | Invoice>*, Pharmacy Zatca Invoice | |
| `hr` | Staff and attendance / الموظفون والحضور | Employee, Leaves, Attendance, Duty Roster, Company Documents | personal |
| `assets` | Fixed assets / الأصول الثابتة | Assets>* | |
| `marketing` | Marketing and messages / التسويق والرسائل | CRM, Leads, Campaigns, WhatsApp | |
| — | (no data: system) | Settings, Role List, User List, API Settings, backups, Export>* | never proposed |

An area is proposed for a role when the role has Read, Print or Export on any of its screens (F9).
- First run of the rules: the counts of roles per area are patients 35, medical-records 30, appointments 30, services-offers 28, inventory 26, hr 22, accounting 21, purchasing 21, income 13, doctor-pay 12, recall 12, pharmacy 9, marketing 9, assets 6.
- Four screens were left unmatched; the critic's default rules (S34-10, marked for Kareem): Doctor services → `services-offers`, Credit invoice approval → `income`, Operating expense request → `accounting`, Activities log report → system.
- Two sheets, Employee and Exposer, hold no ticks: those roles get no areas.
- Reception holds Read on Doctor Screens and Patient File, which falls under medical-records. The draft shows that row as "waits for the PHI review" and it never imports.

File format, `shared/role-mapping.ts` (zod, shared with the app):
```ts
{ format: "clinicle.role-mapping", version: 1,
  areas: Array<{ id: /^[a-z][a-z0-9-]{0,39}$/, name: { en: string(1..80), ar: string(1..80) }, phi: boolean, personal: boolean,
                 items: Array<{ kind: "mapping-set" | "knowledge-space" | "api-tool"; id: string(1..128) }> (≤50, default []) }> (1..40),
  roles: Array<{ name: string(1..60), description: string(≤200, default ""),
                 areas: Array<{ id: string; status: "proposed" | "approved" | "rejected"; because: string[] (≤40, "s034 Read") }> }> (1..500),
  screens?: Array<{ id: /^s\d{3}$/, name: string(≤200), area: string | null }> (≤1000),   // shown, never imported
  unmatched?: Array<{ name: string(≤60), note: string(≤300) }> (≤50) }                    // shown, never imported
```
- `status` starts as `proposed` everywhere. Kareem's review is done in the app's import dialog (§3.6), or by editing the JSON.
- The dialog's "Download this mapping" writes the same format back, with the bindings and decisions he made, so it can be imported again.

#### 3.6 Frontend

- **Roles page → a clinic role** (`PermissionTable` via `RolesPage.tsx`): under Clinic data and Knowledge Bases, the item rows of kind `mapping-set` and `knowledge-space` become ordinary tickable boxes on **clinic** roles. The popover offers Give and Remove; there is no Access Map link there. App roles and people keep the Phase 0 popover (`CellPopover.tsx`, G9 link).
  - On a person's page, a role-granted item shows state `role`, with source `{kind:"role", roleId, name, scope:"all"}` next to any `{kind:"audience"}` (`editor.ts:104`).
  - API tools appear as api-tool item rows (from `apiToolItems()`), tickable on every subject. Phase 0 already allows that.
- **Roles page → "Import roles"** (admins; `RoleImportDialog.tsx`, new):
  1. Pick a `.json` file. It is read in the browser and parsed with `shared/role-mapping.ts`.
  2. Review table, roles × areas. The cells are Approve / Reject / Proposed. phi areas are greyed: "Waits for the PHI review". Personal areas carry a badge: "Personal data".
  3. "What each area opens": per area, a multi-select of the items the editor sees (`PersonAccess.items` lists, from `GET /api/access/me`'s `items`).
  4. "Check" runs a dry run (P4-1 `dryRun`) and shows the totals and each refusal's words.
  5. "Import" applies it.
  6. "Download this mapping".
- **Roles page → "APIs checked by role"** (`ApiToolsSection.tsx`, new): the registered list and the candidates, each with Add or Remove (P4-2 to P4-4). For an MCP server, "Whole server" or "One tool" with a tool name field. Only those with `data-sources.edit` see Add and Remove.
- **Bot Builder → mapping form** (`ResourceTabs.tsx` MappingForm): a "Rows each person may see" panel per object (`RowFilterEditor.tsx`, new).
  - Pick a column and a source: This installation / The person's email / Their departments / Their clinic roles.
  - For the last two, a table of department or role → values (comma list), plus "Sees every row" ticks.
  - The panel reads and writes `definition.objects[i].rowFilter` in the JSON textarea's parsed value, and the JSON stays the source of truth. A parse error disables the panel.
  - Departments come from `GET /api/sidebar-sections`, roles from `GET /api/access/roles` (both admin-held here).
- `DataCatalogTab.tsx:305,417` is unchanged.

Strings (en / ar), keys under `permissions.*` and `botBuilder.catalog.*`:
- `permissions.import.title` "Import roles" / «استيراد الأدوار»
- `permissions.import.check` "Check" / «تحقق»
- `permissions.import.apply` "Import" / «استيراد»
- `permissions.import.download` "Download this mapping" / «تنزيل هذا الربط»
- `permissions.import.phi` "Waits for the PHI review" / «بانتظار مراجعة البيانات الصحية»
- `permissions.import.personal` "Personal data" / «بيانات شخصية»
- `permissions.import.areaItems` "What this area opens" / «ما يفتحه هذا المجال»
- `permissions.import.totals` "{create} new roles, {update} updated, {grants} grants" / «{create} أدوار جديدة، {update} محدّثة، {grants} صلاحيات»
- `permissions.apiTools.title` "APIs checked by role" / «واجهات برمجية تُفحص حسب الدور»
- `permissions.apiTools.hint` "Only people whose roles include one of these can use it. Others work as before." / «لا يستخدمها إلا من تشملها أدواره. وغيرها يعمل كما كان.»
- `permissions.apiTools.server` "Whole server" / «الخادم كله»
- `permissions.apiTools.tool` "One tool" / «أداة واحدة»
- `permissions.apiTools.missing` "Not found any more: still blocked" / «لم تعد موجودة: ما زالت محجوبة»
- `botBuilder.catalog.rowDepartment` "Their departments" / «أقسامهم»
- `botBuilder.catalog.rowRole` "Their clinic roles" / «أدوارهم في العيادة»
- `botBuilder.catalog.rowAll` "Sees every row" / «يرى كل الصفوف»
- `serverError.access.areaPhi` "This mapping opens medical records, which wait for the PHI review." / «هذا الربط يفتح سجلات طبية، وهي بانتظار مراجعة البيانات الصحية.»
- `serverError.access.apiToolUnknown` "No such API tool here." / «لا توجد واجهة برمجية بهذا الاسم هنا.»
- `serverError.access.apiToolInvalid` "That isn't an API tool name." / «هذا ليس اسم واجهة برمجية.»
- `serverError.access.badMapping` "This file isn't a role mapping." / «هذا الملف ليس ربطًا للأدوار.»

#### 3.7 Prompts and tool descriptions

- **No new system-prompt line, and no tool description changes.**
- A registered MCP tool the person does not hold is simply not mounted (K12).
- A task tool is refused by the authorizer's existing "Removed for this person." path.
- Row-filter denials are the exact sentences in §3.2.
- `sql_schema` is not told that a view is filtered, as with today's `person_email` filter.

#### 3.8 Jobs

None.

#### 3.9 Settings

- `clinic.access.apiToolsMax`: default **100**, range 1..200. It is owner-only through the existing `clinic.*` rule (`configRefusal`) and read at each write, like K14.
- `clinic.access.checkNewApiTools`: default **true** [fix S34-2].
- `clinic.access.heldAreas`: default `["medical-records"]`, at most 40 area ids [fix S34-6].
- No other new setting:
  - the import is bounded by `rolesMax` and `grantsPerSubjectMax`;
  - the body cap is a transport constant (1,000,000 bytes, beside the other `readBody` caps);
  - `ROW_FILTER_VALUES_MAX = 50` is a definition constant (§3.2).

#### 3.10 Python child and the migration note

No Python change. Add to `NOTE-FOR-MIGRATION-TEAM.md`:
- `stored.py:301 _ROW_FILTER` gains the two sources, `values` and `allRows`.
- `sqlguard.py:1006-1011` gains the `IN` form.
- `authorization.py` gains `granted`. It also lacks Phase 0's `denied` today.
- The two new people.db tables are read by the Slice 8 `can()` port.
- Until then:
  - shadow `sql` and `grants` comparisons skip or differ for clinic people with role grants (shadow is demo-only, `python-app/shadow.ts:6`);
  - `platform-read` must stay off on an install with a department or role filter. It is off in the image: `.env.example:55` supports `feature-*` only.

#### 3.11 Docs

`docs/clinic-roles-guide.md` gains three sections:
- "Clinic roles from the management system" (import, re-import, PHI areas);
- "APIs checked by role";
- "Rows by department or role".

PLAN.md Phase 4 gets a state block.

### 4. Tests (written first; numbered)

Store and schema
1. A fresh people.db has both new tables and the `permissions_role_items` / `permissions_api_tools` meta rows. `permissions_schema` is still `'1'`. A Phase 0 file opens, and the new tables are created empty (no other DDL).
2. A `grants` allow of `clinic-data.use` on `mapping-set:ms_a` to a clinic role lands in `permission_role_items`, and `grantsOf("role", r)` returns it. The same allow to a person → `bad_change`; to `staff` → `bad_change`. A `deny` on a clinic role is refused, as today.
3. `clear` deletes the row. `role.delete` takes the role's item rows with it. The item rows count toward `grantsPerSubjectMax` (`limit_reached`).
4. `apiTool.set` / `apiTool.delete` bump the generation and fire `access`. Past `apiToolsMax` → `limit_reached`; deleting an unknown id → `api_tool_unknown`.

Guard and resolution
5. G9: an admin may give a clinic role a mapping set or knowledge space (not a finance or restricted one: S34-3, test 43). Giving it to a person or to Staff stays 409 `audience_item`. A non-admin editor (without `clinic-data.use@all`) → `access_above_own`.
6. `itemGranted`:
   - true for a member of a clinic role holding the item;
   - false after the person's own untick (`removed`);
   - false for the owner with no audience (no widening through the fixed set);
   - false for the platform account;
   - false for a disabled member.
7. `holdsApiTool`:
   - an `mcp:srv:t` is held through `mcp:srv`;
   - staff at `in` without an item → not held;
   - admin at `all` → held;
   - a person's untick of the id wins over a role's grant.

Authorizer (R2 for knowledge spaces and mapping sets)
8. A mapping set whose audience excludes a person becomes usable when their clinic role is granted it. A personal untick still wins ("Removed for this person."). The audience alone is unchanged for people without the role.
9. `knowledge-spaces.documentsFor` / `readable` and `semantic/service.ts` `readable` follow the same OR. A role-granted space returns passages; one that is not granted returns none.
10. `recordedSources` records `granted`. The existing grants-shadow tests pass unchanged.
11. **Day one:** with empty new tables and no filters, the auth-matrix, access-map, equivalence (`permissions/equivalence.test.ts`) and `route-decisions.json` goldens pass byte-for-byte.

API tools (R2, any transport)
12. Registry routes:
    - a non-admin → 403;
    - `PUT` of a malformed id → 400 `api_tool_invalid`;
    - `mcp:` of an unconfigured server → 404 `api_tool_unknown`;
    - `GET` marks a removed server `present: false`;
    - each write writes `api-tool.register` / `api-tool.unregister`.
13. A registered task tool:
    - a staff person without a grant gets "Removed for this person." from `evaluate`, and `request_action` is refused;
    - with a role grant → allowed;
    - a routine (system principal) → refused;
    - the same tool unregistered → allowed for staff, as today.
14. `narrowToolScope`:
    - a server not held → `mcp:srv:*` denied, and the server is dropped by `canUseMcpServer`;
    - a tool not held → `mcp:srv:t` denied, other tools kept;
    - an existing bot `allow` list is kept;
    - more than 256 selectors folds into server denies;
    - still over → `{refused}`.
15. `toolScopeForTurn` with a thread whose asker lacks a registered server: the driver's MCP config has no such server, for the pi builder and for the claude builder's `allowed` list. With nobody proven, it is denied. Off a clinic, the scope is unchanged.
16. A room session's reuse: room turns use the no-person scope (S34-1), so a registered server is never mounted in a room.
16b. [S34-11] In a shared conversation, A's turn mounts registered server `srv`; B's next turn, without it, runs in a session whose MCP config has no `srv` (pi and claude drivers).

Row filters (R3)
17. Schema:
    - `department` / `clinic_role` need `values`;
    - more than 50 distinct values → 400;
    - a numeric column with a non-numeric value → semantic error;
    - the old two sources parse unchanged.
18. Guard: the `IN (@rf_x_0, @rf_x_1)` form is put around every reference (joins, CTEs, subqueries), exactly as the `=` form's existing tests do. An object with `parameters` is not shown to the shadow, and is counted skipped.
19. `prepareQuery`:
    - a person in departments A and B with values {A:[1], B:[2,3]} binds `1,2,3,null…`;
    - a person in no mapped department → the exact denial sentence;
    - no person → the no-person sentence;
    - a key in `allRows` → no fence;
    - the owner → no fence;
    - the audit `detail` holds no values.
20. `copyApproved` (snapshot) and the analytics compiled path apply the same bindings (one helper).
21. Templates: saving a template over a filtered object is checked with the fence parameters, and running it binds them.
22. [fix S34-4] An object with a department or role filter is profiled structure-only: no values in its profile, no value-index entry. A `person_email` object profiles as today, and the tenant-column refusal (`profiling.ts:225`) is unchanged.

Import (R1, R4)
23. `planImport`:
    - a new name → `create`;
    - an existing name (case and spaces folded) → `update` with only the missing grants;
    - a second run → all `same`;
    - an app-role name → `refused role_name_taken`.
24. A `phi` area with items, or approved on a role → 400 `area_phi`, and nothing is written. The same for `medical-records` with `phi: false` (held by `clinic.access.heldAreas`, S34-6). `proposed` and `rejected` areas add nothing.
25. All or nothing:
    - one refused role → nothing written;
    - a stale `version` → 409 with a fresh plan;
    - a successful apply writes one batch, per-role `role.create` / `role.update` rows and one `role.import` summary (no names of people, no item names).
26. An unknown item id → 404 `unknown_item`, and the body does not name it. A non-admin → 403. Off a clinic → 404 `no_people`. More than 1,000,000 bytes → 413.
27. The mapping format: `shared/role-mapping.ts` round-trips the dialog's download. `screens` and `unmatched` are never imported.
28. The draft generator (notes-dir script, run once by hand): tick counts per role equal perms.json for all 47. Every screen maps to an area or to "system" (no `UNMATCHED`). Reception's medical-records row is `phi`.

Frontend (K15 harness)
29. A clinic role's mapping-set box is tickable. A person's box shows "from roles (name)" beside the audience source. Staff's box keeps the Access Map link.
30. Import dialog:
    - phi columns are disabled;
    - "Check" shows the totals and refusals;
    - "Import" calls P4-1 with `version`;
    - "Download" produces a file that parses.
31. APIs checked by role: Add and Remove visible only with `data-sources.edit`; a missing server shows the "still blocked" badge.
32. RowFilterEditor: writes the `rowFilter` into the definition JSON, is disabled on invalid JSON, and gives numeric-column feedback.

End to end (throwaway instance, made-up clinic of 7 people, never the real list)
33. Import a 3-role made-up mapping. Bind `income` to a made-up mapping set. A Finance member's bot answers from it; a Reception member's bot gets "not granted". Register a made-up MCP server; only the granted person's turn mounts it.
34. Rollback to `roles/phase0`: it starts on the file, role-granted sets close and the registered server opens. Forward again keeps both.

### 5. Size

About 900 lines of TypeScript (store and guard edits about 120, api-tools about 120, access-host about 80, authorization and spaces about 30, schema, guard and connectors about 200, import route and planner about 220, shared format about 60), plus about 600 lines of frontend and about 1,200 of tests.
- `index.ts` changes on existing lines only, except one new argument per `toolScopeForTurn` call. That fits the ratchet if `toolScopeForTurn` moves into `permissions/api-tools.ts` (net −5).
- The draft generator lives in the notes directory, not the repo.

### 6. Decisions the user may want to revisit

Merged into §R of this spec (items 8–20).

### 7. Tests added by the critic
35–39: S34-1. 40–42: S34-2. 43: S34-3. 44: the generated draft imported unchanged adds 0 grants (P4-0 item 12). 16b: S34-11. 22 and 24: replaced or extended above.


---

## P5. Phase 5 now: the staff-list check (dry run only; I1–I3 apply waits for Slice 8)

### P5-0. Corrections to design_p5 (the critic's; they win over the text below)
1. Apply tables, the apply route and the activate route are cut (S34-8); §3.8 stays as notes for Slice 8. Test 28 is replaced.
   The `ROUTE_ACCESS` row is `{ methods: ["POST"], path: /^\/api\/people\/import\/dry-run$/, need: "people.create" }`.
2. The CLI opens `people.db` read-only, never through `createPeopleStore` (S34-8).
3. Zip limits before parsing (S34-8): new test 4b: an xlsx whose central directory declares 21 MiB uncompressed, or 201
   entries, → `import_too_large`, and `read-excel-file` is never called (spy).
4. `PLATFORM_ALLOW` reads `PLATFORM_ROUTES` (S34-8). Test 24's platform case: 403 with
   `serverError.platform.noContent` and one `refused` support log row holding the path only.
5. `rowsMore` per list becomes one `truncated: true` on the plan (S34-13); test 23 checks it.
6. The real list's facts in §0 are counts, headers, role strings and department names; none is personal. They are kept
   here for the implementer and must not be copied into tests: the fixture is made up (§4), and its role names may be
   the sheets' role names.
7. The check reads `User name` only to collapse repeated rows and to find "same name, different rows"; names never leave
   the planner (test 22), are never logged (test 29), and the CLI prints none (test 31).


Status: design. Base: branch `roles/phase0` (worktree `~/pr49-roles-p0`), Phase 0 built per SPEC.md.
Scope built now: read an .xlsx of the User List's shape, plan the import, report counts and problems without names,
from the server's command line and from an admin dialog. The apply path is designed here, and its route answers
"waits for username sign-in" until Slice 8 (decision 14). Nothing goes to a bot, a model or a prompt.

Privacy rule for the whole part: the real list (179 people, names and mobiles) never enters the repo, tests, logs,
prompts or this file. The facts in §0 were read from the real file as counts, column headers, role strings and department
names only (none of those are personal), by a throwaway script in the session scratchpad. Tests use made-up people built in
code.

---

### 0. Facts checked before designing (real list, aggregates only; our code)

Real list (`User List.xlsx`, one sheet `Sheet1`):
- F1. Row 1 is a title (`User_List-2026-11-24` in A1, the rest empty). **The header is row 2**, not row 1. Data rows 3 to 181:
  179 rows, all `Status` = `Active`.
- F2. Columns A to G: `# Sl` (a number cell), `User name`, `User role`, `Department`, `Mobile number`, `Created date`,
  `Status`. `Created date` is malformed text (`11/22/2026 14:04 PM`, a 24-hour time with PM). 16 mobile cells are empty.
- F3. **The 2 "duplicate names" are 2 repeated rows**: each pair is identical in all 7 columns, the `# Sl` included
  (177 distinct serial numbers in 179 rows). So 177 people, not 179. Both repeats are in NURSE / CALL CENTER, so the
  NURSE department holds 49 people, not 50 (PLAN.md:138 says 50).
- F4. **No row holds the role `C.E.O`** (it exists only as a PDF). Rows holding `Super Admin` or `SysAdmin`: 4
  (`Super Admin` in department `General Manager`; `Super Admin`, `SysAdmin` and `SysAdminManager` in `IT`).
  So "owner = CEO" (decision 6) cannot be read from the role column; someone has to point at the CEO's row.
- F5. 49 distinct role strings. With the vocabulary "the 47 PDF role names + the 5 names without a PDF" every string has
  exactly one full split, case-sensitive and case-insensitive, and greedy longest-match gives the same split. One string
  repeats a role (`CoordinatorCoordinator`). `Store Manager` (no PDF) is a prefix of two PDF names
  (`Store Manager Inventory`, `Store Manager Pharmacy`); glued strings have no separator and names contain spaces.
- F6. 22 department names, mostly upper case (`NURSE`, `CALL CENTER`, `RECEPTION`, `FINANCE`, ...), one mixed (`Pharmacy`),
  one misspelt (`SUB-STORE INCHAREGE`), longest 32 characters.
- F7. `read-excel-file/node` 9.3.14 (a direct dependency, used at `be/ai/server/data-room/extract.ts:54`) reads it as
  `[{ sheet, data }]`, 181 rows, `# Sl` as a number, empty cells as `null`.

Our code:
- C1. Accounts are keyed by email: `people.email TEXT NOT NULL UNIQUE ... CHECK (... instr(email,'@') > 1)`
  (`be/ai/server/people-store.ts:139`), and team-roles.json keys members by email (`team-roles.ts:20`). The list has no
  emails, so no row can be created today: apply truly waits for Slice 8 (PLAN.md:135).
- C2. Departments are the named sidebar sections in `<data dir>/section-contexts.json` (`cli-people.ts:174`
  `departmentsIn`; server side `store.sections`, passed to `createPeopleRoutes` at `index.ts:12610`). Name max 60
  (`team-roles.ts:18`), at most 500 people each (`shared/team-roles.ts:16`).
- C3. Clinic roles: `permission_roles` (`permissions/schema.ts:7-17`), name 1..60 after trim, unique on `lower(trim(name))`
  among live roles; `store.roles()` returns live rows only (`permissions/store.ts:246`). The app roles (admin/head/staff)
  are not rows there (`editor.ts:15 isAppRole`).
- C4. Only the owner (or someone acting as the owner) creates an admin: `createRefusal` (`people-rules.ts:51-62`).
  The owner hands over only to an active admin: `transferRefusal` (`people-rules.ts:97-101`).
- C5. Seeds: Admin holds `people.create` at `all` (`permissions/seed.ts:46`); a head holds it at `headed` (`seed.ts:32`).
  A non-client `ROUTE_ACCESS` row needs its key at scope `all` (`permissions/routes.ts:15-16`). A route no row declares
  throws in a test server (S-8, `routes.ts:4`).
- C6. A platform session reaches only `PLATFORM_ROUTES` (P3; today `PLATFORM_ALLOW`, `routes/platform.ts:23-33`); the new route is not added there.
- C7. `readBody` parses JSON with a byte limit (`harness/http.ts:38`). There is no multipart helper.
- C8. A one-sheet inline-string .xlsx builder exists in a test (`data-room/sync.test.ts:327 xlsxOf`) on top of
  `be/ai/server/testing/zip-fixture.ts buildZip`.
- C9. `index.ts` is 16,155 lines against a ratchet of 16,226 (`devops/scripts/agent-app/testing/file-size-ratchet.test.ts:19`);
  path guards in index.ts are counted (`index-route-ratchet.test.ts`). The new route is wired by adding to the existing
  `ROUTES.push(...)` call on `index.ts:12610`: no new path test in index.ts, at most 1 new line.

---

### 1. Reference rules worth keeping (with exact constants)

| # | Rule | Source |
|---|---|---|
| K1 | Split glued role strings against the known role list | PLAN.md:119 |
| K2 | Map departments | PLAN.md:119 |
| K3 | Accounts are created waiting for first sign-in (A2) | PLAN.md:119 |
| K4 | Flag the 2 duplicate names and the 5 role names without a sheet: `Super Admin`, `SysAdmin`, `Store Manager`, `Warehouse Manager`, `ID Verification` | PLAN.md:119; decisions:5 |
| K5 | The dry run reports counts and problems, **never names** | PLAN.md:119 |
| K6 | Top roles: CEO = owner; IT (`Super Admin`, `SysAdmin`) = admins | PLAN.md:120; decision 6 (decisions:12) |
| K7 | Import everyone; only the pilot departments' accounts are active; the rest are switched on by department later | PLAN.md:121; decision 7 (decisions:13) |
| K8 | Several roles per person = union of all roles | decision 8 (decisions:14) |
| K9 | Real import and pilot wait for Slice 8; the dry run on a made-up list goes ahead now | PLAN.md:135-137 |
| K10 | Pilot: Reception, Finance; Nurse after the PHI review | decision 15 (decisions:24); PLAN.md:138 |
| K11 | Tried on a throwaway copy with a made-up list first | PLAN.md:127 |
| K12 | Configure from the app (decision 17) | decisions:27 |

Constants kept from our code: `PEOPLE_MAX = 5_000` (`people-store.ts:21`), name ≤ `NAME_MAX = 120` (`people-store.ts:27`),
department name ≤ 60 (`team-roles.ts:18`), ≤ `MAX_TEAM_MEMBERS = 500` per department (`shared/team-roles.ts:16`),
role name 1..60 (`permissions/schema.ts:9`), `rolesMax = 500` (`permissions/store.ts:14`).

### 2. The reference's flaws, and what we do instead

| # | Flaw | Instead |
|---|---|---|
| X1 | "Flag the 2 duplicate names" treats them as two people with one name. They are repeated rows (F3). | Rows identical in every column we read are **collapsed** into one person and counted as "repeated rows". Rows with the same name that differ in anything else are a **blocking** problem ("same name, different rows": they would need distinct usernames). |
| X2 | "Import all 179" (decisions:13, PLAN.md:121). | The plan counts people after collapsing: 177 on the real list. Department counts are after collapsing too. |
| X3 | "The CEO is owner" assumes the role column names the CEO. It does not (F4). | The operator points at the CEO's sheet row (`ownerRow`). Our rules never let an import make an owner (C4): the row is created as an **admin**, and the current owner hands over in People (`transferRefusal` already requires an active admin). The plan says so in words. |
| X4 | "Admins = Super Admin, SysAdmin" hard-codes clinic data. | `adminRoles`: role names the operator enters (no code default); every row holding one becomes an app admin, the owner row excepted. On the real list, with `ownerRow` = the General Manager row and `adminRoles` = `Super Admin`, `SysAdmin`, that gives 3 admins, all in IT. |
| X5 | Longest-match alone can split wrongly (`AB`,`ABC`,`CD` on `ABCD`: greedy takes `ABC` and fails) and cannot see ambiguity. A partial split with unknown gaps is worse: with `Store Manager` unknown, a gap scan finds `Manager` inside `Store ManagerSecretary` and gives a wrong role. | **Full-cover split**: a role string gets roles only if the whole string is covered by known names; 0 covers = "could not split", 2+ different covers = "ambiguous". Either way the person gets **no** management roles from it (safe: no data), and the string is reported with its count and rows. Greedy longest-match agrees with this on all 49 real strings (F5). |
| X6 | "The 5 names without a sheet" are a fixed list. | The vocabulary is data: the clinic's live roles (C3) plus `adminRoles`. A name without a role is reported as part of a string that could not split; the admin creates the role in Roles (empty is fine) or leaves it out, and checks again. |
| X7 | The reference reads the header from row 1. | The header row is found in the first 10 rows by its names (F1). Columns are found by header name, not position. |
| X8 | The list carries mobiles and dates the app does not need. | `Mobile number` and `Created date` are **never read** (cells of those columns are not even converted). Only `# Sl`, `User name`, `User role`, `Department`, `Status`. |
| X9 | "Switch on by department later" with nothing recording why an account is off. | At apply, a pilot hold is recorded per account (§3.8), so switching a department on enables only accounts held by the pilot, never ones an admin disabled. Built with apply. |
| X10 | Pilot = 3 named departments. | No department names in code. The operator ticks the pilot departments in the dialog (`pilotDepartments`). Top-role rows (owner row, admins) are active whatever the pilot, so IT can run the rollout. |

### 3. Design

#### 3.1 Files

New, under `be/ai/server/people-import/` (each well under 1,500 lines):
- `sheet.ts`: read the workbook into rows.
- `split.ts`: the full-cover role split.
- `plan.ts`: the pure planner (rows + world + options → plan).
- `cli.ts`: `openmausbot people import`.
- `be/ai/server/routes/people-import.ts`: the two routes.
- `be/ai/shared/people-import.ts`: wire types.
- `be/ai/server/testing/xlsx-fixture.ts`: `xlsxOf(rows: (string | number | null)[][], sheet = "Sheet1"): Uint8Array`,
  the builder of `data-room/sync.test.ts:327` generalised to number and empty cells (sync.test.ts left as is).
- `fe/desktop/src/components/clinic/StaffListCheckDialog.tsx`, plus 3 functions in `clinic-api.ts`.

Changed (small): `cli-people.ts` (export `departmentsIn`; `runPeopleCommand` hands `people import ...` to
`people-import/cli.ts` before `parse`; one line added to `USAGE`), `permissions/routes.ts` (one row), `index.ts`
(one entry in the existing `ROUTES.push` at 12610), `user-errors.ts` (keys; `serverError.import.needsUsernames` stays for the CLI and the dialog), `locales/en.json` + `ar.json` (+ the other
packs as `pnpm i18n:check` requires), `AccountsSection.tsx` (one button and the dialog), `docs/clinic-roles-guide.md`
(one section). No Python change. No table now.

#### 3.2 `sheet.ts`

```ts
export const IMPORT_FILE_MAX_BYTES = 2 * 1024 * 1024;   // the real file is ~20 KB
export const HEADER_SCAN_ROWS = 10;
export const ROLE_TEXT_MAX = 400;
export interface SheetRow { row: number /* 1-based, as Excel shows */; serial: string | null; name: string; roleText: string; department: string; status: string | null }
export type SheetErrorCode = "import_too_large" | "import_unreadable" | "import_no_header" | "import_too_many_rows";
export class SheetError extends Error { code: SheetErrorCode }   // message never contains cell text
export async function readStaffSheet(bytes: Uint8Array): Promise<{ sheet: string; headerRow: number; rows: SheetRow[]; blankRows: number }>;
```
Rules:
- `bytes.length > IMPORT_FILE_MAX_BYTES` → `import_too_large`. Then the zip central directory is read from the bytes in memory: more than `IMPORT_ZIP_ENTRIES_MAX = 200` entries or `IMPORT_UNZIPPED_MAX_BYTES = 20 MiB` uncompressed → `import_too_large` [fix S34-8]. Any throw from `read-excel-file/node` → `import_unreadable`
  (the library's message is dropped, never logged: it may quote a cell).
- Headers are normalised (`NFKC`, trim, inner whitespace to one space, case-fold) and matched exactly:
  required `user name`, `user role`, `department`; optional `# sl`, `status`. The first sheet with all three required in its
  first `HEADER_SCAN_ROWS` rows is used; none → `import_no_header`.
- A data row whose name, role and department cells are all empty is a blank row (counted, skipped).
- More than `PEOPLE_MAX` data rows → `import_too_many_rows`.
- Cell → string: `String(number)` for numbers (serial), trim, NFKC; `null` → `""`. Dates are never converted (their
  columns are not read).
- `roleText` longer than `ROLE_TEXT_MAX` is kept as is and reported unsplit by the planner (no throw).

#### 3.3 `split.ts`

```ts
export type Split = { kind: "ok"; names: string[] /* canonical vocabulary spelling, deduplicated, in order */; repeated: boolean }
  | { kind: "unsplit" } | { kind: "ambiguous" };
export function splitRoles(text: string, vocabulary: readonly string[]): Split;
```
- Matching is on case-folded, NFKC text; each vocabulary entry is trimmed. Vocabulary entries that fold equal are one
  entry (the clinic's unique index already guarantees it for roles).
- Dynamic programme over positions: `ways[i]` = number of distinct covers of `text[i..]` (capped at 2), `pick[i]` = the
  one cover when `ways[i] = 1`. O(length × vocabulary) ≤ 400 × 520.
- Empty text → `{ kind: "ok", names: [], repeated: false }` (a person with no management role).
- `repeated`: the same role appears twice in the cover (`CoordinatorCoordinator`).

#### 3.4 `plan.ts` (pure, no I/O)

```ts
export interface ImportWorld { departments: string[]; roles: { id: string; name: string }[]; ownerSet: boolean; accounts: number }
export interface ImportOptions { pilotDepartments: string[]; adminRoles: string[]; ownerRow: number | null }
export function planImport(sheet: Awaited<ReturnType<typeof readStaffSheet>>, world: ImportWorld, options: ImportOptions): ImportPlan;
```
Steps:
1. Status: a row whose `status` is present and not `active` (folded) is skipped (`inactiveInSource`).
2. Collapse repeats: key = folded (name, roleText, department, serial). Same key → one person; extra rows counted in
   `repeatedRows` (with their row numbers).
3. Same name, different key → one problem group per name (row numbers only), **blocking**.
4. Empty name → `missingName` rows, blocking. Name > 120 → `nameTooLong` rows, blocking.
5. Departments: sheet name folded and whitespace-collapsed, compared to existing departments the same way.
   `existing` (with the existing spelling), `create` (valid 1..60), `invalid` (> 60, blocking). An empty department cell →
   the person has no department (`noDepartment` count, not blocking). More than 500 people in one department → blocking
   `departmentFull`.
6. Roles: vocabulary = live clinic role names ∪ `adminRoles`. Each person's `roleText` → `splitRoles`. Known names are
   counted per role (people holding it, union per person, K8). Unsplit and ambiguous strings are grouped by exact text
   with people count and rows. Not blocking.
7. Top roles (I2): `ownerRow` must be a data row of a person kept after steps 1-4, else `owner_row_invalid` (blocking).
   Admins = people (owner row excepted) whose split holds an `adminRoles` name.
8. Pilot (I3): each `pilotDepartments` entry must equal (folded) a sheet department, else `import_unknown_department`
   (400, the request is refused, see 3.6). A person is **active at first** if they are the owner row, an admin, or in a
   pilot department; otherwise **held**.
9. Accounts: every kept person would be created **waiting for first sign-in** (no password); `wouldCreate`, `active`,
   `held`. `world.accounts` (today's clinic people, platform excluded) is reported with the note that nobody is matched
   to them until usernames exist.

Wire type (`be/ai/shared/people-import.ts`); every field is a count, a row number, a department name or a role name:
```ts
export interface ImportPlan {
  sheet: { name: string; headerRow: number; dataRows: number; blankRows: number };
  people: { kept: number; repeatedRows: number[]; inactiveInSource: number;
            sameName: { rows: number[] }[]; missingName: number[]; nameTooLong: number[]; noDepartment: number };
  departments: { sheetName: string; people: number; match: "existing" | "create" | "invalid"; existingName?: string; pilot: boolean; full?: true }[];
  roles: { known: { name: string; roleId: string | null /* null = an admin role name only */; people: number }[];
           unsplit: { text: string; people: number; rows: number[] }[]; ambiguous: { text: string; people: number; rows: number[] }[];
           repeatedInCell: number; noRole: number };
  top: { owner: { row: number; department: string; roles: string[]; ownerAlreadySet: boolean } | null; admins: { rows: number[] } };
  accounts: { existing: number; wouldCreate: number; active: number; held: number };
  blocking: number;   // sum of blocking problems
  apply: { available: false; code: "import_needs_usernames" };
}
```
Row lists are capped at 50 entries each, with one `truncated: true` on the plan when any list was cut (S34-13), so a
damaged sheet cannot make a huge reply.

#### 3.5 Who may do what

| Action | Who | Check |
|---|---|---|
| Dry run (route) | anyone holding `people.create` at scope `all` (seed: Admin; owner by authority) | gate row (C5) + handler: a clinic person session or the machine's owner on loopback (same `editorOf` shape as `routes/access.ts:87-94`); a service caller → 403 |
| Dry run (CLI) | a shell on the server (the data folder's owner) | read-only open of people.db and section-contexts.json; works with the server running |
| Apply (route, later) | owner authority only (it creates admins, C4) | `host.ownerAuthority(auth)` |
| Platform admin | not reachable (C6) | not in `PLATFORM_ROUTES`; the attempt is a `refused` support log row |
| Heads | no (`people.create` at `headed` does not reach a scope-`all` row) | gate |

No new permission key: the import is creating people (decision 17's one system; catalog keys are permanent).

#### 3.6 Routes (`routes/people-import.ts`, `createPeopleImportRoutes(deps)`)

```ts
export interface PeopleImportRouteDeps {
  active(): boolean;
  people: Pick<PeopleStore, "get" | "list" | "owner" | "permissions">;
  departments(): string[];        // index.ts: () => store.sections
  host: Pick<PeopleHost, "personIdOf" | "ownerAuthority">;
}
```
ROUTE_ACCESS row (in `permissions/routes.ts`, beside the people rows, not `client`):
`{ methods: ["POST"], path: /^\/api\/people\/import\/dry-run$/, need: "people.create" }`, placed before the `/api/people/:id` rows [fix S34-8].

**POST `/api/people/import/dry-run`**, body (`readBody(req, 3_000_000)`; zod `.strict()`):
`{ file: string /* base64, ≤ 2 MiB decoded */, pilotDepartments?: string[] (≤ 100, each 1..60), adminRoles?: string[] (≤ 20, each 1..60), ownerRow?: number (int 1..100000) }`
→ 200 `{ plan: ImportPlan }`. Nothing is stored, nothing is written to admin activity, no live frame (it changes nothing;
the same as the bulk-edit `dryRun` in `routes/access.ts`).

Errors (all `{ error, errorKey, code }`, `failed` as in `routes/access.ts:83`):
| Status | code | When |
|---|---|---|
| 404 | `no_people` | not a clinic with accounts (`deps.active()` false); same text as `routes/access.ts:25` |
| 403 | `import_forbidden` | not a clinic person session nor the loopback owner |
| 413 | `import_too_large` | body over limit, or decoded file over 2 MiB |
| 400 | `import_bad_request` | body fails the schema, or `file` is not base64 |
| 400 | `import_unreadable` | not a readable .xlsx |
| 400 | `import_no_header` | no `User name` / `User role` / `Department` header in the first 10 rows |
| 400 | `import_too_many_rows` | more than 5,000 data rows |
| 400 | `import_unknown_department` | a `pilotDepartments` entry is not a department in the sheet; `errorParams.department` = that name |

`owner_row_invalid` is a blocking problem inside the plan, not an error (the operator sees the rest of the report).

**POST `/api/people/import`** (apply): **cut** [fix S34-8]. Not served in this phase; the plan says `apply: { available: false, code: "import_needs_usernames" }`.

Error words (`user-errors.ts`, exact):
- `serverError.import.forbidden`: "Only someone who adds people can check a staff list."
- `serverError.import.tooLarge`: "The file is larger than 2 MB. A staff list is much smaller; check that it is the right file."
- `serverError.import.badRequest`: "Send the file as an .xlsx, with the pilot departments, admin role names and owner row as JSON."
- `serverError.import.unreadable`: "This file could not be read as an Excel workbook (.xlsx)."
- `serverError.import.noHeader`: "No header row with User name, User role and Department was found in the first 10 rows."
- `serverError.import.tooManyRows`: "The list has more than 5,000 people."
- `serverError.import.unknownDepartment`: "There is no department called {department} in this list."
- `serverError.import.needsUsernames`: "Importing waits for username sign-in. You can check a list now; the import itself opens when people can sign in with a username."

#### 3.7 CLI (`people-import/cli.ts`)

```
openmausbot people import FILE --dry-run [--pilot DEPARTMENT]… [--admin-role ROLE]… [--owner-row N] [--json] [--data-dir DIR]
```
- Without `--dry-run`: prints `serverError.import.needsUsernames`' text and exits 2.
- Reads people.db through a **read-only** SQLite handle (`readonly: true, fileMustExist: true`; plain SELECTs of live
  `permission_roles`, the owner, the clinic account count), never `createPeopleStore` [fix S34-8], and
  `departmentsIn(dataDir)`; writes nothing (no admin-activity row: nothing changed).
- Exit 0 when the check ran (problems or not), 1 for a file it could not read (same codes as 3.6, printed as words),
  2 for usage.
- `--json` prints the `ImportPlan`. Otherwise text, for example (made-up numbers):
```
Sheet "Sheet1", header on row 2: 12 data rows, 0 blank.
People: 11 (1 repeated row collapsed: row 9). Same name, different rows: none. Missing names: none.
Departments: 3 match (RECEPTION, FINANCE, NURSE), 1 to create (CALL CENTER), 0 invalid. No department: 0.
Roles: 6 known. Could not split: "Store ManagerSecretary" (1 person, row 7). Ambiguous: none. A role twice in one cell: 1.
Owner: row 3 (General Manager; Super Admin). An owner is already set: this row is created as an admin, and the owner hands over in People.
Admins: 2 (rows 4, 5).
Accounts: 11 would be created waiting for first sign-in: 6 active (pilot: RECEPTION, FINANCE; and the top roles), 5 held.
The clinic has 2 accounts now; nobody in the list is matched to them until usernames exist.
Blocking problems: 0. Importing waits for username sign-in.
```
The CLI never prints the file path, a name, a mobile or a date.

#### 3.8 Apply path: notes for Slice 8 only [fix S34-8: nothing here is built in Node now; no tables are created]

Request: `POST /api/people/import` `{ file, pilotDepartments, adminRoles, ownerRow, expect: string }`; `expect` = the
`digest` the dry run will return then (sha256 of the normalised kept rows, the options and `permissions_generation`);
mismatch → 409 `import_stale`; `blocking > 0` → 409 `import_blocked`.
Order (departments and team-roles are files outside people.db, so each step is idempotent and re-runnable):
1. `ensureSections` for `create` departments (spelling as in the sheet).
2. One people.db transaction: per kept person a row with the Slice 8 username, the sheet name, no password, role
   `admin` (owner row and admins) or `staff`, status `active` or `disabled` (held); clinic role memberships via
   `permissions.write({kind:"batch"})` (the guard rails run with the owner as editor); a `people_imports` row and one
   `people_import_people` row per person.
3. team-roles membership commit per department.
4. One admin-activity row: `category: "people"`, `action: "people.import"`, `target: { kind: "import", id }`,
   `after: { created, active, held, departmentsCreated, admins }`. **No per-person rows and no names** (person ids only
   inside people.db).
A re-run matches people by username and creates only the missing ones.

Tables (additive, people.db):
```sql
CREATE TABLE IF NOT EXISTS people_imports (
  id TEXT PRIMARY KEY CHECK (id GLOB 'im_*' AND length(id) = 19), at INTEGER NOT NULL, by TEXT NOT NULL,
  rows INTEGER NOT NULL CHECK (rows >= 0), created INTEGER NOT NULL CHECK (created >= 0), held INTEGER NOT NULL CHECK (held >= 0)
);
CREATE TABLE IF NOT EXISTS people_import_people (
  person_id TEXT PRIMARY KEY, import_id TEXT NOT NULL, source_row INTEGER NOT NULL,
  department TEXT NOT NULL DEFAULT '' CHECK (length(department) <= 60), held INTEGER NOT NULL CHECK (held IN (0, 1))
);
CREATE INDEX IF NOT EXISTS people_import_people_held ON people_import_people(department) WHERE held = 1;
```
Pilot switch (I3), with apply: `POST /api/people/import/activate { department }`, need `people.edit` (admins-only, S-2),
enables the `held = 1` accounts of that department and sets `held = 0`; an admin's own enable or disable of a person
(`PATCH /api/people/:id`) also sets `held = 0`, so a later switch-on never re-enables someone an admin turned off.
One admin-activity row `people.import-activate` with `{ department, enabled }`. A live `people` frame comes from the
people store's existing `onChange`.

#### 3.9 Frontend

`AccountsSection.tsx`: a secondary button **"Check a staff list"** next to "New person", shown when
`can(viewer, "people.create", "all")`; it opens `StaffListCheckDialog` in `ClinicModal`.

`StaffListCheckDialog.tsx`:
1. File picker (`accept=".xlsx"`). The file is read with `FileReader` to base64 in the browser and sent to the dry run; it
   is never stored (no localStorage, no IndexedDB), and closing the dialog drops it.
2. Options: department checkboxes "Active in the pilot" (from the last plan's `departments`), a chip input
   "Role names that make someone an admin", a number field "Owner's row in the sheet". **Check again** re-sends.
3. Report: the plan as sections (People, Departments, Roles, Owner and admins, Accounts), counts first, row numbers as
   "rows 7, 12" text; problems marked blocking in danger colour. Department and role names render in `<bdi dir="auto">`.
4. **Import** button, always disabled now, with the `needsUsernames` sentence under it.

Client (`clinic-api.ts`): `checkStaffList(body) → { plan }` (`POST /api/people/import/dry-run`).

Words (en, exact; ar translated in the same commit):
- `clinicPeople.import.open`: "Check a staff list"
- `clinicPeople.import.title`: "Check a staff list"
- `clinicPeople.import.intro`: "Choose the clinic's staff list (.xlsx). The check shows counts and problems only: no names, no phone numbers. Nothing is saved."
- `clinicPeople.import.pilot`: "Active in the pilot"
- `clinicPeople.import.pilotHint`: "People in other departments are imported switched off, and switched on by department later. The owner and admins are always on."
- `clinicPeople.import.adminRoles`: "Role names that make someone an admin"
- `clinicPeople.import.ownerRow`: "Owner's row in the sheet"
- `clinicPeople.import.ownerHint`: "The import makes this person an admin. The current owner then hands over ownership here in People."
- `clinicPeople.import.check`: "Check again"
- `clinicPeople.import.apply`: "Import"
- `clinicPeople.import.waits`: "Importing waits for username sign-in. You can check a list now."
- `clinicPeople.import.blocking`: "{count} problems to fix in the sheet before importing"
- `clinicPeople.import.unsplit`: "Could not split into known roles; these people get no data roles from it until the role exists in Roles."

#### 3.10 Settings, events, jobs, prompts

- Settings: none stored. Pilot departments, admin role names and the owner row are inputs of each check (and of the apply
  later, where the pilot is kept as holds, 3.8).
- Events / live frames: none for the dry run.
- Jobs: none.
- Prompts and tool descriptions: **none**. There is no bot tool and no `/api/internal/*` route for the import; the file and
  the plan never reach a model, a trace, a turn record or a log. The routes and the CLI never `console.*` cell text;
  parser errors are mapped to codes and their messages dropped.

#### 3.11 Docs

`docs/clinic-roles-guide.md`, new section "Checking a staff list before importing": the columns read and the two never read,
the full-cover split, repeated rows, the owner row and admin role names, the pilot, that nothing is saved, and that the
import waits for username sign-in.

---

### 4. Tests (made-up people only, built with `testing/xlsx-fixture.ts xlsxOf`; role names may be the PDFs' role names, which are not personal)

Fixture `staffListFixture()` (in the test helper, not a binary file): a title row, the 7-column header on row 2, and 12
made-up rows (`Test Person 01` ... plus 2 Arabic made-up names), including: one repeated identical row; two rows with the
same name but different departments (only in the "same name" test variant); `Store ManagerSecretary` with no
`Store Manager` role; `Reception SupervisorReception`; `CoordinatorCoordinator`; a `Super Admin` row in `General Manager`;
`SysAdminManager` in `IT`; mixed-case departments `RECEPTION`, `reception `; a blank row; mobile cells holding
`0500000000`-style made-up numbers and a date cell.

sheet.ts
1. The header is found on row 2 under a title row; columns are found by name when reordered.
2. No header in the first 10 rows → `import_no_header`; header on row 11 → `import_no_header`.
3. A damaged zip and a .docx → `import_unreadable`, and the thrown message contains no cell text.
4. 2 MiB + 1 byte → `import_too_large`; 5,001 data rows → `import_too_many_rows`.
4b. [S34-8] A central directory declaring more than 20 MiB uncompressed, or more than 200 entries → `import_too_large`, and `read-excel-file` is never called.
5. The result never contains the mobile or date values (deep search of the returned object for the fixture's numbers and date).
6. Blank rows are counted and skipped; `# Sl` numbers come back as strings.

split.ts
7. Glued names split in order (`Reception SupervisorReception` → [`Reception Supervisor`, `Reception`]).
8. Full cover beats greedy: vocabulary `AB`,`ABC`,`CD`, text `ABCD` → [`AB`,`CD`].
9. An unknown part → `unsplit` (`Store ManagerSecretary` with `Manager`, `Secretary` known and `Store Manager` not), never a partial split.
10. Two covers → `ambiguous` (`A`,`B`,`AB` on `AB`).
11. Case-insensitive match returns the vocabulary's spelling; a repeated role is deduplicated with `repeated: true`.
12. Empty text → ok with no names; 400-character text runs in under 50 ms with 520 names.

plan.ts
13. Identical rows collapse: `kept` = rows − 1, `repeatedRows` = [that row].
14. Same name, different rows → one `sameName` group with both rows; `blocking` ≥ 1.
15. Missing name and a 121-character name → blocking rows.
16. Departments: case/space-insensitive match keeps the existing spelling; a new one is `create`; 61 characters is `invalid` and blocking; 501 people in one is `full`.
17. Union of roles per person (two strings for the same person are not possible; a person with 3 roles counts once per role).
18. `ownerRow` on a collapsed duplicate's second row, a blank row, the header or past the end → `owner_row_invalid`; on a valid row → `top.owner` with its department and roles, `ownerAlreadySet` from the world.
19. Admins = rows holding an `adminRoles` name, the owner row excepted; `SysAdminManager` counts as admin when `SysAdmin` is an admin role and `Manager` a clinic role.
20. Pilot: active = pilot departments ∪ owner ∪ admins; held = the rest; a person with no department is held unless a top role.
21. `pilotDepartments` naming no sheet department → throws `import_unknown_department` with the name.
22. The plan JSON contains none of the fixture's names (each name and each name's folded form searched in `JSON.stringify(plan)`).
23. Row lists cap at 50 and the plan says `truncated: true`.

routes/people-import.ts (with the test server, so S-8 proves the ROUTE_ACCESS row)
24. Admin session → 200 plan; staff → 403 from the gate; a head (people.create at `headed`) → 403; a platform session → 403 `serverError.platform.noContent` and one `refused` support log row (path only); a service caller → 403 `import_forbidden`; the machine's owner on loopback → 200.
25. Off a clinic → 404 `no_people`.
26. Bad base64, extra field, 21 admin roles → 400 `import_bad_request`; over 3,000,000 bytes → 413.
27. The dry run writes no admin-activity row, changes no people.db row (`permissions_generation` and `people` count unchanged) and emits no live frame.
28. (cut with the apply route, S34-8.) Instead: `POST /api/people/import` is not declared and falls to `system.unlisted` (S-8 tripwire in tests proves no handler serves it).
29. Nothing printed: `console.log/warn/error` spied during a dry run with an unreadable file and with the fixture; no fixture name or mobile appears.

CLI
30. `people import FILE` without `--dry-run` → exit 2 with the waits sentence.
31. `--dry-run` on the fixture prints the counts, exits 0, and its output contains no fixture name, mobile, date or the file path; `--json` parses as `ImportPlan`.
32. Works while people.db is open by another store (server running), and leaves the data folder byte-identical (people.db checksum, section-contexts.json, admin-activity/ absent).
33. Unknown `--pilot` → exit 1 with the department sentence.

Frontend (dom tests)
34. "Check a staff list" shows for an admin and not for staff or a head.
35. Choosing a file sends base64 and renders the counts; pilot ticks and admin role chips re-send on "Check again".
36. The Import button is disabled and shows the waits sentence; blocking problems show their count.
37. Nothing is written to localStorage/sessionStorage during the flow.

Hands-on (K11): on a throwaway data folder with the made-up fixture, CLI and dialog give the same plan. The real list is
then checked by the user on the clinic machine, not by tests.

---

## R. Decisions the user may revisit (defaults taken under decision 21; each is built as written unless changed)

Phase 3 (platform admin)
1. **Support's reset of the owner's or an admin's password stays until Slice 8 (P2).** It gives support a temporary
   password, so it is the one way left for support to act as a user. It is logged with its reason in the owner's
   support log and on the existing notice card. Alternative now: remove it, leaving only the owner's own reset.
2. **Support's reach is narrower than decision 12's "everything about how the system behaves."** Support gets: read-only
   bots, engines, people, roles, a person's effective access and the Access Map; one bot's engine and model; server
   updates; content-free traces. It cannot change bot instructions, tools, MCP servers, skills, connections, general
   settings or engines beyond one bot's model, because each of these can carry content out or needs the full app.
3. **People and access are read-only for support.** Making an account whose password support knows would be acting as a
   user.
4. **Support's traces include private conversations**, with no title, text, person, details or error text: times, bots,
   tool names, status and error classes. Bot ids and names stay, so a personal bot's activity can be tied to its
   owner by someone who knows the bot. Alternative: show only shared, room and routine traces.
5. **Only the owner reads the support log** (and an admin while no owner is set). Read-only browsing is logged as well as
   changes; polled reads (session, health, edition, brand) are not. Retention 365 days, 30–3650.
6. **A shell on the server can still make a support account, and anyone with a shell can edit `people.db`.** That
   includes the clinic's IT (decision 6) and any Clinicle staff with server access. The log makes CLI account changes
   visible; it cannot stop a root user.
7. **Server updates run new code.** Support's `updates.run` is the one power that could, in principle, read content.
   It is logged.

Phase 4 (data by role)
8. **Role grants of mapping sets and knowledge spaces live in people.db beside audiences** (not in audiences, which cap
   at 32 teams and draft on every change). This supersedes SPEC §R-10.
9. **Only the owner can open a finance or restricted mapping set to a clinic role** (critic, S34-3), in place of R6's
   second approver. Alternative: admins may, without a second approver (the designer's default), or build the second
   approval for role grants.
10. **New API connections are checked from day one** (critic, S34-2): a custom MCP server or task tool added on a clinic
    is usable only by holders of `clinic-data.use` at all until a role is given it. Existing ones keep today's rules
    until registered. Alternative: the designer's "checked only once registered", or check every existing server too
    (changes day one).
11. **A bot with shell, computer or browser tools can reach any API it has credentials for.** The role check cannot see
    those calls; the rule is that API credentials live only in task tools or MCP server settings.
12. **Shared conversations and rooms:** data a person sees through their roles turns a conversation's data tools off once
    someone else can read it, and rooms get no role-only data, role row filters or registered API tools (critic, S34-1).
    Messages written before a share stay readable by whoever it was shared with. Alternative: allow the intersection of
    everyone's grants in shared conversations and rooms (more code).
13. **Row filters by department or role exempt the owner** (and an admin while no owner is set) and anyone in an
    `allRows` key. Admins are not exempt.
14. **Department and role filtered views are profiled for structure only** (critic, S34-4), so names in those views are
    not suggested when someone asks.
15. **The person-key filter** ("a doctor sees their own appointments") waits for A1 (Slice 8).
16. **The draft maps 313 screens to 14 areas.** `medical-records` is held (flag and `clinic.access.heldAreas`).
    `patients`, `recall` and `hr` are flagged personal but importable; Reception needs `appointments` and `patients`.
    Alternative: hold `patients` and `recall` until the PHI review too.
17. **An area is proposed on Read, Print or Export**; Create, Update and Delete imply nothing.
18. **Four screens got critic default rules** (Doctor services → services-offers, Credit invoice approval → income,
    Operating expense request → accounting, Activities log report → none), marked for Kareem.
19. **The import never removes grants or renames roles**; the five role names without a sheet are listed, not guessed.
20. **If the Python child writes the agent platform store on the clinic install**, department and role filters cannot be
    saved until Slice 8 or a small `stored.py` change (S34-12).

Phase 5 (staff-list check)
21. **Decision 6 cannot be applied automatically:** no row holds C.E.O. The operator points at the CEO's row; the check
    plans that person as an admin, and the current owner hands over ownership in People.
22. **The admin role names are typed in each check;** there is no default (Super Admin and SysAdmin are not written in
    code). The owner and admins are always active, even outside the pilot departments.
23. **A role string with any unknown part gives that person no data roles** until the missing role exists in Roles.
24. **People with the same name on different rows block the import.** Identical repeated rows are merged (177 people on
    the real list, not 179; NURSE 49, not 50).
25. **New departments keep the sheet's spelling** (mostly upper case, including "SUB-STORE INCHAREGE").
26. **Support can't run the check, and the dry run writes no audit row.** Alternative: an audit row with counts only.
27. **The apply path is not built in Node** (critic, S34-8): no import tables or apply route now; Slice 8 builds them.
28. **NURSE has no special guard,** because patient records are off for everyone; Nurse's pilot still waits for the PHI
    review (decision 15).
