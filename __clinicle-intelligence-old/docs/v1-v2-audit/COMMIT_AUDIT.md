# V1 and V2 commit audit

Phase 1 of the V1 → V2 recovery audit (agent 1, git and PR historian). Read from `v1/main` = `2997021` (V1 baseline)
and `origin/main` = `7a6c8fa` (V2 baseline) in the V2 checkout, plus the `v1` remote's branches, the pull-request
heads `refs/pull/N/head`, and the local V1 repository's branches fetched read-only into `refs/remotes/v1local/*`
(`git fetch <V1 checkout> refs/heads/<b>:refs/remotes/v1local/<b>`; nothing in the
V1 repository was changed). Git dates are +03:00; GitHub timestamps in `PR_AUDIT.md` are UTC.

## 1. V1 `main`: shape

- 187 commits (`git rev-list --count v1/main`; the task brief said 184): 46 merges, 141 non-merge.
- 20 first-parent commits: the root, the README commit, one squash (PR #1) and 17 merge commits of pull requests.
  The other 29 merges are internal to feature branches (worker branches merged into `claude/access-map-contracts`
  and into `claude/access-map-integration`, `main` merged into feature branches, the `#2` merge into the `#1` branch).
- Authors on `main`: Ahmad-Zaid-Abudalhoum (merges and the squash), "User" + "claude" co-authored commits (every
  Claude Code PR), "codex" (PRs #1–#3), Clinicle Hub (README), Hani Akrim (root).
- No commit on `v1/main` matches `revert` (case-insensitive, subject or body). Nothing was reverted.

### 1.1 Every merge into `main`, in order

| # | Commit | Date | PR | What landed |
|---|---|---|---|---|
| 1 | `c9eab73` | 2026-11-14 | — | root: "chore: initial commit of Clinicle Intelligence V1" (the OpenMausBot base, `package.json` 0.1.155) |
| 2 | `97b146f` | 2026-11-14 | — | "docs: redesign README with animated hero, icons and infographics" (also the tip of `ammar_branch`, `dev`, `tst`) |
| 3 | `614c93b` | 2026-11-15 | #1 (+#2) | **squash**: the Knowledge Base (upload, retrieval, verified citations, embeddings, masking) and PR #2's Clinic Orchestrator, private chats and collections; tree identical to branch tip `3653a43` |
| 4 | `595172e` | 2026-11-16 | #3 | retrieval and verification recovery, PDF originals with highlight, OCR, readiness doc, `pdfjs-dist`, `tesseract.js` |
| 5 | `a4623a8` | 2026-11-17 | #7 | number masking by phone shape, batched-reply fixes, local `max_tokens`, KB UI guard fixes, pt-BR strings |
| 6 | `ca65523` | 2026-11-17 | #4 | agent platform audit and architecture docs |
| 7 | `27aea5f` | 2026-11-17 | #9 | CI preflight fixes (verification docs, shard weights, announcements path, route ratchet) |
| 8 | `2945a58` | 2026-11-17 | #11 | the agent platform (#5), Bot Builder (#6), Data Context Engine (#8), recipe guard (#10); `tedious`; `agent-platform.db` |
| 9 | `0710934` | 2026-11-17 | #23 | KB answers on any model, conflicts, reply language |
| 10 | `5578294` | 2026-11-17 | #24 | Access Map and each person's orchestrator (#12–#22, #25, review fixes, integration) |
| 11 | `2958534` | 2026-11-17 | #26 | Docling layout extraction, table-aware chunking, optional reranker, table evaluation |
| 12 | `d0d1a1e` | 2026-11-17 | #27 | planted Spanish and Arabic instructions kept out of answers |
| 13 | `a7bc1c3` | 2026-11-17 | #28 | bot-box env test: server-only names (this is also where the user's local V1 checkout's `main` stopped) |
| 14 | `52fa4fb` | 2026-11-17 | #29 | singular/plural and Arabic-article matching in KB search |
| 15 | `a55acfc` | 2026-11-17 | #36 | router rework for small local models, held-out cases, injection runner |
| 16 | `e729d16` | 2026-11-17 | #37 | fixture stand-in recognises routing prompts by their data |
| 17 | `08e0a45` | 2026-11-18 | #30 | Chief memory contracts (M1): wire types, `chiefMemory` policy, tables, chat-store columns |
| 18 | `54c3d1c` | 2026-11-18 | #38 | Chief memory M2–M5 and fixture pass, rebased, without card topics in live routing |
| 19 | `ae7f812` | 2026-11-18 | #40 | Arabic questions over English PDFs: query translation, running headers, balanced splitting |
| 20 | `2997021` | 2026-11-18 | #41 | fixes from testing V1 beside V2 (Arabic PDFs, CSV rows, verifier rescue, SQL guard messages, `data_ask` gating) |

### 1.2 Stacked merges that are in `main` only through a later carrier

| Merge commit | PR | Merged into | In `main`? | How its content reached `main` |
|---|---|---|---|---|
| `12fcce3` | #2 | `codex/knowledge-base-rag` | no (squashed) | the squash `614c93b` |
| `cceb62a` | #5 | `claude/agent-platform-audit` | no | #11 merged `claude/data-context-engine`, whose history holds #5's commits `0c2e9c0`, `c00fe65` |
| `6d39aee` | #6 | `claude/agent-platform-backend` | no | same, commits `f2fdbaa`…`7a97180` |
| `45f4d10` | #8 | `claude/agent-platform-bot-builder` | no | same, commits `bc641c1`…`d5d60de` |
| `9d6fb1d` | #10 | `claude/fix-preflight-on-main` | no | #11 merged `claude/verification-docs-electron-guard` (`035352d`) |
| `e2f23d0` | #12 | `claude/land-agent-platform` | no | #24's integration branch was cut from `claude/access-map-contracts` (`b3f277a`…`8da3a63`) |
| `48c21d1` `a66af12` `5669f64` `2d91c39` `74b903e` `b126f4d` | #13 #14 #19 #20 #21 #22 | `claude/access-map-contracts` | yes | #24 merged the contracts branch state and each worker branch |
| `6331fcc` `ae6b86a` `45095fa` `5ca7ef9` `7afba70` | #31 #32 #33 #34 #35 | the branch below each | no | #38 re-applied the same patches rebased on `e729d16` (see §4) |

### 1.3 Closed pull requests and whether their content reached `main`

| PR | Head | Ancestor of `v1/main`? | Route | Verdict |
|---|---|---|---|---|
| #15 Access Map apply | `c698f7c` | yes | merge `8ddd81d` + review fixes `f256899` on the integration branch of #24 | content in `main`, with review fixes |
| #16 orchestrator roster | `7ec76e5` | yes | merge `e7987eb` + `d3d5a80` | content in `main` |
| #17 Bot Builder scope + import | `4b45447` | yes | merge `ea8b953` | content in `main` |
| #18 my orchestrator UI | `fb80555` | yes | merge `64cb8a8` | content in `main` |
| #25 router review fixes | `1345664` | yes | merge `66b529f` | content in `main` (closed as a duplicate of what the integration branch already held) |

The owner's close notes on each say the same ("Landed in `main` through #24 … nothing here was lost"), and the file
presence check agrees: every file of #15–#18 and #25 exists in `v1/main` (`be/ai/server/agent-platform/access-map.ts`,
`roster.ts`, `import-knowledge-routing.ts`, `fe/desktop/src/components/orchestrator/`, `be/ai/evals/routing/score.ts`).

## 2. V1 branches with commits not in `main`

`git rev-list --count v1/main..<branch>` over every `v1/*` remote branch and every `v1local/*` branch:

| Branch | Ahead | Behind | Content | Distinct from `main`? |
|---|---|---|---|---|
| `v1/claude/sql-agent-governance-qa` (= `v1/pr-39`, PR #39 open) | 1 (`b36e94e`) | 56 | SQL Agent panel, owner-enabled SQL template, group managers, builder policy, Chief knowledge history, three QA fixes, two design docs (+2,040 / −174 over 56 files) | **yes**: the only V1 work not in `main` by content. Merge-base `e729d16`; `git merge-tree` against `2997021` reports no conflict hunks, but its `orchestrator-chat.ts` predates #38 and removes the Chief memory wiring (see `PR_AUDIT.md` #39) |
| `v1/codex/knowledge-base-rag` (PR #1 head) | 13 | 184 | the 13 commits squashed into `614c93b` | no: `git diff 614c93b 3653a43` is empty |
| `v1/codex/clinic-copilot-routing` (PR #2 head) | 11 | 184 | 6 commits of #2 plus 5 of #1's that precede them | no: squashed into `614c93b` |
| `v1/codex/rag-published-source-routing` | 0 | — | PR #3, merged | — |
| `v1/claude/chief-memory-contracts` | 5 | 29 | #31's four commits and the merge `6331fcc` (pre-rebase stack) | no: patches re-applied by #38 |
| `v1/claude/chief-memory-core` | 9 | 25 | #31 + #32 pre-rebase | no (#38) |
| `v1/claude/chief-memory-habits` | 13 | 21 | #31–#33 pre-rebase | no (#38) |
| `v1/claude/chief-memory-learning` | 15 | 17 | #31–#34 pre-rebase | no (#38) |
| `v1/claude/chief-memory-ui` | 18 | 15 | #31–#35 pre-rebase plus merge `7afba70` | no (#38; 12 of 17 patches byte-identical, 5 re-resolved) |
| `v1/claude/chief-memory-fixture` | 17 | 12 | #31–#35 pre-rebase | no (#38) |
| `v1/claude/chief-memory-no-card-terms` (PR #38 head `7411c27`) | 0 | — | merged | — |
| `v1/claude/kb-*`, `v1/claude/routing-small-models`, `v1/claude/clinic-stand-in-routing`, `v1/claude/bot-box-env-server-names`, `v1/claude/v1-v2-compare` | 0 | — | merged | — |
| `v1/ammar_branch`, `v1/dev`, `v1/tst` | 0 | 185 | all three sit at `97b146f` (the README commit) | no content of their own |
| `v1local/backup-chief-{contracts,core,habits,learning,ui,fixture}` and `backup2-chief-*` | 0 | 12–29 | tips `fe85b11`, `b42b142`, `2795e25`, `9bb9bb0`, `269b364`, `eb35be3`: the **post-rebase** commits that #38 merged | no: identical hashes to #38's commits; the local `claude/chief-memory-*` branches point at the same six commits |
| `v1local/claude/access-map-{apply-66c392,canvas,groups,page,integration}` | 0 | 56–143 | tips `c698f7c`, `70b63f8`, `44c088c`, `834c12d`, `de5dc07`: the worker branches with their polish commits | no: all merged by #24 |
| `v1local/claude/{orchestrator-chat-9a18f0,orchestrator-roster-df62ae,orchestrator-router-c9c543,my-orchestrator-ui,orchestrator-builder-import}` | 0 | 116–146 | `516ccce`, `7ec76e5`, `1345664`, `fb80555`, `4b45447` | no: all merged by #24 |
| `v1local/claude/{agent-platform-*,data-context-engine,land-agent-platform,fix-preflight-on-main,verification-docs-electron-guard,kb-audit-fixes,kb-docling-942eae,kb-qa-fixes}` and the `claude/<adjective>-<name>-<hash>` session branches | 0 | — | merged or pointing at old `main` commits (`27aea5f`, `a4623a8`, `a7bc1c3`) | no |

The local V1 checkout's own `main` is `a7bc1c3` (after #28), 36 commits behind `origin/main`, and it carries a remote
`v2` whose `main` is `403e3e5` (V2 before any PR). Neither matters for the audit; both are noted so nobody reads
them as a baseline.

## 3. Features introduced and later removed, renamed or relocated on V1 `main`

`git log v1/main --diff-filter=D --name-only` finds a single deletion in the whole history:

| Commit | Deleted | Why |
|---|---|---|
| `9b4fdf3` "Name a palette bot's whole type in a tooltip when the card cuts it short" (inside #24) | `devops/docs/agent-app/agent-platform/screenshots/access-map-assign-menu.jpg` | an obsolete screenshot after the palette redesign |

Relocations and removals that do not show as file deletions:

| What | Where it went | Commits / PRs |
|---|---|---|
| `chunk()` in `knowledge-base/store.ts` | split out into `knowledge-base/chunking.ts`, with `fixtures/chunk-parity-v1.json` proving plain-text parity | `36c80ca` (#26) |
| `visibleHistory` in `routes/orchestrator-chat.ts` | generalised into `chief-memory/visibility.ts` (one filter for every memory kind) | `de35c03` → `6414cc5` (#31/#38) |
| the routing classifier prompt in `routes/knowledge-routing.ts` | copied into `knowledge-base/router.ts`; the old route keeps its own copy for servers that never imported the old routing ("Moving that route onto `routeQuestion` would remove the duplicate") | `8f75489` (#19) |
| `DEPENDENT_SUBJECT` regex | duplicated from `knowledge-routing.ts` into `orchestrator-chat.ts` because the former was off-limits to the worker; PR #39 (open) moves it to `chief-memory/knowledge-history.ts` | #13, #39 |
| `teams.describe(id, {color, description})` added by worker 1 | folded into `teams.save` by worker 2 | `fa641c0` (#15), `4b10441` (#14) |
| card-derived specialist topics in the live route request | removed by the fix on top of the rebase (kept in the shortlist code path behind the eval's `--cards` flag) | `7411c27` (#38) |
| the Clinic Orchestrator (`routes/knowledge-routing.ts`, `routing-store.ts`, collections) | not removed; superseded by the per-person orchestrator, with a one-click import (`import-knowledge-routing.ts`) and `KnowledgeOrchestrator.tsx` kept as "legacy" | #24, #17 |
| `access-map.e2e.test.ts` steps that skipped until their routes existed | turned into required steps (`OMB_ACCESS_MAP_E2E=all`) | #20 → #24 |
| the Chief memory wiring in `orchestrator-chat.ts` (`OrchestratorChatMemory`, `recordTurn`, `routing`, `workingMemoryBytes`) | would be removed if PR #39 merged unchanged (it predates #38) | #39 (open, not in `main`) |

## 4. Squash merges, rebases and cherry-picks

| Case | Evidence | Result |
|---|---|---|
| PR #1 squash | `614c93b` has one parent; `git diff 614c93b 3653a43` is empty | the 13 branch commits (including PR #2's 6) exist only on `v1/codex/*`; `main` has their tree |
| PR #38 rebase of #30–#35 | `git log -p --no-merges 08e0a45..7411c27 \| git patch-id --stable` (22 patches) against `v1/main..v1/claude/chief-memory-ui` (17 patches) and `e729d16..ca3769e` (#30, 4 patches) | #30's 4 patches identical to #38's first 4 (`177bfd0`, `e8305a4`, `0af1562`, `fe85b11`); 12 of the 17 stack patches identical; 5 re-resolved over #36's `router.ts` / `run-routing.ts` / `routing.test.ts` changes: `de35c03`→`6414cc5` (core), `89058f2`→`f891e33` (rules and counts in the router), `5d7b459`→`2795e25` (eval habits), `4bfb92d`→`21c845d` (recall), `d734d34`→`eb35be3` (e2e); plus the new `7411c27` |
| `backup-chief-*` / `backup2-chief-*` vs `claude/chief-memory-*` (local V1 repo) | identical tips (`fe85b11`, `b42b142`, `2795e25`, `9bb9bb0`, `269b364`, `eb35be3`) | the "backups" are the rebased branches, i.e. exactly #38's commits; nothing distinct |
| `claude/orchestrator-router` vs what #24 merged | `8f75489`, `9ea6203` (#19) and `0f3f390`, `1345664` (#25) are all ancestors of `5578294` (merges `e55bd47`, `66b529f`) | true merges, not cherry-picks; `v1local/claude/orchestrator-router-c9c543` = `1345664` |
| #11 carrying #5, #6, #8, #10 | heads `c00fe65`, `7a97180`, `d5d60de`, `035352d` are ancestors of `2945a58` | true merges |
| #26 carrying #24 | its branch merged #24 before #24 merged; GitHub listed 100 commits and 189 files, its own are 8 commits (`36c80ca`…`67cc155`) | no duplication on `main`: `git rev-list 5578294..67cc155` = 9 |
| #41 merging `main` | `fdc986c` keeps both sides in `chunking.ts`, `retrieval.ts`, `store.ts` | a merge, not a cherry-pick |

## 5. Incomplete implementations recorded by V1 itself

From `devops/docs/agent-app/agent-platform/remaining-work.md` (17 items, still current at `2997021` except item 6's
last bullet, which #41 closed):

1. native engine tools (shell, files, browser, MCP, apps) are not governed by the capability configuration;
2. a bot with `toolScope` must allow `mcp:platform:*`;
3. conversation memory settings are partial (`recentMessageLimit` only bounds the replay; `summaryStrategy` recorded, compaction stays a workspace setting; `retentionDays` never deletes transcripts);
4. native `MEMORY.md` memory is separate from governed memory;
5. workflow steps run the specialists' capabilities, not their models; a delegated turn carries no person, so it reaches only `everyone` grants;
6. SQL Server beyond a local container not verified (Azure SQL: **done by #41**; Windows/Entra sign-in: no; CA certificate verification: no);
7. no real model drove the orchestrator's `start_workflow`;
8. Team Cloud and hosted sign-in not exercised with several people (later partly covered by the #20 fixture);
9. translations of "Bot Builder" unreviewed, the rest of the Bot Builder English-only;
10. `agent-platform.db` not in the online backup snapshot list; personal memory not stripped from team-private backups;
11. `audit_events` grows without pruning;
12. members can approve their own actions by API but only administrators see the approvals UI;
13. memory recall is lexical, no persistent vector index;
14. governed retrieval does not inherit the Knowledge orchestrator's administrator read of every library;
15. platform teams are separate from the Knowledge Base publish groups;
16. mapping sets are edited as JSON;
17. Stop run does not cancel a step already executing.

From `devops/docs/agent-app/data-context-engine/progress.md`: phases 13 (drift jobs and quarantine), 14 (scheduler,
metrics, result cache) and 15 (golden question set and latency: "partial, seven live questions") are planned; not
started: Windows and Entra sign-in, the customer-side connector, joins across views, catalog embeddings; limitations:
profiling reads first rows across every tenant unless the tenant column is marked never-to-sample, a follow-up keeps
the previous breakdown, UTC bucketing, one view per question, tables only in the admin console, snapshots on request
only, only `qwen2.5:7b-instruct` tried.

From PR bodies and commit messages ("Not done", "Not verified", "Known"):

| PR | Open item |
|---|---|
| #1 | persistent semantic indexing, larger-corpus qualification, DOCX/folder ingestion, legacy data import, collection stewards and review |
| #3 | named-section scope and compound questions on the 184-page USGS run (3 partial, 1 wrong of 20) |
| #7 | no live re-measurement; ISSN-style and 8-digit `4-4` numbers still masked |
| #8 | joins, charts, answers in chat, scheduled drift, column-level editor, Windows/Entra sign-in |
| #13 | route exported but not wired (done in #24); `DEPENDENT_SUBJECT` duplicated |
| #14 | password accounts are listed but grants never reach them (sessions without an email) |
| #19, #25 | live Ollama routing run not done (done in #36) |
| #24 | no real model; self-hosted sign-in not end to end; page-range spaces not in the fixture; "refund" vs "Refunds" (done in #29) |
| #26 | scanned or merged-header tables, PDFs over 2 pages, generation quality and production latency not measured; CPU rerank 3.5–3.9 s |
| #27 | the Arabic leave question answers in 7 of 12 runs (never wrongly) |
| #29 | -f/-ves, Greek -is/-es, Spanish -és, Arabic broken plurals |
| #36 | jewellery, medicines-before-fasting, video-visit cost, cancel-then-refund, Spanish sick-note and a two-referent follow-up still wrong; qwen3 at 20 bots sends two off-topic questions to nearby bots |
| #38 | the full repository suite was not run on this head |
| #39 | open; Qwen3 4B on the Chief does not call `platform_knowledge_search` or `agents_coordinate_bots`; a two-policy answer quoted the wrong notice period |
| #41 | auto-recall copies recalled passages into new conversations on a 7B model; the model still asks "Shall I run this query?"; SQL agent 6/10 |

## 6. What V2's publish commit already shares with V1's root

`git diff --name-status c9eab73 e90f957`: 220 paths. In `be/` and `fe/`: 77 files (33 added, 42 modified, 2 deleted;
+4,192 / −63). Outside them: 92 deletions of upstream planning material and 51 added brand assets and one doc.

| Category | Files | Note |
|---|---|---|
| Knowledge Base core, **added** | `be/ai/server/knowledge-base/{answer,store,embeddings,privacy,tables}.ts` and tests (`phi-exposure`, `retrieval-eval`, `semantic-eval.integration`, `structure`), `routes/bot-knowledge.ts` (+ `.test`, `.unit.test`), `be/ai/shared/knowledge-base.ts`, `fe/desktop/src/components/bot-settings/KnowledgeBaseSection.tsx` | the same feature V1 PR #1 introduced, so V2 started with an independent snapshot of the Knowledge Base rather than with V1's PR. Hashes differ; behaviour has since diverged on both sides (V1 #3, #7, #23, #26, #27, #29, #40, #41 vs V2 #2–#12, #16, #18, #29, #31, #32) |
| Data protection, **added** (V2-only) | `be/ai/server/data-protection/{audit,deidentify,deidentify-matrix,destination,guard,policy,trust}.ts` and tests, `devops/docs/agent-app/data-protection.md` | V2's `privacy.ts` masks through `deidentify.ts`; V1 keeps its own masker in `privacy.ts` |
| Server wiring, **modified** | `index.ts`, `contracts.ts`, `request-auth.ts`, `side-jobs.ts`, `static-files.ts`, `user-errors.ts`, `drivers/{openai-chat,openai-compat}.ts`, `decider/index.ts`, `extractor/index.ts`, `harness/registry.ts`, `host/{bot-access-gate,chief-notices}.ts` and tests | the KB routes and the data-protection guard hooked in |
| Desktop, **modified / added** | `App.tsx`, `ChatView.tsx`, `state/store.tsx`, `locales/en.json`, `main.tsx`, `rail.tsx`, `bot-panel/{LibraryTab,page-registry,pages}`, `bot-settings/sections.ts`, `BotSettingsDialog.tsx`, `AppNotices`, `BoatOffer`, `ChatPinnedBanner`, `PeerExchange`, `ReplyQuote`, `sidebar-preview.ts`; added `lib/{conversation-history,peer-text,promotions,zod-jitless}.ts`, `export-transcript` and `peer-message` changes | Clinicle branding and the Library's Knowledge Base entry |
| Brand assets, **added** | `devops/docs/agent-app/assets/brand/{bots,hero,icons,infographics,logo}/*.svg`, `icons.json` | referenced by V2's README |
| Upstream planning material, **deleted** (92) | `devops/docs/agent-app/superpowers/{plans,specs}/*`, `plans/*`, `design/*`, `requirements/*`, `specs/*`, `rules/{AI_RULES,QA_STRATEGY}.md`, `AGENTS.md`, `fe/docs-site/{AGENTS,CLAUDE}.md`, `.claude/skills/{verify-omb,windows-release}`, `.specify/memory/constitution.md` | V1 still carries all of them |
| Deleted in `be/`/`fe/` (2) | `fe/docs-site/AGENTS.md`, `fe/docs-site/CLAUDE.md` | |

## 7. V2 `origin/main`: shape, merges, reverts

- 200 commits: 42 merges, 158 non-merge. 34 first-parent commits: the root `8c4a259` "Initial commit", the publish
  commit `e90f957`, one direct fix `403e3e5` "fix(engines): start a new session when a pick moves to another host",
  and 31 pull-request merges (every merged PR, #1–#29, #31, #32; #30 is open). The 11 other merges are `main` merged
  into feature branches (`0528ee2`, `378a182`, `156c29f`, `fc8d5b3`, `b909017`, `0d5da39`) and the five sub-branch
  merges of the Arabic RTL work (`818a92e`, `aab9dce`, `2969f57`, `b31f6c3`) and of the PDF highlight work (`f756b59`).
- Reverts: none. The only commit matching `revert` is `d037453` "fix(i18n): the generator keeps hashes and forced
  progress across batches", whose body says "a long run is no longer reverted"; it reverts nothing.
- Deleted files in history: `devops/demo/knowledge/{clinic-opening-hours.md,infection-control.txt,staff-on-call.csv}`
  (`c46bd88`, inside #22, replaced by the Allure demo documents) and `fe/desktop/src/components/{AppLanguageSwitch,LanguageSwitch}.tsx`
  with two tests (`4b27148`, inside #17: "the Settings dropdown is the only language picker; the E/ع switch is removed").

### 7.1 Merges into V2 `main`, in order

| Commit | Date | PR | What landed |
|---|---|---|---|
| `8c4a259` | 2026-11-16 | — | root "Initial commit" |
| `e90f957` | 2026-11-16 | — | "Publish Clinicle Intelligence V2 source" (see §6) |
| `403e3e5` | 2026-11-16 | — | direct: engines start a new session when a pick moves host |
| `15957d6` | 2026-11-16 | #5 | CI preflight on the published layout |
| `a79a6f2` | 2026-11-16 | #1 | Ollama keep-warm, load at start-up |
| `d256aa7` | 2026-11-16 | #2 | KB readiness ("whether Ask can answer, and why not") |
| `340ed30` | 2026-11-16 | #3 | KB batch and folder upload |
| `dc7061e` | 2026-11-16 | #4 | KB "what Ask searched", scope kept per tab |
| `cc7f5ac` | 2026-11-16 | #6 | KB files re-checked before every model call; answers out of caches |
| `ab4f07c` | 2026-11-16 | #7 | KB whitespace-tolerant quotes; one retry of unreadable JSON |
| `52556f2` | 2026-11-16 | #8 | KB month check (`months.ts`) |
| `74268e8` | 2026-11-16 | #9 | KB conflicts shown instead of no answer |
| `f5cb2f5` | 2026-11-16 | #10 | KB one wider look |
| `0affb6d` | 2026-11-16 | #11 | KB rank every passage by meaning |
| `3526b65` | 2026-11-16 | #12 | KB privacy: human assistants kept, "files changed" message kept |
| `532affc` | 2026-11-16 | #13 | departments: main Chief in charge of a joined department |
| `8c9e94d` | 2026-11-16 | #14 | departments: people, managers, access level (`team-roles.ts`) |
| `8cace04` | 2026-11-16 | #15 | departments: access on the department's bots (`team-access.ts`) |
| `4cf7441` | 2026-11-16 | #16 | admins and department managers run every KB; Knowledge Bases overview; file edit in place |
| `f2ad9a4` | 2026-11-18 | #18 | readiness: department revocation ledger, KB quote/conflict/year fixes, planted es/ar instructions (ported from V1 #27), deploy env |
| `ee96a58` | 2026-11-18 | #19 | QA fixes: data tools (`data_sql` naming, `;` and comments, distinct counts), departments, KB, automations |
| `4626836` | 2026-11-18 | #20 | people invite warning |
| `3c69873` | 2026-11-18 | #17 | Arabic with RTL for the whole app (+28,539 / −1,441) |
| `c6a6694` | 2026-11-18 | #21 | a deleted MCP server leaves every allow-list |
| `28411fc` | 2026-11-18 | #24 | skills_list for bots without file tools |
| `5721c7f` | 2026-11-18 | #26 | `goal_decide` for goal leads |
| `64486a5` | 2026-11-18 | #25 | Google Drive Data Room as a knowledge source; `knowledge_search` tool |
| `b5ebae9` | 2026-11-18 | #27 | runtime: no endless hand-offs (3 asks per pair per request, one job per bot) |
| `6964426` | 2026-11-18 | #23 | DuckDB locked to each bot's folders |
| `15e71af` | 2026-11-18 | #28 | Data Room awareness prompt |
| `b34cb4d` | 2026-11-18 | #29 | PDF opens on its page with the quote highlighted (ported from V1 #3, no OCR); `unpdf`, `pdfjs-dist` |
| `f74609e` | 2026-11-18 | #22 | SQL Server / Azure SQL source (`data/sqlserver.ts`, `mssql`), demo workspace |
| `babd77a` | 2026-11-18 | #31 | Arabic questions over English PDFs (ported from V1 #40) |
| `7a6c8fa` | 2026-11-18 | #32 | Arabic PDFs, verifier rescue, SQL agent reliability (V2 side of V1 #41) |

### 7.2 V1 work that V2 PRs explicitly ported

| V2 PR | V1 source | What |
|---|---|---|
| #18 | #27 | planted Spanish and Arabic instructions |
| #29 | #3 | PDF citation viewer with the quote highlighted ("the matcher is V1's"), without OCR |
| #31 | #40 | cross-script query translation, running headers, balanced splitting, Arabic-Indic digits |
| #32 | #41 | the Knowledge Base half (Arabic presentation forms, verifier rescue, period-limited rules); the SQL half was re-expressed for DuckDB |

### 7.3 Since the V2 baseline, on this branch

`claude/charming-sutherland-9ca880` adds, after `7a6c8fa`: `8d6acb6` and `91a8de5` (audit documents) and `c0a7796`
"feat(chief-router): port V1's deterministic question router and its routing evaluation" (`be/ai/server/chief-router/{contract,router,tokens}.ts`
and `be/ai/evals/routing/`, 13 source files). `FEATURE_MATRIX.csv` reports V2 status at `7a6c8fa` and names this
commit in `evidence_notes` where it applies.
