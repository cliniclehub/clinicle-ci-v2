"""Values as the platform's port reads them: what `core.jscompat.js_json_loads` returns, read with JavaScript's
property access, `??` and `===`."""

from __future__ import annotations

import math
from typing import Any, cast

from ..core.jscompat import UNDEFINED

Json = Any  # a value read from JSON: its shape is the TypeScript type's


def prop(value: Json, key: str) -> Json:
    """`value?.[key]`: undefined for an absent key or a null or undefined `value`."""
    if value is None or value is UNDEFINED:
        return UNDEFINED
    if not isinstance(value, dict):
        raise TypeError(f"no property {key} here")
    return cast(dict[str, Json], value).get(key, UNDEFINED)


def nullish(value: Json, fallback: Json) -> Json:
    """`value ?? fallback`."""
    return fallback if value is None or value is UNDEFINED else value


def same(a: Json, b: Json) -> bool:
    """`a === b` for values read from JSON."""
    if isinstance(a, bool) or isinstance(b, bool):
        return a is b
    if isinstance(a, int | float) and isinstance(b, int | float):
        return not (isinstance(a, float) and math.isnan(a)) and a == b
    if isinstance(a, str) and isinstance(b, str):
        return a == b
    return a is b


def includes(items: Json, value: Json) -> bool:
    """`items.includes(value)` (SameValueZero)."""
    if isinstance(value, str):
        return value in cast(list[Json], items)  # a string equals only an equal string, in Python as in JavaScript
    return any(same(item, value) or (_nan(item) and _nan(value)) for item in cast(list[Json], items))


def _nan(value: Json) -> bool:
    return isinstance(value, float) and math.isnan(value)
