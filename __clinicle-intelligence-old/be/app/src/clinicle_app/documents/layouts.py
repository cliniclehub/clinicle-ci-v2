# pyright: reportUnknownMemberType=false, reportUnknownVariableType=false, reportUnknownArgumentType=false
"""The designed slide layouts: every slide is drawn with shapes and text boxes on a blank layout.

Positions are worked out left to right, in inches on a 13.333 x 7.5 in canvas with a 12-column
grid, and mirrored for Arabic (x' = width - x - w), so sequences run right to left. Text starts
on the right in Arabic (rtl.pptx_paragraph). A text box whose text an estimate says will not fit
gets a smaller font, at most two steps down.
"""

import io
import math
import re
import subprocess
from collections.abc import Callable, Sequence
from functools import cache
from pathlib import Path
from typing import Any, Literal

from PIL import Image, ImageFont, UnidentifiedImageError
from pptx.chart.data import CategoryChartData
from pptx.dml.color import RGBColor
from pptx.enum.chart import XL_CHART_TYPE, XL_LABEL_POSITION, XL_LEGEND_POSITION, XL_TICK_MARK
from pptx.enum.dml import MSO_LINE
from pptx.enum.shapes import MSO_SHAPE
from pptx.enum.text import MSO_ANCHOR, MSO_AUTO_SIZE
from pptx.oxml.ns import qn
from pptx.oxml.xmlchemy import OxmlElement
from pptx.presentation import Presentation as PresentationType
from pptx.shapes.autoshape import Shape
from pptx.slide import Slide
from pptx.util import Emu, Inches, Length, Pt

from . import brand, icons, rtl
from .looks import METERS, STYLES
from .messages import Problem
from .specs import (
    AgendaSlide,
    BigNumberSlide,
    BulletsSlide,
    CardsSlide,
    ChartSlide,
    ClosingSlide,
    ComparisonSlide,
    CycleSlide,
    DonutSlide,
    FunnelSlide,
    IconGridSlide,
    ImageSlide,
    MatrixSlide,
    PictogramSlide,
    PresentationSpec,
    ProcessSlide,
    ProgressSlide,
    PyramidSlide,
    QuoteSlide,
    RoadmapSlide,
    SectionSlide,
    SlideBase,
    StatsSlide,
    TableSlide,
    TimelineSlide,
    TitleSlide,
    TwoColumnSlide,
    local_file,
)
from .themes import Theme, contrast, deck_roles, mix, palette, readable, shade, tint
from .themes import luminance as luminance  # the colour checks moved to themes.py; read here too

SLIDE_WIDTH = Emu(12192000)  # 16:9
W, H = SLIDE_WIDTH.inches, 7.5
SIDE, TOP, GUTTER = 0.6, 0.55, 0.25
CONTENT = W - 2 * SIDE
COLUMN = (CONTENT - 11 * GUTTER) / 12
BODY_TOP, BODY_BOTTOM = 2.3, 6.75  # the area under a content slide's title
LOGO_TOP, LOGO_W = 0.17, 1.35  # the brand's small logo, in the top end corner above the kicker (TOP)
CHARTS = {
    "bar": XL_CHART_TYPE.COLUMN_CLUSTERED,
    "line": XL_CHART_TYPE.LINE_MARKERS,
    "pie": XL_CHART_TYPE.PIE,
}
NUMBER = re.compile(r"[+\-−]?[\d.,٠-٩]+\s?%?")
ANCHORS = {"top": MSO_ANCHOR.TOP, "middle": MSO_ANCHOR.MIDDLE, "bottom": MSO_ANCHOR.BOTTOM}


def span(n: int) -> float:
    """Width of `n` grid columns and the gutters between them."""
    return n * COLUMN + (n - 1) * GUTTER


def column(i: int) -> float:
    """Left edge of grid column `i` (0-11)."""
    return SIDE + i * (COLUMN + GUTTER)


class Designer:
    def __init__(
        self, spec: PresentationSpec, theme: Theme, base: Path, prs: PresentationType, problems: list[Problem]
    ):
        self.spec, self.theme, self.base, self.prs, self.problems = spec, theme, base, prs, problems
        self.rtl = spec.is_rtl()
        self.c = deck_roles(theme)
        self.style, self.look = spec.look, STYLES[spec.look]
        self.kicker_colour = readable(theme.accent, self.c["page"])
        self.sections = 0
        self.brand = theme.brand  # the Clinicle layouts: title, section and closing slides, and the logo
        self.heading_colour = self.c["primary"] if self.brand else self.c["ink"]

    def build(self) -> None:
        blank = self.prs.slide_layouts[6]
        last = len(self.spec.slides)
        for number, s in enumerate(self.spec.slides, 1):
            slide = self.prs.slides.add_slide(blank)
            if self.c["page"] != "#FFFFFF":
                slide.background.fill.solid()
                slide.background.fill.fore_color.rgb = rgb(self.c["page"])
            chromeless = s.type in ("title", "section", "closing") or getattr(s, "layout", 0) == "full"
            if not chromeless and s.type != "quote":  # a quote draws its own background first
                self.accents(slide)
            getattr(self, s.type)(slide, s)
            if self.brand and not chromeless:
                self.logo(slide, s)
            if 1 < number < last and not chromeless:
                self.footer(slide, number, s)
            if s.notes:
                frame = slide.notes_slide.notes_text_frame
                frame.clear()  # pyright: ignore[reportOptionalMemberAccess]
                self.paragraphs(frame, [s.notes], 12, self.c["ink"])

    # --- drawing -------------------------------------------------------------------------------

    def size(self, pt: float) -> float:
        """A design size in pt, scaled by the theme's (or the request's) base size."""
        return pt * self.theme.base_size / 11

    def box(self, x: float, y: float, w: float, h: float) -> tuple[Length, Length, Length, Length]:
        """A box drawn at `x` inches from the left, in EMU; mirrored in Arabic."""
        left, width = Inches(x), Inches(w)
        if self.rtl:
            left = Emu(SLIDE_WIDTH - left - width)
        return left, Inches(y), width, Inches(h)

    def rect(
        self,
        slide: Slide,
        x: float,
        y: float,
        w: float,
        h: float,
        fill: str | None,
        kind: MSO_SHAPE = MSO_SHAPE.RECTANGLE,
        name: str | None = None,
        line: tuple[str, float] | None = None,
        alpha: float | None = None,
        radius: float = 0.12,
    ) -> Shape:
        shape = slide.shapes.add_shape(kind, *self.box(x, y, w, h))
        if fill:
            shape.fill.solid()
            shape.fill.fore_color.rgb = rgb(fill)
            if alpha is not None:
                translucent(shape, alpha)
        else:
            shape.fill.background()
        if line:
            colour, width = line
            shape.line.color.rgb = rgb(colour)
            shape.line.width = Pt(width)
        else:
            shape.line.fill.background()
        style = shape._element.find(qn("p:style"))  # its effect reference draws a shadow  # pyright: ignore[reportPrivateUsage]
        shape._element.remove(style)  # pyright: ignore[reportArgumentType, reportPrivateUsage]
        if kind == MSO_SHAPE.ROUNDED_RECTANGLE:
            shape.adjustments[0] = min(radius / min(w, h), 0.5)  # a 0.12 in corner by default
        if kind in (MSO_SHAPE.SNIP_1_RECTANGLE, MSO_SHAPE.PARALLELOGRAM) and self.rtl:
            flip(shape)  # the cut corner and the slant mirror too
        if kind == MSO_SHAPE.SNIP_1_RECTANGLE:
            shape.adjustments[0] = min(radius * 2 / min(w, h), 0.5)
        if name:
            shape.name = name
        return shape

    def text(
        self,
        slide: Slide,
        x: float,
        y: float,
        w: float,
        h: float,
        lines: list[str],
        size: float,
        colour: str,
        *,
        bold: bool = False,
        heading: bool = False,
        anchor: str = "top",
        align: str | None = None,
        name: str | None = None,
        spacing: float = 0.0,
        bullet: Any = None,
        tracking: float = 0,
        line_spacing: float | None = None,
    ) -> Shape:
        """A text box at (x, y, w, h); the font steps down (twice at most) until the text fits."""
        shape = slide.shapes.add_textbox(*self.box(x, y, w, h))
        frame = shape.text_frame
        frame.word_wrap = True
        frame.auto_size = MSO_AUTO_SIZE.NONE
        frame.margin_left = frame.margin_right = frame.margin_top = frame.margin_bottom = 0  # pyright: ignore[reportAttributeAccessIssue]
        frame.vertical_anchor = ANCHORS[anchor]
        for step in (1, 0.9, 0.8):
            reset(frame)
            self.paragraphs(
                frame,
                lines,
                self.size(size) * step,
                colour,
                bold,
                heading,
                align,
                spacing * step,
                bullet,
                tracking,
                line_spacing,
            )
            if fits(shape):
                break
        if name:
            shape.name = name
        return shape

    def paragraphs(
        self,
        frame: Any,
        lines: list[str],
        size: float,
        colour: str,
        bold: bool = False,
        heading: bool = False,
        align: str | None = None,
        spacing: float = 0.0,
        bullet: Any = None,
        tracking: float = 0,
        line_spacing: float | None = None,
    ) -> None:
        t = self.theme
        fonts = (t.heading_font_latin, t.heading_font_arabic) if heading else None
        for i, line in enumerate(lines):
            paragraph = frame.paragraphs[0] if i == 0 else frame.add_paragraph()
            rtl.pptx_paragraph(paragraph, self.rtl)
            if align:
                end = "l" if self.rtl else "r"
                paragraph._p.pPr.set("algn", {"center": "ctr", "end": end}[align])
            if spacing and i:
                paragraph.space_before = Pt(spacing)
            if line_spacing:
                paragraph.line_spacing = line_spacing
            if bullet:
                add_bullet(paragraph, bullet, size)
            run = paragraph.add_run()
            run.text = line
            rtl.pptx_run(run, self.rtl)
            run.font.size = Pt(round(size * 2) / 2)
            run.font.bold = bold or None
            run.font.color.rgb = rgb(colour)
            rtl.pptx_fonts(run, *(fonts or (t.font_latin, t.font_arabic)))
            if tracking:
                run._r.get_or_add_rPr().set("spc", str(tracking))

    def height(
        self, lines: list[str], size: float, w: float, bold: bool = False, heading: bool = False, spacing: float = 0.0
    ) -> float:
        """Inches that `lines` take at design size `size` in a box `w` inches wide."""
        t = self.theme
        total = spacing * (len(lines) - 1)
        for line in lines:
            latin, arabic = (t.heading_font_latin, t.heading_font_arabic) if heading else (t.font_latin, t.font_arabic)
            family = arabic if rtl.has_arabic(line) else latin
            size_pt = self.size(size)
            total += count_lines(line, family, bold, size_pt, w * 72) * line_height(size_pt)
        return total / 72

    def one_line(self, text: str, size: float, w: float) -> float:
        """The design size, at most `size`, at which bold heading `text` fits one line `w` wide."""
        t = self.theme
        family = t.heading_font_arabic if rtl.has_arabic(text) else t.heading_font_latin
        width = text_width(text, family, True, self.size(size)) / 72
        return size * min(1.0, w / width)

    def picture(self, slide: Slide, path: str, x: float, y: float, w: float, h: float, name: str = "picture") -> Any:
        """The image at `path` filling (x, y, w, h), cropped to keep its proportions."""
        file = local_file(self.base, path)
        if file is None:
            self.problems.append(Problem("image.missing", {"path": path}))
            return None
        try:
            with Image.open(file) as image:
                ratio = image.width / image.height
            picture = slide.shapes.add_picture(str(file), *self.box(x, y, w, h))
        except (UnidentifiedImageError, ValueError):
            self.problems.append(Problem("image.type", {"path": path}))
            return None
        if ratio > w / h:  # wider than the box: crop the sides
            cut = (1 - (w / h) / ratio) / 2
            picture.crop_left = picture.crop_right = cut
        else:
            cut = (1 - ratio / (w / h)) / 2
            picture.crop_top = picture.crop_bottom = cut
        picture.name = name
        return picture

    def icon(self, slide: Slide, name: str, x: float, y: float, size: float, colour: str, label: str):
        stream = io.BytesIO(icons.png(name, colour))
        picture = slide.shapes.add_picture(stream, *self.box(x, y, size, size))
        picture.name = label
        return picture

    def accents(self, slide: Slide) -> None:
        """The look's small accents on a content slide; the brand's logo stands in for them."""
        if not self.brand:
            getattr(self, f"accent_{self.style}")(slide)

    def picture_of(self, slide: Slide, logo: str, x: float, y: float, w: float) -> Any:
        """Brand logo `logo` `w` inches wide at (x, y)."""
        stream = io.BytesIO(brand.logo(logo))
        picture = slide.shapes.add_picture(stream, *self.box(x, y, w, w / brand.ratio(logo)))
        picture.name = "logo"
        return picture

    def logo(self, slide: Slide, s: SlideBase) -> None:
        """The small logo in the top end corner, clear of the kicker and title at the start (and of
        the picture, which fills the start half), on a white tab where the look puts the title on a
        dark band."""
        x = W - SIDE - LOGO_W
        if self.look.band and s.type not in ("image", "quote"):  # pyright: ignore[reportAttributeAccessIssue]
            h = LOGO_W / brand.ratio("horizontal")
            self.rect(slide, x - 0.1, LOGO_TOP - 0.05, LOGO_W + 0.2, h + 0.1, self.c["white"],
                      MSO_SHAPE.ROUNDED_RECTANGLE, "logo tab", radius=0.06)  # fmt: skip
        self.picture_of(slide, "horizontal", x, LOGO_TOP, LOGO_W)

    def bar(self, slide: Slide, x: float, y: float, colour: str | None = None, name: str = "title bar"):
        """The short accent bar under a title."""
        return self.rect(slide, x, y, 0.6, 0.06, colour or self.c["accent"], name=name)

    def chrome(self, slide: Slide, s: SlideBase, x: float = SIDE, w: float = CONTENT, height: float = 1.0) -> float:
        """Kicker, title (`height` inches tall) and accent bar of a content slide; returns
        where the body starts (BODY_TOP for the full-width title). The blocks look sets it
        on a dark band."""
        band = self.look.band and x == SIDE
        if band:
            self.rect(slide, 0, 0, W, 2.05, self.c["deep"], name="title band")
            self.rect(slide, W - 0.35, 0, 0.35, 2.05, self.c["accent"], name="band block")
        if s.kicker:
            self.kicker(slide, s.kicker, x, TOP, w, self.c["pale"] if band else None)
        self.text(
            slide,
            x,
            0.8,
            w,
            height,
            [s.title],
            30,
            self.c["white"] if band else self.heading_colour,
            bold=True,
            heading=True,
            anchor="bottom",
            name="title",
            line_spacing=0.95,
        )
        self.bar(slide, x, 0.92 + height)
        return 1.3 + height

    def kicker(
        self, slide: Slide, text: str, x: float, y: float, w: float, colour: str | None = None, size: float = 12
    ):
        """A small bold label; Latin letters in capitals, spaced (Arabic letters stay joined)."""
        arabic = rtl.has_arabic(text)
        self.text(
            slide,
            x,
            y,
            w,
            0.35,
            [text.upper()],
            size + 1 if arabic else size,
            colour or self.kicker_colour,
            bold=True,
            tracking=0 if arabic else 120,
            name="kicker",
        )

    def footer(self, slide: Slide, number: int, s: SlideBase) -> None:
        x = W / 2 + SIDE if s.type == "image" else SIDE  # a split image fills the start half  # pyright: ignore[reportAttributeAccessIssue]
        width = W - SIDE - x
        muted = self.c["muted"]
        self.text(slide, x, 7.0, width - 1.0, 0.28, [self.spec.title], 10, muted, name="footer title")
        self.text(
            slide,
            x + width - 1.0,
            7.0,
            1.0,
            0.28,
            [str(number)],
            10,
            muted,
            align="end",
            name="slide number",
        )

    def takeaway(self, slide: Slide, text: str) -> None:
        """A tinted panel on the end third of the body with the slide's main point."""
        x, w = column(8), span(4)
        self.panel(slide, x, BODY_TOP, w, BODY_BOTTOM - BODY_TOP, "takeaway panel")
        if self.look.panel == "rect":
            self.rect(
                slide,
                x,
                BODY_TOP,
                0.08,
                BODY_BOTTOM - BODY_TOP,
                self.c["primary"],
                name="takeaway edge",
            )
        self.icon(
            slide,
            "lightbulb",
            x + 0.45,
            BODY_TOP + 0.45,
            0.5,
            self.c["primary_ink"],
            "takeaway icon",
        )
        self.text(
            slide,
            x + 0.45,
            BODY_TOP + 1.2,
            w - 0.8,
            BODY_BOTTOM - BODY_TOP - 1.6,
            [text],
            20,
            self.c["primary_dark"],
            heading=True,
            name="takeaway",
            line_spacing=1.05,
        )

    def circle(
        self,
        slide: Slide,
        x: float,
        y: float,
        d: float,
        fill: str | None,
        name: str,
        line: tuple[str, float] | None = None,
        alpha: float | None = None,
    ) -> Shape:
        return self.rect(slide, x, y, d, d, fill, MSO_SHAPE.OVAL, name, line, alpha)

    def decoration(self, slide: Slide, light: bool) -> None:
        """Circles and a ring on the end side; echoed by the title and the closing slides."""
        c = self.c
        big, mid = (
            (tint(c["primary"], 0.55), c["primary"]) if light else (shade(c["primary"], 0.18), tint(c["primary"], 0.18))
        )
        self.circle(slide, W - 4.3, -2.1, 6.6, big, "decor circle")
        self.circle(slide, 7.0, 4.75, 3.6, mid, "decor disc")
        self.circle(slide, W - 2.6, 4.7, 1.7, None, "decor ring", line=(c["accent"], 9))
        self.circle(slide, 9.35, 1.55, 0.42, c["accent"], "decor dot")

    def polygon(
        self, slide: Slide, points: list[tuple[float, float]], fill: str, name: str, alpha: float | None = None
    ):
        """A freeform shape through `points` (inches, left to right; mirrored in Arabic)."""
        emu = [(Inches(x), Inches(y)) for x, y in points]
        if self.rtl:
            emu = [(SLIDE_WIDTH - x, y) for x, y in emu]
        builder = slide.shapes.build_freeform(*emu[0], scale=1.0)
        builder.add_line_segments(emu[1:], close=True)
        shape = builder.convert_to_shape()
        shape.fill.solid()  # pyright: ignore[reportAttributeAccessIssue]
        shape.fill.fore_color.rgb = rgb(fill)  # pyright: ignore[reportAttributeAccessIssue]
        if alpha is not None:
            translucent(shape, alpha)
        shape.line.fill.background()  # pyright: ignore[reportAttributeAccessIssue]
        style = shape._element.find(qn("p:style"))  # pyright: ignore[reportPrivateUsage]
        if style is not None:
            shape._element.remove(style)  # pyright: ignore[reportPrivateUsage]
        shape.name = name
        return shape

    def wave(
        self,
        slide: Slide,
        y: float,
        amp: float,
        periods: float,
        phase: float,
        edge: float,
        fill: str,
        name: str,
        alpha: float | None = None,
    ):
        """A band across the slide between the curve y + amp * sin(...) and the line `edge`."""
        curve = [(W * t / 48, y + amp * math.sin(phase + 2 * math.pi * periods * t / 48)) for t in range(49)]
        return self.polygon(slide, [*curve, (W, edge), (0, edge)], fill, name, alpha)

    def bubbles(self, slide: Slide, circles: list[tuple[float, float, float, str, float]], prefix: str = "bubble"):
        """Overlapping translucent circles: (x, y, diameter, colour, opacity) each."""
        for i, (x, y, d, colour, alpha) in enumerate(circles, 1):
            self.circle(slide, x, y, d, colour, f"{prefix} {i}", alpha=alpha)

    def dot_grid(
        self,
        slide: Slide,
        x: float,
        y: float,
        columns: int,
        rows: int,
        pitch: float,
        d: float,
        colour: str,
        prefix: str = "dot",
        grow: float = 0.0,
    ):
        """A grid of dots; with `grow` they get bigger column by column towards the end."""
        for col in range(columns):
            size = d + grow * col / max(columns - 1, 1)
            for row in range(rows):
                cx, cy = x + col * pitch, y + row * pitch
                self.circle(slide, cx - size / 2, cy - size / 2, size, colour, f"{prefix} {col}-{row}")

    def panel(self, slide: Slide, x: float, y: float, w: float, h: float, name: str):
        """A stat card, column body or takeaway panel in the look's shape: a tinted panel, or
        an outline on the page."""
        c, kind = self.c, self.look.panel
        if self.look.outline == "all":
            fill, line = c["page"], (c["primary_soft"], 1.25)
        else:
            fill, line = c["surface"], None
        return self.rect(slide, x, y, w, h, fill, SHAPES[kind], name, line, radius=RADIUS[kind])

    def stat_edge(self, slide: Slide, x: float, y: float, w: float, h: float, i: int) -> None:
        c, edge = self.c, self.look.edge
        if edge == "top":
            self.rect(slide, x, y, w, 0.07, c["primary"], name=f"stat edge {i}")
        elif edge == "start":
            self.rect(slide, x, y, 0.08, h, c["primary"], name=f"stat edge {i}")
        elif edge == "bottom":
            self.rect(slide, x + 0.4, y + h - 0.4, 0.9, 0.07, c["accent"], name=f"stat edge {i}")
        elif edge == "dot":
            for k in range(3):
                x_dot = x + w - 0.62 + k * 0.16
                self.circle(slide, x_dot, y + 0.3, 0.09, c["primary"], f"stat dot {i}-{k}")

    def badge(self, slide: Slide, x: float, y: float, d: float, text: str, name: str) -> None:
        """A number in the look's badge: a circle, rounded square or diamond in primary, or
        the number alone."""
        c, kind = self.c, self.look.badge
        if kind == "none":
            colour = self.c["primary_dark"]
            self.text(
                slide,
                x,
                y,
                d,
                d,
                [text.zfill(2)],
                20,
                colour,
                bold=True,
                heading=True,
                anchor="middle",
                name=name,
            )
            return
        if kind == "diamond":
            x, y, d = x - 0.06, y - 0.06, d + 0.12
        shape = self.rect(slide, x, y, d, d, c["primary"], BADGES[kind], name, radius=0.1)
        frame = shape.text_frame
        frame.margin_left = frame.margin_right = frame.margin_top = frame.margin_bottom = 0  # pyright: ignore[reportAttributeAccessIssue]
        frame.vertical_anchor = MSO_ANCHOR.MIDDLE
        self.paragraphs(frame, [text], self.size(16), c["white"], bold=True, heading=True, align="center")

    def marker(self, slide: Slide, x: float, line_y: float, dot: float, i: int) -> None:
        """A timeline milestone on the line at `line_y`, starting at `x`."""
        c, kind = self.c, self.look.marker
        if kind == "ring":
            y = line_y - dot / 2
            self.circle(slide, x, y, dot, c["primary"], f"milestone {i}", line=(c["page"], 3))
        elif kind == "dot":
            self.circle(slide, x, line_y - 0.13, 0.26, c["primary"], f"milestone {i}")
        elif kind == "diamond":
            self.rect(
                slide,
                x,
                line_y - 0.2,
                0.4,
                0.4,
                c["primary"],
                MSO_SHAPE.DIAMOND,
                f"milestone {i}",
                line=(c["page"], 2),
            )
        elif kind == "square":
            self.rect(slide, x, line_y - 0.16, 0.32, 0.32, c["primary"], name=f"milestone {i}")
        else:  # a target: a ring around a dot
            ring = (c["primary"], 2)
            self.circle(slide, x, line_y - 0.24, 0.48, c["page"], f"milestone {i}", line=ring)
            self.circle(slide, x + 0.13, line_y - 0.11, 0.22, c["primary"], f"milestone core {i}")

    def step(
        self, slide: Slide, x: float, top: float, width: float, height: float, fill: str, i: int, n: int, gap: float
    ):
        """A process step's shape; returns where its number goes ((inset, width), colour,
        alignment)."""
        c, kind = self.c, self.look.step
        white = c["white"]
        if kind == "chevron":
            shape = MSO_SHAPE.PENTAGON if i == 1 else MSO_SHAPE.CHEVRON
            arrow = self.rect(slide, x, top, width, height, fill, shape, name=f"step {i}")
            arrow.adjustments[0] = 0.3 / height  # a 0.3 in point on every arrow
            if self.rtl:
                flip(arrow)
            inset = 0.35 if i == 1 else 0.6
            return (inset, width - inset - 0.4), white, None
        if kind == "slant":
            shape = self.rect(slide, x, top, width, height, fill, MSO_SHAPE.PARALLELOGRAM, f"step {i}")
            shape.adjustments[0] = 0.3 / height
            return (0.45, width - 0.85), white, None
        if kind in ("pill", "block"):
            shape = MSO_SHAPE.ROUNDED_RECTANGLE if kind == "pill" else MSO_SHAPE.RECTANGLE
            self.rect(slide, x, top, width, height, fill, shape, f"step {i}", radius=height / 2)
            inset = 0.35 if kind == "pill" else 0.3
            return (inset, width - inset - 0.3), white, None
        if kind == "line":
            self.rect(slide, x, top + height - 0.05, width - 0.25, 0.04, fill, name=f"step {i}")
            return (0, width - 0.25), c["primary_dark"], None
        # circles joined by a line
        if i < n:
            self.rect(
                slide,
                x + height + 0.12,
                top + height / 2 - 0.015,
                width + gap - height - 0.24,
                0.03,
                c["primary_soft"],
                name=f"link {i}",
            )
        if self.look.outline == "all":
            line = (c["primary"], 2.25)
            self.circle(slide, x, top, height, c["page"], f"step {i}", line=line)
            return (0, height), c["primary_dark"], "center"
        self.circle(slide, x, top, height, fill, f"step {i}")
        return (0, height), white, "center"

    def icon_box(self, slide: Slide, icon: str, x: float, y: float, d: float, i: int) -> None:
        """A card's icon in the look's container: a tinted circle or rounded square, or none."""
        c, kind = self.c, self.look.icon_box
        if kind == "none":
            self.icon(slide, icon, x, y + 0.1, 0.55, c["primary_ink"], f"icon {i}")
            return
        shape = MSO_SHAPE.OVAL if kind == "circle" else MSO_SHAPE.ROUNDED_RECTANGLE
        self.rect(slide, x, y, d, d, c["primary_soft"], shape, f"icon disc {i}", radius=0.16)
        self.icon(slide, icon, x + 0.18, y + 0.18, 0.39, c["primary_ink"], f"icon {i}")

    # --- layouts -------------------------------------------------------------------------------

    def title(self, slide: Slide, s: TitleSlide) -> None:
        getattr(self, f"title_{'brand' if self.brand else self.style}")(slide, s)

    def section(self, slide: Slide, s: SectionSlide) -> None:
        self.sections += 1
        getattr(self, f"section_{'brand' if self.brand else self.style}")(slide, s)

    def closing(self, slide: Slide, s: ClosingSlide) -> None:
        getattr(self, f"closing_{'brand' if self.brand else self.style}")(slide, s)

    def title_geometric(self, slide: Slide, s: TitleSlide) -> None:
        c, block = self.c, W * 0.58
        if s.path is None or self.picture(slide, s.path, block, 0, W - block, H) is None:
            self.rect(slide, block, 0, W - block, H, c["surface"], name="decor side")
            self.decoration(slide, light=True)
        self.rect(slide, 0, 0, block, H, c["primary"], name="title block")
        self.title_text(slide, s, 0.9, block - 1.6)

    def title_text(
        self,
        slide: Slide,
        s: TitleSlide,
        x: float,
        w: float,
        on_page: bool = False,
        top: float = 1.75,
        byline: str | None = None,
        size: float = 44,
    ) -> None:
        """Kicker, title, bar, subtitle and byline of a title slide, in white and pale on a
        colour, or `on_page` in ink and muted; `top` is where the title box starts, `byline`
        the byline's colour when it differs, `size` the title's."""
        c = self.c
        ink, soft = (c["ink"], c["muted"]) if on_page else (c["white"], c["pale"])
        if s.kicker:
            kicker = self.kicker_colour if on_page else c["pale"]
            self.kicker(slide, s.kicker, x, top - 0.45, w, kicker, 14)
        self.text(
            slide,
            x,
            top,
            w,
            2.75,
            [s.title],
            size,
            ink,
            bold=True,
            heading=True,
            anchor="bottom",
            name="title",
            line_spacing=0.95,
        )
        self.bar(slide, x, top + 2.97, c["accent"] if on_page else c["pale"])
        if s.subtitle:
            self.text(slide, x, top + 3.25, w, 1.1, [s.subtitle], 20, soft, name="subtitle")
        colour, byline = byline, "  ·  ".join(filter(None, [s.date, s.author]))
        if byline:
            self.text(slide, x, 6.45, w, 0.4, [byline], 13, colour or soft, name="byline")

    def section_geometric(self, slide: Slide, s: SectionSlide) -> None:
        c = self.c
        self.circle(slide, W - 4.6, 3.3, 6.4, c["primary_soft"], "decor circle")
        self.rect(slide, 0, 0, 0.35, H, c["primary"], name="band")
        self.section_text(slide, s, 1.25)

    def section_text(
        self,
        slide: Slide,
        s: SectionSlide,
        x: float,
        on_page: bool = True,
        number: str | Literal[False] | None = None,
        top: float = 0.75,
        size: float = 40,
    ) -> None:
        """Big section number (in `number` colour; False: none), title, bar and subtitle, from
        `x`; `top` is where the number's box starts."""
        c = self.c
        ink, soft = (c["ink"], c["muted"]) if on_page else (c["white"], c["pale"])
        if number is not False:
            self.number(slide, x, top, 5, 2.2, 120, number or tint(c["accent"], 0.55))
        self.text(
            slide,
            x,
            top + 2.25,
            min(span(9), W - x - SIDE),
            1.55,
            [s.title],
            size,
            ink,
            bold=True,
            heading=True,
            anchor="bottom",
            name="title",
            line_spacing=0.95,
        )
        self.bar(slide, x, top + 3.97, None if on_page else c["pale"])
        if s.subtitle:
            w = min(span(8), W - x - SIDE)
            self.text(slide, x, top + 4.25, w, 1.1, [s.subtitle], 20, soft, name="subtitle")

    def number(
        self,
        slide: Slide,
        x: float,
        y: float,
        w: float,
        h: float,
        size: float,
        colour: str,
        align: str | None = None,
        anchor: str = "bottom",
    ) -> None:
        """The section's number, e.g. "02"."""
        self.text(
            slide,
            x,
            y,
            w,
            h,
            [f"{self.sections:02d}"],
            size,
            colour,
            bold=True,
            heading=True,
            anchor=anchor,
            align=align,
            name="number",
        )

    def agenda(self, slide: Slide, s: AgendaSlide) -> None:
        c = self.c
        self.chrome(slide, s)
        columns = 1 if len(s.items) <= 4 else 2
        rows = -(-len(s.items) // columns)
        height = min(1.05, (BODY_BOTTOM - BODY_TOP) / rows)
        width = span(8) if columns == 1 else span(6)
        for i, item in enumerate(s.items):
            x = SIDE + (i // rows) * (span(6) + GUTTER)
            y = BODY_TOP + (i % rows) * height
            self.badge(slide, x, y + (height - 0.56) / 2, 0.56, str(i + 1), f"badge {i + 1}")
            self.text(
                slide,
                x + 0.85,
                y,
                width - 0.85,
                height,
                [item],
                22 if columns == 1 else 19,
                c["ink"],
                anchor="middle",
                name=f"item {i + 1}",
            )
            if i % rows < rows - 1:
                self.rect(
                    slide,
                    x + 0.85,
                    y + height - 0.01,
                    width - 0.85,
                    0.015,
                    c["hairline"],
                    name=f"rule {i + 1}",
                )

    def bullets(self, slide: Slide, s: BulletsSlide) -> None:
        self.chrome(slide, s)
        width = span(7) if s.takeaway else span(10)
        self.text(
            slide,
            SIDE,
            BODY_TOP,
            width,
            BODY_BOTTOM - BODY_TOP,
            s.bullets,
            20,
            self.c["ink"],
            spacing=14,
            bullet=self.c["primary_ink"],
            name="bullets",
        )
        if s.takeaway:
            self.takeaway(slide, s.takeaway)

    def stats(self, slide: Slide, s: StatsSlide) -> None:
        c = self.c
        self.chrome(slide, s)
        n = len(s.items)
        width = (CONTENT - (n - 1) * GUTTER) / n
        lift = 0 if any(item.icon for item in s.items) else 0.75
        top, height = BODY_TOP + 0.2, BODY_BOTTOM - BODY_TOP - 0.2 - lift
        for i, item in enumerate(s.items, 1):
            x = SIDE + (i - 1) * (width + GUTTER)
            self.panel(slide, x, top, width, height, f"stat {i}")
            self.stat_edge(slide, x, top, width, height, i)
            pad, inner = 0.4, width - 0.8
            if item.icon:
                self.icon(slide, item.icon, x + pad, top + 0.45, 0.5, c["primary_ink"], f"icon {i}")
            y = top + 1.2 - lift
            self.text(
                slide,
                x + pad,
                y,
                inner,
                1.0,
                [item.value],
                self.one_line(item.value, 54 if n <= 3 else 46, inner),
                c["primary_dark"],
                bold=True,
                heading=True,
                anchor="bottom",
                name=f"value {i}",
            )
            self.text(slide, x + pad, y + 1.15, inner, 0.8, [item.label], 17, c["ink"], name=f"label {i}")
            if item.delta:
                self.delta(slide, item, x + pad, y + 2.1, inner, i)

    def delta(self, slide: Slide, item: Any, x: float, y: float, w: float, i: int) -> None:
        falls = item.delta.lstrip()[:1] in ("-", "−")
        good = (not falls) if item.delta_good is None else item.delta_good
        colour = self.c["good"] if good else self.c["bad"]
        arrow = self.rect(
            slide,
            x,
            y + 0.1,
            0.2,
            0.16,
            colour,
            MSO_SHAPE.ISOSCELES_TRIANGLE,
            name=f"delta arrow {i}",
        )
        if falls:
            arrow.rotation = 180
        delta = "\u200e" + item.delta if self.rtl else item.delta  # "+6%", not "6%+"
        self.text(
            slide,
            x + 0.32,
            y,
            w - 0.32,
            0.36,
            [delta],
            15,
            colour,
            bold=True,
            anchor="middle",
            name=f"delta {i}",
        )

    def timeline(self, slide: Slide, s: TimelineSlide) -> None:
        c = self.c
        self.chrome(slide, s)
        n = len(s.milestones)
        slot = CONTENT / n
        line_y, dot = 3.5, 0.34
        self.rect(slide, SIDE, line_y - 0.025, CONTENT, 0.05, c["primary_soft"], name="line")
        label, small = (20, 15) if n <= 4 else (17, 14)
        w = slot - 0.3
        labels = max(self.height([m.label], label, w, True, True) for m in s.milestones)
        text_y = min(3.95 + labels + 0.15, 5.0)  # texts start on one line, under the labels
        for i, m in enumerate(s.milestones, 1):
            x = SIDE + (i - 1) * slot
            self.marker(slide, x, line_y, dot, i)
            self.text(
                slide,
                x,
                2.45,
                w,
                0.75,
                [m.date],
                15,
                c["primary_ink"],
                bold=True,
                anchor="bottom",
                name=f"date {i}",
            )
            self.text(
                slide,
                x,
                3.95,
                w,
                text_y - 4.0,
                [m.label],
                label,
                c["ink"],
                bold=True,
                heading=True,
                name=f"label {i}",
            )
            if m.text:
                self.text(
                    slide,
                    x,
                    text_y,
                    w,
                    BODY_BOTTOM - text_y,
                    [m.text],
                    small,
                    c["muted"],
                    name=f"text {i}",
                )

    def process(self, slide: Slide, s: ProcessSlide) -> None:
        c = self.c
        self.chrome(slide, s)
        n, gap = len(s.steps), 0.12
        width = (CONTENT - (n - 1) * gap) / n
        top, height = BODY_TOP + 0.15, 0.9
        titles = max(self.height([st.title], 20, width - 0.5, True, True) for st in s.steps)
        text_y = min(top + 1.25 + titles + 0.15, top + 2.25)
        for i, step in enumerate(s.steps, 1):
            x = SIDE + (i - 1) * (width + gap)
            fill = shade(c["primary"], 0.35 * (i - 1) / (n - 1))
            (inset, box), number, align = self.step(slide, x, top, width, height, fill, i, n, gap)
            self.text(
                slide,
                x + inset,
                top,
                box,
                height,
                [f"{i:02d}"],
                24,
                number,
                bold=True,
                heading=True,
                anchor="middle",
                align=align,
                name=f"step number {i}",
            )
            pad = (0.1 if i == 1 else 0.3) if self.look.step == "chevron" else 0
            self.text(
                slide,
                x + pad,
                top + 1.25,
                width - pad - 0.2,
                text_y - top - 1.3,
                [step.title],
                20,
                c["ink"],
                bold=True,
                heading=True,
                name=f"step title {i}",
            )
            if step.text:
                self.text(
                    slide,
                    x + pad,
                    text_y,
                    width - pad - 0.2,
                    BODY_BOTTOM - text_y,
                    [step.text],
                    16,
                    c["muted"],
                    name=f"step text {i}",
                )

    def two_column(self, slide: Slide, s: TwoColumnSlide) -> None:
        c = self.c
        self.chrome(slide, s)
        width = span(6)
        heads = [(s.left_title, s.left, c["primary"]), (s.right_title, s.right, c["accent"])]
        head = 0.7 if s.left_title or s.right_title else 0.1
        body = max(self.height(items, 18, width - 1.0, spacing=10 / 72) for _, items, _ in heads)
        bottom = min(BODY_TOP + head + body + 0.75, BODY_BOTTOM)  # as tall as the longer list
        outline, rect = self.look.outline == "all", self.look.panel == "rect"
        for i, (title, items, colour) in enumerate(heads, 1):
            x = SIDE + (i - 1) * (width + GUTTER)
            body_top = BODY_TOP + head
            if outline:  # the heading in its colour over a rule
                self.rect(slide, x, body_top - 0.05, width, 0.05, colour, name=f"column {i}")
            elif rect:
                self.rect(slide, x, BODY_TOP, width, head, colour, name=f"column {i}")
            else:  # one rounded or cut card, its heading in a band across the top
                self.panel(slide, x, BODY_TOP, width, bottom - BODY_TOP, f"column body {i}")
                self.rect(
                    slide,
                    x,
                    BODY_TOP,
                    width,
                    head,
                    colour,
                    SHAPES[self.look.panel],
                    f"column {i}",
                    radius=RADIUS[self.look.panel],
                )
            if title:
                self.text(
                    slide,
                    x + 0.35,
                    BODY_TOP,
                    width - 0.7,
                    head,
                    [title],
                    19,
                    readable(colour, c["page"]) if outline else on(colour, c["on_light"]),
                    bold=True,
                    heading=True,
                    anchor="middle",
                    name=f"column title {i}",
                )
            if rect or outline:
                self.panel(slide, x, body_top, width, bottom - body_top, f"column body {i}")
            self.text(
                slide,
                x + 0.35,
                body_top + 0.3,
                width - 0.7,
                bottom - body_top - 0.5,
                items,
                18,
                c["ink"],
                spacing=10,
                bullet=colour,
                name=f"column items {i}",
            )

    def cards(self, slide: Slide, s: CardsSlide) -> None:
        c = self.c
        self.chrome(slide, s)
        n = len(s.cards)
        per_row = 2 if n == 4 else 3
        rows = -(-n // per_row)
        width = (CONTENT - (per_row - 1) * GUTTER) / per_row
        height = (BODY_BOTTOM - BODY_TOP - (rows - 1) * GUTTER) / rows if rows > 1 else 3.6
        for i, card in enumerate(s.cards):
            row, col = divmod(i, per_row)
            in_row = min(per_row, n - row * per_row)
            x = SIDE + (CONTENT - in_row * width - (in_row - 1) * GUTTER) / 2
            x += col * (width + GUTTER)
            y = BODY_TOP + row * (height + GUTTER)
            kind, outline = SHAPES[self.look.card], self.look.outline != "none"
            self.rect(
                slide,
                x,
                y,
                width,
                height,
                c["page"] if outline else c["surface"],
                kind,
                name=f"card {i + 1}",
                line=(c["primary_soft"], 1.25) if outline else None,
                radius=RADIUS[self.look.card],
            )
            pad, inner = 0.35, width - 0.7
            if card.icon:
                self.icon_box(slide, card.icon, x + pad, y + 0.35, 0.75, i + 1)
            if rows == 1:  # tall cards: the icon on top, then the heading and the text
                top = y + (1.35 if card.icon else 0.35)
                head = (x + pad, top, inner, 0.8)
                text_y = top + 0.9
            else:  # the icon beside the heading, the text under both
                beside = 0.95 if card.icon else 0
                head = (x + pad + beside, y + 0.3, inner - beside, 0.85)
                text_y = y + 1.2
            self.text(
                slide,
                *head,
                [card.heading],
                19 if rows == 1 else 17,
                c["ink"],
                bold=True,
                heading=True,
                anchor="top" if rows == 1 else "middle",
                name=f"heading {i + 1}",
            )
            if card.text:
                self.text(
                    slide,
                    x + pad,
                    text_y,
                    inner,
                    y + height - text_y - 0.25,
                    [card.text],
                    15 if rows == 1 else 14,
                    c["muted"],
                    name=f"text {i + 1}",
                )

    def quote(self, slide: Slide, s: QuoteSlide) -> None:
        c = self.c
        self.rect(slide, 0, 0, W, H, c["surface"], name="background")
        self.accents(slide)
        if s.kicker:
            self.kicker(slide, s.kicker, SIDE, TOP, CONTENT)
        self.text(
            slide,
            SIDE,
            TOP + 0.4 if s.kicker else TOP,
            CONTENT,
            0.7,
            [s.title],
            14,
            self.kicker_colour,
            bold=True,
            heading=True,
            name="label",
        )
        mark = "”" if self.rtl else "“"
        self.text(
            slide,
            column(1) - 0.1,
            0.7,
            2.0,
            2.7,
            [mark],
            160,
            tint(c["primary"], 0.45),
            bold=True,
            heading=True,
            name="quote mark",
        )
        self.text(
            slide,
            column(1),
            2.35,
            span(10),
            2.85,
            [s.quote],
            32,
            c["ink"],
            heading=True,
            anchor="middle",
            name="quote",
            line_spacing=1.05,
        )
        if s.attribution:
            self.bar(slide, column(1), 5.55, name="attribution bar")
            self.text(
                slide,
                column(1),
                5.75,
                span(8),
                0.5,
                [s.attribution],
                18,
                c["muted"],
                name="attribution",
            )

    def chart(self, slide: Slide, s: ChartSlide) -> None:
        self.chrome(slide, s)
        width = span(7) + 0.3 if s.takeaway else CONTENT
        data = CategoryChartData()
        data.categories = s.categories
        for series in s.series:
            data.add_series(series.name, series.values)
        frame = slide.shapes.add_chart(
            CHARTS[s.chart_type],
            *self.box(SIDE - 0.1, BODY_TOP, width, BODY_BOTTOM - BODY_TOP),
            data,  # pyright: ignore[reportArgumentType]
        )
        frame.name = "chart"  # pyright: ignore[reportAttributeAccessIssue]
        self.style_chart(frame.chart, s)  # pyright: ignore[reportAttributeAccessIssue]
        if self.c["page"] != "#FFFFFF":  # no white chart area on a dark slide
            space = frame.chart._chartSpace  # pyright: ignore[reportAttributeAccessIssue]
            space.chart.addnext(no_fill())  # c:spPr comes right after c:chart
            space.chart.plotArea.append(no_fill())
        if s.takeaway:
            self.takeaway(slide, s.takeaway)

    def style_chart(self, chart: Any, s: ChartSlide) -> None:
        c, t = self.c, self.theme
        chart.has_title = False  # the slide title says it
        chart.font.size = Pt(self.size(13))
        chart.font.name = t.font_latin
        chart.font.color.rgb = rgb(c["muted"])
        chart.has_legend = s.chart_type == "pie" or len(s.series) > 1
        if chart.has_legend:
            chart.legend.position = XL_LEGEND_POSITION.TOP if s.chart_type != "pie" else XL_LEGEND_POSITION.RIGHT
            chart.legend.include_in_layout = False
            chart.legend.font.size = Pt(self.size(13))
        plot = chart.plots[0]
        if s.chart_type == "pie":
            for point, colour in zip(plot.series[0].points, palette(t, len(s.categories)), strict=False):
                point.format.fill.solid()
                point.format.fill.fore_color.rgb = rgb(colour)
                point.format.line.color.rgb = rgb(c["page"])
                label = point.data_label  # white, or dark text where white does not read
                ink = c["white"] if contrast(c["white"], colour) >= 4.5 else c["on_light"]
                label.font.color.rgb = rgb(readable(ink, colour))
                label.font.bold = True
                dlbl = label._dLbl  # its own label shows the percentage, as the plot's do
                dlbl.find(qn("c:showVal")).set("val", "0")
                dlbl.find(qn("c:showPercent")).set("val", "1")
                number = OxmlElement("c:numFmt")
                number.set("formatCode", "0%")
                number.set("sourceLinked", "0")
                dlbl.idx.addnext(number)
            plot.has_data_labels = True
            labels = plot.data_labels
            labels.show_percentage, labels.show_value = True, False
            labels.number_format, labels.number_format_is_linked = "0%", False
            labels.font.color.rgb = rgb(c["white"])
            labels.font.bold = True
            return
        if self.rtl:  # first category on the right, values axis too
            chart.category_axis.reverse_order = True
        values, categories = chart.value_axis, chart.category_axis
        values.has_major_gridlines = True
        values.major_gridlines.format.line.color.rgb = rgb(c["hairline"])
        values.format.line.fill.background()
        values.major_tick_mark = values.minor_tick_mark = XL_TICK_MARK.NONE
        values.tick_labels.font.color.rgb = rgb(c["muted"])
        values.tick_labels.number_format = "#,##0"
        values.tick_labels.number_format_is_linked = False
        categories.format.line.color.rgb = rgb(c["axis"])
        categories.major_tick_mark = XL_TICK_MARK.NONE
        categories.tick_labels.font.color.rgb = rgb(c["ink"])
        colours = palette(t, len(s.series))
        if s.chart_type == "bar":
            plot.gap_width, plot.overlap = 70, -8
        for series, colour in zip(plot.series, colours, strict=False):
            if s.chart_type == "line":
                series.format.line.color.rgb = rgb(colour)
                series.format.line.width = Pt(3)
                series.smooth = False
                series.marker.format.fill.solid()
                series.marker.format.fill.fore_color.rgb = rgb(colour)
                series.marker.format.line.color.rgb = rgb(colour)
            else:
                series.format.fill.solid()
                series.format.fill.fore_color.rgb = rgb(colour)
        if s.chart_type == "bar" and len(s.categories) * len(s.series) <= 12:
            plot.has_data_labels = True
            labels = plot.data_labels
            labels.position = XL_LABEL_POSITION.OUTSIDE_END
            labels.number_format, labels.number_format_is_linked = "#,##0", False
            labels.font.size = Pt(self.size(12))
            labels.font.color.rgb = rgb(c["ink"])

    def table(self, slide: Slide, s: TableSlide) -> None:
        c, t = self.c, self.theme
        self.chrome(slide, s)
        rows = [s.columns, *([("" if v is None else str(v)) for v in row] for row in s.rows)]
        numeric = [
            bool(s.rows)
            and all(isinstance(r[i], int | float) or r[i] is None or NUMBER.fullmatch(str(r[i])) for r in s.rows)
            for i in range(len(s.columns))
        ]
        highlight = None if s.highlight_row is None else s.highlight_row + 1
        if self.rtl:  # first column on the right; LibreOffice ignores a:tblPr rtl="1"
            rows, numeric = [row[::-1] for row in rows], numeric[::-1]
        size, row_height = self.table_size(rows)
        shape = slide.shapes.add_table(
            len(rows), len(s.columns), *self.box(SIDE, BODY_TOP, CONTENT, row_height * len(rows))
        )
        shape.name = "table"
        table = shape.table
        plain_table(table)
        for r, values in enumerate(rows):
            table.rows[r].height = Inches(row_height)
            header, stripe = r == 0, t.table_stripes and r % 2 == 0
            fill = (
                c["primary"]
                if header
                else c["primary_soft"]
                if r == highlight
                else c["surface"]
                if stripe
                else c["page"]
            )
            for i, (cell, value) in enumerate(zip(table.rows[r].cells, values, strict=False)):
                cell.margin_left = cell.margin_right = Inches(0.15)
                cell.margin_top = cell.margin_bottom = Inches(0.03)
                cell.vertical_anchor = MSO_ANCHOR.MIDDLE
                cell.text_frame.word_wrap = True
                colour = c["white"] if header else c["primary_dark"] if r == highlight else c["ink"]
                self.paragraphs(
                    cell.text_frame,
                    [value],
                    size,
                    colour,
                    bold=header or r == highlight,
                    heading=header,
                    align="end" if numeric[i] else None,  # a header over its numbers
                )
                cell.fill.solid()
                cell.fill.fore_color.rgb = rgb(fill)
                cell_rules(cell, c["hairline"] if not header else fill)

    def table_size(self, rows: list[list[str]]) -> tuple[float, float]:
        """Font size (pt) and row height (in) that fit the rows in the body, two steps down
        at most."""
        width = (CONTENT / len(rows[0]) - 0.3) * 72
        for step in (1, 0.9, 0.8):
            size = self.size(16 if len(rows) <= 6 else 14) * step
            lines = max(count_lines(v, self.font(v), r == 0, size, width) for r, row in enumerate(rows) for v in row)
            row_height = max(0.5 * step, lines * line_height(size) / 72 + 0.1)
            if row_height * len(rows) <= BODY_BOTTOM - BODY_TOP:
                break
        return size, row_height

    def font(self, text: str) -> str:
        return self.theme.font_arabic if rtl.has_arabic(str(text)) else self.theme.font_latin

    def image(self, slide: Slide, s: ImageSlide) -> None:
        c = self.c
        if s.layout == "full":
            self.picture(slide, s.path, 0, 0, W, H)
            x, w, y, h = SIDE, span(6), 3.9, 3.0
            kind, radius = SHAPES[self.look.panel], RADIUS[self.look.panel]
            self.rect(slide, x, y, w, h, c["primary"], kind, "panel", radius=radius)
            if s.kicker:
                self.kicker(slide, s.kicker, x + 0.45, y + 0.35, w - 0.9, c["pale"])
            self.text(
                slide,
                x + 0.45,
                y + 0.6,
                w - 0.9,
                1.15,
                [s.title],
                28,
                c["white"],
                bold=True,
                heading=True,
                anchor="bottom",
                name="title",
                line_spacing=0.95,
            )
            self.bar(slide, x + 0.45, y + 1.88, c["pale"])
            if s.caption:
                self.text(
                    slide,
                    x + 0.45,
                    y + 2.08,
                    w - 0.9,
                    0.75,
                    [s.caption],
                    15,
                    c["pale"],
                    name="caption",
                )
            return
        self.picture(slide, s.path, 0, 0, W / 2, H)
        x = W / 2 + SIDE
        w = W - SIDE - x
        y = self.chrome(slide, s, x, w, height=1.45)  # a narrow title may take three lines
        if s.caption:
            self.text(slide, x, y, w, 1.0, [s.caption], 17, c["muted"], name="caption")
            y += 1.2
        if s.bullets:
            self.text(
                slide,
                x,
                y,
                w,
                BODY_BOTTOM - y,
                s.bullets,
                18,
                c["ink"],
                spacing=12,
                bullet=c["primary_ink"],
                name="bullets",
            )

    def closing_geometric(self, slide: Slide, s: ClosingSlide) -> None:
        self.rect(slide, 0, 0, W, H, self.c["primary"], name="background")
        self.decoration(slide, light=False)
        self.closing_text(slide, s, 0.9, span(7))

    def closing_text(
        self, slide: Slide, s: ClosingSlide, x: float, w: float, on_page: bool = False, top: float = 0.8
    ) -> None:
        """Message, bar, subtitle and contact lines of a closing slide, in white on a colour or
        `on_page` in ink; `top` is where the message's box starts."""
        c = self.c
        ink, soft = (c["ink"], c["muted"]) if on_page else (c["white"], c["pale"])
        self.text(
            slide,
            x,
            top,
            w,
            3.0,
            [s.title],
            54,
            ink,
            bold=True,
            heading=True,
            anchor="bottom",
            name="title",
            line_spacing=0.95,
        )
        bar = c["accent"] if on_page or contrast(c["accent"], c["primary"]) > 1.8 else c["primary_soft"]
        self.bar(slide, x, top + 3.2, bar)
        if s.subtitle:
            self.text(slide, x, top + 3.5, w, 1.0, [s.subtitle], 22, soft, name="subtitle")
        if s.lines:
            self.text(slide, x, top + 4.65, w, 1.5, s.lines, 16, ink, spacing=4, name="lines")

    # --- infographics: native shapes drawn from the numbers ----------------------------------------

    def turn(self, shape: Any, degrees: float) -> None:
        """Rotate `shape` clockwise; counter-clockwise in Arabic, so the drawing mirrors."""
        shape.rotation = (-degrees if self.rtl else degrees) % 360

    def meter(self, slide: Slide, x: float, y: float, w: float, h: float, fill: str, name: str):
        """A bar in the look's shape: square, round-ended or slanted."""
        kind = METERS[self.style]
        if kind == "round":
            return self.rect(slide, x, y, w, h, fill, MSO_SHAPE.ROUNDED_RECTANGLE, name, radius=h / 2)
        if kind == "slant":
            shape = self.rect(slide, x, y, w, h, fill, MSO_SHAPE.PARALLELOGRAM, name)
            shape.adjustments[0] = min(0.5, w / h / 2)
            return shape
        return self.rect(slide, x, y, w, h, fill, name=name)

    def ring(
        self, slide: Slide, x: float, y: float, d: float, width: float, colour: str, name: str, dotted: bool = False
    ):
        """A circle outline `width` inches thick whose outer edge fills (x, y, d, d)."""
        inset = width / 2
        shape = self.circle(slide, x + inset, y + inset, d - width, None, name, (colour, width * 72))
        if dotted:
            shape.line.dash_style = MSO_LINE.ROUND_DOT
        return shape

    def arc(self, slide: Slide, x: float, y: float, d: float, width: float, colour: str, percent: float, name: str):
        """A ring segment from the top, clockwise (counter-clockwise in Arabic), over
        `percent` of the circle; round-ended in the round looks."""
        inset = width / 2
        box = (x + inset, y + inset, d - width, d - width)
        if percent >= 100:
            return self.circle(slide, *box[:3], None, name, (colour, width * 72))
        shape = self.rect(slide, *box, None, MSO_SHAPE.ARC, name, (colour, width * 72))
        shape.adjustments[0] = 270 * 0.6  # angles in 60000ths of a degree, over 100000
        shape.adjustments[1] = (270 + 3.6 * percent) % 360 * 0.6
        if METERS[self.style] == "round":
            shape.line._get_or_add_ln().set("cap", "rnd")  # pyright: ignore[reportPrivateUsage]
        if self.rtl:
            flip(shape)
        return shape

    def arrow_head(self, slide: Slide, cx: float, cy: float, size: float, degrees: float, colour: str, name: str):
        """A small triangle centred on (cx, cy) pointing `degrees` clockwise from up."""
        shape = self.rect(
            slide,
            cx - size / 2,
            cy - size / 2,
            size,
            size * 0.85,
            colour,
            MSO_SHAPE.ISOSCELES_TRIANGLE,
            name,
        )
        self.turn(shape, degrees)
        return shape

    def big_number(self, slide: Slide, s: BigNumberSlide) -> None:
        c = self.c
        self.chrome(slide, s)
        hub = s.icon is not None and self.look.icon_box != "none"
        w = span(7) if hub else CONTENT
        y, h, size = BODY_TOP, 2.05, 120
        if s.icon and not hub:  # the minimal look: the icon alone over a smaller number
            self.icon(slide, s.icon, SIDE, y + 0.05, 0.6, c["primary_ink"], "icon")
            y, h, size = y + 0.65, 1.4, 84
        value = "\u200e" + s.value if self.rtl else s.value  # "-18%", not "18%-"
        self.text(
            slide,
            SIDE,
            y,
            w,
            h,
            [value],
            self.one_line(s.value, size, w),
            c["primary_dark"],
            bold=True,
            heading=True,
            anchor="bottom",
            name="value",
        )
        self.bar(slide, SIDE, 4.5, name="value bar")
        self.text(
            slide,
            SIDE,
            4.75,
            w,
            0.95,
            [s.label],
            22,
            c["ink"],
            bold=True,
            heading=True,
            name="label",
        )
        if s.text:
            self.text(slide, SIDE, 5.75, w, 1.0, [s.text], 16, c["muted"], name="text")
        if hub:
            d = 3.3
            x, y = column(8) + (span(4) - d) / 2, BODY_TOP + (BODY_BOTTOM - BODY_TOP - d) / 2
            self.halo(slide, x, y, d)
            kind = CONTAINERS[self.look.icon_box]
            self.rect(slide, x, y, d, d, c["primary_soft"], kind, "hub", radius=0.45)
            self.icon(slide, s.icon, x + d * 0.27, y + d * 0.27, d * 0.46, c["primary_ink"], "icon")  # pyright: ignore[reportArgumentType]

    def halo(self, slide: Slide, x: float, y: float, d: float) -> None:
        """The look's flourish around a big icon container at (x, y, d, d)."""
        c = self.c
        if self.style == "geometric":
            self.ring(slide, x - 0.35, y - 0.35, d + 0.7, 0.06, c["accent"], "halo")
            self.circle(slide, x + d * 0.86, y + d * 0.02, 0.32, c["accent"], "halo dot")
        elif self.style == "bubbles":
            self.bubbles(
                slide,
                [
                    (x - 0.55, y + d * 0.55, 1.5, c["accent"], 0.35),
                    (x + d * 0.72, y - 0.3, 1.15, c["primary"], 0.3),
                    (x + d * 0.9, y + d * 0.8, 0.55, c["accent"], 0.8),
                ],
                "halo",
            )
        elif self.style == "dots":
            self.dot_grid(slide, x - 0.5, y - 0.3, 5, 5, 0.3, 0.06, c["primary"], "halo")
        elif self.style == "blocks":
            self.rect(slide, x + d - 0.75, y + d - 0.75, 1.1, 1.1, c["accent"], name="halo")
        elif self.style == "diagonal":
            top, bottom = y - 0.3, y + d + 0.3
            self.polygon(
                slide,
                [(x + d + 0.1, top), (x + d + 0.4, top), (x - 0.1, bottom), (x - 0.4, bottom)],
                c["accent"],
                "halo",
            )
        elif self.style == "waves":
            self.ring(slide, x - 0.3, y - 0.3, d + 0.6, 0.12, c["primary_soft"], "halo")

    def progress(self, slide: Slide, s: ProgressSlide) -> None:
        c = self.c
        self.chrome(slide, s)
        n, kind = len(s.items), METERS[self.style]
        row = min(1.05, (BODY_BOTTOM - BODY_TOP) / n)
        x, w = column(4), span(7)
        h = {"thin": 0.12, "block": 0.42, "dots": 0.22}.get(kind, 0.32)
        for i, item in enumerate(s.items, 1):
            y = BODY_TOP + (i - 1) * row
            mid = y + row * 0.55
            self.text(
                slide,
                SIDE,
                mid - row / 2,
                span(4) - 0.2,
                row,
                [item.label],
                19,
                c["ink"],
                bold=True,
                anchor="middle",
                name=f"label {i}",
            )
            if kind == "dots":  # a row of dots, the reached share filled
                cells = 20
                pitch = w / cells
                for k in range(cells):
                    filled = (k + 0.5) * 5 <= item.value
                    colour = c["primary_ink"] if filled else mix(c["page"], c["primary"], 0.25)
                    self.circle(slide, x + k * pitch, mid - h / 2, h, colour, f"segment {i}-{k + 1}")
            else:
                track = c["hairline"] if kind == "thin" else c["primary_soft"]
                self.meter(slide, x, mid - h / 2, w, h, track, f"track {i}")
                if item.value > 0:
                    fill = w * item.value / 100
                    self.meter(slide, x, mid - h / 2, fill, h, c["primary_ink"], f"fill {i}")
            if item.target is not None:
                tx = x + w * item.target / 100
                self.rect(
                    slide,
                    tx - 0.02,
                    mid - h / 2 - 0.12,
                    0.04,
                    h + 0.24,
                    c["ink"],
                    name=f"target {i}",
                )
                self.text(
                    slide,
                    tx - 0.5,
                    mid - h / 2 - 0.42,
                    1.0,
                    0.28,
                    [f"{figure(item.target)}%"],
                    11,
                    c["muted"],
                    bold=True,
                    align="center",
                    name=f"target value {i}",
                )
            self.text(
                slide,
                column(11) - 0.1,
                mid - 0.3,
                COLUMN + 0.1,
                0.6,
                [f"{figure(item.value)}%"],
                22,
                c["primary_dark"],
                bold=True,
                heading=True,
                anchor="middle",
                align="end",
                name=f"percent {i}",
            )

    def donut(self, slide: Slide, s: DonutSlide) -> None:
        c = self.c
        self.chrome(slide, s)
        n, kind = len(s.items), METERS[self.style]
        thickness = {"thin": 0.05, "block": 0.17, "dots": 0.1}.get(kind, 0.12)
        slot = (CONTENT + GUTTER) / n
        d = 3.2 if n == 1 else min(2.7, slot - GUTTER - 0.4)
        y = BODY_TOP + 0.25 if n == 1 else BODY_TOP + (BODY_BOTTOM - BODY_TOP - d - 1.3) / 2
        for i, item in enumerate(s.items, 1):
            x = SIDE + (i - 1) * slot
            width = d * thickness
            track = c["hairline"] if kind == "thin" else c["primary_soft"]
            self.ring(slide, x, y, d, width, track, f"track {i}", dotted=kind == "dots")
            if item.value > 0:
                self.arc(slide, x, y, d, width, c["primary_ink"], item.value, f"arc {i}")
            self.text(
                slide,
                x,
                y,
                d,
                d,
                [f"{figure(item.value)}%"],
                d * 14,
                c["primary_dark"],
                bold=True,
                heading=True,
                anchor="middle",
                align="center",
                name=f"percent {i}",
            )
            if n == 1:
                box = (column(5), y, span(7), d)
                self.text(
                    slide,
                    *box,
                    [item.label],
                    28,
                    c["ink"],
                    bold=True,
                    heading=True,
                    anchor="middle",
                    name=f"label {i}",
                )
            else:
                box = (x, y + d + 0.3, slot - GUTTER - 0.2, 1.0)
                self.text(
                    slide,
                    *box,
                    [item.label],
                    20,
                    c["ink"],
                    bold=True,
                    heading=True,
                    name=f"label {i}",
                )

    def comparison(self, slide: Slide, s: ComparisonSlide) -> None:
        c = self.c
        self.chrome(slide, s)
        colours = {"a": mix(c["page"], c["muted"], 0.55), "b": c["primary_ink"]}
        legend = SIDE
        for key, label in (("a", s.a_label), ("b", s.b_label)):
            self.meter(slide, legend, BODY_TOP + 0.08, 0.4, 0.2, colours[key], f"legend {key}")
            self.text(
                slide,
                legend + 0.55,
                BODY_TOP,
                3.0,
                0.36,
                [label],
                15,
                c["ink"],
                bold=True,
                anchor="middle",
                name=f"legend {key} label",
            )
            legend += 3.8
        n, kind = len(s.metrics), METERS[self.style]
        top = BODY_TOP + 0.7
        row = min(1.2, (BODY_BOTTOM - top) / n)
        h = {"thin": 0.14, "block": 0.36}.get(kind, 0.28)
        x, longest = column(4), span(8) - 2.5
        for i, m in enumerate(s.metrics, 1):
            y = top + (i - 1) * row
            self.text(
                slide,
                SIDE,
                y,
                span(4) - 0.2,
                row,
                [m.label],
                19,
                c["ink"],
                bold=True,
                anchor="middle",
                name=f"metric {i}",
            )
            most = max(m.a, m.b) or 1
            bar_y = y + (row - 2 * h - 0.1) / 2
            for key, value in (("a", m.a), ("b", m.b)):
                length = max(longest * value / most, 0.04)
                self.meter(slide, x, bar_y, length, h, colours[key], f"bar {key} {i}")
                unit = "" if not m.unit else m.unit if m.unit == "%" else f" {m.unit}"
                self.text(
                    slide,
                    x + length + 0.12,
                    bar_y - 0.06,
                    2.4,
                    h + 0.12,
                    [f"{figure(value)}{unit}"],
                    14,
                    c["ink"],
                    bold=key == "b",
                    anchor="middle",
                    name=f"value {key} {i}",
                )
                bar_y += h + 0.1
            if i < n:
                self.rect(slide, SIDE, y + row - 0.01, CONTENT, 0.015, c["hairline"], name=f"rule {i}")

    def stacked(
        self, slide: Slide, count: int, kind: str, widths: Callable[[float], float], fills: list[str], prefix: str
    ) -> list[tuple[float, float, float]]:
        """The bands of a funnel or pyramid down the start seven columns: band i is
        `widths(top)` wide at its top and `widths(bottom)` at its bottom (in body fractions);
        trapezoids, or pills or blocks as wide as their middle in the round and block looks.
        Returns each band's (top, height, width at its middle)."""
        gap = 0.08
        height = (BODY_BOTTOM - BODY_TOP - (count - 1) * gap) / count
        full, middle = span(7), SIDE + span(7) / 2
        bands: list[tuple[float, float, float]] = []
        for i in range(count):
            top = BODY_TOP + i * (height + gap)
            a = full * widths(i / count)
            b = full * widths((i + 1) / count - gap / (BODY_BOTTOM - BODY_TOP))
            mid = (a + b) / 2
            name = f"{prefix} {i + 1}"
            if kind in ("round", "block"):
                shape = MSO_SHAPE.ROUNDED_RECTANGLE if kind == "round" else MSO_SHAPE.RECTANGLE
                self.rect(
                    slide,
                    middle - mid / 2,
                    top,
                    mid,
                    height,
                    fills[i],
                    shape,
                    name,
                    radius=height / 2,
                )
            else:
                points = [(middle - a / 2, top), (middle + a / 2, top)]
                points = points if a > 0.01 else points[:1]
                self.polygon(
                    slide,
                    [*points, (middle + b / 2, top + height), (middle - b / 2, top + height)],
                    fills[i],
                    name,
                )
            bands.append((top, height, mid))
        return bands

    def leader(self, slide: Slide, y: float, width: float, label_x: float, i: int) -> None:
        """A hairline from the end edge of a band `width` wide (centred on the start seven
        columns) to its label."""
        start = SIDE + span(7) / 2 + width / 2 + 0.12
        self.rect(slide, start, y, label_x - 0.15 - start, 0.015, self.c["axis"], name=f"leader {i}")

    def funnel(self, slide: Slide, s: FunnelSlide) -> None:
        c = self.c
        self.chrome(slide, s)
        n, kind = len(s.stages), METERS[self.style]
        fills = [shade(c["primary"], 0.35 * i / (n - 1)) for i in range(n)]
        bands = self.stacked(slide, n, kind, lambda f: 1 - 0.62 * f, fills, "stage")
        label_x = column(7) + 0.35
        for i, (stage, (top, height, mid)) in enumerate(zip(s.stages, bands, strict=False), 1):
            self.text(
                slide,
                SIDE + span(7) / 2 - mid / 2 + 0.2,
                top,
                mid - 0.4,
                height,
                [stage.value],
                22,
                c["white"],
                bold=True,
                heading=True,
                anchor="middle",
                align="center",
                name=f"value {i}",
            )
            self.leader(slide, top + height / 2, mid, label_x, i)
            self.text(
                slide,
                label_x,
                top,
                W - SIDE - label_x,
                height,
                [stage.label],
                19,
                c["ink"],
                anchor="middle",
                name=f"label {i}",
            )

    def pyramid(self, slide: Slide, s: PyramidSlide) -> None:
        c = self.c
        self.chrome(slide, s)
        n, kind = len(s.levels), METERS[self.style]
        fills = [shade(c["primary"], 0.35 * (n - 1 - i) / (n - 1)) for i in range(n)]
        start = 0.3 if kind in ("round", "block") else 0  # a block pyramid has a flat top
        bands = self.stacked(slide, n, kind, lambda f: start + (1 - start) * f, fills, "level")
        label_x = column(7) + 0.35
        for i, (level, (top, height, mid)) in enumerate(zip(s.levels, bands, strict=False), 1):
            self.leader(slide, top + height / 2, mid, label_x, i)
            head = 0.36 if level.text else height
            self.text(
                slide,
                label_x,
                top,
                W - SIDE - label_x,
                head,
                [level.label],
                19,
                c["ink"],
                bold=True,
                heading=True,
                anchor="bottom" if level.text else "middle",
                name=f"label {i}",
            )
            if level.text:
                self.text(
                    slide,
                    label_x,
                    top + 0.38,
                    W - SIDE - label_x,
                    height - 0.38,
                    [level.text],
                    15,
                    c["muted"],
                    name=f"text {i}",
                )

    def cycle(self, slide: Slide, s: CycleSlide) -> None:
        """The steps around a circle from the top, clockwise; mirrored in Arabic, so the circle
        runs counter-clockwise, the way right-to-left reading goes. The steps are listed beside
        it."""
        c = self.c
        self.chrome(slide, s)
        n, kind = len(s.steps), METERS[self.style]
        radius, d = 1.72, 0.7
        cx, cy = SIDE + 2.45, (BODY_TOP + BODY_BOTTOM) / 2
        line = {"thin": 0.025, "block": 0.1}.get(kind, 0.06)
        track = c["primary_soft"]
        self.ring(
            slide,
            cx - radius - line / 2,
            cy - radius - line / 2,
            2 * radius + line,
            line,
            track,
            "ring",
            dotted=kind == "dots",
        )
        if s.icon:
            hub, container = 1.55, CONTAINERS.get(self.look.icon_box)
            if container is not None:
                corner = cx - hub / 2, cy - hub / 2
                self.rect(slide, *corner, hub, hub, c["primary_soft"], container, "hub", radius=0.3)
            self.icon(slide, s.icon, cx - 0.4, cy - 0.4, 0.8, c["primary_ink"], "hub icon")
        for i in range(n):
            angle = math.radians(-90 + 360 * i / n)
            between = -90 + 360 * (i + 0.5) / n
            ax = cx + radius * math.cos(math.radians(between))
            ay = cy + radius * math.sin(math.radians(between))
            self.arrow_head(slide, ax, ay, 0.24, between + 180, c["primary_ink"], f"arrow {i + 1}")
            x, y = cx + radius * math.cos(angle) - d / 2, cy + radius * math.sin(angle) - d / 2
            self.circle(slide, x - 0.1, y - 0.1, d + 0.2, c["page"], f"node gap {i + 1}")
            self.badge(slide, x, y, d, str(i + 1), f"node {i + 1}")
        x = column(5) + 0.2
        w = W - SIDE - x
        row = min(1.1, (BODY_BOTTOM - BODY_TOP) / n)
        top = BODY_TOP + (BODY_BOTTOM - BODY_TOP - n * row) / 2
        for i, step in enumerate(s.steps, 1):
            y = top + (i - 1) * row
            self.text(
                slide,
                x,
                y,
                0.7,
                0.4,
                [f"{i:02d}"],
                20,
                c["primary_ink"],
                bold=True,
                heading=True,
                name=f"list number {i}",
            )
            head = 0.4 if step.text else row
            self.text(
                slide,
                x + 0.8,
                y,
                w - 0.8,
                head,
                [step.title],
                20,
                c["ink"],
                bold=True,
                heading=True,
                name=f"step title {i}",
            )
            if step.text:
                self.text(
                    slide,
                    x + 0.8,
                    y + 0.42,
                    w - 0.8,
                    row - 0.5,
                    [step.text],
                    15,
                    c["muted"],
                    name=f"step text {i}",
                )

    def matrix(self, slide: Slide, s: MatrixSlide) -> None:
        c = self.c
        self.chrome(slide, s)
        x0 = SIDE + (0.45 if s.y_axis else 0)
        y0 = BODY_TOP + (0.45 if s.y_axis else 0)
        bottom = BODY_BOTTOM - (0.55 if s.x_axis else 0)
        qw = (W - SIDE - x0 - GUTTER) / 2
        qh = (bottom - y0 - GUTTER) / 2
        for k, q in enumerate(s.quadrants):
            row, col = divmod(k, 2)
            x, y = x0 + col * (qw + GUTTER), y0 + row * (qh + GUTTER)
            stressed = k == s.highlight
            if stressed:
                kind = SHAPES[self.look.panel]
                self.rect(
                    slide,
                    x,
                    y,
                    qw,
                    qh,
                    c["primary"],
                    kind,
                    f"quadrant {k + 1}",
                    radius=RADIUS[self.look.panel],
                )
            else:
                self.panel(slide, x, y, qw, qh, f"quadrant {k + 1}")
                self.stat_edge(slide, x, y, qw, qh, k + 1)
            self.text(
                slide,
                x + 0.4,
                y + 0.3,
                qw - 0.8,
                0.5,
                [q.heading],
                21,
                c["white"] if stressed else c["ink"],
                bold=True,
                heading=True,
                name=f"heading {k + 1}",
            )
            if q.text:
                self.text(
                    slide,
                    x + 0.4,
                    y + 0.85,
                    qw - 0.8,
                    qh - 1.05,
                    [q.text],
                    16,
                    c["pale"] if stressed else c["muted"],
                    name=f"text {k + 1}",
                )
        axis = c["muted"]
        if s.y_axis:  # up the start edge, the label at its top
            self.rect(slide, SIDE + 0.12, y0, 0.03, bottom - y0, axis, name="y axis line")
            self.arrow_head(slide, SIDE + 0.135, y0 - 0.05, 0.2, 0, axis, "y arrow")
            self.text(
                slide,
                SIDE + 0.45,
                BODY_TOP - 0.05,
                span(6),
                0.35,
                [s.y_axis],
                14,
                axis,
                bold=True,
                anchor="middle",
                name="y axis",
            )
        if s.x_axis:  # along the bottom towards the end, the label under its start
            self.rect(slide, x0, bottom + 0.15, W - SIDE - x0 - 0.1, 0.03, axis, name="x axis line")
            self.arrow_head(slide, W - SIDE - 0.05, bottom + 0.165, 0.2, 90, axis, "x arrow")
            self.text(
                slide,
                x0,
                bottom + 0.25,
                span(6),
                0.32,
                [s.x_axis],
                14,
                axis,
                bold=True,
                name="x axis",
            )

    def pictogram(self, slide: Slide, s: PictogramSlide) -> None:
        c = self.c
        self.chrome(slide, s)
        per_row = s.total if s.total <= 6 else -(-s.total // 2)
        rows = -(-s.total // per_row)
        pitch = span(7) / per_row
        size = min(1.05, pitch * 0.8)
        gap = size * 0.35
        top = BODY_TOP + (BODY_BOTTOM - BODY_TOP - rows * size - (rows - 1) * gap) / 2
        boxed = self.look.icon_box != "none"
        for k in range(s.total):
            row, col = divmod(k, per_row)
            x, y = SIDE + col * pitch, top + row * (size + gap)
            filled = k < s.filled
            if boxed:
                kind = CONTAINERS[self.look.icon_box]
                fill = c["primary"] if filled else c["surface"]
                self.rect(slide, x, y, size, size, fill, kind, f"cell {k + 1}", radius=size / 5)
                colour = c["white"] if filled else c["axis"]
                inner = size * 0.58
                self.icon(
                    slide,
                    s.icon,
                    x + (size - inner) / 2,
                    y + (size - inner) / 2,
                    inner,
                    colour,
                    f"icon {k + 1}",
                )
            else:
                colour = c["primary_ink"] if filled else c["axis"]
                self.icon(slide, s.icon, x, y, size, colour, f"icon {k + 1}")
        x = column(8) + 0.1
        w = W - SIDE - x
        value = s.value or f"{s.filled}/{s.total}"
        self.text(
            slide,
            x,
            BODY_TOP + 0.2,
            w,
            1.35,
            [value],
            self.one_line(value, 72, w),
            c["primary_dark"],
            bold=True,
            heading=True,
            anchor="bottom",
            name="value",
        )
        self.bar(slide, x, BODY_TOP + 1.75, name="value bar")
        self.text(
            slide,
            x,
            BODY_TOP + 2.0,
            w,
            1.2,
            [s.label],
            20,
            c["ink"],
            bold=True,
            heading=True,
            name="label",
        )
        if s.text:
            self.text(slide, x, BODY_TOP + 3.3, w, 1.1, [s.text], 15, c["muted"], name="text")

    def roadmap(self, slide: Slide, s: RoadmapSlide) -> None:
        c = self.c
        self.chrome(slide, s)
        label_w = 2.0
        x0 = SIDE + label_w + 0.15
        n = len(s.periods)
        pw = (W - SIDE - x0) / n
        for j, period in enumerate(s.periods):
            self.text(
                slide,
                x0 + j * pw + 0.12,
                BODY_TOP,
                pw - 0.2,
                0.42,
                [period],
                15,
                c["primary_ink"],
                bold=True,
                anchor="bottom",
                name=f"period {j + 1}",
            )
            if j:
                self.rect(
                    slide,
                    x0 + j * pw,
                    BODY_TOP,
                    0.015,
                    BODY_BOTTOM - BODY_TOP,
                    c["hairline"],
                    name=f"divider {j}",
                )
        self.rect(slide, SIDE, BODY_TOP + 0.5, CONTENT, 0.02, c["axis"], name="header rule")
        colours = [c["primary_ink"], readable(c["accent"], c["page"]), c["muted"]]
        colours.append(readable(c["deep"], c["page"]))  # a dark primary, lightened on a dark page
        top = BODY_TOP + 0.6
        lane_h = (BODY_BOTTOM - top) / len(s.lanes)
        kind, outline = SHAPES[self.look.card], self.look.outline == "all"
        for i, lane in enumerate(s.lanes, 1):
            y, colour = top + (i - 1) * lane_h, colours[i - 1]
            self.rect(slide, SIDE, y + 0.15, 0.08, lane_h - 0.3, colour, name=f"lane mark {i}")
            self.text(
                slide,
                SIDE + 0.25,
                y,
                label_w - 0.25,
                lane_h,
                [lane.label],
                17,
                c["ink"],
                bold=True,
                heading=True,
                anchor="middle",
                name=f"lane {i}",
            )
            h = min(lane_h - 0.14, 0.95)
            for k, item in enumerate(lane.items, 1):
                end = item.start if item.end is None else item.end
                x = x0 + item.start * pw + 0.07
                w = (end - item.start + 1) * pw - 0.14
                fill = c["page"] if outline else mix(c["page"], colour, 0.16)
                self.rect(
                    slide,
                    x,
                    y + (lane_h - h) / 2,
                    w,
                    h,
                    fill,
                    kind,
                    f"item {i}-{k}",
                    (colour, 1.25) if outline else None,
                    radius=min(RADIUS[self.look.card], h / 2),
                )
                pad = 0.12 + (0.1 if self.look.card == "pill" else 0)
                self.text(
                    slide,
                    x + pad,
                    y + (lane_h - h) / 2 + 0.05,
                    w - 2 * pad,
                    h - 0.1,
                    [item.text],
                    13,
                    c["ink"],
                    anchor="middle",
                    name=f"item text {i}-{k}",
                )
            if i < len(s.lanes):
                self.rect(
                    slide,
                    SIDE,
                    y + lane_h - 0.01,
                    CONTENT,
                    0.015,
                    c["hairline"],
                    name=f"lane rule {i}",
                )

    def icon_grid(self, slide: Slide, s: IconGridSlide) -> None:
        c = self.c
        self.chrome(slide, s)
        n = len(s.items)
        per_row = n if n <= 4 else -(-n // 2)
        rows = -(-n // per_row)
        width = (CONTENT - (per_row - 1) * GUTTER) / per_row
        height = 2.3 if rows == 1 else 2.05
        top = BODY_TOP + (BODY_BOTTOM - BODY_TOP - rows * height - (rows - 1) * GUTTER) / 2
        for i, item in enumerate(s.items, 1):
            row, col = divmod(i - 1, per_row)
            x, y = SIDE + col * (width + GUTTER), top + row * (height + GUTTER)
            self.panel(slide, x, y, width, height, f"cell {i}")
            self.icon_box(slide, item.icon, x + 0.35, y + 0.35, 0.75, i)
            self.text(
                slide,
                x + 0.35,
                y + 1.3,
                width - 0.7,
                height - 1.5,
                [item.label],
                18,
                c["ink"],
                bold=True,
                heading=True,
                name=f"label {i}",
            )

    # --- the looks' compositions: title, section and closing slides, content slide accents ------

    def accent_geometric(self, slide: Slide) -> None:
        """No accents on content slides."""

    def title_bubbles(self, slide: Slide, s: TitleSlide) -> None:
        c, white = self.c, self.c["white"]
        self.rect(slide, 0, 0, W, H, c["primary"], name="background")
        self.bubbles(
            slide,
            [
                (7.2, -1.2, 5.6, white, 0.1),
                (9.6, 2.6, 4.6, c["accent"], 0.85),
                (6.6, 4.3, 2.9, white, 0.16),
                (11.0, 0.5, 2.0, c["accent"], 0.45),
                (8.7, 2.3, 1.3, white, 0.32),
                (12.0, 6.1, 1.1, white, 0.22),
                (8.0, 0.9, 0.55, c["accent"], 1),
                (10.3, 6.6, 0.4, white, 0.5),
            ],
        )
        self.title_text(slide, s, 0.9, 5.6)

    def section_bubbles(self, slide: Slide, s: SectionSlide) -> None:
        c = self.c
        self.bubbles(
            slide,
            [
                (8.2, 1.0, 5.8, c["primary"], 0.12),
                (10.7, 0.5, 1.9, c["accent"], 0.7),
                (9.2, 4.5, 2.5, c["primary"], 0.3),
                (12.0, 3.7, 0.7, c["primary"], 1),
                (7.5, 5.5, 1.1, c["accent"], 0.35),
            ],
        )
        self.circle(slide, 0.95, 0.6, 2.3, c["primary"], "number bubble")
        self.circle(slide, 2.75, 0.45, 0.6, c["accent"], "number bubble 2", alpha=0.8)
        self.number(slide, 0.95, 0.6, 2.3, 2.3, 60, c["white"], "center", "middle")
        self.section_text(slide, s, 1.25, number=False)

    def closing_bubbles(self, slide: Slide, s: ClosingSlide) -> None:
        c, white = self.c, self.c["white"]
        self.rect(slide, 0, 0, W, H, c["primary"], name="background")
        self.bubbles(
            slide,
            [
                (8.4, 2.8, 5.8, white, 0.1),
                (10.9, 0.7, 2.6, c["accent"], 0.8),
                (7.6, 0.4, 1.4, white, 0.18),
                (11.6, 5.6, 1.5, white, 0.25),
                (9.7, 1.7, 0.6, c["accent"], 1),
            ],
        )
        self.closing_text(slide, s, 0.9, span(6) + 0.2)

    def accent_bubbles(self, slide: Slide) -> None:
        c = self.c
        self.bubbles(
            slide,
            [
                (W - 1.45, -0.75, 1.7, c["primary"], 0.16),
                (W - 0.95, 0.25, 0.75, c["accent"], 0.55),
                (W - 2.3, -0.35, 0.75, c["primary"], 0.3),
            ],
        )

    def title_waves(self, slide: Slide, s: TitleSlide) -> None:
        c = self.c
        self.wave(slide, 5.3, 0.4, 0.9, 0.0, H, c["primary_soft"], "wave 1")
        self.wave(slide, 5.75, 0.38, 0.7, 2.2, H, c["accent"], "wave 2", 0.85)
        self.wave(slide, 6.25, 0.2, 1.1, 4.0, H, c["primary"], "wave 3")
        self.title_text(slide, s, 0.9, W - 1.8, True, 1.15, c["pale"])

    def section_waves(self, slide: Slide, s: SectionSlide) -> None:
        c, white = self.c, self.c["white"]
        self.rect(slide, 0, 0, W, H, c["primary"], name="background")
        self.wave(slide, 5.95, 0.25, 1.0, 1.0, H, white, "wave 1", 0.1)
        self.wave(slide, 6.35, 0.22, 1.3, 3.0, H, white, "wave 2", 0.16)
        self.wave(slide, 6.8, 0.16, 0.9, 5.0, H, c["page"], "wave 3")
        self.section_text(slide, s, 1.25, False, mix(c["primary"], white, 0.35), 0.55)

    def closing_waves(self, slide: Slide, s: ClosingSlide) -> None:
        c = self.c
        self.rect(slide, 0, 0, W, H, c["primary"], name="background")
        self.wave(slide, 1.0, 0.25, 0.9, 0.5, 0, c["white"], "wave 1", 0.12)
        self.wave(slide, 0.65, 0.2, 1.2, 2.5, 0, c["accent"], "wave 2", 0.9)
        self.wave(slide, 0.3, 0.15, 1.0, 4.0, 0, c["page"], "wave 3")
        self.closing_text(slide, s, 0.9, span(8), top=1.35)

    def accent_waves(self, slide: Slide) -> None:
        self.wave(slide, 0.28, 0.12, 0.9, 0.0, 0, self.c["primary_soft"], "wave 1")
        self.wave(slide, 0.13, 0.07, 1.3, 2.0, 0, self.c["primary"], "wave 2")

    def title_diagonal(self, slide: Slide, s: TitleSlide) -> None:
        c, white = self.c, self.c["white"]
        self.polygon(slide, [(8.1, 0), (W, 0), (W, H), (6.5, H)], c["primary"], "slant block")
        self.polygon(slide, [(7.55, 0), (7.85, 0), (6.25, H), (5.95, H)], c["accent"], "stripe")
        self.polygon(slide, [(9.9, 0), (10.9, 0), (9.3, H), (8.3, H)], white, "stripe 2", 0.12)
        self.polygon(slide, [(11.9, 0), (12.3, 0), (10.7, H), (10.3, H)], white, "stripe 3", 0.2)
        self.title_text(slide, s, 0.9, 5.0, True, size=38)

    def section_diagonal(self, slide: Slide, s: SectionSlide) -> None:
        c = self.c
        self.polygon(slide, [(0, 0), (1.5, 0), (0.5, H), (0, H)], c["primary"], "band")
        self.polygon(slide, [(1.75, 0), (1.95, 0), (0.95, H), (0.75, H)], c["accent"], "stripe")
        self.polygon(slide, [(10.4, 0), (12.6, 0), (10.0, H), (7.8, H)], c["primary"], "stripe 2", 0.08)
        self.polygon(slide, [(12.9, 0), (13.15, 0), (10.55, H), (10.3, H)], c["accent"], "stripe 3")
        self.section_text(slide, s, 2.2)

    def closing_diagonal(self, slide: Slide, s: ClosingSlide) -> None:
        c = self.c
        self.rect(slide, 0, 0, W, H, c["primary"], name="background")
        self.polygon(slide, [(9.2, 0), (11.6, 0), (9.4, H), (7.0, H)], c["white"], "stripe", 0.1)
        self.polygon(slide, [(12.0, 0), (12.5, 0), (10.3, H), (9.8, H)], c["accent"], "stripe 2")
        self.polygon(slide, [(12.9, 0), (W, 0), (W, H), (11.2, H)], c["deep"], "stripe 3")
        self.closing_text(slide, s, 0.9, span(7))

    def accent_diagonal(self, slide: Slide) -> None:
        c = self.c
        self.polygon(
            slide,
            [(W - 1.55, 0), (W - 1.05, 0), (W - 1.4, 0.42), (W - 1.9, 0.42)],
            c["primary"],
            "stripe",
        )
        self.polygon(
            slide,
            [(W - 0.85, 0), (W - 0.35, 0), (W - 0.7, 0.42), (W - 1.2, 0.42)],
            c["accent"],
            "stripe 2",
        )

    def title_dots(self, slide: Slide, s: TitleSlide) -> None:
        c = self.c
        self.dot_grid(slide, 7.9, 0.7, 9, 11, 0.55, 0.04, c["primary"], grow=0.12)
        self.circle(slide, 8.6, 1.5, 3.4, None, "ring", line=(c["accent"], 6))
        self.circle(slide, 11.0, 4.4, 1.5, c["primary"], "disc", alpha=0.9)
        self.title_text(slide, s, 0.9, 6.2, True)

    def section_dots(self, slide: Slide, s: SectionSlide) -> None:
        c = self.c
        self.dot_grid(slide, 9.1, 3.7, 7, 6, 0.55, 0.05, c["primary"], grow=0.1)
        self.rect(slide, 0.6, 0.6, 0.18, 0.18, c["primary"], name="mark")
        self.circle(slide, 10.0, 2.5, 2.6, None, "ring", line=(c["accent"], 5))
        self.section_text(slide, s, 1.25)

    def closing_dots(self, slide: Slide, s: ClosingSlide) -> None:
        c = self.c
        self.rect(slide, 0, 0, W, H, c["primary"], name="background")
        self.dot_grid(slide, 9.0, 0.9, 8, 11, 0.55, 0.05, mix(c["primary"], c["white"], 0.35), grow=0.1)
        self.circle(slide, 9.8, 2.3, 2.4, None, "ring", line=(c["accent"], 5))
        self.closing_text(slide, s, 0.9, span(7))

    def accent_dots(self, slide: Slide) -> None:
        colour = mix(self.c["page"], self.c["primary"], 0.55)
        self.dot_grid(slide, W - 1.75, 0.2, 8, 2, 0.18, 0.06, colour)

    def title_blocks(self, slide: Slide, s: TitleSlide) -> None:
        c = self.c
        self.rect(slide, 0, 0, 7.75, H, c["primary"], name="title block")
        self.rect(slide, 7.75, 0, W - 7.75, 4.2, c["accent"], name="block 1")
        self.rect(slide, 7.75, 4.2, W - 7.75, H - 4.2, c["deep"], name="block 2")
        self.rect(slide, W - 1.3, H - 1.3, 1.3, 1.3, c["accent"], name="block 3")
        self.title_text(slide, s, 0.9, 7.75 - 1.6)

    def section_blocks(self, slide: Slide, s: SectionSlide) -> None:
        c = self.c
        self.rect(slide, 0, 0, 4.4, H, c["deep"], name="block")
        self.rect(slide, 3.9, H - 1.5, 1.0, 1.0, c["accent"], name="block 2")
        self.number(slide, 0.7, 0.75, 3.3, 2.2, 120, c["white"])
        self.section_text(slide, s, 5.0, number=False, size=34)

    def closing_blocks(self, slide: Slide, s: ClosingSlide) -> None:
        c = self.c
        self.rect(slide, 0, 0, W, H, c["primary"], name="background")
        self.rect(slide, W - 3.4, H - 2.6, 3.4, 2.6, c["accent"], name="block 1")
        self.rect(slide, W - 5.2, H - 1.3, 1.8, 1.3, c["deep"], name="block 2")
        self.closing_text(slide, s, 0.9, span(7))

    def accent_blocks(self, slide: Slide) -> None:
        """The title band is the accent (chrome)."""

    def title_minimal(self, slide: Slide, s: TitleSlide) -> None:
        c = self.c
        self.rect(slide, 0.9, 0.6, 0.16, 0.16, c["primary"], name="mark")
        self.rect(slide, 0.9, 6.2, W - 1.8, 0.015, c["hairline"], name="rule")
        self.title_text(slide, s, 0.9, span(9), True, 1.55)

    def section_minimal(self, slide: Slide, s: SectionSlide) -> None:
        c = self.c
        self.rect(slide, 0.9, 6.6, W - 1.8, 0.015, c["hairline"], name="rule")
        self.section_text(slide, s, 0.9, number=mix(c["page"], c["primary"], 0.3))

    def closing_minimal(self, slide: Slide, s: ClosingSlide) -> None:
        c = self.c
        self.rect(slide, 0.9, 0.9, 0.16, 0.16, c["primary"], name="mark")
        self.closing_text(slide, s, 0.9, span(8), True)

    def accent_minimal(self, slide: Slide) -> None:
        """Whitespace only."""

    # --- the Clinicle brand's title, section and closing slides (brand.py), in every look -------

    def headline_heights(self, w: float, lines: Sequence[tuple[str, float, float, str]]) -> list[float]:
        """The inches each line of a headline takes (at most its own most)."""
        return [min(self.height([text], size, w, bold=True, heading=True), most) for text, size, most, _ in lines]

    def headline(
        self, slide: Slide, x: float, y: float, w: float, lines: Sequence[tuple[str, float, float, str]]
    ) -> float:
        """Text boxes stacked from `y`: (text, design size, most inches it may take, colour) each, bold in
        the heading font; the next starts under the lines the one before takes. Returns where they end."""
        for i, ((text, size, _, colour), h) in enumerate(zip(lines, self.headline_heights(w, lines), strict=True)):
            name = ("title", "subtitle")[i] if i < 2 else f"line {i}"
            self.text(slide, x, y, w, h + 0.05, [text], size, colour, bold=True, heading=True, name=name,
                      line_spacing=0.95)  # fmt: skip
            y += h + 0.17
        return y

    def mist(self, slide: Slide) -> str:
        """The brand's Sky Mist background with the stacked logo centred at the top; returns the
        colour of a second, mint line that reads on it (3:1, large text)."""
        self.rect(slide, 0, 0, W, H, brand.SKY_MIST, name="background")
        self.picture_of(slide, "stacked", (W - 2.2) / 2, 0.5, 2.2)
        return readable(self.theme.accent, brand.SKY_MIST, 3)

    def title_brand(self, slide: Slide, s: TitleSlide) -> None:
        """Sky Mist, the stacked logo, and a two-tone headline: the title in primary, the subtitle in mint."""
        c, x, w = self.c, 1.65, W - 3.3
        mint = self.mist(slide)
        lines = [(s.title, 44, 2.2, c["primary"])] + ([(s.subtitle, 26, 1.3, mint)] if s.subtitle else [])
        kicker = 0.45 if s.kicker else 0
        block = kicker + sum(h + 0.17 for h in self.headline_heights(w, lines))
        y = max(2.05, 4.3 - block / 2)  # centred between the logo and the byline
        if s.kicker:
            self.kicker(slide, s.kicker, x, y, w, readable(self.theme.accent, brand.SKY_MIST), 14)
        self.headline(slide, x, y + kicker, w, lines)
        byline = "  ·  ".join(filter(None, [s.date, s.author]))
        if byline:
            muted = readable(c["muted"], brand.SKY_MIST)
            self.text(slide, x, 6.55, w, 0.4, [byline], 13, muted, name="byline")

    def section_brand(self, slide: Slide, s: SectionSlide) -> None:
        """The small logo, the section's number in mint, the title in primary, the subtitle, and the
        logo's three dots."""
        c, x, w = self.c, SIDE, CONTENT
        self.picture_of(slide, "horizontal", W - SIDE - LOGO_W, LOGO_TOP, LOGO_W)
        kicker = f"{self.sections:02d}" + (f"  ·  {s.kicker}" if s.kicker else "")
        self.kicker(slide, kicker, x, 2.2, w, size=14)
        y = self.headline(slide, x, 2.65, w, [(s.title, 44, 2.2, c["primary"])])
        if s.subtitle:
            self.text(slide, x, y, span(9), 1.1, [s.subtitle], 20, c["muted"], name="subtitle")
        for i, (dx, dy, d, colour) in enumerate(
            [(0, 0.06, 0.24, brand.SKY_BLUE), (0.32, 0, 0.35, brand.DEEP_SKY), (0.76, 0.07, 0.22, brand.MINT)], 1
        ):
            self.circle(slide, x + dx, 6.5 + dy, d, colour, f"dot {i}")

    def closing_brand(self, slide: Slide, s: ClosingSlide) -> None:
        """Sky Mist, the stacked logo, the message in primary over the subtitle in mint, then the contact lines."""
        c, x, w = self.c, 1.65, W - 3.3
        mint = self.mist(slide)
        lines = [(s.title, 48, 2.0, c["primary"])] + ([(s.subtitle, 24, 1.0, mint)] if s.subtitle else [])
        contact = min(self.height(s.lines, 16, w, spacing=4 / 72), 1.3) + 0.1 if s.lines else 0
        block = sum(h + 0.17 for h in self.headline_heights(w, lines)) + contact
        y = self.headline(slide, x, max(2.05, 4.4 - block / 2), w, lines)  # centred under the logo
        if s.lines:
            muted = readable(c["muted"], brand.SKY_MIST)
            self.text(slide, x, y + 0.1, w, 1.3, s.lines, 16, muted, spacing=4, name="lines")


# --- text fitting --------------------------------------------------------------------------------


@cache
def font_file(family: str, bold: bool) -> str | None:
    """The font file fontconfig uses for `family` (None when fontconfig is missing)."""
    try:
        result = subprocess.run(
            ["/usr/bin/fc-match", "-f", "%{file}", f"{family}:{'bold' if bold else 'regular'}"],
            capture_output=True,
            text=True,
            timeout=10,
            check=True,
        )
    except (OSError, subprocess.SubprocessError):
        return None
    return result.stdout or None


@cache
def measure(family: str, bold: bool):
    """A 100 pt font for measuring text, or None to estimate from character counts."""
    file = font_file(family, bold)
    return ImageFont.truetype(file, 100) if file else None


def text_width(text: str, family: str, bold: bool, size: float) -> float:
    """Width in pt, with a small margin for the renderer's own spacing."""
    font = measure(family, bold)
    if font is None:
        return len(text) * size * 0.58
    return font.getlength(text) * size / 100 * 1.01


def line_height(size: float) -> float:
    """LibreOffice and PowerPoint set single-spaced lines 1.2 em apart, in every theme font
    (measured in the previews), whatever the font's own ascent and descent."""
    return size * 1.2


def count_lines(text: str, family: str, bold: bool, size: float, width: float) -> int:
    """How many lines `text` wraps to at `size` pt in a box `width` pt wide (greedy, by words)."""
    space = text_width(" ", family, bold, size)
    lines = 0
    for paragraph in text.split("\n"):
        lines, used = lines + 1, 0.0
        for word in paragraph.split():
            w = text_width(word, family, bold, size)
            if used and used + space + w <= width:
                used += space + w
                continue
            if used:
                lines += 1
            lines += int(w // width) if w > width else 0  # a word longer than a line breaks
            used = w % width if w > width else w
    return lines


def fits(shape: Any) -> bool:
    """Whether the text of `shape` (sizes, fonts, spacing as written) fits inside it."""
    frame = shape.text_frame
    width = Emu(shape.width - frame.margin_left - frame.margin_right).pt
    height = Emu(shape.height - frame.margin_top - frame.margin_bottom).pt
    used = 0.0
    for p in frame.paragraphs:
        if not p.runs:
            continue
        rpr = p.runs[0]._r.rPr
        size, bold = p.runs[0].font.size.pt, bool(p.runs[0].font.bold)
        tag = "a:cs" if rtl.has_arabic(p.text) else "a:latin"
        family = rpr.find(qn(tag)).get("typeface")
        indent = Emu(int(p._p.pPr.get("marL", 0))).pt
        tracking = int(rpr.get("spc", 0)) / 100 * len(p.text)
        lines = count_lines(p.text, family, bold, size, width - indent - tracking)
        spacing = p.line_spacing if isinstance(p.line_spacing, float) else 1.0
        before = p.space_before.pt if p.space_before is not None else 0
        used += before + lines * line_height(size) * max(spacing, 1.0)
    return used <= height + 1


# --- helpers -------------------------------------------------------------------------------------

SHAPES = {  # a look's corners
    "rect": MSO_SHAPE.RECTANGLE,
    "rounded": MSO_SHAPE.ROUNDED_RECTANGLE,
    "pill": MSO_SHAPE.ROUNDED_RECTANGLE,
    "snip": MSO_SHAPE.SNIP_1_RECTANGLE,
}
RADIUS = {"rect": 0, "rounded": 0.12, "pill": 0.32, "snip": 0.16}  # in
CONTAINERS = {"circle": MSO_SHAPE.OVAL, "square": MSO_SHAPE.ROUNDED_RECTANGLE}  # icon_box
BADGES = {
    "circle": MSO_SHAPE.OVAL,
    "square": MSO_SHAPE.ROUNDED_RECTANGLE,
    "diamond": MSO_SHAPE.DIAMOND,
}


def translucent(shape: Any, alpha: float) -> None:
    """Make the solid fill of `shape` `alpha` opaque (0-1)."""
    colour = shape._element.spPr.find(qn("a:solidFill"))[0]
    element = OxmlElement("a:alpha")
    element.set("val", str(round(alpha * 100000)))
    colour.append(element)


def no_fill():
    """A chart part's `c:spPr` without a fill."""
    sp_pr = OxmlElement("c:spPr")
    sp_pr.append(OxmlElement("a:noFill"))
    return sp_pr


def flip(shape: Any) -> None:
    """Mirror the shape's geometry left to right (an arrow then points left)."""
    shape._element.spPr.find(qn("a:xfrm")).set("flipH", "1")


def reset(frame: Any) -> None:
    """Remove every paragraph, with its properties, leaving one empty paragraph."""
    body = frame._txBody
    for p in body.p_lst:
        body.remove(p)
    body.add_p()


def add_bullet(paragraph: Any, colour: str, size: float) -> None:
    """A round bullet in `colour`, hanging at the paragraph's start."""
    ppr = paragraph._p.get_or_add_pPr()
    indent = round(Pt(size * 1.1))
    ppr.set("marL", str(indent))
    ppr.set("indent", str(-indent))
    clr = OxmlElement("a:buClr")
    clr.append(srgb(colour))
    size_pct = OxmlElement("a:buSzPct")
    size_pct.set("val", "110000")
    char = OxmlElement("a:buChar")
    char.set("char", "•")
    for element in (clr, size_pct, char):
        ppr.append(element)


def plain_table(table: Any) -> None:
    """No built-in table style: every fill and rule is set per cell."""
    tbl_pr = table._tbl.tblPr
    for flag in ("firstRow", "bandRow"):
        tbl_pr.attrib.pop(flag, None)
    style = tbl_pr.find(qn("a:tableStyleId"))
    if style is not None:
        style.text = "{2D5ABB26-0587-4C30-8999-92F81FD0307C}"  # "No Style, No Grid"


def cell_rules(cell: Any, colour: str) -> None:
    """Only a thin rule under the cell."""
    tc_pr = cell._tc.get_or_add_tcPr()
    for i, tag in enumerate(("a:lnL", "a:lnR", "a:lnT", "a:lnB")):
        line = OxmlElement(tag)
        line.set("w", str(Pt(0.75)) if tag == "a:lnB" else "0")
        if tag == "a:lnB":
            fill = OxmlElement("a:solidFill")
            fill.append(srgb(colour))
            line.append(fill)
        else:
            line.append(OxmlElement("a:noFill"))
        tc_pr.insert(i, line)


def srgb(colour: str):
    element = OxmlElement("a:srgbClr")
    element.set("val", colour[1:].upper())
    return element


def on(fill: str, ink: str) -> str:
    """White or `ink` text, whichever reads better on `fill`."""
    return "#FFFFFF" if contrast("#FFFFFF", fill) >= 3 else ink


def figure(value: float) -> str:
    """A number as people write it: 1,250 or 3.5."""
    return f"{value:,.0f}" if float(value).is_integer() else f"{value:,.2f}".rstrip("0").rstrip(".")


def rgb(hex_colour: str) -> RGBColor:
    return RGBColor.from_string(hex_colour[1:])
