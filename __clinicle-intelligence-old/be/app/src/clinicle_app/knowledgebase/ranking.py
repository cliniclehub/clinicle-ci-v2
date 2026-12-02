"""Knowledge Base lexical ranking: a port of the lexical half of be/ai/server/knowledge-base/answer.ts, and of the Data
Room search core in be/ai/server/data-room/sync.ts (`search`).

    stem(token: str) -> str
    terms(text: str) -> list[str]
    question_parts(question: str) -> list[str]
    HOSTED_MASKING, LOCAL_MASKING: Masking; masking_for(hosted: bool) -> Masking
    searchable_passages(documents: Sequence[Document], masking: Masking = HOSTED_MASKING) -> list[Prepared]
    knowledge_passage_texts(documents: Sequence[Document], deidentify: bool) -> list[str]
    lexical_scores(question: str, candidates: Sequence[Prepared], masking: Masking = HOSTED_MASKING) -> list[float]
    document_edition(name: str) -> Edition | None
    compare_versions(left: Sequence[float], right: Sequence[float]) -> float
    newer(left: Edition, right: Edition) -> bool
    newer_editions(documents: Sequence[Document]) -> dict[str, str]
    superseded_documents(documents: Sequence[Document], question: str) -> list[str]
    retrieve(lexical: Sequence[float], candidates: Sequence[Prepared], semantic: Sequence[object] | None = None,
             limit: float = 3) -> list[Evidence]
    follow_up_evidence(lexical, candidates, semantic, tried: Sequence[Evidence], wanted: Container[str],
                       limit: float = 3) -> list[Evidence]
    ranking_pool(scores: Sequence[Sequence[float]], candidates: Sequence[Prepared],
                 cached: Sequence[object] | None = None) -> list[int]
    strongest(first: Sequence[object] | None, second: Sequence[object] | None) -> list[float] | Sequence[object] | None
    data_room_search(query: str, documents: Sequence[Document], hosted: bool, limit: float | None) -> list[Evidence]

Shapes mirror the TypeScript, so `js_json_dumps` of a result is Node's `JSON.stringify` of its own: a document is a
mapping with `id`, `name` and `passages` (other keys are ignored); Evidence is `{id, name, passage, quote}`; Prepared
adds `tokens` and `titleTokens`, each a Set kept as a `dict[str, None]` in insertion order (compare `list(tokens)` with
`[...tokens]`); an Edition is `{family, year, version}`; the Set `supersededDocuments` returns is a list in insertion
order and the Map `newerEditions` returns a dict.

Node caches each document's prepared passages (answer.ts `prepared`); the cache holds only what the passages give, and
this port keeps them the same way (`_prepared`), preparing a document once for comparisons that need it at the same
time (`_in_flight`). Held secrets are not scrubbed here (core/redact.py's `held` is the identity):
Node scrubs them, so an input that holds one can differ, and the shadow skips such inputs. Sums run left to right as
`reduce` does, every logarithm is V8's (core/jsmath.py) and every sort is V8's (core/jssort.py). Lower-casing and
NFD/NFC use Node's own tables (core/jscase.py, core/jsnormal.py), never Python's older ones.
"""

from __future__ import annotations

import functools
import math
import re
import threading
from collections.abc import Callable, Collection, Container, Mapping, Sequence
from dataclasses import dataclass
from typing import Final, TypedDict, cast

from ..core.cjk import cjk_token_parts, has_cjk
from ..core.jscompat import (
    UNDEFINED,
    js_lower,
    js_number,
    js_string_to_number,
    js_trim,
    js_truthy,
    merge_surrogate_pairs,
)
from ..core.jsmath import js_math_log
from ..core.jsnormal import nfc, nfd
from ..core.jsregex import js_regex
from ..core.jssort import js_sort
from ..core.jsvalues import JsTypeError, js_math_max, js_to_number
from ..core.redact import redact_secrets_in_text
from .language import ascii_digits
from .privacy import knowledge_model_text, searchable_text
from .tables import labelled_csv_passage, labelled_tables

Document = Mapping[str, object]


class Evidence(TypedDict):
    id: str
    name: str
    passage: int
    quote: str


class Prepared(TypedDict):
    id: str
    name: str
    passage: int
    quote: str
    tokens: dict[str, None]
    titleTokens: dict[str, None]


class Edition(TypedDict):
    family: str
    year: float
    version: list[float]


# embeddings.ts RANKED_PASSAGE_MAX: the passages one question may embed.
RANKED_PASSAGE_MAX: Final = 96
# answer.ts FOLLOW_UP_PARTS_MAX: parts of one question that get a second, wider look.
FOLLOW_UP_PARTS_MAX: Final = 2

STOP_WORDS: Final = frozenset(
    "i we you he she they them their theirs our ours your yours his her hers its us this that these those there here than then also only just very more much some any every each about into onto over under get got have has had am been being if so not no yes a an the of at on or and in is are be do does can could may must will would should was were to for from with by who what when where why how which it my me please el la los las de del en y o un una es son que cual quien cuando donde como por para con \u0641\u064a \u0645\u0646 \u0645\u0627 \u0647\u0644 \u0643\u064a\u0641 \u0645\u062a\u0649 \u0643\u0645 \u0623\u064a\u0646 \u0639\u0644\u0649 \u0639\u0646 \u0625\u0644\u0649".split(  # noqa: SIM905, E501
        " "
    )
)
SUFFIXES: Final = (
    "ations", "ation", "ments", "ment", "ingly", "ings", "ing", "edly", "ies", "ied", "ed", "es", "ly", "s",
)  # fmt: skip
IRREGULAR_PLURALS: Final = {
    "children": "child", "women": "woman", "men": "man", "teeth": "tooth", "feet": "foot", "mice": "mouse",
    "people": "person", "criteria": "criterion", "meses": "mes",
}  # fmt: skip
_ARABIC_WORD: Final = js_regex(r"^\p{Script=Arabic}+$", "u")
_ARABIC_ARTICLE: Final = js_regex(
    "^(?:[\u0648\u0628\u0641\u0643]?\u0627\u0644|\u0644\u0644)(?=\\p{Script=Arabic}{3})", "u"
)
_ARABIC_FEMININE_ENDING: Final = js_regex("(?<=\\p{Script=Arabic}{3})(?:\u0627\u062a|\u0629)$", "u")
_LATIN_WORD: Final = js_regex(r"^[a-z]{5,}$", "u")
_DOUBLED_CONSONANT: Final = js_regex(r"([b-df-hj-np-tv-z])\1$", "u")

ARABIC_FOLD: Final = {
    "\u06cc": "\u064a",
    "\u0649": "\u064a",
    "\u06a9": "\u0643",
    "\u06be": "\u0647",
    "\u0622": "\u0627",
    "\u0623": "\u0627",
    "\u0625": "\u0627",
}
_FOLD_CHARS: Final = js_regex("[\u06cc\u0649\u06a9\u06be\u0622\u0623\u0625]", "gu")
_MARKS: Final = js_regex(r"\p{M}", "gu")
_WORDS: Final = js_regex(r"[\p{L}\p{N}]+", "gu")

QUESTION_START: Final = js_regex(
    "^(?:and\\s+|y\\s+|\u0648\\s+)?(?:what|which|who|when|where|how|why|is|are|does|do|can|may|must|will|would|could|qu\u00e9|cu\u00e1l|qui\u00e9n|cu\u00e1ndo|d\u00f3nde|c\u00f3mo|por qu\u00e9|\u0647\u0644|\u0645\u0646|\u0645\u062a\u0649|\u0643\u0645|\u0643\u064a\u0641|\u0645\u0627\u0630\u0627|\u0645\u0627|\u0623\u064a\u0646)\\s",  # noqa: E501
    "u",
)
_PART_BREAK: Final = js_regex("(?<=[?\u061f])\\s+|\\s+(?=(?:and|y|\u0648)\\s+)", "iu")
_ENDS_QUESTION: Final = js_regex("[?\u061f]$", "u")

EDITION: Final = js_regex(r"\b(?:(19\d{2}|20\d{2})|v(?:ersion)?\s?(\d+(?:\.\d+)*)|rev(?:ision)?\s?(\d+))\b", "giu")
_EXTENSION: Final = js_regex(r"\.[^.]+$", "u")
_NOT_WORD: Final = js_regex(r"[^\p{L}\p{N}]+", "gu")
_ENDS_SENTENCE: Final = js_regex("[.!?\u061f\u3002][\"'\u201d\u2019)\\]]*\\s*$", "u")


def stem(token: str) -> str:
    irregular = IRREGULAR_PLURALS.get(token)
    if irregular:
        return irregular
    if _ARABIC_WORD.search(token):
        return _ARABIC_FEMININE_ENDING.sub("", _ARABIC_ARTICLE.sub("", token, count=1), count=1)
    if not _LATIN_WORD.search(token):
        return token
    # The token is five or more ASCII letters from here on, so its length is its JavaScript length.
    suffix = next((ending for ending in SUFFIXES if token.endswith(ending) and len(token) - len(ending) >= 3), None)
    root = token[: -len(suffix)] + ("y" if suffix in ("ies", "ied") else "") if suffix else token
    if _DOUBLED_CONSONANT.search(root):
        root = root[:-1]
    return root[:-1] if root.endswith("e") and len(root) > 3 else root


# stem of each word terms() has met: a library repeats its words, and stem is a function of the word alone.
_stemmed: Final = functools.lru_cache(maxsize=1 << 16)(stem)


def _fold(match: re.Match[str]) -> str:
    return ARABIC_FOLD[match[0]]


def terms(text: str) -> list[str]:
    normalized = _FOLD_CHARS.sub(_fold, js_lower(ascii_digits(text)))
    if not normalized.isascii():  # NFD, the marks' removal and NFC leave ASCII as it is
        normalized = nfc(merge_surrogate_pairs(_MARKS.sub("", nfd(normalized))))
    out: list[str] = []
    # No CJK in the text: cjkTokenParts gives every word back whole.
    whole = normalized.isascii() or not has_cjk(normalized)
    for word in _WORDS.findall(normalized):
        if whole or word.isascii():
            if word not in STOP_WORDS:
                out.append(_stemmed(word))
            continue
        other, bigrams = cjk_token_parts(word)
        out.extend(_stemmed(token) for token in (*other, *bigrams) if token not in STOP_WORDS)
    return out


def question_parts(question: str) -> list[str]:
    """answer.ts's own splitter (not the router's): a part ends at a question mark, or before `and`/`y`/`\u0648` that
    starts another question."""
    parts: list[str] = []
    current = ""
    for piece in _PART_BREAK.split(js_trim(question)):
        if not current or _ENDS_QUESTION.search(current) or QUESTION_START.search(js_lower(piece)):
            if current:
                parts.append(current)
            current = piece
        else:
            current += f" {piece}"
    if current:
        parts.append(current)
    return parts if len(parts) <= 8 else [js_trim(question)]


@dataclass(frozen=True)
class Masking:
    """What a model on this engine may read: `text` masks a question, `sentences` a passage."""

    text: Callable[[str], str]
    sentences: Callable[[str], str]
    hosted: bool


def _hosted_sentences(text: str) -> str:
    return searchable_text(text)


def _local_sentences(text: str) -> str:
    return searchable_text(text, False)


def _local_text(text: str) -> str:
    return redact_secrets_in_text(text)


HOSTED_MASKING: Final = Masking(knowledge_model_text, _hosted_sentences, True)
LOCAL_MASKING: Final = Masking(_local_text, _local_sentences, False)


def masking_for(hosted: bool) -> Masking:
    return HOSTED_MASKING if hosted else LOCAL_MASKING


# answer.ts's `prepared`: each document's passages as a masking prepares them, kept while its name and every passage
# are the same, at most PREPARED_MAX, the oldest dropped first. It holds only what the passages give, so it changes no
# result; it keeps a shadow comparison of a large library from preparing every passage again on every question.
PREPARED_MAX: Final = 256
# And at most this many UTF-16 units of passage text, so libraries of large documents cannot hold gigabytes.
PREPARED_UNITS_MAX: Final = 64 * 1024 * 1024
# Once this app answers Ask itself (`served`): three full libraries (32 files each) and about 70 MB of prepared text.
PREPARED_SERVED_MAX: Final = 96
PREPARED_SERVED_UNITS_MAX: Final = 8 * 1024 * 1024
_prepared: dict[str, tuple[str, list[str], list[Prepared]]] = {}
_prepared_units = 0
_preparing = threading.Lock()
_bounds = [PREPARED_MAX, PREPARED_UNITS_MAX]
# The files each agent's Ask could search at its last answer here, and the server's held-secret epoch then.
_libraries: dict[str, frozenset[str]] = {}
_held_epoch: list[int] = []
# How many times `served` dropped documents: a preparation begun before the last drop is not kept.
_drops = [0]


class _Preparation:
    """A document being prepared: one answer shown to both the `rank` and the `answer` shadow is compared twice at
    once, and the two need the same documents. The second waits for the first's passages rather than preparing them
    again beside it, under the one interpreter lock (which made each take as long as both)."""

    __slots__ = ("done", "name", "passages", "ready")

    def __init__(self, name: str, passages: list[str]) -> None:
        self.name = name
        self.passages = passages
        self.done = threading.Event()
        self.ready: list[Prepared] | None = None  # None until prepared, and if preparing it raised


# The preparations under way, by cache key, at most one a key.
_in_flight: dict[str, _Preparation] = {}


def _units(passages: Sequence[str]) -> int:
    return sum(len(text) for text in passages)  # code points: a close enough bound for a memory cap


def _prepared_document(document: Document, masking: Masking) -> list[Prepared]:
    document_id = cast(str, document["id"])
    name = cast(str, document["name"])
    passages = list(cast(Sequence[str], document["passages"]))
    key = f"{document_id}:{'hosted' if masking.hosted else 'local'}"
    while True:
        with _preparing:
            known = _prepared.get(key)
            if known is not None and known[0] == name and known[1] == passages:
                return known[2]
            drops = _drops[0]
            running = _in_flight.get(key)
            if running is None:
                mine: _Preparation | None = _Preparation(name, passages)
                _in_flight[key] = mine
                break
            if running.name != name or running.passages != passages:
                mine = None  # another version of the document is being prepared: this one is not shared
                break
        running.done.wait()
        if running.ready is not None:
            return running.ready
        # Preparing it raised there: look again, and prepare it here unless another comparison already is.
    try:
        ready = _prepare(document_id, name, passages, masking)
        _keep(key, name, passages, ready, drops)
        if mine is not None:
            mine.ready = ready
        return ready
    finally:
        if mine is not None:
            with _preparing:
                del _in_flight[key]
            mine.done.set()


def _drop(key: str) -> None:
    global _prepared_units
    _prepared_units -= _units(_prepared.pop(key)[1])


def _trim(entries: int, units: int) -> None:
    """Drops the oldest documents until at most `entries` are kept and, but for the last, at most `units` units."""
    while len(_prepared) > entries or (_prepared_units > units and len(_prepared) > 1):
        _drop(next(iter(_prepared)))


def _keep(key: str, name: str, passages: list[str], ready: list[Prepared], drops: int) -> None:
    """Keeps a document's prepared passages, within the cache's bounds, unless `served` dropped documents since its
    preparation began (`drops`, _drops then): it may be one of them."""
    global _prepared_units
    with _preparing:
        if drops != _drops[0]:
            return
        entries, units = _bounds
        if key in _prepared:
            _drop(key)
        _trim(entries - 1, units)
        _prepared[key] = (name, passages, ready)
        _prepared_units += _units(passages)
        _trim(entries, units)


def served(bot: str, library: Collection[str], held_epoch: int) -> None:
    """An Ask this app answers for `bot`, whose Ask could search the files `library` names now. From the first, the
    cache keeps at most PREPARED_SERVED_MAX documents and PREPARED_SERVED_UNITS_MAX units; a file gone from every
    library an answer here named is dropped; and everything is dropped once the server's held secrets changed
    (`held_epoch`), so no text held since, nor one removed, stays here."""
    with _preparing:
        _bounds[:] = [PREPARED_SERVED_MAX, PREPARED_SERVED_UNITS_MAX]
        changed = bool(_held_epoch) and _held_epoch[0] != held_epoch
        if changed:
            for key in list(_prepared):
                _drop(key)
        _held_epoch[:] = [held_epoch]
        named = frozenset(library)
        gone = _libraries.get(bot, frozenset()) - named
        _libraries[bot] = named
        dropped = {document for document in gone if not any(document in other for other in _libraries.values())}
        for key in [key for key in _prepared if key.rpartition(":")[0] in dropped]:
            _drop(key)
        if changed or dropped:
            _drops[0] += 1
        _trim(*_bounds)


def _prepare(document_id: str, name: str, passages: Sequence[str], masking: Masking) -> list[Prepared]:
    title_tokens = dict.fromkeys(terms(name))
    csv = js_lower(name).endswith(".csv")
    ready: list[Prepared] = []
    for index, text in enumerate(passages):
        safe = masking.sentences(labelled_csv_passage(text) if csv else labelled_tables(text))
        if safe:
            ready.append({
                "id": document_id, "name": name, "passage": index + 1, "quote": safe,
                "tokens": dict.fromkeys(terms(safe)), "titleTokens": title_tokens,
            })  # fmt: skip
    return ready


def knowledge_passage_texts(documents: Sequence[Document], deidentify: bool) -> list[str]:
    """The text of every passage as questions see it, identifiers removed when `deidentify` is set."""
    return [passage["quote"] for passage in searchable_passages(documents, masking_for(deidentify))]


def searchable_passages(documents: Sequence[Document], masking: Masking = HOSTED_MASKING) -> list[Prepared]:
    return [passage for document in documents for passage in _prepared_document(document, masking)]


def lexical_scores(question: str, candidates: Sequence[Prepared], masking: Masking = HOSTED_MASKING) -> list[float]:
    wanted = list(dict.fromkeys(terms(masking.text(question))))[:40]
    required = min(2, max(1, math.ceil(len(wanted) / 3)))
    total = len(candidates)
    # 1 + Math.log((candidates.length + 1) / (frequency + 1)): the same value for a term in every passage, so once.
    weights: list[float] = []
    for term in wanted:
        frequency = 0
        for part in candidates:
            if term in part["tokens"]:
                frequency += 1
        weights.append(1 + js_math_log((total + 1) / (frequency + 1)))
    scores: list[float] = []
    for part in candidates:
        tokens, title_tokens = part["tokens"], part["titleTokens"]
        matched = 0
        for term in wanted:
            if term in tokens or term in title_tokens:
                matched += 1
        if matched < required:
            scores.append(0)
            continue
        # `sum + (in passage ? weight : 0) + (in passage and title ? 0.25 : 0)`, left to right; adding 0 is a no-op.
        score: float = 0
        for index, term in enumerate(wanted):
            if term in tokens:
                score = score + weights[index]
                if term in title_tokens:
                    score = score + 0.25
        scores.append(score)
    return scores


def document_edition(name: str) -> Edition | None:
    base = _EXTENSION.sub("", js_lower(name), count=1)
    year: float = 0
    version: list[float] = []
    found = False
    for match in EDITION.finditer(base):
        found = True
        if match[1]:
            year = js_math_max(year, js_string_to_number(match[1]))
        digits = match[2] if match[2] is not None else match[3]
        if digits is not None:
            numbers = [js_string_to_number(part) for part in digits.split(".")]
            if compare_versions(numbers, version) > 0:
                version = numbers
    family = js_trim(_NOT_WORD.sub(" ", EDITION.sub(" ", base)))
    return {"family": family, "year": year, "version": version} if found and family else None


def compare_versions(left: Sequence[float], right: Sequence[float]) -> float:
    for index in range(max(len(left), len(right))):
        difference = (left[index] if index < len(left) else 0) - (right[index] if index < len(right) else 0)
        # `if (difference)`: NaN (Infinity - Infinity, a version of 400 nines against another) is false in JavaScript.
        if difference != 0 and not math.isnan(difference):
            return difference
    return 0


def newer(left: Edition, right: Edition) -> bool:
    if left["year"] != right["year"]:
        return left["year"] > right["year"]
    return compare_versions(left["version"], right["version"]) > 0


def _editions(documents: Sequence[Document]) -> list[tuple[str, str, Edition | None]]:
    out: list[tuple[str, str, Edition | None]] = []
    for document in documents:
        name = cast(str, document["name"])
        out.append((cast(str, document["id"]), name, document_edition(name)))
    return out


def _replaces(candidate: tuple[str, str, Edition | None], older_id: str, older: Edition) -> bool:
    """`id !== older.id && edition?.family === older.edition.family && newer(edition, older.edition)`."""
    edition = candidate[2]
    if candidate[0] == older_id or edition is None:
        return False
    return edition["family"] == older["family"] and newer(edition, older)


def newer_editions(documents: Sequence[Document]) -> dict[str, str]:
    """For each document a newer edition replaces, the name of the newest edition Ask answers from instead."""
    editions = _editions(documents)
    replaced: dict[str, str] = {}
    for older_id, _, older in editions:
        if older is None:
            continue
        newest: tuple[str, str, Edition | None] | None = None
        for candidate in editions:
            if _replaces(candidate, older_id, older) and (
                newest is None or newer(cast(Edition, candidate[2]), cast(Edition, newest[2]))
            ):
                newest = candidate
        if newest is not None:
            replaced[older_id] = newest[1]
    return replaced


def superseded_documents(documents: Sequence[Document], question: str) -> list[str]:
    editions = _editions(documents)
    asked = js_lower(question)
    superseded: dict[str, None] = {}
    for older_id, older_name, older in editions:
        if older is None:
            continue
        replacement = next((candidate for candidate in editions if _replaces(candidate, older_id, older)), None)
        base = _EXTENSION.sub("", js_lower(older_name), count=1)
        named_in_question = any(match[0] in asked for match in EDITION.finditer(base))
        if replacement is not None and not named_in_question:
            superseded[older_id] = None
    return list(superseded)


def _evidence(candidate: Evidence | Prepared) -> Evidence:
    quote = candidate["quote"]
    return {"id": candidate["id"], "name": candidate["name"], "passage": candidate["passage"], "quote": quote}


def _similarity(semantic: Sequence[object] | None, index: int) -> float:
    """`semantic?.[index] ?? 0`."""
    if semantic is None or index >= len(semantic):
        return 0.0
    value = semantic[index]
    return 0.0 if value is None or value is UNDEFINED else js_to_number(value)


def _score_order(left: tuple[Prepared, float, float], right: tuple[Prepared, float, float]) -> float:
    return right[2] - left[2]


def retrieve(
    lexical: Sequence[float], candidates: Sequence[Prepared], semantic: Sequence[object] | None = None, limit: float = 3
) -> list[Evidence]:
    ranked: list[tuple[Prepared, float, float]] = []  # candidate, lexicalScore, score
    for index, candidate in enumerate(candidates):
        similarity = _similarity(semantic, index)
        lexical_score = float(lexical[index]) if index < len(lexical) else math.nan
        score = lexical_score + ((2 + similarity * 4) if similarity >= 0.49 else 0)
        if score > 0:
            ranked.append((candidate, lexical_score, score))
    js_sort(ranked, _score_order)
    chosen: dict[str, Evidence] = {}
    semantic_only = 0
    for candidate, lexical_score, _ in ranked:
        if len(chosen) == limit:
            break
        quote = candidate["quote"]
        if quote in chosen:
            continue
        if lexical_score == 0:
            # `semanticOnly++ >= 1`: the count before this one.
            semantic_only += 1
            if semantic_only - 1 >= 1:
                continue
        chosen[quote] = _evidence(candidate)
    return list(chosen.values())


def follow_up_evidence(
    lexical: Sequence[float],
    candidates: Sequence[Prepared],
    semantic: Sequence[object] | None,
    tried: Sequence[Evidence],
    wanted: Container[str],
    limit: float = 3,
) -> list[Evidence]:
    """A second look for a question the first evidence did not answer: the passages beside the two best hits, then the
    next-ranked passages, leaving out everything already tried."""
    seen = {hit["quote"] for hit in tried}
    at = {f"{candidate['id']}#{js_number(candidate['passage'])}": candidate for candidate in candidates}
    found: list[Evidence] = []

    def add(candidate: Evidence | Prepared | None) -> None:
        if candidate is None or len(found) >= limit or candidate["quote"] in seen:
            return
        seen.add(candidate["quote"])
        found.append(_evidence(candidate))

    def related(candidate: Prepared | None) -> Prepared | None:
        return candidate if candidate is not None and any(token in wanted for token in candidate["tokens"]) else None

    for hit in tried[:2]:
        add(related(at.get(f"{hit['id']}#{js_number(hit['passage'] - 1)}")))
        following = at.get(f"{hit['id']}#{js_number(hit['passage'] + 1)}")
        add(related(following) if _ENDS_SENTENCE.search(hit["quote"]) else following)
    for following in retrieve(lexical, candidates, semantic, len(tried) + limit):
        add(following)
    return found


def _truthy_number(value: float) -> bool:
    return value != 0 and not math.isnan(value)


class _Entry:
    __slots__ = ("index", "score", "turn")

    def __init__(self, score: float, index: int) -> None:
        self.score = score
        self.index = index
        self.turn = 0


def _by_score(left: _Entry, right: _Entry) -> float:
    """`right.score - left.score || left.index - right.index`."""
    difference = right.score - left.score
    return difference if _truthy_number(difference) else left.index - right.index


def _by_score_turn(left: _Entry, right: _Entry) -> float:
    """`right.score - left.score || left.turn - right.turn || left.index - right.index`."""
    difference = right.score - left.score
    if _truthy_number(difference):
        return difference
    turns = left.turn - right.turn
    return turns if turns else left.index - right.index


def _ascending(left: int, right: int) -> float:
    return left - right


def ranking_pool(
    scores: Sequence[Sequence[float]], candidates: Sequence[Prepared], cached: Sequence[object] | None = None
) -> list[int]:
    """The passages a question is ranked by meaning against: all of a small library; in a larger one the best lexical
    candidates spread across files, plus every passage that already has a vector."""
    total = len(scores[0]) if scores else 0
    if total <= RANKED_PASSAGE_MAX:
        return list(range(total))
    pool: dict[int, None] = {}
    ordered: list[list[_Entry]] = []
    for row in scores:
        per_document: dict[str, int] = {}
        entries = [_Entry(score, index) for index, score in enumerate(row) if score > 0]
        js_sort(entries, _by_score)
        for entry in entries:
            if entry.index >= len(candidates):  # a row longer than the passages
                raise JsTypeError("Cannot destructure property 'id' of 'candidates[entry.index]' as it is undefined.")
            document_id = candidates[entry.index]["id"]
            entry.turn = per_document.get(document_id, 0)
            per_document[document_id] = entry.turn + 1
        ordered.append(js_sort(entries, _by_score_turn))
    depth = 0
    while len(pool) < RANKED_PASSAGE_MAX and any(depth < len(row) for row in ordered):
        for row in ordered:
            if depth < len(row) and len(pool) < RANKED_PASSAGE_MAX:
                pool[row[depth].index] = None
        depth += 1
    if cached is not None:
        for index, ready in enumerate(cached):
            if js_truthy(ready):
                pool[index] = None
    return js_sort(list(pool), _ascending)


def strongest(first: Sequence[object] | None, second: Sequence[object] | None) -> list[float] | Sequence[object] | None:
    """The closer of two meanings for each passage: `Math.max(score, second[index] ?? 0)`."""
    if first is None or second is None:
        return first
    out: list[float] = []
    for index, score in enumerate(first):
        other = second[index] if index < len(second) else None
        out.append(js_math_max(score, 0 if other is None or other is UNDEFINED else other))
    return out


def data_room_search(query: str, documents: Sequence[Document], hosted: bool, limit: float | None) -> list[Evidence]:
    """sync.ts `search`: the Data Room's passages ranked by the query's words alone. `limit` None is the call without
    one (retrieve's default, 3). Each hit maps to the Data Room file of its document id, which always exists."""
    masking = masking_for(hosted)
    candidates = searchable_passages(documents, masking)
    return retrieve(lexical_scores(query, candidates, masking), candidates, None, 3 if limit is None else limit)
