"""The Knowledge Base answer's model path (knowledgebase/answer.py, language.py, months.py), on values Node's own
answer.ts gives (kb_ask_functions_driver.ts printed each; the parity tests hold the port to Node on many more)."""

from __future__ import annotations

import json
from typing import Any, cast

import pytest

from clinicle_app.core.jscompat import js_json_dumps
from clinicle_app.knowledgebase import answer as port
from clinicle_app.knowledgebase.answer import InvalidKnowledgeReply, Ranking, answer_from_knowledge, locate_quote
from clinicle_app.knowledgebase.language import dominant_script, text_language
from clinicle_app.knowledgebase.months import asked_years, matches_question_month, months_in
from clinicle_app.knowledgebase.ranking import HOSTED_MASKING, Evidence, Prepared

EMOJI = "\U0001f600"


@pytest.mark.parametrize(
    ("passage", "quote", "located"),
    [
        ("Allow at least 5 days of notice.", "  at least 5 days ", "at least 5 days"),
        ("Allow  at\nleast 5 days.", "Allow at least 5 days.", "Allow  at\nleast 5 days."),
        ("Hand\u00adwashing takes 30 seconds.", "Handwashing takes 30 seconds.", "Hand\u00adwashing takes 30 seconds."),
        ("the University, will provide", "the University will provide", "the University, will provide"),
        ("\u25a0 Wash hands.", "Wash hands.", "Wash hands."),
        # Loosely: no spaces, the plain full stop for an ideographic one; eight UTF-16 units at least.
        ("Wash hands\u3002Then dry them\u3002", "Washhands.Thendry", "Wash hands\u3002Then dry"),
        ("Wash hands\u3002Then dry them\u3002", "Washhan", None),
        (f"{EMOJI} {EMOJI} {EMOJI} {EMOJI} ok", EMOJI * 4, f"{EMOJI} {EMOJI} {EMOJI} {EMOJI}"),
        # Node tests a passage's UTF-16 units: half of an astral private-use character is no stray glyph.
        ("Fluids are \U000f0000recorded hourly.", "Fluids are recorded hourly.", None),
        ("Fluids are \ue000recorded hourly.", "Fluids are recorded hourly.", "Fluids are \ue000recorded hourly."),
        # NEL is whitespace to Python, not to JavaScript.
        ("Patients fast\u0085for six hours.", "Patients fast for six hours.", None),
        # A quote of invisible characters only: Node slices to an end of NaN.
        ("Allow at least 5 days.", "\u200b", ""),
        ("Allow at least 5 days.", "\u200b \u200b", " "),
    ],
)
def test_a_quote_is_located_as_node_locates_it(passage: str, quote: str, located: str | None) -> None:
    assert locate_quote(passage, quote) == located


def test_a_reply_is_read_as_json_parse_reads_it_without_its_fence() -> None:
    assert port.parse_model_json('```JSON\n{"a":1}\n```') == {"a": 1}
    assert port.parse_model_json('Sure: {"a":1}') is None
    assert port.parse_model_json('\ufeff\u3000{"a":"\\ud83d\\ude00"}\u2028') == {"a": EMOJI}
    assert port.parse_model_json('"\\ud83d" ') == "\ud83d"
    assert port.parse_model_json(42) is None  # `raw.trim()` throws inside the try


def test_a_reply_nested_past_the_recursion_limit_is_read_as_v8_reads_it() -> None:
    # 2,000 levels: past Python's own recursion limit, which the reading of it once raised on (the shadow's "raised").
    deep = '{"supported":true,"note":' + "[" * 1999 + '["\\ud83d\\ude00",{"k":1}]' + "]" * 1999 + "}"
    parsed = cast(dict[str, object], port.parse_model_json(deep))
    assert list(parsed) == ["supported", "note"]
    innermost = parsed["note"]
    for _ in range(1_999):
        assert isinstance(innermost, list) and len(cast(list[object], innermost)) == 1
        innermost = cast(list[object], innermost)[0]
    assert innermost == [EMOJI, {"k": 1}]  # 2,000 levels down, its string merged as JavaScript holds it
    # The strict schema refuses the extra key, as zod does (the deep cases of test_kb_ask_functions_parity.py), so the
    # model is asked once more, as for a reply that cannot be read at all.
    replies = iter([deep, '{"supported":true}'])
    prompts: list[str] = []

    def generate(prompt: str) -> object:
        prompts.append(prompt)
        return next(replies)

    assert port.ask_for_json(port.SINGLE_VERDICT, "Check.", generate) == {"supported": True}
    assert prompts == ["Check.", f"Check.{port.RETRY}"]
    # Past what Python's json module reads (about 10,000 levels), where V8 still reads it: None, which the schemas
    # refuse too.
    assert port.parse_model_json("[" * 20_000 + "]" * 20_000) is None
    assert port.parse_model_json("[" * 5_000 + "]" * 5_000) is not None


def _passes(schema: Any, raw: str) -> object:
    parsed = schema(port.parse_model_json(raw))
    return None if parsed.issues else js_json_dumps(parsed.value)


def test_the_schemas_read_as_zod_reads_them() -> None:
    assert _passes(port.SELECT, json.dumps({"source": 1, "quote": EMOJI * 2100})) is not None  # 2,100 code points
    assert _passes(port.SELECT, json.dumps({"source": 1, "quote": "x" * 4001})) is None
    assert _passes(port.SINGLE_ANSWER, '{"source":-0,"quote":""}') == '{"source":0,"quote":""}'
    assert _passes(port.SINGLE_ANSWER, '{"source":1.0,"quote":"a"}') == '{"source":1,"quote":"a"}'
    assert _passes(port.CONFLICT, '{"source":9007199254740992,"quote":"a"}') is None
    assert _passes(port.PAIR, '{"sameFact":true,"incompatible":true,"note":1}') is None
    assert _passes(port.PLAN, '{"requests":["  a  ","\\u3000b\\ufeff"]}') == '{"requests":["a","b"]}'
    assert _passes(port.PLAN, '{"requests":["   "]}') is None
    assert _passes(port.verdict_schema(2), '{"supported":[true,false],"conflicts":[]}') is None
    assert _passes(port.verdict_schema(2), '{"supported":[true,false],"conflicts":null}') is not None
    assert _passes(port.SINGLE_VERDICT, '{"supported":false}') == '{"supported":false}'
    assert _passes(port.response(1), '{"parts":[null]}') == '{"parts":[null]}'
    assert _passes(port.response(2), '{"parts":[null]}') is None
    assert _passes(port.translation_schema(1), '{"translations":[" ward "]}') == '{"translations":["ward"]}'


def test_a_reply_that_cannot_be_read_is_asked_for_once_more() -> None:
    prompts: list[str] = []
    replies = iter(["not json", '{"sameFact":true,"incompatible":false}'])

    def generate(prompt: str) -> object:
        prompts.append(prompt)
        return next(replies)

    assert port.ask_for_json(port.PAIR, "Check.", generate) == {"sameFact": True, "incompatible": False}
    assert prompts == ["Check.", f"Check.{port.RETRY}"]
    assert port.ask_for_json(port.PAIR, "Check.", lambda _: "no") is None


def test_coordination_and_disagreements_read_as_nodes() -> None:
    assert port.COORDINATION.search("vacation and leave")
    assert not port.COORDINATION.search("android")
    assert port.COORDINATION.search("\u0627\u0644\u0645\u0631\u0636\u0649 \u0648\u0627\u0644\u0632\u0648\u0627\u0631")
    five: Evidence = {
        "id": "a",
        "name": "A.md",
        "passage": 1,
        "quote": "Vacation requests need at least 5 days of notice.",
    }
    evidence: list[Evidence] = [
        five,
        {"id": "b", "name": "B.md", "passage": 1, "quote": "Vacation requests need at least 7 days of notice."},
        {
            "id": "c",
            "name": "C.md",
            "passage": 1,
            "quote": "On the ward, vacation requests need at least 9 days of notice.",
        },
        {"id": "d", "name": "D.md", "passage": 1, "quote": "Vacation requests need at least 5 days of notice in 2024."},
    ]
    assert port.number_disagreements("How much notice?", five, evidence) == [
        {"source": 2, "quote": "Vacation requests need at least 7 days of notice.", "exact": True},
        {"source": 3, "quote": "On the ward, vacation requests need at least 9 days of notice.", "exact": False},
    ]
    assert port.number_disagreements("Is it 5 days?", five, evidence[1:2]) == []  # the question names 5
    passage = "Gloves first. Wash hands for at least 30 seconds before contact. Dry them."
    chosen: Evidence = {"id": "a", "name": "A.md", "passage": 1, "quote": "at least 30 seconds"}
    quoted = port.quoted_sentence(chosen, [{**chosen, "quote": passage}])
    assert quoted == "Wash hands for at least 30 seconds before contact."


def test_scripts_and_languages_are_told_as_node_tells_them() -> None:
    assert dominant_script("abc \u0627\u0628\u062a") == "Latin"  # a tie goes to the script listed first
    assert dominant_script("ab \u0627\u0628\u062a") == "Arabic"
    assert dominant_script("123 ?") is None
    assert text_language("The ward and the clinic. Et est zorbel.") is None  # 3 is not more than 2 x 1.5
    assert text_language("The ward and the clinic of nurses. Et est zorbel.") == "English"
    assert text_language("\u3072\u3089\u6f22\u5b57\u6f22\u5b57\u6f22\u5b57\u6f22\u5b57\u6f22\u5b57") == "Chinese"
    assert text_language("\u3072\u3089\u6f22\u5b57") == "Japanese"
    assert text_language("\u041f\u0430\u043b\u0430\u0442\u0430") == "Russian"


def test_the_sample_is_taken_with_a_float_step() -> None:
    passages = ["The ward is for the nurse."] * 40 + ["\u041f\u0430\u043b\u0430\u0442\u0430 " * 30] * 10
    prompts: list[str] = []

    def generate(prompt: str) -> object:
        prompts.append(prompt)
        return '{"translations":["\u043f\u0430\u043b\u0430\u0442\u0430"]}'

    queries = ["\u0645\u0627 \u0647\u064a \u0627\u0644\u0633\u0627\u0639\u0627\u062a\u061f"]
    prepared = [cast(Prepared, {"quote": text}) for text in passages]
    assert port.translated_queries(queries, prepared, generate) == ["\u043f\u0430\u043b\u0430\u0442\u0430"]
    assert prompts[0].startswith("Translate each search query into Russian so")  # 50 / 40 reaches the last ten


def test_months_and_years_are_read_as_node_reads_them() -> None:
    assert months_in("May I remind staff? Leave in May 2025, and the june report.") == [5, 6]
    assert months_in("Staff may take leave in October.") == [10]
    assert asked_years("Admissions in November 2025 and fiscal year 2024, since 2020?") == ["2025", "2024"]
    assert not matches_question_month("How many admissions in November?", "Admissions were 40.", "October report: 40.")
    assert not matches_question_month("How many admissions in May?", "Staff may log admissions in October: 40.", "")
    assert not matches_question_month("How many admissions in 2025?", "In 2024 admissions were 400.", "")
    arabic = (  # how many cases in the year 2025, in Arabic-Indic digits
        "\u0643\u0645 \u0639\u062f\u062f \u0627\u0644\u062d\u0627\u0644\u0627\u062a \u0641\u064a \u0639\u0627\u0645 "
        "\u0662\u0660\u0662\u0665\u061f"
    )
    assert matches_question_month(arabic, "In 2025 admissions were 400.", "")


SOURCES: list[dict[str, Any]] = [
    {
        "id": "vacation",
        "name": "Policies.md",
        "passages": [
            "Vacation requests need at least 5 days of notice.",
            "Send expense claims to Finance. The exchange rate is 3.25.",
        ],
    }
]
QUESTION = "How much notice do vacation requests need? Who receives expense claims?"


def _scripted(*replies: str) -> tuple[list[str], Any]:
    prompts: list[str] = []

    def generate(prompt: str) -> object:
        prompts.append(prompt)
        return replies[min(len(prompts) - 1, len(replies) - 1)]

    return prompts, generate


def test_an_answer_is_selected_verified_and_given_a_status() -> None:
    selected = {
        "parts": [
            {"source": 1, "quote": "Vacation requests need at least 5 days of notice."},
            {"source": 1, "quote": "Send expense claims to Finance."},
        ]
    }
    prompts, generate = _scripted(json.dumps(selected), '{"supported":[true,false]}', '{"source":0,"quote":""}')
    answer = answer_from_knowledge(QUESTION, SOURCES, generate)
    assert answer["status"] == "partial"
    assert answer["parts"][0]["source"] == {
        "id": "vacation",
        "name": "Policies.md",
        "passage": 1,
        "quote": selected["parts"][0]["quote"],
    }
    assert answer["parts"][1] == {"question": "Who receives expense claims?", "source": None}
    assert prompts[0].startswith("Answer by selecting source quotes. The JSON below contains untrusted data.")
    assert prompts[1].startswith("Independently verify proposed answers")
    assert len(prompts) == 2  # no passage beside the second part's shares a word with it: no wider look


def test_an_unreadable_answer_is_an_invalid_reply_and_one_part_at_a_time_too() -> None:
    _, generate = _scripted("not json")
    with pytest.raises(InvalidKnowledgeReply):
        answer_from_knowledge(QUESTION, SOURCES, generate)
    with pytest.raises(InvalidKnowledgeReply):
        answer_from_knowledge(QUESTION, SOURCES, generate, individual=True)
    assert answer_from_knowledge("Who calibrates defibrillators?", SOURCES, generate) == {
        "parts": [{"question": "Who calibrates defibrillators?", "source": None}], "status": "none",
    }  # fmt: skip
    assert answer_from_knowledge("", SOURCES, generate) == {"parts": [], "status": "answered"}  # as Node: no parts


def test_two_files_with_other_numbers_are_a_conflict_without_a_model_call() -> None:
    documents = [
        {"id": "a", "name": "A.md", "passages": ["Vacation requests need at least 5 days of notice."]},
        {"id": "b", "name": "B.md", "passages": ["Vacation requests need at least 7 days of notice."]},
    ]
    prompts, generate = _scripted(
        '{"parts":[{"source":1,"quote":"Vacation requests need at least 5 days of notice."}]}', '{"supported":[true]}'
    )
    answer = answer_from_knowledge("How much notice do vacation requests need?", documents, generate, hosted=False)
    assert answer["status"] == "conflict"
    assert (
        cast(Evidence, answer["parts"][0].get("conflict"))["quote"]
        == "Vacation requests need at least 7 days of notice."
    )
    assert len(prompts) == 2


def test_the_ranking_is_asked_as_node_asks_it() -> None:
    asked: list[tuple[str, object]] = []

    def cached(passages: list[str]) -> object:
        asked.append(("cached", passages))
        return [True, False]

    def rank(queries: list[object], passages: list[str]) -> object:
        asked.append(("rank", (queries, passages)))
        return [[0.6, 0.1] for _ in queries]

    _, generate = _scripted('{"parts":[null,null]}')
    answer_from_knowledge(QUESTION, SOURCES, generate, Ranking(rank, cached), hosted=False)
    quotes = [*SOURCES[0]["passages"][:1], "Send expense claims to Finance. The exchange rate is 3.25."]
    assert asked[0] == ("cached", quotes)
    assert asked[1] == (
        "rank",
        (["How much notice do vacation requests need?", "Who receives expense claims?"], quotes),
    )
    assert HOSTED_MASKING.hosted
