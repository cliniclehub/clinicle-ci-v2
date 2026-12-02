# Repository overview: V1 and V2

Phase 0 of the V1 → V2 recovery audit. Facts here were read from the two checkouts on 2026-11-18; nothing is inferred
from names alone. Paths are relative to each repository root.

## 1. The two repositories

| | V1 | V2 |
|---|---|---|
| GitHub | `cliniclehub/Clinicle-Intelligence-V1` | `mohammadob-clinicle/clinicle-intelligence-V2` |
| Local path | `<V1 checkout>` (the user's checkout is ~36 commits behind `origin/main`; read through the `v1` remote of the V2 checkout, or the worktree `.claude/worktrees/v1-v2-compare`) | `<V2 checkout>`; this work runs in the worktree `.claude/worktrees/charming-sutherland-9ca880` |
| Baseline commit | `2997021` (`origin/main`, after PR #41; `ae7f812` before it) | `7a6c8fa` (`origin/main`, after PR #32; `babd77a` before it) |
| Root commit | `c9eab73` "chore: initial commit of Clinicle Intelligence V1" (2026-11-14) | `8c4a259` "Initial commit", then `e90f957` "Publish Clinicle Intelligence V2 source" (2026-11-16) |
| Commits on main | 184 | 200 |
| Pull requests | 41 (#1–#41; 36 merged, 1 open: #39; 5 closed unmerged: #15–#18, #25) | 32 (#1–#32; 31 merged, 1 open: #30) |
| Role in this work | Source of features, **read-only** | Canonical codebase, the only integration target |
| Integration branch | none | `claude/charming-sutherland-9ca880` (isolated worktree, based on `7a6c8fa`) |

### Ancestry

The repositories share no git history: `git merge-base` finds nothing. Both descend from the same OpenMausBot release
(`package.json` version `0.1.155` in both). V2's publish commit `e90f957` differs from V1's root `c9eab73` by 77 files
in `be/` and `fe/` (+4,192 / −63 lines) and by the removal of 24,000 lines of upstream planning documents under
`devops/docs/superpowers/`. It differs from every later V1 commit by more, so the V2 snapshot was cut from the common
base **before any of V1's 41 pull requests**. No V1 PR is in V2 by ancestry; equivalence has to be judged feature by
feature (`FEATURE_MATRIX.csv`).

The V2 checkout carries a remote named `v1` pointing at the V1 repository, and the V1 checkout a remote `v2` pointing
at the V2 directory, so cross-repository `git show`, `git diff` and `git log` work from either side.

## 2. What the application is

Both are Clinicle Intelligence, a fork of OpenMausBot: a local-first chat app in which every bot is a real agent CLI
(Claude, Codex, Grok, ACP engines, or a local model through an `openai-compat` instance such as Ollama) driven by one
Node harness server, with a React desktop app, an Electron shell, a phone web app, and a Team Cloud / self-hosted
server mode with sign-in, people and departments.

| Layer | Where (both) | Notes |
|---|---|---|
| Harness server | `be/ai/server/` (~3,100 `.ts` files, ~1,600 of them tests) | Plain Node 24 with type stripping, no framework. One HTTP + SSE server in `index.ts` (15k+ lines); new routes go in `be/ai/server/routes/` (route ratchet test). |
| Shared wire types | `be/ai/shared/` | Used by server and renderer. |
| Desktop app | `fe/desktop/src/` (~2,130 files), Electron in `fe/desktop/electron/` | React 19, Tailwind v4 tokens, Vite. One store `state/store.tsx`; typed i18n over `locales/en.json`. |
| Phone / companion | `fe_mobile/`, `be/ai/companion/` | |
| Persistence | `OMB_DATA_DIR` (default `~/.openmausbot`) | JSON stores written atomically with mode 0600, `node:sqlite` databases (`messages.db`, `runtime.db`, V1 also `agent-platform.db`). No Postgres, Redis or vector DB. |
| Agent runtime | `be/ai/server/runtime/` + `runtime-coordinator.ts` + `coordinator.ts` | Durable assignments, events and inbox in `runtime.db` (`devops/docs/agent-app/runtime-contract.md`). Same base module in both; diverged (see `ORCHESTRATION_ANALYSIS.md`). |
| Deployment | `devops/deploy/` (Dockerfile, compose, Caddy, Fly, install/update scripts) | Identical layout in both. |
| CI | `.github/workflows/` (13 workflows in both: `ci.yml` with scoped job selection per `devops/docs/agent-app/ci.md`, docker, docs, npm package, installers) | GitHub Actions on both accounts are blocked by a spending limit at the time of writing, so recent PR checks show failures that are not code failures. |
| Tests | Vitest (`fe/desktop/vite.config.ts`), `pnpm typecheck` (tsc for renderer and server), `pnpm lint` (oxlint), `pnpm i18n:check` | `npx vitest run --config fe/desktop/vite.config.ts --root . <paths>`; e2e tests boot the real server in a temporary data dir with fake engines. |

### Build and tooling

- `pnpm` 10 workspace (`.`, `fe/docs-site`, `be/ai/cloudflare/control-plane`); Node `>=24` (`/opt/homebrew/bin/node` on this machine).
- Scripts (both): `dev`, `dev:server`, `omb`, `build`, `build:server`, `typecheck`, `lint`, `test`, `test:packaged-server`.
- V2-only scripts: `demo` (`devops/scripts/agent-app/demo-workspace.ts`: a synthetic "Allure" clinic-chain workspace with a Chief of Staff, eight specialists, departments, a Knowledge Base and the `AllureClinicalDemo` SQL Server source; `pnpm demo start|sync|chief claude|chief local`).

### Dependencies that differ

| Package | V1 | V2 | Why |
|---|---|---|---|
| `tedious` 20.3.8 | yes | no | V1's governed SQL Server driver (`agent-platform/mssql-driver.ts`) |
| `mssql` 11.0.1 (+ `@types/mssql`) | no | yes | V2's `data/sqlserver.ts` saved-connection source for the DuckDB data tools (PR #22) |
| `tesseract.js` 7 + core + eng data | yes | no | V1's client-side PDF OCR in the Knowledge Base |
| `unpdf` 2.1, `mammoth` 1.13, `read-excel-file` 9.3 | no | yes | V2's server-side PDF/DOCX/XLSX text extraction (separate process) |
| `@duckdb/node-api` 1.5.6 | yes | yes | DuckDB data tools exist in both (same base) |

The peer session porting V1's agent platform into V2 adds `tedious` to V2 (its own branch).

## 3. The subsystems this audit cares about

### Orchestration

| | V1 | V2 |
|---|---|---|
| Native delegation | `coordinate_bots` over the runtime assignments tree (base module) | Same base, extended: PR #26 (`goal_decide` for group goal runs), PR #27 (delegation-loop guards in `Runtime.admit`: round cap, one job per bot per request, consult hands nothing on, at most two teammates per delegated job), PR #13 (the main Chief takes charge of a department a bot joins). |
| Chief of Staff | base `chief-of-staff.ts` | `chief-of-staff.ts`, `chief-level.ts`, `managedSections`, `inChargeOfEvery`, incidents to the Chief, `EVERYONE_ON_THE_MAP` |
| Governed workflows | `agent-platform/workflows.ts`: durable runs with DAG steps, pinned configuration versions, leases, 3 attempts with permanent-error set, checkpoints, structured findings with consumers and expiry, approval-gated actions with idempotency keys, resume after restart (PR #5, #11) | absent at `7a6c8fa` (being ported as-is by the peer session for governed bots) |
| Per-person orchestrator | `routes/orchestrator-chat.ts`, `routes/orchestrator-roster.ts`, `agent-platform/roster.ts`, `knowledge-base/router.ts` (shortlist + classify + compound parts + ambiguity; small-model fixes in PR #36, #37), `fe/desktop/src/components/orchestrator/` (PR #13, #19, #24) | absent; the Chief of Staff routes through its model's `coordinate_bots` calls, which small local models do not make |
| Routing evaluation | PR #19's labelled routing set (fake model, optional Ollama) | `decider/room-routing.eval.test.ts` (room responder decider) |
| Known weakness | No real model ever drove `start_workflow` (`remaining-work.md` #7); the open PR #39 reports the Chief on Qwen3 4B calling neither `platform_knowledge_search` nor `agents_coordinate_bots` | On qwen2.5:7b / qwen3:4b the Chief says "I have assigned the task" and never calls `coordinate_bots`; routing works on Claude |

### Memory

| | V1 | V2 |
|---|---|---|
| Native bot memory | base: `MEMORY.md` + topic files + journal, FTS5 recall (`recall.ts`), upkeep, dream, capture, lending | same base; `config.features.autoRecall` (default on) and `roomMemoryCapture` (default off); `devops/docs/agent-app/memory.md` |
| Governed memory | `agent-platform/memory-gateway.ts`: scoped (user/team/organization), classified, deduplicated, provenance, supersede/revoke, expiry; tools `memory_recall/save/forget` (PR #5) | absent (peer session ports it as-is) |
| Chief memory | `be/ai/server/chief-memory/` (PR #30–#35, #38): roster cards, routing habits and priors, episodes, learning and forgetting, nightly summary, visibility rules, "What your Chief remembers" panel and feedback | absent |

### Database and data layer

| | V1 | V2 |
|---|---|---|
| Analytics over SQL Server | `agent-platform/sql-connectors.ts` (vault-held credentials, mapping sets with approvals, row filters), `sql-guard.ts` (strict read-only T-SQL guard), `mssql-driver.ts` (tedious, always-rollback transaction, row cap, timeout), `analytics/` Data Context Engine (catalog, resolver, planner, compiler, profiling, metadata agent) (PR #5, #8, #39) | `data/` DuckDB tools (base) + `data/sqlserver.ts` saved connections through `mssql` (PR #22), per-bot folder lockdown (PR #23), SQL agent fixes (PR #32); `devops/docs/agent-app/sqlserver.md` |
| Stores | `agent-platform.db` (node:sqlite, WAL, 0600) for configurations, memory records, runs, findings, receipts, audit | none beyond the base `messages.db`, `runtime.db`, JSON stores |

### Knowledge Base (not a priority subsystem, but both diverged heavily)

Both built a Knowledge Base on the same base after the split. V1: client-side PDF text and OCR, optional Docling
extraction and bge reranker as Python services (PR #26), collections and publish groups, plural matching (#29), planted
instructions (#27), cross-language (#40), QA fixes (#7, #23, #41). V2: server-side PDF reading in a separate process,
qwen3-embedding on local Ollama, whole-library semantic ranking (#11), month checks (#8), conflicts (#9), follow-up
search (#10), Data Room over Google Drive (#25, #28), source highlight (#29), Arabic PDFs (#31, #32). A side-by-side
test on 2026-11-18 over the same five synthetic documents scored V2 15/16 and V1 12/16.

## 4. Access, permissions and safety boundaries

- GitHub: the `gh` CLI is signed in with `repo` scope on both repositories; every PR, review and commit is readable.
- V1 is never written: no branch, commit or file change. V2 changes land only on the isolated integration branch; no push
  to `main`, no force-push, no branch deletion.
- Data: synthetic only. The shared Azure demo database is reached with a personal read-only login whose password is
  typed by the user at a hidden prompt and never written into any file, document or chat. Docker containers belonging
  to other sessions (`clinicle-sqlserver-demo`, `clinicle-sql-demo`, `clinicle-v1-sql-demo`) are not stopped.
- Ollama at `127.0.0.1:11434` is shared; model calls run serially with one model loaded at a time.

## 5. Other sessions working on the same code

| Session | Branch / worktree | Scope |
|---|---|---|
| "Database/SQL agent configuration" | `claude/database-sql-agent-config-80687b` (HEAD `91c210a`; the port itself uncommitted at 2026-11-18 23:50) | Settings → Databases; the full port of V1's agent platform (roles, Access Map, registry, SQL connectors + guard + mapping sets, Data Context Engine, Bot Builder, memory gateway, `request-auth.ts`, `index.ts` wiring, `data/sqlserver.ts` through the guard, harness MCP proxy files with the `platform` kind) |
| This session | `claude/charming-sutherland-9ca880` | The audit documents; coordination runtime; V1's router adapted for the Chief; Chief memory if the benchmark justifies it; benchmarks and regression |
| Earlier sessions (done) | V1 PR #40/#41, V2 PR #31/#32 | Cross-language Knowledge Base; Knowledge Base and SQL agent fixes from the side-by-side test |
