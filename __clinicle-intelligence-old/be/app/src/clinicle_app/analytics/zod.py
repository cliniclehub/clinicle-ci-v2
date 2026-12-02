"""The part of zod 4.6.7 the analytics planner's two schemas use (the model's plan, planner.ts `llmPlanSchema`, and
the plan the server checks, schemas.ts `analyticsPlanSchema`), with zod's own issues: their codes, fields in zod's
order, paths and English messages, so a ZodError's `message` (JSON.stringify of its issues, two-space indented) is
byte for byte the one Node puts in the model's retry turn, and `validatePlan`'s sentences are Node's. The semantic
layer's schemas (agentplatform/semantic/schemas.py) use it too.

The rules copied from zod (node_modules/zod/v4/core/schemas.js, checks.js, util.js, locales/en.js):

- A schema parses, then runs its checks. A check with a `when` (the length checks) runs unless an issue says
  `continue: false`, and only on a value that has a `length`, whatever its type: a string schema given an eleven-item
  array also says the array is too big. Any other check runs only while no issue aborts (`continue !== true`).
- A string's length is counted in code points once it passes the limit in UTF-16 units. An array longer than its
  `max` is not parsed at all: the size issue alone, which aborts (`capSize`).
- An object reads its shape's keys in order: a missing optional key is left out, a missing key with a default takes
  it. Strip mode drops unknown keys; strict mode reports them (in JavaScript's key order) without aborting.
- A union returns the first option with no issues, else the only option whose issues do not abort, else one
  `invalid_union`.
- An enum's values are its entries in JavaScript's key order (integer-like keys first), each once.
- A transform runs only on a value with no issue but unrecognized keys (zod's pipe); otherwise it is left as it came.
"""

from __future__ import annotations

import math
from collections.abc import Callable, Mapping, Sequence
from dataclasses import dataclass, field
from re import Pattern
from typing import Any, Final, cast

from ..core.jscompat import UNDEFINED, JsFunction, js_keys, js_number, js_to_string, js_trim
from ..core.jsvalues import js_to_number

Json = Any
_MAX_SAFE: Final = 2**53 - 1


@dataclass
class Issue:
    """One issue: its public fields in zod's order (without `path` and `message`), and how it was made."""

    fields: dict[str, object]
    proceed: bool | None  # zod's `continue`: True, False, or not set
    input: object
    custom: str | None = None
    path: list[object] = field(default_factory=list[object])

    def message(self) -> str:
        return self.custom if self.custom is not None else _message(self.fields, self.input)

    def finalized(self) -> dict[str, object]:
        out = dict(self.fields)
        out["path"] = list(self.path)
        if self.fields.get("code") == "invalid_union":
            out = {"code": "invalid_union", "errors": self.fields["errors"], "path": list(self.path)}
        out["message"] = self.message()
        return out


@dataclass
class Payload:
    value: object
    issues: list[Issue] = field(default_factory=list[Issue])


def _aborted(payload: Payload, start: int = 0) -> bool:
    return any(issue.proceed is not True for issue in payload.issues[start:])


def _explicitly_aborted(payload: Payload) -> bool:
    return any(issue.proceed is False for issue in payload.issues)


def parsed_type(value: object) -> str:
    """util.parsedType of a value JSON gives (or a function found on Object.prototype)."""
    if value is UNDEFINED:
        return "undefined"
    if value is None:
        return "null"
    if isinstance(value, bool):
        return "boolean"
    if isinstance(value, int | float):
        return "nan" if isinstance(value, float) and math.isnan(value) else "number"
    if isinstance(value, str):
        return "string"
    if isinstance(value, list):
        return "array"
    if isinstance(value, JsFunction):
        return "function"
    return "object"


def _type_name(kind: str, value: object = UNDEFINED) -> str:
    if kind == "number" and isinstance(value, float) and math.isinf(value):
        return js_number(value)
    return "NaN" if kind == "nan" else kind


def stringify_primitive(value: object) -> str:
    return f'"{value}"' if isinstance(value, str) else js_to_string(value)


_SIZABLE: Final = {"string": "characters", "file": "bytes", "array": "items", "set": "items", "map": "entries"}


def _message(issue: Mapping[str, object], value: object) -> str:
    code = issue["code"]
    if code == "invalid_type":
        expected = _type_name(cast(str, issue["expected"]))
        return f"Invalid input: expected {expected}, received {_type_name(parsed_type(value), value)}"
    if code == "invalid_value":
        values = cast(list[object], issue["values"])
        if len(values) == 1:
            return f"Invalid input: expected {stringify_primitive(values[0])}"
        return f"Invalid option: expected one of {'|'.join(stringify_primitive(one) for one in values)}"
    if code in ("too_big", "too_small"):
        big = code == "too_big"
        adj = (
            "exactly "
            if issue.get("exact")
            else ("<=" if big else ">=")
            if issue.get("inclusive")
            else ("<" if big else ">")
        )
        origin = issue.get("origin")
        bound = js_to_string(issue["maximum" if big else "minimum"])
        unit = _SIZABLE.get(cast(str, origin))
        what = "Too big" if big else "Too small"
        shown = (origin if origin is not None else "value") if big else js_to_string(origin)
        if unit:
            return f"{what}: expected {shown} to have {adj}{bound} {unit}"
        return f"{what}: expected {shown} to be {adj}{bound}"
    if code == "invalid_format":
        if issue.get("format") == "regex":
            return f"Invalid string: must match pattern {issue['pattern']}"
        return f"Invalid {issue.get('format')}"
    if code == "unrecognized_keys":
        keys = cast(list[str], issue["keys"])
        return f"Unrecognized key{'s' if len(keys) > 1 else ''}: {', '.join(stringify_primitive(key) for key in keys)}"
    return "Invalid input"


# The value a length check reads: undefined (no `length`), or what `value.length` is.
def _length(value: object) -> object:
    if isinstance(value, str):
        return len(value.encode("utf-16-le", "surrogatepass")) // 2
    if isinstance(value, list):
        return len(cast(list[object], value))
    if isinstance(value, dict):
        return cast(dict[str, object], value).get("length", UNDEFINED)
    return UNDEFINED


def _code_points(text: str) -> int:
    return len(text)


def _within(length: object, bound: int, at_most: bool) -> bool:
    """`length <= bound` (or `>=`) as JavaScript compares a value with a number."""
    number = length if isinstance(length, int | float) and not isinstance(length, bool) else js_to_number(length)
    if math.isnan(number):
        return False
    return number <= bound if at_most else number >= bound


def _origin(value: object) -> str:
    return "array" if isinstance(value, list) else "string" if isinstance(value, str) else "unknown"


class Check:
    """A check: `has_when` for the length checks, which run on any value with a length."""

    has_when = False

    def when(self, payload: Payload) -> bool:
        return True

    def run(self, payload: Payload) -> None:
        raise NotImplementedError


class MaxLength(Check):
    has_when = True

    def __init__(self, maximum: int) -> None:
        self.maximum = maximum

    def when(self, payload: Payload) -> bool:
        return payload.value is not None and payload.value is not UNDEFINED and _length(payload.value) is not UNDEFINED

    def run(self, payload: Payload) -> None:
        value = payload.value
        units = _length(value)
        size = _code_points(value) if isinstance(value, str) and cast(int, units) > self.maximum else units
        if _within(size, self.maximum, True):
            return
        fields: dict[str, object] = {
            "origin": _origin(value),
            "code": "too_big",
            "maximum": self.maximum,
            "inclusive": True,
        }
        payload.issues.append(Issue(fields, True, value))


class MinLength(Check):
    has_when = True

    def __init__(self, minimum: int) -> None:
        self.minimum = minimum

    def when(self, payload: Payload) -> bool:
        return payload.value is not None and payload.value is not UNDEFINED and _length(payload.value) is not UNDEFINED

    def run(self, payload: Payload) -> None:
        value = payload.value
        units = _length(value)
        unclear = isinstance(value, str) and self.minimum <= cast(int, units) < self.minimum * 2
        size = _code_points(cast(str, value)) if unclear else units
        if _within(size, self.minimum, False):
            return
        fields: dict[str, object] = {
            "origin": _origin(value),
            "code": "too_small",
            "minimum": self.minimum,
            "inclusive": True,
        }
        payload.issues.append(Issue(fields, True, value))


class Trim(Check):
    def run(self, payload: Payload) -> None:
        payload.value = js_trim(cast(str, payload.value))


class Regex(Check):
    def __init__(self, pattern: Pattern[str], source: str, message: str | None = None) -> None:
        self.pattern, self.source, self.custom = pattern, source, message

    def run(self, payload: Payload) -> None:
        if self.pattern.search(cast(str, payload.value)):
            return
        fields: dict[str, object] = {
            "origin": "string",
            "code": "invalid_format",
            "format": "regex",
            "pattern": self.source,
        }
        payload.issues.append(Issue(fields, True, payload.value, self.custom))


class SafeInt(Check):
    def run(self, payload: Payload) -> None:
        value = cast(float, payload.value)
        if not float(value).is_integer():
            fields: dict[str, object] = {"expected": "int", "format": "safeint", "code": "invalid_type"}
            payload.issues.append(Issue(fields, False, value))
        elif abs(value) > _MAX_SAFE:
            big = value > 0
            fields = {
                "code": "too_big" if big else "too_small",
                ("maximum" if big else "minimum"): _MAX_SAFE if big else -_MAX_SAFE,
                "note": "Integers must be within the safe integer range.",
                "origin": "int",
                "inclusive": True,
            }
            payload.issues.append(Issue(fields, True, value))


class Between(Check):
    """`.min(n)` (at_least) or `.max(n)` on a number; not inclusive, `.gt(n)` or `.lt(n)` (`.positive()` is
    `.gt(0)`)."""

    def __init__(self, bound: int, at_least: bool, inclusive: bool = True) -> None:
        self.bound, self.at_least, self.inclusive = bound, at_least, inclusive

    def run(self, payload: Payload) -> None:
        value = cast(float, payload.value)
        within = value >= self.bound if self.at_least else value <= self.bound
        if within and (self.inclusive or value != self.bound):
            return
        key = "minimum" if self.at_least else "maximum"
        fields: dict[str, object] = {
            "origin": "number",
            "code": "too_small" if self.at_least else "too_big",
            key: self.bound,
            "inclusive": self.inclusive,
        }
        payload.issues.append(Issue(fields, True, value))


class Overwrite(Check):
    """A string method zod applies as a check, such as `.toLowerCase()`."""

    def __init__(self, change: Callable[[str], str]) -> None:
        self.change = change

    def run(self, payload: Payload) -> None:
        payload.value = self.change(cast(str, payload.value))


class Refine(Check):
    """`.refine(holds, message)`, or one `addIssue` of a `.superRefine` at `path`: the checks after it still run."""

    def __init__(self, holds: Callable[[Any], bool], message: str, path: Sequence[object] = ()) -> None:
        self.holds, self.custom, self.path = holds, message, tuple(path)

    def run(self, payload: Payload) -> None:
        if not self.holds(payload.value):
            payload.issues.append(Issue({"code": "custom"}, True, payload.value, self.custom, list(self.path)))


class Schema:
    optin: str | None = None
    optout: str | None = None

    def __init__(self, checks: Sequence[Check] = ()) -> None:
        self.checks = list(checks)

    def parse(self, payload: Payload) -> Payload:
        raise NotImplementedError

    def run(self, payload: Payload) -> Payload:
        result = self.parse(payload)
        return self._checked(result) if self.checks else result

    def _checked(self, payload: Payload) -> Payload:
        aborted = _aborted(payload)
        for check in self.checks:
            if check.has_when:
                if _explicitly_aborted(payload) or not check.when(payload):
                    continue
            elif aborted:
                continue
            before = len(payload.issues)
            check.run(payload)
            if len(payload.issues) != before and not aborted:
                aborted = _aborted(payload, before)
        return payload


def _invalid_type(payload: Payload, expected: str) -> Payload:
    payload.issues.append(Issue({"expected": expected, "code": "invalid_type"}, None, payload.value))
    return payload


class String(Schema):
    def parse(self, payload: Payload) -> Payload:
        return payload if isinstance(payload.value, str) else _invalid_type(payload, "string")


class Number(Schema):
    def parse(self, payload: Payload) -> Payload:
        value = payload.value
        if isinstance(value, int | float) and not isinstance(value, bool) and math.isfinite(value):
            return payload
        return _invalid_type(payload, "number")


class Boolean(Schema):
    def parse(self, payload: Payload) -> Payload:
        return payload if isinstance(payload.value, bool) else _invalid_type(payload, "boolean")


def enum_values(values: Sequence[str]) -> list[str]:
    """`util.getEnumValues(Object.fromEntries(values.map((v) => [v, v])))`: each once, in JavaScript's key order."""
    return js_keys(dict.fromkeys(values, True))


class Enum(Schema):
    def __init__(self, values: Sequence[str]) -> None:
        super().__init__()
        self.values = enum_values(values)
        self._set = frozenset(self.values)

    def parse(self, payload: Payload) -> Payload:
        if isinstance(payload.value, str) and payload.value in self._set:
            return payload
        payload.issues.append(Issue({"code": "invalid_value", "values": list(self.values)}, None, payload.value))
        return payload


class Array(Schema):
    def __init__(self, element: Schema, checks: Sequence[Check] = ()) -> None:
        super().__init__(checks)
        self.element = element
        caps: list[tuple[int, Check]] = []
        for check in self.checks:
            if not isinstance(check, MaxLength | MinLength):
                break
            if isinstance(check, MaxLength):
                caps.append((check.maximum, check))
        self._caps = caps

    def parse(self, payload: Payload) -> Payload:
        value = payload.value
        size = len(cast(list[object], value)) if isinstance(value, list) else -1
        if self._caps and size > min(cap for cap, _ in self._caps):
            for cap, check in self._caps:
                if size > cap and check.when(payload):
                    start = len(payload.issues)
                    check.run(payload)
                    payload.issues[start].proceed = False
                    return payload
        if not isinstance(value, list):
            return _invalid_type(payload, "array")
        out: list[object] = []
        for index, item in enumerate(cast(list[object], value)):
            result = self.element.run(Payload(item))
            for issue in result.issues:
                issue.path.insert(0, index)
            payload.issues.extend(result.issues)
            out.append(result.value)
        payload.value = out
        return payload


class Optional(Schema):
    optout = "optional"

    def __init__(self, inner: Schema) -> None:
        super().__init__()
        self.inner = inner
        # `.optional()` keeps an absent value absent, except over a default, which still applies.
        self.optin = "defaulted" if inner.optin == "defaulted" else "optional"

    def parse(self, payload: Payload) -> Payload:
        if payload.value is not UNDEFINED:
            return self.inner.run(payload)
        if self.inner.optin != "defaulted":
            return payload
        result = self.inner.run(Payload(UNDEFINED))
        if not result.issues:
            payload.value = result.value
        return payload


class Default(Schema):
    optin = "defaulted"

    def __init__(self, inner: Schema, default: Callable[[], object]) -> None:
        super().__init__()
        self.inner, self.default = inner, default

    def parse(self, payload: Payload) -> Payload:
        if payload.value is UNDEFINED:
            payload.value = self.default()
            return payload
        result = self.inner.run(payload)
        if result.value is UNDEFINED:
            result.value = self.default()
        return result


class Transform(Schema):
    """`schema.transform(change)`."""

    def __init__(self, inner: Schema, change: Callable[[Any], object]) -> None:
        super().__init__()
        self.inner, self.change = inner, change
        self.optin = inner.optin  # zod's pipe takes what its input takes: a default stays a default

    def parse(self, payload: Payload) -> Payload:
        result = self.inner.run(payload)
        if all(issue.fields.get("code") == "unrecognized_keys" for issue in result.issues):
            result.value = self.change(result.value)
        return result


class Record(Schema):
    """`z.record(key, value)` with a string key schema."""

    def __init__(self, key: Schema, value: Schema) -> None:
        super().__init__()
        self.key, self.value = key, value

    def parse(self, payload: Payload) -> Payload:
        source = payload.value
        if not isinstance(source, dict):
            return _invalid_type(payload, "record")
        given = cast(dict[str, object], source)
        out: dict[str, object] = {}
        for name in js_keys(given):
            if name == "__proto__":
                continue
            if self.key.run(Payload(name)).issues:
                payload.issues.append(Issue({"code": "invalid_key"}, None, name, "Invalid key in record", [name]))
                continue
            result = self.value.run(Payload(given[name]))
            for issue in result.issues:
                issue.path.insert(0, name)
            payload.issues.extend(result.issues)
            out[name] = result.value
        payload.value = out
        return payload


class Object(Schema):
    def __init__(self, shape: Mapping[str, Schema], strict: bool = False, checks: Sequence[Check] = ()) -> None:
        super().__init__(checks)
        self.shape, self.strict = dict(shape), strict

    def parse(self, payload: Payload) -> Payload:
        source = payload.value
        if not isinstance(source, dict):
            return _invalid_type(payload, "object")
        given = cast(dict[str, object], source)
        out: dict[str, object] = {}
        for key, schema in self.shape.items():
            if key == "__proto__":
                continue
            present = key in given
            result = schema.run(Payload(given[key] if present else UNDEFINED))
            optional_out = schema.optout == "optional"
            if not present and optional_out and schema.optin == "optional":
                continue
            if result.issues:
                if schema.optin is not None and optional_out and not present:
                    continue
                for issue in result.issues:
                    issue.path.insert(0, key)
                payload.issues.extend(result.issues)
            if not present and schema.optin is None:
                if not result.issues:
                    fields: dict[str, object] = {"code": "invalid_type", "expected": "nonoptional"}
                    payload.issues.append(Issue(fields, None, UNDEFINED, path=[key]))
                continue
            if result.value is UNDEFINED:
                if present or (schema.optin == "defaulted" and not optional_out):
                    out[key] = UNDEFINED
            else:
                out[key] = result.value
        if self.strict:
            unknown = [key for key in js_keys(given) if key not in self.shape]
            if unknown:
                payload.issues.append(Issue({"code": "unrecognized_keys", "keys": unknown}, True, given))
        payload.value = out
        return payload


class Union(Schema):
    def __init__(self, options: Sequence[Schema]) -> None:
        super().__init__()
        self.options = list(options)

    def parse(self, payload: Payload) -> Payload:
        results = [option.run(Payload(payload.value)) for option in self.options]
        for result in results:
            if not result.issues:
                payload.value = result.value
                return payload
        nonaborted = [result for result in results if not _aborted(result)]
        if len(nonaborted) == 1:
            payload.value = nonaborted[0].value
            return nonaborted[0]
        errors = [[issue.finalized() for issue in result.issues] for result in results]
        payload.issues.append(Issue({"code": "invalid_union", "errors": errors}, None, payload.value))
        return payload


def safe_parse(schema: Schema, value: object) -> Payload:
    return schema.run(Payload(value))


def issues_json(payload: Payload) -> list[dict[str, object]]:
    """What a ZodError's message is JSON of: each issue finalized (`util.finalizeIssue`)."""
    return [issue.finalized() for issue in payload.issues]
