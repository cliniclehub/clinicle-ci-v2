"""Values as the analytics port reads them: what `core.jscompat.js_json_loads` returns for a catalog, a plan or an
outcome (`Json`), and the TypeScript's `list ?? []` (`items`)."""

from __future__ import annotations

from typing import Any, cast

from ..core.jscompat import UNDEFINED

Json = Any  # a value read from JSON: its shape is the TypeScript type's, checked where the TypeScript checks it


def items(value: Json) -> list[Json]:
    """`value ?? []` of a list: an absent or null one is empty."""
    return [] if value is None or value is UNDEFINED else cast(list[Json], value)
