# Catalog search index

The catalog search index finds what a word of a question probably refers to when the published catalog has no name,
approved alias or near-miss spelling for it: "admin" for the stored value `Administrator`, "kids" for `Pediatrics`.
It is the hybrid retrieval of the Data Context Engine specification (phase 9): keyword search (BM25) and vector
similarity from a local embedding model, fused, over the approved catalog only.

It is new in V2. V1 planned it as roadmap item 7 ("catalog embeddings fused with BM25") and never built it. V1
answered "How many administrators are active?" only because a person had approved `administrators` as an alias of
`Admin`; "admin" for a value stored as `Administrator` found nothing.

## Files

All under `be/ai/server/agent-platform/analytics/`.

| File | Role |
|---|---|
| `value-index.ts` | The index: entries, vectors, keyword scores, search, suggested aliases |
| `similarity.ts` | `planWithSimilarity`: the planner, then the index for words the planner could not explain |
| `value-index.test.ts` | 20 tests with a fake embedding model, the routes included |
| `value-index.integration.test.ts` | Opt-in: a golden set on a real embedding model, and one question on live SQL Server |

The wire types are in `be/ai/shared/catalog-search.ts`. The screen is
`fe/desktop/src/components/bot-builder/AliasSuggestionsPanel.tsx`, with seven tests beside it.

`answers.ts` calls it through `analytics.plan()`; `platform.ts` creates it as `platform.valueIndex`.

## What is indexed

One short text per entry of an **approved** catalog version (`catalogDocs`):

| Entry | Text | Example |
|---|---|---|
| Value | column words, the value, its approved aliases | `user role: Administrator` |
| Metric | name, description, synonyms | `metric: Visits. Every scheduled visit (visit)` |
| Column | column words, description, synonyms | `column: user role. What the account may do` |

Identifier and free-text columns have no entry. A catalog holds values only for columns profiling may sample, so no
personal value, name or identifier is ever embedded. Drafts, proposals and profiles are not indexed.

Vectors are kept in **Milvus**, in the collection `semantic_catalog_<model>` (see
[semantic-operations.md](semantic-operations.md) for where Milvus runs and how it is configured). A row there holds the
vector, the workspace and the hash of the text it was made from: no value, column name or description leaves the
platform database. A word is compared in Milvus with the entries the asking person and bot are granted, and no others.

`catalog_vectors` in `agent-platform.db` keeps a copy of each vector beside the hash of its text, one row per
workspace, model and text. It is what makes a text embedded once (a new catalog version embeds only the entries that
changed) and what refills a lost collection without the model. It is never searched. When Milvus does not answer, the
index reports vectors as unavailable and keywords are searched, as when the model is down.

## How a question uses it

1. The planner resolves the question as before: exact names, approved aliases, near-miss spellings.
2. Words it leaves unexplained are grouped into phrases (`video call` stays together) and looked up.
3. Each phrase is scored against the entries by keyword and, when an embedding model is set, by vector.
4. `similarity.ts` decides:

| Evidence | What happens |
|---|---|
| One value is first by vector, at or above the model's measured floor, stands alone, **and** the word is a spelling relative of a name it has (`admin`, `Administrator`) | The value is used. The answer says so: `Read "admin" as Administrator (UserRole).` |
| Close in meaning only (`kids`, `Pediatrics`), or several values equally close (`missed`: `no_show`, `cancelled`) | The person is asked, with the candidates as choices. Nothing is assumed. |
| Nothing close | The answer is what it was before. |

Meaning alone never selects a value. A similar word does not always mean the same thing, so the person or an
administrator decides.

The plan is still made of catalog ids and still passes `validatePlan`. A match chooses among approved values; it
cannot add one.

## Authorization

The index never decides what a person may see. `search()` builds its candidates from the catalogs the caller passes,
and the caller passes the catalogs `catalogsFor(grants)` returned: the mapping sets this person and bot are granted,
cut to the views the bot may query. An entry outside them is not embedded for the question, not scored and not
returned. Vectors are read by workspace, so one workspace never reads another's.

## Suggested aliases

Every word the index read or offered is kept in `alias_suggestions` with the entry it pointed at and how often it was
seen. A suggestion resolves nothing on its own. An administrator approves or dismisses it:

- `GET /api/agent-platform/analytics/alias-suggestions`
- `POST /api/agent-platform/analytics/alias-suggestions/approve` or `/dismiss`, body `{ mappingSetId, kind, ref, phrase }`

Approving writes the word into a **draft** of the catalog as an alias (or a synonym, for a metric or column).
Approving that draft is the existing separate step, and from then on the planner resolves the word by itself with no
lookup. A phrase with a long number in it is never kept.

The screen is Settings → Bot Builder → Data catalog → **Suggested words** (`AliasSuggestionsPanel.tsx`). It lists each
word, the entry it was matched to, whether it was used in an answer or offered as a choice, and how often it was seen,
with Approve and Dismiss. It also shows how many entries of each approved mapping set are indexed, with a button to
build the rest.

## Setting it up

Settings → Bot Builder → Data catalog → **Search model**. Enter an embedding model that the local Ollama has, for
example `qwen3-embedding:0.6b` (`ollama pull qwen3-embedding:0.6b`). It uses the same loopback Ollama address as the
other model settings; a remote address is refused.

- Empty: no vectors. Keyword search still offers a choice when a question would otherwise have no answer.
- Approving a catalog starts embedding its entries in the background. A question also embeds what is missing, up to
  600 entries, before it searches.
- `GET /api/agent-platform/sql/mapping-sets/:id/index` reports the model and how many entries are embedded.
  `POST` on the same path builds the index now.

If the model is down, the question is answered as before, the failure is written once to the audit log
(`catalog.search`), and the model is not called again for 30 seconds.

## Thresholds, and where they come from

Thresholds are per embedding model (`PROFILES` in `value-index.ts`) and were measured, not guessed. On
`qwen3-embedding:0.6b`, with the query instruction the module sends, over 25 clinic values:

| Word | Best value | Score | Lead over the next |
|---|---|---|---|
| admin | Administrator | 0.70 | 0.13 |
| heart | Cardiology | 0.52 | 0.11 |
| kids | Pediatrics | 0.47 | 0.05 |
| video call | telehealth | 0.55 | 0.13 |
| قلب | Cardiology | 0.47 | 0.11 |
| banana | (none) | 0.36 | 0.00 |
| revenue | (none) | 0.39 | 0.02 |

From this: a hit is worth offering at 0.42, and a value may be read without asking at 0.45 when it also stands alone
and is a spelling relative. A model with no measured profile only ever suggests.

The golden run (`value-index.integration.test.ts`, 16 questions) on 2026-11-19: admin, admins and cardio were read as
their values; heart, kids, children, eye, skin, bones, "video call", "did not come" and قلب were offered; banana and
revenue changed nothing. "teacher" and "manager" were offered three staff roles each, which is noise a person has to
dismiss. On the live clinic demo database, "How many cardio visits?" answered 744, equal to SQL written by hand.

Run it:

```bash
OMB_TEST_OLLAMA_EMBED='{"url":"http://127.0.0.1:11434","model":"qwen3-embedding:0.6b"}' \
  pnpm exec vitest run --config fe/desktop/vite.config.ts --root . be/ai/server/agent-platform/analytics/value-index.integration.test.ts
```

## Limits

- Measured on one model and one small catalog. Another embedding model, or a much larger catalog, needs its own run
  before its thresholds can be trusted.
- The model's planner (`planner: ollama` or the `auto` fallback) is still given the whole catalog as its menu. The
  index does not yet shortlist that menu.
- Vectors no approved catalog uses any more, and those of a model that is no longer set, are removed when a catalog's
  index is built (on approval), here and in Milvus.
- Words inside values of personal columns cannot be matched, by design: those values are never in a catalog.
