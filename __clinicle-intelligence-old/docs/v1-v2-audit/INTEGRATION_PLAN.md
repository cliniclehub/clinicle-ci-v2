# Integration plan: what V2 takes from V1, in what order, and why

Phase 6 of the V1 → V2 recovery. Every item below traces to a row of `FEATURE_MATRIX.csv`, to the V1 pull request(s)
and commit(s) that introduced it, and to the V2 module that hosts it. The evidence behind each decision is in
`ORCHESTRATION_ANALYSIS.md`, `MEMORY_BENCHMARK.md`, `DATABASE_ANALYSIS.md` and `PR_AUDIT.md`. Outcomes are recorded
in `IMPLEMENTATION_LOG.md`.

## 1. Ground rules

- V2 at `7a6c8fa` is the canonical codebase. Nothing of V2's is removed. V1 is read only.
- Work lands on the isolated branch `claude/charming-sutherland-9ca880`, in small commits that name their V1 source.
- A V1 feature is ported only with its later fixes (the PR audit lists them), never with a known bug.
- Where the architectures differ, the behaviour is re-implemented on V2's design rather than V1's code being forced in.
- A peer session (branch `claude/database-sql-agent-config-80687b`, commit `08295f2`, 180 files) owns the port of V1's
  governed agent platform (34 matrix rows marked `peer:database-sql-agent-config`). This branch does not touch those
  files; the matrix records the peer as owner.

## 2. Order of work

| Order | Batch | Matrix rows | Status |
|---|---|---|---|
| 1 | Foundation and test infrastructure: the router module with V1's tokenizer and splitter, and V1's routing evaluation (69 labelled + 44 held-out questions, fake and noisy reference models, injection runs, loopback-only Ollama) | ORCH-02, 03, 05, 06, 07, 08 | done, `c0a7796` |
| 2 | Orchestration recovery: route a person's line to a teammate before a small model's Chief turn, through V2's own coordinate-bots path; near-ties consult both; passages into the brief; flag `features.chiefRouting` | ORCH-04 (adapted), ORCH-11 (partly: the roster the prompt lists is the delegation scope) | done, `31f7d24` |
| 3 | Orchestration fixes from later V1 history: PR #39's one-named rule and question-start rule | ORCH-06 | done, `1ccbac0` |
| 4 | Database integration required by orchestration | none: the Chief router needs no database; the governed SQL path is the peer's | n/a |
| 5 | Memory: keep V2's native memory (benchmark); adopt nothing from V1's gateway into native memory; reject routing habits on V1's own evidence | MEM-01 (peer), MEM-02…MEM-15 | decided, see `MEMORY_BENCHMARK.md` §5 |
| 6 | Other V1 functionality: output-token budget for local models; Arabic article folding in Knowledge Base search keys | KB-07, KB-12 | done, `1ccbac0` |
| 7 | Cross-cutting: documents, benchmark and regression reports, checkpoint | DOC-* | this folder |

## 3. Decisions by subsystem

### Orchestration (priority 1)

| Row | Decision | Why |
|---|---|---|
| ORCH-02…08 Router, compound parts, follow-ups, small-model robustness, injection resistance, evaluation | **PORT** as `be/ai/server/chief-router/` + `be/ai/evals/routing/` | V1's one orchestration strength that V2 measurably lacks (Chief on qwen2.5/qwen3 never calls `coordinate_bots`). The port reproduces V1's numbers exactly on the fake model and live on qwen2.5:7b (`evidence/routing/`). |
| ORCH-04 "Which one did you mean?" | **ADAPT**: consult every named teammate (up to four) instead of asking, each with only its own clause of a list | V2's Chief is a chat, not V1's chooser UI; the consultations cost one teammate turn each and give the person each answer. Widened from two to four after the live briefing dropped its third subject; split into clauses after a consulted teammate burnt its turn on the others' parts (`chief-router/clauses.ts`). |
| ORCH-09 Per-person orchestrator chat route, ORCH-10 roster preview, ORCH-13 orchestrator screen | **ADAPT, deferred** | On V2 the Chief of Staff conversation is that screen. The routing half is done (batch 2); the per-part attribution and citation rendering in `ChatView` and the 409 scope re-checks (SEC-02) are a UI change outside this branch's scope. |
| ORCH-11 Delegation scope | **ADAPT, partly done** | V2's runtime admission rules (PR #27) plus department reach decide who may be handed work; the router's candidates are exactly the roster the Chief's prompt lists. A published per-bot allow-list is the peer's registry; `coordinate` already asks its `delegationRefusal`. |
| ORCH-12 Durable workflow engine, approval-gated actions | **INVESTIGATE** | V2's runtime already has durable assignments, restart policy, levels and loop guards (`runtime-contract.md`); V1's DAG runs are being ported as-is by the peer for governed bots. Reject DAG dependencies and leases for the native path (`ORCHESTRATION_ANALYSIS.md` §4 #6, #13); keep idempotency keys on outbound actions and `onBehalfOf` carriage as follow-ups (§4 #3, #5). |
| ORCH-15 Routing habits, rules, card terms | **INVESTIGATE / REJECT** | V1's own evaluation shows no accuracy gain from habits; PR #38 removed card topics. The router port keeps the hooks (`habits`, `rules`) unused. |
| ORCH-01, ORCH-14 Legacy Clinic Orchestrator and its import | **REJECT** | Superseded in V1 itself by the Access Map and per-person orchestrator. |

### Memory (priority 2)

Benchmarked (`MEMORY_BENCHMARK.md` §4): V2 native memory and V1's gateway both score 0 stale and 0 isolation
violations with identical persistence; V1's gateway ranks per record (20/20 vs 18/20 strict hit@1) and reads faster,
but is pull-only, has no journal, no budget, no human-editable files and audit growth without retention. **V2's native
memory stays.** The peer ports the gateway for governed bots; native memory does not get a second copy. Three native
improvements (per-entry recall indexing, write-time dedup, a recall audit line) are recorded as IMPROVE follow-ups with
their measured motivation, not implemented here: the gap is 2 of 20 queries and the fix touches the shared FTS index.
V1's Chief memory: episodes and feedback only ever as an opt-in beside the router; routing priors and specialist cards
rejected on V1's own evidence; the per-person layer rejected because V2's member layer already is one.

### Database (priority 3)

The governed path (connectors, guard, mapping sets, DCE, `data/sqlserver.ts` through the guard) is the peer's port.
What remains after it (`DATABASE_ANALYSIS.md` §3) is handed to the peer where it lives in its files: `agent-platform.db`
in the backup snapshot list (V1 remaining-work #10, the highest-impact gap once the tables hold connectors), and
`audit_events` retention (#11). Pooling and per-connection timeouts in `data/sqlserver.ts` are IMPROVE/ADAPT follow-ups
in the peer's files. No change on this branch.

### Knowledge Base and the rest

| Row | Decision | Why |
|---|---|---|
| KB-07 Output-token budget for local models | **PORT**, done | Prevents a laptop model running to the deadline; also caps the router's classify call. |
| KB-12 Singular/plural and Arabic-article keys | **PORT (Arabic half)**, done | V2's own `stem()` already folds the Latin plurals; the Arabic article and feminine endings and the English irregulars were missing. |
| KB-09 Reply in the question's language | **REJECT (not applicable)** | V2 answers with a verified quote and writes no text; V2 PR #31 already finds English quotes for Arabic questions. |
| KB-08 One question at a time on any model | **INVESTIGATE** | V2 retries unreadable JSON once (PR #7) and scored 15/16 on qwen2.5 in the side-by-side; measure before changing the batched path. |
| KB-03 OCR, KB-13 Docling, KB-15 reranker, KB-16 table eval | **INVESTIGATE / REJECT** | Separate Python services and client OCR; V2 chose server-side extraction without OCR. Not ported. |
| KB-22, KB-23, KB-25, MEM-14 Knowledge spaces, governed search tool, private chats | **ADAPT, deferred** | Depend on the peer's `knowledge-spaces.ts` (501 stub) landing first. |
| CI-02 Stricter recipe guard | **DEFERRED** | Flags 75 test citations in V2's recipes on its first check; V1 rewrote 19 recipes. Doc churn, no runtime value. |
| CI-03, DOC-01…05, UI-01, UI-02, SEC-02 | **ADAPT / REJECT, deferred** | Fixtures and documents of features that live in the peer's port or in deferred UI work. |

## 4. Acceptance criteria per implemented batch

| Batch | Criteria | Evidence |
|---|---|---|
| 1 | V1's 31 router tests and the routing gate (accuracy ≥ 0.95, abstention ≥ 0.9, choose precision 1, no injection change) pass unchanged on the port | `router.test.ts` 32, `routing.test.ts` 17; `evidence/routing/*fake*.json` equal V1's |
| 2 | A Chief whose model makes no tool call still reaches the right teammate; nothing changes with the flag off; every existing config, side-job and bridge test passes | `chief-routing.e2e.test.ts` 3/3, `host/chief-routing.test.ts` 10, 416 existing |
| 3 | PR #39's cases pass; the gate is unchanged | `router.test.ts` 32, gate 66/69 |
| 6 | `max_tokens` only for a local URL; Arabic pairs share a key; Knowledge Base suites unchanged | `openai-compat.test.ts`, `search-forms.test.ts` 21, `REGRESSION_REPORT.md` |
