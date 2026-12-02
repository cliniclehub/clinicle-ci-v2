"""Knowledge Base retrieval for one answer: a port of the retrieval stage of be/ai/server/knowledge-base/answer.ts
`answerTraced` (Slice 3c-2b), from the masking to the follow-ups' evidence, given what the models and the embeddings
returned there, as Node's trace (`RetrievalTrace`) records it.

    retrieval_trace(question: str, documents: Sequence[Document], hosted: bool, parts: Sequence[str],
                    translated: Sequence[object] | None, cached: object, ranked: object, ranking: bool,
                    follow_ups: Sequence[int]) -> RetrievalTrace
    retrieval(question: str, documents: Sequence[Document], hosted: bool, plan: Callable[[Masking], list[str]],
              translate: Callable[[list[str], list[Prepared]], Sequence[object] | None],
              cached: Callable[[list[str]], object] | None, rank: Callable[[list[object], list[str]], object] | None)
              -> Retrieval
    follow_up(found: Retrieval, index: int, tried: Sequence[Evidence]) -> list[Evidence]

The arguments are the trace's input: `parts` is what planQuestions returned (used only when the library has evidence
for the question, questionParts(question) otherwise, as Node does), `translated` what translatedQueries returned (None
for undefined, and an entry None for an undefined one), `cached` what `rank.cached` returned (None when there was none
or it gave undefined), `ranked` what `rank` returned (None when it was not called or gave nothing), `ranking` whether
there was a `rank`, and `follow_ups` the indexes of the parts followUpEvidence ran for, in order. The result is the
trace's output in its key order, without `error`, plus `questionParts` (questionParts(question), to check the parts
Node recorded when there was no evidence); `js_json_dumps` of each field is Node's `JSON.stringify` of its own.

`retrieval` is the same stage with the model and the embeddings as callbacks (knowledgebase/answer.py answers from
it): `plan` is asked for the parts only when the library has evidence for the question, `translate` (given the parts,
which translatedQueries is given masked) only when it has passages, `cached` (`rank.cached`) with every passage's
text, `rank` only when there is a ranking and a pool. It returns what answerTraced reads after `rows`; `follow_up` is
its followUpEvidence for one part.

JSON carries a ragged row only as a short one: the hole fullRow reads past its end is `undefined` (Math.max with it is
NaN), kept here as `core.jscompat.UNDEFINED`, not 0. A NaN, an Infinity or an `undefined` inside a row `rank` returned
arrives as null, which reads as 0 where Node's value does not; Node's own ranking never returns one.
"""

from __future__ import annotations

from collections.abc import Callable, Mapping, Sequence
from dataclasses import dataclass
from typing import Final, NotRequired, TypedDict, cast

from ..core.jscompat import UNDEFINED, js_len, js_lower, js_slice, js_to_string, js_truthy
from ..core.jsregex import js_regex
from ..core.jsvalues import JsTypeError
from .ranking import (
    QUESTION_START,
    RANKED_PASSAGE_MAX,
    Document,
    Evidence,
    Masking,
    Prepared,
    follow_up_evidence,
    lexical_scores,
    masking_for,
    question_parts,
    ranking_pool,
    retrieve,
    searchable_passages,
    strongest,
    superseded_documents,
    terms,
)

# answer.ts REFER_BACK: a later part that refers back to the first ("how long is it?") is searched with it.
REFER_BACK: Final = js_regex(r"\b(?:it|its|they|them|their|these|those|that|same)\b", "iu")
_LEADING_JOIN: Final = js_regex("^(?:or|and|also|y|o|\u0648)\\b[\\s,]*", "u")


class Request(TypedDict):
    question: str
    query: str
    context: NotRequired[str]


class RetrievalTrace(TypedDict):
    superseded: list[str]
    hasEvidence: bool
    requests: list[Request]
    lexical: list[list[float]]
    pool: list[int]
    rankQueries: list[object] | None
    rows: list[list[Evidence]]
    followUps: list[list[Evidence]]
    questionParts: list[str]


@dataclass(frozen=True)
class Asked:
    """One part as answerTraced plans it: `prior` its priorQuestion (the first part, when it refers back to it or is
    elliptical; None for undefined), `context` that part masked (None for undefined)."""

    question: str
    query: str
    prior: str | None
    context: str | None


@dataclass(frozen=True)
class Translation:
    """`{own, query, prior}`: the part translated, its query with the first part's translation, and that translation
    (None or UNDEFINED for undefined)."""

    own: object
    query: object
    prior: object


@dataclass(frozen=True)
class Retrieval:
    """answerTraced once `rows` is set: the trace's fields and what the answer reads after it."""

    masking: Masking
    superseded: list[str]
    has_evidence: bool
    passages: list[Prepared]
    parts: list[str]
    requests: list[Asked]
    translations: list[Translation]
    lexical: list[list[float]]
    pool: list[int]
    rank_queries: list[object] | None
    # `semantic?.[index]`: the closer of the part's two meanings for each passage, None when nothing was ranked.
    semantic: list[Sequence[object] | None]
    rows: list[list[Evidence]]


def _item(values: object, index: int) -> object:
    """`values[index]` on a value that is not null or undefined, read from JSON."""
    if isinstance(values, list):
        items = cast(list[object], values)
        return items[index] if index < len(items) else UNDEFINED
    if isinstance(values, str):
        return js_slice(values, index, index + 1) if index < js_len(values) else UNDEFINED
    if isinstance(values, Mapping):
        return cast(Mapping[str, object], values).get(str(index), UNDEFINED)
    return UNDEFINED


def nullish(value: object) -> bool:
    return value is None or value is UNDEFINED


def _asked(parts: Sequence[str], masking: Masking) -> list[Asked]:
    out: list[Asked] = []
    for index, part in enumerate(parts):
        elliptical = not QUESTION_START.search(_LEADING_JOIN.sub("", js_lower(part), count=1)) and len(terms(part)) < 3
        prior = parts[0] if index and (REFER_BACK.search(part) or elliptical) else None
        query = f"{part} ({prior})" if prior else part
        out.append(Asked(part, query, prior, masking.text(prior) if prior else None))
    return out


def _translation(translated: Sequence[object] | None, index: int, asked: Asked) -> Translation:
    own = UNDEFINED if translated is None else _item(translated, index)
    prior = _item(translated, 0) if asked.prior and translated is not None else UNDEFINED
    query = f"{js_to_string(own)} ({js_to_string(prior)})" if js_truthy(own) and js_truthy(prior) else own
    return Translation(own, query, prior)


def _with(text: str, translation: object) -> str:
    """`translation ? `${text} ${translation}` : text`."""
    return f"{text} {js_to_string(translation)}" if js_truthy(translation) else text


def _full_row(row: object, pool: Sequence[int], size: int) -> list[object] | None:
    """fullRow: a row of similarities given for the pool's passages, over every passage (0 outside the pool)."""
    if not js_truthy(row):
        return None
    full: list[object] = [0] * size
    for position, index in enumerate(pool):
        full[index] = _item(row, position)
    return full


def retrieval(
    question: str,
    documents: Sequence[Document],
    hosted: bool,
    plan: Callable[[Masking], list[str]],
    translate: Callable[[list[str], list[Prepared]], Sequence[object] | None],
    cached: Callable[[list[str]], object] | None,
    rank: Callable[[list[object], list[str]], object] | None,
) -> Retrieval:
    """answerTraced up to `rows`, asking `plan`, `translate`, `cached` and `rank` as it does."""
    masking = masking_for(hosted)
    superseded = superseded_documents(documents, question)
    left_out = set(superseded)
    passages = searchable_passages([document for document in documents if document["id"] not in left_out], masking)
    has_evidence = any(score > 0 for score in lexical_scores(question, passages, masking))
    planned = plan(masking) if has_evidence else question_parts(question)
    requests = _asked(planned, masking)
    translated = translate(planned, passages) if passages else None  # the parts as planned, before masking
    translations = [_translation(translated, index, asked) for index, asked in enumerate(requests)]
    lexical: list[list[float]] = []
    for asked, translation in zip(requests, translations, strict=True):
        own_scores = lexical_scores(_with(asked.question, translation.own), passages, masking)
        if not asked.prior:
            lexical.append(own_scores)
            continue
        prior = lexical_scores(_with(asked.prior, translation.prior), passages, masking)
        lexical.append([score + prior[at] * 0.5 for at, score in enumerate(own_scores)])
    queries = [masking.text(asked.query) for asked in requests]
    translated_rows = [index for index, translation in enumerate(translations) if js_truthy(translation.query)]
    flags = cached([passage["quote"] for passage in passages]) if cached is not None else None
    if flags is UNDEFINED:
        flags = None
    if flags is not None and not isinstance(flags, list) and lexical and len(lexical[0]) > RANKED_PASSAGE_MAX:
        raise JsTypeError("cached?.forEach is not a function")
    pool = ranking_pool(lexical, passages, cast(list[object], flags) if isinstance(flags, list) else None)
    rank_queries: list[object] | None = None
    ranked: object = None
    if pool and rank is not None:
        rank_queries = [*queries, *(translations[index].query for index in translated_rows)]
        if any(index >= len(passages) for index in pool):  # a cached list longer than the passages
            raise JsTypeError("Cannot read properties of undefined (reading 'quote')")
        ranked = rank(rank_queries, [passages[index]["quote"] for index in pool])
    semantic: list[Sequence[object] | None] = [None] * len(requests)
    if rank_queries is not None and js_truthy(ranked):
        for index in range(len(queries)):
            at = translated_rows.index(index) if index in translated_rows else -1
            first = _full_row(_item(ranked, index), pool, len(passages))
            second = None if at < 0 else _full_row(_item(ranked, len(queries) + at), pool, len(passages))
            semantic[index] = strongest(first, second)
    rows = [retrieve(lexical[index], passages, semantic[index]) for index in range(len(requests))]
    return Retrieval(
        masking, superseded, has_evidence, passages, planned, requests, translations, lexical, pool, rank_queries,
        semantic, rows,
    )  # fmt: skip


def follow_up(found: Retrieval, index: int, tried: Sequence[Evidence]) -> list[Evidence]:
    """followUpEvidence for part `index`, with the words of its query and its translation's."""
    query = found.translations[index].query
    wanted = f"{found.requests[index].query} {'' if nullish(query) else js_to_string(query)}"
    return follow_up_evidence(
        found.lexical[index], found.passages, found.semantic[index], tried,
        dict.fromkeys(terms(found.masking.text(wanted))),
    )  # fmt: skip


def retrieval_trace(
    question: str,
    documents: Sequence[Document],
    hosted: bool,
    parts: Sequence[str],
    translated: Sequence[object] | None,
    cached: object,
    ranked: object,
    ranking: bool,
    follow_ups: Sequence[int],
) -> RetrievalTrace:
    found = retrieval(
        question, documents, hosted, lambda _: list(parts), lambda _, __: translated, lambda _: cached,
        (lambda _, __: ranked) if ranking else None,
    )  # fmt: skip
    follow_up_rows: list[list[Evidence]] = []
    for index in follow_ups:
        if not 0 <= index < len(found.rows):
            raise JsTypeError("Cannot read properties of undefined (reading 'evidence')")
        follow_up_rows.append(follow_up(found, index, found.rows[index]))
    shown: list[Request] = []
    for asked in found.requests:
        request: Request = {"question": asked.question, "query": asked.query}
        if asked.context is not None:
            request["context"] = asked.context
        shown.append(request)
    return {
        "superseded": found.superseded, "hasEvidence": found.has_evidence, "requests": shown, "lexical": found.lexical,
        "pool": found.pool, "rankQueries": found.rank_queries, "rows": found.rows, "followUps": follow_up_rows,
        "questionParts": question_parts(question),
    }  # fmt: skip
