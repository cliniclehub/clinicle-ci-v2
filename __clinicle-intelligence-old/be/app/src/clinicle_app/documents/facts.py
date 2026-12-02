"""The fact check (A-3.4 `userText`): the numbers a file shows that are not in what the person wrote.

A small model adds prices, phone numbers, times and doses nobody gave. Each number in the file's visible text is
looked for among the person's numbers, both read the way the deck coverage check reads them (deckplan: Arabic-Indic
digits, "1,200" as 1200, "08" as 8, "1.50" as 1.5); a number glued to its unit ("500mg") counts, a phone number also
passes when the person wrote its digits grouped another way (with spaces too) or with or without its country code, a
date or time the person wrote in words ("26 November", "2pm") counts as its numbers (11, 14), a percent column's
fraction is read as the percent it shows (0.94 as 94), and a total of the numbers just before it passes. Counts up to
`small` are not checked, nor years within `year_window` years of one the person gave (this year counts as given when
they wrote a date without one). A file that marks its figures as examples (the skills' label) is not checked at all.
Page and slide numbers the engine adds are not in the text checked."""

import re
from collections.abc import Collection, Iterator, Mapping
from datetime import date
from typing import Any, cast

from .deckplan import normalised

# a spec's fields that are settings, not text the file shows
NOT_SHOWN = {
    "type", "level", "theme", "style", "language", "template", "path", "width_cm", "width", "align", "tone",
    "chart_type", "icon", "layout", "highlight_row", "highlight", "row_styles",
}  # fmt: skip
NUMBER = re.compile(r"\d+(\.\d+)?")
YEARS = range(1900, 2101)
SMALL_COUNT, YEAR_WINDOW = 10, 10  # the defaults of the documents settings factSmallCount / factYearWindow
# the month names a person writes a date with, and their numbers (coverage list `monthWords` replaces them)
MONTHS = (
    "january february march april may june july august september october november december",
    "jan feb mar apr may jun jul aug sep oct nov dec",
    "يناير فبراير مارس أبريل مايو يونيو يوليو أغسطس سبتمبر أكتوبر نوفمبر ديسمبر",
    "كانون_الثاني شباط آذار نيسان أيار حزيران تموز آب أيلول تشرين_الأول تشرين_الثاني كانون_الأول",
)
MONTH_WORDS = {m.replace("_", " "): str(i) for names in MONTHS for i, m in enumerate(names.split(), 1)} | {"sept": "9"}
# the words after an afternoon hour ("2pm" is 14:00; coverage list `pmWords` replaces them)
PM_WORDS = ("pm", "مساء", "مساءً", "ظهرا", "ظهراً", "عصرا", "عصراً")
GROUP = re.compile(r"\+?\d[\d\-().]*")  # one digit group of a phone number
PHONE_DIGITS, COUNTRY_CODE = 7, 3  # a phone number's fewest digits; a country code's most


def spec_text(node: Any) -> str:
    """The text and numbers a spec shows, one per line; formulas ("=SUM(B2:B9)") are not shown, and a percent
    column's fractions are shown as their percents."""
    if isinstance(node, dict):
        fields = cast(dict[str, Any], node)
        columns, rows = fields.get("columns"), fields.get("rows")
        if isinstance(columns, list) and isinstance(rows, list):
            percent = {
                i
                for i, c in enumerate(cast(list[Any], columns))
                if isinstance(c, dict) and cast(dict[str, Any], c).get("type") == "percent"
            }
            fields = {**fields, "rows": [_percents(row, percent) for row in cast(list[Any], rows)]}
        return "\n".join(spec_text(v) for k, v in fields.items() if k not in NOT_SHOWN)
    if isinstance(node, list):
        return "\n".join(spec_text(item) for item in cast(list[Any], node))
    if isinstance(node, bool):
        return ""
    if isinstance(node, int | float):
        return str(int(node)) if isinstance(node, int) or node.is_integer() else str(node)
    return "" if not isinstance(node, str) or node.startswith("=") else node


def _percents(row: Any, columns: set[int]) -> Any:
    if not isinstance(row, list):
        return row
    cells = cast(list[Any], row)
    return [
        round(v * 100, 10) if i in columns and isinstance(v, int | float) and not isinstance(v, bool) else v
        for i, v in enumerate(cells)
    ]


def _unglued(text: str) -> str:
    return re.sub(r"(?<=\d)(?=[^\W\d_])|(?<=[^\W\d_])(?=\d)", " ", text)  # 500mg -> 500 mg


def _numbers(token: str, number_words: dict[str, str]) -> list[str]:
    return [t for t in normalised(_unglued(token), number_words).split() if NUMBER.fullmatch(t)]


def _digits(token: str, number_words: dict[str, str]) -> str | None:
    """The digits of a token of several numbers (a phone number), however they are grouped: 050-123-4567 ->
    501234567; None for a token of one number or none."""
    if len(_numbers(token, number_words)) < 2:
        return None
    return normalised(re.sub(r"\D", "", token), number_words)


def _shown(token: str) -> str:
    return re.sub(r"^[^\w+]+|[^\w%]+$", "", token)


def _runs(line: str) -> Iterator[tuple[str, str | None]]:
    """Each token of `line` with the digits of the run of digit groups it is in ("050 123 4567"), None outside one."""
    tokens = line.split()
    i = 0
    while i < len(tokens):
        j = i
        while j < len(tokens) and GROUP.fullmatch(_shown(tokens[j])):
            j += 1
        if j - i >= 2:
            digits = normalised(re.sub(r"\D", "", "".join(tokens[i:j])), {})
            yield from ((token, digits) for token in tokens[i:j])
            i = j
        else:
            yield tokens[i], None
            i += 1


def _same_phone(digits: str | None, phones: Collection[str]) -> bool:
    """`digits` are a phone number of `phones`, perhaps with or without its country code."""
    if digits is None or len(digits) < PHONE_DIGITS:
        return False
    return any(
        digits == p or (abs(len(digits) - len(p)) <= COUNTRY_CODE and (digits.endswith(p) or p.endswith(digits)))
        for p in phones
    )


def unsupported(
    output: str,
    given: str,
    labels: Collection[str],
    number_words: dict[str, str],
    limit: int,
    *,
    months: Mapping[str, str] | None = None,
    pm: Collection[str] | None = None,
    small: int = SMALL_COUNT,
    year_window: int = YEAR_WINDOW,
    this_year: int | None = None,
) -> list[str]:
    """Up to `limit` numbers of `output`, as written there, that `given` does not hold."""
    marked = f" {normalised(output, number_words)} "
    if any(f" {normalised(label, number_words)} " in marked for label in labels if label.strip()):
        return []
    month_of = {normalised(k, {}): v for k, v in (MONTH_WORDS if months is None else months).items()}
    afternoon = {normalised(w, {}) for w in (PM_WORDS if pm is None else pm)}
    known: set[str] = set()
    phones: set[str] = set()
    dated = False
    for line in given.splitlines():
        words = normalised(_unglued(line), number_words).split()
        known.update(w for w in words if NUMBER.fullmatch(w))
        for i, word in enumerate(words):
            month = month_of.get(f"{word} {words[i + 1]}" if i + 1 < len(words) else "") or month_of.get(word)
            if month and any(NUMBER.fullmatch(w) for w in words[max(0, i - 2) : i] + words[i + 1 : i + 4]):
                known.add(month)
                dated = True
            if word in afternoon:
                known.update(str(int(w) + 12) for w in words[max(0, i - 2) : i] if w.isdigit() and 1 <= int(w) < 12)
        for token, run in _runs(line):
            phones.update(d for d in (run, _digits(token, number_words), *_numbers(token, number_words)) if d)
    phones = {p for p in phones if len(p) >= PHONE_DIGITS and p.isdigit()}
    years = [int(n) for n in known if n.isdigit() and int(n) in YEARS]
    if dated:
        years.append(this_year or date.today().year)

    def checked(n: str) -> bool:
        if not n.isdigit():
            return True
        return int(n) > small and not (int(n) in YEARS and any(abs(int(n) - y) <= year_window for y in years))

    sums, starts = [0.0], set[float]()  # the running total of the numbers that passed; where a total may start

    def total(n: str) -> bool:
        return round(sums[-1] - float(n), 6) in starts

    found: list[str] = []
    for line in output.splitlines():
        for token, run in _runs(line):
            numbers = [n for n in _numbers(token, number_words) if checked(n)]
            if not numbers:
                continue
            whole = _digits(token, number_words) or (numbers[0] if len(numbers) == 1 else None)
            if all(n in known or total(n) for n in numbers) or _same_phone(whole, phones) or _same_phone(run, phones):
                for n in numbers:
                    if len(sums) >= 2:
                        starts.add(round(sums[-2], 6))
                    sums.append(sums[-1] + float(n))
                continue
            shown = _shown(token)
            if shown not in found:
                found.append(shown)
            if len(found) == limit:
                return found
    return found
