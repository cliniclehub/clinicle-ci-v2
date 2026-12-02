# Final engineering report: V1 → V2 feature recovery

Audit of `cliniclehub/Clinicle-Intelligence-V1` at `2997021` against `mohammadob-clinicle/clinicle-intelligence-V2`
at `7a6c8fa`, with the recovered work on the isolated V2 branch `claude/charming-sutherland-9ca880` (now merged with
V2 main `08ad3bc`). Dated 2026-11-19. Every claim points at a file in this folder, a commit, a pull request or a test.

## 1. What was examined

| Question | Answer |
|---|---|
| How many V1 pull requests were examined? | **All 41** (#1–#41): 36 merged, 1 open (#39), 4 closed unmerged (#15–#18), #25 closed as a duplicate. `PR_AUDIT.md` has one section per PR. |
| How many V1 commits? | **187 on `v1/main`** (46 merges, 141 non-merge), plus 17 pre-rebase Chief-memory commits, 24 commits on the two `codex/` branches and the one commit of #39. V2's own 200 commits (42 merges) were surveyed too. `COMMIT_AUDIT.md`. |
| Which records were inaccessible? | **None.** GitHub's 100-file cap on the PR API was worked around with `gh pr diff --name-only` for #11, #24 and #26. GitHub Actions never ran on V1 (billing), so every V1 test figure comes from the PR bodies' local runs. |
| Do the repositories share ancestry? | No git ancestry. V2's publish commit equals V1's root commit except 77 files; none of V1's PRs is in V2 by history (`REPOSITORY_OVERVIEW.md`). |
| Did closed PRs lose anything? | No: #15, #16, #17, #18 and #25 all reached V1 main through #24's integration branch with their review fixes. The one unmerged branch with distinct content is PR #39 (`COMMIT_AUDIT.md`). |

## 2. Feature inventory

`FEATURE_MATRIX.csv`: **104 capabilities**, each with a disposition and an owner.

| Disposition | Rows | Examples |
|---|---|---|
| ALREADY PRESENT in V2 | 21 | Knowledge Base conflicts, cross-language questions, planted-instruction masking, delegation loop guards, departments, PDF highlight |
| PORT, done on this branch | 8 | router core, compound parts, follow-ups, small-model robustness, injection resistance, routing evaluation, output-token budget, Arabic search keys |
| ADAPT | 17 | near-tie chooser (done as fan-out), delegation scope (partly done), orchestrator chat and screen (deferred to the Chief chat), knowledge spaces (deferred to the peer's port) |
| PORT in progress by the peer session | 31 | registry, authorizer, roles, Access Map, SQL connectors, guard, driver, mapping sets, Data Context Engine, Bot Builder, memory gateway (`08295f2`) |
| INVESTIGATE | 20 | durable workflow engine on the native path, Chief memory pieces, OCR, Docling, one-question-at-a-time, recipe guard |
| REJECT | 7 | legacy Clinic Orchestrator and its import, cross-encoder reranker, collections workflow, reply-language rule (not applicable), two dev-only UI items |

## 3. What changed in V2

Seven commits on the branch, each naming its V1 source (`IMPLEMENTATION_LOG.md`):

1. **V1's deterministic question router**, ported as `be/ai/server/chief-router/` with its tokenizer and splitter, and
   V1's routing evaluation (69 labelled + 44 held-out synthetic questions, fake and noisy reference models, injection
   re-runs, loopback-only Ollama) as `be/ai/evals/routing/` (`c0a7796`).
2. **Chief routing**: the harness routes a person's line to a teammate before a small local model's Chief turn, through
   V2's own coordinate-bots path under a capability of the Chief's turn; near-ties consult both; compound questions go
   part by part; the teammate's matching Knowledge Base passages are quoted in its brief under the Ask route's
   data-protection verdict; the Chief resumes once with the reports. Flag `features.chiefRouting` (`off | local |
   always`, default `local`), env `OMB_CHIEF_ROUTING`. One 52-line block in `index.ts` (`31f7d24`).
3. **V1's later router fix** (open PR #39): a question naming one bot's subject is not about a second bot whose
   documents merely share everyday words; "For X, where …?" starts a new part (`1ccbac0`).
4. **Output-token budget for local models** (V1 PR #7): `maxOutputTokens` reaches an OpenAI-compatible engine as
   `max_tokens` only when it is a model on this machine or network; the Ask gives 700 tokens per question part, the
   router 120 (`1ccbac0`).
5. **Arabic article and irregular-plural search keys** (V1 PR #29, the half V2's own stemmer lacked) (`1ccbac0`).
6. **Thirteen audit documents**, the frozen baselines and the routing evidence.
7. **Merge with V2 main `08ad3bc`** (PR #33), resolving two conflicts.

### Which V1 orchestration bugs were fixed before porting

- PR #25's review fixes (IDF rarity so a word every bot shares weighs nothing; every compound part kept, unrouted
  ones with a null bot; byte-level injection test) and PR #36's five small-model fixes are in the port.
- PR #39's one-named rule, never merged in V1, is carried with its test.
- V1's durable workflow engine was **not** ported to the native path: its leases are never reclaimed in-process, its
  action retry has no backoff, and its audit table never prunes (`ORCHESTRATION_ANALYSIS.md` §4). Those bugs are
  flagged for the peer's as-is port of that engine.
- V1's routing habits and specialist cards were **not** ported: V1's own evaluation shows no accuracy gain, and PR #38
  removed card topics because they lowered held-out accuracy.

## 4. Memory

**V2's native memory stays.** The native stack is byte-identical between the trees; V1 adds a governed SQLite gateway
(being ported by the peer for governed bots) and a Chief memory. Measured on a 50-fact synthetic set
(`MEMORY_BENCHMARK.md` §4): both V2 native and V1's gateway return 0 stale facts and 0 isolation violations and persist
identically; the gateway ranks per record (20/20 vs 18/20 strict hit@1) and reads faster (p50 0.25 ms vs 0.74), but is
pull-only, has no journal or undo, no per-turn budget, no human-editable files, and grows an audit table without
retention. Three native improvements are recorded with their measured motivation and not implemented (the gap is 2 of
20 queries and touches the shared FTS index).

## 5. Database

No change on this branch. The governed SQL path (connectors, guard, read-only driver, mapping sets, Data Context
Engine, `data/sqlserver.ts` through the guard) is the peer's port (`08295f2`), unverified here. What remains after
it is listed in `DATABASE_ANALYSIS.md` §3; the two highest-impact items (`agent-platform.db` in the backup snapshot
list, `audit_events` retention) were handed to the peer, who has taken them. The DuckDB layer was benchmarked
(`BENCHMARK_REPORT.md` §3); SQL Server measurements are BLOCKED (no documented synthetic login; the Azure login is
personal).

## 6. What was regression-tested and what the benchmarks say

| Category | V1 baseline | V2 baseline | Upgraded V2 |
|---|---|---|---|
| Orchestration: routing a person's question to the right teammate on a local model | router: 66/69 fake, 65/69 qwen2.5:7b (94.2 %), 37/44 held-out | no router; the Chief's model decides, and on qwen2.5/qwen3 it dispatches nothing (e2e flag-off case; 2026-11-18 observation) | router: 66/69 fake, 65/69 qwen2.5:7b labelled; held-out 34/44 fake and 36/44 qwen2.5:7b (one case below V1's 35 and 37, the price of PR #39's rule); e2e: two and three subjects reached with no model call, a single subject with one; live on the demo: hand-off, teammate reply and Chief resume on qwen2.5:7b, with the roster's thin descriptions as the limit (`evidence/live-chief-routing.md`) |
| Orchestration: runtime scope tests | 397 (runtime) | 802 | 802 |
| Memory | 385 tests; gateway 20/20 hit@1, 0 stale, 0 leaks | 385 tests; native 18/20 strict (20/20 file), 0 stale, 0 leaks | unchanged |
| Database (DuckDB, same module in all trees) | NOT TESTED separately | aggregate p50 2.5–3.8 ms, 594–617 q/s on two lanes at k=8, rollback correct, timeout retryable | unchanged |
| Database (SQL Server) | BLOCKED | BLOCKED | BLOCKED |
| Feature coverage | 104 inventoried capabilities | 21 already present | +8 ported, +1 adapted (near-tie), 31 in the peer's port |
| Reliability (scoped suites) | all green | all green | all green; two environmental failures under load passed on re-run (`REGRESSION_REPORT.md` §3) |
| Performance | routing 0.3–0.5 s/question on qwen2.5:7b | n/a | same decisions, same cost (+1 classify call before a routed turn, 0 when the router decides alone) |
| Security | routing injection-stable 63/63 fake, 60/63 qwen | n/a | same; the routing prompt carries question and descriptions only as JSON string data; candidates are exactly the roster the Chief's prompt lists; the brief's passages pass the Ask route's data-protection verdict |
| Regression tests | 15 scoped runs green | 15 scoped runs green | 9 scoped runs + 2 post-merge runs green; 76 new tests |

**Did any benchmark regress?** No. The routing numbers equal V1's; the V2 scopes report the same counts as the
baseline; the Knowledge Base scope gained 18 tests.

**What failed or remains unexecuted?** Two files failed under a load average of 8 and passed alone (a test-ordering
race in one memory fixture, and a port already in use). The full suite and the Ollama and SQL Server integration tests
were not run (`REGRESSION_REPORT.md` §6, `OPEN_RISKS.md`). A live drive of four Chief questions on the demo workspace
was run after the regression (`evidence/live-chief-routing.md`).

## 7. Risks and readiness

The open risks are in `OPEN_RISKS.md` (18 items). The three that matter most: on the demo workspace the live routing is only as good as the roster's descriptions, which
the demo seed leaves empty (`evidence/live-chief-routing.md`); the peer's 180-file port is unverified here and overlaps
V2 main; and both repositories' CI is blocked by billing.

**Readiness.** The branch is **ready for review**, and ready for staging on a single machine with a local model, where
`features.chiefRouting` defaults to `local` and can be switched off without a restart. It is **not** a production
release on its own: production readiness also depends on the peer's governed-platform port landing and being
reviewed, and on CI running again. V1 remains untouched; no protected branch was pushed to; no database was changed;
no credential appears in any artifact.

## 8. Where to look

| Document | Holds |
|---|---|
| `CHECKPOINT.md` | baselines, phase status, coordination |
| `REPOSITORY_OVERVIEW.md` | both repositories, ancestry, subsystems |
| `PR_AUDIT.md`, `COMMIT_AUDIT.md`, `FEATURE_MATRIX.csv` | the inventory and its evidence |
| `ORCHESTRATION_ANALYSIS.md` | the two runtimes, the router design, ranked gaps, the benchmark plan |
| `MEMORY_BENCHMARK.md`, `DATABASE_ANALYSIS.md` | comparisons, measured benchmarks, decisions |
| `INTEGRATION_PLAN.md`, `IMPLEMENTATION_LOG.md` | what was done, in what order, and what was left out and why |
| `BENCHMARK_REPORT.md`, `REGRESSION_REPORT.md`, `baselines/`, `evidence/` | every measurement and run |
| `OPEN_RISKS.md` | what is not proven |
| `devops/docs/agent-app/chief-routing.md` | the feature, for users and operators |
