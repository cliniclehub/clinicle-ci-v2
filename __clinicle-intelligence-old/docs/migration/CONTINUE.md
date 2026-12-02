# Continue here (state after the fix-all batches, 2026-11-29)

For whoever takes over the Node → Python migration. Read this first, then [BLOCKERS.md](BLOCKERS.md) and
[DECISIONS.md](DECISIONS.md); [STATUS.md](STATUS.md) has the slice table and [queue.json](queue.json) the same state for
tools. Where this file and an older one disagree, this one is newer. This file holds the single list of what is open:
questions only the owner can answer ([A](#a-questions-only-the-owner-can-answer)), what must be settled before anything
is turned on ([B](#b-before-anything-is-turned-on)), and the open security items ([C](#c-security-items-still-open)).

In this file "owner" is the user who owns the project, also its data-protection (PHI) reviewer (DECISIONS 31). Where
the plan or BLOCKERS says an app is a store's "owner", that means its only writer.

## Slice 9 and 10 safety tests (2026-11-30)

**2026-11-30.** The pause (DECISIONS 119) was lifted for the Slice 9 and 10 safety tests only (DECISIONS 142). **9a and 10a are merged** (PR #95, `main` `945df1ff`): they record today's Node behaviour. Gates on `c55930b7` (macOS): pytest 3,462 passed, 516 skipped; vitest 38,791 passed, 116 skipped; packaged check passed. Not run: Linux, CI, the other end-to-end files. Slice 8 waits for `roles/phase34`; no store or turn owner is built.

## The fix-all batches (2026-11-28 and 29)

The owner, in substance: do what is right, fix everything, don't ask. The lead decided the open questions **on the
owner's delegation** (DECISIONS 122 to 124; list A marks them) and the open bugs and security items were fixed by area, some in part,
in two batches. Nothing was turned on.

| Batch | State |
|---|---|
| 1: documents on macOS, forwarding and shadows, automations, agent platform and SQL, tests and Linux | **Merged**: PR #84, `main` `41fb5cdd` |
| 2: Knowledge Base, audit log, sign-in and request framing, key files and passwords, the Team Cloud export, end-to-end test fixes | **Merged**: PR #85, `main` `b74efbc6`; its tree equals the tested head `fe67fccf` (`121c4418`, then the test and CI-selection fixes `9ed89377` and `fe67fccf`). These records follow it |

| Check | Result |
|---|---|
| Batch 1 gates, on `5a49aec1` (macOS) | vitest (without the end-to-end files) 38,413 passed, 0 failed, 116 skipped; pytest 3,191 passed, 0 failed, 516 skipped; packaged check passed |
| Batch 1 Linux (third run), on `5a49aec1` | 2,595 passed, 1 failed, 14 skipped (a subset); image and ICU smoke passed; C34 and C35 passed. The failure was a test race that `main` also had (inferred for Linux from the same failure reproduced on the Mac), fixed in `48099ecf` and `1cf62ea5`; at the merge only those three test files were rerun, and the second commit left 3 pyright errors on `main` (fixed in batch 2) |
| Live SQL Server, the demo, read only | The reader login passed 6 integration tests, 8 connection checks and governed loads among them; the `sa` login was refused ("This login can change data or schema…"), so BLOCKERS row 24 is checked for those two logins; a non-administrator login with write rights was not tried. The first integration group was not run: it needs a disposable server, and a new container would need a EULA accepted |
| End-to-end files on `main` `41fb5cdd` | 353 files: 337 passed, 13 skipped, 3 failed. Fixed on `fix/all-e2e`, in batch 2: one was a product bug (`harness/registry.ts`: a downloaded model list dropped every engine's status), two were faults in the test harness (one a port race; the other, a 403, likely the same, not proven) |
| Independent review of batch 2's final merge (`1d5ddf9f..121c4418`) | Ready; nothing new in product behaviour. One medium in test tooling is open: some test servers can still reach this machine's Milvus ([BLOCKERS, Open items](BLOCKERS.md#open-items-after-the-fix-all-batches-2026-11-29)) |
| Batch 2 gates, on `121c4418` (macOS) | Install, ruff and pyright, `tsc`, oxlint, the guard tests and the `index.ts` line count passed; vitest (without the end-to-end files) 38,706 passed, 1 failed, 116 skipped, 3 todo; pytest 3,319 passed, 0 failed, 516 skipped; packaged check passed. The failure (`devops/scripts/agent-app/ci-scope.test.ts`): the new `be/ai/server/testing/port-taken.e2e.test.ts` was not in the locale-tests list. Fixed in `fe67fccf` (the list and its pinned copy); rerun after it: `ci-scope`, three other CI-selection test files and the ratchet and comment tests (8 files, 209 passed), `tsc` and oxlint. The full suites were not rerun after `fe67fccf` or `9ed89377`, both later than the reviewed range |
| Batch 2 Linux (fourth run), on `121c4418` | 2,701 passed, 1 failed, 14 skipped (a subset); image and ICU smoke passed. The failure: no corpus case caught one planted audit-writer bug on Linux, in a file that had not run in the earlier Linux runs. Fixed in `9ed89377`; the audit parity and round-trip files then passed on Linux and the Mac (62 tests each) ([BLOCKERS](BLOCKERS.md#fourth-linux-run-2026-11-29)) |
| Batch 2 end-to-end files, on `fe67fccf` (macOS) | Fake engines, Docker made unreachable, `clinicle-milvus` stopped for the run and started again after it: 354 files, 341 passed, 13 skipped, 0 failed; 1,748 tests passed, 120 skipped. The full vitest and pytest suites were not rerun after `9ed89377` and `fe67fccf` |

The audit area's last review (`7621a72f`) was not ready on wording; `6e1210a0` corrected it. No later review that names
that commit was found.

**For the owner to look at**, though decided or built:

- `orjson` is now 3.13.0, so its MPL-2.0 licence is accepted by the lead (A2).
- A table with a header over 4,400 characters, or a column name over 550, is now left out of the Knowledge Base: rows
  that were searchable before can stop being searchable at the next upload, edit or re-sync, for Markdown and PDF with
  no message (DECISIONS 125; batch 2).
- The server no longer downloads the model list and prices from a third party's repository unless that is switched on
  (A26, DECISIONS 136). Both Compose setups now build this checkout
  (DECISIONS 137); an install the installer made still runs the upstream image, which does not have this change (A28).
- Announcements are off unless `OMB_ENABLE_ANNOUNCEMENTS_FETCH=1` (DECISIONS 138): no download and no card.
- The community team library is off unless `OMB_ENABLE_TEAM_LIBRARY_FETCH=1` (DECISIONS 139): Templates shows no community
  team and a Chief of Staff finds none.
- Usage analytics are off until a person turns them on in Settings (DECISIONS 140). A choice already made is kept.
- `@devs` bug reports are off unless `OMB_BUG_REPORT_URL` names where they go (DECISIONS 141): nothing is sent or asked,
  and unsent reports saved earlier are dropped with a line in their chat.
- Team Cloud must not be offered before its export gaps are resolved ([BLOCKERS, Team Cloud export](BLOCKERS.md#team-cloud-export-a-blocker-before-team-cloud-is-offered)).

**Still not done:** Slices 8 to 10 and 5g are paused. No deploy and no production. GitHub CI does not run (billing). No
patient-data (PHI) review (A3). The Python app has no operating system account of its own (A10). No branch was deleted.
Every Python route group, shadow and switch is still off. amd64 images were not built. What the batches left open:
[BLOCKERS, Open items](BLOCKERS.md#open-items-after-the-fix-all-batches-2026-11-29).

## Where the migration stands

This describes `main` of `Ahmad-Zaid-Abudalhoum/clinicle-intelligence-pr49` once 4d2 (`migration/slice-4d2`, head
`b9ee1176`) and these records are in it. Pull requests #35 to #55 were merged first (`main` `48f9e3d7`); 4d2 and then
these records follow them. A later pull request changes what is said here: update it with that pull request.
Merged since: #56 to #83 (4d2 and its records, documents and speech, two merge trains of held-secret and sign-in fixes,
`feat/held-stored-data`, the Python-feature setup and the fixes for C32 and C33), #84 (batch 1 above) and #85 (batch 2 above).

| Slices | State |
|---|---|
| 0 to 3, 4a to 4c2, 4d1, 5a to 5f, 6a, 6b, 7a to 7f | Merged. 4d1 (an embeddings and Milvus client) is used only by 4d2, 5e and 5e2 are groundwork nothing turns on, and 5f is a library nothing serves |
| 4d2 | Merged, off by default (`OMB_PYTHON_VECTORS` unset). Built, and independently reviewed at `bf5c010e`: ready, 3 low findings; two were fixed afterwards (`cca2edee`, `247f11f6`); the third, the milliseconds between Node's check and the app's send or store, stays open until the owner accepts it (A18, C28). A test that failed on the reviewed commit (the new switch was not listed in `bot-box/env.test.ts`) was fixed in `b9ee1176`. None of these three commits was re-reviewed when this was written. Never run against a real Milvus or Ollama (stubs only); on Linux only its Python unit tests ran (2026-11-28) |
| 5g, 5i | Deferred (DECISIONS 66, 69). The owner paused 5g with Slices 8 to 10 on 2026-11-28 (DECISIONS 119) |
| 5h, 7g | Out of scope (DECISIONS 31) |
| 6c | Not planned: the audit chain stays in Node (DECISIONS 31) |
| 8 to 10 | **Paused by the owner on 2026-11-28** (DECISIONS 119), but **Slice 8 was un-paused on 2026-11-30** (DECISIONS 144; not started). None is built. Before the pause (DECISIONS 113): the wait for a stable release (DECISIONS 40) was dropped, with the order 8, 9, 10, off by default, Docker and Linux first until the owner decides desktop, npm and Windows |
| New features in Python (`feature-*`, not a slice) | Built, off by default, with one starter, `feature-notes`, merged after `feat/held-stored-data` (PR #74 to #79). How to add one: [FEATURES.md](../../be/app/FEATURES.md). Tried on macOS, and first on Linux (2026-11-28, arm64): **both images built, the server image's smoke passed, part of the Python tests ran with 6 failures** ([run](BLOCKERS.md#first-linux-run-2026-11-28); DECISIONS 114 to 118). A [second run](BLOCKERS.md#second-linux-run-2026-11-28) passed those 6 and found two new test problems (C34, C35, fixed since in batch 1) |

**Everything is off by default.** Nothing starts without `OMB_PYTHON_APP=1`; a route group is forwarded, and a store
owned by the app, only while the group is named in `OMB_PYTHON_ROUTES` (`python-health` alone is on whenever the app
runs); a library is shadowed only while named in `OMB_PYTHON_SHADOW`; the app embeds, ranks and prepares the Knowledge
Base's vectors only with `OMB_PYTHON_VECTORS=1`. Rollback is removing the name (or unsetting the switch) and restarting.

## Last gates

On `1857f014`, whose tree is `main` `48f9e3d7`'s (PRs #54 and #55), macOS, Node 24, Python tests on 5 workers:
install, ruff, ruff format, pyright, `tsc`, oxlint, CI source guards, `index.ts` line count and the packaged server
passed; vitest without e2e 37,681 passed, none failed, 115 skipped; pytest 2,858 passed, 471 skipped, 10 failed and one
test deselected because it never ends: all PR #33's document tests (C, "Tools, dependencies and tests"). Not run: e2e
files, Linux. CI does not run on this account.

Later gates are in the table of the fix-all batches above. Those of this section's `1857f014` ran before 4d2. The gates of the merge that brings 4d2 and these records into `main` are not recorded in
this file: see that pull request. 4d2 has been run against stub Ollama and Milvus only; on Linux only its Python unit tests ran, in the [first Linux run](BLOCKERS.md#first-linux-run-2026-11-28) (2026-11-28). **Since:** the `knowledge_ask` and `knowledge_vectors` contract files passed in the [fourth Linux run](BLOCKERS.md#fourth-linux-run-2026-11-29) (2026-11-29, stubs); `knowledge_write` was not run there.

| Merge train | Pull requests | `main` after it (the tree its gates ran on) |
|---|---|---|
| 1 | #35 to #38 | `7c5fe2cd` (gated as `5c462d5b`; `DECISIONS.md` and `queue.json` differ) |
| 2 | #39 to #43 | `6b0f377f` (`4b46eb2b`) |
| 3 | #44 to #48 | `895e4cf4` (`7c9e21bc`; pytest ran on `7eb6343f`, which differs in four TypeScript test files) |
| 4 | #49 to #51 | `174d8170` (`121f8e11`) |
| 5 | #52 | `9af4dcc4` (`9b9fd073`) |
| 6 | #53 | `266cdd5c` (`b58df342`) |
| 7 | #54, #55 | `48f9e3d7` (`1857f014`) |

Each pull request's description has its gate results and review verdict. The merges of train 7, and what 7e and 7f took
in after their slice reviews, were checked by someone other than their author: ready (PR #54, #55).

The fixes for C32 and C33 merge together with this record. Their gates on the Mac: vitest 38,302 passed, 0 failed, 115 skipped; packaged check passed; Python 3,152 passed, 506 skipped, 12 failed: the 10 known macOS document tests, and 2 contract tests (one port collision, one webhook address read) that passed 5 of 5 times run alone (one sandbox test that never ends on macOS is left out). Linux, in part:
the [second Linux run](BLOCKERS.md#second-linux-run-2026-11-28).

## A. Questions only the owner can answer

| # | Question | Needed before | Source |
|---|---|---|---|
| A1 | **Answered 2026-11-27: "No, build it".** 4d2 is built and in `main`, off by default. Two writers of the `knowledge_*` collections are accepted while chat stays in Node; the flag is `OMB_PYTHON_VECTORS`; Python gets no Milvus token (as DECISIONS 31). What it leaves to the owner is A18 to A22 | Answered | Owner, 2026-11-27; DECISIONS 95; [4d spec](specs/slice-4d-embeddings-milvus.md#open-questions) 1 to 4; queue `4d2` |
| A2 | **Lead, on the owner's delegation (DECISIONS 123): upgraded to 3.13.0 in batch 1, licence accepted; for the owner to confirm.** Was: `orjson` is held at 3.11.5, which has advisory GHSA-hx9q-6w63-j58v. Keep it, or accept the licence `MPL-2.0 AND (Apache-2.0 OR MIT)` and move to 3.11.6 or later? | Serving anything of 5f (5g) | DECISIONS 83; BLOCKERS, 5f |
| A3 | **Stays with the owner** (DECISIONS 124). Patient-data (PHI) reviews. None is recorded for: PR #33 (documents and speech, already on `main`, behind no Python flag), the three 5d read groups, the `policy` shadow (6b), the `admit` shadow (7b), `automation-webhooks` (7e), `automation-app-events` (7f), `knowledge-ask` (4b2b) and the `analytics` shadow (5b). Slices 3 and 4a to 4b2a were merged before a reviewer was named | Turning each on for anything but synthetic data (PR #33: it is already on `main`) | DECISIONS 31, 41; flagged in PR #33, #42, #49, #50, #54 and #55, not flagged in #28 (5b) or #52 (4b2b); BLOCKERS, the note under the plan questions; a sheet for each part to decide on: [phi-review.md](phi-review.md) |
| A4 | **Lead, on the owner's delegation: yes, for synthetic trials only (DECISIONS 124).** While the app owns the waits, a new wait whose words hold a held secret is refused (TypeScript accepts it). Accept? | `automation-waits` | DECISIONS 64; PR #51 |
| A5 | **Lead, on the owner's delegation: yes, for synthetic trials only (DECISIONS 124).** The app reads and writes each webhook's secret hash and sealed secret (never the key). Is that within "webhook keys stay in Node"? | `automation-webhooks` | DECISIONS 31, 74; plan, 7e status; BLOCKERS, 7e |
| A6 | **Lead, on the owner's delegation: yes, for synthetic trials only (DECISIONS 124).** While the app owns webhooks, previews are masked and a definition or delivery id holding a secret is refused, unlike TypeScript. Accept? | `automation-webhooks` | DECISIONS 75; PR #54 |
| A7 | **Lead, on the owner's delegation: confirmed, for synthetic trials only (DECISIONS 124).** While the app owns app events, a new definition holding a secret, or nested deeper than 64, is refused, unlike TypeScript. Confirm | `automation-app-events` | DECISIONS 92 |
| A8 | **Lead, on the owner's delegation: cancel the queued run; a started run finishes (DECISIONS 123). Built in batch 1.** Was: A pause, or a bot move switching an automation off, asked while a batch is in flight leaves that batch's run queued. What should happen to that run (and to one already started)? It also needs a fix | `automation-app-events` | BLOCKERS, App events (1); PR #55 |
| A9 | **Lead, on the owner's delegation: refuse the move (DECISIONS 123). Built in batch 1 for an app that is down, or another 503 from it; any other failure to switch one off is still only logged.** Was: A move's switching off made while the app is down is held in memory only, and lost if the server stops first (webhooks, app events and waits: `move-freeze.ts` waits 10 s, then only logs a warning; a temporary test showed a server stop drops a wait's cancel, `python-app/waits-owner.ts` `close`). Enough, or should the move be refused while the app is down? | `automation-app-events`, `automation-webhooks` (7e) and `automation-waits` | DECISIONS 65, 76, 93; plan, 7f status |
| A10 | **Lead, on the owner's delegation: not built (DECISIONS 124);** the question and its condition stand. The Python child runs as Node's OS user with no sandbox. Its own user or a sandbox first? Synthetic patient data does not make real passwords, keys or one-time codes fake: until this is built, run the app only where every secret its OS user can read is a test one | Any group in production, and any run beside a real secret | BLOCKERS Q14 |
| A11 | **Lead, on the owner's delegation: yes for synthetic trials; measure again before production (DECISIONS 124).** Performance budgets (TypeScript + 10% p95, + 25% memory). Accepted for now: 7c's p95, and the served report, announcements and Knowledge Base read routes as measured (29 of 52 timings within budget). Not covered by that: 7c's memory (x1.37 to x2.04, PR #40: to be settled before the group is on), Ask's p95 (about 3.5x), and the p95 of the platform reads and of Knowledge Base writes | Each of those groups | BLOCKERS Q12; DECISIONS 31, 41 |
| A12 | **Lead, on the owner's delegation: fix all, rows 32 and 33 included (DECISIONS 123).** Statuses are in the numbered table. Was: Which bugs found in existing code to fix (the numbered table; rows 32 and 33 are already "later"). For row 38 (a damaged `app-triggers.json` plus "sync" removes every service copy): in which mode first? | Nothing; several are security items (C) | BLOCKERS, "Problems found in existing code"; DECISIONS 41; plan, 7f status |
| A13 | **Lead, on the owner's delegation: part 3 yes, built in batch 1; parts 1 and 2 wait for 5g (DECISIONS 123).** Part 2 (the record and its log left out of backups) was nevertheless built in batch 1 with the C20 fix. When 5g starts: bind existing Vault entries to their owners? Include `agent-platform-node.json` in backups? Make the CLI refuse writes while the writer lease is held (QP4, recommended before 5g; a product change)? | 5g (deferred) | DECISIONS 41; BLOCKERS, 5e and row 21; [5 spec](specs/slice-5-agent-platform.md), QP4 |
| A14 | **Lead, on the owner's delegation: keep (DECISIONS 124).** The bridged Ask writes one audit row fewer than TypeScript after an abort. Keep, or change TypeScript's behaviour? (Revisitable, not blocking) | Nothing | DECISIONS 29 |
| A15 | **Lead, on the owner's delegation: the recommended answers on the owner page, for trials only; Q5 stays with the owner; Q7: no enterprise code is copied (DECISIONS 124).** Plan questions with no recorded answer: Q1 (end state), Q2 (home repository), Q3 (packaging: npm, desktop, Windows), Q4 (change control), Q5 (restore CI billing), Q6 (upstream fixes), Q7 (enterprise licence), Q8 (Python version; the code uses 3.13), Q9 (Windows), Q11 (billing scope) | Q3 and Q9 before desktop, npm or Windows are served (Slices 8 to 10, paused since 2026-11-28, DECISIONS 119, were to go ahead for Docker and Linux first, DECISIONS 113); Q5 for any Linux or CI gate | BLOCKERS, plan questions |
| A16 | **Lead, on the owner's delegation: delete nothing (DECISIONS 124).** Housekeeping: delete the superseded branches and worktrees ([STATUS.md](STATUS.md)) and the `wip/*` branches on `pr49`; drop the leftover Milvus collection `knowledge_test_1795048152977` (recorded 2026-11-25, not re-checked); turn on "Automatically delete head branches"? | Nothing | BLOCKERS, housekeeping row |
| A17 | **Lead, on the owner's delegation: accepted, for synthetic trials only (DECISIONS 124).** Accept that automation pauses while the Python child is down or restarting (routes and changes answer 503; nothing is ticked, delivered or polled), and that Node's view is one reply behind? It was built that way; no answer of the owner's is recorded | `automation-waits`, `automation-webhooks`, `automation-app-events` | [Slice 7 spec](specs/slice-7-automation.md), open question 5; DECISIONS 65, 76, 93 |
| A18 | **Lead, on the owner's delegation: accepted, only with test secrets and synthetic data (DECISIONS 124).** **Accept a window of a few milliseconds?** Before the app sends a batch of text to the embedding model, and before it stores the vectors, it asks Node whether it may. If a value becomes held (a Vault secret is added, a one-time code arrives) while Node's "yes" is on its way to the app, that text is still sent, or stored. TypeScript mode checks and sends in one step. Closing it needs Node on the data path (QK3 option A). To be accepted before the switch is turned on (the "Accepted" in DECISIONS 97 is the builder's, not the owner's). Synthetic patient data does not make real passwords, keys or one-time codes fake: accepting it holds only while every held value is a test one | `OMB_PYTHON_VECTORS` | DECISIONS 97; [plan, 4d2 status](../../devops/docs/system_docs/python-backend-migration-analysis.md#slice-4d2-status-merged-off-by-default) |
| A19 | **Lead, on the owner's delegation: nothing left to answer (DECISIONS 124).** **Fixed on `fix/held-layouts` (2026-11-27), as the owner asked for the remaining secret-masking gaps to be fixed.** TypeScript's own ranking now stops before the batch (or the store) holding a piece of a value held while it ranks that the chunker cut across two passages, as the app's ranking does; nothing else changes | `OMB_PYTHON_VECTORS`; it was there without it (C27) | DECISIONS 100; BLOCKERS, Infrastructure, "pieces of a held value in a running Knowledge Base ranking" |
| A20 | **Lead, on the owner's delegation: accepted; leave the switch off (DECISIONS 124).** **Accept the cost trade?** An Ask that embeds 96 passages is about 60 ms slower with the app ranking than with the app answering and Node ranking (p50 217 ms against 156; TypeScript mode 27), and preparing vectors is about 3.5 times slower (960 passages: 870 ms against about 250), for about half of Node's CPU. Measured on one machine against stubs | `OMB_PYTHON_VECTORS` | [plan, 4d2 status](../../devops/docs/system_docs/python-backend-migration-analysis.md#slice-4d2-status-merged-off-by-default), Cost |
| A21 | **Lead, on the owner's delegation: accepted, for synthetic trials only (DECISIONS 124).** **Accept that large libraries may stay with Node?** When checking a library for held values takes more than 10 ms, Node prepares its vectors itself. The check's results are kept, so a later run gets further, but a large library may never move to the app | `OMB_PYTHON_VECTORS` | DECISIONS 98 |
| A22 | **Lead, on the owner's delegation: confirmed, for synthetic trials only (DECISIONS 124).** **Confirm two departures from the spec** (DECISIONS 97 and 98): the app asks Node before every batch, not once for a whole ranking; and Node hands it a preparation's texts one batch at a time, in a call of Node's own, not all at once. Also accept that Node's per-agent lock on Ask no longer waits for the app's ranking, so the end of one ranking can still be running on the Ollama when that agent's next question starts | `OMB_PYTHON_VECTORS` | DECISIONS 97, 98; [4d spec](specs/slice-4d-embeddings-milvus.md), "As built" |
| A23 | **Lead, on the owner's delegation (DECISIONS 123): F1, F2, F3, F9 fix; F4 built; F5 to F8 and F10 accept; F11 keep; F12 (1) and (2) yes, (3) accept, (4) no; F13 (1) and (2) confirm, (3) yes. Fixes in batches 1 and 2 (F1 in part).** Was: What the second merge train's branches leave to the owner (the sign-in lockout, the saved-login key file, the platform's typed question, action webhooks, passwords of spaces and quote marks, ordinary words): F1 to F13 on [the owner page](decisions-for-owner.md#f1) | Nothing waits to be turned on: all of it concerns what the server does with every switch off | DECISIONS 109 to 112; BLOCKERS row 42; C2, C30 |
| A24 | **Lead, on the owner's delegation: G1 and G2 accepted (DECISIONS 123).** Was: What `feat/held-stored-data` leaves to the owner, as far as known and not a complete list (search data stored before a value was held, text cut through one): G1 and G2 on [the owner page](decisions-for-owner.md#g1) | Nothing waits to be turned on: both concern what the server does with every switch off | DECISIONS 107, 108; C2 |
| A25 | **Lead, on the owner's delegation: keep the data; notes is the starter (DECISIONS 123).** Was: What the Python-feature setup leaves to the owner: keep a disabled person's feature data (built: kept), and whether notes is the right starter: H1 and H2 on [the owner page](decisions-for-owner.md#h1). H3, the Linux run, is answered (2026-11-28: yes) | Nothing | DECISIONS 114 to 118 |
| A26 | **Answered by the owner, 2026-11-29: turn it off (DECISIONS 136).** The download from `raw.githubusercontent.com/milind-soni/OpenMausBot` is made only with `OMB_ENABLE_MODEL_MANIFEST_FETCH=1`; a server start without it removes a copy downloaded earlier and the saved start-up lists of the engines that use it. Left: choices already saved are not rewritten (a bot or a default set to a name only that copy had still asks for it; a Claude endpoint at `https://api.anthropic.com` added without a model keeps its names until it is given a key again), and usage rows already booked keep the price they were booked at. The custom-domain "Learn more" link still points to that repository's guide | Nothing | DECISIONS 136 |
| A27 | **Open, the owner's.** (1) A sealed store file (not the key) that cannot be decrypted or read is treated as empty and replaced by the next save: refuse instead? (2) Vectors of Knowledge Base files removed before batch 2 first ran stay in the vector database: clear them? (3) Should a Team Cloud export still carry credential files? | (3) before Team Cloud is offered; (1) and (2) nothing | [BLOCKERS, Open items](BLOCKERS.md#open-items-after-the-fix-all-batches-2026-11-29); [BLOCKERS, Team Cloud export](BLOCKERS.md#team-cloud-export-a-blocker-before-team-cloud-is-offered) |
| A28 | **Compose answered (DECISIONS 137); the rest open, the owner's.** Both Compose setups now build this checkout. The installer installs the upstream image `ghcr.io/milind-soni/openmausbot`, and `./update.sh --replace-local-build` moves a built install to it; the documented installer and update scripts come from that account and run as root. Announcements and the team library, the owner's answers 2026-11-29, are off unless switched on (DECISIONS 138, 139). A server built from this code still reads the update check from there (on Windows it also downloads its browser engine there, pinned by hash). Recommended before clinic use: set up by hand from this repository, and point each of the rest elsewhere or switch it off | Clinic use | [BLOCKERS, Upstream sources](BLOCKERS.md#upstream-sources-2026-11-29) |

## B. Before anything is turned on

### Everything

- **Synthetic data only.** The repository's README says this version is not approved for real patient data. Shadows are
  for the demo workspace and synthetic data, and nothing detects other data (BLOCKERS, "Shadow inputs may hold patient
  text").
- **Production:** A10 (the child's OS user). The plan's go/no-go for each slice (no contract or rights difference, error
  rate, p95 and memory budgets, no open security finding, evals) is not met for every group: see A11 and C
  ([plan section 9](../../devops/docs/system_docs/python-backend-migration-analysis.md#9-production-cutover-and-rollback)).
- **Not verified:** this migration's work on Linux since Slice 2a, beyond partial runs ([first](BLOCKERS.md#first-linux-run-2026-11-28), [second](BLOCKERS.md#second-linux-run-2026-11-28), [third](BLOCKERS.md#third-linux-run-2026-11-29), [fourth](BLOCKERS.md#fourth-linux-run-2026-11-29)); any CI run (A15, Q5), and shipping Python in npm,
  the desktop app or Windows (Q3).

### Route groups (`OMB_PYTHON_ROUTES`)

| Group (slice) | Settle first | Source |
|---|---|---|
| `announcements` (1) | Its p95 is over budget, accepted for now (A11) | DECISIONS 41; STATUS, Slice 1 |
| `records`, `usage`, `traces` (2a to 2c) | A member test against a real Team Cloud (the rights matrix was never run black-box); some timings over budget (accepted for now, A11); an export of more than about 400,000 distinct texts fails (500) in Python mode where TypeScript succeeds; the residual guess oracle (C13). (Concurrent busy-year exports were fixed by PR #41: eight at once all finish.) | BLOCKERS, 2a, 2c, Coexistence, Q14; plan, served-routes performance status |
| `knowledge-read` (4a) | PHI review (A3); some timings over budget, accepted for now (A11) | DECISIONS 41; BLOCKERS, plan questions, Coexistence |
| `knowledge-write` (4c2; only with `knowledge-read`) | Accept: writes answer 503 while the app is down; two worst-case PDFs take the app to about 1 GiB; the 16 MiB passage cap (it counts raw bytes); slower writes (A11) | DECISIONS 41, 46; BLOCKERS, 4c2 |
| `knowledge-ask` (4b2b) | PHI review (A3); the open low findings (C15, narrowed in batch 2); p95 about 3.5x (A11); live Knowledge Base evals were to be defined and run before step b2 shipped, and none is recorded (DECISIONS 23, QK7) | BLOCKERS, Ask bridge, 4b2b; [4b2 spec](specs/slice-4b2-ask-bridge.md) |
| `automation-read` (7c) | Memory over budget (A11: accepted for synthetic-data trials only, DECISIONS 124; measure again before production); its review's one documentation note is corrected in the plan | PR #40; queue `7c` |
| `platform-read`, `access-map-read`, `sqlserver-read` (5d) | PHI review: answers carry clinic data (A3). The review's two low findings (secret references loaded; no slot cap) are fixed. Large workspaces not measured; semantic reads stay in Node | PR #42; BLOCKERS, 5d |
| `automation-waits` (7d) | A4, A17. The review's test gap, the lost follow-up and existing bug 12 are fixed (batch 1). Latency not measured | PR #51; BLOCKERS, 7d, row 12 |
| `automation-webhooks` (7e) | A5, A6, A17, PHI review (A3). Since batch 1 Node refuses a reply that moves a secret hash (the first load is trusted); one low review finding stays by design (DECISIONS 76); 503 while the app is down | PR #54; BLOCKERS, 7e |
| `automation-app-events` (7f) | A7, A17, PHI review (A3). Fixed in batch 1: A8, A9 (a 503 refuses the move; other switch-off failures are still only logged), the four review findings, percent-encoded values, a composed Gmail search holding a secret (now refused) and row 38. A form-encoded value still crosses | PR #55; BLOCKERS, App events, row 38 |
| `platform-write` | Not a group yet; it cannot be turned on (5g) | `python-app/groups.ts` |

### The vectors switch (`OMB_PYTHON_VECTORS`, 4d2)

Off while unset. With `OMB_PYTHON_APP=1`, `1` makes the app rank the Asks it answers (only with `knowledge-ask` on)
and prepare the Knowledge Base's vectors (only while it writes the store: `knowledge-write` with `knowledge-read`),
so those groups' rows above apply too. It stays off, and the server says why once at start, while
`OMB_MILVUS_TOKEN` is set; while the server's fetch takes its proxy from the environment (`NODE_USE_ENV_PROXY=1` or
`--use-env-proxy`, whether or not a proxy would be used: the builder's sixth open item, closed after the review); when
`OMB_MILVUS_URL` holds a user name or password or is not http(s); and when neither use is on. Rollback: unset it and
restart.

| Settle or know first | In plain words | Source |
|---|---|---|
| The millisecond window (A18): **the owner must accept it** | A value that becomes held between Node's "you may send" and the app's send (or its store) still goes out | DECISIONS 97; C28 |
| Proxy flag spellings | **Fixed in batch 2:** the off-rule catches the flag in every spelling (before, `=true`, `=1` and a quoted flag in `NODE_OPTIONS` were missed) | BLOCKERS, 4d2 |
| The TypeScript ranking gap (A19) | Fixed on `fix/held-layouts`: both runtimes' rankings stop before sending or storing a piece of a value held mid-ranking and cut across two passages (`test_knowledge_vectors_contract.py`) | DECISIONS 100; C27 |
| The cost (A20) | About 60 ms more for an Ask that embeds 96 passages than with Node ranking, preparation about 3.5 times slower, for about half of Node's CPU | plan, 4d2 status |
| Large libraries (A21) | A library whose held-value check takes over 10 ms is prepared by Node | DECISIONS 98 |
| Departures from the spec (A22) | Confirm DECISIONS 97 and 98, and that Node's lock does not wait for the app's ranking | DECISIONS 97, 98 |
| Milvus reach (accepted with option C) | The app can reach every collection of a Milvus that has no login, not only the Knowledge Base's | DECISIONS 95; C29 |
| Not verified | Never run against a real Milvus or Ollama (stubs only). On Linux only its Python unit tests ran (2026-11-28). **Since:** the `knowledge_ask` and `knowledge_vectors` contract files passed in the [fourth Linux run](BLOCKERS.md#fourth-linux-run-2026-11-29) (2026-11-29, stubs); `knowledge_write` was not run there | plan, 4d2 status; BLOCKERS, first and fourth Linux runs |
| Speed of the client | Its JSON is slower than Node's: a 480-passage prepare 620-640 ms against 98 ms, an upsert of 100 vectors of 1,024 into Milvus 124 ms against 51-55 ms; an earlier note kept outside the repository has the Python upsert body of that size at about 90 ms against 7 ms | plan, 4d1 status |

### Shadows (`OMB_PYTHON_SHADOW`)

All: demo workspace and synthetic data only; Node's answer is always used.

| Library (slice) | Also settle first | Source |
|---|---|---|
| `deidentify`, `redact`, `route`, `chunk`, `rank`, `schedule`, `due`, `answer`, `tick` (3, 4b1, 7a) | Inputs may hold patient text; many comparisons are dropped or refused under load, so a clean count is not full coverage; since batch 1 most comparisons holding a respelled held value are skipped, not all (C18; BLOCKERS, Open items); a held value split across two PDF pages with up to two lines on each side of the page break between the halves no longer reaches `chunk`, and a text holding one in another layout no longer reaches `deidentify` or `redact` (`fix/held-layouts`; more lines, and pieces only de-identifying's own masks join across a cut, still would: C1) | BLOCKERS; plan, 3a, 3d-2, 7a status |
| `analytics` (5b) | PHI review: clinic rows cross (A3) | BLOCKERS, 5b |
| `sql` (5a) | While a value is held, most split or respelled statements are not compared (C18, batch 1; other text functions are not looked for, and some respelled values are still sent: Open items). Live SQL is demo only | BLOCKERS, 5a |
| `grants` (5c) | Names, e-mail addresses and SQL object names cross | BLOCKERS, 5c; PR #37 |
| `policy` (6b) | PHI review (A3); C16 mostly fixed by skipping (batch 1); the next-turn cost rows are corrected in BLOCKERS and the plan | DECISIONS 41; PR #49; BLOCKERS, 6b |
| `admit` (7b) | PHI review (A3); what C17 leaves; the same cost rows | DECISIONS 41; PR #49, #50; BLOCKERS, 7b |

### Python features (`feature-*` groups)

Off until `OMB_PYTHON_APP=1` and the feature's name is in `OMB_PYTHON_ROUTES`; the rows under "Everything" apply too.
Rollback: take the name out and restart; the feature's database stays until it is deleted by hand.

| Settle or know first | In plain words | Source |
|---|---|---|
| Linux: tried in part | On arm64 (2026-11-28) both images built, the server image's notes smoke passed and the feature's Python unit and contract tests passed, in both runs. The second run showed C32 and C33 fixed. Not tried: amd64, the CI step, Team Cloud. C34 and C35 fixed (batch 1) | DECISIONS 117, 118, 120, 121; [BLOCKERS](BLOCKERS.md#second-linux-run-2026-11-28) |
| Review | The first four branches were each reviewed (ready). What was added after those reviews (the stacking merges and one fix commit on each), `migration/py-ready-docker-tests` and the guide had no second review recorded when this was written | pull request texts |
| Patient data (A3) | Synthetic data only until the owner has reviewed that feature | [FEATURES.md](../../be/app/FEATURES.md) |
| Who can read the data (A10) | Not hidden from bots: on the server image a bot's shell runs as the same user and can read `features/*.db`; where a local call counts as the owner it can also call a feature's routes | [FEATURES.md](../../be/app/FEATURES.md) |
| The held-value check is best effort (C31) | A feature must take no secrets (since batch 1 the check also covers most split values, and replies are masked; limits in BLOCKERS, Open items) | DECISIONS 114 |
| Staff paths | Once any feature is on, staff get 404, not 403, on the staff paths of features that are off | DECISIONS 114 |
| Deleted text and backups | Earlier backups keep it; while a reader is open it stays in the database's log until a later checkpoint. Each feature database is backed up at its own instant | DECISIONS 115, 116 |
| Where it stays off | Windows, Team Cloud and hosted workspaces (removing team-private data does not cover feature databases); the cloud-home and Podman images ship no Python | DECISIONS 116, 117 |
| A server the installer made | Its `compose.yaml` passes the two settings only after the installer runs again (or an update rewrites an old layout) | DECISIONS 117 |
| Each new feature | The rules in the guide: store only in `features/<name>.db`, write only inside a request, key rows on the person, log no text, no secrets or model calls | [FEATURES.md](../../be/app/FEATURES.md) |

### Before building on what is not served

- **5g** (the app as the agent platform's writer; 5f's library and the 5e groundwork; paused): A13 parts 1 and 2; rebind kept passwords
  by the Settings → Databases name mapping; build the internal MCP route's host questions and the app's run pins;
  decide who creates the checkpoint tables (a restore clears them since batch 2) and check how a restored backup fails waits; keyword-only retrieval or 5i; the
  CLI refusing writes while the writer lease is held is built (batch 1); the items in BLOCKERS, 5e, 5e2 and
  5f. (A2 is built.)

## C. Security items still open

"Verified" means checked on `48f9e3d7` while writing this file; the rest are as recorded and were not run again.
A row that begins **Since** gives its state after the fix-all batches; what follows is the earlier text. Both batches
are on `main` (PR #84 and PR #85).

### In Node, on `main`, with every flag off

| # | Item | Source |
|---|---|---|
| C1 | **Since:** partly. The `fix/held-*` branches are merged; batch 2 refuses look-alike quote marks and asks to change a saved mailbox password (F12). A value of only invisible characters or combining marks can still be saved; F12 (3) and (4) accepted as is. Earlier: **Fixed on `fix/held-layouts` except as listed here** (DECISIONS 99). Reproduced on `7be064e0` with synthetic values and now left out of prepared passages (so of quotes, briefs, Data Room search, vectors and models): a value with two spaces, a tab or spaces at a line's end in a text file, a CRLF inside a CSV cell, an escaped `\|` in a table cell, a long CSV row whose pieces are joined again, a value only the masking joins across a cut (a dropped instruction sentence), and one split across two PDF pages with up to two lines on each side of the page break (a page number, a date, a header) between the halves. The masking's shadows (`deidentify`, `redact`): a passage that the labelling or a dropped instruction sentence joins a value into across a cut is left out before it is masked, so they are shown no piece of it; a text holding a value in another layout is shown to them and the Python-app hook skips it (`python-app/shadow.ts`, also for every structured comparison holding one). Text near but not holding a value is kept; nothing held, output is byte-identical to `main`. **Still open:** a held form made only of whitespace and quotes (a Vault password of spaces, say) is matched only as it is, for no text can be told from ordinary spacing and quoting; answered 2026-11-27 (DECISIONS 110): no new value made only of spaces and quote marks can be saved, and the Vault screen asks to change a saved Vault entry; nothing was decided about leaving passages out, so they are not (owner question F13; the other limits are F12). Open with it: a saved mailbox password gets no notice; a linked 1Password item can still hold such a value; a value that also has invisible characters, combining marks, a backtick, ´ or ʼ can still be saved; a value the masking or labelling joins across more than two passages, or with more than two lines on one side of a page break; a value in a markdown table cell holding an escaped `\|` beside another rewrite in the same cell (`<br>`), which the labelling parts, so both pieces reach quotes, embedding requests and vector rows (also without this fix); a value joined across a cut only once de-identifying's own masks change which sentence the masking drops (left out of the prepared passages, but the masking's shadows were each shown one piece as it was masked); respellings (C18). Fixed on `fix/held-layout-inner` (merge review, medium): a value in another layout with another held value inside it or overlapping it (two spaces or a tab, either scrubber holding either) is left out, and so is one whose layout de-identifying breaks (a number it reads as a phone number); both had sent the rest of the value to quotes, embedding requests, vector rows and models, and the Python-app hook now reads each text before the scrub too. Fixed on `fix/held-spreadsheet-cells` (also on `main` before; reproduced with synthetic values): where whitespace inside a line reaches the masking as written, in a CSV header cell (the store keeps the header line as written; `labelledRow` collapses the cells, not the header names) and in any cell of a Data Room .xlsx file or Google Sheet (`data-room/extract.ts` `xlsxPassages` makes CSV passages under the Drive file's name, so `labellerOf` does not label them as CSV), a value in another layout that is matched only once collapsed, with another held value inside or overlapping it masked first, or with the masking (de-identifying, or the credential redaction in local use) breaking its layout, had its rest sent to quotes, embedding requests, vector rows, models and Data Room search replies. The masking scrubs before it collapses, and the layout check was given the passage only collapsed, where the exact value covers it; `preparedEntry` now also reads each passage as labelled (`held-cuts.ts` `heldInWrittenTexts`), so the passages of every producer are read as the first scrub sees them, and leaves out one found there unless masking it with the whitespace inside each line collapsed gives the same text (20,000 random holdings: none of the 1,058 that `main` sent, no passage kept that `main` leaves out; nothing held, or values held exactly as written, byte for byte as `main`). A file's name had the same fault (a Knowledge Base name with two spaces, a Drive name with a tab, or a line break the turn notes collapse after the masking): `privacy.ts` `searchableName` tells a model the mask alone for such a name, in both turn notes, the Knowledge Base tool's citations and the Data Room search reply. Text, Markdown, Word and PDF files are not affected: the chunker collapses their whitespace inside a line (`normalizedLines`). Also left: the vector job given masked texts with no route's check (`prepareKnowledgeVectors` without `heldCut`, used only by the cross-language test driver) cannot see inside a mask. Over-reporting (availability only): a passage of a CSV header cell or a Data Room spreadsheet holding a held value written with other whitespace is left out where its masks differ once collapsed, even if every piece of it is masked (two held values inside it masked apart where collapsed they are one: about 1 in 50 of the CSV-header cases in the fuzz), and such a file name is shown as the mask; a PDF passage is left out where a held value's characters run in order across a page break with up to two lines on each side between them (not in text, CSV or Markdown files); the shadows' check of a list of strings, and of a PDF given without its pages, reads every cut as a page break | BLOCKERS, M-1 note; `knowledge-base/held-layouts.test.ts`; `python-app/shadow.test.ts` |
| C2 | **Since:** partly. `feat/held-stored-data` is merged (PR #73); batch 1 fixed in part the spaced typed question (F3: capitals, and a value split where it has no space, are still missed) and fixed the cut of `conversation_context` messages; G1 and G2 accepted by the lead on the owner's delegation. Earlier: Agent platform, mostly fixed on `fix/held-platform-leftovers` (DECISIONS 102, 103). Vectors stored before a value was held, and texts cut before it at the places DECISIONS 108 lists, **fixed in part on `feat/held-stored-data`** (not merged; DECISIONS 107, 108; the purge is best effort; it also reads a Knowledge Base passage and a glossary document's passage and title for a held value in another layout, C1, and a Knowledge Base passage that itself begins with the rest of a value the chunker cut, or reads as a value the labelling parted across CSV or table cells, in the forms DECISIONS 107 states); other cut places may exist and behave as on `main`. Known to be left, at least (not a complete list; other cut or rewritten forms may also be kept): one-time codes are not purged, nor a stored row holding only part of a value whose rest was masked before it was stored, nor a catalog entry in another layout, nor a part of 5 characters or fewer at a chunker cut, nor (not tested) a value cut with other lines between its parts, the middle passage of a value longer than a passage, or a value across a CSV's header cells; nor (reproduced) the passage with the rest of a value cut inside a long CSV, .xlsx or Google Sheet cell, a value across cells where the CSV header cell over a later part holds `;`, or one the labelling parted whose only `,` or `|` are at its start or end; a catalog value's canonical text, filter values and ids as the catalog shows them, a data-team question's texts, drafts' summaries, remembered texts, alias suggestions' phrases, a waiting run's question and error texts cut to a length, and app mode (owner questions in 107, 108; [G1 and G2](decisions-for-owner.md#g1)). Open, each the owner's choice: where words are compared an ordinary word held as a password is already hidden in lower case (kept, masking itself matches case for case, and whoever saves one is warned: DECISIONS 111), and in all other text another spelling of a value is not recognised; an action webhook whose title, details or data hold a held value is now refused, not sent (`feat/held-action-refusal`, DECISIONS 109); a title or detail cut at 200 or 4,000 characters through a value is refused too where at least the value's first 6 characters end it (`feat/held-stored-data`, DECISIONS 108), and a shorter part left is sent, and a value split on purpose between two parts is sent. Open besides: a typed question that spaces a held value differently (one space or a tab where the value has two) reaches the platform's chat model, also on `main` (`scrubTyped` masks the exact text and trimmed ends only; reproduced by the final review); `conversation_context` messages are cut to 2,000 characters before masking (`host/agent-platform-host.ts`); before 5g, tool results from the app need masking in Node, and the Python port has no respelled or trimmed-edge checks | BLOCKERS, M-2 and M-3 rows; PR #43; DECISIONS 102, 103, 109 |
| C3 | **Since:** partly fixed in batch 2; open: `mcp-remote-proxy.ts`, `mcp-probe.ts`, callers that mask before redacting, places masking only held values. The CSV case was already fixed. Earlier: Part of a held value can stay where something else masks first: another masker's webhook secret or configured MCP value inside a held value, and two overlapping held values with quotes in a CSV row whose labelling hides one. The mailbox's, the Secret Vault's and the cross-scrubber cases are fixed on `fix/held-longest-first` (reproduced with synthetic values; three of the maskers only read in the code). A held value in another layout (C1) with another held value inside or overlapping it, whose mask broke that layout before the Knowledge Base looked for it, is fixed on `fix/held-layout-inner`, and where it is in a CSV header cell, any cell of a Data Room .xlsx file or Google Sheet, or a file's name, on `fix/held-spreadsheet-cells` (C1) | BLOCKERS row 37 |
| C4 | **Since:** **fixed** in batch 2. Earlier: **Fixed on `fix/held-longest-first` and `fix/held-layouts` for the case as recorded** (DECISIONS 100, 101): a held value inside an embedding model's fixed instruction no longer hides one that runs from the instruction into the text (the registered scrubbers find every value in the text as given; and where the instruction holds a held value, each held form is also looked for itself across the instruction's end and the text's start, failing closed while a scrubber cannot list its forms). **Still open** (reproduced with synthetic values; also without those fixes): both embedding paths mask the caller's text before they add the instruction, so a held value inside the text that overlaps one running from the instruction into it is masked first, and the rest of the longer one is sent (by the Knowledge Base also stored) | BLOCKERS row 37 and the vector job row; DECISIONS 70, 100, 101 |
| C5 | **Since:** **fixed** in batch 1 (the access-map path, short and fixed, is still cut first). Earlier: Partly fixed on `fix/held-platform-leftovers`. Fixed: plan refusals, the audit rows of opened questions and added documents, and every audit row's target id and detail are masked. Left: the platform routes cut a refused request's path to 200 characters before it is masked, so a value across that cut keeps its first part | BLOCKERS row 39; BLOCKERS, 5f |
| C6 | **Fixed on `fix/webhook-rotate-and-error-echo`** (DECISIONS 105): a webhook rotation whose new key or file cannot be written changes nothing, and so does a create, adopt, update or restore that cannot be saved; a pause, a delete and a delivery's record stay in memory, as before. Reproduced first in both runtimes' tests | BLOCKERS row 40; `webhooks.test.ts`, `test_webhooks_owner.py`, `test_webhooks_parity.py` |
| C7 | **Since:** **fixed** in batch 1 and checked on the demo SQL Server with the reader and `sa` logins only; single-table grants are not asked. Earlier: A write-capable SQL login only fails a check; later queries are not refused (Live SQL is demo only) | BLOCKERS row 24 |
| C8 | **Since:** **fixed** in batch 1; not verified on SQL Server. Earlier: The SQL guard adds no `TOP` to a query with a set operator at the top; only the driver's cancel bounds the rows | BLOCKERS row 41; PR #19 |
| C9 | **Since:** **fixed** in batch 2, with limits (Open items). Earlier: Audit integrity: torn last line restarts the chain, one rotated generation, no fsync, partial writes unnoticed, anchors not naming their folder, and rows 17, 19, 20 | BLOCKERS rows 15 to 20, 29, 30 |
| C10 | **Since:** mostly fixed (platform rows in batch 1; vectors and the failed delete in batch 2). Earlier: Data left behind: Knowledge Base vectors never deleted (identifiers stay for local-model agents), a failed delete, bot deletion leaving platform rows | BLOCKERS rows 1, 5, 25 |
| C11 | **Since:** **fixed** in batch 2, with the table left out where its header is too long (DECISIONS 125). Earlier: Denial of service by any uploader: repeated table headers and an unclosed CSV quote (the owner: fix later) | BLOCKERS rows 32, 33; DECISIONS 41 |
| C25 | A Secret Vault value past its time is no longer masked, even if the clock then steps back (before PR #28 a clock set back masked it again): `SecretVault` lets it go for good, in every mode. Done on purpose, so a held value's expiry is one way. Verified with a synthetic value | BLOCKERS, 5b; plan, 5b status; `be/ai/server/secret-vault.ts` `letGo` |
| C27 | **Fixed on `fix/held-layouts`** (A19, DECISIONS 100): the route hands Node's ranking its `heldCutSinceTexts`, checked before each batch and before it stores; a value held while a ranking embeds that the chunker cut across two passages is neither sent nor stored, as in the app's ranking (4d2). The answer hands the ranking each passage as it had it before masking it for the call (`given`), so the check names it even once a value held when the call began is let go. `test_knowledge_vectors_contract.py` now shows both runtimes alike | BLOCKERS, Infrastructure, "pieces of a held value in a running Knowledge Base ranking" |
| C30 | **Since:** F9 **fixed**, F1 partly (batch 2, DECISIONS 133); the fixed window is left. Earlier: Sign-in lockout (fixed on `fix/sign-in-lockout` for parallel tries and for one sign-in clearing another's wrong tries, DECISIONS 112). **Still open:** a local caller that writes `X-Forwarded-For` gets a fresh count (F1); every IPv6 address and every way of writing one address counts alone (F9); about 19 guesses can be judged around the end of the fixed window (F10) | DECISIONS 112; `auth-matrix.e2e.test.ts` |
| C36 | **Hidden requests inside a request (pre-existing; found and fixed in batch 2, on `main` since PR #85).** A `GET`, `HEAD`, `DELETE` or `OPTIONS` body was forwarded unframed and read as further requests: by the companion sidecar, the most serious (on a plainly started server an unpaired caller created a bot), the tunnel gateway (high; also let one caller's request capture the next one's bytes), and the harness gate, credential broker and egress gate (high). The connector also passed heads its edge could split differently; they are now refused. macOS only; not tried through a real cloudflared | `be/ai/companion`, the gateway and box gates; DECISIONS 133 |
| C37 | **A Team Cloud export carried members' private files (pre-existing, high; fixed in batch 2, on `main` since PR #85):** a member's handoff note, and a damaged copy of their Knowledge Base. It now sends only listed files. What is left, one medium among it, blocks offering Team Cloud | [BLOCKERS, Team Cloud export](BLOCKERS.md#team-cloud-export-a-blocker-before-team-cloud-is-offered); DECISIONS 126 |

### Reached only when something of Python's is turned on

| # | Item | Source |
|---|---|---|
| C13 | The app runs as Node's OS user: it can read the Vault and its key, sessions, messages and Node's environment. One records request can test about 100,000 guesses per MB of decision log against held secrets | BLOCKERS Q14 |
| C14 | Stores the app reads itself reach it as they are on disk, any held value already written in them included: the Knowledge Base, `waits.json`, `webhooks.json`, `app-triggers.json` and `agent-platform.db` (clinic data, names, addresses, Vault ids, webhook URLs; the Vault's secrets are not in it) | DECISIONS 23, 59, 60, 64, 75, 92; BLOCKERS, 5d |
| C15 | **Since:** partly fixed in batch 2: the two findings of the earlier verification; the distrust rule stays, and begin timing is unchanged. Earlier: Ask bridge (low): an honest app is distrusted for a model reply holding a held value (fails closed). From an earlier verification, not re-checked since: a one-time code can be probed through passage pieces, and accepted pieces are looser than the pipeline's. How long a begin takes shows whether anything is held | BLOCKERS, Ask bridge, 4b2b |
| C16 | **Since:** **mostly fixed** in batch 1 by skipping the comparison; transliterated or encoded values are not looked for, and some respelled ones are still sent (BLOCKERS, Open items, Shadows). Earlier: `policy` shadow: with no pinned origin, a host already lower-case or punycode crosses while a value is held; free text in labels and policy files crosses | PR #49; BLOCKERS, 6b |
| C17 | **Since:** **mostly fixed** in batch 1 by skipping; shorter, separated or reordered parts are not looked for, and some respelled held values are still sent (Open items, Shadows). Earlier: `admit` shadow: part of a delivery's own secret inside longer text, and secrets split across fields | PR #50; BLOCKERS, 7b |
| C18 | **Since:** **mostly fixed** in batch 1 by skipping; SQL that builds text with other functions is not looked for, and some respelled values are still sent (Open items, Shadows); the typed question is fixed in part (F3). Earlier: `sql` shadow: a held value split (`+`, `CONCAT`, `CHAR()`, `0x`, a comment), in NFD or in another case is sent; a one-time code touching a digit is not masked. `rank` and `answer` shadows: their held checks catch a folded form only as the scrubbers match it (exactly), so a held value in another spelling is not caught. Not a shadow, but the same gap: a typed platform question spacing a value differently reaches the chat model (C2) | BLOCKERS, 5a, 4b1; DECISIONS 26 |
| C19 | **Since:** **fixed** in batch 1 (a form-encoded value still crosses; the first load of webhooks is trusted). Earlier: 7e: a faulty app reply could swap two webhooks' hash and seal pairs. 7f: percent-encoded secrets in event ids and service words cross | BLOCKERS, 7e, App events (3) |
| C20 | **Since:** partly (batch 1): the name binding, backups leaving out Node's record, a stop between its two files, and two of 5e2's findings. Earlier: Before 5g (unreachable now): a Settings → Databases edit can rebind a kept password if the app renames a connection; policy read from the store and an action's request are the app's say; the app can write Node's record and the Vault files; 5e2's three low findings | BLOCKERS, 5e, 5e2 |
| C28 | `OMB_PYTHON_VECTORS`: a value that becomes held in the milliseconds between Node's check and the app's send, or store, still goes to the embedding model or into Milvus (A18) | DECISIONS 97; plan, 4d2 status |
| C29 | `OMB_PYTHON_VECTORS`, accepted with QK3 option C (DECISIONS 31, 95): the app is given the address of a Milvus with no login, so a faulty or compromised app could read, change or drop every collection on it, the Data Context Engine's included. Its own code asks only for `knowledge_*`. With the shipped recipes that Milvus was already within the child's reach, which gains only the address | [4d spec](specs/slice-4d-embeddings-milvus.md), "Credentials" |
| C31 | **Since:** **fixed** in batch 1, with limits (Open items): most split values refused, deep JSON 400, replies masked; no purge. Earlier: Feature groups: a request holding a held secret is refused, but a value split between path, query and body, or across two query parameters, is sent to the app (checked with a made-up value). Only requests are checked: a note saved before its text became a held secret stays in the feature's database and is still returned, and no purge covers `features/*.db`. A very deeply nested JSON body answers 500, as on `main`; nothing is sent | DECISIONS 114; `python-app/held-body.ts`, `forward.ts`; `held-stored.ts` |
| C12 | **Since:** **already fixed**, rechecked in batch 1. Earlier: Forwarding (`forward.ts` acts only while the app is on, for a route group that is on): PDF security headers dropped on raw replies and bodies read before rights, recorded before the coexistence hardening and the write preludes (a raw reply is now only a 200 CSV, DECISIONS 34); not re-checked as a whole | BLOCKERS row 27 |
| C26 | **Fixed on `fix/webhook-rotate-and-error-echo`** (DECISIONS 105): a Knowledge Base read or write whose question to the server fails answers one fixed 500 message; the reason, which can carry the first 200 characters of what Node answered, goes to the server's log alone. What Node's own step threw is still answered as the TypeScript route answers it. Reproduced first | BLOCKERS, Coexistence; `knowledgebase/routes.py`, `test_kb_routes.py`, `test_kb_write_api.py`, `test_knowledge_contract.py` |

### Tools, dependencies and tests

| # | Item | Source |
|---|---|---|
| C21 | **Since:** the import outside the app is **fixed** in batch 1 for the app's environment; the images are still not built or run. Earlier: **`onnxruntime` telemetry (PR #33's speech and documents): fixed, shown on macOS only** (`fix/onnx-telemetry`). The app, its tests and the `documents`, `speech` and `stt` images set `ORT_DISABLE_TELEMETRY=1`, over an operator's value in the app's processes. Before: importing it wrote a database and a device id under the home folder and tried an outbound connection. After: none of those files, and no network operation in a 90 s run. Left: the `documents`, `speech` and `stt` images were not built or run, and the switch-off's effect was not checked on Linux; an import that does not go through the app, outside those images, still has telemetry on; what was written before the fix stays on the machines that ran it (the owner's to delete) | BLOCKERS, onnxruntime row; DECISIONS 104 |
| C22 | **Since:** **fixed** in batch 1 (3.13.0). Earlier: `orjson` 3.11.5 advisory (extra `semantic`, installed by no image; A2) | DECISIONS 83 |
| C23 | **Since:** the macOS document files finish with 0 failed since batch 1, with 10 more tests skipped on macOS (4 of the render service, which refuses to start without `/proc`; 6 of the sandbox, whose memory limit macOS refuses); `run_python`'s sandbox is still not shown in its own containers. Earlier: PR #33's document tests on macOS: 6 sandbox tests fail and one never ends, 4 service tests fail, also without this migration's changes. On Linux (2026-11-28, a test container) those files passed, one sandbox test skipped. `run_python`'s sandbox is not shown in its own containers here; PR #33 reports its real-container tests passing, not rerun since | BLOCKERS, macOS tests; PR #33 |
| C24 | **Since:** still so; two more partial Linux runs on 2026-11-29. Earlier: No CI gate runs (billing); results are local, on macOS but for two partial Linux runs (2026-11-28) | BLOCKERS, CI |
| C32 | **Fixed, shown on Linux (arm64)** (`fix/node-tables-per-unicode`, `fix/node-icu-images`; DECISIONS 120, 121): the images' Node (ICU 78.3) was not the one the Python app's Unicode and zone tables were made from (ICU 79.1), and the images had no ICU library for its collation. The app now follows the Node beside it and the images build that ICU; the 5 tests that failed passed, and the server image logged zone rules and collation as matching. amd64 was not built | [BLOCKERS](BLOCKERS.md#second-linux-run-2026-11-28) |
| C33 | **Fixed in the test, passed on Linux** (`fix/audit-rotation-test`): `test_audit_chain.py`'s rotation test failed on Linux (`ENOTDIR`, not `EISDIR`, because a new folder is larger than the test's rotation limit). The test now puts the real limit back before that step; no assertion or product code changed | [BLOCKERS](BLOCKERS.md#second-linux-run-2026-11-28) |
| C34 | **Since:** **fixed** in batch 1; passed on Linux (third run). Earlier: **Open:** a `test_tz_parity.py` test fails on Debian, whose zoneinfo lists `localtime`, a name the zone generator does not probe | [BLOCKERS](BLOCKERS.md#second-linux-run-2026-11-28) |
| C35 | **Since:** **fixed** in batch 1; passed on Linux (third run). Earlier: **Open:** `test_cron_parity.py` did not finish on Linux: its Node driver ended with -9 after about 385 s and its 5 tests errored, so cron parity is not shown there. Memory under the 5 GiB limit is the likely cause, not confirmed | [BLOCKERS](BLOCKERS.md#second-linux-run-2026-11-28) |

## Follow-ups that are neither

Since the batches (batch 1): the two shadow follow-ups, `decider-rooms.e2e`, the due-list wording, both merge-review
items and the ONNX telemetry test listing are done. PR #33's assessment and the `fix/documents-speech` branch stand. The
records named below were brought up on 2026-11-29 for the batches and the pause. The earlier list:

- Assess what PR #33 means for the migration (new Python services, routes, environment names, data-protection changes).
- `fix/documents-speech` on `pr49` (not this migration's) holds 39 commits that are not on `main` and had no open pull
  request.
- Two shadow follow-ups (queue `shadow-followups`: a skip reason for the grants time budget; a stronger libc-at-import
  test); `decider-rooms.e2e` reads its log too early; 7e's due-list wording.
- Two small items from merge reviews: a README wording (train 4); a direct assertion on a cut that
  `heldInLabelledPassages` finds, not added (train 4).
- [ARCHITECTURE.md](ARCHITECTURE.md), [PLAN.md](PLAN.md) and [COMPATIBILITY.md](COMPATIBILITY.md) were not brought up
  to this state (4d2 added only its own parts to ARCHITECTURE and COMPATIBILITY).
- Python features: `tests/unit/test_onnx_telemetry.py` does not list `devops/deploy/python-test/Dockerfile` (which sets
  the switch); [STATUS.md](STATUS.md) was not brought up to the pause or to this setup.

## Rules

- Repo: `Ahmad-Zaid-Abudalhoum/clinicle-intelligence-pr49` only (git remote `pr49`). Never push to another remote.
- Only the lead merges, only after an independent review and the full gates: one at a time, merge commits only, merge
  `main` into the branch first, no force pushes (DECISIONS 39).
- Never deploy; never touch production systems, real patient data or production secrets. Synthetic data only.
- Held secrets never leave Node (DECISIONS 26). Node stays the authority until a slice says otherwise. With the flags
  off, nothing changes.
- Others also merge into `main`. Fetch before every merge and gate run.

## Environment

- macOS, Homebrew `node@24` (`/opt/homebrew/opt/node@24/bin/node`), pnpm, uv.
- Gates, on the commit to be merged (with `main` merged in):
  1. `pnpm install --frozen-lockfile` and `cd be/app && uv sync --locked --all-extras`
  2. `cd be/app && uv run ruff check . && uv run ruff format --check . && uv run pyright`
  3. `pnpm exec tsc -p be/ai/tsconfig.server.json` and `pnpm exec oxlint --deny-warnings .`
  4. The CI source guards (the vitest line in `.github/workflows/ci.yml`)
  5. `wc -l be/ai/server/index.ts` equals main's
  6. `cd be/app && DYLD_FALLBACK_LIBRARY_PATH=/opt/homebrew/lib OMB_CONTRACT_NODE=/opt/homebrew/opt/node@24/bin/node .venv/bin/python -m pytest -q -p no:cacheprovider`
     (about 1 h on one worker; never `uv run pytest`, which drops the library path)
  7. `OMB_VITEST_WORKERS=8 pnpm exec vitest run --config fe/desktop/vite.config.ts --root . --exclude "**/*.e2e.test.*"`
  8. `pnpm -s test:packaged-server`
- The app, its tests and its images turn `onnxruntime`'s telemetry off themselves (DECISIONS 104). Set
  `ORT_DISABLE_TELEMETRY=1` for any other command that imports it, and in a checkout from before that fix.
- The documents tests need `pango` and `cairo` (installed with Homebrew).
- The five entries once listed as flaky under load were fixed in batch 1. Still seen to fail at times (rerun alone
  before calling a failure real): `test_grants_shadow_contract.py` (its floor of 60 comparisons), the team-computer test
  in `index.test.ts`, `python-app/forward.test.ts` "holds a request in flight while the app answers it".
- The end-to-end files are not part of gate 7: run them separately. Some test servers can still reach a Milvus or
  Ollama on this machine ([BLOCKERS, Open items](BLOCKERS.md#open-items-after-the-fix-all-batches-2026-11-29)).
- Never end a process you did not start (no `pkill` or `killall` by name).

## Probes and logs

Earlier reviewers' probes, mutant runners and the previous lead's running notes are outside the repository in
`/Users/apple/Projects/pr49-handoff/` (not committed). The merged branches are the source of truth.
