# Frozen baselines: how to reproduce

Recorded by Agent 4 (independent QA) on 2026-11-18 before any integration work. The two
baseline files are `V1_BASELINE.md` and `V2_BASELINE.md`; trimmed logs are in `logs/`.
Nothing here interprets or fixes a failure; it records what the gates did on the frozen trees.

## Trees

| Repo | Baseline commit | Worktree used | Notes |
| --- | --- | --- | --- |
| V2 (`clinicle-intelligence-V2`) | `7a6c8fa` (`origin/main`) | `<V2 checkout>/.claude/worktrees/charming-sutherland-9ca880` at `8d6acb6` when the runs started | `8d6acb6` adds only `docs/v1-v2-audit/CHECKPOINT.md`; source identical to `7a6c8fa`. Another agent committed `91a8de5`, `c0a7796`, `d9c97d1` into this worktree during the runs (additions only; see the "Tree integrity" section of `V2_BASELINE.md`). A strict re-run should use a worktree at `7a6c8fa` that nobody else writes to. |
| V1 (`clinicle-intelligence-V1`) | `2997021` (`origin/main`, after PR #41) | `<V1 checkout>/.claude/worktrees/v1-v2-compare` at `fdc986c` | Tree identical to `2997021`. Read-only; it has its own `node_modules`. |

## Environment

- Node 24 is required. The login shell defaults to Node 22, so every command starts with
  `export PATH=/opt/homebrew/bin:$PATH` (confirm with `node -v` -> `v24.22.3`, `pnpm -v` -> `10.33.0`).
- `CI` and `GITHUB_ACTIONS` are unset, so the repo's `ci-retry-runner` grants no retries: every
  failure is a single, unretried observation.
- `node_modules` must match `pnpm-lock.yaml`. In the V2 worktree it did not (installed 2026-11-16,
  lockfile changed 2026-11-18 by the `pdfjs-dist` pin in `972cc59`), so the first typecheck failed with
  `TS2307: Cannot find module 'pdfjs-dist'`. That result is kept as run 1a; the tree was then synced with
  `pnpm install --frozen-lockfile --offline` (gitignored path only) and the gate re-run as 1b.
  Check with: `stat -f '%Sm %N' node_modules/.modules.yaml pnpm-lock.yaml` (the first must be newer).
- No env vars were set for any run: no `OMB_TEST_MSSQL`, no `OMB_VITEST_E2E`, no `OMB_*_LIVE_EVAL`,
  no `OMB_TEST_DUCKDB_EXTENSIONS`. Tests gated on those report as skipped.

- A run's figures are only comparable on a tree no one else is writing to. This session's V2 worktree was shared;
  the baseline documents record exactly which commits landed when.

## The serial rule

The host is a 24 GiB Mac shared with other sessions and near swap exhaustion. Every run below was
executed **one at a time**: never two vitest runs, never a typecheck beside a vitest, nothing that
loads an Ollama model (`*.integration.test.ts`, anything on `127.0.0.1:11434`), no Docker, and never
the full suite (2,000+ files). Each run was wrapped in `/usr/bin/time -l` so wall seconds and peak RSS
are known; the wrapper is reproduced at the end of this file.

## Commands, in the order run

Every vitest run is `npx vitest run --config fe/desktop/vite.config.ts --root . <scope>` from the
worktree root. The config runs one file at a time (`fileParallelism` is off when `OMB_VITEST_WORKERS`
is unset), with a 20 s test timeout and 30 s hook timeout.

### V2 (run from the V2 worktree)

1. `pnpm typecheck`  (1a on the stale install, 1b after the frozen-lockfile sync)
2. `pnpm lint`
3. Orchestration: `npx vitest run --config fe/desktop/vite.config.ts --root . be/ai/server/runtime be/ai/server/coordinator.test.ts be/ai/server/group-goal-run.test.ts be/ai/server/peer-roster.test.ts be/ai/server/chief-of-staff.test.ts be/ai/server/same-request.test.ts be/ai/server/incidents.test.ts be/ai/server/decider`
   (all nine paths exist; no `runtime-coordinator*.test.ts`, `chief-*.test.ts` or `delegation*.test.ts` files exist beyond `chief-of-staff.test.ts`)
4. Memory: `npx vitest run --config fe/desktop/vite.config.ts --root . be/ai/server/memory-store.test.ts be/ai/server/memory-entries.test.ts be/ai/server/memory-journal.test.ts be/ai/server/memory-upkeep.test.ts be/ai/server/memory-upkeep-writes.test.ts be/ai/server/memory-upkeep-lifecycle.test.ts be/ai/server/memory-forget.test.ts be/ai/server/memory-move.test.ts be/ai/server/memory-dream.test.ts be/ai/server/memory-fact-checks.test.ts be/ai/server/memory-capture-calls.test.ts be/ai/server/memory-routes.test.ts be/ai/server/memory-topic-corrections.test.ts be/ai/server/memory-entry-continuations.test.ts be/ai/server/recall.test.ts be/ai/server/recall-disclosure.test.ts be/ai/server/lending-memory.test.ts be/ai/server/cloud-send-memory.test.ts be/ai/server/box-memory.test.ts be/ai/server/engine-memory.test.ts`
   (all twenty files exist in both repos)
5. Data: `npx vitest run --config fe/desktop/vite.config.ts --root . be/ai/server/data`
6. Knowledge Base: `npx vitest run --config fe/desktop/vite.config.ts --root . be/ai/server/knowledge-base --exclude "**/*.integration.test.*"`
7. Orchestration e2e (one file, 10-minute cap): `npx vitest run --config fe/desktop/vite.config.ts --root . be/ai/server/direct-coordination.e2e.test.ts`

### V1 (run from the V1 worktree)

8. `pnpm typecheck`
9. `pnpm lint`
10. Agent platform unit: `npx vitest run --config fe/desktop/vite.config.ts --root . be/ai/server/agent-platform --exclude "**/*.integration.test.*"`
11. Chief memory + orchestrator routes: `npx vitest run --config fe/desktop/vite.config.ts --root . be/ai/server/chief-memory be/ai/server/routes/orchestrator-chat.test.ts be/ai/server/routes/orchestrator-roster.test.ts be/ai/server/routes/orchestrator-memory.test.ts be/ai/server/routes/access-map.test.ts be/ai/server/routes/access-map-import.test.ts be/ai/server/routes/agent-platform.test.ts be/ai/server/routes/knowledge-routing.test.ts be/ai/server/routes/internal-chief-team.test.ts`
    (all nine paths exist)
12. Knowledge Base incl. router: `npx vitest run --config fe/desktop/vite.config.ts --root . be/ai/server/knowledge-base --exclude "**/*.integration.test.*"`
13. Runtime: `npx vitest run --config fe/desktop/vite.config.ts --root . be/ai/server/runtime`
14. Memory: same twenty-file list as V2 step 4
15. Agent platform e2e (one file, 10-minute cap): `npx vitest run --config fe/desktop/vite.config.ts --root . be/ai/server/agent-platform.e2e.test.ts`

## Wrapper used for timing

```zsh
#!/bin/zsh
# usage: run.sh <name> <cwd> <cmd...>
export PATH=/opt/homebrew/bin:$PATH
unset CI GITHUB_ACTIONS
cd "$2" || exit 97; name=$1; shift 2
start=$(date +%s)
/usr/bin/time -l "$@" > "$name.out" 2> "$name.err"; rc=$?
end=$(date +%s)
echo "WALL_S $((end-start)) EXIT $rc PEAK_RSS_BYTES $(awk '/maximum resident set size/{print $1}' "$name.err")"
```

Logs in `logs/` keep the per-file result lines, the failing-test headers with their first error line,
and the vitest summary block; stack traces and passing-test detail were cut to stay under 150 lines.
