"""The code the fast paths replaced, kept verbatim as the oracle test_fast_paths.py compares them with.

Copied from main (be/app/src/clinicle_app at 73cfa94f, before the fast paths); each function here calls only the others
here or code the fast paths left as it was. Never used by the app.
"""

from __future__ import annotations

import functools
import json
import math
import re
from collections.abc import Iterable, Mapping, Sequence
from typing import Final, cast

from clinicle_app.core.host import _SCRUB_CLOSE, _SCRUB_OPEN, SCRUB_BODY_MAX, SCRUB_TEXTS_MAX
from clinicle_app.core.jscompat import (
    _ARRAY_INDEX,
    _LONE_SURROGATE,
    _MAX_ARRAY_INDEX,
    _MAX_SAFE_INT_DIGITS,
    _MAX_SAFE_INTEGER,
    _MAX_TIME_MS,
    UNDEFINED,
    JsFunction,
    JsonSyntaxError,
    _local_offset_ms,
    _refuse_constant,
    days_from_civil,
    is_js_number,
    js_lower,
    js_string_to_number,
    js_trim,
)
from clinicle_app.core.jsvalues import JsTypeError, JsURIError, js_get, object_lookup, same_value_zero_key
from clinicle_app.core.redact import Held, identity
from clinicle_app.records.views import PRIVATE_ROUTINE
from clinicle_app.traces.build import _SOURCES, TurnNode, empty_totals
from clinicle_app.usage.prices import PriceList

Row = dict[str, object]


# be/app/src/clinicle_app/core/jscompat.py


def js_number(value: float | int, *, for_json: bool = False) -> str:
    """`Number.prototype.toString()` (radix 10), or `JSON.stringify` of a number when `for_json` is set.

    JSON prints `null` for NaN and the infinities; `toString` prints `NaN` and `Infinity`.
    """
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


def _json_string(text: str) -> str:
    merged = _merge_surrogate_pairs(text)
    # ensure_ascii=False escapes exactly what JSON.stringify escapes: quote, backslash and C0 controls (\b \t \n \f \r
    # by name, the rest as lowercase \u00xx). JSON.stringify also escapes a lone surrogate as lowercase \udxxx.
    encoded = json.dumps(merged, ensure_ascii=False)
    return _LONE_SURROGATE.sub(lambda match: f"\\u{ord(match.group()):04x}", encoded)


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
    return [key for key, _ in _ordered_items(mapping)]


def _js_json_int(text: str) -> int | float:
    # Every JSON number is a double in JavaScript. Small integers stay ints here so they print and compare the same.
    if len(text.lstrip("-")) < _MAX_SAFE_INT_DIGITS:
        return int(text)
    value = float(text)  # correctly rounded, and infinite past the double range, as JSON.parse
    return int(value) if math.isfinite(value) and abs(value) <= _MAX_SAFE_INTEGER else value


def _js_json_int_signed(text: str) -> int | float:
    return -0.0 if text == "-0" else _js_json_int(text)


def js_json_loads(text: str, *, negative_zero: bool = False) -> object:
    """`JSON.parse(text)` without a reviver: refuses NaN and Infinity, reads every number as JavaScript does.

    Differs in one way: nesting deeper than CPython's C recursion limit lets its json module go (about 10,000 levels
    on 3.13, less the depth it is called at; `sys.setrecursionlimit` does not change it) is refused, where V8 reads it.
    What it returns may nest that deep: a caller must not walk it by recursion, under Python's own limit of 1,000.

    The literal `-0` is read as the int 0 (JSON prints both as 0), unless `negative_zero` is set: then it is -0.0, as
    JSON.parse reads it, for a caller that hands the number on where -0 can be told from 0.
    """
    try:
        parse_int = _js_json_int_signed if negative_zero else _js_json_int
        return json.loads(text, parse_int=parse_int, parse_constant=_refuse_constant)
    except RecursionError as error:
        raise JsonSyntaxError("nested too deeply") from error
    except ValueError as error:  # JSONDecodeError is one
        raise JsonSyntaxError(str(error)) from error


def js_truthy(value: object) -> bool:
    """JavaScript truthiness: false for undefined, null, false, 0, NaN and ""; an empty object or array is true."""
    if value is UNDEFINED or value is None or value is False:
        return False
    if isinstance(value, int | float) and not isinstance(value, bool):
        return value != 0 and not (isinstance(value, float) and math.isnan(value))
    if isinstance(value, str):
        return value != ""
    return True


def js_to_string(value: object) -> str:
    """`String(value)`: what a template literal or CSV cell prints for a value read from JSON."""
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


def js_join(items: Sequence[object], separator: str) -> str:
    """`Array.prototype.join`: null and undefined print as empty."""
    return separator.join("" if item is None or item is UNDEFINED else js_to_string(item) for item in items)


def utf16_key(text: str) -> bytes:
    """A sort key that orders strings as JavaScript's `<` does: by UTF-16 code units."""
    return _merge_surrogate_pairs(text).encode("utf-16-be", "surrogatepass")


_ISO_DATE_TIME: Final = re.compile(
    r"^([+-][0-9]{6}|[0-9]{4})(?:-([0-9]{2})(?:-([0-9]{2}))?)?"
    r"(?:T([0-9]{2}):([0-9]{2})(?::([0-9]{2})(?:\.([0-9]+))?)?(Z|[+-][0-9]{2}:[0-9]{2})?)?\Z"
)


def js_date_parse(text: str) -> float:
    """`Date.parse(text)` for the ECMAScript date-time string format (what `toISOString` writes and its shorter
    forms); NaN for anything else.

    As V8: a date alone is UTC, a date and time without an offset is local time (TZ), a fraction keeps three digits,
    24:00 is the next midnight, and -000000 is refused. V8 also reads other shapes with an older, lenient parser
    ("Nov 24 2026"); this does not, so such a string gives NaN here.
    """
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


def js_json_dumps(value: object, indent: int | None = None) -> str | None:
    """`JSON.stringify(value, null, indent)`, byte for byte. None where JavaScript returns undefined."""
    gap = " " * min(indent, 10) if indent else ""
    return _serialize(value, gap, "")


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


def js_len(text: str) -> int:
    """`text.length`: UTF-16 code units, so a character outside the BMP counts as 2."""
    merged = _merge_surrogate_pairs(text)
    return len(merged) + sum(1 for char in merged if ord(char) > 0xFFFF)


def js_slice(text: str, start: int, end: int | None = None) -> str:
    """`text.slice(start, end)` in UTF-16 code units. Cutting through a pair leaves a lone surrogate, as in JS."""
    units = _merge_surrogate_pairs(text).encode("utf-16-le", "surrogatepass")
    length = len(units) // 2
    begin = _relative(start, length)
    finish = length if end is None else _relative(end, length)
    if finish <= begin:
        return ""
    return units[begin * 2 : finish * 2].decode("utf-16-le", "surrogatepass")


def _relative(index: int, length: int) -> int:
    return max(length + index, 0) if index < 0 else min(index, length)


def _int_to_double(value: int) -> float:
    """The double JavaScript holds for an integer: the nearest one, or an infinity past the largest."""
    try:
        return float(value)
    except OverflowError:
        return math.inf if value > 0 else -math.inf


# be/app/src/clinicle_app/core/jsvalues.py


def _to_primitive(value: object) -> object:
    """ToPrimitive for `+`: an object, array or function becomes its String()."""
    if isinstance(value, dict | list | JsFunction):
        return js_to_string(cast(object, value))
    return value


def js_to_number(value: object) -> float:
    """`Number(value)` for a value read from JSON."""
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


_UNRESERVED: Final = frozenset("ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_.!~*'()")


def encode_uri_component(value: object) -> str:
    """`encodeURIComponent(value)`: UTF-8, upper-case hex, a lone surrogate refused."""
    text = js_to_string(value)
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


# be/app/src/clinicle_app/core/redact.py


# JavaScript's \s (WhiteSpace and LineTerminator), for use inside a character class.
_WS: Final = "\\t\\n\\v\\f\\r \u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff"
_A: Final = re.ASCII
_AI: Final = re.ASCII | re.IGNORECASE

_REDACTION_MARKER: Final = re.compile("^\u00abredacted [0-9]+ chars\u00bb\\Z")


_KEY_PREFIXES: Final = [
    re.compile(pattern, _A)
    for pattern in (
        r"\bom[dg]_[A-Za-z0-9_-]{43}(?![A-Za-z0-9_-])",
        r"\bsk-(?:ant-|proj-|live-|test-)?[A-Za-z0-9_-]{16,}",
        r"\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}",
        r"\bxai-[A-Za-z0-9_-]{20,}",
        r"\bgsk_[A-Za-z0-9]{40,}",
        r"\bcsk-[A-Za-z0-9]{32,}",
        r"\bLLM\|\d{6,}\|[A-Za-z0-9_-]{16,}",
        r"\bhf_[A-Za-z0-9]{30,}",
        r"\bpypi-AgE[A-Za-z0-9_-]{82,}",
        r"\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}",
        r"\bgithub_pat_[A-Za-z0-9_]{20,}",
        r"\bgl(?:pat|dt|rtr?)-[A-Za-z0-9_-]{20,}(?:\.[A-Za-z0-9_-]+)*",
        r"\bxox[abposr]-[A-Za-z0-9-]{20,}",
        r"\bxapp-\d-[A-Za-z0-9-]{20,}",
        r"\b(?:AKIA|ASIA)[0-9A-Z]{16}\b",
        r"\bAIza[0-9A-Za-z_-]{30,}",
        r"\bnpm_[A-Za-z0-9]{20,}",
        r"\bntn_[A-Za-z0-9]{46}(?![A-Za-z0-9_-])",
        r"\bpplx-[A-Za-z0-9]{48}(?![A-Za-z0-9_-])",
        r"\bwhsec_[A-Za-z0-9_-]{20,}",
        r"\bSG\.[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{43}(?![A-Za-z0-9_-])",
        r"\bbak_[A-Za-z0-9_-]{20,}",
        r"\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b",
    )
]
_BEARER: Final = re.compile(rf"(\bBearer[{_WS}]+)([A-Za-z0-9._~+/=-]{{12,}})", _A)
_BASIC_AUTH: Final = re.compile(
    rf"(\bAuthorization[\"']?[{_WS}]*[:=][{_WS}]*[\"']?Basic[{_WS}]+)([A-Za-z0-9+/]{{4,}}={{0,2}})(?![A-Za-z0-9._~+/=-])",
    _AI,
)
_PEM_BLOCK: Final = re.compile(r"(-----BEGIN [A-Z ]*PRIVATE KEY-----)([\s\S]*?)(-----END [A-Z ]*PRIVATE KEY-----)", _A)
_KEY_VALUE: Final = re.compile(
    r"\b((?:[A-Za-z0-9_-]*_)?(?:api[_-]?key|apikey|secret|token|password|passwd|authorization|auth[_-]?token|access[_-]?key"
    rf"|private[_-]?key)s?)([\"']?[{_WS}]*[=:][{_WS}]*)([\"']?)([A-Za-z0-9._~+/=-]{{8,}})\3",
    _AI,
)
_KEY_SUFFIX_ASSIGNMENT: Final = re.compile(
    r"\b([A-Za-z][A-Za-z0-9_-]*[_-]key)s?(=)([\"']?)([A-Za-z0-9._~+/=-]+)\3", _AI
)
_SECRET_FLAG: Final = re.compile(
    rf"(--(?:token|password|passwd|api-key|apikey|secret|access-key|auth-token)(?:=|[{_WS}]+))([\"']?)(?!-)"
    r"([A-Za-z0-9._~+/=-]+)\2",
    _AI,
)
_URL_USERINFO: Final = re.compile(
    rf"(\b[a-z][a-z0-9+.-]*://[^{_WS}/:@'\"]+:)([^{_WS}/@'\"\u00ab\u00bb]+)(@)",
    _AI,
)


_SECRET_KEY_PARTS: Final = ("token", "secret", "password", "passwd", "apikey", "api_key", "authorization", "auth_token")
_KEYS_SUFFIX: Final = re.compile(r"(?:^|[_.-])keys?\Z")


def mask(value: str) -> str:
    return value if _REDACTION_MARKER.search(value) else f"\u00abredacted {js_len(value)} chars\u00bb"


def redact_secrets_in_text(text: str, held: Held = identity) -> str:
    if not text:
        return text
    # Held values first: a short one-time code is still a secret.
    out = held(text)
    if js_len(out) < 8:
        return out
    out = _PEM_BLOCK.sub(lambda m: f"{m.group(1)}\n{mask(js_trim(m.group(2)))}\n{m.group(3)}", out)
    for pattern in _KEY_PREFIXES:
        out = pattern.sub(lambda m: mask(m.group(0)), out)
    out = _BEARER.sub(lambda m: f"{m.group(1)}{mask(m.group(2))}", out)
    out = _BASIC_AUTH.sub(lambda m: f"{m.group(1)}{mask(m.group(2))}", out)
    out = _KEY_VALUE.sub(lambda m: f"{m.group(1)}{m.group(2)}{m.group(3)}{mask(m.group(4))}{m.group(3)}", out)
    out = _KEY_SUFFIX_ASSIGNMENT.sub(
        lambda m: f"{m.group(1)}{m.group(2)}{m.group(3)}{mask(m.group(4))}{m.group(3)}", out
    )
    out = _SECRET_FLAG.sub(lambda m: f"{m.group(1)}{m.group(2)}{mask(m.group(3))}{m.group(2)}", out)
    return _URL_USERINFO.sub(lambda m: f"{m.group(1)}{mask(m.group(2))}{m.group(3)}", out)


def is_secret_name(name: str) -> bool:
    """server/redact.ts isSecretName: a name whose value is a credential."""
    lower = name.lower()
    if lower in ("omb_gate_upstream", "omb_remote_mcp_server") or lower.startswith("omb_remote_mcp_config_"):
        return True
    if any(part in lower for part in _SECRET_KEY_PARTS):
        return True
    return bool(_KEYS_SUFFIX.search(lower))


def redact_secrets(value: object, held: Held = identity, depth: int = 0) -> object:
    """server/redact.ts redactSecrets: every string redacted, a credential-named field masked whole, to depth 12."""
    if isinstance(value, str):
        return redact_secrets_in_text(value, held)
    if depth > 12 or not isinstance(value, dict | list):
        return value
    if isinstance(value, list):
        out_list: list[object] = []
        for item in cast(list[object], value):
            if isinstance(item, dict):
                entry = cast(dict[str, object], item)
                name, entry_value = entry.get("name"), entry.get("value")
                if isinstance(name, str) and isinstance(entry_value, str):
                    # A non-secret name does not clear the value: it still gets the content pass.
                    replaced = mask(entry_value) if is_secret_name(name) else redact_secrets_in_text(entry_value, held)
                    out_list.append({key: (replaced if key == "value" else entry[key]) for key in js_keys(entry)})
                    continue
            out_list.append(redact_secrets(cast(object, item), held, depth + 1))
        return out_list
    source = cast(Mapping[str, object], value)
    out: dict[str, object] = {}
    for key in js_keys(source):
        child = source[key]
        if isinstance(child, str) and is_secret_name(key):
            out[key] = mask(child)
            continue
        out[key] = redact_secrets(child, held, depth + 1)
    return out


def texts_for_held_scrub(value: object, depth: int = 0) -> list[str]:
    """Every text `redact_secrets(value)` hands to the held-secret scrub, for the Node server to scrub in one call."""
    if isinstance(value, str):
        return [value] if value else []
    if depth > 12 or not isinstance(value, dict | list):
        return []
    found: list[str] = []
    if isinstance(value, list):
        for item in cast(list[object], value):
            if isinstance(item, dict):
                entry = cast(dict[str, object], item)
                name, entry_value = entry.get("name"), entry.get("value")
                if isinstance(name, str) and isinstance(entry_value, str):
                    if not is_secret_name(name) and entry_value:
                        found.append(entry_value)
                    continue
            found.extend(texts_for_held_scrub(cast(object, item), depth + 1))
        return found
    for key, child in cast(Mapping[str, object], value).items():
        if isinstance(child, str) and is_secret_name(key):
            continue
        found.extend(texts_for_held_scrub(child, depth + 1))
    return found


# be/app/src/clinicle_app/core/host.py


def scrub_questions(texts: Iterable[str]) -> tuple[list[str], list[tuple[int, bytes]]]:
    """The distinct texts in order, and the `/v1/scrub-held` questions that ask them, as few as fit the host socket's
    limits on one: each its number of texts and its body."""
    unique = sorted(set(texts))
    questions: list[tuple[int, bytes]] = []
    parts: list[bytes] = []
    empty = len(_SCRUB_OPEN) + len(_SCRUB_CLOSE)
    size = empty
    for text in unique:
        part = cast(str, js_json_dumps(text)).encode("utf-8")
        if parts and (len(parts) == SCRUB_TEXTS_MAX or size + 1 + len(part) > SCRUB_BODY_MAX):
            questions.append((len(parts), _SCRUB_OPEN + b",".join(parts) + _SCRUB_CLOSE))
            parts, size = [], empty
        size += len(part) + (1 if parts else 0)
        parts.append(part)
    if parts:
        questions.append((len(parts), _SCRUB_OPEN + b",".join(parts) + _SCRUB_CLOSE))
    return unique, questions


# be/app/src/clinicle_app/records/common.py

_FORMULA: Final = re.compile("^[=+\\-@\\t\\r]")


_NEEDS_QUOTES: Final = re.compile('[",\\n\\r]')


def csv_cell(value: str | int | float | None) -> str:
    """usage-ledger.ts csvCell: a leading formula character is neutralised, then quoted where CSV needs it."""
    if value is None:
        return ""
    text = value if isinstance(value, str) else js_number(value)
    safe = f"'{text}" if _FORMULA.search(text) else text
    return '"' + safe.replace('"', '""') + '"' if _NEEDS_QUOTES.search(safe) else safe


# be/app/src/clinicle_app/usage/prices.py


def _nullish(value: object) -> bool:
    return value is None or value is UNDEFINED


def price_for(turn: Mapping[str, object], prices: PriceList) -> object:
    """The price for `driver/model`, else the model's, else `default`; None when there is none."""
    model = js_to_string(turn.get("model", UNDEFINED))
    driver_key = f"{js_to_string(turn.get('driverKind', UNDEFINED))}/{model}"
    for key in (driver_key, model, "default"):
        price = prices.get(key, UNDEFINED)
        if not _nullish(price):
            return price
    return None


def _clean(value: object) -> float:
    """prices.ts clean: a finite number, at least 0 (not truncated)."""
    if not is_js_number(value) or not math.isfinite(cast(float, value)):
        return 0.0
    return max(0.0, float(cast(float, value)))


def billable_for(turn: Mapping[str, object], prices: PriceList) -> float | None:
    """What the operator bills for a turn: fresh input, cached input (at its own rate, else the input rate) and output,
    per million tokens. None when no price applies."""
    price = price_for(turn, prices)
    if price is None:
        return None
    rates = cast(Mapping[str, object], price)
    tokens_in = _clean(turn.get("input", UNDEFINED))
    cached = min(_clean(turn.get("cachedInput", UNDEFINED)), tokens_in)
    fresh = tokens_in - cached
    input_rate = float(cast(float, rates["inputPerMillion"]))
    cached_rate_raw = rates.get("cachedInputPerMillion", UNDEFINED)
    cached_rate = input_rate if _nullish(cached_rate_raw) else float(cast(float, cached_rate_raw))
    output_rate = float(cast(float, rates["outputPerMillion"]))
    output = _clean(turn.get("output", UNDEFINED))
    return (fresh * input_rate + cached * cached_rate + output * output_rate) / 1_000_000


# be/app/src/clinicle_app/usage/summary.py


def _coalesce(*values: object) -> object:
    """`a ?? b ?? c`."""
    for value in values[:-1]:
        if value is not None and value is not UNDEFINED:
            return value
    return values[-1]


def _lower(value: object, expression: str) -> str:
    """`(expression).toLowerCase()`: only a string has it."""
    if not isinstance(value, str):
        raise JsTypeError(f"{expression}.toLowerCase is not a function")
    return js_lower(value)


def person_of(trigger: Row) -> object:
    """usage-attribution.ts personOf: the person a row was spent for, if any."""
    return trigger.get("email", UNDEFINED)


def trigger_key(trigger: Row) -> str:
    kind = trigger.get("kind")
    if kind == "user":
        who = _coalesce(trigger.get("email", UNDEFINED), trigger.get("label", UNDEFINED), "")
        return f"user:{_lower(who, '(trigger.email ?? trigger.label ?? "")') or 'unknown'}"
    if kind == "owner":
        return "owner"
    if kind == "routine":
        named = _coalesce(trigger.get("routineId", UNDEFINED), trigger.get("label", UNDEFINED), "unknown")
        return f"routine:{js_to_string(named)}"
    if kind == "helper":
        return "helper"
    return "bot"


def trigger_label(trigger: Row) -> object:
    kind = trigger.get("kind")
    if kind == "user":
        return _coalesce(trigger.get("email", UNDEFINED), trigger.get("label", UNDEFINED), "Signed-in user")
    if kind == "owner":
        return "This computer"
    if kind == "routine":
        if trigger.get("routineId", UNDEFINED) == PRIVATE_ROUTINE["routineId"]:
            return PRIVATE_ROUTINE["label"]
        label = _coalesce(trigger.get("label", UNDEFINED), trigger.get("routineId", UNDEFINED), "unknown")
        return f"Routine: {js_to_string(label)}"
    if kind == "helper":
        return "Helper model"
    return "Bot to bot"


def _group_of(row: Row, group_by: str) -> tuple[str, object]:
    trigger = cast(Row, row["trigger"])
    if group_by == "bot":
        name = row.get("botName", UNDEFINED)
        return f"bot:{row['botId']}", name if js_truthy(name) else row["botId"]
    if group_by == "model":
        return f"model:{js_to_string(row.get('driverKind', UNDEFINED))}/{row['model']}", row["model"]
    if group_by == "user":
        # A routine's or a teammate's work for a known person counts as theirs.
        email = person_of(trigger)
        if js_truthy(email):
            return f"user:{_lower(email, 'email')}", email
        return trigger_key(trigger), trigger_label(trigger)
    if group_by == "day":
        day = js_slice(cast(str, row["at"]), 0, 10)
        return f"day:{day}", day
    if group_by == "routine":
        if trigger.get("kind") == "routine":
            label = _coalesce(trigger.get("label", UNDEFINED), trigger.get("routineId", UNDEFINED), "unknown")
            return trigger_key(trigger), label
        return "manual", "Not from a routine"
    if group_by == "department":
        section = _coalesce(row.get("section", UNDEFINED), "")
        return f"department:{js_to_string(section)}", section
    driver = row.get("driverKind", UNDEFINED)
    return f"engine:{js_to_string(driver)}", driver


def _empty(key: str, label: object) -> Row:
    return {
        "key": key,
        "label": label,
        "turns": 0,
        "input": 0,
        "output": 0,
        "cachedInput": 0,
        "costUsd": None,
        "estimatedUsd": None,
        "unpriced": 0,
        "billableUsd": None,
    }


def clean(value: object) -> float:
    """usage-ledger.ts clean: a finite number, truncated, at least 0."""
    if not is_js_number(value) or not math.isfinite(cast(float, value)):
        return 0.0
    return float(max(0, math.trunc(cast(float, value))))


def finite_or_null(value: object) -> object:
    """A finite amount of at least 0, as the row holds it, or None."""
    if is_js_number(value) and math.isfinite(cast(float, value)) and cast(float, value) >= 0:
        return value
    return None


def cost_source_of(row: Row) -> str | None:
    if finite_or_null(row.get("costUsd", UNDEFINED)) is None:
        return None
    return "estimated" if row.get("costSource", UNDEFINED) == "estimated" else "reported"


def _plus(total: object, amount: float) -> float:
    """`(total ?? 0) + amount`, as doubles."""
    return (0.0 if total is None else cast(float, total)) + amount


def _add(group: Row, row: Row, prices: PriceList | None) -> None:
    group["turns"] = cast(int, group["turns"]) + 1
    group["input"] = cast(float, group["input"]) + clean(row["input"])
    group["output"] = cast(float, group["output"]) + clean(row["output"])
    group["cachedInput"] = cast(float, group["cachedInput"]) + clean(row.get("cachedInput", UNDEFINED))
    cost = finite_or_null(row.get("costUsd", UNDEFINED))
    if cost is None:
        group["unpriced"] = cast(int, group["unpriced"]) + 1
    else:
        group["costUsd"] = _plus(group["costUsd"], float(cast(float, cost)))
        if cost_source_of(row) == "estimated":
            group["estimatedUsd"] = _plus(group["estimatedUsd"], float(cast(float, cost)))
    billable = billable_for(row, prices) if prices is not None else None
    if billable is not None:
        group["billableUsd"] = _plus(group["billableUsd"], billable)


def _by_cost(a: Row, b: Row) -> int:
    """`costB - costA || tokensB - tokensA`, with no cost below every cost; a NaN compares equal, as in Array.sort."""
    cost_a = -math.inf if a["costUsd"] is None else cast(float, a["costUsd"])
    cost_b = -math.inf if b["costUsd"] is None else cast(float, b["costUsd"])
    order = cost_b - cost_a
    if order == 0 or math.isnan(order):
        tokens_a = cast(float, a["input"]) + cast(float, a["output"])
        tokens_b = cast(float, b["input"]) + cast(float, b["output"])
        order = tokens_b - tokens_a
    if math.isnan(order) or order == 0:
        return 0
    return 1 if order > 0 else -1


def summarize_usage(rows: Sequence[Row], group_by: str, prices: PriceList | None = None) -> dict[str, object]:
    """usage-ledger.ts summarizeUsage: one group per key in first-seen order, then sorted, and the total."""
    groups: dict[str, Row] = {}
    total = _empty("total", "total")
    for row in rows:
        key, label = _group_of(row, group_by)
        group = groups.get(key)
        if group is None:
            group = _empty(key, label)
            groups[key] = group
        _add(group, row, prices)
        _add(total, row, prices)
    ordered = list(groups.values())
    if group_by == "day":
        # localeCompare. A day key is "day:" and the first ten characters of an ISO time, whose characters (digits,
        # "-", "+", "T", ":") sort in the same order by ICU's root collation and by code unit wherever two keys differ.
        ordered.sort(key=lambda group: utf16_key(cast(str, group["key"])))
    else:
        ordered.sort(key=functools.cmp_to_key(_by_cost))  # both sorts are stable
    return {"groups": ordered, "total": total}


def _cell(value: object) -> str:
    """csvCell(value): null is empty; anything else as String() prints it (undefined prints "undefined")."""
    return "" if value is None else csv_cell(js_to_string(value))


def usage_csv(rows: Sequence[Row], prices: Mapping[str, object] | None = None) -> str:
    header = [
        "time", "bot", "model", "engine", "triggered_by", "input_tokens", "output_tokens", "cached_input_tokens",
        "cost_usd", "cost_source", *(["billable_usd"] if prices is not None else []), "thread", "department", "person",
    ]  # fmt: skip
    lines = [",".join(header)]
    for row in rows:
        trigger = cast(Row, row["trigger"])
        name = row.get("botName", UNDEFINED)
        cells: list[object] = [
            row["at"],
            name if js_truthy(name) else row["botId"],
            row["model"],
            row.get("driverKind", UNDEFINED),
            trigger_label(trigger),
            clean(row["input"]),
            clean(row["output"]),
            clean(row.get("cachedInput", UNDEFINED)),
            finite_or_null(row.get("costUsd", UNDEFINED)),
            cost_source_of(row),
            *([billable_for(row, prices)] if prices is not None else []),
            row.get("threadId", UNDEFINED),
            _coalesce(row.get("section", UNDEFINED), ""),
            _coalesce(person_of(trigger), ""),
        ]
        lines.append(",".join(_cell(value) for value in cells))
    return "\n".join(lines) + "\n"


# be/app/src/clinicle_app/traces/build.py


def subtree(root: TurnNode) -> list[TurnNode]:
    out: list[TurnNode] = []

    def visit(node: TurnNode) -> None:
        out.append(node)
        for child in node.children:
            visit(child)

    visit(root)
    return out


def root_id_of(node: TurnNode) -> str:
    if js_truthy(node.turn_id):
        return f"{encode_uri_component(node.thread_id)}~{encode_uri_component(node.turn_id)}"
    return f"row~{encode_uri_component(js_slice(node.key, 4))}"


def summarize_root(root: TurnNode, title: str, now: float) -> dict[str, object]:
    nodes = subtree(root)
    timed = [node for node in nodes if node.timed]

    def end_of(node: TurnNode) -> object:
        return now if node.running else _coalesce(node.ended_at, node.started_at)

    started_at = js_math_min(*(node.started_at for node in nodes))
    ended_at = js_math_max(*(end_of(node) for node in nodes))
    totals = empty_totals()
    for node in nodes:
        if node.cost_usd is not None:
            totals["costUsd"] = js_to_number(_coalesce(totals["costUsd"], 0)) + js_to_number(node.cost_usd)
        for name in ("input", "cachedInput", "output"):
            totals[name] = js_add(totals[name], node.tokens[name])
        totals["steps"] = js_add(totals["steps"], node.steps)
        totals["tools"] = js_add(totals["tools"], node.tools)
        totals["errors"] = js_add(totals["errors"], js_add(node.tool_errors, 1 if node.status == "error" else 0))
    totals["tokens"] = js_add(totals["input"], totals["output"])
    if timed:
        totals["durationMs"] = js_math_max(*(end_of(node) for node in timed)) - js_math_min(
            *(node.started_at for node in timed)
        )
    else:
        totals["durationMs"] = 0
    statuses: dict[object, object] = {}
    for node in nodes:
        statuses.setdefault(same_value_zero_key(node.usage_status), node.usage_status)
    bots: dict[str, object] = {}
    for node in nodes:
        if js_truthy(node.bot_id) and cast(str, node.bot_id) not in bots:
            bots[cast(str, node.bot_id)] = node.bot_name
    if len(statuses) == 1:
        usage_status = next(iter(statuses.values()))
    elif same_value_zero_key("unavailable") in statuses or same_value_zero_key("partial") in statuses:
        usage_status = "partial"
    else:
        usage_status = "complete"
    trigger = root.trigger
    source = object_lookup(_SOURCES, cast(str, js_get(trigger, "kind"))) if js_truthy(trigger) else "owner"
    return {
        "id": root_id_of(root),
        "title": title,
        "source": source,
        "startedAt": started_at,
        "endedAt": ended_at,
        "running": any(node.running for node in nodes),
        "timed": root.timed,
        "bots": [{"id": bot_id, "name": name} for bot_id, name in bots.items()],
        "usageStatus": usage_status,
        **totals,
    }
