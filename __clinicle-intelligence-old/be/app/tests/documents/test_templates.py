import json
from pathlib import Path

import docx
import openpyxl
import pytest
from docx.oxml.ns import qn
from docx.shared import RGBColor
from pptx import Presentation

from clinicle_app.documents import document, presentation, workbook
from clinicle_app.documents.messages import Problem
from clinicle_app.documents.specs import DocumentSpec, PresentationSpec, WorkbookSpec

SAMPLES = Path(__file__).resolve().parent / "samples"
KINDS = {
    "docx": (document, DocumentSpec, "document-en.json"),
    "pptx": (presentation, PresentationSpec, "presentation-en.json"),
    "xlsx": (workbook, WorkbookSpec, "workbook-en.json"),
}


def render(tmp_path, ext, template):
    module, spec_type, name = KINDS[ext]
    data = json.loads((SAMPLES / name).read_text(encoding="utf-8"))
    out = tmp_path / f"out.{ext}"
    problems = module.render(spec_type.model_validate({**data, "template": template}), out, SAMPLES)
    return out, problems


def test_docx_template_keeps_its_styles_and_loses_its_body(tmp_path):
    out, problems = render(tmp_path, "docx", "template.docx")

    assert problems == []
    doc = docx.Document(out)
    fonts = doc.styles["Normal"].element.rPr.find(qn("w:rFonts"))  # pyright: ignore[reportAttributeAccessIssue]
    assert fonts.get(qn("w:ascii")) == "Noto Serif"
    assert str(doc.styles["Heading 1"].font.color.rgb) == "C00000"  # pyright: ignore[reportAttributeAccessIssue]
    assert "Template Note" in [s.name for s in doc.styles]
    assert "Template placeholder text" not in [p.text for p in doc.paragraphs]
    assert "Summary of the month" in [p.text for p in doc.paragraphs]
    assert [t.style.name for t in doc.tables] == ["Light Grid Accent 1"]  # pyright: ignore[reportOptionalMemberAccess]


def test_pptx_template_keeps_its_master_layouts_and_size(tmp_path):
    out, problems = render(tmp_path, "pptx", "template.pptx")

    assert problems == []
    template, prs = Presentation(SAMPLES / "template.pptx"), Presentation(out)  # pyright: ignore[reportArgumentType]
    assert (prs.slide_width, prs.slide_height) == (template.slide_width, template.slide_height)
    assert "Template band" in [s.name for s in prs.slide_master.shapes]
    assert [lay.name for lay in prs.slide_layouts] == [lay.name for lay in template.slide_layouts]
    assert len(prs.slides) == 25  # the template's own slide is gone
    assert all(s.follow_master_background for s in prs.slides)  # no theme background


def test_pptx_template_keeps_image_bullets_and_the_chart_takeaway(tmp_path):
    out, _ = render(tmp_path, "pptx", "template.pptx")

    data = json.loads((SAMPLES / "presentation-en.json").read_text(encoding="utf-8"))
    slides = Presentation(out).slides

    def texts(n):
        return [s.text_frame.text for s in slides[n - 1].shapes if s.has_text_frame]  # pyright: ignore[reportAttributeAccessIssue]

    for bullet in data["slides"][12]["bullets"]:
        assert any(bullet in t for t in texts(13)), bullet
    assert any(data["slides"][7]["takeaway"] in t for t in texts(8))


def test_pptx_template_reports_a_title_picture_it_does_not_show(tmp_path):
    slide = {"type": "title", "title": "T", "path": "waiting-area.png"}
    data = {"title": "T", "template": "template.pptx", "slides": [slide]}

    problems = presentation.render(PresentationSpec.model_validate(data), tmp_path / "out.pptx", SAMPLES)

    assert problems == [Problem("template.title_picture", slide=1)]


def test_xlsx_template_keeps_its_sheets_and_named_styles(tmp_path):
    out, problems = render(tmp_path, "xlsx", "template.xlsx")

    assert problems == []
    wb = openpyxl.load_workbook(out)
    assert wb.sheetnames == ["About", "Budget", "Training schedule"]
    assert "Clinic Header" in wb.named_styles
    about = wb["About"]["A1"]
    assert about.value == "Template workbook" and about.font.color.rgb == "00C00000"
    assert wb["Budget"]["A1"].fill.fill_type is None  # no theme fill over the template's look


@pytest.mark.parametrize("ext", KINDS)
def test_missing_template_is_reported_and_the_theme_used(tmp_path, ext):
    out, problems = render(tmp_path, ext, f"missing.{ext}")

    assert problems == [Problem("template.missing", {"template": f"missing.{ext}"})]
    assert out.exists()


@pytest.mark.parametrize("ext", KINDS)
def test_template_of_the_wrong_kind_is_reported(tmp_path, ext):
    wrong = "template.pptx" if ext == "docx" else "template.docx"

    out, problems = render(tmp_path, ext, wrong)

    assert problems == [Problem("template.type", {"ext": ext, "template": wrong})]
    assert out.exists()


def test_docx_template_without_the_styles_used_is_reported_and_the_theme_used(tmp_path):
    template = docx.Document()
    style = template.styles["List Bullet"].element
    style.getparent().remove(style)  # pyright: ignore[reportOptionalMemberAccess]
    template.save(tmp_path / "plain.docx")
    spec = DocumentSpec.model_validate(
        {"title": "T", "template": "plain.docx", "blocks": [{"type": "bullets", "items": ["a"]}]}
    )

    problems = document.render(spec, tmp_path / "out.docx", tmp_path)

    assert problems == [Problem("template.styles", {"styles": "List Bullet"})]
    assert docx.Document(tmp_path / "out.docx").paragraphs[0].style.name == "List Bullet"  # pyright: ignore[reportOptionalMemberAccess]


def test_docx_template_needs_only_the_styles_its_blocks_use(tmp_path):
    template = docx.Document()
    style = template.styles["Caption"].element
    style.getparent().remove(style)  # pyright: ignore[reportOptionalMemberAccess]
    template.styles["Heading 1"].font.color.rgb = RGBColor(0xC0, 0, 0)  # pyright: ignore[reportAttributeAccessIssue]
    template.save(tmp_path / "letterhead.docx")
    blocks = [{"type": "heading", "text": "H"}, {"type": "paragraph", "text": "p"}]
    spec = DocumentSpec.model_validate({"title": "T", "template": "letterhead.docx", "blocks": blocks})

    problems = document.render(spec, tmp_path / "out.docx", tmp_path)

    assert problems == []
    assert str(docx.Document(tmp_path / "out.docx").styles["Heading 1"].font.color.rgb) == "C00000"  # pyright: ignore[reportAttributeAccessIssue]


def test_docx_template_keeps_its_own_header_and_footer_text(tmp_path):
    template = docx.Document()
    section = template.sections[0]
    section.header.paragraphs[0].text = "Al Noor Clinic - Letterhead"
    section.footer.paragraphs[0].text = "Al Noor Clinic, Riyadh"
    template.save(tmp_path / "t.docx")
    spec = DocumentSpec.model_validate(
        {
            "title": "Monthly report",
            "template": "t.docx",
            "page_numbers": True,
            "blocks": [{"type": "paragraph", "text": "x"}],
        }
    )

    assert document.render(spec, tmp_path / "out.docx", tmp_path) == []

    out = docx.Document(str(tmp_path / "out.docx")).sections[0]
    assert [p.text for p in out.header.paragraphs] == ["Al Noor Clinic - Letterhead"]
    own = next(p for p in out.footer.paragraphs if p.text == "Al Noor Clinic, Riyadh")
    assert own.paragraph_format.line_spacing != docx.shared.Pt(1)  # pyright: ignore[reportAttributeAccessIssue]
    assert "PAGE" in out.footer._element.xml
