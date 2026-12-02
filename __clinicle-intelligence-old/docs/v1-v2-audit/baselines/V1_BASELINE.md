# V1 frozen baseline

| | |
| --- | --- |
| Repo | `clinicle-intelligence-V1` (OpenMausBot-based, package `openmausbot@0.1.155`) |
| Baseline commit | `2997021` (`origin/main`, after PR #41) |
| Worktree | `<V1 checkout>/.claude/worktrees/v1-v2-compare` at `fdc986c` (tree identical to `2997021`); read-only, own `node_modules` |
| Recorded | 2026-11-18 21:18-21:26 UTC (2026-11-19 00:xx local, UTC+3) |
| Recorded by | Agent 4, independent QA; nothing committed, no source edited, V1 never modified |
| Host | macOS 27.2 (26B123), arm64, Apple M5 Pro, 24 GiB (`hw.memsize` 25769803776), shared with other sessions |
| Toolchain | node v24.22.3, pnpm 10.33.0, vitest 4.1.11 (via `npx vitest`), `tsc -b` + `oxlint --deny-warnings` |
| Dependency state | `node_modules/.modules.yaml` 2026-11-18 20:33 UTC+3, newer than `pnpm-lock.yaml` (last changed `0c2e9c0`, 2026-11-16): in sync, no install needed |
| Host load before first run (20:55 UTC, before the V2 runs) | `uptime` load 3.68 4.19 4.68; `vm_stat` free 21118 / active 180587 / inactive 178818 / wired 675362 pages (16 KiB) |
| Host load after last run (21:26 UTC) | `uptime` load 7.65 7.20 7.32; `vm_stat` free 21062 / active 219877 / inactive 215398 / wired 667817 pages |

Every command below was run from the V1 worktree root with `export PATH=/opt/homebrew/bin:$PATH`, `CI` unset
(no retries from `ci-retry-runner`), no `OMB_*` env vars (in particular no `OMB_TEST_MSSQL`, `OMB_TEST_OLLAMA`),
one process at a time, after all V2 runs had finished. "Peak RSS" is the `maximum resident set size` that
`/usr/bin/time -l` reports for the direct child process; vitest worker forks are not included, so treat it as a
floor. Trimmed logs: `logs/v1-*.log`.

## Runs

| Step | Scope | Command (from worktree root) | Wall s | Exit | Peak RSS | Files P/F/S | Tests P/F/S |
| --- | --- | --- | ---: | ---: | ---: | --- | --- |
| 8 | typecheck | `pnpm typecheck` | 11 | 0 | 3.42 GB | n/a | clean (`tsc -b fe/desktop && tsc -p be/ai/tsconfig.server.json`) |
| 9 | lint | `pnpm lint` | 1 | 0 | 0.21 GB | n/a | clean (`oxlint --deny-warnings .`) |
| 10 | agent platform unit | `npx vitest run --config fe/desktop/vite.config.ts --root . be/ai/server/agent-platform --exclude "**/*.integration.test.*"` | 8 | 0 | 0.45 GB | 11 / 0 / 0 | 135 / 0 / 0 |
| 11 | chief memory + orchestrator routes | `npx vitest run --config fe/desktop/vite.config.ts --root . be/ai/server/chief-memory be/ai/server/routes/orchestrator-chat.test.ts be/ai/server/routes/orchestrator-roster.test.ts be/ai/server/routes/orchestrator-memory.test.ts be/ai/server/routes/access-map.test.ts be/ai/server/routes/access-map-import.test.ts be/ai/server/routes/agent-platform.test.ts be/ai/server/routes/knowledge-routing.test.ts be/ai/server/routes/internal-chief-team.test.ts` | 169 | 0 | 0.48 GB | 12 / 0 / 0 | 119 / 0 / 0 |
| 12 | knowledge base incl. router | `npx vitest run --config fe/desktop/vite.config.ts --root . be/ai/server/knowledge-base --exclude "**/*.integration.test.*"` | 4 | 0 | 0.21 GB | 13 / 0 / 0 | 222 / 0 / 0 |
| 13 | runtime | `npx vitest run --config fe/desktop/vite.config.ts --root . be/ai/server/runtime` | 123 | 0 | 0.56 GB | 13 / 0 / 0 | 397 / 0 / 0 |
| 14 | memory | `npx vitest run --config fe/desktop/vite.config.ts --root . <20 memory files, listed in README step 4>` | 25 | 0 | 0.46 GB | 20 / 0 / 0 | 385 / 0 / 0 |
| 15 | agent platform e2e (one file, 590 s cap) | `/usr/bin/timeout -k 10 590 npx vitest run --config fe/desktop/vite.config.ts --root . be/ai/server/agent-platform.e2e.test.ts` | 5 | 0 | 0.47 GB | 1 / 0 / 0 | 1 / 0 / 0 |

Start times (UTC): 8 21:18:37, 9 21:18:53, 10 21:19:24, 11 21:19:49, 12 21:22:50, 13 21:23:05, 14 21:25:22, 15 21:25:58.

### What each vitest filter actually matched

Vitest positional filters are path substrings, so the directory scopes also pick up sibling files whose names start the same way:

- Step 10 (11 files): `agent-platform/` access-map-contract, access-map-preview, access-map, analytics/analytics,
  chief-memory-contract, import-knowledge-routing, platform, roster, sql-guard, teams, plus `agent-platform.e2e.test.ts`
  (the step 15 file; it passed here too). Excluded by the flag rather than reported as skipped:
  `agent-platform/mssql-driver.integration.test.ts` and `agent-platform/analytics/analytics.integration.test.ts`
  (both `describe.skipIf(!OMB_TEST_MSSQL)`; the flag removed them before they could self-skip, so the "skipped" count is 0, not 1).
- Step 11 (12 files): `chief-memory/` chief-memory, habits, learning, plus `chief-memory.e2e.test.ts` through the substring,
  plus the eight named route files (all exist). The e2e file accounts for most of the 169 s.
- Step 12 (13 files): answer, chat-store, chunking, collection-workflow, compare-fixes, cross-language, embeddings, evidence,
  layout, privacy, rerank, router, search-forms. V1 has no `*.integration.test.ts` under `knowledge-base/`, so the exclude
  flag removed nothing; `knowledge-base/eval/` holds no test files.
- Step 13 (13 files): `runtime/` capabilities, envelope, import-legacy, level, questions, runtime, scenarios, status-reply,
  store (9; V1 has no `runtime/handoffs.test.ts`), plus `runtime-coordinator.test.ts`, `runtime-coordination.e2e.test.ts`,
  `runtime-paths.e2e.test.ts`, `runtime-roots.e2e.test.ts`. The same four sibling files were inside V2 step 3.
- Step 14: all twenty named memory files exist in V1; same files and same 385-test count as V2 step 4.
- Step 15: `agent-platform.e2e.test.ts` drives a fake Claude CLI (`be/ai/server/testing/fake-claude-cli.ts`) through the
  harness MCP proxy; nothing external was needed and it finished in 5 s, well inside the cap.

## Failure details

None. Every file in steps 8-15 passed, with no failed and no skipped tests.

The three failures V1's own docs attribute to its main (`index-route-ratchet.test.ts`, `words.test.ts`,
`Select.guard.test.ts`) were not observed because none of those files is inside the scopes above; they were not run
and nothing here confirms or denies them.

## Not run, and why

| Scope | Reason |
| --- | --- |
| Full suite (`pnpm test` = all 2,000+ files + `broker:test` + `test:packaged-server`) | NOT RUN: too heavy for a shared 24 GiB host near swap exhaustion. |
| `agent-platform/mssql-driver.integration.test.ts`, `agent-platform/analytics/analytics.integration.test.ts` | NOT RUN: excluded by flag; need a SQL Server named by `OMB_TEST_MSSQL` (and the analytics one optionally `OMB_TEST_OLLAMA`). Neither was set. |
| Any other `*.integration.test.ts` | NOT RUN: need Ollama (`127.0.0.1:11434`) or an external service. |
| Docker-backed tests / `test:cua-container` | NOT RUN: Docker forbidden on this host. |
| e2e files beyond the scopes above (e.g. `decider-*.e2e`, `chief-*.e2e`, `direct-coordination.e2e`, `fe/desktop` e2e) | NOT RUN: only `agent-platform.e2e.test.ts` was in scope; `chief-memory.e2e` and the three `runtime-*.e2e` files ran incidentally through the substring filters in steps 11 and 13. |
| `pnpm test:cua`, `pnpm test:packaged-server`, `pnpm broker:test` | NOT RUN: build steps and app smoke tests outside the audit scopes. |
| The three documented main-branch failures (`index-route-ratchet`, `words`, `Select.guard`) | NOT RUN: outside the scopes; see above. |

## `git status --short` of the V1 worktree after the runs

```
(empty)
```

HEAD still `fdc986c`. No tracked file changed. Ignored paths touched by the runs: `fe/desktop/tsconfig.tsbuildinfo`
(the `tsc -b` cache) and the pre-existing `node_modules/` trees; nothing else.
