"""The two number formats an analytics answer prints (answers.ts): `new Intl.NumberFormat("en-US",
{ maximumFractionDigits: 2 })` and the same with `style: "percent", maximumFractionDigits: 1`, as ICU 79 formats them.

ICU rounds the shortest decimal that reads back as the double (the digits `repr` and Number::toString both pick), not
the double's exact binary value, and rounds halves away from zero ("halfExpand"): 1.005 prints 1.01, 0.125 prints 0.13.
A percent moves that decimal two places before rounding (0.0115 is 1.2%, never through a float multiplication). The
integer part is grouped by thousands with commas, trailing fraction zeros are dropped, a negative value keeps its sign
even when it rounds to zero (-0.001 prints -0, and so does -0), NaN prints NaN and the infinities ∞ and -∞.
"""

from __future__ import annotations

import math
from decimal import Decimal
from typing import Final

_INFINITY: Final = "\U0000221e"


def _rounded(value: float, fraction: int, shift: int) -> tuple[str, str]:
    """The integer and fraction digits of |value| * 10**shift rounded half up to `fraction` digits."""
    _, digits, exponent = Decimal(repr(abs(value))).as_tuple()
    whole = int("".join(str(digit) for digit in digits) or "0")
    places = int(exponent) + shift + fraction
    if places >= 0:
        scaled = whole * 10**places
    else:
        unit = 10**-places
        scaled, rest = divmod(whole, unit)
        if 2 * rest >= unit:
            scaled += 1
    integer, part = divmod(scaled, 10**fraction)
    return str(integer), str(part).rjust(fraction, "0").rstrip("0") if fraction else ""


def _grouped(integer: str) -> str:
    head = len(integer) % 3 or 3
    groups = [integer[:head]] + [integer[at : at + 3] for at in range(head, len(integer), 3)]
    return ",".join(groups)


def _format(value: float, fraction: int, shift: int, suffix: str) -> str:
    if math.isnan(value):
        return f"NaN{suffix}"
    sign = "-" if math.copysign(1.0, value) < 0 else ""
    if math.isinf(value):
        return f"{sign}{_INFINITY}{suffix}"
    integer, part = _rounded(value, fraction, shift)
    return f"{sign}{_grouped(integer)}{'.' + part if part else ''}{suffix}"


def format_number(value: float) -> str:
    """`number.format(value)` in answers.ts."""
    return _format(float(value), 2, 0, "")


def format_percent(value: float) -> str:
    """`percent.format(value)` in answers.ts."""
    return _format(float(value), 1, 2, "%")
