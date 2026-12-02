import io
import json
import typing
from pathlib import Path

import pytest
from PIL import Image
from pptx import Presentation
from pptx.util import Inches

from clinicle_app.documents import icons, layouts, presentation
from clinicle_app.documents.specs import PresentationSpec, Slide
from clinicle_app.documents.themes import THEMES, roles, shade, tint

from .conftest import render as render_job

HERE = Path(__file__).resolve().parent
SAMPLES, FIXTURES = HERE / "samples", HERE / "fixtures"
SLIDE_TYPES = {
    model.model_fields["type"].annotation.__args__[0] for model in typing.get_args(typing.get_args(Slide)[0])
}


def load(name):
    return json.loads((SAMPLES / name).read_text(encoding="utf-8"))


def render(tmp_path, data, base=SAMPLES):
    tmp_path.mkdir(exist_ok=True)
    path = tmp_path / "deck.pptx"
    problems = presentation.render(PresentationSpec.model_validate(data), path, base)
    assert problems == []
    return Presentation(path)


def named(slide):
    return {shape.name: shape for shape in slide.shapes}


def test_shade_mixes_with_black():
    assert shade("#FF8040", 0) == "#FF8040"
    assert shade("#FF8040", 0.5) == "#804020"
    assert shade("#FF8040", 1) == "#000000"


def test_colour_roles_follow_the_theme():
    theme = THEMES["clinic"]

    assert roles(theme) == {
        "primary": theme.primary,
        "primary_dark": shade(theme.primary, 0.35),
        "primary_soft": tint(theme.primary, 0.90),
        "surface": tint(theme.primary, 0.96),
        "accent": theme.accent,
        "ink": theme.text,
        "muted": theme.muted,
        "rule": theme.table_border,  # added when the documents' roles were merged in
        "white": "#FFFFFF",
    }


@pytest.mark.parametrize("name", ["presentation-en.json", "presentation-ar.json"])
def test_the_sample_decks_use_every_slide_type(name):
    assert {slide["type"] for slide in load(name)["slides"]} == SLIDE_TYPES


def test_every_icon_rasterises_in_the_requested_colour():
    assert len(icons.ICONS) == 40

    for name in icons.ICONS:
        image = Image.open(io.BytesIO(icons.png(name, "#0F766E"))).convert("RGBA")
        opaque = [rgba[:3] for _, rgba in image.getcolors(1 << 16) if rgba[3] == 255]  # pyright: ignore[reportIndexIssue, reportOptionalIterable]
        near = [all(abs(a - b) <= 2 for a, b in zip(rgb, (0x0F, 0x76, 0x6E), strict=False)) for rgb in opaque]
        assert opaque and all(near), name  # strokes that overlap may round by a step or two


def slide_of(prs, data, slide_type):
    index = [s["type"] for s in data["slides"]].index(slide_type)
    return prs.slides[index]


def test_arabic_deck_mirrors_every_position(tmp_path):
    en_data, ar_data = load("presentation-en.json"), load("presentation-ar.json")
    en = render(tmp_path / "en", en_data)
    ar = render(tmp_path / "ar", ar_data)
    width = en.slide_width

    for slide_type in SLIDE_TYPES:
        en_shapes = named(slide_of(en, en_data, slide_type))
        ar_shapes = named(slide_of(ar, ar_data, slide_type))
        assert en_shapes.keys() == ar_shapes.keys(), slide_type
        for name, shape in en_shapes.items():
            mirrored = ar_shapes[name]
            assert mirrored.left == width - shape.left - shape.width, (slide_type, name)  # pyright: ignore[reportOptionalOperand]
            assert mirrored.width == shape.width, (slide_type, name)  # heights follow the text


def test_arabic_sequences_run_right_to_left_and_the_title_block_is_on_the_right(tmp_path):
    data = load("presentation-ar.json")
    prs = render(tmp_path, data)

    for slide_type, prefix in [("stats", "stat"), ("timeline", "milestone"), ("process", "step")]:
        shapes = named(slide_of(prs, data, slide_type))
        xs = [shapes[f"{prefix} {i}"].left for i in range(1, 7) if f"{prefix} {i}" in shapes]
        assert len(xs) >= 3 and xs == sorted(xs, reverse=True), slide_type
    geometric = render(tmp_path / "ocean", {**data, "theme": "ocean"})  # the brand's title slide has no block
    block = named(geometric.slides[0])["title block"]
    assert block.left + block.width == prs.slide_width and block.left > 0


def text_frames(prs):
    for number, slide in enumerate(prs.slides, 1):
        for shape in slide.shapes:
            if shape.has_table or (shape.has_text_frame and shape.text_frame.text):
                yield number, shape


def fullest(word):
    """A deck with every slide type at its most items and every text field at its maximum length."""

    def t(n):
        return (word * n)[:n]

    def items(n, make):
        return [make() for _ in range(n)]

    return {
        "title": t(80),
        "slides": [
            {
                "type": "title",
                "kicker": t(30),
                "title": t(80),
                "subtitle": t(140),
                "date": t(30),
                "author": t(60),
            },
            {"type": "agenda", "kicker": t(30), "title": t(80), "items": items(8, lambda: t(60))},
            {"type": "section", "title": t(80), "subtitle": t(140)},
            {
                "type": "bullets",
                "kicker": t(30),
                "title": t(80),
                "bullets": items(6, lambda: t(120)),
                "takeaway": t(160),
            },
            {
                "type": "stats",
                "title": t(80),
                "items": items(4, lambda: {"value": t(10), "label": t(50), "delta": t(8), "icon": "star"}),
            },
            {
                "type": "timeline",
                "title": t(80),
                "milestones": items(6, lambda: {"date": t(20), "label": t(36), "text": t(80)}),
            },
            {
                "type": "process",
                "title": t(80),
                "steps": items(5, lambda: {"title": t(30), "text": t(90)}),
            },
            {
                "type": "two_column",
                "title": t(80),
                "left_title": t(40),
                "left": items(5, lambda: t(80)),
                "right_title": t(40),
                "right": items(5, lambda: t(80)),
            },
            {
                "type": "cards",
                "title": t(80),
                "cards": items(6, lambda: {"icon": "star", "heading": t(36), "text": t(100)}),
            },
            {"type": "quote", "title": t(80), "quote": t(220), "attribution": t(80)},
            {
                "type": "chart",
                "title": t(80),
                "chart_type": "bar",
                "categories": ["a", "b"],
                "series": [{"name": "s", "values": [1, 2]}],
                "takeaway": t(160),
            },
            {
                "type": "table",
                "title": t(80),
                "columns": items(6, lambda: t(30)),
                "rows": items(7, lambda: items(6, lambda: t(30))),
            },
            {
                "type": "image",
                "title": t(80),
                "path": "waiting-area.png",
                "caption": t(140),
                "bullets": items(4, lambda: t(90)),
            },
            {
                "type": "image",
                "layout": "full",
                "title": t(80),
                "path": "waiting-area.png",
                "caption": t(140),
            },
            {
                "type": "big_number",
                "title": t(80),
                "value": "1" * 12,
                "label": t(90),
                "text": t(160),
                "icon": "star",
            },
            {
                "type": "progress",
                "title": t(80),
                "items": items(6, lambda: {"label": t(40), "value": 100, "target": 100}),
            },
            {
                "type": "donut",
                "title": t(80),
                "items": items(4, lambda: {"value": 100, "label": t(50)}),
            },
            {
                "type": "comparison",
                "title": t(80),
                "a_label": t(24),
                "b_label": t(24),
                "metrics": items(5, lambda: {"label": t(40), "a": 1e6, "b": 1e6, "unit": t(8)}),
            },
            {
                "type": "funnel",
                "title": t(80),
                "stages": items(6, lambda: {"label": t(50), "value": "1" * 12}),
            },
            {
                "type": "pyramid",
                "title": t(80),
                "levels": items(5, lambda: {"label": t(36), "text": t(70)}),
            },
            {
                "type": "cycle",
                "title": t(80),
                "icon": "star",
                "steps": items(6, lambda: {"title": t(30), "text": t(60)}),
            },
            {
                "type": "matrix",
                "title": t(80),
                "x_axis": t(30),
                "y_axis": t(30),
                "highlight": 3,
                "quadrants": items(4, lambda: {"heading": t(30), "text": t(100)}),
            },
            {
                "type": "pictogram",
                "title": t(80),
                "filled": 13,
                "total": 20,
                "value": "1" * 12,
                "label": t(90),
                "text": t(160),
            },
            {
                "type": "roadmap",
                "title": t(80),
                "periods": items(6, lambda: t(16)),
                "lanes": items(
                    4,
                    lambda: {
                        "label": t(24),
                        "items": [{"text": t(30), "start": i} for i in range(6)],
                    },
                ),
            },
            {
                "type": "icon_grid",
                "title": t(80),
                "items": items(8, lambda: {"icon": "star", "label": t(24)}),
            },
            {
                "type": "closing",
                "title": t(80),
                "subtitle": t(140),
                "lines": items(4, lambda: t(60)),
            },
        ],
    }


@pytest.mark.parametrize("word", ["Reception ", "الاستقبال "])
def test_text_at_its_maximum_length_fits_its_box(tmp_path, word):
    prs = render(tmp_path, fullest(word))

    for number, shape in text_frames(prs):
        if shape.has_table:  # its rows are sized to fit the body
            assert shape.top + shape.height <= Inches(layouts.BODY_BOTTOM), number
            continue
        assert shape.left >= 0 and shape.left + shape.width <= prs.slide_width, number  # pyright: ignore[reportOperatorIssue]
        assert shape.top >= 0 and shape.top + shape.height <= prs.slide_height, number  # pyright: ignore[reportOperatorIssue]
        assert layouts.fits(shape), (number, shape.name, shape.text_frame.text)  # pyright: ignore[reportAttributeAccessIssue]


def test_over_long_field_is_a_readable_spec_error(job):
    item = {"value": "1" * 11, "label": "Appointments"}
    spec = {"title": "Deck", "slides": [{"type": "stats", "title": "T", "items": [item, item]}]}

    assert render_job(job, "presentation", spec).report["errors"] == [
        "slides[0].items[0].value: String should have at most 10 characters",
        "slides[0].items[1].value: String should have at most 10 characters",
    ]


@pytest.mark.parametrize("name", ["legacy-presentation-en.json", "legacy-presentation-ar.json"])
def test_step_2_decks_still_render(job, tmp_path, name):
    spec = json.loads((FIXTURES / name).read_text("utf-8"))
    Image.new("RGB", (800, 500), "#9CA3AF").save(tmp_path / "training-hours.png")

    report = render_job(job, "presentation", spec).report

    assert report["ok"], report
    assert report["pages"] == len(spec["slides"])


def test_icons_are_pictures_in_the_primary_colour(tmp_path):
    cards = [{"icon": "star", "heading": "a", "text": "b"}, {"heading": "c", "text": "d"}]
    data = {
        "title": "T",
        "style": {"primary": "#7C3AED"},
        "slides": [
            {"type": "cards", "title": "T", "cards": [*cards, {"icon": "rocket", "heading": "e"}]},
        ],
    }

    shapes = named(render(tmp_path, data).slides[0])

    assert "icon 2" not in shapes
    assert shapes["icon 1"].image.blob == icons.png("star", "#7C3AED")  # pyright: ignore[reportAttributeAccessIssue]
    assert shapes["icon 3"].image.blob == icons.png("rocket", "#7C3AED")  # pyright: ignore[reportAttributeAccessIssue]


@pytest.mark.parametrize("name", ["presentation-en.json", "presentation-ar.json"])
def test_numeric_table_headers_align_with_their_values(tmp_path, name):
    table = named(render(tmp_path, load(name)).slides[8])["table"].table  # pyright: ignore[reportAttributeAccessIssue]

    def align(cell):
        return cell.text_frame.paragraphs[0]._p.pPr.get("algn")

    for c in range(len(table.columns)):
        header, *values = [align(row.cells[c]) for row in table.rows]
        assert values == [header] * len(values), (c, header, values)
    assert {align(cell) for cell in table.rows[0].cells} == {"l", "r"}  # start and end


def test_step_2_slide_types_take_any_number_of_items(tmp_path):
    def t(n):
        return [f"Item {i}" for i in range(n)]

    data = {
        "title": "T",
        "slides": [
            {"type": "bullets", "title": "T", "bullets": t(8)},
            {"type": "two_column", "title": "T", "left": t(7), "right": t(7)},
            {"type": "table", "title": "T", "columns": t(7), "rows": [t(7)] * 8},
            {
                "type": "chart",
                "title": "T",
                "chart_type": "bar",
                "categories": t(13),
                "series": [{"name": f"s{i}", "values": list(range(13))} for i in range(5)],
            },
        ],
    }

    assert len(render(tmp_path, data).slides) == 4


def test_quote_slide_shows_its_kicker_and_its_title(tmp_path):
    slide = {"type": "quote", "kicker": "Feedback", "title": "In their words", "quote": "Calm."}

    shapes = named(render(tmp_path, {"title": "T", "slides": [slide]}).slides[0])

    assert shapes["kicker"].text_frame.text == "FEEDBACK"  # pyright: ignore[reportAttributeAccessIssue]
    assert shapes["label"].text_frame.text == "In their words"  # pyright: ignore[reportAttributeAccessIssue]
