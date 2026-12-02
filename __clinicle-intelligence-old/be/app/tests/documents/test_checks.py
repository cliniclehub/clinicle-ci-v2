import docx
from docx.opc.constants import RELATIONSHIP_TYPE as RT
from docx.oxml.ns import qn
from PIL import Image
from pypdf import PdfReader

from clinicle_app.documents import checks
from clinicle_app.documents.messages import Problem

from . import conftest
from .conftest import texts


def render(job, tmp_path, kind, spec):
    return conftest.render(job, kind, spec).report


def sheet(rows, **extra):
    columns = [{"header": "A", "type": "number"}, {"header": "B", "type": "number"}]
    return {"name": "Data", "columns": columns, "rows": rows, **extra}


def test_formula_errors_after_recalculation_are_reported(job, tmp_path):
    spec = {"title": "Broken", "sheets": [sheet([[1, "=A2/0"], [2, "=NOSUCH(A3)"], [3, "=A4*2"]])]}

    report = render(job, tmp_path, "workbook", spec)

    assert not report["ok"]
    assert report["preview"] and report["pages"] > 0
    problems = " | ".join(texts(report))
    assert "Data!B2" in problems and "#DIV/0!" in problems, problems
    assert "Data!B3" in problems and "#NAME?" in problems, problems
    assert "B4" not in problems


def test_empty_sheet_is_flagged(job, tmp_path):
    spec = {"title": "Empty", "sheets": [sheet([[1, 2]]), sheet([], name="Nothing")]}

    report = render(job, tmp_path, "workbook", spec)

    assert texts(report) == ['sheet "Nothing" has no rows']


def test_empty_document_is_flagged(job, tmp_path):
    report = render(job, tmp_path, "document", {"title": "Empty", "blocks": []})

    assert texts(report) == ["the document has no content"]


def test_arabic_text_without_its_font_in_the_preview_is_flagged(job, tmp_path):
    spec = {
        "title": "عرض",
        "style": {"font_arabic": "No Such Font"},
        "slides": [{"type": "bullets", "title": "الملخص", "bullets": ["نص عربي"]}],
    }

    report = render(job, tmp_path, "presentation", spec)

    assert texts(report) == ['the preview does not embed the Arabic font "No Such Font"']


def test_image_that_is_not_an_image_is_reported_in_pdf_and_docx(job, tmp_path):
    (tmp_path / "bad.png").write_text("not an image")
    spec = {"title": "t2", "blocks": [{"type": "image", "path": "bad.png", "caption": "c"}]}

    for kind in ("pdf", "document"):
        report = render(job, tmp_path, kind, spec)

        assert texts(report) == ['image is not a PNG or JPEG: "bad.png"'], kind


def test_arabic_speaker_notes_do_not_require_the_arabic_font_in_the_preview(job, tmp_path):
    spec = {
        "title": "Rooms",
        "language": "en",
        "slides": [
            {
                "type": "bullets",
                "title": "Status",
                "bullets": ["All rooms open"],
                "notes": "ملاحظة للمقدم",
            }
        ],
    }

    report = render(job, tmp_path, "presentation", spec)

    assert report["ok"], report["problems"]


def test_arabic_sheet_name_does_not_require_the_arabic_font_in_the_preview(job, tmp_path):
    spec = {"title": "Costs", "language": "en", "sheets": [sheet([[1, 2]], name="التكاليف")]}

    report = render(job, tmp_path, "workbook", spec)

    assert report["ok"], report["problems"]


def test_the_preview_never_draws_a_picture_linked_from_the_local_disk(tmp_path):
    """S-7: a docx from outside may link `file:///…`; LibreOffice must not read that file into the preview."""
    secret = tmp_path / "secret" / "x.png"
    secret.parent.mkdir()
    Image.new("RGB", (40, 40), "#dc2626").save(secret)
    made = docx.Document()
    made.add_picture(str(secret))
    blip = made.element.xpath(".//a:blip")[0]
    blip.set(qn("r:link"), made.part.relate_to(secret.as_uri(), RT.IMAGE, is_external=True))
    del blip.attrib[qn("r:embed")]
    file = tmp_path / "linked.docx"
    made.save(str(file))
    problems: list[Problem] = []

    preview = checks.preview(file, problems, 120)

    assert problems == [] and preview is not None
    assert [len(page.images) for page in PdfReader(preview).pages] == [0]
