"""agent-platform/registry.ts: `canonical` and `configHash`.

`canonical` is `JSON.stringify` with a replacer that rebuilds every plain object from its entries sorted by
`localeCompare` (Node's collation, core/jscollate.py, with V8's own sort): `Object.fromEntries` then lists the
array-index keys first, ascending, whatever the sort did, as `JSON.stringify` does (core/jscompat.py). Keys that
collate equal keep their JavaScript order.
"""

from __future__ import annotations

import hashlib
from typing import cast

from ..core.jscollate import locale_compare
from ..core.jscompat import js_json_dumps, js_keys
from ..core.jssort import js_sort
from .values import Json


def _sorted(item: Json) -> Json:
    if isinstance(item, dict):
        mapping = cast(dict[str, Json], item)
        entries = [(key, mapping[key]) for key in js_keys(mapping)]
        js_sort(entries, lambda a, b: locale_compare(a[0], b[0]))
        return {key: _sorted(value) for key, value in entries}
    if isinstance(item, list):
        return [_sorted(value) for value in cast(list[Json], item)]
    return item


def canonical(value: Json) -> str:
    """`canonical(value)`."""
    return cast(str, js_json_dumps(_sorted(value)))


def config_hash(config: Json) -> str:
    """`configHash(config)`: the SHA-256 of the canonical text's UTF-8, in hex."""
    return hashlib.sha256(canonical(config).encode("utf-8")).hexdigest()
