# Slice 3c-1: Knowledge Base chunking, checked in shadow (library `chunk`)

Repository: /Users/apple/Projects/clinicle-intelligence-V2/.claude/worktrees/pr-49-new-repo-0d6a7f, branch
`migration/slice-3c1-kb-chunking` (stacked on Slice 3b). The lead owns git; agents never run state-changing git commands.
Line numbers are as of commit 3e7fc353 (the 3b fixes plus these documents).

## Scope (TypeScript sources, unchanged except the lead's shadow hooks)

- `be/ai/server/knowledge-base/store.ts:51-160`: `PASSAGE_CHARS` 1100, `BOUNDARIES` (`/\n\n+/gu`,
  `/(?<=[.!?؟。؛])\s+/gu`, `/\n/gu`, `/\s+/gu`), `segments` (last fallback `new RegExp("[\\s\\S]{1,max}","gu")`,
  which slices by CODE POINTS under `u`: 1200 x U+20000 gives passages of 2200 and 200 UTF-16 units), `pack`,
  `balancedPack`, `normalizedLines`, `withRepeatedHeader` (budget `max(1100-h-1, 550)`), `chunkCsv`, `chunkText`, and
  `chunk(name, text, {balanced})`: CSV when `extname(name).toLowerCase() === ".csv"` (node:path POSIX extname), then
  drops every passage whose `searchableText` (knowledge-base/privacy.ts, already ported as
  `clinicle_app.knowledgebase.privacy.searchable_text`) has no `[\p{L}\p{N}]`.
- `be/ai/server/knowledge-base/tables.ts` (all of it): `csvRecords`, `csvFields`, `labelledRow`, `labelledCsvPassage`,
  `isTableStart`, `labelledTables` and its constants.
- `be/ai/server/knowledge-base/pdf.ts:58-99`: `RUNNING_LINE_MIN` 12, `RUNNING_PAGES_MIN` 3, `RUNNING_SHARE_MIN` 0.6,
  `runningKey` (uses `/\p{Nd}+/gu`), `runningLines`, `withoutRunningLines`, `pagePassages(name, texts)`.

Out of scope: the store's filesystem, ids, clock and quarantine, PDF extraction (`pdfPageTexts`, `arabic-pdf.ts`),
ranking (Slice 3c-2).

## Python interface (the implementer writes it; the tester tests exactly this)

`be/app/src/clinicle_app/knowledgebase/tables.py`:
- `csv_records(text: str) -> list[str]`, `csv_fields(record: str) -> list[str]`,
  `labelled_row(header: list[str], cells: list[str]) -> str`, `labelled_csv_passage(passage: str) -> str`,
  `is_table_start(lines: list[str], index: int) -> bool`, `labelled_tables(passage: str) -> str`.

`be/app/src/clinicle_app/knowledgebase/chunks.py`:
- `PASSAGE_CHARS = 1100`
- `node_extname(path: str) -> str`: Node's POSIX `path.extname` exactly (`..csv` -> `.csv`, `.csv` -> `''`,
  `a.b.` -> `.`, `a/` handling, trailing slashes).
- `chunk(name: str, text: str, *, balanced: bool = False) -> list[str]`
- `running_lines(texts: Sequence[str]) -> list[str]`: the keys of Node's returned Set, in its insertion order.
- `without_running_lines(text: str, running: Collection[str]) -> str`
- `page_passages(name: str, texts: Sequence[str]) -> tuple[list[str], list[int]]`: (passages, 1-based pages).

## JavaScript-semantics rules (from discovery; each is a known trap)

- UTF-16 lengths everywhere a `.length` is compared (`core.jscompat.js_len`, `js_slice`). Track lengths
  incrementally in `pack`/`balancedPack` (2 M-character inputs; `js_len` on a growing string is O(n^2)).
- `js_trim`, never `str.strip()` (it strips U+0085 and U+001C-U+001F, JS does not). Never `str.split()` with no
  argument or `splitlines()`; use `split("\n")`.
- Regexes: copy each TS literal character for character into `core.jsregex.js_regex(source, flags)`. Python replacement
  strings read backslashes: use callables. `findall` returns tuples when there are groups: use `finditer`/`group(0)`.
  JS `String.prototype.split(regex)` and Python `re.split` agree when the pattern has no groups; check each.
- `\p{Nd}` is not yet supported by the translator: add `["DECIMAL", "Nd", "a decimal digit"]` to `PROPERTIES` in
  `be/app/tests/fixtures/gen-jsunicode.mjs`, regenerate with
  `/opt/homebrew/opt/node@24/bin/node be/app/tests/fixtures/gen-jsunicode.mjs --write`, and add `"Nd": "DECIMAL"` to
  `_PROPERTY_TABLES` in `be/app/src/clinicle_app/core/jsregex.py`.
- `Math.ceil(n * 0.6)` stays a float product. (Correction after implementation: 5 * 0.6 is exactly 3.0, so a line on
  3 of 5 pages is running; `n*6//10` differs first at n = 7.) Keep JS operator order for any arithmetic; Python's `sum()`
  is compensated, JS's reduce is not.
- Map/Set iteration order: insertion order (`dict`, `dict.fromkeys`). A `new Set(...)` used only for membership may be
  a Python set.
- A lone surrogate can appear in text (uploads allow it); Python strings hold it fine; do not encode/decode.
- `core.jscompat` has js_len, js_slice, js_trim, JS_WHITESPACE, js_lower, js_json_dumps; `core.jssort.js_sort` is
  V8's sort; `core.jsvalues.js_math_max`.

## Characterization (pin today's TypeScript behaviour; synthetic data only)

astral characters at UTF-16 offsets 1099/1100/1101 and the 2200-unit fallback passages; `..csv`, `.csv`, `.CSV`,
`a.csv ` names; a PHI-only and an instruction-only passage filtered out; `ceil(n*0.6)` at n = 5 pages; CRLF/CR; all of
JS whitespace plus U+0085 and U+180E; Markdown tables with rule variants and short rules; CSV with quoted newlines,
odd quotes, headers over 550 characters, empty headers; balanced vs unbalanced; running lines holding digits ٣ ۳ ३ ３.
(Correction: a passage holding only identifiers is kept, since placeholders such as `[MRN]` hold letters; only a passage
with no letter or number left is dropped.)

## Acceptance

1. Zero differences against Node's own functions over the fixed TS test inputs, at least 20,000 seeded texts (at least
   5,000 each of prose, CSV, Markdown tables and balanced pages) and at least 2,000 multi-page PDFs (3-10 pages).
2. Deliberate bugs each caught: code-point lengths instead of UTF-16; `str.strip`; `os.path.splitext`; balancedPack
   `<=` changed to `<`; no `؛` in BOUNDARIES; ASCII `\d` for `\p{Nd}`; `n*6//10`.
3. Shadow end to end: the app compares every shadowed chunk and differs on none; held-secret inputs are skipped.
4. pytest, ruff, strict pyright clean; vitest suites unchanged; tsc and oxlint clean.
5. A 2 M-character text chunks in Python well within the 30 s shadow timeout.
