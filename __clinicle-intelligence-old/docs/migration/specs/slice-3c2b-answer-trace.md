# Slice 3c-2b: the answer's retrieval stage, checked in shadow (library `rank`, kind `answer`)

Builds on 3c-2a (`knowledgebase/ranking.py`). General hazards and corpus ideas: [slice-3c2-kb-ranking.md](slice-3c2-kb-ranking.md).

## What Node shows the shadow

`be/ai/server/knowledge-base/answer.ts` `answerFromKnowledge` runs `answerTraced` with a write-only trace while
`shadowing("rank")`, and shows it once the retrieval stage has run (after `rows`), on a normal return and on
`InvalidKnowledgeReply` (with `error`). A reply that fails before `rows` (in `planQuestions`) shows nothing.

Input:

```
{kind: "answer", question, hosted: options.deidentify !== false, ranking: Boolean(rank),
 documents: [{id, name, passages}],
 parts,                       // planQuestions' result when hasEvidence, else questionParts(question)
 translated: [str|null]|null, // translatedQueries' result (undefined -> null; only called when passages.length)
 cached: unknown|null,        // rank.cached(...)'s result (undefined -> null)
 ranked: [[number|null]]|null,// rank(...)'s result, or null when it was not called
 followUps: [int]}            // the part indexes for which followUpEvidence ran, in order
```

Output (key order as written):

```
{superseded: [id], hasEvidence, requests: [{question, query, context?}], lexical: [[number]], pool: [int],
 rankQueries: [str]|null, rows: [[Evidence]], followUps: [[Evidence]], error?}
```

## What the port computes (answer.ts `answerTraced`, read it line by line)

masking = hosted ? HOSTED : LOCAL. superseded = supersededDocuments(documents, question) (insertion order). passages
= searchablePassages(documents not superseded, masking). hasEvidence = any lexicalScores(question, passages) > 0. parts
= the recorded parts when hasEvidence, else question_parts(question) (compare with the recorded ones: part "parts").
requests: per part, `elliptical` = !QUESTION_START.test(lower(part) without a leading or/and/also/y/o/و) && terms(part)
has fewer than 3; context = index && (REFER_BACK.test(part) || elliptical) ? parts[0] : undefined; query = context ?
`${part} (${context})` : part; the request's `context` is masking.text(context) (absent when undefined). translations,
lexical (own scores plus 0.5 x the prior question's), queries, translatedRows, pool = rankingPool(lexical, passages,
cached), rankQueries = pool.length && ranking ? [...queries, ...translated queries] : null, semantic from `ranked` via
fullRow/strongest (a hole in a ragged row is undefined, not 0: `core.jscompat.UNDEFINED`), rows =
retrieve(lexical[i], passages, semantic?.[i]), and for each recorded follow-up index: followUpEvidence(lexical[i],
passages, semantic?.[i], rows[i], set(terms(masking.text(`${requests[i].query} ${translations[i].query ?? ""}`)))).

Python: `be/app/src/clinicle_app/knowledgebase/retrieval.py`, `retrieval_trace(question, documents, hosted, parts,
translated, cached, ranked, ranking, follow_ups) -> dict` returning the output object above (without `error`) plus
`questionParts` (question_parts(question), for the parts check). REFER_BACK (answer.ts:22) is ported there if
ranking.py lacks it.

Compared parts (shadow.py): superseded, evidence (hasEvidence), parts (only when not hasEvidence), requests,
lexical, pool, rank (rankQueries), rows, followUps; `raised` for a fault.

## Acceptance

Zero differences over at least 5,000 traced answers (both maskings; with and without `rank`; `cached` present and
absent; ragged and 0.49-edge `ranked` rows; translations; refer-back and elliptical parts; follow-ups) captured from
Node's own `answerFromKnowledge` through a test shadow hook (Node's trace is the oracle). Deliberate bugs caught: prior
weight 0.5 -> 0.4; context on the first part; elliptical threshold 3 -> 2; a hole read as 0; rankQueries without the
translated queries; follow-up `wanted` without the translation.
