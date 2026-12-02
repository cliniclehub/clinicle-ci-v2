"""JavaScript semantics the Node server's data and prompts depend on, reproduced exactly.

Every limit, hash and stored file the Node server writes was computed with JavaScript's rules: `JSON.stringify` bytes,
UTF-16 string lengths, `Math.round`, `Date.prototype.toISOString`. Python's own rules differ in each (see section 3.1
of devops/docs/system_docs/python-backend-migration-analysis.md), so ported code uses these helpers instead.
`tests/unit/test_jscompat.py` checks them against goldens that Node itself produced.
"""

from __future__ import annotations

import json
import math
import re
from collections.abc import Iterator, Mapping, Sequence
from json.encoder import encode_basestring as _encode_basestring
from typing import Final, cast

from . import jscase
from .nodetables import jscasetable

__all__ = [
    "JS_WHITESPACE",
    "UNDEFINED",
    "JsonSyntaxError",
    "civil_from_days",
    "days_from_civil",
    "iso_ms",
    "js_has_whitespace",
    "js_includes",
    "js_is_integer",
    "js_is_safe_integer",
    "js_json_dumps",
    "js_json_loads",
    "js_keys",
    "js_len",
    "js_number",
    "js_parse_int",
    "js_round",
    "js_slice",
    "js_string_to_number",
    "js_trim",
    "js_trim_end",
    "js_utf8",
    "utf8_decode",
    "utf16_units",
]


class _Undefined:
    """JavaScript's `undefined`: an object key holding it is left out, an array slot holding it prints `null`."""

    _instance: _Undefined | None = None

    def __new__(cls) -> _Undefined:
        if cls._instance is None:
            cls._instance = super().__new__(cls)
        return cls._instance

    def __repr__(self) -> str:
        return "UNDEFINED"

    def __bool__(self) -> bool:
        return False


UNDEFINED: Final = _Undefined()


class JsFunction:
    """A built-in function a lookup reached through Object.prototype (`table["constructor"]`): JSON leaves it out, as it
    does undefined, and String() prints its native source."""

    __slots__ = ("name",)

    def __init__(self, name: str) -> None:
        self.name = name

    def __repr__(self) -> str:
        return f"JsFunction({self.name})"

    def __eq__(self, other: object) -> bool:
        return isinstance(other, JsFunction) and other.name == self.name

    def __hash__(self) -> int:
        return hash(("JsFunction", self.name))


_MAX_SAFE_INTEGER: Final = 2**53 - 1
# A canonical array index ("0", "1", \u2026 "4294967294"): JavaScript lists these keys first, in numeric order.
_ARRAY_INDEX: Final = re.compile(r"(?:0|[1-9][0-9]{0,9})")
_MAX_ARRAY_INDEX: Final = 2**32 - 2
_LONE_SURROGATE: Final = re.compile("[\ud800-\udfff]")


def js_number(value: float | int, *, for_json: bool = False) -> str:
    """`Number.prototype.toString()` (radix 10), or `JSON.stringify` of a number when `for_json` is set.

    JSON prints `null` for NaN and the infinities; `toString` prints `NaN` and `Infinity`.
    """
    kind = type(value)
    if kind is int and -_MAX_SAFE_INTEGER <= value <= _MAX_SAFE_INTEGER:
        return str(value)
    if kind is float and value != 0 and -math.inf < value < math.inf:
        # repr writes the same shortest digits, and where it writes no exponent JavaScript writes none either.
        text = repr(value)
        if "e" not in text:
            return text[:-2] if text.endswith(".0") else text
    return _number_text(value, for_json)


def _number_text(value: float | int, for_json: bool) -> str:
    if isinstance(value, bool):
        raise TypeError("a bool is not a number here; JavaScript would print true or false")
    if isinstance(value, int):
        if abs(value) <= _MAX_SAFE_INTEGER:
            return str(value)
        value = _int_to_double(value)
    if math.isnan(value):
        return "null" if for_json else "NaN"
    if math.isinf(value):
        return "null" if for_json else ("Infinity" if value > 0 else "-Infinity")
    if value == 0:
        return "0"  # -0 too
    if value < 0:
        return "-" + js_number(-value)
    digits, point = _shortest_digits(value)
    return _format_number(digits, point)


def _int_to_double(value: int) -> float:
    """The double JavaScript holds for an integer: the nearest one, or an infinity past the largest."""
    try:
        return float(value)
    except OverflowError:
        return math.inf if value > 0 else -math.inf


def _shortest_digits(value: float) -> tuple[str, int]:
    """The shortest round-trip digits of a positive finite float, and n with value = 0.digits * 10**n.

    Python's repr and JavaScript's Number::toString both pick the shortest digit string that reads back to the same
    double, so the digits agree; only the layout around them differs.
    """
    text = repr(value)
    mantissa, _, exponent_text = text.partition("e")
    exponent = int(exponent_text) if exponent_text else 0
    whole, _, fraction = mantissa.partition(".")
    digits = (whole + fraction).lstrip("0")
    point = len(whole) + exponent - (len(whole + fraction) - len((whole + fraction).lstrip("0")))
    digits = digits.rstrip("0")
    return digits, point


def _format_number(digits: str, point: int) -> str:
    """ECMAScript Number::toString's layout of k digits whose decimal point sits after `point` of them."""
    k = len(digits)
    if k <= point <= 21:
        return digits + "0" * (point - k)
    if 0 < point <= 21:
        return digits[:point] + "." + digits[point:]
    if -6 < point <= 0:
        return "0." + "0" * (-point) + digits
    exponent = point - 1
    sign = "+" if exponent >= 0 else "-"
    head = digits if k == 1 else digits[0] + "." + digits[1:]
    return f"{head}e{sign}{abs(exponent)}"


def _merge_surrogate_pairs(text: str) -> str:
    """A high and a low surrogate stored as two code points become the one character JavaScript sees."""
    if not _LONE_SURROGATE.search(text):
        return text
    return text.encode("utf-16-le", "surrogatepass").decode("utf-16-le", "surrogatepass")


def merge_surrogate_pairs(text: str) -> str:
    """`text` as JavaScript sees it after building it from pieces: a lone high surrogate that ends up next to a lone
    low one is one character there (a JS string is UTF-16 units), so it is one here."""
    return _merge_surrogate_pairs(text)


def _json_string(text: str) -> str:
    # json's ensure_ascii=False encoder escapes exactly what JSON.stringify escapes: quote, backslash and C0 controls
    # (\b \t \n \f \r by name, the rest as lowercase \u00xx). JSON.stringify also escapes a lone surrogate as lowercase
    # \udxxx, and an ASCII text holds none.
    if text.isascii():
        return _encode_basestring(text)
    encoded = _encode_basestring(_merge_surrogate_pairs(text))
    return _LONE_SURROGATE.sub(lambda match: f"\\u{ord(match.group()):04x}", encoded)


_KEY_ORDERS: Final[dict[tuple[str, ...], tuple[str, ...]]] = {}
_KEY_ORDERS_MAX: Final = 4096


def _ordered_keys(mapping: Mapping[str, object]) -> tuple[str, ...]:
    shape = tuple(mapping)
    known = _KEY_ORDERS.get(shape)
    if known is None:
        known = tuple(key for key, _ in _ordered_items(mapping))
        if len(_KEY_ORDERS) < _KEY_ORDERS_MAX:
            _KEY_ORDERS[shape] = known
    return known


def _ordered_items(mapping: Mapping[str, object]) -> list[tuple[str, object]]:
    """JavaScript's own-property order: array-index keys ascending, then the rest in insertion order."""
    indexes: list[tuple[int, str, object]] = []
    others: list[tuple[str, object]] = []
    for key, value in mapping.items():
        if not isinstance(key, str):  # pyright: ignore[reportUnnecessaryIsInstance]
            raise TypeError(f"object keys must be strings, got {type(key).__name__}")
        if _ARRAY_INDEX.fullmatch(key) and int(key) <= _MAX_ARRAY_INDEX:
            indexes.append((int(key), key, value))
        else:
            others.append((key, value))
    indexes.sort(key=lambda item: item[0])
    return [(key, value) for _, key, value in indexes] + others


def js_keys(mapping: Mapping[str, object]) -> list[str]:
    """`Object.keys` and `for in` order of an object read from JSON: array indexes ascending, then insertion order."""
    return list(_ordered_keys(mapping))


def js_key_order(mapping: Mapping[str, object]) -> tuple[str, ...]:
    """js_keys(mapping), shared by every mapping of the same keys in the same insertion order."""
    return _ordered_keys(mapping)


class JsonSyntaxError(ValueError):
    """What `JSON.parse` throws a SyntaxError for."""


_MAX_SAFE_INT_DIGITS: Final = 16


def _js_json_int(text: str) -> int | float:
    # Every JSON number is a double in JavaScript. Small integers stay ints here so they print and compare the same.
    if len(text.lstrip("-")) < _MAX_SAFE_INT_DIGITS:
        return int(text)
    value = float(text)  # correctly rounded, and infinite past the double range, as JSON.parse
    return int(value) if math.isfinite(value) and abs(value) <= _MAX_SAFE_INTEGER else value


def _refuse_constant(name: str) -> object:
    raise JsonSyntaxError(f"{name} is not JSON")


_JS_DECODER: Final = json.JSONDecoder(parse_int=_js_json_int, parse_constant=_refuse_constant)
# _js_json_int is int for an integer of fewer than _MAX_SAFE_INT_DIGITS digits.
_SHORT_INT_DECODER: Final = json.JSONDecoder(parse_constant=_refuse_constant)
_DIGITS_AS_ZERO: Final = bytes(48 if 48 <= byte <= 57 else 32 for byte in range(256))
_LONG_DIGIT_RUN: Final = b"0" * _MAX_SAFE_INT_DIGITS


def has_long_digit_run(data: bytes) -> bool:
    """Whether `data` holds _MAX_SAFE_INT_DIGITS ASCII digits in a row (UTF-8 decoding keeps every run as it is)."""
    return _LONG_DIGIT_RUN in data.translate(_DIGITS_AS_ZERO)


def _js_json_int_signed(text: str) -> int | float:
    return -0.0 if text == "-0" else _js_json_int(text)


_SIGNED_DECODER: Final = json.JSONDecoder(parse_int=_js_json_int_signed, parse_constant=_refuse_constant)


def js_json_loads(text: str, *, negative_zero: bool = False, short_integers: bool = False) -> object:
    """`JSON.parse(text)` without a reviver: refuses NaN and Infinity, reads every number as JavaScript does.
    `short_integers`: the caller found no long digit run in the bytes `text` was decoded from (has_long_digit_run).

    Differs in one way: nesting deeper than CPython's C recursion limit lets its json module go (about 10,000 levels
    on 3.13, less the depth it is called at; `sys.setrecursionlimit` does not change it) is refused, where V8 reads it.
    What it returns may nest that deep: a caller must not walk it by recursion, under Python's own limit of 1,000.

    The literal `-0` is read as the int 0 (JSON prints both as 0), unless `negative_zero` is set: then it is -0.0, as
    JSON.parse reads it, for a caller that hands the number on where -0 can be told from 0.
    """
    if text.startswith("\ufeff"):
        return _js_json_loads_bom(text, negative_zero)
    if negative_zero:
        decoder = _SIGNED_DECODER
    else:
        short = short_integers or len(text) < _MAX_SAFE_INT_DIGITS
        if not short:
            short = not has_long_digit_run(text.encode("utf-8", "surrogatepass"))
        decoder = _SHORT_INT_DECODER if short else _JS_DECODER
    try:
        return decoder.decode(text)
    except RecursionError as error:
        raise JsonSyntaxError("nested too deeply") from error
    except ValueError as error:  # JSONDecodeError is one
        raise JsonSyntaxError(str(error)) from error


def _js_json_loads_bom(text: str, negative_zero: bool) -> object:
    try:
        parse_int = _js_json_int_signed if negative_zero else _js_json_int
        return json.loads(text, parse_int=parse_int, parse_constant=_refuse_constant)
    except RecursionError as error:
        raise JsonSyntaxError("nested too deeply") from error
    except ValueError as error:  # JSONDecodeError is one
        raise JsonSyntaxError(str(error)) from error


# ECMAScript WhiteSpace and LineTerminator: what /\s/ matches and String.prototype.trim removes.
JS_WHITESPACE: Final = (
    "\t\n\v\f\r \u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a"
    "\u2028\u2029\u202f\u205f\u3000\ufeff"
)
_JS_WHITESPACE_SET: Final = frozenset(JS_WHITESPACE)


def js_trim(text: str) -> str:
    return text.strip(JS_WHITESPACE)


def js_trim_end(text: str) -> str:
    """`String.prototype.trimEnd`: JavaScript's whitespace and line terminators only. Python's `rstrip()` differs: it
    also strips U+001C to U+001F and U+0085, and keeps U+FEFF."""
    return text.rstrip(JS_WHITESPACE)


def js_has_whitespace(text: str) -> bool:
    """`/\\s/.test(text)`."""
    return any(char in _JS_WHITESPACE_SET for char in text)


_DECIMAL_LITERAL: Final = re.compile(r"[+-]?(?:(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)(?:[eE][+-]?[0-9]+)?|Infinity)")
_RADIX_LITERAL: Final = re.compile(r"0(?:[xX][0-9a-fA-F]+|[oO][0-7]+|[bB][01]+)")
_RADIX_BASE: Final = {"x": 16, "o": 8, "b": 2}


def js_string_to_number(text: str) -> float:
    """`Number(text)` for a string: whitespace trimmed, empty is 0, hex/octal/binary unsigned, anything else NaN."""
    trimmed = js_trim(text)
    if not trimmed:
        return 0.0
    if _RADIX_LITERAL.fullmatch(trimmed):
        return float(int(trimmed[2:], _RADIX_BASE[trimmed[1].lower()]))
    if _DECIMAL_LITERAL.fullmatch(trimmed):
        return float(trimmed)
    return math.nan


_PARSE_INT: Final = re.compile(r"([+-]?)([0-9]+)")


def js_parse_int(text: str) -> float:
    """`parseInt(text, 10)`: leading whitespace skipped, an optional sign, then the longest run of ASCII digits (what
    follows is ignored); NaN with no digit. The digits are read as V8 reads them, correctly rounded to a double, so a
    long numeral is not an exact integer here either."""
    match = _PARSE_INT.match(text.lstrip(JS_WHITESPACE))
    if match is None:
        return math.nan
    value = float(match.group(2))
    return -value if match.group(1) == "-" else value


_REPLACEMENT: Final = chr(0xFFFD)


def js_utf8(text: str) -> bytes:
    """The UTF-8 bytes Node makes of a JavaScript string (`Buffer.from(text)`, what `createHash().update(text)` and
    `TextEncoder` encode): a surrogate pair is its one character, a lone surrogate is U+FFFD (EF BF BD). Python's own
    `encode("utf-8")` refuses a lone surrogate, and `surrogatepass` writes it as ED xx xx."""
    merged = _merge_surrogate_pairs(text)
    return _LONE_SURROGATE.sub(_REPLACEMENT, merged).encode("utf-8")


def utf8_decode(data: bytes, *, strip_bom: bool) -> str:
    """UTF-8 with each bad sequence replaced by U+FFFD: `new TextDecoder()` (`strip_bom`, its default) or
    `buffer.toString("utf8")` / `readFileSync(path, "utf8")` (which keep a leading BOM)."""
    text = data.decode("utf-8", "replace")
    return text[1:] if strip_bom and text.startswith("\ufeff") else text


def days_from_civil(year: int, month: int, day: int) -> int:
    """Days from 1970-01-01 to a proleptic Gregorian date (H. Hinnant's algorithm), as `Date.UTC` counts them."""
    shifted_year = year - (1 if month <= 2 else 0)
    era = shifted_year // 400
    year_of_era = shifted_year - era * 400
    day_of_year = (153 * (month + (-3 if month > 2 else 9)) + 2) // 5 + day - 1
    day_of_era = year_of_era * 365 + year_of_era // 4 - year_of_era // 100 + day_of_year
    return era * 146_097 + day_of_era - 719_468


def is_js_number(value: object) -> bool:
    """`typeof value === "number"` for a value read from JSON (a bool is not one)."""
    return isinstance(value, int | float) and not isinstance(value, bool)


def js_is_integer(value: object) -> bool:
    """`Number.isInteger(value)`: a number (never a bool or a numeric string) that is finite and whole, 5.0 included."""
    if not is_js_number(value):
        return False
    number = cast(float, value)
    return math.isfinite(number) and number == math.floor(number)


def js_is_safe_integer(value: object) -> bool:
    """`Number.isSafeInteger(value)`: a whole number no further from 0 than 2**53 - 1."""
    return js_is_integer(value) and abs(cast(float, value)) <= _MAX_SAFE_INTEGER


def _lowered() -> dict[int, str]:
    out: dict[int, str] = {}
    for entry in jscasetable.LOWER.split():
        source, target = entry.split(":")
        out[int(source, 16)] = "".join(chr(int(code, 16)) for code in target.split("+"))
    return out


_LOWER: Final = _lowered()
_CAPITAL_SIGMA: Final = chr(0x3A3)


def js_lower(text: str) -> str:
    """`String.prototype.toLowerCase`, from Node's own tables (core/jscase.py), never Python's older ones. Without a
    capital sigma, whose form depends on its neighbours, every character changes on its own."""
    if text.isascii():
        return text.lower()
    if _CAPITAL_SIGMA in text:
        return jscase.to_lower(text)
    return text.translate(_LOWER)


def js_truthy(value: object) -> bool:
    """JavaScript truthiness: false for undefined, null, false, 0, NaN and ""; an empty object or array is true."""
    kind = type(value)
    if kind is str:
        return value != ""
    if kind is int:
        return value != 0
    if kind is dict or kind is list:
        return True
    if value is UNDEFINED or value is None or value is False:
        return False
    if isinstance(value, int | float) and not isinstance(value, bool):
        return value != 0 and not (isinstance(value, float) and math.isnan(value))
    if isinstance(value, str):
        return value != ""
    return True


def js_to_string(value: object) -> str:
    """`String(value)`: what a template literal or CSV cell prints for a value read from JSON."""
    if type(value) is str:
        return value
    if value is UNDEFINED:
        return "undefined"
    if value is None:
        return "null"
    if isinstance(value, JsFunction):
        return f"function {value.name}() {{ [native code] }}"
    if value is True:
        return "true"
    if value is False:
        return "false"
    if isinstance(value, int | float):
        return js_number(value)
    if isinstance(value, str):
        return value
    if isinstance(value, list):
        return js_join(cast(list[object], value), ",")
    return "[object Object]"


_END: Final = object()


def js_join(items: Sequence[object], separator: str) -> str:
    """`Array.prototype.join`: null and undefined print as empty, and an array inside as its own `join(",")`, without
    recursion however deeply arrays nest (a row read from JSON may nest thousands deep, which V8 prints)."""
    parts: list[str] = []
    levels: list[Iterator[object]] = [iter(items)]
    begun = [False]
    while levels:
        item = next(levels[-1], _END)
        if item is _END:
            levels.pop()
            begun.pop()
            continue
        if begun[-1]:
            parts.append(separator if len(levels) == 1 else ",")
        begun[-1] = True
        if isinstance(item, list):
            levels.append(iter(cast(list[object], item)))
            begun.append(False)
        elif item is not None and item is not UNDEFINED:
            parts.append(js_to_string(item))
    return "".join(parts)


def utf16_key(text: str) -> bytes:
    """A sort key that orders strings as JavaScript's `<` does: by UTF-16 code units."""
    if text.isascii():
        return text.encode("utf-16-be")
    return _merge_surrogate_pairs(text).encode("utf-16-be", "surrogatepass")


_ISO_DATE_TIME: Final = re.compile(
    r"^([+-][0-9]{6}|[0-9]{4})(?:-([0-9]{2})(?:-([0-9]{2}))?)?"
    r"(?:T([0-9]{2}):([0-9]{2})(?::([0-9]{2})(?:\.([0-9]+))?)?(Z|[+-][0-9]{2}:[0-9]{2})?)?\Z"
)


_ISO_STRING: Final = re.compile(r"([0-9]{4})-([0-9]{2})-([0-9]{2})T([0-9]{2}):([0-9]{2}):([0-9]{2})\.([0-9]{3})Z")


def js_date_parse(text: str) -> float:
    """`Date.parse(text)` for the ECMAScript date-time string format (what `toISOString` writes and its shorter
    forms); NaN for anything else.

    As V8: a date alone is UTC, a date and time without an offset is local time (TZ), a fraction keeps three digits,
    24:00 is the next midnight, and -000000 is refused. V8 also reads other shapes with an older, lenient parser
    ("Nov 24 2026"); this does not, so such a string gives NaN here.
    """
    exact = _ISO_STRING.fullmatch(text) if len(text) == 24 else None
    if exact is not None:
        year, month, day, hour, minute, second, millis = map(int, exact.groups())
        if 1 <= month <= 12 and 1 <= day <= 31 and hour < 24 and minute <= 59 and second <= 59:
            days = days_from_civil(year, month, 1) + day - 1
            return float((((days * 24 + hour) * 60 + minute) * 60 + second) * 1000 + millis)
    match = _ISO_DATE_TIME.search(text)
    if match is None:
        return math.nan
    year_text, month_text, day_text, hour_text, minute_text, second_text, fraction, offset = match.groups()
    if year_text == "-000000":
        return math.nan
    year = int(year_text)
    month = int(month_text) if month_text else 1
    day = int(day_text) if day_text else 1
    hour = int(hour_text) if hour_text else 0
    minute = int(minute_text) if minute_text else 0
    second = int(second_text) if second_text else 0
    millis = int((fraction or "")[:3].ljust(3, "0"))
    # V8 takes any day 1 to 31 in any month and lets it roll over (2026-02-30 is 2 March), as MakeDay does.
    if not (1 <= month <= 12 and 1 <= day <= 31):
        return math.nan
    if hour > 24 or minute > 59 or second > 59 or (hour == 24 and (minute or second or millis)):
        return math.nan
    days = days_from_civil(year, month, 1) + day - 1
    utc = (((days * 24 + hour) * 60 + minute) * 60 + second) * 1000 + millis
    if offset == "Z" or (hour_text is None and offset is None):
        result = utc
    elif offset is not None:
        sign = 1 if offset[0] == "+" else -1
        hours, minutes = int(offset[1:3]), int(offset[4:6])
        if hours > 23 or minutes > 59:
            return math.nan
        result = utc - sign * (hours * 60 + minutes) * 60_000
    else:
        result = utc - _local_offset_ms(utc)
    return float(result) if abs(result) <= _MAX_TIME_MS else math.nan


def _local_offset_ms(local_as_utc_ms: int) -> int:
    """The local time zone's offset at a wall-clock time, as V8 reads a date and time with no offset."""
    import time as _time

    seconds = local_as_utc_ms // 1000
    try:
        guess = _time.mktime((*_time.gmtime(seconds)[:8], -1))
    except (OverflowError, ValueError):
        return 0
    return int((seconds - guess) * 1000)


def js_json_dumps(value: object, indent: int | None = None) -> str | None:
    """`JSON.stringify(value, null, indent)`, byte for byte. None where JavaScript returns undefined."""
    gap = " " * min(indent, 10) if indent else ""
    return _serialize(value, gap, "") if gap else _compact(value)


def _compact(value: object) -> str | None:
    """`_serialize(value, "", "")`, with the plain JSON types first."""
    kind = type(value)
    if kind is str:
        return _json_string(cast(str, value))
    if kind is dict:
        mapping = cast(dict[str, object], value)
        parts: list[str] = []
        for key in _ordered_keys(mapping):
            rendered = _compact(mapping[key])
            if rendered is not None:
                parts.append(_json_string(key) + ":" + rendered)
        return "{" + ",".join(parts) + "}"
    if kind is list:
        items = [_compact(item) for item in cast(list[object], value)]
        return "[" + ",".join([item if item is not None else "null" for item in items]) + "]"
    if kind is int or kind is float:
        return js_number(cast(float, value), for_json=True)
    return _serialize(value, "", "")


def _serialize(value: object, gap: str, current: str) -> str | None:
    if value is UNDEFINED or isinstance(value, JsFunction):
        return None
    if value is None:
        return "null"
    if value is True:
        return "true"
    if value is False:
        return "false"
    if isinstance(value, int | float):
        return js_number(value, for_json=True)
    if isinstance(value, str):
        return _json_string(value)
    inner = current + gap
    if isinstance(value, Mapping):
        parts: list[str] = []
        for key, item in _ordered_items(cast(Mapping[str, object], value)):
            rendered = _serialize(item, gap, inner)
            if rendered is not None:
                parts.append(_json_string(key) + (": " if gap else ":") + rendered)
        return _wrap("{", "}", parts, gap, current, inner)
    if isinstance(value, Sequence) and not isinstance(value, bytes | bytearray):
        items = [_serialize(item, gap, inner) for item in cast(Sequence[object], value)]
        return _wrap("[", "]", [item if item is not None else "null" for item in items], gap, current, inner)
    raise TypeError(f"JSON.stringify has no rule for {type(value).__name__}")


def _wrap(start: str, end: str, parts: list[str], gap: str, current: str, inner: str) -> str:
    if not parts:
        return start + end
    if not gap:
        return start + ",".join(parts) + end
    return start + "\n" + inner + (",\n" + inner).join(parts) + "\n" + current + end


_ASTRAL: Final = re.compile("[\U00010000-\U0010ffff]")


def utf16_units(text: str) -> str:
    """`text` as a JavaScript string holds it, one character per UTF-16 unit: a character outside the BMP is its two
    surrogate halves. Indexing, slicing and searching this give JavaScript's indexes; `merge_surrogate_pairs` turns a
    piece back into a Python string."""
    merged = _merge_surrogate_pairs(text)
    if not _ASTRAL.search(merged):
        return merged
    return _ASTRAL.sub(lambda match: _halves(ord(match[0])), merged)


def _halves(code: int) -> str:
    rest = code - 0x10000
    return chr(0xD800 + (rest >> 10)) + chr(0xDC00 + (rest & 0x3FF))


def js_includes(text: str, search: str) -> bool:
    """`text.includes(search)`, by UTF-16 units: a lone surrogate is found in a pair it is half of."""
    if search in text:
        return True
    return bool(_LONE_SURROGATE.search(search)) and utf16_units(search) in utf16_units(text)


def js_len(text: str) -> int:
    """`text.length`: UTF-16 code units, so a character outside the BMP counts as 2."""
    if text.isascii():
        return len(text)
    return len(text.encode("utf-16-le", "surrogatepass")) // 2


def js_slice(text: str, start: int, end: int | None = None) -> str:
    """`text.slice(start, end)` in UTF-16 code units. Cutting through a pair leaves a lone surrogate, as in JS."""
    if text.isascii():
        return text[start:end]
    units = _merge_surrogate_pairs(text).encode("utf-16-le", "surrogatepass")
    length = len(units) // 2
    begin = _relative(start, length)
    finish = length if end is None else _relative(end, length)
    if finish <= begin:
        return ""
    return units[begin * 2 : finish * 2].decode("utf-16-le", "surrogatepass")


def _relative(index: int, length: int) -> int:
    return max(length + index, 0) if index < 0 else min(index, length)


def js_round(value: float) -> int:
    """`Math.round`: halves go up (towards +Infinity), unlike Python's round, which goes to the even neighbour."""
    if not math.isfinite(value):
        raise ValueError("Math.round of NaN or Infinity has no integer result")
    floor = math.floor(value)
    return floor + 1 if value - floor >= 0.5 else floor


_MS_PER_DAY: Final = 86_400_000
_MAX_TIME_MS: Final = 8.64e15


def iso_ms(epoch_ms: int) -> str:
    """`new Date(epoch_ms).toISOString()`: milliseconds and a `Z`; a year outside 0 to 9999 gets six signed digits."""
    if isinstance(epoch_ms, bool) or not isinstance(epoch_ms, int):  # pyright: ignore[reportUnnecessaryIsInstance]
        raise TypeError("epoch_ms must be a whole number of milliseconds")
    if abs(epoch_ms) > _MAX_TIME_MS:
        raise ValueError("Invalid time value")  # what toISOString throws
    days, ms_of_day = divmod(epoch_ms, _MS_PER_DAY)
    year, month, day = civil_from_days(days)
    hours, rest = divmod(ms_of_day, 3_600_000)
    minutes, rest = divmod(rest, 60_000)
    seconds, millis = divmod(rest, 1000)
    year_text = f"{year:04d}" if 0 <= year <= 9999 else ("+" if year > 0 else "-") + f"{abs(year):06d}"
    return f"{year_text}-{month:02d}-{day:02d}T{hours:02d}:{minutes:02d}:{seconds:02d}.{millis:03d}Z"


def civil_from_days(days: int) -> tuple[int, int, int]:
    """Proleptic Gregorian date of a day count from 1970-01-01 (H. Hinnant's algorithm), for any year."""
    shifted = days + 719_468
    era = shifted // 146_097
    day_of_era = shifted - era * 146_097
    year_of_era = (day_of_era - day_of_era // 1460 + day_of_era // 36_524 - day_of_era // 146_096) // 365
    day_of_year = day_of_era - (365 * year_of_era + year_of_era // 4 - year_of_era // 100)
    month_index = (5 * day_of_year + 2) // 153
    day = day_of_year - (153 * month_index + 2) // 5 + 1
    month = month_index + 3 if month_index < 10 else month_index - 9
    year = year_of_era + era * 400 + (1 if month <= 2 else 0)
    return year, month, day
