# Phase 0 baseline

`main` at `6b131d51`, run on 2026-11-30. macOS 27.2 on arm64, Node 24.22.3, Python 3.13.18, on an isolated copy with an
empty home folder, offline dependencies and Docker off `PATH`.

**Phase 0 is not passed**, so `main` is not tagged: Linux has not run. The difference below, which failed two Python
tests on `6b131d51`, is fixed since (pull request 98).

## Results on macOS

| Gate | Result |
|---|---|
| typecheck, lint, i18n, contrast, web build | pass |
| broker and control plane: check and test | pass |
| evals, golden evals, packaged server | pass |
| evals typecheck and tests | pass **with the fix in this change**; the typecheck fails on `6b131d51` (`routing.test.ts`, TS2345) |
| vitest | 41,440 passed, 2 failed, 316 skipped, 3 todo (3,064 files passed or failed, 72 skipped; 56 minutes, 3 workers) |
| ruff, ruff format, pyright | pass |
| pytest | **3,477 passed, 3 failed**, 516 skipped (92 minutes, on a machine short of memory) |
| open-source build without `be/ai/enterprise` | typecheck and its 19 tests pass |
| relay: install and check | pass |
| relay: tests | **96 of 97** pass when the fuzz file runs apart; 86 or 87 in one run |

The two vitest failures passed three times out of three when rerun without `CI=true`:

- `claude.test.ts`, "shows an MCP server's question as an approval card…": a race in the test, which parses a file as
  soon as it exists.
- `hostile-pages.e2e`, "finds Chrome on this CI runner": expects a CI runner; the run had set `CI=true`.

## Found at `6b131d51`, fixed since: Python allowed what Node refuses

An administrator can untick one person from a knowledge space, mapping set or API tool. Node then answers "Removed for
this person." (`denied` in `be/ai/server/agent-platform/authorization.ts`). The Python port
(`be/app/src/clinicle_app/agentplatform/authorization.py`) has no `denied`, and no `granted` for clinic roles, so its
answers differ.

- `test_a_clinics_readers_see_the_same_in_both_runtimes`: for a staff member, Python reports two tools as allowed and
  offers `request_action`; Node refuses both tools.
- `test_the_real_servers_grants_are_compared_and_change_no_answer`: 10 of 69 compared decisions differ. Most likely the
  same cause; not confirmed.

Both failed again when rerun alone. Pull request 98 gave Python both rules; both tests pass with it. The Python app is
off by default.

The third failure, `test_the_real_servers_webhooks_app_events_and_waits_are_compared_black_box`, was "Can't assign
requested address" and passed alone.

## Relay on macOS

The fuzz file opens enough connections to use up macOS's ephemeral ports, so tests after it fail with
`EADDRNOTAVAIL`. Run apart, the other 81 tests pass and the fuzz file passes 15 of 16 with 1-second rounds. "200 slow
sockets" fails with "could not connect" each time; cause not established.

`pytest` needs `DYLD_FALLBACK_LIBRARY_PATH=/opt/homebrew/lib` on macOS (WeasyPrint's libraries) and
`.venv/bin/python -m pytest`.

## Not run

- Linux, Windows and browser end-to-end tests.
- GitHub Actions: jobs do not start ("recent account payments have failed or your spending limit needs to be
  increased").
- Tests against a real SQL Server.
- A dependency audit: it sends the package list to an outside service and needs permission.
- The Docker volume backup and restore commands.

## Secrets

A pattern scan of 1,467 commits found no live credential: examples, test values and the published demo accounts of
`cli-people.ts`, which are seeded only into a new empty folder. A pattern scan does not prove there is none. One
leftover file could be removed: `devops/scripts/tmpexp/r.mjs.bak`.

## Stores, backup and restore

See [STORES.md](STORES.md), including the finding that the in-app backup carries some secrets.

## Open before phase 0 can close

- Run the gates on Linux, and restore one copy of a Docker volume.
- `SPEC-P6` (89 mentions) and `SPEC-LEFTOVERS` (22) are cited and are not in the repository.
- The server image copies `dist-server` owned by the runtime user (`devops/deploy/Dockerfile`), which reads as
  contradicting `data-protection.md`. Not checked in a built image.
- The installer and updater still pull from the upstream project.
- `clinicle-ci` has no licence file. No code has been copied from it.
