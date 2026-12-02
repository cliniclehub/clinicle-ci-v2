"""The Python Knowledge Base lexical ranking (knowledgebase/ranking.py, language.py, chiefrouter/passages.py) against the
Node server's own (kb_rank_driver.ts), byte for byte by `js_json_dumps` against `JSON.stringify`: each library's
prepared passages (tokens, quotes, passage numbers) and passage texts in both maskings, its editions and newer editions;
for 10,000 seeded questions and Node's tests' own, half of each masking: terms, questionParts, the superseded
documents, lexical scores (over the passages left once superseded editions are out, as answerFromKnowledge ranks
them), retrieve with and without similarities, followUpEvidence, rankingPool, strongest, the brief, subjectOf and the
Data Room search; then retrieve, followUpEvidence, rankingPool and strongest on given scores, stem, terms,
questionParts and asciiDigits over texts and tokens, documentEdition, compareVersions, newer, newerEditions and
supersededDocuments over names, briefs and searches over hand-made libraries, and subjectOf.

The driver also runs createDataRoomSync's own search over an index of each search case's documents and checks it
against the search core the port mirrors. kb_rank_corpus.py says what the inputs hold; the last test checks that Node's
answers show each path ran. Python prepares each library once per masking for the per-question functions (as Node's
cache does); the brief and the search prepare it again on every call, as the port does, in a pool of processes.
"""

from __future__ import annotations

import itertools
import json
import os
import subprocess
import tempfile
from collections import Counter
from collections.abc import Callable, Sequence
from concurrent.futures import ProcessPoolExecutor
from pathlib import Path
from typing import cast

import pytest

from clinicle_app.chiefrouter.passages import PASSAGES_MARKER, passages_for_brief, subject_of
from clinicle_app.core.jscompat import UNDEFINED, js_json_dumps, js_len, js_string_to_number
from clinicle_app.knowledgebase.language import ascii_digits
from clinicle_app.knowledgebase.ranking import (
    STOP_WORDS,
    Prepared,
    compare_versions,
    data_room_search,
    document_edition,
    follow_up_evidence,
    knowledge_passage_texts,
    lexical_scores,
    masking_for,
    newer,
    newer_editions,
    question_parts,
    ranking_pool,
    retrieve,
    searchable_passages,
    stem,
    strongest,
    superseded_documents,
    terms,
)

from ..contract.launcher import node_24
from .kb_rank_corpus import JUST_UNDER, SEEDED_QUESTIONS, Row, request

pytestmark = pytest.mark.crosslang

DRIVER = Path(__file__).with_name("kb_rank_driver.ts")
SHOWN = 5
SPARSE_OVER = 120
WORKERS = max(1, min(10, (os.cpu_count() or 2) - 2))


def _shown(call: Callable[[], object]) -> str:
    """The answer as Node's JSON.stringify writes it ("undefined" for undefined); a crash is an answer too."""
    try:
        shown = js_json_dumps(call())
        return "undefined" if shown is None else shown
    except Exception as error:
        return f"threw {type(error).__name__}: {error}"


def _prepared(passage: Prepared) -> Row:
    return {**passage, "tokens": list(passage["tokens"]), "titleTokens": list(passage["titleTokens"])}


def _scores(row: Sequence[float]) -> object:
    if len(row) <= SPARSE_OVER:
        return row
    return [len(row), [[index, score] for index, score in enumerate(row) if score != 0]]


def _limit(value: float | None) -> float:
    """`limit ?? undefined`: retrieve's and followUpEvidence's default."""
    return 3 if value is None else value


def _holes(row: list[float | None] | None) -> list[object] | None:
    """null in the case is an undefined entry in Node (the driver's `optional`)."""
    return None if row is None else [UNDEFINED if value is None else value for value in row]


def _strongest(first: list[object] | None, second: list[object] | None) -> object:
    """The port answers undefined with None."""
    found = strongest(first, second)
    return UNDEFINED if found is None else found


def _libraries(libraries: list[list[Row]]) -> list[list[list[Prepared]]]:
    """Each library's prepared passages, [local, hosted]."""
    return [
        [searchable_passages(documents, masking_for(hosted)) for hosted in (False, True)] for documents in libraries
    ]


def _question(case: Row, documents: list[Row], prepared: list[list[Prepared]]) -> dict[str, str]:
    question, hosted = case["question"], case["hosted"]
    masking = masking_for(hosted)
    superseded: list[str] = []
    out: dict[str, str] = {}

    def gone() -> list[str]:
        superseded[:] = superseded_documents(documents, question)
        return superseded

    out["terms"] = _shown(lambda: terms(question))
    out["parts"] = _shown(lambda: question_parts(question))
    out["superseded"] = _shown(gone)
    left = set(superseded)
    # searchablePassages(documents without the superseded): each document's passages are its own, so this is the
    # library's prepared passages without theirs.
    candidates = [passage for passage in prepared[hosted] if passage["id"] not in left]
    semantic = case["semantic"]
    try:
        lexical = lexical_scores(question, candidates, masking)
        evidence = retrieve(lexical, candidates, semantic, _limit(case["limit"]))
        rows = [lexical, *(lexical_scores(other, candidates, masking) for other in case["rows"])]
    except Exception as error:
        return {**out, "lexical": f"threw {type(error).__name__}: {error}"}
    out["lexical"] = _shown(lambda: _scores(lexical))
    out["rows"] = _shown(lambda: [_scores(row) for row in rows[1:]])
    out["evidence"] = _shown(lambda: evidence)
    wanted = set(terms(masking.text(f"{question} {case['extra']}")))
    out["more"] = _shown(
        lambda: follow_up_evidence(lexical, candidates, semantic, evidence, wanted, _limit(case["followLimit"]))
    )
    cached = None if case["cached"] is None else case["cached"][: len(candidates)]
    out["pool"] = _shown(lambda: ranking_pool(rows, candidates, cached))
    if case["second"] is not None:
        out["strongest"] = _shown(lambda: _strongest(semantic, case["second"]))
    if case["full"]:
        out["brief"] = _shown(lambda: passages_for_brief(question, documents, hosted))
        brief = "" if out["brief"].startswith("threw") else cast(str, json.loads(out["brief"]))
        out["subject"] = _shown(lambda: subject_of(f"{question}{brief}"))
        out["search"] = _shown(lambda: data_room_search(question, documents, hosted, case["limit"]))
    return out


def _questions(libraries: list[list[Row]], cases: list[Row]) -> list[dict[str, str]]:
    """One worker's share: its libraries prepared once, then each question."""
    used = sorted({case["library"] for case in cases})
    prepared = dict(zip(used, _libraries([libraries[index] for index in used]), strict=True))
    return [_question(case, libraries[case["library"]], prepared[case["library"]]) for case in cases]


def _edition_set(documents: list[Row], questions: list[str]) -> Row:
    with_passages = [{**document, "passages": []} for document in documents]
    return {
        "newer": [[key, value] for key, value in newer_editions(documents).items()],
        "superseded": [superseded_documents(with_passages, question) for question in questions],
    }


def _newer(left: str, right: str) -> bool | None:
    first, second = document_edition(left), document_edition(right)
    return newer(first, second) if first and second else None


def _python_answers(corpus: Row, pool: ProcessPoolExecutor) -> Row:
    libraries = corpus["libraries"]
    questions = corpus["questions"]
    share = -(-len(questions) // (WORKERS * 4))
    chunks = [questions[start : start + share] for start in range(0, len(questions), share)]
    pending = [pool.submit(_questions, libraries, chunk) for chunk in chunks]
    prepared = _libraries(libraries)
    of = lambda library, hosted: prepared[library][hosted]  # noqa: E731
    fit = lambda values, library, hosted: values[: len(of(library, hosted))]  # noqa: E731
    answers: Row = {
        "stopWords": sorted(STOP_WORDS),
        "marker": PASSAGES_MARKER,
        "libraries": [
            {
                "local": {"prepared": _shown(lambda i=i: [_prepared(p) for p in prepared[i][0]]),
                          "texts": _shown(lambda d=documents: knowledge_passage_texts(d, False))},
                "hosted": {"prepared": _shown(lambda i=i: [_prepared(p) for p in prepared[i][1]]),
                           "texts": _shown(lambda d=documents: knowledge_passage_texts(d, True))},
                "editions": _shown(lambda d=documents: [document_edition(document["name"]) for document in d]),
                "newer": _shown(lambda d=documents: [[key, value] for key, value in newer_editions(d).items()]),
            }
            for i, documents in enumerate(libraries)
        ],
        "retrievals": [
            _shown(lambda c=c: retrieve(fit(c["lexical"], c["library"], c["hosted"]), of(c["library"], c["hosted"]), c["semantic"], _limit(c["limit"])))
            for c in corpus["retrievals"]
        ],
        "followUps": [
            _shown(lambda c=c: follow_up_evidence(fit(c["lexical"], c["library"], c["hosted"]), of(c["library"], c["hosted"]),
                                                  c["semantic"], c["tried"], set(c["wanted"]), _limit(c["limit"])))
            for c in corpus["followUps"]
        ],
        "pools": [
            _shown(lambda c=c: ranking_pool([fit(row, c["library"], c["hosted"]) for row in c["rows"]], of(c["library"], c["hosted"]),
                                            None if c["cached"] is None else fit(c["cached"], c["library"], c["hosted"])))
            for c in corpus["pools"]
        ],
        "strongest": [_shown(lambda pair=pair: _strongest(_holes(pair[0]), _holes(pair[1]))) for pair in corpus["strongest"]],
        "texts": [_shown(lambda t=t: {"terms": terms(t), "parts": question_parts(t), "digits": ascii_digits(t)}) for t in corpus["texts"]],
        "tokens": [_shown(lambda t=t: stem(t)) for t in corpus["tokens"]],
        "names": [_shown(lambda n=n: document_edition(n)) for n in corpus["names"]],
        "versions": [
            _shown(lambda p=p: compare_versions([js_string_to_number(x) for x in p[0]], [js_string_to_number(x) for x in p[1]]))
            for p in corpus["versions"]
        ],
        "pairs": [_shown(lambda p=p: _newer(p[0], p[1])) for p in corpus["pairs"]],
        "editionSets": [_shown(lambda s=s: _edition_set(s["documents"], s["questions"])) for s in corpus["editionSets"]],
        "briefs": [_shown(lambda c=c: passages_for_brief(c["question"], c["documents"], c["hosted"])) for c in corpus["briefs"]],
        "searches": [_shown(lambda c=c: data_room_search(c["query"], c["documents"], c["hosted"], c["limit"])) for c in corpus["searches"]],
        "subjects": [_shown(lambda t=t: subject_of(t)) for t in corpus["subjects"]],
    }  # fmt: skip
    answers["questions"] = [answer for future in pending for answer in future.result()]
    return answers


@pytest.fixture(scope="module")
def corpus() -> tuple[Row, list[str], list[str]]:
    return request()


@pytest.fixture(scope="module")
def answers(corpus: tuple[Row, list[str], list[str]]) -> tuple[Row, Row]:
    """Node's answers and the port's. Node reads the cases from a file and writes to one, so it works through them
    while Python does."""
    node, reason = node_24()
    if node is None:
        pytest.skip(reason)
    cases = corpus[0]
    with tempfile.TemporaryDirectory(prefix="omb-kb-rank-home-") as home:
        env = {"HOME": home, "OMB_DATA_DIR": home, "PATH": str(Path(node).parent)}
        if "TZ" in os.environ:
            env["TZ"] = os.environ["TZ"]
        folder = Path(home)
        (folder / "request.json").write_text(json.dumps(cases, ensure_ascii=True), "ascii")
        with (
            (folder / "request.json").open("rb") as stdin,
            (folder / "out").open("wb") as stdout,
            (folder / "err").open("wb") as stderr,
            ProcessPoolExecutor(WORKERS) as pool,
        ):
            process = subprocess.Popen(
                [node, "--experimental-strip-types", "--no-warnings", str(DRIVER)],
                stdin=stdin, stdout=stdout, stderr=stderr, env=env, cwd=DRIVER.parent,
            )  # fmt: skip
            try:
                python = _python_answers(cases, pool)
                returncode = process.wait(timeout=900)
            finally:
                if process.poll() is None:
                    process.kill()
                    process.wait()
        assert returncode == 0, (folder / "err").read_text("utf-8")[-3000:]
        node_answers = cast(Row, json.loads((folder / "out").read_text("utf-8")))
    node_answers["stopWords"] = sorted(node_answers["stopWords"])
    node_answers["tokens"] = [js_json_dumps(token) for token in node_answers["tokens"]]
    node_answers["subjects"] = [js_json_dumps(subject) for subject in node_answers["subjects"]]
    node_answers["pairs"] = [js_json_dumps(pair) for pair in node_answers["pairs"]]
    return node_answers, python


def _cut(text: str, around: int = 0, width: int = 240) -> str:
    start = max(0, around - width // 2)
    shown = repr(text[start : start + width])
    return f"{'...' if start else ''}{shown}{'...' if start + width < len(text) else ''} ({len(text)} code points)"


def _difference(node: str, python: str) -> str:
    """Where two answers part, cut around their first differing character."""
    first = next(
        (index for index, (left, right) in enumerate(zip(node, python, strict=False)) if left != right),
        min(len(node), len(python)),
    )
    return f", from character {first}:\n  node:   {_cut(node, first)}\n  python: {_cut(python, first)}"


def _compare(what: str, inputs: Sequence[str], node: Sequence[str], python: Sequence[str]) -> int:
    assert len(node) == len(python) == len(inputs), (what, len(node), len(python), len(inputs))
    wrong = [index for index, (left, right) in enumerate(zip(node, python, strict=True)) if left != right]
    lines = [f"{len(wrong)} of {len(inputs)} {what} differ"]
    for index in wrong[:SHOWN]:
        lines.append(f"- input {index}: {inputs[index]}" + _difference(node[index], python[index]))
    assert not wrong, "\n".join(lines)
    return len(inputs)


def _case(case: Row) -> str:
    shown = {
        key: value for key, value in case.items() if key not in ("semantic", "cached", "second", "lexical", "rows")
    }
    for key in ("semantic", "cached", "second", "lexical"):
        if case.get(key) is not None:
            shown[key] = f"{len(case[key])} values, first {case[key][:8]}"
    if "rows" in case:
        shown["rows"] = (
            case["rows"] if all(isinstance(row, str) for row in case["rows"]) else f"{len(case['rows'])} rows"
        )
    return _cut(json.dumps(shown, ensure_ascii=False), width=600)


def test_the_stop_words_and_the_marker_are_nodes(answers: tuple[Row, Row]) -> None:
    node, python = answers
    assert python["stopWords"] == node["stopWords"]
    assert python["marker"] == node["marker"]


def test_each_library_is_prepared_alike_in_both_maskings(
    corpus: tuple[Row, list[str], list[str]], answers: tuple[Row, Row]
) -> None:
    cases, kinds, _ = corpus
    node, python = answers
    for field in ("editions", "newer"):
        _compare(
            f"libraries' {field}",
            kinds,
            [row[field] for row in node["libraries"]],
            [row[field] for row in python["libraries"]],
        )
    for masking in ("local", "hosted"):
        for field in ("prepared", "texts"):
            _compare(
                f"libraries' {masking} {field}", [f"{kind} ({len(cases['libraries'][index])} files)" for index, kind in enumerate(kinds)],
                [row[masking][field] for row in node["libraries"]], [row[masking][field] for row in python["libraries"]],
            )  # fmt: skip


@pytest.mark.parametrize(
    "field",
    [
        "terms",
        "parts",
        "superseded",
        "lexical",
        "rows",
        "evidence",
        "more",
        "pool",
        "strongest",
        "brief",
        "subject",
        "search",
    ],
)
def test_every_question_is_ranked_alike(
    field: str, corpus: tuple[Row, list[str], list[str]], answers: tuple[Row, Row]
) -> None:
    cases = corpus[0]["questions"]
    node, python = answers
    picked = [index for index, answer in enumerate(node["questions"]) if field in answer]
    assert len(picked) > 50, field
    _compare(
        f"questions' {field}", [_case(cases[index]) for index in picked],
        [node["questions"][index][field] for index in picked],
        [python["questions"][index].get(field, "(missing)") for index in picked],
    )  # fmt: skip


@pytest.mark.parametrize("field", ["retrievals", "followUps", "pools", "strongest"])
def test_given_scores_rank_alike(
    field: str, corpus: tuple[Row, list[str], list[str]], answers: tuple[Row, Row]
) -> None:
    _compare(
        field,
        [_case(case) if isinstance(case, dict) else repr(case) for case in corpus[0][field]],
        answers[0][field],
        answers[1][field],
    )


@pytest.mark.parametrize("field", ["texts", "tokens", "names", "versions", "pairs", "editionSets", "subjects"])
def test_words_and_editions_are_read_alike(
    field: str, corpus: tuple[Row, list[str], list[str]], answers: tuple[Row, Row]
) -> None:
    inputs = [_cut(json.dumps(case, ensure_ascii=False), width=300) for case in corpus[0][field]]
    _compare(field, inputs, answers[0][field], answers[1][field])


@pytest.mark.parametrize("field", ["briefs", "searches"])
def test_hand_made_briefs_and_searches_are_alike(
    field: str, corpus: tuple[Row, list[str], list[str]], answers: tuple[Row, Row]
) -> None:
    inputs = [_cut(json.dumps(case, ensure_ascii=False), width=400) for case in corpus[0][field]]
    _compare(field, inputs, answers[0][field], answers[1][field])


def test_the_search_core_is_what_data_room_sync_searches(answers: tuple[Row, Row]) -> None:
    sync = answers[0]["sync"]
    assert sync["checked"] > 8_000
    assert not sync["parted"], sync["parted"]


def _evidence_keys(answer: str) -> list[tuple[str, int]]:
    return [(hit["id"], hit["passage"]) for hit in json.loads(answer)]


def _full_scores(answer: str) -> list[float]:
    shown = json.loads(answer)
    if (
        shown
        and isinstance(shown[-1], list)
        and len(shown) == 2
        and isinstance(shown[0], int)
        and shown[0] > SPARSE_OVER
    ):
        full = [0.0] * shown[0]
        for index, score in shown[1]:
            full[index] = score
        return full
    return cast(list[float], shown)


def test_the_corpus_is_big_and_varied_enough(
    corpus: tuple[Row, list[str], list[str]], answers: tuple[Row, Row]
) -> None:
    cases, kinds, question_kinds = corpus
    node = answers[0]
    questions = cases["questions"]
    seeded = [index for index, kind in enumerate(question_kinds) if kind == "seeded"]
    assert len(seeded) >= SEEDED_QUESTIONS
    hosted = Counter(questions[index]["hosted"] for index in seeded)
    assert min(hosted.values()) >= SEEDED_QUESTIONS // 2, hosted
    prepared = {
        (index, masking): [(p["id"], p["passage"]) for p in json.loads(row[masking]["prepared"])]
        for index, row in enumerate(node["libraries"]) for masking in ("local", "hosted")
    }  # fmt: skip
    found: Counter[str] = Counter()
    for index, row in enumerate(node["libraries"]):
        if row["local"]["prepared"] != row["hosted"]["prepared"]:
            found["library whose maskings differ"] += 1
        for masking in ("local", "hosted"):
            numbers = prepared[index, masking]
            if any(a == b and n + 1 != m for (a, n), (b, m) in itertools.pairwise(numbers)):
                found["prepared passages with a numbering gap"] += 1
        if row["newer"] != "[]":
            found["library with newer editions"] += 1
        if "null" in row["editions"].replace('"version":[]', ""):
            found["library with an edition read as Infinity or none"] += 1
    library_sizes = {index: len(prepared[index, "hosted"]) for index in range(len(kinds))}
    for case, answer in zip(questions, node["questions"], strict=True):
        unique = len(set(json.loads(answer["terms"])))
        found["question of more than 40 terms"] += unique > 40
        found["question of one or two terms"] += 1 <= unique <= 2
        found["question of no terms"] += unique == 0
        found["question with superseded editions"] += answer["superseded"] != "[]"
        found["question with more than one part"] += len(json.loads(answer["parts"])) > 1
        lexical = _full_scores(answer["lexical"])
        positive = sorted((score for score in lexical if score > 0), reverse=True)
        found["question with a lexical hit"] += bool(positive)
        found["question whose best two scores tie"] += len(positive) > 1 and positive[0] == positive[1]
        found["question over more than 3,000 passages with hits"] += len(lexical) > 3_000 and bool(positive)
        evidence = _evidence_keys(answer["evidence"])
        found["question with evidence"] += bool(evidence)
        if case["semantic"] is not None:
            superseded = set(json.loads(answer["superseded"]))
            keys = [
                key
                for key in prepared[case["library"], "hosted" if case["hosted"] else "local"]
                if key[0] not in superseded
            ]
            semantic = case["semantic"]
            meaning_only = [
                i for i in range(min(len(keys), len(semantic), len(lexical))) if lexical[i] == 0 and semantic[i] >= 0.49
            ]
            found["question with two or more meaning-only candidates"] += (
                len(meaning_only) > 1 and (case["limit"] or 3) > 1
            )
            found["evidence with a meaning-only passage"] += any(keys[i] in evidence for i in meaning_only)
            found["meaning-only passage at exactly 0.49 taken"] += any(
                keys[i] in evidence and semantic[i] == 0.49 for i in meaning_only
            )
            near = [
                i
                for i in range(min(len(keys), len(semantic), len(lexical)))
                if lexical[i] == 0 and semantic[i] == JUST_UNDER
            ]
            found["passage just under 0.49 left out"] += bool(near) and not any(keys[i] in evidence for i in near)
            found["question with ragged similarities"] += len(semantic) < len(keys)
        found["question with follow-up evidence"] += answer["more"] != "[]"
        pool = json.loads(answer["pool"])
        found["pool cut at 96 of more"] += (
            library_sizes[case["library"]] > 96 and len(pool) >= 96 and len(pool) < len(lexical)
        )
        if "strongest" in answer:
            found["strongest with a ragged second row"] += len(case["second"]) < len(case["semantic"])
        if "brief" in answer:
            brief = json.loads(answer["brief"])
            found["question with a brief"] += bool(brief)
            found["brief with a quote cut at 600"] += '\u2026"' in brief
            found["question with Data Room hits"] += answer["search"] != "[]"
            found["Data Room search of more than 3 hits"] += len(json.loads(answer["search"])) > 3
            found["subject cut from the brief"] += (
                bool(brief) and json.loads(answer["subject"]) != case["question"] + brief
            )
    for case, answer in zip(cases["briefs"], node["briefs"], strict=True):
        brief = json.loads(answer)
        found["hand-made brief with a lone surrogate before the cut"] += any(
            0xD800 <= ord(line[-3]) <= 0xDBFF
            for line in brief.split("\n")
            if line.endswith('\u2026"') and len(line) > 3
        )
        found["hand-made brief stopped by the 2,400 budget"] += (
            0 < brief.count("\n- ") < min(4, sum(len(d["passages"]) for d in case["documents"]))
        )
        found["hand-made brief over 2,400 UTF-16 units of lines"] += js_len(brief) > 2_400
        found["hand-made brief of astral lines stopped by the budget"] += 0 < brief.count("\n- ") < min(
            4, len(case["documents"])
        ) and any(ord(char) > 0xFFFF for char in brief)
    found["NaN version comparison skipped"] = sum(
        bool(answer == "0" and left == right and "9" * 400 in left)
        for (left, right), answer in zip(cases["versions"], node["versions"], strict=True)
    )
    found["edition with a version of Infinity"] = sum(
        "[null" in answer or ",null" in answer for answer in node["names"]
    )
    found["text whose digits were read as ASCII"] = sum(
        json.loads(answer)["digits"] != text for text, answer in zip(cases["texts"], node["texts"], strict=True)
    )
    found["retrieval with a limit of 0"] = sum(case["limit"] == 0 for case in cases["retrievals"])
    found["strongest with NaN"] = sum("null" in answer for answer in node["strongest"])
    found["pool of given rows cut at 96"] = sum(len(json.loads(answer)) == 96 for answer in node["pools"])
    found["edition set with superseded documents"] = sum(
        '"superseded":[[]' not in answer for answer in node["editionSets"]
    )
    found["folded Arabic stop word kept"] = sum(
        "\u0627\u0644\u064a" in json.loads(answer)["terms"] for answer in node["texts"]
    )
    minimums = {
        "library whose maskings differ": 8, "prepared passages with a numbering gap": 10, "library with newer editions": 5,
        "library with an edition read as Infinity or none": 3, "question of more than 40 terms": 400,
        "question of one or two terms": 800, "question of no terms": 100, "question with superseded editions": 1_000,
        "question with more than one part": 400, "question with a lexical hit": 5_000, "question whose best two scores tie": 1_500,
        "question over more than 3,000 passages with hits": 25, "question with evidence": 5_000,
        "question with two or more meaning-only candidates": 1_000, "evidence with a meaning-only passage": 500,
        "meaning-only passage at exactly 0.49 taken": 30, "passage just under 0.49 left out": 30,
        "question with ragged similarities": 300, "question with follow-up evidence": 3_000, "pool cut at 96 of more": 100,
        "strongest with a ragged second row": 100, "question with a brief": 4_000, "brief with a quote cut at 600": 200,
        "question with Data Room hits": 4_000, "Data Room search of more than 3 hits": 300, "subject cut from the brief": 4_000,
        "hand-made brief with a lone surrogate before the cut": 4, "hand-made brief stopped by the 2,400 budget": 20,
        "hand-made brief over 2,400 UTF-16 units of lines": 1,
        "hand-made brief of astral lines stopped by the budget": 10, "NaN version comparison skipped": 3,
        "edition with a version of Infinity": 50, "text whose digits were read as ASCII": 50, "retrieval with a limit of 0": 50,
        "strongest with NaN": 5, "pool of given rows cut at 96": 50, "edition set with superseded documents": 300,
        "folded Arabic stop word kept": 1,
    }  # fmt: skip
    short = {name: found[name] for name, least in minimums.items() if found[name] < least}
    assert not short, f"too few in Node's answers: {short} (all: {dict(found)})"
