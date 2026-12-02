# pyright: reportUnknownMemberType=false, reportUnknownVariableType=false, reportUnknownArgumentType=false
"""PowerPoint (.pptx, 16:9) renderer for a PresentationSpec; charts are native pptx charts.

Without a template every slide is drawn by the designed layouts (layouts.py); with a user
template its layouts and look are used and the text goes into their placeholders."""

from pathlib import Path
from typing import Any

from PIL import UnidentifiedImageError
from pptx import Presentation
from pptx.chart.data import CategoryChartData
from pptx.enum.chart import XL_LEGEND_POSITION
from pptx.presentation import Presentation as PresentationType
from pptx.slide import Slide
from pptx.util import Emu, Inches

from . import layouts, rtl
from .messages import Problem
from .specs import (
    BulletsSlide,
    ChartSlide,
    ClosingSlide,
    ImageSlide,
    PresentationSpec,
    SectionSlide,
    TableSlide,
    TitleSlide,
    TwoColumnSlide,
    local_file,
    template_file,
)

WIDE = Emu(12192000)  # 13.333 in: 16:9 at the default 7.5 in height
MARGIN = Inches(0.5)
LAYOUTS = {  # the template layout each slide type goes into
    "title": "Title Slide",
    "section": "Section Header",
    "agenda": "Title and Content",
    "bullets": "Title and Content",
    "stats": "Title and Content",
    "timeline": "Title and Content",
    "process": "Title and Content",
    "cards": "Title and Content",
    "quote": "Title and Content",
    "two_column": "Comparison",  # a heading and a body per column
    "table": "Title Only",
    "chart": "Title Only",
    "image": "Title Only",
    "closing": "Title Slide",
    **dict.fromkeys(
        [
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
        ],
        "Title and Content",
    ),
}


def render(spec: PresentationSpec, out: Path, base: Path) -> list[Problem]:
    """Write `out`; return the problems found (missing images and the like)."""
    problems: list[Problem] = []
    template = template_file(spec, base, "pptx", problems)
    if template is None:
        prs = widescreen(Presentation())
        remove_slides(prs)
        layouts.Designer(spec, spec.resolved(), base, prs, problems).build()
    else:
        prs = Presentation(str(template))
        remove_slides(prs)
        Builder(spec, base, prs, problems).build()
    prs.core_properties.title = spec.title
    prs.core_properties.author = ""
    prs.core_properties.last_modified_by = ""
    prs.save(str(out))
    return problems


class Builder:
    """A deck in a user template: its layouts and look, the text in their placeholders."""

    def __init__(self, spec: PresentationSpec, base: Path, prs: PresentationType, problems: list[Problem]):
        self.spec, self.base, self.prs, self.problems = spec, base, prs, problems
        self.rtl = spec.is_rtl()

    def build(self) -> None:
        for spec in self.spec.slides:
            slide = self.prs.slides.add_slide(layout(self.prs, LAYOUTS[spec.type]))
            getattr(self, spec.type)(slide, spec)
            if spec.notes:
                self.text(slide.notes_slide.notes_text_frame, [spec.notes])
            for ph in list(slide.placeholders):  # unused ones would show "Click to add text"
                if ph.has_text_frame and not ph.text_frame.text:  # pyright: ignore[reportAttributeAccessIssue]
                    ph._element.getparent().remove(ph._element)  # pyright: ignore[reportOptionalMemberAccess, reportPrivateUsage]

    # --- text --------------------------------------------------------------------------------

    def text(self, frame: Any, lines: list[str]):
        """Replace `frame`'s text with one paragraph per line, in the deck's direction."""
        frame.clear()
        frame.word_wrap = True
        for i, line in enumerate(lines):
            paragraph = frame.paragraphs[0] if i == 0 else frame.add_paragraph()
            rtl.pptx_paragraph(paragraph, self.rtl)
            run = paragraph.add_run()
            run.text = line
            rtl.pptx_run(run, self.rtl)

    def frame(self, slide: Slide, idx: int, box: Any) -> Any:
        """The text frame of placeholder `idx`, or of a new text box at `box` if the layout has
        none (a template's layout may lack it)."""
        return self.shape(slide, idx, box).text_frame  # pyright: ignore[reportAttributeAccessIssue]

    def shape(self, slide: Slide, idx: int, box: Any):
        try:
            return slide.placeholders[idx]
        except KeyError:
            return slide.shapes.add_textbox(*box)

    def title_frame(self, slide: Slide):
        if slide.shapes.title is not None:
            return slide.shapes.title.text_frame
        width = self.prs.slide_width - 2 * MARGIN  # pyright: ignore[reportOptionalOperand]
        return slide.shapes.add_textbox(MARGIN, MARGIN, width, Inches(1)).text_frame  # pyright: ignore[reportArgumentType]

    def area(self, slide: Slide) -> tuple[Any, Any, Any, Any]:
        """Left, top, width and height of the space under the title."""
        title = slide.shapes.title
        top = (title.top + title.height if title is not None else MARGIN + Inches(1)) + Inches(0.2)
        left = title.left if title is not None else MARGIN
        width = title.width if title is not None else self.prs.slide_width - 2 * MARGIN  # pyright: ignore[reportOptionalOperand]
        return left, top, width, self.prs.slide_height - top - MARGIN  # pyright: ignore[reportOptionalOperand]

    def split(self, slide: Slide, text: str) -> tuple[Any, Any]:
        """The area under the title, or, when there is `text` for beside it, its start two
        thirds and the box for the text in the end third."""
        left, top, width, height = self.area(slide)
        if not text:
            return (left, top, width, height), None
        main, gap = width * 2 // 3, Inches(0.3)
        side = (left + main + gap, top, width - main - gap, height)
        if self.rtl:  # the start is on the right
            return (left + width - main, top, main, height), (left, *side[1:])
        return (left, top, main, height), side

    # --- slides ------------------------------------------------------------------------------

    def title(self, slide: Slide, s: TitleSlide) -> None:
        self.text(self.title_frame(slide), [s.title])
        byline = "  ·  ".join(filter(None, [s.date, s.author]))
        lines = [line for line in [s.subtitle, byline] if line]
        if lines:
            self.text(self.frame(slide, 1, self.area(slide)), lines)
        if s.path:
            number = len(self.prs.slides)
            self.problems.append(Problem("template.title_picture", slide=number))

    def closing(self, slide: Slide, s: ClosingSlide) -> None:
        self.text(self.title_frame(slide), [s.title])
        lines = [line for line in [s.subtitle, *s.lines] if line]
        if lines:
            self.text(self.frame(slide, 1, self.area(slide)), lines)

    def section(self, slide: Slide, s: SectionSlide) -> None:
        self.text(self.title_frame(slide), [s.title])
        if s.subtitle:
            self.text(self.frame(slide, 1, self.area(slide)), [s.subtitle])

    def bullets(self, slide: Slide, s: BulletsSlide) -> None:
        self.text(self.title_frame(slide), [s.title])
        lines = [*s.bullets, s.takeaway] if s.takeaway else s.bullets
        self.text(self.frame(slide, 1, self.area(slide)), lines)

    def listing(self, slide: Slide, s: Any) -> None:
        """A new slide type as plain lines in the template's content placeholder."""
        self.text(self.title_frame(slide), [s.title])
        self.text(self.frame(slide, 1, self.area(slide)), plain_lines(s))

    agenda = stats = timeline = process = cards = quote = listing
    big_number = progress = donut = comparison = funnel = pyramid = cycle = listing
    matrix = pictogram = roadmap = icon_grid = listing

    def two_column(self, slide: Slide, s: TwoColumnSlide) -> None:
        self.text(self.title_frame(slide), [s.title])
        left, top, width, height = self.area(slide)
        half, gap, head = (width - Inches(0.4)) // 2, Inches(0.4), Inches(0.6)
        columns = [(s.left_title, s.left), (s.right_title, s.right)]
        if self.rtl:  # the first column is on the right
            columns.reverse()
        for i, (title, items) in enumerate(columns):
            x = left + i * (half + gap)
            if title:
                self.text(self.frame(slide, 1 + 2 * i, (x, top, half, head)), [title])
            box = (x, top + head, half, height - head)
            self.text(self.frame(slide, 2 + 2 * i, box), items)

    def table(self, slide: Slide, s: TableSlide) -> None:
        self.text(self.title_frame(slide), [s.title])
        left, top, width, height = self.area(slide)
        rows = [s.columns, *([("" if v is None else str(v)) for v in row] for row in s.rows)]
        if self.rtl:  # first column on the right; LibreOffice ignores a:tblPr rtl="1"
            rows = [row[::-1] for row in rows]
        row_height = min(height // len(rows), Inches(0.5))
        shape = slide.shapes.add_table(len(rows), len(s.columns), left, top, width, 0)  # pyright: ignore[reportArgumentType]
        table = shape.table
        for r, values in enumerate(rows):
            table.rows[r].height = row_height
            for cell, value in zip(table.rows[r].cells, values, strict=False):
                self.text(cell.text_frame, [value])

    def chart(self, slide: Slide, s: ChartSlide) -> None:
        self.text(self.title_frame(slide), [s.title])
        data = CategoryChartData()
        data.categories = s.categories
        for series in s.series:
            data.add_series(series.name, series.values)
        kind = layouts.CHARTS[s.chart_type]
        box, text = self.split(slide, s.takeaway)  # pyright: ignore[reportArgumentType]
        chart = slide.shapes.add_chart(kind, *box, data).chart  # pyright: ignore[reportCallIssue]
        if text:
            self.text(slide.shapes.add_textbox(*text).text_frame, [s.takeaway])  # pyright: ignore[reportArgumentType]
        chart.has_title = False  # the slide title says it
        chart.has_legend = s.chart_type == "pie" or len(s.series) > 1
        if chart.has_legend:
            chart.legend.position = XL_LEGEND_POSITION.BOTTOM
            chart.legend.include_in_layout = False
        if s.chart_type != "pie" and self.rtl:  # first category on the right, values axis too
            chart.category_axis.reverse_order = True

    def image(self, slide: Slide, s: ImageSlide) -> None:
        self.text(self.title_frame(slide), [s.title])
        (left, top, width, height), text = self.split(slide, s.bullets)  # pyright: ignore[reportArgumentType]
        if text:
            self.text(slide.shapes.add_textbox(*text).text_frame, s.bullets)
        file = local_file(self.base, s.path)
        if file is None:
            self.problems.append(Problem("image.missing", {"path": s.path}))
            return
        caption = Inches(0.5) if s.caption else 0
        try:
            picture = slide.shapes.add_picture(str(file), left, top, height=height - caption)
        except UnidentifiedImageError:
            self.problems.append(Problem("image.type", {"path": s.path}))
            return
        if picture.width > width:  # fit the box, keeping the aspect ratio
            picture.height = round(picture.height * width / picture.width)
            picture.width = width
        picture.left = left + (width - picture.width) // 2
        if s.caption:
            box = (left, picture.top + picture.height, width, caption)
            frame = slide.shapes.add_textbox(*box).text_frame  # pyright: ignore[reportArgumentType]
            self.text(frame, [s.caption])


def layout(prs: PresentationType, name: str):
    """The layout called `name`, else "Title Only", else the first one."""
    by_name = {lay.name: lay for lay in prs.slide_layouts}
    return by_name.get(name) or by_name.get("Title Only") or prs.slide_layouts[0]


def widescreen(prs: PresentationType):
    """python-pptx's default template is 4:3: stretch its master and layouts to 16:9."""
    scale = WIDE / prs.slide_width  # pyright: ignore[reportOperatorIssue]
    for shapes in [prs.slide_master.shapes, *(lay.shapes for lay in prs.slide_layouts)]:
        for shape in shapes:
            if shape._element.xfrm is None:  # inherits its position from the master  # pyright: ignore[reportPrivateUsage]
                continue
            left, width = shape.left, shape.width
            shape.left, shape.width = round(left * scale), round(width * scale)  # pyright: ignore[reportAttributeAccessIssue]
    prs.slide_width = WIDE
    return prs


def remove_slides(prs: PresentationType) -> None:
    """A template's own slides are not part of the new deck."""
    ids = prs.slides._sldIdLst  # pyright: ignore[reportPrivateUsage]
    for slide_id in list(ids):
        prs.part.drop_rel(slide_id.rId)  # pyright: ignore[reportAttributeAccessIssue]
        ids.remove(slide_id)


def plain_lines(s: Any) -> list[str]:
    """A new slide type's content as plain lines, for a template's content placeholder."""
    if s.type == "agenda":
        return s.items
    if s.type == "stats":
        return [" ".join(filter(None, [i.value, i.label, i.delta and f"({i.delta})"])) for i in s.items]
    if s.type == "timeline":
        return [f"{m.date}: {m.label}" + (f" - {m.text}" if m.text else "") for m in s.milestones]
    if s.type == "process":
        return [f"{n}. {st.title}" + (f": {st.text}" if st.text else "") for n, st in enumerate(s.steps, 1)]
    if s.type == "cards":
        return [c.heading + (f": {c.text}" if c.text else "") for c in s.cards]
    if s.type in ("big_number", "pictogram"):
        value = s.value or f"{s.filled}/{s.total}"
        return [f"{value} {s.label}", *([s.text] if s.text else [])]
    if s.type in ("progress", "donut"):
        return [f"{i.label}: {layouts.figure(i.value)}%" for i in s.items]
    if s.type == "comparison":
        return [
            f"{m.label}: {s.a_label} {layouts.figure(m.a)}, {s.b_label} {layouts.figure(m.b)}"
            + (f" {m.unit}" if m.unit else "")
            for m in s.metrics
        ]
    if s.type == "funnel":
        return [f"{st.label}: {st.value}" for st in s.stages]
    if s.type == "pyramid":
        return [lv.label + (f": {lv.text}" if lv.text else "") for lv in s.levels]
    if s.type == "cycle":
        return [f"{n}. {st.title}" + (f": {st.text}" if st.text else "") for n, st in enumerate(s.steps, 1)]
    if s.type == "matrix":
        return [q.heading + (f": {q.text}" if q.text else "") for q in s.quadrants]
    if s.type == "roadmap":
        return [
            f"{lane.label}: {item.text} ({s.periods[item.start]}"
            + (f" - {s.periods[item.end]})" if item.end not in (None, item.start) else ")")
            for lane in s.lanes
            for item in lane.items
        ]
    if s.type == "icon_grid":
        return [i.label for i in s.items]
    return [s.quote, *([s.attribution] if s.attribution else [])]
