"""Words a question and a bot's documents share, for routing: a port of be/ai/server/chief-router/tokens.ts.

Lower-casing is JavaScript's, from Node's own tables (core/jscase.py). Normalization is Unicode's NFD then NFC on
Python's Unicode tables (15.1), where Node 24 has 18, so a character that decomposes only since may tokenize
differently.
"""

from __future__ import annotations

import unicodedata
from collections.abc import Sequence
from dataclasses import dataclass
from typing import Final

from ..core.cjk import cjk_token_parts
from ..core.jscompat import js_len, js_lower, js_slice, js_trim
from ..core.jsregex import js_regex
from ..knowledgebase.privacy import knowledge_model_text, searchable_text

STOP: Final = frozenset(
    "a an the of at on or and in is are be do does can could may must will would should was were to for from with by who what when where why how which it my me please el la los las de del en y o un una es son que cual quien cuando como por para con \u0641\u064a \u0645\u0646 \u0645\u0627 \u0647\u0644 \u0643\u064a\u0641 \u0645\u062a\u0649 \u0643\u0645 \u0623\u064a\u0646 \u0639\u0644\u0649 \u0639\u0646 \u0625\u0644\u0649".split(  # noqa: SIM905, E501
        " "
    )
)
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


def terms(text: str) -> list[str]:
    normalized = _FOLD_CHARS.sub(lambda match: ARABIC_FOLD[match[0]], js_lower(text))
    normalized = unicodedata.normalize("NFC", _MARKS.sub("", unicodedata.normalize("NFD", normalized)))
    out: list[str] = []
    for word in _WORDS.findall(normalized):
        other, bigrams = cjk_token_parts(word)
        out.extend(token for token in [*other, *bigrams] if token not in STOP)
    return out


IRREGULAR_PLURALS: Final = {
    "children": "child", "women": "woman", "men": "man", "teeth": "tooth", "feet": "foot", "mice": "mouse",
    "people": "person", "criteria": "criterion", "meses": "mes",
}  # fmt: skip
NOT_PLURAL: Final = frozenset({"news", "means", "lens"})
ARABIC_WORD: Final = js_regex(r"^\p{Script=Arabic}+$", "u")
ARABIC_ARTICLE: Final = js_regex(
    "^(?:[\u0648\u0628\u0641\u0643]?\u0627\u0644|\u0644\u0644)(?=\\p{Script=Arabic}{3})", "u"
)
ARABIC_FEMININE_ENDING: Final = js_regex("(?<=\\p{Script=Arabic}{3})(?:\u0627\u062a|\u0629)$", "u")
_SOFT_ENDING: Final = js_regex(r"(?:ss|us|is)$", "u")
_SILENT_E_AFTER: Final = js_regex(r"(?:x|z|ch|sh|ss)e$", "u")
_LATIN: Final = js_regex(r"^[a-z]+$", "u")


def latin_singular(term: str) -> str:
    if term.endswith("ies") and js_len(term) >= 5:
        return f"{js_slice(term, 0, -3)}y"
    if term.endswith("ie"):
        return f"{js_slice(term, 0, -2)}y"
    singular = js_slice(term, 0, -1) if term.endswith("s") and not _SOFT_ENDING.search(term) else term
    silent_e = singular.endswith("e") and (js_len(singular) >= 5 or _SILENT_E_AFTER.search(singular) is not None)
    return js_slice(singular, 0, -1) if silent_e else singular


def search_key(term: str) -> str:
    irregular = IRREGULAR_PLURALS.get(term)
    if irregular:
        return irregular
    if ARABIC_WORD.search(term):
        return ARABIC_FEMININE_ENDING.sub("", ARABIC_ARTICLE.sub("", term, count=1), count=1)
    if js_len(term) >= 4 and _LATIN.search(term) and term not in NOT_PLURAL:
        return latin_singular(term)
    return term


def search_terms(text: str) -> list[str]:
    return [search_key(term) for term in terms(text)]


FUNCTION_WORDS: Final = frozenset(
    "their them they these those your yours our ours his her hers its after before about into over under than then there here also only just very some any each every other such".split(  # noqa: SIM905, E501
        " "
    )
)
_ARTICLE: Final = js_regex(r"^\u0627\u0644(?=\p{L}{3})", "u")
_ENDING: Final = js_regex(r"(?:ing|ed|s)$", "u")


def stem(term: str) -> str:
    """The router's own stem: the Arabic article and the commonest English endings off a word of five letters or
    more."""
    if js_len(term) <= 4:
        return term
    return _ENDING.sub("", _ARTICLE.sub("", term, count=1), count=1)


def subject_terms(text: str) -> list[str]:
    return [term for term in terms(text) if term not in FUNCTION_WORDS]


def stems(text: str) -> set[str]:
    return {stem(term) for term in subject_terms(text)}


def routing_terms(question: str) -> list[str]:
    """The subject stems of a person's line, at most 40, as the router scores them. Words shorter than three are left
    out before stemming, as Node does, so "doing" is kept as "do"."""
    found = subject_terms(knowledge_model_text(normalize_routing_question(question)))
    return list(dict.fromkeys(stem(term) for term in found if js_len(term) >= 3))[:40]


_BOOKED: Final = js_regex(r"\bbooked appts?\b", "giu")
_PERCENT: Final = js_regex(r"\bthe % of\b", "giu")


def normalize_routing_question(question: str) -> str:
    return _PERCENT.sub("the percentage of", _BOOKED.sub("booked appointments", question))


@dataclass
class _Indexed:
    name: str
    size: int
    title_tokens: set[str]
    passages: list[set[str]]


INDEX_MAX: Final = 512


class DocumentIndex:
    """tokens.ts's index of documents' tokens, kept per document id while its name and passage count stay the same,
    one per process as Node's is."""

    def __init__(self) -> None:
        self._entries: dict[str, _Indexed] = {}

    def of(self, document: dict[str, object]) -> _Indexed:
        document_id, name = str(document["id"]), str(document["name"])
        passages = [str(text) for text in document["passages"]]  # type: ignore[union-attr]
        known = self._entries.get(document_id)
        if known is not None and known.name == name and known.size == len(passages):
            return known
        entry = _Indexed(
            name,
            len(passages),
            set(search_terms(name)),
            [set(search_terms(searchable_text(text))) for text in passages],
        )
        if len(self._entries) >= INDEX_MAX:
            del self._entries[next(iter(self._entries))]
        self._entries[document_id] = entry  # a refreshed id keeps its place, as Map.set keeps it
        return entry


def source_routing_score(question: str, documents: Sequence[dict[str, object]], index: DocumentIndex) -> int:
    """How clearly a bot's own documents answer the question: 0 unless a passage shares four subject words with it, or
    two with the document's title and two more in the text."""
    wanted = [
        term
        for term in dict.fromkeys(search_terms(knowledge_model_text(normalize_routing_question(question))))
        if js_len(term) >= 3
    ][:40]
    best = 0
    for document in documents:
        entry = index.of(document)
        title_matches = sum(1 for term in wanted if term in entry.title_tokens)
        for counts in entry.passages:
            if not counts:
                continue
            passage_matches = sum(1 for term in wanted if term in counts)
            if passage_matches >= 4 or (title_matches >= 2 and passage_matches >= 2):
                best = max(best, passage_matches + title_matches * 2)
    return best


QUESTION_START: Final = js_regex(
    "^(?:and\\s+|y\\s+|\u0648\\s+)?(?:(?:for|in|at|under|regarding|para|en|seg\u00fan)\\s+[^,?]{1,60},\\s*)?(?:what|which|who|when|where|how|why|is|are|does|do|can|may|must|will|would|could|qu\u00e9|cu\u00e1l|qui\u00e9n|cu\u00e1ndo|d\u00f3nde|c\u00f3mo|por qu\u00e9|\u0647\u0644|\u0645\u0646|\u0645\u062a\u0649|\u0643\u0645|\u0643\u064a\u0641|\u0645\u0627\u0630\u0627|\u0645\u0627|\u0623\u064a\u0646)\\s",  # noqa: E501
    "u",
)
_PART_BREAK: Final = js_regex("(?<=[?\u061f])\\s+|\\s+(?=(?:and|y|\u0648)\\s+)", "iu")


def question_parts(question: str) -> list[str]:
    """The parts of a compound question, each starting with a question word (V1's splitter)."""
    parts: list[str] = []
    current = ""
    for piece in _PART_BREAK.split(js_trim(question)):
        if not current or QUESTION_START.search(js_lower(piece)):
            if current:
                parts.append(current)
            current = piece
        else:
            current += f" {piece}"
    if current:
        parts.append(current)
    return parts if len(parts) <= 8 else [js_trim(question)]
