# Roles and access: handoff

Date: 2026-11-30. Branch: `roles/phase6`, pushed to origin at `7875d545`; the commits after it are local. It contains Phases 0 to 6, the Phase 5 dry run and the leftovers (L1-L8), on top of Phase 1. Not merged.

## What this is
Roles and access for the clinic (about 179 staff, 22 departments) in Clinicle Intelligence. The user's rules:
- **Configure everything from the app,** very granular.
- **Keep flows understandable** and well structured.

Read these first, in the same folder:
- `PLAN.md`: the plan. Its "Decisions made while you were away" sections list every default taken without asking.
- `SPEC.md`: Phase 0, the permission system.
- `SPEC-P34.md`: Phases 3, 4 and 5.
- `SPEC-P6.md`: Phase 6. It is kept with the design notes (`~/clinicle-intelligence-pr49-notes/rbac/design-p6/`), not in the repo.
- `NOTE-FOR-MIGRATION-TEAM.md`: for the migration team, rewritten once for the whole branch. It goes out with the PR.
- `mockups/`: the approved screens.

## What is built
| Phase | What it does |
|---|---|
| 1: gap fixes | A clinic server install keeps conversations on local models (`OMB_DATA_PROTECTION_CONVERSATIONS`, tighten-only; code default unchanged). Department walls apply to every bot-to-bot hand-off. The Python principal's `is_admin` is renamed `has_admin_scope`. |
| 0: permission system | A catalog of areas × actions (View, Create, Edit, Delete, Export, Print, Approve, Use) and per-item grants on bots, knowledge spaces, mapping sets and API tools. Roles are editable templates: Owner, Admin, Head and Staff are seeded to today's behaviour, and clinic roles can be added. Personal ticks and unticks, where an untick wins. Fixed guard rails. One gate (`permissions/`), the edit API (`routes/access.ts`), the Roles page, a person's Permissions page, bulk edit, and heads' additions approved by an admin. |
| 3: platform admin | Clinicle support has a fixed, non-editable role: system behaviour only, with no conversations, files or Knowledge Base text. Content-free views and traces. A support log that only the owner reads; support cannot delete it. Named support accounts through the CLI. Support's own home pages. |
| 4: data by role | Clinic roles grant knowledge spaces and mapping sets (the owner only for finance or restricted sets). Role-only data never reaches shared conversations, rooms or hand-backs. API tools are checked by role for any connector, and new connections are registered automatically. Row filters by department or clinic role. Role import with a dry run and a review table. An "APIs checked by role" screen. |
| 5 (dry run only) | `openmausbot people import FILE --dry-run` and the "Check a staff list" dialog in People. They report counts and problems only, never names or mobiles. Apply answers 409 until username sign-in exists. |
| Leftovers L1-L8 | Small fixes found while building, including role aliases in the role mapping file (`permission_role_aliases`) and request bodies decoded once in the test servers. |
| 6: organisation ids, hand-over, sites | **Ids:** the workspace id is the organisation id. `people.db` has 13 old tables (12 plus `permission_role_aliases`) and two new ones, all labelled with it. A scoped-query checker (C1-C13, `server/tenancy/scoped.ts`) refuses any statement on `people.db` or `agent-platform.db` that does not filter by it; about 55 platform statements gained the filter. Restoring another install's backup is adopted at start. **Cards:** admins-only cards and team-memory review need an owner or admin (P6-0). **Hand-over:** department requests only, no amount cap, 30 days by default (the owner sets the maximum in the app), shown in People. **Sites:** one default "Main branch", renamed in Settings. |

## How it was checked
- Every step had an adversarial review, and each finding was fixed test-first.
- Phases 0 to 5: full suites, once, at the end of each phase (about 41,000 TS tests passed, Python 2,470 passed, 0 failed; the remaining TS failures fail the same way on `main`).
- Phase 0 equivalence: a frozen copy of the old checks compared over every route sample × actor × context. Seeded roles reproduce today's behaviour exactly. Phase 6 added only the hand-over rows.
- Phase 6 end-to-end: 38 files, 488 tests passed, at `7875d545`.
- Rollback: `roles/phase6-base` to `7875d545` to base to `7875d545` passed (the old code runs on the new data, and the new code labels what the old code wrote).
- After those runs, `cda17e87` added rule C13 to the checker. Only the tenancy and `agent-platform` unit files and the scan of literal statements were re-run on it.
- Python parity: two failures that already existed at base, `test_collation_parity` (the handshake, ICU 78.3) and `test_automation_parity` (a deliberate bug). The semantic parity harness was made to pass the scoped-query checker in `cbe03342`. After it, `test_semantic_parity.py` compared Node and Python (73 passed). `test_semantic_replay.py` gave 1 passed and 115 skipped, because no ICU on this machine orders as Node does.
- Hands-on in a real headless browser on throwaway instances with made-up people (Phases 0 to 5).
- **Not checked:**
  - The full suite for Phase 6: it waits for the final PR merge, by Kareem's decision.
  - End-to-end and rollback with C13 (`cda17e87`) in place: a statement built at runtime that C13 refuses would show up only there.
  - The 115 semantic replay comparisons, including the recorder's snapshot through the raw handle (`cbe03342`). They need a machine whose ICU matches Node's.
  - GitHub CI (billing refused earlier runs).
  - A production build.
  - The Arabic wording of the new hand-over and branch strings: it needs a native read.
  - Real clinic data.
  - Fleet servers sharing one Milvus (PLAN.md, R-T6).
- `platform.test.ts` test 4 is slow (about 17 s of its 20 s) and was already slow at base.

## Waiting for the user (Kareem)
1. **The one PR** (Phases 0 to 6 together): not opened. The full suite runs once, right before it is merged. Then send the migration note.
2. **Review the role-to-data draft:** `~/clinicle-intelligence-pr49-notes/rbac/mapping-draft/role-mapping.draft.html` (`.json` is the import file). It is outside the repo by design and never auto-applied: you approve it in the app's import dialog.
3. **Store Manager and Warehouse Manager:** each has two sheets (Inventory and Pharmacy). Which is meant, or both?
4. **Four screens with default rules:** Doctor services, Credit invoice approval, Operating expense request and Activities log report.
5. **The owner's row:** the CEO is not marked in the staff list. The import plans that person as an admin, and the current owner then hands over ownership.
6. **A native read** of the Arabic hand-over and branch strings.

## Waiting for migration Slice 8 (not built, by decision)
- Username sign-in, with email optional.
- The admin-approved first-sign-in and forgot-password flow with a match code.
- A second sign-in factor for support accounts.
- Support resets through that flow; until then support's direct reset is logged.
- Creating accounts from the staff list.
- Python's port of the scoped-query checker and its filters, and the move of the eleven "principal of another workspace" checks to 404 on both sides (R-C2, R-T4). Details in the migration note.
- Check the Milvus question before shared hosting (R-T6).

## Working on it (commands)
- Node 24 is required: `export PATH=/home/clinicle/.vscode-server/bin/8a14f0cc1b08d531eb83255ea3764ae22aa932b5:$PATH TMPDIR=$HOME/.cache/ds-tmp`. The older path is gone.
- `node_modules` in a worktree is a symlink to `~/clinicle-intelligence-pr49/node_modules`: never run `pnpm` there.
- Never open a live `people.db` or `agent-platform.db`: tests build their own in a temp folder.
- Tests: `node_modules/.bin/vitest run --config fe/desktop/vite.config.ts --root . <paths>`, with `OMB_VITEST_E2E=1` for e2e.
- Python: in `be/app`, `UV_PROJECT_ENVIRONMENT=$HOME/.cache/pr49-roles-venv uv run --frozen --all-extras pytest`. Crosslang tests also need `OMB_CONTRACT_NODE=$(which node)`.
- `index.ts` and other big files are at their size ratchet: put new code in modules.
- A test that reads a non-English locale must be added to `VITEST_SUBSETS["locale-tests"]` (`devops/scripts/agent-app/ci-scope.mjs`).
- A throwaway server forks a child that holds the port: stop it by its data folder, not by the parent pid.
- Commit as `git -c user.name="Kareem Zalloum" -c user.email=350968563+Kareem-Zalloum@users.noreply.github.com commit`.
- Never touch live V2 (8799/8800/5199, `~/.openmausbot`). A local preview may run on 127.0.0.1:5940 (scripts in `~/pr49-preview`); leave it alone.
- The real staff list (Desktop `User List.xlsx`) never goes into the repo, tests, logs or prompts.
