"""JavaScript's dynamic operators over values read from JSON: what `a + b`, `a - b`, `Math.max`, a property read, a Set
and `encodeURIComponent` do when a field holds something other than what the TypeScript type says.

The Node server reads its own files without validating every field, and its code then computes on whatever is there:
a string token count concatenates, a missing one is NaN, an object key can reach Object.prototype. A port that must
answer as Node does on such a file uses these, never Python's own operators.
"""

from __future__ import annotations

import math
from collections.abc import Hashable, Mapping
from typing import Final, cast

from .jscompat import UNDEFINED, JsFunction, js_join, js_len, js_string_to_number, js_to_string

__all__ = [
    "JsTypeError",
    "JsURIError",
    "decode_uri_component",
    "encode_uri_component",
    "js_add",
    "js_get",
    "js_math_max",
    "js_math_min",
    "js_to_number",
    "object_lookup",
    "same_value_zero_key",
]


class JsTypeError(TypeError):
    """Where the Node handler throws a TypeError on a corrupt row, so does the port, with V8's message; the route then
    answers what the Node server answers a handler that throws: 500 `{"error": <message>}`."""


class JsURIError(ValueError):
    """`decodeURIComponent` or `encodeURIComponent` refused its input, with V8's message."""

    def __init__(self) -> None:
        super().__init__("URI malformed")


# Object.prototype's own properties: what `table[key]` finds on an object literal that has no such key of its own.
_PROTOTYPE_FUNCTIONS: Final = frozenset({
    "__defineGetter__", "__defineSetter__", "hasOwnProperty", "__lookupGetter__", "__lookupSetter__", "isPrototypeOf",
    "propertyIsEnumerable", "toString", "valueOf", "toLocaleString",
})  # fmt: skip


def object_lookup(table: Mapping[str, object], key: str) -> object:
    """`table[key]` on a plain object: its own value, else what Object.prototype holds under that name."""
    if key in table:
        return table[key]
    if key == "__proto__":
        return {}  # Object.prototype itself, which JSON prints as {} and String() as [object Object]
    if key == "constructor":
        return JsFunction("Object")
    if key in _PROTOTYPE_FUNCTIONS:
        return JsFunction(key)
    return UNDEFINED


def js_get(value: object, key: str) -> object:
    """`value.key` for a value read from JSON. For a string or an array only `length` is read here: the ports read no
    method names off them."""
    if value is None or value is UNDEFINED:
        what = "null" if value is None else "undefined"
        raise JsTypeError(f"Cannot read properties of {what} (reading '{key}')")
    if isinstance(value, dict):
        return object_lookup(cast(Mapping[str, object], value), key)
    if key == "length":
        if isinstance(value, str):
            return js_len(value)
        if isinstance(value, list):
            return len(cast(list[object], value))
    return UNDEFINED


def _to_primitive(value: object) -> object:
    """ToPrimitive for `+`: an object, array or function becomes its String()."""
    if isinstance(value, dict | list | JsFunction):
        return js_to_string(cast(object, value))
    return value


def js_to_number(value: object) -> float:
    """`Number(value)` for a value read from JSON."""
    if type(value) is float or type(value) is int:
        return float(value)
    if value is UNDEFINED or isinstance(value, JsFunction):
        return math.nan
    if value is None or value is False:
        return 0.0
    if value is True:
        return 1.0
    if isinstance(value, int | float):
        return float(value)
    if isinstance(value, str):
        return js_string_to_number(value)
    if isinstance(value, list):
        return js_string_to_number(js_join(cast(list[object], value), ","))
    return math.nan


def js_add(left: object, right: object) -> object:
    """`left + right`: strings concatenate (an object or array as its String()), anything else adds as numbers."""
    if (type(left) is float or type(left) is int) and (type(right) is float or type(right) is int):
        return float(left) + float(right)
    a, b = _to_primitive(left), _to_primitive(right)
    if isinstance(a, str) or isinstance(b, str):
        return js_to_string(a) + js_to_string(b)
    return js_to_number(a) + js_to_number(b)


def js_math_max(*values: object) -> float:
    """`Math.max(...values)`: NaN if any is NaN, +0 above -0, -Infinity for none."""
    numbers = [js_to_number(value) for value in values]
    result = -math.inf
    for number in numbers:
        if math.isnan(number):
            return math.nan
        if number > result or (number == 0 and result == 0 and math.copysign(1, number) > 0):
            result = number
    return result


def js_math_min(*values: object) -> float:
    """`Math.min(...values)`: NaN if any is NaN, -0 below +0, Infinity for none."""
    numbers = [js_to_number(value) for value in values]
    result = math.inf
    for number in numbers:
        if math.isnan(number):
            return math.nan
        if number < result or (number == 0 and result == 0 and math.copysign(1, number) < 0):
            result = number
    return result


def same_value_zero_key(value: object) -> Hashable:
    """What a Set or Map compares (SameValueZero): primitives by value (NaN equal to NaN, -0 to +0, 1 not to true or
    "1"), objects and arrays by identity."""
    if value is UNDEFINED:
        return ("undefined",)
    if value is None:
        return ("null",)
    if isinstance(value, bool):
        return ("boolean", value)
    if isinstance(value, int | float):
        number = float(value)
        return ("number", "NaN" if math.isnan(number) else number + 0.0)
    if isinstance(value, str):
        return ("string", value)
    if isinstance(value, JsFunction):
        return ("function", value.name)
    return ("object", id(value))


_UNRESERVED_TEXT: Final = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_.!~*'()"
_UNRESERVED: Final = frozenset(_UNRESERVED_TEXT)


def encode_uri_component(value: object) -> str:
    """`encodeURIComponent(value)`: UTF-8, upper-case hex, a lone surrogate refused."""
    text = js_to_string(value)
    if not text.strip(_UNRESERVED_TEXT):
        return text
    out: list[str] = []
    index = 0
    while index < len(text):
        char = text[index]
        code = ord(char)
        if char in _UNRESERVED:
            out.append(char)
        else:
            if 0xD800 <= code <= 0xDBFF and index + 1 < len(text) and 0xDC00 <= ord(text[index + 1]) <= 0xDFFF:
                code = 0x10000 + ((code - 0xD800) << 10) + (ord(text[index + 1]) - 0xDC00)
                index += 1
            elif 0xD800 <= code <= 0xDFFF:
                raise JsURIError
            out.extend(f"%{byte:02X}" for byte in chr(code).encode("utf-8"))
        index += 1
    return "".join(out)


def _hex_byte(text: str, at: int) -> int:
    """The byte `%XX` at `at` writes; a % without two hex digits after it is malformed."""
    if at + 2 >= len(text):
        raise JsURIError
    pair = text[at + 1 : at + 3]
    if any(char not in "0123456789abcdefABCDEF" for char in pair):
        raise JsURIError
    return int(pair, 16)


def decode_uri_component(text: str) -> str:
    """`decodeURIComponent(text)`: every %XX sequence decoded as strict UTF-8 (no overlong forms, no surrogates), a
    malformed one refused; other characters kept as they are."""
    out: list[str] = []
    index = 0
    while index < len(text):
        char = text[index]
        if char != "%":
            out.append(char)
            index += 1
            continue
        lead = _hex_byte(text, index)
        index += 3
        if lead < 0x80:
            out.append(chr(lead))
            continue
        if lead & 0xE0 == 0xC0:
            count = 2
        elif lead & 0xF0 == 0xE0:
            count = 3
        elif lead & 0xF8 == 0xF0:
            count = 4
        else:
            raise JsURIError
        sequence = [lead]
        for _ in range(count - 1):
            if index >= len(text) or text[index] != "%":
                raise JsURIError
            byte = _hex_byte(text, index)
            if byte & 0xC0 != 0x80:
                raise JsURIError
            sequence.append(byte)
            index += 3
        try:
            out.append(bytes(sequence).decode("utf-8"))
        except UnicodeDecodeError as error:
            raise JsURIError from error
    return "".join(out)
