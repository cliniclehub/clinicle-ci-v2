# pyright: reportUnknownMemberType=false, reportUnknownVariableType=false, reportUnknownArgumentType=false
"""JSON specs for each kind of file. Themes and the deck bounds come per request, through the validation context."""

import re
from collections.abc import Iterator
from pathlib import Path
from typing import TYPE_CHECKING, Annotated, Any, Literal

from pydantic import (
    BaseModel,
    ConfigDict,
    Field,
    PrivateAttr,
    ValidationInfo,
    field_validator,
    model_validator,
)

from . import design, rtl
from .icons import ICONS
from .looks import LOOKS
from .messages import Problem
from .themes import THEMES, Theme, resolve

Hex = Annotated[str, Field(pattern=r"^#[0-9A-Fa-f]{6}$")]
Text = Annotated[str, Field(min_length=1)]
Cell = str | int | float | None
NOT_XML = re.compile("[\x00-\x08\x0b\x0c\x0e-\x1f\ud800-\udfff\ufffe\uffff]")


class Spec(BaseModel):
    model_config = ConfigDict(extra="forbid")

    @field_validator("*")
    @classmethod
    def _no_control_characters(cls, value: Any) -> Any:
        """Characters a .docx/.xlsx/.pptx cannot hold (XML 1.0), e.g. a vertical tab from Word."""
        for text in _strings(value):
            if m := NOT_XML.search(text):
                raise ValueError(f"contains the control character U+{ord(m[0]):04X}; remove it")
        return value


def _strings(value: Any) -> Iterator[str]:
    """The strings in a field's value; nested specs check their own fields."""
    if isinstance(value, str):
        yield value
    elif isinstance(value, list):
        for item in value:
            yield from _strings(item)


class Style(Spec):
    """Per-request overrides of the theme. A font override applies to headings too."""

    primary: Hex | None = None
    accent: Hex | None = None
    font_latin: str | None = None
    font_arabic: str | None = None
    base_size: float | None = Field(default=None, ge=6, le=36, description="Body text size in pt.")


class Common(Spec):
    title: Text = Field(description="File name and metadata; shown on a cover or title slide.")
    language: Literal["ar", "en", "auto"] = Field("auto", description="auto: Arabic if most letters are Arabic.")
    theme: str = "clinic"
    style: Style = Style()
    template: str | None = Field(
        None,
        description="A user .docx/.pptx/.xlsx to start from; its own look replaces the theme."
        " Path relative to the spec's folder.",
    )

    _themes: dict[str, Theme] = PrivateAttr(default_factory=lambda: dict(THEMES))
    _words: dict[str, tuple[str, str]] = PrivateAttr(default_factory=lambda: dict(design.WORDS))

    @model_validator(mode="before")
    @classmethod
    def _default_theme(cls, data: object, info: ValidationInfo) -> object:
        """The installation's default theme, when the request names none."""
        default = (info.context or {}).get("defaultTheme")
        if default and isinstance(data, dict) and "theme" not in data:
            return {**data, "theme": default}
        return data

    @model_validator(mode="after")
    def _merged(self, info: ValidationInfo) -> "Common":
        """The themes and words of this request: the defaults with the installation's overrides."""
        context = info.context or {}
        themes = context.get("themes", THEMES)
        if self.theme not in themes:
            raise ValueError(f"unknown theme {self.theme!r}; use one of: {', '.join(themes)}")
        self._themes = themes
        self._words = context.get("words", design.WORDS)
        return self

    def words(self) -> dict[str, tuple[str, str]]:
        return self._words

    def resolved(self) -> Theme:
        return resolve(self.theme, self.style, self._themes)

    def is_rtl(self) -> bool:
        if self.language != "auto":
            return self.language == "ar"
        return rtl.is_rtl(self.texts(), False)

    def texts(self) -> str:
        """Every user-visible string, joined."""
        return " ".join(_texts(self.model_dump(exclude={"theme", "look", "style", "template"})))


def local_file(base: Path, path: str) -> Path | None:
    """A file named in a spec: relative to the spec's folder and inside it, or None."""
    file = (base / path).resolve()
    return file if file.is_file() and file.is_relative_to(base.resolve()) else None


def template_file(spec: Common, base: Path, ext: str, problems: list[Problem]) -> Path | None:
    """The spec's template, or None to use the theme (with the reason in `problems`)."""
    if spec.template is None:
        return None
    file = local_file(base, spec.template)
    if file is None:
        problems.append(Problem("template.missing", {"template": spec.template}))
    elif file.suffix.lower() != f".{ext}":
        problems.append(Problem("template.type", {"ext": ext, "template": spec.template}))
        file = None
    return file


NOT_TEXT = {"type", "tone", "align", "path", "language", "chart_type", "icon", "layout"}


def _texts(value: Any) -> Iterator[str]:
    """Every user-visible string in a dumped spec."""
    if isinstance(value, str):
        yield value
    elif isinstance(value, dict):
        for key, item in value.items():
            if key not in NOT_TEXT:
                yield from _texts(item)
    elif isinstance(value, list):
        for item in value:
            yield from _texts(item)


# --- document (.docx) and pdf ------------------------------------------------------------------

INLINE = re.compile(r"\*\*(?!\s)(.+?)(?<!\s)\*\*|\*(?!\s)(.+?)(?<!\s)\*")  # "5 * 3 * 2" is literal


def inline(text: str) -> list[tuple[str, bool, bool]]:
    """Split `**bold**` and `*italic*` markup into (text, bold, italic) spans."""
    spans, pos = [], 0
    for m in INLINE.finditer(text):
        if m.start() > pos:
            spans.append((text[pos : m.start()], False, False))
        spans.append((m[1], True, False) if m[1] is not None else (m[2], False, True))
        pos = m.end()
    if pos < len(text):
        spans.append((text[pos:], False, False))
    return spans


class FlatBlock(Spec):
    """A block is one flat object; the model often nests the fields under the type name, which is unwrapped here."""

    @model_validator(mode="before")
    @classmethod
    def _unwrap(cls, data: object) -> object:
        if not isinstance(data, dict) or not isinstance(inner := data.get(data.get("type")), str | list | dict):
            return data
        rest = {k: v for k, v in data.items() if k != data["type"]}
        if isinstance(inner, dict):
            if any(k in rest and rest[k] != v for k, v in inner.items()):
                return data
            return {**inner, **rest}
        field = "text" if isinstance(inner, str) else "items"
        if field not in cls.model_fields or field in rest:
            return data
        return {**rest, field: inner}


class Cover(Spec):
    label: str | None = Field(None, max_length=40, description='Small line above the title, e.g. "Monthly report".')
    title: Text = Field(max_length=90)
    subtitle: str | None = Field(None, max_length=140)
    author: str | None = Field(None, max_length=80)
    date: str | None = Field(None, max_length=40)


class Heading(FlatBlock):
    type: Literal["heading"]
    level: int = Field(1, ge=1, le=3)
    text: Text = Field(max_length=150)
    label: str | None = Field(None, max_length=40, description='Small line above the heading, e.g. "Internal memo".')


class Paragraph(FlatBlock):
    type: Literal["paragraph"]
    text: Text = Field(description="Inline **bold** and *italic* allowed.")


class Bullets(FlatBlock):
    type: Literal["bullets"]
    items: list[Text] = Field(min_length=1)


class Numbered(FlatBlock):
    type: Literal["numbered"]
    items: list[Text] = Field(min_length=1)


class Table(FlatBlock):
    type: Literal["table"]
    columns: list[str] = Field(min_length=1)
    rows: list[list[Cell]]
    align: list[Literal["start", "center", "end"]] | None = Field(
        None, description="Per column; start is right in Arabic documents."
    )

    @model_validator(mode="after")
    def _widths_match(self):
        width = len(self.columns)
        for i, row in enumerate(self.rows):
            if len(row) != width:
                raise ValueError(f"rows[{i}] has {len(row)} cells but there are {width} columns")
        if self.align is not None and len(self.align) != width:
            raise ValueError(f"align has {len(self.align)} entries but there are {width} columns")
        return self


class Image(FlatBlock):
    type: Literal["image"]
    path: Text = Field(description="PNG or JPEG; path relative to the spec's folder.")
    caption: str | None = None
    width_cm: float | None = Field(None, gt=0, le=30)


class PageBreak(FlatBlock):
    type: Literal["page_break"]


class Callout(FlatBlock):
    type: Literal["callout"]
    title: str | None = Field(None, max_length=40, description="Bold lead words.")
    text: Text = Field(description="Inline **bold** and *italic* allowed.")
    tone: Literal["info", "warning"] = "info"


class Stat(Spec):
    value: Text = Field(max_length=10, description="The key number, e.g. 1,250 or 94%.")
    label: Text = Field(max_length=40)
    delta: str | None = Field(None, max_length=12, description='Change, e.g. "+6%" or "-3%".')
    delta_good: bool | None = Field(None, description="Whether the change is good news; default: a rise is good.")


class Stats(FlatBlock):
    type: Literal["stats"]
    items: list[Stat] = Field(min_length=2, max_length=4, description="Key-number cards.")


class Quote(FlatBlock):
    type: Literal["quote"]
    text: Text = Field(max_length=300)
    attribution: str | None = Field(None, max_length=80)


class Summary(FlatBlock):
    type: Literal["summary"]
    title: str | None = Field(None, max_length=60, description='Default "Key points".')
    items: list[Annotated[str, Field(min_length=1, max_length=200)]] = Field(
        min_length=1, max_length=6, description="Inline **bold** and *italic* allowed."
    )


PIE_SLICES = 8  # distinct palette colours; more slices cannot be told apart


class Chart(FlatBlock):
    type: Literal["chart"]
    chart_type: Literal["bar", "line", "pie"]
    title: str | None = Field(None, max_length=100)
    categories: list[Annotated[str, Field(max_length=30)]] = Field(min_length=1, max_length=24)
    series: list["Series"] = Field(min_length=1, max_length=6, description="A pie chart takes one series.")

    @model_validator(mode="after")
    def _shape(self):
        if self.chart_type == "pie" and len(self.series) > 1:
            raise ValueError("a pie chart takes one series")
        if self.chart_type == "pie" and len(self.categories) > PIE_SLICES:
            raise ValueError(f"a pie chart takes at most {PIE_SLICES} categories; use a bar chart")
        if self.chart_type == "pie" and (min(self.series[0].values) < 0 or not any(self.series[0].values)):
            raise ValueError("a pie chart needs values of 0 or more, not all 0")
        for s in self.series:
            if len(s.values) != len(self.categories):
                raise ValueError(
                    f"series {s.name!r} has {len(s.values)} values but there are {len(self.categories)} categories"
                )
        return self


class Divider(FlatBlock):
    type: Literal["divider"]


Block = Annotated[
    Heading
    | Paragraph
    | Bullets
    | Numbered
    | Table
    | Image
    | PageBreak
    | Callout
    | Stats
    | Quote
    | Summary
    | Chart
    | Divider,
    Field(discriminator="type"),
]


class DocumentSpec(Common):
    """A Word document or a PDF: one block model for both."""

    cover: Cover | None = None
    header: str | None = None
    footer: str | None = None
    page_numbers: bool = True
    blocks: list[Block]

    @model_validator(mode="before")
    @classmethod
    def _content(cls, data: object) -> object:
        """The model often names the blocks `content`; with `blocks` there too, it is refused as an unknown field."""
        if isinstance(data, dict) and "content" in data and "blocks" not in data:
            return {**{k: v for k, v in data.items() if k != "content"}, "blocks": data["content"]}
        return data


# --- workbook (.xlsx) --------------------------------------------------------------------------


class Column(Spec):
    header: Text
    type: Literal["text", "number", "currency", "percent", "date"] = "text"
    width: float | None = Field(None, gt=0, le=100, description="In characters.")


class SheetChart(Spec):
    type: Literal["bar", "line", "pie"]
    title: str
    x_col: Text = Field(description="Header of the category column.")
    y_cols: list[Text] = Field(min_length=1, description="Headers of the value columns.")


class Sheet(Spec):
    name: str = Field(min_length=1, max_length=31, pattern=r"^[^\[\]:*?/\\]+$")
    columns: list[Column] = Field(min_length=1)
    rows: list[list[Cell]] = Field(description='Cells starting with "=" are formulas.')
    totals_row: bool = Field(False, description="Add a row summing the number and currency columns.")
    freeze_header: bool = True
    autofilter: bool = True
    chart: SheetChart | None = None
    row_styles: dict[str, Literal["total", "section"]] = Field(
        default_factory=dict,
        description='By index in `rows` (from "0"): "total" is bold with a top border, "section" a bold label.',
    )

    @model_validator(mode="after")
    def _shape(self):
        bad = [k for k in self.row_styles if not (k.isascii() and k.isdigit() and int(k) < len(self.rows))]
        if bad:
            raise ValueError(f"row_styles keys must be indexes of rows (0 to {len(self.rows) - 1}): {', '.join(bad)}")
        width = len(self.columns)
        for i, row in enumerate(self.rows):
            if len(row) != width:
                raise ValueError(f"rows[{i}] has {len(row)} cells but there are {width} columns")
        if self.chart:
            headers = {c.header for c in self.columns}
            missing = [h for h in [self.chart.x_col, *self.chart.y_cols] if h not in headers]
            if missing:
                raise ValueError(f"chart columns not in the sheet: {', '.join(missing)}")
        return self


class WorkbookSpec(Common):
    sheets: list[Sheet] = Field(min_length=1)
    currency: str = Field("SAR", min_length=1, max_length=8, description='Currency columns: #,##0.00 "SAR".')

    @model_validator(mode="after")
    def _unique_names(self):
        seen, repeated = set(), []
        for s in self.sheets:  # Excel compares sheet names without case
            if s.name.casefold() in seen:
                repeated.append(s.name)
            seen.add(s.name.casefold())
        if repeated:
            raise ValueError(f"sheet names must be unique: {', '.join(repeated)}")
        return self


# --- presentation (.pptx, 16:9) ----------------------------------------------------------------
# Every text field has a maximum length so that it fits its place on the slide. The step 2 slide
# types (bullets, two_column, table, chart) take any number of items, as they did then.

Line30 = Annotated[str, Field(min_length=1, max_length=30)]
Line60 = Annotated[str, Field(min_length=1, max_length=60)]
Line80 = Annotated[str, Field(min_length=1, max_length=80)]
Line90 = Annotated[str, Field(min_length=1, max_length=90)]
Line120 = Annotated[str, Field(min_length=1, max_length=120)]
if TYPE_CHECKING:
    Icon = str  # the names are the files of the icons folder, known when the module loads
else:
    Icon = Literal[tuple(ICONS)]
ImagePath = Annotated[str, Field(min_length=1, description="PNG or JPEG; relative to the spec's folder.")]


class SlideBase(Spec):
    title: str = Field(min_length=1, max_length=80)
    kicker: str | None = Field(None, max_length=30, description="Small label above the title.")
    notes: str | None = None


class TitleSlide(SlideBase):
    type: Literal["title"]
    subtitle: str | None = Field(None, max_length=140)
    date: str | None = Field(None, max_length=30)
    author: str | None = Field(None, max_length=60)
    path: ImagePath | None = Field(None, description="Picture beside the title, instead of shapes.")


class SectionSlide(SlideBase):
    type: Literal["section"]
    subtitle: str | None = Field(None, max_length=140)


class AgendaSlide(SlideBase):
    type: Literal["agenda"]
    items: list[Line60] = Field(min_length=3, max_length=8)


class BulletsSlide(SlideBase):
    type: Literal["bullets"]
    bullets: list[Line120] = Field(min_length=1)
    takeaway: str | None = Field(None, max_length=160, description="Shown in a side panel.")


class SlideStat(Spec):
    value: str = Field(min_length=1, max_length=10, description='The big number, e.g. "3,640".')
    label: str = Field(min_length=1, max_length=50)
    delta: str | None = Field(None, max_length=8, description='Change, e.g. "+6%" or "-2".')
    delta_good: bool | None = Field(None, description="Whether the change is good news; default: a rise is good.")
    icon: Icon | None = None


class StatsSlide(SlideBase):
    type: Literal["stats"]
    items: list[SlideStat] = Field(min_length=2, max_length=4)


class Milestone(Spec):
    date: str = Field(min_length=1, max_length=20)
    label: str = Field(min_length=1, max_length=36)
    text: str | None = Field(None, max_length=80)


class TimelineSlide(SlideBase):
    type: Literal["timeline"]
    milestones: list[Milestone] = Field(min_length=3, max_length=6)


class Step(Spec):
    title: str = Field(min_length=1, max_length=30)
    text: str | None = Field(None, max_length=90)


class ProcessSlide(SlideBase):
    type: Literal["process"]
    steps: list[Step] = Field(min_length=3, max_length=5)


class TwoColumnSlide(SlideBase):
    type: Literal["two_column"]
    left_title: str | None = Field(None, max_length=40)
    left: list[Line80] = Field(min_length=1)
    right_title: str | None = Field(None, max_length=40)
    right: list[Line80] = Field(min_length=1)


class Card(Spec):
    icon: Icon | None = None
    heading: str = Field(min_length=1, max_length=36)
    text: str | None = Field(None, max_length=100)


class CardsSlide(SlideBase):
    type: Literal["cards"]
    cards: list[Card] = Field(min_length=3, max_length=6)


class QuoteSlide(SlideBase):
    type: Literal["quote"]
    quote: str = Field(min_length=1, max_length=220)
    attribution: str | None = Field(None, max_length=80)


SlideCell = Annotated[str, Field(max_length=30)] | int | float | None


class TableSlide(SlideBase):
    type: Literal["table"]
    columns: list[Annotated[str, Field(max_length=30)]] = Field(min_length=1)
    rows: list[list[SlideCell]]
    highlight_row: int | None = Field(None, ge=0, description="Index in rows of a row to stress.")

    @model_validator(mode="after")
    def _widths_match(self):
        for i, row in enumerate(self.rows):
            if len(row) != len(self.columns):
                raise ValueError(f"rows[{i}] has {len(row)} cells but there are {len(self.columns)} columns")
        if self.highlight_row is not None and self.highlight_row >= len(self.rows):
            raise ValueError(f"highlight_row {self.highlight_row} is past the last row")
        return self


class Series(Spec):
    name: Text
    values: list[float] = Field(min_length=1)


class ChartSlide(SlideBase):
    type: Literal["chart"]
    chart_type: Literal["bar", "line", "pie"]
    categories: list[Line30] = Field(min_length=1)
    series: list[Series] = Field(min_length=1)
    takeaway: str | None = Field(None, max_length=160, description="Shown in a side panel.")

    @model_validator(mode="after")
    def _lengths_match(self):
        for s in self.series:
            if len(s.values) != len(self.categories):
                raise ValueError(
                    f"series {s.name!r} has {len(s.values)} values but there are {len(self.categories)} categories"
                )
        return self


class ImageSlide(SlideBase):
    type: Literal["image"]
    path: ImagePath
    caption: str | None = Field(None, max_length=140)
    bullets: list[Line90] = Field([], max_length=4)
    layout: Literal["split", "full"] = Field(
        "split", description="split: image beside the text; full: image behind a text panel."
    )


class ClosingSlide(SlideBase):
    type: Literal["closing"]
    subtitle: str | None = Field(None, max_length=140)
    lines: list[Line60] = Field([], max_length=4, description="Contact lines.")


# --- infographic slides: native shapes drawn from the numbers, mirrored in Arabic -----------------

Percent = Annotated[float, Field(ge=0, le=100)]


class BigNumberSlide(SlideBase):
    type: Literal["big_number"]
    value: str = Field(min_length=1, max_length=12, description='The hero figure, e.g. "18%".')
    label: str = Field(min_length=1, max_length=90, description="What the figure is.")
    text: str | None = Field(None, max_length=160, description="A line of context.")
    icon: Icon | None = None


class ProgressItem(Spec):
    label: str = Field(min_length=1, max_length=40)
    value: Percent = Field(description="Percent reached, 0-100.")
    target: Percent | None = Field(None, description="Target in percent; a mark on the bar.")


class ProgressSlide(SlideBase):
    type: Literal["progress"]
    items: list[ProgressItem] = Field(min_length=2, max_length=6)


class DonutItem(Spec):
    value: Percent = Field(description="Percent, 0-100; the ring fills that much.")
    label: str = Field(min_length=1, max_length=50)


class DonutSlide(SlideBase):
    type: Literal["donut"]
    items: list[DonutItem] = Field(min_length=1, max_length=4)


class Metric(Spec):
    label: str = Field(min_length=1, max_length=40)
    a: float = Field(ge=0, description="The value for a_label (e.g. before).")
    b: float = Field(ge=0, description="The value for b_label (e.g. after).")
    unit: str | None = Field(None, max_length=8, description='Shown after both values, e.g. "min".')


class ComparisonSlide(SlideBase):
    type: Literal["comparison"]
    a_label: str = Field(min_length=1, max_length=24, description='e.g. "Before" or "2025".')
    b_label: str = Field(min_length=1, max_length=24, description='e.g. "After" or "2026".')
    metrics: list[Metric] = Field(min_length=2, max_length=5, description="Two bars each.")


class FunnelStage(Spec):
    label: str = Field(min_length=1, max_length=50)
    value: str = Field(min_length=1, max_length=12, description='The figure, e.g. "1,240".')


class FunnelSlide(SlideBase):
    type: Literal["funnel"]
    stages: list[FunnelStage] = Field(min_length=3, max_length=6, description="Widest first.")


class Level(Spec):
    label: str = Field(min_length=1, max_length=36)
    text: str | None = Field(None, max_length=70)


class PyramidSlide(SlideBase):
    type: Literal["pyramid"]
    levels: list[Level] = Field(min_length=3, max_length=5, description="The top level first.")


class CycleStep(Spec):
    title: str = Field(min_length=1, max_length=30)
    text: str | None = Field(None, max_length=60)


class CycleSlide(SlideBase):
    type: Literal["cycle"]
    steps: list[CycleStep] = Field(
        min_length=3,
        max_length=6,
        description="Around a circle from the top, clockwise (counter-clockwise in Arabic),"
        " the last step leading back to the first.",
    )
    icon: Icon | None = Field(None, description="In the middle of the circle.")


class Quadrant(Spec):
    heading: str = Field(min_length=1, max_length=30)
    text: str | None = Field(None, max_length=100)


class MatrixSlide(SlideBase):
    type: Literal["matrix"]
    quadrants: list[Quadrant] = Field(
        min_length=4,
        max_length=4,
        description="Top start, top end, bottom start, bottom end (e.g. SWOT in that order).",
    )
    x_axis: str | None = Field(None, max_length=30, description="Rises towards the end side.")
    y_axis: str | None = Field(None, max_length=30, description="Rises towards the top.")
    highlight: int | None = Field(None, ge=0, le=3, description="Index of a quadrant to stress.")


class PictogramSlide(SlideBase):
    type: Literal["pictogram"]
    icon: Icon = "users"
    filled: int = Field(ge=0, description="How many icons are filled, e.g. 7 (of 10).")
    total: int = Field(ge=2, le=20)
    value: str | None = Field(None, max_length=12, description='Default "<filled>/<total>".')
    label: str = Field(min_length=1, max_length=90)
    text: str | None = Field(None, max_length=160)

    @model_validator(mode="after")
    def _filled_fits(self):
        if self.filled > self.total:
            raise ValueError(f"filled ({self.filled}) is more than total ({self.total})")
        return self


class RoadmapItem(Spec):
    text: str = Field(min_length=1, max_length=30)
    start: int = Field(ge=0, description="Index in periods, from 0.")
    end: int | None = Field(None, ge=0, description="Last period index; default: start.")


class Lane(Spec):
    label: str = Field(min_length=1, max_length=24)
    items: list[RoadmapItem] = Field(min_length=1, max_length=6)


class RoadmapSlide(SlideBase):
    type: Literal["roadmap"]
    periods: list[Annotated[str, Field(min_length=1, max_length=16)]] = Field(
        min_length=3, max_length=6, description='e.g. "Q1".."Q4".'
    )
    lanes: list[Lane] = Field(min_length=2, max_length=4)

    @model_validator(mode="after")
    def _items_in_periods(self):
        last = len(self.periods) - 1
        for i, lane in enumerate(self.lanes):
            used: set[int] = set()
            for k, item in enumerate(lane.items):
                end = item.start if item.end is None else item.end
                where = f"lanes[{i}].items[{k}]"
                if end > last:
                    raise ValueError(f"{where} ends after the last period (index {last})")
                if end < item.start:
                    raise ValueError(f"{where} ends before it starts")
                if used & set(range(item.start, end + 1)):
                    raise ValueError(f"{where} overlaps another item of its lane")
                used |= set(range(item.start, end + 1))
        return self


class IconItem(Spec):
    icon: Icon
    label: str = Field(min_length=1, max_length=24)


class IconGridSlide(SlideBase):
    type: Literal["icon_grid"]
    items: list[IconItem] = Field(min_length=4, max_length=8)


Slide = Annotated[
    TitleSlide
    | AgendaSlide
    | SectionSlide
    | BulletsSlide
    | StatsSlide
    | TimelineSlide
    | ProcessSlide
    | TwoColumnSlide
    | CardsSlide
    | QuoteSlide
    | ChartSlide
    | TableSlide
    | ImageSlide
    | ClosingSlide
    | BigNumberSlide
    | ProgressSlide
    | DonutSlide
    | ComparisonSlide
    | FunnelSlide
    | PyramidSlide
    | CycleSlide
    | MatrixSlide
    | PictogramSlide
    | RoadmapSlide
    | IconGridSlide,
    Field(discriminator="type"),
]


if TYPE_CHECKING:
    Look = str
else:
    Look = Literal[LOOKS]


class PresentationSpec(Common):
    look: Look = Field(
        "geometric",
        description="Visual style, independent of the colour theme: shapes, compositions and"
        " decoration. geometric: circles and rings; bubbles: soft overlapping translucent"
        " circles; waves: flowing curved bands; diagonal: angled bands and stripes, energetic;"
        " dots: dot grids and outlines, technical; blocks: bold colour blocks, magazine;"
        " minimal: hairlines and whitespace. A user template ignores it.",
    )
    slides: list[Slide] = Field(min_length=1)


class DesignedSlide(Spec):
    html: str = Field(
        min_length=1, description="The slide's body HTML, laid out at 1280x720 px; inline styles and classes."
    )
    notes: str = Field("", max_length=2000, description="Speaker notes.")


class DesignedDeckSpec(Spec):
    """A designed deck: each slide is HTML + CSS, converted to native PowerPoint shapes."""

    title: str = Field(min_length=1, max_length=120, description="File name and metadata.")
    direction: Literal["ltr", "rtl"] = "ltr"
    css: str = Field("", description="Styles shared by every slide.")
    slides: list[DesignedSlide] = Field(min_length=1)

    @model_validator(mode="after")
    def _bounds(self, info: ValidationInfo) -> "DesignedDeckSpec":
        """The deck's size, against the limits the request carries (none in the context: unbounded)."""
        limits = (info.context or {}).get("limits")
        if limits is None:
            return self
        if len(self.slides) > limits.max_slides:
            raise ValueError(f"the deck has {len(self.slides)} slides; at most {limits.max_slides} are allowed")
        for name, text in [("css", self.css), *((f"slides[{i}].html", s.html) for i, s in enumerate(self.slides))]:
            if len(text) > limits.max_slide_chars:
                raise ValueError(f"{name} is longer than {limits.max_slide_chars} characters; shorten it")
        if len(self.css) + sum(len(s.html) for s in self.slides) > limits.max_deck_chars:
            raise ValueError(
                f"the slides and css are longer than {limits.max_deck_chars} characters in all; shorten them"
            )
        return self


SPECS: dict[str, type[Common]] = {
    "document": DocumentSpec,
    "pdf": DocumentSpec,
    "workbook": WorkbookSpec,
    "presentation": PresentationSpec,
}
