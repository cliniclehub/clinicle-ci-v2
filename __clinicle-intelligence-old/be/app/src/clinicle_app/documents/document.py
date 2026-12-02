# pyright: reportUnknownMemberType=false, reportUnknownVariableType=false, reportUnknownArgumentType=false
"""Word (.docx) renderer for a DocumentSpec.

Boxes (cover, stats, callouts, quotes, summaries) are fixed-width tables: a table's column order
is mirrored by `w:bidiVisual` the same way in Word and LibreOffice, so a start-side bar is a narrow
filled first column. With a user template the new blocks fall back to plain paragraphs in its
styles, as its own look replaces the theme.
"""

from io import BytesIO
from pathlib import Path
from typing import Any

import docx
from docx.enum.section import WD_SECTION
from docx.enum.table import WD_CELL_VERTICAL_ALIGNMENT, WD_ROW_HEIGHT_RULE
from docx.enum.text import WD_BREAK, WD_LINE_SPACING
from docx.image.exceptions import UnrecognizedImageError
from docx.oxml import OxmlElement
from docx.oxml.ns import qn
from docx.shared import Cm, Pt, RGBColor
from PIL import Image

from . import brand, charts, design, rtl
from .design import BAR_CM, MARGIN_CM, STAT_GAP_CM, STAT_PAD_CM, TEXT_WIDTH_CM
from .messages import Problem
from .rtl import PPR, TBLPR, TCPR, child
from .specs import Cover, DocumentSpec, inline, local_file, template_file
from .themes import Theme, readable, tint

STYLES = [
    "Title",
    "Subtitle",
    "Caption",
    "Heading 1",
    "Heading 2",
    "Heading 3",
    "List Bullet",
    "List Number",
]  # used by the blocks; a template must have the ones its spec uses
LOGO_CM, COVER_LOGO_CM, COVER_LOGO_ROW_CM = 1.1, 1.3, 3.4  # the letterhead's logo height; the cover's, and its row
BRAND_TOP_CM = 3.3  # the top margin under the letterhead


def render(spec: DocumentSpec, out: Path, base: Path) -> list[Problem]:
    """Write `out`; return the problems found (missing images and the like)."""
    problems: list[Problem] = []
    template = template_file(spec, base, "docx", problems)
    builder = Builder(spec, spec.resolved(), base, template, problems)
    builder.build()
    builder.doc.save(str(out))
    return problems


class Builder:
    def __init__(self, spec: DocumentSpec, theme: Theme, base: Path, template: Path | None, problems: list[Problem]):
        self.spec, self.theme, self.base, self.problems = spec, theme, base, problems
        self.c = design.roles(theme)
        self.rtl = spec.is_rtl()
        self.doc = docx.Document()
        self.themed = True  # a template's own look replaces the theme
        self.table_style: str | None = None
        if template:
            self.use(template)

    def use(self, template: Path) -> None:
        """Keep the template's styles and page; tables take its first table's style; its body
        is cleared."""
        doc = docx.Document(str(template))
        names, used = {s.name for s in doc.styles}, styles_used(self.spec)
        missing = [name for name in STYLES if name in used and name not in names]
        if missing:
            self.problems.append(Problem("template.styles", {"styles": ", ".join(missing)}))
            return
        self.doc, self.themed = doc, False
        style = doc.tables[0].style if doc.tables else None
        self.table_style = style.name if style else None
        body = doc.element.body  # pyright: ignore[reportAttributeAccessIssue]
        for el in list(body):
            if el.tag != qn("w:sectPr"):
                body.remove(el)

    @property
    def brand(self) -> bool:
        """The Clinicle letterhead: the brand theme, not a template's own look."""
        return self.themed and self.theme.brand

    def word(self, key: str) -> str:
        return self.spec.words()[key][self.rtl]

    def build(self) -> None:
        spec, doc = self.spec, self.doc
        doc.core_properties.title = spec.title
        doc.core_properties.author = spec.cover.author if spec.cover and spec.cover.author else ""
        doc.core_properties.last_modified_by = ""
        if self.themed:
            self.styles()
        self.page(doc.sections[0])
        if spec.cover and self.themed:
            self.cover(spec.cover)
        elif spec.cover:
            self.plain_cover(spec.cover)
        self.running(doc.sections[-1])
        for block in spec.blocks:
            getattr(self, block.type)(block)

    # --- setup -------------------------------------------------------------------------------

    def styles(self) -> None:
        t, c, styles = self.theme, self.c, self.doc.styles
        size = t.base_size

        def style(name: str, latin: str, arabic: str, pt: float, colour: str, bold: bool = False):
            s = styles[name]
            rtl.docx_fonts(s.element.get_or_add_rPr(), latin, arabic, pt, self.rtl, bold)  # pyright: ignore[reportAttributeAccessIssue]
            s.font.color.rgb = RGBColor.from_string(colour[1:])  # pyright: ignore[reportAttributeAccessIssue]
            return s

        normal = style("Normal", t.font_latin, t.font_arabic, size, t.text)
        normal.paragraph_format.space_after = Pt(7)  # pyright: ignore[reportAttributeAccessIssue]
        normal.paragraph_format.line_spacing = 1.25  # pyright: ignore[reportAttributeAccessIssue]
        colours = (c["primary_dark"], c["primary"], c["ink"])
        for level, (scale, colour) in enumerate(zip(t.heading_scale, colours, strict=False), start=1):
            h = style(
                f"Heading {level}",
                t.heading_font_latin,
                t.heading_font_arabic,
                size * scale,
                colour,
                True,
            )
            h.paragraph_format.space_before = Pt((24, 16, 12)[level - 1])  # pyright: ignore[reportAttributeAccessIssue]
            h.paragraph_format.space_after = Pt((4, 4, 3)[level - 1])  # pyright: ignore[reportAttributeAccessIssue]
            h.paragraph_format.line_spacing = 1.1  # pyright: ignore[reportAttributeAccessIssue]
        style("Title", t.heading_font_latin, t.heading_font_arabic, size * 2.6, t.primary, True)
        style("Subtitle", t.font_latin, t.font_arabic, size * 1.4, t.muted)
        style("Caption", t.font_latin, t.font_arabic, size - 1.5, t.muted)
        for name in (
            "Title",
            "Subtitle",
            "Caption",
        ):  # drop the default template's rule, italics and letter-spacing
            for el in styles[name].element.xpath("./w:pPr/w:pBdr | ./w:rPr/w:i | ./w:rPr/w:iCs | ./w:rPr/w:spacing"):
                el.getparent().remove(el)
        for name in ("Header", "Footer"):
            style(name, t.font_latin, t.font_arabic, size - 2.5, t.muted)

    def page(self, section: Any) -> None:
        if self.themed:
            section.page_width, section.page_height = Cm(design.PAGE_W_CM), Cm(design.PAGE_H_CM)
            for side in ("left_margin", "right_margin", "bottom_margin"):
                setattr(section, side, Cm(MARGIN_CM))
            section.top_margin = Cm(BRAND_TOP_CM if self.brand else 2.6)  # room under the letterhead's logo
            section.header_distance = section.footer_distance = Cm(1.2)
        rtl.docx_section(section, self.rtl)

    def running(self, section: Any) -> None:
        """Header: the title at the start over a thin rule (the brand's letterhead instead). Footer: a thin
        rule, the footer text at the start and "page X of Y" at the end; the brand's tagline under them."""
        section.header.is_linked_to_previous = section.footer.is_linked_to_previous = False
        text = self.spec.header or (self.spec.title if self.themed else None)  # keep a letterhead
        if self.brand:
            self.letterhead(section.header)
        elif text:
            header = free(section.header)
            self.fill(header, text, markup=False)
            rule(header, "bottom", self.c["rule"])
        if not (self.spec.footer or self.spec.page_numbers):
            if self.brand:
                self.tagline(free(section.footer))
            return
        footer = section.footer
        table = self.grid(footer.add_table(1, 2, Cm(TEXT_WIDTH_CM)), [TEXT_WIDTH_CM / 2] * 2)
        last = free(footer)  # after a template's own footer text
        last._p.addprevious(table._tbl)
        if self.brand:
            self.tagline(last)
        else:
            tiny(last)
        borders = child(table._tbl.tblPr, "w:tblBorders", TBLPR)
        borders.append(border("top", self.c["rule"][1:], size=4, space=0))
        start, end = (cell.paragraphs[0] for cell in table.rows[0].cells)
        for p in (start, end):
            p.style = self.doc.styles["Footer"]
            space(p, before=5)
        self.fill(start, self.spec.footer or "", markup=False)
        if self.spec.page_numbers:
            rtl.docx_paragraph(end, self.rtl, "end")
            before, middle, after = self.word("page").split("{}")
            for part in (before, "PAGE", middle, "NUMPAGES", after):
                if part in ("PAGE", "NUMPAGES"):
                    end._p.append(field(f"{part} \\* Arabic"))
                elif part:
                    for chunk, chunk_rtl in rtl.script_runs(part, self.rtl):
                        rtl.docx_run(end.add_run(chunk), chunk_rtl)

    def letterhead(self, header: Any) -> None:
        """The brand's header on every page: the logo at the start, the `header` text (if any) at the end."""
        table = self.grid(header.add_table(1, 2, Cm(TEXT_WIDTH_CM)), [TEXT_WIDTH_CM / 2] * 2)
        last = free(header)
        last._p.addprevious(table._tbl)
        tiny(last)
        logo, end = (cell.paragraphs[0] for cell in table.rows[0].cells)
        rtl.docx_paragraph(logo, self.rtl)
        picture(logo, BytesIO(brand.logo("horizontal")), Cm(LOGO_CM * brand.ratio("horizontal")), Cm(LOGO_CM))
        if self.spec.header:
            table.rows[0].cells[1].vertical_alignment = WD_CELL_VERTICAL_ALIGNMENT.CENTER
            end.style = self.doc.styles["Header"]
            self.fill(end, self.spec.header, "end", markup=False)

    def tagline(self, paragraph: Any) -> None:
        """The brand's tagline under the footer: small spaced capitals in mint, at the start."""
        paragraph.style = self.doc.styles["Footer"]
        rtl.docx_paragraph(paragraph, self.rtl)
        space(paragraph, before=4)
        run = paragraph.add_run(brand.TAGLINE.upper())
        rtl.docx_fonts(run._r.get_or_add_rPr(), self.theme.font_latin, self.theme.font_arabic, 6.5, self.rtl)
        run.font.color.rgb = RGBColor.from_string(readable(self.theme.accent, "#FFFFFF")[1:])
        child(run._r.get_or_add_rPr(), "w:spacing", rtl.RPR).set(qn("w:val"), "28")  # 1.4 pt

    # --- text --------------------------------------------------------------------------------

    def fill(
        self,
        paragraph: Any,
        text: str,
        align: str = "start",
        markup: bool = True,
        bold: bool = False,
        lead: str | None = None,
    ):
        """Add `text` to `paragraph`: direction from its letters, one run per script. `lead`
        comes first, in bold."""
        is_rtl = rtl.is_rtl(f"{lead or ''} {text}", self.rtl)
        rtl.docx_paragraph(paragraph, is_rtl, align)
        spans = inline(text) if markup else [(text, False, False)]
        if lead:
            spans.insert(0, (f"{lead}  ", True, False))
        for span, span_bold, italic in spans:
            for chunk, chunk_rtl in rtl.script_runs(span, is_rtl):
                run = paragraph.add_run(chunk)
                if bold or span_bold:
                    run.bold = True
                if italic:
                    run.italic = True
                rtl.docx_run(run, chunk_rtl)
        return paragraph

    def add(self, text: str, style: str | None = None, align: str = "start", markup: bool = True):
        return self.fill(self.doc.add_paragraph(style=style), text, align, markup)

    def look(self, paragraph: Any, size: float, colour: str, heading: bool = False, bold: bool = False):
        """Size, colour and fonts on every run of `paragraph`."""
        t = self.theme
        fonts = (t.heading_font_latin, t.heading_font_arabic) if heading else (t.font_latin, t.font_arabic)
        for run in paragraph.runs:
            rtl.docx_fonts(run._r.get_or_add_rPr(), *fonts, size, self.rtl, bold)
            run.font.color.rgb = RGBColor.from_string(colour[1:])
        return paragraph

    def styled(
        self, paragraph: Any, text: str, size: float, colour: str, heading: bool = False, bold: bool = False, **kw: Any
    ):
        return self.look(self.fill(paragraph, text, **kw), size, colour, heading, bold)

    def number(self, text: str) -> str:
        """A left-to-right mark before a number in an Arabic document, so "+6%" keeps its order."""
        return "\u200e" + text if self.rtl and not rtl.has_arabic(text) else text

    def bar(self, paragraph: Any, colour: str, width_cm: float = 1.1, height_cm: float = 0.1):
        """A short accent bar: a one-colour picture, so it sits at the paragraph's start."""
        rtl.docx_paragraph(paragraph, self.rtl)
        picture(paragraph, solid(colour), Cm(width_cm), Cm(height_cm))
        return paragraph

    # --- cover -------------------------------------------------------------------------------

    def cover(self, s: Cover) -> None:
        """A page of its own section: the primary block over the top 40 % (label, title,
        subtitle) on an accent strip, then the author and date near the bottom. The brand's
        block is Sky Mist with the logo at its top and the title in primary."""
        c, t = self.c, self.theme
        band = design.COVER_BAND_CM
        logo_row = COVER_LOGO_ROW_CM if self.brand else 0
        table = self.grid(self.doc.add_table(3 if self.brand else 2, 1), [design.PAGE_W_CM])
        *head, top, strip = (row.cells[0] for row in table.rows)
        fill, label, title, subtitle = (
            (brand.SKY_MIST, readable(t.accent, brand.SKY_MIST), c["primary"], c["muted"])
            if self.brand
            else (c["primary"], c["primary_soft"], c["white"], c["primary_soft"])
        )
        heights = [logo_row] * len(head) + [band - 0.3 - logo_row, 0.3]
        for row, height, colour in zip(table.rows, heights, [fill] * (len(heights) - 1) + [c["accent"]], strict=True):
            row.height, row.height_rule = Cm(height), WD_ROW_HEIGHT_RULE.EXACTLY
            shade(child(row.cells[0]._tc.get_or_add_tcPr(), "w:shd", TCPR), colour)
        for cell in head:  # the logo, at the cover text's start
            margins(cell, top=logo_row - COVER_LOGO_CM - 0.6, side=design.COVER_SIDE_CM, bottom=0)
            rtl.docx_paragraph(cell.paragraphs[0], self.rtl)
            width = COVER_LOGO_CM * brand.ratio("horizontal")
            picture(cell.paragraphs[0], BytesIO(brand.logo("horizontal")), Cm(width), Cm(COVER_LOGO_CM))
        margins(top, top=0, side=design.COVER_SIDE_CM, bottom=1.6)
        top.vertical_alignment = WD_CELL_VERTICAL_ALIGNMENT.BOTTOM
        tiny(strip.paragraphs[0])

        p = top.paragraphs[0]
        if s.label:
            self.styled(p, s.label, t.base_size - 1, label, bold=True, markup=False)
            for run in p.runs:
                child(run._r.get_or_add_rPr(), "w:caps", rtl.RPR)
            space(p, after=10)
            p = top.add_paragraph()
        size = design.cover_title_size(s.title)
        self.styled(p, s.title, size, title, heading=True, bold=True, markup=False)
        space(p, line=1.08)
        if s.subtitle:
            p = self.styled(top.add_paragraph(), s.subtitle, t.base_size * 1.3, subtitle, markup=False)
            space(p, before=10, line=1.2)

        meta = [self.bar(self.doc.add_paragraph(), c["accent"], 1.4, 0.12)]
        space(meta[0], before=(design.COVER_META_CM - band) / 2.54 * 72, after=12)
        for text, size, colour, bold in (
            (s.author, t.base_size + 1, c["ink"], True),
            (s.date, t.base_size, c["muted"], False),
        ):
            if text:
                p = self.styled(self.doc.add_paragraph(), text, size, colour, bold=bold, markup=False)
                meta.append(space(p, after=2))
        for p in meta:  # the cover's page has no margins
            p.paragraph_format.left_indent = p.paragraph_format.right_indent = Cm(design.COVER_SIDE_CM)

        new = self.doc.add_section(WD_SECTION.NEW_PAGE)
        cover = self.doc.sections[0]
        for side in ("left_margin", "right_margin", "top_margin", "bottom_margin"):
            setattr(cover, side, Cm(0))
        cover.header_distance = cover.footer_distance = Cm(0)
        tiny(self.doc.paragraphs[-1])  # the paragraph that ends the cover's section
        self.page(new)

    def plain_cover(self, c: Cover) -> None:
        """The cover in a template's own Title and Subtitle styles."""
        if c.label:
            self.add(c.label, "Subtitle", markup=False).paragraph_format.space_before = Cm(6)
        title = self.add(c.title, "Title", markup=False)
        if not c.label:
            title.paragraph_format.space_before = Cm(7)
        if c.subtitle:
            self.add(c.subtitle, "Subtitle", markup=False)
        meta = " · ".join(x for x in (c.author, c.date) if x)
        if meta:
            self.add(meta, "Subtitle", markup=False)
        self.doc.sections[0].different_first_page_header_footer = True  # no header on the cover
        self.page_break(None)

    # --- blocks ------------------------------------------------------------------------------

    def heading(self, block: Any) -> None:
        if block.label:
            self.label(block)
        p = self.add(block.text, f"Heading {block.level}", markup=False)
        if block.label:
            p.paragraph_format.space_before = Pt(2)
        if block.level == 1 and self.themed:
            p.paragraph_format.space_after = Pt(6)
            space(self.bar(self.doc.add_paragraph(), self.c["accent"]), after=10, line=0.6)
            self.doc.paragraphs[-1].paragraph_format.keep_with_next = True

    def label(self, block: Any) -> None:
        """A heading's small line above it: bold spaced capitals in the accent, readable on white."""
        p = self.fill(self.doc.add_paragraph(), block.label, markup=False, bold=True)
        p.paragraph_format.keep_with_next = True
        if not self.themed:
            return
        space(p, before=(24, 16, 12)[block.level - 1], after=0)
        self.look(p, self.theme.base_size - 1.5, readable(self.theme.accent, "#FFFFFF"), bold=True)
        for run in p.runs:
            child(run._r.get_or_add_rPr(), "w:caps", rtl.RPR)
            if not rtl.has_arabic(run.text):  # spacing would pull Arabic letters apart
                child(run._r.get_or_add_rPr(), "w:spacing", rtl.RPR).set(qn("w:val"), "20")

    def paragraph(self, block: Any) -> None:
        self.add(block.text)

    def bullets(self, block: Any) -> None:
        for item in block.items:
            self.add(item, "List Bullet")

    def numbered(self, block: Any) -> None:
        num_id = self.new_numbering()
        for item in block.items:
            numpr = self.add(item, "List Number")._p.get_or_add_pPr().get_or_add_numPr()
            numpr.get_or_add_ilvl().val = 0
            numpr.get_or_add_numId().val = num_id

    def new_numbering(self) -> int:
        """A numbering instance of the List Number style that starts again at 1."""
        numbering = self.doc.part.numbering_part.numbering_definitions._numbering  # pyright: ignore[reportPrivateUsage]
        style_num = self.doc.styles["List Number"].element.pPr.numPr.numId.val  # pyright: ignore[reportAttributeAccessIssue]
        num = numbering.add_num(numbering.num_having_numId(style_num).abstractNumId.val)  # pyright: ignore[reportAttributeAccessIssue]
        num.add_lvlOverride(ilvl=0).add_startOverride(1)
        return num.numId

    def callout(self, block: Any) -> None:
        colour = self.c["primary"] if block.tone == "info" else self.theme.warning
        if not self.themed:
            ppr = self.fill(self.doc.add_paragraph(), block.text, lead=block.title)._p.get_or_add_pPr()
            borders = child(ppr, "w:pBdr", PPR)
            for edge in ("top", "left", "bottom", "right"):
                borders.append(border(edge, colour[1:], size=8, space=4))
            shade(child(ppr, "w:shd", PPR), tint(colour, 0.9))
            return
        fill = self.c["surface"] if block.tone == "info" else tint(colour, 0.92)
        cell = self.box(colour, fill)
        p = self.fill(cell.paragraphs[0], block.text, lead=block.title)
        for run in p.runs[:1] if block.title else []:
            run.font.color.rgb = RGBColor.from_string(colour[1:])
        space(p, line=1.25)

    def quote(self, block: Any) -> None:
        if not self.themed:
            self.add(block.text, markup=False)
            if block.attribution:
                self.add(f"— {block.attribution}", markup=False)
            return
        t, c = self.theme, self.c
        cell = self.box(c["accent"], None, pad=0.5)
        p = self.styled(cell.paragraphs[0], block.text, t.base_size * 1.3, c["ink"], heading=True, markup=False)
        space(p, line=1.3)
        if block.attribution:
            p = self.styled(
                cell.add_paragraph(),
                f"— {block.attribution}",
                t.base_size - 1,
                c["muted"],
                markup=False,
            )
            space(p, before=6)

    def summary(self, block: Any) -> None:
        title = block.title or self.word("summary")
        if not self.themed:
            self.fill(self.doc.add_paragraph(), title, markup=False, bold=True)
            for item in block.items:
                self.add(item, "List Bullet")
            return
        t, c = self.theme, self.c
        table = self.grid(self.doc.add_table(1, 1), [TEXT_WIDTH_CM])
        cell = table.rows[0].cells[0]
        shade(child(cell._tc.get_or_add_tcPr(), "w:shd", TCPR), c["primary_soft"])
        margins(cell, top=0.4, side=0.55, bottom=0.35)
        p = self.styled(
            cell.paragraphs[0],
            title,
            t.base_size * 1.1,
            c["primary_dark"],
            heading=True,
            bold=True,
            markup=False,
        )
        space(p, after=6)
        for item in block.items:
            space(self.fill(cell.add_paragraph(style="List Bullet"), item), after=3)
        self.gap()

    def stats(self, block: Any) -> None:
        t, c, n = self.theme, self.c, len(block.items)
        if not self.themed:
            for s in block.items:
                delta = f" ({s.delta})" if s.delta else ""
                self.fill(self.doc.add_paragraph(), f"{s.label}{delta}", lead=s.value, markup=False)
            return
        card = design.stat_card_cm(n)
        widths = [card if i % 2 == 0 else STAT_GAP_CM for i in range(2 * n - 1)]
        table = self.grid(self.doc.add_table(1, len(widths)), widths)
        for cell, s in zip(table.rows[0].cells[::2], block.items, strict=False):
            shade(child(cell._tc.get_or_add_tcPr(), "w:shd", TCPR), c["surface"])
            cell_border(cell, "top", c["primary"], size=18)
            margins(cell, top=0.35, side=STAT_PAD_CM, bottom=0.35)
            size = design.stat_value_size(s.value, n)
            p = self.styled(
                cell.paragraphs[0],
                self.number(s.value),
                size,
                c["primary_dark"],
                heading=True,
                bold=True,
                markup=False,
            )
            space(p, after=2, line=1.0)
            p = self.styled(cell.add_paragraph(), s.label, t.base_size - 1.5, c["muted"], markup=False)
            space(p, line=1.15)
            if s.delta:
                colour = design.delta_colour(s.delta, s.delta_good) or c["muted"]
                arrow = design.delta_arrow(s.delta)
                p = self.styled(
                    cell.add_paragraph(),
                    arrow + self.number(s.delta),
                    t.base_size - 1.5,
                    colour,
                    bold=True,
                    markup=False,
                )
                space(p, before=4)
        self.gap()

    def chart(self, block: Any) -> None:
        t, c = self.theme, self.c
        if block.title:
            p = self.styled(
                self.doc.add_paragraph(),
                block.title,
                t.base_size * 1.05,
                c["ink"],
                heading=True,
                bold=True,
                markup=False,
            )
            space(p, before=8, after=4).paragraph_format.keep_with_next = True
        paragraph = self.doc.add_paragraph()
        rtl.docx_paragraph(paragraph, self.rtl, "center")
        image = BytesIO(charts.png(block, t, self.rtl))
        picture(paragraph, image, Cm(TEXT_WIDTH_CM))
        space(paragraph, after=10)

    def divider(self, _block: Any) -> None:
        p = self.doc.add_paragraph()
        rule(p, "bottom", self.c["rule"])
        space(p, before=6, after=18, line=0.5)

    def page_break(self, _block: Any) -> None:
        self.doc.add_paragraph().add_run().add_break(WD_BREAK.PAGE)

    # --- tables and images -------------------------------------------------------------------

    def grid(self, table: Any, widths_cm: list[float]):
        """`table` with fixed column widths, no borders and no cell padding, mirrored in RTL."""
        tblpr = table._tbl.tblPr
        rtl.docx_table(table, self.rtl)
        width = child(tblpr, "w:tblW", TBLPR)
        width.set(qn("w:type"), "dxa")
        width.set(qn("w:w"), str(twips(sum(widths_cm))))
        indent = child(tblpr, "w:tblInd", TBLPR)
        indent.set(qn("w:type"), "dxa")
        indent.set(qn("w:w"), "0")
        child(tblpr, "w:tblLayout", TBLPR).set(qn("w:type"), "fixed")
        borders = child(tblpr, "w:tblBorders", TBLPR)
        for edge in ("top", "left", "bottom", "right", "insideH", "insideV"):
            el = OxmlElement(f"w:{edge}")
            el.set(qn("w:val"), "nil")
            borders.append(el)
        cell_margins = child(tblpr, "w:tblCellMar", TBLPR)
        for edge in ("top", "left", "bottom", "right"):
            el = OxmlElement(f"w:{edge}")
            el.set(qn("w:w"), "0")
            el.set(qn("w:type"), "dxa")
            cell_margins.append(el)
        for col, w in zip(table._tbl.tblGrid.gridCol_lst, widths_cm, strict=False):
            col.w = Cm(w)
        for row in table.rows:
            for cell, w in zip(row.cells, widths_cm, strict=False):
                cell.width = Cm(w)
                space(cell.paragraphs[0])
        return table

    def box(self, bar_colour: str, fill: str | None, pad: float = 0.45):
        """A one-row box with a coloured bar at its start; returns the content cell."""
        table = self.grid(self.doc.add_table(1, 2), [BAR_CM, TEXT_WIDTH_CM - BAR_CM])
        bar, cell = table.rows[0].cells
        shade(child(bar._tc.get_or_add_tcPr(), "w:shd", TCPR), bar_colour)
        tiny(bar.paragraphs[0])
        if fill:
            shade(child(cell._tc.get_or_add_tcPr(), "w:shd", TCPR), fill)
        margins(cell, top=0.25 if fill else 0.1, side=pad, bottom=0.25 if fill else 0.1)
        self.gap()
        return cell

    def gap(self, pt: float = 10) -> None:
        """Space after a box (two tables in a row would merge into one)."""
        tiny(self.doc.add_paragraph(), pt)

    def table(self, block: Any) -> None:
        t, c = self.theme, self.c
        table = self.doc.add_table(rows=1, cols=len(block.columns), style=self.table_style)
        rtl.docx_table(table, self.rtl)
        if self.themed:
            tblpr = table._tbl.tblPr  # pyright: ignore[reportPrivateUsage]
            width = child(tblpr, "w:tblW", TBLPR)
            width.set(qn("w:type"), "pct")
            width.set(qn("w:w"), "5000")
            for edge in ("left", "right"):  # cell padding is per cell: Word and LibreOffice
                el = OxmlElement(f"w:{edge}")  # shift a table out by its own left padding
                el.set(qn("w:w"), "0")
                el.set(qn("w:type"), "dxa")
                child(tblpr, "w:tblCellMar", TBLPR).append(el)
            borders = child(tblpr, "w:tblBorders", TBLPR)
            for edge in ("top", "left", "right", "insideV"):
                el = OxmlElement(f"w:{edge}")
                el.set(qn("w:val"), "nil")
                borders.append(el)
            for edge in ("bottom", "insideH"):
                borders.append(border(edge, c["rule"][1:], size=4, space=0))
        align = design.column_align(block)

        header = table.rows[0]
        header._tr.get_or_add_trPr().append(OxmlElement("w:tblHeader"))  # repeat on every page  # pyright: ignore[reportPrivateUsage]
        for cell, text, where in zip(header.cells, block.columns, align, strict=False):
            self.fill(cell.paragraphs[0], text, where, markup=False, bold=True)
            space(cell.paragraphs[0], line=1.15)
            if self.themed:
                margins(cell, top=0.15, side=0.23, bottom=0.15)
                for run in cell.paragraphs[0].runs:
                    run.font.color.rgb = RGBColor.from_string("FFFFFF")
                shade(child(cell._tc.get_or_add_tcPr(), "w:shd", TCPR), t.primary)  # pyright: ignore[reportPrivateUsage]

        for i, values in enumerate(design.format_numbers(block)):
            cells = table.add_row().cells
            for cell, value, where in zip(cells, values, align, strict=False):
                self.fill(cell.paragraphs[0], value, where, markup=False)
                space(cell.paragraphs[0], line=1.15)
                if self.themed:
                    margins(cell, top=0.15, side=0.23, bottom=0.15)
                if self.themed and t.table_stripes and i % 2:
                    shade(child(cell._tc.get_or_add_tcPr(), "w:shd", TCPR), c["surface"])  # pyright: ignore[reportPrivateUsage]
        self.gap(12)

    def image(self, block: Any) -> None:
        file = local_file(self.base, block.path)
        if file is None:
            self.problems.append(Problem("image.missing", {"path": block.path}))
            return
        paragraph = self.doc.add_paragraph()
        rtl.docx_paragraph(paragraph, self.rtl, "center")
        try:
            paragraph.add_run().add_picture(str(file), width=Cm(min(block.width_cm or 15, TEXT_WIDTH_CM)))
        except UnrecognizedImageError:
            self.problems.append(Problem("image.type", {"path": block.path}))
            return
        if block.caption:
            self.add(block.caption, "Caption", "center", markup=False)


def styles_used(spec: DocumentSpec) -> set[str]:
    """The named styles the cover and blocks of `spec` are written in."""
    c, used = spec.cover, set()
    if c:
        used |= {"Title", "Subtitle"} if c.label or c.subtitle or c.author or c.date else {"Title"}
    for b in spec.blocks:
        if b.type == "heading":
            used.add(f"Heading {b.level}")
        elif b.type in ("bullets", "numbered", "summary"):
            used.add("List Number" if b.type == "numbered" else "List Bullet")
        elif b.type == "image" and b.caption:
            used.add("Caption")
    return used


# --- OOXML helpers ---------------------------------------------------------------------------


def twips(cm: float) -> int:
    return round(cm / 2.54 * 1440)


def border(edge: str, colour: str, size: int, space: int):
    el = OxmlElement(f"w:{edge}")
    for attr, value in (("val", "single"), ("sz", size), ("space", space), ("color", colour)):
        el.set(qn(f"w:{attr}"), str(value))
    return el


def shade(shd: Any, fill: str) -> None:
    shd.set(qn("w:val"), "clear")
    shd.set(qn("w:color"), "auto")
    shd.set(qn("w:fill"), fill[1:])


def rule(paragraph: Any, edge: str, colour: str) -> None:
    """A thin full-width rule above or below `paragraph`."""
    borders = child(paragraph._p.get_or_add_pPr(), "w:pBdr", PPR)
    borders.append(border(edge, colour[1:], size=4, space=4))


def cell_border(cell: Any, edge: str, colour: str, size: int) -> None:
    """`edge` is top or bottom (left and right would need mirroring)."""
    borders = child(cell._tc.get_or_add_tcPr(), "w:tcBorders", TCPR)
    borders.append(border(edge, colour[1:], size=size, space=0))


def margins(cell: Any, top: float, side: float, bottom: float) -> None:
    """Cell padding in cm; the same on both sides, so it needs no mirroring."""
    mar = child(cell._tc.get_or_add_tcPr(), "w:tcMar", TCPR)
    for edge, cm in (("top", top), ("left", side), ("bottom", bottom), ("right", side)):
        el = OxmlElement(f"w:{edge}")
        el.set(qn("w:w"), str(twips(cm)))
        el.set(qn("w:type"), "dxa")
        mar.append(el)


def space(paragraph: Any, before: float = 0, after: float = 0, line: float | None = None):
    """Paragraph spacing in pt and line spacing as a multiple."""
    fmt = paragraph.paragraph_format
    fmt.space_before, fmt.space_after = Pt(before), Pt(after)
    if line is not None:
        fmt.line_spacing = line
    return paragraph


def free(part: Any) -> Any:
    """The last paragraph of a header or footer when it is empty, else a new one after it."""
    last = part.paragraphs[-1]
    return part.add_paragraph() if last.text else last


def tiny(paragraph: Any, pt: float = 1) -> None:
    """An empty paragraph exactly `pt` high."""
    space(paragraph)
    fmt = paragraph.paragraph_format
    fmt.line_spacing_rule = WD_LINE_SPACING.EXACTLY
    fmt.line_spacing = Pt(pt)


def field(instruction: str):
    """A simple field (PAGE, NUMPAGES) showing "1" until the reader updates it."""
    el = OxmlElement("w:fldSimple")
    el.set(qn("w:instr"), instruction)
    run, text = OxmlElement("w:r"), OxmlElement("w:t")
    text.text = "1"
    run.append(text)
    el.append(run)
    return el


def picture(paragraph: Any, image: Any, width: float, height: float | None = None) -> None:
    """An inline picture with no spacing around it (LibreOffice adds some when it is unset)."""
    inline = paragraph.add_run().add_picture(image, width=width, height=height)._inline
    for side in ("distT", "distB", "distL", "distR"):
        inline.set(side, "0")


def solid(colour: str) -> BytesIO:
    """A one-colour PNG, stretched into bars."""
    out = BytesIO()
    Image.new("RGB", (8, 8), colour).save(out, format="PNG")
    out.seek(0)
    return out
