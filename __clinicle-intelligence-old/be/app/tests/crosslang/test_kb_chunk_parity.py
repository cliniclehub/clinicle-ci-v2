"""The Python Knowledge Base chunking (knowledgebase/chunks.py, tables.py) against the Node server's own
(kb_chunk_driver.ts), byte for byte: chunk over Node's own test inputs, the characterization edges and 20,000 seeded
texts (prose, CSV files, Markdown tables, balanced PDF pages, and balanced pages chunked unbalanced too), runningLines,
withoutRunningLines and pagePassages over 2,000 seeded PDFs of 3-10 pages, node:path's extname, and every tables.ts
export. kb_chunk_corpus.py says what the inputs hold; the last test checks that Node's answers show each path ran.
"""

from __future__ import annotations

import json
import math
import os
import subprocess
import tempfile
from collections import Counter
from collections.abc import Callable
from pathlib import Path
from typing import Any, cast

import pytest

from clinicle_app.core.jscompat import JS_WHITESPACE, js_json_dumps, js_len
from clinicle_app.knowledgebase.chunks import (
    PASSAGE_CHARS,
    chunk,
    node_extname,
    page_passages,
    running_lines,
    without_running_lines,
)
from clinicle_app.knowledgebase.tables import (
    csv_fields,
    csv_records,
    is_table_start,
    labelled_csv_passage,
    labelled_row,
    labelled_tables,
)

from ..contract.launcher import node_24
from .kb_chunk_corpus import (
    BALANCED_PAGES,
    CSV_TEXTS,
    NODE_PDFS,
    PDFS,
    PROSE_TEXTS,
    TABLE_TEXTS,
    Row,
    request,
    tie_pages,
)

pytestmark = pytest.mark.crosslang

DRIVER = Path(__file__).with_name("kb_chunk_driver.ts")
SHOWN = 5


def _shown(call: Callable[[], object]) -> str:
    """The answer as Node's JSON.stringify writes it; a crash is an answer too, so it is reported with its input."""
    try:
        return cast(str, js_json_dumps(call()))
    except Exception as error:
        return f"threw {type(error).__name__}: {error}"


def _pdf(name: str, texts: list[str]) -> Row:
    running = running_lines(texts)
    passages, pages = page_passages(name, texts)
    kept = set(running)
    return {
        "running": running,
        "without": [without_running_lines(text, kept) for text in texts],
        "passages": passages,
        "pages": pages,
    }


def _python_answers(corpus: Row) -> Row:
    return {
        "chunks": [_shown(lambda case=case: chunk(case["name"], case["text"], balanced=case["balanced"])) for case in corpus["chunks"]],
        "names": [_shown(lambda name=name: node_extname(name)) for name in corpus["names"]],
        "csv": [_shown(lambda text=text: {"records": csv_records(text), "labelled": labelled_csv_passage(text)}) for text in corpus["csv"]],
        "fields": [_shown(lambda record=record: csv_fields(record)) for record in corpus["fields"]],
        "tables": [_shown(lambda text=text: labelled_tables(text)) for text in corpus["tables"]],
        "rows": [_shown(lambda row=row: labelled_row(row[0], row[1])) for row in corpus["rows"]],
        "starts": [_shown(lambda lines=lines, indices=indices: [is_table_start(lines, index) for index in indices]) for lines, indices in corpus["starts"]],
        "pdfs": [_shown(lambda pdf=pdf: _pdf(pdf["name"], pdf["texts"])) for pdf in corpus["pdfs"]],
    }  # fmt: skip


@pytest.fixture(scope="module")
def corpus() -> tuple[Row, list[str]]:
    return request()


@pytest.fixture(scope="module")
def answers(corpus: tuple[Row, list[str]]) -> tuple[Row, Row]:
    """Node's answers and the port's. Node reads the cases from a file and writes to one, so it works through them
    while Python does, with nothing of this process in its way."""
    node, reason = node_24()
    if node is None:
        pytest.skip(reason)
    cases = corpus[0]
    with tempfile.TemporaryDirectory(prefix="omb-kb-chunk-home-") as home:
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
                python = _python_answers(cases)
                returncode = process.wait(timeout=900)
            finally:
                if process.poll() is None:
                    process.kill()
                    process.wait()
        assert returncode == 0, (folder / "err").read_text("utf-8")[-3000:]
        node_answers = cast(Row, json.loads((folder / "out").read_text("utf-8")))
    node_answers["names"] = [js_json_dumps(name) for name in node_answers["names"]]
    node_answers["starts"] = [js_json_dumps(starts) for starts in node_answers["starts"]]
    return node_answers, python


def _cut(text: str, around: int = 0, width: int = 240) -> str:
    start = max(0, around - width // 2)
    shown = repr(text[start : start + width])
    return f"{'...' if start else ''}{shown}{'...' if start + width < len(text) else ''} ({len(text)} code points)"


def _difference(node: str, python: str) -> str:
    """Where two answers part: the first passage (or field) that differs, cut around its first differing character."""
    if node.startswith("threw") or python.startswith("threw"):
        return f"\n  node:   {node[:300]}\n  python: {python[:300]}"
    theirs, ours = json.loads(node), json.loads(python)
    if isinstance(theirs, dict):
        key = next(key for key in theirs if theirs[key] != cast(dict[str, Any], ours).get(key))
        theirs, ours = theirs[key], cast(dict[str, Any], ours).get(key)
        prefix = f" in {key}"
    else:
        prefix = ""
    if isinstance(theirs, list) and isinstance(ours, list):
        at = next((index for index, (left, right) in enumerate(zip(theirs, ours, strict=False)) if left != right), None)
        if at is None:
            return f"{prefix}: node has {len(theirs)} items, python {len(ours)}"
        theirs, ours, prefix = theirs[at], ours[at], f"{prefix} at item {at} of {len(theirs)}/{len(ours)}"
    if isinstance(theirs, str) and isinstance(ours, str):
        first = next(
            (index for index, (left, right) in enumerate(zip(theirs, ours, strict=False)) if left != right),
            min(len(theirs), len(ours)),
        )
        return f"{prefix}, from code point {first}:\n  node:   {_cut(theirs, first)}\n  python: {_cut(ours, first)}"
    return f"{prefix}:\n  node:   {theirs!r}\n  python: {ours!r}"


def _compare(what: str, inputs: list[str], node: list[str], python: list[str]) -> None:
    wrong = [index for index, (left, right) in enumerate(zip(node, python, strict=True)) if left != right]
    lines = [f"{len(wrong)} of {len(inputs)} {what} differ"]
    for index in wrong[:SHOWN]:
        lines.append(f"- input {index}: {inputs[index]}" + _difference(node[index], python[index]))
    assert not wrong, "\n".join(lines)


def _compare_chunks(kinds: set[str], corpus: tuple[Row, list[str]], answers: tuple[Row, Row]) -> int:
    cases, case_kinds = corpus
    picked = [index for index, kind in enumerate(case_kinds) if kind in kinds]
    shown = [
        f"{cases['chunks'][index]['name']!r} balanced={cases['chunks'][index]['balanced']} {_cut(cases['chunks'][index]['text'])}"
        for index in picked
    ]
    _compare(
        f"{'/'.join(sorted(kinds))} chunks",
        shown,
        [answers[0]["chunks"][index] for index in picked],
        [answers[1]["chunks"][index] for index in picked],
    )
    return len(picked)


def test_nodes_own_test_inputs_and_the_edges_are_chunked_alike(
    corpus: tuple[Row, list[str]], answers: tuple[Row, Row]
) -> None:
    assert _compare_chunks({"node", "edge"}, corpus, answers) > 400


def test_prose_is_chunked_alike(corpus: tuple[Row, list[str]], answers: tuple[Row, Row]) -> None:
    assert _compare_chunks({"prose"}, corpus, answers) >= PROSE_TEXTS


def test_csv_files_are_chunked_alike(corpus: tuple[Row, list[str]], answers: tuple[Row, Row]) -> None:
    assert _compare_chunks({"csv"}, corpus, answers) >= CSV_TEXTS


def test_markdown_tables_are_chunked_alike(corpus: tuple[Row, list[str]], answers: tuple[Row, Row]) -> None:
    assert _compare_chunks({"table"}, corpus, answers) >= TABLE_TEXTS


def test_balanced_pages_are_chunked_alike(corpus: tuple[Row, list[str]], answers: tuple[Row, Row]) -> None:
    assert _compare_chunks({"balanced", "twin"}, corpus, answers) >= BALANCED_PAGES


def test_pdfs_lose_the_same_running_lines_and_cut_into_the_same_pages(
    corpus: tuple[Row, list[str]], answers: tuple[Row, Row]
) -> None:
    pdfs = corpus[0]["pdfs"]
    shown = [f"{pdf['name']!r} pages {[_cut(text, width=120) for text in pdf['texts']]}" for pdf in pdfs]
    _compare("PDFs", shown, answers[0]["pdfs"], answers[1]["pdfs"])


def test_extname_is_nodes(corpus: tuple[Row, list[str]], answers: tuple[Row, Row]) -> None:
    names = corpus[0]["names"]
    _compare("file names", [repr(name) for name in names], answers[0]["names"], answers[1]["names"])


def test_every_tables_export_answers_alike(corpus: tuple[Row, list[str]], answers: tuple[Row, Row]) -> None:
    cases, (node, python) = corpus[0], answers
    _compare(
        "CSV texts (csvRecords, labelledCsvPassage)", [_cut(text) for text in cases["csv"]], node["csv"], python["csv"]
    )
    _compare("CSV records (csvFields)", [_cut(record) for record in cases["fields"]], node["fields"], python["fields"])
    _compare("passages (labelledTables)", [_cut(text) for text in cases["tables"]], node["tables"], python["tables"])
    _compare("rows (labelledRow)", [repr(row) for row in cases["rows"]], node["rows"], python["rows"])
    _compare(
        "table starts (isTableStart)",
        [f"{_cut(chr(10).join(lines))} at {indices}" for lines, indices in cases["starts"]],
        node["starts"],
        python["starts"],
    )


def _passages(answer: str) -> list[str]:
    return cast(list[str], json.loads(answer))


def test_the_corpus_is_big_and_varied_enough(corpus: tuple[Row, list[str]], answers: tuple[Row, Row]) -> None:
    cases, kinds = corpus
    node = answers[0]
    counts = Counter(kinds)
    assert min(counts["prose"], counts["csv"], counts["table"], counts["balanced"]) >= 5_000, counts
    assert counts["prose"] + counts["csv"] + counts["table"] + counts["balanced"] >= 20_000, counts
    seeded = cases["pdfs"][len(NODE_PDFS) :]
    assert len(seeded) >= PDFS and all(3 <= len(pdf["texts"]) <= 10 for pdf in seeded)
    threw = [index for index, answer in enumerate(node["chunks"] + node["pdfs"]) if answer.startswith("threw")]
    assert not threw, f"Node threw on {len(threw)} inputs (first {threw[:5]}): keep each below its call-stack limit"
    by_kind: dict[str, list[tuple[Row, list[str]]]] = {}
    for case, kind, answer in zip(cases["chunks"], kinds, node["chunks"], strict=True):
        by_kind.setdefault(kind, []).append((case, _passages(answer)))
    found: Counter[str] = Counter()
    for kind, rows in by_kind.items():
        found[f"{kind} cut in two or more"] = sum(len(passages) > 1 for _, passages in rows)
    for case, passages in by_kind["csv"]:
        if node_extname(case["name"]).lower() == ".csv" and len(passages) > 1:
            header = passages[0].split("\n")[0]
            if all(passage.startswith(header + "\n") for passage in passages):
                found["CSV path, header repeated"] += 1
                if js_len(header) > 550 and any(js_len(passage) > PASSAGE_CHARS for passage in passages):
                    found["CSV header over 550, passages over 1100"] += 1
    for _, passages in by_kind["table"]:
        heads = Counter(
            "\n".join(passage.split("\n")[:2]) for passage in passages if passage.startswith("|") and "\n" in passage
        )
        if any(count > 1 for count in heads.values()):
            found["table path, header repeated"] += 1
        if any(js_len(head) > 550 and count > 1 for head, count in heads.items()):
            found["table header over 550"] += 1
    for case, passages in (row for kind in ("prose", "balanced", "edge") for row in by_kind[kind]):
        for passage in passages:
            if not any(char in JS_WHITESPACE for char in passage) and len(passage) == PASSAGE_CHARS:
                found["code-point fallback, 1100 code points"] += 1
                if js_len(passage) > PASSAGE_CHARS:
                    found["code-point fallback, over 1100 UTF-16 units"] += 1
        if not passages and any(char.isalnum() for char in case["text"]):
            found["text with letters, every passage dropped"] += 1
    twins = by_kind["twin"]
    found["balanced unlike unbalanced"] = sum(
        left[1] != right[1] for left, right in zip(by_kind["balanced"], twins, strict=False)
    )
    ties = set(tie_pages())
    tie_answers = [
        (case["text"].split(" "), passages) for case, passages in by_kind["balanced"] if case["text"] in ties
    ]
    assert len(tie_answers) == len(ties) > 100
    assert all(passages == [first, f"{second} {third}"] for (first, second, third), passages in tie_answers), (
        "a tie cuts before"
    )
    for pdf, answer in zip(seeded, node["pdfs"][len(NODE_PDFS) :], strict=True):
        shown = json.loads(answer)
        if shown["running"]:
            found["PDF with running lines"] += 1
        if any("#" in key for key in shown["running"]):
            found["PDF running line with a page number"] += 1
        if any(
            char in "".join(shown["running"]) for char in "\u0660\u0661\u0662\u0663\u0664\u0665\u0666\u0667\u0668\u0669"
        ):
            pytest.fail("a running key kept an Arabic-Indic digit")
        if any(before != after for before, after in zip(pdf["texts"], shown["without"], strict=True)):
            found["PDF with lines removed"] += 1
        removed = {
            line
            for text, kept in zip(pdf["texts"], shown["without"], strict=True)
            for line in set(text.split("\n")) - set(kept.split("\n"))
        }
        if any(char.isdecimal() and not "0" <= char <= "9" for line in removed for char in line):
            found["PDF running line with a digit of another script"] += 1
        if not shown["passages"]:
            found["PDF without passages"] += 1
        with_text = sum(any(char.isalnum() for char in text) for text in pdf["texts"])
        needed = max(3, math.ceil(with_text * 3 / 5))
        lost = sum(before != after for before, after in zip(pdf["texts"], shown["without"], strict=True))
        if len(shown["running"]) == 1 and lost == needed and with_text * 6 // 10 < needed:
            found["PDF line on exactly ceil(3n/5) pages, where floor is less"] += 1
    minimums = {
        "prose cut in two or more": 1_000, "csv cut in two or more": 1_000, "table cut in two or more": 1_000,
        "balanced cut in two or more": 1_000, "CSV path, header repeated": 500, "CSV header over 550, passages over 1100": 30,
        "table path, header repeated": 300, "table header over 550": 10, "code-point fallback, 1100 code points": 100,
        "code-point fallback, over 1100 UTF-16 units": 30, "text with letters, every passage dropped": 20,
        "balanced unlike unbalanced": 50, "PDF with running lines": 400, "PDF running line with a page number": 200,
        "PDF with lines removed": 400, "PDF running line with a digit of another script": 200,
        "PDF line on exactly ceil(3n/5) pages, where floor is less": 50,
    }  # fmt: skip
    short = {name: found[name] for name, least in minimums.items() if found[name] < least}
    assert not short, f"too few in Node's answers: {short} (all: {dict(found)})"
