# Open risks

What is not proven, not done, or could go wrong, after the integration branch. Each item says who it affects and what
would close it.

## Orchestration

1. **Chief routing was driven live on the demo workspace** (`evidence/live-chief-routing.md`, four questions on
   qwen2.5:7b): the whole path works, and three limits showed. (a) The demo's specialists have a title and no
   description, so the router has one word of evidence per bot: a policy question went to Appointments Desk ("no-shows"
   in its title) instead of Clinic Policies, and a VAT-on-a-no-show question was a tie it could not call, after which
   the model turn wrote a tool call as text and sent nothing. With one-sentence descriptions (done in
   `demo-workspace.ts` on this branch, second drive in `evidence/live-chief-routing.md`) the policy question reaches
   Clinic Policies and the briefing fans out to two of its three subjects; what still fails live is the 7B model inside
   the specialists' and the Chief's own turns (a tool loop without progress, an empty provider reply, a stalled turn),
   which routing does not touch. (b) An imperative list ("Give me a briefing: A, B and C") now fans out to every teammate whose subject it names
   (third drive: three teammates in 152 ms with no model call), and since the seventh drive each gets the lead-in and
   only the clauses that name its own subject (`chief-router/clauses.ts`; one call, one brief per teammate through
   the internal coordinate-bots route). A clause nobody owns stays with the Chief; a clause that refers back keeps the
   line whole; English, Spanish and Arabic separators only. (d) The 7B Chief's resume turn with two or three reports returned an empty
   provider reply in two drives; the OpenAI-compatible driver now asks a local model once more before failing (fourth
   drive: the briefing completed with correct numbers, though the empty reply did not recur, so the retry rests on its
   driver tests). (e) On that resume the 7B Chief re-sent the work it had just received answers for (fourth and fifth drives);
   the runtime's caps bounded it to one extra round, and the resume envelope's "the reports are final" sentence did
   not change the model. `Runtime.admit` now refuses a `rework` whose brief is word-for-word a request that
   teammate already completed for the same requester (the correction has to say what to correct; a failed or cancelled
   request may still be re-sent as it was), proven by its unit, scenario and e2e tests. In the sixth drive the second
   round did not occur, but the model made no re-send attempt either, so the refusal has not yet been seen live
   (`evidence/live-chief-routing.md`). (f) In that drive the consulted Appointments Desk counted its statuses right,
   then spent its turn on nine refused hand-offs of the other two parts (a consulted teammate answers itself) and
   ended failed, so its figure was lost. Item (b) now gives each teammate only its own clause; the seventh drive
   records what the 7B specialists did with a one-clause brief (`evidence/live-chief-routing.md`). (c) PR #33's
   `knowledge_base` tool in a routed hand-off was not exercised.
2. **A confident wrong route bypasses a model that would have routed right.** Mitigated by the default `local` (hosted
   engines are untouched) and by the router's abstention rules; the e2e flag-off case keeps the old path testable.
3. **A teammate's own Knowledge Base in a routed hand-off.** V2 PR #33 (merged into this branch) gives a teammate a
   `knowledge_base` tool it may call during a hand-off when every agent up the chain passes the data-protection
   policy, which closes the gap the orchestration review named (`ORCHESTRATION_ANALYSIS.md` §4 #2). The brief's four
   lexically matched passages stay as the fallback for a small model that does not call the tool; the two were not
   measured together on a live model.
4. **The requesting person is not carried into delegated turns** (V1 remaining-work #5, V2 `Origin.onBehalfOf` unused
   by the knowledge search). A delegated turn acts for nobody on a shared server: safe, but limiting.
5. **No idempotency key on outbound tool calls from delegated turns** (V1 `actions.ts` had one per receipt). V2
   detects outward actions after the fact and keys only person sends. A cut turn that acted outward is not rerun, which
   bounds the damage.
6. **PR #39's remaining open fixes are not on V1 main** and only the router rule and the question-start rule were
   carried; its SQL planner write-verb refusal belongs to the peer's DCE port. The carried near-tie rule trades one
   synthetic held-out case ("a second missed appointment", 35 → 34 on the fake model, 37 → 36 on qwen2.5) for the real
   Yale/Toledo false choice it fixed (`BENCHMARK_REPORT.md` §1, note ¹); revisit if real rosters show the opposite.

## Memory

7. **Two memories for one person on a governed bot** once the peer's gateway lands beside native notes
   (`MEMORY_BENCHMARK.md` §5 risk 1). The runtime must say which store a `memory_update` or `memory_save` reaches.
8. **Native recall granularity**: 2 of 20 strict hit@1 misses from the 48-token one-snippet-per-file rule; measured,
   not fixed.
9. **Model-dependent upkeep steps** (capture, dream, tidy) were not exercised on Ollama in this work.

## Database

10. **Two SQL Server stacks after the peer's port** (tedious for governed queries, `mssql` for snapshots). Decide one
    wire library before a release carries both (`DATABASE_ANALYSIS.md` §7).
11. **`agent-platform.db` is outside the online backup snapshot list** (V1 remaining-work #10): done by the peer in
    `38b47c2` on its branch (in `SNAPSHOT_DATABASES`, private memory records and findings stripped from team-private
    backups); unverified here.
12. **`audit_events` grows without retention** (V1 remaining-work #11): done by the peer in `38b47c2` (`audit.prune`
    on the decision-log schedule, default 180 days); unverified here.
13. **SQL Server benchmarks are BLOCKED**: the running containers belong to other sessions with undocumented logins,
    and the Azure demo login is personal. Only the DuckDB part was measured.

## Process and environment

14. **The peer's port is unverified here** (`08295f2`, 180 files, 36 of them overlapping V2 main since its base);
    everything attributed to it in the matrix is the peer's report.
15. **GitHub Actions cannot run on either repository** (spending limit), so every test result in this folder is a
    local run; CI on the pull request will show failures that are not code failures until billing is fixed.
16. **The full suite (2,000+ files) was not run** on either baseline or on the branch; the scoped runs in
    `baselines/` and `REGRESSION_REPORT.md` are what was measured.
17. **The V2 baseline runs shared a worktree with this branch's early commits** (additions only; see
    `baselines/V2_BASELINE.md` "Tree integrity"). A strict re-run needs a worktree at `7a6c8fa` nobody else writes to.
18. **Open V2 PR #30 (clinic roles) touches `peer-roster.ts` and `index.ts`**; this branch's one `index.ts` insertion and
    its use of `reachablePeers` may need a trivial rebase when #30 merges.
19. **V2 PR #34 (`feat/knowledge-chat-sources`, `d20a58e`) is closed and marked conflicting**; its feature is the one
    that landed as PR #33, which this branch carries. Its stale head conflicts with main in 31 files and must not be
    merged on top of this branch.
