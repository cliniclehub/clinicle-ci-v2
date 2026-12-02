# Operating the Data Context Engine

For whoever runs the server: what to configure, where things are kept, how the search indexes are kept in step with
approved meaning, how a stopped workflow or a failed index job is brought back, and what to look at when something is
wrong. The design is in [semantic-layer.md](semantic-layer.md); what was verified is in
[integration-audit.md](integration-audit.md).

## Configuration

| Setting | Where | Default | What it does |
|---|---|---|---|
| `OMB_MILVUS_URL` | Server environment | `http://127.0.0.1:19530` | Where Milvus is. Both search indexes keep their vectors there |
| `OMB_MILVUS_TOKEN` | Server environment | none | Sent as a bearer token when Milvus has a login |
| Search model (`embeddingModel`) | Bot Builder → Data catalog | empty | The local Ollama embedding model, for example `qwen3-embedding:0.6b`. Empty: no vectors, and Milvus is never contacted |
| Model (`model`), planner, context size | Bot Builder → Data catalog | empty, deterministic, 8,192 | The local chat model for describing views and reading free-text answers. Empty: both are done without a model |
| Stewards, approvers, four eyes | Bot Builder → Meaning → Who explains and who approves | nobody, nobody, off | Who may explain data and who may approve. With no approver named, administrators approve |
| A SQL connection | Bot Builder → SQL Server | | Host, database and a login that can only read the views it should |

Milvus is the same instance the Knowledge Base uses, in collections of its own. Where it runs is described in
[vector-database.md](vector-database.md): the Compose recipes start a `milvus` service and set `OMB_MILVUS_URL`,
the installer and `update.sh` write the same service, `pnpm demo start` starts a `clinicle-milvus` container on
`127.0.0.1:19530`, and anything else runs `milvusdb/milvus` itself and sets the variable. This work was run against
that container (`milvusdb/milvus:v2.5.4`).

Nothing has to be created in Milvus. A collection is created the first time vectors of an embedding model are written.

## Where things are kept

| What | Where | Back it up? |
|---|---|---|
| Definitions, versions, approvals, evidence, questions, answers, the catalog, examples, runs, checkpoints, the index's words and its job queue, the audit log | `agent-platform.db` in the data folder (SQLite) | Yes. It is the only copy of what people decided |
| Vectors of the glossary | Milvus, collection `semantic_glossary_<model>` | No. It is rebuilt from the platform database |
| Vectors of catalog entries | Milvus, collection `semantic_catalog_<model>` | No. Same |
| A copy of each vector, never searched | `semantic_index.embedding`, `catalog_vectors` in `agent-platform.db` | It comes with the database. It lets a lost collection be refilled without the model |
| SQL passwords | The server's secret vault | With the vault |

What a Milvus row holds: the vector, the workspace, the scope (`glossary` or `catalog`), a kind, the entry's id, the id
and version of the registry record it points at, and a hash of the text. No name, definition, synonym, value or
question is stored there.

One embedding model, one collection. A workspace's rows carry its id, the collection is partitioned by it, and every
search, listing and delete filters on it.

## How the index follows the registry

1. An approver approves, corrects, withdraws or revalidates a definition, or the schema check marks one stale.
2. In the same transaction the index's words change (`semantic_index`) and a job is queued (`semantic_index_jobs`).
   From this moment the definition is found, or no longer found, by its approved names and synonyms.
3. A pass starts within a fraction of a second: it embeds the text with the local model and writes the vector to
   Milvus, or removes it.
4. The job is `completed`. From this moment the definition is also found by meaning.

A job's states:

| State | Meaning | What happens next |
|---|---|---|
| `pending` | Queued | The next pass takes it |
| `processing` | A pass holds it | If that pass never finishes, another takes it after 2 minutes |
| `completed` | Milvus has what it should | Forgotten after 7 days |
| `retryable` | It failed; the reason is on the job | Retried after 5 s, 15 s, 45 s, 135 s, 405 s |
| `failed` | It failed 6 times | Left alone until someone retries it, or the server restarts |
| `superseded` | The entry changed again before the job ran | Nothing: a newer job carries the current text |

The response to an approval says whether anything is still waiting (`index.pending`, `index.retryable`,
`index.failed`). The Meaning tab shows the same in one line.

While a job waits or has failed, nothing is wrong with the answer to a question that uses an approved name: that lookup
never touches Milvus. Only "found by meaning" is missing for that entry.

### Looking at the index

`GET /api/agent-platform/semantic/index`, for people who explain or approve:

```json
{ "status": { "store": "milvus", "vectors": "on", "model": "qwen3-embedding:0.6b", "collection": "semantic_glossary_qwen3_embedding_0_6b",
              "entries": 12, "synced": 12, "pending": 0, "processing": 0, "retryable": 0, "failed": 0, "problem": null, "lastSyncedAt": 1795050000000 },
  "jobs": [] }
```

`vectors` is `off` when no embedding model is chosen, `unavailable` when Milvus or the model did not answer in the last
30 seconds. `jobs` lists what has not completed, with the reason.

### Acting on the index

For administrators, `POST /api/agent-platform/semantic/index/<action>`:

| Action | Use it when | What it does |
|---|---|---|
| `sync` | Something is waiting and you do not want to wait for the timer | Runs the queue now, ignoring the retry waits |
| `retry` | Jobs are `failed` and the cause is fixed | Gives them six new attempts and runs the queue |
| `repair` | The Milvus volume was lost, restored from an older copy, or you suspect it differs | Lists what Milvus holds for this workspace, removes vectors with no entry, queues entries whose vector is missing or old, runs the queue. No text is embedded again |
| `reindex` | The embedding model's vectors should be recomputed | Removes this workspace's vectors, forgets the cached copies, embeds everything again |

Changing the embedding model needs none of these: the next pass writes every entry to the new model's collection and
removes it from the old one.

The catalog search index needs no queue: its vectors are written when a catalog is approved and when a question needs
one that is missing, and removed when a new approved version no longer has the entry. `POST
/api/agent-platform/sql/mapping-sets/<id>/index` builds it by hand.

## Workflows that wait, stop or fail

Both workflows keep their place in `graph_checkpoints`, written after every onboarding step and whenever a question
stops to wait. A restart loses nothing and replays nothing: a waiting run continues when a person acts.

| Situation | What the system does | What you do |
|---|---|---|
| Onboarding waits for answers | Status `needs_clarification`. Kept 90 days | Answer the questions in Meaning |
| Onboarding waits for approval | Status `pending_approval` | An approver decides |
| Onboarding failed (the database could not be read) | Status `failed`, with the step, the category and how often it tried | Fix the cause, then `POST semantic/onboarding/<id>/retry`: it continues from the last finished step |
| A question waits for a definition | The asker is told the data team was asked. The run is kept 7 days; the question to the data team is kept 90 | When the definition is approved, the asker presses **Check again**, or asks again |
| The same run is continued twice at once | One continues; the other is told it is already being continued | Nothing |
| A waiting run passed its date | Status `expired`, checkpoints deleted | Ask again, or start onboarding again; approved definitions are reused |
| The server restarted mid-step | The step runs again from its checkpoint; writes are keyed so nothing is doubled | Nothing |

Housekeeping (`sweep`) expires what is overdue, deletes checkpoints of finished runs, forgets old index jobs and runs
the index queue. It runs at start and every six hours.

## Approvals

- An answer is evidence. It changes nothing until an approver approves what was read from it.
- With four eyes on, the person who answered cannot approve their own answer.
- Approving creates version 1; a correction is version 2, and version 1 stays in force until 2 is approved.
- `deprecate` withdraws a definition at once: questions stop being answered from it before its vector is gone.
- Two different answers to one question go to review (`conflict`); an approver says which one stands.
- Every decision, and every refusal, is in the audit log with who made it and in which role.

## When the structure of a view changes

`POST /api/agent-platform/semantic/revalidate/<connectorId>` reads the connection's structure again. Every approved
mapping and metric that reads a changed column becomes `stale`, with the reason ("`State` was int not null and is now
varchar(5)"). A stale metric answers nothing.

To bring one back: if the change was a mistake, undo it in the database and run revalidate again; then an approver
opens the definition in Meaning and presses **Confirm again**. If the change is real, correct the definition; the
correction is a new version that needs approval.

## What to watch

| Signal | Where | Means |
|---|---|---|
| `failed` > 0, or `retryable` that does not go down | `GET semantic/index`, the Meaning tab | Milvus or the embedding model is unreachable, or refuses the write. `problem` says which |
| `vectors: "unavailable"` | Same | A search just failed. Questions are answered by words meanwhile |
| Audit `semantic.index.sync` with outcome `error` | Audit log | One per failed pass, with counts and the reason |
| Audit `semantic.index.search` with outcome `error` | Audit log | At most one per 30 seconds while searches fail |
| Runs with status `failed` | Meaning → Onboard views, `GET semantic/onboarding` | The run's `error` has the step, the attempts and a category: `unavailable`, `forbidden`, `refused` or `error` |
| A run's `summary.warnings`, audit `semantic.onboarding.model` | Same | The model could not describe a view (`unavailable`, `timeout`, `http`, `context_overflow`, `truncated`, `invalid_output`). The run went on without its descriptions |
| Definitions with status `stale` | Meaning → Glossary and definitions | A view changed under an approved rule |
| Questions open for a long time | Meaning → Questions | Nobody who knows has answered; askers are waiting |
| `analytics.ask` with outcome `error` | Audit log | A query failed or a planner failed; the detail has the run id |

One question can be followed by its run id: `analytics.ask` (the question), `sql.query` (the statement's hash, rows,
time), `analytics_queries.run_id` (the plan, the definition and version it used), `clarification_requests.run_id` (the
question it raised, if any).

## Troubleshooting

| Symptom | Likely cause | Check | Fix |
|---|---|---|---|
| A new definition is found by its name, not by other wording | Its vector is not written yet | `GET semantic/index`: `pending`, `retryable` or `failed` | `sync`; if `problem` names Milvus or the model, fix that, then `retry` |
| "Milvus at … did not answer" | Milvus is down or `OMB_MILVUS_URL` is wrong | `curl -s -X POST $OMB_MILVUS_URL/v2/vectordb/collections/list -H 'content-type: application/json' -d '{}'` | Start Milvus or correct the URL. Jobs resume by themselves |
| "The embedding model … did not answer" | Ollama is down or the model is not pulled | `ollama list` | `ollama pull <model>`; then `retry` |
| Nothing is found by meaning after Milvus was reinstalled | The collection is empty | `status.synced` still equals `entries` | `repair` |
| A question that worked is now refused with "changed" or "out of date" | A view's structure changed | Meaning → Glossary and definitions, status `stale` | See "When the structure of a view changes" |
| "… is not defined for this organization's data yet" | The word has no approved definition | Meaning → Questions | A steward answers, an approver approves |
| "Did you mean one of these?" for a word people use all the time | It is close in meaning to an approved name and is not a synonym | Bot Builder → Data catalog → Suggested words | Approve it as a synonym; it then matches exactly |
| The model's descriptions are missing after onboarding | A description that does not cover every column is refused whole (`truncated`, `context_overflow`); the run goes on without it | The run's warnings | Raise the context size and onboard again, or answer the questions by hand |
| An approver gets 403 | They are not listed, or they answered the question themselves with four eyes on | Meaning → Who explains and who approves | Add them, or have another approver decide |
| A person sees fewer glossary entries than an administrator | Metrics and code meanings are shown only to people granted the catalog they live in | The catalog's audience | Grant the catalog |
