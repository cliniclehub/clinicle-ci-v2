"""`url.searchParams` as the Node server reads a request's query: the WHATWG application/x-www-form-urlencoded parser.

Not urllib's parse_qsl: WHATWG splits on `&` alone, turns `+` into a space before percent-decoding, decodes the bytes
as UTF-8 with U+FFFD for bad sequences, and leaves a `%` not followed by two hex digits as it is.
"""

from __future__ import annotations

import re
from typing import Final

__all__ = ["SearchParams", "parse_search"]

_PERCENT: Final = re.compile(rb"%([0-9A-Fa-f]{2})")


def _decode(raw: bytes) -> str:
    replaced = raw.replace(b"+", b" ")
    return _PERCENT.sub(lambda match: bytes([int(match.group(1), 16)]), replaced).decode("utf-8", "replace")


class SearchParams:
    def __init__(self, pairs: list[tuple[str, str]]) -> None:
        self.pairs = pairs

    def get(self, name: str) -> str | None:
        """`searchParams.get(name)`: the first value, or None."""
        for key, value in self.pairs:
            if key == name:
                return value
        return None


def parse_search(query: bytes | str) -> SearchParams:
    """The pairs of a query string, without its leading `?` (ASGI's `query_string`)."""
    raw = query.encode("utf-8") if isinstance(query, str) else query
    pairs: list[tuple[str, str]] = []
    for sequence in raw.split(b"&"):
        if not sequence:
            continue
        name, _, value = sequence.partition(b"=")
        pairs.append((_decode(name), _decode(value)))
    return SearchParams(pairs)
