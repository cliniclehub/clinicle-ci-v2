# Migration status

This is the file to read first when you resume the migration. It says what is merged, what is in review, and what to do next. State is in the private repo `Ahmad-Zaid-Abudalhoum/clinicle-intelligence-pr49`.

Last updated: 2026-11-30

## Current work

**2026-11-30.** The pause (DECISIONS 119) was lifted for the Slice 9 and 10 safety tests only (DECISIONS 142). **9a and 10a are merged** (PR #95, `main` `945df1ff`): they record today's Node behaviour. Gates on `c55930b7` (macOS): pytest 3,462 passed, 516 skipped; vitest 38,791 passed, 116 skipped; packaged check passed. Not run: Linux, CI, the other end-to-end files. Slice 8 waits for `roles/phase34`; no store or turn owner is built.

**2026-11-29.** `main` was `b74efbc6` when this was written: the fix-all batch 2 (PR #85) on batch 1 (PR #84,
`41fb5cdd`), on top of #56 to #83 (4d2 and its records, two more merge trains, `feat/held-stored-data`, the setup for
new Python features, C32 and C33). The tree of `b74efbc6` equals the tested head `fe67fccf`. These records follow it.
Batch 2's gates on `121c4418`: vitest 38,706 passed, 1 failed (fixed in `fe67fccf`), pytest 3,319 passed, 0 failed;
Linux, a subset: 2,701 passed, 1 failed (fixed in `9ed89377`); the full suites were not rerun after either fix;
end-to-end files on `fe67fccf`: 341 passed, 13 skipped, 0 failed. The lead decided the open questions on the owner's
delegation (DECISIONS 122 to 125). **Slices 8 to 10 and 5g are paused** (DECISIONS 119). No deploy, no production, no
CI (billing), no PHI review, no branch deleted, and every Python route, shadow and switch is off. Where things stand,
and what is still open:
[CONTINUE.md](CONTINUE.md#the-fix-all-batches-2026-11-28-and-29).

The earlier state, as of 2026-11-27:

Pull requests #35 to #55 are merged (2026-11-27, `main` `48f9e3d7`), and **4d2** follows them into `main` with these
records: built, independently reviewed, and off unless `OMB_PYTHON_VECTORS=1` (the owner chose on 2026-11-27 to build
it; DECISIONS 95 to 98). So Slices 4 to 7 are merged, except that **5g and 5i** are deferred (DECISIONS 66, 69) and
**5h and 7g** are out of scope (DECISIONS 31); **8 to 10** are not built; the owner
dropped their wait for a stable release on 2026-11-27 (DECISIONS 113; [CONTINUE.md](CONTINUE.md), row "8 to 10":
they may be built overlapped, are switched over and merged in the order 8, 9, 10, stay off by default, and are for Docker and Linux first
until the owner decides desktop, npm and Windows). The Python app,
every route group, every shadow and the vectors switch are off by default.

- **Slices 0 to 4b2a** are in `main` (`23a52c47`): PRs #1 to #8 and #10 directly; the stacked #9 and #11 to #16 by
  **PR #17** (head `928d4af5`) on 2026-11-25. From then each PR is opened against `main` (DECISIONS 32). #19 and #21 to
  #34 followed on 2026-11-25 and 26; the lead merges (DECISIONS 39).
- **2026-11-27:** seven merge trains, #35 to #55; then 4d2 and these records. The table with each train's tree and
  gates is in [CONTINUE.md](CONTINUE.md#last-gates).
- **Also on disk, purpose not recorded:** `agent/perf-budgets` (an uncommitted `be/app/scripts/bench_budgets.py`)
  and `agent/soak-all-on` (an uncommitted `be/app/tests/soak/`), both on `23a52c47` (seen 2026-11-25, not re-checked).
- The user granted on 2026-11-25 the use of the local demo services (Milvus, Ollama, SQL Server) and pushing branches and
  opening PRs (DECISIONS 20). The user accepted the specs' recommended defaults and named themselves the PHI reviewer
  (Q13): each PHI-relevant PR is flagged for them (DECISIONS 31; #28 and #52 carry no flag, see
  [BLOCKERS.md](BLOCKERS.md)). No review of theirs is recorded yet.

## Next tasks

The single list of what is open is in [CONTINUE.md](CONTINUE.md): the
[owner's questions](CONTINUE.md#a-questions-only-the-owner-can-answer), what to settle
[before anything is turned on](CONTINUE.md#b-before-anything-is-turned-on), the
[open security items](CONTINUE.md#c-security-items-still-open) and the
[follow-ups](CONTINUE.md#follow-ups-that-are-neither). What the fix-all batches left open is in
[BLOCKERS.md](BLOCKERS.md#open-items-after-the-fix-all-batches-2026-11-29).

## How to resume

1. Read [CONTINUE.md](CONTINUE.md).
2. Read [BLOCKERS.md](BLOCKERS.md) for the detail its rows cite.
3. Read the plan's status section and the "Known differences and gaps" row of the slice you build on.
4. `git fetch pr49` and start from `pr49/main`. Check `git status` before editing.
5. Read [be/app/README.md](../../be/app/README.md) for settings and test commands, and CONTINUE.md's Environment section
   for the commands that work on macOS. Contract tests need Node 24 and `pnpm install` at the repo root.

## Slice table

| Slice | State | Branch | Commit / PR | Verification (from the plan's status section) |
|---|---|---|---|---|
| 0 | Merged | `migration/slice-0-foundations` | `da0a9d4a`, PR #1 | 7 contract scenarios stable over 3 runs; no orphans; 165 pytest; 35 vitest; checked on macOS and on Ubuntu in CI |
| 1 | Merged | `migration/slice-1-announcements` | `a9bdd035`, PR #2 | 22,994 feeds identical; 35 store scenarios; 5 contract scenarios; +0.19 and +0.45 ms p95; 260 pytest. Budgets benchmark at `4656fb59` (a shared, loaded machine): p95 x2.6 to x13.9 TS's (fails), memory x1.11 to x1.14 at steady state (passes) |
| 2a | Merged | `migration/slice-2-reports` | `dd37ed12`, PR #3 | 30 contract requests identical; 72 reader views; 276 pytest. Role matrix not run black-box |
| 2b | Merged | `migration/slice-2b-usage` | `09c3b2a1`, PR #4 | 29 contract requests identical; 406 groupings, 112 views; 285 pytest. CI refused (billing) |
| 2c | Merged | `migration/slice-2c-traces` | `407cc97b`, PR #5 | 37 contract requests identical; V8 sort matched on 210 arrays; 293 pytest. CI refused (billing) |
| 3a | Merged | `migration/slice-3a-shadow` | `f2511660`, PR #6 | 0 diffs over 100,000 fuzz cases plus `PHI_MATRIX`; every shadow answer identical; 313 pytest |
| 3b | Merged (PR #7, then the review fixes in PR #8) | `migration/slice-3b-chief-router` | `a45ec3c0`, PR #7; `595438a1`, PR #8 (head `b08c302b`) | 0 diffs over 4,130 routed questions; 15 of 15 deliberate bugs caught; 528 end-to-end questions compared, none differ, held-secret one skipped; 351 pytest; reviewed |
| 3c-1 | Merged (stacked; in `main` by PR #17) | `migration/slice-3c1-kb-chunking` | `bef52e79`, PR #9 | 0 diffs over 21,300 texts and 2,005 PDFs, plus 31,459 fuzz cases; 8 of 8 deliberate bugs caught; contract: 5 chunkings compared, none differ; 505 pytest; 768 vitest; reviewed |
| 3c-2 | Merged (stacked; in `main` by PR #17) | `migration/slice-3c2a-kb-ranking` | `e101ee5e`, PR #11 | 0 diffs over 10,144 ranked questions and 5,918 traced answers (each also identical with the shadow off); 30 of 30 deliberate bugs caught; contract: 558 compared, none differ, 2 held-secret skips; 661 pytest; 806 vitest |
| 3d-1 | Merged (stacked; in `main` by PR #17) | `migration/slice-3d-schedules` | `2c1b6fe1`, PR #12 | 0 diffs over 38,674 zone changes, 200,000 Intl samples, 1,136,040 Date answers, 108,000 schedule and 21,750 due cases; 12 of 12 deliberate bugs; contract: 2,958 schedule and 584 due compared, none differ, mismatched TZ skipped |
| 4a | Merged (stacked; in `main` by PR #17) | `migration/slice-4a-knowledge-read` | `979218b6`, PR #13 | 5 routes x 2,128 stores identical; contract identical (owner, guest, Team Cloud member, crash, disconnect); 6 of 6 deliberate bugs; 823 pytest. Budgets benchmark at `4656fb59` (a shared, loaded machine): p95 fails on a realistic store but for one cell (x0.89 to x4.23 TS's) and passes on the largest but for one (x1.48); memory passes at steady state |
| 4b1 | Merged (stacked; in `main` by PR #17) | `migration/slice-4b1-answer-shadow` | `017c64ef`, PR #14 | 9,400 whole answers replayed alike (each identical with the shadow off); contract: 204 compared by `answer` and `rank`, none differ, 7 held-secret skips; 12 of 12 deliberate bugs; 887 pytest; 780 vitest |
| 3d-2 | Merged (stacked; in `main` by PR #17) | `migration/slice-3d2-cron` | `3aa116e9`, PR #15 | 124,704 cron cases identical at Node's own search depths (1,811 skipped, each backed by Node); 10 of 10 deliberate bugs; contract: 4,430 schedule and 584 due compared, none differ or dropped; 921 pytest; 770 vitest |
| 4b2a | Merged (stacked; in `main` by PR #17) | `migration/slice-4b2a-bridge` | `928d4af5`, PR #16 | TS mode identical before and after (117 differential scenarios; 37 real-server requests with their audit and usage rows); nothing reachable without the group; 8 of 8, 19 of 21 (2 equivalent) and 19 of 19 deliberate bugs; 921 pytest; 1,876 vitest |
| 4b2b | Merged (PR #52); reviewed ready (1 low); off by default (`knowledge-ask`) | `migration/slice-4b2b-ask` | `3ca20112` reviewed, PR #52 | Contract: 63 steps identical, 18 concurrent answers alike; independent reviews, all fixed; low: the held-reply distrust rule is kept and fails closed; p95 about 3.5x TS mode's (Q12, DECISIONS 31) |
| 4c1 | Merged (PR #27) | `migration/slice-4c1-writer` | `73cfa94f`, PR #27 | Python's writer equal to Node's store over 3,128 + 1,200 sequences; no behaviour change (no `knowledge-write` group yet); two independent reviews after the design review, all fixed |
| 4c2 | Merged (PR #46); reviewed ready (2 low) | `migration/slice-4c2-writes` | `7a0546d9` reviewed, PR #46 | `knowledge-write` served by Python beside `knowledge-read` (DECISIONS 30, 33 and 43 to 47); every write route byte for byte with the folder after each step, seeded sequences, concurrency, faults, rollback; while the app writes, a PDF is limited to 16 MiB of passages. [Spec](specs/slice-4c-knowledge-write.md) |
| 4d1 | Merged (PR #22) | `migration/slice-4d1-vectors` | `c619d4d5`, PR #22 | 1,673 parity cases and 12,759 requests equal to Node's client; 341 replies read as undici reads them but 12 listed; two independent reviews, all findings fixed; used only by 4d2, under `OMB_PYTHON_VECTORS` |
| 4d2 | Merged with these records; reviewed ready (3 low; 2 fixed since); off by default (`OMB_PYTHON_VECTORS`). Merged by PR #56 | `migration/slice-4d2` (on `48f9e3d7`) | `bf5c010e` reviewed, head `b9ee1176` | The app ranks a bridged Ask and prepares the vectors itself, the server checking each batch for held values before it is sent and before it is stored; off while a Milvus token is set or Node's fetch takes its proxy from the environment; two writers of `knowledge_*` accepted (DECISIONS 95 to 98). Never run against a real Milvus or Ollama (stubs only); on Linux only its Python unit tests ran (2026-11-28). Open before the switch is turned on: [CONTINUE.md](CONTINUE.md#the-vectors-switch-omb_python_vectors-4d2). [Status](../../devops/docs/system_docs/python-backend-migration-analysis.md#slice-4d2-status-merged-off-by-default), [spec](specs/slice-4d-embeddings-milvus.md) |
| 5a | Merged (PR #30) | `migration/slice-5a-sql-shadow` | `9c482c01`, PR #30 | 30,803 corpus and about 1,040,000 generated statements alike; privacy oracle: no held value built but Node's own code-adjacent case; two independent reviews, all fixed |
| 5b | Merged (PR #28) | `migration/slice-5b-analytics` | `29eecd70`, PR #28 | 14,170 comparisons alike; one gate for every shadow comparison; four independent reviews, all fixed; shows clinic rows (demo only) |
| 5c | Merged (PR #37) | `migration/slice-5c-grants` | `7d8df251`, PR #37 | 126,352 computations and 10,000 canonical texts alike; collation equal to Node's over every code point and every ICU contraction and expansion; 26 of 26 deliberate bugs; real server: 66 compared, none differ; only what the authorizer reads crosses; shows names and addresses (demo only) |
| 5d | Merged (PR #42); reviewed ready (2 low). Since batch 1: both low findings fixed. | `migration/slice-5d-reads` | `5642ab5b` reviewed, PR #42 | Reads served behind `platform-read`, `access-map-read`, `sqlserver-read` (semantic reads not yet); every answer Node's bytes in the contract and crosslang runs. [Plan](../../devops/docs/system_docs/python-backend-migration-analysis.md#slice-5d-status-merged-pr-42-fa501289). Answers carry clinic data: PHI review before a group is turned on (DECISIONS 31) |
| 5f | Merged (PR #53); reviewed ready. Not served. LangGraph installed as the optional extra `semantic` on the lead's conditions (DECISIONS 83: **orjson is held at a version with a known advisory**, for its licence; a question for the user, [CONTINUE.md](CONTINUE.md)) Since batch 1: `orjson` is 3.13.0 (DECISIONS 123). | `migration/slice-5f-semantic` | `101145de` reviewed, PR #53 | The run index, roles, registry, clarifications, interpretation, ambiguity, readiness, keyword retrieval (DECISIONS 94), both LangGraph graphs and their saver over their own tables; no TypeScript production change. Node's semantic tests and a fuzz recorded and replayed: 75 databases, about 11,000 operations, no difference; 113 and 71 deliberate bugs caught. The first review's medium (4 held-secret paths untested) is fixed. [Status](../../devops/docs/system_docs/python-backend-migration-analysis.md#slice-5f-status-merged-pr-53-266cdd5c-not-served), [spec](specs/slice-5-agent-platform.md) |
| 5g, 5i | Specified; deferred (DECISIONS 66, 69); the owner paused 5g (DECISIONS 119) | | | [Spec](specs/slice-5-agent-platform.md) |
| 5h | Out of scope: SQL credentials stay in Node (DECISIONS 31) | | | [Spec](specs/slice-5-agent-platform.md) |
| 6a | Merged (PR #23); since batch 2: BLOCKERS rows 15 to 20, 29 and 30 fixed | `migration/slice-6a-audit` | `607251ba`, PR #23 | 521 cases and 44,230 rows byte-identical to Node's writer; a round trip; 35 writer and 97 verifier bugs caught; Node's own states never broken over 1,000+ verdicts; three attack reviews, all findings fixed; nothing served |
| 6b | Merged (PR #49); reviewed ready (third round); off by default. Residual: under a policy with no pinned origin a lower-cased host still crosses. PHI review by the user before anything is enabled (DECISIONS 41). Since batch 1 the comparison with such a host is skipped. | `migration/slice-6b-policy` | `33b87cbc` reviewed, PR #49 | 0 differences over the T7 policy corpora (files, destinations, decisions, recordings, trust, paths) and 21,000 comparisons Node would send; 54 deliberate bugs caught; real server: 1,159 and 1,191 compared, none differ; only the entry's driver, display name and URL scheme and host cross |
| 6c | Not planned (the chain stays in Node) | | | [Spec](specs/slice-6-data-protection-audit.md) |
| 7a | Merged (PR #26) | `migration/slice-7a-tick` | `60b6bd04`, PR #26 | 25,112 recorded decisions alike and identity with the shadow off; real server: 655 ticks, a restart's recovery and a crash-restart compared, none differ; two independent reviews, all fixed; nothing served |
| 7b | Merged (PR #50); reviewed ready (third round; contains 6b); off by default. PHI review by the user before anything is enabled (DECISIONS 41). Since batch 1: the cost figures in the plan were measured before three later checks (corrected there). | `migration/slice-7b-admit-shadow` | `f4faf027` reviewed, PR #50 | 75,106 recorded decisions none differing and identity with the shadow off; 37 port and 22 recorder bugs caught; real server: webhooks, app events and waits compared, none differ; no secret in any byte sent; the projection inside a decision is budgeted and checks run after it (DECISIONS 55, 56); nothing served; shows payloads and event data (demo only) |
| 7c | Merged (PR #40) | `migration/slice-7c-automation-read` | `21e3bcd5` reviewed, PR #40 | Reviewed ready (one low documentation note, corrected in the plan on 2026-11-29); served only behind `automation-read` |
| 7d | Merged (PR #51); reviewed ready (4 low; 2 fixed with 7e); off by default. Python owns `waits.json` behind `automation-waits`. Since batch 1: the test gap and the lost follow-up are fixed. | `migration/slice-7d-waits` | `8060c93e` reviewed, PR #51 | 4 low findings: the held-secret guard missed odd URL encodings and split words, and reply fields were unchecked (both fixed on `migration/slice-7e`); a test gap; a follow-up is lost if the app never returns. DECISIONS 64 is for the user. [Status](../../devops/docs/system_docs/python-backend-migration-analysis.md#slice-7d-status-merged-pr-51-174d8170-off-by-default) |
| 7e | Merged (PR #54); reviewed ready (2 low, open); off by default. Python owns `webhooks.json` behind `automation-webhooks`. Since batch 1: a reply that moves a secret hash is refused. | `migration/slice-7e` | `674cde8b` reviewed, PR #54 | The first review's 2 medium and 3 low are fixed (the unbound seal recorded in BLOCKERS). Open questions for the owner before it is enabled: the app holds each webhook's secret hash and seal; previews that may be clinic data cross; its refusals differ from TypeScript's. [Status](../../devops/docs/system_docs/python-backend-migration-analysis.md#slice-7e-status-merged-pr-54-92e8c5bc-off-by-default) |
| 7f | Merged (PR #55); reviewed ready at `2186f6d6` (4 low, open), and what it took in since was checked with the merges: ready; off by default. Python owns `app-triggers.json` behind `automation-app-events`; the connected-apps token, poll and reconciliation stay in Node. Since batch 1: the queued run is cancelled and the 4 low findings are fixed. | `migration/slice-7f` | `2186f6d6` reviewed, PR #55 | 2,000 parity sequences on the built code with no difference; real server TS vs owner, kill -9, rollback and back; 77 deliberate bugs caught. Not fixed: a pause asked while a batch is in flight leaves that batch's run queued (needs a fix and a decision before the group is enabled; BLOCKERS). [Status](../../devops/docs/system_docs/python-backend-migration-analysis.md#slice-7f-status-merged-pr-55-48f9e3d7-off-by-default) |
| 7g | Out of scope: moves in Slice 10 (DECISIONS 31) | | | [Spec](specs/slice-7-automation.md) |
| Coexistence hardening | Merged (PR #24) | `migration/coexistence-hardening` | `ab87d0fa`, PR #24 | The nine findings of the whole-system security review fixed, then two independent reviews' findings; malformed replies a whole 502, host questions bound to group and reader, an internal principal, a distrusted app answered in Node, reports off the event loop (12 busy-year exports without a restart), `child.json` read only at launch; flags off unchanged |
| 8 to 10 | Not started; paused by the owner on 2026-11-28 (DECISIONS 119) | | | |

For 0 to 3b the commit column is the merge commit on the private repo's `main` (see `git log`). For 3c-1 to 4b2a it is
the PR's head, which `main` holds through PR #17's merge `23a52c47`; each stacked PR's own merge commit stays on its base
branch. The branch names for 0 to 2c come from the merge commit subjects in `git log`.

## Superseded work kept on disk

Not in `main` and not needed by it; kept until the user says otherwise. Folders are under `.claude/worktrees/` on the machine of 2026-11-25 (not re-checked).

| Branch (worktree folder) | Holds | Superseded by |
|---|---|---|
| `migration/slice-3d1-schedules` (`slice-3d-schedules`) | `5214ad63` "wip: slice 3d-1", 13 uncommitted files | 3d-1, `migration/slice-3d-schedules` `2c1b6fe1` (PR #12) |
| `migration/slice-4b1-ask-shadow` (`slice-4b1-ask-shadow`) | `981db1a6` "wip: slice 4a" (4a's files), 25 uncommitted files (4b1's) | 4a `979218b6` (PR #13) and 4b1 `017c64ef` (PR #14) |
| `agent/slice-3d2-cron` (`agent-ab0e1d88165097bf3`) | `f1d739c3` "wip: slice 3d-2" | 3d-2 `3aa116e9` (PR #15) |
| `agent/slice-4b2a-bridge` (`agent-a70641647e601c50f`) | `312e4c2d` "wip: slice 4b2a" | 4b2a `928d4af5` (PR #16) |
| `agent/slice-4b2a-fixes` (`agent-aa9ba2e56fb2bf63c`) | `96057ea7` "wip: slice 4b2a review fixes" | 4b2a `928d4af5` (PR #16) |
| `worktree-agent-ad9a3b7a83549cf53` (`agent-ad9a3b7a83549cf53`) | `ae7fe5ab` "wip: slice 3d-1" on `57bd3562` "wip: slice 3c-2a" | 3c-2 (PR #11) and 3d-1 (PR #12) |
| `worktree-agent-ad43fe7f1d633c5dc` (`agent-ad43fe7f1d633c5dc`) | `b08c302b`, already in `main` | nothing left to keep: 3b fixes (PR #8) |

That these hold nothing `main` lacks was not checked file by file.

## Settings reminder

Nothing moves unless an operator sets `OMB_PYTHON_APP=1`. A route group is forwarded only while named in `OMB_PYTHON_ROUTES`; a library is shadowed only while named in `OMB_PYTHON_SHADOW`; the app embeds, ranks and prepares the Knowledge Base's vectors only with `OMB_PYTHON_VECTORS=1`. With these unset, behaviour is as before the migration.

## Open notes (plan text that is out of date)

These were found while writing these files. The plan's text there is left as written.

- Q2 and Q5 say "decide / fix before Slice 0". Slice 0 was built on the private repo, and CI has not worked since Slice 2b. Both questions remain open in effect.
- Section 7 sketches `be/app/clinicle/` with packages `feeds/`, `reports/`, `protection/`, `knowledge/`. The code is `be/app/src/clinicle_app/` with `announcements/`, `records/`, `usage/`, `traces/`, `dataprotection/`, `chiefrouter/`, `knowledgebase/`, `routines/`.
- Section 7 and Q8 say Python 3.12+. Slice 0 uses Python 3.13 (`be/app/README.md`).
- Section 5.1 modules 6, 18, 19, 20, 21 and 22 have no slice in section 8.
