# Roles and access: plan

Draft, 2026-11-29, written on `main` at `7852461e` (not committed).

Inputs:
- The assessment notes: `~/clinicle-intelligence-pr49-notes/rbac/node.md` and `plans-and-python.md`.
- The user's decisions: `~/clinicle-intelligence-pr49-notes/rbac/decisions-2026-11-29.md`.
- The clinic's user list (179 people, 22 departments) and its management system's 47 role sheets (313 screens × create, read, update, delete, print, export).
- The staff list holds real names and mobile numbers. It never goes into the repo, logs, tests or prompts. Tests use a made-up list of the same shape.

Rules for this plan:
- Small changes in the code that exists, with no new services.
- Every new limit, list and wording is a setting with a default.
- Each change gets a test written first.
- Tests: only what the change reaches, run once. The full suite runs once, before a merge.
- Merging is the user's decision.

## User rule: configure from the app
"Anything that can be configured must be configured from the app itself." Example: an admin opens a user's settings and chooses exactly what that user can do, at a very fine level (user, 2026-11-29).

User rule: "maintain user flow understandability, and structure of thing you create" (2026-11-29). In practice:
- Permissions are grouped by area, with plain en/ar labels.
- Every screen shows where a permission comes from (which role, or a personal edit).
- Nothing needs ticking to start: the seeded roles already work.
- The screens are shown as mockups before they are built.

## The model (revised 2026-11-29)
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

## Phase 0: the permission system (the base for everything else)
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

## Phase 1: close the gaps (small; independent; do first)
| # | Change | Where | Size |
|---|---|---|---|
| G1 | **Built (revised 2026-11-29).** The code default stays `any`, so desktop and dev installs keep working. A new install setting, `OMB_DATA_PROTECTION_CONVERSATIONS` (`local-only`, `approved` or `any`), can only lower that default. The clinic server stack sets it to `local-only` on install and on a plain update. A hosted model can be unlocked only by a trusted administrator file on a protected install. An owner in-app switch comes after bot shells are isolated (A10). | `data-protection/policy.ts`, Python `dataprotection/policy.py`, `devops/deploy/*` | done |
| G2 | A shared routine can be changed, deleted or run only by its author, the bot's editors or an admin. In C3 this becomes the routine permissions. | `index.ts` routines block (~15312), `host/bot-access-gate.ts:40` | S |
| G3 | **Built.** Department walls apply to every hand-off: delegate, consult, notify, post, start_thread, retry, Chief routing, rooms and the rosters a bot sees. A bot may hand work only to bots the asking person can use. Work handed into another room needs every member of that room to be usable. With no proven person (routines, webhooks) only General bots are reachable, and the routine's note never names the walled bot. Refusals never name a hidden bot. Off a clinic, nothing changes. | `host/handoff-walls.ts`, `index.ts`, `refused-handoffs.ts`, `chief-of-staff.ts`, `agents-catalog*` | done |
| G4 | A head's "add person to department" becomes a request that takes effect when an admin approves it. The approval is a permission (C1). | team-roles routes, People UI | M |
| G5 | **Built.** `Principal.is_admin` is renamed `has_admin_scope`, with a note that owner-only routes use Node's signed owner decision | `be/app/src/clinicle_app/core/principal.py` | done |

Rooms stay as they are; admins still read every room (user's choice).

## Phase 2: sign-in and passwords
| # | Change | Size |
|---|---|---|
| A1 | **Username as the identity.** People get a unique username, and email becomes optional. Sign-in takes "Username or email". Access-team members and SQL row filters key on the person's id, not their email (`schemas.ts:127` `person_email`). Existing rows are migrated. | L |
| A2 | **Approval flow for first sign-in and forgot password.** The admin never sees a password. See below. | M–L |
| A3 | The admin reset route stops returning a temporary password (`routes/people.ts:219`). That applies to support too (`people-rules.ts:89`). | S (part of A2) |
| A4 | **Second sign-in factor (TOTP)** for platform admin accounts. None exists in the app today. Optional later for owner and admins. | M |

A2 flow:
1. On the login page the person enters their username and presses "Set up / forgot password".
2. The server keeps **one pending request per account**. A second press, from any tab, shows the same pending request and creates no new one until that request is denied or expires.
3. The requesting browser gets a secret request token and a short **match code**.
   - The person reads the code to the admin.
   - The admin's approval screen shows the code, the time and the browser.
   - The admin approves only if the code matches what the person reads out.
4. After approval, only that browser can set the new password, within a time limit. Another browser sees only "A request is pending, contact your admin".
5. Every request, approval, denial and expiry is written to the admin activity log.
6. Settings with defaults:
   - request lifetime;
   - setup time limit after approval;
   - match-code length;
   - requests per hour per address.

## Phase 3: platform admin (Clinicle support)
| # | Change | Size |
|---|---|---|
| P1 | **Powers:** everything about how the system behaves (settings, bots, people, engines, logs, health, updates, debugging). **No** patient data, personal conversations, files or Knowledge Base contents. The content routes refuse the platform role on the server, with tests per route. | M |
| P2 | **No acting as a user:** no view-as and no sign-in as someone else. Support's direct reset of an owner's or admin's password is removed. Support uses the A2 flow like everyone else, plus the Access Map's effective-access view for "why can't they?". | S |
| P3 | **A support log the owner can read:** every support session and action. Support cannot delete or prune it; it has its own retention setting. The admin activity log (`admin-activity.ts`) is the base. | M |
| P4 | **Only named Clinicle accounts:** the clinic cannot create or promote a platform account. A4's second factor is required. | S |
| P5 | **Debugging without content:** first check what errors, traces and turn records show today. Then hide message text and file contents from support's views where they appear. | M (after the check) |

## Phase 4: data access by management-system role
| # | Change | Size |
|---|---|---|
| R1 | Each management-system role becomes a role in the permission system (47), holding its data grants. Import gives each person all their roles. | S |
| R2 | **Grants per team.** These exist today: mapping sets (SQL views and columns) and knowledge spaces already check team audiences (`agent-platform/authorization.ts:119,127`). New: API tools get the same audience check on every call. How the APIs connect is still open (Q1). | M–L |
| R3 | **Row filters by role or department** (e.g. a doctor sees their own appointments), in addition to the existing workspace and person filters (`sql-guard.ts:13`) | M |
| R4 | **A first mapping draft from the 47 sheets.** Each role's read rights on report and data screens become a proposed list of what that role may ask about. The clinic reviews it; the mapping is data the clinic edits, not code. | M (my work, clinic reviews) |
| R5 | Patient medical records stay off until the PHI review (owner question A3) | — |

## Phase 5: import and pilot
| # | Change | Size |
|---|---|---|
| I1 | **Import from the Excel list** with a dry run:<br>- split the glued role names against the known role list;<br>- map departments;<br>- create accounts waiting for first sign-in (A2);<br>- flag the 2 duplicate names and the 5 role names that have no sheet (Super Admin, SysAdmin, Store Manager, Warehouse Manager, ID Verification).<br>The dry run reports counts and problems, never names. | M |
| I2 | **Top roles:** the CEO is owner, and the IT people (Super Admin, SysAdmin) are admins | XS |
| I3 | **Pilot:** import all 179, but only the pilot departments' accounts are active. The rest are switched on by department later. | S |

## Order and method
1. Phase 1 first: small, and it closes the worst gaps.
2. Phase 2 next. A1 is the largest and riskiest change (identity), so it is built on Opus with an adversarial review per commit.
3. Phases 3 and 4 can then run in parallel.
4. Phase 5 last, tried on a throwaway copy with a made-up list, then the real list.

Each phase is one PR. Live checks run on a separate review instance, never live V2.

## Decisions on the open questions (2026-11-29)
- Q1, APIs: not known yet. R2 builds the role check so it works on every tool call, whatever the connection (MCP, HTTP or a connector). The connection is decided later.
- Q2, Slice 8: **wait for Slice 8.** A1 (username identity), A2 (approval flow) and A4 (2FA) are built in Python as part of Slice 8, not in Node.
  Consequences:
  - The real-list import (I1) and the pilot (I3) wait for Slice 8, because the staff list has no emails.
  - P2 needs A2 to replace support's direct reset. Until then, removing support's direct reset leaves only the owner's own reset.
  - Phases 1, 3 (except P2), 4 and an import dry run on a made-up list can go ahead now.
- Q3, pilot: Reception (19), Finance (6) and Nurse (50). Nurses work with clinical data, so their pilot also waits for the PHI review (owner question A3). Nurse bots get no patient-record access before that review.
- Q4, mapping review: Kareem reviews the R4 draft before it goes to the clinic.

## Order (updated after the configurability rule)
1. Phase 1 (G1, G3, G5) now; these are small and independent. G2 and G4 are built as part of Phase 0.
2. Phase 0 (C1–C6): the permission system in Node, after telling the migration team.
3. On top of Phase 0: Phase 3 (P1, P3, P4, P5), Phase 4 (R1–R4) and the import dry run on a made-up list.
4. With Slice 8: A1–A4, then P2.
5. Then the real import and the pilot: Reception and Finance first, and Nurse after the PHI review.

## Decisions made while you were away (2026-11-29, standing approval "continue through the phases")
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

## Phase 0 state (2026-11-30, step 9 done)
- Built on `roles/phase0` (worktree `~/pr49-roles-p0`) in steps 0–8. Each step was reviewed adversarially and fixed test-first. Not pushed or merged.
- **Full suites, once:**
  - TS: 40,831 passed. After rerunning the failures alone, 11 files fail the same way on `main`, and the 3 files that failed only here are fixed.
  - Python: 2,470 passed, 0 failed (1,383 skipped).
- **Hands-on check** on a throwaway instance with a made-up clinic (7 people, 3 departments):
  - The Roles page, the Staff role, People and a person's Permissions page were checked in a real headless browser.
  - It found 4 bugs the tests missed (Permissions button, requests 403, two cramped layouts) and a stale Departments sentence. All are fixed.
  - An admin untick of one permission works, is audited, and survives a restart. A self-edit is refused.
  - Rollback: the `main` code starts on the new data, sign-in and bots work, and the new tables don't get in its way. Forward again keeps the edit.
- **Left, small:**
  - The Settings sidebar and closing Settings don't ask before dropping unsaved permission drafts.
  - In Arabic, app role names show in English in the role list.
  - Department requests need sidebar sections, so a clinic with only `team-roles.json` departments shows none.
  - `GET /api/access/requests` is gated on `departments.edit`, while spec A13 accepts `departments.approve` too.

## Phases 3, 4 and 5 dry run: spec (2026-11-30, while you were away)
- `SPEC-P34.md`: 3 designers plus a safety critic, checked by the lead. It is built on branch `roles/phase34` (worktree `~/pr49-roles-p34`) in the order of §2.2. §R lists 28 defaults. The ones you'd notice:
  - **Support's reach is narrower than decision 12.** Support can't change bot instructions, tools, MCP servers, skills, connections or general config, and people and access are read-only for support. Each of those can carry content out.
  - Support's traces cover private conversations, without text, titles or people.
  - Only the owner can read the support log, and read-only browsing is logged too.
  - Support's direct password reset of the owner or an admin stays until Slice 8. It is now logged with its reason.
  - Only the owner can open a finance or restricted data set to a clinic role.
  - New API connections are checked from day one.
  - Shared conversations and rooms turn role-scoped data off.
  - The CEO is not marked in the staff list, so the import picks the CEO by row and plans them as an admin; the current owner then hands over ownership.
  - The real list repeats 2 rows in all 7 columns, so the import makes 177 accounts, not 179.
- The draft mapping from the 47 role sheets is written to `~/clinicle-intelligence-pr49-notes/rbac/` for your review, not to the repo. Nothing applies it until you approve it in the app's import dialog. Four screens get default rules marked for your review: Doctor services, Credit invoice approval, Operating expense request and Activities log report.

## Phase 3 state (2026-11-30, built on `roles/phase34`, not pushed or merged)
- **Built:**
  - Support's fixed role (`permissions/platform.ts`): only `PLATFORM_ROUTES` reach a platform session, and nothing else.
  - The support log (`support_log` in `people.db`): written before each request runs, and a request is refused if the row cannot be written. The owner reads it in Settings → Data → Support log. Retention is `clinic.supportLogRetentionDays` (365, 30 to 3,650).
  - Support's own page with the tabs Overview, Bots, Engines, People, Traces and Updates. It can change a bot's engine within the AI policy. Traces carry an error class and a length, never text.
  - Named support accounts only: `openmausbot platform add EMAIL --name NAME`. Add, remove and reset on the command line write a log row.
  - The Roles page shows "Clinicle support" as a fixed role with no People tab.
- **Not built (Slice 8):** the second sign-in factor and P2's removal of support's direct password reset. Support's reset of the owner's or an admin's password stays, now logged with its reason.
- **Left, small:** a shell on the server can still edit the support log file. The log has no live frame; the page has a Refresh button.

## Phase 4 state (2026-11-30, built on `roles/phase34`, not pushed or merged)
- **Built:**
  - Clinic roles can hold a Knowledge Base or a data set (`permission_role_items`). A finance or restricted set opens to a role only by the owner.
  - API tools checked by role (`permission_api_tools`, routes under `/api/access/api-tools`), new connections registered on their first day, and a turn's tool scope narrowed to what the asker holds.
  - Rows by department or clinic role in a mapping set (`rowFilter`), with a panel in Bot Builder's mapping form. Profiling of such a view keeps structure only.
  - Conversation marks: a shared conversation or a room does not hand role data to someone who does not hold it.
  - The role import (`POST /api/access/roles/import`) and its dialog in Settings → Roles. Medical records stay held (`clinic.access.heldAreas`).
- **Not built:**
  - A screen for the registered API tools list in Settings → Roles (the routes exist).
  - Boxes for a Knowledge Base or data set on a clinic role's page. Grants come from the import.
  - The draft mapping from the 47 sheets is not in the repo; it lives in `~/clinicle-intelligence-pr49-notes/rbac/` for review, and an unapproved draft imports no grant.
  - Python: the row filter forms and the `granted` check (see NOTE-FOR-MIGRATION-TEAM.md).
- **Left:** your review of the draft mapping, including the four screens with default rules; the PHI review (patient medical records stay off); a registered MCP server's own tool calls cannot be marked in a conversation, only kept off a turn whose asker does not hold them.

## Phase 5 state (2026-11-30, built on `roles/phase34`, not pushed or merged)
- **Built:** the staff-list check, dry run only: `openmausbot people import FILE --dry-run`, `POST /api/people/import/dry-run` and the "Check a staff list" dialog in Settings → People. It reports counts and problems and never a name or a phone number. It saves nothing. The command line opens `people.db` read-only.
- **Not built (waits for username sign-in, Slice 8):** the import itself, the tables for it, and the pilot hold per account. `POST /api/people/import` answers 409 `import_needs_usernames`, and the dialog's Import button is off. The notes for Slice 8 are in SPEC-P34.md P5 §3.8.
- **Left:** you check the real list on the clinic machine yourself. The real list never enters the repo, the tests or a prompt. Import the role mapping first, so the check finds the clinic's data roles.

## Phases 3, 4 and 5 dry run: state (2026-11-30, all built and checked)
- Built on `roles/phase34` (worktree `~/pr49-roles-p34`) in reviewed batches; every finding was fixed test-first. Not pushed or merged.
- **Full suites, once:**
  - TS: 41,072 passed. Of the 14 failing files, 11 fail the same way on `main`. One was a load flake that passed alone. The two that failed only here are fixed in `7ae4f195`: native selects, and a click bug in the import dialog where a row-wide `<label>` could tick the first box.
  - Python: 2,470 passed, 0 failed.
- **Hands-on check** on a throwaway instance with a made-up clinic and a made-up support account:
  - The Roles page has "APIs checked by role".
  - People has "Check a staff list".
  - The CLI dry run on a made-up sheet prints counts and row numbers only.
  - Support's home shows counts, owner and admins, bots and Change engine. Conversations and the support log answer 403 to support.
- **Left for you:**
  - Review the role-to-data draft in `~/clinicle-intelligence-pr49-notes/rbac/mapping-draft/`.
  - Answer which sheet Store Manager and Warehouse Manager mean.
  - Check the 4 screens with default rules.
  - Pick the owner's row: the CEO is not marked in the staff list.
- **Waiting for Slice 8:** username sign-in, the password approval flow with a match code, the second sign-in factor, support resets through that flow, and creating the accounts from the staff list.
- **Small items:**
  - The "Owner's row in the sheet" label sits flush against its field.
  - Support's Bots tab shows "·" for a bot with no engine set.
  - The older "Make owner" help for a locked-out owner is still offered to support.

## Phase 6 state (2026-11-30, built on `roles/phase6`, not merged)
- **Built** (spec `SPEC-P6.md`, kept with the design notes; steps P6-0 to P6-12, each reviewed and fixed test-first):
  - P6-0: admins-only cards and team-memory review need an owner or admin, not just `bots.approve` at `all`.
  - Organisation ids: the workspace id is the organisation id. `people.db` has 13 old tables plus two new ones (hand-overs, sites), all labelled with it. The scoped-query checker (rules C1-C13) refuses any statement on either store that does not filter by it, and about 55 `agent-platform.db` statements gained the filter.
  - Sites: one table, one default site "Main branch", renamed in Settings ("Branch name"). Nothing reads it for access.
  - Hand-over: department requests only (`departments.approve`), no amount cap, 30 days by default (the owner sets the maximum in the app), shown in People under "Approvals handed over".
- **Checked:** Phase 6 end-to-end files and a rollback from the Phase 6 code to its base and back, both at `7875d545`, before C13 (`cda17e87`). Python parity: `test_semantic_parity.py` compared Node and Python. The 115 semantic replay comparisons were skipped, because no ICU on this machine orders as Node does. Details in `HANDOFF.md`.
- **Not done by decision:** the six Node-only "principal of another workspace" 403s stay until Slice 8 (R-C2), and Python gets no change (R-T4). The migration note lists both.
- **Left, small:** the Arabic wording of the hand-over and branch strings needs a native read.

### Open items added by Phase 6
- **R-T6: fleet servers sharing one Milvus: knowledge-base passages carry no tenant (inferred, unconfirmed); check before shared hosting.** No code was written for it. It matters only when several clinics' servers use one Milvus.
