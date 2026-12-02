"""The synthetic, seeded cases the Knowledge Base answer trace parity test (test_kb_answer_parity.py) runs through Node's
own answerFromKnowledge (kb_answer_driver.ts). No real data.

- Libraries: Slice 3c-2a's (kb_rank_corpus.py: Node's tests' documents, small seeded ones in five scripts, editions,
  four of more than 96 passages a file, one of more than 3,000), then no documents at all, one of nothing searchable
  (instructions and blanks), one of headings and lead-ins before the sentences they head (follow-ups take the next
  passage), and two of English sentences, one passage each, for questions in other scripts (translations, and
  follow-ups that find a hit's neighbour by the translation's words).
- Questions: Node's tests' own; 3c-2a's seeded ones; single-part compound ones the scripted plan splits ("and", "or",
  ";", "y", "o", Arabic "and"), whose later spans refer back ("is it the same for ...") or are elliptical ("and expense
  claims?", two terms or three); several-part ones questionParts splits; questions in another script than the library;
  refer-back words glued to letters outside ASCII (JS's \\b is ASCII), "itS" with U+017F and capital dotted I; empty
  and blank questions, stop words only, and more than eight parts.
- Model (per case, by schedule): the plan split at the first or every coordination, with or without the joining word,
  or refused (one span, the whole question, reworded, a term dropped, a duplicate, upper-cased, unreadable), a verdict
  that accepts or not, a plan reply that throws (nothing shown); translations into the library's words, unreadable,
  the wrong count, still in the question's script, half of them; answers and verifications valid, null, wrong, the
  wrong count, unreadable once (retried) or twice (InvalidKnowledgeReply after retrieval), so parts go unanswered and
  follow-ups run; the individual path for a third.
- Ranking: none; without `cached`; `cached` flags (some, none, all, short, truthy non-booleans, undefined, async, two
  too many); rows full, ragged, short before a full last one, fewer or more than the queries, null, empty, holding a
  value JSON cannot carry (null, NaN, an infinity, a hole: answer.ts shows no trace), or a ranking that throws (nothing
  shown); values at exactly 0.49 and the double just under it.
"""

from __future__ import annotations

import random
from collections.abc import Sequence
from typing import Any, Final

from .kb_rank_corpus import (
    INSTRUCTIONS,
    PHI,
    STOP_WORDS_TS,
    TOPICS,
    _question,  # pyright: ignore[reportPrivateUsage]
    _vocabulary,  # pyright: ignore[reportPrivateUsage]
)
from .kb_rank_corpus import libraries as rank_libraries

Row = dict[str, Any]

SEED: Final = 3_2026_11_27
CASES: Final = 6_400
HUGE_CASES: Final = 24
WIDE_CASES: Final = 110  # per library of more than 96 passages a file
NODE_REPEATS: Final = 3  # each of Node's tests' questions, with as many policies

ARABIC: Final = ("\u0600", "\u06ff")
LATIN_EXTRA: Final = ("\u00c0", "\u024f")

PLAN_STARTS: Final = {
    "en": ["What is", "Who handles", "How many", "When are", "Which", "Is", "Can", "How long must", "Where do", "Does"],
    "es": ["\u00bfQu\u00e9 es", "\u00bfCu\u00e1ndo", "\u00bfD\u00f3nde", "\u00bfQui\u00e9n"],
    "ar": ["\u0645\u0627", "\u0645\u062a\u0649", "\u0643\u0645", "\u0647\u0644"],
    "cjk": ["", "\u4f55"],
}
JOINS: Final = [" and ", " and ", " or ", " and also ", "; ", " y ", " o ", " \u0648", " and/or ", " AND ", " or, "]
# A later span or part: elliptical (one or two terms), three terms, or referring back.
TAILS: Final = [
    "{p1}",
    "{p1}",
    "{p2}",
    "{p2}",
    "{p3}",
    "for {p1}",
    "for {p2}",
    "is it {p2}",
    "the same for {p1}",
    "their {p1}",
    "what about {p1}",
    "those {p2}",
    "what is {p2}",
    "how long do they {p1}",
    "{p1} too",
    "also {p2}",
    "it\u00e1 {p1}",
    "\u00e9that {p1}",
    "\u017fame {p1}",
    "\u0130t {p2}",
    "tho\u017fe {p1}",
    "THEM {p1}",
    "itself {p1}",
    "\u0648\u0645\u0627 {p1}",
    "y {p1}",
    "o {p2}",
    "also, {p1}",
    "or {p1}",
    "and/or {p1}",
]
LATER: Final = [
    "And for {p1}?",
    "What about {p1}?",
    "Is it {p2}?",
    "{p1}?",
    "{p2}?",
    "{p3}?",
    "Or only {p1}?",
    "Also, {p1}?",
    "And {p2}?",
    "How long do they {p1}?",
    "y {p1}?",
    "\u0648\u0645\u0627 {p1}\u061f",
    "Does that apply to {p1}?",
    "Which of those {p2}?",
    "and what is {p2}?",
    "For {p1}?",
    "When is it due?",
    "\u00bfY {p1}?",
    "Same for {p1}?",
    "{p1} \u017fame?",
    "It\u00e1 {p1}?",
    "{p1}\u061f",
    "Where do they go and when are they due?",
]
FOREIGN_STARTS: Final = {
    "en": ["What is", "How many", "When do", "Who", "Is"],
    "ar": [
        "\u0647\u0644",
        "\u0645\u0627",
        "\u0645\u062a\u0649",
        "\u0643\u0645",
        "\u0643\u064a\u0641",
        "\u0645\u0627 \u0647\u064a",
    ],
    "es": ["\u00bfQu\u00e9", "\u00bfCu\u00e1l es", "\u00bfCu\u00e1ndo", "\u00bfD\u00f3nde"],
    "cjk": ["", "\u4f55", "\u3069\u306e"],
}
FOREIGN_ENDS: Final = {"en": ["?", ""], "ar": ["\u061f", "?", ""], "es": ["?", ""], "cjk": ["\uff1f", "\u304b", ""]}

PLAN_MODES: Final = (
    ["split", "bare", "recase", "whole", "reword", "drop", "dupe", "one", "invalid", "fence", "throw", "throw-invalid"],
    [45, 15, 4, 4, 4, 4, 3, 5, 5, 4, 1.2, 1.2],
)
VERDICTS: Final = (["yes", "no", "half", "invalid"], [76, 9, 8, 7])
TRANSLATIONS: Final = (["ok", "retry", "partial", "same", "count", "invalid", "throw"], [52, 11, 10, 8, 8, 7, 0.6])
ANSWERS: Final = (
    [["valid"], ["null"], ["partial"], ["wrong"], ["last"], ["fence"], ["invalid", "valid"], ["count", "valid"],
     ["invalid"], ["count"], ["throw"]],
    [26, 16, 11, 9, 7, 5, 7, 3, 7, 3, 0.6],
)  # fmt: skip
VERIFIES: Final = (
    [["true"], ["false"], ["mixed"], ["conflict"], ["invalid", "true"], ["invalid"]],
    [40, 22, 15, 8, 6, 7],
)
SINGLES: Final = (
    [
        ["valid"],
        ["zero"],
        ["wrong"],
        ["last"],
        ["zero", "valid"],
        ["invalid", "valid"],
        ["invalid"],
        ["valid", "invalid"],
    ],
    [30, 18, 14, 8, 8, 6, 7, 5],
)
CHECKS: Final = ([["true"], ["false"], ["conflict"], ["invalid"], ["false", "true"]], [38, 32, 12, 7, 11])
ALONE: Final = ([["true"], ["false"], ["invalid"]], [50, 40, 10])
PAIRS: Final = ([["yes"], ["no"], ["invalid"]], [40, 50, 10])
RANKED: Final = (
    ["full", "ragged", "tail", "fewer", "more", "unsafe", "null", "empty", "throw"],
    [30, 22, 16, 6, 6, 9, 4, 3, 0.8],
)
CACHED: Final = (
    [None, "bools", "none", "all", "short", "truthy", "undefined", "async", "long"],
    [28, 32, 6, 4, 8, 6, 6, 8, 2],
)


def _pick(rng: random.Random, table: tuple[Sequence[Any], Sequence[float]]) -> Any:
    return rng.choices(table[0], table[1])[0]


def _script(word: str) -> str:
    for char in word:
        if ARABIC[0] <= char <= ARABIC[1]:
            return "ar"
        if "\u3040" <= char <= "\u9fff" or "\uac00" <= char <= "\ud7af" or "\uff00" <= char <= "\uffef":
            return "cjk"
        if (char.isascii() and char.isalpha()) or LATIN_EXTRA[0] <= char <= LATIN_EXTRA[1]:
            return "latin"
    return ""


def _doc(id_: str, name: str, passages: list[str]) -> Row:
    return {"id": id_, "name": name, "passages": passages}


def _extra_libraries(rng: random.Random) -> list[tuple[str, list[Row]]]:
    blank = [_doc("blank-0", "Notes.md", [*INSTRUCTIONS[:4], "", "   "]), _doc("blank-1", "Empty.md", [])]
    headed: list[Row] = []
    for index, topic in enumerate(TOPICS["en"]):
        texts: list[str] = []
        for _ in range(rng.randint(3, 7)):
            head = rng.choice([f"{topic[0].capitalize()} {rng.choice(topic)}:", f"{rng.choice(topic).capitalize()}",
                               f"The following apply to {rng.choice(topic)}:", f"# {rng.choice(topic)}"])  # fmt: skip
            words = " ".join(rng.choice(topic) for _ in range(rng.randint(3, 7)))
            texts += [head, f"They must {words} {rng.choice(['within 5 days', 'at least 10 days', 'by Friday'])}."]
        headed.append(_doc(f"headed-{index}", f"{topic[0].capitalize()} guide.md", texts))
    sentences: list[list[Row]] = []
    for key in ("a", "b"):
        documents: list[Row] = []
        for index, topic in enumerate(rng.sample(TOPICS["en"], 4)):
            texts = []
            for _ in range(rng.randint(4, 9)):
                words = [rng.choice(topic) for _ in range(rng.randint(3, 8))]
                filler = rng.choice(["is", "are", "for the", "with", "at least", "to the"])
                texts.append(f"The {words[0]} {filler} {' '.join(words[1:])} {rng.choice(['5', '10', '30'])} days.")
            documents.append(_doc(f"en-{key}-{index}", f"{topic[0].capitalize()} policy.md", texts))
        sentences.append(documents)
    return [
        ("none", []),
        ("blank", blank),
        ("headed", headed),
        ("sentences", sentences[0]),
        ("sentences", sentences[1]),
    ]


def libraries() -> tuple[list[list[Row]], list[str], list[list[str]]]:
    """Slice 3c-2a's libraries and this slice's, their kinds, and Node's tests' questions of each."""
    found, kinds, asked = rank_libraries()
    for kind, documents in _extra_libraries(random.Random(SEED)):
        found.append(documents)
        kinds.append(f"extra:{kind}")
        asked.append([])
    return found, kinds, asked


def _main_script(words: list[str]) -> str:
    counts: dict[str, int] = {}
    for word in words:
        script = _script(word)
        if script:
            counts[script] = counts.get(script, 0) + 1
    return max(counts, key=lambda script: counts[script]) if counts else "latin"


def _phrase(rng: random.Random, words: list[str], count: int) -> str:
    return " ".join(rng.choice(words) for _ in range(count))


def _fill(rng: random.Random, template: str, words: list[str]) -> str:
    return template.format(p1=_phrase(rng, words, 1), p2=_phrase(rng, words, 2), p3=_phrase(rng, words, 3))


def _language(script: str, rng: random.Random) -> str:
    return {"ar": "ar", "cjk": "cjk"}.get(script, rng.choice(["en", "en", "es"]))


def _compound(rng: random.Random, words: list[str], script: str) -> str:
    """One part to questionParts, with a coordination for the plan to split at."""
    language = _language(script, rng)
    start = rng.choice(PLAN_STARTS[language])
    first = _phrase(rng, words, rng.randint(1, 4))
    tail = _fill(rng, rng.choice(TAILS), words)
    joins = rng.randint(1, 3) if rng.random() < 0.25 else 1
    body = first
    for _ in range(joins):
        body += rng.choice(JOINS) + tail
        tail = _fill(rng, rng.choice(TAILS), words)
    end = rng.choice(["?", "?", "", "\u061f" if language == "ar" else "."])
    return f"{start} {body}{end}".strip()


def _several(rng: random.Random, words: list[str], script: str) -> str:
    """Several parts to questionParts: a first question, then later ones that refer back or are elliptical."""
    language = _language(script, rng)
    start = rng.choice(PLAN_STARTS[language])
    named = f" {rng.choice(PHI)}" if rng.random() < 0.12 else ""  # masked in the context a later part is given
    first = f"{start} {_phrase(rng, words, rng.randint(1, 4))}{named}".strip() + rng.choice(["?", "?", "\u061f"])
    count = rng.choice([1, 1, 1, 2, 2, 3]) if rng.random() > 0.03 else rng.randint(8, 10)
    later = [_fill(rng, rng.choice(LATER), words) for _ in range(count)]
    if rng.random() < 0.15:  # "and what ...", no question mark between
        return f"{first[:-1]} and what is {_phrase(rng, words, rng.randint(1, 3))}?"
    return " ".join([first, *later])


def _foreign(rng: random.Random, script: str) -> str:
    """A question in another script than the library's, so it is translated."""
    others = [language for language in ("en", "ar", "es", "cjk") if _language_script(language) != script]
    language = rng.choice(others)
    topic = rng.choice(TOPICS[language])
    joiner = "" if language == "cjk" and rng.random() < 0.5 else " "

    def part() -> str:
        return (
            rng.choice(FOREIGN_STARTS[language])
            + " "
            + joiner.join(rng.choice(topic) for _ in range(rng.randint(1, 4)))
        ).strip()

    first = part() + rng.choice(FOREIGN_ENDS[language])
    if rng.random() < 0.35:
        return f"{part()}{rng.choice(['?', chr(0x61F)])} {part()}{rng.choice(FOREIGN_ENDS[language])}"
    if rng.random() < 0.15:
        return f"{first} {rng.choice(['Is it', 'And for', 'What about'])} {rng.choice(topic)}?"
    return first


def _language_script(language: str) -> str:
    return {"en": "latin", "es": "latin", "ar": "ar", "cjk": "cjk"}[language]


def _odd(rng: random.Random, words: list[str]) -> str:
    return rng.choice([
        "", "   ", "?", " ".join(rng.choice(STOP_WORDS_TS) for _ in range(rng.randint(1, 5))) + "?",
        f"{_phrase(rng, words, 2)} {rng.choice(PHI)}?", f"Is it {_phrase(rng, words, 2)}? And {rng.choice(PHI)}?",
        " ".join(f"{_phrase(rng, words, 1)}?" for _ in range(rng.randint(9, 12))),
    ])  # fmt: skip


def _translations(rng: random.Random, words: list[str], script: str) -> list[str]:
    """What the scripted model says each foreign query means: words of the library, in its script."""
    own = [word for word in words if _script(word) == script] or words
    return [_phrase(rng, own, rng.randint(1, 5)) for _ in range(rng.randint(1, 4))]


def _model(rng: random.Random, words: list[str], script: str, foreign: bool) -> Row:
    answers = _pick(rng, ANSWERS)
    if foreign and rng.random() < 0.5:  # unanswered, so a translated part gets a follow-up
        answers = rng.choice([["null"], ["wrong"], ["partial"]])
    return {
        "plan": {"mode": _pick(rng, PLAN_MODES), "at": "all" if rng.random() < 0.3 else "first"},
        "verdict": _pick(rng, VERDICTS),
        "translate": {"mode": _pick(rng, TRANSLATIONS), "words": _translations(rng, words, script)},
        "answer": answers,
        "verify": _pick(rng, VERIFIES),
        "single": _pick(rng, SINGLES),
        "check": _pick(rng, CHECKS),
        "alone": _pick(rng, ALONE),
        "pair": _pick(rng, PAIRS),
    }


def _rank(rng: random.Random, foreign: bool) -> Row | None:
    if rng.random() < 0.28:
        return None
    ranked = _pick(rng, RANKED)
    if foreign and rng.random() < 0.4:
        ranked = rng.choice(["tail", "ragged"])
    return {
        "seed": rng.randrange(2**32),
        "ranked": ranked,
        "cached": _pick(rng, CACHED),
        "rate": rng.choice([0.02, 0.06, 0.2, 0.5]),
    }


def _case(
    rng: random.Random, library: int, question: str, hosted: bool, words: list[str], script: str, foreign: bool
) -> Row:
    return {
        "library": library,
        "question": question,
        "hosted": hosted,
        "individual": rng.random() < 0.3,
        "model": _model(rng, words, script, foreign),
        "rank": _rank(rng, foreign),
    }


QUESTION_KINDS: Final = (["seeded", "compound", "several", "foreign", "odd"], [30, 26, 22, 18, 4])


def request() -> tuple[Row, list[str], list[str]]:
    """What the driver reads, the kind of each library, and the kind of each case's question."""
    found, kinds, asked = libraries()
    rng = random.Random(SEED + 1)
    vocabularies = [_vocabulary(documents) for documents in found]
    cases: list[Row] = []
    question_kinds: list[str] = []

    def add(library: int, question: str, kind: str) -> None:
        words, _ = vocabularies[library]
        script = _main_script(words)
        hosted = len(cases) % 2 == 0
        cases.append(_case(rng, library, question, hosted, words, script, kind == "foreign"))
        question_kinds.append(kind)

    for library, questions in enumerate(asked):
        for question in questions:
            for _ in range(NODE_REPEATS):
                add(library, question, "node")
    wide = [index for index, kind in enumerate(kinds) if kind.startswith("wide")]
    huge = [index for index, kind in enumerate(kinds) if kind == "huge"]
    plan = [(library, WIDE_CASES) for library in wide] + [(library, HUGE_CASES) for library in huge]
    weights = {"extra:none": 0.3, "extra:blank": 0.4, "extra:headed": 3, "extra:sentences": 4, "editions": 3}
    rest = [index for index in range(len(found)) if index not in wide + huge]
    shares = [weights.get(kinds[index], 1.0) for index in rest]
    left = CASES - len(cases) - sum(count for _, count in plan)
    picks = rng.choices(rest, shares, k=left)
    for library, count in plan:
        picks += [library] * count
    for library in picks:
        words, languages = vocabularies[library]
        script = _main_script(words)
        kind = _pick(rng, QUESTION_KINDS)
        if kind == "seeded" and found[library]:
            question = _question(rng, found[library], words, languages)
        elif kind == "compound":
            question = _compound(rng, words, script)
        elif kind == "several":
            question = _several(rng, words, script)
        elif kind == "foreign":
            question = _foreign(rng, script)
        else:
            question = _odd(rng, words)
        add(library, question, kind)
    return {"libraries": found, "cases": cases}, kinds, question_kinds
