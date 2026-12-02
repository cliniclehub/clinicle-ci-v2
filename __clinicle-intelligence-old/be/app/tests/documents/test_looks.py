"""Visual styles (the deck's `look`) and colour themes on slides, dark themes included."""

import itertools
import json
import shutil

import pytest
from pptx import Presentation
from pptx.enum.dml import MSO_FILL
from pptx.oxml.ns import qn

from clinicle_app.documents import layouts
from clinicle_app.documents.layouts import contrast, luminance
from clinicle_app.documents.looks import LOOKS
from clinicle_app.documents.themes import THEMES, roles

from .conftest import render as render_job
from .test_slides import FIXTURES, SAMPLES, fullest, load, named, render, text_frames

OLD_DECKS = {  # spec name -> the folder its pictures are in
    "legacy-presentation-en": FIXTURES,
    "legacy-presentation-ar": FIXTURES,
    "design-pass-presentation-en": SAMPLES,  # the samples as the design pass approved them
    "design-pass-presentation-ar": SAMPLES,
}
GOLDEN = FIXTURES / "geometric-clinic-shapes.json"
DARK = [name for name, theme in THEMES.items() if theme.dark]
DECORATIVE = {"number", "quote mark"}  # large tinted glyphs, not text to read


def shapes_of(prs):
    """Every slide's shapes: name, kind, position, size and solid fill."""
    return [
        [
            [
                shape.name,
                str(shape.shape_type),
                shape.left,
                shape.top,
                shape.width,
                shape.height,
                shape.rotation,
                fill_of(shape),
            ]
            for shape in slide.shapes
        ]
        for slide in prs.slides
    ]


def fill_of(shape):
    fill = getattr(shape, "fill", None)
    return str(fill.fore_color.rgb) if fill is not None and fill.type == MSO_FILL.SOLID else None


def test_old_decks_render_unchanged_in_geometric_and_clinic(tmp_path):
    golden = json.loads(GOLDEN.read_text(encoding="utf-8"))  # rendered before looks existed

    for name, base in OLD_DECKS.items():
        data = json.loads((FIXTURES / f"{name}.json").read_text(encoding="utf-8"))
        prs = render(tmp_path / name, data, base)
        assert shapes_of(prs) == golden[name], name
        assert all(slide._element.cSld.bg is None for slide in prs.slides), name  # still white


def with_look(data, look, theme="clinic"):
    return {**data, "look": look, "theme": theme}


def geometry(shape) -> str | None:
    """The preset shape (OVAL, ...), "freeform" or None for a picture, chart or table."""
    if shape._element.find(f"{qn('p:spPr')}/{qn('a:custGeom')}") is not None:
        return "freeform"
    preset = shape._element.find(f"{qn('p:spPr')}/{qn('a:prstGeom')}")
    return None if preset is None else preset.get("prst")


def signature(slide):
    return sorted(
        (str(s.shape_type), geometry(s) or "", s.left, s.top, s.width, s.height)
        for s in slide.shapes
        if not s.has_text_frame or not s.text_frame.text  # the shapes, not the text
    )


def test_every_look_composes_the_title_slide_differently(tmp_path):
    title = load("presentation-en.json")["slides"][0]
    data = {"title": "T", "slides": [title]}

    shapes = {look: signature(render(tmp_path / look, with_look(data, look, "ocean")).slides[0]) for look in LOOKS}
    brand = {look: signature(render(tmp_path / f"{look}-brand", with_look(data, look)).slides[0]) for look in LOOKS}

    assert len(LOOKS) == 7 and LOOKS[0] == "geometric"  # the default
    for a, b in itertools.combinations(LOOKS, 2):
        assert shapes[a] != shapes[b], (a, b)
    assert len({tuple(s) for s in brand.values()}) == 1  # the default theme's brand title slide, in every look


@pytest.mark.parametrize("look", LOOKS)
def test_every_look_mirrors_in_arabic(tmp_path, look):
    en_data, ar_data = load("presentation-en.json"), load("presentation-ar.json")
    en = render(tmp_path / "en", with_look(en_data, look))
    ar = render(tmp_path / "ar", with_look(ar_data, look))
    width = en.slide_width

    for number, (en_slide, ar_slide) in enumerate(zip(en.slides, ar.slides, strict=False), 1):
        en_shapes, ar_shapes = named(en_slide), named(ar_slide)
        assert len(en_shapes) == len(en_slide.shapes), (number, "names must be unique")
        assert en_shapes.keys() == ar_shapes.keys(), number
        for name, shape in en_shapes.items():
            mirrored = ar_shapes[name]
            assert mirrored.left == width - shape.left - shape.width, (number, name)  # pyright: ignore[reportOptionalOperand]
            assert mirrored.width == shape.width, (number, name)


@pytest.mark.parametrize("look", LOOKS)
@pytest.mark.parametrize("word", ["Reception ", "الاستقبال "])
def test_text_at_its_maximum_length_fits_in_every_look(tmp_path, look, word):
    prs = render(tmp_path, with_look(fullest(word), look, "midnight"))

    for number, shape in text_frames(prs):
        if shape.has_table:
            continue
        assert shape.left >= 0 and shape.left + shape.width <= prs.slide_width, number  # pyright: ignore[reportOperatorIssue]
        assert shape.top >= 0 and shape.top + shape.height <= prs.slide_height, number  # pyright: ignore[reportOperatorIssue]
        assert layouts.fits(shape), (number, shape.name, shape.text_frame.text)  # pyright: ignore[reportAttributeAccessIssue]


# --- readability: every text against what is drawn behind it -----------------------------------


def colour_of(element) -> tuple[str, float] | None:
    """The `a:solidFill` colour under `element` and its opacity, or None."""
    fill = element.find(qn("a:solidFill")) if element is not None else None
    clr = fill.find(qn("a:srgbClr")) if fill is not None else None
    if clr is None:
        return None
    alpha = clr.find(qn("a:alpha"))
    return "#" + clr.get("val"), 1.0 if alpha is None else int(alpha.get("val")) / 100000


def blend(under: str, over: str, alpha: float) -> str:
    mix = [round(int(under[i : i + 2], 16) * (1 - alpha) + int(over[i : i + 2], 16) * alpha) for i in (1, 3, 5)]
    return "#" + "".join(f"{c:02X}" for c in mix)


def covers(shape, x, y) -> bool:
    """Whether the filled area of `shape` covers the point (x, y), in EMU."""
    left, top, w, h = shape.left, shape.top, shape.width, shape.height
    if not (left <= x <= left + w and top <= y <= top + h):
        return False
    custom = shape._element.spPr.find(qn("a:custGeom"))
    if custom is not None:  # a freeform: inside its polygon
        path = custom.find(f"{qn('a:pathLst')}/{qn('a:path')}")
        sx, sy = w / int(path.get("w")), h / int(path.get("h"))
        points = [(left + int(pt.get("x")) * sx, top + int(pt.get("y")) * sy) for pt in path.iter(qn("a:pt"))]
        inside = False
        for (x1, y1), (x2, y2) in zip(points, points[1:] + points[:1], strict=False):
            if (y1 > y) != (y2 > y) and x < x1 + (y - y1) * (x2 - x1) / (y2 - y1):
                inside = not inside
        return inside
    if getattr(shape, "auto_shape_type", None) is not None and "OVAL" in str(shape.auto_shape_type):
        dx, dy = (x - left - w / 2) / (w / 2), (y - top - h / 2) / (h / 2)
        return dx * dx + dy * dy <= 1
    return True


def backdrop(slide, shapes, x, y) -> str:
    """The colour at (x, y) under `shapes` (the shapes drawn before and including the text)."""
    bg = slide._element.cSld.bg
    colour, _ = colour_of(bg.find(qn("p:bgPr"))) if bg is not None else ("#FFFFFF", 1)  # pyright: ignore[reportGeneralTypeIssues]
    for shape in shapes:
        sp_pr = shape._element.find(qn("p:spPr"))
        fill = colour_of(sp_pr)
        if fill and covers(shape, x, y):
            colour = blend(colour, *fill)
    return colour


def needed(run) -> float:
    """WCAG AA: 3:1 for large text (18 pt, or 14 pt bold), 4.5:1 for the rest."""
    size = run.font.size.pt
    return 3.0 if size >= 18 or (run.font.bold and size >= 14) else 4.5


def unreadable(prs):
    """(slide, shape, text, contrast) for every run that does not meet AA."""
    for number, slide in enumerate(prs.slides, 1):
        shapes = list(slide.shapes)
        for i, shape in enumerate(shapes):
            if shape.has_table:
                for row in shape.table.rows:
                    for cell in row.cells:
                        fill = colour_of(cell._tc.tcPr)[0]  # pyright: ignore[reportOptionalSubscript]
                        for p in cell.text_frame.paragraphs:
                            for run in p.runs:
                                ratio = contrast("#" + str(run.font.color.rgb), fill)
                                if ratio < needed(run):
                                    yield number, "table", run.text, round(ratio, 2)
                continue
            if shape.has_chart:  # axis labels and legend; a pie's labels sit on its slices
                behind = backdrop(slide, shapes[:i], shape.left + shape.width // 2, shape.top)
                for text in shape.chart._chartSpace.iter(qn("a:defRPr")):
                    labels = any(a.tag == qn("c:dLbls") for a in text.iterancestors())
                    if labels and "PIE" in str(shape.chart.chart_type):
                        continue
                    colour = colour_of(text)
                    if colour and contrast(colour[0], behind) < 4.5:
                        yield number, "chart", colour[0], round(contrast(colour[0], behind), 2)
                continue
            if not shape.has_text_frame or shape.name in DECORATIVE:
                continue
            x, y = shape.left + shape.width // 2, shape.top + shape.height // 2
            behind = backdrop(slide, shapes[: i + 1], x, y)
            for p in shape.text_frame.paragraphs:
                for run in p.runs:
                    if run.text.strip():
                        ratio = contrast("#" + str(run.font.color.rgb), behind)
                        if ratio < needed(run):
                            yield number, shape.name, run.text, round(ratio, 2)


@pytest.mark.parametrize("theme", THEMES)
@pytest.mark.parametrize("look", LOOKS)
def test_text_reads_on_its_background_in_every_look_and_theme(tmp_path, look, theme):
    prs = render(tmp_path, with_look(load("presentation-en.json"), look, theme))

    assert list(unreadable(prs)) == []


@pytest.mark.parametrize("theme", DARK)
def test_dark_themes_give_dark_slides_with_light_text(tmp_path, theme):
    prs = render(tmp_path, with_look(load("presentation-ar.json"), "geometric", theme))

    for slide in prs.slides:
        bg = colour_of(slide._element.cSld.bg.find(qn("p:bgPr")))[0]  # pyright: ignore[reportOptionalMemberAccess, reportOptionalSubscript]
        assert luminance(bg) < 0.03, bg
    bullets = named(prs.slides[4])["bullets"].text_frame.paragraphs[0].runs[0]  # pyright: ignore[reportAttributeAccessIssue]
    assert luminance("#" + str(bullets.font.color.rgb)) > 0.6
    assert list(unreadable(prs)) == []


@pytest.mark.parametrize("theme", THEMES)
def test_pie_percentages_read_on_their_slices_in_every_theme(tmp_path, theme):
    pie = {"type": "chart", "title": "Visits", "chart_type": "pie", "categories": list("ABCD")}
    pie["series"] = [{"name": "Visits", "values": [4, 3, 2, 1]}]
    prs = render(tmp_path, {"title": "Pie", "theme": theme, "slides": [pie]})

    plot = named(prs.slides[0])["chart"].chart._chartSpace.find(".//" + qn("c:pieChart"))  # pyright: ignore[reportAttributeAccessIssue]
    series = plot.find(qn("c:ser"))
    shared = None  # the plot's labels, then the series' labels, then each point's own
    for labels in (plot.find(qn("c:dLbls")), series.find(qn("c:dLbls"))):
        if labels is not None and labels.find(f"{qn('c:txPr')}//{qn('a:defRPr')}") is not None:
            shared = colour_of(labels.find(f"{qn('c:txPr')}//{qn('a:defRPr')}")) or shared
    own = {}
    for d in series.iterfind(f"{qn('c:dLbls')}/{qn('c:dLbl')}"):
        own[d.find(qn("c:idx")).get("val")] = colour_of(d.find(".//" + qn("a:defRPr")))
        assert d.find(qn("c:showPercent")).get("val") == "1"  # still the percentage
        assert d.find(qn("c:showVal")).get("val") == "0"
    points = series.findall(qn("c:dPt"))
    assert len(points) == 4
    for point in points:
        idx = point.find(qn("c:idx")).get("val")
        fill = colour_of(point.find(qn("c:spPr")))[0]  # pyright: ignore[reportOptionalSubscript]
        label = (own.get(idx) or shared)[0]  # pyright: ignore[reportOptionalSubscript]
        assert contrast(label, fill) >= 4.5, (idx, label, fill)


@pytest.mark.parametrize("theme", THEMES)
def test_every_roadmap_lane_shows_against_the_page(tmp_path, theme):
    lanes = [{"label": f"Lane {i}", "items": [{"text": "Work", "start": 0, "end": 1}]} for i in range(4)]
    roadmap = {"type": "roadmap", "title": "Plan", "periods": ["Q1", "Q2", "Q3"], "lanes": lanes}
    prs = render(tmp_path, with_look({"title": "Plan", "slides": [roadmap]}, "geometric", theme))

    slide = prs.slides[0]
    page = backdrop(slide, [], 0, 0)
    shapes = named(slide)
    fills = [colour_of(shapes[f"item {i}-1"]._element.spPr)[0] for i in range(1, 5)]  # pyright: ignore[reportOptionalSubscript]
    for i in range(1, 5):
        mark = colour_of(shapes[f"lane mark {i}"]._element.spPr)[0]  # pyright: ignore[reportOptionalSubscript]
        assert contrast(mark, page) >= 3, (i, mark, page)  # a graphic: 3:1
        assert contrast(fills[i - 1], page) >= min(contrast(f, page) for f in fills[:3]) * 0.9, i


def test_every_theme_keeps_document_colours_that_read_on_white_paper():
    """Documents stay light, even for a dark theme: its colours are their accents."""
    assert len(DARK) >= 2 and len(THEMES) >= 12

    for name, theme in THEMES.items():
        c = roles(theme)
        assert contrast(c["ink"], "#FFFFFF") >= 7, name
        assert contrast(c["muted"], "#FFFFFF") >= 4.5, name
        assert contrast(c["primary_dark"], "#FFFFFF") >= 4.5, name
        assert contrast("#FFFFFF", c["primary"]) >= 4.5, name  # white table headers


@pytest.mark.parametrize("theme", ["clinic", "midnight"])
@pytest.mark.parametrize("look", LOOKS)
def test_every_look_renders_a_deck_that_opens(job, tmp_path, look, theme):
    shutil.copytree(SAMPLES, tmp_path, dirs_exist_ok=True)  # the images the spec names
    spec = with_look(load("presentation-ar.json"), look, theme)

    done = render_job(job, "presentation", spec)

    assert done.report["ok"], done.report
    assert done.report["pages"] == len(spec["slides"])
    Presentation(done.out / done.report["file"])


def test_an_unknown_look_is_a_readable_spec_error(job):
    spec = {"title": "T", "look": "sparkly", "slides": [{"type": "title", "title": "T"}]}

    [error] = render_job(job, "presentation", spec).report["errors"]
    assert error.startswith("look: Input should be 'geometric', 'bubbles'")
