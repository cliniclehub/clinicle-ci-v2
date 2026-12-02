# pyright: reportUnknownMemberType=false, reportUnknownVariableType=false, reportUnknownArgumentType=false
"""Excel (.xlsx) renderer for a WorkbookSpec."""

from datetime import date
from math import isfinite
from pathlib import Path
from typing import Any, cast

import openpyxl
from openpyxl.chart import BarChart, LineChart, PieChart, Reference
from openpyxl.chart.marker import DataPoint
from openpyxl.styles import Alignment, Border, Font, PatternFill, Side
from openpyxl.utils import get_column_letter

from . import rtl
from .messages import Problem
from .specs import Column, Sheet, SheetChart, WorkbookSpec, template_file
from .themes import Theme, palette, tint

SUMMED = {"number", "currency"}
NUMBERS = SUMMED | {"percent"}
CHARTS = {"bar": BarChart, "line": LineChart, "pie": PieChart}
EMPTY = {"", "null"}
EMPTY_VALUE = EMPTY | {"none"}  # "None" is a real answer in a text column (no allergies)
MIN_WIDTH = {"currency": 16, "date": 13}


def render(spec: WorkbookSpec, out: Path, base: Path) -> list[Problem]:
    """Write `out`; return the problems found."""
    problems: list[Problem] = []
    template = template_file(spec, base, "xlsx", problems)
    builder = Builder(spec, spec.resolved(), template)
    builder.build()
    builder.wb.save(out)
    return problems


class Builder:
    def __init__(self, spec: WorkbookSpec, theme: Theme, template: Path | None):
        self.spec, self.theme = spec, theme
        self.rtl = spec.is_rtl()
        self.themed = template is None  # a template's own look replaces the theme
        if template:  # a copy: its sheets, named styles and default font are kept
            self.wb = openpyxl.load_workbook(template)
        else:
            self.wb = openpyxl.Workbook()
            self.wb.remove(cast(Any, self.wb.active))

    def build(self) -> None:
        self.wb.properties.title = self.spec.title
        self.wb.properties.creator = ""
        for sheet in self.spec.sheets:
            self.sheet(sheet)

    def sheet(self, spec: Sheet) -> None:
        index = None
        if spec.name in self.wb.sheetnames:  # a template's sheet of the same name is replaced
            index = self.wb.sheetnames.index(spec.name)
            self.wb.remove(self.wb[spec.name])
        ws = self.wb.create_sheet(spec.name, index)
        rtl.xlsx_sheet(ws, self.rtl)
        ws.page_setup.orientation = "landscape"
        ws.page_setup.fitToWidth, ws.page_setup.fitToHeight = 1, 0
        ws.sheet_properties.pageSetUpPr.fitToPage = True

        last = len(spec.rows) + 1  # the last data row
        ws.append([c.header for c in spec.columns])
        for row in spec.rows:
            ws.append([cell_value(v, c.type) for v, c in zip(row, spec.columns, strict=False)])
        if spec.totals_row and spec.rows:
            ws.append(self.totals(spec, last))
        for i, column in enumerate(spec.columns, start=1):
            self.column(ws, column, i)
        if self.themed:
            self.look(ws, len(spec.columns), last, spec.totals_row and bool(spec.rows))
        self.emphasise(ws, spec)
        if spec.freeze_header:
            ws.freeze_panes = "A2"
        if spec.autofilter:
            ws.auto_filter.ref = f"A1:{get_column_letter(len(spec.columns))}{last}"
        if spec.chart and spec.rows:
            self.chart(ws, spec, spec.chart, last)

    def totals(self, spec: Sheet, last: int) -> list[str | None]:
        row = [
            f"=SUM({get_column_letter(i)}2:{get_column_letter(i)}{last})" if c.type in SUMMED else None
            for i, c in enumerate(spec.columns, start=1)
        ]
        if spec.columns[0].type == "text":
            row[0] = "الإجمالي" if self.rtl else "Total"
        return row

    def column(self, ws: Any, column: Column, i: int) -> None:
        """Number format, alignment and width of column `i` (1-based)."""
        formats = {
            "currency": f'#,##0.00 "{self.spec.currency}"',
            "percent": "0.0%",
            "date": "yyyy-mm-dd",
        }
        cells = [row[0] for row in ws.iter_rows(min_row=2, min_col=i, max_col=i)]
        for cell in cells:
            if column.type in formats:
                cell.number_format = formats[column.type]
            if isinstance(cell.value, str) and cell.data_type != "f":
                cell.alignment = rtl.xlsx_text_alignment(self.rtl)
        ws.cell(1, i).alignment = Alignment(horizontal="center", vertical="center", wrap_text=True)
        values = [c.value for c in cells if c.data_type != "f" and c.value is not None]
        longest = max([len(column.header), *(len(str(v)) for v in values)])
        width = column.width or min(50, max(longest + 2, MIN_WIDTH.get(column.type, 10)))
        ws.column_dimensions[get_column_letter(i)].width = width

    def look(self, ws: Any, width: int, last: int, totals: bool) -> None:
        """The theme's fonts, header fill, stripes and borders."""
        t = self.theme
        side = Side(style="thin", color=t.table_border[1:])
        for row in ws.iter_rows(min_row=1, max_row=ws.max_row, max_col=width):
            for cell in row:
                r = cell.row
                header, total = r == 1, totals and r == ws.max_row
                text = str(cell.value or "")
                cell.font = Font(
                    name=t.font_arabic if rtl.has_arabic(text) else t.font_latin,
                    size=t.base_size,
                    bold=header or total,
                    color="FFFFFF" if header else t.text[1:],
                )
                cell.border = Border(left=side, right=side, top=side, bottom=side)
                fill = t.primary if header else None
                if not header and not total and t.table_stripes and r % 2 == 1:
                    fill = tint(t.primary, 0.92)
                if fill:
                    cell.fill = PatternFill("solid", fgColor=fill[1:])
        ws.row_dimensions[1].height = t.base_size * 2.4

    def emphasise(self, ws: Any, spec: Sheet) -> None:
        """`row_styles`: a total row is bold with a heavier top border, a section row has a bold label."""
        for key, style in spec.row_styles.items():
            cells = ws[int(key) + 2]  # rows[0] is sheet row 2
            for cell in cells if style == "total" else cells[:1]:
                f = cell.font
                cell.font = Font(name=f.name, size=f.size, italic=f.italic, color=f.color, bold=True)
                if style == "total":
                    b = cell.border
                    cell.border = Border(left=b.left, right=b.right, bottom=b.bottom, top=Side(style="medium"))

    def chart(self, ws: Any, spec: Sheet, c: SheetChart, last: int) -> None:
        """A native chart under the table."""
        headers = [col.header for col in spec.columns]
        chart: Any = CHARTS[c.type]()
        chart.title = c.title
        for name in c.y_cols:
            col = headers.index(name) + 1
            chart.add_data(Reference(ws, min_col=col, min_row=1, max_row=last), titles_from_data=True)
        x = headers.index(c.x_col) + 1
        chart.set_categories(Reference(ws, min_col=x, min_row=2, max_row=last))
        chart.width, chart.height = 18, 9  # cm
        if c.type != "pie":
            chart.x_axis.delete = chart.y_axis.delete = False  # openpyxl hides axes otherwise
            if self.rtl:  # first category on the right; the values axis follows it there
                chart.x_axis.scaling.orientation = "maxMin"
        if self.themed:
            self.colour(chart, c.type, len(spec.rows))
        ws.add_chart(chart, f"A{ws.max_row + 3}")

    def colour(self, chart: Any, kind: str, points: int) -> None:
        if kind == "pie":
            series = chart.series[0]
            for i, colour in enumerate(palette(self.theme, points)):
                point = DataPoint(idx=i)
                point.graphicalProperties.solidFill = colour[1:]
                series.dPt.append(point)
            return
        for series, colour in zip(chart.series, palette(self.theme, len(chart.series)), strict=False):
            if kind == "line":
                series.graphicalProperties.line.solidFill = colour[1:]
            else:
                series.graphicalProperties.solidFill = colour[1:]


def cell_value(value: Any, kind: str):
    """A date column's ISO text becomes a date and a number column's numeric text a number (the
    chat model's tool calls can arrive with every value as text); everything else is kept
    ("=..." is a formula). Text a model sends for "nothing" ("null", "") is an empty cell, and so is "None" in a
    number or date column."""
    if isinstance(value, str) and value.strip().casefold() in (EMPTY_VALUE if kind in NUMBERS | {"date"} else EMPTY):
        return None
    if kind == "date" and isinstance(value, str):
        try:
            return date.fromisoformat(value)
        except ValueError:
            return value
    if kind in NUMBERS and isinstance(value, str):
        try:
            number = float(value)
        except ValueError:
            return value
        return (int(number) if number.is_integer() else number) if isfinite(number) else value
    return value
