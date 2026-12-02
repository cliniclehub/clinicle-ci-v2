import docx
import pytest
from docx.oxml.ns import qn

from clinicle_app.documents import document
from clinicle_app.documents.rtl import has_arabic
from clinicle_app.documents.specs import DocumentSpec
from clinicle_app.documents.themes import THEMES

SPEC = DocumentSpec.model_validate(
    {
        "title": "تقرير العمليات الشهري",
        "blocks": [
            {
                "type": "paragraph",
                "text": "بلغ عدد المواعيد **1,250** موعداً بزيادة 8% في شهر March 2026.",
            },
            {"type": "paragraph", "text": "The English summary stays left to right."},
            {"type": "table", "columns": ["القسم", "العدد"], "rows": [["الاستقبال", 12]]},
        ],
    }
)


def render(tmp_path):
    path = tmp_path / "out.docx"
    assert document.render(SPEC, path, tmp_path) == []
    return docx.Document(path)


def paragraph(doc, start):
    return next(p for p in doc.paragraphs if p.text.startswith(start))


def test_arabic_paragraph_is_bidi_and_arabic_runs_are_rtl(tmp_path):
    p = paragraph(render(tmp_path), "بلغ")

    assert p._p.pPr.find(qn("w:bidi")) is not None  # pyright: ignore[reportOptionalMemberAccess]
    runs = [(r.text, r._r.rPr is not None and r._r.rPr.find(qn("w:rtl")) is not None) for r in p.runs]
    assert all(rtl for text, rtl in runs if has_arabic(text)), runs
    assert not any(rtl for text, rtl in runs if not has_arabic(text)), runs  # 1,250 / March 2026 keep their order


def test_mostly_english_paragraph_in_arabic_document_stays_ltr(tmp_path):
    p = paragraph(render(tmp_path), "The English")

    assert p._p.pPr is None or p._p.pPr.find(qn("w:bidi")) is None
    assert not p._p.xpath(".//w:rtl")


@pytest.mark.parametrize("style", ["Normal", "Heading 1", "Title"])
def test_styles_set_complex_script_font_size_and_arabic_language(tmp_path, style):
    rpr = render(tmp_path).styles[style].element.rPr  # pyright: ignore[reportAttributeAccessIssue]

    fonts = rpr.find(qn("w:rFonts"))
    assert fonts.get(qn("w:cs")) == THEMES["clinic"].font_arabic
    assert not [name for name in fonts.attrib if name.lower().endswith("theme")]  # would override w:cs
    assert rpr.find(qn("w:szCs")) is not None
    assert rpr.find(qn("w:lang")).get(qn("w:bidi")) == "ar-SA"


def test_arabic_table_is_visually_right_to_left(tmp_path):
    table = render(tmp_path).tables[0]

    assert table._tbl.tblPr.find(qn("w:bidiVisual")) is not None
