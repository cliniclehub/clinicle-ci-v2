---
name: documents
description: "Word documents (.docx) and PDFs: reports, letters, policies, minutes, handouts. The spec format for create_file, in English and Arabic (right to left)."
---
# Word documents and PDFs

Use this guide when the user asks for a Word document or a PDF: a report, letter, memo, policy, procedure, minutes,
handout or form. Both take the same spec; only `kind` differs.

- `kind: "document"` -> a Word file (.docx) the user can edit. Use it for "Word", "docx", or a document they will change.
- `kind: "pdf"` -> a PDF for reading, printing or sending. Use it when they say "PDF".
- Not sure which? Make a Word document.

## How to work
1. Plan the document from the request: its purpose, its reader, the sections it needs.
2. Write the spec and call `create_file` once with `{"kind": ..., "spec": {...}}`. The field reference below is
   complete.
3. If the result has `errors`, fix exactly those fields and call `create_file` again. If it has `problems`, fix them
   once as the hint says.
4. Then tell the user in one or two sentences what you made. Do not repeat the content in the chat. Say a file was
   made only when a `create_file` result says so; if none was made, say so plainly and why.
5. If `create_file` cannot express what the user wants (a custom layout, pivots, conditional formatting, editing an
   uploaded file) and you have `run_python`, use it as the code-documents skill says.

## Writing rules
- Write every text in the user's language. Arabic requests get natural, fluent Modern Standard Arabic (not a word-by-word
  translation) and `"language": "ar"`; English gets `"language": "en"`. Numbers are digits (12, 94%, 1,250) in both.
- Be concrete and useful: real headings and real sentences. Facts come only from the user, this conversation or the files they attached. Never add days, hours, prices,
  doses, phone numbers, addresses, services, staff, statistics or claims they did not give. Only when they ask for a
  report, chart or template and give no figures, use example figures: say so in the file itself (a short line such as
  "Example figures: replace them with your own", in Arabic "أرقام توضيحية: استبدلها بأرقامك") and in your reply. Never write placeholders such as "[X]", "TBD" or
  "[Insert date]". Never invent patient names or personal data.
- Leave out the cover `date` unless the user gives one (you may not know today's date).
- Prefer real structure to walls of text: short paragraphs (2–4 sentences), headings for each section, bullets for
  lists, a table for anything with rows and columns.
- Every document must look finished, however short. Never send only a heading and a list. Give a report or policy
  longer than about two pages a `cover`; give anything shorter (a one-table list, notice, schedule, handout, letter) no
  cover, only a level-1 heading followed by a one- or two-sentence paragraph saying what it is and who it is for (a
  letter follows its recipe below). Add a `footer` with the organisation's or document's name, and a closing part: a
  `callout` or paragraph with what the reader should do next or when it applies, using only details the user gave (no invented
  contact lines, helplines or opening times).
- The `"clinic"` theme is the Clinicle brand and draws Clinicle's letterhead itself: the Clinicle logo at the top of
  every page and on a cover, its tagline at the bottom. Never write "Clinicle", its logo or its tagline into a heading
  or footer yourself. The user's own organisation or the document's name in the `footer` is still right: no theme
  shows those, and an installation may use another default theme or change `"clinic"`, which drops the letterhead.
- Anything that pairs items with values is a `table`, never bullets: days and opening hours, services and prices, drugs
  and doses, staff and roles, dates and events. Keep every item the user gave (a closed day is still a row: "Closed").
- Pick blocks that fit the content:
  - key numbers -> `stats` (2–4 cards) and/or a `chart`; numbers over time -> a line chart; comparing groups -> a bar
    chart; shares of a whole (up to 8) -> a pie chart;
  - steps in order -> `numbered`; a list without order -> `bullets`; data with columns -> `table`;
  - the main conclusions -> `summary` near the start of a report; a note or warning -> `callout`;
  - a voice or saying -> `quote`.
- Short recipes (use only what the user gave; leave out whatever they did not):
  - Letter: `theme` `"formal"` only when the user says formal; no `cover`, no heading; `page_numbers` false; first a
    paragraph `**Subject:** ...`, then the body, then a closing paragraph and a sign-off block (closing word, then name, role,
    organisation as separate short paragraphs). Leave out any of name, role or organisation the user did not give;
    never write "(Signature)" or a placeholder.
  - Memo (an internal note to staff): no `cover`; `page_numbers` false; a level-1 `heading` with
    `"label": "Internal memo"` (Arabic `"مذكرة داخلية"`) and the memo's title as its `text`; then one short paragraph
    per line of `**To:** ...`, `**From:** ...`, `**Date:** ...`, `**Re:** ...` (Arabic `**إلى:**`, `**من:**`,
    `**التاريخ:**`, `**الموضوع:**`; only the lines the user gave the facts for); then the body: short paragraphs, and
    `bullets` or a `table` where they fit.
  - Patient handout: `"style": {"base_size": 13}` (inside `style`, never at the top level); no `cover`; a level-1 heading with a short intro paragraph; a "Do" heading with
    `bullets`, an "Avoid" heading with `bullets`; a `callout` with `tone` `"warning"` only with details the user gave
    (when to call, a phone number); never put the instructions in a table.
  - One-page notice: no `cover`; a level-1 heading, a one-line intro paragraph, then the details (a `table` for dates
    and times), then what to do next.
- A typical report: a `cover` only when it runs past about two pages, a level-1 heading with a short paragraph, `summary` or `stats`, then 3–6 sections, each a
  heading plus 1–3 blocks, ending with next steps or recommendations. A letter or memo: no cover, a few paragraphs.
- Use heading levels in order (1, then 2, then 3). With a cover, the first heading is the first section ("Summary",
  "Introduction", "مقدمة"), never the cover title again.
- Keep 1–2 charts and 1–3 tables per document unless the user asks for more.

## Spec (top level)
- `title` (required): the title in plain words with spaces, as a reader would see it ("Front Desk Monthly Report",
  not "front_desk_report"); the file name is made from it.
- `language`: `"ar"`, `"en"` or `"auto"` (default).
- `theme`: never write it unless the user names a theme or asks for a style it matches (formal -> `"formal"`); leave it out to use this installation's default theme. The options: `"clinic"` (the
  Clinicle brand: deep sky blue and mint, Nunito headings, Inter Tight text, the logo letterhead), `"formal"` (navy and gold, serif
  headings; for official letters, policies, "formal"), `"neutral"` (greys, plain), `"colorful"` (purple and amber; for
  flyers and lighter material).
- `style` (optional overrides of the theme): `primary` and `accent` as `"#RRGGBB"`; `font_latin` (`"Inter Tight"`,
  `"Nunito"`, `"IBM Plex Sans"`, `"Noto Sans"`, `"Noto Serif"`); `font_arabic` (`"IBM Plex Sans Arabic"`, `"Noto Sans Arabic"`, `"Noto Naskh Arabic"`,
  `"Noto Kufi Arabic"`); `base_size` (body text in pt, 6–36; default 11). Use only when the user asks for a colour, font
  or size, or for a patient handout's `base_size` (its recipe above).
- Themes change only colours and fonts (the brand also adds its letterhead); the page design stays the same. If the user asks for other
  shapes or decorations, say plainly that the design is fixed and offer another theme, colours or layouts.
- `cover` (optional; use it only for reports and policies longer than about two pages, not for letters, notices or handouts): `title` (required, max 90 chars),
  `label` (small line above the title, max 40, e.g. "Monthly report"), `subtitle` (max 140), `author` (max 80),
  `date` (max 40).
- `header`, `footer` (optional): short text on every page after the cover. `page_numbers`: true (default).
- `blocks` (required): the content, in order.
- A template: when the user attaches a .docx and asks for a file in its style, use `kind: "document"` and set
  `create_file`'s `template` argument to the path of that attachment (never a `template` field inside the spec):
  its fonts, colours and styles replace the theme; its own text is not kept. A pdf cannot use a template. To change
  a file made this way, pass the same `template` again.

## Blocks (each has a `type`)
Each block is one flat object, e.g. `{"type": "callout", "title": "...", "text": "..."}`; do not nest its fields under its type name.
- `heading`: `text` (max 150), `level` 1–3 (default 1), optional `label` (max 40): a small line above it, e.g.
  "Internal memo".
- `paragraph`: `text`. Inline `**bold**` and `*italic*` are allowed.
- `bullets`: `items` (list of strings, at least 1).
- `numbered`: `items` (list of strings, at least 1).
- `table`: `columns` (header strings), `rows` (lists of cells: text or numbers; every row has as many cells as there
  are columns), optional `align` (one of `"start"`, `"center"`, `"end"` per column; numbers read best `"end"`).
- `chart`: `chart_type` `"bar"`, `"line"` or `"pie"`; `title` (max 100); `categories` (1–24 labels, max 30 chars each);
  `series` (1–6 of `{"name", "values"}`, one number per category). A pie takes one series, at most 8 categories and no
  negative values.
- `stats`: `items` (2–4 of `{"value", "label", "delta", "delta_good"}`): `value` max 10 chars ("1,250", "94%",
  "14 min"), `label` max 40, optional `delta` max 12 ("+8%", "-3%"), optional `delta_good` (true/false: whether the
  change is good news; by default a rise is good, so set `true` for a fall in waiting time).
- `summary`: `items` (1–6 strings, max 200 chars each; inline bold/italic allowed), optional `title` (max 60; default
  "Key points"; in Arabic set it, e.g. "أبرز النقاط").
- `callout`: `text` (inline bold/italic allowed), optional `title` (max 40, bold lead words), `tone` `"info"`
  (default) or `"warning"`.
- `quote`: `text` (max 300), optional `attribution` (max 80).
- `divider`: a thin line between parts. No fields.
- `page_break`: starts a new page. No fields; use it rarely (before an appendix).
- `image`: `path` (required), optional `caption` (max 140 chars) and `width_cm`. Use it only for a PNG or JPEG the user
  attached: `"path": "upload:<the attached picture's path>"`, copied exactly from its attachment tag.

## Editing a file made earlier
First call `get_file_spec` with the file's name as the conversation shows it (e.g. `clinic-opening-hours.docx`) to
get its exact spec. Change only what the user asked (for "use the formal theme" change only `theme`), keep everything
else and the same `title`, and call `create_file` with the same `kind` and the whole edited spec. It replaces the
earlier file in your reply. If `get_file_spec` has no spec for it, rebuild it from the file's content as the user
knows it, and say so.

## Example (English, Word; a long report, so it has a cover)
```json
{"kind": "document", "spec": {
  "title": "Front Desk Monthly Report",
  "language": "en",
  "cover": {"label": "Monthly report", "title": "Front Desk Monthly Report", "subtitle": "Reception and bookings, October 2026", "author": "Operations team"},
  "footer": "Internal use only",
  "blocks": [
    {"type": "heading", "level": 1, "text": "Summary"},
    {"type": "paragraph", "text": "The front desk booked **1,250** appointments in October, 8% more than in September, while the average wait fell to 14 minutes."},
    {"type": "stats", "items": [
      {"value": "1,250", "label": "Appointments booked", "delta": "+8%"},
      {"value": "14 min", "label": "Average waiting time", "delta": "-3 min", "delta_good": true},
      {"value": "3%", "label": "Missed calls"}
    ]},
    {"type": "heading", "level": 1, "text": "Bookings by channel"},
    {"type": "chart", "chart_type": "bar", "title": "Appointments by channel", "categories": ["Phone", "Website", "Front desk"], "series": [{"name": "October", "values": [575, 390, 285]}]},
    {"type": "table", "columns": ["Channel", "Appointments", "Share"], "rows": [["Phone", 575, "46%"], ["Website", 390, "31%"], ["Front desk", 285, "23%"]], "align": ["start", "end", "end"]},
    {"type": "heading", "level": 1, "text": "Next steps"},
    {"type": "numbered", "items": ["Add a second desk at the morning peak.", "Send SMS reminders the day before each visit."]},
    {"type": "callout", "tone": "warning", "title": "Action needed", "text": "Update the emergency contact list by 30 November."}
  ]
}}
```

## Example (Arabic, PDF; a long guide, so it has a cover)
```json
{"kind": "pdf", "spec": {
  "title": "دليل استقبال الموظفين الجدد",
  "language": "ar",
  "cover": {"label": "دليل داخلي", "title": "دليل استقبال الموظفين الجدد", "subtitle": "ما يحتاجه الموظف في أسبوعه الأول", "author": "إدارة الموارد البشرية"},
  "blocks": [
    {"type": "heading", "level": 1, "text": "مرحباً بك في الفريق"},
    {"type": "paragraph", "text": "يساعدك هذا الدليل على معرفة **مهامك الأولى** ومن تتواصل معه خلال أسبوعك الأول."},
    {"type": "summary", "title": "أبرز النقاط", "items": ["يبدأ الدوام الساعة 8 صباحاً.", "تُسلَّم بطاقة الدخول في اليوم الأول.", "التدريب على نظام الحجز يستغرق ساعتين."]},
    {"type": "heading", "level": 1, "text": "خطوات اليوم الأول"},
    {"type": "numbered", "items": ["استلام بطاقة الدخول من مكتب الأمن.", "لقاء المشرف المباشر.", "حضور جلسة التعريف بالعيادة."]},
    {"type": "table", "columns": ["اليوم", "النشاط", "المدة"], "rows": [["الأحد", "التعريف بالعيادة", "ساعة"], ["الاثنين", "التدريب على نظام الحجز", "ساعتان"]]},
    {"type": "callout", "title": "ملاحظة", "text": "للاستفسار تواصل مع الموارد البشرية على التحويلة 214."}
  ]
}}
```
