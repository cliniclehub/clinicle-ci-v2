# Setting up and upgrading to the semantic layer

What an existing install gets, what it must do (nothing, to keep working), and what to set to use the new parts.
The design is in [semantic-layer.md](semantic-layer.md).

## Dependencies

Three packages were added, pinned like the rest:

| Package | Version | Why |
|---|---|---|
| `@langchain/langgraph` | 1.7.5 | The two workflows: typed state, conditional routing, interrupts, retries |
| `@langchain/core` | 1.4.2 | Its required peer |
| `@langchain/langgraph-checkpoint` | 1.2.3 | The checkpoint interface the platform's own saver implements |

All are MIT-licensed, pure JavaScript, and bundle into the packaged server with the existing esbuild step; no
bundler change was needed. No native module was added: LangGraph's own SQLite saver needs `better-sqlite3`, so the
platform has its own (`semantic/checkpointer.ts`) over `node:sqlite`, which it already uses.

`@langchain/core` brings `langsmith`. Tracing to LangSmith is off unless the environment turns it on
(`LANGSMITH_TRACING` or `LANGCHAIN_TRACING_V2`). Leave it off: a trace would carry question text to a third party.

Milvus was added on 2026-11-19 as the vector database of the two search indexes, reached over its REST API with
`fetch` (no new package). It is the same instance the Knowledge Base uses; `OMB_MILVUS_URL` says where it is. Nothing
else was added: no graph database, no message queue, no Python service, no Docling. The index's job queue is a table
in the platform database.

Install as usual:

```bash
pnpm install
```

## The database

Everything is in `agent-platform.db`, which is already in the online backup list. Opening the platform creates what
is missing; there is no migration to run.

New tables, all with `workspace_id`:

| Table | Holds |
|---|---|
| `semantic_definitions` | Versions of concepts, mappings, metrics and relationships |
| `semantic_approvals` | Submissions and decisions |
| `semantic_proposals` | Typed proposals from onboarding |
| `clarification_requests`, `clarification_answers` | Questions and the answers as given |
| `semantic_runs` | Onboarding runs and waiting questions |
| `graph_checkpoints`, `graph_writes` | Workflow checkpoints |
| `semantic_examples` | The example library |
| `semantic_index` | The search index's words, and what Milvus holds for each entry (rebuildable) |
| `semantic_index_jobs` | The queue of vector writes and removals, with attempts and errors |

Added columns, all nullable: `analytics_queries.outcome`, `run_id`, `clarification_id`, `definition_id`,
`definition_version`.

Settings rows in `platform_settings`: `semantic_roles`, and one `semantic_catalog:<connection id>` per connection
that names an audience for new catalogs.

**Reading by an older server.** Every change is additive: a new table or a nullable column. A server from before this
work opens the same file, ignores what it does not know, and answers from the catalogs as it did. Two things it
cannot read as intended, both only once the new features are used:

- A catalog that carries a `transition_count` metric, a comparison or null filter, or a `governed` marker fails the
  older server's validation of that catalog. Do not publish derived metrics into a catalog that an older server must
  still read.
- A schema snapshot taken now records column sizes. An older server reads it, and computes a different fingerprint
  for it.

**Nothing destructive.** No table is dropped or rewritten, no column is removed, and no existing row is changed by
opening the database.

**Rolling back.** Run the older server on the same file. To also drop what was added, with the server stopped:

```sql
DROP TABLE semantic_index; DROP TABLE semantic_index_jobs; DROP TABLE semantic_examples; DROP TABLE graph_writes; DROP TABLE graph_checkpoints;
DROP TABLE semantic_runs; DROP TABLE clarification_answers; DROP TABLE clarification_requests;
DROP TABLE semantic_proposals; DROP TABLE semantic_approvals; DROP TABLE semantic_definitions;
```

This deletes approved definitions and their history. Catalogs keep whatever was published into them. Take a backup
first; this is not something the server ever does.

## What changes for an existing install without doing anything

- **Every data question runs through the analytics graph.** Answers are the same; they gain `outcome`, `runId`,
  `clarificationId` and `caveats`. A client that compares an answer for exact equality must allow the new fields.
- **A question about a word nothing defines is now put to the data team**, where before it answered "No approved
  metric matches this question". The reply's `status` is `clarify` and its `outcome` is `needs_clarification`. This
  happens only when the person's bot has SQL access; otherwise the reply is as before.
- **A catalog metric whose column is gone or retyped is blocked** with the reason, where before the query ran and
  failed in the database (or, for a retyped column, ran). This needs a schema snapshot to compare with.
- **In `auto` planning mode the model is asked later**: after the planner's own matching, approved concepts and
  verified examples. A question they settle costs no model call.
- **The model client sets its context size** (8,192 tokens by default). Ollama reloads a model when the context size
  it is asked for changes, so the first call after upgrading is slower.
- **The metadata agent's prompt version is `metadata-v3`.** Proposals from earlier versions stay as they are. A wide
  view is described in several calls; the same evidence returns the pending proposal instead of calling the model.
- **A proposal's unsupported metrics are no longer added to a draft on accept.** They carry the reason and become
  questions.
- **A first snapshot after upgrading is stored as a new snapshot** (it has sizes the old one lacks) and is reported
  as unchanged.
- **Profiling writes all of a view's columns or none**, and a failure names its cause instead of answering HTTP 500.
- **Bot Builder has a Meaning tab.**

Nothing existing needs to be re-approved. Catalogs approved by hand keep answering; they are simply not `governed`,
and are checked against the structure rather than against a registry definition.

## Settings

Analytics settings (Bot Builder → Data catalog, or `PUT /api/agent-platform/analytics/settings`) gained optional
fields. Existing settings remain valid.

| Field | Default | Meaning |
|---|---|---|
| `contextTokens` | 8192 | The context window each model call is given (`num_ctx`), 2,048 to 131,072 |
| `models.semantic` | `model` | Model for describing columns |
| `models.clarification` | `model` | Model for reading a free-text explanation |
| `models.planning` | `model` | Model for planning a question |
| `models.repair` | `model` | Model for re-planning after the server refused a plan |
| `embeddingModel` | none | An Ollama embedding model for the search indexes; without it they match words only |

The Ollama address must still be a loopback address. No environment variable was added.

A small local model is enough for all four tasks; set a per-task model only if you have measured that it helps. With
no model at all, everything works except the column descriptions and the reading of free-text explanations that the
built-in patterns cannot read; structured answers always work.

## Turning it on for a connection

1. **Check the connection** (existing): Bot Builder → SQL Server → *Check*. The read-only check must pass. The
   semantic layer adds no way to write to the customer's database; every statement still runs in a read-only
   transaction that is rolled back, on a connection opened read-only, through the SQL guard.
2. **Name who explains and who approves**: Bot Builder → Meaning → *Who explains and who approves*. Until approvers
   are named, administrators approve. Turn on *A second person must approve* where the person explaining should not
   be the one deciding.
3. **Onboard the approved views**: Bot Builder → Meaning → *Onboard views*, with the audience of the catalog it will
   create.
4. **Answer and approve** the questions it raises.
5. **Grant a bot the catalog** (existing): the bot's *SQL schema knowledge* and *Live SQL queries* capabilities, with
   the views it may read, then publish.

Grant the SQL Server login `SELECT` on the approved views only. Discovery lists what the login can see, and refuses
to store a snapshot if it sees more than 20,000 columns, rather than storing a cut-off one.

## Operating it

- **A run waits forever?** No. A waiting question expires after 7 days and an onboarding run after 90; an open
  question is closed after 90 days and asked again if it still matters.
- **Housekeeping** (`sweep`: expiry, dropping checkpoints of runs that are gone, the index queue) runs when the
  server starts and every six hours. The index queue also runs whenever a job is waiting.
- **After a schema change**: take a snapshot (Bot Builder → Data catalog, or
  `POST /api/agent-platform/semantic/revalidate/:connectorId`). Definitions on changed columns become stale and
  appear under Meaning with the reason; an approver confirms each one or proposes a correction.
- **A failed onboarding run** keeps its last good checkpoint: fix the cause and use *Try again*.
- **The search index** can be deleted at any time (`DELETE FROM semantic_index`); its words are rebuilt from the
  registry at the next start and its vectors are written to Milvus again by the queue. A lost Milvus collection is
  refilled with `POST semantic/index/repair` ([semantic-operations.md](semantic-operations.md)).
- **Backups**: unchanged. The new tables are in the file already backed up, and travel with it like the catalogs
  do, in a backup and in a team export. They hold the organization's definitions, the questions asked, and the
  answers with who gave them.

## Tests

```bash
# The semantic layer, the stability fixes and the routes (no database or model needed)
pnpm exec vitest run --config fe/desktop/vite.config.ts --root . \
  be/ai/server/agent-platform be/ai/server/routes/agent-platform.test.ts be/ai/server/routes/agent-platform-semantic.test.ts

# The interface
pnpm exec vitest run --config fe/desktop/vite.config.ts --root . fe/desktop/src/components/bot-builder fe/desktop/src/locales
```

The live suite on the clinic demo database is opt-in and unchanged in how it is run; see
[data-context-engine.md](data-context-engine.md#testing).

Node 24 or later is required, as before (`node:sqlite`, type stripping).
