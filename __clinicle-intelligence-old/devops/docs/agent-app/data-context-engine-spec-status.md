# Data Context Engine: status against the specification

Where V2 stands against the 15-phase Enterprise AI Data Context Engine specification, as of 2026-11-19. It follows
the repository's convention of one status file under `devops/docs/agent-app/` instead of the `docs/architecture/`
tree the specification suggests. How each part works is in [data-context-engine.md](data-context-engine.md),
[sqlserver.md](sqlserver.md) and [catalog-search-index.md](catalog-search-index.md).

**Read this first.** The specification is the brief V1's engine was built against; V1's own audit of it is in the V1
repository under `devops/docs/agent-app/data-context-engine/` (current state, target state, gap analysis, roadmap,
progress, threat model). V2 ported that engine. This file records what is true in V2, not what the specification
asks for.

Status words:

- **Tested**: in the code, with automated tests that pass.
- **Tested live**: also run against a real SQL Server or a real local model.
- **Partial**: some of the phase exists; what is missing is named.
- **In progress elsewhere**: was being built in the parallel semantic-registry work in this same branch when this
  page was first written. That work is now in the branch with its tests; the rows below were updated to say so, and
  [semantic-audit-and-tests.md](semantic-audit-and-tests.md) is its own report.
- **Not started**.

## Phases

| # | Phase | Status | What exists | What is missing |
|---|---|---|---|---|
| 0 | Repository audit | Tested | V1's audit documents; V2's `docs/v1-v2-audit/`; this file | The `docs/architecture/` file set by those names |
| 1 | Foundation and module boundaries | Tested | `be/ai/server/agent-platform/` as a modular monolith: connections, authorization, discovery, profiling, metadata agent, catalog, resolver, planner, compiler, executor, audit; typed contracts in `be/ai/shared/agent-platform.ts`; request bodies checked with zod | A metrics or health endpoint for the engine; a job scheduler |
| 2 | SQL Server connectivity | Partial, tested live | SQL Server username and password; password in the Vault, never returned or logged; encrypted by default with certificate verification; eight connection checks (network, login, TLS, database, metadata, read-only, approved views, query); every statement in a read-only transaction that is rolled back | Windows integrated authentication; Microsoft Entra authentication; the customer-side connector (the server must reach SQL Server itself today) |
| 3 | Tenants, departments, permissions | Partial, tested | One workspace per install with its id on every row; server-built principal; access groups; a per-bot published audience; one authorizer (`grantsFor`) that intersects person, bot version, mapping-set audience and connection, re-run on every call; row filters by workspace or by the asking person's e-mail; audit of every refusal | A workspace or department entity of its own (a department is a group plus a bot plus a connection today); directory-group mapping from an identity provider; per-user SQL identities; export permissions |
| 4 | Schema discovery | Tested live | `INFORMATION_SCHEMA` and `MS_Description` through the read-only login; immutable snapshots; structural fingerprint; diff against the previous snapshot; impact on approved catalogs | Scheduled discovery; computed expressions; sensitivity classifications stored in SQL Server. Column sizes, keys and view sources are now read (tested live for sizes; [data-context-engine.md](data-context-engine.md#1-discovery)) |
| 5 | Privacy-aware profiling | Tested live | Strategy per column (schema only, identifier, free text, categorical, numeric, temporal); personal, clinical and secret columns never sampled; bounded sample and timeout; profiling inside the row filter; the sampling method recorded; canonical values with approved aliases | Per-customer profiling policies beyond the per-call classification; scheduling; approved full-table budgets. Suggested aliases are now kept apart from approved ones (see phase 9) |
| 6 | Metadata agent | Tested live | Local Ollama, JSON-schema output, temperature 0; model and prompt version recorded; output checked against the snapshot and profile; a proposal never publishes itself | Nothing known. Batching a wide view across several calls, a sized model context and caching by evidence are in and tested live (the 40-column failure found on 2026-11-19 now returns 40 of 40 columns) |
| 7 | Review and publication | Partial, tested | Proposal queue; accept into a draft; reject; edit; approve as a separate recorded step; approval history | A column-level editor (metrics, values and aliases are edited as JSON); rollback of a catalog to an earlier version; revision compare; a second reviewer for high-risk changes |
| 8 | Versioned semantic catalog | Partial, tested | The mapping set as the catalog: objects, columns with roles and classifications, grain, time semantics, metrics, rates with approved numerator and denominator, canonical values with aliases, versions, approval; `validateSemantics` blocks saving a broken catalog | Lineage and quality rules. Business concepts apart from columns, per-definition approval and verified examples are now in the semantic registry ([semantic-layer.md](semantic-layer.md)); a relationship can be approved there but its cardinality is not verified against the data and no metric joins two views |
| 9 | Hybrid retrieval and entity resolution | Tested live | Exact names, approved aliases and synonyms, typo tolerance by edit distance, English and Arabic stemming (existing); **new on 2026-11-19:** BM25 keyword search and local-embedding vector search over the approved catalog, fused by reciprocal rank; a spelling relative the vectors single out is used and disclosed, anything else close is offered as a choice; authorization applied before any candidate is built; suggested aliases stored apart from approved ones, with a review screen | A shortlist of the catalog for the model planner; measurement on a second embedding model and on a large catalog |
| 10 | Structured query planning | Tested live | Typed plan of catalog ids; deterministic planner first, Ollama only when nothing matched or when configured; plan validated against the granted catalog; count, distinct count, sum, average, minimum, maximum, rate, breakdown, series, ranking, filters; follow-ups that keep the metric and replace the period; clarifying questions; refusal of change requests | Joins across views; period-over-period comparison in one question; drill-down |
| 11 | SQL compiler and executor | Tested live | Deterministic compiler to parameterized T-SQL; the SQL guard re-checks every statement (one SELECT, approved views and columns only, listed functions, no comments, no variables, row cap); row filters injected; read-only login as the third gate; row and time limits; audit with a hash of the SQL, never the rows | Concurrency limits and per-person query budgets; output byte limits |
| 12 | Answers and chat | Partial, tested | Deterministic answer text in English and Arabic; provenance (catalog version, plan, time range, duration); the readers' SQL Agent panel; an administrator's view with the SQL; `data_ask` tool in a bot chat | Charts for analytics answers; data-freshness labels; a feedback button; export with its own permission |
| 13 | Schema drift | Partial, tested | Drift is computed on every snapshot and listed against approved catalogs | Scheduled detection. A definition whose column changed is marked stale on the next snapshot and blocked at question time until a data owner confirms it ([semantic-layer.md](semantic-layer.md#signature-and-staleness)) |
| 14 | Operations | Partial | Audit log with a retention window; online backup of `agent-platform.db`; durable workflow engine for bot runs; failure of the model or the database never produces an answer | Metrics and traces; a scheduler for discovery, profiling and indexing; a result cache (none exists, so there is no cache to leak) |
| 15 | Testing and evaluation | Partial, tested | 281 automated tests in `agent-platform` and its routes at this date, all passing, with 28 more on real SQL Server, Milvus and a real embedding model ([integration-audit.md](integration-audit.md)), 6 more skipped without a live server ([semantic-audit-and-tests.md](semantic-audit-and-tests.md#3-test-report)); an opt-in live suite on the clinic demo database with golden questions in English and Arabic checked against hand-written SQL; an opt-in live golden set for the search index | A performance suite; a prompt-injection suite for sampled values; the specification's full golden question list |

## What changed on 2026-11-19 for phase 9

The request was to bring back V1's "metadata tool that samples each column into a vector database". Every V1 branch
and pull request, and the `clinicle-ci` and `clinicle-ci-v2` repositories, were searched. That tool was never built.
V1 has the per-column descriptions (the metadata agent) and the per-column value sampling (the profiler), stored in
SQLite. It resolved "administrators" through an approved alias and typo tolerance. Its roadmap lists "catalog
embeddings fused with BM25" as item 7, and its progress file lists it under "not started".

So it was built here, to the specification's rules:

- Vectors are a search index. The published catalog stays the source of truth.
- A model-suggested or similarity-suggested word is not a business mapping. It is a suggestion until an administrator
  approves it into the catalog.
- "It must not assume that similar words always mean the same thing": only a spelling relative that the vectors also
  single out is used without asking, and the answer says so. Everything else is put to the person.
- Authorization comes before retrieval: candidates are built only from the catalogs the person and bot are granted.

Evidence is in [catalog-search-index.md](catalog-search-index.md).

## Order of the remaining work

Each item is its own piece of work with its own tests. The order follows what a wrong or unauthorized number depends on.

1. ~~Finish the semantic registry, clarification workflow and stale-definition gate.~~ Done: [semantic-layer.md](semantic-layer.md). What it leaves open is listed in [semantic-audit-and-tests.md](semantic-audit-and-tests.md#known-limits).
2. A review screen for metrics, values and aliases, replacing JSON editing (phase 7). Suggested aliases already have one.
3. Scheduled discovery, drift quarantine and index refresh, on one small scheduler (phases 13 and 14).
4. Approved joins with cardinality checks (phases 8, 10, 11).
5. Windows and Entra authentication adapters, which need an environment to verify them (phase 2).
6. The customer-side connector with a signed request protocol (phase 2).
7. Charts, freshness labels, feedback and export for analytics answers (phase 12).
8. Metrics endpoint, query budgets and the performance suite (phases 14 and 15).

## Production readiness

Not claimed. The read path has three independent gates and live tests on SQL Server 2022, but there has been no
security review, no load test, no test against Windows or Entra sign-in, and no run against a customer's network.
