# Data Context Engine: integration audit

Date: 19 November 2026. Scope: whether the parts of the Data Context Engine work together as one system: metadata
discovery and profiling, semantic interpretation, the registry of approved meaning, the search indexes, memory, the two
LangGraph workflows and SQL analytics. Each connection below was exercised, not read: a status of VERIFIED names the test
that crosses it.

Companion documents: how to run it ([semantic-operations.md](semantic-operations.md)), the design
([semantic-layer.md](semantic-layer.md)), the four memories ([semantic-memory.md](semantic-memory.md)).

## 1. Result

The chain is connected end to end and was run on real systems on this machine: SQL Server 2022 (a database created for
the test, read through a login that may only SELECT from one view), Milvus 2.5.4, the local embedding model
`qwen3-embedding:0.6b` and the local chat model `qwen2.5:7b-instruct`.

The audit found nine defects in the connections. All nine are fixed and each has a regression test. Vectors now live in
Milvus for both search indexes.

| | |
|---|---|
| Connections checked | 14 interfaces, 6 components |
| Defects found and fixed | 9 (section 3) |
| Automated tests added | 60 (17 index sync, 14 interface contracts, 9 recovery, 19 live, 1 over HTTP) |
| Targeted suites | 63 files: 599 passed, 7 skipped, 3 todo, 0 failed |
| Live suites on real systems | 3 files: 28 passed, 1 skipped (it needs a chat model variable), 0 failed |
| Whole repository suite | 2,525 files: 35,832 passed, 4 failed in code this work did not change; three are fixed on `main` since, one is the test machine's (section 8) |
| Not verified | Azure SQL, a view with millions of rows, an embedding model other than qwen3-embedding, more than one server process on one database, load |

## 2. Integration map

| Component | Actual implementation | Input | Output | Connected consumer | Status |
|---|---|---|---|---|---|
| SQL connection and allowed views | `sql-connectors.ts` (`saveConnector`, `run`, `check`), `mssql-driver.ts`, `sql-guard.ts`, `authorization.ts` (`grantsFor`) | Host, database, a login; a bot's published policy: connector, catalogs, allowed views, row and time limits | A guarded, parameterised SELECT run in a rolled-back transaction on a read-only connection; an audit record | Profiler, discovery, the analytics graph's `execute_read_only` | VERIFIED: contract 10; live "reads only" (an INSERT and a read of the base table are both refused by SQL Server itself) |
| Metadata tool | `mssql-driver.ts` `discover`, `analytics/discovery.ts` `snapshot` | A connector | `SchemaSnapshot`: views, columns, types, sizes, nullability, `MS_Description`, keys, view sources; a fingerprint per snapshot and a signature per column | Profiler, metadata agent, onboarding graph, registry (`markStale`), readiness gate | VERIFIED: contract 1; live A (types, `nvarchar(20)`, both extended properties arrive) |
| Profiler | `analytics/profiling.ts` `profile`, `transitionEvidence` | Snapshot, view, a row limit and time budget | `ColumnProfile` per column: sampled count, null fraction, distinct count, top values of non-personal coded columns; transition evidence for a rule | Ambiguity detection, the interpreter (which column holds 0 and 1), clarification context, metadata agent | VERIFIED: contract 1; live A (the two states and their counts, 7 and 9, appear in the question a person is asked); bounded read measured (row limit 10 reads 10) |
| Semantic interpreter (model) | `analytics/metadata-agent.ts` `propose` through `ollama.ts` | Snapshot, profile, existing descriptions, as JSON marked as data | A validated `MetadataProposal`: every column described, or the call fails by category | Onboarding graph `infer_semantics`; never the catalog directly | VERIFIED on the real model: 5 of 5 columns, 1 call, 562 prompt and 473 output tokens; the same evidence again costs 0 calls (section 7). Unit: `analytics.stability.test.ts` |
| Semantic interpreter (people's answers) | `semantic/interpret.ts` `read`, `semantic/clarifications.ts` `answer`, `service.ts` `checkTransition` | A person's words or a structured answer, the snapshot, the profile | Typed drafts (concept, mapping, metric with a `TransitionRule`), issues, a follow-up question; the rule's evidence from the real rows | Registry `propose` | VERIFIED: contract 4; live C-E |
| Proposal storage | `semantic_proposals` (`onboarding-graph.ts`), `catalog_proposals` | Findings and model output | One row per finding, keyed so a second run adds none; tenant, source, view, column, fingerprint, evidence | Onboarding run, the Meaning tab, reviewers | VERIFIED: contract 2 |
| Semantic registry | `semantic/registry.ts`, tables `semantic_definitions`, `semantic_approvals`; publication into `sql_mapping_sets` | Drafts, decisions | Versioned definitions with status, column signature, evidence, history; the approved catalog | Readiness gate, planner (through the catalog), the index, examples | VERIFIED: contract 5; `semantic.governance.test.ts`; restart in contract 3 |
| Glossary search index | `semantic/retrieval.ts`: words in `semantic_index` (SQLite), vectors in Milvus collection `semantic_glossary_<model>`, queue `semantic_index_jobs` | Registry events (approved, corrected, deprecated, stale, rejected), verified examples, documents | `KnowledgeHit` with `authoritative` decided from the registry at search time | Analytics graph `retrieve_semantic_memory`, `POST semantic/resolve` | VERIFIED: contracts 6, 7, 13; `semantic.index-sync.test.ts` (17); live on Milvus (5) |
| Catalog search index | `analytics/value-index.ts`: texts hashed, vectors cached in `catalog_vectors` and searched in Milvus collection `semantic_catalog_<model>` | An approved catalog version | For a leftover word: the value, column or metric it most likely names, as a suggestion | Planner (`similarity.ts`), alias suggestions | VERIFIED: `value-index.test.ts` (20), `value-index.integration.test.ts` on the real model |
| LangGraph, onboarding | `semantic/onboarding-graph.ts`, `semantic/checkpointer.ts` (`graph_checkpoints`, `graph_writes` in SQLite, `durability: "sync"`) | Connector, views | A run that stops at `await_clarification` and `await_approval` and resumes with the same thread id | `service.ts` `advance` after every answer and decision | VERIFIED: contract 3 (closed and reopened on the same file); `semantic.onboarding.test.ts`; recovery (advanced twice, expired) |
| LangGraph, analytics | `semantic/analytics-graph.ts`, same checkpointer (`durability: "exit"`) | A question, the asker, the bot's grants | An answer with an outcome: `completed`, `needs_clarification`, `pending_approval`, `blocked`, `failed` | Route `POST analytics/ask`, `semantic/runs/:id/resume` | VERIFIED: contracts 8 to 11; recovery (resumed twice, withdrawn mid-request); live G |
| Analytics engine | `analytics/planner.ts`, `compiler.ts`, `answers.ts`, `semantic/readiness.ts` | A question, the granted catalogs | A typed plan, compiled SQL with bound values, a rendered answer with caveats | The analytics graph | VERIFIED: contract 9, 11; live G (the count equals hand-written SQL run by the admin login) |
| Conversation memory | `analytics_queries.plan_json` (`answers.ts` `previousPlan`) | The last answered plan of a conversation | The metric and filters for a follow-up, for 30 minutes | Planner | VERIFIED: `semantic.analytics.test.ts` "a catalog written by hand keeps working" |
| Evidence memory | `clarification_requests`, `clarification_answers`, `semantic_approvals`, `audit_events` | Questions, answers, decisions | Who said what, in which role, what was read from it, what it led to | The Meaning tab, `GET semantic/definitions/:id` | VERIFIED: contract 4, 5; live C-E |
| Frontend | `fe/desktop/.../SemanticTab.tsx`, `AnalyticsAnswerView.tsx` | `GET semantic/overview` | The inbox of questions, proposals, the glossary, onboarding, roles, and the vector index's state | People | VERIFIED: `SemanticTab.dom.test.ts` (3), routes test (2). Not run in a browser in this audit |
| Authentication and tenant isolation | `request-auth.ts`, `principal.ts`, `roles.ts`; `workspace_id` on every table and in every Milvus filter | A session | A principal; refusals on the audit log | Every route and service method | VERIFIED: contract 14; governance "two organizations"; index sync "never finds one workspace's definition from another"; live on Milvus |
| Background jobs | `service.ts` `start`: a timer that runs the index queue when something waits and the housekeeping every six hours | Queued jobs, expiry dates | Vectors written, expired runs and questions closed | The running server (`host/agent-platform-host.ts`, `background: true`) | PARTIAL: the pass that a change queues is tested in a started platform ("runs the queue by itself"); the 60-second timer and the six-hourly housekeeping are tested only by calling what they call |

## 3. Defects found, and what was done

| # | Where | What was wrong | Evidence | Fix | Regression test |
|---|---|---|---|---|---|
| 1 | Registry → index (`retrieval.ts`, `service.ts`) | An approved definition got its vector only at the next server start: `embedPending()` was called from `sweep()`, and `sweep()` ran once, at start. A failure was swallowed (`.catch(() => 0)`). Until a restart, the definition was found by name only, and nothing said so. | Code inspection, then the test: after approval `status.pending` is 1 and Milvus is empty | A job queue (`semantic_index_jobs`) with the states pending, processing, completed, retryable, failed, superseded; a pass started shortly after every change and on a timer; failures kept, retried with a growing wait, reported | `semantic.index-sync.test.ts`, all 17 |
| 2 | Embedding client (`ollama.ts`) | `ollamaEmbedder` returned `null` both for "no model configured" and for "the model failed", so a failure looked like nothing to do | Code inspection | It throws on failure and returns `null` only when no model is chosen | "reports a job as failed after its attempts are used up" |
| 3 | Clarification → interpreter (`interpret.ts`) | "A completed lift is a state transition **from zero to one**" was not understood: the states were read as the words `zero` and `one`, which no column holds | Probe with the audit's own sentence: the question stayed open with "No profiled column holds both zero and one" | A state said as a number word is read as the stored number, only when no column holds the word and one holds the number | Contract 4, live C-E (both use that sentence) |
| 4 | Clarification → validation (`clarifications.ts`) | After one incomplete answer, every later answer was read together with it. A wrong first attempt (`5 → 9`) was read into the right one, so the question could never be answered | Probe: wrong then right answer left the question open with the first answer's follow-up | An answer that is complete by itself replaces the incomplete one; only an answer that is not is read together with it | Contract 4 |
| 5 | Analytics graph, resume (`analytics-graph.ts`) | A waiting question resumed twice at once ran its query twice, stored two answers, and one caller got an answer without its value | Probe: 2 queries, 2 `completed` rows | The run is taken before anything is awaited; the second caller is told it is already being continued | Recovery "gives one answer when a waiting question is resumed twice" |
| 6 | Readiness → execution (`analytics-graph.ts`) | The definition was checked when the plan was made and not again before the query ran, so one withdrawn or corrected in between could still be used | Code inspection; test withdraws it inside the gate | The definition is compared with what is approved, and the gate run again, immediately before execution | Recovery, two tests under "a definition that changes while an answer is being prepared" |
| 7 | Catalog index (`value-index.ts`) | `prune()` existed and nothing in the server called it: vectors of values no approved catalog used any more were never removed | `grep`: one caller, a test | Building a catalog's index prunes; pruning also removes from Milvus | `value-index.test.ts` "drops vectors no approved catalog uses" |
| 8 | Traceability (`sql-connectors.ts`) | The SQL audit record did not carry the run id, so a question could not be followed to the query it ran | Code inspection | `run` takes a `trace` and writes it; the graph passes its run id | Contract 11, live G |
| 9 | Planner and both indexes (`planner.ts`, `retrieval.ts`, `value-index.ts`) | "How many lifts did we complete yesterday?" matched the approved metric, yet "complete" was treated as a leftover word and looked up by meaning in both indexes: 2 embedding calls and about 590 of 600 ms per question | Measured: 42 embedding calls for 20 questions | A form of a word in the chosen metric's own name is not a leftover word; question vectors are reused | Measured again: 0 calls, 15 ms (section 7); live "answers an exact approved name without asking the embedding model or Milvus" |

Two further changes were not defects but follow from using Milvus:

- **Bounded reads.** A Milvus search at strong consistency took 200 to 600 ms on this machine, at bounded staleness about
  2 ms. Searches ask for strong consistency only for six seconds after this process wrote to the collection. A bounded
  read can miss a vector written seconds ago or return one removed seconds ago; neither matters, because a hit is an id
  that is checked against the platform database and the registry before it is used.
- **One Milvus, two users.** The Knowledge Base already keeps its passage vectors in Milvus
  (`knowledge-base/vector-store.ts`, [vector-database.md](vector-database.md)). The two search indexes use the same
  instance, the same `OMB_MILVUS_URL` and `OMB_MILVUS_TOKEN`, and collections of their own.

## 4. Architecture as implemented

```mermaid
flowchart TB
  subgraph SRC["SQL Server (customer)"]
    V["Approved views"]
  end

  subgraph PDB["agent-platform.db (SQLite): the source of truth"]
    SNAP["schema_snapshots<br/>column_profiles"]
    PROP["semantic_proposals<br/>catalog_proposals"]
    CLR["clarification_requests<br/>clarification_answers"]
    REG["semantic_definitions<br/>semantic_approvals"]
    CAT["sql_mapping_sets<br/>(approved catalog)"]
    IDX["semantic_index (words)<br/>semantic_examples"]
    JOBS["semantic_index_jobs"]
    CV["catalog_vectors (cache)"]
    CKPT["graph_checkpoints<br/>semantic_runs"]
    AQ["analytics_queries<br/>audit_events"]
  end

  subgraph MILVUS["Milvus: vectors and ids only"]
    MG["semantic_glossary_&lt;model&gt;"]
    MC["semantic_catalog_&lt;model&gt;"]
  end

  OLL["Ollama (loopback)<br/>chat model, embedding model"]

  V -- "read-only login, guarded SELECT" --> DISC["discovery.ts / profiling.ts"]
  DISC --> SNAP
  SNAP --> ONB["Onboarding graph (LangGraph)"]
  ONB -- "evidence as data" --> OLL
  ONB --> PROP
  ONB --> CLR
  ONB <--> CKPT
  CLR -- "answer" --> INT["interpret.ts<br/>checkTransition on real rows"]
  INT -- "typed drafts + evidence" --> REG
  REG -- "approver's decision" --> CAT
  REG -- "event" --> IDX
  IDX --> JOBS
  JOBS -- "embed text" --> OLL
  JOBS -- "upsert / delete, retried" --> MG
  CAT -- "approved version" --> CV
  CV --> MC

  Q["Question"] --> AG["Analytics graph (LangGraph)"]
  AG -- "1. approved names (exact)" --> CAT
  AG -- "2. concepts, 3. verified examples" --> IDX
  AG -. "only for wording nothing matched" .-> MG
  AG -. "leftover word" .-> MC
  AG -- "readiness gate, again before execution" --> REG
  AG -- "typed plan → compiled SQL → sql-guard" --> V
  AG <--> CKPT
  AG --> AQ
  AG -- "unknown word" --> CLR
```

What the diagram is meant to make plain:

- **One source of truth.** Definitions, approvals, evidence and the catalog are rows in `agent-platform.db`. Milvus holds
  a vector, the workspace, a kind, an entry id, the registry id and version, and a hash of the text. It holds no title,
  definition, synonym or value.
- **The index follows the registry, through a queue.** A registry change writes the index's words in the same
  transaction and queues a job for the vector. The job is retried until it completes or is reported as failed.
- **A hit decides nothing.** Every hit is looked up again in the platform database (is the entry still findable, is this
  the vector of its current text) and in the registry (is the record approved, is this its version).
- **Two workflows, one checkpoint store.** Both graphs write checkpoints to the same SQLite file through
  `PlatformCheckpointSaver`. Checkpoints hold ids, names and statuses, not rows.

## 5. The fourteen interfaces

`semantic.contracts.test.ts` follows one definition through all of them, on real rows, with the platform database
closed and reopened part-way through.

| # | Interface | What crosses it | Status |
|---|---|---|---|
| 1 | Metadata → semantic interpreter | Every column with type, nullability, size and description; profile aggregates; tenant, source, view; one fingerprint | VERIFIED |
| 2 | Interpreter → proposal storage | One row per finding with its evidence; a second run adds none | VERIFIED |
| 3 | Clarification → workflow resume | A run waiting in `needs_clarification` survives a restart and moves when its question is answered and approved; a repeated answer is one answer | VERIFIED |
| 4 | Clarification → validation | An explanation checked against the structure and the rows; a rule on values no column holds is not a proposal | VERIFIED |
| 5 | Approval → registry | Only an approver who did not give the answer; version 1 with its history; meaning and source are two records | VERIFIED |
| 6 | Registry → search index | An index entry at once; a vector keyed to the registry id and version once the queue has run | VERIFIED |
| 7 | Search index → canonical registry | A tampered index entry stops being authoritative; one pointing at nothing is dropped; a rebuild restores it | VERIFIED |
| 8 | Registry → analytics planner | Another employee's question planned on the approved metric; the answer records definition id and version; earlier askers' words become verified examples | VERIFIED |
| 9 | Planner → SQL validator | One SELECT, `LAG ... OVER (PARTITION BY ... ORDER BY ...)`, repeats collapsed, dates and states as parameters | VERIFIED |
| 10 | SQL validator → executor | DELETE, a second statement, a system table and an ungranted table: refused, audited, nothing run | VERIFIED |
| 11 | Executor → answer | The number equals hand-written SQL; caveats for what the rule could not count; one run id on the ask, the query and the stored answer | VERIFIED |
| 12 | Schema drift → mapping invalidation | A changed column makes the metric stale: no query, examples stop resolving, the index stops calling it current; an approver revalidates | VERIFIED |
| 13 | Revocation → retrieval invalidation | A withdrawn definition is found by nothing and runs nothing at once; its vector is removed when the queue runs | VERIFIED |
| 14 | Authorization → all paths | Another workspace, a member, a person without the bot: refused on resolve, overview, answer, approve, propose, onboarding, index actions, resume | VERIFIED |

## 6. End-to-end demonstration

`semantic.live.integration.test.ts`, section "the lift scenario on a SQL Server database of its own", is the
demonstration. It creates `LatchIT_<random>` with the synthetic latch history, a view, two extended properties and a
login that may only SELECT from the view, runs the engine as that login through the production driver, and drops the
database and the login afterwards.

| Step | What happens | Checked |
|---|---|---|
| A. Discovery | The view is read as SQL Server describes it | Types, `nvarchar(20)`, both descriptions; the two states with counts 7 and 9 in the question; every proposal names tenant, source and fingerprint |
| B. Ambiguity | Alice asks "How many lifts happened today?" | `needs_clarification`; no query reached SQL Server |
| C. Clarification | Carol answers "A completed lift is a state transition from zero to one for each LatchID. The same latch can perform multiple lifts." | A `transition_count` metric: entity `LatchID`, state `State`, 0 → 1, ordered by `EventTime`, repeats collapsed, 30 days read back |
| D. Validation and approval | The rule is run on the rows before anyone approves; Carol may not approve her own answer; Bob approves | Evidence "sampled 16, entities 4"; 403 for Carol; `approved`, version 1 |
| E. Persistence | The registry holds the metric; the clarification holds the words, who said them and what they led to | Read back from the registry and the clarification |
| F. Index sync | The vector is written to Milvus | `synced` equals `entries`; Milvus lists the entry with the version |
| G. Reuse | Bob, in a new conversation: "How many lifts did we complete yesterday?" | Answered 1, no clarification; 4 for 1 January in two other wordings, with the caveat about 2 events with no earlier state; each equal to hand-written SQL run by the admin login; the run id on the ask, the query and the stored answer |
| | "Count latch cycles." | Not answered: nobody approved that as the same thing |
| | Read-only | An INSERT and a SELECT on the base table through the engine's login are refused by SQL Server |
| H. Negative | The view's `State` becomes `varchar` | The metric is stale; the question is not answered; no query runs |

The remaining negative cases of phase 8 are in the suites without a SQL Server: missing history and missing ordering
(`semantic.latch.test.ts`), unverified state meanings (`semantic.onboarding.test.ts`), unauthorized and cross-tenant use
(contract 14, `semantic.governance.test.ts`), revoked and conflicting definitions (contract 13, governance).

A walkthrough with nothing to install is `devops/scripts/agent-app/semantic-demo.ts`.

## 7. Measurements

`devops/scripts/agent-app/semantic-measure.ts`, on this machine (Apple silicon laptop), SQL Server 2022 and Milvus 2.5.4
in Docker, Ollama on loopback. Workload: the synthetic latch history, one view, 5 columns, 16 rows. These numbers are
the engine's own overhead. They say nothing about a large view, a remote database or concurrent users.

| Stage | Result |
|---|---|
| Metadata discovery | 218 ms the first time; 16 ms (p50) and 18 ms (p95) for a structure that has not changed, which is recognised as unchanged |
| Profiling, 5 columns | 19 ms (p50), 20 ms (p95); with a row limit of 10, 10 rows are read |
| Semantic inference, `qwen2.5:7b-instruct` | 8.5 s, 1 call, 562 prompt tokens, 473 output tokens, 5 of 5 columns described; the same evidence again: 0 calls, under 1 ms |
| Onboarding without the model | 37 ms; 3 questions opened; 0 model calls |
| Asking about an undefined word | 7 ms |
| Answer, validated against the rows | 49 ms |
| Approval and publication | 2 ms |
| Approval → findable by meaning | 80 ms for 4 entries (embedding and Milvus write) |
| Registry lookup, exact name | 0.6 ms (p50), 1.6 ms (p95); 0 embedding calls |
| Lookup by meaning, new wording | 17 ms (p50), 19 ms (p95): one query embedding, one Milvus search |
| Lookup by meaning, same wording again | 2.4 ms (p50), 6.5 ms (p95): the question's vector is reused |
| Lookup by meaning within 6 s of a write | about 400 ms: strong consistency is asked for |
| Question end to end, 20 runs | 14.5 ms (p50), 24 ms (p95), 31 ms the first time; the database round trip is 9 to 11 ms of it |
| Model use for those 20 questions | 0 chat calls, 0 embedding calls, 0 tokens |
| Second onboarding of the same view | 20 ms, 2 definitions reused, 0 model calls |
| Rebuild and repair of the index | 0 texts embedded again |

Before the fixes of defect 9, the same question took 600 ms (p50) and made 42 embedding calls in 20 runs.

## 8. Test results

Commands, run from the repository root with Node 24:

```bash
pnpm typecheck
```

```bash
pnpm exec oxlint --deny-warnings .
```

```bash
pnpm exec vitest run --config fe/desktop/vite.config.ts --root . --exclude "**/*.e2e.test.*" --exclude "**/*.integration.test.*" be/ai/server/agent-platform be/ai/server/routes/agent-platform.test.ts be/ai/server/routes/agent-platform-semantic.test.ts be/ai/server/routes/sqlserver-connections.test.ts be/ai/server/request-auth.test.ts be/ai/server/knowledge-base fe/desktop/src/components/bot-builder fe/desktop/src/locales
```

The live suites take their targets from the environment (see the head of each file):

```bash
pnpm exec vitest run --config fe/desktop/vite.config.ts --root . be/ai/server/agent-platform/analytics/analytics.integration.test.ts be/ai/server/agent-platform/analytics/value-index.integration.test.ts be/ai/server/agent-platform/semantic/semantic.live.integration.test.ts
```

| Check | Result |
|---|---|
| Typecheck, frontend and server | Clean |
| Lint, warnings denied | Clean |
| Locale check | Valid: 17 languages, 11,617 English strings |
| Targeted suites, 63 files (the engine, its routes, the Knowledge Base whose Milvus it shares, Bot Builder, locales) | 599 passed, 7 skipped (the live ones, without their variables), 3 todo, 0 failed |
| `pnpm test:packaged-server` (the server bundled and started) | Pass |
| `devops/scripts/agent-app/semantic-demo.ts` | Runs to the end, 11 steps |
| `semantic.contracts.test.ts` | 14 passed |
| `semantic.index-sync.test.ts` | 17 passed |
| `semantic.recovery.test.ts` | 9 passed |
| `semantic.latch.test.ts`, `governance`, `onboarding`, `analytics` | 12, 8, 12, 10 passed |
| `routes/agent-platform-semantic.test.ts` | 3 passed |
| `value-index.test.ts` | 20 passed |
| Live: `semantic.live.integration.test.ts` | 19 passed: Milvus contract 7, glossary on Milvus with real embeddings 5, SQL Server scenario 7 |
| Live: `analytics.integration.test.ts`, `value-index.integration.test.ts` | 9 passed, 1 skipped (needs `OMB_TEST_OLLAMA`) |
| The repository's whole suite, e2e files excluded: 2,525 files | 35,832 passed, 115 skipped, 3 todo, 4 failed. None of the four is in code this work changed: see below |

The whole suite runs with one worker unless `OMB_VITEST_WORKERS` is set (`OMB_VITEST_WORKERS=8` here; it took 8
minutes). That run was made before pull requests 45 and 46 were merged into `main`. Its four failures, each reproduced
by itself:

| Test | Why it failed | Now |
|---|---|---|
| `devops/scripts/agent-app/server-installer.test.ts` "writes the Caddyfile and the server's settings the manual Compose setup uses" | The Compose file had gained a `milvus` service and `OMB_MILVUS_URL`; the installer's embedded Compose file had not | Fixed on `main` by pull request 45: the installer and `update.sh` run Milvus. Passes on this branch |
| `be/ai/server/bot-box/env.test.ts` "every OMB_ name the server knows has a decision" | `OMB_CHIEF_ROUTING` was named in neither list | Fixed by pull request 45. Passes on this branch |
| `fe/desktop/src/lib/i18n.test.ts` "is true only for a pack other than English that has every English key" | The test asked it of a pack that is not kept complete | Fixed by pull request 45. Passes on this branch |
| `be/ai/server/bot-box/program-trust.test.ts` "the server's PATH keeps the app's own engines and the system's, never HOME's program folders" | Stray files in the home folder of the machine it ran on, found through its PATH | Not a fault of the repository. The files are gone and it passes |

## 9. Production readiness

Each row says how it was verified: I (code inspection), U (tests with stand-ins), T (tests on real rows in an in-memory
database, real platform database file), R (real SQL Server, Milvus or model on this machine).

| Subsystem | Verdict | Verified by | What keeps it from PASS, if anything |
|---|---|---|---|
| SQL connection, read-only execution, guard | PASS | I, U, T, R | |
| Metadata discovery | PASS | I, T, R | Azure SQL not run |
| Bounded profiling and privacy of samples | PASS | I, T, R | |
| Semantic inference with the local model | PARTIAL | I, U, R | One model, one small view measured here; a 40-column view was run earlier (see [semantic-audit-and-tests.md](semantic-audit-and-tests.md)). No accuracy benchmark over many views |
| Interpretation of people's answers | PARTIAL | I, T, R | Rules it can state exactly (transition, filtered count, sum, average, distinct count, ratio, code meanings, time basis). Free wording outside those needs the model or a structured answer |
| Registry: versions, approval, correction, deprecation, staleness | PASS | I, T, R | |
| Clarification and evidence | PASS | I, T, R | |
| Glossary index: words | PASS | I, T, R | |
| Glossary index: vectors in Milvus, sync queue | PASS for one server process | I, U, R | Two server processes on one database were not tested; jobs are claimed atomically, the timer is not coordinated |
| Catalog search index in Milvus | PASS | I, U, R | Thresholds measured on one model and one small catalog |
| Vector thresholds | PARTIAL | R | Measured on `qwen3-embedding:0.6b` only; another model only suggests |
| LangGraph workflows, durable checkpoints, resume | PASS | I, T | Checkpoints are in SQLite: one server process |
| Analytics pipeline to answer | PASS | I, T, R | |
| Tenant isolation | PASS | I, T, R | |
| Roles and approval permissions | PASS | I, T | |
| Recovery: retries, expiry, double actions, mid-request changes | PASS | I, T, U | |
| Background work (queue, housekeeping) | PARTIAL | I, U | A change starts a pass by itself, tested. The 60-second timer and the six-hourly housekeeping are tested only through the functions they call |
| Frontend | PARTIAL | U | DOM tests only; not exercised in a browser in this audit |
| Milvus deployment recipes | PARTIAL | I, R | They came with the Knowledge Base's Milvus change; the installer and `update.sh` were brought in line by pull request 45. The live tests ran against the container `pnpm demo start` creates; neither the Compose recipes nor an installed server were started in this audit |
| Load, concurrency at scale, large views | NOT TESTED | | |
| Azure SQL | NOT TESTED | | |
| Document ingestion (PDF, Word) | NOT APPLICABLE | I | Plain text only; nothing in the engine needed more |

## 10. Acceptance criteria

| Criterion | Met | Evidence |
|---|---|---|
| Metadata reaches semantic inference correctly | Yes | Contract 1; live A; real model described 5 of 5 columns |
| Semantic proposals are persisted | Yes | Contract 2 |
| Ambiguities generate appropriate clarification requests | Yes | Contract 1; `semantic.onboarding.test.ts` |
| Clarification state survives a restart | Yes | Contract 3; onboarding "continues a run … across a restart"; latch "carries a waiting question across a restart" |
| Authorized approval activates versioned knowledge | Yes | Contract 5; live C-E |
| Approved definitions are available through the registry | Yes | Contract 5, 8 |
| Search and RAG discover permitted, current knowledge | Yes | Contracts 6, 7; live on Milvus |
| Registry and index versions stay synchronized or fail safely | Yes | Index sync suite; contract 13 |
| Original clarification evidence is traceable | Yes | Contract 4, 5; live C-E |
| Verified question examples are reusable | Yes | Contract 8; `semantic.analytics.test.ts` "the order memory is consulted in" |
| Different authorized users reuse approved knowledge | Yes | Contract 8; live G |
| Tenant boundaries are enforced | Yes | Contract 14; governance; index sync; live Milvus |
| Derived business metrics generate correct SQL | Yes | Contract 9, 11; live G against hand-written SQL |
| SQL cannot use unsupported business assumptions | Yes | Readiness gate; contract 12, 13; recovery |
| Schema changes invalidate impacted mappings | Yes | Contract 12; live H |
| Revoked definitions cannot drive new queries | Yes | Contract 13; recovery "withdrawn after the plan was checked" |
| All critical connections have integration tests | Yes | Section 5 |
| Existing features pass regression testing | Yes | The whole suite: 35,832 passed; four failures in code this work did not change, three since fixed on `main` and one caused by the test machine, all four passing now (section 8) |
| Operational failures are observable and recoverable | Yes | Index status, jobs, audit; recovery suite |

## 11. What remains

- **Not run:** Azure SQL; a view with millions of rows; a second embedding model; two server processes on one platform
  database; a load test; the Meaning tab in a browser.
- **Milvus is assumed to be reachable** at `OMB_MILVUS_URL` (default `http://127.0.0.1:19530`) whenever an embedding
  model is chosen. When it is not, both indexes match words only and say so; nothing else stops working.
- **No installed server was started with Milvus in this audit.** The installer and `update.sh` write the `milvus`
  service since pull request 45; that was checked by their tests, not on a server.
- **Two Milvus clients.** `knowledge-base/vector-store.ts` and `agent-platform/vector-store.ts` both speak Milvus's
  REST API. Their collections differ on purpose (a passage is shared by every library; a glossary entry belongs to one
  workspace), but the request code could be one module. It was left as two so the Knowledge Base's code, merged the
  same day, was not rewritten under it.
- **A second copy of each vector** is kept in the platform database (`semantic_index.embedding`, `catalog_vectors`). It
  is what lets a lost collection be refilled without the model, and it is never searched.
- **The glossary index embeds a verified example's question** as the asker wrote it. It is the only text from a person's
  question that reaches the embedding model, and only after the question led to an approved definition or a steward
  confirmed it.
- **The 60-second timer and the six-hourly housekeeping are not under test** as timers. A change starting its own pass
  is. If a timer does not run, `POST semantic/index/sync` and a restart both run the queue.
