"""The Python Knowledge Base answer trace (knowledgebase/retrieval.py `retrieval_trace`) against the retrieval stage of
Node's own answerFromKnowledge (kb_answer_driver.ts), byte for byte by `js_json_dumps` against `JSON.stringify`.

Node runs every case of kb_answer_corpus.py with its scripted model and ranking and shows a test shadow hook the trace
answer.ts writes for the `rank` shadow (Slice 3c-2b); that trace is the oracle. Each trace's input (the question, the
documents, the masking, whether there was a ranking, the parts the plan returned, the translations, the cached flags,
the similarity rows and the parts followed up) goes to retrieval_trace, and every field of its output is compared with
Node's: superseded, hasEvidence, requests, lexical, pool, rankQueries, rows, followUps, and the parts (questionParts,
when there was no evidence and Node did not plan). The last test checks that Node's traces show each path ran.
"""

from __future__ import annotations

import json
import os
import re
import subprocess
import tempfile
from collections import Counter
from collections.abc import Sequence
from concurrent.futures import ProcessPoolExecutor
from pathlib import Path
from typing import cast

import pytest

from clinicle_app.core.jscompat import js_json_dumps
from clinicle_app.knowledgebase.retrieval import retrieval_trace

from ..contract.launcher import node_24
from .kb_answer_corpus import CASES, Row, request
from .kb_rank_corpus import JUST_UNDER

pytestmark = pytest.mark.crosslang

DRIVER = Path(__file__).with_name("kb_answer_driver.ts")
SHOWN = 5
TRACED_MIN = 5_000
WORKERS = max(1, min(10, (os.cpu_count() or 2) - 2))
FIELDS = ("superseded", "hasEvidence", "requests", "lexical", "pool", "rankQueries", "rows", "followUps")

_libraries: list[list[Row]] = []


def _init(libraries: list[list[Row]]) -> None:
    _libraries[:] = libraries


def _traced(work: list[tuple[int, Row]]) -> list[dict[str, str]]:
    """One worker's share: each captured input through retrieval_trace, each field as JSON.stringify writes it."""
    answers: list[dict[str, str]] = []
    for library, given in work:
        try:
            found = retrieval_trace(
                given["question"], _libraries[library], given["hosted"], given["parts"], given["translated"],
                given["cached"], given["ranked"], given["ranking"], given["followUps"],
            )  # fmt: skip
        except Exception as error:
            answers.append({"threw": f"threw {type(error).__name__}: {error}"})
            continue
        answer = {key: js_json_dumps(value) or "undefined" for key, value in found.items()}
        answer["keys"] = ",".join(found)
        answers.append(answer)
    return answers


@pytest.fixture(scope="module")
def corpus() -> tuple[Row, list[str], list[str]]:
    return request()


@pytest.fixture(scope="module")
def answers(corpus: tuple[Row, list[str], list[str]]) -> tuple[list[Row], list[dict[str, str] | None]]:
    """Node's cases (how each ended, its trace's input and output) and the port's output for each traced one. Node
    reads the cases from a file and writes to one."""
    node, reason = node_24()
    if node is None:
        pytest.skip(reason)
    cases = corpus[0]
    with tempfile.TemporaryDirectory(prefix="omb-kb-answer-home-") as home:
        env = {"HOME": home, "OMB_DATA_DIR": home, "PATH": str(Path(node).parent)}
        if "TZ" in os.environ:
            env["TZ"] = os.environ["TZ"]
        folder = Path(home)
        (folder / "request.json").write_text(json.dumps(cases, ensure_ascii=True), "ascii")
        with (
            (folder / "request.json").open("rb") as stdin,
            (folder / "out").open("wb") as stdout,
            (folder / "err").open("wb") as stderr,
        ):
            process = subprocess.Popen(
                [node, "--experimental-strip-types", "--no-warnings", str(DRIVER)],
                stdin=stdin, stdout=stdout, stderr=stderr, env=env, cwd=DRIVER.parent,
            )  # fmt: skip
            try:
                returncode = process.wait(timeout=900)
            finally:
                if process.poll() is None:
                    process.kill()
                    process.wait()
        assert returncode == 0, (folder / "err").read_text("utf-8")[-3000:]
        node_cases = cast(list[Row], json.loads((folder / "out").read_text("utf-8"))["cases"])
    assert len(node_cases) == len(cases["cases"])
    traced = [index for index, case in enumerate(node_cases) if case["input"] is not None]
    work = [(cases["cases"][index]["library"], node_cases[index]["input"]) for index in traced]
    share = -(-len(work) // (WORKERS * 6))
    with ProcessPoolExecutor(WORKERS, initializer=_init, initargs=(cases["libraries"],)) as pool:
        futures = [pool.submit(_traced, work[start : start + share]) for start in range(0, len(work), share)]
        found = [answer for future in futures for answer in future.result()]
    python: list[dict[str, str] | None] = [None] * len(node_cases)
    for index, answer in zip(traced, found, strict=True):
        python[index] = answer
    return node_cases, python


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


def _summary(values: object) -> str:
    if not isinstance(values, list):
        return json.dumps(values)
    rows = cast(list[object], values)
    lengths = [len(cast(list[object], row)) if isinstance(row, list) else row for row in rows[:6]]
    return f"{len(rows)} rows of lengths {lengths}"


def _case(sent: Row, node: Row, kinds: list[str]) -> str:
    given = node["input"]
    shown = {
        "library": f"{sent['library']} ({kinds[sent['library']]})", "question": given["question"],
        "hosted": given["hosted"], "ranking": given["ranking"], "parts": given["parts"],
        "translated": given["translated"], "followUps": given["followUps"], "cached": _summary(given["cached"]),
        "ranked": _summary(given["ranked"]), "ended": node["ended"],
    }  # fmt: skip
    return _cut(json.dumps(shown, ensure_ascii=False), width=700)


def _compare(what: str, inputs: Sequence[str], node: Sequence[str], python: Sequence[str]) -> None:
    assert len(node) == len(python) == len(inputs), (what, len(node), len(python), len(inputs))
    wrong = [index for index, (left, right) in enumerate(zip(node, python, strict=True)) if left != right]
    lines = [f"{len(wrong)} of {len(inputs)} traced answers differ in {what}"]
    for index in wrong[:SHOWN]:
        lines.append(f"- case {inputs[index]}" + _difference(node[index], python[index]))
    assert not wrong, "\n".join(lines)


def _traced_pairs(
    answers: tuple[list[Row], list[dict[str, str] | None]],
) -> list[tuple[int, Row, dict[str, str]]]:
    node, python = answers
    return [(index, case, found) for index, (case, found) in enumerate(zip(node, python, strict=True)) if found]


def test_the_shadow_changes_no_answer_and_no_call(answers: tuple[list[Row], list[dict[str, str] | None]]) -> None:
    """Each case also ran with no shadow: the answer, and every model, ranking and cached call in order, are the same."""
    differing = [index for index, case in enumerate(answers[0]) if not case["sameWithout"]]
    assert not differing, f"{len(differing)} answers differ with the shadow off, first {differing[:5]}"


def test_nothing_thrown_and_the_keys_in_nodes_order(answers: tuple[list[Row], list[dict[str, str] | None]]) -> None:
    pairs = _traced_pairs(answers)
    threw = [(index, found["threw"]) for index, _, found in pairs if "threw" in found]
    assert not threw, f"{len(threw)} traced answers threw, first {threw[:SHOWN]}"
    for _, case, found in pairs:
        node_keys = [key for key in case["output"] if key != "error"]
        assert found["keys"] == ",".join([*node_keys, "questionParts"]), (found["keys"], node_keys)


@pytest.mark.parametrize("field", FIELDS)
def test_every_traced_answer_retrieves_alike(
    field: str, corpus: tuple[Row, list[str], list[str]], answers: tuple[list[Row], list[dict[str, str] | None]]
) -> None:
    cases, kinds, _ = corpus
    pairs = [(index, case, found) for index, case, found in _traced_pairs(answers) if "threw" not in found]
    assert len(pairs) >= TRACED_MIN
    _compare(
        field, [f"{index}: {_case(cases['cases'][index], case, kinds)}" for index, case, _ in pairs],
        [case["output"][field] for _, case, _ in pairs], [found.get(field, "(missing)") for _, _, found in pairs],
    )  # fmt: skip


def test_the_parts_without_evidence_are_question_parts(
    corpus: tuple[Row, list[str], list[str]], answers: tuple[list[Row], list[dict[str, str] | None]]
) -> None:
    """Without evidence Node does not plan: the parts it recorded are questionParts(question)."""
    cases, kinds, _ = corpus
    pairs = [
        (index, case, found)
        for index, case, found in _traced_pairs(answers)
        if "threw" not in found and case["output"]["hasEvidence"] == "false"
    ]
    assert len(pairs) > 500
    _compare(
        "parts", [f"{index}: {_case(cases['cases'][index], case, kinds)}" for index, case, _ in pairs],
        [js_json_dumps(case["input"]["parts"]) or "" for _, case, _ in pairs], [found["questionParts"] for _, _, found in pairs],
    )  # fmt: skip


def test_a_trace_is_shown_once_retrieval_ran(
    corpus: tuple[Row, list[str], list[str]], answers: tuple[list[Row], list[dict[str, str] | None]]
) -> None:
    """Shown once on a normal return and on InvalidKnowledgeReply after the rows, never on another error, on a reply
    that fails before them, or when the similarity rows hold a value JSON cannot carry; always with the documents as
    sent."""
    sent = corpus[0]["cases"]
    for index, case in enumerate(answers[0]):
        assert case["traces"] <= 1, index
        if case["input"] is not None:
            assert case["documentsAsSent"], index
        if case["calls"].get("unsafe"):
            assert case["input"] is None, (index, case["ended"])
        elif case["ended"] == "resolved":
            assert case["input"] is not None, index
        elif case["ended"].startswith("threw"):
            assert case["input"] is None, (index, case["ended"])
        elif case["input"] is None:
            assert sent[index]["model"]["plan"]["mode"] == "throw-invalid", (index, sent[index]["model"])
        else:
            assert case["output"].get("error") == "InvalidKnowledgeReply", index


REFER_BACK = re.compile(r"(?<![A-Za-z0-9_])(?:it|its|they|them|their|these|those|that|same)(?![A-Za-z0-9_])", re.I)


def _semantic_edges(given: Row, output: dict[str, str]) -> Counter[str]:
    """Similarities at the 0.49 gate where a part's own row gives one for a passage of no lexical score."""
    found: Counter[str] = Counter()
    pool = json.loads(output["pool"])
    lexical = json.loads(output["lexical"])
    ranked = given["ranked"]
    if output["rankQueries"] == "null" or not isinstance(ranked, list):
        return found
    for row, scores in zip(ranked, lexical, strict=False):
        for position, value in enumerate(row[: len(pool)]):
            if scores[pool[position]] == 0:
                found["0.49 on a passage of no lexical score"] += value == 0.49
                found["just under 0.49 on a passage of no lexical score"] += value == JUST_UNDER
    return found


def test_the_corpus_is_big_and_varied_enough(
    corpus: tuple[Row, list[str], list[str]], answers: tuple[list[Row], list[dict[str, str] | None]]
) -> None:
    cases, _, question_kinds = corpus
    node = answers[0]
    assert len(cases["cases"]) == CASES
    found: Counter[str] = Counter()
    for index, case in enumerate(node):
        sent = cases["cases"][index]
        if case["input"] is None:
            if case["calls"].get("unsafe"):
                found["no trace: a similarity JSON cannot carry"] += 1
            else:
                found["no trace: a reply or the ranking failed before the rows"] += 1
            continue
        given, output = case["input"], case["output"]
        found["traced"] += 1
        found["traced, hosted"] += given["hosted"]
        found["traced, local"] += not given["hosted"]
        found["traced, individual"] += sent["individual"]
        found[f"traced, {question_kinds[index]} question"] += 1
        found["normal return"] += "error" not in output
        found["InvalidKnowledgeReply after the rows"] += "error" in output
        found["ranking absent"] += not given["ranking"]
        found["rank called"] += output["rankQueries"] != "null"
        found["ranking present, rank not called (no pool)"] += given["ranking"] and output["rankQueries"] == "null"
        found["cached present"] += given["cached"] is not None
        found["cached flag that is not a boolean"] += isinstance(given["cached"], list) and any(
            not isinstance(flag, bool) for flag in given["cached"]
        )
        found["translations"] += given["translated"] is not None
        found["superseded editions"] += output["superseded"] != "[]"
        found["no evidence (questionParts)"] += output["hasEvidence"] == "false"
        found["planned parts"] += given["parts"] != case["questionParts"]
        found["no parts"] += not given["parts"]
        found["question of more than 8 parts kept whole"] += (
            len(case["questionParts"]) == 1 and case["questionParts"][0].count("?") > 8
        )
        requests = json.loads(output["requests"])
        for at, asked in enumerate(requests):
            if "context" in asked:
                refers = REFER_BACK.search(asked["question"]) is not None
                found["refer-back context"] += refers
                found["elliptical context"] += not refers
                found["context masked (hosted, differs)"] += asked["context"] != given["parts"][0]
            elif at:
                found["later part without context"] += 1
        found["follow-ups"] += bool(given["followUps"])
        found["two follow-ups"] += len(given["followUps"]) > 1
        found["follow-up with evidence"] += any(json.loads(output["followUps"]))
        translated = given["translated"] or []
        found["follow-up of a translated part"] += any(
            at < len(translated) and translated[at] for at in given["followUps"]
        )
        pool = json.loads(output["pool"])
        lexical = json.loads(output["lexical"])
        found["pool cut at 96"] += bool(lexical) and len(lexical[0]) > 96 and 96 <= len(pool) < len(lexical[0])
        found["pool cut at 96 with cached passages beyond it"] += bool(lexical) and len(pool) > 96
        ranked = given["ranked"]
        if output["rankQueries"] != "null" and isinstance(ranked, list):
            queries = json.loads(output["rankQueries"])
            found["translated rank queries"] += len(queries) > len(requests)
            found["ranked row ragged"] += any(len(row) != len(pool) for row in ranked)
            found["fewer ranked rows than queries"] += len(ranked) < len(queries)
            found["more ranked rows than queries"] += len(ranked) > len(queries)
            found["own row short beside its translation's"] += len(queries) > len(requests) and any(
                len(ranked[at]) < len(pool) for at in range(min(len(requests), len(ranked)))
            )
            found.update(_semantic_edges(given, output))
        elif output["rankQueries"] != "null":
            found["rank returned no rows"] += 1
    minimums = {
        "traced": TRACED_MIN, "traced, hosted": 2_500, "traced, local": 2_500, "traced, individual": 1_500,
        "traced, seeded question": 1_500, "traced, compound question": 1_200, "traced, several question": 1_000,
        "traced, foreign question": 800, "traced, odd question": 150, "traced, node question": 150,
        "no trace: a reply or the ranking failed before the rows": 50, "normal return": 4_000,
        "InvalidKnowledgeReply after the rows": 500, "ranking absent": 1_200, "rank called": 3_000,
        "ranking present, rank not called (no pool)": 50, "cached present": 2_000, "cached flag that is not a boolean": 100,
        "translations": 600, "superseded editions": 1_000, "no evidence (questionParts)": 1_000, "planned parts": 500,
        "no parts": 30, "question of more than 8 parts kept whole": 10, "refer-back context": 500, "elliptical context": 500,
        "context masked (hosted, differs)": 10, "later part without context": 500, "follow-ups": 2_000, "two follow-ups": 300,
        "follow-up with evidence": 1_500, "follow-up of a translated part": 150, "pool cut at 96": 300,
        "pool cut at 96 with cached passages beyond it": 100, "translated rank queries": 400, "ranked row ragged": 1_000,
        "fewer ranked rows than queries": 100, "more ranked rows than queries": 100, "no trace: a similarity JSON cannot carry": 200,
        "own row short beside its translation's": 100, "rank returned no rows": 100,
        "0.49 on a passage of no lexical score": 1_000, "just under 0.49 on a passage of no lexical score": 1_000,
    }  # fmt: skip
    short = {name: found[name] for name, least in minimums.items() if found[name] < least}
    assert not short, f"too few in Node's traces: {short} (all: {dict(found)})"
