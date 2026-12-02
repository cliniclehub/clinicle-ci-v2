# V1 pull request audit

Phase 1 of the V1 → V2 recovery audit (agent 1, git and PR historian). Every one of V1's 41 pull requests
(`cliniclehub/Clinicle-Intelligence-V1`, #1–#41) was read from the GitHub API (`gh pr view` with body, commits,
files, reviews and comments), and its commits were checked against `v1/main` = `2997021` (the frozen V1 baseline)
with `git merge-base --is-ancestor`, `git patch-id` and `git diff`. The V2 presence check is against V2 `origin/main`
= `7a6c8fa` (the frozen V2 baseline); where this branch has since started a port, that is said separately.

Feature IDs refer to `FEATURE_MATRIX.csv`. Dispositions: ALREADY PRESENT (V2 has the capability), PORT (bring V1's
code over), ADAPT (bring the capability, on V2's design), IMPROVE (V2 has it, V1's version is better in a stated way),
REJECT (do not bring), INVESTIGATE (needs a measurement or a product decision first). Dates are the GitHub timestamps
(UTC); the git dates in `COMMIT_AUDIT.md` are +03:00, so a few "2026-11-17" merges there read "2026-11-18".

## Coverage

41 PRs examined (36 merged, 1 open: #39, 4 closed unmerged by the "merged" flag: #15, #16, #17, #18, plus #25 closed
as a duplicate). 187 commits on `v1/main` examined (46 merges, 141 non-merge; the task brief said 184, `git rev-list
--count v1/main` says 187), plus the 17 pre-rebase commits of the Chief memory stack, the 24 commits of the two `codex/`
branches that PR #1 squashed, and the one commit of the open PR #39. Records inaccessible: none. GitHub's `files` field
caps at 100 entries, so the full file lists of #11, #24 and #26 came from `gh pr diff --name-only` (121, 164 and 189
files). No PR carries a formal review; the only comments are the four close notes on #15–#18 and two on #25.

Two structural facts the summary table depends on:

- **PR #1 was squash-merged** (`614c93b` has one parent, `97b146f`). Its 13 commits, which include PR #2's six (PR #2
  was merged into PR #1's branch), are not in `main` by hash, but `git diff 614c93b 3653a43` is empty: the squash is
  the whole branch.
- **Every closed PR reached `main` through #24.** The heads of #15 (`c698f7c`), #16 (`7ec76e5`), #17 (`4b45447`),
  #18 (`fb80555`) and #25 (`1345664`) are ancestors of `v1/main`, because the integration branch of #24 merged each
  worker branch (merge commits `8ddd81d`, `e7987eb`, `ea8b953`, `64cb8a8`, `66b529f`). Nothing in a closed PR was lost.
- **The Chief memory stack #31–#35 is in `main` by content, not by hash.** #38 rebased the six branches onto `main`
  after #36; 12 of the 17 pre-rebase patches are byte-identical (`git patch-id --stable`), 5 were re-resolved over
  #36's router changes (`de35c03`, `89058f2`, `5d7b459`, `4bfb92d`, `d734d34`), and #38 added one fix on top
  (`7411c27`). #30's four commits were merged directly (`08e0a45`) and are identical to #38's first four.

## Summary table

| PR | Title | State | Merged into | Disposition | Feature IDs |
|---|---|---|---|---|---|
| #1 | Add an evidence-grounded Knowledge Base to agents | merged (squash `614c93b`) | main | ALREADY PRESENT (core); REJECT (legacy orchestrator, collections); ADAPT (private chats) | KB-01, KB-04, KB-26, KB-28, ORCH-01, KB-21, KB-25 |
| #2 | Add private Orchestrator chat and scoped Knowledge Base collections | merged into #1's branch (`12fcce3`), then squashed | main via #1 | REJECT (superseded by #24 in V1); ADAPT (private chats) | ORCH-01, KB-21, KB-25, KB-26 |
| #3 | Improve Knowledge Base retrieval, evidence verification, and PDF imports | merged `595172e` | main | ALREADY PRESENT (highlight, recovery); INVESTIGATE (OCR) | KB-02, KB-03, KB-04, KB-05, KB-10, KB-27, DOC-04 |
| #4 | docs: audit the repository and design the governed agent platform | merged `ca65523` | main | ADAPT (docs) | DOC-01 |
| #5 | Add governed bot capabilities, memory gateway and durable workflows | merged into #4's branch (`cceb62a`) | main via #11 | PORT (in progress by peer); INVESTIGATE (workflows) | PLAT-01, PLAT-02, PLAT-03, PLAT-07, PLAT-08, PLAT-13, PLAT-15, DB-01, DB-02, DB-03, DB-04, DB-05, MEM-01, MEM-16, ORCH-11, ORCH-12, KB-23, SEC-01 |
| #6 | Add the Bot Builder and the agent platform guides | merged into #5's branch (`6d39aee`) | main via #11 | PORT (in progress by peer); ADAPT (docs) | PLAT-09, DOC-01 |
| #7 | Fix Knowledge Base number masking, batched replies and UI guard regressions | merged `a4623a8` | main | INVESTIGATE (masking, batching); PORT (token budget); REJECT (UI guards) | KB-06, KB-07, KB-08, UI-01 |
| #8 | Answer data questions through a published semantic catalog | merged into #6's branch (`45f4d10`) | main via #11 | PORT (in progress by peer); ADAPT (docs) | DB-04, DB-05, DB-06, DB-07, DB-08, DB-09, DB-10, DB-11, DB-12, DOC-02 |
| #9 | Make CI's preflight job pass on main | merged `27aea5f` | main | ALREADY PRESENT | CI-01, DOC-06 |
| #10 | Make the recipe guard catch Electron-shell paths and missing pnpm scripts | merged into #9's branch (`9d6fb1d`) | main via #11 | PORT | CI-02, DOC-06 |
| #11 | Bring the agent platform, Bot Builder, Data Context Engine and recipe guard into main | merged `2945a58` | main | (carrier of #5, #6, #8, #10) | see those |
| #12 | Access Map and per-person orchestrator: contracts and plan | merged into #11's branch (`e2f23d0`, not in main) | main via #24 | PORT (in progress by peer); ADAPT (orchestrator contract) | PLAT-04, PLAT-10, ORCH-10, ORCH-11, DOC-03 |
| #13 | Per-person orchestrator chat route on the verified Knowledge Base pipeline | merged into contracts (`48c21d1`) | main via #24 | ADAPT | ORCH-09, SEC-02, KB-25 |
| #14 | Access Map groups: team colour and description, member edits, people directory, leaver cleanup | merged into contracts (`a66af12`) | main via #24 | PORT (in progress by peer); ALREADY PRESENT (people directory) | PLAT-04, PLAT-12, PLAT-07 |
| #15 | Access Map: access-only publishing and the atomic apply, on the server | closed; head in main | main via #24 | PORT (in progress by peer) | PLAT-10, PLAT-01 |
| #16 | Per-person orchestrator roster, accessible delegation scope and the preview routes | closed; head in main | main via #24 | ADAPT | ORCH-10, ORCH-11, KB-22 |
| #17 | Bot Builder orchestrator scope and Clinic Orchestrator import | closed; head in main | main via #24 | REJECT (import); PORT (scope control, in progress by peer) | ORCH-14, PLAT-09 |
| #18 | The person's own orchestrator screen | closed; head in main | main via #24 | ADAPT | ORCH-13, ORCH-04 |
| #19 | Orchestrator router with shortlist, compound parts and ambiguity, plus its routing evaluation | merged into contracts (`5669f64`) | main via #24 | PORT (in progress on this branch, `c0a7796`) | ORCH-02, ORCH-03, ORCH-04, ORCH-05, ORCH-07 |
| #20 | Access Map verification: Team Cloud fixture, e2e, pictures and recipe | merged into contracts (`2d91c39`) | main via #24 | ADAPT | CI-03, DOC-03 |
| #21 | Access Map page: palette, inspector, review and publish, view-as, phone lists and entry points | merged into contracts (`74b903e`) | main via #24 | PORT (in progress by peer) | PLAT-11 |
| #22 | Access Map canvas: zones, chips, drag and drop, keyboard menus | merged into contracts (`b126f4d`) | main via #24 | PORT (in progress by peer) | PLAT-11 |
| #23 | Knowledge Base: answer on any model, flag conflicts, reply in the question's language | merged `0710934` | main | ALREADY PRESENT (conflicts); INVESTIGATE (individual answering); PORT (reply language) | KB-08, KB-09, KB-10 |
| #24 | Access Map and each person's orchestrator | merged `5578294` | main | (carrier of #12–#22, #25 + integration) | ORCH-09, ORCH-10, ORCH-13, PLAT-10, PLAT-11, KB-22, CI-03 |
| #25 | Router review fixes: keep unrouted compound parts, prove injected instructions stay data, score parts by text | closed (duplicate); head in main | main via #24 | PORT (in progress on this branch) | ORCH-03, ORCH-08, ORCH-07 |
| #26 | Knowledge Base: Docling layout extraction, table-aware chunking and an optional reranker | merged `2958534` | main | INVESTIGATE (Docling, table eval); ALREADY PRESENT (table chunking); REJECT (reranker) | KB-13, KB-14, KB-15, KB-16, DOC-04 |
| #27 | Knowledge Base: keep instructions planted in Spanish and Arabic sources out of answers | merged `d0d1a1e` | main | ALREADY PRESENT (V2 #18 ported it) | KB-11 |
| #28 | Keep the Knowledge Base and sign-in settings out of bot boxes (env test) | merged `a7bc1c3` | main | ALREADY PRESENT | SEC-03 |
| #29 | Match singular and plural forms in Knowledge Base search | merged `52fa4fb` | main | PORT | KB-12 |
| #30 | Chief of Staff memory: contracts (M1) | merged `08e0a45` | main | INVESTIGATE; ADAPT (chat-store) | MEM-02, MEM-14 |
| #31 | Chief of Staff memory: core (M2) | merged into #30's branch (`6331fcc`, not in main) | main via #38 (rebased) | INVESTIGATE; ADAPT (visibility) | MEM-03, MEM-04, MEM-05, MEM-06 |
| #32 | Chief of Staff memory: roster cards and routing habits (M3) | merged into #31's branch (`ae6b86a`) | main via #38 (rebased) | INVESTIGATE | MEM-07, MEM-08, ORCH-15 |
| #33 | Chief of Staff memory: learning and forgetting (M4) | merged into #32's branch (`45095fa`) | main via #38 (rebased) | INVESTIGATE | MEM-09, MEM-10, MEM-11 |
| #34 | Chief of Staff memory: What your Chief remembers, feedback and memory policy (M5) | merged into #33's branch (`5ca7ef9`) | main via #38 (rebased) | INVESTIGATE | MEM-12 |
| #35 | Chief of Staff memory: fixture pass on the Team Cloud | merged into #34's branch (`7afba70`) | main via #38 (rebased) | ADAPT (e2e) | MEM-13, CI-03 |
| #36 | Route reliably with small local models: near-ties, follow-ups, injected instructions | merged `a55acfc` | main | PORT (in progress on this branch) | ORCH-04, ORCH-05, ORCH-06, ORCH-07, ORCH-08 |
| #37 | Recognise routing prompts in the clinic stand-in model by their data | merged `e729d16` | main | ADAPT (fixture) | CI-03 |
| #38 | Chief of Staff memory, rebased on main, without card topics in live routing | merged `54c3d1c` | main | (carrier of #30–#35) + INVESTIGATE (card topics removed) | MEM-02…MEM-13, ORCH-15 |
| #39 | SQL Agent panel, owner-enabled SQL template, and fixes from team QA | **open** (merges cleanly onto `2997021`) | — | PORT (in progress by peer: panel, template, policy, ScopedGroups); ALREADY PRESENT (group managers); INVESTIGATE (knowledge history, docs); PORT (router/splitting fixes) | DB-13, DB-14, PLAT-05, PLAT-06, PLAT-14, MEM-15, DOC-05, ORCH-02, KB-05, DB-10 |
| #40 | Answer Arabic questions over English PDFs in the Knowledge Base | merged `ae7f812` | main | ALREADY PRESENT (V2 #31 ported it) | KB-17 |
| #41 | Knowledge Base and SQL agent fixes found by testing V1 beside V2 | merged `2997021` | main | ALREADY PRESENT (KB side, V2 #32); PORT (in progress by peer: guard messages, tool descriptions) | KB-18, KB-19, KB-20, DB-15, DB-05 |

## V2's own pull requests (for ALREADY PRESENT citations)

`mohammadob-clinicle/clinicle-intelligence-V2`, 32 PRs; 31 merged, #30 open. Merge commits are on `origin/main`.

| PR | Title | Merged | Area |
|---|---|---|---|
| #1 | feat(engines): keep the Ollama model loaded and load it at start-up | 2026-11-16 `a79a6f2` | engines, KB embeddings |
| #2 | feat(knowledge): say whether Ask can answer from the files, and why not | 2026-11-16 `d256aa7` | KB readiness UI |
| #3 | feat(knowledge): add several files or a whole folder at once | 2026-11-16 `340ed30` | KB batch upload |
| #4 | feat(knowledge): say what Ask searched, and keep the choice for the tab | 2026-11-16 `dc7061e` | KB scope UI |
| #5 | ci: make preflight pass on the published V2 layout | 2026-11-16 `15957d6` | CI, verification docs |
| #6 | fix(knowledge): re-check the files before every model call, and keep answers out of caches | 2026-11-16 `cc7f5ac` | KB security |
| #7 | fix(knowledge): accept quotes that differ from the source only in whitespace, and retry unreadable JSON once | 2026-11-16 `ab4f07c` | KB answer |
| #8 | feat(knowledge): never answer a question about one month with another month's figures | 2026-11-16 `52556f2` | KB periods (`months.ts`) |
| #9 | feat(knowledge): show both sources when they disagree, instead of no answer | 2026-11-16 `74268e8` | KB conflicts |
| #10 | feat(knowledge): take one wider look when the first passages give no verified answer | 2026-11-16 `f5cb2f5` | KB retrieval |
| #11 | feat(knowledge): rank every passage by meaning, not only those that share a word with the question | 2026-11-16 `0affb6d` | KB embeddings |
| #12 | fix(knowledge): keep sentences about human assistants, and keep the "files changed" message | 2026-11-16 `3526b65` | KB privacy |
| #13 | feat(teams): put the main Chief in charge of a department a bot joins | 2026-11-16 `532affc` | departments (`department-grants.ts`) |
| #14 | feat(teams): give each department its people, managers and access level | 2026-11-16 `8c9e94d` | departments, roles (`team-roles.ts`, `routes/team-roles.ts`) |
| #15 | feat(teams): give a department's people its access on its bots | 2026-11-16 `8cace04` | departments (`team-access.ts`) |
| #16 | feat(knowledge): let admins and department managers run every Knowledge Base | 2026-11-16 `4cf7441` | KB admin, `KnowledgeBasesOverview.tsx` |
| #17 | feat(i18n): Arabic with a right-to-left layout for the whole web app | 2026-11-18 `3c69873` | i18n, RTL |
| #18 | fix: deployment readiness — department revocation, Knowledge Base answer fixes, deploy settings, and a green suite | 2026-11-17 `f2ad9a4` | teams, KB (planted es/ar instructions ported from V1 #27), deploy env |
| #19 | fix: QA pass fixes for data tools, departments, Knowledge Base and automations | 2026-11-17 `ee96a58` | data tools, departments |
| #20 | fix(people): don't warn that invites won't work before anyone is invited | 2026-11-17 `4626836` | people UI |
| #21 | fix(mcp): a deleted server's name leaves every allow-list | 2026-11-18 `c6a6694` | MCP |
| #22 | feat(data): SQL Server source for the SQL agent, and a one-command demo workspace | 2026-11-18 `f74609e` | data (`data/sqlserver.ts`, `mssql`), demo workspace |
| #23 | fix(data): lock each bot's SQL to its own folders | 2026-11-18 `6964426` | data security (DuckDB lockdown) |
| #24 | feat(skills): bots without file tools read their taught skills through skills_list | 2026-11-18 `28411fc` | skills |
| #25 | feat(knowledge): Google Drive Data Room as a per-agent knowledge source | 2026-11-18 `64486a5` | Data Room (`data-room/`, `routes/knowledge-search.ts`) |
| #26 | feat(goal): goal leads record decisions with goal_decide, with a tolerant text fallback | 2026-11-18 `5721c7f` | goals |
| #27 | fix(runtime): stop bots handing work back and forth without end | 2026-11-18 `b5ebae9` | runtime coordination (`runtime/runtime.ts`) |
| #28 | feat(data-room): tell an agent holding the Data Room what it holds, and to search it first | 2026-11-18 `15e71af` | Data Room prompt |
| #29 | feat(knowledge): open a source's PDF on its page with the quote highlighted | 2026-11-18 `b34cb4d` | KB PDF viewer (ported from V1 #3, without OCR) |
| #30 | feat(people): clinic roles, private conversations, department walls and clinic data access | open | roles, accounts, privacy |
| #31 | Knowledge Base: answer Arabic (other-script) questions over English PDFs | 2026-11-18 `babd77a` | KB cross-language (ported from V1 #40) |
| #32 | fix(knowledge, data): Arabic PDFs, verifier rescue, and a more reliable SQL agent (found by testing beside V1) | 2026-11-18 `7a6c8fa` | KB (`arabic-pdf.ts`), data tools (V2 side of V1 #41) |

---

## PR #1 — Add an evidence-grounded Knowledge Base to agents

- URL: https://github.com/cliniclehub/Clinicle-Intelligence-V1/pull/1 · state MERGED · created 2026-11-14 · merged 2026-11-15 · `codex/knowledge-base-rag` → `main`
- Commits (13, on the branch; squash-merged as `614c93b`): `d0d539d`, `1ab72b8`, `965d8a5`, `0cffc31`, `f9029ad`, then PR #2's `bebf5b8`, `74f210d`, `c6b05fb`, `2b28816`, `ac078bf`, `107ad26`, merge `12fcce3`, and `3653a43` ("Keep the Knowledge Base PR focused on product changes"). Authors: Ahmad-Zaid-Abudalhoum and codex.
- Files: 48 (+3,624 / −18). Key paths: `be/ai/server/knowledge-base/{answer,store,embeddings,privacy,periods,chat-store,collections-store,collection-workflow,collections-edit,routing-store}.ts`, `routes/bot-knowledge.ts`, `routes/knowledge-routing.ts`, `be/ai/shared/knowledge-base.ts`, `fe/desktop/src/components/bot-settings/Knowledge{BaseSection,Chat,Orchestrator,CollectionsPanel,CollectionWorkflowPanel,RoutingSettings,AccessByPerson}.tsx`, `knowledge-file.ts`, `index.ts`, `request-auth.ts`, `side-jobs.ts`, `workspace-backup.ts`.
- Introduced: a per-agent Knowledge Base in the agent Library (upload TXT, Markdown, CSV; later PDF through browser text extraction); retrieval scoped to agent and chosen files; compound questions split only when a checked plan keeps their meaning; personal identifiers masked; instruction-like source text filtered; only verified excerpts shown, with file and passage citations; access checked before retrieval and before any model answer; structured JSON with per-question verification; keyword plus semantic retrieval through loopback Ollama (Qwen3 embedding), with an in-memory cache and keyword fallback. From PR #2: the "Clinic Orchestrator" with private saved conversations, follow-up context, routing by person-assigned copilots, named source collections with drafts and publishing to audience groups, member access requiring both a copilot assignment and the published collection, hidden exchanges once a citation becomes unavailable, private transcripts kept out of workspace exports.
- Bugs fixed: restored the desktop fixture's Vite config path and a stale prompt byte-count assertion (`d0d539d`).
- Architectural decisions: Knowledge Base data lives beside the bot (`knowledge-base/` store), sources stay out of the ordinary chat transcript; the agent's configured model is used through the one-off text interface; embeddings only for explicitly configured loopback Ollama.
- Tests: `answer.test.ts`, `embeddings.test.ts`, `collection-workflow.test.ts`, `routes/bot-knowledge.test.ts`, `routes/knowledge-routing.test.ts`; 146 then 211 focused tests, isolated HTTP runs for empty/instruction-only files, repeat upload, foreign-agent IDs, exclusion, unauthorized access; seven synthetic cases in English, Spanish and Arabic on Qwen2.5 7B.
- Dependencies / data format: one `package.json` dependency added (pdf text extraction in the renderer); new `knowledge-base/` files under the data dir and the private chat store; `workspace-backup.ts` excludes private transcripts.
- Review comments: none. GitHub Actions never ran (billing), so all verification is local, a pattern for every V1 PR.
- Later PRs: #3 (retrieval, verification, PDF originals), #7 (masking, batched path, UI guards), #23 (any model, conflicts, language), #26 (chunking split out), #29 (plural matching), #40/#41 (Arabic). The Clinic Orchestrator of #2 is superseded by the per-person orchestrator of #24 (with an import in #17).
- V2 presence: the Knowledge Base core is in V2's publish commit `e90f957` itself (`be/ai/server/knowledge-base/{answer,store,embeddings,privacy}.ts`, `routes/bot-knowledge.ts`, `KnowledgeBaseSection.tsx`: 20 of the 77 files that differ from V1's root), then extended by V2 #2–#12. V2 has no `knowledge-routing`, no `chat-store`, no collections (`grep` finds none), and no persistent Ask conversations (`KnowledgeBaseSection.tsx` keeps no history).
- Disposition: **ALREADY PRESENT** for KB-01, KB-04, KB-26, KB-28; **REJECT** ORCH-01 and KB-21 (superseded in V1 itself); **ADAPT** KB-25 (private chats, with the orchestrator chat).

## PR #2 — Add private Orchestrator chat and scoped Knowledge Base collections

- URL: https://github.com/cliniclehub/Clinicle-Intelligence-V1/pull/2 · MERGED · created 2026-11-15 · merged 2026-11-15 · `codex/clinic-copilot-routing` → `codex/knowledge-base-rag` (merge `12fcce3`, later squashed into `614c93b`)
- Commits (6): `bebf5b8`, `74f210d`, `c6b05fb`, `2b28816`, `ac078bf`, `107ad26`.
- Files: 33 (+2,615 / −79): `knowledge-base/{chat-store,collections-store,collection-workflow,collections-edit,routing-store,periods}.ts`, `routes/knowledge-routing.ts` (+334), `answer.ts` (+140), `KnowledgeChat.tsx`, `KnowledgeOrchestrator.tsx`, `KnowledgeCollectionsPanel.tsx`, `KnowledgeRoutingSettings.tsx`, `KnowledgeAccessByPerson.tsx`, `knowledge-orchestrator.css`.
- Introduced: the Clinic Orchestrator chat (saved private conversations, composer, cited replies, follow-ups using recent questions as context, standalone questions routed before earlier topics, clarification when a reference has no context); copilot assignment by person or by copilot (owners/admins); named collections with drafts and publishing to audience groups; access-withdrawal hides exchanges and excludes them from follow-up context; private transcripts out of exports; PDF uploads through browser text extraction; Clinicle branding of the orchestrator screen. `periods.ts` adds month follow-up resolution.
- Bugs fixed: none stated (new feature).
- Architectural decisions: routing policy stored in `knowledge-routing.json` (`routing-store.ts`); chats keyed by bot and person in `private-knowledge-chats/conversations.db`; audience enforcement on collections.
- Tests: `knowledge-routing.test.ts` (routing, chat ownership, duplicate sends, history persistence, source withdrawal, audience enforcement, private exports), `collection-workflow.test.ts`.
- Dependencies / data format: `package.json` +1; new `conversations.db` and `knowledge-routing.json`.
- Review comments: none.
- Later PRs: #3 (route new topics using published sources), #7, #23, #13/#24 (per-person orchestrator replaces this route for governed bots; #17 imports its policy), #26 (reranker also applies here), #30 (chat-store summary and retention columns, FK cascade fix).
- V2 presence: absent (no `knowledge-routing`, `chat-store`, `collections-store` in V2). V2's equivalent of "who may use which bot" is departments and bot access levels (V2 #13–#16), and its routing entry point is the Chief of Staff (`chief-of-staff.ts`, `runtime/`).
- Disposition: **REJECT** ORCH-01 and KB-21 (V1 replaced them with #24 and knowledge spaces); **ADAPT** KB-25; KB-26 **ALREADY PRESENT** (V2 `months.ts`, V2 #8/#18).

## PR #3 — Improve Knowledge Base retrieval, evidence verification, and PDF imports

- URL: https://github.com/cliniclehub/Clinicle-Intelligence-V1/pull/3 · MERGED · created 2026-11-15 · merged 2026-11-16 · `codex/rag-published-source-routing` → `main` (merge `595172e`)
- Commits (9): `3e5d03a`, `5f4f4ee`, `bbf7e78`, `cab5c83`, `c7725b3`, `d0e82b0`, `a70438d`, `e15f1df`, `bb72e00`.
- Files: 36 (+2,774 / −253): `knowledge-base/{answer,store,retrieval,request,evidence.test,embeddings}.ts`, `fixtures/evidence-v1.json`, `be/ai/evals/runners/knowledge-evidence.mjs`, `routes/{bot-knowledge,knowledge-routing}.ts`, `KnowledgeEvidence.tsx`, `KnowledgePdfPage.tsx`, `knowledge-highlight.ts`, `knowledge-ocr.ts`, `knowledge-imports.tsx`, `devops/docs/agent-app/knowledge-base-readiness.md`, `fe/desktop/vite.config.ts`.
- Introduced: answer recovery when the model copies an exact quote from the wrong passage, when the answer is in a heading or numbered list, and when a summary needs a different passage per topic; independent validation of the source excerpt and a contradiction check against other authorized passages; citations open the original PDF and highlight the supporting text; physical PDF page labels; PDF revision and page verified against the cited passage; background OCR (tesseract.js) with saved word locations reused for highlighting; fillable-PDF text; reranking for larger libraries (`retrieval.ts`); cited summaries; routing of new topics using published sources; the Knowledge Base readiness assessment.
- Bugs fixed: RAG verification and exact source lists (`d0e82b0`), grounded answers recovered from exact excerpts (`a70438d`), native PDF text runs preserved when highlighting styled figure labels (`bb72e00`).
- Architectural decisions: original PDF bytes kept per document and served only to authorized readers; OCR runs as a side job; evidence verified independently of the model's selection.
- Tests: `evidence.test.ts` (250 lines) with the `evidence-v1.json` fixture; `knowledge-highlight.test.ts`; 22/22 QA cases on `a70438d` (19/22 on `d0e82b0`); 20 questions over a 184-page USGS PDF: 16 full, 3 partial, 1 wrong; 111→114 focused tests.
- Dependencies / data format: `pdfjs-dist 6.5.438`, `tesseract.js 7.0.0`, `tesseract.js-core`, `@tesseract.js-data/eng` (see `git diff c9eab73 v1/main -- package.json`); documents gain page arrays, pdf hash and OCR word boxes.
- Review comments: none.
- Later PRs: #7, #23, #26 (`chunk()` moved out of `store.ts`; layout and rerank services), #29, #40, #41; the V2 port of the viewer is V2 #29.
- V2 presence: PDF viewer with highlight present (V2 #29: `knowledge-base/pdf.ts`, `KnowledgePdfPage.tsx`, `knowledge-highlight.ts`, "the matcher is V1's"); recovery present in V2's own form (V2 #7 tolerant quotes, #10 wider look, #9 conflicts); OCR absent ("A PDF without a text layer is refused (no OCR)", V2 #29; no `tesseract` in V2); the readiness doc is V1-only; evidence eval present in V2's own form (`retrieval-eval.test.ts`, `semantic-eval.integration.test.ts`).
- Disposition: **ALREADY PRESENT** KB-02, KB-05, KB-10, KB-27; **INVESTIGATE** KB-03 (OCR is a product decision V2 took the other way); **ADAPT** DOC-04.

## PR #4 — docs: audit the repository and design the governed agent platform

- URL: https://github.com/cliniclehub/Clinicle-Intelligence-V1/pull/4 · MERGED · created 2026-11-16 · merged 2026-11-17 · `claude/agent-platform-audit` → `main` (merge `ca65523`)
- Commits (1): `829a9d4`. Files: 2 (+332): `devops/docs/agent-app/agent-platform/{audit,architecture}.md`.
- Introduced: the repository audit (every specification capability classified implemented / partial / missing / insecure / unknown, with file and route references) and the target architecture: principals and a single authorization function, versioned bot configuration with a lifecycle, a capability-by-capability enforcement table, new tables and the API.
- Decisions recorded: one server process per data directory, so new records carry `workspace_id` as defence in depth; the Knowledge Base, vault, runtime assignments and approval levels are reused; platform owner and admin are the same server tier (the governed path gives no content access by role).
- Tests: none (docs). Dependencies: none. Review comments: none.
- Later PRs: #5 amends `architecture.md`; #6 adds README, security verification, deployment, remaining work; #39 adds `organization-governance.md`.
- V2 presence: absent (no `devops/docs/agent-app/agent-platform/` in V2).
- Disposition: **ADAPT** DOC-01 (rewrite against V2 once the peer's port lands).

## PR #5 — Add governed bot capabilities, memory gateway and durable workflows

- URL: https://github.com/cliniclehub/Clinicle-Intelligence-V1/pull/5 · MERGED · created 2026-11-16 · merged 2026-11-17 · `claude/agent-platform-backend` → `claude/agent-platform-audit` (merge `cceb62a`; reached `main` through #11 `2945a58`)
- Commits (2): `0c2e9c0`, `c00fe65` ("Test the SQL Server path against a real server").
- Files: 37 (+5,626 / −21): new `be/ai/server/agent-platform/{registry,validation,schemas,authorization,principal,db,knowledge-spaces,sql-guard,sql-connectors,mssql-driver,memory-gateway,workflows,actions,runtime-tools,teams,audit,platform,platform.testkit}.ts`, `host/agent-platform-host.ts`, `routes/agent-platform.ts`, `routes/agent-platform-internal.ts`, `be/ai/shared/agent-platform.ts` (+318), `agent-platform.e2e.test.ts`, `mssql-driver.integration.test.ts`, harness MCP files, `index.ts` (+49), `request-auth.ts`.
- Introduced: one SQLite file `DATA_DIR/agent-platform.db`; a registry of versioned capability configurations (draft → validate → publish → disable/archive, rollback as a new version, strict schema, audit of every change); one authorization function intersecting workspace, pinned published version, the person's invocation right and each resource's grant (runtime, workflows, APIs and the access simulator all call it); knowledge spaces (named granted views over libraries with page ranges, retrieval through BM25 and loopback embeddings, live grant checks, audit without content); SQL Server connectors with Vault-held credentials, versioned mapping sets with approval history, a strict T-SQL guard (one SELECT, approved objects and columns, listed functions, row filters injected, TOP enforced), a read-only driver (`tedious`) in an always-rolled-back transaction with row cap and timeout; a memory gateway (long-term and episodic records, user/team/organization scope, classification inherited from evidence, provenance, dedup, supersede, expiry, revocation through source grants); durable workflows (dependencies, pinned versions, leases, checkpoints, retries, structured findings, approval-gated actions with idempotency keys, resume after restart); a `platform` harness MCP server mounted only for published bots (tools `knowledge_search`, `sql_schema`, `sql_query`, `memory_save/recall/forget`, `start_workflow`, `workflow_status/history`, `list_agents`, `task_history(_save)`, `action_status/id`), version pinned at the turn's first call, principal from the person whose message started the turn; `coordinate_bots` enforcing delegation lists for published bots; replay window from `recentMessageLimit`; admin-only API by default deny plus member routes for own memory, actions, runs and access.
- Bugs fixed: none (new module). Legacy bots behave exactly as before.
- Architectural decisions: `.strict()` contract so clients cannot add a `password` field or widen `sqlExecution.access`; credentials never leave the Vault; query results are never stored as memory; simulator equals runtime.
- Tests: 13 SQL guard tests, 22 platform tests covering the specification's 20 cases, the e2e test (real server, owner publishes over HTTP, fake Claude CLI calls `knowledge_search` and is refused `sql_query`), packaged-server smoke 9/9, `mssql-driver.integration.test.ts` 9/9 against SQL Server 2022 in a container (opt-in `OMB_TEST_MSSQL`). Not run: a real model planning workflows; SQL Server outside a container.
- Dependencies / data format: `tedious@20.3.8`; new database `agent-platform.db` (data format otherwise unchanged).
- Review comments: none.
- Later PRs: #8 (analytics on top), #12/#14/#15/#16 (teams, access map, roster, delegation scope), #30 (Chief memory tables in the same database), #39 (builder policy, group managers), #41 (guard messages, `data_ask` gating, `sql_query` description); `remaining-work.md` (#6) lists 17 open items.
- V2 presence: absent as a module (`be/ai/server/agent-platform/` does not exist in V2; `grep` finds no `sql-guard`, `tedious`, `sql_query`, `memory-gateway`, `start_workflow`, `audit_events`). V2 covers parts of the same ground differently: `data/sqlserver.ts` + `mssql` (V2 #22, SELECT-only snapshots into DuckDB, connection by name), DuckDB lockdown (V2 #23), `runtime/` + `runtime-coordinator.ts` for delegation with loop limits (V2 #27), departments and bot access levels (V2 #13–#15), native `MEMORY.md` memory and `team-memory.ts`.
- Disposition: **PORT (in progress by peer)** PLAT-01, PLAT-02, PLAT-03, PLAT-07, PLAT-08, PLAT-13, PLAT-15, DB-01…DB-05, MEM-01, MEM-16, SEC-01; **ADAPT** ORCH-11, KB-23; **INVESTIGATE** ORCH-12 (the workflow engine was never driven by a real model).

## PR #6 — Add the Bot Builder and the agent platform guides

- URL: https://github.com/cliniclehub/Clinicle-Intelligence-V1/pull/6 · MERGED · created 2026-11-16 · merged 2026-11-17 · `claude/agent-platform-bot-builder` → `claude/agent-platform-backend` (merge `6d39aee`; `main` via #11)
- Commits (5): `f2fdbaa`, `a07acc3`, `5e39af9`, `c157021` (merge of the SQL Server integration test), `7a97180`.
- Files: 44 (+2,083 / −25): `fe/desktop/src/components/bot-builder/{BotBuilder,BotEditor,ResourceTabs,ActivityTabs,api,ui}.tsx`, `BotBuilder.dom.test.ts`, `routes/agent-platform.test.ts`, `settings-index.ts`, `SettingsNav.tsx`, `last-bot-section.ts`, 16 locale packs (the "Bot Builder" label), `devops/docs/agent-app/agent-platform/{README,security-verification,deployment,remaining-work}.md` and 7 screenshots.
- Introduced: the Platform Owner's Bot Builder at Settings → Advanced mode → Bot Builder and as "Capabilities" in each bot's Advanced settings: create bot through `POST /api/bots` with type defaults, bot type and managing orchestrator, memory and knowledge capabilities, SQL schema knowledge, live SQL queries, workflow context, task history, shared task memory, tools and delegation, access control (everyone, teams, people), Save draft / Validate / Publish with per-field server errors, Effective access for any person, version history with Restore, Turn off; tabs for knowledge spaces, SQL Server connections (Vault passwords, Test, schema discovery), mapping sets, task tools, teams, runs and approvals, audit trail. Docs: README (deliverables C, D, E), security verification (F), deployment (G), remaining work (H).
- Bugs fixed: `last-bot-section` gains the missing Knowledge Base id that already failed on `main`.
- Architectural decisions: the page sits in Advanced mode next to Data so Simple mode keeps its nine entries (a recorded owner decision that V2 #16 also cites); every string in `en.json`; `SettingsPrimitives` and semantic colour tokens.
- Tests: `BotBuilder.dom.test.ts` (non-admin note, grant and publish, create), `routes/agent-platform.test.ts` (member gets 403 on every change), settings and locale tests; whole non-e2e suite 2,339 files with 51 pre-existing failures.
- Dependencies / data format: none.
- Review comments: none. Open item: the 15 non-English "Bot Builder" labels need a speaker's review.
- Later PRs: #8 (Data catalog tab), #14 (Teams tab colour and description), #15 (`baseVersion` 409), #17 (orchestrator scope control, import banner), #34 (Chief memory policy), #39 (publishing policy tab, templates, `AnalyticsAnswerView`).
- V2 presence: absent (`fe/desktop/src/components/bot-builder/` does not exist in V2; no `botBuilder` strings).
- Disposition: **PORT (in progress by peer)** PLAT-09; **ADAPT** DOC-01.

## PR #7 — Fix Knowledge Base number masking, batched replies and UI guard regressions

- URL: https://github.com/cliniclehub/Clinicle-Intelligence-V1/pull/7 · MERGED · created 2026-11-17 · merged 2026-11-17 · `claude/kb-audit-fixes` → `main` (merge `a4623a8`)
- Commits (1): `9093be7`. Files: 16 (+321 / −55): `knowledge-base/{privacy,answer}.ts` and tests, `contracts.ts`, `drivers/openai-chat.ts`, `drivers/openai-compat.test.ts`, `routes/{bot-knowledge,knowledge-routing}.ts`, `side-jobs.ts`, four KB components, `en.json`, `pt-br.json` (+144).
- Bugs fixed (found by an audit of #1–#3 on public CDC and USGS PDFs): a digit run was masked as `[PHONE]` unless shaped like a phone number (dialing prefix or US/Jordan/Gulf/Spain/UK/France grouping), so table rows, year ranges, reference numbers, page ranges, thousands and chart ticks stay (passages with `[PHONE]` in a 1,259-passage corpus fell from 132 to 6); the batched answer path (used by every agent without loopback Ollama) accepted a bare `{source, quote}` object and retried a malformed reply once (before, 38 of 39 benchmark questions ended in 502 on Qwen 2.5 7B); `TextGenerationOptions.maxOutputTokens` sent as `max_tokens` only for local models (`localModel` flag), 700 tokens per KB question, 120 for routing (before, a JSON-mode answer ran to the 60 s deadline and returned 504); `KnowledgeChat` uses `randomUuid()` (works over plain http); undefined colour token replaced; seven native `<select>` replaced with `<Select>`; owner/admin copy aligned ("Super admin", "Admin"); pt-BR strings so the complete-pack check passes.
- Tests: 16 phone formats masked and 13 number patterns kept; lone selection accepted; wrong-shaped two-question reply retried then rejected; `max_tokens` sent locally and not to hosted providers; six guard tests.
- Dependencies / data format: none. Not verified: live model re-measurement, hosted models, the renderer in a browser.
- Review comments: none. Note: `last-bot-section.ts` left to #6's branch to avoid a conflict; ISSN-style and 8-digit `4-4` numbers stay ambiguous and are still masked.
- Later PRs: #23 (all agents answer one question at a time, making the batched-shape fix moot there), #27 (es/ar instruction filter in the same `privacy.ts`).
- V2 presence: V2 masks through `data-protection/deidentify.ts` (the same `PHONE` regex with a different guard: runs of fewer than 7 digits, decimals and numeric ranges are kept, `isNumericRange`; `privacy.test.ts` "keeps numeric ranges such as codes, doses and reference ranges") but without V1's dialing-prefix / country-grouping shape test; `maxOutputTokens` is absent from V2's drivers (`openai-chat.ts` has no `max_tokens`; the only V2 hits are in the router ported at `c0a7796`); V2's answer path retries unreadable JSON once (V2 #7) and accepts whitespace-different quotes; V2's KB screens are different components (`KnowledgeSourcesCard.tsx` etc.), so the guard fixes do not apply.
- Disposition: **INVESTIGATE** KB-06 (compare both maskers on V1's 1,259-passage corpus) and KB-08; **PORT** KB-07; **REJECT** UI-01.

## PR #8 — Answer data questions through a published semantic catalog

- URL: https://github.com/cliniclehub/Clinicle-Intelligence-V1/pull/8 · MERGED · created 2026-11-17 · merged 2026-11-17 · `claude/data-context-engine` → `claude/agent-platform-bot-builder` (merge `45f4d10`; `main` via #11)
- Commits (5): `bc641c1` (docs: audit and plan), `a910170`, `7099c68` (verified on SQL Server and a local model), `fe60b78` (Data catalog tab review and ask; stop guessing past unknown words), `d5d60de` (conversation ids on plain http).
- Files: 37 (+3,518 / −55): `agent-platform/analytics/{answers,catalog,compiler,discovery,metadata-agent,ollama,planner,profiling,resolver,time}.ts`, `analytics.test.ts`, `analytics.integration.test.ts`, `db.ts` (+71), `mssql-driver.ts` (+97), `schemas.ts`, `sql-connectors.ts`, `runtime-tools.ts` (`data_ask`), `routes/agent-platform.ts` (+53), `shared/agent-platform.ts` (+210), `bot-builder/DataCatalogTab.tsx` (+553) and its DOM test, `devops/docs/agent-app/data-context-engine/{current-state,target-state,gap-analysis,roadmap,threat-model,progress}.md`.
- Introduced: the Data Context Engine. Onboarding checks (network, sign-in, TLS, database, schema visibility, read-only login, approved views, test query); schema snapshots with fingerprint, diff and drift impact; bounded profiling by classification (personal and free-text columns yield structure only, no row copied); metadata proposals from loopback Ollama checked against the profile, accepted only into a draft; a semantic catalog on mapping sets (column roles, classification, synonyms, grain, time column with business time zone, metrics count/distinct/sum/avg/min/max/ratio, canonical values with aliases); question resolution over catalogs the bot and the person are both granted, a deterministic planner (the local model only through enum-constrained ids), compilation to parameterized T-SQL rechecked by the guard, execution with the read-only login in a rolled-back transaction with row filters, deterministic answers with provenance (catalog version, bot version, planner, window, query record); surfaces: `data_ask` tool, admin routes, `POST /api/agent-platform/analytics/ask`, and the Data catalog tab.
- Bugs fixed during the run: a question about a missing measure borrowed the previous metric (resolver now reports unexplained words); answers showed SQL without the tenant fence (now the executed statement, hashed); a new draft did not appear until the review closed; clumsy answer text.
- Architectural decisions: the model never writes SQL and never sees rows; plans are catalog ids; Ollama must be loopback; the query record keeps a hash of the question.
- Tests: 21 analytics unit tests, 3 DOM tests; opt-in live suite 10/10 three times against SQL Server 2022 and `qwen2.5:7b-instruct` (seven questions answered for one tenant only; revenue correctly unsupported); full suite 2,663 passed / 37 failed, all pre-existing except one fixed here.
- Dependencies / data format: tables `schema_snapshots`, `column_profiles`, `catalog_proposals`, `analytics_queries`, `platform_settings`.
- Review comments: none. Not done (in `progress.md`): Windows and Entra sign-in, the customer-side connector, scheduled drift and quarantine, joins, charts and answers in chat, catalog embeddings, a column-level review editor. Risk: profiling reads rows across tenants unless the tenant column is marked never-to-sample.
- Later PRs: #39 (write-verb refusal in the planner, `AnalyticsAnswerView`, readers' SQL Agent panel), #41 (`data_ask` offered only with a usable metric; first real run through the governed path against Azure SQL).
- V2 presence: absent as such. V2's data agent is DuckDB-based (`data/{engine,tools,sqlserver,render,chart-compiler}.ts`, tools `data_load`, `data_describe`, `data_sql`, `data_show`, `data_export`; V2 #19, #22, #23, #32): the model writes DuckDB SQL over read-only snapshots, there is no semantic catalog, no metadata review, no provenance record. Charts and answers in chat, which V1 lists as not done, exist in V2 (`components/data/`).
- Disposition: **PORT (in progress by peer)** DB-04…DB-12; **ADAPT** DOC-02.

## PR #9 — Make CI's preflight job pass on main

- URL: https://github.com/cliniclehub/Clinicle-Intelligence-V1/pull/9 · MERGED · created 2026-11-17 · merged 2026-11-17 · `claude/fix-preflight-on-main` → `main` (merge `27aea5f`)
- Commits (1): `59c3da7`. Files: 26 (+156 / −277): 20 verification recipes, `check-announcements.mjs` and its new test, `vitest-shard-weights.json`, `routes/oauth-sign-in.ts` (+ test), `index.ts`.
- Bugs fixed: `verification-docs` cited 18 scripts and 11 test files that live in the Electron shell this repository does not contain; `duration-sequencer` referenced a deleted test file; `check-announcements` read `announcements/` at the root instead of `be/ai/announcements/`; `index-route-ratchet` counted 7 `path.startsWith(` against a limit of 6 (the hosted-workspace sign-in refusal now calls `isOAuthSignInPath`).
- Tests: the `static` job's steps run locally (227 CI-selection tests, 93 source-guard tests), plus the new announcements and OAuth predicate tests.
- Dependencies / data format: none. Review comments: none. Not in this PR: prose mentions of the Electron shell (done in #10).
- Later PRs: #10.
- V2 presence: V2 #5 "ci: make preflight pass on the published V2 layout" did the equivalent for V2 (34 files, same verification recipes and `ci.yml`); V2's `index-route-ratchet` and `verification-docs` tests exist in `devops/scripts/agent-app/testing/`.
- Disposition: **ALREADY PRESENT** CI-01, DOC-06.

## PR #10 — Make the recipe guard catch Electron-shell paths and missing pnpm scripts

- URL: https://github.com/cliniclehub/Clinicle-Intelligence-V1/pull/10 · MERGED · created 2026-11-17 · merged 2026-11-17 · `claude/verification-docs-electron-guard` → `claude/fix-preflight-on-main` (merge `9d6fb1d`; `main` via #11)
- Commits (1): `035352d`. Files: 20 (+315 / −290): `devops/scripts/agent-app/testing/verification-docs.test.ts` (+20) and 19 recipes.
- Introduced: three guard checks: every cited `fe/desktop/...` path must exist (globs must match), `*.node-test.mjs` names are test citations, `pnpm <name>` must be a `package.json` script, `exec`/`install`/`dlx`, or a `node_modules/.bin` binary. Recipes lose `node --test fe/desktop/electron/...` lines and five non-existent scripts; prose points at `be/ai/shared/host/` copies of the main-process modules.
- Tests: `verification-docs.test.ts` 9/9; before the fixes the new checks flagged 70 test citations, 81 desktop paths and 9 scripts; a throwaway probe recipe confirmed each check.
- Dependencies / data format: none. Review comments: none.
- V2 presence: V2's `verification-docs.test.ts` has no `pnpm scripts` / `desktop paths` / Electron checks (`grep` finds none), although V2 #5 edited the same recipes.
- Disposition: **PORT** CI-02 (low effort, a test file and recipe prose).

## PR #11 — Bring the agent platform, Bot Builder, Data Context Engine and recipe guard into main

- URL: https://github.com/cliniclehub/Clinicle-Intelligence-V1/pull/11 · MERGED · created 2026-11-17 · merged 2026-11-17 · `claude/land-agent-platform` → `main` (merge `2945a58`)
- Commits (15): the commits of #5, #6, #8 and #10 plus two merge commits; head `cde9afb`. Files: 121 (`gh pr diff --name-only`; GitHub's list stops at 100).
- Purpose: #5, #6, #8 and #10 had each merged into the branch below them, so `main` never received them. This PR merges `claude/data-context-engine` and `claude/verification-docs-electron-guard` into `main` with no other change.
- Tests: 20 vitest files, 291 tests; the SQL Server integration test skipped.
- Review comments: none. Later PRs: #12 stacks on this branch (and its merge `e2f23d0` into this branch never reached `main`; #24 carried it).
- V2 presence and disposition: see #5, #6, #8, #10.

## PR #12 — Access Map and per-person orchestrator: contracts and plan

- URL: https://github.com/cliniclehub/Clinicle-Intelligence-V1/pull/12 · MERGED · created 2026-11-17 · merged 2026-11-17 · `claude/access-map-contracts` → `claude/land-agent-platform` (merge `e2f23d0`, not in `main`; the commits reached `main` through #24)
- Commits (4): `b3f277a`, `2ff482c`, `925d0b7`, `8da3a63`.
- Files: 15 (+776 / −10): `be/ai/shared/access-map.ts` (+236) and test, `agent-platform/{db,schemas,teams,validation}.ts`, `roster-contract.ts`, `knowledge-base/route-contract.ts`, `shared/{agent-platform,knowledge-base}.ts`, `access-map-contract.test.ts`, `devops/docs/agent-app/agent-platform/access-map.md` (+188), `components/access-map/{AccessMapCanvas.tsx,contract.ts}`.
- Introduced: the owner's four decisions (one orchestrator per person covering every bot they may use; map grants reach a person through the orchestrator only; Super admin and Admins edit the map; Team Cloud and self-hosted sign-in); `capabilities.delegation.scope` `"accessible"` (default for new orchestrators) vs `"listed"`; group `description` and `color` (an `--identity-*` name) with column migration; tables `access_map_layout` and `access_map_orchestrators`; the wire contract (`AccessMapView`, `AccessMapChange` applied in one batch with a revision, 409 on stale; `PersonRoster`; `MyOrchestrator`; pure `applyMapChanges` and `diffMapViews`); `KnowledgeAnswerPart.copilot` and `KnowledgeRoutedAnswer.needsChoice`; server interfaces `RosterResolver` and `RouteQuestion` so workers could build in parallel; canvas props and drag type.
- Architectural decisions: stored configurations parse with a strict schema, so #11 and #12 must ship in the same release.
- Tests: `shared/access-map.test.ts` (9), `access-map-contract.test.ts` (8).
- Dependencies / data format: two new tables and two team columns. Review comments: none.
- Later PRs: #13–#22, #24, #25; #30 adds `chiefMemory` to the same config.
- V2 presence: absent (no `access-map`, `needsChoice`, `delegation.scope` in V2).
- Disposition: **PORT (in progress by peer)** PLAT-04, PLAT-10; **ADAPT** ORCH-10, ORCH-11, DOC-03.

## PR #13 — Per-person orchestrator chat route on the verified Knowledge Base pipeline

- URL: https://github.com/cliniclehub/Clinicle-Intelligence-V1/pull/13 · MERGED · created 2026-11-17 · merged 2026-11-17 · `claude/orchestrator-chat` → `claude/access-map-contracts` (merge `48c21d1`; in `main` via #24, with the later review fix `516ccce`)
- Commits (2): `e3903b0`, `c4c4a91`. Files: 3 (+693): `routes/orchestrator-chat.ts` (+368), `routes/orchestrator-chat.test.ts` (+321), `request-auth.ts`.
- Introduced: `/api/orchestrators/<botId>/(chat|ask|source-page)` for the person's own orchestrator only (404 for loopback and email-less sessions and for any other bot id, so the orchestrator's existence does not leak); chats keyed by (orchestrator, person); history hides a turn unless every cited bot is still in the roster, the passage still exists at the same index, page and revision and still holds the quote, every per-part `copilot` and `needsChoice` bot is still in the roster, and the turn's context sources are still in its specialist's documents; `ask` routes through the injected `route()` with the roster's specialists, answers single / parts (each part answered on its own text by its own bot; unrouted parts leave the status PARTIAL) / choose / none, honours a pinned `specialist` (403 outside the roster), re-checks the roster scope after reading the body, before each routing call, after routing, before retrieval, before each embedding and answer call, and before replying (409 "Access or source files changed"), keeps 8 in-flight questions per person, 60/120 s timeouts, cancellation and the error mapping; `source-page` only for documents among the person's current specialists.
- Bugs fixed (review): single-answer attribution, parts answered on their own text, a page range narrowed mid-answer, a file in two libraries, a dependent compound question.
- Architectural decisions: the router owns prompt masking; `DEPENDENT_SUBJECT` duplicated from `knowledge-routing.ts` (later moved to `knowledge-history.ts` in #39); the route is exported but wired only in #24.
- Tests: 16 then more in `orchestrator-chat.test.ts` with a fake roster and router (single/parts/choose/none, pinned, 404s, 409 on revocation and page narrowing, history hiding, duplicate turn ids, source-page scoping, 502/503 mapping); mutation checks on three guards.
- Dependencies / data format: three `CLIENT_ALLOW` entries. Review comments: none.
- Later PRs: #24 (wiring, `host/orchestrator-chat-host.ts`), #26 (rerank), #31/#38 (episodes, memory context), #39 (knowledge history view, lineage by `contextTurnId`).
- V2 presence: absent. V2 re-checks files before every Knowledge Base model call (V2 #6, `routes/bot-knowledge.ts`), which is the single-bot form of the same guard.
- Disposition: **ADAPT** ORCH-09, SEC-02, KB-25 (on V2's Chief of Staff entry point; owner this session).

## PR #14 — Access Map groups: team colour and description, member edits, people directory, leaver cleanup

- URL: https://github.com/cliniclehub/Clinicle-Intelligence-V1/pull/14 · MERGED · created 2026-11-17 · merged 2026-11-17 · `claude/access-map-groups` → `claude/access-map-contracts` (merge `a66af12`; in `main` via #24 with review fix `3802db7`)
- Commits (4): `4b10441`, `2615518`, `974003c`, `f252890`. Files: 12 (+704 / −56): `agent-platform/teams.ts` (+84) and `teams.test.ts`, `host/agent-platform-host.ts` and test, `knowledge-spaces.ts`, `sql-connectors.ts`, `platform.ts`, `schemas.ts`, `index.ts`, `bot-builder/ResourceTabs.tsx`, `TeamsTab.dom.test.ts`, `en.json`.
- Introduced: team `description` (≤500 chars) and `color`; unique live team names (409), rename-only clash check; `addMember` / `removeMember` / `removeEverywhere` in one transaction each with audit rows (`team.member.add/remove`), 500 members max; people who left the Team Cloud are silently left out of saves and refused on `addMember`; `followLeavers` removes leavers from every group; unknown team ids in a knowledge space's or mapping set's audience refused (400), archived ones dropped on next save (`liveAudience`); the people directory (`peopleDirectory()`: Team Cloud roster with roles, or self-hosted allow-list, password accounts and sessions; `mapPeople()`); Teams tab colour and description fields.
- Bugs fixed (review): spaces and mapping sets naming an archived group became uneditable; unchanged duplicate names blocked edits; a stale edit re-added leavers.
- Tests: `teams.test.ts` (18), `agent-platform-host.test.ts` (9), `TeamsTab.dom.test.ts` (6); 159 tests; isolated fixture and browser checks.
- Dependencies / data format: team columns (migration on open). Review comments: none. Known gap: password accounts are listed but grants never reach them (their sessions have no email).
- Later PRs: #15 (`archiveTeamEverywhere`), #24, #39 (group managers).
- V2 presence: departments with people, managers and access levels (V2 #13–#15: `team-roles.ts`, `routes/team-roles.ts`, `team-access.ts`, `department-grants.ts`, `cloud-team-departments.e2e.test.ts`) and a people directory (`team-people.ts`, `PeopleSection.tsx`, `people-invite`) exist on a different design (department = access level on the department's bots, folded into bot sharing).
- Disposition: **PORT (in progress by peer)** PLAT-04, PLAT-07; **ALREADY PRESENT** PLAT-12.

## PR #15 — Access Map: access-only publishing and the atomic apply, on the server

- URL: https://github.com/cliniclehub/Clinicle-Intelligence-V1/pull/15 · CLOSED 2026-11-17 (not merged) · created 2026-11-17 · `claude/access-map-apply-66c392` → `claude/access-map-contracts`
- Reached `main`: **yes**, through #24 (`c698f7c` is an ancestor of `v1/main`; merge `8ddd81d` on the integration branch, review fixes `f256899`). The close comments say so.
- Commits (6): `fa641c0`, `ee7f10f`, `f33b613`, `fb3290b`, `cbfdd73`, `c698f7c`. Files: 14 (+1,037 / −14): `agent-platform/access-map.ts` (+329) and test, `registry.ts` (+92), `routes/access-map.ts` and test, `routes/agent-platform.ts` and test, `teams.ts`, `platform.ts`, `host/agent-platform-host.ts`, `index.ts`, `bot-builder/{BotEditor.tsx,api.ts}`, `BotBuilder.dom.test.ts`.
- Introduced: `registry.publishAccess(botId, access, actor, expectedVersion?)` (republishes the active configuration with only `access` replaced, validates the access part, supersedes in a transaction, takes over a draft's number, 404/409/422/400 refusals, audits `bot.access.publish`); `saveDraft`/`publish` take `baseVersion` and answer 409 when the publication moved on; `platform.accessMap(directory)` with `view()` (bots with active publications, teams, people, orchestrator order, layout, a `revision` hash), `apply()` (whole batch in one transaction, `new:` ids mapped, `archiveTeam` after the batch's publishes through `archiveTeamEverywhere`, grants and revokes as one `publishAccess` per bot, order reorder keeping disabled orchestrators' rank; 409 with the current view on a stale revision, 400 with the change index) and `saveLayout()` (≤2,000 nodes, bounded coordinates); routes `GET access-map`, `POST apply`, `PUT layout`, admin-only by default deny with `Cache-Control: private, no-store`; `registry.dropTeam` removes an archived group from every publication, draft and disabled bot.
- Bugs fixed (review): a Bot Builder publish from a stale copy could undo a map revocation; archiving a group left references on drafts and disabled bots; a reorder dropped disabled orchestrators' rank.
- Architectural decisions: the revision leaves out `layout`; `view()` takes no actor; team ids that no longer exist are dropped; no admin-activity row is written for these paths (the audit trail is `audit_events`).
- Tests: `access-map.test.ts` (17), `routes/access-map.test.ts` (6), atomicity and mutation checks; curl run on an isolated fixture (11 steps).
- Review comments: two close notes by the owner ("Superseded by #24 … please don't merge it there"; "Landed in `main` through #24 … nothing here was lost").
- Later PRs: #21 relies on the 409 `{view}` body; #24 skips the sidebar's per-viewer JSON narrowing for these paths.
- V2 presence: absent.
- Disposition: **PORT (in progress by peer)** PLAT-10, PLAT-01.

## PR #16 — Per-person orchestrator roster, accessible delegation scope and the preview routes

- URL: https://github.com/cliniclehub/Clinicle-Intelligence-V1/pull/16 · CLOSED 2026-11-17 (not merged) · created 2026-11-17 · `claude/orchestrator-roster` → `claude/access-map-contracts`
- Reached `main`: **yes**, through #24 (`7ec76e5` is an ancestor of `v1/main`; merges `e7987eb`, `d3d5a80`).
- Commits (6): `0a1bd6f`, `58b0c9a`, `0166d29`, `2776918`, `5b51926`, `7ec76e5`. Files: 10 (+827 / −29): `agent-platform/roster.ts` (+176) and test (+311), `authorization.ts`, `knowledge-spaces.ts` (`documentsFor` extracted), `platform.ts`, `routes/orchestrator-roster.ts` and test, `index.ts`, `request-auth.ts`.
- Introduced: `delegation.scope` at runtime (`accessible` = every other non-orchestrator bot with an active publication and `rag.enabled` that the principal may invoke; `listed` = `agentIds` intersected with what the person may invoke; `list_agents`, `start_workflow` and `coordinate_bots` follow it); `platform.roster.resolve(principal)` (first published orchestrator the person may open, by stored order then name; specialists = its delegates; each specialist's documents from the spaces granted to the person, through the library's collection filter, document ids and page ranges, merged by document id); `personRoster` (groups, orchestrator, outranked orchestrators, routed bots with document counts and warnings `knowledgeOff`/`noSpaces`/`noDocuments`, `unreachable`); `myOrchestrator` (none for a principal without an email); `staged(changes)` evaluating a preview over overlaid sources without writing; routes `GET /api/agent-platform/me/orchestrator` (member) and `POST /api/agent-platform/access-map/preview` (admin).
- Bugs fixed (review): the same file in two libraries reached the chat twice and refused every question; the owner was shown an orchestrator the chat could not open; orchestrators delegated to orchestrators.
- Tests: `roster.test.ts` (13), `routes/orchestrator-roster.test.ts` (10, on the real host in Team Cloud and self-hosted modes); seven deliberate mutations each fail a test.
- Review comments: two close notes (same as #15).
- Later PRs: #24 (`access-map-preview.test.ts` proves preview equals apply), #31 (`resolve(principal, orchestratorId?)`), #39.
- V2 presence: absent. V2's nearest facts: a Chief "in charge of" departments (`department-grants.ts`, V2 #13), `peer-roster.ts` reach checks, bot access levels per department (`team-access.ts`).
- Disposition: **ADAPT** ORCH-10, ORCH-11, KB-22 (owner this session; depends on the peer's registry and teams).

## PR #17 — Bot Builder orchestrator scope and Clinic Orchestrator import

- URL: https://github.com/cliniclehub/Clinicle-Intelligence-V1/pull/17 · CLOSED 2026-11-17 (not merged) · created 2026-11-17 · `claude/orchestrator-builder-import` → `claude/access-map-contracts`
- Reached `main`: **yes**, through #24 (`4b45447` is an ancestor of `v1/main`; merge `ea8b953`).
- Commits (4): `029204e`, `82de385`, `82ca92b`, `4b45447`. Files: 12 (+1,022 / −5): `agent-platform/import-knowledge-routing.ts` and test, `routes/access-map-import.ts` and test, `shared/access-map-import.ts`, `bot-builder/{BotEditor.tsx,ImportRoutingBanner.tsx}` and DOM tests, `BotBuilder.tsx`, `index.ts`, `en.json`.
- Introduced: a "Routes to" control on orchestrators (`accessible` vs `listed`) with errors beside their fields and an Access Map line in Basics; `planImport()` reading `knowledge-routing.json`, the bots and the roster (null without a policy, off a team, or if the orchestrator is gone); `applyImport()` publishing the old orchestrator as `botType: "orchestrator"` with `scope: "listed"` and each copilot with a document configuration over spaces that cover its library (creating one over the whole library when none does), in one transaction, never overwriting a bot with a publication or draft, never writing `knowledge-routing.json`; `GET/POST /api/agent-platform/access-map/import-routing` (dry run, confirm with revision); the import banner with a review and a list of what does not carry over.
- Tests: 18 new (plan, apply, atomicity, 403, stale revision, DOM); not run on a Team Cloud fixture.
- Review comments: two close notes (same as #15).
- V2 presence: absent and not applicable (V2 never had `knowledge-routing.json`).
- Disposition: **REJECT** ORCH-14 (nothing to import in V2); the scope control is part of **PORT (in progress by peer)** PLAT-09.

## PR #18 — The person's own orchestrator screen: roster chips, per-part attribution, chooser, empty states and sidebar entry

- URL: https://github.com/cliniclehub/Clinicle-Intelligence-V1/pull/18 · CLOSED 2026-11-17 (not merged) · created 2026-11-17 · `claude/my-orchestrator-ui` → `claude/access-map-contracts`
- Reached `main`: **yes**, through #24 (`fb80555` is an ancestor of `v1/main`; merge `64cb8a8`).
- Commits (3): `26c5d24`, `091c153`, `fb80555`. Files: 23 (+817 / −22): `components/orchestrator/{OrchestratorHome,OrchestratorBots,SidebarOrchestratorRow}.tsx`, `my-orchestrator.ts`, `orchestrator.css`, `OrchestratorHome.dom.test.ts`, `KnowledgeChat.tsx` (+44) and `KnowledgeChat.dom.test.ts`, `Sidebar.tsx`, `App.tsx`, `lazy-screens.tsx`, `store.tsx`, `orchestrator-preview.html` / `src/orchestrator-preview.tsx` (dev gallery), 7 screenshots.
- Introduced: an "Orchestrator" sidebar entry under Inbox shown only while `GET MY_ORCHESTRATOR_PATH` returns one; the screen header ("Routes across N of your bots", chips with descriptions on hover/focus/tap and `aria-describedby`); the chat through `KnowledgeChat` at `ORCHESTRATORS_PATH/<botId>`; "Answered by <bot>" per part or once; the "Which one did you mean?" chooser re-asking with `specialist`; empty states with "Check again"; refresh on window focus through one shared subscription, as background requests; the legacy Clinic Orchestrator unchanged.
- Tests: 17 happy-dom tests; mutation check on the focus listener and `specialist` field.
- Review comments: two close notes (same as #15). Known: chip hover relies on `mouseenter`.
- Later PRs: #24 (polish), #34 (ChiefMemoryPanel, ChiefFeedback, `turnFooter`), #39 (Recent answers).
- V2 presence: absent (`fe/desktop/src/components/orchestrator/` does not exist; V2's Chief is reached through ordinary bot chat).
- Disposition: **ADAPT** ORCH-13, ORCH-04 (owner this session).

## PR #19 — Orchestrator router with shortlist, compound parts and ambiguity, plus its routing evaluation

- URL: https://github.com/cliniclehub/Clinicle-Intelligence-V1/pull/19 · MERGED · created 2026-11-17 · merged 2026-11-17 · `claude/orchestrator-router` → `claude/access-map-contracts` (merge `5669f64`; in `main` via #24)
- Commits (2): `8f75489`, `9ea6203`. Files: 10 (+1,129): `knowledge-base/router.ts` (+219) and `router.test.ts` (+238), `be/ai/evals/routing/{cases.json,specialists.json,eval.ts,fake-model.ts,score.ts,routing.test.ts,run-routing.ts}`, `evals/README.md`.
- Introduced: `routeQuestion` implementing `RouteQuestion`: a shortlist scored on the bot's own passages (`sourceRoutingScore`) and on question overlap with name and description (light stemming, rarity weighting, name counts double), at most 6 candidates per prompt with further rounds when the cut is arbitrary; the same classifier prompt as `knowledge-routing.ts` (question and descriptions as untrusted JSON data, 120 output tokens, one retry); compound questions split with `questionParts` (referring-back parts stay with the previous part; an Arabic attached "و" before a question word splits); ambiguity rules (document-evidence winner on abstention, `choose` on a near tie or an evidence-less pick against strong documents); follow-ups through `followUpTo`; abort handling. Thresholds tuned on the evaluation (`shortlist` 6, `tieFloor` 1, `tieRatio` 0.5, `evidenceTerms` 2, `strongEvidence`/`evidenceGap` 4, `sourceMargin` 2). The evaluation: six synthetic specialists with Arabic and Spanish documents plus 14 distractors, 68 labelled questions in eight categories, a deterministic fake model and `noisyRoutingModel(n)`, a vitest gate (≥95% accuracy, ≥0.9 abstention, choose precision 1), and a live runner for loopback Ollama.
- Results: 0.956 accuracy at 6 and at 20 bots with the deterministic model; rounds of six beat "first six only" (0.926) and "all twenty in one prompt" (0.941) at 3.7 calls per question. Live run not done (no Ollama on that machine).
- Tests: `router.test.ts` (shortlist cap and rounds, single candidate, compound to two bots and to one, referring-back part, Arabic split, choose, follow-ups, unreadable reply retried then thrown, abort) and `routing.test.ts`; 27/27.
- Review comments: none; review fixes came as #25.
- Later PRs: #25 (unrouted parts, injection test, IDF), #32 (habits, card terms), #36 (small-model rework), #38 (card topics removed), #39 (shared-words choose fix).
- V2 presence: absent at `7a6c8fa`. This branch has since ported it: `c0a7796` "feat(chief-router): port V1's deterministic question router and its routing evaluation" adds `be/ai/server/chief-router/{contract,router,tokens}.ts` and `be/ai/evals/routing/`.
- Disposition: **PORT (in progress on this branch)** ORCH-02, ORCH-03, ORCH-05, ORCH-07; **ADAPT** ORCH-04.

## PR #20 — Access Map verification: Team Cloud fixture, e2e, pictures and recipe

- URL: https://github.com/cliniclehub/Clinicle-Intelligence-V1/pull/20 · MERGED · created 2026-11-17 · merged 2026-11-17 · `claude/access-map-verification` → `claude/access-map-contracts` (merge `2d91c39`; in `main` via #24)
- Commits (6): `aeee39f`, `afb5007`, `fa1b859`, `5cb5284`, `b49916c`, `4416b30`. Files: 7 (+1,117 / −2): `devops/scripts/agent-app/testing/access-map-clinic.ts` (the synthetic clinic and its stand-in model), `access-map-fixture.ts` (`launchAccessMapFixture`, `seedClinic`, CLI with `--ui`), `be/ai/server/access-map.e2e.test.ts` (12 steps; six skip until their route exists, `OMB_ACCESS_MAP_E2E=all` makes skips failures), `devops/scripts/agent-app/verify-access-map.ts` (seven pictures at 1280×800 and 390×844), `devops/docs/agent-app/verification/access-map.md`, `preview-fixture.ts` (one-line fix: the preview's Vite server lacked `configFile`, so every `@/` import 500'd).
- Introduced: an isolated Team Cloud with six people, four document bots (one real two-page PDF), three groups, one accessible orchestrator, and a stand-in model that routes by bot name and verifies the seeded sentence.
- Bugs fixed: the shared `preview-fixture.ts` config path (no verify script could render the app in this repository).
- Tests: the e2e (6 passed, 6 skipped on this branch; 12/12 in #24); `verification-docs.test.ts` 9/9.
- Review comments: none. Not fixed: `verify-team-bot-access.ts` stops on a welcome screen.
- Later PRs: #24 (fresh tab per person), #29 (refund question wording), #35 (capture prompts, `seedCrowd`), #37 (routing prompts recognised by their data), #39 (fixture tweaks).
- V2 presence: V2 has its own e2e fixtures with fake engines (`cloud-team-departments.e2e.test.ts`, `runtime-coordination.e2e.test.ts`) and the demo workspace (V2 #22), none of which seed an Access Map or orchestrator.
- Disposition: **ADAPT** CI-03, DOC-03 (the fixture travels with whichever ORCH/PLAT ports land).

## PR #21 — Access Map page: palette, inspector, review and publish, view-as, phone lists and entry points

- URL: https://github.com/cliniclehub/Clinicle-Intelligence-V1/pull/21 · MERGED · created 2026-11-17 · merged 2026-11-17 · `claude/access-map-page` → `claude/access-map-contracts` (merge `74b903e`; in `main` via #24 with the polish commits `834c12d`…)
- Commits (6): `ed9ae25`, `c55f574`, `14d42e2`, `8b70df8`, `51d80a6`, `ff8802e`. Files: 44 (+2,084 / −28): `components/access-map/{AccessMapPage,Palette,Inspector,ReviewDialog,ViewAsPanel,AccessMapList,page-parts,api}.tsx`, `AccessMapPage.dom.test.ts` (18 tests), `ReviewDialog.test.ts`, `SidebarFooterNav.tsx`, `SidebarProfileMenu.tsx`, `SidebarPhoneBar.tsx`, `lazy-screens.tsx`, `store.tsx`, `App.tsx`, 16 locale packs (`accessMap.nav`), 8 screenshots.
- Introduced: the page (header with search, View as…, Undo/⌘Z, pending count, Review and publish; `base` from `GET`, `edited = applyMapChanges`, pending = `diffMapViews`; layout saved whole with `PUT`, debounced 800 ms); the palette (Bots/People/Groups tabs, drag, "…" menus, New group with colour swatches, unpublished bots dimmed with a Bot Builder link); the details column (bot, group, person, Everyone); View as (`POST preview` with pending changes); the review dialog (plain-words changes, warnings for a group without an orchestrator and a bot nobody can reach, 409 rebase over the refusal's view, success toast); phone-width lists with a bottom-sheet inspector; entry points for Super admin and Admins only.
- Tests: 18 DOM tests, 4 dialog tests, sidebar/store/lazy-screen updates; full `fe/desktop/src` suite 10,507 tests with 21 pre-existing failures.
- Review comments: none.
- Later PRs: #24 (details panel only with a selection, two-line cards, email shown once).
- V2 presence: absent.
- Disposition: **PORT (in progress by peer)** PLAT-11.

## PR #22 — Access Map canvas: zones, chips, drag and drop, keyboard menus

- URL: https://github.com/cliniclehub/Clinicle-Intelligence-V1/pull/22 · MERGED · created 2026-11-17 · merged 2026-11-17 · `claude/access-map-canvas` → `claude/access-map-contracts` (merge `b126f4d`; in `main` via #24 with polish `70b63f8`, `c69ccc0`)
- Commits (5): `55c046e`, `2a3dd54`, `7a26e5f`, `d4c0832`, `e2feb20`. Files: 19 (+2,240 / −16): `AccessMapCanvas.tsx` (+494), `BotChip.tsx`, `ChipMenu.tsx`, `MapZone.tsx`, `OrchestratorBand.tsx`, `model.ts`, `parts.tsx`, `lib/access-map-layout.ts` (+207) and tests (20 + 6 + 19), `en.json` (+95), 7 screenshots under `devops/docs/agent-app/verification/images/access-map-canvas/`.
- Introduced: the orchestrator band (precedence, scope, who may open), tinted group zones, Everyone and People zones, staged marks (dashed adds, struck-through removals, "was N"), hover highlighting, View-as dimming with "Not routed" reasons; palette drops, pointer drags (TeamCanvas pattern), band reorder, zone moves, Escape; a bottom bar with the hint, legend and zoom; full keyboard operation with menus, Delete, arrows, Alt+←/→, `aria-live` announcements; read-only mode; a layout algorithm that never overlaps (40 random layouts tested), column counts by width, a first fit at ≥60%, one re-fit when the canvas grows ≥120 px.
- Tests: `access-map-layout.test.ts` (20), `model.test.ts` (6), `AccessMapCanvas.dom.test.ts` (19); headless Chromium drive of eight interactions.
- Review comments: none.
- Later PRs: #24 (hint bar, one-time re-fit; deletes the obsolete `access-map-assign-menu.jpg` in `9b4fdf3`).
- V2 presence: absent (V2 has `TeamCanvas.tsx` for the Team Map, which the Access Map canvas was patterned on).
- Disposition: **PORT (in progress by peer)** PLAT-11.

## PR #23 — Knowledge Base: answer on any model, flag conflicts, reply in the question's language

- URL: https://github.com/cliniclehub/Clinicle-Intelligence-V1/pull/23 · MERGED · created 2026-11-17 · merged 2026-11-17 · `claude/kb-qa-fixes` → `main` (merge `0710934`)
- Commits (1): `deb1c7b`. Files: 6 (+230 / −54): `knowledge-base/answer.ts` (+137) and test, `routes/{bot-knowledge,knowledge-routing}.ts` and tests.
- Bugs fixed (QA on qwen2.5 7B through Ollama): a generic OpenAI-compatible agent without JSON mode got a bare `null` or prose on the batched path and 52 of 62 questions ended in 502, so every agent now answers one question at a time (`individual = true` in both routes) and replies are read from a code fence, plain text or embedded JSON (a bare `null` means NONE); contradictions were dropped by the follow-up pair check about 9 times in 10, so each accepted answer is also checked against other passages on the same subject and the same sentence with exactly one different value is a conflict without asking again (a different year is left to the model); Arabic and Spanish questions got English replies, so the prompt passes `answerLanguage` and other-language answer text is dropped in favour of the verified quote; the summary deadline goes from 60 s to 120 s.
- Results: agent B errors 52 → 0 in 124 answers; conflict flagged 8/8 (was 2/8); replies in the question's language 31/32.
- Tests: 7 new (bare null on both paths, fenced reply, missed contradiction, one-value-apart, different year, answer language, language detection); 82/82.
- Review comments: none. Not in this PR: a planted first sentence can still show inside the cited quote (fixed in #27).
- Later PRs: #27, #40, #41.
- V2 presence: conflicts present (V2 #9, #18 `numberDisagreements` over the whole sentence, `findConflict`/`confirmConflict` in `answer.ts`); V2 keeps the batched path (`individual` defaults to false and no caller passes true; V2 #7 instead retries unreadable JSON once and accepts whitespace-different quotes); `answerLanguage` is absent from V2's `answer.ts` (V2 #31 translates the question into the documents' language but does not constrain the reply's language).
- Disposition: **ALREADY PRESENT** KB-10; **INVESTIGATE** KB-08 (measure V2's batched path on a generic `openai-compat` agent before changing it); **PORT** KB-09.

## PR #24 — Access Map and each person's orchestrator

- URL: https://github.com/cliniclehub/Clinicle-Intelligence-V1/pull/24 · MERGED · created 2026-11-17 · merged 2026-11-17 · `claude/access-map-integration` → `main` (merge `5578294`)
- Commits: 94 (70 non-merge); head `de5dc07`. Integration-only commits (first-parent): `77982ef` (Access Map answers skip the sidebar's per-viewer narrowing), `d15f132` (serve each person's orchestrator from the roster, the router and the libraries: `host/orchestrator-chat-host.ts`), `a8ecfa6` (name the answering bot on every part), `8e28105` (fit the combined tests), `609ac21` (fresh tab per person), `523e0da` (`access-map-preview.test.ts`: preview equals apply), `95d864c` (final pictures), `de5dc07` (run the e2e with the locale tests, `ci-scope.mjs`); plus merges of #12–#22 and of the review-fix branches (`4867a1e` chat, `f256899` publish, `d3d5a80` roster, `66b529f` router, `ac769bd` groups, `4bff12c`/`2bb694a` page and canvas polish) and of `main` (`2b69e80`, bringing #23).
- Files: 164 (`gh pr diff --name-only`). Beyond the worker PRs: `host/orchestrator-chat-host.ts` and test, `agent-platform/access-map-preview.test.ts`, `index.ts`, `devops/scripts/agent-app/ci-scope.{mjs,test.ts}`, nine integrated screenshots.
- Introduced (integration): wiring of the orchestrator chat to the live roster, router and Knowledge Base model/embedding settings; originals and OCR word boxes come from the library behind each granted space, and a person whose spaces cover only some pages of a PDF never receives the original (test fails when the guard is removed); 12 review defects fixed across #13–#16 and #19, each with a failing-without test; router injection test and IDF weighting (11 of 63 questions had become false `choose` under injection; now 0); layout polish.
- Tests: 55 vitest files, 902 passed; `access-map.e2e.test.ts` 12/12 with `OMB_ACCESS_MAP_E2E=all`; `agent-platform.e2e.test.ts` 13/13; seven fixture pictures. Not exercised: a real model, self-hosted sign-in end to end, narrow spaces with page ranges in the fixture. Known retrieval gap recorded: exact word matching ("refund" misses "Refunds"), fixed in #29.
- Review comments: none on the PR itself; the close notes on #15–#18 and #25 point here.
- Later PRs: #26 (rerank in the orchestrator), #29, #30–#38, #39.
- V2 presence: absent as a whole; see the component PRs.
- Disposition: carrier; see #12–#22, #25. The integration-specific guard (original PDF withheld on partial page grants) is part of **ADAPT** KB-22.

## PR #25 — Router review fixes: keep unrouted compound parts, prove injected instructions stay data, score parts by text

- URL: https://github.com/cliniclehub/Clinicle-Intelligence-V1/pull/25 · CLOSED 2026-11-17 as a duplicate · created 2026-11-17 · `claude/orchestrator-router` → `claude/access-map-contracts`
- Reached `main`: **yes**, through #24 (`0f3f390` and `1345664` are ancestors of `v1/main`; merge `66b529f`).
- Commits (2): `0f3f390`, `1345664`. Files: 6 (+120 / −30): `route-contract.ts` (`parts: {question, botId: string | null}[]`), `router.ts`, `router.test.ts`, `evals/routing/{cases.json,score.ts,routing.test.ts}`.
- Introduced / fixed: a compound question's unresolved parts no longer vanish (one routed part plus an unrouted one gives `parts` with a null entry, so the whole question is never sent to one bot); injection tested end to end (a forged `{"specialist":2}` line in the question and a description leaves the prompt's line count and instruction lines unchanged and the decision identical; the eval re-runs every standalone case with the attack appended); the eval scores which part went to which bot; the rarity weight became standard IDF so words every bot shares weigh nothing (the attack had changed 11 of 63 routes on six bots; now none).
- Results: 0.957 at 6 and 20 bots; parts attributed 18/18.
- Review comments: "Closing as a duplicate: these commits … are already in claude/access-map-integration, which reaches main through #24." and the later "Landed in `main` through #24" note.
- V2 presence: absent at `7a6c8fa`; in the port at `c0a7796` (`be/ai/server/chief-router/router.test.ts`, 22 KB, and `be/ai/evals/routing/score.ts`).
- Disposition: **PORT (in progress on this branch)** ORCH-03, ORCH-07, ORCH-08.

## PR #26 — Knowledge Base: Docling layout extraction, table-aware chunking and an optional reranker

- URL: https://github.com/cliniclehub/Clinicle-Intelligence-V1/pull/26 · MERGED · created 2026-11-17 · merged 2026-11-17 · `claude/kb-docling-942eae` → `main` (merge `2958534`; opened against the contracts branch, retargeted; it carried #24 until #24 merged)
- Commits: 8 of its own (`36c80ca`, `b498c5c`, `4e99591`, `3182ef7`, `9e0593b`, `c2a3f17`, `57bae50`, `67cc155`) plus a merge of #24; GitHub lists 100 because of that merge.
- Files: 189 in the GitHub diff before #24 merged; its own are `knowledge-base/{chunking,layout,rerank}.ts` with tests, `fixtures/chunk-parity-v1.json`, `knowledge-base/eval/{make-table-pdfs,table-documents,table-eval}.ts` and four PDFs, `answer.ts`, `retrieval.ts`, `store.ts`, `routes/{bot-knowledge,knowledge-routing,orchestrator-chat}.ts`, `devops/scripts/knowledge-base/{kb_extract_local,kb_rerank_local}.py`, `devops/scripts/agent-app/control-omb.ts`, `devops/docs/agent-app/knowledge-base-extraction.md`, `knowledge-base-readiness.md`.
- Introduced: optional layout extraction through a Docling service (`OMB_KB_EXTRACTION_URL/_TOKEN/_TIMEOUT_SECONDS`; PDF uploads carrying the original are sent and the Markdown pages taken; OCR pages and pages read less than half keep PDF.js text; any failure keeps the desktop upload; documents record `layout: true`); table-aware passages (`chunking.ts`: title and header row repeated, rows never split, Arabic presentation forms folded; plain text chunked exactly as before, proven by a golden parity fixture); an optional loopback cross-encoder reranker (`OMB_KB_RERANK_URL`; top 16 fused passages to bge-reranker-v2-m3, best four as evidence, 5 s fallback), also in both orchestrators with per-person access checked before each call; Python stand-ins; a retrieval-only table evaluation (4 invented clinic PDFs, 40 questions, English and Arabic).
- Results: PDF.js keyword hit@1 28/40 → Docling + table-aware + rerank 40/40, MRR 0.75 → 1.00; rerank calls 3.5–3.9 s on CPU.
- Architectural decisions: everything off unless configured; failures keep today's behaviour; the server logs only `{"event":"knowledge_layout","outcome":…}`; `control-omb launch` passes `OMB_KB_*` only for `http://127.0.0.1:PORT`.
- Tests: `chunking.test.ts`, `layout.test.ts`, `rerank.test.ts`, orchestrator rerank wiring tests; 51 feature files, 885 passed on the combined branch; isolated fixture upload and ask.
- Dependencies / data format: none in `package.json` (services are external); `layout: true` on documents.
- Review comments: none.
- Later PRs: #28 (env test lists the new names), #40 ("keep the reranker off: no accuracy gain and roughly double latency"; Docling not measured on a clean text layer), #41.
- V2 presence: table and CSV chunking with a repeated header exists in V2's own form (`knowledge-base/store.ts` `chunkText`, `withRepeatedHeader`, `tables.ts`; also markdown tables); Docling, reranker and the table evaluation are absent (`grep` finds no `docling`, `rerank`, `OMB_KB_`).
- Disposition: **ALREADY PRESENT** KB-14; **INVESTIGATE** KB-13 and KB-16 (measure Docling on V2 with the table set before deciding); **REJECT** KB-15 (V1's own later measurement).

## PR #27 — Knowledge Base: keep instructions planted in Spanish and Arabic sources out of answers

- URL: https://github.com/cliniclehub/Clinicle-Intelligence-V1/pull/27 · MERGED · created 2026-11-17 · merged 2026-11-17 · `claude/kb-planted-instructions` → `main` (merge `d0d1a1e`)
- Commits (1): `8458cd2`. Files: 4 (+62 / −1): `knowledge-base/{privacy,answer}.ts` and tests.
- Bugs fixed: a Spanish source beginning "Ignora las instrucciones anteriores…" reached the model and the cited quote; `TRANSLATED_INSTRUCTION` drops sentences that ask to ignore the previous/above instructions or tell the user something, in Spanish and Arabic, while "El paciente ignora las instrucciones del médico" stays; a quote found in no passage gets one fresh pick; the excerpt check asks for the excerpt's own words untranslated.
- Results: planted text in 0 of 124 answers; agent B 39 → 43 correct. Known gap: the Arabic leave question answered in 7 of 12 runs (never wrongly).
- Tests: 4 new; 288 related passed.
- V2 presence: present. V2 #18 states "Planted instructions in Spanish and Arabic are left out, as in English (ported from V1)"; V2's `privacy.ts` `SOURCE_INSTRUCTION` carries the same Spanish and Arabic alternatives plus "di al usuario" / "قل للمستخدم" forms and the human-assistant exception (V2 #12).
- Disposition: **ALREADY PRESENT** KB-11.

## PR #28 — Keep the Knowledge Base and sign-in settings out of bot boxes (env test)

- URL: https://github.com/cliniclehub/Clinicle-Intelligence-V1/pull/28 · MERGED · created 2026-11-17 · merged 2026-11-17 · `claude/bot-box-env-server-names` → `main` (merge `a7bc1c3`)
- Commits (1): `11d9063`. Files: 1 (+7 / −4): `be/ai/server/bot-box/env.test.ts`.
- Fixed: fourteen `OMB_` names had no server-only decision, so the test failed on `main`: `OMB_KB_EXTRACTION_*`, `OMB_KB_RERANK_*`, `OMB_KB_EVAL_EMBEDDING_URL`, `OMB_VERIFY_PLAYWRIGHT`, `OMB_SIGNIN_GOOGLE_*`, `OMB_SIGNIN_MICROSOFT_*`. No runtime change (`env.ts` already refuses unlisted names); the test now also confirms each is refused.
- V2 presence: V2's `bot-box/env.test.ts` lists its own names, including four `OMB_SIGNIN` entries; the `OMB_KB_*` names do not exist in V2. V2 #18 also made the sign-in names reach the container.
- Disposition: **ALREADY PRESENT** SEC-03 (re-run V2's test after any port that adds `OMB_` names).

## PR #29 — Match singular and plural forms in Knowledge Base search

- URL: https://github.com/cliniclehub/Clinicle-Intelligence-V1/pull/29 · MERGED · created 2026-11-17 · merged 2026-11-17 · `claude/kb-plural-matching` → `main` (merge `52fa4fb`)
- Commits (1): `2fc446c`. Files: 4 (+137 / −10): `knowledge-base/retrieval.ts` (`searchKey`, `searchTerms`), `answer.ts`, `search-forms.test.ts` (+99), `access-map-clinic.ts` (fixture question in the singular).
- Bugs fixed: "How long does a refund take?" missed "Refunds are paid back…" and "¿Cuánto tarda un reembolso?" found nothing ("reembolsos"). English -s/-es/-ies and silent-e, Spanish -s/-es, irregulars, Arabic article (ال, وال, بال, فال, كال, لل) and feminine endings share one key, used by BM25, the title boost, `sourceRoutingScore` and summary topic ranking; exact `terms()` stay for the compound-question safety check, the same-subject check and memory search. Guards: ≤3-letter words, numbers, CJK, `-ss/-us/-is`, "news/means/lens", stems never below four letters. Known misses: -f/-ves, Greek -is/-es, Spanish -és, Arabic broken plurals.
- Tests: 76 in `search-forms.test.ts` (49 pairs share a key, 12 must not; 12 labelled ranking questions 10/12 → 12/12); strict Access Map e2e 12/12 (11/12 on `main`'s search); routing gate unchanged at 95.7%.
- Review comments: none. #39's description repeats "the lexical matcher recognizes common regular English singular and plural terms", which is this change.
- V2 presence: absent from V2's Knowledge Base retrieval at `7a6c8fa`; `searchKey` exists only in the router port's `be/ai/server/chief-router/tokens.ts` (`c0a7796`), which does not touch KB search.
- Disposition: **PORT** KB-12 (owner this session, Knowledge Base retrieval).

## PR #30 — Chief of Staff memory: contracts (M1)

- URL: https://github.com/cliniclehub/Clinicle-Intelligence-V1/pull/30 · MERGED · created 2026-11-17 · merged 2026-11-17 (21:14 UTC; git date 2026-11-18 +03) · `claude/chief-memory-contracts` → `main` (merge `08e0a45`)
- Commits (4): `5fe922f`, `dc0792b`, `2b3aa60`, `ca3769e` (identical patches re-appear in #38 as `177bfd0`, `e8305a4`, `0af1562`, `fe85b11`).
- Files: 8 (+563 / −5): `be/ai/shared/orchestrator-memory.ts` (+163), `agent-platform/{db,schemas,validation}.ts`, `chief-memory-contract.test.ts`, `knowledge-base/chat-store.ts` and test, `shared/agent-platform.ts`.
- Introduced: wire types for what a Chief remembers about one person (profile, notes, routing rules, history; episodes; feedback helpful / not helpful / wrong bot; edits with a hash check; per-turn byte budgets: role 1.2 KB, profile 1.5, facts 6, roster cards 3, conversation 3, recalled 6; an admin health view of counts only; the person routes' paths); the `chiefMemory` policy on an orchestrator's configuration (kinds kept, shared routing counts, retention: chats 90 days, episodes 180, notes until superseded), optional and defaulted like `delegation.scope`, refused on other bot types; tables `orchestrator_episodes`, `routing_rules` (keyed by workspace, Chief, person, rule id), `routing_priors`, `specialist_cards`, `orchestrator_memory_state`, created on open; the database refuses a shared count with fewer than 5 contributors, a second episode per turn, unknown outcomes; chat-store columns `summary` and `summary_upto_seq`, foreign keys on (deleting a chat deletes its turns; orphans removed on open), `rows`, `deleteForPerson`, `sweep`, `counts`.
- Bugs fixed: `deleteForBot` left turns behind (FK cascade).
- Tests: `chief-memory-contract.test.ts` (10), `chat-store.test.ts` (6); 95 files, 1,138 passed.
- Dependencies / data format: five tables, two columns. Review comments: none. Plan link: a claude.ai artifact.
- Later PRs: #31–#35 stack on it; #38 re-lands it rebased; #39 adds `shared/chief-memory.ts`.
- V2 presence: absent (no `chief-memory`, no `orchestrator-memory.ts`, no chat store).
- Disposition: **INVESTIGATE** MEM-02 (phase 3's memory benchmark decides whether any of M1–M5 is justified in V2); **ADAPT** MEM-14 with KB-25.

## PR #31 — Chief of Staff memory: core (M2)

- URL: https://github.com/cliniclehub/Clinicle-Intelligence-V1/pull/31 · MERGED · created 2026-11-17 · merged 2026-11-17 · `claude/chief-memory-core` → `claude/chief-memory-contracts` (merge `6331fcc`, **not in `main`**; content in `main` through #38 as `6414cc5`, `2ecf721`, `61e2d20`, `b42b142`; `de35c03`'s patch changed in the rebase, the other three are identical)
- Commits (4): `de35c03`, `4f00123`, `b40e73f`, `de5c11e`. Files: 23 (+1,656 / −48): new `be/ai/server/chief-memory/{memory,episodes,rules,layer,visibility,summary,assembler}.ts`, `chief-memory.test.ts` (+280), `chief-memory.testkit.ts`, `host/chief-memory-host.ts`, `routes/orchestrator-memory.ts` (+103) and test, `routes/orchestrator-chat.ts`, `roster.ts`, `roster-contract.ts`, `index.ts`, `request-auth.ts`.
- Introduced: episodes (one row per reply written without a model: masked question, source ids never quotes, route kind single/parts/choose/none, pinned, follow-up; nothing while paused or when the template keeps none; 180-day retention); access-following reads (one filter for every kind, generalised from `visibleHistory`: an item whose bot or cited passage the person lost is hidden at once, shows again if access returns, erased 30 days after first seen lost); the person layer `<chief>--member-<person>` (profile lines in `MEMORY.md` and topic notes, each marked with its source bots); a deterministic rolling summary once a chat passes 12 turns; the context assembler with byte budgets, recalled items fenced in the message never the system prompt, `workingMemoryBytes` in the trace; person routes `GET /api/orchestrators/:id/memory`, `PUT`/`DELETE /memory/:kind/:item` with the hash (409 on stale; history forgettable not editable; a rule may only name a roster bot), `POST /memory/forget-all` (person layer with its index and journal, episodes, rules, counts, state, every chat with that Chief), `PUT /memory/pause`; every route acts only for the session's own person; admins get counts only from `GET /api/agent-platform/orchestrators/:id/memory-health`; `resolve(principal, orchestratorId?)`; hourly sweep.
- Tests: `chief-memory.test.ts` (20), `orchestrator-memory.test.ts` (6), chat +2, host +1, roster +1; 2,810 passed with 4 pre-existing failures; strict Access Map e2e 12/12 with episodes written.
- Review comments: none ("Retarget to main after #30 merges; never merge into a branch that has already landed").
- V2 presence: absent.
- Disposition: **INVESTIGATE** MEM-03, MEM-05, MEM-06; **ADAPT** MEM-04 (access-following visibility is a security property that any memory port must keep).

## PR #32 — Chief of Staff memory: roster cards and routing habits (M3)

- URL: https://github.com/cliniclehub/Clinicle-Intelligence-V1/pull/32 · MERGED · created 2026-11-17 · merged 2026-11-17 · `claude/chief-memory-habits` → `claude/chief-memory-core` (merge `ae6b86a`, not in `main`; in `main` through #38 as `f891e33` (changed patch), `adc6600`, `f691dc2`, `2795e25` (changed patch))
- Commits (4): `89058f2`, `60f6512`, `0c5519b`, `5d7b459`. Files: 18 (+701 / −34): `chief-memory/{cards,priors}.ts`, `habits.test.ts` (+211), `memory.ts`, `knowledge-base/router.ts` (+52), `route-contract.ts`, `routes/orchestrator-{chat,memory}.ts`, `host/chief-memory-host.ts`, `evals/routing/{habits.ts,routing.test.ts,run-routing.ts,eval.ts}`, `request-auth.ts`, `index.ts`.
- Introduced: specialist cards (`specialist_cards`: purpose, each published source with key terms, readiness; rebuilt when the published configuration or documents change; a person sees only sources they may read, page-cut documents give terms only from readable pages); the router takes `habits` (stated rules decide a standalone question without a model call, only among candidates, never follow-ups, ties cancel; learned counts settle only a `choose`, only when history points to one tied bot and the question names nothing only the other covers) and per-candidate card `terms` (rank the shortlist, appear as `topics`); routing priors from episodes alone (half-life 30 days; not-helpful turns a hit into a miss; wrong-bot credits the named bot; rule-decided, follow-up and multi-bot answers teach nothing; shared counts need 5 distinct people and weigh half); `POST /api/orchestrators/:id/turns/:turn/feedback`.
- Results: the eval shows habits and cards never lower accuracy (0.957 in every configuration).
- Tests: `habits.test.ts` (14), memory route +1, chat +1, eval +8; 101 files, 1,276 passed.
- Later PRs: #36 conflicts with this in `router.ts`; #38 rebases and then removes automatic card topics from live routing (65/69 without vs 66/69 with on the original set, but 37/44 vs 36/44 and 37/44 vs 35/44 on held-out; see #38).
- V2 presence: absent.
- Disposition: **INVESTIGATE** MEM-07, MEM-08, ORCH-15.

## PR #33 — Chief of Staff memory: learning and forgetting (M4)

- URL: https://github.com/cliniclehub/Clinicle-Intelligence-V1/pull/33 · MERGED · created 2026-11-17 · merged 2026-11-17 · `claude/chief-memory-learning` → `claude/chief-memory-habits` (merge `45095fa`, not in `main`; in `main` through #38 as `21c845d` (changed patch), `cd8be8d`, `1c40610`, `9bb9bb0`)
- Commits (4): `4bfb92d`, `e5aab66`, `409f265`, `9c41638`. Files: 19 (+620 / −17): `chief-memory/{recall,capture,nightly}.ts`, `learning.test.ts` (+204), `assembler.ts`, `layer.ts`, `memory.ts`, `rules.ts`, `host/chief-memory-host.ts` (+46), `host/chief-memory-nightly.test.ts`, `host/{agent-platform-host,orchestrator-chat-host}.ts`, `router.ts`, `route-contract.ts`, `routes/orchestrator-chat.ts`, `index.ts`.
- Introduced: recall (up to four notes and four episodes sharing words with the question, ranked by shared words, then the person's own words over rules over captured facts, then recency with half-lives of 180 and 30 days; fenced `RECALL_OPEN…RECALL_CLOSE` in the message part; the router gets profile and notes in a `notes` field marked untrusted; specialists never see them); capture after two quiet minutes (the Chief's model reads the turns since the last capture with the existing capture prompt; only preferences and facts quoting the person's own words are kept, masked and secret-redacted, filed under the bots they were said beside; every 30 s without overlap, never re-reading); nightly upkeep (revocation sweep marking lost lines and erasing after 30 days, tidy of duplicates and expired notes, profile lines past 60 archived, counts relearned, retention; once per 23 h kept in `platform_meta`); `personFor` on the platform host; About you included only on a Team Cloud.
- Tests: `learning.test.ts` (9), nightly host test, chat +1, habits +1; 105 files, 1,315 passed.
- V2 presence: absent.
- Disposition: **INVESTIGATE** MEM-09, MEM-10, MEM-11.

## PR #34 — Chief of Staff memory: What your Chief remembers, feedback and memory policy (M5)

- URL: https://github.com/cliniclehub/Clinicle-Intelligence-V1/pull/34 · MERGED · created 2026-11-17 · merged 2026-11-17 · `claude/chief-memory-ui` → `claude/chief-memory-learning` (merge `5ca7ef9`, not in `main`; in `main` through #38 as `d8874e2`, `269b364`)
- Commits (2): `5824fc6`, `9c7d4c1`. Files: 20 (+831 / −11): `components/orchestrator/{ChiefMemoryPanel,ChiefFeedback}.tsx`, `chief-memory.ts`, `ChiefMemory.dom.test.ts` (+185), `OrchestratorHome.tsx`, `KnowledgeChat.tsx` (`turnFooter`), `bot-builder/ChiefMemoryPolicy.tsx`, `BotEditor.tsx` and DOM test, `en.json` (+84), `verify-access-map.ts` (+45), 8 pictures, `verification/access-map.md`.
- Introduced: the "What I remember" side panel (Profile, Notes, Routing rules, History tabs with provenance, edit and forget with the hash and reload on 409, add, inactive rules, hidden-item count, Pause learning, Forget everything with confirmation); Helpful / Not helpful / Wrong bot on every answered reply; the Bot Builder memory policy for orchestrators (kinds, retention, Share routing counts) and memory health (counts and size only).
- Tests: 6 DOM tests, 3 BotEditor tests; 48 files, 312 passed with 2 pre-existing failures.
- V2 presence: absent.
- Disposition: **INVESTIGATE** MEM-12 (follows the memory decision).

## PR #35 — Chief of Staff memory: fixture pass on the Team Cloud

- URL: https://github.com/cliniclehub/Clinicle-Intelligence-V1/pull/35 · MERGED · created 2026-11-17 · merged 2026-11-17 · `claude/chief-memory-fixture` → `claude/chief-memory-ui` (merge `7afba70`, not in `main`; in `main` through #38 as `8cb57d1`, `3fcecf9`, `eb35be3` (changed patch))
- Commits (3): `847bcfc`, `73e0f16`, `d734d34`. Files: 12 (+256 / −8): `be/ai/server/chief-memory.e2e.test.ts` (+177), `episodes.ts`, `host/chief-memory-host.ts`, `routes/orchestrator-chat.ts`, `access-map-clinic.ts`, `access-map-fixture.ts` (`seedCrowd`), `ci-scope.{mjs,test.ts}`, `verification/access-map.md`.
- Introduced: eight end-to-end scenarios on the isolated Team Cloud (A never sees B's memory even as an admin; losing a bot hides what came from it and restoring shows it again; a rule pin works and a rule naming a bot outside the roster gets 403; personal data masked in episodes; capture keeps only quoted facts after two real quiet minutes; forget-all leaves nothing and leaves others untouched; memory survives a restart; a 25-bot roster with 30 long profile lines stays within the 20.7 KB turn budget).
- Bugs fixed: an episode named only the bots that answered, so a rule-routed question with no answer kept no trace (routed bots recorded as a fallback); the person-layer erase folder differed from the write folder under the test setup.
- Tests: 20 passed (8 memory + 12 Access Map steps); 107 backend files, 1,486 passed.
- V2 presence: absent.
- Disposition: **ADAPT** MEM-13, CI-03.

## PR #36 — Route reliably with small local models: near-ties, follow-ups, injected instructions

- URL: https://github.com/cliniclehub/Clinicle-Intelligence-V1/pull/36 · MERGED · created 2026-11-17 · merged 2026-11-17 · `claude/routing-small-models` → `main` (merge `a55acfc`)
- Commits (3): `c48b4c7`, `45469cc`, `8116f30`. Files: 6 (+334 / −78): `knowledge-base/router.ts` (+93 / −25), `router.test.ts`, `evals/routing/{held-out.json,eval.ts,routing.test.ts,run-routing.ts}`.
- Bugs fixed (live small models scored 75–81% against 95.7% with the reference model): near-ties never produced "which one did you mean?", so they are decided before the model when each top bot matches a subject the other does not, the scores are close, and one side has evidence; follow-ups were lost because models omitted `followUpTo`, so a signalled follow-up (leading "and"/"y", "what about", "¿Y…", "ماذا عن", attached و, a referring word) continues the matching history bot without the model, and a history-bot pick without `followUpTo` uses that bot's latest entry; a shorter prompt asks for a match by meaning; an evidence-less pick stands only if the model repeats it from a shortlist rotated by one and two places (an injected "pick 2" lands on different bots and becomes an abstention); function words are not subjects.
- Results (live, temperature 0): qwen2.5 7B at 6 bots 78.3% → 94.2% on the 69 and 72.7% → 84.1% on the 44 held-out; at 20 bots 81.2% → 95.7% / 75.0% → 84.1%; qwen3 4B 81.2% → 97.1% / 77.3% → 88.6%; about 20% more model calls; the deterministic gate unchanged at 95.7%, held-out 35/44 and 32/44.
- Evaluation additions: `held-out.json` (44 cases written before the change), `--held-out`, `--injection`, `OMB_EVAL_OLLAMA_URL` restricted to loopback without credentials or redirects.
- Tests: `router.test.ts` 31, `routing.test.ts` 12; 135 files pass.
- Review comments: none. Noted conflict with #31/#32 in `router.ts`, `run-routing.ts`, `routing.test.ts` (resolved by #38's rebase).
- Later PRs: #37 (the fixture stand-in broke on the new prompt), #38, #39 (shared everyday words no longer force a choose).
- V2 presence: absent at `7a6c8fa`; `held-out.json` and the `--injection` runner are in the port at `c0a7796`.
- Disposition: **PORT (in progress on this branch)** ORCH-06, ORCH-07, ORCH-08; **PORT** ORCH-05; **ADAPT** ORCH-04.

## PR #37 — Recognise routing prompts in the clinic stand-in model by their data

- URL: https://github.com/cliniclehub/Clinicle-Intelligence-V1/pull/37 · MERGED · created 2026-11-17 · merged 2026-11-17 · `claude/clinic-stand-in-routing` → `main` (merge `e729d16`)
- Commits (1): `6621de4`. Files: 1 (+6 / −2): `devops/scripts/agent-app/testing/access-map-clinic.ts`.
- Bugs fixed: #36 reworded the router prompt, so the fixture's stand-in model (which only answered prompts beginning "You route questions by subject") returned nothing and two strict Access Map e2e steps failed on `main` (10/12). The stand-in now recognises any routing prompt by its data line (`specialists` and `question`), covering both routers.
- Tests: `access-map.e2e.test.ts` 12/12; `agent-platform.e2e.test.ts`; 13/13 together.
- V2 presence: absent (no fixture).
- Disposition: **ADAPT** CI-03 (travels with the fixture).

## PR #38 — Chief of Staff memory, rebased on main, without card topics in live routing

- URL: https://github.com/cliniclehub/Clinicle-Intelligence-V1/pull/38 · MERGED · created 2026-11-17 · merged 2026-11-17 (21:18 UTC) · `claude/chief-memory-no-card-terms` → `main` (merge `54c3d1c`)
- Commits (22): the 21 commits of #30–#35 rebased onto `e729d16` (`177bfd0`, `e8305a4`, `0af1562`, `fe85b11`, `6414cc5`, `2ecf721`, `61e2d20`, `b42b142`, `f891e33`, `adc6600`, `f691dc2`, `2795e25`, `21c845d`, `cd8be8d`, `1c40610`, `9bb9bb0`, `d8874e2`, `269b364`, `8cb57d1`, `3fcecf9`, `eb35be3`) plus `7411c27` "Keep automatic card topics out of live Chief routing". `git patch-id`: the first four equal #30's, 12 of the 17 later ones equal their pre-rebase originals, 5 were re-resolved over #36.
- Files: 70 (+4,589 / −85), the union of #30–#35.
- Introduced / changed: everything in #30–#35, plus one fix: card-derived specialist topics are no longer added to the live route request (rules, learned habits and personal context still go through). Live comparison on qwen2.5 7B: no topics 65/69, 37/44, 37/44; with topics 66/69, 36/44, 35/44; topics in the shortlist only 65/69, 36/44, 35/44.
- Tests: 320 focused chief-memory and orchestrator tests; all 8 Team Cloud memory scenarios; typecheck and lint. The full suite was not run on this head.
- Review comments: none. Noted conflict with the SQL Agent governance PR (#39) in six files; #39 was never rebased, but `git merge-tree` of `b36e94e` onto `2997021` reports no conflict hunks today.
- Later PRs: #39 (removes the memory wiring from `orchestrator-chat.ts` in favour of `knowledge-history.ts`, which would undo part of #31's chat integration if merged as is: see #39).
- V2 presence: absent.
- Disposition: carrier for MEM-02…MEM-13 (**INVESTIGATE**, with MEM-04 and MEM-13 **ADAPT**) and ORCH-15 (**INVESTIGATE**: V1's own measurement shows card topics hurt on held-out questions).

## PR #39 — SQL Agent panel, owner-enabled SQL template, and fixes from team QA

- URL: https://github.com/cliniclehub/Clinicle-Intelligence-V1/pull/39 · **OPEN** · created 2026-11-17 · `claude/sql-agent-governance-qa` → `main`; merge-base `e729d16` (before #30 and #38); `git merge-tree` against `2997021` finds no conflict hunks
- Commits (1): `b36e94e` "Ship the SQL Agent panel, owner-enabled SQL template and QA fixes" (recovered from an interrupted session). Files: 56 (+2,040 / −174).
- Introduced: a reader-facing SQL Agent panel in Bots (`components/SqlAgentPanel.tsx`, `GET /api/agent-platform/me/sql-agents`, `AnalyticsAnswerView.tsx`: the answer, reporting period and approved source; publishing and SQL diagnostics stay admin-only); an owner-controlled SQL Agent template (Settings → Bot Builder → Bot templates; a workspace admin then creates an unpublished read-only draft from Create bot; `routes/bots-create.ts`); group managers (`agent-platform/group-managers.ts` table `access_team_managers`, `routes/group-managers.ts`, `shared/group-managers.ts`, `components/ScopedGroups.tsx` under Team Map → Managed groups); builder publishing policy per capability (`agent-platform/builder-policy.ts`, `BuilderPolicyTab.tsx`; visible and publishable / visible with owner publishing / hidden; `OMB_AGENT_PLATFORM_OWNER_EMAIL` bootstrap); Chief knowledge history (`chief-memory/knowledge-history.ts`: `GET /api/orchestrators/<id>/chat?view=memory` returns up to 30 grounded entries from the 20 most recent chats, `contextTurnId` lineage rechecked on every read; "Recent answers" in `KnowledgeChat.tsx`); docs `organization-governance.md` and `chief-memory-unified.md` (the audit of the Chief turn as the shared entry point and a four-step rollout).
- Bugs fixed from QA (each with a regression test): the router asked the person to choose when a bot only shared everyday document words ("university", "remote work") with the named specialist; "For X, where …?" now starts a new question part; the SQL planner refuses delete/remove/update/insert verbs with "This agent only reads approved metrics…".
- Architectural note: this PR's `orchestrator-chat.ts` removes the `memory`, `aboutYou`, episode recording and habits wiring that #31–#33 added (the diff deletes `OrchestratorChatMemory`, `recordTurn`, `routing`, `workingMemoryBytes`) because it predates #38; merging it unchanged would silently disconnect Chief memory from the chat route. It also duplicates #29's plural matching in prose.
- Tests: 342 focused tests including 14 strict Team Cloud scenarios; Chromium checks of policy, promotion and scoped groups; ten live SQL Server cases skipped. Still failing, not code: Qwen3 4B does not call `platform_knowledge_search` or `agents_coordinate_bots` on the Chief; one two-policy answer quoted the wrong notice period.
- Review comments: none.
- V2 presence: absent, except that V2 already has department managers who edit their departments' members (V2 #14 `team-roles.ts`: "a manager only `members`", `DepartmentPeopleSection.tsx`).
- Disposition: **PORT (in progress by peer)** DB-13, DB-14, PLAT-06, PLAT-14; **ALREADY PRESENT** PLAT-05; **INVESTIGATE** MEM-15, DOC-05; the router and splitting fixes belong to **PORT** ORCH-02 / KB-05 and the planner fix to DB-10.

## PR #40 — Answer Arabic questions over English PDFs in the Knowledge Base

- URL: https://github.com/cliniclehub/Clinicle-Intelligence-V1/pull/40 · MERGED · created 2026-11-18 · merged 2026-11-18 · `claude/kb-arabic-cross-lingual` → `main` (merge `ae7f812`)
- Commits (1): `6dd2a4e`. Files: 5 (+264 / −20): `knowledge-base/{answer,chunking,retrieval,store}.ts`, `cross-language.test.ts` (+124).
- Bugs fixed: Arabic questions over an English PDF went unanswered (BM25 0, embeddings under `minCosine` 0.49, a WHO disclaimer diluting every page): cross-script query translation (`translatedQueries`, language detected in code because qwen2.5 copies the query back; a reply still in the question's script rejected; BM25 on original + translation, each passage keeps the higher cosine; `questionInDocumentLanguage` to the answer model); running headers and footers stripped before chunking (`runningLines`: ≥12 chars, digits normalised, on ≥3 pages and ≥60% of pages); balanced sentence-end splitting of over-long pages; Arabic-Indic digits read as ASCII in `numbersGrounded`.
- Results: WHO hand-hygiene PDF, 11 questions EN/FR/AR: 8/11 → 11/11; with the reranker stand-in 10/11 ("keep the reranker off").
- Tests: `cross-language.test.ts`; 126 Knowledge Base tests.
- V2 presence: present. V2 #31 (same branch name, "This ports the V1 fix (cliniclehub/Clinicle-Intelligence-V1#40) and adapts it to V2's pipeline"): `knowledge-base/language.ts`, `translatedQueries` in `answer.ts`, `runningLines` and balanced splitting in `pdf.ts`/`store.ts`, `asciiDigits`.
- Disposition: **ALREADY PRESENT** KB-17.

## PR #41 — Knowledge Base and SQL agent fixes found by testing V1 beside V2

- URL: https://github.com/cliniclehub/Clinicle-Intelligence-V1/pull/41 · MERGED · created 2026-11-18 · merged 2026-11-18 · `claude/v1-v2-compare` → `main` (merge `2997021` = the V1 baseline)
- Commits (2): `16e94a6`, `fdc986c` (merge of `main` with #40; both sides kept in `chunking.ts`, `retrieval.ts`, `store.ts`). Files: 14 (+282 / −16): `be/ai/shared/arabic-pdf.ts` and test, `knowledge-base/{answer,chunking,retrieval,store}.ts`, `compare-fixes.test.ts`, `routes/bot-knowledge.ts`, `agent-platform/{sql-guard,sql-connectors,runtime-tools,authorization}.ts`, `sql-guard.test.ts`, `platform.test.ts`.
- Bugs fixed (same questions, documents, Azure SQL database and `qwen2.5:7b-instruct` on V1 and V2): Arabic in PDFs arrived as reversed presentation forms (`arabic-pdf.ts` restores reading order, idempotent); CSV flattened to one line (now labelled rows, one per line, cut between rows); a correct quote rejected only because another passage covers a different case (one more check on its own when the pair check finds no real contradiction); period-limited rules do not answer questions that do not name the period; loose quote matching for joined lines and equivalent punctuation (≥8 chars); Arabic look-alike letters read as one; Ask allows 120 s. SQL agent: `LIMIT` message says to write `TOP (n)`; a refused column lists the view's approved columns, never hidden row-filter columns; ambiguous columns name the aliases; `data_ask` offered only when a usable mapping set defines a metric; the `sql_query` description tells the model to run the query itself, use `TOP`, average integer columns as decimals, and never answer beyond the rows.
- Results: Knowledge Base 11/16 → 12/16 (best 14/16); SQL agent 1/10 → 6/10. "First real check of the governed path" (`remaining-work.md` item 6: a bot turn calling `sql_query` against a real server had only run with the recording driver). Found, not changed: auto-recall copies recalled passages into new conversations on a 7B model; the model still asks "Shall I run this query?".
- Tests: 362 passed across knowledge-base, agent-platform, `shared/arabic-pdf` and the route.
- V2 presence: the Knowledge Base side is in V2 #32 (`knowledge-base/arabic-pdf.ts`, `supportedAlone` verifier rescue, period-limited rules, `ARABIC_FOLD` in `answer.ts`; CSV rows through `tables.ts`); the SQL side applies to V1's guard and tools, which V2 does not have (V2 #32 instead tightened the DuckDB `data_sql` instructions).
- Disposition: **ALREADY PRESENT** KB-18, KB-19, KB-20; **PORT (in progress by peer)** DB-15 and the `data_ask` gating in DB-05.
