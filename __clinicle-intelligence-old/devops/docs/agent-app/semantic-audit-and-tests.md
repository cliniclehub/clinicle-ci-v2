# The semantic layer: audit, test report and known limits

What was found in the repository before the semantic layer was built, what was changed, what was run to check it,
and what is still not done. Dated 2026-11-19. The design is in [semantic-layer.md](semantic-layer.md).

## 1. Repository audit

### What was there

The Data Context Engine is TypeScript on Node 24 under `be/ai/server/agent-platform/`, with SQLite
(`agent-platform.db`, through `node:sqlite`) for its own state and `tedious` for SQL Server. There is no Python
backend in this repository (`be/README.md` names `be/app/` as not present yet). It already had, and it was sound:

- deterministic discovery with fingerprints and drift reports (`analytics/discovery.ts`);
- privacy-aware bounded profiling inside the tenant row filter (`analytics/profiling.ts`);
- a metadata agent whose output is checked against the snapshot and profile (`analytics/metadata-agent.ts`);
- a versioned catalog with a separate approval step (`sql-connectors.ts`, mapping sets);
- a typed plan of catalog ids, a deterministic planner and compiler, and a T-SQL guard (`analytics/planner.ts`,
  `analytics/compiler.ts`, `sql-guard.ts`);
- read-only execution in a transaction that is always rolled back (`mssql-driver.ts`);
- one authorizer that intersects person, bot version, catalog audience and connection on every call
  (`authorization.ts`), and an audit log.

The model already wrote no SQL and saw no rows. So this was an extension, not a rewrite.

### What each part became

| Component | Decision | Why |
|---|---|---|
| SQL guard, read-only driver, authorizer, audit, catalog versioning | **Reuse** | Correct and tested; the new work goes through them unchanged |
| Planner, resolver, time handling, answer wording | **Reuse**, small extensions | A hint from memory and a repair note are passed to the planner; wording moved into `render()` |
| Model client (`analytics/ollama.ts`) | **Refactor** | Root cause of the metadata failures (below) |
| Metadata agent | **Refactor** | Batching, leniency, caching, unsupported metrics |
| Profiler | **Refactor** | Failure handling, atomic writes, limits, coded integers |
| Discovery and the SQL Server driver | **Extend** | Sizes, keys, view sources, refusal of a cut-off list, a change hook |
| Compiler and catalog contract | **Extend** | Transition counts, more filter operators, rates over sums and distinct counts |
| `analytics.ask()` | **Refactor** into steps | So one implementation serves the graph and the straight path |
| Semantic registry, clarifications, roles, readiness gate | **Create** | Did not exist: meaning was only ever a whole catalog approved at once |
| LangGraph workflows and checkpointer | **Create** | The existing workflow engine runs fixed step lists for bot delegation; it has no conditional routing and no way to wait for a person's answer |
| Search index over the glossary, example library | **Create** | Did not exist |
| Interface | **Extend** | A Meaning tab in the existing Bot Builder |

Not added: a graph database, a message queue, a Python service, multiple cooperating agents, Docling. Milvus was added
afterwards, on the same day, as the vector database of the two search indexes: see
[integration-audit.md](integration-audit.md), which also holds the later test counts.
None was needed.

### Defects found

Each was confirmed by reading the code and, where noted, by running it.

| # | Defect | Where | Evidence | Severity | Fix | Regression test |
|---|---|---|---|---|---|---|
| 1 | **The model's context was never sized.** Ollama loads a model at 4,096 tokens unless told otherwise, and cuts what does not fit without an error | `ollama.ts` `ollamaJsonModel`: `options: { temperature: 0 }` only | Live, qwen2.5:7b: `/api/ps` showed `context_length: 4096`. A 13-column view cost 1,012 prompt + 1,469 reply tokens, about 190 per column. A 40-column view (2,410 + 2,473 tokens) returned **21 of 40 columns**, `done_reason: "stop"`, no error; the `Status` column was among the missing | High: silently incomplete catalogs | `num_ctx` and `num_predict` on every call; a prompt that cannot fit is refused before sending; a cut reply or a full window is an error | `analytics.stability.test.ts` "the model client" (3 tests) |
| 2 | **A whole view went in one call**, so cost and failure both grew with its width | `metadata-agent.ts` `propose` | Same run as 1 | High | Ten columns per call plus a summary; a cut batch is halved; a missing column is asked for again, then recorded as not described | "the metadata agent on a view wider than one model call" (6 tests); live: 40 of 40 columns in 5 calls of about 1,700 tokens |
| 3 | **One field over a limit failed the whole proposal** (a ninth synonym, a 61-character synonym) | `metadata-agent.ts` `modelOutput` used for both the schema and the parse | Reading; the schema's `max` values | Medium | The reply is read leniently and trimmed to the limits | "halves a batch… and trims a reply that says too much" |
| 4 | **The model's guesses about codes could reach a draft catalog.** A metric "Delivered = Status 3" passed every check because 3 was an observed value | `checkProposal`, `accept` | Live on the 40-column view: a metric named "Failed Delivery Rate" defined as a count of `FailedAt` where `IsBillable = true` was returned as valid | High: wrong business meaning | Unsupported metrics carry the reason and are never added on accept; they become questions | `semantic.onboarding.test.ts` "turns a model's guesses into questions" |
| 5 | **Integer status codes were profiled as numbers**: minimum, maximum, average, and no values | `profiling.ts` `strategyFor` | Reading; the profile of an `int` `Status` | High for the stated goal: codes could not be shown to anyone | An integer column with at most 30 distinct values is a code and its values are counted | "counts the values of an integer code"; onboarding tests |
| 6 | **A profiling failure was an unexplained HTTP 500**, and left the columns written before it failed | `sql-connectors.ts` `readTrusted` did not wrap driver errors; `profile` wrote row by row | Reading: `routes/agent-platform.ts` answers a non-`PlatformError` with a generic 500 | Medium | The error names the cause with a hint and is audited; a profile is written whole or not at all | "says why a profile failed, and writes none of it" |
| 7 | **A column named like an identifier was counted whatever its type** (`RowVersionKey timestamp`, `DocumentRef xml`) | `strategyFor`: the name test came before the type test | Reading | Medium: one such column fails the whole profile | Identifier profiling only for types SQL Server can count and measure | "never asks SQL Server to count or measure a type it cannot" |
| 8 | **Value queries had no shared limit**: one query per categorical column, one after another, each with its own timeout | `profile` | Reading | Medium on wide views | A time budget and a concurrency limit for the profile as a whole | covered by the profiling tests |
| 9 | **A cut-off schema was stored as if complete** past 20,000 columns | `mssql-driver.ts` `discover` ignored `truncated` | Reading | Medium: the next snapshot would report views as removed | The snapshot is refused with the reason | none (needs a server with that many columns) |
| 10 | **A change of size was invisible**: `decimal(10,2)` to `decimal(18,4)`, `varchar(10)` to `varchar(40)` | `discovery.ts` `fingerprint`; the driver read no precision or scale | Reading | Medium | Sizes are read, fingerprinted and diffed | "structure changes the fingerprint used to miss" (2 tests); live: sizes read from SQL Server 2022 |
| 11 | **A model outage was recorded as a question the data cannot answer** | `answers.ts` `ask`: a planner error became `status: "unsupported"` | Reading | Medium: failures hidden in the history | A failed planner is `outcome: "failed"` with its category | `semantic.analytics.test.ts` "reports a planner that failed as a failure" |
| 12 | **A query failure and a refusal were the same answer** (`status: "refused"`) | `answers.ts` | Reading | Low | `outcome` tells `failed` from `blocked` | same file |
| 13 | **Clarifying questions and the model's `unresolvedQuestions` were never kept** | `planner.ts`, `metadata-agent.ts` `accept` | Reading | High for the stated goal | Questions are persisted, deduplicated, answered and approved | the semantic suites |
| 14 | **Drift was reported and nothing acted on it**: a metric over a retyped column kept running | `discovery.ts` `impact` | Reading | High | Stale marking and the readiness gate | latch and analytics tests |
| 15 | **Asking for the same proposal twice called the model twice** and stored two proposals | `propose` | Reading | Low (cost) | The same evidence returns the pending proposal | "returns the pending proposal for the same evidence" |
| 16 | **The retry after an invalid reply did not show the model what it had said** | `ollamaJsonModel` | Reading | Low | The previous reply is included | "asks once more for a reply that does not validate" |

Checked and found not to be problems: SQL Server dialect or permission errors in discovery (the eight connection
checks and the live suite pass on SQL Server 2022); metadata, interpretation and SQL generation mixed in one agent
(they were already separate, and the model writes no SQL); tool calling and async handling in the engine (it calls
the model with one plain request). The absence of Docling caused none of the failures: every one of them is in how
SQL metadata was sent to and read back from the model, or in the profiler.

## 2. What was implemented

New, under `be/ai/server/agent-platform/semantic/` unless said otherwise:

| File | Lines | Role |
|---|---|---|
| `schema.ts` | 204 | Tables |
| `roles.ts` | 71 | Who explains, who approves |
| `registry.ts` | 539 | Versioned definitions, approvals, staleness, publication into the catalog |
| `clarifications.ts` | 333 | Questions and answers: deduplication, idempotency, conflicts |
| `interpret.ts` | 375 | Reading an explanation into typed definitions |
| `ambiguity.ts` | 167 | Deciding what must be asked |
| `readiness.ts` | 95 | The gate before SQL |
| `retrieval.ts` | 273 | Search index, example library, documents |
| `checkpointer.ts` | 133 | LangGraph checkpoints in `agent-platform.db` |
| `runs.ts` | 82 | The index of runs |
| `onboarding-graph.ts` | 344 | Workflow A |
| `analytics-graph.ts` | 584 | Workflow B |
| `service.ts` | 300 | Assembly and the people-facing operations |
| `be/ai/shared/semantic.ts` | 312 | Wire types |
| `be/ai/server/routes/agent-platform-semantic.ts` | 165 | HTTP routes |
| `fe/desktop/src/components/bot-builder/SemanticTab.tsx` | 248 | The Meaning tab |
| `devops/scripts/agent-app/semantic-demo.ts` | 62 | The walkthrough |

Changed: `analytics/ollama.ts`, `metadata-agent.ts`, `profiling.ts`, `discovery.ts`, `compiler.ts`, `catalog.ts`,
`planner.ts`, `resolver.ts`, `answers.ts`, `language.ts`; `mssql-driver.ts`, `sql-connectors.ts`, `schemas.ts`,
`db.ts`, `platform.ts`, `platform.testkit.ts`; `routes/agent-platform.ts`, `request-auth.ts`;
`be/ai/shared/agent-platform.ts`; in the interface `BotBuilder.tsx`, `AnalyticsAnswerView.tsx`, `api.ts`, and
`en.json` and `ar.json` (77 strings each); `package.json` and the lockfile.

Three existing tests were edited, each for an intended change: two assertions that compared an answer for exact
equality now allow the added `outcome` and `runId` (`analytics.fixes.test.ts`, `analytics.integration.test.ts`), and
the Bot Builder's list of tabs gained *Meaning* (`BotBuilder.dom.test.ts`).

In the same branch, built by a parallel session and not described here: the catalog search index
(`analytics/value-index.ts`, `analytics/similarity.ts`, `AliasSuggestionsPanel.tsx`;
[catalog-search-index.md](catalog-search-index.md)). The analytics graph plans through it.

## 3. Test report

Everything below was run on 2026-11-19 on macOS with Node 24.22.3. A count is given only for what was run.

### Automated

| Suite | Tests | Result |
|---|---|---|
| `semantic/semantic.latch.test.ts` | 12 | Pass |
| `semantic/semantic.governance.test.ts` | 8 | Pass |
| `semantic/semantic.onboarding.test.ts` | 12 | Pass |
| `semantic/semantic.analytics.test.ts` | 10 | Pass |
| `analytics/analytics.stability.test.ts` | 14 | Pass |
| `routes/agent-platform-semantic.test.ts` | 2 | Pass |
| `fe/…/bot-builder/SemanticTab.dom.test.ts` | 3 | Pass |
| All of the above with every suite that existed before in `be/ai/server/agent-platform`, the agent-platform, SQL Server connection and request-authorization route tests, the Bot Builder interface tests and the locale tests (the Arabic rules included): 46 files | 416 passed, 6 skipped (they need a live server), 3 marked to do | Pass |
| `pnpm i18n:check` | 17 languages, 11,611 English strings | Pass |
| `pnpm typecheck` (server and interface) | | Pass |
| `pnpm lint` (`oxlint --deny-warnings .`) | | Pass |

The semantic tests execute real SQL. Their driver (`semantic.testkit.ts`) is an in-memory DuckDB that runs the
statements the profiler and the compiler emit, after a mechanical change of spelling (brackets, `TOP`, `COUNT_BIG`,
`@parameters`, three date functions). A count asserted in a test is a count the compiled statement produced.

### The required scenarios

| # | Scenario | Where | Result |
|---|---|---|---|
| 1 | Normal metadata discovery | onboarding: "reads the view's structure, profiles it within limits" | Pass |
| 2 | Ambiguous column | onboarding: "asks what unexplained status codes mean instead of deciding"; "turns a model's guesses into questions" | Pass |
| 3 | Approved definition | governance: "keeps an answer as evidence until a data owner approves it, then versions every later correction"; latch: "publishes the approved rule" | Pass |
| 4 | Memory reuse | onboarding: "asks nothing the second time, and does not call the model again"; latch: "answers another person's phrasings" | Pass |
| 5 | Unknown source mapping | governance: "never accepts a definition on a column that does not exist"; the tax test | Pass |
| 6 | Tax example | governance: "answers invoice tax, and refuses to pass it off as tax paid to the government" | Pass |
| 7 | Messaging delivery rate | onboarding: "asks for the status meanings, the time basis and the rate's parts before it calculates anything" | Pass |
| 8 | Workflow restart | latch: "carries a waiting question across a restart"; onboarding: "continues a run that waited for people across a restart" | Pass |
| 9 | Duplicate answer | governance: "records one answer and one set of definitions for a repeated submission, and one approval" | Pass |
| 10 | Tenant isolation | governance: "keeps each workspace's meaning, questions, index and checkpoints to itself in one database file" | Pass |
| 11 | Schema change | latch: "stops answering when the column it reads changes"; analytics: a hand-written catalog whose column disappears | Pass |
| 12 | Unsafe SQL | analytics: "refuses anything a model or a person writes that is not a read of approved columns" (nine statements); "sends a refused plan back… a bounded number of times" | Pass |
| 13 | Invalid model output | stability: the model client; onboarding: "goes on without the model when its output cannot be used" | Pass |
| 14 | Calculation edge cases | analytics: "numbers at the edges" (zero denominator, empty amounts, repeated rows, the second before midnight, another time zone) | Pass |
| 15 | Unauthorized approval | latch: "keeps an analyst from explaining or approving, and audits the attempt"; governance: "refuses someone without the right" | Pass |
| 16 | Sensitive sampling | onboarding: "keeps personal values out of prompts, questions, proposals, checkpoints and the audit log" | Pass |
| 17 | Concurrent activity | governance: "sends two different answers to review"; "lets only one of two opposite decisions on the same version stand" | Pass |
| 18 | Regression | The suites that existed before, unchanged but for the three assertions named above; the live suite | Pass |
| | Latch end to end (the additional requirement) | `semantic.latch.test.ts`, all 12 | Pass |

### Run against real systems

| What | Result |
|---|---|
| The metadata agent, before the fix, on a 40-column view with qwen2.5:7b on local Ollama | Reproduced: 21 of 40 columns, no error |
| The same after the fix | 40 of 40 columns, 5 calls, 83 seconds, no invented metric |
| The metadata agent on the demo's 13-column and 7-column views | Both described in one call each (31 s, 14 s) |
| `analytics.integration.test.ts` on the clinic demo (SQL Server 2022, read-only login) | 7 passed, 1 skipped (it needs `OMB_TEST_OLLAMA`) |
| Onboarding `dbo.ci_visits` on that server | 1.2 s; one question raised; column sizes read (`decimal(8,2)`, `nvarchar(80)`, `datetime2(0)`) |
| A transition metric on that server, against SQL written by hand another way | 79 = 79, 36 = 36, 963 = 963; a monthly series and a breakdown also ran |
| A definition naming `patient_id` | Refused: an identifier of a person |
| The glossary index's vector search on qwen3-embedding:0.6b | "how often did the latches go up" and "how many times was a latch raised" found *Completed lifts* (similarity 0.60 and 0.66) and were offered as a choice, not answered; "what is the weather tomorrow" and "how many employees do we have" found nothing |
| The same model over seven glossary entries and twelve questions, to set the threshold | With a query instruction: 8 of 8 right entries ranked first, scoring 0.60 to 0.76; unrelated questions at most 0.46. Without it the two ranges overlap (0.56 against 0.64), so the instruction is sent and the floor is 0.55 |
| The packaged server (`pnpm test:packaged-server`): built with the new dependencies and started with no `node_modules` in reach | Pass, all nine checks |

**The whole repository suite** (`pnpm test`, which CI splits into shards) was started on one worker and had not
finished when this was written; only the suites listed above are reported. One failure it had shown by then is the
one described below.

**Not run:** the interface in a running application (it is covered by DOM tests only, and no screenshots were taken);
Windows or Linux; a customer's SQL Server or network; an Azure SQL database; an embedding model other than qwen3-embedding (the floor of 0.55 was measured on that one); a
load test.

**A failure that predates this work:** `fe/desktop/src/lib/i18n.test.ts` expects the Portuguese pack to have every
English key. At the commit this branch starts from it already lacks 720 of 11,511, so the test fails there too.

## Known limits

- **No joins.** A relationship can be proposed, checked against the structure and approved; no metric reads two
  views. Its cardinality is recorded as stated and is not yet verified against the data.
- **Stewards and approvers who are not administrators have no screen.** The Meaning tab is inside Bot Builder, which
  is for administrators. The API serves them.
- **Housekeeping runs at start and every six hours.** The timer itself is not under test; the functions it calls are.
- **Discovery is not scheduled.** A structure change is seen when someone takes a snapshot. Until then the readiness
  gate compares with the last snapshot there is.
- **The patterns that read explanations are English.** They recognise a transition, a filtered count, a sum, an
  average, a distinct count, code meanings and a missing source. Arabic explanations, and English ones the patterns
  miss, need the structured form or a configured model. The model's reading goes through the same checks.
- **A word nobody defined is named by the question's leftover words.** *"How many lifts were completed…"* opens a
  question about "lifts completed". The concept takes its name from the explanation ("Completed lift"), and questions
  sharing most of their words are joined into one, but two unrelated words in one question become one question.
- **A did-you-mean answer is not remembered.** Choosing an option re-asks with the option appended, as before.
- **The onboarding detector does not ask about grain beyond a repeated identifier**, and an approved answer to that
  question is recorded but does not rewrite existing counts into distinct counts.
- **Document text is plain text only**, and is evidence shown to stewards; nothing is extracted from it automatically.
- **No metrics endpoint or trace export.** Timings and model cost are on each run and in the audit log.
- **Transition counts** read at most `lookbackDays` before a period for the earlier state, and say how many arrivals
  they could not place. Without a period they read all of the view. A rate over transition counts is not supported.
- **A transient database failure and a permanent one are both retried** during onboarding (at most three attempts)
  before the run fails: the profiler reports both as a failed read.
- **Production readiness is not claimed.** There has been no security review of the new routes, no load test, and no
  run on a customer's network.
