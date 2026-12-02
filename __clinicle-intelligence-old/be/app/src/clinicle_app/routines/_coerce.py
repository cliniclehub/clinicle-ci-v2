"""JavaScript's coercions and number operations as the schedule code meets them on values read from JSON.

`Number(value)` and `String(value)` call an object's `toString`: a JSON object holding its own "toString" key has
none that can be called, so V8 throws "Cannot convert object to primitive value" (core/jsvalues.py, which other ports
use, reads every object as "[object Object]"). An array is joined without recursion, so arrays nested as deep as
MAX_NESTING read as V8 reads them; deeper, V8 runs out of stack at a depth that depends on the stack it was called with,
so the answer is not known here (TooDeep). Arithmetic is on doubles, as in JavaScript: Math.floor and Math.ceil pass NaN
and the infinities through, and a division by zero is an infinity or NaN, never an exception.
"""

from __future__ import annotations

import math
from collections.abc import Mapping
from typing import Final, cast

from ..core.jscompat import UNDEFINED, is_js_number, js_len, js_to_string
from ..core.jsvalues import JsTypeError, js_to_number

NAN: Final = math.nan
INFINITY: Final = math.inf
# Arrays nested this deep are joined as V8 joins them. V8 itself throws RangeError "Maximum call stack size exceeded"
# (which parseSchedule reports as its message) somewhere past about 2,800 levels, as deep as its stack then allows.
MAX_NESTING: Final = 1_000


class TooDeep(RecursionError):
    """Arrays nested past MAX_NESTING: whether V8 joins them or runs out of stack is not known here."""


def to_primitive(value: object) -> object:
    """ToPrimitive for a value read from JSON: an object is "[object Object]" unless it holds its own "toString" (then
    V8 throws), an array the join of its items' String()."""
    if isinstance(value, Mapping):
        if "toString" in value:
            raise JsTypeError("Cannot convert object to primitive value")
        return "[object Object]"
    if isinstance(value, list):
        return _join(cast(list[object], value))
    return value


def _join(items: list[object]) -> str:
    """`items.join(",")`, an item that is an array joined in its place, depth first and in order as V8 does (so the
    first object that cannot be converted throws), with a stack of its own rather than recursion."""
    # Each level: its items, the index of the next one, and the texts joined so far.
    levels: list[tuple[list[object], list[int], list[str]]] = [(items, [0], [])]
    while True:
        values, next_index, texts = levels[-1]
        if next_index[0] == len(values):
            levels.pop()
            joined = ",".join(texts)
            if not levels:
                return joined
            levels[-1][2].append(joined)
            continue
        item = values[next_index[0]]
        next_index[0] += 1
        if isinstance(item, list):
            if len(levels) >= MAX_NESTING:
                raise TooDeep(f"arrays nested deeper than {MAX_NESTING}")
            levels.append((cast(list[object], item), [0], []))
        else:
            texts.append("" if item is None or item is UNDEFINED else js_to_string(to_primitive(item)))


def js_string(value: object) -> str:
    """`String(value)`."""
    return js_to_string(to_primitive(value))


def js_number(value: object) -> float:
    """`Number(value)`."""
    return js_to_number(to_primitive(value))


def compared(value: object) -> float:
    """The other side of a comparison with a number: `n < value` compares n with Number(value), since only two strings
    compare as text."""
    return js_number(value)


def number_or_null(value: object) -> float:
    """A field the TypeScript types as a number, which may also be null or missing, as an operand: null is 0 and
    undefined NaN. Anything else is outside what the port reproduces."""
    if value is None:
        return 0.0
    if value is UNDEFINED:
        return NAN
    if is_js_number(value):
        return float(cast(float, value))
    raise TypeError(f"expected a number, null or nothing, not {type(value).__name__}")


def js_floor(value: float) -> float:
    return float(math.floor(value)) if math.isfinite(value) else value


def js_ceil(value: float) -> float:
    return float(math.ceil(value)) if math.isfinite(value) else value


def js_divide(left: float, right: float) -> float:
    """`left / right` on doubles: by zero, an infinity signed as both operands say, or NaN for 0 / 0."""
    if right == 0:
        if left == 0 or math.isnan(left):
            return NAN
        return math.copysign(INFINITY, left) * math.copysign(1.0, right)
    return left / right


def prop(value: object, key: str) -> object:
    """`value?.[key]` for a key Object.prototype does not hold: an object's own value, else undefined."""
    if isinstance(value, Mapping):
        return cast(Mapping[str, object], value).get(key, UNDEFINED)
    if key == "length" and isinstance(value, str | list):
        return js_len(value) if isinstance(value, str) else len(cast(list[object], value))
    return UNDEFINED


def spread(value: object, what: str) -> list[object]:
    """`[...value]`: an array's items, a string's code points; V8's TypeError for anything else."""
    if isinstance(value, list):
        return list(cast(list[object], value))
    if isinstance(value, str):
        return list(value)
    raise JsTypeError(f"{what} is not iterable")


def object_spread(value: object) -> dict[str, object]:
    """`{...value}`: an object's own keys, a string's or an array's indexes; nothing from a number or a boolean."""
    if isinstance(value, Mapping):
        return dict(cast(Mapping[str, object], value))
    if isinstance(value, str):
        return {str(index): char for index, char in enumerate(_utf16_units(value))}
    if isinstance(value, list):
        return {str(index): item for index, item in enumerate(cast(list[object], value))}
    return {}


def _utf16_units(text: str) -> list[str]:
    units = text.encode("utf-16-le", "surrogatepass")
    return [units[index : index + 2].decode("utf-16-le", "surrogatepass") for index in range(0, len(units), 2)]
