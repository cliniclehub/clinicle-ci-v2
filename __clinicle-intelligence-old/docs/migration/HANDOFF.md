# Migration handoff

How to work on this migration from a new session, device or account: the rules, what reviews taught and how to run
things. Written 2026-11-25; brought up to the final state on 2026-11-27 (`main` `48f9e3d7`, then 4d2 with these
records). **For the state and what is open, read [CONTINUE.md](CONTINUE.md) first;** it is newer than anything here.
The queue and branch notes this file held
are in git history (`git log -- docs/migration/HANDOFF.md`).

## 0. Prompt to give the new agent

Copy the block below as the new session's first message, after cloning the private repo and checking out `main`.

```text
You are continuing an in-progress migration of this repository's Node/TypeScript backend (be/ai/server) to a Python
FastAPI app (be/app), following devops/docs/system_docs/python-backend-migration-analysis.md.

Before anything else, read in order:
1. docs/migration/CONTINUE.md  (the state, the open lists and the commands; it is authoritative)
2. docs/migration/HANDOFF.md  (the rules), STATUS.md, BLOCKERS.md, DECISIONS.md
3. the plan doc's status section of the slice you build on

Work on the private repo only: remote pr49 = github.com/Ahmad-Zaid-Abudalhoum/clinicle-intelligence-pr49. Never push
to any other remote. You may push branches and open PRs against main, one at a time. The lead merges finished PRs, only after an independent review and the full gates (DECISIONS 39); never deploy.
Never touch production systems, real patient data or production secrets. Synthetic data and local demo services only.

Act as the lead. Slices 4 to 7 are merged, 4d2 included (off unless OMB_PYTHON_VECTORS=1; CONTINUE.md lists what is
open before it is turned on); 5g and 5i are deferred. Slices 8 to 10 are not built; the owner dropped their wait for
a stable release on 2026-11-27 (DECISIONS 113; CONTINUE.md, row "8 to 10"): they may be built overlapped, are
switched over and merged in the order 8, 9, 10, stay off by default, and are for Docker and Linux first until the
owner decides desktop, npm and Windows. Work only on what the owner picks from CONTINUE.md's lists.
For each change get an independent review (a separate agent that reads the code, not your conclusions), fix what it
finds, run the full gates (CONTINUE.md, Environment), update the docs, and open its PR against main.
```

## 1. The task, the authority and the rules

**Goal.** Move the Node backend to the Python app slice by slice, as the plan doc lays out. Each slice is off by
default (`OMB_PYTHON_APP`, `OMB_PYTHON_ROUTES`, `OMB_PYTHON_SHADOW`, `OMB_PYTHON_VECTORS`) and rolled back by a flag. A slice is first
**shadowed** (Node shows its input and answer to a Python port, which compares; Node's answer is always used), then
**served** (a route group forwarded to Python), then **owned** (Python writes the data). Behaviour must be
byte-for-byte Node's; differences are found, fixed or written down, never hidden.

**Roles.** The lead plans, briefs agents, integrates and writes the records. Agents build (in their own git
worktrees), and separate agents review independently. Every slice gets an independent review before its PR.

**What the user granted (DECISIONS 20, 31):**
- Local demo services with synthetic data only: Milvus, Ollama, SQL Server containers on this machine.
- Pushing branches and opening PRs on the private repo. **Since 2026-11-26 the lead merges finished PRs** (DECISIONS 39): after an independent review and the full gates, one at a time, merge commits only, main merged into the PR branch first, no force pushes.
- The specs' recommended defaults (DECISIONS 31): Milvus by address only, never its token, in Python; the audit
  chain stays in Node; SQL passwords, signing secrets, webhook keys and the broker token stay in Node; the 8800
  listener stays in Node; `routines.json` moves in Slice 10, not 7; waiting LangGraph runs drained with notice then
  failed (Q10); Python may read `agent-platform.db` read-only before owning it; collation by Node's ICU version
  (the system ICU through ctypes: DECISIONS 41, which replaced entry 31's PyICU point); no data-format bumps.
- **The user is the data-protection (PHI) reviewer** (Q13). Flag every PR that shows patient text or clinic rows.
- **Live SQL is demo only** (answered 2026-11-25): no real clinic uses it today.

**Never** (from the original brief): production databases, secrets or infrastructure; deploying; real emails,
messages or payments; irreversible external calls; destructive migrations; merging into main except as DECISIONS 39 allows; deleting the
TypeScript backend; deleting unrelated files, branches or user changes; changing product requirements or security
guarantees; weakening a test to make a port pass; inventing business rules.

**Conventions:**
- Branches: `migration/slice-<id>-<name>` for slices, `fix/<name>` for fixes to Node's own code.
- **Every PR targets `main`, one at a time** (DECISIONS 32). Do not stack PRs: PRs merge in number order (the lead merges them, DECISIONS 39) and a
  stacked PR merges into its base branch, not main (that happened once; PR #17 repaired it).
- Commit messages end with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>` (or the model in use).
- PR descriptions end with `🤖 Generated with [Claude Code](https://claude.com/claude-code)`.
- Push with `git push -u pr49 <branch>`; open with `gh pr create --repo Ahmad-Zaid-Abudalhoum/clinicle-intelligence-pr49 --base main --head <branch> --title ... --body-file ...`.
- A security fix to Node's own code goes in its own PR into main (DECISIONS 22).

## 2. Where the records are

| File | What |
|---|---|
| `docs/migration/CONTINUE.md` | The final state, the owner's questions, what to settle before enabling, open security items, gates |
| `docs/migration/STATUS.md` | The slice table, current work, superseded work on disk |
| `docs/migration/BLOCKERS.md` | Infrastructure, open questions (Q1-Q14), the numbered table of existing-code bugs for the user to pick, known gaps per slice |
| `docs/migration/DECISIONS.md` | The numbered decisions |
| `docs/migration/COMPATIBILITY.md` | Which test holds which contract, per slice |
| `docs/migration/INVENTORY.md`, `ARCHITECTURE.md`, `PLAN.md` | Module inventory, the coexistence architecture, the slice plan |
| `docs/migration/specs/` | One spec per step: 3c-1, 3c-2, 3c-2b, 3d, 4 (and 4b2, 4c, 4d), 5, 6, 7 |
| Plan doc `devops/docs/system_docs/python-backend-migration-analysis.md` | The plan, and a "status" section per finished slice (what was built, evidence, known gaps, rollback) |
| `be/app/README.md` | Settings and test commands |

## 3. to 5. State, queue and next steps

Superseded. Merged slices and their evidence are in [STATUS.md](STATUS.md) and the plan's status sections; what is not
built and what is open are in [CONTINUE.md](CONTINUE.md).

## 6. What the reviews taught (do not repeat these mistakes)
- Narrow gate lists miss regressions: 4b2a's unclassified env var broke `bot-box/env.test.ts` in main. **Run the full
  vitest suite before every PR.**
- A shadow's coverage is far lower than the contract tests show, one request at a time as well as under load
  (soak harness at `4656fb59`, a shared, loaded machine): 71-79% of deidentify/redact comparisons are dropped in
  bursts at Node's 8-in-flight cap, and 28-39% of `schedule` comparisons are refused busy at the two cron slots;
  `rank` and `answer` keep 94-100%. The figures are in the plan's 3a, 3c-2, 3d-2 and 4b1 status sections.
- Python's Unicode tables are older than Node's (15.1 vs 18). Anything that lowercases, normalises or classifies text
  must use Node-generated tables (as `jsunicode.py` and `jscase.py` are).
- Python's `sum()` is compensated on 3.13: use plain loops for JS arithmetic. httpx keeps cookies by default. anyio's
  shield does not stop asyncio cancellation: use a separate task with `asyncio.shield`.
- Agents must keep scratch files in their own subfolder: two agents overwrote each other's scripts in a shared folder.
- Reviews that only check what the builder tested find little: give reviewers the code and the goal, and ask them to
  plant their own bugs and write their own differential cases.

## 7. and 8. Open questions and records

The questions are in [CONTINUE.md](CONTINUE.md#a-questions-only-the-owner-can-answer). BLOCKERS rows 29 and 30, owed
when this was written, are in its numbered table.

## 9. How to run things

**Environment (macOS here):**
- Node 24: `export PATH=/opt/homebrew/opt/node@24/bin:$PATH` (the shell default may be older).
- `pnpm install --frozen-lockfile` at the root (a fresh worktree has no node_modules; the agent platform needs
  `@langchain/langgraph`); `cd be/app && uv sync --locked --all-extras` (Python 3.13).
- Optional local demo services, synthetic data only: Milvus at 127.0.0.1:19530, Ollama at 127.0.0.1:11434, the SQL
  Server demo container. Never write to an existing collection; use unique, dropped ones.

**Gates before every PR** (paste the result lines in the PR):
- `cd be/app && uv run ruff check . && uv run ruff format --check . && uv run pyright`
- pytest, with the command in CONTINUE.md's Environment section (about 1 h on one worker; on macOS never `uv run pytest`, which drops the library path)
- `pnpm exec tsc -p be/ai/tsconfig.server.json`
- `pnpm exec oxlint --deny-warnings .`
- **Full vitest:** `OMB_VITEST_WORKERS=8 pnpm exec vitest run --config fe/desktop/vite.config.ts --root . --exclude "**/*.e2e.test.*"`, plus the e2e files the change touches
- CI's "Source guards" list (the vitest command in `.github/workflows/ci.yml`'s "Source guards" step)
- `pnpm -s test:packaged-server`
- `wc -l be/ai/server/index.ts` must not change (edit lines in place)

CI on GitHub does not run (the account's billing); results are from local runs, macOS but for one partial [Linux run](BLOCKERS.md#first-linux-run-2026-11-28).

**Gotchas:**
- The server's start-up local-model probe (`drivers/local-inject.ts` `mergeLocalInject`) contacts the shared Ollama at
  :11434 unless `VITEST=true`. The contract launcher sets it for every server it starts (BLOCKERS, Infrastructure);
  a harness that starts the server some other way must set it too.
- The Write and Edit tools turn `\u` escapes into literal characters: write such text with Python scripts. Use quoted
  heredocs (`<<'EOF'`) so backticks and `$` survive.
- Agent worktrees may be cut from another remote's main: every brief must start with `git reset --hard <pr49 commit>`.
- In the previous session a hook refused writes into other worktrees; work done elsewhere came back as commits and was
  cherry-picked (DECISIONS 25).
- `OMB_TEST_LIMIT_CLOCK` patches a line of `routines.ts` by its text: never change that line.
- Every `OMB_` name the server reads must be classified in `be/ai/server/bot-box/env.test.ts`.

## 10. What was lost with the previous session's machine
The reviewers' and builders' scratch scripts (fuzzers, repro scripts, measurement harnesses) lived in a temporary
folder on the previous Mac and are not in the repo. Their findings are summarised above and in the specs; anything
needed again can be rebuilt from those descriptions. The benchmark and the soak harness are kept (`wip/perf-budgets`,
`wip/soak-all-on`).
