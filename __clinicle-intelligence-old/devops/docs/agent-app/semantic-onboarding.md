# Onboarding a connection, and the questions people answer

Nobody writes a business glossary before using the application. The glossary grows out of onboarding: the system
reads what it can, asks only what it cannot know, and keeps what people approve. How the approved knowledge is stored
and used is in [semantic-layer.md](semantic-layer.md) and [semantic-memory.md](semantic-memory.md).

## The onboarding run

An administrator starts a run over one to twenty views of a connection (Bot Builder → Meaning → *Onboard views*, or
`POST /api/agent-platform/semantic/onboarding`):

```json
{
  "connectorId": "sc_1a2b3c4d5e6f",
  "objects": ["dbo.vw_Messages"],
  "audience": { "everyone": false, "teams": ["team_ops"], "people": [] },
  "catalogName": "Messaging",
  "sampleRows": 10000,
  "useModel": true,
  "idempotencyKey": "onboard-messages-1"
}
```

`audience` says who a catalog created by this onboarding is granted to. Left out, a new catalog is granted to nobody
until an administrator says. `mappingSetId` publishes into an existing catalog instead.

The run is the LangGraph state machine in `semantic/onboarding-graph.ts`:

| Step | What happens | Model |
|---|---|---|
| `discover_schema` | Takes a schema snapshot through the read-only login. A named view that cannot be read is recorded as blocked, with the reason; nothing is inferred about it | No |
| `profile_data` | Profiles each view within its limits, inside its row filter. A view that looks multi-tenant and has no row filter is blocked, not read across tenants. A view already profiled under this snapshot is not profiled again | No |
| `load_existing_memory` | Counts what is already approved for these views | No |
| `infer_semantics` | Asks the local model to describe each view, a few columns at a time. The same evidence returns the existing proposal without a model call. If the model fails, the run goes on and says so | Optional |
| `validate_proposals` | Stores one typed proposal per column or concept | No |
| `detect_ambiguities` | Decides, by rule, what must be asked, and opens each question once | No |
| `decide_route` | Waits for answers, waits for approval, or finishes | No |

### Routes

- **Complete and already approved.** Nothing is asked. A second run over a view whose questions were settled finishes
  as `completed` with `reused` counted and no model call.
- **A meaning is missing.** The run stops as `needs_clarification` and waits. It is not polling: it continues when
  someone answers or decides.
- **Answers await a data owner.** The run stops as `pending_approval`.
- **A source is missing or cannot be fenced.** That view is listed under `blocked` with the reason. If nothing at all
  could be read, the run ends as `blocked`.
- **Two answers conflict.** The question goes to review; nothing from either answer is acted on until an approver
  chooses.
- **A step fails.** A passing failure (the server did not answer, a timeout, a model that is loading) is retried, by
  default three times with a growing wait. If it stays, the run ends as `failed` with the failing step, the number of
  attempts and a category, and keeps the checkpoint of the last step that worked. `POST …/onboarding/:id/retry`
  continues from there once the cause is fixed.

A run that waits survives a restart of the server. If the connection's structure changed while it waited, it is read
again once before the run goes on.

## What is asked, and what is not

Questions are raised by rule (`semantic/ambiguity.ts`), not by the model, and only when the answer changes a number.

| Kind | Raised when | Not raised when |
|---|---|---|
| `coded_values` | A column named like a state or kind (`Status`, `Type`, `Priority`…) holds codes that say nothing by themselves, or a suggested metric filters on such a column | The values say what they are (`completed`, `no_show`); the column is a flag; an approved meaning already covers every value |
| `time_basis` | The view has a date or time column and its catalog names no time column | The catalog already says which column places a row in time |
| `deduplication` | A view's own identifier repeats in the sample | The identifier is unique in the sample |
| `metric_definition` | The model suggested a metric the evidence cannot support: a filter on codes nobody explained, a count called a rate | The suggestion is a plain aggregate of an existing column (it stays a suggestion; accepting a proposal can add it to a draft) |
| `unknown_term` | Someone asks a question about a word no approved definition covers | The word matches an approved metric, value, concept or verified example; or the same word was already asked about (that question is joined) |

Never asked about: free-text columns, people's names and identifiers, secrets, clinical details (none of these is
sampled), and measures nobody aggregates yet.

On the clinic demo's visits view the run asks one question (which of two date columns counts). On a latch history it
asks three. On a messages view with numeric status codes it asks about the codes, the date, and a repeated message
id.

### What a question looks like

Short, in business words, with the evidence and what depends on it:

> **What do the values of Status mean in dbo.vw_Messages?**
> Status holds 3, 2, 1. Any count or rate that depends on it cannot be defined until someone says what each one
> stands for.

A person can always answer *I don't know* or *Skip for now* (the question is set aside for 30 days and not asked
again before then), or *Ask a data owner* (it stays open and says who has it). Nobody is made to choose a wrong
option.

## Answers

`POST /api/agent-platform/semantic/clarifications/:id/answer`. Stewards, approvers and administrators may answer.

An answer may be structured, free text, or both:

```jsonc
// What stored codes mean
{ "kind": "definition", "values": { "1": "Queued", "2": "Sent", "3": "Delivered" } }

// The same, typed
{ "kind": "definition", "text": "1 = Queued\n2 = Sent\n3 = Delivered" }

// Which column places a row in time
{ "kind": "option", "optionId": "CreatedAt", "time": { "column": "CreatedAt", "storedAs": "utc", "timezone": "Asia/Amman" } }

// A derived metric, in the expert's own words
{ "kind": "definition", "text": "One completed lift corresponds to a 0 → 1 transition for a particular LatchID." }

// A rate, stated outright
{ "kind": "definition", "metric": { "name": "Delivery rate", "aggregation": "ratio", "numerator": "delivered_messages", "denominator": "messages" } }

// The meaning is known and nothing here holds it
{ "kind": "definition", "concept": { "name": "Tax paid", "description": "Tax actually remitted to the tax authority." },
  "missingSource": "This view holds the tax charged on invoices. Remittances are in the treasury system, which is not connected." }
```

What happens to an answer:

1. **It is kept as given.** The words, who said them, in which role and when, in `clarification_answers`.
2. **It is read** (`semantic/interpret.ts`). Patterns recognise a state transition, a filtered count, a sum, an
   average, a distinct count, code meanings and a missing source, and name only columns the view really has. A
   configured model may read phrasings the patterns do not, into the same structure and through the same checks.
3. **It is checked.** A column that does not exist is refused. A value the column was never seen holding prompts a
   question back ("Status was never seen holding 4; which value did you mean?"). A transition rule is checked against
   the rows for missing entities, repeated rows and ties.
4. **If something is missing**, the answer is `incomplete` and carries one follow-up question. The next answer only
   has to add what was missing; what was already said is kept.
5. **If it is valid**, the definitions read from it are proposed and sent for approval. The question becomes
   `pending_approval`.

The same answer again (the same idempotency key, or the same content from anyone while that answer stands) is the
answer already recorded: no second answer, no second set of definitions. A different answer from someone else while
the first awaits approval is recorded as conflicting, the question becomes `conflict`, and an approver chooses which
stands (`…/resolve-conflict`). Both answers are kept.

## Approval

`POST …/clarifications/:id/approve` decides everything proposed from a question's answer, each definition with its
own approval record. `POST …/definitions/:id/approve` with `{ "version": n }` decides one definition.

- Only an approver may decide. A refusal is audited.
- Approving the version already approved does nothing and records nothing.
- Two opposite decisions on one version: the first stands and the second is refused with 409.
- With *a second person must approve* on, the person who proposed a definition cannot approve it.
- A concept and its calculation are separate decisions. A question whose word is approved but whose metric is not
  still waits.
- On approval, a metric, a code meaning or a time column is published into its catalog in the same transaction. If
  publishing fails (the catalog would be invalid), the approval is not recorded either.
- When everything proposed from a question is approved, the question is `resolved`, the questions that led to it
  become verified examples, and any run waiting on it continues. If something is rejected, the question reopens.

## Walkthrough: a word nobody defined becomes shared knowledge

This runs as written, with no database or model to set up:

```bash
node --experimental-strip-types devops/scripts/agent-app/semantic-demo.ts
```

It uses an in-memory database with a synthetic latch history (sixteen readings of four latches). The same steps with
assertions are `be/ai/server/agent-platform/semantic/semantic.latch.test.ts`. Output, shortened:

**A. The administrator onboards `dbo.vw_LatchHistory`.** The run stops and waits: `needs_clarification`, seven
proposals, no model used.

**B. It asks three things**, each because a number depends on it:

- *Does one row stand for one latch, or can the same LatchID appear on several rows?* (12 of 16 sampled rows share
  their LatchID with another row.)
- *Is EventTime the date a row counts on, and is it stored in UTC or in local time?*
- *What do the values of State mean?* (State holds 1, 0.)

**C. Carol, an onboarding specialist, says which column places a reading in time. Bob, a data owner, approves.** A
catalog *Latches* now exists, version 1.

**D. Alice, an analyst, asks "How many lifts were completed on 2026-01-01?"** Nobody has defined a lift. No query
runs:

> "lifts completed" is not defined for this organization's data yet. The data team has been asked; this can be
> answered once the definition is approved.

**E. Carol explains it: "One completed lift corresponds to a 0 → 1 transition for a particular LatchID."** It is read
into a typed rule and checked against the rows:

```json
{ "entity": "LatchID", "state": "State", "from": ["0"], "to": ["1"], "orderBy": "EventTime",
  "count": "transitions", "duplicates": "collapse", "missingPrevious": "exclude", "lookbackDays": 30 }
```

The check found that 1 of 16 rows repeats another exactly, and says repeats count as one event. The definition is
`pending_approval`.

**F. Alice asks again, in other words.** It is the same question, not a second one, and it still waits:

> "lifts completed" has been explained and the definition is waiting for a data owner's approval.

**G. Bob approves.** The concept and the metric are version 1, decided by Bob as approver, with his comment. The
catalog is at version 2. Carol could not have approved it herself.

**H. Alice's first question continues from where it waited:**

> Completed lifts: 4, on 2026-01-01 (UTC). 2 events have no earlier state in the 30 days read before the period, so
> they are not counted.

Four is right: latch 1 lifted twice (its 11:00 reading is recorded twice and counts once), latch 2 at exactly
midnight, latch 3 at 17:00. Latch 3's first reading and latch 4's (last seen 92 days earlier) are the two it could
not place.

**I. Bob asks in other words, in other conversations.** Nobody is asked again:

| Question | Answer |
|---|---|
| number of completed lifts on 2026-01-02 | Completed lifts: 1, on 2026-01-02 (UTC). |
| lift count yesterday | Completed lifts: 1, on 2026-01-02 (UTC). |
| How many lifts were there between 2026-01-01 and 2026-01-02? | Completed lifts: 5, … |
| How many completed lifts in total? | Completed lifts: 6. 1 event has no earlier state on record, so it is not counted. |

**J. The `State` column changes type.** Reading the structure again marks the definition stale:

> Completed lifts was approved against data that has since changed (dbo.vw_LatchHistory.State was int null and is
> now varchar(8) null). A data owner must confirm it again before it can be used.

**K. Bob confirms the rule against the new structure**, and it answers again.

### The same on a real SQL Server

Against the clinic demo database (SQL Server 2022, the read-only `clinic_reader` login), a transition metric over
`dbo.ci_visits` was compared with SQL written by hand in a different way (a self-join on `ROW_NUMBER`):

| Question | Engine | By hand |
|---|---|---|
| recovered visits in October 2026 | 79 | 79 |
| recovered visits between 2026-03-10 and 2026-03-20 | 36 | 36 |
| How many recovered visits in total? | 963 | 963 |

Onboarding that view took about 1.2 seconds (discovery 970 ms, profiling 203 ms) and asked one question.
