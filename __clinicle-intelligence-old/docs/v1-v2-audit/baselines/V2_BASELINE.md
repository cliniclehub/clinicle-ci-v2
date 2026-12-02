# V2 frozen baseline

| | |
| --- | --- |
| Repo | `clinicle-intelligence-V2` (OpenMausBot-based, package `openmausbot@0.1.155`) |
| Baseline commit | `7a6c8fa` (`origin/main`, merge of PR #32) |
| Worktree | `<V2 checkout>/.claude/worktrees/charming-sutherland-9ca880`, at `8d6acb6` when the runs started (adds only `docs/v1-v2-audit/CHECKPOINT.md`; source tree identical to `7a6c8fa`). Another audit agent committed to this worktree during the window; see "Tree integrity" below. |
| Recorded | 2026-11-18 20:55-21:17 UTC (2026-11-19 00:xx local, UTC+3) |
| Recorded by | Agent 4, independent QA; nothing committed, no source edited |
| Host | macOS 27.2 (26B123), arm64, Apple M5 Pro, 24 GiB (`hw.memsize` 25769803776), shared with other sessions |
| Toolchain | node v24.22.3, pnpm 10.33.0, vitest 4.1.11 (via `npx vitest`), `tsc -b` + `oxlint --deny-warnings` |
| Host load before first run (20:55 UTC) | `uptime` load 3.68 4.19 4.68; `vm_stat` free 21118 / active 180587 / inactive 178818 / wired 675362 pages (16 KiB) |
| Host load after the V2 runs (21:17 UTC) | `uptime` load 8.92 9.13 7.83; `vm_stat` free 7752 / active 150853 / inactive 147952 / wired 757440 pages |
| Host load after the last run of the session (21:26 UTC) | `uptime` load 7.65 7.20 7.32; `vm_stat` free 21062 / active 219877 / inactive 215398 / wired 667817 pages |

Every command below was run from the worktree root with `export PATH=/opt/homebrew/bin:$PATH`, `CI` unset
(no retries from `ci-retry-runner`), no `OMB_*` env vars, one process at a time. "Peak RSS" is the
`maximum resident set size` that `/usr/bin/time -l` reports for the direct child process; vitest worker
forks are not included, so treat it as a floor. Trimmed logs: `logs/v2-*.log`.

## Environment note (recorded, not a code result)

The worktree's `node_modules` was installed on 2026-11-16, before `972cc59` ("build(fe): pdfjs-dist 6.5.438,
pinned") and the other dependency changes that `origin/main` carries, so the first typecheck failed on a missing
module. That run is kept as 1a. `pnpm install --frozen-lockfile --offline` (gitignored path only, from the local
store, 2 s) added 103 packages, among them the six direct dependencies `mammoth 1.13.0`, `mssql 11.0.1`,
`pdfjs-dist 6.5.438`, `read-excel-file 9.3.14`, `unpdf 2.1.0`, `@types/mssql 9.1.7`; the lockfile was
reported "up to date". All test runs below happened after that sync. The install's `prepare` script re-wrote
`core.hooksPath` to the value it already had; no tracked file changed.

## Runs

| Step | Scope | Command (from worktree root) | Wall s | Exit | Peak RSS | Files P/F/S | Tests P/F/S |
| --- | --- | --- | ---: | ---: | ---: | --- | --- |
| 1a | typecheck, stale install | `pnpm typecheck` | 7 | 1 | 2.20 GB | n/a | n/a (2 TS errors, see below) |
| env | dependency sync | `pnpm install --frozen-lockfile --offline` | 2 | 0 | 0.55 GB | n/a | n/a (+103 packages) |
| 1b | typecheck | `pnpm typecheck` | 11 | 0 | 2.46 GB | n/a | clean (`tsc -b fe/desktop && tsc -p be/ai/tsconfig.server.json`) |
| 2 | lint | `pnpm lint` | 2 | 0 | 0.22 GB | n/a | clean (`oxlint --deny-warnings .`) |
| 3 | orchestration | `npx vitest run --config fe/desktop/vite.config.ts --root . be/ai/server/runtime be/ai/server/coordinator.test.ts be/ai/server/group-goal-run.test.ts be/ai/server/peer-roster.test.ts be/ai/server/chief-of-staff.test.ts be/ai/server/same-request.test.ts be/ai/server/incidents.test.ts be/ai/server/decider` | 234 | 0 | 0.54 GB | 30 / 0 / 1 (31) | 802 / 0 / 2 (804) |
| 4 | memory | `npx vitest run --config fe/desktop/vite.config.ts --root . <20 memory files, listed in README step 4>` | 18 | 0 | 0.46 GB | 20 / 0 / 0 | 385 / 0 / 0 |
| 5 | data | `npx vitest run --config fe/desktop/vite.config.ts --root . be/ai/server/data` | 40 | 0 | 0.98 GB | 25 / 0 / 0 | 450 / 0 / 0 |
| 6 | knowledge base | `npx vitest run --config fe/desktop/vite.config.ts --root . be/ai/server/knowledge-base --exclude "**/*.integration.test.*"` | 7 | 0 | 0.31 GB | 11 / 0 / 0 | 116 / 0 / 0 |
| 7 | orchestration e2e (one file, 590 s cap) | `/usr/bin/timeout -k 10 590 npx vitest run --config fe/desktop/vite.config.ts --root . be/ai/server/direct-coordination.e2e.test.ts` | 218 | 0 | 0.53 GB | 1 / 0 / 0 | 46 / 0 / 0 |

Start times (UTC): 1a 20:56:53, env 20:57:58, 1b 20:58:44, 2 21:06:36, 3 21:06:51, 4 21:11:17, 5 21:11:44, 6 21:12:50, 7 21:13:43 (ended 21:17:21).

### What each vitest filter actually matched

Vitest positional filters are path substrings, so three of the scopes contain more files than the named directory:

- Step 3 (31 files): `be/ai/server/runtime/` (10 files: capabilities, envelope, handoffs, import-legacy, level, questions,
  runtime, scenarios, status-reply, store) plus `runtime-coordinator.test.ts`, `runtime-coordination.e2e.test.ts`,
  `runtime-paths.e2e.test.ts`, `runtime-roots.e2e.test.ts`; `be/ai/server/decider/` (9 files: app-picks, auto-room-compat,
  decider-config, decider, helper-backends, openrouter-models, openrouter, room-routing.eval, room-routing) plus
  `decider-included.e2e.test.ts`, `decider-rooms.e2e.test.ts`; and the six named files. So five e2e files ran inside the
  "unit" scope and passed. No `chief-*.test.ts` (non-e2e) or `delegation*.test.ts` files exist; `chief-level-delegation.e2e`,
  `chief-level-every-hop.e2e` and `chief-rooms.e2e` exist and were not run.
- Step 5 (25 files): the 13 files of `be/ai/server/data/` (chart-compiler, charts.e2e, data.e2e, engine, identifiers,
  render-temporal, render, routes, rpc, sheet, sqlserver, tools, vega-lite-validator) plus `data-context`, `data-dir-lease`,
  `data-format`, `data-protection/{data-protection,deidentify,helpers}`, `data-room/{config,drive,extract,google-auth,prompt,sync}`.
  Both `data.e2e.test.ts` and `charts.e2e.test.ts` ran and passed; no browser or model was needed (`OMB_TEST_DUCKDB_EXTENSIONS`
  unset, so that branch of `data.e2e` did not run).
- Step 6 (11 files): answer, arabic-pdf, cross-language, embeddings, months, pdf, phi-exposure, privacy, retrieval-eval, store,
  structure; `semantic-eval.integration.test.ts` excluded by the flag.

## Tree integrity during the runs

This worktree was not exclusively mine: another audit agent committed into it while the runs were going. From
`git reflog` and `git show --stat` (all times UTC):

| Commit | Time | Content | Relation to the runs |
| --- | --- | --- | --- |
| `91a8de5` | 20:57:25 | `docs/v1-v2-audit/REPOSITORY_OVERVIEW.md` only | docs; landed between 1a and 1b |
| `c0a7796` | 21:05:35 | adds 13 source files, modifies none: `be/ai/evals/routing/{cases.json,eval.ts,fake-model.ts,habits.ts,held-out.json,routing.test.ts,run-routing.ts,score.ts,specialists.json}`, `be/ai/server/chief-router/{contract.ts,router.ts,router.test.ts,tokens.ts}`, plus 8 evidence JSON files under `docs/` | before steps 2-7 |
| `d9c97d1` | 21:10:51 | 4 evidence JSON files under `docs/v1-v2-audit/evidence/routing/` only | docs; during step 3 |

Uncommitted at the end of the session (not mine): modified `be/ai/server/{agents-bridge-switch,config,index,side-jobs}.ts`
(mtimes 21:22:49-21:24:37 UTC) and untracked `be/ai/server/chief-router/{candidates,decision,passages}{.ts,.test.ts}`,
`be/ai/server/host/chief-routing{.ts,.test.ts}` (mtimes 21:21:29-21:25:36 UTC). All of these postdate the last V2 run
(ended 21:17:21 UTC), as far as file mtimes can show.

What this means for each result, stated without interpretation of the code:

- Steps 1a, env, 1b (20:56-20:59): HEAD was `8d6acb6`/`91a8de5`, source identical to `7a6c8fa`. Whether the files later
  committed in `c0a7796` already sat uncommitted in the tree at 20:58 cannot be established after the fact; `tsc -p
  be/ai/tsconfig.server.json` would have included `be/ai/server/chief-router/*.ts` if present. The gate passed either way.
- Step 2 lint (21:06): ran on `7a6c8fa` plus the 13 added files. `oxlint` diagnoses per file and every `7a6c8fa` file was
  byte-identical, so a clean result on this superset is a clean result on `7a6c8fa`.
- Steps 3-7 (21:06-21:17): ran on `7a6c8fa` plus the 13 added files. `c0a7796` modified no existing file, so nothing in the
  baseline tree imports the additions, and none of the scope filters (`runtime`, `decider`, the named files, `data`,
  `knowledge-base`, `direct-coordination.e2e`) matches `chief-router` or `evals/routing`. The files these runs loaded were
  the `7a6c8fa` files. The added `chief-router/router.test.ts` and `evals/routing/routing.test.ts` were not run.

To re-run on a strictly frozen tree, check out `7a6c8fa` in a worktree no other agent writes to.

## Failure details

### 1a typecheck on the stale install (exit 1) - environment, superseded by 1b

```
fe/desktop/src/components/bot-settings/KnowledgePdfPage.tsx(42,16): error TS2307: Cannot find module 'pdfjs-dist' or its corresponding type declarations.
fe/desktop/src/components/bot-settings/KnowledgePdfPage.tsx(70,44): error TS7006: Parameter 'item' implicitly has an 'any' type.
```

`pdfjs-dist` is declared in `package.json` and `pnpm-lock.yaml` at `7a6c8fa`; it was simply not installed in the worktree.
After the frozen-lockfile sync (1b) the same command exits 0 with no diagnostics.

### Steps 1b-7

No failing test files. The only skips are in step 3: `be/ai/server/decider/room-routing.eval.test.ts` (1 file, 2 tests),
which is `describe.skipIf(!run.live)` on `OMB_JEV_LIVE_EVAL=1` / `OMB_OPENROUTER_LIVE_EVAL=1` plus API keys; neither was set.

## Not run, and why

| Scope | Reason |
| --- | --- |
| Full suite (`pnpm test` = all 2,000+ files + `broker:test` + `test:packaged-server`) | NOT RUN: too heavy for a shared 24 GiB host near swap exhaustion; the packaged-server smoke also builds the server. |
| `be/ai/server/knowledge-base/semantic-eval.integration.test.ts` | NOT RUN: excluded by flag; needs a local model (Ollama on `127.0.0.1:11434`). |
| Any other `*.integration.test.ts` | NOT RUN: need Ollama or an external service. |
| Docker-backed tests / `test:cua-container` | NOT RUN: Docker forbidden on this host. |
| e2e files beyond the scopes above (e.g. `chief-level-delegation.e2e`, `chief-level-every-hop.e2e`, `chief-rooms.e2e`, `fe/desktop` e2e) | NOT RUN: only `direct-coordination.e2e.test.ts` was in scope; the five e2e files inside step 3 ran incidentally through the substring filter. |
| Live decider evals (`room-routing.eval.test.ts`) | Skipped by the test itself without live-eval env vars. |
| `pnpm test:cua`, `pnpm test:packaged-server`, `pnpm broker:test` | NOT RUN: build steps and app smoke tests outside the audit scopes. |
| Files added by `c0a7796` (`be/ai/server/chief-router/router.test.ts`, `be/ai/evals/routing/routing.test.ts`) | NOT RUN: not part of `7a6c8fa`. |

## `git status --short` of the V2 worktree

Right after step 7 (21:17 UTC), HEAD `d9c97d1`:

```
?? docs/v1-v2-audit/DATABASE_ANALYSIS.md
?? docs/v1-v2-audit/MEMORY_BENCHMARK.md
?? docs/v1-v2-audit/ORCHESTRATION_ANALYSIS.md
?? docs/v1-v2-audit/baselines/
```

At the end of the session (21:26 UTC), HEAD `d9c97d1`:

```
 M be/ai/server/agents-bridge-switch.ts
 M be/ai/server/config.ts
 M be/ai/server/index.ts
 M be/ai/server/side-jobs.ts
?? be/ai/server/chief-router/candidates.test.ts
?? be/ai/server/chief-router/candidates.ts
?? be/ai/server/chief-router/decision.test.ts
?? be/ai/server/chief-router/decision.ts
?? be/ai/server/chief-router/passages.test.ts
?? be/ai/server/chief-router/passages.ts
?? be/ai/server/host/chief-routing.test.ts
?? be/ai/server/host/chief-routing.ts
?? docs/v1-v2-audit/COMMIT_AUDIT.md
?? docs/v1-v2-audit/DATABASE_ANALYSIS.md
?? docs/v1-v2-audit/MEMORY_BENCHMARK.md
?? docs/v1-v2-audit/ORCHESTRATION_ANALYSIS.md
?? docs/v1-v2-audit/PR_AUDIT.md
?? docs/v1-v2-audit/baselines/
```

Only `docs/v1-v2-audit/baselines/` is from this baseline work. Everything else listed was written by other audit agents
sharing the worktree. Gitignored changes from this work: `node_modules/` (dependency sync) and `tsc` build-info caches.
