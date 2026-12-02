"""The part of zod 4.6.7's parsing that the ported schemas use, reproduced exactly: what passes, what the parsed value
looks like, and which issue comes first (the Node server logs that one).

The rules copied from zod (node_modules/zod/v4/core/schemas.js and locales/en.js):

- A string's length counts code points, not UTF-16 units (`code_points`). `.trim()` (JavaScript's trim) runs before
  the length checks written after it, and the parsed value is the trimmed string.
- A number is finite (zod refuses NaN and the infinities); `.int()` is a whole number (fatal when not) within the safe
  range; `.positive()` and `.nonnegative()` compare with 0.
- A type error, an enum or literal mismatch, a bad record key and a failed union are fatal: a schema's own checks do
  not run after one. Length, pattern and `refine` checks and unknown keys are not fatal, so later checks still run.
- An object reads its shape's keys in the shape's order, then unknown keys in JavaScript's key order (array indexes
  first). It keeps (`loose`), drops (`strip`) or reports (`strict`) the unknown keys. `__proto__` is never copied.
- A union returns the first option with no issues. Failing that, if exactly one option has only non-fatal issues it
  returns that option's result, else one fatal "Invalid input".

Values are what `jscompat.js_json_loads` returns. A missing key reads as `UNDEFINED`.
"""

from __future__ import annotations

import math
import re
from collections.abc import Callable, Mapping, Sequence
from dataclasses import dataclass, field
from typing import cast

from .jscompat import UNDEFINED, js_keys, js_number, js_trim

__all__ = [
    "Issue",
    "Result",
    "Schema",
    "array",
    "boolean",
    "check",
    "custom_check",
    "enum",
    "literal",
    "nullable",
    "nullish",
    "number",
    "obj",
    "optional",
    "parsed_type",
    "record",
    "string",
    "union",
    "unknown",
]

PathPart = str | int


@dataclass(frozen=True)
class Issue:
    path: tuple[PathPart, ...]
    message: str
    # zod: `continue !== true`.
    fatal: bool


@dataclass
class Result:
    value: object
    issues: list[Issue] = field(default_factory=list[Issue])

    @property
    def aborted(self) -> bool:
        return any(issue.fatal for issue in self.issues)


Schema = Callable[[object], Result]
# A check sees the parsed value and returns its message when the value fails it.
Check = Callable[[object], str | None]


class Fatal(str):
    """A check's message for an issue zod marks fatal (`continue: false`): the checks after it do not run."""

    __slots__ = ()


def parsed_type(value: object) -> str:
    """zod's name for a value's type in "received …", including its display of the infinities."""
    if value is UNDEFINED:
        return "undefined"
    if value is None:
        return "null"
    if isinstance(value, bool):
        return "boolean"
    if isinstance(value, int | float):
        if isinstance(value, float) and math.isnan(value):
            return "NaN"
        if isinstance(value, float) and math.isinf(value):
            return js_number(value)
        return "number"
    if isinstance(value, str):
        return "string"
    if isinstance(value, list):
        return "array"
    return "object"


def _invalid_type(expected: str, value: object) -> Result:
    return Result(value, [Issue((), f"Invalid input: expected {expected}, received {parsed_type(value)}", True)])


def _prefixed(key: PathPart, issues: Sequence[Issue]) -> list[Issue]:
    return [Issue((key, *issue.path), issue.message, issue.fatal) for issue in issues]


def _run_checks(result: Result, checks: Sequence[Check]) -> Result:
    if result.aborted:
        return result
    for run in checks:
        message = run(result.value)
        if message is not None:
            result.issues.append(Issue((), str(message), isinstance(message, Fatal)))
            if isinstance(message, Fatal):
                break
    return result


def check(predicate: Callable[[object], bool], message: str) -> Check:
    """A `.refine(predicate, message)`."""
    return lambda value: None if predicate(value) else message


def custom_check(run: Check) -> Check:
    return run


def string(*checks: Check, trim: bool = False) -> Schema:
    """`z.string()`, or with `trim` `z.string().trim()` followed by `checks`."""

    def parse(value: object) -> Result:
        if not isinstance(value, str):
            return _invalid_type("string", value)
        return _run_checks(Result(js_trim(value) if trim else value), checks)

    return parse


_MAX_SAFE_INTEGER = 2**53 - 1


def number(*checks: Check) -> Schema:
    """`z.number()` and its checks: a JSON number that is finite (bool is not one)."""

    def parse(value: object) -> Result:
        if isinstance(value, bool) or not isinstance(value, int | float):
            return _invalid_type("number", value)
        if isinstance(value, float) and not math.isfinite(value):
            return _invalid_type("number", value)
        return _run_checks(Result(value), checks)

    return parse


def whole() -> Check:
    """`.int()`: a whole number (fatal when not), within the safe integer range."""

    def run(value: object) -> str | None:
        number = cast(float, value)
        if isinstance(number, float) and not number.is_integer():
            return Fatal("Invalid input: expected int, received number")
        if number > _MAX_SAFE_INTEGER:
            return f"Too big: expected int to be <={_MAX_SAFE_INTEGER}"
        if number < -_MAX_SAFE_INTEGER:
            return f"Too small: expected int to be >=-{_MAX_SAFE_INTEGER}"
        return None

    return run


def positive() -> Check:
    return lambda value: None if cast(float, value) > 0 else "Too small: expected number to be >0"


def nonnegative() -> Check:
    return lambda value: None if cast(float, value) >= 0 else "Too small: expected number to be >=0"


def boolean() -> Schema:
    return lambda value: Result(value) if isinstance(value, bool) else _invalid_type("boolean", value)


def nullable(inner: Schema) -> Schema:
    return lambda value: Result(None) if value is None else inner(value)


def nullish(inner: Schema) -> Schema:
    return lambda value: Result(value) if value is None or value is UNDEFINED else inner(value)


def code_points(text: str) -> int:
    """zod 4.6's length of a string (util.codePointLength): a surrogate pair counts once, a lone surrogate as one.

    Not JavaScript's `.length`, which counts UTF-16 units: "\U0001f600" is 2 there and 1 here.
    """
    return len(text.encode("utf-16-le", "surrogatepass").decode("utf-16-le", "surrogatepass"))


def min_length(minimum: int) -> Check:
    return lambda value: (
        f"Too small: expected string to have >={minimum} characters"
        if code_points(cast(str, value)) < minimum
        else None
    )


def max_length(maximum: int) -> Check:
    return lambda value: (
        f"Too big: expected string to have <={maximum} characters" if code_points(cast(str, value)) > maximum else None
    )


def pattern(regex: re.Pattern[str], source: str) -> Check:
    """`.regex()`: `source` is the JavaScript literal zod prints, slashes included."""
    return lambda value: None if regex.search(cast(str, value)) else f"Invalid string: must match pattern {source}"


def format_check(regex: re.Pattern[str], name: str) -> Check:
    """A built-in format such as `z.iso.datetime()`: "Invalid ISO datetime"."""
    return lambda value: None if regex.search(cast(str, value)) else f"Invalid {name}"


def unknown() -> Schema:
    return lambda value: Result(value)


def optional(inner: Schema) -> Schema:
    return lambda value: Result(UNDEFINED) if value is UNDEFINED else inner(value)


def _stringify_primitive(value: str | int) -> str:
    if isinstance(value, bool):
        return "true" if value else "false"
    return f'"{value}"' if isinstance(value, str) else str(value)


def enum(values: Sequence[str]) -> Schema:
    joined = "|".join(_stringify_primitive(value) for value in values)

    def parse(value: object) -> Result:
        if isinstance(value, str) and value in values:
            return Result(value)
        return Result(value, [Issue((), f"Invalid option: expected one of {joined}", True)])

    return parse


def literal(expected: int | bool) -> Schema:
    """`z.literal` of a number or a boolean, matched as `===` does: 0 is not false, and 1 is not true."""

    def parse(value: object) -> Result:
        if isinstance(expected, bool):
            if value is expected:
                return Result(expected)
        elif isinstance(value, int | float) and not isinstance(value, bool) and value == expected:
            return Result(expected)
        return Result(value, [Issue((), f"Invalid input: expected {_stringify_primitive(expected)}", True)])

    return parse


def array(element: Schema, *, minimum: int | None = None, maximum: int | None = None) -> Schema:
    def parse(value: object) -> Result:
        if not isinstance(value, list):
            return _invalid_type("array", value)
        items = cast(list[object], value)
        out: list[object] = []
        issues: list[Issue] = []
        for index, item in enumerate(items):
            parsed = element(item)
            issues.extend(_prefixed(index, parsed.issues))
            out.append(parsed.value)
        result = Result(out, issues)
        return _run_checks(result, size_checks)

    size_checks: list[Check] = []
    if minimum is not None:
        least = minimum
        size_checks.append(
            lambda v: (
                f"Too small: expected array to have >={least} items" if len(cast(list[object], v)) < least else None
            )
        )
    if maximum is not None:
        most = maximum
        size_checks.append(
            lambda v: f"Too big: expected array to have <={most} items" if len(cast(list[object], v)) > most else None
        )

    return parse


def _join_keys(keys: Sequence[str]) -> str:
    return ", ".join(_stringify_primitive(key) for key in keys)


def obj(shape: Mapping[str, Schema], *, mode: str = "strip", checks: Sequence[Check] = ()) -> Schema:
    """`z.object` (strip), `z.looseObject` (loose) or `z.strictObject` (strict)."""
    if mode not in ("strip", "loose", "strict"):
        raise ValueError(f"unknown object mode {mode!r}")

    def parse(value: object) -> Result:
        if not isinstance(value, dict):
            return _invalid_type("object", value)
        source = cast(dict[str, object], value)
        out: dict[str, object] = {}
        issues: list[Issue] = []
        for key, schema in shape.items():
            present = key in source
            parsed = schema(source[key] if present else UNDEFINED)
            issues.extend(_prefixed(key, parsed.issues))
            if present or parsed.value is not UNDEFINED:
                out[key] = parsed.value
        unknown_keys = [key for key in js_keys(source) if key not in shape]
        if mode == "loose":
            for key in unknown_keys:
                if key != "__proto__":
                    out[key] = source[key]
        elif mode == "strict" and unknown_keys:
            plural = "s" if len(unknown_keys) > 1 else ""
            issues.append(Issue((), f"Unrecognized key{plural}: {_join_keys(unknown_keys)}", False))
        return _run_checks(Result(out, issues), checks)

    return parse


def record(key: Schema, value_schema: Schema, *, checks: Sequence[Check] = ()) -> Schema:
    """`z.record(keySchema, valueSchema)` with a string key schema that is not an enum."""

    def parse(value: object) -> Result:
        if not isinstance(value, dict):
            return _invalid_type("record", value)
        source = cast(dict[str, object], value)
        out: dict[str, object] = {}
        issues: list[Issue] = []
        for name in js_keys(source):
            if name == "__proto__":
                continue
            # zod retries a numeric-looking key as a number; a string key schema refuses that too.
            if key(name).issues:
                issues.append(Issue((name,), "Invalid key in record", True))
                continue
            parsed = value_schema(source[name])
            issues.extend(_prefixed(name, parsed.issues))
            out[name] = parsed.value
        return _run_checks(Result(out, issues), checks)

    return parse


def union(options: Sequence[Schema]) -> Schema:
    def parse(value: object) -> Result:
        results = [option(value) for option in options]
        for result in results:
            if not result.issues:
                return result
        nonaborted = [result for result in results if not result.aborted]
        if len(nonaborted) == 1:
            return nonaborted[0]
        return Result(value, [Issue((), "Invalid input", True)])

    return parse


def with_checks(schema: Schema, *checks: Check) -> Schema:
    """`.refine()` added to any schema."""
    return lambda value: _run_checks(schema(value), checks)


def first_issue(issues: Sequence[Issue], where: str) -> str:
    """The Node server's `issue()`: `<where>.<path>: <message>`, empty path parts left out."""
    first = issues[0]
    parts = [part for part in (where, *(str(part) for part in first.path)) if part != ""]
    return f"{'.'.join(parts)}: {first.message}"
