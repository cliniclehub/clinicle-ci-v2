"""The pieces of the Knowledge Base answer's model path (Slice 4 step b1), Node's own (kb_ask_functions_driver.ts)
against the Python port, one function at a time over seeded inputs built to reach their edges: locateQuote and
looselyLocated (whitespace JavaScript has and Python lacks or adds, conversion artifacts, private-use characters in and
outside the BMP, astral letters, lone surrogates, every equivalent punctuation mark, the eight-character floor),
parseModelJson and every zod schema (lengths in code points against UTF-16 units, whole numbers written 1.0 or -0 or
past the safe range, extra keys, the refines), COORDINATION, numberDisagreements (the 0.75 share, years, pinned
numbers), quotedSentence, translatedQueries' prompt (its float sample step), dominantScript and textLanguage (ties and
the 1.5 lead), monthsIn, askedYears and matchesQuestionMonth.
"""

from __future__ import annotations

import json
import os
import random
import subprocess
import tempfile
from collections import Counter
from collections.abc import Callable
from pathlib import Path
from typing import Any, Final, cast

import pytest

from clinicle_app.core.jscompat import js_json_dumps, merge_surrogate_pairs
from clinicle_app.knowledgebase import answer as port
from clinicle_app.knowledgebase.language import dominant_script, text_language
from clinicle_app.knowledgebase.months import asked_years, matches_question_month, months_in
from clinicle_app.knowledgebase.ranking import Evidence, Prepared

from ..contract.launcher import node_24
from . import kb_ask_corpus as ask

pytestmark = pytest.mark.crosslang

DRIVER = Path(__file__).with_name("kb_ask_functions_driver.ts")
SEED: Final = 5_2026_11_25
SHOWN: Final = 6
Case = dict[str, Any]

SPACES: Final = [
    " ",
    "  ",
    "\n",
    "\t",
    "\u00a0",
    "\u3000",
    "\u2028",
    "\ufeff",
    "\u1680",
    "\u202f",
    "\u0085",
    "\x1c",
    "\x1f",
    "\u180e",
    "\u200b",
]
ARTIFACTS: Final = [
    "\u00ad",
    "\u200b",
    "\u200c",
    "\u200d",
    "\u2060",
    "\ufeff",
    "\u25a0",
    "\u25cf",
    "\u25ff",
    "\ufffc",
    "\ufffd",
    "\ue000",
    "\uf8ff",
    "\U000f0000",
    "\U0010fffd",
    "\U000ffffd",
]
ASTRAL: Final = ["\U0001f600", "\U00020000", "\U0001d400", "\U0001f6a8"]
LONE: Final = ["\ud83d", "\ude00", "\udbff"]
# answer.ts SAME_PUNCTUATION, written out here so a port missing an entry is still asked about it.
SAME: Final = {
    "\u3002": ".", "\uff0e": ".", "\uff0c": ",", "\u3001": ",", "\u060c": ",", "\u061b": ";", "\u061f": "?",
    "\u201c": '"', "\u201d": '"', "\u2018": "'", "\u2019": "'",
}  # fmt: skip
PUNCTUATION: Final = [*SAME, '"', "'", "?", ",", ".", ";"]
WORDS: Final = [
    "Allow",
    "at",
    "least",
    "5",
    "days",
    "of",
    "notice",
    "the",
    "ward",
    "1,200",
    "gowns",
    "University",
    "will",
    "provide",
    "nurses",
    "\u0627\u0644\u062c\u0644\u0633\u0629",
    "\u6d17\u624b",
    "\u5341\u79d2",
    "\u041f\u0430\u043b\u0430\u0442\u0430",
    "caf\u00e9",
    "\u017fafe",
    "K\u212aey",
]


def _text(rng: random.Random, words: int) -> str:
    out: list[str] = []
    for _ in range(words):
        roll = rng.random()
        if roll < 0.6:
            out.append(rng.choice(WORDS))
        elif roll < 0.72:
            out.append(rng.choice(PUNCTUATION))
        elif roll < 0.84:
            out.append(rng.choice(ARTIFACTS))
        elif roll < 0.93:
            out.append(rng.choice(ASTRAL))
        else:
            out.append(rng.choice(LONE))
        out.append(rng.choice(SPACES) if rng.random() < 0.8 else "")
    return merge_surrogate_pairs("".join(out))


def _quote_of(rng: random.Random, passage: str) -> str:
    """A quote of the passage as a model might copy it."""
    units = [passage[at] for at in range(len(passage))]
    start = rng.randrange(len(units) + 1)
    piece = "".join(units[start : start + rng.randint(0, 40)])
    for _ in range(rng.randint(0, 3)):
        roll = rng.random()
        if roll < 0.2:
            piece = "".join(" " if char in SPACES else char for char in piece)
        elif roll < 0.35:
            piece = "".join(char for char in piece if char not in SPACES)
        elif roll < 0.5:
            piece = "".join(SAME.get(char, char) for char in piece)
        elif roll < 0.62:
            piece = "".join(char for char in piece if char not in ARTIFACTS)
        elif roll < 0.72:
            piece = "".join(" " if char in ARTIFACTS else char for char in piece)
        elif roll < 0.8:
            piece = piece.replace(", ", " ")
        elif roll < 0.88:
            piece = rng.choice(SPACES) + piece + rng.choice(SPACES)
        elif roll < 0.94:
            piece = piece.upper()
        else:
            piece = "".join(char for char in piece if not char.isspace())[: rng.choice([6, 7, 8, 9])]
    return merge_surrogate_pairs(piece)


def _locate_cases(rng: random.Random) -> list[Case]:
    found: list[Case] = []
    texts = ask.ARTIFACTS + ask.PUNCTUATED
    for _ in range(9_000):
        passage = rng.choice(texts) if rng.random() < 0.35 else _text(rng, rng.randint(1, 14))
        quote = _quote_of(rng, passage) if rng.random() < 0.85 else _text(rng, rng.randint(1, 4))
        found.append({"fn": "locate" if rng.random() < 0.8 else "loose", "passage": passage, "quote": quote})
    # The eight-character floor, in UTF-16 units: seven, eight and nine, with an astral character counted twice.
    for passage in (
        "A l l o w a t",
        "Allo wat l",
        "\U0001f600 \U0001f600 \U0001f600 \U0001f600",
        "\U0001f600 \U0001f600 \U0001f600 x",
        "Wash\u3002hands\uff0cnow",
    ):
        for size in range(4, 11):
            joined = "".join(char for char in passage if char != " ")
            found.append({"fn": "locate", "passage": passage, "quote": joined[:size]})
            found.append(
                {
                    "fn": "locate",
                    "passage": passage,
                    "quote": "".join(SAME.get(char, char) for char in joined)[:size],
                }
            )
    for key, plain in SAME.items():
        passage = f"Nurses must log falls{key}referrals and infections daily"
        found.append(
            {
                "fn": "locate",
                "passage": passage,
                "quote": f"Nurses must log falls{plain}referrals and infections daily".replace(" ", ""),
            }
        )
    return found


def _value(rng: random.Random, depth: int = 0) -> Any:
    roll = rng.random()
    if depth > 2 or roll < 0.5:
        return rng.choice([
            0, 1, 2, 7, -1, 1.5, 2**53 - 1, 2**53 + 2, "", "x", "Allow at least 5 days.", True, False, None,
            "\U0001f600" * rng.choice([1999, 2000, 2001, 2100, 4000, 4001]), "x" * rng.choice([1999, 2000, 2001, 3999, 4000, 4001]),
            "  padded  ", "\u3000", rng.choice(LONE),
        ])  # fmt: skip
    if roll < 0.75:
        return [_value(rng, depth + 1) for _ in range(rng.randint(0, 3))]
    return {
        rng.choice(
            [
                "source",
                "quote",
                "supported",
                "conflict",
                "conflicts",
                "parts",
                "requests",
                "translations",
                "sameFact",
                "incompatible",
                "equivalent",
                "independent",
                "x",
            ]
        ): _value(rng, depth + 1)
        for _ in range(rng.randint(0, 3))
    }


def _shaped(rng: random.Random, name: str) -> Any:
    """A value near the schema's shape."""
    quote = rng.choice(
        [
            "Allow at least 5 days.",
            "",
            "\U0001f600" * rng.choice([2000, 2001, 4000, 4001, 2100]),
            "x" * rng.choice([4000, 4001]),
            " ",
            "\ud83d",
        ]
    )
    source = rng.choice([0, 1, 2, 3, 1.0, 0.5, -1, 2**53 - 1, 2**53, "1", None, True])
    pick = {"source": source, "quote": quote}
    flag = rng.choice([True, False, True, None, 1, "true"])
    text = rng.choice(
        [
            "What is it",
            " a ",
            "",
            "   ",
            "\U0001f600" * rng.choice([999, 1000, 1001, 1100, 2000, 2001]),
            "x" * rng.choice([2000, 2001]),
            "\u3000b\ufeff",
        ]
    )
    match name:
        case "SELECT" | "SINGLE_ANSWER" | "CONFLICT":
            value: Any = pick
        case "RESPONSE":
            value = {"parts": [rng.choice([pick, None, {"source": 1, "quote": "a"}]) for _ in range(rng.randint(0, 3))]}
        case "SINGLE_VERDICT":
            value = {"supported": flag, **({"conflict": rng.choice([pick, None])} if rng.random() < 0.6 else {})}
        case "PAIR":
            value = {"sameFact": flag, "incompatible": rng.choice([True, False])}
        case "PLAN":
            value = {"requests": [text for _ in range(rng.randint(0, 9))]}
        case "PLAN_VERDICT":
            value = {"equivalent": flag, "independent": rng.choice([True, False])}
        case "VERDICT":
            value = {
                "supported": [rng.choice([True, False]) for _ in range(rng.randint(0, 3))],
                **(
                    {"conflicts": rng.choice([None, [pick, None][: rng.randint(0, 2)], []])}
                    if rng.random() < 0.6
                    else {}
                ),
            }
        case _:
            value = {"translations": [text for _ in range(rng.randint(0, 3))]}
    if rng.random() < 0.15 and isinstance(value, dict):
        value = {**cast(dict[str, Any], value), rng.choice(["note", "__proto__", "x"]): 1}
    return value


SCHEMAS: Final = [
    "SELECT",
    "RESPONSE",
    "SINGLE_ANSWER",
    "CONFLICT",
    "SINGLE_VERDICT",
    "PAIR",
    "PLAN",
    "PLAN_VERDICT",
    "VERDICT",
    "TRANSLATION",
]


def _raw(rng: random.Random, value: Any) -> str:
    text = json.dumps(value, ensure_ascii=rng.random() < 0.5)
    roll = rng.random()
    if roll < 0.08:
        return f"```json\n{text}\n```"
    if roll < 0.12:
        return f"```JSON {text}```"
    if roll < 0.16:
        return f"\ufeff\u3000{text}\u2028"
    if roll < 0.19:
        return f"Answer: {text}"
    if roll < 0.24:
        return text.replace('"source": 1', '"source": 1.0').replace('"source": 0', '"source": -0')
    if roll < 0.27:
        return text.replace('"source": 1', '"source": 1e0').replace('"source": 2', '"source": 2e400')
    if roll < 0.3:
        return text[: max(0, len(text) - rng.randint(1, 5))]
    return text


def _schema_cases(rng: random.Random) -> list[Case]:
    found: list[Case] = []
    for _ in range(6_000):
        name = rng.choice(SCHEMAS)
        value = _shaped(rng, name) if rng.random() < 0.85 else _value(rng)
        found.append({"fn": "schema", "name": name, "rows": rng.randint(0, 3), "raw": _raw(rng, value)})
    for _ in range(1_500):
        found.append({"fn": "parse", "raw": _raw(rng, _value(rng))})
    found += [
        {"fn": "parse", "raw": raw}
        for raw in [
            "",
            " ",
            "null",
            "```json```",
            "```",
            "```json\n{}\n```",
            '{"a":1}```',
            "\ufeff{}",
            "{}\u0085",
            "[1,]",
            "NaN",
            "1e400",
            "-0",
            '"\\ud83d\\ude00"',
            '"\\ud83d"',
            '{"__proto__":1}',
            '{"a":1,"a":2}',
        ]
    ]
    return found + _deep_cases()


# Nesting past Python's recursion limit (1,000) and past what its json module reads (9,998 levels), which V8 parses.
DEEP: Final = (2_000, 20_000)


def _deep_cases() -> list[Case]:
    """A reply nested deep, beside a valid shape under an extra key and in a schema's own field: Node's answer is the
    oracle (every schema is strict, so V8's deep value fails it as the port's None does past its json module)."""
    found: list[Case] = []
    for depth in DEEP:
        for deep in ("[" * depth + "]" * depth, '{"a":' * depth + "1" + "}" * depth):
            shapes = [
                ("SINGLE_VERDICT", 0, f'{{"supported":true,"extra":{deep}}}'),
                ("PAIR", 0, f'{{"sameFact":true,"incompatible":true,"x":{deep}}}'),
                ("RESPONSE", 1, f'{{"parts":[null],"extra":{deep}}}'),
                ("PLAN", 0, f'{{"requests":["a","b"],"z":{deep}}}'),
                # In a schema's own field.
                ("SINGLE_VERDICT", 0, f'{{"supported":true,"conflict":{deep}}}'),
                ("RESPONSE", 1, f'{{"parts":[{deep}]}}'),
                ("PLAN", 0, f'{{"requests":["a",{deep}]}}'),
                ("SINGLE_ANSWER", 0, f'{{"source":1,"quote":{deep}}}'),
            ]
            found += [{"fn": "schema", "name": name, "rows": rows, "raw": raw} for name, rows, raw in shapes]
    return found


def _disagreement_cases(rng: random.Random) -> list[Case]:
    """A rule and its versions in other passages: other numbers in the same words, words changed (shares of words
    around 0.75), a year among the numbers, the same numbers, numbers the question names."""
    found: list[Case] = []
    for key in range(1_600):
        words = rng.sample(ask.CONTENT, rng.randint(4, 12))
        unit = rng.choice(ask.UNITS)
        number = str(rng.choice([3, 5, 7, 10, 14, 30]))
        base = f"The {' '.join(words)} needs at least {number} {unit}."
        evidence: list[dict[str, Any]] = [{"id": f"d{key}", "name": "Rules.md", "passage": 1, "quote": base}]
        for at in range(rng.randint(1, 5)):
            changed = list(words)
            for _ in range(rng.choice([0, 0, 1, 2, 3, 4])):
                changed[rng.randrange(len(changed))] = rng.choice(ask.CONTENT)
            if rng.random() < 0.3:
                changed.append(rng.choice(ask.CONTENT))
            other = rng.choice(
                [str(int(number) + 2), str(int(number) + 9), "2025", "1999", number, f"{number}.5", f"{number},000"]
            )
            text = f"The {' '.join(changed)} needs at least {other} {unit}."
            if rng.random() < 0.3:
                text = f"{rng.choice(['Wards differ.', 'See also:'])} {text}\n{base if rng.random() < 0.3 else 'Ends here.'}"
            evidence.append({"id": f"e{key}-{at}", "name": f"Other {at}.md", "passage": at + 1, "quote": text})
        rng.shuffle(evidence)
        chosen = {"id": f"d{key}", "name": "Rules.md", "passage": 1, "quote": base}
        if rng.random() < 0.3:
            chosen["quote"] = f"at least {number} {unit}"
        question = rng.choice(
            [
                f"How many {unit} for the {words[0]}?",
                f"Is it {number} {unit}?",
                f"In room {int(number) + 2}?",
                "How long?",
            ]
        )
        found.append({"fn": "disagreements", "question": question, "chosen": chosen, "evidence": evidence})
        found.append({"fn": "sentence", "chosen": chosen, "evidence": evidence})
    return found


def _language_cases(rng: random.Random) -> list[Case]:
    found: list[Case] = []
    for key in range(1_500):
        documents, foreign = ask._tied_library(rng, key) if rng.random() < 0.6 else ask._sample_library(rng, key)  # pyright: ignore[reportPrivateUsage]
        text = "\n".join(documents[0]["passages"][: rng.choice([40, 200])])
        found.append({"fn": "language", "text": text})
        found.append({"fn": "script", "text": text})
        found.append({"fn": "script", "text": rng.choice(foreign)})
        queries = [rng.choice(foreign) for _ in range(rng.randint(1, 3))] + ["When is the ward round?"] * rng.randint(
            0, 1
        )
        replies = [
            json.dumps(
                {
                    "translations": [
                        rng.choice(["ward", "\u043f\u0430\u043b\u0430\u0442\u0430", "the ward", "\U0001f600" * 1100])
                        for _ in range(rng.randint(0, 4))
                    ]
                }
            )
        ]
        found.append(
            {
                "fn": "translate",
                "queries": queries,
                "quotes": documents[0]["passages"],
                "replies": [rng.choice(["no", *replies]), *replies],
            }
        )
    for _ in range(1_500):
        text = (
            _text(rng, rng.randint(1, 20))
            + " "
            + " ".join(
                rng.choice(
                    [
                        *ask.FOREIGN,
                        "the and of",
                        "et est",
                        "der die",
                        "\u3072\u3089\u304c\u306a",
                        "\u30ab\u30bf\u30ab\u30ca",
                        "\u6f22\u5b57",
                    ]
                )
                for _ in range(rng.randint(0, 4))
            )
        )
        found.append({"fn": rng.choice(["script", "language", "coordination"]), "text": text})
    found += [
        {"fn": "coordination", "text": text}
        for text in [
            "a and b",
            "a or b",
            "y",
            "a;b",
            "a\u061bb",
            "\u0648\u0645\u0627",
            "x \u0648\u0645\u0627",
            "x \u06481",
            "AND",
            "\u017fand",
            "android",
            "a/or",
        ]
    ]
    return found


def _month_cases(rng: random.Random) -> list[Case]:
    found: list[Case] = []
    for key in range(1_500):
        documents, questions = ask._month_library(rng, key)  # pyright: ignore[reportPrivateUsage]
        document = rng.choice(documents)
        passage = rng.choice(document["passages"])
        quote = rng.choice([passage, passage.split(",")[0], passage.split(":")[-1], "Admissions were 40."])
        question = rng.choice(questions)
        found.append(
            {
                "fn": "matches",
                "asked": question,
                "quote": quote,
                "passage": passage,
                "file": rng.choice([document["name"], ""]),
            }
        )
        found.append({"fn": "months", "text": rng.choice([question, passage, document["name"]])})
        found.append({"fn": "years", "text": question})
    return found


def _cases() -> list[Case]:
    rng = random.Random(SEED)
    return _locate_cases(rng) + _schema_cases(rng) + _disagreement_cases(rng) + _language_cases(rng) + _month_cases(rng)


def _schema(name: str, rows: int) -> Callable[[object], Any]:
    if name == "RESPONSE":
        return port.response(rows)
    if name == "VERDICT":
        return port.verdict_schema(rows)
    if name == "TRANSLATION":
        return port.translation_schema(rows)
    return cast(Callable[[object], Any], getattr(port, name))


def _python(case: Case) -> object:
    match case["fn"]:
        case "locate":
            return port.locate_quote(case["passage"], case["quote"])
        case "loose":
            return port._loosely_located(*(port.utf16_units(case["passage"]), port.utf16_units(case["quote"])))  # pyright: ignore[reportPrivateUsage]
        case "parse":
            return js_json_dumps(port.parse_model_json(case["raw"])) or "undefined"
        case "schema":
            parsed = _schema(case["name"], case["rows"])(port.parse_model_json(case["raw"]))
            return (
                {"success": False}
                if parsed.issues
                else {"success": True, "data": js_json_dumps(parsed.value) or "undefined"}
            )
        case "coordination":
            return bool(port.COORDINATION.search(case["text"]))
        case "disagreements":
            return port.number_disagreements(
                case["question"], cast(Evidence, case["chosen"]), cast(list[Evidence], case["evidence"])
            )
        case "sentence":
            return port.quoted_sentence(cast(Evidence, case["chosen"]), cast(list[Evidence], case["evidence"]))
        case "translate":
            prompts: list[str] = []
            replies = case["replies"]

            def generate(prompt: str) -> object:
                prompts.append(prompt)
                return replies[min(len(prompts) - 1, len(replies) - 1)]

            quotes = [cast(Prepared, {"quote": quote}) for quote in case["quotes"]]
            result = port.translated_queries(case["queries"], quotes, generate)
            return {"prompts": prompts, "result": "undefined" if result is None else js_json_dumps(result)}
        case "script":
            return dominant_script(case["text"])
        case "language":
            return text_language(case["text"])
        case "months":
            return months_in(case["text"])
        case "years":
            return asked_years(case["text"])
        case _:
            return matches_question_month(case["asked"], case["quote"], case["passage"], case["file"])


@pytest.fixture(scope="module")
def results() -> tuple[list[Case], list[dict[str, Any]]]:
    node, reason = node_24()
    if node is None:
        pytest.skip(reason)
    cases = _cases()
    with tempfile.TemporaryDirectory(prefix="omb-kb-ask-fn-") as home:
        folder = Path(home)
        (folder / "in.json").write_text(json.dumps({"cases": cases}, ensure_ascii=True), "ascii")
        env = {"HOME": home, "PATH": str(Path(node).parent)}
        if "TZ" in os.environ:
            env["TZ"] = os.environ["TZ"]
        with (folder / "in.json").open("rb") as stdin, (folder / "out").open("wb") as stdout:
            done = subprocess.run(
                [node, "--experimental-strip-types", "--no-warnings", str(DRIVER)],
                stdin=stdin, stdout=stdout, stderr=subprocess.PIPE, env=env, cwd=DRIVER.parent, timeout=600, check=False,
            )  # fmt: skip
        assert done.returncode == 0, done.stderr.decode("utf-8", "replace")[-3000:]
        node_results = cast(list[dict[str, Any]], json.loads((folder / "out").read_text("utf-8")))
    assert len(node_results) == len(cases)
    return cases, node_results


FUNCTIONS: Final = [
    "locate",
    "loose",
    "parse",
    "schema",
    "coordination",
    "disagreements",
    "sentence",
    "translate",
    "script",
    "language",
    "months",
    "years",
    "matches",
]


@pytest.mark.parametrize("fn", FUNCTIONS)
def test_each_function_agrees_with_nodes(fn: str, results: tuple[list[Case], list[dict[str, Any]]]) -> None:
    cases, node = results
    pairs = [(case, found) for case, found in zip(cases, node, strict=True) if case["fn"] == fn]
    assert pairs
    wrong: list[str] = []
    for case, found in pairs:
        assert "threw" not in found, (case, found)
        ours = _python(case)
        if js_json_dumps(ours) != js_json_dumps(found["value"]):
            wrong.append(
                f"- {json.dumps(case, ensure_ascii=False)[:500]}\n  node:   {json.dumps(found['value'], ensure_ascii=False)[:500]}\n  python: {json.dumps(ours, ensure_ascii=False)[:500]}"
            )
    assert not wrong, f"{len(wrong)} of {len(pairs)} {fn} cases differ:\n" + "\n".join(wrong[:SHOWN])


def test_the_cases_reach_the_edges(results: tuple[list[Case], list[dict[str, Any]]]) -> None:
    cases, node = results
    found: Counter[str] = Counter()
    for case, result in zip(cases, node, strict=True):
        value: Any = result["value"]
        located = result["value"]
        if case["fn"] == "locate" and isinstance(located, str):
            found["located, not as given"] += located != port.js_trim(case["quote"])
            found["located loosely"] += port.js_trim(case["quote"]) not in case["passage"] and " " not in case["quote"]
        if case["fn"] == "schema":
            found[f"{case['name']} {'passes' if value['success'] else 'fails'}"] += 1
        if case["fn"] == "disagreements":
            found["an exact disagreement"] += any(entry["exact"] for entry in value)
            found["a near disagreement"] += any(not entry["exact"] for entry in value)
        if case["fn"] == "language":
            found[f"language {value}"] += 1
        if case["fn"] == "translate":
            found["a translation asked"] += bool(value["prompts"])
        if case["fn"] == "matches":
            found[f"matches {value}"] += 1
    least = {
        "located, not as given": 500,
        "located loosely": 100,
        "an exact disagreement": 150,
        "a near disagreement": 150,
        "language None": 200,
        "language English": 100,
        "a translation asked": 300,
        "matches True": 500,
        "matches False": 300,
    }
    least.update({f"{name} {verdict}": 30 for name in SCHEMAS for verdict in ("passes", "fails")})
    short = {name: found[name] for name, minimum in least.items() if found[name] < minimum}
    assert not short, f"too few: {short} (all: {dict(found)})"
