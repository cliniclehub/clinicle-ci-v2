# Slice 3c-2: Knowledge Base lexical ranking, checked in shadow (library `rank`)

Specification from the read-only discovery of 2026-11-24 (Agent 1). Depends on Slice 3c-1 (`knowledgebase/tables.py`:
`preparedDocument` calls `labelledCsvPassage` and `labelledTables`, answer.ts:241). Paths are relative to the repository
root; line numbers are as of commit 3689508d.

## Split

- **3c-2a, briefs and Data Room search** (pure, no recorded inputs): `chief-router/passages.ts` `passagesForBrief`,
  `subjectOf`, and the Data Room search core `data-room/sync.ts:259-260` (`retrieve(lexicalScores(...), ..., limit)`).
- **3c-2b, the answer trace**: the retrieval stage of `answerFromKnowledge` (answer.ts:583-626, :635), with the model's
  and the embeddings' results recorded as inputs, as Slice 3b recorded the router's model replies.

## In scope (answer.ts unless noted)

`STOP_WORDS` (:25), `stem` (:111-132; doubled-consonant rule `/([b-df-hj-np-tv-z])\1$/u` at :130), `terms` (:137-144,
calls `asciiDigits` language.ts:54 and `cjkTokenParts`), `questionParts` (:146-159, NOT the router's), `HOSTED_MASKING` /
`LOCAL_MASKING` (:167-168), `preparedDocument`, `searchablePassages`, `knowledgePassageTexts` (:233-257),
`lexicalScores` (:259-270, Math.log of ratios up to thousands), `documentEdition`, `compareVersions`, `newer`,
`newerEditions`, `supersededDocuments` (:272-327), `retrieve` (:329-343), `followUpEvidence` (:352-369),
`rankingPool` (:374-398, `RANKED_PASSAGE_MAX` 96 embeddings.ts:49), `strongest` (:571).

Not reusable from 3b: `chiefrouter/tokens.py` `terms`, `stem`, `question_parts` differ (no asciiDigits, a smaller stop
list, another stem and splitter). Reusable: core/jscompat, jsvalues (js_math_max), jssort, jsregex, jsunicode, jsmath
(js_math_log), cjk, knowledgebase/privacy, core/redact, dataprotection/deidentify.

Out of scope (Slice 4): `planQuestions` (:170) and `translatedQueries` (:203) need the model and seven more
`\p{Script=...}` tables (recorded as inputs `parts`, `translated`); the model path after it answers (`answerOne`,
`findConflict`, `locateQuote`, `months.ts`, ...); embeddings and Milvus (`ollamaKnowledgeRanking`, `distinctive` with
Math.sqrt, `vector-store.ts`; recorded as `cached`, `ranked`); the store's filesystem; PDF extraction. The Knowledge
Base does not use SQLite FTS. Node's prepared cache (answer.ts:230-247) holds derived data only, so the port needs no
copy of it (one exception: a held secret unregistered while a document is cached).

## Regexes

All compile with `core/jsregex.py` except, for later slices, `\p{Cc}`/`\p{Cf}` (store.ts:39, :171), `\p{Co}`
(answer.ts:61) and `\p{Script=Latin|Cyrillic|Greek|Hebrew|Hangul|Devanagari|Thai}` (language.ts:23, :25). EDITION
(:272, `giu`) has groups: use `finditer`/`group(0)`. Use callable replacements.

## Hazards

- Python's `sum()` is compensated (Neumaier); JS `reduce` is not: use explicit left-to-right loops and keep the
  parentheses (:266-268, :606 `score + prior*0.5`, :332 `lex + (2 + sim*4)`). Probe: Node 2.3972978603872037, Python
  `sum()` 2.5972978603872034.
- NaN is falsy in JS (`if (difference)`, :294): a `v` + 400 nines edition is Infinity, Infinity - Infinity is NaN. Parse
  versions with `js_string_to_number`.
- `Math.log` via `js_math_log`; test ratios up to about 4000.
- UTF-16 lengths and slices (`passages.ts:30-32`: `slice(0, 600)` can leave a lone surrogate before the ellipsis).
- `passage.page` is always undefined in passagesForBrief (dead branch, port as is). Passage numbering keeps gaps.
- Sort comparators are consistent and finite; use `js_sort` anyway. Map/Set order: `dict.fromkeys`.
- `undefined`/`??`/`Math.max` with NaN on ragged embedding rows (:331, :572, :616).
- Unicode 15.1 (Python) vs 18.0 (Node) for lower-casing and NFD/NFC: known gap.

## Python modules

`knowledgebase/language.py` (`ascii_digits`), `knowledgebase/ranking.py` (the functions above and a
`retrieval(question, documents, hosted, parts, translated, cached, ranked, ranking, follow_ups)` mirroring
:583-626, :635), `chiefrouter/passages.py` (`passages_for_brief`, `subject_of`, `PASSAGES_MARKER`), and `shadow.py`
`compare_rank` (structured, 16 MB, threadpool, stateless).

## Wire format (library `rank`, structured: scrubbed, skipped on a held secret, 8 MB cap)

- `brief`: input `{kind:"brief", question, hosted, documents:[{id,name,passages}]}`, output `{brief}`.
- `search`: at data-room/sync.ts:260, input `{kind:"search", query, hosted, limit|null, documents}`, output
  `{hits:[{id,name,passage,quote}]}`.
- `answer`: wrap `answerFromKnowledge` with an internal core and a write-only trace (as router.ts does); emit on every
  normal return (:649, :652, :673, :696) and on `InvalidKnowledgeReply`. Input `{kind:"answer", question, hosted,
  documents, parts, translated, ranking, cached, ranked, followUps}`; output `{superseded, hasEvidence, requests,
  lexical, pool, rankQueries, rows, followUps, error?}`. Only `id`, `name`, `passages` of each document are sent.

## Tests

Existing TS tests to extend as data: `knowledge-base/structure.test.ts`, `answer.test.ts` (:53, :61, :76, :91, :140,
:149, :156, :168, :185-201, :407-460), `retrieval-eval.test.ts`, `cross-language.test.ts`, `search-forms.test.ts`,
`chief-router/passages.test.ts`, `data-room/sync.test.ts:72`. Corpus: about 20 synthetic libraries in English, Arabic,
Spanish and CJK; editions (v1, v2.1, rev3, 2024, V, U+017F, U+212A); duplicate quotes; tied scores; >40-term and
1-2-term questions; >96 passages x 4 files; one file >3,000 passages; scripted `ranked` rows at 0.49 and just under,
ragged rows; both maskings.

Deliberate bugs to catch: built-in `sum()`; `math.log`; reversed ties; no doubled-consonant rule; a stop word missing;
NaN truthy in compareVersions; semantic gate 0.5 or two meaning-only passages; pool 95 or no `turn` tie-break;
code-point brief slice; no `asciiDigits`.

## Acceptance

Zero differences (byte for byte by `js_json_dumps`) in tokens, quotes, lexical scores, pool, rank inputs, evidence,
follow-ups, briefs and hits over at least 10,000 seeded questions in both maskings plus every fixed corpus (plan:
"Ranking diffs: none on the fixed corpora"); every deliberate bug caught; contract: identical answers with and without
the shadow, every shadowed call compared and none differing, no content logged, held-secret inputs skipped.
