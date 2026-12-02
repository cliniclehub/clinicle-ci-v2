import json
import re
import zipfile
from pathlib import Path

import openpyxl
from pptx import Presentation

from clinicle_app.documents import presentation, workbook
from clinicle_app.documents.specs import PresentationSpec, WorkbookSpec

SAMPLES = Path(__file__).resolve().parent / "samples"


def sample(spec_type, name):
    return spec_type.model_validate(json.loads((SAMPLES / name).read_text(encoding="utf-8")))


def paragraphs(path):
    """Every text paragraph on every slide: text frames and table cells."""
    for slide in Presentation(path).slides:
        for shape in slide.shapes:
            frames = [shape.text_frame] if shape.has_text_frame else []  # pyright: ignore[reportAttributeAccessIssue]
            if shape.has_table:
                frames += [cell.text_frame for row in shape.table.rows for cell in row.cells]  # pyright: ignore[reportAttributeAccessIssue]
            for frame in frames:
                yield from (p for p in frame.paragraphs if p.text)


def test_arabic_deck_marks_every_paragraph_rtl_and_right_aligned(tmp_path):
    path = tmp_path / "deck.pptx"
    assert presentation.render(sample(PresentationSpec, "presentation-ar.json"), path, SAMPLES) == []

    found = list(paragraphs(path))
    assert len(found) > 20
    numeric_headers = {"المواعيد", "متوسط الانتظار (دقيقة)", "نسبة الحضور"}  # sit over numbers
    for p in found:
        ppr = p._p.pPr
        assert ppr is not None and ppr.get("rtl") == "1", p.text
        # Text starts on the right; only numbers may be centred (badges) or end-aligned (tables),
        # and a numeric column's header is end-aligned with its numbers.
        if p.text in numeric_headers and p._p.getparent().getparent().tag.endswith("}tc"):
            assert ppr.get("algn") == "l", p.text
            continue
        number = re.fullmatch(r"[\d.,%+-]+", p.text)
        assert ppr.get("algn") == "r" or (number and ppr.get("algn") in ("ctr", "l")), p.text


def test_english_deck_has_no_rtl_paragraphs(tmp_path):
    path = tmp_path / "deck.pptx"
    assert presentation.render(sample(PresentationSpec, "presentation-en.json"), path, SAMPLES) == []

    assert not [p.text for p in paragraphs(path) if p._p.pPr is not None and p._p.pPr.get("rtl")]


def test_arabic_workbook_sheets_are_right_to_left_with_right_aligned_text(tmp_path):
    path = tmp_path / "book.xlsx"
    assert workbook.render(sample(WorkbookSpec, "workbook-ar.json"), path, SAMPLES) == []

    for sheet in openpyxl.load_workbook(path).worksheets:
        assert sheet.sheet_view.rightToLeft, sheet.title
        texts = [c for row in sheet.iter_rows(min_row=2) for c in row if isinstance(c.value, str)]
        texts = [c for c in texts if not c.value.startswith("=")]  # pyright: ignore[reportAttributeAccessIssue, reportOptionalMemberAccess]
        assert texts and all(c.alignment.horizontal == "right" for c in texts), sheet.title


def test_english_workbook_sheets_are_left_to_right(tmp_path):
    path = tmp_path / "book.xlsx"
    assert workbook.render(sample(WorkbookSpec, "workbook-en.json"), path, SAMPLES) == []

    assert not any(s.sheet_view.rightToLeft for s in openpyxl.load_workbook(path).worksheets)


def test_arabic_workbook_chart_keeps_the_value_axis_with_the_first_category(tmp_path):
    path = tmp_path / "book.xlsx"
    workbook.render(sample(WorkbookSpec, "workbook-ar.json"), path, SAMPLES)

    with zipfile.ZipFile(path) as z:
        chart = z.read("xl/charts/chart1.xml").decode()
    cat_ax = chart.partition("<catAx>")[2].partition("</catAx>")[0]
    val_ax = chart.partition("<valAx>")[2].partition("</valAx>")[0]
    assert cat_ax and val_ax, chart
    assert '<orientation val="maxMin"' in cat_ax  # first category on the right
    assert '<crosses val="max"' not in val_ax  # crossing at the reversed axis's start: right
