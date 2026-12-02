"""The Python PDF reader (knowledgebase/pdf_text.py: pypdf, then the Arabic reading order) against the Node server's
(pdfPageTexts: unpdf's pdf.js, then arabicReadingOrder) over real PDFs from Chromium, WeasyPrint, macOS cupsfilter and a
hand-written one, with their ground truth (kb_pdf_corpus.py, tests/fixtures/pdf), plus damaged and hostile PDFs.

Not byte parity: the two libraries lay text out differently. Python must read every document about as well as Node,
word for word against the truth, must find each question's page as often, and its Arabic must come out searchable.
"""

from __future__ import annotations

import asyncio
import json
import subprocess
import tempfile
import time
from pathlib import Path
from typing import Final

import pytest

from clinicle_app.knowledgebase.pdf_text import read_pdf_pages

from ..contract.launcher import REPO, node_24
from .kb_pdf_corpus import MAX_PAGES, Doc, Reading, built_pdfs, corpus, retrieval, score, sources, words

pytestmark = pytest.mark.crosslang

DRIVER: Final = Path(__file__).with_name("kb_pdf_driver.ts")
F1_MARGIN: Final = 0.05  # Python's word F1 may trail Node's by this much on one document
F1_FLOOR: Final = {"english": 0.95, "table": 0.95, "arabic": 0.9, "mixed": 0.9}
PRESENTATION_FORMS: Final = tuple(range(0xFB50, 0xFE00)) + tuple(range(0xFE70, 0xFF00))

Readings = dict[str, dict[str, Reading]]


def _python(data: bytes) -> Reading:
    began = time.perf_counter()
    read = asyncio.run(read_pdf_pages(data, MAX_PAGES, timeout_s=60.0))
    return Reading(read.texts, (time.perf_counter() - began) * 1000, read.refused)


@pytest.fixture(scope="module")
def readings() -> Readings:
    node, reason = node_24()
    if node is None:
        pytest.skip(reason)
    found = subprocess.run([node, "-e", "import('unpdf').then(() => 0)"], cwd=REPO / "be" / "ai", capture_output=True)
    if found.returncode != 0:
        pytest.skip("unpdf is not installed: run pnpm install at the repository root")
    pdfs = sources()
    with tempfile.TemporaryDirectory(prefix="omb-kb-pdf-") as folder:
        requests = []
        for name, data in pdfs.items():
            (Path(folder) / f"{name}.pdf").write_bytes(data)
            requests.append({"name": name, "path": str(Path(folder) / f"{name}.pdf"), "maxPages": MAX_PAGES})
        process = subprocess.run(
            [node, "--experimental-strip-types", "--no-warnings", str(DRIVER)],
            input=json.dumps(requests).encode(), capture_output=True, cwd=DRIVER.parent, timeout=600,
            env={"HOME": folder, "PATH": str(Path(node).parent)},
        )  # fmt: skip
    assert process.returncode == 0, process.stderr.decode()[-3000:]
    answers = json.loads(process.stdout)
    return {
        name: {
            "node": Reading(answers[name]["node"].get("texts"), answers[name]["node"]["ms"], answers[name]["node"].get("error")),
            "python": _python(data),
        }
        for name, data in pdfs.items()
    }  # fmt: skip


TEXT_DOCS: Final = [doc for doc in corpus() if doc["kind"] != "scanned"]


@pytest.mark.parametrize("doc", TEXT_DOCS, ids=lambda doc: doc["name"])
def test_python_reads_each_document_about_as_well_as_node(doc: Doc, readings: Readings) -> None:
    node, python = score(doc, readings[doc["name"]]["node"]), score(doc, readings[doc["name"]]["python"])
    shown = f"F1 python {python.overlap.f1:.3f} node {node.overlap.f1:.3f}; pages {python.per_page_f1}"
    assert python.pages_with_text >= node.pages_with_text, shown
    assert python.overlap.f1 >= node.overlap.f1 - F1_MARGIN, shown
    floor = F1_FLOOR.get(doc["kind"])
    if floor is not None:
        assert python.overlap.f1 >= floor, shown


@pytest.mark.parametrize(
    "doc", [doc for doc in TEXT_DOCS if doc["kind"] in ("arabic", "mixed")], ids=lambda doc: doc["name"]
)
def test_arabic_comes_out_searchable(doc: Doc, readings: Readings) -> None:
    texts = readings[doc["name"]]["python"].texts or []
    assert not [char for text in texts for char in text if ord(char) in PRESENTATION_FORMS]
    for index, truth in enumerate(doc["pages"]):
        arabic = [word for word in words(truth) if any("؀" <= char <= "ۿ" for char in word)]
        read = set(words(texts[index] if index < len(texts) else ""))
        kept = sum(word in read for word in arabic) / len(arabic)
        assert kept >= 0.85, f"page {index + 1}: {kept:.2f} of its Arabic words read whole"


@pytest.mark.parametrize("kind", ["english", "arabic", "mixed"])
def test_questions_find_their_page_as_often_as_with_node(kind: str, readings: Readings) -> None:
    docs = corpus()
    keep = lambda doc: doc["kind"] == kind  # noqa: E731
    node = retrieval(docs, {name: reads["node"] for name, reads in readings.items()}, keep)
    python = retrieval(docs, {name: reads["python"] for name, reads in readings.items()}, keep)
    assert python.asked > 0
    assert python.first >= node.first, python.missed
    assert python.top3 >= node.top3, python.missed
    if kind != "english":
        assert python.top3 == python.asked, python.missed


def test_a_scanned_page_has_no_text_and_is_no_error(readings: Readings) -> None:
    for side in ("node", "python"):
        assert readings["scanned_image"][side].texts == [""], side


def test_damaged_and_hostile_pdfs_are_refused_or_read_like_node(readings: Readings) -> None:
    for name in built_pdfs():
        node, python = readings[name]["node"], readings[name]["python"]
        assert python.ms < 30_000, name
        assert (python.texts is None) == (node.texts is None), f"{name}: python {python.error}, node {node.error}"
        if python.texts is not None and node.texts is not None:
            assert len(python.texts) == len(node.texts), name
    assert readings["hostile_page_bomb"]["python"].error == "too-many-pages"
