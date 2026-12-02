"""The Clinicle brand: the default theme's colours, fonts, logo, letterhead, memo and slide layouts.
Another theme and a user's own template never get the logo."""

import io
import json

import docx
import openpyxl
import pytest
from PIL import Image
from pptx import Presentation
from pptx.oxml.ns import qn
from pptx.util import Inches
from pypdf import PdfReader

from clinicle_app.documents import brand, document, html_deck, layouts, pdf, presentation, workbook
from clinicle_app.documents.looks import LOOKS
from clinicle_app.documents.specs import DocumentSpec, PresentationSpec, WorkbookSpec
from clinicle_app.documents.themes import THEMES

from .test_html_deck import deck, px
from .test_slides import SAMPLES, load, named, render

LETTER = {
    "title": "Letter to the supplier",
    "footer": "Purchasing",
    "blocks": [
        {"type": "heading", "text": "Order of gloves", "label": "Internal memo"},
        {"type": "paragraph", "text": "**To:** Purchasing"},
        {"type": "paragraph", "text": "We need 40 boxes of gloves by Sunday."},
    ],
}
COVER = {"label": "Monthly report", "title": "Monthly operations report", "author": "Operations"}
W_DOCX = "{http://schemas.openxmlformats.org/wordprocessingml/2006/main}"


def write_docx(tmp_path, data, base=None):
    out = tmp_path / "out.docx"
    assert document.render(DocumentSpec.model_validate(data), out, base or tmp_path) == []
    return docx.Document(str(out))


def write_pdf(tmp_path, data):
    out = tmp_path / "out.pdf"
    assert pdf.render(DocumentSpec.model_validate(data), out, tmp_path) == []
    return PdfReader(out)


def pictures(part) -> int:
    return len(part._element.findall(".//" + qn("pic:pic")))


def text_of(part) -> str:
    return "".join(t.text or "" for t in part._element.iter(f"{W_DOCX}t"))


def images_on(page) -> int:
    """Pictures drawn on a pdf page, directly or inside a form (WeasyPrint draws backgrounds as patterns)."""
    count, seen = 0, set()

    def walk(resources):
        nonlocal count
        for kind in ("/XObject", "/Pattern"):
            for ref in (resources or {}).get(kind, {}).values():
                obj = ref.get_object()
                if id(obj) in seen:
                    continue
                seen.add(id(obj))
                if obj.get("/Subtype") == "/Image":
                    count += 1
                walk(obj.get("/Resources"))

    walk(page.get("/Resources"))
    return count


def test_the_default_theme_is_the_clinicle_brand_and_no_other_theme_is():
    t = THEMES["clinic"]

    assert [name for name, theme in THEMES.items() if theme.brand] == ["clinic"]
    assert DocumentSpec.model_validate(LETTER).theme == "clinic"
    assert (t.accent, t.font_latin, t.heading_font_latin) == ("#5EDEC8", "Inter Tight", "Nunito")
    assert t.font_arabic == t.heading_font_arabic == "IBM Plex Sans Arabic"  # the brand has no Arabic face


def test_the_logos_ship_in_the_package_trimmed_to_their_drawing():
    assert brand.LOGOS == ("horizontal", "stacked")
    for name in brand.LOGOS:
        logo = Image.open(io.BytesIO(brand.logo(name)))
        assert logo.getchannel("A").getbbox() == (0, 0, *logo.size), name  # no empty margin to place around
    assert brand.ratio("horizontal") > 3 > brand.ratio("stacked") > 1.5


# --- Word and PDF ------------------------------------------------------------------------------


@pytest.mark.parametrize("language", ["en", "ar"])
def test_a_brand_word_file_has_the_letterhead_and_keeps_its_footer_and_page_numbers(tmp_path, language):
    doc = write_docx(tmp_path, {**LETTER, "language": language})

    section = doc.sections[-1]
    assert pictures(section.header) == 1  # the logo
    footer = text_of(section.footer)
    assert brand.TAGLINE.upper() in footer and "Purchasing" in footer
    assert section.footer._element.findall(".//" + qn("w:fldSimple"))  # page X of Y
    assert "Letter to the supplier" not in text_of(section.header)  # the logo stands in for the title


def test_a_brand_word_cover_carries_the_logo(tmp_path):
    doc = write_docx(tmp_path, {**LETTER, "cover": COVER})

    cover = doc.tables[0]
    assert pictures(cover) == 1
    assert "Monthly operations report" in text_of(cover)


@pytest.mark.parametrize("theme", ["formal", "ocean", "midnight"])
def test_another_theme_gets_no_logo_and_no_tagline(tmp_path, theme):
    doc = write_docx(tmp_path, {**LETTER, "theme": theme, "cover": COVER})

    assert pictures(doc.sections[-1].header) == 0 and pictures(doc.tables[0]) == 0
    assert brand.TAGLINE.upper() not in text_of(doc.sections[-1].footer)
    assert "Letter to the supplier" in text_of(doc.sections[-1].header)


def test_a_users_word_template_wins_over_the_brand(tmp_path):
    doc = write_docx(
        tmp_path,
        {**json.loads((SAMPLES / "document-en.json").read_text("utf-8")), "template": "template.docx"},
        SAMPLES,
    )

    assert all(pictures(s.header) == 0 for s in doc.sections)
    assert all(brand.TAGLINE.upper() not in text_of(s.footer) for s in doc.sections)


def test_a_heading_label_is_a_small_line_above_its_heading(tmp_path):
    doc = write_docx(tmp_path, LETTER)

    texts = [p.text for p in doc.paragraphs]
    label = doc.paragraphs[texts.index("Internal memo")]
    assert texts[texts.index("Internal memo") + 1] == "Order of gloves"
    assert label.paragraph_format.keep_with_next
    assert str(label.runs[0].font.color.rgb) == layouts.readable(THEMES["clinic"].accent, "#FFFFFF")[1:]


def test_a_brand_pdf_has_the_logo_on_every_page_and_the_tagline(tmp_path):
    reader = write_pdf(
        tmp_path,
        {**LETTER, "blocks": LETTER["blocks"] + [{"type": "page_break"}, {"type": "paragraph", "text": "Two"}]},
    )

    assert len(reader.pages) == 2 and all(images_on(page) == 1 for page in reader.pages)
    text = reader.pages[0].extract_text()
    assert brand.TAGLINE.upper() in text and "INTERNAL MEMO" in text and "Purchasing" in text  # capitals by CSS


def text_starts(page) -> list[tuple[str, float]]:
    """Each piece of text pypdf finds on `page`, with the x (pt from the left) where its line starts."""
    starts: list[tuple[str, float]] = []

    def visit(text, cm, tm, _font, _size):
        if text.strip():
            starts.append((text.strip(), cm[0] * tm[4] + cm[2] * tm[5] + cm[4]))

    page.extract_text(visitor_text=visit)
    return starts


@pytest.mark.parametrize("language", ["en", "ar"])
def test_a_brand_pdf_footer_tagline_starts_where_the_footer_text_starts(tmp_path, language):
    reader = write_pdf(tmp_path, {**LETTER, "language": language})

    tagline = next(x for text, x in text_starts(reader.pages[0]) if brand.TAGLINE.upper() in text)
    width = float(reader.pages[0].mediabox.width)
    if language == "en":
        assert tagline < width / 4  # at the left margin
    else:  # right to left: it ends at the right margin, like the footer text above it
        assert tagline > width / 2


def test_a_brand_pdf_cover_carries_the_logo_and_another_theme_has_none(tmp_path):
    brand_pdf = write_pdf(tmp_path, {**LETTER, "cover": COVER})
    formal = write_pdf(tmp_path, {**LETTER, "cover": COVER, "theme": "formal"})

    assert images_on(brand_pdf.pages[0]) == 1  # the cover has no header: the logo is its own
    assert all(images_on(page) == 0 for page in formal.pages)
    assert brand.TAGLINE.upper() not in formal.pages[1].extract_text()


# --- PowerPoint ----------------------------------------------------------------------------------


def colour(shape) -> str:
    return "#" + str(shape.text_frame.paragraphs[0].runs[0].font.color.rgb)


def boxes_meet(a, b) -> bool:
    return (
        a.left < b.left + b.width
        and b.left < a.left + a.width
        and a.top < b.top + b.height
        and b.top < a.top + a.height
    )


@pytest.mark.parametrize("name", ["presentation-en.json", "presentation-ar.json"])
def test_brand_title_and_closing_slides_centre_the_stacked_logo_over_a_two_tone_headline(tmp_path, name):
    prs = render(tmp_path, load(name))
    clinic = THEMES["clinic"]

    for slide in (prs.slides[0], prs.slides[-1]):
        shapes = named(slide)
        background = shapes["background"]
        assert str(background.fill.fore_color.rgb) == brand.SKY_MIST[1:]  # pyright: ignore[reportAttributeAccessIssue]
        assert background.width == prs.slide_width
        logo = shapes["logo"]
        assert abs(logo.left + logo.width / 2 - prs.slide_width / 2) <= 1  # pyright: ignore[reportOperatorIssue, reportOptionalOperand]
        assert logo.width / logo.height == pytest.approx(brand.ratio("stacked"), rel=0.01)  # pyright: ignore[reportOperatorIssue, reportOptionalOperand]
        assert colour(shapes["title"]) == clinic.primary
        assert colour(shapes["subtitle"]) == layouts.readable(clinic.accent, brand.SKY_MIST, 3)
        texts = [s for s in slide.shapes if s.has_text_frame and s.text_frame.text]  # pyright: ignore[reportAttributeAccessIssue]
        assert logo.top + logo.height <= min(s.top for s in texts)  # pyright: ignore[reportOperatorIssue]


@pytest.mark.parametrize("look", LOOKS)
@pytest.mark.parametrize("name", ["presentation-en.json", "presentation-ar.json"])
def test_every_other_brand_slide_has_the_small_logo_in_its_top_corner_clear_of_the_content(tmp_path, look, name):
    data = load(name)
    prs = render(tmp_path, {**data, "look": look})

    for number, slide in enumerate(list(prs.slides)[1:-1], 2):
        shapes = named(slide)
        logo = shapes["logo"]
        assert logo.width / logo.height == pytest.approx(brand.ratio("horizontal"), rel=0.01), number  # pyright: ignore[reportOperatorIssue]
        assert logo.top < Inches(0.6), number
        if name.endswith("-en.json"):  # the end corner: clear of the kicker, and of a picture in the start half
            assert logo.left + logo.width == Inches(layouts.W - layouts.SIDE), number  # pyright: ignore[reportOperatorIssue]
        for shape in slide.shapes:
            text = shape.has_text_frame and shape.text_frame.text  # pyright: ignore[reportAttributeAccessIssue]
            if shape.name != "logo" and (text or shape.shape_type == 13):
                assert not boxes_meet(logo, shape), (number, shape.name)
        if "title" in shapes:
            assert colour(shapes["title"]) in (THEMES["clinic"].primary, "#FFFFFF"), number  # blue; white on a colour


def logos(prs) -> list[str]:
    """The shapes of a deck that are the brand logo, by name or by picture."""
    blobs = {brand.logo(name) for name in brand.LOGOS}
    return [
        s.name
        for slide in prs.slides
        for s in slide.shapes
        if s.name == "logo" or (s.shape_type == 13 and s.image.blob in blobs)
    ]


@pytest.mark.parametrize("theme", ["ocean", "formal", "midnight"])
def test_another_themes_deck_has_no_logo(tmp_path, theme):
    prs = render(tmp_path, {**load("presentation-en.json"), "theme": theme})

    assert logos(prs) == []


def test_a_users_pptx_template_wins_over_the_brand(tmp_path):
    out = tmp_path / "out.pptx"
    spec = PresentationSpec.model_validate({**load("presentation-en.json"), "template": "template.pptx"})
    presentation.render(spec, out, SAMPLES)

    assert logos(Presentation(out)) == []


# --- designed decks and workbooks ----------------------------------------------------------------


def test_a_designed_slide_shows_the_brand_logo_by_its_built_in_name(tmp_path):
    prs, problems = deck(
        tmp_path,
        """
        <img src='logo:stacked' style='position:absolute;left:520px;top:60px;width:240px'>
        <img src='logo:horizontal' style='position:absolute;left:64px;top:600px;width:150px'>
        <img src='logo:nope' style='position:absolute;left:900px;top:600px;width:150px'>
        """,
    )

    stacked, horizontal = [s for s in prs.slides[0].shapes if s.shape_type == 13]
    assert abs(px(stacked.width) - 240) <= 2 and px(stacked.width) / px(stacked.height) == pytest.approx(
        brand.ratio("stacked"), rel=0.02
    )
    assert abs(px(horizontal.left) - 64) <= 2 and px(horizontal.width) / px(horizontal.height) == pytest.approx(
        brand.ratio("horizontal"), rel=0.02
    )
    assert problems == ['slide 1: unknown logo: "nope"; use logo:horizontal or logo:stacked']
    assert "Inter Tight" in html_deck.fonts()


def test_a_brand_workbook_takes_the_colours_and_fonts_and_no_logo(tmp_path):
    out = tmp_path / "out.xlsx"
    spec = WorkbookSpec.model_validate(json.loads((SAMPLES / "workbook-en.json").read_text("utf-8")))
    workbook.render(spec, out, SAMPLES)

    sheet = openpyxl.load_workbook(out).worksheets[0]
    assert sheet["A1"].fill.fgColor.rgb.endswith(THEMES["clinic"].primary[1:])
    assert {c.font.name for row in sheet.iter_rows() for c in row if c.value is not None} <= {
        "Inter Tight",
        "IBM Plex Sans Arabic",
    }
    assert sheet._images == []  # pyright: ignore[reportAttributeAccessIssue]
