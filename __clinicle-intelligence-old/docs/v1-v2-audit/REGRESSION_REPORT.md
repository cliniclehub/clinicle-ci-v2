# Regression report

Phase 8. The same scoped runs as the frozen baselines (`baselines/README.md`), on the integration branch, plus the
tests that guard the recovered V1 features, plus the checks after merging V2 main `08ad3bc`. Serial, one process at a
time, Node 24.22.3, on a machine whose load average was 7–8 throughout (other sessions were running). Trimmed logs:
`baselines/logs/upgraded-*.log`.

## 1. The branch at `1ccbac0` (before the merge with `08ad3bc`)

| Scope | Command (`npx vitest run --config fe/desktop/vite.config.ts --root . …`) | Wall | Files P/F/S | Tests P/F/S | V2 baseline | Verdict |
|---|---|---|---|---|---|---|
| Typecheck | `pnpm typecheck` | 11 s | — | clean | clean | same |
| Lint | `pnpm lint` | 1 s | — | clean | clean | same |
| Orchestration | runtime, coordinator, group-goal-run, peer-roster, chief-of-staff, same-request, incidents, decider, runtime-coordinator | 144 s | 30/0/1 | **802/0/2** | 802/0/2 | same |
| Chief router (new) | `chief-router`, `evals/routing`, `host/chief-routing.test.ts`, `chief-routing.e2e.test.ts` | 18 s | 7/0/0 | **76/0/0** | n/a | new |
| Memory | the 20 memory files of the baseline | 26 s | 19/1/0 | 382/3/0 | 385/0/0 | see §3 |
| Data | `be/ai/server/data` | 31 s | 25/0/0 | **450/0/0** | 450/0/0 | same |
| Knowledge Base | `be/ai/server/knowledge-base` (no integration) | 6 s | 12/0/0 | **134/0/0** | 116/0/0 | +18 (`search-forms.test.ts`) |
| Drivers, Ask route, side jobs, config, bridge, recipe guard | `drivers/openai-compat`, `routes/bot-knowledge*`, `side-jobs`, `config`, `agents-bridge-switch`, `verification-docs` | 8 s | 7/0/0 | **501/0/0** | not a baseline scope | all pass |
| Coordination e2e | `direct-coordination.e2e.test.ts` | 173 s | 1/1/0 | 45/1/0 | 46/0/0 | see §3 |
| Chief-level delegation e2e | `chief-level-delegation.e2e.test.ts` | 6 s | 1/0/0 | **1/0/0** | not a baseline scope | pass |

## 2. After the merge with V2 main `08ad3bc` (PR #33)

| Scope | Result |
|---|---|
| `tsc -p be/ai/tsconfig.server.json`, then `pnpm typecheck` (renderer + server) | clean |
| `pnpm lint` | clean |
| `routes/bot-knowledge.test.ts`, `routes/bot-knowledge.unit.test.ts`, `routes/knowledge-base-chat.test.ts`, `knowledge-base-chat.e2e.test.ts` (PR #33's own), `host/chief-routing.test.ts`, `chief-routing.e2e.test.ts`, `chief-router`, `evals/routing`, `drivers/agents-knowledge-tool.test.ts`, `knowledge-base/prompt.test.ts` | 13 files, **125 passed**, 0 failed |

## 3. The two failures, and what they were

| Failure | First error | Re-run alone | Reading |
|---|---|---|---|
| `memory-routes.test.ts`: 3 of 10 tests in its isolated HTTP fixture ("writes a topic with the hash of empty…", "lists the journal newest first…", "journals what a turn wrote with a file tool…") | a `memory/learned.md` that a later test of the same file writes was already present; a journal of 4 entries where 5 were expected; a 5 s `expect.poll` timed out | **10/10 pass** (26 s scope re-run as one file, load 7.3) | Timing between the tests of one file under load: the fixture runs the fake Claude engine, for which Chief routing is never eligible (`runsLocalModel` is false), and no change on this branch touches memory. Baseline run: 385/385 at load 3.7. |
| `direct-coordination.e2e.test.ts`: "starts independent work immediately and frees the Chief while waiting (source fails: true)" | `listen EADDRINUSE 127.0.0.1:19808`: the verification server's port was taken when the test booted it | **2/2 pass** (the test's two variants, 173 s scope re-run as one case) | A port clash with another session's server on this shared machine; the test never reached the code under test. Baseline run: 46/46. |

Neither failure reproduced alone; both are recorded as environmental. No test was removed, skipped or weakened.

## 4. Regression tests for recovered V1 features

| Feature | Tests | Count |
|---|---|---|
| Router (ORCH-02…08, PR #39 rule) | `chief-router/router.test.ts` (V1's 31 + PR #39's 1), `chief-router/{decision,candidates,passages}.test.ts` | 32 + 13 |
| Routing evaluation gate (accuracy ≥ 0.95, abstention ≥ 0.9, choose precision 1, injection-stable, noisy-model choose never omits the right bot, habits never lower accuracy) | `evals/routing/routing.test.ts` | 17 |
| Chief routing wiring (eligibility, flag, dispatch, passages, history, fall-through) | `host/chief-routing.test.ts` | 10 |
| Chief routing end to end on the scripted fake engine (two-subject fan-out, single via the engine, flag off) | `chief-routing.e2e.test.ts` | 3 |
| Output-token budget only for local models (KB-07) | `drivers/openai-compat.test.ts` "bounds a one-off reply only for a model on this machine or network" | 1 |
| Arabic article and irregular plural search keys (KB-12) | `knowledge-base/search-forms.test.ts` | 18 |

## 5. Regression tests for original V2 features that the branch touches

| V2 feature | Why it could be affected | Tests run | Result |
|---|---|---|---|
| Every direct turn (`beginTurn`) | one new `await` before context setup | orchestration scope (802), coordination e2e (46), chief-level e2e (1), Knowledge Base chat e2e (PR #33) | pass |
| Config features schema | new `chiefRouting` enum | `config.test.ts` | pass |
| Side jobs | new job name `chief-router` | `side-jobs.test.ts` | pass |
| Tool bridge local-engine rule | `runsLocalModel` exported | `agents-bridge-switch.test.ts` | pass |
| OpenAI-compatible driver | `max_tokens` threaded through `complete` | `drivers/openai-compat.test.ts` (whole file) | pass |
| Knowledge Base Ask | budget in the call wrapper; Arabic stem | `routes/bot-knowledge*.test.ts`, `knowledge-base` scope (134), PR #33's chat suites | pass |
| Coordinate-bots internal route | now also called by the host | coordination e2e, chief routing e2e | pass |

## 6. Not run

- The full suite (2,000+ files) on any tree; the mssql/Ollama integration tests; the memory and knowledge e2e files
  beyond those named; Docker-backed smokes; the packaged-server and browser smokes. Reasons: the shared machine's
  load and memory, no second model load on the shared Ollama, and no documented synthetic SQL Server login.
- GitHub Actions on the pull request cannot run (spending limit on the organization), so CI will not confirm these runs.
