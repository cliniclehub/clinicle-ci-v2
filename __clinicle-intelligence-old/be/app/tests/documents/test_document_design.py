import json
import shutil
import subprocess
from io import BytesIO
from pathlib import Path

import docx
import matplotlib.pyplot as plt
import pytest
from docx.oxml.ns import qn
from pydantic import ValidationError
from pypdf import PdfReader

from clinicle_app.documents import charts, design, document, pdf
from clinicle_app.documents.rtl import has_arabic
from clinicle_app.documents.specs import Chart, DocumentSpec
from clinicle_app.documents.themes import THEMES, palette

from . import conftest

FIXTURES = Path(__file__).resolve().parent / "fixtures"
OPENERS = {"document": docx.Document, "pdf": PdfReader}


def new_blocks(ar: bool) -> dict:
    """A spec using the cover and every new or restyled block, in Arabic or English."""
    t = (lambda a, e: a) if ar else (lambda a, e: e)
    series = [
        {"name": t("الحجوزات", "Booked"), "values": [310, 280, 420]},
        {"name": t("الحضور", "Attended"), "values": [290, 250, 401]},
    ]
    categories = [
        t("الأسنان", "Dentistry"),
        t("الأطفال", "Paediatrics"),
        t("الاستقبال", "Front desk"),
    ]
    return {
        "title": t("مراجعة التصميم", "Design check"),
        "cover": {
            "label": t("تقرير شهري", "Monthly report"),
            "title": t("تقرير العمليات الشهري", "Monthly operations report"),
            "subtitle": t("قسم العمليات — أكتوبر 2026", "Operations — October 2026"),
            "author": t("إدارة العمليات", "Operations management"),
            "date": t("1 نوفمبر 2026", "1 November 2026"),
        },
        "footer": t("للاستخدام الداخلي", "Internal use only"),
        "blocks": [
            {"type": "heading", "level": 1, "text": t("ملخص الشهر", "Summary of the month")},
            {
                "type": "stats",
                "items": [
                    {"value": "1,250", "label": t("موعد", "Appointments"), "delta": "+8%"},
                    {"value": "94%", "label": t("نسبة الحضور", "Attendance"), "delta": "-2%"},
                    {"value": "14", "label": t("دقيقة انتظار", "Minutes waiting")},
                ],
            },
            {
                "type": "summary",
                "items": [t("افتتاح غرفة انتظار ثانية.", "A second waiting room opened.")],
            },
            {
                "type": "quote",
                "text": t("أصبح الحجز أسرع بكثير.", "Booking is much faster now."),
                "attribution": t("مشرف الاستقبال", "Front-desk supervisor"),
            },
            {"type": "divider"},
            {
                "type": "chart",
                "chart_type": "bar",
                "title": t("المواعيد حسب القسم", "Appointments by department"),
                "categories": categories,
                "series": series,
            },
            {"type": "chart", "chart_type": "line", "categories": categories, "series": series},
            {"type": "chart", "chart_type": "pie", "categories": categories, "series": series[:1]},
            {
                "type": "callout",
                "title": t("ملاحظة", "Note"),
                "text": t("يبدأ الجدول الجديد يوم الأحد.", "The new rota starts on Sunday."),
            },
            {
                "type": "table",
                "columns": [t("القسم", "Department"), t("المواعيد", "Appointments")],
                "rows": [[categories[0], 310], [categories[1], 280]],
            },
        ],
    }


def render(job, kind, spec):
    done = conftest.render(job, kind, spec)
    assert "errors" not in done.report, done.report
    return done.out, done.report


# --- 1. every new block validates, renders in every theme and opens ------------------------


@pytest.mark.parametrize("theme", THEMES)
@pytest.mark.parametrize("kind", ["document", "pdf"])
def test_new_blocks_render_in_every_theme(job, tmp_path, kind, theme):
    out, report = render(job, kind, {**new_blocks(ar=False), "theme": theme})

    assert report["ok"], report["problems"]
    OPENERS[kind](out / report["file"])
    if kind == "document":
        doc = docx.Document(out / report["file"])
        assert len(doc.inline_shapes) >= 3  # one picture per chart


# --- 2. right to left ------------------------------------------------------------------------


def word_x(pdf: Path, word: str) -> float:
    """The left edge of `word` on the page that shows it (pdftotext -bbox)."""
    html = subprocess.run(
        ["/usr/bin/pdftotext", "-bbox", str(pdf), "-"], capture_output=True, text=True, check=True
    ).stdout
    for line in html.splitlines():
        if f">{word}</word>" in line:
            return float(line.split('xMin="')[1].split('"')[0])
    raise AssertionError(f"{word} not in {pdf.name}")


@pytest.mark.parametrize("kind", ["document", "pdf"])
def test_arabic_stats_cards_run_right_to_left(job, tmp_path, kind):
    out, report = render(job, kind, new_blocks(ar=True))

    assert report["ok"], report["problems"]
    preview = out / report["preview"]
    assert word_x(preview, "1,250") > word_x(preview, "94%") > word_x(preview, "14")


def test_arabic_docx_new_blocks_are_bidi_and_rtl(tmp_path):
    spec = DocumentSpec.model_validate(new_blocks(ar=True))
    path = tmp_path / "out.docx"

    assert document.render(spec, path, tmp_path) == []

    doc = docx.Document(path)
    parts = [doc.element.body] + [part._element for s in doc.sections for part in (s.header, s.footer)]  # pyright: ignore[reportAttributeAccessIssue]
    paragraphs = [p for part in parts for p in part.iter(qn("w:p"))]
    arabic = [p for p in paragraphs if has_arabic("".join(p.itertext()))]
    assert len(arabic) > 15
    for p in arabic:
        assert p.find(f"{qn('w:pPr')}/{qn('w:bidi')}") is not None, "".join(p.itertext())
        for r in p.iter(qn("w:r")):
            if has_arabic("".join(r.itertext())):
                assert r.find(f"{qn('w:rPr')}/{qn('w:rtl')}") is not None
    tables = [t for part in parts for t in part.iter(qn("w:tbl"))]
    assert len(tables) >= 6  # cover, stats, summary, quote, callout, table, footer
    assert all(t.find(f"{qn('w:tblPr')}/{qn('w:bidiVisual')}") is not None for t in tables)


# --- 3. limits ---------------------------------------------------------------------------------


def test_over_long_stat_value_is_a_readable_spec_error(job, tmp_path):
    spec = new_blocks(ar=False)
    spec["blocks"][1]["items"][0]["value"] = "1,234,567.89"

    done = conftest.render(job, "pdf", spec)

    assert done.report["errors"] == ["blocks[1].items[0].value: String should have at most 10 characters"]


@pytest.mark.parametrize("cards", [2, 3, 4])
def test_stat_value_at_the_limit_steps_down_to_fit_its_card(cards):
    value = "8,888,888%"  # 10 characters, the limit

    size = design.stat_value_size(value, cards)

    assert design.text_width(value, size) <= design.stat_inner_width_pt(cards)
    assert design.stat_value_size("94%", cards) == design.STAT_VALUE_PT
    if cards == 4:  # too wide for a quarter of the page at full size
        assert size < design.STAT_VALUE_PT


def test_cover_title_at_the_limit_fits_the_cover_block():
    title = ("Quarterly operations and patient services review " * 2)[:90]

    size = design.cover_title_size(title)

    assert size < design.COVER_TITLE_PT
    assert design.lines(title, size, design.COVER_WIDTH_PT) <= design.COVER_TITLE_LINES


def test_cover_title_fit_uses_the_cover_text_box():
    box = (design.PAGE_W_CM - 2 * design.COVER_SIDE_CM) * design.CM  # the docx and pdf box
    title = "operations patient services services services clinic operations"

    size = design.cover_title_size(title)

    assert pytest.approx(box) == design.COVER_WIDTH_PT
    assert design.lines(title, size, box) <= design.COVER_TITLE_LINES


def chart(chart_type, categories, *values):
    series = [{"name": f"s{i}", "values": list(v)} for i, v in enumerate(values)]
    return Chart.model_validate({"type": "chart", "chart_type": chart_type, "categories": categories, "series": series})


def edges_blank(png: bytes, px: int = 2) -> bool:
    """No ink in the outer `px` pixels: nothing is cut by the image edge."""
    image = plt.imread(BytesIO(png), format="png")[..., :3]
    return all((band > 0.98).all() for band in (image[:px], image[-px:], image[:, :px], image[:, -px:]))


@pytest.mark.parametrize("rtl", [False, True])
def test_chart_tick_labels_stay_inside_the_image(rtl):
    block = chart("bar", ["Q1", "Q2", "Q3"], [1, 2, 3], [2, 3, 4])

    assert edges_blank(charts.png(block, THEMES["clinic"], rtl))


@pytest.mark.parametrize("values", [[-5, 10], [0, 0]])
def test_pie_with_negative_or_no_values_is_a_spec_error(values):
    with pytest.raises(ValidationError, match="pie"):
        chart("pie", ["a", "b"], values)


def test_pie_with_too_many_slices_is_a_spec_error():
    with pytest.raises(ValidationError, match="at most 8"):
        chart("pie", [f"d{i}" for i in range(9)], range(1, 10))


def test_pie_at_the_slice_limit_has_distinct_colours_and_fits_the_image():
    names = [f"Department number {i}" for i in range(1, 9)]
    block = chart("pie", names, range(1, 9))

    assert len(set(palette(THEMES["clinic"], 8))) == 8
    assert edges_blank(charts.png(block, THEMES["clinic"], False))


# --- 4. old specs ------------------------------------------------------------------------------


@pytest.mark.parametrize("name", [p.name for p in sorted(FIXTURES.glob("legacy-*.json"))])
def test_legacy_specs_still_render(job, tmp_path, name):
    shutil.copytree(FIXTURES, tmp_path, dirs_exist_ok=True)  # the images the specs name
    kind = name.removeprefix("legacy-").split("-")[0]

    done = conftest.render(job, kind, json.loads((FIXTURES / name).read_text(encoding="utf-8")))

    assert done.report["ok"], done.report


def test_delta_colour_follows_delta_good():
    from clinicle_app.documents.design import NEGATIVE, POSITIVE, delta_colour

    assert delta_colour("+6%") == POSITIVE
    assert delta_colour("-3%") == NEGATIVE
    assert delta_colour("-18%", good=True) == POSITIVE  # a shorter wait is good news
    assert delta_colour("+2", good=False) == NEGATIVE
    assert delta_colour("12") is None


def test_delta_arrow_follows_the_sign_not_good_or_bad():
    from clinicle_app.documents.design import delta_arrow

    assert [delta_arrow(d) for d in ("+6%", "-2%", "−3", "12", " +1")] == ["▲ ", "▼ ", "▼ ", "", "▲ "]


def test_a_stat_delta_shows_the_arrow_of_its_sign_in_the_colour_of_its_meaning(tmp_path):
    spec = DocumentSpec.model_validate(
        {
            "title": "t",
            "blocks": [
                {
                    "type": "stats",
                    "items": [
                        {"value": "9", "label": "Wait", "delta": "-2%", "delta_good": True},
                        {"value": "9", "label": "Calls", "delta": "+4%", "delta_good": False},
                    ],
                }
            ],
        }
    )
    out = tmp_path / "d.docx"
    document.render(spec, out, tmp_path)

    runs = {r.text: r for t in docx.Document(str(out)).tables for c in t._cells for p in c.paragraphs for r in p.runs}
    fall, rise = runs["▼ -2%"], runs["▲ +4%"]
    assert str(fall.font.color.rgb) == design.POSITIVE[1:]
    assert str(rise.font.color.rgb) == design.NEGATIVE[1:]


def test_a_pdf_stat_delta_shows_the_arrow_of_its_sign(tmp_path):
    spec = DocumentSpec.model_validate(
        {
            "title": "t",
            "blocks": [
                {
                    "type": "stats",
                    "items": [
                        {"value": "12%", "label": "No-shows", "delta": "-2%", "delta_good": True},
                        {"value": "9", "label": "Wait", "delta": "+4%", "delta_good": False},
                    ],
                }
            ],
        }
    )
    out = tmp_path / "d.pdf"
    pdf.render(spec, out, tmp_path)

    text = PdfReader(out).pages[0].extract_text()
    assert "▼ -2%" in text and "▲ +4%" in text
    assert "▲ -2%" not in text and "▼ +4%" not in text


def test_pdf_table_numbers_get_thousands_separators(tmp_path):
    spec = DocumentSpec.model_validate(
        {"title": "t", "blocks": [{"type": "table", "columns": ["Revenue"], "rows": [["2430"], ["18500"]]}]}
    )
    out = tmp_path / "d.pdf"
    pdf.render(spec, out, tmp_path)

    text = PdfReader(out).pages[0].extract_text()
    assert "2,430" in text and "18,500" in text


@pytest.mark.parametrize("header", ["File no.", "Year (AH)", "Patient ID", "MRN", "Postcode", "رقم الملف", "السنة"])
def test_identifier_and_year_columns_get_no_separators(header):
    block = DocumentSpec.model_validate(
        {"title": "t", "blocks": [{"type": "table", "columns": [header], "rows": [["48213"], ["1445"]]}]}
    ).blocks[0]

    assert [row[0] for row in design.format_numbers(block)] == ["48213", "1445"]


@pytest.mark.parametrize("header", ["Number of visits", "No-shows", "# of visits", "المعدل العام"])
def test_a_count_column_still_gets_separators(header):
    block = DocumentSpec.model_validate(
        {"title": "t", "blocks": [{"type": "table", "columns": [header], "rows": [["2430"]]}]}
    ).blocks[0]

    assert design.format_numbers(block) == [["2,430"]]


@pytest.mark.parametrize(
    ("values", "formatted"),
    [
        ([2430, 12, 1234567.5], ["2,430", "12", "1,234,567.5"]),  # numbers
        (["2430", "-15000", "1200.50", "980"], ["2,430", "-15,000", "1,200.50", "980"]),  # plain numeric text
        ([2430, 2027, 1999], ["2,430", "2027", "1999"]),  # years stay years
        (["0501234567", "9665012345678", "+966501234567", "007842"], None),  # codes: not touched
        (["A1234", "2430", "5000", "INV 20240"], None),  # mostly text, so no column of numbers
        (["٢٤٣٠", "2430", "3000"], ["٢٤٣٠", "2,430", "3,000"]),  # Arabic-Indic digits are kept as given
    ],
)
def test_table_numbers_get_thousands_separators_only_in_numeric_columns(values, formatted):
    block = DocumentSpec.model_validate(
        {"title": "t", "blocks": [{"type": "table", "columns": ["c"], "rows": [[v] for v in values]}]}
    ).blocks[0]

    got = [row[0] for row in design.format_numbers(block)]

    assert got == (formatted or [str(v) for v in values])
