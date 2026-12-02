"""CSV records and Markdown tables in a Knowledge Base file, and each row labelled with its column names: a port of
be/ai/server/knowledge-base/tables.ts."""

from __future__ import annotations

from typing import Final

from ..core.jscompat import JS_WHITESPACE, js_trim, merge_surrogate_pairs
from ..core.jsregex import js_regex

TABLE_ROW: Final = js_regex(r"^\|.*\|$", "u")
TABLE_RULE: Final = js_regex(r"^\|(?:\s*:?-{3,}:?\s*\|)+$", "u")
_LINE_BREAK: Final = js_regex(r"\r\n?", "gu")
_WHITESPACE: Final = js_regex(r"\s+", "gu")
_WHITESPACE_CHARS: Final = frozenset(JS_WHITESPACE)


def csv_records(text: str) -> list[str]:
    """The records of a CSV, each trimmed: a line break inside quotes (an odd count of `"` so far) continues one."""
    records: list[str] = []
    # `pending` as its lines, with its count of `"`: the TS joins and recounts the whole of it at every line, which is
    # quadratic once a stray quote leaves a record open to the end of the file.
    pending: list[str] = []
    quotes = 0
    for line in _LINE_BREAK.sub("\n", text).split("\n"):
        pending.append(line)
        quotes += line.count('"')
        if quotes % 2 == 0:
            record = js_trim("\n".join(pending))
            if record:
                records.append(record)
            pending = []
            quotes = 0
    record = js_trim("\n".join(pending))
    if record:
        records.append(record)
    return records


def csv_fields(record: str) -> list[str]:
    """The fields of one CSV record, each trimmed. A quote opens a quoted field only where the field so far is blank;
    `""` inside one is a quote."""
    fields: list[str] = []
    field: list[str] = []
    blank = True  # js_trim(field) is "": the field so far is whitespace only
    quoted = False
    index = 0
    # The TS walks UTF-16 code units and this code points: neither half of a surrogate pair is a quote, comma or space.
    # Dropping a quote can bring two lone halves together, which JavaScript's string then holds as one character.
    while index < len(record):
        char = record[index]
        if quoted:
            if char == '"' and record[index + 1 : index + 2] == '"':
                field.append('"')
                blank = False
                index += 1
            elif char == '"':
                quoted = False
            else:
                field.append(char)
                blank = blank and char in _WHITESPACE_CHARS
        elif char == '"' and blank:
            quoted = True
            field = []
        elif char == ",":
            fields.append(js_trim(merge_surrogate_pairs("".join(field))))
            field = []
            blank = True
        else:
            field.append(char)
            blank = blank and char in _WHITESPACE_CHARS
        index += 1
    fields.append(js_trim(merge_surrogate_pairs("".join(field))))
    return fields


def table_cells(row: str) -> list[str]:
    # `row.slice(1, -1)`: the row is a TABLE_ROW, so its first and last characters are bars, never half of a pair.
    return [js_trim(cell) for cell in row[1:-1].split("|")]


def labelled_row(header: list[str], cells: list[str]) -> str:
    """`Name: value; Name: value`, an empty cell left out; a column without a name is `Column <n>`."""
    pairs: list[tuple[str, str]] = []
    for index, cell in enumerate(cells):
        flat = _WHITESPACE.sub(" ", cell)
        if flat:
            name = header[index] if index < len(header) else ""
            pairs.append((name or f"Column {index + 1}", flat))
    return "; ".join(f"{name}: {cell}" for name, cell in pairs)


def labelled_csv_passage(passage: str) -> str:
    """Each row of a CSV passage (its header, then rows) labelled with the header's names; unchanged without rows."""
    records = csv_records(passage)
    if len(records) < 2:
        return passage
    names = csv_fields(records[0])
    return "\n".join(labelled_row(names, csv_fields(row)) for row in records[1:])


def _line(lines: list[str], index: int) -> str:
    """`lines[index] ?? ""`: a negative index is undefined in JavaScript, not the end of the list."""
    return lines[index] if 0 <= index < len(lines) else ""


def is_table_start(lines: list[str], index: int) -> bool:
    """A Markdown table's header row at `index`, its rule (`|---|:--:|`) on the next line."""
    return (
        TABLE_ROW.search(_line(lines, index)) is not None
        and TABLE_RULE.search(_WHITESPACE.sub("", _line(lines, index + 1))) is not None
    )


def labelled_tables(passage: str) -> str:
    """The passage with each Markdown table's rows labelled with its header's names, header and rule left out."""
    lines = passage.split("\n")
    out: list[str] = []
    index = 0
    while index < len(lines):
        if not is_table_start(lines, index):
            out.append(lines[index])
            index += 1
            continue
        header = table_cells(lines[index])
        index += 2
        # The TS steps back one and its loop steps on one: the line that ended the table is read next.
        while index < len(lines) and TABLE_ROW.search(lines[index]):
            out.append(labelled_row(header, table_cells(lines[index])))
            index += 1
    return "\n".join(out)
