# The governed semantic layer

The semantic layer is what lets the Data Context Engine learn what an organization's data means, remember it, and
answer only from what was approved. It sits on top of the engine described in
[data-context-engine.md](data-context-engine.md): the engine discovers, profiles, plans, compiles and guards; the
semantic layer decides what may be treated as true.

Related pages:

- [semantic-memory.md](semantic-memory.md): the four kinds of memory, what each may be used for, and how long it lives.
- [semantic-onboarding.md](semantic-onboarding.md): the onboarding workflow, questions, answers and approvals, with a
  walkthrough.
- [semantic-migration.md](semantic-migration.md): dependencies, settings, tables and what an upgrade changes.
- [semantic-audit-and-tests.md](semantic-audit-and-tests.md): the audit that led here, the defects found, the test
  report and the known limits.
- [integration-audit.md](integration-audit.md): whether the parts work together, checked interface by interface and on
  real SQL Server, Milvus and models; the measurements; what is and is not ready.
- [semantic-operations.md](semantic-operations.md): configuration, where things are kept, the vector index and its
  queue, recovery, monitoring and troubleshooting.
- [catalog-search-index.md](catalog-search-index.md): the catalog search index, which finds approved values a word
  probably refers to.

## The rule everything follows

A meaning becomes authoritative in exactly one way: a person who is allowed to approves a specific version of a
definition. Nothing else does it. The model's confidence does not, a retrieved passage does not, a document does not,
and an answered question does not. Until then it is a proposal, shown to people and used for nothing else.

## Layers and where they live

All paths are under `be/ai/server/agent-platform/`.

| Layer | What it does | Files |
|---|---|---|
| 1. SQL data sources | Read-only login, approved views and columns, row filters | `sql-connectors.ts`, `mssql-driver.ts`, `sql-guard.ts` |
| 2. Deterministic discovery | Structure, sizes, keys and view sources; bounded profiling; privacy classification; fingerprints and drift | `analytics/discovery.ts`, `analytics/profiling.ts` |
| 3. Semantic intelligence | Column descriptions from a local model; deterministic ambiguity detection; reading a person's explanation into typed definitions | `analytics/metadata-agent.ts`, `semantic/ambiguity.ts`, `semantic/interpret.ts` |
| 4. Orchestration | Two LangGraph state machines with durable checkpoints | `semantic/onboarding-graph.ts`, `semantic/analytics-graph.ts`, `semantic/checkpointer.ts`, `semantic/runs.ts` |
| 5. Semantic knowledge | Versioned concepts, mappings, metrics and relationships; questions and answers; approvals; the search index and example library | `semantic/registry.ts`, `semantic/clarifications.ts`, `semantic/roles.ts`, `semantic/retrieval.ts` |
| 6. Trusted execution | Readiness gate, typed plan, compiler, guard, read-only execution, result checks, wording | `semantic/readiness.ts`, `analytics/planner.ts`, `analytics/compiler.ts`, `analytics/answers.ts` |

`semantic/service.ts` assembles layers 3 to 6 into one object, `platform.semantic`. `semantic/schema.ts` holds the
tables. The wire types are in `be/ai/shared/semantic.ts`.

Layers 1, 2 and 6 existed before this work and were extended. Layers 4 and 5 are new. The model is used in two
places only, both optional: describing columns, and reading a free-text explanation that the built-in patterns cannot
read. It is never asked to compute a statistic, decide an approval, or write SQL.

## The registry: four kinds of definition

A definition is one row per version in `semantic_definitions`. Each kind is approved on its own.

| Kind | What it says | Example |
|---|---|---|
| `concept` | What a word means to this organization, apart from where it is stored | *Tax paid*: tax actually remitted to the tax authority |
| `mapping` | Which column holds a concept; what a stored code means; which column places a row in time; or that no source holds it | `Status = 3` means *Delivered*; *Tax paid* has no source |
| `metric` | How a concept is calculated: a typed expression, never SQL | *Completed lifts*: each `0 → 1` change of `State` for one `LatchID` |
| `relationship` | How two views join, and with what cardinality | `visits.patient_id` to `patients.patient_id`, many to one |

Approving a concept does not approve its mapping or its metric. *Tax paid* can be an approved concept with a mapping
that is `blocked` because nothing connected records remittances; a question about it is then answered with that
explanation, not with the invoice tax column.

### Statuses

`proposed` → `pending_approval` → `approved`, or `rejected`. An approved version later becomes `superseded` (a newer
version was approved), `deprecated` (withdrawn by an approver) or `stale` (a column it reads changed). A mapping that
says no source exists is `blocked`. Only `approved` can drive a query.

### Versions

A definition is never edited once decided. A correction is version *n + 1*, proposed beside version *n*, and version
*n* stays in force until *n + 1* is approved. At most one version of a definition is approved at a time; the database
enforces it with a unique index. Every decision is a row in `semantic_approvals` with who decided, in which role,
their comment and the evidence the version carried.

Proposing the same content again changes nothing: it returns the existing version. This is what makes a retried
request, a resumed workflow or a second person saying the same thing harmless.

### Evidence

Each definition carries references to what it rests on: the schema snapshot and its fingerprint, the profile, the
question, the answer, a validation result. References hold ids and short safe summaries, never rows.

### Signature and staleness

When a mapping or a metric is proposed, each column it reads is recorded as it is at that moment, for example
`State: int not null`. When a new snapshot differs from the one before, every definition in force is compared with
its signature, and only those naming a changed or missing column become `stale`, with the reason. A stale definition
cannot be used until an approver confirms it against the new structure (`revalidate`). The readiness gate also
compares signatures at question time, so a definition is blocked even if no one read the schema in between.

### Publication

The planner, compiler and SQL guard read the **catalog** (a mapping set), as before. The registry governs; the
catalog executes. When a metric, a stored-code meaning or a time column is approved, it is written into its catalog
in the same transaction:

- If the catalog's latest version is approved, a new approved version is created, carrying the change. Each change in
  it was approved by someone allowed to.
- If someone is drafting the catalog, the change goes into that draft, and approving the draft stays their step.
- A catalog created this way is granted to the audience an administrator named for that connection, and to nobody if
  none was named. Publishing a definition never widens who may read data.
- A column that profiling would never sample (a person's name, an identifier of a person, a secret, clinical detail)
  cannot enter a catalog through a definition, as it cannot through a proposal.

A published metric carries `governed: { definitionId, version }`, which is how the readiness gate ties a catalog
metric back to its approved definition.

## Derived metrics

A business event that is no column is stored as a typed rule and compiled to one guarded `SELECT`.

```ts
// "A completed lift is a 0 → 1 transition for a LatchID."
{
  aggregation: "transition_count",
  transition: {
    entity: "LatchID", state: "State", from: ["0"], to: ["1"],
    orderBy: "EventTime",            // must be the view's approved time column
    tieBreakers: ["EventID"],        // orders rows that share one moment
    count: "transitions",            // or "entities": each latch once
    duplicates: "collapse",          // rows equal in entity, order and state are one event
    missingPrevious: "exclude",      // a first reading with no earlier state is not a transition
    lookbackDays: 30,                // how far before a period the earlier state is read from
    withinSeconds: 3600,             // optional: only if the earlier reading is at most this long before
  },
}
```

The compiled statement has three levels: the view's rows as events, each event beside the one before it for the same
entity (`LAG`), and a count of the events that are the transition and fall in the period. A total also returns how
many arrivals had no earlier state in reach, and the answer says so: *"2 events have no earlier state in the 30 days
read before the period, so they are not counted."*

Before a transition rule is proposed it is checked against the data, in aggregate and inside the row filter: rows
with no entity, state or time; rows that repeat exactly; and moments where one entity has two different states. If
such ties exist and the rule names no tie-breaker, the answer is not accepted yet and the person is asked which
column orders those rows.

Other shapes the catalog now carries:

- Row conditions with `eq`, `neq`, `in`, `gt`, `gte`, `lt`, `lte`, `is_null` and `not_null`. Comparisons bind numbers,
  so `amount >= 9` is not compared as text.
- Rates whose numerator and denominator are each a count, a distinct count or a sum over the same view, computed in
  one scan. A period with nothing in it has no rate, not a rate of zero.
- `nullHandling: "zero"` for an average or sum that must read an empty value as zero. The default leaves it out.
- `unit`, for the answer's wording.

**Not compiled yet:** metrics that join two views. A `relationship` can be proposed, checked against the structure
and approved, but the compiler reads one view per metric.

## The two workflows

Both are LangGraph state machines (`@langchain/langgraph`) over one checkpointer that stores checkpoints in
`agent-platform.db`. Their state holds ids, names of views, statuses and counts. Query rows, sampled values and the
profile never enter it.

### Workflow A: onboarding

```
discover_schema → profile_data → load_existing_memory → infer_semantics → validate_proposals → detect_ambiguities → decide_route
  nothing to ask         → finalize
  a meaning is missing   → await_clarification (interrupt) → apply_answers → decide_route
  answers await approval → await_approval (interrupt)      → apply_answers → decide_route
```

Details are in [semantic-onboarding.md](semantic-onboarding.md).

### Workflow B: a question

```
resolve_intent → retrieve_semantic_memory → check_metric_readiness → route
  ready:        build_typed_query_plan → generate_sql → validate_sql → execute_read_only → validate_result → respond
  undefined word: generate_clarification → await_clarification (interrupt) → validate_response → resolve_intent
  understood, no source: block_with_explanation
  refused plan: repair (at most 2 times, only for a plan a model wrote) → resolve_intent
```

Every question, from the SQL Agent panel, the API or a bot's `data_ask` tool, runs through this graph.

- **resolve_intent** calls the engine's planner (deterministic first; the catalog search index for unexplained words;
  the local model only when configured). A planner that fails is a failure, never "the data cannot answer this".
- **retrieve_semantic_memory** consults memory in order of authority. See
  [semantic-memory.md](semantic-memory.md#the-order-memory-is-consulted-in).
- **check_metric_readiness** is the gate. A metric may be compiled only when its definition is approved and in force,
  the catalog carries that very version, every column it reads exists as it was approved, and its rule is complete.
- **validate_sql** runs the SQL guard on the compiled statement before execution; execution runs it again.
- **validate_result** checks the shape the plan promised, that numbers are numbers, that a count is a whole
  non-negative number, and that a part does not outnumber the whole it is a part of.
- **repair** sends a refused plan back to the planner with the reason. The catalogs, the gate and the guard are the
  same on every attempt, so a repair cannot invent a definition or loosen a rule.

### What an answer says

`AnalyticsAnswer.outcome` is one of:

| Outcome | Meaning | Legacy `status` |
|---|---|---|
| `completed` | Answered from approved definitions | `answered` |
| `needs_clarification` | A question was put to the data team, or to the asker | `clarify` |
| `pending_approval` | Explained; waiting for a data owner | `clarify` |
| `blocked` | Understood or recognised, but not answerable: no source, a stale definition, no approved metric | `unsupported` |
| `failed` | The planner, the guard or the database failed | `refused` |

A waiting question is never reported as completed. It carries `runId` and `clarificationId`, and its asker can resume
it once the definition is approved.

## Who may do what

| Person | May |
|---|---|
| Analyst (any member a bot is granted to) | Ask; read the approved glossary; resume their own waiting questions; rate their own answers |
| Onboarding specialist (*steward*) | Answer questions; propose definitions and corrections; verify examples; add documents |
| Data owner (*approver*) | Approve, reject, deprecate and revalidate definitions; settle conflicting answers |
| Administrator | Start onboarding; name stewards and approvers; everything a steward may do |
| The model | Propose. Nothing else |

Stewards and approvers are audiences (everyone, access groups, people) stored under the `semantic_roles` setting and
read live. An administrator can always explain. An administrator can approve only while no approver is named: naming
data owners takes the decision away from everyone else. With *a second person must approve* on, the person who
proposed something cannot approve it. Every refusal is written to the audit log.

These rights are checked inside the semantic layer on every call. A session's scope gives nobody the right to explain
or approve.

## API

All under `/api/agent-platform/semantic/`. Handlers act as the session's own principal.

| Route | Who | What |
|---|---|---|
| `GET overview` | Member | Everything for stewards and approvers; the approved glossary for others |
| `GET glossary` | Member | Approved concepts |
| `POST resolve` `{query}` | Member | What the organization knows about a word, limited to what the person is granted |
| `GET`/`PUT roles` | Administrator | Who explains and who approves |
| `POST onboarding` | Administrator | Start onboarding views |
| `GET onboarding`, `GET onboarding/:id` | Steward, approver | Runs, with their questions and proposals |
| `POST onboarding/:id/retry`, `…/cancel` | Administrator | Retry a failed run from its last completed step; cancel |
| `GET proposals` | Steward, approver | Typed semantic proposals |
| `GET clarifications`, `GET clarifications/:id` | Steward, approver | Questions |
| `POST clarifications/:id/answer` | Steward | Answer |
| `POST clarifications/:id/approve`, `…/reject` | Approver | Decide everything proposed from the answer |
| `POST clarifications/:id/resolve-conflict` `{answerId}` | Approver | Choose which of two answers stands |
| `GET definitions`, `GET definitions/:id` | Steward, approver | Definitions, versions and decision history |
| `POST definitions` `{kind, body}` | Steward | Propose a definition or a correction |
| `POST definitions/:id/approve`, `…/reject` `{version}` | Approver | Decide one version |
| `POST definitions/:id/deprecate`, `…/revalidate` | Approver | Withdraw; confirm a stale definition again |
| `POST revalidate/:connectorId` | Administrator | Read the structure again and list what no longer matches |
| `GET examples`, `POST examples/:id/review` | Steward | The example library |
| `POST feedback` `{queryId, question, verdict}` | Asker | Say an answer was right or wrong |
| `POST documents` | Steward | Add document text as evidence |
| `GET runs/:id`, `POST runs/:id/resume` | Asker | A waiting question; continue it |

`POST /api/agent-platform/analytics/ask` is unchanged in shape; its answer gains `outcome`, `runId`,
`clarificationId` and `caveats`.

## Interface

Settings → Bot Builder → **Meaning** (`fe/desktop/src/components/bot-builder/SemanticTab.tsx`):

- Counts: approved, waiting for approval, open questions, out of date, no source.
- **Questions**: each with why it matters, the evidence, and a form that fits it (a field per stored code; a date
  column with how it is stored; free text). *I don't know*, *Ask a data owner* and *Skip for now* are always there.
  An explained question shows what was read from the answer and waits for *Approve* or *Reject*. Two answers that
  disagree are shown side by side for an approver to choose.
- **Glossary and definitions**: every definition with its kind, status and version; a stale one says which column
  changed and can be confirmed again.
- **Onboard views**, and **Who explains and who approves**, for administrators.

An answer that waits for the data team has a *Check again* button in the SQL Agent panel and the administrator's Ask
panel.

Bot Builder is open to administrators only. A steward or approver who is not an administrator uses the API; a screen
for them outside Bot Builder is not built.

## Observability

Every run is a row in `semantic_runs` with its status, the step it is at, the milliseconds each node took, and the
model's calls and tokens. A failed run keeps the failing node, the number of attempts, and a category.

Audit actions added (ids, counts, hashes and reasons only; never question text, values or rows):

| Area | Actions |
|---|---|
| Definitions | `semantic.propose`, `.submit`, `.approve`, `.reject`, `.deprecate`, `.stale`, `.revalidate` |
| Questions | `semantic.clarification.open`, `.answer`, `.conflict`, `.resolve_conflict`, `.cancel` |
| Onboarding | `semantic.onboarding.start`, `.finish`, `.fail`, `.retry`, `.cancel`, `.model`; `schema.check_transition` |
| Rights | `semantic.roles`, `semantic.catalog_defaults`; a refusal is `semantic.answer`, `semantic.approve`, `semantic.manage` or `semantic.read` with outcome `denied` |
| Retrieval | `semantic.resolve`, `semantic.example`, `semantic.example.review`, `semantic.document` |
| Questions asked | `analytics.repair`, `analytics.resume`, `analytics.sql_refused`; an allowed `analytics.ask` records the definition it used and whether approved knowledge was reused |

There is no metrics endpoint and no trace exporter. LangGraph's own tracing (LangSmith) is off unless the
environment turns it on; do not turn it on for a deployment that handles patient data without reviewing what it sends.
