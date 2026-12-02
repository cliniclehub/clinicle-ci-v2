"""Infographic slides: their limits, how they mirror in Arabic, and that they draw their numbers."""

import pytest
from pptx.oxml.ns import qn

from clinicle_app.documents.layouts import figure

from .conftest import render as render_job
from .test_slides import load, named, render, slide_of

INFOGRAPHICS = [
    "big_number",
    "progress",
    "donut",
    "comparison",
    "funnel",
    "pyramid",
    "cycle",
    "matrix",
    "pictogram",
    "roadmap",
    "icon_grid",
]


def test_the_samples_show_every_infographic_before_the_closing_slide():
    for name in ("presentation-en.json", "presentation-ar.json"):
        types = [s["type"] for s in load(name)["slides"]]
        assert types[-12:] == [*INFOGRAPHICS, "closing"], name


@pytest.mark.parametrize(
    "slide, error",
    [
        (
            {"type": "progress", "items": [{"label": "a", "value": 120}] * 2},
            "slides[0].items[0].value: Input should be less than or equal to 100",
        ),
        (
            {"type": "donut", "items": [{"label": "a", "value": 5}] * 5},
            "slides[0].items: List should have at most 4 items after validation, not 5",
        ),
        (
            {"type": "funnel", "stages": [{"label": "a", "value": "1"}] * 2},
            "slides[0].stages: List should have at least 3 items after validation, not 2",
        ),
        (
            {"type": "cycle", "steps": [{"title": "a", "text": "x" * 61}] * 3},
            "slides[0].steps[0].text: String should have at most 60 characters",
        ),
        (
            {"type": "matrix", "quadrants": [{"heading": "a"}] * 3},
            "slides[0].quadrants: List should have at least 4 items after validation, not 3",
        ),
        (
            {"type": "pictogram", "filled": 11, "total": 10, "label": "a"},
            "slides[0]: filled (11) is more than total (10)",
        ),
        (
            {
                "type": "roadmap",
                "periods": ["Q1", "Q2", "Q3"],
                "lanes": [
                    {"label": "a", "items": [{"text": "x", "start": 0, "end": 1}]},
                    {"label": "b", "items": [{"text": "x", "start": 1}, {"text": "y", "start": 1}]},
                ],
            },
            "slides[0]: lanes[1].items[1] overlaps another item of its lane",
        ),
        (
            {
                "type": "roadmap",
                "periods": ["Q1", "Q2", "Q3"],
                "lanes": [{"label": "a", "items": [{"text": "x", "start": 2, "end": 3}]}] * 2,
            },
            "slides[0]: lanes[0].items[0] ends after the last period (index 2)",
        ),
        (
            {"type": "icon_grid", "items": [{"icon": "sparkle", "label": "a"}] * 4},
            "slides[0].items[0].icon: Input should be 'alert-triangle'",
        ),
    ],
)
def test_infographic_limits_are_readable_spec_errors(job, slide, error):
    spec = {"title": "Deck", "slides": [{"title": "T", **slide}]}

    errors = render_job(job, "presentation", spec).report["errors"]
    assert errors[0].startswith(error), errors


def numbered(shapes, prefix):
    """The shapes `<prefix> 1`, `<prefix> 2`, ... in order."""
    found, i = [], 1
    while f"{prefix} {i}" in shapes:
        found.append(shapes[f"{prefix} {i}"])
        i += 1
    return found


def right(shape):
    return shape.left + shape.width


def test_arabic_infographics_run_right_to_left(tmp_path):
    data = load("presentation-ar.json")
    prs = render(tmp_path, data)

    def slide(kind):
        return named(slide_of(prs, data, kind))

    progress = slide("progress")  # labels on the right, bars fill from the right
    for track, fill, label in zip(
        numbered(progress, "track"), numbered(progress, "fill"), numbered(progress, "label"), strict=False
    ):
        assert right(fill) == right(track) and fill.width < track.width
        assert label.left > right(track)

    comparison = slide("comparison")  # labels on the right, bars grow to the left
    for label, a, b in zip(
        numbered(comparison, "metric"), numbered(comparison, "bar a"), numbered(comparison, "bar b"), strict=False
    ):
        assert label.left > right(a) and right(a) == right(b)
    assert comparison["legend a"].left > comparison["legend b"].left

    for kind, part in (("funnel", "stage"), ("pyramid", "level")):  # labels left of the shape
        shapes = slide(kind)
        labels, parts = numbered(shapes, "label"), numbered(shapes, part)
        assert len(labels) == len(parts) >= 3
        assert max(right(label) for label in labels) < min(p.left for p in parts), kind

    periods = numbered(slide("roadmap"), "period")
    assert len(periods) == 4 and [p.left for p in periods] == sorted((p.left for p in periods), reverse=True)

    icons = numbered(slide("pictogram"), "icon")  # filled first: each row from the right
    rows = {}
    for icon in icons:
        rows.setdefault(icon.top, []).append(icon.left)
    assert len(icons) == 10 and len(rows) == 2
    for lefts in rows.values():
        assert lefts == sorted(lefts, reverse=True)

    nodes = numbered(slide("cycle"), "node")  # from the top, counter-clockwise
    assert len(nodes) == 4
    assert nodes[1].left < nodes[0].left and nodes[1].top > nodes[0].top


def arc_degrees(shape):
    """The sweep of an `arc` shape in degrees (start and end are clockwise from 3 o'clock)."""
    gd = {g.get("name"): g.get("fmla") for g in shape._element.iter(qn("a:gd"))}
    start, end = (int(gd[k].split()[1]) / 60000 for k in ("adj1", "adj2"))
    return (end - start) % 360


def test_progress_bars_and_donut_rings_are_drawn_to_their_values(tmp_path):
    data = load("presentation-en.json")
    prs = render(tmp_path, data)

    progress = named(slide_of(prs, data, "progress"))
    items = slide_of_spec(data, "progress")["items"]
    bars = zip(numbered(progress, "track"), numbered(progress, "fill"), numbered(progress, "percent"), strict=False)
    assert len(numbered(progress, "percent")) == len(items)
    for item, (track, fill, percent) in zip(items, bars, strict=False):
        assert fill.width == pytest.approx(track.width * item["value"] / 100, abs=2)
        assert percent.text_frame.text == f"{item['value']}%"

    donut = named(slide_of(prs, data, "donut"))
    for item, arc in zip(slide_of_spec(data, "donut")["items"], numbered(donut, "arc"), strict=False):
        assert arc_degrees(arc) == pytest.approx(item["value"] * 3.6, abs=0.01)


def slide_of_spec(data, kind):
    return next(s for s in data["slides"] if s["type"] == kind)


@pytest.mark.parametrize("value, text", [(3.5, "3.5"), (1250, "1,250"), (99.999, "100"), (72.004, "72"), (0.001, "0")])
def test_a_figure_that_rounds_to_a_whole_number_has_no_decimal_point(value, text):
    assert figure(value) == text
