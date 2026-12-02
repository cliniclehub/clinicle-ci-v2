"""knowledgebase/docling_read.py with Docling itself (the optional `docling` extra) on one small file of each kind: the
shape of what comes back, never its exact text. Skipped unless the interpreter that runs the child has Docling
(CLINICLE_TEST_DOCLING_PYTHON, else this one) and, for PDFs and images, the models (DOCLING_ARTIFACTS_PATH)."""

from __future__ import annotations

import asyncio
import io
import os
import re
import subprocess
import sys
from functools import cache
from pathlib import Path

import pytest

from clinicle_app.knowledgebase import docling_read
from clinicle_app.knowledgebase.docling_read import DocumentRead, models_folder, read_document

FIXTURES = Path(__file__).resolve().parents[1] / "fixtures"
DOCUMENTS = FIXTURES / "documents"
ARABIC = re.compile("[؀-ۿ]")
TABLE_RULE = re.compile(r"^\|[-| ]+\|$", re.MULTILINE)


@cache
def _docling_python() -> str | None:
    python = os.environ.get("CLINICLE_TEST_DOCLING_PYTHON") or sys.executable
    found = subprocess.run([python, "-I", "-c", "import docling.document_converter"], capture_output=True, check=False)
    return python if found.returncode == 0 else None


@pytest.fixture
def docling(monkeypatch: pytest.MonkeyPatch) -> None:
    python = _docling_python()
    if python is None:
        pytest.skip("Docling is not installed (the optional docling extra)")
    monkeypatch.setattr(docling_read.sys, "executable", python)


@pytest.fixture
def models(docling: None) -> None:
    if not models_folder():
        pytest.skip("the Docling models are not installed (DOCLING_ARTIFACTS_PATH)")


def read(kind: docling_read.Kind, data: bytes, max_pages: int = 200) -> DocumentRead:
    answer = asyncio.run(read_document(kind, data, max_pages))
    assert answer.refused is None, answer.refused
    assert answer.sections is not None
    assert not any("<!-- image -->" in section.text for section in answer.sections)
    return answer


def _text(answer: DocumentRead) -> str:
    return "\n".join(section.text for section in answer.sections or [])


def _has_table(text: str) -> bool:
    return TABLE_RULE.search(text) is not None and "| Riyadh" in text


def test_word_is_one_section_with_its_table_as_rows(docling: None) -> None:
    answer = read("docx", (DOCUMENTS / "word_mixed.docx").read_bytes())
    assert [(section.page, section.label) for section in answer.sections or []] == [(1, None)]
    assert _has_table(_text(answer)) and ARABIC.search(_text(answer)) and "Insulin pens" in _text(answer)
    assert answer.ocr is False


def test_a_workbook_is_a_section_per_sheet_labelled_by_name(docling: None) -> None:
    answer = read("xlsx", (DOCUMENTS / "sheet_mixed.xlsx").read_bytes())
    assert [(section.page, section.label) for section in answer.sections or []] == [(1, "Branches"), (2, "Notes")]
    assert _has_table((answer.sections or [])[0].text)
    assert answer.ocr is False


def test_a_deck_is_a_section_per_slide(docling: None) -> None:
    answer = read("pptx", (DOCUMENTS / "slides_mixed.pptx").read_bytes())
    sections = answer.sections or []
    assert [(section.page, section.label) for section in sections] == [(1, None), (2, None), (3, None)]
    assert "Insulin pens" in sections[0].text and ARABIC.search(sections[1].text) and _has_table(sections[2].text)


def test_word_keeps_underscores_as_written_and_leaves_no_image_placeholder(docling: None) -> None:
    document = pytest.importorskip("docx").Document()
    image = pytest.importorskip("PIL.Image")
    png = io.BytesIO()
    image.new("RGB", (40, 20), "red").save(png, "PNG")
    document.add_paragraph("Ward file_name_v2 opens at eight.")
    document.add_picture(io.BytesIO(png.getvalue()))
    document.add_paragraph("Backslash kept: C:\\_ward")
    out = io.BytesIO()
    document.save(out)
    text = _text(read("docx", out.getvalue()))
    assert "file_name_v2" in text and "C:\\_ward" in text


def test_html_is_one_section_without_its_script(docling: None) -> None:
    answer = read("html", (DOCUMENTS / "page_mixed.html").read_bytes())
    assert [section.page for section in answer.sections or []] == [1]
    assert _has_table(_text(answer)) and ARABIC.search(_text(answer))
    assert "tracking" not in _text(answer)


def test_pages_past_the_limit_are_refused_before_docling_reads(docling: None) -> None:
    deck = (DOCUMENTS / "slides_mixed.pptx").read_bytes()
    assert asyncio.run(read_document("pptx", deck, 2)) == docling_read.refused("too-many-pages")


def test_a_file_of_another_kind_is_unreadable(docling: None) -> None:
    photo = (DOCUMENTS / "photo_ar.jpg").read_bytes()
    assert asyncio.run(read_document("docx", photo)) == docling_read.refused("unreadable")
    assert asyncio.run(read_document("xlsx", (DOCUMENTS / "word_mixed.docx").read_bytes())).sections is None


def test_a_text_pdf_is_read_page_by_page_without_ocr(models: None) -> None:
    answer = read("pdf", (FIXTURES / "pdf" / "en_policy_chrome.pdf").read_bytes())
    sections = answer.sections or []
    assert [section.page for section in sections] == list(range(1, 6))
    assert all("Infection Control Policy" in section.text for section in sections)
    assert answer.ocr is False


def test_a_text_table_pdf_keeps_its_rows(models: None) -> None:
    answer = read("pdf", (FIXTURES / "pdf" / "en_table_chrome.pdf").read_bytes())
    assert TABLE_RULE.search(_text(answer))
    assert answer.ocr is False


def test_a_scanned_arabic_table_is_read_with_ocr(models: None) -> None:
    answer = read("pdf", (DOCUMENTS / "scan_ar_table.pdf").read_bytes())
    assert [section.page for section in answer.sections or []] == [1]
    assert answer.ocr is True
    assert ARABIC.search(_text(answer)) and TABLE_RULE.search(_text(answer))


def test_a_pdf_of_text_and_scanned_pages_keeps_its_page_numbers(models: None) -> None:
    pypdf = pytest.importorskip("pypdf")
    writer = pypdf.PdfWriter()
    for name in (FIXTURES / "pdf" / "en_policy_hand.pdf", DOCUMENTS / "scan_ar_table.pdf"):
        writer.append(io.BytesIO(name.read_bytes()))
    out = io.BytesIO()
    writer.write(out)
    answer = read("pdf", out.getvalue())
    sections = answer.sections or []
    assert [section.page for section in sections] == list(range(1, len(sections) + 1))
    assert not ARABIC.search(sections[0].text) and ARABIC.search(sections[-1].text)
    assert answer.ocr is True


def test_a_photo_is_read_with_ocr_in_arabic(models: None) -> None:
    answer = read("image", (DOCUMENTS / "photo_ar.jpg").read_bytes())
    assert [section.page for section in answer.sections or []] == [1]
    assert answer.ocr is True
    assert len(ARABIC.findall(_text(answer))) > 50


def test_a_tiff_is_a_section_per_frame(models: None) -> None:
    image = pytest.importorskip("PIL.Image")
    photo = image.open(DOCUMENTS / "photo_ar.jpg").convert("L")
    half = photo.resize((photo.width // 2, photo.height // 2))
    out = io.BytesIO()
    half.save(out, "TIFF", save_all=True, append_images=[half], compression="tiff_deflate")
    answer = read("image", out.getvalue())
    assert [section.page for section in answer.sections or []] == [1, 2]
    assert all(ARABIC.search(section.text) for section in answer.sections or [])
