# pyright: reportUnknownMemberType=false, reportUnknownVariableType=false, reportUnknownArgumentType=false
"""The documents' design system: colour roles, page geometry and text fitting (docx and pdf).

Colour roles come from `themes.roles`, shared with the slides.
"""

import re
from typing import Any

from .themes import roles as roles  # one helper for slides and documents

POSITIVE, NEGATIVE = "#15803D", "#B91C1C"
WORDS = {  # fixed words, (English, Arabic)
    "page": ("Page {} of {}", "صفحة {} من {}"),
    "summary": ("Key points", "أبرز النقاط"),
    # the labels the skills give example figures; a file that shows one is not fact-checked (facts.py)
    "example_figures": ("Example figures", "أرقام توضيحية"),
    "example_data": ("Example data", "بيانات توضيحية"),
}


def merged_words(overrides: dict[str, dict[str, str]]) -> dict[str, tuple[str, str]]:
    """`WORDS` with the installation's wording per language (`{"en": {key: text}, "ar": {...}}`)."""
    return {
        key: (overrides.get("en", {}).get(key, en), overrides.get("ar", {}).get(key, ar))
        for key, (en, ar) in WORDS.items()
    }


def delta_colour(delta: str, good: bool | None = None) -> str | None:
    """Green for good news, red for bad; by default a rise ("+6%") is good and a fall ("-3%") bad.
    None when the sign is missing and `good` is not given."""
    sign = delta.strip()[:1]
    rises = True if sign == "+" else False if sign and sign in "-−" else None
    if good is None:
        good = rises
    return None if good is None else POSITIVE if good else NEGATIVE


def delta_arrow(delta: str) -> str:
    """The arrow of a change's sign ("+6%" up, "-2%" down), whether the change is good or not; none without a sign."""
    return {"+": "▲ ", "-": "▼ ", "−": "▼ "}.get(delta.strip()[:1], "")


# --- geometry (A4; the same in docx and pdf) ---------------------------------------------------

CM = 72 / 2.54  # pt
PAGE_W_CM, PAGE_H_CM, MARGIN_CM = 21.0, 29.7, 2.0
TEXT_WIDTH_CM = PAGE_W_CM - 2 * MARGIN_CM
COVER_BAND_CM = round(PAGE_H_CM * 0.4, 1)  # the primary block on top of the cover
COVER_SIDE_CM, COVER_META_CM = MARGIN_CM + 0.4, 25.2  # cover text inset; author line from the top
COVER_TITLE_PT, COVER_TITLE_LINES = 32, 3
COVER_WIDTH_PT = (PAGE_W_CM - 2 * COVER_SIDE_CM) * CM  # the cover text box
STAT_VALUE_PT, STAT_GAP_CM, STAT_PAD_CM = 24, 0.4, 0.35
BAR_CM = 0.14  # the start-side bar of callouts and quotes


def stat_card_cm(cards: int) -> float:
    return (TEXT_WIDTH_CM - (cards - 1) * STAT_GAP_CM) / cards


def stat_inner_width_pt(cards: int) -> float:
    return (stat_card_cm(cards) - 2 * STAT_PAD_CM) * CM


# --- fitting: estimate the width of text, and step the size down when it does not fit -----------

CHAR_EM, SPACE_EM, STEP = 0.6, 0.3, 0.78  # generous averages for bold Latin, Arabic and digits


def text_width(text: str, size: float) -> float:
    """Estimated width in pt."""
    return sum(SPACE_EM if c == " " else CHAR_EM for c in text) * size


def lines(text: str, size: float, width: float) -> int:
    """Lines `text` takes at `size` in a box `width` pt wide, wrapping between words."""
    count, used, space = 1, 0.0, text_width(" ", size)
    for word in text.split():
        w = text_width(word, size)
        if used and used + space + w > width:
            count, used = count + 1, 0.0
        used += (space if used else 0) + w
        while used > width:  # a word longer than the line breaks (or overflows)
            count, used = count + 1, used - width
    return count


def fit(text: str, size: float, width: float, max_lines: int = 1) -> float:
    """`size`, or one or two steps smaller when the text would not fit."""
    for candidate in (size, size * STEP, size * STEP * STEP):
        if lines(text, candidate, width) <= max_lines:
            break
    return round(candidate, 1)


def stat_value_size(value: str, cards: int) -> float:
    return fit(value, STAT_VALUE_PT, stat_inner_width_pt(cards))


def cover_title_size(title: str) -> float:
    return fit(title, COVER_TITLE_PT, COVER_WIDTH_PT, COVER_TITLE_LINES)


# --- tables --------------------------------------------------------------------------------------

NUMBER = re.compile(r"^[-+−]?\d[\d,.]*\s?%?$")


def column_align(block: Any) -> list[str]:
    """The table's `align`, or end for the columns holding only numbers, start for the rest."""
    if block.align:
        return list(block.align)

    def numeric(i: int) -> bool:
        values = [row[i] for row in block.rows if row[i] not in (None, "")]
        return bool(values) and all(isinstance(v, int | float) or NUMBER.match(str(v).strip()) for v in values)

    return ["end" if numeric(i) else "start" for i in range(len(block.columns))]


PLAIN_NUMBER = re.compile(r"^(-?)([1-9][0-9]{3,8})(\.[0-9]+)?$")  # 4 to 9 digits: longer is a phone number or an ID
# A column of identifiers or years (file numbers, Hijri years, postcodes) by its header, in English or Arabic.
CODE_HEADER = re.compile(
    r"\b(id|nr|code|mrn|ref|reference|file|year|yr|postcode|postal|zip|phone|mobile|tel)\b"
    r"|\bno(\.|$)|\bnumber\b(?!\s+of\b)|رقم|سنة|رمز|كود|هاتف|جوال|ملف",
    re.IGNORECASE,
)


def format_numbers(block: Any) -> list[list[str]]:
    """The rows of a table as text; in the columns that are mostly numbers, plain numbers of 4 or more digits get
    thousands separators. Codes are left as they are: leading zeros, a plus, letters, a year (1900 to 2100), more
    than 9 digits, digits other than 0 to 9, and every value of a column whose header names an ID or a year."""

    def plain(v: Any) -> str:
        return "" if v is None else str(v)

    def numeric(i: int) -> bool:
        values = [plain(row[i]).strip() for row in block.rows if plain(row[i]).strip()]
        if CODE_HEADER.search(plain(block.columns[i])):
            return False
        return sum(bool(NUMBER.match(v)) for v in values) * 2 > len(values)

    def group(text: str) -> str:
        m = PLAIN_NUMBER.match(text.strip())
        if not m or (not m[3] and 1900 <= int(m[2]) <= 2100):
            return text
        return f"{m[1]}{int(m[2]):,}{m[3] or ''}"

    numbers = [numeric(i) for i in range(len(block.columns))]
    return [[group(plain(v)) if numbers[i] else plain(v) for i, v in enumerate(row)] for row in block.rows]
