---
name: spreadsheets
description: "Excel workbooks (.xlsx): tables, budgets, schedules, trackers, lists with totals. The spec format for create_file, in English and Arabic (right to left)."
---
# Excel workbooks

Use this guide when the user asks for an Excel file, a spreadsheet or workbook, or anything that is mainly a table to
fill, sort or calculate with: a budget, schedule, rota, tracker, inventory, price list, checklist. Always
`kind: "workbook"`.

## How to work
1. Plan the sheets: which columns, their types, the rows, and what should be calculated.
2. Write the spec and call `create_file` once with `{"kind": "workbook", "spec": {...}}`. The field reference below is
   complete.
3. If the result has `errors`, fix exactly those fields and call `create_file` again. If it has `problems` (for example
   a formula that gives `#DIV/0!`), fix them once as the hint says.
4. Then tell the user in one or two sentences what you made. Do not repeat the table in the chat. Say a file was
   made only when a `create_file` result says so; if none was made, say so plainly and why.
5. If `create_file` cannot express what the user wants (pivots, conditional formatting, editing an uploaded
   workbook) and you have `run_python`, use it as the code-documents skill says.

## Design rules
- Write every header, sheet name and text cell in the user's language. Arabic requests get natural Modern Standard
  Arabic and `"language": "ar"` (the sheets then read right to left); English gets `"language": "en"`. Numbers are
  digits in both.
- One sheet per topic (e.g. "Budget" and "Schedule"); 1–3 sheets is typical. Sheet names are short (max 31 chars,
  none of `[ ] : * ? / \`) and unique.
- Give every column the right `type`, so Excel formats it: money -> `currency`, counts and amounts -> `number`, rates ->
  `percent`, days -> `date`, everything else -> `text`. Store numbers as numbers (`18000`, not `"18,000 SAR"`).
- Percent values are fractions: 0.94 shows as 94.0%.
- Dates are ISO text `"2027-01-10"` in a `date` column.
- Use formulas for anything calculated, so the sheet stays right when the user edits it: cells starting with `=` are
  formulas. Row 1 is the header row, so the first data row is row 2; column A is the first column (also in Arabic
  sheets). Example: in row 2, `"=D2-C2"`, `"=IF(C2=0,0,D2/C2)"` (avoid dividing by zero).
- Use `totals_row: true` when the sheet has amounts to add up: it adds a "Total" row summing every `number` and
  `currency` column. So give columns like a year, an ID or a phone number the `text` type.
- Add a `chart` when the numbers tell a story (spending by department, visits per month); not for lists.
- Facts come only from the user, this conversation or the files they attached: never add prices, doses, hours, phone numbers, services, staff, statistics or claims they did not give. When the user gives no data, fill 5–20 sample rows, title the sheet or a note
  row "Example data: replace with your own" (in Arabic "بيانات توضيحية: استبدلها ببياناتك"), and say so in your reply. Never write placeholders such as "[X]" or "TBD". Never invent patient names or personal data. For a
  template to fill in, give a few example rows.

## Spec (top level)
- `title` (required): the title in plain words with spaces ("Clinic Budget 2027", not "clinic_budget"); the file
  name is made from it.
- `language`: `"ar"`, `"en"` or `"auto"` (default).
- `currency`: the currency code shown in `currency` columns, default `"SAR"`.
- `theme`: leave it out to use this installation's default theme, unless the user asks for another: `"clinic"` (the
  Clinicle brand: deep sky blue header, Inter Tight), `"formal"` (navy), `"neutral"` (greys, no stripes), `"colorful"` (purple).
- `style` (optional overrides): `primary`, `accent` as `"#RRGGBB"`; `font_latin` (`"Inter Tight"`, `"IBM Plex Sans"`,
  `"Noto Sans"`, `"Noto Serif"`); `font_arabic` (`"IBM Plex Sans Arabic"`, `"Noto Sans Arabic"`, `"Noto Naskh Arabic"`,
  `"Noto Kufi Arabic"`); `base_size` (pt, 6–36). Only when the user asks.
- `sheets` (required, at least 1): see below.
- A template: when the user attaches a .xlsx and asks for a workbook in its style or to add to it, set
  `create_file`'s `template` argument to the path of that attachment (never a `template` field inside the spec): its
  sheets, styles and fonts are kept and your sheets are added (a sheet named like one of its sheets replaces it). To
  change a workbook made this way, pass the same `template` again.

## Sheet fields
- `name` (required; every sheet needs one): the tab name.
- `columns` (required): each `{"header", "type", "width"}`; `header` required, `type` one of `text` (default),
  `number`, `currency`, `percent`, `date`; `width` optional, in characters (e.g. 28 for a long text column).
- `rows` (required): lists of cells (text, numbers, `null` for empty, or `"=..."` formulas); every row has exactly as
  many cells as there are columns.
- `row_styles` (optional): `{"<index in rows, from 0>": "total" | "section"}`: a total row is bold with a top border, a section row has a bold label (use it for P&L layouts; `null` makes an empty cell).
- `totals_row` (default false), `freeze_header` (default true), `autofilter` (default true).
- `chart` (optional): `{"type", "title", "x_col", "y_cols"}`: `type` one of `bar`, `line`, `pie`; `x_col` is the
  header of the category column; `y_cols` lists the headers of the value columns (one for a pie). The headers must be
  exactly the column headers.

## Editing a file made earlier
First call `get_file_spec` with the workbook's name as the conversation shows it to get its exact spec. Change only
what the user asked (for "use the formal theme" change only `theme`), keep everything else and the same `title`, and
call `create_file` with `kind: "workbook"` and the whole edited spec. It replaces the earlier file in your reply. If
`get_file_spec` has no spec for it, rebuild it from the workbook's content as the user knows it, and say so.

## Example (English)
```json
{"kind": "workbook", "spec": {
  "title": "Clinic Budget 2027",
  "language": "en",
  "currency": "SAR",
  "sheets": [
    {"name": "Budget",
     "columns": [
       {"header": "Department", "type": "text", "width": 22},
       {"header": "Planned", "type": "currency"},
       {"header": "Actual", "type": "currency"},
       {"header": "Variance", "type": "currency"},
       {"header": "Used", "type": "percent"}
     ],
     "rows": [
       ["Reception", 18000, 16500, "=C2-B2", "=IF(B2=0,0,C2/B2)"],
       ["Dentistry", 42000, 44800, "=C3-B3", "=IF(B3=0,0,C3/B3)"],
       ["Physiotherapy", 27000, 25350, "=C4-B4", "=IF(B4=0,0,C4/B4)"]
     ],
     "totals_row": true,
     "chart": {"type": "bar", "title": "Planned and actual spending", "x_col": "Department", "y_cols": ["Planned", "Actual"]}},
    {"name": "Training",
     "columns": [
       {"header": "Date", "type": "date"},
       {"header": "Session", "type": "text", "width": 30},
       {"header": "Hours", "type": "number"}
     ],
     "rows": [["2027-01-10", "Booking system basics", 2], ["2027-02-07", "Fire safety", 1.5]],
     "totals_row": true}
  ]
}}
```

## Example (Arabic)
```json
{"kind": "workbook", "spec": {
  "title": "جدول مناوبات الاستقبال",
  "language": "ar",
  "sheets": [
    {"name": "المناوبات",
     "columns": [
       {"header": "التاريخ", "type": "date"},
       {"header": "الفترة", "type": "text"},
       {"header": "الموظف", "type": "text", "width": 24},
       {"header": "عدد الساعات", "type": "number"}
     ],
     "rows": [
       ["2027-01-03", "صباحية", "موظف الاستقبال 1", 8],
       ["2027-01-03", "مسائية", "موظف الاستقبال 2", 6],
       ["2027-01-04", "صباحية", "موظف الاستقبال 3", 8]
     ],
     "totals_row": true}
  ]
}}
```
