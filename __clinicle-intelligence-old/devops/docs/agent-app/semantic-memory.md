# Semantic memory

The engine remembers four different things, in four different places, with four different levels of authority. Keeping
them apart is the point: a remembered conversation must never be mistaken for an approved definition.

All of it lives in `agent-platform.db`, the SQLite file the governed platform already uses and backs up. Every table
carries `workspace_id`, and every statement filters by it. One thing lives elsewhere: the vectors of the two search
indexes are in Milvus. They are derived from this database and can be rebuilt from it, so Milvus is never a memory of
its own (see [The search index](#the-search-index)).

## A. Persistent semantic memory: what is true

**What:** approved definitions, their versions, the structure they were approved against, and who approved them.

| Table | Holds |
|---|---|
| `semantic_definitions` | One row per version of a concept, mapping, metric or relationship: body, status, column signature, evidence references, the catalog it is published into |
| `semantic_approvals` | Every submission and decision: who, in which role, when, their comment, the evidence |
| `sql_mapping_sets` (existed) | The catalog: the executable form of what was approved, versioned and approved in its own right |
| `schema_snapshots` (existed) | The structure each fingerprint and signature refers to |

**Authority:** this is the only memory that may drive a query, and only its `approved` versions.

**Guarantees:**

- It survives restarts; it is ordinary rows in the database.
- One approved version per definition (a unique index).
- An approved version is never overwritten. A correction is a new version; the approved one stays in force until the
  correction is approved, then becomes `superseded`.
- Proposing identical content is a no-op, so retries and resumed workflows cannot duplicate anything.
- A decision is recorded once (a unique index on definition, version and decision).
- Tied to structure: each mapping and metric records the signature of the columns it reads, and becomes `stale` when
  one of them changes.
- It can be withdrawn (`deprecated`) and its history is kept.

**Retention:** kept until deleted with the workspace. Versions and approvals are history, not cache.

## B. Workflow memory: where a run stands

**What:** the state of an onboarding run or a waiting question.

| Table | Holds |
|---|---|
| `graph_checkpoints`, `graph_writes` | LangGraph's checkpoints, written by `semantic/checkpointer.ts` |
| `semantic_runs` | The run as a person sees it: status, step, what it waits for, timings, model cost, the failure if any, when it expires |

**What is in a checkpoint:** ids, the names of views, statuses, counts, and for a question, the question's text. Not
rows, not sampled values, not profiles: the graphs keep those out of their state on purpose, and a test reads every
checkpoint and write to check it.

**Authority:** none over meaning. A checkpoint says where a run is, not what anything means. When a run resumes it
reads the registry again.

**Guarantees:**

- A checkpoint is written after every onboarding step (`durability: "sync"`), so a run cut short by a restart
  continues from the step it reached. A question writes a checkpoint only when it stops to wait (`"exit"`).
- A waiting run resumes with the same thread id in a new process. Tests close the platform, reopen the same database
  file, and continue.
- One run at a time per thread: two people acting on the same run take turns.
- Resuming re-checks the person and their current grants. A question is resumed only by its asker, with the grants
  they hold now.
- A run started twice with the same idempotency key is one run.
- A run can be cancelled; a failed run can be retried from its last completed step.

**Retention:**

- A finished question's checkpoints are deleted at once.
- A waiting question is kept 7 days, a waiting onboarding run 90 days, then marked `expired` and its checkpoints
  deleted.
- A waiting run keeps only its latest checkpoint.
- Finished runs are listed for 180 days. The audit log keeps what happened under its own retention.

`sweep()` does the expiry. It runs when the server starts and every six hours after that.

## C. Conversation memory: what this person just asked

**What:** the last answered plan of a conversation, so "and last week?" keeps the metric and the filter and changes
only the period.

**Where:** `analytics_queries.plan_json`, read for the same bot, conversation and person, for 30 minutes. This
existed before and is unchanged.

**What it holds:** catalog ids (metric, value ids, period). Not the question text (only a hash of it), not rows.

**Authority:** none. A previous plan is only re-used if every id in it is still an approved metric and value the
person is granted, and it passes the readiness gate like any other plan. Another conversation starts from nothing.

**Retention:** the 30-minute window bounds its use. The rows are the query history and follow the audit retention.

## D. Evidence and decision history: why it is true

**What:** the record of how each definition came to be.

| Table | Holds |
|---|---|
| `clarification_requests` | Each question: what it is about, why it matters, the safe context shown with it, how often it came up, how it was phrased by askers (at most five) |
| `clarification_answers` | Each answer as it was given, word for word, with who gave it, in which role, what was read from it and whether that was valid |
| `semantic_proposals` | The typed proposals of onboarding: one per column or concept |
| `catalog_proposals` (existed) | The model's description of a view, with model, prompt version and evidence hash |
| `column_profiles` (existed) | The aggregates a proposal rested on |
| `semantic_approvals` | Decisions |
| `audit_events` (existed) | Every allowed and refused action |

**Authority:** none. An answer is evidence. It is kept apart from the definitions proposed from it, and it approves
nothing: the same person who answered may be refused the approval.

**What is stored:** ids, counts, the names of columns, the values of columns profiling may sample (a status code and
how often it occurs), and the words people typed. Values of personal columns never reach these tables, because
profiling never reads them.

## The order memory is consulted in

When a question arrives, `retrieve_semantic_memory` works down this list and stops at the first level that settles it.

1. **Approved mapping for this tenant and structure.** The catalog's approved metrics and values, matched by the
   planner. If the plan uses every word of the question, nothing else is consulted.
2. **Approved concept and metric definition.** A concept the question names that has an approved metric in a catalog
   the person is granted names that metric. A concept that has no source blocks the question with its explanation,
   and so does a concept the question is also about when the planned metric is not that concept's.
3. **Verified examples.** A question with the same content words as a verified example names the example's metric.
4. **Unapproved knowledge, for a question only.** An open clarification about the same word is recognised, so the
   same question is not asked twice. It never shapes a plan.
5. **New inference.** The local model plans only if configured, and only among approved metrics.
6. **A person.** A word nothing defines becomes a clarification request.

Levels 2 and 3 name a metric and nothing else. The period, the filters and the breakdown are still read from the
question, the plan is still validated against the granted catalog, and the readiness gate still applies.

## The search index

`semantic_index` is a search index over memory A and D: approved concepts, metrics and code meanings, verified
examples, open questions, and document text.

- **It is not a source of truth.** Every hit is re-read from the registry at search time and marked `authoritative`
  only if the record it points at is approved and current. A hit whose record is gone is dropped and its row turned
  off. The table can be deleted; `rebuild()` recreates it, and runs at start.
- **Matching:** approved phrases found in the question first (exact); then keywords weighted by rarity; then, only if
  an embedding model is configured and nothing matched exactly, vector similarity.
- **Kept in step:** approving, correcting, deprecating, rejecting or staling a definition updates its entry in the
  same call. A metric that stops standing takes its examples out of use.
- **Vectors** are kept in Milvus, in the collection `semantic_glossary_<model>`, computed by the local Ollama set in
  `AnalyticsSettings.embeddingModel`. A row there holds the vector, the workspace, the entry's id, the registry
  record's id and version, and a hash of the text: no title, definition or synonym. With no model set, retrieval
  matches words only and Milvus is never contacted.
- **Vectors follow the words through a queue.** A change to an entry updates its words in the same transaction and
  queues a job (`semantic_index_jobs`); a pass embeds the text and writes or removes the vector. A job that fails is
  retried five times with a growing wait and then reported as failed. Until its job completes an entry is found by
  name and not by meaning, and the index says how many are waiting ([semantic-operations.md](semantic-operations.md)).
- **A vector of text that has since changed finds nothing.** Each Milvus row carries the hash of the text it was made
  from; a hit whose hash is not the entry's current one is ignored, so a corrected definition is never reached
  through its old version's vector.
- **A copy of each vector** stays in `semantic_index.embedding`. It is never searched: it refills a lost collection
  without asking the model again.
- **A vector match is a suggestion.** It is offered to the asker as "Did you mean one of these?" and runs nothing;
  the person's choice is what is then asked. A question is prefixed with a retrieval instruction for
  `qwen3-embedding`, and a match must score at least 0.55, both set from a measurement on that model
  ([semantic-audit-and-tests.md](semantic-audit-and-tests.md#run-against-real-systems)). Another embedding model
  needs its own measurement before its matches can be trusted to be shown.

The **catalog search index** ([catalog-search-index.md](catalog-search-index.md)) is a second, separate index over a
published catalog's values, columns and metrics, used by the planner for single unexplained words. Both use the same
`embeddingModel` setting.

### The example library

`semantic_examples` ties a question pattern to the approved metric that answered it.

- The pattern is the question's content words, stemmed and sorted: *"How many lifts were completed yesterday?"* and
  *"completed lifts last week"* are the same pattern.
- An example holds the catalog and metric ids and the plan's shape (which filters, breakdown and kind of period).
  **It never holds SQL.**
- `verified`: a steward or approver confirmed it, or it is the question that led to an approved definition. Only
  verified examples resolve questions, and two verified examples that disagree resolve nothing.
- `candidate`: an analyst's own confirmation. It is counted and shown for review, and resolves nothing.
- `stale`: its metric stopped standing.

### Documents

`POST semantic/documents` stores a document's text in the index, in chunks, with its source and version. It is
findable by stewards and approvers and is never authoritative. A document that disagrees with an approved definition
changes nothing; it is something for a reviewer to read. Only plain text is accepted: extracting text from PDF, Word
or Excel is not part of this (Docling was not added, because nothing in discovery or onboarding needed it).

## Isolation

One workspace's memory is invisible to another, including when both share one database file: definitions, questions,
answers, runs, checkpoints, examples and index rows are all read by `workspace_id`. A test puts two workspaces with
opposite meanings for `Status = 3` in one file and checks that neither can find, read or decide the other's, by
search or by id.

## Deleting

- A definition: `deprecate` withdraws it and keeps its history.
- A question nobody could answer: *I don't know* or *Skip* sets it aside for 30 days.
- A workspace: its rows go with the database.
- There is no per-person erasure of answers and approvals beyond the audit log's retention window. An answer is the
  words a member of staff typed about the organization's data, kept as evidence for a definition.
