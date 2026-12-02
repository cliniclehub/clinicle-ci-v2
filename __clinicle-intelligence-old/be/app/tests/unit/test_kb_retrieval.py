"""The answer trace's retrieval stage (knowledgebase/retrieval.py `retrieval_trace`) on small hand-made traces, each
expected value what Node's answerFromKnowledge showed its `rank` shadow for the same question, documents, model replies
and similarity rows. The crosslang parity test runs both over more than 5,000 traced answers."""

from __future__ import annotations

from typing import Final

import pytest

from clinicle_app.core.jscompat import js_json_dumps
from clinicle_app.knowledgebase.ranking import Evidence
from clinicle_app.knowledgebase.retrieval import REFER_BACK, RetrievalTrace, retrieval_trace

JUST_UNDER: Final = 0.48999999999999994
LEAVE: Final = [{"id": "leave", "name": "Leave.md", "passages": [
    "Vacation requests need 5 days of notice.", "Sick leave needs a medical certificate after 3 days.",
    "Notice is given to the manager.",
]}]  # fmt: skip
FINANCE: Final = [{"id": "fin", "name": "Finance.md", "passages": [
    "Expense claims are handled by Finance within 30 days.", "Hotel stays are reimbursed up to 150 USD per night.",
    "Hotel stays abroad go through the travel desk.",
]}]  # fmt: skip
HYGIENE: Final = [{"id": "hy", "name": "Hygiene.md", "passages": [
    "Soap is kept beside every sink.", "Handwashing with soap and water takes 40 seconds.",
    "Gloves are changed between patients.",
]}]  # fmt: skip
EDITIONS: Final = [
    {"id": "l2024", "name": "Leave policy 2024.md", "passages": ["Vacation requests need 5 days of notice."]},
    {"id": "l2026", "name": "Leave policy 2026.md", "passages": ["Vacation requests need 10 days of notice."]},
    {"id": "parking", "name": "Parking.md", "passages": ["Parking permits are issued by Facilities."]},
]
WARDS: Final = [
    {"id": f"w{file}", "name": f"Ward {file}.md", "passages": [f"Ward note {file}-{i} about linen." for i in range(50)]}
    for file in range(2)
]
# "How long does washing the hands take?", in Arabic; its translation is in the files' language.
ARABIC: Final = (
    "\u0643\u0645 \u062a\u0633\u062a\u063a\u0631\u0642 \u0645\u062f\u0629 \u063a\u0633\u0644 "
    "\u0627\u0644\u064a\u062f\u064a\u0646\u061f"
)
TRANSLATION: Final = "How long does handwashing with soap and water take?"
NOTICE: Final = "How much notice do vacation requests need?"


def _hit(documents: list[dict[str, object]], passage: int) -> Evidence:
    document = documents[0] if len(documents) == 1 else next(d for d in documents if d["id"] == f"w{passage // 100}")
    quotes = document["passages"]
    assert isinstance(quotes, list)
    number = passage % 100
    return {"id": str(document["id"]), "name": str(document["name"]), "passage": number, "quote": quotes[number - 1]}


def _leave(passage: int) -> Evidence:
    return _hit(LEAVE, passage)


def _trace(
    question: str,
    documents: list[dict[str, object]],
    parts: list[str],
    *,
    hosted: bool = True,
    translated: list[object] | None = None,
    cached: object = None,
    ranked: object = None,
    ranking: bool = False,
    follow_ups: tuple[int, ...] = (),
) -> RetrievalTrace:
    return retrieval_trace(question, documents, hosted, parts, translated, cached, ranked, ranking, list(follow_ups))


def test_the_output_keys_are_nodes_in_order() -> None:
    found = _trace(NOTICE, LEAVE, [NOTICE])
    assert list(found) == [
        "superseded", "hasEvidence", "requests", "lexical", "pool", "rankQueries", "rows", "followUps", "questionParts",
    ]  # fmt: skip
    assert js_json_dumps(found["requests"]) == f'[{{"question":"{NOTICE}","query":"{NOTICE}"}}]'


def test_a_later_part_that_refers_back_is_searched_with_half_the_first_parts_scores() -> None:
    later = "Is it the same for sick leave?"
    found = _trace(f"{NOTICE} {later}", LEAVE, [NOTICE, later])
    assert found["requests"] == [
        {"question": NOTICE, "query": NOTICE},
        {"question": later, "query": f"{later} ({NOTICE})", "context": NOTICE},
    ]
    assert found["lexical"] == [[5.961658506023452, 0, 0], [2.980829253011726, 3.636294361119891, 0]]
    assert found["rows"] == [[_leave(1)], [_leave(2), _leave(1)]]
    assert found["rankQueries"] is None
    assert found["pool"] == [0, 1, 2]


def test_the_first_part_never_gets_a_context() -> None:
    question = "Is it given to the manager?"
    found = _trace(question, LEAVE, [question], follow_ups=(0,))
    assert found["requests"] == [{"question": question, "query": question}]
    assert found["lexical"] == [[0, 0, 3.386294361119891]]
    assert found["rows"] == [[_leave(3)]]
    assert found["followUps"] == [[]]


@pytest.mark.parametrize(
    ("later", "context", "second"),
    [
        ("and hotel stays?", True, [2.539720770839918, 2.5753641449035616, 2.5753641449035616]),
        ("and hotel stays abroad?", False, [0, 2.5753641449035616, 4.268511325463507]),
    ],
)
def test_a_later_part_of_fewer_than_three_terms_is_elliptical(later: str, context: bool, second: list[float]) -> None:
    first = "Who handles expense claims"
    found = _trace(f"{first} {later}", FINANCE, [first, later], hosted=False, follow_ups=(0, 1))
    asked = {"question": later, "query": f"{later} ({first})", "context": first}
    assert found["requests"][1] == (asked if context else {"question": later, "query": later})
    assert found["lexical"] == [[5.079441541679836, 0, 0], second]
    later_rows = [2, 3, 1] if context else [3, 2]
    assert found["rows"] == [[_hit(FINANCE, 1)], [_hit(FINANCE, passage) for passage in later_rows]]
    assert found["followUps"] == [[], []]


def test_a_hole_in_a_parts_own_row_is_undefined_not_zero() -> None:
    """Math.max(undefined, 0.9) is NaN, below the gate: the translation's closeness does not count where the part's own
    row has no value."""
    found = _trace(
        ARABIC, HYGIENE, [ARABIC], translated=[TRANSLATION], ranked=[[], [0.9, 0.9, 0.9]], ranking=True, follow_ups=(0,)
    )
    assert found["hasEvidence"] is False
    assert found["lexical"] == [[0, 4.673976433571672, 0]]
    assert found["rows"] == [[_hit(HYGIENE, 2)]]
    assert found["followUps"] == [[_hit(HYGIENE, 1)]]


def test_the_rank_queries_carry_the_translations() -> None:
    found = _trace(ARABIC, HYGIENE, [ARABIC], translated=[TRANSLATION], ranked=[[], [0.9, 0.9, 0.9]], ranking=True)
    assert found["rankQueries"] == [ARABIC, TRANSLATION]
    assert found["requests"] == [{"question": ARABIC, "query": ARABIC}]


def test_a_missing_translation_row_leaves_the_parts_own() -> None:
    found = _trace(
        ARABIC, HYGIENE, [ARABIC], translated=[TRANSLATION], ranked=[[0.1, 0.1, 0.9]], ranking=True, follow_ups=(0,)
    )
    assert found["rows"] == [[_hit(HYGIENE, 3), _hit(HYGIENE, 2)]]
    assert found["followUps"] == [[_hit(HYGIENE, 1)]]


def test_a_follow_up_finds_a_neighbour_by_the_translations_words() -> None:
    """The passage before the hit shares only "soap" with the translation, and none of the Arabic question's words."""
    found = _trace(ARABIC, HYGIENE, [ARABIC], translated=[TRANSLATION], follow_ups=(0,))
    assert found["rankQueries"] is None
    assert found["rows"] == [[_hit(HYGIENE, 2)]]
    assert found["followUps"] == [[_hit(HYGIENE, 1)]]


@pytest.mark.parametrize(
    ("hosted", "context"),
    [
        (True, "What notice do vacation requests need for [EMAIL]?"),
        (False, "What notice do vacation requests need for jane.doe@example.com?"),
    ],
)
def test_the_context_is_masked_and_the_query_is_not(hosted: bool, context: str) -> None:
    first, later = "What notice do vacation requests need for jane.doe@example.com?", "Is it 5 days?"
    found = _trace(f"{first} {later}", LEAVE, [first, later], hosted=hosted, follow_ups=(0, 1))
    assert found["requests"][1] == {"question": later, "query": f"{later} ({first})", "context": context}
    assert found["lexical"] == [[5.961658506023452, 0, 0], [5.961658506023452, 1.2876820724517808, 0]]
    assert found["rows"] == [[_leave(1)], [_leave(1), _leave(2)]]
    assert found["followUps"] == [[_leave(2)], [_leave(3)]]


@pytest.mark.parametrize(
    ("row", "taken", "next_"),
    [([0.1, 0.49, JUST_UNDER], 2, 3), ([0.1, JUST_UNDER, 0.49], 3, 2)],
)
def test_a_passage_found_by_meaning_alone_needs_049(row: list[float], taken: int, next_: int) -> None:
    found = _trace(NOTICE, LEAVE, [NOTICE], cached=[False] * 3, ranked=[row], ranking=True, follow_ups=(0,))
    assert found["rankQueries"] == [NOTICE]
    assert found["rows"] == [[_leave(1), _leave(taken)]]
    assert found["followUps"] == [[_leave(next_)]]


def test_without_evidence_the_parts_are_the_questions_own() -> None:
    """Node does not plan a question with no evidence; what it searched are questionParts, which the port computes."""
    question = "What is on the cafeteria menu? And on Fridays?"
    parts = ["What is on the cafeteria menu?", "And on Fridays?"]
    found = _trace(question, LEAVE, ["(not planned)"], ranked=[[0.2, 0.3, 0.4], [0.5, 0.6, 0.7]], ranking=True)
    assert found["hasEvidence"] is False
    assert found["questionParts"] == parts
    assert found["requests"] == [
        {"question": parts[0], "query": parts[0]},
        {"question": parts[1], "query": f"{parts[1]} ({parts[0]})", "context": parts[0]},
    ]
    assert found["lexical"] == [[0, 0, 0], [0, 0, 0]]
    assert found["rankQueries"] == [parts[0], f"{parts[1]} ({parts[0]})"]
    assert found["rows"] == [[], [_leave(3)]]
    assert found["followUps"] == []


def test_a_question_with_no_parts_ranks_nothing() -> None:
    found = _trace("   ", LEAVE, [], ranked=None, ranking=True)
    assert found["questionParts"] == []
    assert (found["requests"], found["lexical"], found["pool"], found["rankQueries"], found["rows"]) == (
        [],
        [],
        [],
        None,
        [],
    )


@pytest.mark.parametrize(
    ("question", "superseded", "lexical", "rows"),
    [
        ("How many days of notice do vacation requests need?", ["l2024"], [[7.027325540540822, 0]], ["l2026"]),
        (
            "How many days of notice did vacation requests need under the 2024 policy?",
            [], [[6.438410362258904, 6.438410362258904, 0]], ["l2024", "l2026"],
        ),
    ],
)  # fmt: skip
def test_a_superseded_edition_is_left_out_unless_named(
    question: str, superseded: list[str], lexical: list[list[float]], rows: list[str]
) -> None:
    found = _trace(question, EDITIONS, [question], follow_ups=(0,))
    assert found["superseded"] == superseded
    assert found["lexical"] == lexical
    assert [hit["id"] for hit in found["rows"][0]] == rows
    assert found["followUps"] == [[]]


def test_a_cached_passage_joins_a_pool_cut_at_96() -> None:
    question = "Which ward note 1-7 about linen?"
    found = _trace(
        question, WARDS, [question], cached=[index == 47 for index in range(100)], ranking=True, follow_ups=(0,)
    )
    assert found["pool"] == [*range(46), 47, *range(50, 100)]
    assert found["rankQueries"] == [question]
    assert found["rows"] == [[_hit(WARDS, 108), _hit(WARDS, 8), _hit(WARDS, 101)]]
    assert found["followUps"] == [[_hit(WARDS, 107), _hit(WARDS, 109), _hit(WARDS, 7)]]
    without = _trace(question, WARDS, [question], cached=None, ranking=True)
    assert without["pool"] == [*range(46), *range(50, 100)]


@pytest.mark.parametrize(
    ("part", "refers"),
    [
        ("Is it the same?", True), ("What about THEM?", True), ("tho\u017fe rules", True),
        ("\u017fame for children", True),
        ("it\u00e1 x", True), ("\u00e9that x", True), ("itself", False), ("items", False), ("\u0130t is", False),
        ("\u212aits", False), ("\u017fit", False), ("it\u017f", True), ("it\u212a", False), ("\u0131t", False),
    ],
)  # fmt: skip
def test_refer_back_words_are_ascii_bounded_and_case_folded_as_in_node(part: str, refers: bool) -> None:
    """JS's \\b is ASCII (an accented letter beside "it" is a boundary) but for U+017F and U+212A, which the i and u
    flags fold to s and k, so they are word characters too; capital dotted I and dotless i do not fold to i."""
    assert (REFER_BACK.search(part) is not None) is refers
