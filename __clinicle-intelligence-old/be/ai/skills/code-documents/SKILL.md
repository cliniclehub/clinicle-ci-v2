---
name: code-documents
description: "Python code (run_python) for Word, Excel, PowerPoint and PDF files that create_file cannot make: custom layouts, complex formulas, pivot-style summaries, conditional formatting, other chart types, merging data or PDFs, editing an uploaded file. Prefer create_file."
---
<!-- Changed from the Apache-2.0 docx, xlsx, pptx and pdf skills; LICENSE.txt and NOTICE say how. -->
# Files made with Python code

**Prefer `create_file`.** Use `run_python` only when the request needs something its spec cannot express:
a custom layout, formulas beyond simple totals, a pivot-style summary, conditional formatting, a chart type other
than bar/line/pie, merging or splitting PDFs, combining data into one file. If `create_file` can make the file, use
it: its files are designed and checked more thoroughly.

## The sandbox
- Python 3.12 with python-docx (`docx`), openpyxl, python-pptx (`pptx`), pypdf, WeasyPrint (HTML to PDF),
  matplotlib, pandas, numpy, Pillow, lxml, Jinja2, and the `clinicle_app.documents` package (its `themes` and `rtl`
  helpers, below). Command-line tools: `soffice` (LibreOffice), `pdftotext`, `pdftoppm`.
- No network and no installs: never try `pip install`; use only the libraries above.
- Only `/work` is meant for your files. **Save every file for the user in `/work/out`** (it already exists); use
  `/work/tmp` (or `TMPDIR`) for scratch files. Files named in `inputs` are at `/work/in/<name>`, read-only.
- Time, memory, CPU, the number and size of files and the number of `run_python` calls per reply are limited, and
  the limits are set per installation. An error or a result says which limit stopped the code: make the job
  smaller. Keep each program short and complete.
- The user receives the `.docx`, `.xlsx`, `.pptx` and `.pdf` files. A `.png` or `.csv` is only reported to you:
  put pictures and data inside one of those files.
- Name each file in the user's language, readably, with spaces (no underscores): `/work/out/خطة المناوبات.xlsx`, `/work/out/Shift plan.xlsx`.
- What you `print()` comes back to you (its last part, if long), and so do errors.

## How to work
1. Read the rules for the file's format below (Word, Excel, PowerPoint, PDF): the result is judged by them.
2. Plan the file: its reader, its parts, the formulas or layout that create_file could not do. Check the order
   of rows and columns (months in calendar order, a label over every column).
3. Write one complete program and call `run_python` with `code`, a one-line `purpose` and, to read the user's
   attached files, `inputs` (their paths from the attachment tags). Write the content in
   the user's language; never invent patient names or personal data. Facts come only from the user, this conversation or the files they attached: never add prices, doses, hours, phone numbers, services, staff, statistics or claims they did not give. Only when they ask for a report,
   chart or template and give no figures, use example figures, and say so in the file itself and in your reply. Never write placeholders such as `[X]`, `[000]` or
   `[00:00]`; leave out a date or reference number the user did not give. Numbers use the digits 0-9. One line of
   text is one paragraph: never put `\n` inside a text.
4. Every file is opened, previewed and (for workbooks) recalculated after the run. If the result shows an
   `exitCode` other than 0, an error in `stderr`, or `problems` on a file, fix exactly that and run once more.
5. Tell the user in one or two sentences what you made. Do not repeat the content in the chat, and never write
   a link or a path to the file: it is attached to your reply. Say a file was made only when a result lists it; if
   none was made, say so plainly and why.
6. To change a file made this way, take the code of your earlier `run_python` call in this conversation, edit it
   and call `run_python` again. To change a file the user attached, pass it in `inputs` and open it from
   `/work/in/<name>`.

## Theme colours and fonts
Use one theme's colours for every fill, font colour and chart (lighter shades with `tint`), unless the user asks
for other colours; no stock reds and yellows. Each theme has `primary`, `accent`, `text`, `muted`, `warning` (as
`"#RRGGBB"`), `font_latin`, `font_arabic`, `heading_font_latin`, `heading_font_arabic` and `base_size` (pt).
`THEMES` holds only the built-in themes: `clinic` (the Clinicle brand: deep sky blue and mint, Nunito headings and
Inter Tight text; used in the examples below), `formal` (navy and gold),
`neutral` (greys) and `colorful` (purple and amber). An installation's own themes reach `create_file` but not this
sandbox: when this conversation's other files use colours not in `THEMES`, or the user gives the clinic's colours,
put those `"#RRGGBB"` values in the code instead.

```python
from clinicle_app.documents.themes import THEMES, palette, roles, tint

t = THEMES["clinic"]
c = roles(t)  # primary, primary_dark, primary_soft, surface, accent, ink, muted, rule, white
print(t.primary, t.font_latin, t.font_arabic, t.base_size)
print(c["primary_soft"], tint(t.primary, 0.8), palette(t, 4))  # tints; 4 chart colours
```

The installed fonts: Inter Tight, Nunito, IBM Plex Sans, IBM Plex Sans Arabic, Noto Sans, Noto Serif, Noto Sans
Arabic, Noto Naskh Arabic, Noto Kufi Arabic. Use only these: the preview has no others.

## Arabic / right-to-left
Arabic text needs its direction set in the file, or Word, Excel and PowerPoint show it left to right. Use the
helpers in `clinicle_app.documents.rtl`; never reverse or reshape the letters yourself.
- `rtl.has_arabic(text)` and `rtl.is_rtl(text, default)`: whether a text is mostly Arabic.
- `rtl.script_runs(text, default)`: the text split into `(chunk, is_rtl)` parts, so numbers and English words in
  an Arabic sentence keep their order. Write each part as its own run.
- Word: `rtl.docx_section(section, True)` (pages right to left), `rtl.docx_paragraph(paragraph, True, align)`
  (`align` is `"start"`, `"center"` or `"end"`; start is the right side in Arabic), `rtl.docx_run(run, is_rtl)`,
  `rtl.docx_fonts(rpr, latin, arabic, size_pt, is_rtl, bold)` (on a style's or a run's `w:rPr`: both fonts, both
  sizes, the language) and `rtl.docx_table(table, True)` (the first column on the right). Table cells' widths
  (`cell.width = Cm(8.5)` on every cell) must add up to the text width (17 cm with the margins below), or the
  table runs off the page. A table left without `table.style` has no borders; `table.style = "Table Grid"` draws them. For other Word XML use
  `from docx.oxml import OxmlElement` and `from docx.oxml.ns import qn`, and name attributes with `qn`:
  `element.set(qn("w:val"), "nil")` (a bare `"w:val"` raises an error).
- Excel: `rtl.xlsx_sheet(sheet, True)` (column A on the right) and `rtl.xlsx_text_alignment(True)` (an
  `Alignment` for text cells). Use `t.font_arabic` for cells with Arabic.
- PowerPoint: `rtl.pptx_paragraph(paragraph, True)`, `rtl.pptx_run(run, True)` and
  `rtl.pptx_fonts(run, latin, arabic)` on every run.
- PDF (WeasyPrint): put `rtl.html_attrs(True)` (`dir="rtl" lang="ar"`) on the `<html>` element, and list the
  Arabic font in `font-family`. WeasyPrint joins the letters itself.
- Charts in matplotlib join Arabic letters themselves when `font.family` lists `t.font_arabic`; put the first
  category on the right for an Arabic reader (`ax.invert_xaxis()`).

A complete Arabic Word file with a paragraph that mixes Arabic and numbers, a heading and a table:

```python
import docx
from docx.shared import Cm, RGBColor
from clinicle_app.documents import rtl
from clinicle_app.documents.themes import THEMES

t = THEMES["clinic"]
LATIN, ARABIC = t.font_latin, t.font_arabic
PRIMARY = RGBColor.from_string(t.primary[1:])

doc = docx.Document()
section = doc.sections[0]
section.page_width, section.page_height = Cm(21), Cm(29.7)  # A4
for side in ("left_margin", "right_margin", "top_margin", "bottom_margin"):
    setattr(section, side, Cm(2))  # the text is 17 cm wide
rtl.docx_section(section, True)
rtl.docx_fonts(doc.styles["Normal"].element.get_or_add_rPr(), LATIN, ARABIC, t.base_size, True)


def write(paragraph, text, size=t.base_size, bold=False, color=None, align="start"):
    """Fill a paragraph: right to left when mostly Arabic, one run per script part."""
    is_rtl = rtl.is_rtl(text, True)
    rtl.docx_paragraph(paragraph, is_rtl, align)
    for chunk, chunk_rtl in rtl.script_runs(text, is_rtl):
        run = paragraph.add_run(chunk)
        rtl.docx_fonts(run._r.get_or_add_rPr(), LATIN, ARABIC, size, chunk_rtl, bold)
        rtl.docx_run(run, chunk_rtl)
        if color:
            run.font.color.rgb = color
    return paragraph


write(doc.add_paragraph(), "مواعيد العيادة الجديدة", size=18, bold=True, color=PRIMARY)
write(doc.add_paragraph(), "تفتح العيادة من الساعة 8 صباحاً حتى 4 مساءً، ويبلغ عدد المواعيد اليومية 120 موعداً.")

rows = [("اليوم", "من", "إلى"), ("الأحد", "8:00", "16:00"), ("الخميس", "8:00", "13:00")]
widths = (Cm(7), Cm(5), Cm(5))  # add up to the 17 cm text width
table = doc.add_table(rows=len(rows), cols=3)
table.style = "Table Grid"  # leave it out for a table without borders
rtl.docx_table(table, True)
for r, row in enumerate(rows):
    for col, value in enumerate(row):
        cell = table.cell(r, col)
        cell.width = widths[col]  # on every cell: Word and LibreOffice read the cells
        write(cell.paragraphs[0], value, bold=r == 0)

doc.save("/work/out/مواعيد العيادة.docx")
```

## Word (python-docx)
- **Page size:** python-docx starts with US Letter. Set A4 unless the user asks otherwise (as above); landscape also
  needs `section.orientation = WD_ORIENT.LANDSCAPE` and the width and height swapped.
- **Never use `\n`** inside text: add a paragraph. A page break: `doc.add_page_break()`. Never type a literal `•`: use
  `style="List Bullet"` or `"List Number"`.
- **Headings:** `doc.add_heading(text, level)` uses the built-in styles (a table of contents needs them); set their
  fonts and colour on the style, e.g. `rtl.docx_fonts(doc.styles["Heading 1"].element.get_or_add_rPr(), LATIN, ARABIC,
  16, True, bold=True)` and `doc.styles["Heading 1"].font.color.rgb = PRIMARY`.
- **Tables:** write into `cell.paragraphs[0]`; set `cell.width` on every cell of a column; merge with `a.merge(b)`.
  Shade a cell with `w:shd` (`w:val="clear"`, `w:fill="RRGGBB"`) on `cell._tc.get_or_add_tcPr()`: `"solid"` turns it
  black. A line under a paragraph is a bottom border (`w:pBdr`), not a table.
- **Pictures:** `doc.add_picture(path, width=Cm(16))` with a PNG or JPEG saved in `/work/tmp` (a matplotlib chart:
  `fig.savefig("/work/tmp/chart.png", dpi=200)`).
- **Header, footer, page numbers:** `section.header.paragraphs[0]` and `section.footer.paragraphs[0]` (in Arabic
  through `write()` too); a page number is a `PAGE` field: a run holding `w:fldChar` begin, `w:instrText " PAGE "`,
  `w:fldChar` end.
- **Bold Arabic:** pass `bold=True` to `rtl.docx_fonts`; `run.bold = True` alone leaves Arabic regular.

## Excel (openpyxl; pandas for bulk data)
- **Zero formula errors.** After the run the workbook is recalculated and every formula that ends in `#REF!`,
  `#DIV/0!`, `#NAME?`, `#VALUE!`, `#N/A`, `#NUM!` or `#NULL!` comes back as a problem. Guard divisions:
  `=IFERROR(B4/B9,0)`.
- **Formulas, never results computed in Python:** `sheet["B10"] = "=SUM(B2:B9)"`. Check the ranges cover the right
  rows. Follow the user's sheet names, headers and formulas literally; say where numbers come from in a note or cell
  comment; a workbook to fill in gets a short legend and one example row.
- **Functions:** LibreOffice recalculates the file and has fewer than Excel. Prefer `SUM`, `SUMIFS`, `COUNTIFS`,
  `AVERAGEIFS`, `INDEX`, `MATCH`, `IFERROR`, `SUMPRODUCT`; a pivot-style summary is a grid of `SUMIFS`/`COUNTIFS`
  over the data sheet. These need a prefix: `_xlfn.TEXTJOIN`, `_xlfn.CONCAT`, `_xlfn.IFS`, `_xlfn.SWITCH`,
  `_xlfn.MAXIFS`, `_xlfn.MINIFS`. Never `XLOOKUP`, `XMATCH`, `SORT`, `FILTER`, `UNIQUE`, `SEQUENCE` or `LET`: sort and
  filter in Python and use `INDEX`/`MATCH`. A sheet name with a space is quoted: `='Raw data'!$B$5`.
- **Traps:** every formula cell needs its own `number_format` (`"0.0%"`, `"#,##0"`, `"yyyy-mm-dd"`); percentages are
  fractions; on merged cells write only the top-left cell; set widths (`sheet.column_dimensions["A"].width = 24`),
  `sheet.freeze_panes = "A2"` and `sheet.auto_filter.ref`.
- **Conditional formatting:** `sheet.conditional_formatting.add("D2:D50", CellIsRule(operator="lessThan",
  formula=["0.8"], fill=PatternFill("solid", fgColor=tint(t.warning, 0.8)[1:])))`; `ColorScaleRule`, `DataBarRule`, and
  `FormulaRule(formula=["$E2>30"], ...)` for whole rows. Colours are hex without `#`.
- **Charts** (`openpyxl.chart`: `BarChart`, `LineChart`, `PieChart`, `ScatterChart`, `AreaChart`, `DoughnutChart`,
  `RadarChart`): set `chart.roundedCorners = False`, `chart.legend = None` for one series, and
  `chart.x_axis.delete = chart.y_axis.delete = False` or Excel may draw no axes.
- **Drop-down lists:** `dv = DataValidation(type="list", formula1='"Yes,No"')`, `sheet.add_data_validation(dv)`,
  `dv.add("C2:C100")`.
- **Arabic:** `rtl.xlsx_sheet(sheet, True)` on every sheet and `rtl.xlsx_text_alignment(True)` on text cells.
- A financial model keeps each assumption in its own labelled cell referenced by the formulas (`=B5*(1+$B$6)`, never
  `=B5*1.05`), the same formula across every period, and negatives in parentheses (`#,##0;(#,##0);-`).

A data sheet, a summary by formulas, conditional formatting and a chart (Arabic):

```python
import openpyxl
from openpyxl.chart import BarChart, Reference
from openpyxl.formatting.rule import CellIsRule
from openpyxl.styles import Alignment, Font, PatternFill
from clinicle_app.documents import rtl
from clinicle_app.documents.themes import THEMES, tint

t = THEMES["clinic"]
HEAD = dict(font=Font(name=t.font_arabic, bold=True, color="FFFFFF"), fill=PatternFill("solid", fgColor=t.primary[1:]))
visits = [("الأحد", "الأسنان", 42), ("الأحد", "الجلدية", 18), ("الاثنين", "الأسنان", 37), ("الاثنين", "الجلدية", 25)]

book = openpyxl.Workbook()
data = book.active
data.title = "البيانات"
summary = book.create_sheet("الملخص")
for sheet in (data, summary):
    rtl.xlsx_sheet(sheet, True)

data.append(["اليوم", "القسم", "الزيارات"])
for row in visits:
    data.append(list(row))
for cell in data[1]:
    cell.font, cell.fill = HEAD["font"], HEAD["fill"]
for row in data.iter_rows(min_row=2):
    for cell in row:
        cell.font = Font(name=t.font_arabic)
        cell.alignment = rtl.xlsx_text_alignment(True) if isinstance(cell.value, str) else Alignment(horizontal="center")
data.freeze_panes = "A2"

summary.append(["القسم", "مجموع الزيارات", "الحصة"])
departments = sorted({d for _, d, _ in visits})
last = len(visits) + 1
for i, department in enumerate(departments, start=2):
    summary.append([department, f"=SUMIFS('البيانات'!$C$2:$C${last},'البيانات'!$B$2:$B${last},A{i})", f"=IFERROR(B{i}/SUM($B$2:$B${len(departments) + 1}),0)"])
    summary[f"B{i}"].number_format = "#,##0"
    summary[f"C{i}"].number_format = "0.0%"
for cell in summary[1]:
    cell.font, cell.fill = HEAD["font"], HEAD["fill"]
summary.conditional_formatting.add(f"C2:C{len(departments) + 1}", CellIsRule(operator="lessThan", formula=["0.4"], fill=PatternFill("solid", fgColor=tint(t.warning, 0.8)[1:])))

chart = BarChart()
chart.title = "الزيارات حسب القسم"
chart.add_data(Reference(summary, min_col=2, min_row=1, max_row=len(departments) + 1), titles_from_data=True)
chart.set_categories(Reference(summary, min_col=1, min_row=2, max_row=len(departments) + 1))
chart.roundedCorners = False
chart.legend = None
chart.series[0].graphicalProperties.solidFill = t.primary[1:]
chart.x_axis.delete = chart.y_axis.delete = False
summary.add_chart(chart, "A6")
book.save("/work/out/ملخص الزيارات.xlsx")
```

## PowerPoint (python-pptx)
- A new `Presentation()` is 4:3: set 16:9 first (`prs.slide_width, prs.slide_height = Inches(13.333), Inches(7.5)`).
  Use blank slides (`prs.slide_layouts[6]`) and place your own shapes.
- Text boxes have inner padding (`frame.margin_left = frame.margin_right = 0` to line up with a shape); set
  `frame.word_wrap = True`. Setting `text_frame.text` collapses styling: add paragraphs and runs and set the font on
  each run. One paragraph per list item, never a literal `•`. Speaker notes: `slide.notes_slide.notes_text_frame.text`.
- Charts stay native: `slide.shapes.add_chart(XL_CHART_TYPE.COLUMN_CLUSTERED, x, y, cx, cy, chart_data)` with
  `CategoryChartData` (also `BAR_STACKED`, `LINE_MARKERS`, `PIE`, `DOUGHNUT`, `AREA`, `XY_SCATTER`, `RADAR`); series
  colours from `palette(t, n)`. A matplotlib picture only for charts PowerPoint has no form for.
- Pictures: PNG or JPEG only. For Arabic call `rtl.pptx_paragraph`, `rtl.pptx_run` and `rtl.pptx_fonts` on every
  paragraph and run, and put the first category of a chart on the right (`chart.category_axis.reverse_order = True`).
- Design: one message per slide; every slide has a visual (chart, table, a big number of 40-60 pt with a small label,
  icons in circles, two columns) and the layouts vary; `primary` dominates, `accent` sparingly; a dark title and
  closing slide (`roles(t)["primary_dark"]`) frames the deck. Titles 32-40 pt bold, body 14-18 pt (never under 14),
  margins at least 0.5 inch. Avoid text that overflows its box, accent lines under titles, centred body text,
  low-contrast text, text-only slides and a period at the end of a title.

```python
from pptx import Presentation
from pptx.dml.color import RGBColor
from pptx.util import Inches, Pt
from clinicle_app.documents import rtl
from clinicle_app.documents.themes import THEMES, roles

t = THEMES["clinic"]
c = roles(t)
prs = Presentation()
prs.slide_width, prs.slide_height = Inches(13.333), Inches(7.5)


def text(slide, value, x, y, w, h, size, colour, bold=False):
    frame = slide.shapes.add_textbox(Inches(x), Inches(y), Inches(w), Inches(h)).text_frame
    frame.word_wrap = True
    paragraph = frame.paragraphs[0]
    rtl.pptx_paragraph(paragraph, True)
    for chunk, chunk_rtl in rtl.script_runs(value, True):
        run = paragraph.add_run()
        run.text = chunk
        run.font.size, run.font.bold, run.font.color.rgb = Pt(size), bold, RGBColor.from_string(colour[1:])
        rtl.pptx_run(run, chunk_rtl)
        rtl.pptx_fonts(run, t.heading_font_latin, t.heading_font_arabic)


title = prs.slides.add_slide(prs.slide_layouts[6])
title.background.fill.solid()
title.background.fill.fore_color.rgb = RGBColor.from_string(c["primary_dark"][1:])
text(title, "تقرير الأداء الربعي", 0.8, 2.6, 11.7, 1.2, 40, c["white"], bold=True)
prs.save("/work/out/تقرير الأداء.pptx")
```

## PDF (WeasyPrint for new files, pypdf to change them)
- **New PDF:** write HTML and CSS and convert it: `HTML(string=html).write_pdf(path)`. Escape every text you put in
  the HTML with `html.escape`. Page set-up in CSS: `@page { size: A4; margin: 2cm; @bottom-center { content:
  counter(page) " / " counter(pages); } }` (landscape: `size: A4 landscape`); `break-before: page`; keep a row or
  card on one page with `break-inside: avoid`; repeat table headers with `<thead>`.
- **Fonts and Arabic:** `font-family: "Inter Tight", "IBM Plex Sans Arabic", sans-serif` (from the theme); put
  `rtl.html_attrs(True)` on `<html>`, use `text-align: start`, and wrap a number or English name inside Arabic text
  in `<span dir="ltr">` when its order matters.
- **Pictures:** a matplotlib chart saved as SVG or PNG in `/work/tmp`, used as `<img src="file:///work/tmp/chart.svg">` or
  inline. No web addresses: there is no network. Never use Unicode subscript or superscript digits; use `<sub>` and
  `<sup>`.
- **Change PDFs** (merge, split, rotate, watermark, password, metadata) with pypdf; read text with
  `page.extract_text()` or `pdftotext -layout in.pdf -`; page images with `pdftoppm -png -r 100 in.pdf /work/tmp/page`.
- **Word, Excel or PowerPoint as PDF:** `subprocess.run(["soffice", "-env:UserInstallation=file:///work/tmp/lo-profile",
  "--headless", "--convert-to", "pdf", "--outdir", "/work/out", "/work/tmp/file.docx"], check=True, capture_output=True,
  timeout=60)`.

```python
import html
from pypdf import PdfReader, PdfWriter
from weasyprint import HTML
from clinicle_app.documents import rtl
from clinicle_app.documents.themes import THEMES, roles

t = THEMES["clinic"]
c = roles(t)
rows = [("الأسنان", 420), ("الجلدية", 260)]
cells = "".join(f"<tr><td>{html.escape(a)}</td><td>{b}</td></tr>" for a, b in rows)
page = f"""<!doctype html>
<html {rtl.html_attrs(True)}><head><meta charset="utf-8"><style>
@page {{ size: A4; margin: 2cm; }}
body {{ font-family: "{t.font_latin}", "{t.font_arabic}", sans-serif; color: {c["ink"]}; line-height: 1.6; }}
h1 {{ color: {c["primary"]}; }}
table {{ width: 100%; border-collapse: collapse; }}
th {{ background: {c["primary"]}; color: {c["white"]}; text-align: start; padding: 6pt 8pt; }}
td {{ border-bottom: 0.6pt solid {c["rule"]}; padding: 6pt 8pt; }}
</style></head><body>
<h1>تقرير الزيارات الشهري</h1>
<p>بلغ عدد الزيارات في أكتوبر <span dir="ltr">680</span> زيارة.</p>
<table><thead><tr><th>القسم</th><th>الزيارات</th></tr></thead><tbody>{cells}</tbody></table>
</body></html>"""
HTML(string=page).write_pdf("/work/tmp/report.pdf")

merged = PdfWriter()
for name in ("/work/tmp/report.pdf", "/work/tmp/report.pdf"):
    merged.append(PdfReader(name))  # every page of each file, in order
merged.add_metadata({"/Title": "Merged report"})
merged.write("/work/out/Merged report.pdf")
```
