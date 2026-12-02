"""The synthetic, seeded cases of the whole-answer parity test (test_kb_ask_parity.py, Slice 4 step b1): Node's own
answerFromKnowledge (kb_answer_driver.ts, with the `answer` and `rank` shadows both on) against the Python port
(knowledgebase/answer.py) replaying what Node's model, cached and rank calls returned. No real data.

- Slice 3c-2b's cases (kb_answer_corpus.py: its libraries, questions, plans, translations, rankings and replies), each
  given, for about half of them, quotes written in another shape and replies in another form (kb_answer_driver.ts
  `shaped` and `written`), and verifications that report conflicts which resolve.
- This slice's libraries, each with questions written for it:
  - conflicts: one rule in several files, with other numbers (the same words: a disagreement without a model call),
    other numbers and a word or more changed (most of the words: the pair check), a year among the numbers, the same
    numbers, and numbers the question names;
  - months: monthly reports in English, Spanish and Arabic, "may" as a verb and as a month, years after a month or a
    preposition, files named for their month, questions naming one month, two, a year, or none;
  - punctuation: every character answer.ts reads as another (SAME_PUNCTUATION), for quotes written with the plain one;
  - artifacts: soft hyphens, zero-width characters, a byte order mark, stray glyphs, private-use characters in and
    outside the BMP, astral letters, NEL and the information separators (whitespace to Python, not to JavaScript),
    commas before a space and inside numbers, lone surrogates;
  - languages: libraries whose stop words tie, or lead by exactly half again (textLanguage's 1.5), asked in another
    script so translatedQueries runs;
  - samples: libraries of more than 40 passages whose sample, taken with the float step, reads as another script than
    the first 40 passages do;
  - translations into a long astral string (zod counts code points).
"""

from __future__ import annotations

import random
from collections.abc import Sequence
from typing import Any, Final

from . import kb_answer_corpus as base
from .kb_rank_corpus import EMOJI, HIGH, LOW

Row = dict[str, Any]

SEED: Final = 4_2026_11_25
SPECIAL_CASES: Final = 3_000
SHADOWS: Final = ["rank", "answer"]

QUOTES: Final = (
    ["same", "spaced", "lines", "joined", "ascii", "ascii-joined", "clean", "spaces", "nocomma", "loose8", "loose7",
     "loose-astral", "upper", "tail", "astral-long", "long", "lone", "padded", "invisible"],
    [30, 6, 3, 6, 8, 6, 8, 6, 4, 5, 4, 2, 2, 4, 2, 1, 1, 2, 1],
)  # fmt: skip
REPLIES: Final = (
    ["plain", "fence", "fence-upper", "padded", "prose", "float", "exponent", "string", "negative", "big", "extra",
     "proto", "duplicate", "escaped", "deep"],
    [55, 4, 3, 4, 2, 5, 2, 2, 4, 1, 2, 1, 2, 3, 2],
)  # fmt: skip
VERIFIES: Final = (
    [["true"], ["true-conflict"], ["far-conflict"], ["conflict"], ["mixed"], ["false"], ["invalid", "true"]],
    [36, 18, 4, 10, 10, 12, 4],
)
CHECKS: Final = (
    [["true"], ["real-conflict"], ["true-conflict"], ["false"], ["conflict"], ["invalid", "true"]],
    [36, 18, 14, 14, 8, 4],
)
PAIRS: Final = ([["yes"], ["no"], ["invalid", "yes"]], [55, 35, 10])
SINGLES: Final = (
    [["valid"], ["zero", "valid"], ["zero"], ["last"], ["invalid", "valid"], ["valid", "invalid"]],
    [44, 14, 10, 14, 10, 8],
)
ANSWERS: Final = ([["valid"], ["last"], ["partial"], ["null"], ["invalid", "valid"], ["count"]], [52, 14, 10, 12, 7, 5])


def _pick(rng: random.Random, table: tuple[Sequence[Any], Sequence[float]]) -> Any:
    return rng.choices(table[0], table[1])[0]


def _schedule(rng: random.Random, table: tuple[Sequence[Any], Sequence[float]]) -> list[str]:
    return [_pick(rng, table) for _ in range(rng.choice([1, 1, 2, 3]))]


def _reshape(rng: random.Random, model: Row) -> None:
    """A 3c-2b case's model, given other shapes of quotes and replies and resolving conflicts, about half the time."""
    if rng.random() < 0.45:
        model["quote"] = _schedule(rng, QUOTES)
    if rng.random() < 0.35:
        model["reply"] = _schedule(rng, REPLIES)
    if rng.random() < 0.3:
        model["verify"] = _pick(rng, VERIFIES)
        model["check"] = _pick(rng, CHECKS)


def _doc(id_: str, name: str, passages: list[str]) -> Row:
    return {"id": id_, "name": name, "passages": passages}


# -- conflicts ------------------------------------------------------------------------------------------------------

CONTENT: Final = [
    "lumbar", "cortex", "fibula", "tibia", "sternum", "patella", "radius", "humerus", "cranium", "ulnar", "cardio",
    "renal", "hepatic", "gastric", "dermal", "ocular", "neural", "spinal", "thorax", "pelvic", "biopsy", "suture",
    "splint", "plaster", "catheter", "drip", "monitor", "ward", "clinic", "theatre", "pharmacy", "triage",
]  # fmt: skip
UNITS: Final = ["days", "hours", "minutes", "weeks", "doses", "beds"]


def _rule(rng: random.Random, words: list[str], number: str, unit: str) -> str:
    cut = rng.randint(1, max(1, len(words) - 1))
    return f"The {' '.join(words[:cut])} needs at least {number} {unit} for {' '.join(words[cut:])}."


def _conflict_library(rng: random.Random, key: int) -> tuple[list[Row], list[str]]:
    documents: list[Row] = []
    questions: list[str] = []
    for topic in range(rng.randint(2, 4)):
        words = rng.sample(CONTENT, rng.randint(5, 12))
        unit = rng.choice(UNITS)
        number = str(rng.choice([3, 5, 7, 10, 14, 30, 48]))
        files = []
        for variant in range(rng.randint(2, 4)):
            kind = rng.choice(["exact", "exact", "near", "near", "far", "year", "same", "decimal"])
            other = str(int(number) + rng.choice([1, 2, 4, 7]))
            changed = list(words)
            if kind in ("near", "far"):
                for _ in range(rng.randint(1, 2) if kind == "near" else rng.randint(3, 5)):
                    changed[rng.randrange(len(changed))] = rng.choice(CONTENT)
                if rng.random() < 0.5:
                    changed.append(rng.choice(CONTENT))
            if kind == "year":
                other = rng.choice(["2024", "2025", "1999"])
            if kind == "same":
                other = number
            if kind == "decimal":
                other = f"{number}.5" if rng.random() < 0.5 else f"{number},500"
            sentence = _rule(rng, changed, other if variant else number, unit)
            lead = rng.choice(["", "Ward rules. ", "Policy update: ", "Since 2020, "])
            filler = f"The {rng.choice(CONTENT)} team meets on Monday."
            passages = [lead + sentence, filler] if rng.random() < 0.7 else [filler, sentence + " " + filler]
            files.append(
                _doc(
                    f"conflict-{key}-{topic}-{variant}",
                    f"{rng.choice(['Ward', 'Clinic', 'Unit'])} {chr(65 + variant)} {words[0]}.md",
                    passages,
                )
            )
        documents += files
        asked = " ".join(rng.sample(words, min(len(words), rng.randint(2, 4))))
        questions += [
            f"How many {unit} does the {asked} need?",
            f"Is it {number} {unit} for the {asked}?",
            f"How many {unit} for {asked} in room {number}?",
            f"What is the minimum for {asked}?",
            f"How many {unit} does the {' '.join(words)} need?",
        ]
    return documents, questions


# -- months ---------------------------------------------------------------------------------------------------------

MONTHS: Final = [
    ("January", "enero", "\u064a\u0646\u0627\u064a\u0631"), ("February", "febrero", "\u0641\u0628\u0631\u0627\u064a\u0631"),
    ("March", "marzo", "\u0622\u0630\u0627\u0631"), ("April", "abril", "\u0623\u0628\u0631\u064a\u0644"),
    ("May", "mayo", "\u0645\u0627\u064a\u0648"), ("June", "junio", "\u064a\u0648\u0646\u064a\u0648"),
    ("July", "julio", "\u062a\u0645\u0648\u0632"), ("August", "agosto", "\u0623\u063a\u0633\u0637\u0633"),
    ("September", "septiembre", "\u0623\u064a\u0644\u0648\u0644"), ("October", "octubre", "\u062a\u0634\u0631\u064a\u0646 \u0627\u0644\u0623\u0648\u0644"),
    ("November", "noviembre", "\u0646\u0648\u0641\u0645\u0628\u0631"), ("December", "diciembre", "\u0643\u0627\u0646\u0648\u0646 \u0627\u0644\u0623\u0648\u0644"),
]  # fmt: skip
MEASURES: Final = ["admissions", "discharges", "falls", "referrals", "infections"]


def _month_sentence(rng: random.Random, month: int, measure: str, value: int, year: str | None) -> str:
    english, spanish, arabic = MONTHS[month]
    dated = f"{english} {year}" if year else english
    return rng.choice([
        f"In {dated}, {measure} were {value}.",
        f"{dated} report: {measure} {value}.",
        f"{measure.capitalize()} for {dated} were {value}.",
        f"During the month of {english} {measure} reached {value}.",
        f"{english}, {value} {measure} were recorded.",
        f"En {spanish} hubo {value} {measure}.",
        f"\u0641\u064a {arabic} \u0643\u0627\u0646 \u0639\u062f\u062f {measure} {value}.",
        f"\u0634\u0647\u0631 {arabic}: {value} {measure}.",
        f"Staff may record {measure} in {english}: {value}.",
        f"In {year or '2025'} {measure} were {value}.",
        f"Fiscal year {year or '2024'} {measure} were {value}.",
    ])  # fmt: skip


def _month_library(rng: random.Random, key: int) -> tuple[list[Row], list[str]]:
    documents: list[Row] = []
    measure = rng.choice(MEASURES)
    months = rng.sample(range(12), rng.randint(2, 5))
    for at, month in enumerate(months):
        year = rng.choice([None, "2024", "2025"])
        named = rng.choice(
            [
                f"{MONTHS[month][0]} report.md",
                f"{measure.capitalize()} {MONTHS[month][0]} {year or 2025}.md",
                "Census.md",
                f"{measure} figures.md",
            ]
        )
        passages = [_month_sentence(rng, month, measure, rng.randint(10, 90), year) for _ in range(rng.randint(1, 3))]
        if rng.random() < 0.3:
            passages.append(
                rng.choice(
                    [
                        f"May I remind staff to log {measure}?",
                        f"Staff may log {measure} at night.",
                        f"Since 2020 {measure} are logged daily.",
                    ]
                )
            )
        documents.append(_doc(f"month-{key}-{at}", named, passages))
    questions: list[str] = []
    for _ in range(6):
        month = rng.choice([*months, rng.randrange(12)])
        english, spanish, arabic = MONTHS[month]
        other = MONTHS[rng.randrange(12)][0]
        year = rng.choice(["2024", "2025", "2023"])
        questions.append(rng.choice([
            f"How many {measure} in {english}?", f"How many {measure} were there in {english} {year}?",
            f"How many {measure} in {year}?", f"{measure} for fiscal year {year}?", f"May staff log {measure} in {english}?",
            f"How many {measure} in May?", f"How many {measure} in {english} and {other}?", f"{english} {measure}?",
            f"\u00bfCu\u00e1ntos {measure} en {spanish}?", f"\u0643\u0645 \u0639\u062f\u062f {measure} \u0641\u064a {arabic}\u061f",
            f"\u0643\u0645 \u0639\u062f\u062f {measure} \u0641\u064a \u0639\u0627\u0645 \u0662\u0660\u0662\u0665\u061f",
            f"How many {measure} since {year}?", f"What were the {measure} figures?", f"How many {measure} in \u017feptember?",
            f"How many {measure} in {english.upper()}?", f"How many {measure} through {english}?",
        ]))  # fmt: skip
    return documents, questions


# -- punctuation and artifacts --------------------------------------------------------------------------------------

PUNCTUATED: Final = [
    "\u064a\u062c\u0628 \u063a\u0633\u0644 \u0627\u0644\u064a\u062f\u064a\u0646\u060c \u062b\u0645 \u0627\u0631\u062a\u062f\u0627\u0621 \u0627\u0644\u0642\u0641\u0627\u0632\u0627\u062a\u061b \u0644\u0645\u062f\u0629 \u0663\u0660 \u062b\u0627\u0646\u064a\u0629.",
    "\u0647\u0644 \u064a\u0644\u0632\u0645 \u0625\u0630\u0646 \u0627\u0644\u0645\u062f\u064a\u0631\u061f \u0646\u0639\u0645\u060c \u062f\u0627\u0626\u0645\u0627\u064b.",
    "\u6d17\u624b\u81f3\u5c11\u4e09\u5341\u79d2\u3002\u62a4\u58eb\u5fc5\u987b\u6234\u624b\u5957\uff0c\u7136\u540e\u767b\u8bb0\u3001\u7b7e\u540d\u3002",
    "\u5e8a\u4f4d\u6570\u91cf\u4e3a\u4e8c\u5341\uff0e\u75c5\u623f\u5f00\u653e\u65f6\u95f4\u4e3a\u4e0a\u5348\u3002",
    "Nurses \u201cmust\u201d wash hands for 30 seconds\u3002",
    "The \u2018quiet hours\u2019 start at ten\uff0e Visitors leave by nine\uff0c always\u3002",
    "Staff \u201cshould\u201d log falls\u060c referrals\u061b and infections\u061f",
    "Handwashing \u2018takes\u2019 at least twenty seconds, every time\u3002",
]
ARTIFACTS: Final = [
    "Hand\u00adwashing takes at least 30 seconds.",
    "\u25a0 Wash hands before every patient contact.",
    "Gloves\u200b are worn for every dressing change.",
    "The ward\u2060 opens at seven in the morning.",
    "Visitors sign\ufeff the book at reception.",
    "Masks are \ufffcchanged every four hours.",
    "Charts are\ufffd checked twice a day.",
    "Beds are \ue000 cleaned after discharge.",
    "Fluids are \U000f0000recorded every hour.",
    "Fluids are\U000f0000 recorded every hour on the ward.",
    "Patients fast\u0085for six hours before surgery.",
    "Patients fast\x1ffor six hours before theatre.",
    "Patients fast\x1c for six hours before a scan.",
    "Theatre lists\u0085close at noon\x1fon Fridays.",
    "Night staff\x1erecord fluids\x1dhourly.",
    "Drug rounds \U000f1234start at eight\U0010fffd and ten.",
    "Blood\U000f0000 sugar is checked \U0001f600 before meals.",
    "The University, will provide 1,200 gowns, and 2,500 masks.",
    "Emergency \U0001f6a8 calls are answered within 2 minutes.",
    "Doses are \U0001d400 checked by two nurses.",
    f"Notes {HIGH}are kept for seven years.",
    f"Records are{LOW} kept for ten years.",
    f"Shifts {EMOJI}{EMOJI}{EMOJI}{EMOJI} start at eight.",
    "Wristbands are checked\n before every dose.",
    "Allergies are   recorded\t on admission.",
    "\u25cf Fire doors stay closed \u25cf at all times.",
    "Linen is changed daily\u3000and on discharge.",
    "Bloods \u2028 are taken at six.",
]


def _shaped_library(rng: random.Random, key: int, texts: list[str]) -> tuple[list[Row], list[str]]:
    chosen = rng.sample(texts, rng.randint(3, min(8, len(texts))))
    documents = [
        _doc(
            f"shaped-{key}-{at}",
            f"{rng.choice(['Hygiene', 'Ward', 'Notes', 'Care'])} {at}.md",
            [text, rng.choice(texts)],
        )
        for at, text in enumerate(chosen)
    ]
    questions: list[str] = []
    for text in chosen:
        words = [
            word.strip(".,:;?!\u3002\uff0c\uff0e\u060c\u061b\u061f\u201c\u201d\u2018\u2019") for word in text.split()
        ]
        words = [word for word in words if len(word) > 3] or words
        questions.append(
            rng.choice(["How long ", "When are ", "What is ", "Who ", "How many ", ""])
            + " ".join(rng.sample(words, min(len(words), rng.randint(1, 4))))
            + "?"
        )
    return documents, questions


# -- languages and samples ------------------------------------------------------------------------------------------

LATIN_FILLER: Final = ["zorbel", "quintak", "ward", "nurse", "triage", "lumbar", "cortex", "monitor", "clinic", "drip"]
STOPS: Final = {
    "English": ["the", "and", "of", "to", "is", "are", "for", "with"],
    "French": ["et", "est", "une", "pour", "dans", "avec", "sur", "pas"],
    "German": ["der", "die", "das", "und", "ist", "nicht", "mit", "von"],
    "Italian": ["il", "gli", "della", "sono", "per", "che"],
    "Portuguese": ["os", "uma", "do", "da", "com", "em"],
    "Spanish": ["los", "las", "y", "es", "para", "con"],
}
FOREIGN: Final = [
    "\u0645\u0627 \u0647\u064a \u0633\u0627\u0639\u0627\u062a \u0627\u0644\u0632\u064a\u0627\u0631\u0629\u061f",
    "\u041a\u043e\u0433\u0434\u0430 \u043e\u0442\u043a\u0440\u044b\u0432\u0430\u0435\u0442\u0441\u044f \u043f\u0430\u043b\u0430\u0442\u0430?",
    "\u75c5\u623f\u4ec0\u4e48\u65f6\u5019\u5f00\u653e\uff1f",
    "\u05de\u05ea\u05d9 \u05e4\u05d5\u05ea\u05d7\u05d9\u05dd?",
    "\ubcd1\ub3d9\uc740 \uc5b8\uc81c \uc5f4\ub9bd\ub2c8\uae4c?",
    "\u0915\u092c \u0916\u0941\u0932\u0924\u093e \u0939\u0948?",
    "\u0e40\u0e1b\u0e34\u0e14\u0e01\u0e35\u0e48\u0e42\u0e21\u0e07?",
    "\u03a0\u03cc\u03c4\u03b5 \u03b1\u03bd\u03bf\u03af\u03b3\u03b5\u03b9;",
]


def _chunks(rng: random.Random, words: list[str]) -> list[str]:
    passages: list[str] = []
    at = 0
    while at < len(words):
        size = rng.randint(3, 7)
        passages.append(" ".join(words[at : at + size]).capitalize() + ".")
        at += size
    return passages


def _tied_library(rng: random.Random, key: int) -> tuple[list[Row], list[str]]:
    first, second = rng.sample(list(STOPS), 2)
    counts = rng.choice([(3, 2), (6, 4), (9, 6), (4, 2), (3, 0), (2, 0), (5, 5), (4, 3), (12, 8), (3, 1)])
    words = [rng.choice(STOPS[first]) for _ in range(counts[0])] + [rng.choice(STOPS[second]) for _ in range(counts[1])]
    words += [rng.choice(LATIN_FILLER) for _ in range(rng.randint(6, 20))]
    rng.shuffle(words)
    return [_doc(f"language-{key}", "Ward notes.md", _chunks(rng, words))], [rng.choice(FOREIGN) for _ in range(3)]


CYRILLIC_WORDS: Final = [
    "\u043f\u0430\u043b\u0430\u0442\u0430",
    "\u0432\u0440\u0430\u0447",
    "\u0441\u0435\u0441\u0442\u0440\u0430",
    "\u043e\u0431\u0445\u043e\u0434",
    "\u0434\u0435\u0436\u0443\u0440\u0441\u0442\u0432\u043e",
    "\u043b\u0435\u043a\u0430\u0440\u0441\u0442\u0432\u043e",
]
GREEK_WORDS: Final = [
    "\u03b8\u03ac\u03bb\u03b1\u03bc\u03bf\u03c2",
    "\u03b9\u03b1\u03c4\u03c1\u03cc\u03c2",
    "\u03bd\u03bf\u03c3\u03bf\u03ba\u03cc\u03bc\u03b1",
    "\u03b2\u03ac\u03c1\u03b4\u03b9\u03b1",
]


def _sample_library(rng: random.Random, key: int) -> tuple[list[Row], list[str]]:
    """More than 40 passages, the first 40 short English, the rest long in another script: a sample taken with the
    float step reaches them, one taken with a whole step does not."""
    total = rng.choice([41, 45, 50, 55, 63, 70, 79, 97, 101])
    head = 40
    other = rng.choice([CYRILLIC_WORDS, GREEK_WORDS])
    passages = [
        f"The {rng.choice(LATIN_FILLER)} is for the {rng.choice(LATIN_FILLER)} and {rng.choice(LATIN_FILLER)}."
        for _ in range(head)
    ]
    passages += [" ".join(rng.choice(other) for _ in range(rng.randint(20, 40))) + "." for _ in range(total - head)]
    return [_doc(f"sample-{key}", "Rota.md", passages)], [rng.choice(FOREIGN) for _ in range(4)] + [
        "When is the ward round?"
    ]


# -- cases ----------------------------------------------------------------------------------------------------------


# The shapes a model's quotes of a library of punctuation or artifacts take: written with the plain mark, the artifact
# left out or written as a space, joined, cut to eight characters.
SHAPED_QUOTES: Final = {
    "punctuation": (["ascii", "ascii-joined", "same", "joined", "loose8", "spaced"], [30, 25, 10, 10, 10, 5]),
    "artifacts": (
        ["spaces", "clean", "same", "joined", "nocomma", "loose8", "loose-astral", "lines"],
        [30, 22, 10, 10, 8, 8, 6, 6],
    ),
}


def _model(rng: random.Random, words: list[str], script: str, kind: str = "") -> Row:
    model = base._model(rng, words, script, False)  # pyright: ignore[reportPrivateUsage]
    model.update({
        "answer": _pick(rng, ANSWERS), "verify": _pick(rng, VERIFIES), "check": _pick(rng, CHECKS),
        "single": _pick(rng, SINGLES), "pair": _pick(rng, PAIRS),
    })  # fmt: skip
    if kind in SHAPED_QUOTES:
        model["quote"] = _schedule(rng, SHAPED_QUOTES[kind])
    elif rng.random() < 0.75:
        model["quote"] = _schedule(rng, QUOTES)
    if rng.random() < 0.4:
        model["reply"] = _schedule(rng, REPLIES)
    if rng.random() < 0.08:
        model["translate"] = {"mode": "ok", "words": [EMOJI * 1100]}
    return model


def _special(rng: random.Random) -> list[tuple[str, list[Row], list[str]]]:
    found: list[tuple[str, list[Row], list[str]]] = []
    for key in range(14):
        found.append(("conflicts", *_conflict_library(rng, key)))
    for key in range(14):
        found.append(("months", *_month_library(rng, key)))
    for key in range(6):
        found.append(("punctuation", *_shaped_library(rng, key, PUNCTUATED)))
    for key in range(16):
        found.append(("artifacts", *_shaped_library(rng, 100 + key, ARTIFACTS)))
    for key in range(18):
        found.append(("languages", *_tied_library(rng, key)))
    for key in range(10):
        found.append(("samples", *_sample_library(rng, key)))
    return found


QUESTION_SHARES: Final = {
    "conflicts": 3.0,
    "months": 3.0,
    "punctuation": 2.0,
    "artifacts": 3.0,
    "languages": 0.6,
    "samples": 0.8,
}


def request() -> tuple[Row, list[str], list[str]]:
    """What the driver reads (both shadows on), the kind of each library, and the kind of each case's question."""
    cases_3c2b, kinds, question_kinds = base.request()
    rng = random.Random(SEED)
    for case in cases_3c2b["cases"]:
        _reshape(rng, case["model"])
    libraries: list[list[Row]] = cases_3c2b["libraries"]
    cases: list[Row] = cases_3c2b["cases"]
    special = _special(rng)
    weights: list[float] = []
    for kind, documents, _ in special:
        libraries.append(documents)
        kinds.append(f"ask:{kind}")
        weights.append(QUESTION_SHARES[kind])
    first = len(libraries) - len(special)
    for at in rng.choices(range(len(special)), weights, k=SPECIAL_CASES):
        kind, documents, questions = special[at]
        words, _ = base._vocabulary(documents)  # pyright: ignore[reportPrivateUsage]
        script = base._main_script(words)  # pyright: ignore[reportPrivateUsage]
        cases.append({
            "library": first + at, "question": rng.choice(questions), "hosted": len(cases) % 2 == 0,
            "individual": rng.random() < 0.4, "model": _model(rng, words, script, kind),
            "rank": base._rank(rng, False),  # pyright: ignore[reportPrivateUsage]
        })  # fmt: skip
        question_kinds.append(f"ask:{kind}")
    return {"libraries": libraries, "cases": cases, "shadows": SHADOWS}, kinds, question_kinds
