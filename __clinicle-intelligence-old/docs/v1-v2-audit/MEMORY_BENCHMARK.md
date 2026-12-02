# Memory: V1 versus V2, with a benchmark

Agent 3 (memory and integration). Baselines as frozen in `CHECKPOINT.md`: V1 `v1/main` = `2997021` (worktree
`clinicle-intelligence-V1/.claude/worktrees/v1-v2-compare`, `fdc986c`, same tree; every file this document cites was
diffed against `v1/main` and is byte-identical), V2 `origin/main` = `7a6c8fa` (this worktree, HEAD `8d6acb6`).
Paths are relative to each repository root; `path:line` refers to the V2 tree unless the path only exists in V1.

## 1. The one fact that shapes everything else

The native memory stack is **byte-identical** in V1 and V2. `git diff v1/main origin/main --stat -- be/ai/server/memory-*.ts
be/ai/server/recall*.ts be/ai/server/team-memory*.ts be/ai/server/lending-memory.ts be/ai/server/message-db.ts
be/ai/server/vault-store.ts be/ai/server/compaction-summary.ts be/ai/server/context-budget.ts
be/ai/server/context-rebuild.ts be/ai/server/delta-context.ts be/ai/server/config.ts be/ai/server/routes/bot-memory.ts
be/ai/server/routes/team-context.ts devops/docs/agent-app/memory.md` reports **no change**. The only memory-adjacent
differences are `workspace.ts` (+7: an Arabic `MEMORY.md` seed, `workspace.ts:67-72,86`), `runtime/store.ts` (+1,
a `handoffs` field on assignments) and `package.json`.

So "V1 memory versus V2 memory" is really:

| Layer | V2 (`7a6c8fa`) | V1 (`2997021`) |
|---|---|---|
| Native bot memory (markdown + FTS5 recall + journal + upkeep + team memory) | present | present, identical |
| Governed memory gateway (`agent-platform/memory-gateway.ts`, SQLite `memory_records`) | absent | present (PR #5) |
| Chief of Staff memory (`chief-memory/*`, SQLite episodes/rules/priors + a per-person markdown layer) | absent | present (PRs #30–#35, rebased as #38) |

The sections below therefore compare three implementations: **V2 native** (= V1 native), **V1 gateway**, **V1 chief**.

## 2. Architecture comparison

Evidence is `file:line`. "native" lines are identical in both trees.

| Dimension | V2 native (identical in V1) | V1 memory-gateway (governed bots only) | V1 chief-memory (orchestrators only) |
|---|---|---|---|
| **Short-term memory** (within a turn / session) | Provider session + replay window: `context-rebuild.ts:156-157` (`DEFAULT_REBUILD_BYTES` 24,000, `MAX_SUMMARY_BYTES` 6,000), `:193` (`maxMessages` 40); unseen delta for a resumed session `delta-context.ts:50-52` (12 messages / 4,000 bytes, `HANDED_MAX_IDS` 200). Recent-work brief (10 lines, ~350 tokens) per `devops/docs/agent-app/memory.md:353-360`. | Not a store; `conversation_context` reads the thread's recent messages bounded by `conversationMemory.recentMessageLimit` (`runtime-tools.ts:34`, `:264`; V1 `remaining-work.md:13-16` says this is partial). | Rolling summary: after 12 turns, every turn older than the last 6 becomes a masked subject line, 40 entries, 1,000 bytes shown (`chief-memory/summary.ts:12-30`, `shared/orchestrator-memory.ts:31-33`). |
| **Long-term memory** | `MEMORY.md` (first 200 lines / 24 KB load every turn, `workspace.ts:30-31`, `:168-191`), `memory/<topic>.md` on demand, `memory/archive.md`, `memory/log/<day>.md` (`memory.md:19-27`). Entry grammar `- YYYY-MM-DD · from <source> · text[ · until D]`, struck-through when superseded (`memory-entries.ts:1-6`). | `memory_records` rows: `memory_type` long_term/episodic, `scope` user/team/organization, `owner_ref`, `bot_id`, `collection`, `content` (≤2,000 chars, `memory-gateway.ts:51`), `content_hash`, `classification`, `source_spaces_json`, `provenance_json`, `confidence`, `status` active/superseded/revoked/deleted, `supersedes_id`, `expires_at` (`agent-platform/db.ts:208-230`). | Profile lines in the person layer's `MEMORY.md` and topic notes, each with a hidden provenance mark `<!-- chief {...} -->` (`chief-memory/layer.ts:33-82`); routing rules and priors in SQLite (`db.ts:37-63`). |
| **Session memory** | Daily log `memory/log/YYYY-MM-DD.md`, one line per finished turn, never loaded, found by `session_search` (`memory.md:361-364`); compaction summaries fold older exchanges (`compaction-summary.ts:6-12`, model summary with 20 s cap `:43-68`, deterministic excerpt fallback `:15-30`). | Episodic records (`memory_type = 'episodic'`) written only for completed, approved outcomes via `task_history_save` (`runtime-tools.ts:183-190`; V1 `architecture.md:134`). | Episodes: one row per Chief reply, question masked by the personal-data masker, terms, specialists, route kind, outcome, citations by id only (`chief-memory/episodes.ts:109-123`); retention `episodeDays` 180 default (`orchestrator-memory.ts:67-72`). |
| **Agent-specific memory** | One workspace per bot `~/.openmausbot/workspaces/<botId>` (`workspace.ts:92,101`); bot id allowlist `/^[\w-]{1,128}$/` (`memory-store.ts:46`); memory path allowlist of three shapes (`memory-store.ts:52-64`). | Every record carries `bot_id`; but visibility is by **scope and principal**, not by bot: `candidates()` selects by owner (person, teams, organization) regardless of `bot_id` (`memory-gateway.ts:96-100`). A bot sees what the *person* may see. | Keyed by `(workspace_id, chief_id, person)` everywhere (`rules.ts:31`, `episodes.ts:106`): each Chief keeps its own memory of each person. |
| **Shared agent memory** | Team memory per section: bot-proposed, admin-reviewed `person/place/decision/term` entries, accepted/proposed/superseded/deleted lifecycle, 6,000-byte prompt budget, revision-checked writes (`team-memory.ts:15-21,45,87,196-216`; `memory.md:457-476`); on a Team Cloud the bot workspace is the team layer and `<bot>--member-<person>` the private one (`audience.ts:63-68`). About me learned lines shared across bots (`memory.md:174-179`). | `scope: "team"` (owner = team id, writer must be a member, `memory-gateway.ts:69-77,86`) and `scope: "organization"` (admin-only write, `:114`); `restricted` classification only in user scope (`:115`). Shared task memory = `task_findings` (`db.ts:276-291`). | Shared **counts only**: `routing_priors` with `person = '*'` exist only where ≥5 distinct people contribute, enforced by a CHECK constraint (`db.ts:62`, `priors.ts:52-63`); weighted 0.5 against the person's own (`priors.ts:65-77`). Never text. |
| **Conversation and execution history** | `messages.db` (`message-db.ts:19`, WAL, `synchronous = NORMAL` `:45-46`), FTS5 over messages (`:105-114`); `runtime.db` assignments with `prune(before)` (`runtime/store.ts:106,342-349`). Transcripts are never pruned by memory. | `audit_events` rows for every write, get, search, delete (`memory-gateway.ts:109,129,146,153,159,172,183`), content never in the audit (`audit.ts:11`). | `orchestrator_episodes` (above) plus `KnowledgeChatStore` rows with per-chat summaries; chat retention `conversationDays` 90 default swept hourly/nightly (`memory.ts:306-313`, `nightly.ts:133-136`). |
| **Context retrieval** | Automatic recall before each turn: message ≥8 chars (`recall.ts:27`), query cut at 500 chars (`:28`), topic files searched by name/alias words (`:135-154`) and by FTS5 (`:156-166` → `workspace.ts:267-270` → `message-db.ts:955-970`), conversations in 1:1 threads (`recall.ts:168-185`); up to 4 notes + 4 conversation passages, ≤6,000 chars (`:29-31`), rendered **in the message, not the system prompt**, fenced by `RECALL_OPEN`/`RECALL_CLOSE` (`:36-40,95-112`). `MEMORY.md`, archive and logs are never recalled (`:33-34`). `features.autoRecall` switch (`config.ts:633-635`). | Pull only: the model calls `memory_recall {query, scope?, collection?}` (`runtime-tools.ts:35,164-168`); default limit 8, max 25 (`memory-gateway.ts:170`). Nothing is injected per turn. | Per turn: `recallFor()` over notes + episodes, up to 4 + 4 (`chief-memory/recall.ts:17-30`, `CHIEF_MEMORY.recalledNotes/Episodes` 4/4), fenced in the message part with the same `RECALL_OPEN`/`RECALL_CLOSE` (`assembler.ts:2,73-74,79`), never in the system part (`assembler.ts:18`). |
| **Embeddings and vector search** | **None for memory.** Recall is SQLite FTS5 with `bm25()` ordering (`message-db.ts:825`, `:967`), prefix-stemmed terms (`:734-740`), CJK bigrams (`:750-768`). The Knowledge Base is a separate subsystem (V2 KB uses `qwen3-embedding` on Ollama; out of scope here). | **None.** `search()` is in-process term overlap `shared / sqrt(len+1)` over at most 2,000 candidate rows, ties by `updated_at` (`memory-gateway.ts:162-169`). V1 `remaining-work.md:50-51` (#13) says memory recall is lexical and there is no persistent vector index; V1 `audit.md:60` confirms KB embeddings are an in-memory map of 600 vectors. | **None.** `routingTerms()` overlap ×10 + origin rank (person 3, rule 2, capture 1, computed 0) + recency half-life (notes 180 d, episodes 30 d) (`chief-memory/recall.ts:6-7,20-26`). |
| **Database-backed persistence** | Markdown files, 0600, atomic temp+fsync+rename (`memory-store.ts:253`, `atomic.ts:1-2`); FTS index in `messages.db` tables `memory_files`/`memory_fts` rebuilt from disk by mtime/size (`message-db-memory-index.ts:5-17`, `workspace.ts:248-266`); journal `~/.openmausbot/memory-journal/<botId>.ndjson` outside the workspace (`memory-journal.ts:1-2,44-54`). | SQLite `agent-platform.db` (`db.ts:8`, path `platformDbPath(DATA_DIR)` via `host/agent-platform-host.ts:90`), WAL, `synchronous = FULL`, `foreign_keys = ON`, `busy_timeout = 5000` (`db.ts:447-452`), `BEGIN IMMEDIATE` transactions (`:467-481`). | Hybrid: episodes/rules/priors/cards/state in `agent-platform.db` (`db.ts:12-84`); the person layer `<chief>--member-<person>` is the **same markdown memory store and journal** (`host/chief-memory-host.ts:14-15,30-51` uses `readMemoryDoc`/`journalMemoryWrite`). |
| **Summarization / compression** | Compaction (`compaction-summary.ts`, `context-budget.ts:21-34` at 80 % of the window, hard ceiling 90 %); nightly tidy strikes contradictions (≤1/5 of entries, ≥5 entries, `memory-upkeep.ts:30`, `memory.md:180-191`); organize moves detail lines into topics, ≤20 per pass (`memory.md:157-173`); size rule archives oldest entries so `MEMORY.md` never exceeds the budget (`workspace.ts:424-427`, `memory.md:55-70`); capture ≤8 candidates ≥0.6 confidence (`memory-capture.ts:30-31`); dreams (`memory-dream.ts:9-17`). | None: records are ≤2,000 chars; dedup by normalized content hash (`memory-gateway.ts:52-53,125-131`). | Deterministic rolling summary (above); nightly tidy dedupes by `factIdentity`, drops captured notes past `noteDays`, archives profile lines past 60 (`nightly.ts:10,44-105`). |
| **Expiration and retention** | `· until YYYY-MM-DD` hides an entry from loading and recall the next day (`memory-entries.ts:66-76`, `workspace.ts:177,242-246`); tidy moves expired entries to the archive (`memory.md:182-184`); transcripts: no memory-driven deletion; `runtime.db` pruned by the runtime. | `expires_at = now + retentionDays` from the bot's policy (`memory-gateway.ts:124`); readable only while unexpired (`:82`); `sweep()` erases text of expired rows on a timer (`:195-198`); delete = tombstone with content erased (`:177-187`). | Policy per orchestrator: chats 90 d, episodes 180 d, notes until superseded (`orchestrator-memory.ts:67-72`), range-checked by the registry (`chief-memory-contract.test.ts:48-69`); lost-source items hidden at once and erased after 30 days (`CHIEF_MEMORY.lostEraseDays`, `nightly.ts:44-71`, `episodes.ts:149-153`). |
| **Retrieval ranking** | `bm25(memory_fts)` then newest file (`message-db.ts:967`); a hit with ≥5 query content words needs ≥2 matched terms (`recall.ts:71-75`); named-topic passages are preferred over a bare topic head (`recall.ts:196-200`); one snippet of 48 tokens **per file** (`message-db.ts:766,963`). | term-overlap score / sqrt(length), then `updated_at` DESC (`memory-gateway.ts:165-169`); scope/collection filters. | shared terms ×10 + origin + recency (`recall.ts:20-26`); rules are exact-match routing pins, not ranking (`memory.ts:237-244`). |
| **Token / context-window optimization** | `MEMORY_MAX_LINES` 200 / `MEMORY_MAX_BYTES` 24,000 (`workspace.ts:30-31`), file cap 256 KiB (`:193`), topic index ≤40 topics / 2,000 chars (`memory.md:81-84`), recall ≤6,000 chars (`recall.ts:29`), team memory prompt ≤6,000 bytes (`team-memory.ts:21`), capture call ≤24,000 bytes / 12 turns (`memory-upkeep.ts:21-22`), "heavy bot" notice at 24 KB with ≥8 KB memory (`memory.md:192-197`). | Nothing per turn; `memory_recall` returns ≤25 records of ≤2,000 chars as JSON `{content, scope}` (`runtime-tools.ts:166`). | Per-block byte ceilings: role 1,200, profile 1,500, facts 6,000, roster 3,000, conversation 3,000, recalled 6,000 = 20,700 bytes (`orchestrator-memory.ts:20-27`), enforced by `assembleChiefContext` (`assembler.ts:62-84`), reported as `workingMemoryBytes` in the trace (PR #31). |
| **Isolation, privacy, access control** | Per bot workspace; per person layer `<bot>--member-<person>` and `/memory/mine` routes, "nobody reaches another person's layer" (`memory.md:450-454`, `routes/bot-memory.ts:40`); recall reads only the layers it is given (`recall.ts:116-117,187-194`, test `recall.test.ts:187`); rooms that feed fewer people than the bot are excluded (`recall.ts:12-21`); symlink and path-escape refusals (`memory-store.ts:76-102`), O_NOFOLLOW reads on a Cloud home (`workspace.ts:111-127`); credentials redacted before every write (`memory-store.ts:235`, `workspace.ts:537`, `redact.ts`), also in the journal (`memory-journal.ts:293-296,311`); dreams reject secret-looking entries (`memory.md:478-486`). No classification field. | `workspace_id` on every row and query (`memory-gateway.ts:67,98,125,135,151`); scope user/team/organization with live team membership (`:84-86`, `principal.ts:28-31`); classification internal/confidential/restricted, restricted only as own memory (`:115`); derived records readable only while every source space is still readable (`:87`, `:118`); system principals get nothing (`:70,85`); `redactSecretsInText` before storing (`:119`); every access audited. Tests `platform.test.ts:223` (workspace), `:239` (person-to-person), `:277` (revocation), `:404` (disabled capability). | Own-person routes only; an admin gets counts and bytes, never content (`routes/orchestrator-memory.ts:43-55`, `memory.ts:290-305`); items from a bot or cited passage the person lost are hidden at once (`visibility.ts:27-30`, `memory.ts:106-112`); episodes keep ids, not quotes (`episodes.ts:12`); questions and captured facts masked (`episodes.ts:89`, `capture.ts:48-60`); a rule may only name a bot on the person's roster (`memory.ts:157-159`). |
| **Correctness across concurrent agents** | Atomic writes (`memory-store.ts:253`); `expectedHash` → 409 with the current text so the panel never overwrites what the bot wrote meanwhile (`memory-store.ts:224,244-251`, `memory.md:326-334`); journal writes queued per bot (`memory-journal.ts:162-178`), rows outside the workspace; turn-boundary reconcile attributes bot vs person edits (`memory-journal.ts:419-469`); two threads of one bot diffed independently, change credited to whichever finishes first (`memory.md:396-398`); journal never fails a turn (`:2`); FTS index trade: a same-size edit within one mtime millisecond is missed (`memory-journal.ts:261`); `memory-order.e2e.test.ts` covers turns waiting for memory. Team memory: revision on every edit, 409 stale / 428 missing (`memory.md:472-476`). | SQLite `BEGIN IMMEDIATE` for supersede+insert (`memory-gateway.ts:133-145`); dedup is read-then-update outside a transaction (`:125-131`), so two identical concurrent writes can both insert (minor). Single process, synchronous `node:sqlite`, so no in-process races. | Hash on every edit/forget (`memory.ts:125-128,57`), 409 on mismatch; priors recomputed in one transaction (`priors.ts:40-50`); person layer inherits the native store's atomic writes and hash checks. |

Other files the brief named, for completeness: `memory-move.ts` (moving entries between files), `memory-organize.ts`
and `memory-tidy.ts` (the upkeep steps), `memory-fact-checks.ts` (20 lines of dream checks), `memory-forget.ts`
(`withoutMentions`, whole-word `passageMatcher`, `memory-entries.ts:113`), `recall-disclosure.ts` (the "covers 1 private
chat" chip), `cloud-send-memory.ts` (moving a bot's notes and journal to My Cloud with `adoptMemoryJournal`),
`lending-memory.ts` (fingerprints of `CLAUDE.md`/`AGENTS.md`/skills lent to engines; not bot memory),
`engine-memory.ts` and `box-memory.ts` (process RAM budgeting on a Cloud home; not bot memory). All identical in V1.

## 3. Benchmark design

Reproducible, model-free, runs in seconds. Scripts live in the session scratchpad (not in the tree):
`/private/tmp/claude-501/-Users-apple-Projects-clinicle-intelligence-V2--claude-worktrees-charming-sutherland-9ca880/2109ca79-295d-4b9c-b5e1-e1368859db6d/scratchpad/membench/{dataset.ts,stats.ts,bench-v2.ts,bench-v1.ts}`.
They import the real modules by absolute path and run under `/opt/homebrew/bin/node --experimental-strip-types`.

**Dataset** (`dataset.ts`): 50 facts over 3 bots (`scout`, `billing`, `clinic`), 2 people (`dana`, `omar`), 1 team
(`ops`, both members) and an admin (`ada`, organization writes):

- 10 private (`scope: user`; 5 per person), 15 team, 15 organization-wide;
- 10 stale: 5 superseded, each replaced by a live fact that contradicts it (for example "standup at 08:30 in the
  Birchwood room" → "09:15 in the Larchwood room"), and 5 expired (`until` 2026-01-15 … 2026-05-01);
- 22 queries: 20 with an expected live fact and a list of forbidden ids (the stale version on the same subject and
  the other person's private facts), plus 2 isolation probes (`Q5b`, `Q16b`: one person asking for the other's
  private fact; expected result: nothing of theirs).

**Mapping onto each implementation**

| | V2 native | V1 gateway | V1 chief (ranker only) |
|---|---|---|---|
| Where facts go | Topic files `memory/<topic>.md` in the bot workspace (team + organization facts, V2's team layer is the bot workspace, `audience.ts:63-68`) or in `<bot>--member-<person>` (private); dated entries; superseded ones struck through with `· superseded`, expired ones with `· until` | `gateway.write(actor, {scope, team?, content, classification, provenance, supersedes?})`; expired facts written 60 days earlier under a 30-day `retentionDays` policy | notes visible to the asker, origin `person` (private) or `capture` |
| Write API | `writeMemoryTopic(layer, "<topic>.md", text)` (`workspace.ts:534`) | `createMemoryGateway({platform: openPlatformDb(file), audit: createAudit(platform), teams, spaceReadable, now}).write` (`memory-gateway.ts:57`, `db.ts:439`, `audit.ts:17`) | n/a |
| Read API | `buildRecall({botId, memoryIds: [\`${bot}--member-${asker}\`, bot], message, threadIds: [], …})` (`recall.ts:187`) plus `searchMemoryFiles(layer, query, 12, "any")` (`workspace.ts:267`) for file-level ranks | `gateway.search(actor, {query, limit: 8})` (`memory-gateway.ts:156`) | `recallFor(question, items, now)` (`chief-memory/recall.ts:17`) |
| Metrics | hit@1 / hit@3 **strict** (the expected fact's text appears in the rendered passage at that rank), hit@3 **file** (a file holding the fact is in the top 3), stale returned, isolation violations, rendered chars | hit@1 / hit@3 by record id, stale returned, isolation violations, tool-result chars at limit 4 and 8 | hit@3 by text |
| Latency | per query, 2 warm-up rounds then 10 rounds × 22 queries (n = 220), mean/p50/p95/sd, and the sd of the 10 round means | same | same |
| Persistence | the `read` phase is a second process that writes nothing; its hit counts and per-query results must equal the `write` phase's | same (file-backed `agent-platform.db`, reopened) | n/a |
| Storage | bytes under `workspaces/` plus `messages.db` (+ WAL) | `agent-platform.db` (+ WAL) | n/a |

Run: `OMB_DATA_DIR=<scratch> node --experimental-strip-types bench-v2.ts write 10 && … bench-v2.ts read 10`, and
the same for `bench-v1.ts`. `OMB_DATA_DIR` keeps both benchmarks out of `~/.openmausbot`.

## 4. Results (measured 2026-11-18/19 local, shared 24 GB Mac near swap, one process at a time)

### 4.1 Test suites

| Tree | Command (`npx vitest run --config fe/desktop/vite.config.ts --root . …`) | Files | Tests | Wall |
|---|---|---|---|---|
| V2 | `be/ai/server/recall.test.ts memory-store.test.ts memory-entries.test.ts memory-journal.test.ts memory-upkeep.test.ts memory-forget.test.ts lending-memory.test.ts` | 7 passed | **220 passed**, 0 failed, 0 skipped | 5.11 s vitest, 8.01 s real |
| V1 | `be/ai/server/chief-memory be/ai/server/agent-platform/chief-memory-contract.test.ts` | 5 passed | **63 passed**, 0 failed | 165.31 s vitest (163.2 s in tests: `learning.test.ts` waits real quiet-chat timers), 165.95 s real |
| V1 | `be/ai/server/agent-platform/platform.test.ts -t memory` | 1 passed | **5 passed**, 17 skipped (filter) | 1.04 s vitest, 1.71 s real |

No failures, so no first error lines to report. Logs: scratchpad `logs/v2-memory-tests.log`, `logs/v1-chief-memory.log`,
`logs/v1-platform-memory.log`. The V1 worktree was left clean (`git status --short` empty).

### 4.2 Micro-benchmark (real modules, synthetic facts, 10 rounds after 2 warm-ups)

| Metric | V2 native (markdown + FTS5) | V1 memory-gateway (SQLite) | V1 chief `recallFor` |
|---|---|---|---|
| hit@1 (20 scored queries) | **18/20 strict**; 20/20 at file level | **20/20** | n/a |
| hit@3 | 18/20 strict; **20/20** file level | 20/20 | 20/20 |
| Stale facts returned (10 planted) | **0** (of 34 returned passages) | **0** (of 100 returned records) | 0 (stale excluded by construction: the chief store has no supersede/expiry concept beyond nightly tidy and note retention) |
| Isolation violations (10 private facts, 2 probes) | **0** | **0** | 0 by construction (per-person layer) |
| Queries with no result | 0 | 0 | — |
| Read latency per query, write phase, n=220 | mean 0.85 ms, p50 0.76, p95 1.45, max 2.18, sd 0.27 | mean 0.40 ms, p50 0.26, p95 0.61, max 4.85, sd 0.66 | mean 0.10 ms, p50 0.10, p95 0.13 |
| Read latency per query, read phase (fresh process) | mean 0.81 ms, p50 0.72, p95 1.31, max 2.70 | mean 0.26 ms, p50 0.24, p95 0.37, max 0.66 | mean 0.097 ms |
| Variance across the 10 round means (sd) | 0.16 ms / 0.09 ms | 0.20 ms / 0.02 ms | 0.03 / 0.02 ms |
| Write latency, 50 facts | p50 **4.05 ms**, mean 4.9, p95 9.8 (atomic temp + F_FULLFSYNC + rename per file, `atomic.ts:1-2`; 17 topic files rewritten per appended line) | p50 **0.20 ms**, mean 0.24, p95 0.26 (one row + one audit row; WAL) | — |
| Cold index build (first search after writes) | 12.4 ms for 12 layers | — | — |
| Persistence after reopen | identical per-query results in a second process (index rebuilt from the files) | identical | — |
| Context cost per turn | rendered recall block: mean **912 chars** (p50 814, max 1,344) = roughly 228 tokens at 4 chars/token (**estimate**; chars are measured) | nothing automatic; `memory_recall` JSON mean **418 chars** at limit 8 (p95 741), 282 at limit 4 (roughly 104 tokens, estimate) | — |
| Storage after 50 facts | 7,886 bytes of markdown + `messages.db` index 547,128 bytes after checkpoint (1,944,648 with WAL right after writing; the file also holds the message schema) | `agent-platform.db` + WAL 4,541,944 → 4,591,168 bytes (whole platform schema, WAL not checkpointed) | — |
| Audit rows | none (the server log names each recall) | 50 writes + **one row per search**: 314 after the write phase, 578 after the read phase | — |

Raw output: scratchpad `membench/v2-{write,read}.json`, `membench/v1-{write,read}.json`.

**Why V2 misses two queries strictly.** `Q12` ("When is the Operations quarterly review held?") and `Q20` ("By when
are expense claims submitted and in which app?") both return the right **file** (`memory/team.md`, `memory/finance.md`)
but the 48-token snippet FTS5 chooses (`message-db.ts:766,963`) lands on a different dated entry of that file, and a
shorter file in the person's layer (`personal.md`, `approvals.md`) outranks it under `bm25` length normalisation. V2
recall is one snippet per file, so a topic file holding many dated facts can carry the matching fact outside the
window. The gateway and the chief ranker score one fact per row and do not have this failure mode. This is the one
measurable retrieval gap, and it is fixable inside V2 (section 5).

**Not tested.** Anything that needs a model: capture, dream, organize, tidy contradictions (`memory-upkeep.ts`), the
chief capture step (`chief-memory/capture.ts`), and every `*.e2e.test.ts` (`memory-layer.e2e`, `memory-order.e2e`,
`memory-room-capture.e2e`, `chief-memory.e2e`) — all excluded by the brief (shared Ollama, no model loads). The V1
Team Cloud fixture scenarios (PR #35, 8 steps) were not rerun; their claims are taken from the PR body.

## 5. Decision

**Keep V2's native memory as the memory architecture.** It is the same code V1 runs, it has the richer per-fact
lifecycle (dated entries, `until`, strike-through supersede, archive, journal with undo, hash-checked edits, redaction,
per-person layers), it is what every bot, room and team feature already reads, and the benchmark shows 0 stale, 0
isolation violations, sub-millisecond recall and identical results after reopen.

**On V1's governed memory gateway.** A peer session (branch `claude/database-sql-agent-config-80687b`, per
`CHECKPOINT.md`) is porting `agent-platform/memory-gateway.ts` as-is for governed bots. This session must not create a
second copy, and native memory should **not** be rewritten onto `memory_records`:

- Its measurable advantages over native recall are record-level ranking (20/20 vs 18/20 strict) and a per-read audit
  row. Its disadvantages for the native use: pull-only (nothing reaches a turn unless the model asks), no per-turn
  budget, no journal/undo, no human-editable files, no conflict detection on edits, dedup outside a transaction, and
  audit growth without retention (V1 `remaining-work.md:47`).
- Scope/classification add value only where a principal exists (Team Cloud / governed bots). V2 native already has
  the two scopes that matter in practice (team layer = bot workspace, member layer) and redacts credentials; it lacks
  `classification` and `organization` scope. Those belong to the governed path, which the peer is bringing.
- Three small ideas are worth **adapting into native memory**, none of which requires the gateway: (1) **per-entry
  indexing** — index each dated entry (or raise `SNIPPET_TOKENS`, or return the matching entry line rather than
  `snippet()`) so recall is per fact, closing the 2/20 gap above; (2) **content-hash dedup at write time** —
  native already has `factIdentity` for tidy (`memory-entries.ts:79-87`); applying it in `memory_update append` would
  stop same-day duplicates before tidy runs; (3) a **recall audit line with ids** (which files/entries were injected)
  for the decision log, cheap and useful for Phase 8 benchmarks.

**On V1's chief-memory.** Split it into what it is:

| Piece | Verdict | Why |
|---|---|---|
| Per-person profile/notes layer with provenance marks, lost-source hiding, nightly erase | **REJECT for V2 native; the peer's Chief port may carry it if the V1 orchestrator is ported** | It is V2's own `<bot>--member-<person>` layer plus an HTML-comment provenance mark (`layer.ts:33`) and a roster-driven visibility filter. The visibility rule only means something with V1's Access Map roster. V2 already hides a private layer from everyone else. |
| Episodes + feedback (helpful / not helpful / wrong bot) | **ADAPT only together with the Chief router; opt-in** | Useful product signal (the "What your Chief remembers" panel, PR #34), but it is a routing concern, not a memory one. |
| Routing habits (`routing_priors`) and shared counts | **REJECT on current evidence; INVESTIGATE later with V2's router evals** | V1's own evaluation (PR #32 table) shows **identical accuracy 0.957 / abstention 0.92 / choose precision 1.00** with and without habits at ×1, ×3, ×10 repeats on 6 and 20 bots; habits only settle a tie between tied bots. PR #38 then removed card topics from live routing because they lowered held-out accuracy (36/44 → 37/44). No measured gain to port. |
| Stated routing rules (`routing_rules`) | **ADAPT as a Chief setting if the Chief router is ported** | A deterministic pin with no model call (PR #32); cheap, auditable, person-scoped. Not memory. |
| Rolling summary and byte-budgeted assembler | **IMPROVE V2's Chief context with the same budgets** | The 20,700-byte block budget (`orchestrator-memory.ts:20-27`) is a good discipline; V2's compaction and recall already cap sizes, but V2's Chief has no per-block budget. Trivial to adopt without the stores. |
| `specialist_cards` | **REJECT** | Live routing is better without them (PR #38). |

**Remaining risks**

1. Two memories for one person on a governed bot after the peer's port: native notes plus `memory_records`. The
   runtime must say which one a `memory_update` or `memory_save` lands in; V1 left them separate
   (`remaining-work.md:17-19`, #4) and disabling one does not disable the other.
2. Native recall granularity (file-level snippet) — measured 2/20 strict misses; fix in `message-db.ts`/`recall.ts`.
3. The FTS index can miss a same-size edit inside one mtime millisecond (`memory-journal.ts:261`); acceptable, documented.
4. No audit of what recall injected; only a count in the server log (`memory.md:107-108`).
5. `messages.db` carries the memory index: deleting the index is safe (rebuilt from files), but memory search depends
   on FTS5 being compiled into Node (`message-db.ts:108-114`; Node 24 has it).
6. Model-dependent upkeep steps were not exercised here; Phase 8 should run `memory-layer.e2e.test.ts` on the
   shared Ollama serially.
