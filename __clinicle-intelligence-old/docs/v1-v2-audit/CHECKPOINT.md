# Checkpoint: V1 → V2 feature recovery

Resumable state of the audit. Update this file at the end of every phase. Dates are absolute (UTC+3, Amman).

## Baselines (frozen, by commit)

| Repository | Remote | Baseline commit | Meaning |
|---|---|---|---|
| V1 | `cliniclehub/Clinicle-Intelligence-V1` | `2997021207e4ae0abc82aa7c6db43837fc9f8420` | `origin/main` on 2026-11-18 after PR #41 (tree identical to `fdc986c`, the `claude/v1-v2-compare` worktree) |
| V1 (pre-#41) | same | `ae7f8120` | `origin/main` after PR #40, as the task brief named it |
| V2 | `mohammadob-clinicle/clinicle-intelligence-V2` | `7a6c8fac012beeb505ab531c8791c826c21696dc` | `origin/main` on 2026-11-18 after PR #32 |
| V2 (pre-#32) | same | `babd77a` | `origin/main` after PR #31, as the task brief named it |
| V2 integration branch | same | `claude/charming-sutherland-9ca880` | worktree `.claude/worktrees/charming-sutherland-9ca880`, based on `7a6c8fa`, merged with `08ad3bc` (PR #33) |

V1 is read-only for this work. Its baseline tree is read from `v1/main` (a remote named `v1` in the V2 checkout) and
from the existing worktree `<V1 checkout>/.claude/worktrees/v1-v2-compare`
(`fdc986c`, same tree as `2997021`), which has `node_modules` and is used only to run its tests.

## Ancestry

The two repositories do not share a git root. V2's publish commit `e90f957` ("Publish Clinicle Intelligence V2 source",
2026-11-16 09:15 +03) differs from V1's root `c9eab73` by 77 files (+4,192 / −63 in `be`, `fe`), and from every later
V1 commit by more. So the V2 snapshot was cut from the same OpenMausBot base as V1's root, before any of V1's 41 PRs,
and none of V1's PRs is in V2 by ancestry. Every V1 PR is a candidate for the feature matrix.

## Coordination with other sessions

- Session "Database/SQL agent configuration" (branch `claude/database-sql-agent-config-80687b`, HEAD `91c210a`,
  port committed as `08295f2`, then merged with V2 main as `d633f9b`) owns the port of V1's agent platform: roles, Access Map, registry, SQL
  connectors + guard + mapping sets, Data Context Engine, Bot Builder, memory gateway, `request-auth.ts`, `index.ts`
  route wiring, `be/ai/server/data/{sqlserver,deps,instructions,tools}.ts`. Those features are recorded in the matrix
  with that session as owner; this branch does not touch those files.
- This session owns: the audit documents, the coordination runtime (`coordinator.ts`, `runtime/`, `chief-of-staff.ts`,
  `group-goal-run.ts`, `decider/`, `peer-roster.ts`), the V1 router adapted for the Chief, Chief memory (if justified),
  and benchmarks.

## Phase status

| Phase | Status | Where |
|---|---|---|
| 0 Discovery, baselines | done 2026-11-18 | this file, `REPOSITORY_OVERVIEW.md` |
| 1 PR and commit audit | done 2026-11-19 | `PR_AUDIT.md`, `COMMIT_AUDIT.md`, `FEATURE_MATRIX.csv` |
| 2 Orchestration | done 2026-11-19 (router port, Chief routing, PR #39 rule) | `ORCHESTRATION_ANALYSIS.md` |
| 3 Memory | done 2026-11-19 (benchmarked; V2 native kept) | `MEMORY_BENCHMARK.md` |
| 4 Database | done 2026-11-19 (analysed; DuckDB measured; SQL Server blocked; governed path is the peer's) | `DATABASE_ANALYSIS.md` |
| 5 Other features | done 2026-11-19 (KB-07, KB-12 ported; KB-09 n/a; CI-02 deferred) | `FEATURE_MATRIX.csv` |
| 6 Reconciliation and implementation | done 2026-11-19 | `INTEGRATION_PLAN.md`, `IMPLEMENTATION_LOG.md` |
| 7 Four-agent review | done 2026-11-19 | four reports in this folder |
| 8 Regression and benchmarks | done 2026-11-19 | `BENCHMARK_REPORT.md`, `REGRESSION_REPORT.md`, `baselines/` |
| 9 Final reports | done 2026-11-19 | `OPEN_RISKS.md`, `FINAL_ENGINEERING_REPORT.md` |

## Environment notes

- Node: `/opt/homebrew/bin/node` (24.x); the shell default is 22.
- Tests: `npx vitest run --config fe/desktop/vite.config.ts --root . <paths>`; `pnpm typecheck`; `pnpm lint`.
- Ollama at `127.0.0.1:11434` is shared by several sessions; model calls run serially, one model loaded at a time.
- GitHub Actions on both accounts are blocked by a spending limit: CI failures on open PRs are not code failures.
- Azure SQL demo database `AllureClinicalDemo` (read-only personal login, password never written anywhere) is
  reachable from the V1 test instance (`~/.clinicle-compare-v1`) and the V2 demo workspace (`~/.clinicle-demo`).

## Resuming

The branch's commits are listed in `IMPLEMENTATION_LOG.md` (plus the merge with V2 main `08ad3bc`). To continue: read `FINAL_ENGINEERING_REPORT.md`
§7 and `OPEN_RISKS.md`; the live drive is done (`evidence/live-chief-routing.md`); the demo specialists now have descriptions (second drive done); the router now fans out to every named subject (third drive done); the empty-reply retry is in the driver (fourth drive: the briefing completed
with correct numbers); the resume envelope says the reports are final (fifth drive: the 7B model re-sent anyway); the runtime refuses a
word-for-word rework of an answered request (sixth drive: no second round, though the model did not try one, so the
refusal is proven by tests only); each fanned-out teammate now gets only its own clause of a list (seventh drive); the next pieces of work, in order,
are the own-library search measured
together with the brief's passages, and the follow-ups the peer's port unblocks (knowledge-spaces retrieval, the
orchestrator chat's 409 re-checks).
