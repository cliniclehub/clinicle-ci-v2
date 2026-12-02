# Roles and access, Phase 0: build spec (the permission system)

Merged and corrected by the completeness and safety critic on 2026-11-29 from the four designs in
`~/clinicle-intelligence-pr49-notes/rbac/design/` (`design_a.md` catalog, `design_b.md` store and check, `design_c.md`
screens, `design_d.md` rollout and proof). It was checked against the code on `/home/clinicle/pr49-roles-p1`
(branch `roles/phase1-gaps`, head `ea3d451e`, read-only). Paths are relative to the repo root; `server/` means
`be/ai/server/`.

**How to read this spec.** §0 is fixed. §1 (commands), §2 (shared contract) and §S (cross-cutting safety rules) bind
every part. Parts A to D keep the designers' detail. Each part opens with a **Corrections** list. Where a part's text
disagrees with §2, §S or its own Corrections list, those win. Text marked **[fix]** is the critic's. Text marked
**[verified]** was re-read in the code for this spec.

---

## 0. Decisions (verbatim)

### 0.1 `~/clinicle-intelligence-pr49-notes/rbac/decisions-2026-11-29.md`

**Roles and access: user decisions (2026-11-29)**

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

### 0.2 `docs/features/roles-and-access/PLAN.md`: the user rules and Phase 0 (verbatim)

#### User rule: configure from the app
"Anything that can be configured must be configured from the app itself." Example: an admin opens a user's settings and chooses exactly what that user can do, at a very fine level (user, 2026-11-29).

User rule: "maintain user flow understandability, and structure of thing you create" (2026-11-29). In practice:
- Permissions are grouped by area, with plain en/ar labels.
- Every screen shows where a permission comes from (which role, or a personal edit).
- Nothing needs ticking to start: the seeded roles already work.
- The screens are shown as mockups before they are built.

#### The model (revised 2026-11-29)
One permission system, edited in the app.

- **Permission catalog.** Every area of the app × every action: View, Create, Edit, Delete, Export, Print, Approve, Use.
  - Areas include bots, knowledge bases, documents, people, departments, each settings section, routines, reports and activity, engines, data sources and API tools.
  - The catalog lists what the code can check, so it is defined in code. Who holds each permission is data.
- **Per item.** A permission can also be granted for one item: this bot, this knowledge base, this data source, this mapping set, this API tool. The existing per-item audiences (bot sharing, knowledge spaces, mapping sets, `agent-platform/authorization.ts:119,127`) become per-item grants in the same system.
- **Roles are editable templates.**
  - Owner, Admin, Head and Staff are seeded with today's behaviour.
  - The clinic can add roles, for example the 47 management-system roles with their data grants.
  - A person can hold several roles and gets all of them combined.
- **Per-user edits.** In a user's settings an admin can tick or untick any single permission or item grant. An untick wins over the roles. Changing a role updates everyone on it, but keeps each person's own edits.
- **Departments** stay as the org structure (which bots, who heads). Heads' changes need an admin's approval.
- **Fixed guard rails** (not editable):
  - Nobody can grant more than they hold, and nobody can raise their own permissions.
  - Owner-only powers stay with the owner: backups and export, hosted AI, the Clinic rules, and transferring ownership.
  - No permission exists to read another person's private conversation.
- **Not chosen as a guard rail:** "patient data needs the owner". Granting patient-record access is an ordinary permission. It is logged like every change, and it stays off until the PHI review.
- **Platform admin** is a fixed role the clinic cannot edit or grant: system behaviour only (Phase 3).
- **Where it is built:** in Node now. Slice 8 later ports it to Python with parity tests. Tell the migration team first.

#### Phase 0: the permission system (the base for everything else)
Mockups approved (2026-11-29, `mockups/`):
- Keep the five box states: from roles, given to this person only, removed for this person only, not allowed, owner only.
- Actions: View, Create, Edit, Delete, Export, **Print**, Approve, Use.
- A person's permissions open as their own page from People.
- Add **bulk edit**: select several people and change a permission for all of them.

| # | Change | Size |
|---|---|---|
| C1 | **Permission catalog in code:** feature × action and per-item kinds, each with its label (en/ar), its group, and whether it is owner-only | M |
| C2 | **Store:** roles (editable, seeded from today's behaviour), role members, per-user ticks and unticks, per-item grants. Every change is logged in admin activity. | M |
| C3 | **One check:** `can(person, permission, item?)`. Every route and tool call uses it, replacing the about 110 fixed staff route rules and the scattered `ownerOrAdmin` checks. A test fails if any route has no declared permission (a gap found in the assessment). Built on Opus, in slices, with an adversarial review per commit. | L |
| C4 | **Guard rails** in the check and in the editor: no granting above yourself, owner-only, no private-chat read | S |
| C5 | **Editor in the app:**<br>- Roles page: tick the permissions of a role.<br>- User settings: their roles, plus ticks and unticks per permission and per item, showing where each permission comes from.<br>- An "effective permissions" view (extends the Access Map). | L |
| C6 | **Same behaviour on day one:** the seeded roles reproduce today's rules exactly. The existing auth-matrix and access-map tests must pass unchanged before any role is edited. | M |


Phase 1 rows built in Phase 0 (verbatim):

| # | Change | Where | Size |
|---|---|---|---|
| G2 | A shared routine can be changed, deleted or run only by its author, the bot's editors or an admin. In C3 this becomes the routine permissions. | `index.ts` routines block (~15312), `host/bot-access-gate.ts:40` | S |
| G4 | A head's "add person to department" becomes a request that takes effect when an admin approves it. The approval is a permission (C1). | team-roles routes, People UI | M |

### 0.3 Approved mockups
`docs/features/roles-and-access/mockups/permissions.html` (+ `person.png`, `roles.png`), with decision 20 applied: five box
states and legend, actions View, Create, Edit, Delete, Export, Print, Approve, Use, a person's permissions as their own page
from People, bulk edit, roles page with "Running the app" and "Clinic roles" groups.

---

## 1. Commands and rules

### 1.1 Branches and commits
- Cut one phase branch, `roles/phase0`, from `roles/phase1-gaps` at `ea3d451e`. Tag the cut point
  `roles/phase0-base` (step 0). Each step (§D-3.4) is built on its own branch from `roles/phase0` and merged back into
  it after review. Never push. Never open a PR. Never merge into `main`, `roles/phase1-gaps` or `migration/*`. Merging
  `roles/phase0` anywhere is the user's call (decision 21: build and verify only).
- One commit per reviewed change. Opus steps get an adversarial review per commit (PLAN C3). A pure move out of
  `index.ts` is **its own commit** with byte-identical bodies and no behaviour change (`server/host/README.md` rule 3).
- Every commit message ends with:
  ```
  Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>
  ```
- Do not touch the migration team's files except where this spec says so. Allowed: one docstring line in
  `be/app/src/clinicle_app/core/principal.py` (§B-3.16). No Python code change and no change to
  `python-app/*` in Phase 0.
- Tell the migration team before step 1 lands: the repo copy of
  `docs/features/roles-and-access/NOTE-FOR-MIGRATION-TEAM.md` is updated in step 8 (§D-3.8). The notes-folder copy
  is stale; refresh it from the repo copy or delete it.
- The clinic's staff list (names, mobiles) never enters the repo, tests, logs or prompts. Tests use made-up people.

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
| Equivalence matrix | `node_modules/.bin/vitest run --config fe/desktop/vite.config.ts --root . be/ai/server/permissions be/ai/server/testing/permissions-legacy` |
| Unchanged list | `git diff --exit-code roles/phase0-base -- <the 18 files of §D-3.3>` (empty at every step except 5d) |
| Python (only the one docstring line changes) | in `be/app`: `uv run ruff check . && uv run pyright && uv run pytest -ra tests/unit/test_principal*.py` |
| Full suite | `node_modules/.bin/vitest run --config fe/desktop/vite.config.ts --root .` plus the Python suite: **once**, in step 9, right before the user decides on the merge |

Tests: only what a change reaches, run once per step. A test is written before the change it covers.

### 1.3 Forbidden actions (live systems on this box)
- Do not stop, restart, reconfigure or load-test: live V2 (:8799/:8800/:5199, `~/.openmausbot`), the placeholder app
  (:3650/:8650), `clinicle-stt` (:8651), `vllm`, `llm-gateway` (:8080), `clinicle-sqltest`, `clinicle-intelligence-db`,
  `ci_db`. Phase 0 needs none of them.
- No GPU work. No real patient data. No real staff names.
- Never open, copy or edit a live `people.db`. Review instances use a temp data folder.

### 1.4 Throwaway infrastructure
- Node e2e: `OMB_VITEST_E2E`, a temp data folder, made-up people (owner, two admins, an ownerless-admin variant, a head
  of `Ops`, staff in `Ops`, staff in a locked department, a platform account).
- Step 9 review instance: a server on a free loopback port with a temp data folder and the made-up clinic. Before
  rolling it back and forward, back up its `people.db` with
  `sqlite3 <data>/people.db ".backup '<data>/.backups/people-<date>.db'"`.
- Stop and remove everything you started. List it in the step report.

---

## 2. Shared contract (all parts use these names; a part's own spelling is superseded)

| Thing | Name / value | Owner | Used by |
|---|---|---|---|
| Module folder | `server/permissions/` (`catalog.ts`, `seed.ts`, `schema.ts`, `store.ts`, `facts.ts`, `resolve.ts`, `cache.ts`, `access-host.ts`, `routes.ts` (route table), `gate.ts`, `guard.ts`, `requests.ts`, `tool-words.ts`, `goldens/`) | B (A for catalog/seed) | all |
| HTTP routes module | `server/routes/access.ts` (`createAccessRoutes`) | B | C |
| Wire types | `be/ai/shared/access.ts` (§C-3.11 types, with the renames in this table) | B | C |
| Permission key | `${areaId}.${action}`, type `PermissionKey`; area ids of §A-3.1; the editor's area is **`access`** (a's `roles`), label "Roles and permissions" | A | all |
| Actions (order) | `view, create, edit, delete, export, print, approve, use` | A | all |
| Scopes | `all`, `in` (General + departments the person is a **member** of, `team-roles.ts:171`), `headed` (departments the person **manages**, `:167`, never General, a Chief or a personal bot), `own` (what the person authored). b's `departments` = `headed`; c's wire `ownDepartments` = the scope id itself | A | all |
| Grantable item kinds | `bot`, `knowledge-space`, `mapping-set`, `api-tool`. Internal item refs (not grantable): `routine`, `room`, `department`, `person`. a's `data-source` kind is cut (a mapping set names its data source) | A | B, C |
| Catalog flags | `ownerOnly` (held only with `ownerAuthority`, never stored); **`adminsOnly`** [fix, S-2]; `hidden` (`system.unlisted`, the default-route key) | A | B, C |
| Hidden default key | `system.unlisted`: seeded to Admin at `all`, fixed (not shown, not grantable, not removable) | A | B gate, D T4 |
| Tables (`people.db`) | `permission_roles`, `permission_role_members`, `permission_grants`, `department_requests`, **`routine_authors`** [fix, S-7]; meta rows `('permissions_schema','1')`, `('permissions_generation','0')` | B | D |
| Version on the wire | `version: string` = `permissions_generation`; one counter for the whole clinic | B | C |
| Gate function | `routeDecision(facts, resolved, method, path, features)` in `permissions/gate.ts` (pure) | B | D matrix |
| Route table | `ROUTE_ACCESS` in `permissions/routes.ts`; `CLIENT_ALLOW` becomes a derived export of it, same regexes, same order | B | A mapping, D |
| Guard | `writeRefusal(editor, target, change)` in `permissions/guard.ts`, codes of §B-3.9 | B | C |
| Lockout rule | `last_role_editor` (409), in `guard.ts` | B | D |
| API | `/api/access/*`, A1 to A17 of §B-3.11 (a's `/api/roles*`, `/api/people/:id/permissions`, `/api/me/permissions` and d's "effective set in `GET /api/auth/session`" are cut) | B | C |
| Live frames | existing `{ kind: "people" }` (every `people.db` commit) + `{ kind: "access" }` + `{ kind: "access.requests" }`, **no ids** in either (c's `people?`/`roles?` fields are cut) | B | C |
| Audit | admin activity, category **`people`**; actions `role.create`, `role.update`, `role.delete`, `person.roles.update`, `person.permissions.update`, `person.permissions.bulk`, `department.request.create\|approve\|deny\|withdraw` (c's `access` category and `access.*` action names are cut) | B | C (History tab, "See in Activity" opens `what = people`) |
| Settings (owner-only through the existing `clinic.*` rule, `host/people-host.ts:419-438`) | `clinic.access.rolesMax` 500 (10–2000), `clinic.access.grantsPerSubjectMax` 2000 (100–10000), `clinic.access.pendingRequestsMax` 1000 (10–5000). No expiry setting (a's `departmentRequestDays` cut). [fix: PLAN rule "every new limit is a setting with a default"; b and c had constants] | B | C shows `{max}` |
| Error codes | §B-3.9 and §B-3.11 (`access_*`, `request_*`, `bad_change`, `person_not_found`, `unknown_item`, `unknown_role`, `limit_reached`, `last_role_editor`, `approval_needed`). a's codes and c's server-key list are superseded | B | C |
| Oracle | `server/testing/permissions-legacy/` (frozen at `roles/phase0-base`) | D | B |
| Goldens | `server/permissions/goldens/seeded-roles.json` (per app role: keys and scopes; per route entry: need/full/tool) and `server/permissions/goldens/access-cases.json` (≥ 60 `{subject, key, item, expected}` cases; a's T30 + b's test 40 merged) | A, B | D, Slice 8 |
| Data format | stays `DATA_FORMAT = { writes: 1, reads: 1 }` in Phase 0 (D-D1) | D | — |

### 2.1 Build order
§D-3.4 is the order (steps 0–9), with these corrections: step 5c also carries S-3 (viewer) and S-6 (rooms);
step 5d starts with the pure move of the routines block (S-7); step 6 serves `GET /api/access/me` (not
`GET /api/auth/session`).

---

## S. Cross-cutting safety rules (the critic's fixes; every part honours them)

### S-1. No permission reads another person's private conversation, by any path [fix]
- The catalog has no key that reaches `server/audience.ts` (`audienceIncludes`) or the own-thread rule. Conversation
  privacy is never routed through `can()`.
- The paths a grant could open indirectly are closed by S-2 (account takeover through a password reset; code run on
  the server; a repointed AI engine), S-3 (viewer), S-4 (no elevation on content routes) and S-6 (rooms).
- **Test T-S1 (new, `server/permissions/private-conversations.e2e.test.ts`).** Staff B starts a private conversation
  with an attachment, a file, an image, a tool result and evidence. Then actor A (staff with **every grantable key at
  `all`**, head, admin, ownerless admin, a staff member holding a clinic role with every grantable key) asks:
  `GET /api/threads/:id/messages`, `…/messages/:m/(file|image|tool|app)`, `GET /api/attachments/:n`,
  `GET /api/threads/:id/export`, `/evidence*`, `/events`, `GET /api/events` frames, notifications, and the internal
  tools `session-read` and `session-search` from a turn A asks for. Every answer is 404 or omits B's content. If
  today's admin already reads any of these, the test is kept failing for that row with `test.fails`, the row is
  reported to the user as a pre-existing hole, and the matching documents route never elevates (S-4).

### S-2. `adminsOnly` keys: grantable only to people whose app role is admin [fix]
Several catalog permissions let the holder take over another account or run code on the server. Granting them to
someone who is not an admin would defeat S-1, so the catalog marks them `adminsOnly`:
- `people.edit` (it includes the password reset, which returns a temporary password and hands over the account, a's
  R-3, `routes/people.ts:213-219`, until A3 in Slice 8);
- `settings-devices.delete` (`DELETE /api/auth/sessions*` signs out any session but the owner's, other admins'
  included) and `settings-devices.create` (`POST /api/auth/pairing`). Admin-scope codes are already owner-only on a
  shared clinic (K12), so `.create` can only ever mint client-scope codes; it is admins-only as a cautious default, not
  to close a takeover path, and is listed for the user (§R). `settings-devices.view` stays grantable;
- every action of `bot-tools`, `settings-ai`, `settings-bots`, `settings-desktops`, `settings-connections`,
  `settings-server`, `settings-data`, `settings-builder`, `data-sources` and `access-map`. These configure bot shells,
  computers, MCP servers, skills, logins and the vault, engine endpoints (a repointed engine receives every
  conversation sent to it), data moves, cloud-send, updates, the Bot Builder and the Access Map. The agent platform
  also checks the app role for the last three (`Principal.admin`, `routes/access-map.ts:34`,
  `routes/sqlserver-connections.ts:99`, `agent-platform/builder-policy.ts:29,50`) [verified].

Rules:
- An `adminsOnly` key is held only by the Admin template, and by ownerAuthority. A write that gives it to a person
  whose app role is not admin, to Staff, Head or any clinic role is refused 403 `access_admins_only`. Removing it from
  Admin (owner only) or from one admin (owner only) is allowed.
- `resolve()` ignores an `adminsOnly` allow for a person whose app role is not admin. This is defence in depth: no such
  row can be written.
- The editor shows such a box for a non-admin as "Not allowed" with `mayChange: false` and the reason
  `serverError.access.adminsOnly`. No sixth box state is added.
- **Result:** the per-request admin scope (b's D1) can only ever be given to a non-admin on routes of `activity`,
  `settings-devices` (`view` only), `webhooks`, `rooms`, `clinic-data`, `departments`, `people.view/create` and `access`. That keeps
  the blast radius of handler `ownerOrAdmin` branches small and listed.
- Lifted area by area in later phases: `people.edit` after A3; `bot-tools`/`settings-*` after A10 (bot shells
  isolated); `access-map`/`settings-builder`/`data-sources` when `Principal.admin` is ported (Phase 3 or 4). Listed for
  the user (§R).

### S-3. The viewer never comes from the request's scopes on a clinic person session [fix]
`viewerFor` (`host/visibility-host.ts:63-69`) gives `kind: "all"` to any session whose `auth.scopes` include `admin`
[verified]. A viewer of kind `all` sees every bot, every room, gets `level() = "edit"` and is not `member`, so it
receives admin-only copies (`bot-visibility.ts:229-240`) [verified]. With the gate's per-route elevation, a staff
member elevated on one route would have become an admin viewer for that request. So, on an active clinic, for a person
session:
- `kind: "all"` iff the app role is owner or admin **and** the person holds `bots.view` and `rooms.view` at `all` with no
  area-wide deny. Never from grants alone: a staff member with `bots.view @all` is a `member` whose walls cover every
  department.
- Otherwise `member` with `ViewerWalls`:
  - `departments` = the departments `bots.view` covers (`in`: member departments; `headed`: managed departments;
    `all`: every section, written as the flag `allDepartments: true`);
  - `allowed(botId)` = a role or personal allow on that bot for `bots.view` or `bots.use`;
  - `denied(botId)` = a personal deny on that bot for `bots.view` (a deny on `bots.use` keeps it listed but refuses use).
- `denied` also applies to `kind: "all"` (an admin can be unticked from one bot). `VisibleSet.bot()` checks `denied`
  before the `kind: "all"` short-circuit (`bot-visibility.ts:246-255`), and `everything` is false while any denial
  exists (`:222-225`).
- Allows never override `viewerSees(viewer, bot.visibility)` (a personal or admins-only bot stays hidden), the
  published audience (`inAudience`) or E-D1 (a locked bot's Data, `data/routes.ts:40-43`). They widen the department
  wall only.
- Non-person credentials keep `viewerFor` exactly as today (R6).
- **Test T-S3 (new):** for every actor of the D grid × seeded data, the new `viewerFor` equals the old one (kind,
  email, person, walls). A staff member elevated to the admin scope on a route is still `member` on that request.

### S-4. Elevation never applies to conversation-content routes [fix]
A `ROUTE_ACCESS` entry may carry `content: true` (thread messages, message files/images/tools/apps, attachments,
files, evidence, export, events, published apps/pages, `memory/mine`). A `content` entry may not declare `full`
(test 22b), so these routes always run with the session's own scopes, as today.

### S-5. Bots acting for a person never exceed that person; no-person turns keep G3 [fix]
- A tool call checks the person the turn provably acts for (`handoffWalls.asker(threadId, generation)`,
  `host/handoff-walls.ts:95-97`), through `toolRefusal` (§B-3.8).
- **With nobody proven** (routine, webhook, app trigger, a turn other people's words joined): the subject is the
  **Staff template with no departments, no heads, no clinic roles and no personal edits**. In practice: General bots
  only (`NO_PERSON`, G3 unchanged) and only keys Staff holds at any scope (Staff's `in` covers General only, its `own`
  covers nothing). b's "Staff keys at scope `all` only" is cut: Staff holds nothing at `all` by seed, so every
  routine's document and data tools would have stopped on day one.
- The turn's own bot's Knowledge Base search (`/api/internal/knowledge/search`) needs `bots.use` on that bot, not
  `knowledge.use`. Staff hold no `knowledge.*` by seed and their chats use the bot's KB today. b's mapping to
  `knowledge.use` is cut; knowledge **spaces** still go through their audiences.
- Tools that "run as the bot" (computer, browser, vm-exec, phone, fill-login) keep no person check in Phase 0. Who may
  set them up is `bot-tools.edit`, which is `adminsOnly` (S-2). Listed for the user (A10).

### S-6. Bot item grants do not open rooms [fix]
`VisibleSet.group()` asks `bot()` for every member (`bot-visibility.ts:281-288`) [verified], so an `allowed` bot would
also open every room made only of that bot and General bots. Rooms are shared spaces with other people's messages
(K15), so:
- the room check uses the walls **without** `allowed` (department walls, `rooms.view` scope, denials), as today;
- a hand-off into a room (`post-to-room`, `start_thread` into a room) also needs `group(room)` for the asker.
- **Test (B 26b):** Reception staff with a role allow on Finance bot X uses X, but a room of X and a General bot stays
  404 for them, and posting work into it is refused with G3's text.

### S-7. G2 needs an author record on a clinic [fix, verified]
`routineWriter` reads `cloudRoutineAuthors`, which exists only on a Cloud home (`index.ts:755`, `:1326`). On a clinic
it is always `undefined`, so the designs' `own` scope for routines had no data.
- New table `routine_authors (routine_id TEXT PRIMARY KEY, person_id TEXT NOT NULL, created_at INTEGER NOT NULL)` in
  `people.db`, in `PERMISSIONS_SCHEMA`.
- Step 5d first moves the routines block (`index.ts:15288-15367`) into `server/routes/routines.ts` as a pure-move commit
  (this frees `index.ts` lines and lowers the route ratchet counts), then records the author on
  `POST /api/routines` for a clinic person session (`people.id`), and drops the row on delete.
- "Author" is the **creator**, not the last writer (b's D8 cut: an admin's edit would have taken the routine from its
  author). A routine with no author row (made before Phase 0) has as author the person whose private chat it lives in
  (`teamRoutines.home`, `host/team-routines.ts:38`), else nobody: then only the bot's editors and `routines.* @all`
  holders change it.
- `bot-access-gate.ts`'s `routineWriter` dep on `index.ts:1326` becomes `cloudRoutineAuthors?.writer(id) ??
  access.routineAuthorKey(id)` on the same line.

### S-8. Fail-closed rules [fix: merged a and b, plus the deny case]
- Unknown or retired key at runtime: `can()` answers no (reason `unknown_permission`) and logs once per key. Tests
  throw (a's T1): keys are typed `PermissionKey`, and test 22 checks every literal key in the route table.
- **A stored allow that fails to parse** (unknown scope, scope the key does not list, unknown item kind): ignored.
  **A stored deny that fails to parse: applied area-wide** (to the key, every item). Ignoring a damaged untick would
  quietly hand back what an admin removed.
- A member row naming a deleted role, a grant naming a person who is gone or a platform account: ignored.
- The permission tables cannot be read (damaged file, SQLite error): person sessions get 503 `access_unavailable`,
  except ownerAuthority, which takes the fixed owner set without reading the tables. Non-person credentials are
  unaffected (legacy path).
- A route with no `ROUTE_ACCESS` entry falls to `system.unlisted` (Admin only, today's default). In test servers
  (`OMB_VITEST_E2E`), a fall to the default **throws** (the tripwire), so every e2e suite that touches a route the
  static scan missed fails until the route is declared.
- Off a clinic (`clinicPrincipals.active()` false) nothing is read from the tables; every converted site answers by
  its legacy expression.

### S-9. Who is a "person session", and the platform account [fix]
`personOf(auth)` returns a `people.id` only for an active clinic and a session with a `people` row whose role is
owner, admin or staff, and only for a session that is not a script token or move-in session
(`host/clinic-principal.ts:59` uses the same test for owner powers) [verified]. Everything else, **the platform
account included**, takes the legacy path at the gate and in every `allows(auth, key, item, legacy)` call. b sent the
platform account through `can()` (always no), which would have refused it the client routes it reaches today.
Platform powers stay `PLATFORM_ALLOW` until Phase 3. The platform account is never a member, a grant subject or an
editor (`person_not_found`).

### S-10. Raising another admin through a role [fix]
Only the owner changes an admin (K7, `people-rules.ts:78-80`). A role edit raises everyone on the role, so: **adding**
an allow to a role that any active admin holds (a clinic role with an admin member, or Head while an admin heads a
department) needs ownerAuthority (403 `access_owner_only`, errorKey `serverError.access.adminHolds`). Removing is
allowed under G1. Adding an admin to a clinic role is an edit of that admin (owner only, b's G4).

### S-11. Refusal bodies keep today's text where today also refuses [fix]
`auth-matrix.e2e.test.ts` and `request-auth.test.ts` assert refusal text. When the gate refuses a request the legacy
rule also refuses, it returns the legacy body (`options.scopeRefusal?.(…) ?? "forbidden: this session lacks the
admin scope"`). Only a refusal that exists because of an edit uses `serverError.access.denied` with
`code: "permission_denied"`.

### S-12. Every direct read of `session.scopes` is listed [fix]
There are 21 reads of `session.scopes` outside tests (`sessions.ts`, `cloud-owner.ts`, `person-key.ts`,
`request-auth.ts`, `index.ts:1204,1417,1532,9206`, `headless/*`, `host/devs-reports.ts`, `host/phones.ts:88,152`,
`host/first-hour-host.ts:84`, `routes/people.ts:267`, `routes/seats.ts`) [verified]. They see the session's sign-in
scopes, not the gate's. Each is an identity read (the app role) and stays. A ratchet test pins the list; a new read
fails it. a's T27 ratchet (95 reads of `scopes.includes("admin")` / `ownerOrAdmin(` in 58 files) runs beside it.


---

## A. Part a: inventory, catalog, seeds and the route/tool mapping (C1, C6)

### A-0. Corrections to design_a
1. The editor's area is `access`, not `roles`; its routes are `/api/access/*` (§2). a's §3.7 route table and error
   table are replaced by §B-3.11 and §B-3.14.
2. Seeds are **code plus stored deltas** (D R3, §B-3.2). a's `access_roles`/`access_role_grants` tables, which stored
   the app-role templates whole, and its `seed_version` are cut. A key added to `SEED.admin` in a later release reaches
   admins at once.
3. Rows with no `people` row (paired devices, `signIn.admins` addresses) are **not** mapped to the Admin or Staff
   template. They keep the legacy path (S-9, D R6).
4. An undeclared route falls to `system.unlisted` (Admin only), not a 403 `undeclared_route` (that would have closed
   admin routes on day one). The ratchet and the e2e tripwire (S-8) bring the undeclared count to 0.
5. `adminsOnly` flag added (S-2). Viewer rule replaced by S-3. Rooms rule replaced by S-6.
6. Guard rails: a's §3.5 is merged into §B-3.9. a's "you may still remove grants from a role you hold" is cut (B D6:
   no edit of a held role or of yourself at all).
7. `internal/knowledge` keeps a's rule (`bots.use` on the turn's bot) over b's (S-5).
8. No request expiry (a's `departmentRequestDays` and `expired` state cut; c and b have none).
9. Item kind `data-source` cut (§2). The `data-sources` area keeps its actions; it is `adminsOnly`.
10. a's `access/` folder is `server/permissions/`; a's `access/check.ts` is `permissions/resolve.ts` + `access-host.ts`.
11. The `documents` area never elevates (S-4); its scope is moot for content: a file is reachable only in a
    conversation you can read.
12. `people.edit` (rename, disable, enable, reset) is `adminsOnly` (S-2); K7 people rules keep the app role as the actor
    for these (§B-3.7 item 2).

### A-1. Reference rules worth keeping (today's code, exact constants) [from design_a §1]



These are kept. Most become seeded template data or fixed rules that sit beside `can()`.

| # | Rule | Where | Kept as |
|---|---|---|---|
| K1 | A `client` session reaches only `CLIENT_ALLOW`, which holds about 110 rules. A new route is admin-only until it is listed (default deny). | `request-auth.ts:338-339`, `:574-581` | Kept for non-clinic sessions. For clinic person sessions the route-rule table replaces it, with a parity test (T5) |
| K2 | `SERVICE_ALLOW` (15 rules) for service-trust loopback, and `SERVICE_CONVERSATION_CHANGES` refused on a clinic | `request-auth.ts:47-64`, `:73-79` | Unchanged. It is not part of the catalog |
| K3 | `PLATFORM_ALLOW`: 9 rules. `REASON_MIN = 10`, `REASON_MAX = 500` | `routes/platform.ts:23-33`, `:41-42` | Kept as the fixed Platform admin role |
| K4 | `scopesOf`: owner/admin get `admin+client`, staff/platform get `client` | `people-store.ts:64` | Kept for sign-in and sessions. Authorization stops reading it on a clinic (C3) |
| K5 | One owner (`people_one_owner` unique index). Owner rows are always active | `people-store.ts:150`, `:147` | Unchanged |
| K6 | `ownerAuthority`: the owner, loopback `local`, or an admin while no owner is set | `host/people-host.ts:297-300` | Becomes `subject.ownerPowers` |
| K7 | People rules: a head creates only staff in departments they head. Only an owner-like actor creates admins, changes roles or changes an admin. The owner's row is protected. No change to yourself. The last admin is kept while there is no owner. Reset rules. Transfer only to an active admin. Support assigns an owner | `people-rules.ts:51-107` | Fixed rules about **app roles**, run after `can()` |
| K8 | Approval cap: ceiling for owner, admin and local; `auto` for the head of the bot's department; `null` for anyone else (shared clinic) | `host/people-host.ts:311-318` | Derived from `bot-tools.edit` (cap = ceiling) and `bots.edit` (cap = `auto`) |
| K9 | `HEAD_APPROVAL_MODES = ["ask","edits","auto"]`. `HEAD_BOT_FIELDS = BOT_PROFILE_SETTINGS + section, approvalMode, acknowledgeLocalAuto`. `headsBot` excludes General (`""`), Chiefs and personal bots | `head-bots.ts:10`, `:16`, `:20-23` | `HEAD_BOT_FIELDS` becomes the field set of `bots.edit`; everything else needs `bot-tools.edit`. The exclusions define the `headed` scope |
| K10 | Shared clinic: new conversations start at Ask, ceiling Auto (one person: Full/Full) | `host/people-host.ts:61-66` | Unchanged (Clinic rules, owner-only) |
| K11 | Owner-only config: any `clinic.*` key, `decisions.retentionDays`, `threads.eventLogRetentionDays`, `threads.eventLogMaxBytes`, `signIn.admins` | `host/people-host.ts:419-438` | Owner-only entry `owner-clinic-rules` |
| K12 | Owner-only: backups and restore, admin pairing codes, ending the owner's sessions | `index.ts:12543`, `:13442`; `host/people-host.ts:405-409` | Owner-only entries |
| K13 | Department walls: General (`section ""`) plus the member's own departments. The published audience is ANDed in. Own-thread exception. An admin is `all` and gets `edit` on every bot | `bot-visibility.ts:239-261`, `:264-266`, `:268-273`; `host/visibility-host.ts:40-52`, `:64-71` | Walls are computed from the `bots.view` scope plus item grants and denials |
| K14 | A private conversation is its starter's alone: "no role, an Admin's or the Owner's, sees another person's" | `audience.ts:51-59` | Fixed. No permission exists for it (C4) |
| K15 | On a clinic only the starter changes a conversation; rooms are everyone's who sees their bots | `index.ts:1090-1094`; `host/clinic-privacy.ts:18` | Fixed rule inside the `conversations.*` permissions |
| K16 | Only the starter or the shared readers answer a card. Setup cards: an admin, or the head for profile/model/skill cards on their department's bots. Team-setup, webhook, app-trigger and MCP cards: admin only | `index.ts:1214-1250` | `bots.approve` and `bot-tools.approve` |
| K17 | Knowledge Base rights: edit, ask and switch for an admin, or for the head of the bot's department | `routes/bot-knowledge.ts:179-185`, `index.ts:12736-12739` | `knowledge.*` |
| K18 | E-D1: a locked bot's Data needs everyone behind the conversation to be in its department, audited per query | `data/routes.ts:40-43`, `:151-176`, `:194` | Fixed data rule, kept beside `clinic-data.view` |
| K19 | Governed tools: knowledge-space and mapping-set audiences, the `usable` hook ANDed with clinic walls, the platform admin as `nobody` | `agent-platform/authorization.ts:26`, `:77-79`, `:119`, `:127`; `host/clinic-principal.ts:61`, `:96-103` | Audiences stay the item's storage; `can()` adds role and person item grants (section 3.4) |
| K20 | Bot Builder policy: platform owner only; templates: organization or platform owner | `agent-platform/builder-policy.ts:50`, `:57` | `owner-clinic-rules` |
| K21 | Departments route: an admin or that department's manager; managers change members only; a head cannot remove a head; managers and access are an admin's | `routes/team-roles.ts:90-123` | `departments.*`, scope `headed` |
| K22 | `GET /api/people`: owner, admin, local, or a head (filtered to their departments' people) | `routes/people.ts:133-141` | `people.view` |
| K23 | Access Map: `ownerOrAdmin` and `principal.admin` | `routes/access-map.ts:34` | `access-map.*` |
| K24 | Admin activity log: NDJSON per month, 0600, redacted. Categories `config, people, session, webhook, bot-api, mcp, engine, bot, budget, visibility, conversation, data` | `admin-activity.ts:13` | Every permission change writes a `people` row |
| K25 | G3 hand-off walls go through `VisibleSet` | `host/handoff-walls.ts:1-8` | They follow the new walls automatically |


### A-2. Flaws in the reference, and what we do instead [from design_a §2; F2, F7 and F8 as corrected in A-0 and S-2]

| # | Flaw (evidence) | Instead |
|---|---|---|
| F1 | No single source of truth: 95 scope reads in 58 files; owner-only keys, head fields and caps are spread over 6 modules (`node.md` §6) | One catalog (`access/catalog.ts`) and one check, `can()`. A ratchet test pins the remaining scope reads to Cloud-only and desktop-only files (T27) |
| F2 | Admin-scoped routes are classified only as "not in `CLIENT_ALLOW`", so a new route has no declared meaning (gap 3 in `node.md` §7) | A route-rule table that declares a permission (or `self`/`turn`/`public`) for every route, fails closed when no rule matches, and is covered by a static prefix test (T4) |
| F3 | Head of department is implicit, in five places (`head-bots.ts`, `people-host.ts:316`, `index.ts:12736`, `routes/people.ts:134`, `routes/team-roles.ts:90`) | A **Head of department** template whose grants carry scope `headed` |
| F4 | Department `access` (`view`/`chat`/`edit`) is stored and ignored on a clinic (`team-access.ts:69`) | It stays ignored on a clinic. It is not part of the catalog. Bot use comes from `bots.use` |
| F5 | A routine shared on a clinic can be changed, deleted or run by anyone who sees its bot (`index.ts:15288-15350`; `host/bot-access-gate.ts:69` runs only where levels are enforced) | G2 as permissions: `routines.edit/delete/use` with scope `own`, plus the editors of the routine's bot (`bots.edit` on it), plus scope `all` |
| F6 | A head adds members directly (`routes/team-roles.ts:117-140`) | G4: an add by someone without `departments.approve` on that department becomes a request |
| F7 | Access Map groups are a second membership source (`agent-platform/principal.ts:30-42`) | Phase 0 keeps audiences as the item's own storage and ORs role/person item grants into it. Folding groups into clinic roles is Phase 4 (**R-2**) |
| F8 | An admin's password reset hands over a staff account, which defeats K14 (`routes/people.ts:213-219`) | Not Phase 0: A2/A3 come with Slice 8 (decision 14). The catalog never offers private-chat read; this hole stays until A3 (**R-3**) |
| F9 | Copy and check disagree: the Ollama routes say "Only the owner" while the check is `ownerOrAdmin` (`routes/instances.ts:128`, `:138`) | Mapped to `settings-ai.view`; the copy changes to "Only an admin with AI settings…" |
| F10 | The owner-only Builder policy is hidden in principal flags (K20) | Declared under `owner-clinic-rules` |
| F11 | Print is in the user's action list (decision 20), but no feature prints | Print is a column in the catalog. No area declares it in Phase 0, so every cell shows "—" (**R-1**) |

### A-3. Design

Facts a checked (kept): on a clinic staff cannot create rooms (`routes/groups.ts:56`); staff cannot list or ask a
bot's Knowledge Base through its route (`routes/bot-knowledge.ts:179-185`, `:231-232`); Bot Builder policy is already
owner-only (`builder-policy.ts:50`); nothing prints today; hosted AI has no in-app switch (G1); 95 scope reads in 58
files; `index.ts` is 16,225 lines against a pin of 16,226 [verified].

#### A-3.1 The catalog (C1): `server/permissions/catalog.ts` (about 280 lines)

```ts
export const ACTIONS = ["view", "create", "edit", "delete", "export", "print", "approve", "use"] as const;
export type Action = (typeof ACTIONS)[number];
export const SCOPES = ["all", "in", "headed", "own"] as const;   // order shown in the editor
export type Scope = (typeof SCOPES)[number];
export const ITEM_KINDS = ["bot", "knowledge-space", "mapping-set", "api-tool"] as const;
export type ItemKind = (typeof ITEM_KINDS)[number];
export interface AreaDef {
  id: AreaId; group: GroupId; actions: readonly Action[]; scopes: readonly Scope[];
  items?: Partial<Record<Action, readonly ItemKind[]>>;
  ownerOnly?: true;                                   // held only with ownerAuthority; never stored
  adminsOnly?: true | readonly Action[];              // S-2: grantable only to the Admin template / app-role admins
  hidden?: true;                                      // system.unlisted
}
export type PermissionKey = `${AreaId}.${Action}`;
export const AREAS: readonly AreaDef[];               // the table below, in display order
export const PERMISSIONS: ReadonlyMap<PermissionKey, PermissionDef>;
export const RETIRED_PERMISSION_KEYS: ReadonlySet<string>;   // D R4; empty in Phase 0
export function permission(key: string): PermissionDef | null;
```

Scopes: `all` everywhere; `in` General plus the departments the person is a member of; `headed` the departments the
person manages, never General, a Chief or someone's own bot (K9); `own` what the person authored (a routine they
created, S-7; a file they uploaded).

Labels: `permissions.area.<id>`, `permissions.action.<action>`, `permissions.scope.<scope>`, `permissions.group.<group>`,
help text `permissions.help.<area>.<action>`, in `fe/desktop/src/locales/en.json` and `ar.json`.

Legend: ✓ = the action exists; — = it does not apply; 🔒 = owner only; **A** after the row = `adminsOnly` (S-2).

| Group (en / ar) | Area id | Label en | Label ar | V | C | E | D | X | P | A | U | Scopes | Items | Flags |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| Bots and conversations / الوكلاء والمحادثات | `bots` | Bots | الوكلاء | ✓ | ✓ | ✓ | ✓ | — | — | ✓ | ✓ | all, in, headed | bot (V, E, A, U) | |
| | `bot-tools` | Bot tools, computer and connections | أدوات الوكلاء والحاسوب والاتصالات | ✓ | — | ✓ | — | — | — | ✓ | — | all, headed | bot (V, E, A) | A |
| | `conversations` | Your conversations | محادثاتك | — | — | ✓ | ✓ | ✓ | — | — | — | own (fixed) | — | |
| | `rooms` | Rooms | الغرف | ✓ | ✓ | ✓ | ✓ | — | — | — | ✓ | all, in | — | |
| Knowledge and documents / المعرفة والمستندات | `knowledge` | Knowledge bases | قواعد المعرفة | ✓ | ✓ | ✓ | ✓ | — | — | — | ✓ | all, headed | bot (V, U); knowledge-space (V, U: **deny only** in Phase 0, B G9) | |
| | `documents` | Documents the bots make | المستندات التي يصنعها الوكلاء | ✓ | ✓ | — | ✓ | ✓ | — | — | — | all, in, own | — | never elevates (S-4) |
| Clinic data / بيانات العيادة | `clinic-data` | Clinic data | بيانات العيادة | ✓ | — | ✓ | — | ✓ | — | — | ✓ | all, in | mapping-set (U: **deny only**, B G9), api-tool (U) | |
| | `data-sources` | Data sources and API tools | مصادر البيانات وأدوات الواجهات البرمجية | ✓ | ✓ | ✓ | ✓ | — | — | ✓ | — | all | — | A |
| Automation / الأتمتة | `routines` | Routines | المهام المجدولة | ✓ | ✓ | ✓ | ✓ | — | — | — | ✓ | all, in, headed, own | — | |
| | `webhooks` | Webhooks, app triggers and Bot API | خطافات الويب ومشغلات التطبيقات وواجهة الوكيل البرمجية | ✓ | ✓ | ✓ | ✓ | — | — | — | — | all, in | — | |
| People / الأشخاص | `people` | People | الأشخاص | ✓ | ✓ | ✓ | — | — | — | — | — | all, headed | — | A on `edit` |
| | `departments` | Departments | الأقسام | ✓ | ✓ | ✓ | ✓ | — | — | ✓ | — | all, headed | — | |
| | `access` | Roles and permissions | الأدوار والصلاحيات | ✓ | ✓ | ✓ | ✓ | — | — | — | — | all | — | |
| | `access-map` | Access Map | خريطة الوصول | ✓ | — | ✓ | — | — | — | — | — | all | — | A |
| Reports and activity / التقارير والنشاط | `activity` | Reports and activity | التقارير والنشاط | ✓ | — | — | — | ✓ | — | — | — | all | — | |
| Settings / الإعدادات | `settings-ai` | AI engines and voice | محركات الذكاء الاصطناعي والصوت | ✓ | — | ✓ | — | — | — | — | — | all | — | A |
| | `settings-bots` | New bot defaults and library | إعدادات الوكلاء الجدد والمكتبة | ✓ | — | ✓ | — | — | — | — | — | all | — | A |
| | `settings-desktops` | Desktops, browser and phones | أسطح المكتب والمتصفح والهواتف | ✓ | — | ✓ | — | — | — | — | — | all | — | A |
| | `settings-connections` | Connections and vault | الاتصالات والخزنة | ✓ | — | ✓ | — | — | — | — | — | all | — | A |
| | `settings-devices` | Devices and sign-in | الأجهزة وتسجيل الدخول | ✓ | ✓ | — | ✓ | — | — | — | — | all | — | A on `create`, `delete` |
| | `settings-server` | Server | الخادم | ✓ | — | ✓ | — | — | — | — | — | all | — | A |
| | `settings-data` | Data and storage | البيانات والتخزين | ✓ | — | ✓ | — | — | — | — | — | all | — | A |
| | `settings-builder` | Bot Builder | منشئ الوكلاء | ✓ | — | ✓ | — | — | — | ✓ | — | all | — | A |
| Owner only / للمالك فقط | `owner-backups` | Backups and export | النسخ الاحتياطية والتصدير | 🔒 | 🔒 | 🔒 | 🔒 | 🔒 | — | — | — | — | — | ownerOnly |
| | `owner-hosted-ai` | Hosted AI | الذكاء الاصطناعي المستضاف | 🔒 | — | 🔒 | — | — | — | — | — | — | — | ownerOnly (no route yet) |
| | `owner-clinic-rules` | Clinic rules | قواعد العيادة | 🔒 | — | 🔒 | — | — | — | — | — | — | — | ownerOnly |
| | `owner-ownership` | Owner and admins | المالك والمسؤولون | 🔒 | — | 🔒 | — | — | — | — | — | — | — | ownerOnly |
| (hidden) | `system` | — | — | `unlisted` (one key `system.unlisted`) | | | | | | | | all | — | hidden, fixed |

Print: no area declares `print` in Phase 0; every Print cell shows "—" (R-1, §R).

The fixed line under the table (not a permission): "Private conversations are never readable by anyone else, whatever
the role. This can't be changed." / "لا يستطيع أي شخص آخر قراءة المحادثات الخاصة مهما كان دوره، ولا يمكن تغيير ذلك."
(c's wording, `access.fixed.private`, is the one used.)

What each action means (hover text `permissions.help.<area>.<action>`; kept from a):
- `bots.view`: see the bot in lists and open it. Its scope sets the viewer's walls (S-3).
- `bots.use`: chat with it; also speech and voice routes (no item).
- `bots.create`: make a bot in a department in scope.
- `bots.edit`: change its profile, instructions, model, skills, department (within scope) and approval level up to
  Auto (exactly `HEAD_BOT_FIELDS`, `head-bots.ts:16`).
- `bots.approve`: answer its requests to change its profile, model or skills.
- `bot-tools.edit` (A): computer, folder, browser, apps, MCP servers, clinic-data grants, command allowlist, sharing,
  Chief flags, approval level above Auto, moving a locked bot.
- `bot-tools.approve` (A): answer requests for team setup, webhooks, app triggers and MCP servers; review shared team
  memory and outside writes.
- `conversations.edit/delete/export`: rename, share, edit messages or branch, delete, export. Your own only (K15).
- `rooms.view` at `all`: read every room (decision 11).
- `documents.*`: attachments, files, app documents, evidence downloads, published apps, in conversations you can read.
- `clinic-data.view`: a bot's Data in a conversation you read. `clinic-data.edit`: run SQL or change Data.
  `clinic-data.use`: ask data questions (analytics, semantic layer, governed SQL).
- `people.view`: the people list (heads: their departments' people). `people.create`: make staff accounts (heads: in
  departments they head; the department membership waits, G4). `people.edit` (A): rename, disable, enable, reset a
  password. K7 still applies.
- `departments.edit`: change who is in a department. At `headed`: members only, and adds wait for approval.
  `departments.approve`: approve those requests; with it, your own adds apply at once.
- `access.view/create/edit/delete`: see, make, change and delete roles and people's personal permissions.

`owner-ownership` holds: transferring ownership; making or removing admins (K7 role changes); ending the owner's
sessions; admin pairing codes. `owner-clinic-rules` holds: the K11 keys (including `clinic.access.*`), the Bot Builder
policy and templates (K20). `owner-backups` is **workspace** backup, restore and export (`/api/workspace-backup/*`);
the per-area Export column is an ordinary permission (§R).

#### A-3.2 Seeds (C6): `server/permissions/seed.ts`

Membership of the app roles is **derived, not stored** (D R1):
- Owner: `people.role = owner`. Admin: `people.role = admin`. Staff: `people.role = staff`.
- Head of department: named in any department's `managers` (`team-roles.ts:164-169`).
- A person's roles = their app role + Head (if they manage a department) + their clinic roles. The union applies.
- Sessions without a `people` row are not subjects (S-9).

`SEED` (`scope` after `@`; "everything" = every key, owner-only included, fixed):

| Area | Staff | Head of department (added to Staff or Admin) | Admin | Owner |
|---|---|---|---|---|
| bots | view, use @in | create, edit, approve @headed | view, create, edit, delete, approve, use @all | everything, fixed |
| bot-tools | — | — | view, edit, approve @all | ✓ |
| conversations | edit, delete, export @own | — | edit, delete, export @own | ✓ |
| rooms | view, edit, use @in | — | view, create, edit, delete, use @all | ✓ |
| knowledge | — | view, create, edit, delete, use @headed | view, create, edit, delete, use @all | ✓ |
| documents | view, create, export @in; delete @own | — | view, create, delete, export @all | ✓ |
| clinic-data | view, use @in | — | view, edit, export, use @all | ✓ |
| data-sources | — | — | view, create, edit, delete, approve @all | ✓ |
| routines | view @in; create, edit, delete, use @own | edit, delete, use @headed | view, create, edit, delete, use @all | ✓ |
| webhooks | view @in | — | view, create, edit, delete @all | ✓ |
| people | — | view, create @headed | view, create, edit @all | ✓ |
| departments | — | view, edit @headed (**no approve**: G4) | view, create, edit, delete, approve @all | ✓ |
| access | — | — | view, create, edit, delete @all (new power, §R) | ✓ |
| access-map | — | — | view, edit @all | ✓ |
| activity | — | — | view, export @all | ✓ |
| settings-* (8) | — | — | every action @all | ✓ |
| system | — | — | unlisted @all (fixed) | ✓ |
| owner-* | 🔒 | 🔒 | 🔒 (held while no owner is set: ownerAuthority, K6) | ✓ |

Platform admin: not a subject (S-9); `PLATFORM_ALLOW` only.

Who may edit each template (merged with §B-3.9): Owner: nobody (fixed). Admin: ownerAuthority only. Head and Staff:
holders of `access.edit`, under the guard rails, never a person who holds that template (Staff is held by every staff
member, so a staff member with `access.edit` cannot edit Staff), and adding to Head needs ownerAuthority while an admin
manages a department (S-10).

Where day one differs from today, on purpose: G2 (decision 11, routines) and G4 (decision 9, department adds). The
`access` area is new. Everything else must equal the oracle (§D-3.3).

Two deliberate equalities (kept): Staff `routines.view @in` keeps today's visibility. Staff `documents.*` follow the
threads the person reads.

#### A-3.3 Route and tool mapping (every route group) [from design_a §3.6, corrected]

Each row becomes one or more `ROUTE_ACCESS` entries (§B-3.6): `need` = the permission column; client rows whose handler branches on `ownerOrAdmin`, `auth.scopes` or `Principal.admin` declare `full`; rows marked content (thread messages, message files, attachments, files, evidence, export, events, published apps/pages, `memory/mine`) are `content: true` and never `full` (S-4). Rows in `adminsOnly` areas can elevate only app-role admins (S-2). "Seeded holders" must equal the oracle (§D-3.3).

Legend for holders: O = owner, A = admin, H = head, S = staff. `@x` is the scope. "gate" or "handler" says where the check runs.

| Route group (method path) | Permission | Today | Seeded holders |
|---|---|---|---|
| Public: static, `/api/auth/(email\|password\|oauth)/*`, `/api/auth/pair`, `/api/pair`, unauthenticated `GET /api/health`, `/api/brand` | `public` | before the gate (`index.ts:13300-13361`) | everyone |
| `GET /api/auth/session`, `POST /api/auth/(logout\|stream-ticket)`, `/api/notifications*`, `/api/inbox*`, `/api/needs-you`, `/api/today`, `/api/events`, `/api/me*`, `/api/presence/*`, `/api/phones/self*`, `GET /api/(health\|edition\|brand\|seats\|announcements\|updates/check\|workspace/banner)`, `POST /api/stop-line`, `PUT /api/bots/order`, `/api/features/notes*` | `self` | client (`request-auth.ts:340-365`, `:469-507`, `:515-517`, `:571`) | every signed-in person |
| Team Cloud own: `/api/team/(phones\|phone-pairing\|my-connections*\|people*)`, `/api/vault*`, `/api/team-move-in`, `/api/me/away-emails` | `self` (Team Cloud only) | client | not on a clinic |
| `GET /api/bots`, `GET /api/bots/:id`, `GET /api/team-map`, `PATCH /api/bots/:id` (personal fields), `POST /api/bots/:id/read` | `bots.view` gate, item bot | client + visibility | S@in H A O |
| `POST /api/bots/:id/(messages\|tasks\|tasks/:t/forks\|interrupt\|compact\|helper-followup\|setup-request)`, `DELETE/POST …/queue/*`, `/browser/*`, `/apps/:a/(rpc\|context)`, `/connector-cards/*`, `/sign-in-cards/*`, `/secret-cards/*`, `/memory/mine*`, `GET /api/threads/:id/(messages*\|job)`, `POST /api/bots/:id/messages/guarded` (service) | `bots.use` gate, item bot | client (`:367-435`) | S@in H A O |
| `POST /api/bots` | `bots.create` handler (scope from the body's section); SQL Agent template needs `data-sources.create` | handler `routes/bots-create.ts:108-121` | H@headed A O |
| `PATCH /api/bots/:id` (beyond personal fields), `PATCH /api/bots/:id/profile`, `/model`, `/skills` | `bots.edit` (fields in `HEAD_BOT_FIELDS`), otherwise `bot-tools.edit`; handler, item bot | `routes/bot-patch.ts:121-135`, `head-bots.ts` | H@headed (head fields) A O |
| `DELETE /api/bots/:id` | `bots.delete` handler | client, handler refuses off Team Cloud | A O |
| `POST /api/bots/:id/respond`, `/api/threads/:id/(respond\|undo)`, `/api/bursts/*`, `PATCH /api/bots/:id/cards/*`, `POST /always-allow` | answering needs `bots.use` (starter/readers, K16). Setup cards need `bots.approve` / `bot-tools.approve`. Standing grants need the approval cap | client + `index.ts:1229-1250` | as K16 |
| Bot tools: `/api/bots/:id/(computer\|folder\|permissions\|command-allowlist\|mcp-servers\|browser-sites\|access\|reports-to\|hosted-slack\|cloud-computer*\|local-computer)`, `PUT /api/bots/:id/access` | `bot-tools.view` (GET) / `bot-tools.edit`, item bot | admin, or level edit on Team Cloud | A O |
| `GET/POST /api/bots/:id/bot-api`, `POST …/bot-api/new-key`, `/api/webhooks*`, `/api/app-triggers*` | GET → `webhooks.view`; others → `webhooks.create/edit/delete` | GET client; writes admin (`index.ts:9836`) | view S@in; write A O |
| `POST /api/bots/:id/access-request` | `bots.view`, item bot (Team Cloud) | client | not on a clinic |
| Conversations: `POST/PATCH/DELETE /api/bots/:id/tasks/:t`, `…/title`, `…/edit`, `…/active-branch`, `…/start-fresh`, `…/people`, `…/share`, `GET /api/threads/:id/export` | `conversations.edit` / `.delete` / `.export`, starter only (K15) | client + `index.ts:1090` | S H A O (own) |
| Rooms: `GET` (through the visibility gate), `PATCH /api/groups/:id`, `POST /api/groups/:id/(messages\|tasks\|read\|interrupt\|queue*)` | `rooms.view` / `.edit` / `.use`, item room | client | S@in A@all |
| `POST /api/groups`, `DELETE /api/groups/:id`, `/api/groups/order`, room holds | `rooms.create` / `.delete` | `routes/groups.ts:56` admin on a clinic | A O |
| Knowledge: `GET/POST/PATCH/DELETE /api/bots/:id/knowledge*`, `/knowledge/(ask\|pdf\|enabled\|:h/original)`, `GET /api/knowledge-bases` | `knowledge.view/create/edit/delete/use`, handler, item bot | `routes/bot-knowledge.ts:179-185` | H@headed A O |
| Agent-platform knowledge spaces `/api/agent-platform/(knowledge-spaces\|libraries)*` | `knowledge.view/delete` @all; use = item `knowledge-space` (audience OR grant) | admin + audiences | A O; use per audience |
| Documents: `POST /api/attachments`, `/api/files`, `GET/DELETE /api/attachments/:n`, `…/messages/:m/(file\|image\|tool\|app*)`, `/api/threads/:id/evidence*`, `/api/published-apps*`, `/api/published-pages*` | `documents.view/create/delete/export` | client | S (in; delete own) A O |
| Clinic data: `GET /api/bots/:id/data`, `POST …/data/page`, `…/data/cards/*/image` | `clinic-data.view`, item bot, plus E-D1 | client (`data/routes.ts:151-176`) | S@in A O |
| `/api/bots/:id/data/*` writes, run and export | `clinic-data.edit` / `.export` | admin | A O |
| `POST /api/agent-platform/analytics/ask`, `/api/agent-platform/semantic/*` (member reads), `GET /api/agent-platform/me/*` | `clinic-data.use`; item mapping-set or api-tool | client; principal grants | S@in A O + audiences |
| `/api/sqlserver-connections*`, `/api/agent-platform/(sql/*\|tools*\|actions)`, `/api/data-room/*`, metadata proposals, value index | `data-sources.view/create/edit/delete/approve`; mapping-set `approve` = `data-sources.approve` | admin (`routes/sqlserver-connections.ts:97`, `routes/data-room.ts:14`) | A O |
| `POST /api/agent-platform/actions/:id/(approve\|reject)` | `self` (the requester; K: only the requester on a clinic, `host/agent-platform-host.ts:300-312`) | client | the requester |
| Routines: `GET /api/routines`, `POST /api/routines`, `PATCH/DELETE /api/routines/:id`, `POST …/:id/run`, `/api/routine-runs/*`, `GET /api/routines/wake` | `routines.view/create/edit/delete/use`, item routine; scope own = writer (`routineWriter`), or `bots.edit` on its bot (G2) | client, visibility only (`index.ts:15288-15350`) | S (view@in; rest own) H@headed A@all O |
| People: `GET/POST /api/people`, `PATCH /api/people/:id`, `POST …/password-reset`, `/api/clinic/support-notices*` | `people.view/create/edit` handler, item person; plus K7 | client, handler (`routes/people.ts:133-240`) | H@headed (view, create staff) A O |
| `POST /api/people/owner` | `owner-ownership.edit` + K7 transfer | client, handler | O |
| `POST /api/me/password` | `self` | client | everyone |
| Departments: `GET /api/teams/people`, `PUT/PATCH /api/teams/:d/people` | `departments.view/edit` handler, item department; managers/access need `departments.edit @all`; adds need `departments.approve` or become requests (G4) | client, handler (`routes/team-roles.ts:90-160`) | H@headed A O |
| `/api/sidebar-sections*` (create, rename, delete departments) | `departments.create/edit/delete` | admin | A O |
| New: `/api/access/requests*` (A13–A16) | `departments.edit` (own) / `departments.approve` | — | H (own requests) A O |
| New: `/api/access/(people\|roles)*` (A3–A12) | `access.view/create/edit/delete` (writes need a person session or local loopback, §B-3.11) | — | A O |
| New: `GET /api/access/me`, `GET /api/access/catalog` (A1, A2) | `self` | — | every clinic person |
| Access Map `/api/agent-platform/access-map*`, `/api/agent-platform/(teams\|people)*`, group managers (admin groups) | `access-map.view/edit` | admin (`routes/access-map.ts:34`) | A O |
| `GET/PUT /api/agent-platform/me/managed-groups*` | `self` + the group-manager list (per item, kept) | client | group managers |
| Activity: `GET /api/(admin-activity\|decisions)(.csv)?`, `/api/usage*`, `/api/bots/:id/activity`, `/api/threads/:id/events`, `GET /api/clinic/conversations` (existence only), `/api/agent-platform/audit`, `/api/computers/usage` | `activity.view`; `.csv` → `activity.export` | admin (`routes/status.ts:175-228`, `routes/clinic-conversations.ts:29`) | A O |
| Settings AI: `/api/instances/*`, `/api/cli-*`, `/api/decider/*`, `/api/speech/test`, `/api/tts` (config), `/api/images/*`, `/api/bot-defaults/avatar`, `/api/limit-resets*`, `/api/keys/test`, `/api/health/engines`, `/api/plan-usage` | `settings-ai.view/edit` | admin | A O |
| `POST /api/speech/transcribe`, `GET /api/tts/voices`, `POST /api/tts/(prepare\|speak)` | `bots.use` (no item) | client | S H A O |
| Settings bots: `/api/bot-defaults*`, `/api/bot-presets*`, `/api/org-library*`, `/api/team-library*`, `/api/skills-library*`, `/api/bot-moves*`, `/api/teams/import` | `settings-bots.view/edit` | admin | A O |
| Settings desktops: `/api/computers/*`, `/api/local-computer*`, `/api/browser-sites*`, `/api/browser-engine/install`, `/api/shared-computers*` (admin part), `/api/usb-phones*`, `/api/desktop-viewer/*`, `/api/desktop/*` | `settings-desktops.view/edit` | admin | A O |
| Settings connections: `/api/connectors*`, `/api/cloud-connections*`, `/api/logins*`, `/api/mcp/servers*`, `/api/email*`, `/api/postiz*`, `/api/x/*`, `/api/calendar-calls*`, `/api/team/connection-scopes` | `settings-connections.view/edit` | admin (`routes/email.ts:31`, `routes/postiz.ts:19`) | A O |
| Settings devices: `POST /api/auth/pairing` (client-scope codes), `GET/DELETE /api/auth/sessions*` | `settings-devices.view/create/delete` (`create` and `delete` are `adminsOnly`, S-2); admin-scope codes and the owner's sessions → `owner-ownership.edit` (K12) | admin, owner checks | A O |
| Settings server: `PATCH /api/config` (non-owner keys), `/api/settings/custom-domain`, `PUT/DELETE /api/workspace/banner`, `/api/updates/server`, `/api/time-zone`, `/api/places/*`, `/api/move/*`, `/api/sync/*` | `settings-server.view/edit`; owner keys (K11) → `owner-clinic-rules.edit` | admin; `configRefusal` | A O |
| `GET /api/config` | `self` (stripped for non-holders of `settings-server.view`, as today) | client | everyone |
| Settings data: `/api/attachment-storage*`, bulk delete, `/api/setup-import*`, `/api/cloud-send*` | `settings-data.view/edit` | admin | A O |
| Settings Bot Builder: `/api/agent-platform/(bots\|registry\|capability-types\|overview\|analytics/settings\|runs)*` | `settings-builder.view/edit`; publish → `settings-builder.approve`; builder policy/templates → `owner-clinic-rules.edit` (K20) | admin + principal | A O; policy O |
| Backups: `/api/workspace-backup/*` | `owner-backups.*` | owner (`index.ts:12543`) | O |
| Platform: `/api/platform/*` | `platform` (`PLATFORM_ALLOW`) | platform session (`routes/platform.ts:92`) | Platform admin |
| Turn calls `/api/internal/*`, `/api/testing/internal-capability` | `turn` (capability bearer); tool table below | handler | the turn |

Tools (`/api/internal/*`). Each is checked against the turn's proven person (`host/acting-person.ts`). A turn with nobody
proven behind it keeps today's rule (only General bots, `handoff-walls.ts:5-8`).

| Tool route | Permission of the person | Today |
|---|---|---|
| `internal/threads`, `post-to-thread`, `post-to-room`, `coordinate-bots`, `retry-thread`, `agents`, `rooms`, `room-targets` | `bots.use` on the target bot, or `rooms.use` on the room | G3 walls through `VisibleSet` |
| `internal/platform/*` (governed SQL, analytics, actions, delegation) | `clinic-data.use` + item mapping-set or api-tool; delegation `bots.use` on the target | authorizer audiences + `usable` |
| `internal/knowledge` (incl. `/api/internal/knowledge/search`) | `bots.use` on the turn's bot (S-5); spaces: their audience AND no personal deny | audiences |
| `internal/documents/*`, `attach-file` | `documents.create` | turn owns the thread |
| `internal/create-bot` | `bots.create` (scope from the department) | admin card |
| `internal/create-room`, `manage-room` | `rooms.create` / `rooms.edit` | admin |
| `profile-requests`, `model-requests`, `skills/stage` | a card; answered under `bots.approve` | K16 |
| `team-setup-requests`, `trigger-requests`, `connectors/request`, `mcp-servers` requests, `team-memory` | a card; answered under `bot-tools.approve` | K16 |
| `bot-deletion-requests` | a card; answered under `bots.delete` | admin |
| `memory*`, `session-read`, `session-search`, `request-credential`, `request-sign-in`, `voice-note`, `images`, `research`, `x` | none: the turn's own audience (K14) | unchanged |
| `computer*`, `browser/mcp`, `vm-exec`, `fill-login`, `phone/*`, `shared-computers` | none: they run as the bot, set up under `bot-tools.edit` | unchanged |

Refusal texts a tool returns to the model are b's (`ACCESS_TOOL_REFUSED`, `ACCESS_TOOL_UNPROVEN`, §B-3.8); a's
`permissions.toolRefusal` wording is cut. Neither names a bot, room or item the person cannot see.

Tool rows marked "none" (`memory*`, `session-read`, `session-search`, `request-credential`, …, and the computer
rows) are declared `tool: null` with their `why` (§B-3.6). `session-read` and `session-search` are covered by T-S1.

#### A-3.4 Catalog labels (en / ar)
Area and group labels: the table in A-3.1. Actions (`permissions.action.*`, also c's `access.action.*` reads these):
View/عرض, Create/إنشاء, Edit/تعديل, Delete/حذف, Export/تصدير, Print/طباعة, Approve/موافقة, Use/استخدام.

Scopes:
- `permissions.scope.all`: "Everywhere" / "في كل مكان"
- `permissions.scope.in`: "In their departments and General" / "في أقسامه والقسم العام"
- `permissions.scope.headed`: "In departments they head" / "في الأقسام التي يديرها"
- `permissions.scope.own`: "Only their own" / "ما يخصه فقط"

Role names: `roles.app.owner` Owner / المالك; `roles.app.admin` Admin / المسؤول; `roles.app.head` Head of department /
مدير القسم; `roles.app.staff` Staff / موظف.

Box-state words are c's (`access.legend.*`, §C-3.15); a's `permissions.state.*` keys are cut (one set of words).

Flag label: `permissions.flag.adminsOnly`: "Admins only for now" / "للمسؤولين فقط حاليًا"; help
`permissions.help.adminsOnly`: "This can run code on the server or hand over someone's account, so only admins can
have it until those parts are locked down." / "تتيح هذه الصلاحية تشغيل أوامر على الخادم أو تسلّم حساب شخص آخر، لذا تبقى
للمسؤولين فقط إلى أن تُؤمَّن هذه الأجزاء."

#### A-3.5 Python child
Phase 0 changes no Python code beyond one docstring line (§B-3.16). Node gates every forwarded group first. Slice 8
ports `catalog.ts`, `seed.ts`, `resolve.ts` and `guard.ts`, with `goldens/access-cases.json` (§2) as the shared
fixture (a's `tests/crosslang/` location is cut: one goldens folder).

### A-4. Tests (written first)

Catalog and seed (unit, `server/permissions/*.test.ts`):
1. Every catalog key parses; `can()` on an unknown key answers no and the test helper throws; areas, actions, scopes,
   items and flags match A-3.1 exactly (snapshot).
2. No key has `print` (Phase 0). Every owner-only area is `ownerOnly`; `system.unlisted` is `hidden` and absent from
   `GET /api/access/catalog`. The `adminsOnly` set equals S-2's list exactly.
3. Every area, action, scope, group and flag has an `en` and `ar` label and help text (key-parity test).
4. Static route coverage (with D T2/T4): every `/api/<segment>` prefix found in non-test server source matches at least
   one `ROUTE_ACCESS` entry; the count falling to `system.unlisted` is ratcheted down to 0.
5. Parity: for each `CLIENT_ALLOW` rule, the Staff seed plus `self` passes the gate; for each admin sample (one per
   A-3.3 row), the Staff seed is refused and the Admin seed passes. Only rows marked handler differ (their handler
   test covers them).
6. `SEED` equals the A-3.2 table exactly (snapshot = `goldens/seeded-roles.json`, D T7). An empty store means the
   seeds alone; reopening writes nothing.

The check:

7. Scopes: `in` covers General and member departments only; `headed` never covers General, a Chief or someone's own
   bot; `own` covers only routines the person created (S-7), and a pre-Phase-0 routine in their private chat; a room
   is covered only if every bot is, **without item allows** (S-6).
8. A personal deny beats a role grant: area-wide deny beats an item grant; item deny beats an area-wide scope. A
   malformed deny row applies area-wide (S-8).
9. Union: a clinic role's item grant (`bots.use` on a Finance bot) lets a Reception staff member see and use it;
   `VisibleSet.bot` and G3 hand-off walls agree; the Finance room stays hidden (S-6).
10. An item audience (knowledge space, mapping set) still admits as today; a person deny on that item removes it.
11. Off a clinic (desktop, Team Cloud fixtures), every converted call site answers as before (table-driven over the
    converted sites).

Guard rails (`permissions/guard.test.ts` and route e2e; merged with §B-4):

12. An admin cannot grant an owner-only key (403 `access_owner_only`), edit the Owner template (403
    `access_role_fixed`) or edit the Admin template (403 `access_owner_only`); the owner can do the last.
13. T-S1 (S-1).
14. A head given `access.edit` personally cannot give `bot-tools.edit` (403 `access_admins_only`), cannot give
    `rooms.view @all` (403 `access_above_own`), cannot add a person to a role holding more than they hold, cannot edit
    their own permissions (403 `access_self`) and cannot edit Head (403 `access_holds_role`).
15. An admin cannot change another admin's personal permissions or clinic roles (403 `access_owner_only`), nor add an
    allow to a clinic role an admin holds (S-10).
16. Bulk with one refused person writes nothing (`applied: false`, the refusal listed). Over `PEOPLE_MAX` people: 400
    `bad_change`.

Day-one parity (C6): the 18 files of §D-3.3 pass with no diff (except step 5d's named assertions).

New behaviour (decided):

17. G2: staff A cannot PATCH, DELETE or run staff B's shared routine on a bot both see (403
    `permission_denied`, `serverError.access.routine`); the creator can; the head of the bot's department can; an admin
    can. A pre-Phase-0 shared routine with no author: only the head and admins (S-7).
18. G4: a head's add answers 202 `approval_needed` and leaves membership unchanged until an admin approves; after
    approval the person sees the department's bots; deny leaves nothing; a second identical add returns the same
    pending request; a head's removal applies at once.
19. A head's `POST /api/people` creates the account in no department, with one pending request per department asked.

Editor and propagation:

20. Stale `version` → 409 `access_stale`, nothing written.
21. A grant removed from Staff disappears for every staff member on their next request; a personal allow or deny on
    one person survives the change.
22. Deleting a clinic role with members removes their membership and its grants, and writes one `role.delete` row
    with the member count; app roles answer 403 `access_role_fixed`.
23. Every write route appends the §B-3.12 row, with key lists and no secrets, and the `people` and `access` frames
    fire.
24. `GET /api/access/people/:id` as a head (no `access.view`) → 403 `access_forbidden`; as an admin it lists only
    items the admin sees, with the correct `state` and `sources` for role, personal-add, personal-remove, none, owner.

Personal grant end to end:

25. Staff Sara with a personal `activity.view @all` can `GET /api/admin-activity` (admin scope for that request only,
    viewer still `member`, S-3). Without it she gets 403 with today's body (S-11). No new sign-in is needed.
26. Staff Sara cannot be given `settings-ai.view` (403 `access_admins_only`); a stored row (written by hand into a
    test db) is ignored by `resolve()`.

Hygiene:

27. Ratchets (S-12): `scopes.includes("admin")` + `ownerOrAdmin(` outside an allowlist of Cloud-only and desktop-only
    files does not grow, and every remaining clinic-reachable read is either converted or wrapped in
    `allows(auth, key, item, legacy)`; the `session.scopes` read list is pinned.
28. `file-size-ratchet.test.ts` and `index-route-ratchet.test.ts` pass (`index.ts` never grows; S-7's move lowers it).
29. Frontend: the person page renders the five states and "—" for Print; RTL mirrors under `ar` (with §C-4).
30. `goldens/access-cases.json` (≥ 60 cases, incl. adminsOnly, owner-only, unproven work, platform, malformed deny)
    passes in Node. Slice 8 reuses it.

---

## B. Part b: store, resolution, the one check, the gate, guard rails, G4 and the API (C2, C3, C4)

### B-0. Corrections to design_b
1. Keys follow part A (§2): b's `access.*` stays; `departments.*`, `people.*`, `bots.*`, `routines.*`, `documents.create`
   stay; `data.view` → `clinic-data.view`, `data.export` → `clinic-data.export`, `tools.use` → `clinic-data.use` with
   item `api-tool`; item kinds `knowledge-space`, `mapping-set`, `api-tool` (b's `knowledge_space`, `mapping_set`,
   `tool`); stored scope `headed` (b's `departments`), and `in` is added (b had no member scope; Staff's seeds need it).
2. **`agents.edit` is cut.** `Principal.admin` stays the app role in Phase 0 (`host/clinic-principal.ts:46`)
   [verified]. It is consumed far beyond the Access Map: organization memory (`agent-platform/memory-gateway.ts:127`),
   stopping others' runs (`workflows.ts:379`), everyone's follow-ups (`actions.ts:293`), others' team-memory saves
   (`host/team-memory-saves.ts:85-90`), run ownership (`host/run-owner.ts:38-52`) [verified]. Making it grantable
   would hand other people's work to a grant. The areas whose routes need it are `adminsOnly` (S-2). Python's signed
   `isAdmin` = `isPlatformAdmin(auth, actor)` = post-gate admin scope AND app-role admin (`routes/agent-platform.ts:72`)
   [verified]: it can only fall, never rise.
3. Platform sessions take the legacy path (S-9); b's step 2 "platform → nobody" applies inside `resolve()` only.
4. Unproven work: S-5 (Staff template, no departments), not "Staff keys at `all`".
5. Viewer: S-3. b's §3.7 item 7 is replaced by S-3 + S-6.
6. Malformed deny rows apply area-wide (S-8).
7. Limits are owner-only settings (§2), not constants.
8. Guard rails: b's G1–G10 plus `access_admins_only` (S-2), S-10 (role held by an admin), `unknown_item` (a: never
   grant an item you cannot see), `bad_change` for a scope the area does not list.
9. Every client entry whose handler branches on `ownerOrAdmin`, `auth.scopes` **or `Principal.admin`** declares
   `full`; `content: true` entries never do (S-4).
10. `routine_authors` table added (S-7). Routine item check uses it.
11. Refusal bodies: S-11.
12. Access write routes need a person session, or local loopback with ownerAuthority (CLI-equivalent). Paired devices,
    script tokens and service loopback get 403 `access_forbidden`.

### B-1. Reference rules worth keeping [from design_b §1]

| # | Rule | Constant / where |
|---|---|---|
| K1 | Membership is read live, never frozen into a grant: "the principal's teams as they are now, never as they were when something was granted". | `server/agent-platform/principal.ts:29-33` `teamsOf` |
| K2 | Effective access is an intersection of independent checks, and nothing in the evaluator widens what any one allows. | `server/agent-platform/authorization.ts:1-3`, `invokable` `:77-80` (audience AND host `usable`) |
| K3 | Each denied item carries its own plain reason ("This person is not granted this mapping set."), not a bare false. | `server/agent-platform/authorization.ts:52-53,116-127` |
| K4 | A list offers only items the asker may use, so nobody learns of an item they cannot open. | `server/agent-platform/authorization.ts:82-92` (`delegation.scope === "accessible"`) |
| K5 | An id that is not live is refused on write unless it was already stored, and dropped from what is saved. | `server/agent-platform/teams.ts:16-24` `liveAudience` |
| K6 | Optimistic concurrency by revision: a save whose revision is not the stored one is refused with 409 and "Reload it before saving." | `server/agent-platform/builder-policy.ts:37` |
| K7 | One writer per store; a write that reaches the non-writer throws instead of becoming a second writer. | `server/agent-platform/db.ts:132-139` `PlatformStoreNotWriter` |
| K8 | SQLite with WAL, `busy_timeout = 5000`, `BEGIN IMMEDIATE`, file mode 0600; listeners hear of a write only after the outermost COMMIT; a failing listener never undoes the write. | `server/people-store.ts:171-179,184-198,209-228` |
| K9 | Rows are never deleted (except a platform admin's), so an id is never reused; ids are random (`u_` + 12 random bytes). | `server/people-store.ts:3,274` |
| K10 | Hard invariants as CHECK constraints and a partial unique index: one owner, the owner always active. | `server/people-store.ts:148,150` |
| K11 | The owner, or an admin while no owner is set, acts as the owner (`ownerAuthority`). | `server/host/people-host.ts:297-300`; `server/people-rules.ts:46-47` |
| K12 | Nobody changes their own role or status; only the owner changes an admin or makes one. | `server/people-rules.ts:78-80` (`self`, `owner_only`) |
| K13 | A change is applied to the department's people as they are now (removals first); a change that changes nothing saves nothing and tells nobody. | `server/team-roles.ts:109-127` |
| K14 | The route asks "may this person?" again after the body arrives. | `server/routes/team-roles.ts:114-115` |
| K15 | A damaged or unknown stored value fails closed (visibility: to admins only). | `server/bot-visibility.ts:66-71` `storedVisibility` |
| K16 | Cached visibility drops on a stamp, read at most once a second, or at once after `recheckStamp`. | `server/host/visibility-host.ts:88-105` |
| K17 | Admin activity is fire-and-forget NDJSON, redacted at write time, one row per change; readers accept any category string. | `server/admin-activity.ts:54-69`, `:291-296` |
| K18 | Default deny: a route not listed for the client scope is the admin's. | `server/request-auth.ts:338-339`, `requiredScope` `:574-581` |
| K19 | The hand-off wall asks one check at the moment of the hand-off, for the person the turn provably acts for; with nobody proven, only what a viewer with no person may use. | `server/host/handoff-walls.ts:44-54`, `NO_PERSON` `server/host/visibility-host.ts:58` |
| K20 | A disabled account and Clinicle support are nobody to the agent platform, whatever the audience. | `server/host/clinic-principal.ts:15-16,43-44`, `:99` |

### B-2. Flaws in the reference, and what we do instead [from design_b §2; F4 is cut (B-0 item 2)]

| # | Flaw | Instead |
|---|---|---|
| F1 | Group membership is a JSON array of emails in one column (`server/agent-platform/teams.ts:31,71-76`, `access_teams.members_json`): no index, no per-row history, keyed on an email that Slice 8 replaces with a username. | One row per (role, person id) in `permission_role_members`, keyed on the `people.id` that never changes (K9). |
| F2 | Audiences can only allow (`principal.ts:35-42`); a person can't be taken off a bot, a knowledge space or a mapping set that their group has. | Personal **deny** rows in `permission_grants`; a deny is the first thing `can()` reads after the fixed sets, so an untick always wins. |
| F3 | `audienceIncludes` grants an `everyone` audience before it refuses a `system` principal (`principal.ts:36-37`); the clinic patches this in the `usable` hook (`clinic-principal.ts:99`). | `can()` refuses a disabled, removed or platform person before reading any grant (step 1 of §B-3.3). |
| F5 | Schema is scattered: the group-manager table is created inside its store factory (`server/agent-platform/group-managers.ts:5-13`). | All permission tables in one `PERMISSIONS_SCHEMA` string executed by `createPeopleStore` with the existing `SCHEMA` (part d R2). |
| F6 | Two audit logs: the agent platform writes `audit_events` (`db.ts:332-344`), people changes write admin activity. | Permission changes go to admin activity only (category `people`, part d R9). |
| F7 | Team access folds department grants into each bot's stored sharing and keeps a ledger of what it added (`server/team-access.ts:1-8,60-72`): a second, derived copy of who may use a bot. | Nothing is folded. Role and personal bot grants are read live by the walls (§B-3.3 bots). |
| F8 | Route rules are path regexes mapped to a scope (`request-auth.ts:339`), with the real rule in each handler's `ownerOrAdmin` (25 sites): "who may" is nowhere in one place. | One declared table: every route names its permission (§B-3.6), and the gate turns the person's permissions into the scopes those handlers already read. |
| F9 | `team-roles.json` is a JSON file outside the `people.db` transaction, so a request's approval and the membership change can't commit together. | Approve writes `team-roles.json` first, then closes the request in `people.db`; the second write is idempotent on retry (K13: re-adding a member saves nothing) (§B-3.10). |

### B-3. Design

Facts b verified (kept): `CLIENT_ALLOW` has **167** rules, not about 110 (`request-auth.ts:339-572`); the scope check is
one line (`request-auth.ts:747`) after the `restricted` hook (`:745`); the forwarded Python principal signs
`auth.scopes` as given (`python-app/principal.ts:33-52`); `agent-platform.db` may have Python as its writer
(`agent-platform/db.ts:349-383`); every `people.db` write broadcasts `{ kind: "people" }` (`index.ts:12613`) and CLI
writes are polled through `PRAGMA data_version` every 2 s (`people-store.ts:26,199-200,349-354`).

#### B-3.1 The catalog contract this part uses
From `server/permissions/catalog.ts` (§A-3.1): `Action`, `Scope` (`all | in | headed | own`), `ItemKind`
(`bot | knowledge-space | mapping-set | api-tool`), `PermissionKey`, `PermissionDef { key, area, action, items?,
scopes, ownerOnly?, adminsOnly?, hidden? }`, `PERMISSIONS`, `RETIRED_PERMISSION_KEYS`, `SEED: Record<"admin" | "head" |
"staff", ReadonlyArray<{ key; scope }>>`, `DEFAULT_ROUTE_PERMISSION = "system.unlisted"`.

#### B-3.2 Storage
**Where.** `people.db`: Node's own store, 0600, transactional, polled for CLI writes, out of workspace backups
(`workspace-backup.ts:33,40-41`), the store Slice 8 ports. Not `agent-platform.db` (Python may be its writer).
Executed by `createPeopleStore` on the same `DatabaseSync`, right after `SCHEMA` (`people-store.ts:179`), so `index.ts`
gains no line.

**What is stored and what is not** (D R1, R3, R8):

| Fact | Single source |
|---|---|
| App role (owner / admin / staff, platform) | `people.role` (unchanged) |
| Who heads a department; who is in it | `team-roles.json` `managers`, `members` (unchanged) |
| What Owner holds | code: everything |
| What Admin, Head, Staff hold | code `SEED` + **new** deltas in `permission_grants` (subject role `admin`/`head`/`staff`) |
| Clinic roles, their permissions, their members | **new** `permission_roles`, `permission_grants`, `permission_role_members` |
| Personal ticks and unticks (area or item) | **new** `permission_grants` (subject person) |
| Bot visibility, sharing, department, published audience | `bots.json`, `team-roles.json`, `bot_publications` (unchanged) |
| Knowledge-space / mapping-set audiences | `audience_json` in `agent-platform.db` (unchanged; allows only there, G9) |
| Access teams | `access_teams` (unchanged, until Phase 4) |
| Heads' pending department additions (G4) | **new** `department_requests` |
| Who created a routine (G2) | **new** `routine_authors` (S-7) |

**Migration of existing data: none to convert.** With no rows the store means "today". Nothing is copied from
people.db roles, `team-roles.json`, bot sharing or `access_teams`; they are read live by the item checks. No existing
table, index, CHECK or meta row changes (D R2, T9).

**Tables** (`PERMISSIONS_SCHEMA` in `server/permissions/schema.ts`):

```sql
CREATE TABLE IF NOT EXISTS permission_roles (
  id          TEXT PRIMARY KEY CHECK (id GLOB 'r_*' AND length(id) = 18),   -- 'r_' + 12 random bytes base64url
  name        TEXT NOT NULL CHECK (length(trim(name)) BETWEEN 1 AND 60),
  description TEXT NOT NULL DEFAULT '' CHECK (length(description) <= 200),
  created_at  INTEGER NOT NULL,
  created_by  TEXT NOT NULL,                                                 -- people.id, or 'cli'
  updated_at  INTEGER NOT NULL,
  updated_by  TEXT NOT NULL,
  deleted_at  INTEGER                                                        -- NULL = live; ids never reused
);
CREATE UNIQUE INDEX IF NOT EXISTS permission_roles_name ON permission_roles(lower(trim(name))) WHERE deleted_at IS NULL;

CREATE TABLE IF NOT EXISTS permission_role_members (
  role_id   TEXT NOT NULL,                                                   -- a live permission_roles.id
  person_id TEXT NOT NULL,                                                   -- people.id (never platform)
  added_at  INTEGER NOT NULL,
  added_by  TEXT NOT NULL,
  PRIMARY KEY (role_id, person_id)
);
CREATE INDEX IF NOT EXISTS permission_role_members_person ON permission_role_members(person_id);

CREATE TABLE IF NOT EXISTS permission_grants (
  id           INTEGER PRIMARY KEY,
  subject_kind TEXT NOT NULL CHECK (subject_kind IN ('role','person')),
  subject_id   TEXT NOT NULL CHECK (length(subject_id) BETWEEN 1 AND 64),   -- 'admin'|'head'|'staff'|'r_…'|'u_…'
  permission   TEXT NOT NULL CHECK (length(permission) BETWEEN 3 AND 80),
  scope        TEXT NOT NULL DEFAULT 'all' CHECK (scope IN ('all','in','headed','own')),
  item_kind    TEXT CHECK (item_kind IN ('bot','knowledge-space','mapping-set','api-tool')),
  item_id      TEXT CHECK (item_id IS NULL OR length(item_id) BETWEEN 1 AND 128),
  effect       TEXT NOT NULL CHECK (effect IN ('allow','deny')),
  created_at   INTEGER NOT NULL,
  created_by   TEXT NOT NULL,
  CHECK ((item_kind IS NULL) = (item_id IS NULL)),
  CHECK (item_kind IS NULL OR scope = 'all'),
  -- a clinic role is stored whole: allows only; app roles store deltas on the code seed (allow or deny)
  CHECK (effect = 'allow' OR subject_kind = 'person' OR subject_id IN ('admin','head','staff')),
  -- knowledge-space / mapping-set allows live in their audience (G9): only a personal untick lives here
  CHECK (item_kind IS NULL OR item_kind NOT IN ('knowledge-space','mapping-set') OR (effect = 'deny' AND subject_kind = 'person'))
);
CREATE UNIQUE INDEX IF NOT EXISTS permission_grants_one
  ON permission_grants(subject_kind, subject_id, permission, ifnull(item_kind, ''), ifnull(item_id, ''));
CREATE INDEX IF NOT EXISTS permission_grants_item ON permission_grants(item_kind, item_id) WHERE item_kind IS NOT NULL;

CREATE TABLE IF NOT EXISTS department_requests (
  id           TEXT PRIMARY KEY CHECK (id GLOB 'dr_*'),
  department   TEXT NOT NULL CHECK (length(department) BETWEEN 1 AND 60),  -- never General ('')
  person_id    TEXT NOT NULL,
  requested_by TEXT NOT NULL,
  requested_at INTEGER NOT NULL,
  status       TEXT NOT NULL CHECK (status IN ('pending','approved','denied','withdrawn')),
  decided_by   TEXT,
  decided_at   INTEGER,
  CHECK ((status = 'pending') = (decided_at IS NULL))
);
CREATE UNIQUE INDEX IF NOT EXISTS department_requests_one ON department_requests(department, person_id) WHERE status = 'pending';
CREATE INDEX IF NOT EXISTS department_requests_status ON department_requests(status, requested_at);

CREATE TABLE IF NOT EXISTS routine_authors (
  routine_id TEXT PRIMARY KEY CHECK (length(routine_id) BETWEEN 1 AND 80),
  person_id  TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

INSERT OR IGNORE INTO people_meta (key, value) VALUES ('permissions_schema', '1');
INSERT OR IGNORE INTO people_meta (key, value) VALUES ('permissions_generation', '0');
```

Notes (kept from b, corrected):
- No `REFERENCES` (`people.db` runs without `PRAGMA foreign_keys`; enabling it changes existing tables, D R2). The store
  enforces links in code inside one transaction: deleting a role sets `deleted_at` and deletes its members and grants;
  rows naming a person who is gone are ignored by `resolve()` and dropped at the next write that touches the subject.
- A person row is never deleted (`people-store.ts:3,274`), so person grants never attach to a reused id.
- `permissions_generation` is bumped in the same transaction as every permission write (not routine authors or
  requests). One counter for the clinic (§R D7).
- `permissions_schema = 1`. A later layout change bumps it and follows the two-release rule (D K1). Keys in
  `RETIRED_PERMISSION_KEYS` are ignored on read and never written.
- Limits from settings (§2), each enforced in the store with 409 `limit_reached` `{ max }`: live clinic roles ≤
  `clinic.access.rolesMax`; grants per subject ≤ `clinic.access.grantsPerSubjectMax`; members per role ≤ `PEOPLE_MAX`
  (`people-store.ts:19`); pending requests ≤ `clinic.access.pendingRequestsMax`.

**Store API** (`server/permissions/store.ts`, made by `createPeopleStore`, reached as `people.permissions`):

```ts
export interface PermissionStore {
  generation(): number;
  roles(): PermissionRole[];                                         // live clinic roles
  role(id: string): PermissionRole | undefined;
  grantsOf(kind: "role" | "person", id: string): StoredGrant[];
  rolesOf(personId: string): string[];                               // clinic role ids
  membersOf(roleId: string): string[];
  /** One transaction: the change, the generation bump, then listeners. Throws PermissionStoreError. */
  write(expectGeneration: number, change: PermissionWrite, by: string): number;
  requests(filter: { status?: RequestStatus; requestedBy?: string }): DepartmentRequest[];
  request(id: string): DepartmentRequest | undefined;
  openRequest(input: { department: string; personId: string; by: string }): { request: DepartmentRequest; created: boolean };
  closeRequest(id: string, status: "approved" | "denied" | "withdrawn", by: string): DepartmentRequest;
  routineAuthor(routineId: string): string | undefined;              // people.id
  recordRoutineAuthor(routineId: string, personId: string): void;    // INSERT OR IGNORE
  forgetRoutineAuthor(routineId: string): void;
}
export type PermissionWrite =
  | { kind: "grants"; subject: Subject; set: Array<{ key: PermissionKey; scope: Scope; item?: ItemRef; effect: "allow" | "deny" | "clear" }> }
  | { kind: "members"; roleId: string; add: string[]; remove: string[] }
  | { kind: "role.create"; id: string; name: string; description: string; copyOf?: string }
  | { kind: "role.update"; id: string; name?: string; description?: string }
  | { kind: "role.delete"; id: string }
  | { kind: "batch"; writes: PermissionWrite[] };                    // bulk edit: all or nothing
```

`PermissionStoreError` codes: `access_stale`, `role_name_taken`, `role_name_invalid`, `unknown_role`, `limit_reached`.
The store checks shape only; guard rails (§B-3.9) run before `write` and again inside the transaction against the
fresh generation.

#### B-3.3 Resolution
**Facts** (`server/permissions/facts.ts`), built from live sources whenever the cache is empty:

```ts
export interface PersonFacts {
  id: string; email: string; status: "active" | "disabled";
  appRole: "platform" | "owner" | "admin" | "staff";       // people.role
  ownerAuthority: boolean;                                 // host/people-host.ts:297-300 (reads the role, never scopes) [verified]
  heads: readonly string[];                                // team-roles departmentsManagedBy
  departments: readonly string[];                          // team-roles departmentsOf (members)
  clinicRoles: readonly string[];                          // permission_role_members (live roles only)
}
```

**Item facts** (asked only when an item is given): a bot's department (`section`, `''` = General), whether it is a
Chief or someone's own bot (`head-bots.ts:20-23`); a routine's author (`routine_authors`, else `teamRoutines.home`) and
its bot (S-7); a tool's existence (`task_tools`); a room's member bots.

**Order** (`server/permissions/resolve.ts`, pure: `resolve(facts, grants, key, item?) → Decision`):

1. `key` unknown or retired → **no** (`unknown_permission`).
2. Person missing, disabled, or `appRole = platform` → **no** (`nobody`).
3. `ownerAuthority` → **yes** for every key, owner-only included (fixed).
4. Key is `ownerOnly` → **no** (`owner_only`); stored rows naming it are ignored.
5. Key is `hidden` (`system.unlisted`) → **yes** iff `appRole = admin` (fixed; no delta applies).
6. A personal **deny** on (key, item) or on (key, no item) → **no** (`removed`). A malformed deny counts as (key, no
   item) (S-8).
7. The roles held: the app role (`admin` or `staff`), `head` when `heads` is non-empty, each live clinic role. For an
   app role: `SEED[role]` + its stored allows − its stored denies (a role deny removes the key at every scope). For a
   clinic role: its stored allows. Then the person's own allows. Drop every `adminsOnly` allow unless
   `appRole = admin` (S-2). Result per key: a set of scopes and a set of granted items.
8. **No item asked:** **yes** if any scope or any item is held. `holdsAll(key)` (scope `all` held) is asked separately
   by the gate.
9. **Item asked**, by kind:
   - `bot` with `bots.view`/`bots.use`: area held **and** `VisibleSet.bot(id)` for this person's viewer (S-3: walls
     with allows and denies, AND visibility, AND audience). One check for the list, the visibility gate, governed tools
     and hand-offs.
   - `bot` with other keys (`bots.edit`, `bots.approve`, `knowledge.*`, `bot-tools.*`, `webhooks.*`): `all` held; or
     `headed` held and the bot's department is in `heads` and the bot is no Chief and nobody's own; or `in` held and
     the department is `''` or in `departments`; or an allow on this bot.
   - `room`: `rooms.*` at `all`; or `in` and every member bot is inside the department walls **without** item allows
     (S-6).
   - `routine`: `all` held; or `own` held and the author is this person; or `headed` held and the routine's bot is in
     `heads`; or `in` held and the routine's bot is inside the walls (view only); or `can(person, "bots.edit",
     routine's bot)` (decision 11: "the bot's editors").
   - `api-tool`: `all` held, or an allow on this tool.
   - `knowledge-space`, `mapping-set`: area held (`knowledge.use` / `clinic-data.use`) and no personal deny on the item;
     the audience is ANDed by the authorizer (`agent-platform/authorization.ts:116-127`) through its new `denied` hook.
   - `department` (for `departments.*`, `people.*`): `all` held, or `headed` held and the department is in `heads`.
     `person`: every department they are in (or are being added to) is one the actor heads, or `all` held.
   - anything else → **no** (`not_granted`).
10. Every **no** carries a `reason` (K3).

**Unproven work** (`resolve(null, …)`): S-5. The Staff template with no departments, no heads, no clinic roles and no
personal edits. Bots: `NO_PERSON` (General only).

#### B-3.4 Caching and invalidation

- `server/permissions/cache.ts`: `Map<personId, Resolved>` (the step-6 union per key, plus item allow/deny sets) and one
  `Resolved` for unproven work. Hot path: two Map lookups.
- Emptied whole on: `people.onChange` (every permission write and every people write, the CLI's included through
  `data_version`, K8), `teamRoles.onChange` (heads and members), and a bot change (`store.onChange`, for bot
  departments). No per-key invalidation: 179 people rebuild in well under a millisecond each.
- After emptying, the access host calls `forgetVisibility()` and `recheckStamp()` (`server/host/visibility-host.ts:103-105`)
  so every `VisibleSet` (walls with allows and denies) rebuilds at the next request (K16). The visibility stamp
  (`server/index.ts:1324`) gains `|${permissions.generation()}` on the same line.
- Sessions are not revoked on a permission change: the gate re-reads permissions on every request, so a removal applies
  to the next request of an open session. A live event stream already open is filtered per event by its viewer, which
  rebuilds (above).

#### B-3.5 The one check

`server/permissions/access-host.ts` (built inside `createPeopleHost`'s options on `server/index.ts:733`, late-bound
getters for `teamRoles`, `store` and `routines`, no new `index.ts` line):

```ts
export interface AccessHost {
  /** Area check (no item) or item check. `person` is a people.id; null is unproven work. */
  can(person: string | null, key: PermissionKey, item?: ItemRef): boolean;
  /** The same with the reason a refusal names (K3) and the sources the editor shows. */
  decide(person: string | null, key: PermissionKey, item?: ItemRef): Decision;
  /** Scope `all` held: the gate's elevation test. */
  holdsAll(person: string, key: PermissionKey): boolean;
  /** The session's person id on a clinic, or null for every non-person credential and the platform account (S-9). */
  personOf(auth: RequestAuth): string | null;
  /** For a request: can(personOf(auth), key, item); a non-person credential answers by today's rule given. */
  allows(auth: RequestAuth, key: PermissionKey, item: ItemRef | undefined, legacy: () => boolean): boolean;
  /** S-3: the viewer of a clinic person session (never from auth.scopes) and its walls. */
  viewerOf(personId: string): { kind: "all" | "member"; walls: ViewerWalls };
  /** The walls' item exceptions for a viewer's person (bots only); rooms ignore `allowed` (S-6). */
  botExceptions(personId: string): { allowed: ReadonlySet<string>; denied: ReadonlySet<string> };
  /** S-7: the author of a routine as a person key, for bot-access-gate's routineWriter dep. */
  routineAuthorKey(routineId: string): string | undefined;
  /** GET /api/access/me and the editor's effective view. */
  effective(person: string): EffectiveView;
  generation(): number;
  active(): boolean;                     // clinicPrincipals.active()
}
export type ItemRef = { kind: ItemKind | "routine" | "room"; id: string } | { kind: "department"; id: string } | { kind: "person"; id: string; departments?: string[] };
export interface Decision { allowed: boolean; reason?: ReasonCode; sources: Array<{ kind: "role"; roleId: string; scope: Scope } | { kind: "personal"; by: string; at: number }> }
export type ReasonCode = "unknown_permission" | "nobody" | "owner_only" | "removed" | "not_granted" | "not_in_your_departments" | "not_yours" | "not_shared";
```

`allows(auth, …, legacy)` is the one form handlers use: on a non-person credential it returns `legacy()` (today's
expression, kept verbatim at the call site), on a person session `can()`. That is how part d's oracle compares each
converted site (§D-3.3 layer 2).

`personOf` is the S-9 test. `can(null, …)` is unproven work (S-5). The visibility stamp (`index.ts:1324`) gains
`|${permissions.generation()}` on the same line; `viewerFor` (`host/visibility-host.ts:63`) asks `viewerOf` first for a
clinic person session (S-3), in place.
#### B-3.6 How routes declare their permission

**The table.** `server/permissions/routes.ts` exports `ROUTE_ACCESS`, one ordered list for every API route, and
`CLIENT_ALLOW` becomes a derived export of it (`ROUTE_ACCESS.filter((rule) => rule.client)`) so `requiredScope`, the
audit plan (part d R7) and every non-person credential keep today's classification from the same rows. The 167 rules
move from `request-auth.ts:339-572` into this file (pure move, part d K15) and gain their declarations.

```ts
export interface RouteAccess {
  methods: readonly string[];
  path: RegExp;
  /** Reachable with the client scope: today's CLIENT_ALLOW row, unchanged. */
  client?: true;
  feature?: keyof ScopeFeatures;
  /** What a person must hold to reach the route: a key, or "self" (every signed-in person: their own session,
   * notifications, inbox, password, events, health). A route without `client` needs it at scope `all`. */
  need: PermissionKey | "self";
  /** Holding this at scope `all` runs the request with the admin scope. Without `client`, `full` is `need`. Absent on a
   * client route: the session's own scopes, as today. */
  full?: PermissionKey;
  /** S-4: serves conversation content (messages, files, attachments, evidence, export, events, published apps/pages,
   * memory/mine). Never has `full`. */
  content?: true;
  /** /api/internal/* only: what the person a turn acts for must hold; null with `why` when none applies. */
  tool?: PermissionKey | null;
  why?: string;
}
export function routeAccess(method: string, path: string, features: ScopeFeatures): RouteAccess | null;
```

Rules for writing an entry: a client route whose handler branches on `ownerOrAdmin`, `auth.scopes` or
`Principal.admin` must declare `full`, unless it is `content` (S-4) (known today: notifications `routes/notifications.ts:36`, departments `routes/team-roles.ts:90`, people,
bot PATCH/create/delete, knowledge `routes/bot-knowledge.ts:182-184`, setup request `routes/setup-request.ts:44`,
tasks `routes/tasks.ts:297`, config GET, routines create/run `index.ts:15305,15314`, today, bot API). Method groups may
share an entry (`GET` → `view`, `POST` → `create`, `PATCH|PUT` → `edit`, `DELETE` → `delete` by default).

**The gate** (`server/permissions/gate.ts`, `routeDecision`, pure, the function part d's matrix calls):

```ts
export type RouteDecision =
  | { kind: "legacy" }                                            // not a clinic person session: request-auth.ts:747 as today
  | { kind: "allow"; scopes: readonly SessionScope[] }            // "admin" | "client": the scopes handlers will read
  | { kind: "refuse"; status: 403 | 503; code: "permission_denied" | "access_unavailable"; key?: PermissionKey };
export function routeDecision(facts: PersonFacts | null, resolved: Resolved | null, method: string, path: string, features: ScopeFeatures): RouteDecision;
```

1. Not a person session on an active clinic (`facts === null`, S-9) → `legacy`. The permission tables unreadable
   (`resolved === null` with facts) → `refuse` 503 `access_unavailable`, unless `facts.ownerAuthority` (S-8).
2. `entry = routeAccess(...) ?? { need: DEFAULT_ROUTE_PERMISSION }` (in test servers a fall to the default throws, S-8).
3. `need === "self"` → `allow` with the session's own scopes.
4. `client` entry: `can(need)` (any scope) else refuse `permission_denied`. Scopes: `["admin","client"]` when
   `full` is declared and `holdsAll(full)`; `["client"]` when `full` is declared and not held at `all`; else the
   session's own.
5. Admin entry (no `client`): `holdsAll(need)` → `["admin","client"]`, else refuse `permission_denied`.

Only scope `all` ever elevates. A department-scoped or item grant never gives the admin scope; the handler asks
`can()` with the item (§B-3.7), so a head never gets an admin's bot fields by holding `bots.edit` for their departments.
Elevation never changes the viewer (S-3: on a clinic person session `viewerFor` reads `viewerOf`, not the scopes), never
gives ownerAuthority (`host/people-host.ts:297-300` reads the role) [verified], never makes `Principal.admin` (B-0 item
2), and never applies to `content` routes (S-4). `adminsOnly` keys cannot be held by a non-admin (S-2). Test 34 and
T-S1 check that no elevation reads another person's private conversation.

**Wiring.** A new `ResolveOptions` member `access?(session, method, path): RouteDecision`. In `resolveRequestAuth`,
between `:745` and `:747`: on `refuse`, deny with the legacy body when the legacy rule also refuses, else
`{ ...userError("serverError.access.denied"), code }` (S-11); on `allow`,
skip `requiredScope` and return `auth.scopes = decision.scopes`; on `legacy`, today's lines. `index.ts:13344` passes
`access: peopleHost.routeAccess` on the same line. A staff member elevated for a route is still logged by the admin
audit, which classifies by route (part d R7).

**The test that fails on an undeclared route** (test 21): part d's route samples (`server/testing/permissions-legacy/route-samples.ts`)
are each matched against `ROUTE_ACCESS`; every sample must hit an entry whose `need` is a catalog key or `"self"`, and
every `/api/internal/*` sample must have `tool` set (a key or `null` with `why`). A ratchet number of undeclared samples
may only fall, and is 0 at the end of Phase 0 (part d T4). Every `need`, `full` and `tool` must be a key in
`PERMISSIONS` (test 22). No `content` entry has `full` (test 22b).

#### B-3.7 Handlers that ask `can()` in Phase 0 [from design_b §3.7, corrected]

Each keeps its legacy expression inside `allows(auth, key, item, legacy)` for non-person credentials. Seeded results
equal today (D T5); the exceptions are G2 and G4 only.

1. **Departments** (`routes/team-roles.ts:90-123`): `admin` = `allows(auth, "departments.edit", undefined, () =>
   ownerOrAdmin(auth))` with scope `all`; a manager = `can(person, "departments.edit", { kind: "department", id })`.
   Managers and the department's `access` stay `departments.edit @all`. G4 in §B-3.10.
2. **People** (`host/people-host.ts:320-329` `actorFor`): the app role stays the actor for owner, admin and platform
   (K7 is an identity rule, ported with Slice 8). The `head` actor is built when the person holds `people.create` at
   `headed` (seed: Head). `createRefusal` for a head also requires `can(person, "people.create", { kind: "person",
   departments })`. `people.view` gates `GET /api/people` (`routes/people.ts:133-141`): `all` → everyone, `headed` →
   their departments' people (today's filter). `people.edit` is `adminsOnly` (S-2), so rename, disable and reset stay
   with app-role admins and the owner, exactly as today; an admin unticked from `people.edit` is refused (403
   `permission_denied`).
3. **Head bot edits** (`host/people-host.ts:307-310` `headsBot`): `can(person, "bots.edit", { kind: "bot", id })`
   without `all`; the field list stays `HEAD_BOT_FIELDS` (`head-bots.ts:16`). `all` is the admin path (elevated scope,
   all fields; the fields beyond `HEAD_BOT_FIELDS` also need `bot-tools.edit`, which is `adminsOnly`).
4. **Approval cap** (`host/people-host.ts:311-318`): the owner/admin branch = app role admin/owner AND
   `holdsAll(person, "bot-tools.edit")` (ceiling); head branch = `can(person, "bots.edit", bot)` → `auto` within the
   ceiling; otherwise `null`. Seeded: identical.
5. **Routines (G2)** in `host/bot-access-gate.ts:67-77`, the per-writer check run on a clinic too (§D-3.6), with
   `routineWriter` from S-7: PATCH → `routines.edit`, DELETE → `routines.delete`, `POST …/run` → `routines.use`, each
   with item `{ kind: "routine", id }`. Refusal: 403 `{ ...userError("serverError.access.routine"), code:
   "permission_denied" }`. `GET /api/routines` keeps today's visibility filter (`routines.view @in` = the bots you
   see). Seeds: Staff `own`, Head `headed`, Admin `all`.
6. **Agent platform** (`host/clinic-principal.ts:42-55`): `Principal.admin` **unchanged** (app role, B-0 item 2).
   `AuthorizationSources` gains `denied?(principal, kind, id): boolean` (personal untick), asked in
   `agent-platform/authorization.ts` at the knowledge-space (`:118-119`), mapping-set (`:125-127`) and tool
   (`:139-142`) decisions before the audience; deny reason "Removed for this person." The tool decision also needs
   `can(person, "clinic-data.use", { kind: "api-tool", id })`.
7. **Walls and viewer**: S-3 and S-6. `departmentWalls` (`host/visibility-host.ts:41-52`) takes `departments`,
   `allDepartments`, `allowed`, `denied` from `access.viewerOf(person)`; `VisibleSet` gains `denied` before the `all`
   short-circuit, `allowed` in `insideWalls` for bots only, and `everything` false while a denial exists. Wired on
   `index.ts:1325` in place. `viewerOfPrincipal` (`host/clinic-principal.ts:84-90`), which the governed tools' `usable`
   hook uses, gives `kind: "all"` from `principal.admin` [verified]; on an active clinic it asks `access.viewerOf(person)`
   instead, so an admin's bot deny also holds in governed tools and hand-offs.
8. **Owner-only sites** (`ownerAuthority`, 9 sites; `configRefusal` `host/people-host.ts:419-438`): unchanged in
   behaviour; each is mapped to its `owner-*` key in `ROUTE_ACCESS` / the golden so the editor's lock rows are
   generated from the same list (D T5 owner sites).
9. **The other `ownerOrAdmin` sites reachable on a clinic** (a's T27 list): each becomes
   `allows(auth, <the A-3.3 key>, item?, () => <today's expression>)`, one commit per area group, with its oracle
   block (D T5).

#### B-3.8 Agent tool calls and hand-offs

- **The person:** `handoffWalls.asker(threadId, generation)` (`server/host/handoff-walls.ts:95-97`, G3's requester from
  `acting-person.ts`). The access host takes it as is; null is unproven work (S-5).
- **Hand-offs:** no new code. `admits` asks `clinicBotUse` over `VisibleSet` (`handoff-walls.ts:45-50`), and the walls
  now carry the allows and denies (S-3); a hand-off into a room also needs `group(room)` for the asker (S-6): one check for the bot list, the visibility gate, governed tools and
  hand-offs.
- **Tool routes:** each `/api/internal/*` factory that declares a `tool` key gets a dep
  `toolRefusal(capability: { threadId: string; generation?: string }, key: PermissionKey, item?: ItemRef): string | null`
  and calls it first. Phase 0 non-null declarations (all verified paths):
  `/api/internal/documents/*` (`server/routes/documents-tools.ts`) → `documents.create`;
  `/api/internal/data/mcp` (`server/data/rpc.ts`) → `clinic-data.view`, and its export tool → `clinic-data.export`;
  `/api/internal/knowledge/search` (`server/routes/knowledge-search.ts`) → `bots.use` with item = the turn's bot (S-5:
  not `knowledge.use`, which Staff do not hold); knowledge spaces inside it through the authorizer's audience + `denied`;
  `/api/internal/platform/mcp` (`server/routes/agent-platform-internal.ts`) → the authorizer's items (mapping sets, knowledge
  spaces, delegation) with the asker as principal (`server/host/agent-platform-host.ts:230-234`), plus
  `clinic-data.use` for SQL/analytics tools and `clinic-data.use` with item `api-tool` on `request_action`.
  Every other internal route: `tool: null` with its `why`. The deps are passed on the existing factory lines.
- **Exact refusal texts** (`server/permissions/tool-words.ts`; the tool returns them as its result, like G3's):
  - `ACCESS_TOOL_REFUSED`: "The person you are working for doesn't have permission to do this here, so nothing was done.
    Tell them in one plain sentence: \"I can't do that for you: your permissions don't include it. An admin can change
    them in People.\" Don't try another way, and never use computer control to get around this."
  - `ACCESS_TOOL_UNPROVEN`: "No person's own request is behind this work, so it may do only what every staff member may,
    and this is not among that. Nothing was done. Say so plainly, and never use computer control to get around this."
  - No new system-prompt line: a refused tool explains itself, and the roster is already narrowed (G3).

With nobody proven, `toolRefusal` evaluates the Staff template with no departments (S-5): on seeded data every tool
that works for a routine today still works (test 29). Each `tool: null` entry's `why` is one of: "runs as the bot
(set up under bot-tools.edit)", "the turn's own audience (K14)", "a card answered by a person under <key>".

#### B-3.9 Write path and guard rails (C4) [merged: a §3.5, b §3.9, the critic's S-2/S-10]

`server/permissions/guard.ts`, pure: `writeRefusal(editor: PersonFacts & Resolved, target, change): GuardRefusal |
null`. "Held by the editor" always means the editor's **effective** set (after their own denies, without
`adminsOnly` keys they cannot hold). Checked in this order, after the body is read and again inside the store
transaction against the fresh generation (K14). Bulk runs it per person.

| # | Rule | Code (status) |
|---|---|---|
| G1 | The editor is a clinic person session (or local loopback with ownerAuthority) and holds the route's key: `access.view` (read), `access.edit` (change a person or a role), `access.create`, `access.delete`. | `access_forbidden` (403) |
| G2 | Nobody changes their own roles or personal permissions, raising or lowering. | `access_self` (403) |
| G3 | A role the editor holds (app role, Head when they manage a department, a clinic role) is not theirs to edit. The Owner role is fixed. Owner/Admin/Staff/Head **membership** comes from People and Departments, never from here. | `access_holds_role` (403), `access_role_fixed` (403) |
| G4 | The owner's permissions and roles are not editable. An admin's personal permissions and clinic-role memberships, and the Admin template, only with ownerAuthority (K7, `people-rules.ts:80`). | `access_role_fixed` (403) / `access_owner_only` (403) |
| G5 | An owner-only or hidden key is never written to any subject. | `access_owner_only` (403) |
| G6 | Every **allow** written (role or person, area or item) must be held by the editor at least as widely: scope `all` covers any scope or item; otherwise only the same item allow. A scoped allow (`in`, `headed`, `own`) needs the editor to hold the key at `all` (a relative scope would mean other departments than the editor's). Adding someone to a clinic role, or `copyOf`, needs every allow of that role held so. Denies and clears need only G1. | `access_above_own` (403) |
| G6a | **[fix, S-2]** An `adminsOnly` allow to anyone whose app role is not admin, or to Staff, Head or a clinic role. | `access_admins_only` (403) |
| G6b | **[fix, S-10]** Adding an allow to a role any active admin holds needs ownerAuthority. | `access_owner_only` (403, errorKey `serverError.access.adminHolds`) |
| G6c | **[a]** The scope is one the area lists, the item kind one the action lists. | `bad_change` (400) |
| G6d | **[a]** An item that does not exist or that the editor cannot see (bots: the editor's `VisibleSet`). The refusal never names it. | `unknown_item` (404) |
| G7 | No key reads another person's private conversation (A-4 test 2, T-S1); `server/audience.ts` is not routed through `can()`. | — |
| G8 | A write may not leave the clinic with no active holder of `access.edit` while no owner is set (§D-3.5). | `last_role_editor` (409) |
| G9 | An allow on a knowledge space or mapping set is refused here; it is given on the item's audience (Access Map), whose own approval rules apply (D R8). | `audience_item` (409) |
| G10 | The platform account is never a member or a subject; a person who is gone is not either. | `person_not_found` (404) |

#### B-3.10 Heads' department changes (G4)

Expressed as permissions: `departments.edit` lets you ask; it takes effect at once only with `departments.approve` for
that department. Seeds: Head `departments.edit` at `headed`, no `departments.approve` (part c F4); Admin both at
`all`. A clinic that gives a role `departments.approve` at scope `headed` lets those heads add at once.

- `PATCH /api/teams/:d/people` (part c A17): removals as today (decision 9 names additions only, §R); each
  `add.members` entry the caller may not approve becomes `openRequest` → **202** `{ request, code: "approval_needed" }`
  (one add per PATCH from the UI, part c K2; several adds give `{ requests: [...] }`). An add already pending returns that
  request. A head's `POST /api/people` with departments creates the account and opens one request per department;
  the account starts in no department (§R).
- Approve (A14): checks G1 (`departments.approve` for the department), not the requester (`request_own`), the request
  pending (`request_closed`), the person active (`person_inactive`), the department still there (else the request is
  closed `withdrawn`, 409 `request_closed`). Then `teamRoles.change(department, { add: { members: [email] } })`
  (`server/team-roles.ts:112`), then `closeRequest(..., "approved")`, then the admin-activity rows
  `team.update` (existing) and `department.request.approve`. A failed `team-roles.json` write leaves the
  request pending; a failed close is retried by the next approve, which re-adds nothing (K13).
- Deny (A15) closes it `denied`; withdraw (A16, the requester) closes it `withdrawn`.
- Lazy tidy, no job: listing closes as `withdrawn` (by `system`) any pending request whose person is disabled or whose
  department no longer exists; a department rename (`server/host/team-roles-host.ts`) renames its pending requests in
  the same listener.

#### B-3.11 Routes

All in `server/routes/access.ts` (`createAccessRoutes`, built inside the `createPeopleRoutes` push at
`server/index.ts:12610`, same line), all declared in `ROUTE_ACCESS` as client routes with the `need` shown. Off a
clinic every one answers 404 `no_people`. Every refusal is `{ error, errorKey, errorParams?, code }`; `version` is the
`permissions_generation` as a string. Bodies are read with `readBody(req, 128_000)`; a body that fails its zod schema
is 400 `bad_change`.

| # | Method, path | Need | Body → answer | Errors |
|---|---|---|---|---|
| A1 | `GET /api/access/catalog` | self | → `{ actions, areas }` (part a labels) | 404 `no_people` |
| A2 | `GET /api/access/me` | self | → `PersonAccess` of the caller (`editable: false`, `readOnlyReason: "self"`) | 404 |
| A3 | `GET /api/access/people/:id` | `access.view` | → `PersonAccess` | 403 `access_forbidden`; 404 `person_not_found` |
| A4 | `PATCH /api/access/people/:id` | `access.edit` | `{ version, roles?: { add?, remove? }, boxes?: BoxChange[] }` → `PersonAccess` | 400 `bad_change`; 403 `access_forbidden`, `access_self`, `access_above_own`, `access_owner_only`, `access_role_fixed`; 404 `person_not_found`, `unknown_item`, `unknown_role`; 409 `access_stale` (body: fresh `PersonAccess`), `audience_item`, `last_role_editor`, `limit_reached` |
| A5 | `POST /api/access/people/bulk` | `access.edit` | `{ people: id[] (1..PEOPLE_MAX), change: BulkChange, dryRun?: true, expect?: id[] }` → `{ results: BulkResult[], applied }`; applied only when no result is `refused` (one `batch` write) | 400; 409 `access_stale` (fresh `results`) |
| A6 | `GET /api/access/roles` | `access.view` | → `{ roles: RoleSummary[] }` (Owner fixed, Admin, Head, Staff, then clinic roles) | 403 |
| A7 | `GET /api/access/roles/:id` | `access.view` | → `RoleDetail` | 403; 404 `unknown_role` |
| A8 | `POST /api/access/roles` | `access.create` | `{ name, description?, copyOf? }` → 201 `RoleDetail` (a copy is checked by G6) | 400 `role_name_invalid`; 403 `access_forbidden`, `access_above_own`; 409 `role_name_taken`, `limit_reached` |
| A9 | `PATCH /api/access/roles/:id` | `access.edit` | `{ version, name?, description?, boxes? }` → `RoleDetail` (app roles: boxes only) | 400; 403 `access_role_fixed`, `access_holds_role`, `access_above_own`, `access_owner_only`; 409 `access_stale`, `role_name_taken`, `audience_item`, `last_role_editor` |
| A10 | `DELETE /api/access/roles/:id` | `access.delete` | → 204 | 403 `access_role_fixed`, `access_holds_role`; 404; 409 `last_role_editor` |
| A11 | `GET /api/access/roles/:id/people` | `access.view` | → `{ people: RolePerson[] }` | 403; 404 |
| A12 | `GET /api/access/roles/:id/history?before=<iso>` | `access.view` | → `{ entries, more }`, 50 per page, admin activity rows whose target is this role | 403; 404 |
| A13 | `GET /api/access/requests` | `departments.edit` (own requests) or `departments.approve` (all pending in their scope) | → `{ requests: DepartmentRequest[] }` | 403 |
| A14 | `POST /api/access/requests/:id/approve` | `departments.approve` | → `{ request, team }` | 403 `access_forbidden`, `request_own`; 404 `request_not_found`; 409 `request_closed`, `person_inactive` |
| A15 | `POST /api/access/requests/:id/deny` | `departments.approve` | → `{ request }` | 403; 404; 409 `request_closed` |
| A16 | `DELETE /api/access/requests/:id` | the requester | → 204 | 403; 404; 409 `request_closed` |
| A17 | `PATCH /api/teams/:d/people` (changed) | as today | head add → 202 `{ request, code: "approval_needed" }` | as today |

Every write route (A4, A5, A8, A9, A10) may also answer the §B-3.9 codes the table does not list: 403
`access_admins_only`, 400 `bad_change` (G6c), 404 `unknown_item` (G6d), 409 `limit_reached`. A10 on a clinic role with
members is allowed: its members and grants go with it in one transaction, and the `role.delete` row records the member
count (c's dialog; a's `role_has_people` refusal is cut, §R). Writes need a person session or local loopback with
ownerAuthority (B-0 item 12).

`BoxChange` is `{ area, item?, action, set, scope? }` [fix: c's type had no scope, so a role's `in`/`headed`/`own`
grant could not be expressed]. `scope` is required for `add` on an item-less box of an area that lists more than one
scope, else 400 `bad_change`; it must be listed by the area (G6c). It maps to grants: `{ area, item?, action, set }` → key `${area}.${action}`, item `{ kind: area's itemKind, id }`;
on a person `add` = allow (or clear a deny), `remove` = deny (or clear an allow), `clear` = delete the row; on an app
role the same as deltas on the seed; on a clinic role `add`/`remove` = insert/delete an allow.
#### B-3.12 Audit rows

Admin activity, category `people` (part d R9), written by the route after the store commits, `actor` from
`decisionActorFor(auth)`, values as key lists (never names of conversations or data):

| Action | Target | `changed` / `before` / `after` |
|---|---|---|
| `role.create` | `{ kind: "role", id, name }` | `after: { name, copyOf? }` |
| `role.update` | role | `changed: ["name" \| "description" \| "permissions"]`, `before`/`after: { added: ["bots.use@in", "clinic-data.use@api-tool:t_x"], removed: [...], denied: [...] }` (app roles: their deltas) |
| `role.delete` | role | `before: { name, people: <count> }` |
| `person.roles.update` | `{ kind: "person", id, name: email }` | `after: { added: [roleId], removed: [roleId] }` |
| `person.permissions.update` | person | `before`/`after: { allow: [...], deny: [...] }` (that person's changed rows only) |
| `person.permissions.bulk` | person (one row each) | as above plus `after.bulk: <id>` |
| `department.request.create\|approve\|deny\|withdraw` | `{ kind: "department", id, name }` | `after: { person: email, request: id }` |

Every row has `actor` (who), `target` (whom), and `before`/`after` as key lists with scope and item id (no item names,
no conversation names, no data, no passwords, no session ids). App-role template edits use target `{ kind: "role",
id: "admin" | "head" | "staff", name }`. A refused write is not logged (nothing changed); refusal logging is P3's
(support log). Writes the gate elevated a staff member for are also logged by the existing admin audit, which
classifies by route (D R7).

#### B-3.13 Events

- Every store write is a `people.db` commit, so the existing `{ kind: "people" }` frame fires (`server/index.ts:12613`).
- Added on the same listener: `{ kind: "access" }` (§C-3.12), with **no ids** (the frame goes to every session;
  ids of whom an admin changed are not staff's business). The UI re-reads what it shows.
- `{ kind: "access.requests" }` after `openRequest` / `closeRequest`, also without ids.

#### B-3.14 Strings (en, ar)

`server/user-errors.ts` keys (en) and `fe/desktop/src/locales/ar.json`:

| Key | en | ar |
|---|---|---|
| `serverError.access.denied` | Your permissions don't include this. An admin can change them in People. | صلاحياتك لا تشمل هذا. يمكن لأحد المسؤولين تغييرها من «الأشخاص». |
| `serverError.access.unavailable` | Permissions can't be read right now. Try again in a moment, or ask the owner. | تعذّرت قراءة الصلاحيات الآن. أعد المحاولة بعد قليل أو تواصل مع المالك. |
| `serverError.access.forbidden` | Only someone who manages permissions can do this. | لا يقوم بهذا إلا من يدير الصلاحيات. |
| `serverError.access.self` | You can't change your own roles or permissions. | لا يمكن تغيير أدوارك أو صلاحياتك بنفسك. |
| `serverError.access.holdsRole` | You hold this role, so you can't change it. Ask the owner. | هذا الدور من أدوارك، فلا يمكنك تغييره. تواصل مع المالك. |
| `serverError.access.roleFixed` | This role is set by the app and can't be changed here. | هذا الدور يحدده التطبيق ولا يمكن تغييره هنا. |
| `serverError.access.ownerOnly` | Only the owner has this, and it can't be given to anyone else. | هذه للمالك وحده، ولا يمكن منحها لأي شخص آخر. |
| `serverError.access.aboveOwn` | You can only give permissions you have yourself. | يمكنك منح الصلاحيات التي لديك فقط. |
| `serverError.access.stale` | Someone changed permissions while you were editing. Reload to see their change. | غيّر شخص آخر الصلاحيات أثناء تعديلك. أعد التحميل لرؤية التغيير. |
| `serverError.access.audienceItem` | {item} is shared from its own settings. Change who can use it on the Access Map. | تتم مشاركة {item} من إعداداته الخاصة. غيّر من يستخدمه من «خريطة الوصول». |
| `serverError.access.lastEditor` | This would leave nobody who can manage permissions. | سيؤدي هذا إلى عدم بقاء أي شخص يدير الصلاحيات. |
| `serverError.access.limit` | This is more than a clinic can hold ({max}). | هذا أكثر مما تتسع له العيادة ({max}). |
| `serverError.access.roleNameTaken` | There is already a role called {name}. | يوجد دور باسم «{name}» بالفعل. |
| `serverError.access.roleNameInvalid` | Give the role a name of up to 60 characters. | اكتب اسمًا للدور لا يزيد على 60 حرفًا. |
| `serverError.access.routine` | Only the routine's creator, the bot's editors or an admin can change or run this routine. | لا يغيّر هذه المهمة المجدولة أو يشغّلها إلا من أنشأها أو محررو الوكيل أو أحد المسؤولين. |
| `serverError.access.requestClosed` | This request was already answered or withdrawn. | تمت الإجابة عن هذا الطلب أو سحبه بالفعل. |
| `serverError.access.requestOwn` | Someone else must approve your own request. | يجب أن يوافق شخص آخر على طلبك. |
| `serverError.access.personInactive` | This account is disabled, so it can't join a department. | هذا الحساب معطّل، فلا يمكن إضافته إلى قسم. |
| `serverError.access.approvalNeeded` | Waiting for an admin to approve adding {person} to {department}. | بانتظار موافقة أحد المسؤولين على إضافة {person} إلى {department}. |

| `serverError.access.adminsOnly` **[fix]** | Only admins can have this for now: it can run code on the server or hand over someone's account. | هذه الصلاحية للمسؤولين فقط حاليًا، لأنها تتيح تشغيل أوامر على الخادم أو تسلّم حساب شخص آخر. |
| `serverError.access.adminHolds` **[fix]** | An admin holds this role, so only the owner can add permissions to it. | يملك أحد المسؤولين هذا الدور، لذا لا يضيف إليه صلاحيات إلا المالك. |
| `serverError.access.unknownItem` | That item no longer exists. | لم يعد هذا العنصر موجودًا. |
| `serverError.access.unknownRole` | That role no longer exists. | لم يعد هذا الدور موجودًا. |
| `serverError.access.badChange` | This change isn't possible for this permission. | لا يمكن إجراء هذا التغيير على هذه الصلاحية. |
| `serverError.access.requestNotFound` | No such request. | لا يوجد طلب كهذا. |

(Placeholders stand alone, never joined to an Arabic letter, part c K14. Part c owns the screen strings.)

#### B-3.15 Jobs and settings
- Jobs: none. Requests have no lifetime; stale ones close lazily (§B-3.10).
- Settings: the three `clinic.access.*` limits of §2 (owner-only through the existing `clinic.*` rule in
  `configRefusal`). Read through `getConfig` at each write; no restart needed.

#### B-3.16 The Python child

**Now (Phase 0): no Python code change** (D R10); one docstring line in `core/principal.py`. Because:
- every request reaches Python only past Node's gate, so the `ROUTE_ACCESS` entries for the Python-served groups
  (`/api/features/notes`, the report groups) decide first;
- the signed principal carries the gate's effective scopes for **this request** (`server/python-app/principal.ts:33-52`),
  so `has_admin_scope` (`be/app/src/clinicle_app/core/principal.py:73`) means "this request runs with the admin scope":
  true for a person elevated on that route (S-2 limits who), false for an admin unticked on a route that declares
  `full`, and unchanged (the session's scopes) on client routes without `full` and on `self` routes. The docstring line
  says exactly this;
- `isAdmin` in platform reads stays `isPlatformAdmin(auth, actor)` = post-gate admin scope AND app-role admin
  (`routes/agent-platform.ts:72`, `python-app/platform-read.ts:90`) [verified]: no code change, and it can only fall
  for an unticked admin, never rise for a staff member. `/v1/kb-rights` follows the converted knowledge handler checks.
- Audiences are unchanged in shape (no role ids in them in Phase 0, G9), so Python's readers of `access_teams` and
  audiences (`be/app/src/clinicle_app/agentplatform/reads.py:314,395,455`) stay at parity.

**Slice 8 (the signed header).** A new optional claim, signed with the rest:

```ts
access?: {
  v: 1;
  generation: number;                              // permissions_generation when signed
  person: string;                                  // people.id
  ownerAuthority: boolean;
  held: Record<PermissionKey, Scope[]>;            // after deltas and personal denies of area grants
  appRole: "owner" | "admin" | "staff";            // identity (people.role), for K7-style rules
  heads: string[];                                 // managed departments
  departments: string[];                           // member departments
  viewer: "all" | "member";                        // S-3, so Python never derives it from scopes
}
```
Item questions stay host-socket questions: `POST /v1/can { person, key, item } → { allowed, reason }`, so Python holds no
copy of the walls. The pure `resolve.ts` is the module Slice 8 ports, with a crosslang parity test over the same JSON
fixtures (`goldens/access-cases.json`) and part d's golden. **Recommendation to the migration team** (§D-3.8 asks to
agree before Slice 8): carry this claim **and** keep `scopes` as the per-request elevation, so Python never re-derives
a decision Node made, and no Python route reads `has_admin_scope` for anything beyond its own route's area.

#### B-3.17 Frontend (this part's share)

Part c designs the screens; this part supplies `be/ai/shared/access.ts` (part c's wire types, verbatim), the routes
above, and `PersonAccess.boxes` computed server-side (`mayChange` and `code` from §B-3.9, so the client copies no rule,
part c F6). `fe/desktop/src/lib/viewer.ts` gains `can(key)` from A2 (part d step 7a). `DepartmentPeopleSection` handles
202 `approval_needed` (part c F13).

#### B-3.18 Modules and the `index.ts` budget

New, each under 400 lines: `server/permissions/{schema,store,facts,resolve,cache,access-host,routes,gate,guard,requests,tool-words}.ts`,
`server/routes/access.ts`, `be/ai/shared/access.ts`. Changed in place: `server/people-store.ts` (exec the schema, expose
`permissions`), `server/request-auth.ts` (rules move out, the `access` hook), `server/host/people-host.ts`,
`server/host/visibility-host.ts`, `server/bot-visibility.ts`, `server/host/bot-access-gate.ts`,
`server/host/clinic-principal.ts` (`viewerOfPrincipal` only, S-3), `server/agent-platform/authorization.ts`,
`server/routes/team-roles.ts`, `server/routes/people.ts`, the four internal tool factories, and the new
`server/routes/routines.ts` (S-7 pure move, then the author record). `index.ts`: net ≤ 0 lines; edits only inside
lines 733, 1324-1326, 12610, 13344, the internal factories' existing lines, and the routines block's removal (D K13,
K14).

### B-4. Tests [from design_b §4, corrected; numbers kept]

Store and schema:
1. A fresh `people.db` gets the five tables, both meta rows and no grant rows; an older file (people only) upgrades in
   place; reopening is idempotent (D T9).
2. Each CHECK refuses its bad row: item without kind, scoped item grant, a clinic-role deny, an allow on a mapping
   set or knowledge space, a scope outside `all|in|headed|own`, a second pending request for the same person and
   department. An app-role deny is accepted.
3. `write` with a stale generation throws `access_stale` and changes nothing; a successful write bumps the generation
   by exactly 1 and fires the listeners once, after COMMIT.
4. A `batch` with one invalid write commits none.
5. Deleting a role sets `deleted_at` and removes its members and grants; its name can be reused; its id is not.
6. A CLI write to `people.db` (second handle) empties the cache within one poll (2 s).
7. Rows naming a retired key or an unknown scope: an allow is ignored; **a deny applies area-wide** (S-8).
8. Limits from the `clinic.access.*` settings: one over each → 409 `limit_reached` with `{ max }`; changing the setting
   applies at the next write.

Resolution (pure, `resolve.ts`):
9. Owner (and admin while no owner) holds every key, owner-only included, with an empty store and with denies stored
   against them.
10. Platform, disabled, removed person → no, whatever the rows. The platform account at the gate → `legacy` (S-9).
11. An owner-only key is no for an admin even with a stored allow.
12. A personal deny beats an app role, a clinic role and a personal allow, for area and item.
13. Union: staff + a clinic role holding `clinic-data.export` → yes; removed from the role → no.
14. An app-role delta: removing `bots.use` from Staff affects every staff member except those with a personal allow;
    the personal allow survives and applies again when the role changes back.
15. Scope `headed`: a head can edit their department's bot, not a General bot, a Chief, someone's own bot or another
    department's.
16. Routine item: creator with `own` yes; another staff no; the bot's head yes; an admin yes; a pre-Phase-0 routine
    with no author row: its private-chat person yes, others only via head/admin (S-7).
17. Unproven work = Staff template with no departments: General bots only; `documents.create` and `clinic-data.view`
    yes on seeds; no personal allow, no clinic role (S-5).
18. Seeds alone reproduce today for every declared route and actor (D T3 on the pure gate).
18b. **[fix]** An `adminsOnly` allow stored for a staff member (hand-written row) is ignored; for an admin it applies.

Gate and route table:
19. `routeDecision`: staff with `activity.view` at `all` reaches `GET /api/admin-activity` with `["admin","client"]`
    and viewer `member` (S-3); with it only at a narrower scope, refused. Staff can never be elevated on an
    `adminsOnly` area's route.
20. An admin with `access.view` unticked gets 403 `permission_denied` on A3, and `["client"]` on a client route whose
    `full` is unticked.
21. Every route sample matches a `ROUTE_ACCESS` entry with a valid `need`; every internal sample has `tool`; the
    undeclared count is 0 (ratchet). In e2e servers a fall to `system.unlisted` throws (S-8).
22. Every `need`, `full`, `tool` names a catalog key; `CLIENT_ALLOW` equals the client rows of `ROUTE_ACCESS` (same
    regex sources, same order), so `requiredScope` is unchanged.
22b. **[fix]** No `content: true` entry has `full`; every route serving thread messages, files, attachments, evidence,
    export or events is `content` (list pinned).
23. Non-person credentials (loopback owner, service, paired device, script token, move-in, platform) get `legacy` on
    every sample.
24. Store read failure: person sessions get 503 `access_unavailable`; the owner passes; non-person credentials are
    unaffected.
24b. **[fix]** S-11: on every sample where legacy and new both refuse, the body is byte-identical to the legacy body.

Handlers and items:
25. A personal deny on a bot hides it from that staff member's list, its threads (404) and its routines, and from an
    admin's list too (and from the admin's governed tools, through `viewerOfPrincipal`).
26. A role allow on a bot in another department makes it visible and usable; its published audience, its visibility
    (personal / admins-only) and E-D1 still exclude whom they exclude today.
26b. **[fix, S-6]** That allow does not open a room of that bot and General bots; posting work into the room from a
    turn is refused with G3's text.
27. Hand-off: a bot a person was unticked from is refused with `WALLED_HANDOFF` (G3's text, unchanged).
28. Personal deny on a mapping set: `sql_query` for that person loses it; the Access Map simulator says "Removed for
    this person."; others keep it.
29. Tool route: `documents.create` unticked → `ACCESS_TOOL_REFUSED`; a routine (unproven) answers
    `ACCESS_TOOL_UNPROVEN` when the Staff template lacks the key, and works on seeds. A staff chat still gets the
    bot's KB answers with no `knowledge.*` held (S-5).
30. **[fix, replaces b's `agents.edit` test]** `Principal.admin` is unchanged: a staff member given `access.view` is not
    `Principal.admin`; an admin unticked from `access-map.view` is refused on the Access Map at the gate, and Python's
    signed `isAdmin` is false for them on that route.

Write path and guard rails:
31. Self edit → `access_self`; editing a held role → `access_holds_role`; editing the owner → `access_role_fixed`; an
    admin editing another admin → `access_owner_only`.
32. Granting a key the editor lacks at `all` → `access_above_own`; a scoped allow by an editor who holds the key only
    scoped → `access_above_own`; adding someone to a clinic role with such a key → `access_above_own`; an untick of the
    same key by that editor succeeds.
32b. **[fix]** An `adminsOnly` key to a staff member, to Staff, Head or a clinic role → `access_admins_only`; to Admin
    by the owner → ok.
32c. **[fix, S-10]** An admin adding an allow to a clinic role another admin holds → `access_owner_only`
    (`adminHolds`); the owner → ok; removing → ok.
32d. **[fix]** An item the editor cannot see → 404 `unknown_item`, with no name in the body; a scope the area does not
    list → 400 `bad_change`.
33. Writing an owner-only key to any subject → `access_owner_only`; the row never exists.
34. The catalog has no key that reads another person's private conversation, and a staff member elevated on every
    elevatable route still gets 404 on another person's private thread messages (with T-S1).
35. Ownerless clinic, the last `access.edit` holder unticked → `last_role_editor`.
36. Bulk: one refused person → nothing applied, results list them; `dryRun` writes nothing; a stale `expect` → 409.
37. Every successful write writes its admin-activity row with the action, target and key lists of §B-3.12; a refused
    one writes none.

G4:
38. A head's add returns 202 `approval_needed` and changes nothing; the same add again returns the same request; an
    admin's approve adds the member, closes the request and writes `team.update` and `department.request.approve`;
    approving one's own request → `request_own`; a closed one → `request_closed`; a disabled person →
    `person_inactive`.
39. Deny and withdraw close it; a deleted department or a disabled person closes pending requests as `withdrawn` at the
    next listing; a rename carries them over.

Python:
40. `goldens/access-cases.json` decisions from `resolve.ts` are recorded as the golden Slice 8's port must match (only
    the TS half runs in Phase 0).

---

## C. Part c: editor screens and flows (C5 + the G4 approval UI)

### C-0. Corrections to design_c
1. Names follow §2 (they were c's guesses): keys `access.view|create|edit|delete`, `departments.approve` (confirmed);
   routes A1–A17 of §B-3.11 (B wins on any difference); scopes are the catalog ids (`ownDepartments` cut); audit
   category `people`; live frames carry no ids.
2. `BoxChange` gains `scope` and role-mode boxes of multi-scope areas open the pop-up with a scope choice (c's types
   could not express Staff's `bots.view @in`).
3. `adminsOnly` boxes (S-2) and audience-held items (G9) are drawn with existing states plus the `cant` modifier; no
   sixth state.
4. c's "off until PHI review" row is cut (no such area in Phase 0).
5. c's server refusal key list is superseded by §B-3.14.
6. Limits are owner-only settings (§2), not "none new".
7. "See in Activity" opens `what = people`; `ACTIVITY_WHATS` does not change.
8. c's §5 decisions are carried into §R.
9. C-3.11's API table is c's view of §B-3.11; where they differ, §B-3.11 wins (for example A10 on a clinic role with
   members is allowed, and every write may answer `access_admins_only`).

### C-1. Reference rules worth keeping (exact constants, file:line)

From our own frontend (the reference to keep):

| # | Rule | Where |
|---|---|---|
| K1 | The client decides only what to **offer**; the server checks every request again. | `fe/desktop/src/lib/viewer.ts:6` |
| K2 | One change per request so two editors can't undo each other (K23): departments PATCH one address at a time. The permission editor sends **deltas** (add/remove/clear per box), never a whole list. | `fe/desktop/src/components/DepartmentPeopleSection.tsx:55-57` |
| K3 | Lists reload on the live frames `people` and `team.roles`, and on missed frames. Add frame `access`. | `fe/desktop/src/components/clinic/AccountsSection.tsx:52-58` |
| K4 | Names are shown in `<bdi dir="auto">`, addresses in `<bdi dir="ltr">`, dates by `formatLocale()`. | `AccountsSection.tsx:32`, `:116-117` |
| K5 | One responsive grid for the people list: columns from `md`, a card per row on a phone. `GRID = "grid grid-cols-1 md:grid-cols-[minmax(12rem,2fr)_auto_minmax(6rem,1fr)_auto_auto] ..."` | `AccountsSection.tsx:21-22` |
| K6 | One dialog shell for the clinic's screens (portal, Escape and outside click close, `max-w-[440px]`). | `fe/desktop/src/components/clinic/ClinicModal.tsx:7-18` |
| K7 | Risky actions go through `ConfirmDialog` with a `tone` (`neutral`/`danger`). | `AccountsSection.tsx:145-149` |
| K8 | Review before apply: the Access Map groups every pending change into lines per target before it is sent. Bulk edit reuses this shape. | `fe/desktop/src/components/access-map/ReviewDialog.tsx:17-63` |
| K9 | Refusals carry a translated key and a stable code: `json(res, status, { ...userError(key, params), code })`. The UI shows `errorKey` text and branches on `code`. | `be/ai/server/routes/team-roles.ts:63-64`, `be/ai/server/user-errors.ts:298-301`, `fe/desktop/src/state/api.ts:9-18` |
| K10 | A route asks "may this person?" again after the body arrives. | `be/ai/server/routes/team-roles.ts:114-115` |
| K11 | Settings pages are gated by `when(ctx)`; `adminPage` / `adminOnlyPage`. | `fe/desktop/src/components/settings/settings-index.ts:57-60`, `:87-89` |
| K12 | The People nav item can carry a dot (`"success" \| "warning"`). | `fe/desktop/src/components/settings/SettingsNav.tsx:99-109`, `:188` |
| K13 | Activity filters are `who`, `what` (category), `from`, `to`; there is no target filter. | `fe/desktop/src/lib/activity.ts:5`, `:42-48` |
| K14 | Arabic: verbal nouns on buttons, no gender where avoidable, digits 0-9, «» quotes, a count after a label for plurals, no Arabic letter joined to a placeholder or Latin word. | `devops/scripts/agent-app/generate-locale.mjs:443-459` |
| K15 | Component tests: `// @vitest-environment happy-dom`, `vi.mock("@/state/api")` recording `calls`, `flushSync` + `createRoot`. | `fe/desktop/src/components/clinic/clinic-people.dom.test.ts:1-30` |

From the approved mockup (`docs/features/roles-and-access/mockups/permissions.html`), kept exactly:

| # | Constant | Line |
|---|---|---|
| M1 | Page layout `grid-template-columns: 280px 1fr; gap: 20px` | `:32` |
| M2 | Area column `width: 34%`; row height 36 px, area rows 40 px | `:177`, `:58`, `:60` |
| M3 | Box 18×18 px, radius 5 px, 1 px `--hairline` border; check icon 12 px, stroke 2.2 | `:66-67` |
| M4 | The five states: `role` (raised fill, accent check), `mine` (accent fill, white check, 6 px `--warning` dot at `inset-inline-end`), `removed` (dashed `--ink3` border, minus, same dot), empty (not allowed), `locked` (lock icon, no border). Plus `cant` (dotted, opacity .55) and `—` (action does not exist for the area). | `:68-74`, `:70` |
| M5 | Pop-up 260 px wide, radius 12, `--shadow`, title + one sentence + buttons | `:78-80`, `:188-193` |
| M6 | Sticky save bar at the bottom: change chip, change summary, Back to roles, Cancel, Save | `:81`, `:217-220` |
| M7 | The fixed row "Private conversations are never readable by anyone else, whatever the role. This can't be changed." | `:213` |
| M8 | Info banners: "You can only give permissions you have yourself. Every change is saved in Activity." and "Changing this role changes it for its N people. Personal changes stay as they are." | `:162`, `:257` |
| M9 | Roles list groups: "Running the app" then "Clinic roles", count per role, Owner with a lock | `:232-245` |
| M10 | Role header: name, "N people · M of them have personal changes", segmented Permissions / People / History | `:251-255` |

Our code facts the design depends on (verified):
- Settings content is capped at `max-w-[640px]` (`fe/desktop/src/components/settings/SettingsWindow.tsx:51`), the popup at
  `width: min(1040px, 100%); height: min(760px, 100%)` (`fe/desktop/src/styles.css:1767-1770`), the nav is `w-[220px]`
  (`SettingsNav.tsx:192`). The mockup's 280 px column + an 8-column table does not fit in 640 px.
- `fe/desktop/src/state/store.tsx` is at its ratchet line count, 3367 (`devops/scripts/agent-app/testing/file-size-ratchet.test.ts:21`).
  It may be edited only in place (same line count). CSS is not counted (`:66`).
- `SettingsPageId` is a union in `store.tsx:528-529`.
- `changeTeamPeople` expects `{ team }` back (`fe/desktop/src/state/team-roles.ts:98-101`).
- `ar.json` already uses «الأدوار» for **turns** (`fe/desktop/src/locales/ar.json:1877`, `:4186`).
- 16 language packs besides English; all but `ar` are partial and fall back to English (`fe/desktop/src/locales/index.ts:7-25`; `de.json` has 3951 lines, `en.json` 11994).

---

### C-2. Flaws in the reference, and what we do instead

| # | Flaw | Instead |
|---|---|---|
| F1 | Mockup tables have 7 action columns; decision 20 adds **Print**. | 8 columns in this order: View, Create, Edit, Delete, Export, Print, Approve, Use. Area column stays 34%. |
| F2 | The mockup layout cannot fit Settings (640 px content inside a 1040 px popup). | The Roles page and a person's Permissions page are **wide Settings pages**: the popup grows to `min(1320px, 100%)` × `min(860px, 100%)` and the content cap is lifted for those two pages only. Under 1100 px of content the side column stacks above the table; on a phone the table scrolls sideways inside its card with the area column sticky. |
| F3 | Mockup does not say what a click on a box does; only one pop-up is drawn. | Every box is a button that opens its pop-up (the drawn behaviour). The pop-up says where the state comes from and offers only the changes possible. Its first button has focus, so Enter, Enter makes a change from the keyboard. Changes are drafts until Save. |
| F4 | Mockup sample shows a head with Approve on "People in her departments". Decision 9: heads' adds need an **admin's** approval. | Sample data only. The UI never assumes who holds `departments.approve`; it reads it (`/api/access/me`). Part a's seed must not give it to Head. |
| F5 | `AccountsSection` folds "head" into the role label (`AccountsSection.tsx:30-31`), one label per person. | Keep the app role label; add a chip "+N roles" when the person holds clinic roles, linking to their Permissions page. |
| F6 | `accountActions` re-implements the server's people rules on the client (`fe/desktop/src/lib/clinic-rules.ts:29-47`), which can drift. | The new screens copy no rule: the server sends `mayChange` per box, `editable` + `readOnlyReason` per page, and `may` per assignable role. The client only draws them. |
| F7 | Mockup's "+ 9 more bots" and "+ 41 more" are inert text. | "+ N more" is a button that shows all rows of that area. The roles list shows every role in a scrolling list with search (47 roles fit). |
| F8 | Mockup's "Clinic roles · from the management system" and the "Drafted from the … sheet" footnote are Phase 4 import data. | Group title "Clinic roles". A role's optional **description** (set by the clinic) shows under its name. No import wording in Phase 0. |
| F9 | Mockup has no rename, delete or empty states for roles. | Rename/Delete in a "…" menu on clinic roles; empty states in §C-3.9. |
| F10 | Mockup states are told apart by fill colour and a small dot. | Each state also has a distinct shape (check, check+dot, dashed+minus, empty, lock) **and** a spoken label; the legend uses the same marks with text. |
| F11 | Activity has no deep link or target filter (K13); "See in Activity" has nowhere to land. | "See in Activity" opens Settings → Data → Activity with `what = people` and the change's date as `from`/`to`. The role's own History tab shows that role's rows directly. |
| F12 | Unsaved changes in the mockup look like saved ones. | A draft box has a 2 px accent outline (offset 2 px) and the bar counts unsaved changes separately. |
| F13 | Head adds take effect at once today (`be/ai/server/routes/team-roles.ts:117-140`); `DepartmentPeopleSection` assumes so. | G4: a head's add returns `202` with a request; the department shows it as "Waiting for an admin" (§C-3.7). |

---

### C-3. Design

#### C-3.1 Where things live (navigation)

- **Settings → People** (existing `people` page, `fe/desktop/src/components/settings/pages/DataPages.tsx:65-78`):
  - New at the top, for viewers who may approve: **Requests from heads of department** (§C-3.7). Hidden when none wait.
  - Accounts list (`AccountsSection`) gains a select column (bulk edit, §C-3.6) and a **Permissions** button per row, shown
    when the viewer may view permissions (`access.view`).
  - Opening Permissions replaces the People page body with that person's **Permissions** page (§C-3.3); the header
    shows the breadcrumb "People · {name}" with a back button. The page is wide (F2). The open person id lives in
    `fe/desktop/src/components/access/access-nav.ts` (a small external store), not in `store.tsx`.
- **Settings → Roles**: a new Settings page `roles` (§C-3.4), wide, under People in the nav. Shown when
  `ctx.clinic && ctx.accessView`.
- **Settings → Account → What you can do**: every clinic account sees its own permissions, read-only (§C-3.8).
- **Access Map → view as a person**: one link "Permissions" in the panel header opens that person's page (C5's
  "effective permissions view extends the Access Map"), shown when the viewer has `access.view`.

`store.tsx` change, in place only: add `| "roles"` to the `SettingsPageId` union on line 529. No other `store.tsx` edit.

#### C-3.2 The permission table (one component, three uses)

`PermissionTable` draws catalog areas × 8 actions for a person (editable or not), a role (editable or not), or the viewer
(read-only).

Rows:
- One row per catalog area, in catalog order and group, with the area label and a short hint (e.g. "8 sections").
- Areas that have items (bots, Knowledge Bases, data sources/mapping sets, API tools, clinic data views) have a caret.
  Expanded, they list items: name + department chip (`General` for none). The first 3 show; "+ N more" shows the rest.
- On the Roles page an item area shows "{granted} of {total}": items with at least one item grant on this role.
- [fix: cut] c's "off until the PHI review" row: Phase 0 has no patient-record area (R5), so no such row exists.
- [fix] An `adminsOnly` box for a non-admin is "Not allowed" with the `cant` modifier, the short tag "Admins only for
  now" and the server's reason in its pop-up (S-2).
- [fix] Knowledge-space and mapping-set items show their audience as a source ("From the Access Map: {group}"); their
  pop-up offers **Remove for {name} only** and, instead of Give, a link "Change who can use it on the Access Map" (G9).
- Owner-only areas (backups and export, hosted AI, Clinic rules, transfer ownership) show lock boxes.
- Last row, always: the private-conversations line (M7). It is not a permission and has no box.

Cells:

| Shown state | When (server `state`) | Look (M4) | Spoken label (`access.state.*`) |
|---|---|---|---|
| From roles | `role` | raised fill + check | "from their roles" |
| Given to this person only | `personal-add` | accent fill + check + dot | "given to {name} only" |
| Removed for this person only | `personal-remove` | dashed + minus + dot | "removed for {name} only" |
| Not allowed | `none` | empty box | "not allowed" |
| Owner only | `owner` | lock | "owner only" |
| modifier: can't change | `mayChange: false` (not owner) | dotted, 55% | "+ you can't change this" |
| modifier: draft | a draft changes the shown state | 2 px accent outline | "+ not saved yet" |
| no such action | the action is not in the catalog for this area | `—`, not focusable | (cell is `aria-hidden`) |

An item's box shows its own state; an item inherits an area grant (the server resolves this and sends the item cell).

On the Roles page there are three states only: ticked (role fill), empty, lock; and the `cant` modifier.

#### C-3.3 A person's Permissions page (mockup 1, with Print)

Component: `fe/desktop/src/components/access/PersonPermissionsPage.tsx`.

Header row: breadcrumb "People · {name}" (button back to People), title "Permissions", search "Find a permission",
segmented filter **All / Personal changes / Only what {name} can do**.

Left column (280 px, M1):
1. Person card: avatar initials, name, address, app role label. **Departments** chips (read-only; link "Change in
   Departments" goes to People → Departments). **Roles** chips:
   - the app role (Owner/Admin/Staff) without ×: "From their account; change it in Accounts";
   - "Head of department" without × when they head one: "From heading {departments}";
   - each clinic role with × ("Remove role {role}");
   - **Add role**: a menu of clinic roles. A role the editor may not give is listed disabled with its reason
     (`assignable[].code`, e.g. "It gives permissions you don't have").
   - Line under: "{name} gets everything their roles allow, together."
2. Summary card **What {name} can do now** (the effective-permissions summary), computed on the client from the
   cells including drafts: Bots they can use (items with Use), Knowledge Bases (items with View), Clinic data views
   (items with View), Personal changes (count). Then the guard-rail banner (M8). Then "Show on the Access Map".

Right column: legend (five states, F10), the table, the save bar.

The pop-up (`CellPopover.tsx`), per state:

| State | Sentence | Buttons |
|---|---|---|
| role | "From their roles: {roles}." A scoped grant: "From {role}: in their departments ({departments}) and General." | **Remove for {name} only** |
| personal-add | "Given to {name} only, by {by} on {date}. Their roles do not include it." (or "…Their roles now give it too.") | **Back to their roles**, See in Activity |
| personal-remove | "Removed for {name} only, by {by} on {date}. Their roles give it: {roles}." (or "…Their roles don't give it now; the removal stays in case they do.") | **Back to their roles**, See in Activity |
| none | "Not allowed. None of their roles give it." | **Give to {name} only** |
| owner | "Only the clinic's owner can do this. Nobody can be given it." | none |
| can't change | the state's sentence, then "You can't give this: you don't have it yourself." (or the server's reason) | none |
| draft | the new state's sentence + "Not saved yet." | **Undo** |

The save bar (M6), sticky, `aria-live="polite"`:
- chip "{count} personal changes" (saved + drafts) and the list, e.g. "Edit on Nursing notes, Export on Clinic data,
  no Export on Knowledge Bases";
- when drafts exist: "{count} unsaved changes", **Cancel**, **Save**;
- **Back to their roles**: drafts a clear of every personal change; Save then asks `ConfirmDialog` (tone neutral)
  "Remove all of {name}'s personal changes? They keep what their roles give."

Save: one `PATCH /api/access/people/:id` with `version`, the role deltas and the box deltas. On `409 access_stale`:
reload, re-apply each draft that still changes something, drop the rest, and show "Someone else changed these
permissions while you were editing…". On another refusal: keep the drafts, show the server's text in a `role="alert"`
line above the bar, and mark the box it names (`errorParams.area/item/action` when given).

Leaving with drafts (back, close Settings, another page): `ConfirmDialog` "Leave without saving? {count} changes will be
lost." with Leave / Stay.

Read-only page (`editable: false`): a banner replaces the guard-rail note; boxes keep their pop-ups (sentence only); no
bar. Reasons: `self` (your own page), `owner` (the owner's page), `forbidden` (view without edit).

A live frame `access` (it carries no ids, §2): re-read `version` (A3); if it moved, with no drafts reload quietly; with
drafts show "These permissions changed. Reload" (Reload keeps drafts as on 409).

#### C-3.4 Settings → Roles (mockup 2)

Component: `fe/desktop/src/components/access/RolesPage.tsx` (+ `RoleList.tsx`, `RolePeople.tsx`, `RoleHistory.tsx`).

- Header: "Settings" crumb, title "Roles", **Duplicate** (copies the selected role) and **New role**.
- Left list (280 px): search "Find a role"; group **Running the app**: Owner (lock), Admin, Head of department, Staff;
  group **Clinic roles**: every clinic role by name. Each shows its people count. Selection is kept in `access-nav.ts`.
- Right: card with name (+ description), "{count} people · {count} of them have personal changes", segmented
  **Permissions / People / History**, the banner (M8). Clinic roles have a "…" menu: Rename, Delete role.
- **Permissions** tab: `PermissionTable` in role mode. Click toggles the tick as a draft when the area lists one scope;
  **[fix]** when it lists several, the click opens the pop-up with a scope choice ("Everywhere / In their departments
  and General / In departments they head / Only their own", only the area's scopes, only those the editor may give),
  and a ticked box shows its scope as a short tag after the check. Lock and `cant` boxes open a pop-up with the reason. A bar: "{count} unsaved changes", Cancel, Save. Save =
  `PATCH /api/access/roles/:id` with `version` and deltas; 409 handled as in §C-3.3.
  - Owner role: read-only, banner "The owner has every permission. This role can't be changed."
  - A role the viewer holds: read-only, banner "You hold this role, so you can't change it. The owner can."
- **People** tab: people with this role (name, departments, personal changes count, a Permissions link).
  - Clinic roles: × per person (removes the role from that person; same PATCH as §C-3.3) and **Add people**, which opens
    bulk edit (§C-3.6) preset to "Add a role: {role}" with a person picker.
  - Head of department: read-only; "People get this role by heading a department. Change heads in Departments."
  - Owner, Admin, Staff: read-only; "People get this role from their account. Change it in Accounts."
- **History** tab: this role's changes, newest first, 50 at a time, "Show older". Each line uses the existing
  `ActivityRow` (`fe/desktop/src/components/ActivitySection.tsx:16`).
- **New role**: `ClinicModal` with Name (required, 1-60 characters, trimmed) and Description (optional, up to 200).
  Creates an empty clinic role and selects it. **Duplicate**: same dialog, name prefilled "Copy of {role}", creates
  with `copyOf`. Copying a role that gives more than the viewer holds is refused by the server (`access_above_own`).
- **Delete role**: `ConfirmDialog` (danger) "Delete the role {role}?" / "{count} people lose what only this role gives
  them. Their personal changes stay." App roles have no Delete.

#### C-3.5 Who sees what

| Viewer | People → Permissions | Settings → Roles | Requests | Account → What you can do |
|---|---|---|---|---|
| Holds `access.view` only | read-only pages | read-only | — | own, read-only |
| Holds `access.edit` (seeded: owner, admin) | edit (boxes the server allows) | edit roles they don't hold; New/Duplicate need `access.create`, Delete needs `access.delete` | — | own, read-only |
| Holds `departments.approve` (seeded: owner, admin) | — | — | approve/deny all | own |
| A head (no approve) | — | — | own requests per department, withdraw | own |
| Staff | — | — | — | own, read-only |
| Platform admin | not offered in Phase 0 (Phase 3 adds the read-only view) | — | — | — |

The viewer's own permissions come from `GET /api/access/me`, cached in `useMyAccess()` (`access/my-access.ts`), read once
per session and again on the `access` frame. `settings-context.ts` adds `accessView`, `accessEdit`, `accessCreate`,
`accessDelete`, `approveDepartments` from it. Nothing is kept in browser storage.

#### C-3.6 Bulk edit

Entry: People → Accounts. A checkbox column (first column of `GRID`, K5) and a header checkbox "Select everyone shown".
With one or more selected, a bar appears above the list: "{count} selected", **Change permissions…**, **Clear
selection**. Your own row and the owner's row have no checkbox (the server would refuse them anyway).

`BulkEditDialog.tsx`, in `ClinicModal` with a new `width="wide"` (560 px):
1. **What to change** (radio): Add a role / Remove a role / Give a permission / Remove a permission / Back to their
   roles for a permission. Role → a role select (clinic roles). Permission → Area select, Item select ("All of them" or
   one item), Action select (only the area's actions).
2. **Preview**: `POST /api/access/people/bulk` with `dryRun: true`. Summary line "Will change: {changes} · Already so:
   {same} · Can't: {refused}", then one line per person (K8 shape): "Will get Export on Clinic data", "Will lose …",
   "Already so", or the refusal text. **Apply to {count} people** (disabled at 0: "Nobody would change.").
3. **Apply**: the same call without `dryRun` and with `expect` = the ids that would change. All or nothing on the
   server. `409 access_stale` returns a fresh preview: "Something changed since the preview. Here is the new preview."
   Done: "Done. {count} people changed." and the selection clears.

#### C-3.7 Heads' department requests (G4)

Head side, `DepartmentPeopleSection.tsx`:
- Adding a person (the existing select, `:90-91`) as a head who cannot approve: the server answers `202` with
  `{ request }` and `code: "approval_needed"`. `changeTeamPeople` returns `{ team } | { request }`; the section shows a
  notice "Sent to an admin for approval. {person} joins {department} once an admin approves."
- Under the department's people: chips for pending requests with the tag "Waiting for an admin" and a **Withdraw** button
  (the requester only).
- Removing a person stays immediate (decision 9 covers adding). A head's "New account" in their department creates the
  account now and its department membership as a request.

Admin side, `DepartmentRequestsSection.tsx` at the top of People (after `OwnerMissingNotice`):
- One row per pending request: "{head} asks to add {person} to {department}.", "Asked {date}", **Approve**, **Deny**.
- A turned-off person: the row says "This account is turned off." and Approve is disabled.
- The People nav item shows the warning dot (K12) while requests wait, with the hidden text "{count} requests waiting"
  in its accessible name.
- Live frame `access.requests` reloads both sides.

#### C-3.8 Your own permissions (non-admins)

`YourPermissionsGroup.tsx` on Settings → Account for clinic accounts (next to `YourAccountGroup`): title "What you can
do", the summary counts (§C-3.3), the line "Your permissions come from your roles and from changes an admin made for you.
Ask an admin to change them.", and **See all**, which opens the read-only table for yourself in the wide page. Personal
changes show "Given to you only by {by} on {date}".

#### C-3.9 Empty, loading and error states

| Where | State | Shown |
|---|---|---|
| Any page | loading | the existing `SettingsSkeletonCard` ×2 (`SettingsStates.tsx`) |
| Any page | load failed | "Couldn't load permissions." + **Try again** (`role="alert"`) |
| Person | not found (404 `person_not_found`) | "This account no longer exists." + back to People |
| Person | disabled account | banner "This account is turned off. Its permissions are kept for when it's turned on again."; still editable |
| Person | search with no match | "No permission matches «{query}»." |
| Person | Personal changes filter, none | "No personal changes. {name} has exactly what their roles give." |
| Person | Only what they can do, none | "{name} can't do anything here yet." |
| Item area | no items | "No {area} yet." in the expanded area (e.g. no Knowledge Bases) |
| Roles | no clinic roles | "No clinic roles yet. Make one for a job in the clinic, like Reception or Nurse." + New role |
| Role | no people | "Nobody has this role yet." + Add people (clinic roles) |
| Role | no history | "No changes yet." |
| Bulk | nobody changes | "Nobody would change." |
| Requests | none | section hidden |
| Save | server refusal | the server's `errorKey` text, drafts kept |

#### C-3.10 Accessibility

- `PermissionTable` is a `<table>` with a hidden `<caption>` ("Permissions of {name}" / "Permissions of the role
  {role}"), `<th scope="col">` per action and `<th scope="row">` per area/item.
- One tab stop for the table (roving `tabIndex`). Arrow keys move between boxes, skipping `—` cells; Home/End go to the
  first/last box of the row; on an area row, Right/Left (mirrored in RTL) open or close it when focus is on the area
  name.
- Each box is a `<button>` with `aria-haspopup="dialog"`, `aria-expanded`, and `aria-label` "{action} · {item}:
  {state}{modifiers}". In role mode it is `role="checkbox"` with `aria-checked`.
- The pop-up is a non-modal `role="dialog"` with `aria-labelledby` its title; focus goes to its first button; Escape
  and Tab out close it and return focus to the box.
- Area carets: `<button aria-expanded aria-controls>`.
- Visible 18 px boxes sit in a 32×32 px hit area.
- RTL: logical properties only (`ps/pe`, `inset-inline-end` for the dot, `rtl:-scale-x-100` on chevrons); the area
  column is sticky at `inset-inline-start`.
- The save bar and bulk result are `aria-live="polite"`; errors are `role="alert"`.
- No meaning from colour alone (F10); text contrast uses the skin's `--ink2` on `--card`.
- `prefers-reduced-motion`: no pop-up animation.

#### C-3.11 API the screens call

Owned by part b; names as the UI expects them. Every refusal is `{ error, errorKey, errorParams?, code }` (K9).
Catalog ids used: `access.view`, `access.edit`, `access.create`, `access.delete`, `departments.approve` (part a).

| # | Method, path | Who may call | Body → answer | Errors (status `code`) |
|---|---|---|---|---|
| A1 | `GET /api/access/catalog` | any clinic account | → `{ actions: Action[8], areas: CatalogArea[] }` | 404 `no_people` |
| A2 | `GET /api/access/me` | any clinic account | → `PersonAccess` (yours; `editable: false`, `readOnlyReason: "self"`) | 404 `no_people` |
| A3 | `GET /api/access/people/:id` | `access.view` | → `PersonAccess` | 403 `access_forbidden`, 404 `person_not_found` |
| A4 | `PATCH /api/access/people/:id` | `access.edit` | `{ version, roles?: { add?: id[], remove?: id[] }, boxes?: BoxChange[] }` → `PersonAccess` | 400 `bad_change`; 403 `access_forbidden`, `access_self`, `access_above_own`, `access_owner_only`, `access_role_fixed`; 404 `person_not_found`, `unknown_item`, `unknown_role`; 409 `access_stale` |
| A5 | `POST /api/access/people/bulk` | `access.edit` | `{ people: id[], change: BulkChange, dryRun?: true, expect?: id[] }` → `{ results: BulkResult[], applied: boolean }` | 400 `bad_change`; 409 `access_stale` (body carries fresh `results`) |
| A6 | `GET /api/access/roles` | `access.view` | → `{ roles: RoleSummary[] }` | 403 `access_forbidden` |
| A7 | `GET /api/access/roles/:id` | `access.view` | → `RoleDetail` | 403, 404 `unknown_role` |
| A8 | `POST /api/access/roles` | `access.create` | `{ name, description?, copyOf? }` → 201 `RoleDetail` | 400 `role_name_invalid`; 403 `access_forbidden`, `access_above_own`; 409 `role_name_taken` |
| A9 | `PATCH /api/access/roles/:id` | `access.edit` | `{ version, name?, description?, boxes?: BoxChange[] }` → `RoleDetail` | 400 `bad_change`, `role_name_invalid`; 403 `access_role_fixed`, `access_holds_role`, `access_above_own`, `access_owner_only`; 409 `access_stale`, `role_name_taken` |
| A10 | `DELETE /api/access/roles/:id` | `access.delete` | → 204 | 403 `access_role_fixed`; 404 `unknown_role` |
| A11 | `GET /api/access/roles/:id/people` | `access.view` | → `{ people: RolePerson[] }` | 403, 404 |
| A12 | `GET /api/access/roles/:id/history?before=<iso>` | `access.view` | → `{ entries: ActivityEntry[], more: boolean }` (50 per page) | 403, 404 |
| A13 | `GET /api/access/requests` | `departments.approve` (all pending), or a head (their own) | → `{ requests: DepartmentRequest[] }` | 403 `access_forbidden` |
| A14 | `POST /api/access/requests/:id/approve` | `departments.approve` | → `{ request, team }` | 403 `access_forbidden`, `request_own`; 404 `request_not_found`; 409 `request_closed`, `person_inactive` |
| A15 | `POST /api/access/requests/:id/deny` | `departments.approve` | → `{ request }` | 403, 404, 409 `request_closed` |
| A16 | `DELETE /api/access/requests/:id` | the requesting head | → 204 | 403, 404, 409 `request_closed` |
| A17 | `PATCH /api/teams/:d/people` (changed) | as today | a head's `add.members` → **202** `{ request, code: "approval_needed" }`; an add of someone already pending returns that same request | as today |

Wire types (`be/ai/shared/access.ts`, part b's file; the fields the UI reads):

```ts
type Action = "view" | "create" | "edit" | "delete" | "export" | "print" | "approve" | "use";
interface CatalogArea { id: string; labelKey: string; hintKey?: string; group: string; actions: Action[];
  ownerOnly?: true; adminsOnly?: true | Action[]; scopes: Scope[]; itemKind?: ItemKind }   // [fix] `off` cut, scopes added
type BoxState = "role" | "personal-add" | "personal-remove" | "none" | "owner";
interface Box { area: string; item?: string; action: Action; state: BoxState; effective: boolean;
  sources: Array<{ kind: "role"; roleId: string; name: string; scope: Scope } | { kind: "audience"; name: string }>;
  // [fix] scope ids of §2; "audience": a knowledge-space / mapping-set audience (Access Map group or person, G9)
  personal?: { by: string; at: number }; mayChange: boolean; code?: string }
interface PersonAccess { person: WirePerson; roles: Array<{ id: string; name: string; kind: "app" | "clinic";
  from?: "account" | "heads" }>; items: Record<string, Array<{ id: string; name: string; department: string }>>;
  boxes: Box[]; version: string; editable: boolean; readOnlyReason?: "self" | "owner" | "forbidden";
  assignable: Array<{ roleId: string; may: boolean; code?: string }> }
type BoxChange = { area: string; item?: string; action: Action; set: "add" | "remove" | "clear"; scope?: Scope };  // [fix]
type BulkChange = { kind: "addRole" | "removeRole"; roleId: string } | ({ kind: "box" } & BoxChange);
interface BulkResult { personId: string; outcome: "changes" | "same" | "refused"; errorKey?: string; errorParams?: object }
interface RoleSummary { id: string; name: string; description?: string; kind: "app" | "clinic"; fixed?: true;
  people: number; personalChanges: number }
interface RoleDetail { role: RoleSummary; items: PersonAccess["items"]; boxes: Box[]; version: string;
  editable: boolean; readOnlyReason?: "owner" | "holds" | "forbidden" }
interface DepartmentRequest { id: string; department: string; person: { id: string; name: string; email: string;
  status: "active" | "disabled" }; requestedBy: { id: string; name: string }; at: number;
  status: "pending" | "approved" | "denied" | "withdrawn" }
```

Boxes are sent for every (area or item) × action the catalog defines; a missing one is drawn as `—`.

#### C-3.12 Events [corrected to §2]

Live frames (sent by part b, heard by the UI), **no ids**:
- `{ kind: "access" }` after any role, assignment or personal change. Heard by: People page, Permissions page (§C-3.3
  rule: compare `version`), Roles page, `useMyAccess` (always re-reads `/api/access/me`).
- `{ kind: "access.requests" }` after a request is made, approved, denied or withdrawn. Heard by:
  `DepartmentRequestsSection`, `DepartmentPeopleSection`, the nav dot.
- The existing `{ kind: "people" }` frame also fires on every permission write; screens already listening to it may
  reload on it too.

Admin activity rows (written by part b; the UI shows them): category **`people`**, actions of §B-3.12 (`role.*`,
`person.roles.update`, `person.permissions.update`, `person.permissions.bulk`, `department.request.*`), target
`{ kind: "role" | "person" | "department", id, name }`. `ACTIVITY_WHATS` (`fe/desktop/src/lib/activity.ts:5`) is
unchanged; the History tab (A12) reads rows whose target is the role. `ActivityRow` gains readable lines for these
actions (`activity.action.role.update` etc., en + ar).

#### C-3.13 Prompts, tool descriptions, jobs, settings

- Prompts and tool descriptions: none (part c is UI only).
- Jobs: none.
- Settings: the three `clinic.access.*` limits (§2), shown only inside refusal texts (`{max}`). The bulk body is also
  capped by `readBody` (128 000 bytes), enough for every person at 179 people. Display counts (3 items before
  "+ N more", 50 history rows per page) are presentation constants, not settings.

#### C-3.14 Modules (frontend)

New folder `fe/desktop/src/components/access/`, each file under 400 lines:

| File | Contents |
|---|---|
| `api.ts` | typed calls A1-A16 (no state), like `clinic/clinic-api.ts` |
| `model.ts` | pure functions: `boxKey`, `shownState(box, draft)`, `popupFor(box, draft, ctx)` → sentence key + buttons, `applyDraft`, `reapplyDrafts(drafts, fresh)`, `personalLines(boxes, drafts, catalog)`, `summaryCounts(boxes, drafts)`, `filterRows(catalog, boxes, query, mode)`, `nextFocus(grid, from, key, rtl)` |
| `access-nav.ts` | external store: open person id, selected role id, Activity prefill |
| `my-access.ts` | `useMyAccess()` (A2, frame `access`) |
| `PermissionTable.tsx` | table, legend, rows, boxes, roving focus |
| `CellPopover.tsx` | the pop-up |
| `PersonPermissionsPage.tsx` | §C-3.3 |
| `RolesPage.tsx`, `RoleList.tsx`, `RolePeople.tsx`, `RoleHistory.tsx`, `RoleNameDialog.tsx` | §C-3.4 |
| `BulkEditDialog.tsx`, `BulkBar.tsx` | §C-3.6 |
| `DepartmentRequestsSection.tsx` | §C-3.7 admin side |
| `YourPermissionsGroup.tsx` | §C-3.8 |

Edited: `settings/settings-index.ts` (page `roles` with `wide: true`; `SettingsPage.wide?`; synonyms "roles",
"permissions", "access", "approve"), `settings/settings-context.ts` (five flags), `settings/SettingsWindow.tsx`
(`data-settings-wide` on the popup and no content cap when `page.wide` or a person is open), `settings/pages/SettingsPageBody.tsx`
(`roles: RolesPage`), `settings/pages/DataPages.tsx` (requests section; person page swap), `settings/pages/AccountPages.tsx`,
`settings/SettingsNav.tsx` (dot for requests), `clinic/AccountsSection.tsx` (select column, Permissions button, +N roles chip),
`clinic/ClinicModal.tsx` (`width?: "wide"`), `DepartmentPeopleSection.tsx` + `state/team-roles.ts` (202 answer, pending
chips), `ActivitySection.tsx` (initial filters from `access-nav`), `lib/activity.ts` (`"access"`), `access-map/ViewAsPanel.tsx`
(Permissions link), `styles.css` (`.glass-popup[data-settings-wide] { width: min(1320px, 100%); height: min(860px, 100%); }`
and the box classes from M3/M4 under `.access-box*`), `store.tsx` line 529 in place.

#### C-3.15 Strings (en, ar)

New keys, `access.*` unless stated. `{name}` is the person's name, `{role}` a role name. Plurals follow the existing
`.one` / `.other` pattern; the Arabic `other` puts the count after a label (K14).

| Key | en | ar |
|---|---|---|
| `access.person.open` | Permissions | الصلاحيات |
| `access.person.openFor` | Permissions of {name} | صلاحيات {name} |
| `access.person.crumb` | People · {name} | الأشخاص · {name} |
| `access.person.title` | Permissions | الصلاحيات |
| `access.search` | Find a permission | البحث عن صلاحية |
| `access.filter.all` | All | الكل |
| `access.filter.personal` | Personal changes | التغييرات الشخصية |
| `access.filter.can` | Only what {name} can do | ما يستطيع {name} فعله فقط |
| `access.col.area` | Area | المجال |
| `access.action.view` … `access.action.use` | View, Create, Edit, Delete, Export, Print, Approve, Use | عرض، إنشاء، تعديل، حذف، تصدير، طباعة، موافقة، استخدام |
| `access.legend.role` | From their roles | من أدواره |
| `access.legend.mine` | Given to {name} only | ممنوحة إلى {name} فقط |
| `access.legend.removed` | Removed for {name} only | مسحوبة من {name} فقط |
| `access.legend.none` | Not allowed | غير مسموح |
| `access.legend.owner` | Owner only | للمالك فقط |
| `access.state.cant` | you can't change this | لا يمكنك تغيير هذا |
| `access.state.draft` | not saved yet | لم يُحفظ بعد |
| `access.box.label` | {action} · {item}: {state} | {action} · {item}: {state} |
| `access.more` | + {count} more | المزيد: {count} |
| `access.itemsOf` | {granted} of {total} | {granted} من {total} |
| `access.pop.audience` **[fix]** | From the Access Map: {group}. | من «خريطة الوصول»: {group}. |
| `access.pop.audienceLink` **[fix]** | Change who can use it on the Access Map | تغيير من يستخدمه في «خريطة الوصول» |
| `access.fixed.private` | Private conversations are never readable by anyone else, whatever the role. This can't be changed. | لا يستطيع أي شخص آخر قراءة المحادثات الخاصة مهما كان دوره، ولا يمكن تغيير ذلك. |
| `access.card.departments` | Departments | الأقسام |
| `access.card.changeDepartments` | Change in Departments | التغيير في «الأقسام» |
| `access.card.roles` | Roles | الأدوار |
| `access.card.addRole` | Add role | إضافة دور |
| `access.card.removeRole` | Remove role {role} | إزالة الدور {role} |
| `access.card.fromAccount` | From their account; change it in Accounts | من حسابه، ويُغيَّر في «الحسابات» |
| `access.card.fromHeads` | From heading {departments} | من إدارة: {departments} |
| `access.card.union` | {name} gets everything their roles allow, together. | يحصل {name} على كل ما تسمح به أدواره مجتمعة. |
| `access.summary.title` | What {name} can do now | ما يستطيع {name} فعله الآن |
| `access.summary.bots` | Bots they can use | الوكلاء المتاحون للاستخدام |
| `access.summary.knowledge` | Knowledge Bases | قواعد المعرفة |
| `access.summary.data` | Clinic data views | عروض بيانات العيادة |
| `access.summary.personal` | Personal changes | التغييرات الشخصية |
| `access.summary.accessMap` | Show on the Access map | العرض في «خريطة الوصول» |
| `access.guard.note` | You can only give permissions you have yourself. Every change is saved in Activity. | يمكنك منح الصلاحيات التي تملكها فقط، ويُحفظ كل تغيير في «النشاط». |
| `access.pop.title` | {action} · {item} | {action} · {item} |
| `access.pop.role` | From their roles: {roles}. | من أدواره: {roles}. |
| `access.pop.roleScoped` | From {role}: in their departments ({departments}) and General. | من الدور {role}: في أقسامه ({departments}) والقسم العام. |
| `access.pop.mine` | Given to {name} only, by {by} on {date}. Their roles do not include it. | منحها {by} إلى {name} فقط في {date}، ولا تتضمنها أدواره. |
| `access.pop.mineAlso` | Given to {name} only, by {by} on {date}. Their roles now give it too. | منحها {by} إلى {name} فقط في {date}، وتمنحها أدواره الآن أيضًا. |
| `access.pop.removed` | Removed for {name} only, by {by} on {date}. Their roles give it: {roles}. | سحبها {by} من {name} فقط في {date}، وتمنحها أدواره: {roles}. |
| `access.pop.removedIdle` | Removed for {name} only, by {by} on {date}. Their roles don't give it now; the removal stays in case they do. | سحبها {by} من {name} فقط في {date}. لا تمنحها أدواره الآن، ويبقى السحب إن منحتها لاحقًا. |
| `access.pop.none` | Not allowed. None of their roles give it. | غير مسموح، فلا يمنحها أي من أدواره. |
| `access.pop.owner` | Only the clinic's owner can do this. Nobody can be given it. | لا يستطيع ذلك إلا مالك العيادة، ولا يمكن منحها لأحد. |
| `access.pop.cantGive` | You can't give this: you don't have it yourself. | لا يمكنك منح هذه الصلاحية لأنك لا تملكها. |
| `access.pop.give` | Give to {name} only | المنح إلى {name} فقط |
| `access.pop.remove` | Remove for {name} only | السحب من {name} فقط |
| `access.pop.backToRoles` | Back to their roles | العودة إلى أدواره |
| `access.pop.undo` | Undo | تراجع |
| `access.pop.activity` | See in Activity | العرض في «النشاط» |
| `access.pop.unsaved` | Not saved yet. | لم يُحفظ بعد. |
| `access.bar.personal.one` / `.other` | 1 personal change / {count} personal changes | تغيير شخصي واحد / التغييرات الشخصية: {count} |
| `access.bar.unsaved.one` / `.other` | 1 unsaved change / {count} unsaved changes | تغيير واحد غير محفوظ / تغييرات غير محفوظة: {count} |
| `access.bar.lineAdd` | {action} on {item} | {action} على {item} |
| `access.bar.lineRemove` | no {action} on {item} | دون {action} على {item} |
| `access.bar.reset` | Back to their roles | العودة إلى أدواره |
| `access.reset.title` | Remove all of {name}'s personal changes? | هل تريد إزالة كل التغييرات الشخصية لـ {name}؟ |
| `access.reset.body` | They keep what their roles give. | يبقى له ما تمنحه أدواره. |
| `access.leave.title` | Leave without saving? | هل تريد المغادرة دون حفظ؟ |
| `access.leave.body.one` / `.other` | 1 change will be lost. / {count} changes will be lost. | سيُفقد تغيير واحد. / التغييرات التي ستُفقد: {count} |
| `access.leave.confirm` / `access.leave.stay` | Leave / Stay | مغادرة / بقاء |
| `access.readOnly.self` | These are your own permissions. You can't change them; another admin or the owner can. | هذه صلاحياتك، ولا يمكنك تغييرها. يمكن ذلك لمسؤول آخر أو للمالك. |
| `access.readOnly.owner` | The owner has every permission. Nobody can change them. | يملك المالك كل الصلاحيات، ولا يمكن لأحد تغييرها. |
| `access.readOnly.forbidden` | You can see these permissions but not change them. | يمكنك عرض هذه الصلاحيات دون تغييرها. |
| `access.readOnly.disabled` | This account is turned off. Its permissions are kept for when it's turned on again. | هذا الحساب متوقف، وتُحفظ صلاحياته إلى أن يُعاد تشغيله. |
| `access.error.load` | Couldn't load permissions. | تعذّر تحميل الصلاحيات. |
| `access.error.retry` | Try again | إعادة المحاولة |
| `access.error.gone` | This account no longer exists. | لم يعد هذا الحساب موجودًا. |
| `access.error.stale` | Someone else changed these permissions while you were editing. Your changes that still apply are kept; check them and save again. | غيّر شخص آخر هذه الصلاحيات أثناء التعديل. أُبقيت تغييراتك التي ما زالت تنطبق، فيُرجى مراجعتها والحفظ مرة أخرى. |
| `access.changedElsewhere` | These permissions changed. | تغيّرت هذه الصلاحيات. |
| `access.reload` | Reload | إعادة التحميل |
| `access.empty.search` | No permission matches “{query}”. | لا توجد صلاحية تطابق «{query}». |
| `access.empty.personal` | No personal changes. {name} has exactly what their roles give. | لا توجد تغييرات شخصية، فلدى {name} ما تمنحه أدواره بالضبط. |
| `access.empty.can` | {name} can't do anything here yet. | لا يستطيع {name} فعل أي شيء هنا بعد. |
| `access.empty.items` | Nothing here yet. | لا يوجد شيء هنا بعد. |
| `settings.page.roles` | Roles | الأدوار |
| `access.roles.find` | Find a role | البحث عن دور |
| `access.roles.app` | Running the app | تشغيل التطبيق |
| `access.roles.clinic` | Clinic roles | أدوار العيادة |
| `access.roles.new` | New role | دور جديد |
| `access.roles.duplicate` | Duplicate | إنشاء نسخة |
| `access.roles.copyName` | Copy of {role} | نسخة من {role} |
| `access.roles.rename` | Rename | إعادة التسمية |
| `access.roles.delete` | Delete role | حذف الدور |
| `access.roles.deleteTitle` | Delete the role {role}? | هل تريد حذف الدور {role}؟ |
| `access.roles.deleteBody.one` / `.other` | 1 person loses what only this role gives. Their personal changes stay. / {count} people lose what only this role gives them. Their personal changes stay. | سيفقد شخص واحد ما يمنحه هذا الدور وحده، وتبقى تغييراته الشخصية. / الأشخاص الذين سيفقدون ما يمنحه هذا الدور وحده: {count}. تبقى تغييراتهم الشخصية. |
| `access.roles.name` / `access.roles.description` | Name / Description (optional) | الاسم / الوصف (اختياري) |
| `access.roles.people.one` / `.other` | 1 person / {count} people | شخص واحد / الأشخاص: {count} |
| `access.roles.personalCount` | {count} of them have personal changes | لدى {count} منهم تغييرات شخصية |
| `access.roles.tab.permissions` / `.people` / `.history` | Permissions / People / History | الصلاحيات / الأشخاص / السجل |
| `access.roles.banner` | Changing this role changes it for its {count} people. Personal changes stay as they are. | يسري تغيير هذا الدور على أصحابه ({count}). تبقى التغييرات الشخصية كما هي. |
| `access.roles.ownerFixed` | The owner has every permission. This role can't be changed. | يملك المالك كل الصلاحيات، ولا يمكن تغيير هذا الدور. |
| `access.roles.holds` | You hold this role, so you can't change it. The owner can. | لديك هذا الدور، لذا لا يمكنك تغييره. يمكن ذلك للمالك. |
| `access.roles.fromHeads` | People get this role by heading a department. Change heads in Departments. | يحصل الأشخاص على هذا الدور بإدارة قسم. يُرجى تغيير المديرين في «الأقسام». |
| `access.roles.fromAccount` | People get this role from their account. Change it in Accounts. | يحصل الأشخاص على هذا الدور من حساباتهم. يُرجى تغييره في «الحسابات». |
| `access.roles.empty.clinic` | No clinic roles yet. Make one for a job in the clinic, like Reception or Nurse. | لا توجد أدوار للعيادة بعد. يُرجى إنشاء دور لوظيفة في العيادة، مثل الاستقبال أو التمريض. |
| `access.roles.empty.people` | Nobody has this role yet. | لا أحد لديه هذا الدور بعد. |
| `access.roles.addPeople` | Add people | إضافة أشخاص |
| `access.roles.empty.history` | No changes yet. | لا توجد تغييرات بعد. |
| `access.roles.older` | Show older | عرض الأقدم |
| `access.bulk.select` | Select {name} | تحديد {name} |
| `access.bulk.selectAll` | Select everyone shown | تحديد كل من يظهر |
| `access.bulk.selected.one` / `.other` | 1 selected / {count} selected | شخص واحد محدد / المحددون: {count} |
| `access.bulk.change` | Change permissions… | تغيير الصلاحيات… |
| `access.bulk.clear` | Clear selection | إلغاء التحديد |
| `access.bulk.title` | Change permissions for the selected people | تغيير صلاحيات الأشخاص المحددين |
| `access.bulk.kind.addRole` / `.removeRole` / `.give` / `.remove` / `.clear` | Add a role / Remove a role / Give a permission / Remove a permission / Back to their roles for a permission | إضافة دور / إزالة دور / منح صلاحية / سحب صلاحية / العودة إلى الأدوار في صلاحية |
| `access.bulk.area` / `.item` / `.allItems` / `.action` | Area / Item / All of them / Action | المجال / العنصر / الكل / الإجراء |
| `access.bulk.preview` | Preview | معاينة |
| `access.bulk.summary` | Will change: {changes} · Already so: {same} · Can't: {refused} | سيتغيّر: {changes} · دون تغيير: {same} · غير ممكن: {refused} |
| `access.bulk.willGet` / `.willLose` / `.same` | Will get {what} / Will lose {what} / Already so | سيحصل على {what} / سيفقد {what} / دون تغيير |
| `access.bulk.apply.one` / `.other` | Apply to 1 person / Apply to {count} people | التطبيق على شخص واحد / التطبيق على الأشخاص: {count} |
| `access.bulk.nothing` | Nobody would change. | لن يتغيّر أحد. |
| `access.bulk.stale` | Something changed since the preview. Here is the new preview. | تغيّر شيء منذ المعاينة، وهذه معاينة جديدة. |
| `access.bulk.done.one` / `.other` | Done. 1 person changed. / Done. {count} people changed. | تم، وتغيّر شخص واحد. / تم. الأشخاص الذين تغيّروا: {count} |
| `access.requests.title` | Requests from heads of department | طلبات مديري الأقسام |
| `access.requests.line` | {head} asks to add {person} to {department}. | يطلب {head} إضافة {person} إلى {department}. |
| `access.requests.when` | Asked {date} | تاريخ الطلب: {date} |
| `access.requests.approve` / `.deny` | Approve / Deny | موافقة / رفض |
| `access.requests.inactive` | This account is turned off. | هذا الحساب متوقف. |
| `access.requests.pending` | Waiting for an admin | بانتظار موافقة المسؤول |
| `access.requests.withdraw` | Withdraw | سحب الطلب |
| `access.requests.sent` | Sent to an admin for approval. {person} joins {department} once an admin approves. | أُرسل الطلب إلى المسؤول، وينضم {person} إلى {department} بعد موافقته. |
| `access.requests.waiting.one` / `.other` | 1 request waiting / {count} requests waiting | طلب واحد بالانتظار / الطلبات المنتظرة: {count} |
| `access.mine.title` | What you can do | ما يمكنك فعله |
| `access.mine.subtitle` | Your permissions come from your roles and from changes an admin made for you. Ask an admin to change them. | تأتي صلاحياتك من أدوارك ومن تغييرات أجراها لك المسؤول. يُرجى طلب أي تغيير من المسؤول. |
| `access.mine.open` | See all | عرض الكل |
| `access.mine.givenYou` | Given to you only, by {by} on {date}. | منحها لك {by} في {date}. |
| `access.box.adminsOnly` **[fix]** | Admins only for now | للمسؤولين فقط حاليًا |
| `access.pop.scope` **[fix]** | Where | النطاق |

Server refusal keys: §B-3.14 is the one list (c's list here is superseded; `serverError.request.*` keys are
`serverError.access.request*`).

Glossary: add to `LOCALE_TERMS.ar` (`generate-locale.mjs:443`): "role: دور (plural أدوار); permission: صلاحية (plural
صلاحيات); Knowledge Base: قاعدة معرفة (plural قواعد المعرفة)". See decision D6 on «الأدوار» for turns.

---

### C-4. Tests (numbered; component tests use K15's harness unless marked unit)

Unit, `access/model.test.ts`:
1. `shownState` maps each server state × draft (`add`/`remove`/`clear`/none) to the right shown state, for all five states.
2. `popupFor` gives the sentence key and buttons of each row of the §C-3.3 pop-up table, including `mineAlso`,
   `removedIdle`, `cant` and draft.
3. `reapplyDrafts` keeps a draft that still changes the fresh box and drops one that no longer does (stale merge).
4. `personalLines` lists saved and draft personal changes as "{action} on {item}" / "no {action} on {item}" in catalog order.
5. `summaryCounts` counts bots with Use, Knowledge Bases and data views with View, and personal changes, drafts included.
6. `filterRows` by query matches en and ar labels and item names; "Personal changes" and "Only what … can do" filters.
7. `nextFocus` skips `—` cells, wraps rows, and mirrors Left/Right in RTL.

`PermissionTable.dom.test.ts`:
8. Renders 8 action headers in the order View … Use with Print sixth; `—` cells are not focusable.
9. Each box's accessible name states action, item and state; the legend shows the same five marks with text.
10. The private-conversations row is always last and has no box; an `adminsOnly` box for a staff member is "Not
    allowed" + can't-change with the admins-only tag; a mapping-set item shows its audience source and the Access Map
    link instead of Give.
11. Roving focus: one tab stop; arrow keys move; Enter opens the pop-up; Escape closes it and focus returns to the box.
12. Item areas show 3 items then "+ N more", which reveals the rest.

`PersonPermissionsPage.dom.test.ts`:
13. A `none` box → Give → Save sends one `PATCH /api/access/people/:id` with `version` and `[{…, set: "add"}]`.
14. A `role` box → Remove for … only → Undo leaves no draft and Save stays disabled.
15. Back to their roles → Save asks the confirm dialog, then sends `clear` for every personal box.
16. Adding and removing a clinic role chip goes in the same PATCH as box drafts; app role and Head chips have no ×.
17. A disabled assignable role is listed disabled with its reason.
18. `409 access_stale` reloads, keeps still-valid drafts, drops others, and shows the stale message.
19. `403 access_above_own` keeps drafts and shows the server text in an alert.
20. `editable: false` with `self`, `owner`, `forbidden` shows the matching banner, no save bar, and pop-ups without buttons.
21. A `mayChange: false` box opens a pop-up with "You can't give this…" and no buttons.
22. A live `access` frame for this person reloads quietly with no drafts, and shows "These permissions changed. Reload" with drafts.
23. Leaving with drafts asks "Leave without saving?"; Stay keeps the page.
24. Summary card counts change as drafts change.
25. In Arabic (`dir="rtl"`) the dot sits on the inline end and names are inside `bdi`.

`RolesPage.dom.test.ts`:
26. List groups: Running the app (Owner with lock) then Clinic roles; search filters both; counts show.
27. Ticking boxes then Save sends `PATCH /api/access/roles/:id` with deltas and `version`.
28. Owner role and a role the viewer holds are read-only with their banners.
29. New role and Duplicate send `POST /api/access/roles` (`copyOf` for Duplicate) and select the new role; `409 role_name_taken` shows in the dialog.
30. Delete role confirms with the people count and sends `DELETE`; app roles have no Delete.
31. People tab: Head and account roles are read-only with their lines; Add people opens bulk edit preset to that role.
32. History tab shows rows, "No changes yet." when empty, and "Show older" requests `?before=`.
33. No clinic roles shows the empty state with New role.

`BulkEditDialog.dom.test.ts`:
34. Selecting rows shows "{count} selected"; own and owner rows have no checkbox; Select everyone shown selects the rest.
35. Preview sends `dryRun: true`; lines and the summary match the results; Apply is disabled at zero changes.
36. Apply sends `expect` = changing ids; `409 access_stale` swaps in the new preview with the stale line.
37. Done clears the selection and reloads the list.

`DepartmentRequests.dom.test.ts` (+ additions to `DepartmentPeopleSection.dom.test.ts`):
38. A head's add answered `202` shows the sent notice and a pending chip with Withdraw (sends `DELETE /api/access/requests/:id`).
39. An admin sees each pending request line; Approve and Deny send A14/A15 and the row leaves; `409 request_closed` shows its text.
40. A turned-off person's request has Approve disabled.
41. The People nav dot shows while requests wait and its accessible name includes the count.

Settings and wiring:
42. `settings-index.clinic.test.ts`: page `roles` is visible only with `accessView` on a clinic, and is `wide`.
43. `SettingsWindow` sets `data-settings-wide` for Roles and for People with a person open, and not otherwise.
44. AccountsSection shows the Permissions button only with `accessView`, and the "+N roles" chip.
45. Account page shows "What you can do" for a staff account, read-only, from `/api/access/me`.
46. "See in Activity" opens Data → Activity with `what = people` and the change's date.
47. Locale tests: every new `access.*`, `permissions.*`, `settings.page.roles`, `activity.action.*` and
    `serverError.access.*` key exists in `en.json` and `ar.json`, and `arabic.test.ts` passes on them.
48. `file-size-ratchet.test.ts` still passes (`store.tsx` stays 3367 lines).


---

## D. Part d: rollout, equivalence proof and migration safety (C6)

### D-0. Corrections to design_d
1. `routeDecision` and `last_role_editor` are part b's (§B-3.6, §B-3.9), not part c's.
2. Step 6 serves `GET /api/access/me`, not an effective set in `GET /api/auth/session`.
3. Step 5c carries S-3, S-6 and `viewerOfPrincipal`; step 5d starts with the routines pure move (S-7).
4. Python's `isAdmin` keeps its formula (R10 corrected); the migration note says the header's scopes are per request.
5. The equivalence proof gains three layers (viewer, refusal bodies, private conversations) and a committed
   `route-decisions.json`.
6. d's §5 decisions are carried into §R.

### D-1. Reference rules worth keeping (verified in our code)

| # | Rule | Constant / where |
|---|---|---|
| K1 | Rollback rule: "what version N writes, version N-1 can read". A new table, index or nullable column needs no new format. A change the previous release would "fail, lose something, or quietly undo" needs two releases. | `CONTRIBUTING.md:110-160`; `DATA_FORMAT = { writes: 1, reads: 1 }` `server/data-format.ts:13`; last release `server/data-format-released.json` (`0.1.155`, 1/1); step check `server/data-format.test.ts:26-47` |
| K2 | The updater copies the whole data volume aside before an update, checks it file by file, and puts it back with the old version if the new one does not come up. | `devops/deploy/update.sh:280` `copy_aside`, `:302` `put_back`, `:997` |
| K3 | `people.db` is never in a workspace backup, so a restore never changes who can sign in. `.backups` is excluded too. | `server/workspace-backup.ts:33,40-41` |
| K4 | One-time start-up migrations never rewrite their sources, so an older server still reads them. They are guarded by a meta marker. | `server/people-migration.ts:1-4,42,91` (`migrated_at`) |
| K5 | `people.db` schema is additive and idempotent (`CREATE TABLE IF NOT EXISTS`, `INSERT OR IGNORE ... ('schema','1')`). The role column has a CHECK constraint that older code relies on. | `server/people-store.ts:131-164` (CHECK `role IN ('platform','owner','admin','staff')` `:137`, one owner `:150`, meta `:163`) |
| K6 | Default deny: a route missing from `CLIENT_ALLOW` needs the admin scope. | `server/request-auth.ts:338-339`, `requiredScope` `:574-581`; 167 rules (counted) |
| K7 | Owner and admin get `admin+client`; staff and platform get `client`. A session holding more scopes than its person is dead (auth-matrix row). | `scopesOf` `server/people-store.ts:64`; `server/auth-matrix.e2e.test.ts` "a session with more scopes than its person has" |
| K8 | While no owner is set, an admin acts as the owner for everything except assigning one. | `server/people-rules.ts:1-4,47` `actsAsOwner`; `ownerAuthority` `server/host/people-host.ts:297-300` |
| K9 | The admin activity log classifies a write by its **route** (`requiredScope(...) === "admin"`), not by who sent it. The actor is recorded separately. | `server/admin-audit-plan.ts:24`; `beginAdminAudit` `server/index.ts:1454-1458`; `adminActorFor` `:1421` |
| K10 | Older readers of admin activity accept any category string. | `isRow` `server/admin-activity.ts:291-296`; categories `:13` |
| K11 | One writer per store. Ownership moves whole, in its own slice, and rollback is a flag flip. `agent-platform.db` is always written by Node today. | `docs/migration/DECISIONS.md:16` (entry 6); `platformWriterOf` `server/python-app/groups.ts:358-361` |
| K12 | Route groups are off by default and switched by environment variables, never by an API call. | `docs/migration/DECISIONS.md:14` (entry 4) |
| K13 | `index.ts` may not grow: it is pinned at **16226** lines and is **16225** now, leaving 1 line of room. No new file may exceed 1000 lines without a listed reason, or 2000 lines at all. | `devops/scripts/agent-app/testing/file-size-ratchet.test.ts:15-19` |
| K14 | `index.ts` gains no path guards (`'path === "/': 84`, `"path.match(": 24`, ...). New routes go in `server/routes/*` factories. | `devops/scripts/agent-app/testing/index-route-ratchet.test.ts:9-18`; `server/routes/README.md` |
| K15 | Moving code out of `index.ts` is a pure move (byte-identical bodies), with no behaviour change in the same PR. | `server/host/README.md` rule 3 |
| K16 | The Python child reasons about no roles. Node signs decisions (`isAdmin`, `ownOnly`) or answers over the host socket, and a request Node refuses never reaches Python. | `server/python-app/platform-read.ts:90`; `docs/migration/ARCHITECTURE.md:92-94` |
| K17 | The UI only offers. The server checks every request again. | `fe/desktop/src/lib/viewer.ts:6` |

### D-2. Flaws in the reference, and what we do instead

| # | Flaw | Instead |
|---|---|---|
| F1 | `auth-matrix.e2e.test.ts:118-129` checks 11 endpoints, while `CLIENT_ALLOW` has 167 rules and there are about 420 path guards in total. Nothing proves the classification of every route. | A frozen copy of today's decision functions serves as an oracle. A generated route-sample × actor matrix compares the old and new decisions on every sample (§D-3.3). |
| F2 | No route inventory exists. Routes are imperative `if` guards spread over `index.ts`, `routes/*.ts` and about 10 other `*-http.ts`/host files, so "every route declares a permission" cannot be checked today. | A static scan produces route samples, backed by a ratchet. The count of undeclared samples only goes down and is **0 at the end of Phase 0** (§D-3.3, T4). |
| F3 | The existing suites were written for fixed roles. G4 changes `routes/team-roles.test.ts` C9 ("a head add[s] ... members", `:341`), so "pass unchanged" cannot hold for every file in every step. | The unchanged list holds for every step except 5d. 5d edits only the assertions it names, each tied to decision 9 or 11 (§D-3.4). |
| F4 | A shadow mode in the migration's sense (`OMB_PYTHON_SHADOW`) is built for two runtimes answering the same traffic. Here the clinic is not live: the import and pilot wait for Slice 8 (PLAN, Q2). Live traffic would cover a handful of routes, and the old checks would have to stay wired in `index.ts`, which has 1 line of room. | **No runtime shadow mode and no enforcement flag.** The proof runs in tests, exhaustively over samples × actors × context, before any step merges (§D-3.2). |
| F5 | The data-format rule counts "quietly undo" as a format change. Rolled back by hand to a pre-Phase-0 release, a server ignores the new tables, so a clinic's **unticks stop applying** and staff regain what an admin removed. | Phase 0 does not bump the format (the updater's copy is the way back, K2). The two-release format step (reads 2, then writes 2) is done **before the pilot**, when edits first matter. This is listed for the user (§D-5, D1). |
| F6 | `scopesOf` and the `admin` scope stand in for "is an admin" across the code (`ownerOrAdmin`: 25 call sites, `ownerAuthority`: 9). Replacing scopes wholesale would break the non-person credentials (paired devices, script tokens, loopback) that the auth matrix pins. | Phase 0 changes decisions only for **person sessions** (a `people.db` row). Every other credential takes today's path, byte for byte (§D-3.1 R6). |
| F7 | A role-table store that materialises the seeded permissions would leave every permission added in a later release unheld by Admin, which breaks "same behaviour" after any catalog change. | **requires (part b):** app-role templates are code seeds plus stored deltas, and clinic roles are stored whole. Catalog keys are never renamed or reused (§D-3.1 R3-R4). |
| F8 | The `docs/clinic-roles-guide.md` heading "Everything here is built" (`:5`) and its fixed-role tables would read as the rules after Phase 0, when they are only the starting point. | The docs change in step 8 (§D-3.7). |
| F9 | The copy of `NOTE-FOR-MIGRATION-TEAM.md` in `~/clinicle-intelligence-pr49-notes/rbac/` is stale: it lists the actions as "Approve, Run" and says "local-only by default". The repo copy is current. | Edit only the repo copy (§D-3.8), and refresh or delete the notes copy. |

### D-3. Design

#### D-3.1 Rollout constraints (binding on parts a to c)

- **R1. `people.role` stays the source of the app role and of session scopes.** No membership table holds Owner, Admin
  or Staff. Head stays derived from `team-roles.json` `managers`. Reason: an older server (rollback) and the CLI
  (`openmausbot people`) keep working on the same column. The one-owner index and the last-admin rules stay where they
  are (`server/people-store.ts:150`, `server/people-rules.ts`).
- **R2. Additive schema only.** New tables and indexes go in `people.db` through the store's `SCHEMA` exec. No ALTER
  of `people`, `people_meta`, `support_notices` or `support_notice_seen`, no new values in an existing CHECK, and
  `('schema','1')` is unchanged. One new meta row is written in the same exec:
  `INSERT OR IGNORE INTO people_meta (key, value) VALUES ('permissions_schema', '1')`.
  It tells the Slice 8 port and the tests which permission layout a file has.
- **R3. Seeds are code, deltas are data.** The templates for Owner, Admin, Head and Staff live in code (part a). The
  store keeps only the clinic's ticks and unticks on those templates. With no rows, the store means "today", so the
  first start writes nothing except R2.
- **R4. Catalog keys are permanent.** A key is never renamed or reused. A retired key moves to `RETIRED_PERMISSION_KEYS`.
  The server ignores stored rows naming it and the editor shows them nowhere. Test T6.
- **R5. Owner is not editable.** The Owner template is "everything", and owner-only powers are held only by an actor
  for whom `ownerAuthority` is true (K8). Because of this, the existing CLI owner assignment is the recovery from any
  lockout, and no kill switch is needed (§D-3.5).
- **R6. Only person sessions change.** These keep today's code path unchanged: loopback owner and service, CLI, paired
  devices with no person, the script access token, companion, the proxy, and Team Cloud sessions (Team Cloud is not
  used, `docs/migration/decisions-for-owner.md:81` E1). The same holds for desktop and unshared servers.
  `SERVICE_ALLOW` (`server/request-auth.ts:46`) and `PLATFORM_ALLOW` (`server/routes/platform.ts:23`) are not touched
  in Phase 0.
- **R7. Audit classification stays on the route** (K9). `CLIENT_ALLOW` and `requiredScope` stay as the legacy route
  classification for the audit plan and for non-person credentials. A staff member given an admin-area permission is
  then still logged on every admin-area write.
- **R8. Per-item grants keep their stores and writers** (K11). Bot visibility and sharing stay in `bots.json` and
  `team-roles.json`. Knowledge-space and mapping-set audiences stay in `agent-platform.db` and are written only through
  the agent platform's existing write path. Nothing new writes `agent-platform.db` directly.
- **R9. Permission changes are logged under the existing `people` category** (`server/admin-activity.ts:13`), with
  actions `role.create`, `role.update`, `role.delete`, `person.roles.update`, `person.permissions.update` and
  `person.permissions.bulk`. An older release can then still filter them (K10). **requires (part b):** these action
  names.
- **R10. Python needs no change in Phase 0.** The signed principal keeps its shape (`server/python-app/principal.ts:32`).
  `isAdmin` (`platform-read.ts:90`) keeps its formula, post-gate admin scope AND app-role admin (B-0 item 2);
  `/v1/kb-rights` follows the converted knowledge handler checks. [corrected]

#### D-3.2 Feature flag or shadow mode: neither

- **Enforcement.** The switch is a code change proven equal by §D-3.3. A flag would keep two gates alive, and the old one
  needs `index.ts` lines that do not exist (K13). F4 gives the reasons there is no shadow mode.
- **Editing.** No flag. Seeded state equals today, and only holders of the role-editing permission (Owner and Admin by
  seed) reach the editor.
- **Intermediate states.** All steps merge into one phase branch, `roles/phase0`, cut from `roles/phase1-gaps`. A
  release sees Phase 0 only as a whole, when the user merges it (PLAN: "Each phase is one PR").
- **Settings.** No new setting in this part.

#### D-3.3 The equivalence proof

**Oracle (step 0, test-only).** `server/testing/permissions-legacy/` holds frozen copies taken at the phase base, each
headed with the commit it was copied from:

- `scope.ts`: `CLIENT_ALLOW`, `requiredScope`, `SERVICE_ALLOW` and `PLATFORM_ALLOW`, copied from `request-auth.ts`
  and `routes/platform.ts`.
- `people-rules.ts`: a whole copy.
- `caps.ts`: `approvalCap` and `configRefusal`'s owner-only key test (from `host/people-host.ts:311-318,419-437`),
  `HEAD_BOT_FIELDS`/`HEAD_APPROVAL_MODES` (`head-bots.ts:10,16`), and the body narrowing sets
  (`request-auth.ts:584-653`). Each is a pure function of an `Actor`-like fact record.
- `owner-sites.ts`: the 25 `ownerOrAdmin` and 9 `ownerAuthority` call sites as data (`file`, the route sample, and
  which check it applies). The list is generated once by grep and reviewed by hand.

The `testing/` path keeps these files out of the size ratchet. Fidelity test T1 runs on the step-0 commit: the copy
equals the live functions on the full grid. Afterwards the copies never change.

**Route samples (step 0).** `server/testing/permissions-legacy/route-samples.ts` exports `routeSamples(): {method, path, source}[]`.
Sources:

1. Every `CLIENT_ALLOW`, `SERVICE_ALLOW` and `PLATFORM_ALLOW` regex is expanded into concrete paths:
   - `[\w-]+` → `x0`, `[\w.-]+` → `x0.y`;
   - `u_[\w-]{16}` → `u_` followed by 16 `a`;
   - each `(?:a|b)` alternative, and each `(...)?` with and without;
   - `{m,n}` takes the minimum length.

   A construct the expander does not handle must have an entry in `HAND_SAMPLES`. T2 asserts that each sample matches
   its own rule.
2. A scan of `server/index.ts`, `server/routes/*.ts` and every other non-test server file with a path guard:
   - `path === "/api/..."` literals, with the `method === "X"` on the same line, else all of GET, POST, PUT, PATCH and DELETE;
   - `path.match(/.../)` and `/.../.exec(path)` regexes, expanded as in 1.

   Template-literal and constant paths are missed. Those routes fall back to the default-deny rule below, which keeps
   today's answer.
3. The 11 auth-matrix endpoints.

**Actors.** Each actor is a fact record for both the oracle and the new code:

- person sessions: owner; admin (owner set); admin (ownerless); head of `Ops`; staff in `Ops`; staff in a locked
  department; platform; a person whose row is gone;
- non-person credentials: paired admin device; paired client device; script token; move-in session; loopback owner;
  service; cli;
- **[fix]** edited-data actors for the S-tests (not part of the equality layer): staff with every grantable key at
  `all`; staff holding a clinic role with every grantable key; an admin with every key unticked.

**Context.** `clinicShared` true and false, and `features.sharedComputers` and `features.pythonApp` each on and off.

**Layers** (tests T3 to T5):

1. **Gate.** For every sample × actor × context, the legacy decision is `requiredScope` against `scopesOf`, plus the
   platform and service allow-lists. It must equal the new decision on seeded data. The new decision is part b's
   exported pure function of the gate, `routeDecision(facts, resolved, method, path, features)` (§B-3.6), without
   I/O. [corrected: b owns it]
   - The new default deny: a route not in the declared table needs `DEFAULT_ROUTE_PERMISSION` = `system.unlisted`,
     held by seeded Owner and Admin only. That is today's "admin" default.
2. **Handlers.** For each function moved in steps 5a to 5c, the oracle copy and the new can()-based code give the same
   result over the same grid of actors × targets × changes. Examples: every pair from `createRefusal`,
   `changeRefusal`, `resetRefusal`, `transferRefusal` and `assignRefusal` (`people-rules.ts:51-104`); `approvalCap` per
   actor × bot department × ceiling; every owner-only site × actor.
3. **Wiring.** The unchanged suites pass with no diff to their files (see below), plus one new HTTP suite (T8).
4. **[fix] Viewer.** For every actor × context, the new `viewerFor` (S-3) equals the old one on seeded data (T-S3).
5. **[fix] Refusal bodies.** Where both refuse, the body is byte-identical (S-11, B test 24b).
6. **[fix] Private conversations.** T-S1 over every actor, including "staff with every grantable key at `all`".

**[fix] The route-by-route comparison artifact.** The matrix test also writes
`server/permissions/goldens/route-decisions.json` (sample, method, actor, context → legacy, now), committed and
reviewed like a golden. Its diff against the previous step is the human-readable proof; any row where legacy ≠ now
must be in `EQUIVALENCE_EXCEPTIONS`.

**Golden.** `server/permissions/goldens/seeded-roles.json` (vitest `toMatchFileSnapshot`, updated with `-u`) lists, per
app role, the permission keys it holds by seed, and per declared route rule, its permission. Its diff in review shows
what the seeds mean, and Slice 8's parity tests read it (§D-3.8).

**Intended exceptions** are an explicit list, `EQUIVALENCE_EXCEPTIONS` in the matrix test, with `{sample, actor,
legacy, now, decision}`. Only two decisions may add to it:

- decision 11, G2: routine PATCH, DELETE and run on a clinic go to the author, the bot's editors or an admin;
- decision 9, G4: a head's department add becomes a pending request.

**The unchanged list.** `git diff --exit-code roles/phase0-base -- <files>` is empty at every step's merge, except step 5d
(§D-3.4). The files:

- `server/auth-matrix.e2e.test.ts`
- `server/access-map.e2e.test.ts`
- `server/department-walls.e2e.test.ts`
- `server/department-heads.e2e.test.ts`
- `server/clinic-hardening.e2e.test.ts`
- `server/clinic-people.e2e.test.ts`
- `server/clinic-private-conversations.e2e.test.ts`
- `server/clinic-password-change.e2e.test.ts`
- `server/bot-visibility.e2e.test.ts`
- `server/agent-platform.e2e.test.ts`
- `server/request-auth.test.ts`
- `server/people-rules.test.ts`
- `server/people-store.test.ts`
- `server/routes/people.test.ts`
- `server/routes/team-roles.test.ts`
- `server/host/people-host.test.ts`
- `server/team-access.test.ts`
- `server/host/handoff-walls.test.ts`

#### D-3.4 Steps (each one is a build-step run: tests first, an adversarial review per commit on Opus steps, mergeable into `roles/phase0` alone)

| Step | What | Model | Needs | Merge criterion beyond "its tests pass, unchanged list unchanged, ratchets green" |
|---|---|---|---|---|
| 0 | Oracle, route samples, actor grid; fidelity test. No production change. Tag the base `roles/phase0-base`. | Opus | — | T1, T2 green |
| 1 | C1 catalog and seeds (part a): code, en/ar labels, key ratchet, golden v1 | Opus | 0 | T6, T7; every seed checked against the oracle at the decision level (T3 on seeds alone) |
| 2 | C2 store tables (part b), additive, R2/R3; no reader in enforcement yet | Opus | 1 | T9, T10 |
| 3 | C3 core `can()` + C4 guard rails, pure (parts b and c) | Opus | 1, 2 | T3 (gate layer on the pure function), T11 |
| 4 | Gate switch for person sessions: declared route table, default-deny permission, hook into `resolveRequestAuth` (`request-auth.ts:747`) | Opus | 3 | T3 and T4 green over all samples; T8 |
| 5a | Owner-only and `ownerOrAdmin` handler sites → `can()` | Opus | 4 | T5 (owner sites) |
| 5b | People rules, heads, `approvalCap`, head bot fields, body narrowing → `can()` | Opus | 4 | T5 (people, caps) |
| 5c | Per-item grants over the existing stores (R8): bots, knowledge spaces, mapping sets, tools; **S-3 viewer, S-6 rooms, `viewerOfPrincipal`** | Opus | 4 | T5 (items), T-S3; `access-map.e2e` unchanged |
| 5d | **First** the pure-move commit of the routines block into `routes/routines.ts` (S-7), then the `routine_authors` record, then G2 and G4 as permissions. **The only step allowed to edit the unchanged list**, and only the named assertions (`routes/team-roles.test.ts` C9 `:341`, plus any found, each named in the commit message with decision 9 or 11) | Opus | 5b | T12, T13; exception list = exactly those rows |
| 6 | Edit routes A1–A17 (roles, person edits, bulk, requests), guard rails at write time (incl. S-2, S-10), audit rows R9, the effective set in `GET /api/access/me` [corrected] | Opus | 3, 5d | T11, T14, T15, T-S1; T4 at 0 undeclared |
| 7a | `viewer.ts` gains `can(key)`; the role checks behind each offer move to it; no visible change on seeds | Sonnet | 6 | T16 |
| 7b | Roles page (app roles / clinic roles groups) | Sonnet | 7a | UI tests per part c; en+ar keys present (T17) |
| 7c | Person permissions page from People (five box states) + bulk edit + link to Access Map effective view | Sonnet | 7a | as 7b |
| 8 | Docs and migration note (§D-3.7, §D-3.8) | Sonnet | 6 | links resolve; no claim the code contradicts (reviewer reads the code it cites) |
| 9 | Phase check: the full suite once, then a throwaway review instance with a made-up clinic (owner, 2 admins, a head, staff): click through each seeded role, edit a role, untick a person, roll the instance back to the phase base and forward again (T18) | Opus (lead) | all | the user decides the merge |

Steps 5a, 5b and 5c are independent and may run in parallel worktrees. 7b and 7c are independent too.

#### D-3.5 Data migration, backups and rollback

- **Migration.** There is nothing to convert. The first start creates the new tables and the `permissions_schema` meta
  row (R2) and nothing else. The stores of existing per-item audiences are read in place (R8), and no data is copied
  into `people.db`.
- **Backups.** A clinic install updates through `update.sh`, which keeps the whole data volume (K2). The code makes no
  extra copy: a copy of `people.db` would leave old password hashes lying around with no pruning, for no gain on an
  additive change. A non-Docker install (desktop, dev, review instances) gets one documented line in `self-hosting.md`
  (§D-3.7): `sqlite3 <data>/people.db ".backup '<data>/.backups/people-<date>.db'"`. The `.backups` folder is already out
  of workspace backups (K3). Before any phase check on an instance with real data, run that line (the safe-merge rule).
  Live V2 is never touched.
- **Rollback, by the updater.** The old version comes back with the pre-update data, which has no edits.
- **Rollback, by hand, to a pre-Phase-0 release.** It starts (format unchanged) and ignores the new tables. Everyone is
  back on today's fixed rules, and **personal unticks and role edits stop applying until the newer version runs
  again**. Nothing is lost. This is stated in `self-hosting.md`, and D1 proposes the format step that makes this case
  refuse to start.
- **Lockout recovery.** Owner cannot be edited (R5), so `openmausbot people` owner assignment (`cli-people.ts`) restores
  someone who can repair any role. **requires (part b, §B-3.9 G8):** a write that would leave an ownerless clinic with no active
  holder of the role-editing permission is refused, 409 `last_role_editor`, the same pattern as `last_admin`
  (`people-rules.ts:20,34`).

#### D-3.6 File-size ratchet strategy

- **`index.ts` budget: net 0 lines per step** (1 line of room, K13). The wiring goes through existing factories:
  - The permission store is opened inside `createPeopleStore`, on the same `db`.
  - The checks reach handlers through `peopleHost` deps, so `index.ts` gains no new singleton.
  - The gate hook is one more property on the existing `resolveRequestAuth` options line (`index.ts:13344`).
  - The edit routes are built inside `createPeopleRoutes`, or one `ROUTES.push` that replaces an existing push line.
- **G2 lives in `server/host/bot-access-gate.ts`**, the existing per-writer check (`routineWriter`, `:25`, `:76`) run on a
  clinic too, not in the routines block (`index.ts:15288-15367`). That needs no `index.ts` lines and no path guard (K14).
- **If a step still needs lines**, it first moves a region out in a separate pure-move commit (K15), for example the
  routines block into `routes/routines.ts`. That also lowers the route ratchet counts (`'path === "/'` by 3,
  `"path.match("` by 2).
- **New modules** go in `server/permissions/`. Each stays under 1000 lines, so none is listed. The catalog splits by
  area group if it nears 1000.
- **`request-auth.ts` (809 lines) grows by at most the hook**. The declared route table is its own module
  (`server/permissions/routes.ts`).
- **The front end** has room: `PeopleSection.tsx` is 375 lines, `AccountsSection.tsx` 152, `viewer.ts` 181. The new
  screens are new files under `components/access/` (§C-3.14). [corrected]

#### D-3.7 Docs (step 8)

- **`docs/clinic-roles-guide.md`**
  - `:5`: "Everything here is built" becomes "These are the roles a clinic starts with. The owner and admins can change
    them in Settings → Roles."
  - New section after §D-4, "Changing what a role or a person may do":
    - roles are templates, and changing one changes it for everyone on it;
    - add a clinic role;
    - give or remove one permission for one person (the five box states, with their legend words);
    - bulk edit;
    - everything is in Activity;
    - **[fix]** what "Admins only for now" means (S-2) and why (account hand-over, code on the server).
  - §D-5 "Make someone a head": a head's adds wait for an admin (G4).
  - New how-to "Who may change a shared routine" (G2).
  - §D-6 "What nobody can do" gains the fixed guard rails in the user's words: nobody gives more than they have or
    raises their own; backups and export, hosted AI, Clinic rules and handing over ownership stay the owner's; no
    permission reads another person's private conversation.
- **`devops/docs/agent-app/self-hosting.md`**, "Clinic accounts and roles" (`:1136-1310`):
  - the role-by-action table (`:1149-1163`) is retitled "starting permissions";
  - new subsection "Permissions", covering:
    - the tables in `people.db` (therefore not in workspace backups) and the audit actions (R9);
    - only person sessions are affected (R6);
    - rollback behaviour (§D-3.5) and the `.backup` line;
    - lockout recovery through the CLI.
  - "Moving an existing install to accounts" (`:1308`): nothing to do; the seeds are today's rules.
- **`docs/migration/INVENTORY.md:33`** (row 8): "`people.db` (people, support notices, permission roles and edits)".
- **`docs/features/roles-and-access/PLAN.md`**: Phase 0 state, plus G2 and G4 marked done.

#### D-3.8 The note to the migration team (repo copy, `docs/features/roles-and-access/NOTE-FOR-MIGRATION-TEAM.md`)

Replace "What we ask of you" with these sections:

> **What changes for you in Phase 0**
> - `people.db` gains permission tables (roles, role permissions, role members, personal ticks and unticks) and a `permissions_schema` meta row. The writers are still only Node: the server and `openmausbot people`. Slice 8 moves `people.db` whole, these tables included.
> - Nothing else changes for the Python child. The signed principal keeps its fields. Node still decides every role question and signs the result. `scopes` in the header are now the gate's per-request scopes (an admin unticked on a route that declares `full` arrives without `admin`; a person elevated on a route arrives with it). `isAdmin` in the platform reads keeps its formula (post-gate admin scope AND app-role admin), and `/v1/kb-rights` keeps its shape. Your contract seeds (`clinic_people_seed.ts`, `platform_people_seed.ts`) answer the same while the roles are as seeded.
> - The existing audiences on knowledge spaces and mapping sets stay in `agent-platform.db`, written by Node through the platform's write path. Phase 0 adds no writer.
> - Files we change that may meet yours: `request-auth.ts` (one hook), `people-store.ts`, `host/people-host.ts`, `routes/people.ts`, `routes/team-roles.ts`, `host/bot-access-gate.ts`, `agent-platform/authorization.ts`, `python-app/platform-read.ts`.
>
> **What Slice 8 must port, with parity**
> - The catalog keys. They are permanent and never renamed (retired keys are listed).
> - The seeds, as `be/ai/server/permissions/goldens/seeded-roles.json`.
> - `can()` and the guard rails.
> - The route samples and the actor grid in `be/ai/server/testing/permissions-legacy/`, so that Python's front door can be compared on the same matrix.
>
> **What we ask of you**
> - Tell us if an open slice touches people, team roles, route rules or the agents peer roster.
> - Before Slice 8 resumes, agree with us on the signed `access` claim proposed in the spec (§B-3.16): effective keys with scopes, app role, departments, heads, viewer kind, generation; item questions over the host socket. Phase 0 sends none of it.

#### D-3.9 Not in Phase 0

- Username sign-in, the approval flow and 2FA (A1 to A4, Slice 8). The admin reset that returns a temporary password
  stays as it is.
- Platform admin powers, the support log and named accounts (P1 to P5). `PLATFORM_ALLOW` is unchanged, and Platform is
  not in the editor.
- The 47 management-system roles and their mapping draft (R1, R4). The clinic *can* add roles, but none is seeded.
- Row filters (R3). Patient records stay off (R5). How APIs connect (Q1). Import and pilot (Phase 5).
- The owner's in-app hosted-AI switch (G1 later, after A10). The catalog's owner-only "hosted AI" key has no route yet.
- Bot shell isolation (A10), room privacy (K19), department `access` levels on a clinic, merging access teams into
  departments, Team Cloud roles.
- A Python port, a runtime shadow mode, a feature flag, and the data-format bump (D1).

### D-4. Tests

1. **T1 oracle fidelity** (`server/testing/permissions-legacy/oracle.test.ts`, step 0 only). Each frozen function equals
   the live one over the whole grid. After step 0 the test is retargeted to compare the copies against themselves,
   via their recorded hash, so that nobody edits them.
2. **T2 samples match their rules.** Every expanded sample matches its own regex. Every construct not expanded has a
   `HAND_SAMPLES` entry. The scan finds `server/index.ts` and at least one file per `routes/` module that has a guard.
3. **T3 gate equivalence** (`server/permissions/equivalence.test.ts`). Over every sample × actor × context, the legacy
   decision equals the new decision on seeded data, minus `EQUIVALENCE_EXCEPTIONS`. Each non-person actor gives a
   byte-identical result (R6).
4. **T4 undeclared-route ratchet.** The number of samples that fall to `DEFAULT_ROUTE_PERMISSION` is at most its pinned
   number and only goes down. It is 0 at step 6.
5. **T5 handler equivalence**, one block per moved function (people rules, `approvalCap`, owner-only sites,
   `configRefusal`, body narrowing, item audiences). Oracle and new code agree on the full grid.
6. **T6 catalog key ratchet.** The key list equals the pinned list plus additions. No key is removed unless it is
   moved to `RETIRED_PERMISSION_KEYS`, and a retired key is never reused. Stored rows naming a retired key are ignored
   by `can()`.
7. **T7 golden current.** `seeded-roles.json` matches what the code generates.
8. **T8 permission-matrix HTTP suite** (`server/permissions-matrix.e2e.test.ts`, new file). On a real server with
   owner, admin, ownerless-admin, head and staff, one route per area answers each actor exactly as the oracle predicts.
9. **T9 additive schema.** Open a `people.db` made by the phase-base schema with people and notices in it. After the new
   store opens it:
   - the `sqlite_master` SQL of every pre-existing table and index is unchanged;
   - `people` rows are byte-identical;
   - `('schema','1')` is unchanged;
   - `permissions_schema` is `1`;
   - a second open changes nothing.
10. **T10 rollback read.** Against a `people.db` holding role edits, the phase-base people queries (copied into the
    oracle folder) still list people, owner and counts with the same results. `DATA_FORMAT` is still `{1,1}`, so the
    existing data-format test passes.
11. **T11 guard rails** (with part c):
    - granting above oneself is refused;
    - raising one's own permissions is refused;
    - no key reads another person's private conversation (the catalog has none, and an attempt to add one fails the
      catalog test);
    - owner-only keys are held only where `ownerAuthority` is true, including an ownerless admin;
    - `last_role_editor` is refused with 409.
12. **T12 G2.** On a clinic, staff B's PATCH, DELETE and run of staff A's shared routine are refused. The author, an
    editor of the bot and an admin succeed. Off a clinic nothing changes (the Team Cloud suites are unchanged).
13. **T13 G4.** A head's add answers "pending". Membership and bot visibility are unchanged until an admin approves.
    An admin's add applies at once. `routes/team-roles.test.ts` C9 is updated, and that is the only edited assertion
    in the unchanged list.
14. **T14 edits apply live.** After a role edit, the next request of each holder sees it with no restart, and a
    personal untick wins over every role. A role edit keeps personal edits.
15. **T15 audit.** Every write route in step 6 appends one `people`-category row with the R9 action, the actor, the
    target and before/after keys, and no secret.
16. **T16 viewer offers.** For each seeded role, `can(key)` in `viewer.ts` equals the old helper (`isAdmin`, `isOwner`,
    `isHead`) for every key that replaces it.
17. **T17 locales.** Every catalog key, area, action and box-state label exists in `en.json` and `ar.json`.
17b. **T-S1, T-S3** (§S): private-conversation matrix and viewer equivalence; both block step 5c/6 merges.
18. **T18 phase check on a review instance** (manual and scripted, step 9):
    - seeded walk-through;
    - edit and untick;
    - roll back to the phase base: it starts, and the fixed rules apply;
    - roll forward: the edits are back.

---

## R. Decisions the user may revisit (defaults taken under decision 21; each is built as written unless changed)

New from the critic:
1. **"Admins only for now" (S-2).** Bot tools, every Settings area except Devices, data sources, the Access Map, the Bot
   Builder and `people.edit` (password reset) can be held only by app-role admins. Otherwise a grant could hand over an
   account or run code on the server, which reads anyone's conversation. Lifted area by area after A3, A10 and the
   `Principal.admin` port. Alternative: allow them for anyone, which weakens "no private-chat read".
   In Devices, seeing the list stays grantable, but pairing a device and signing a device out
   (`settings-devices.create/delete`) are admins-only too. Signing out reaches every session but the owner's, so a
   grantee could sign out any admin. Pairing is taken as a cautious default only: admin-scope codes were already
   owner-only on a shared clinic, so a grantee could only make chat-and-approvals (client-scope) codes. Alternative:
   let `create` be granted again.
2. **`Principal.admin` stays the app role (B-0 item 2).** Agent-platform admin powers (organization memory, others'
   runs and follow-ups, team-memory review) are not grantable in Phase 0.
3. **Bot grants do not open rooms (S-6).** Giving someone a Finance bot lets them chat with it, but not read Finance
   rooms.
4. **Routine "author" = creator (S-7).** Shared routines made before Phase 0 have no recorded author: only the head of
   the bot's department and admins can change them (the private-chat person still can for their own). b's "last
   writer" was cut.
5. **Unproven work = Staff template with no departments (S-5).** Routines keep working as today; unticking a key
   from Staff also stops routines from using it.
6. **Limits are owner-only settings** (`clinic.access.*`, per the PLAN rule) rather than constants.
7. **"Backups and export" means workspace backup/export.** The per-area Export column (documents, clinic data,
   activity) is an ordinary permission that admins hold today.
8. **Deleting a clinic role that has people is allowed** (members lose it; their personal changes stay). a refused it.

From the designers (kept):
9. **Per-request admin scope** (b D1). Holding an area at "Everywhere" runs that area's routes as an admin, so the area
   means everything an admin can do there. Narrowed by S-2/S-3/S-4.
10. **Knowledge spaces and mapping sets** (b D2, a R-2): who may use them stays their Access Map audience; Phase 0 pages
    can only remove one for one person. Roles in audiences wait for Phase 4 (Python parity).
11. **Heads' removals are immediate; only additions wait** (decision 9's words). **A head's new account** is created at
    once; its department membership waits for approval (a, b D5, c D3, d D4).
12. **No self-edits at all**, even lowering; **no edit of a role you hold**, so only the owner edits Admin (b D6, c D8).
13. **One version number for all permissions** (b D7): two admins editing at once means one reloads.
14. **Non-person sessions keep today's rules** until Slice 8 (b D9, d D3): paired devices, script tokens, loopback,
    `signIn.admins` addresses without a row, and the platform account (S-9).
15. **Access teams stay** beside roles until Phase 4 (b D10).
16. **Data-format step before the pilot** (d D1): Phase 0 keeps format 1, so a hand rollback to an older release
    silently stops applying unticks. Proposed: `reads: 2`, then `writes: 2`, before the pilot.
17. **No shadow mode and no feature flag** (d D2); equality is proven exhaustively in tests plus the committed
    `route-decisions.json`.
18. **Owner role fixed** (d D5): the CLI owner assignment is the lockout recovery.
19. **Audit rows under `people`** (d D6), not a new Activity filter.
20. **Print** shows "—" everywhere in Phase 0 (a R-1); nothing prints today.
21. **Admin password reset** still hands over a staff account until A2/A3 in Slice 8 (a R-3); S-2 at least keeps it
    with admins.
22. **Hosted AI** is an owner-only row with no switch yet (G1 later); adding engines stays an admin power.
23. **Making/removing admins stays owner-only** (`owner-ownership`), as today.
24. **Admins are seeded with full `access.*`** (new power: today nobody edits roles because none exist).
25. **No request expiry**: pending requests wait until decided or withdrawn (a's 14-day expiry cut).
26. **Screens:** wide Settings pages instead of a full-width view (c D1); a click opens the pop-up (c D2); a head
    learns of a denial only by the request disappearing (c D4); everyone sees their own permissions read-only (c D5);
    «الأدوار» is also used for "turns" in two strings (c D6); Head and app roles show as roles but are changed in
    Departments and Accounts (c D7); bulk apply is all-or-nothing (c D9).
