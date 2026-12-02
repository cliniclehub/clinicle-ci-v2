"""Rows kept for many requests, in less memory: equal short strings, and equal small objects inside a row, held once.

Every key of every object `json.loads` returns is a string object of its own, and so is every repeated value (a bot's
name, a model, a decision): a year of a report's rows held as they were read takes about four times the files' size.
`SharedStrings.row` copies a row with each short string replaced by the one equal string it already holds, and each
small object of strings, whole numbers, booleans and nulls inside it by the one equal object (same keys, same order,
values of the same types) it already holds. The copy is equal to the row, with the same keys in the same order; what
it shares must never be changed.
"""

from __future__ import annotations

from typing import Final, cast

SHARED_MAX: Final = 1 << 16
SHARED_LENGTH_MAX: Final = 64
_SHARED_OBJECTS_MAX: Final = 1 << 14
_OBJECT_KEYS_MAX: Final = 8
_DEPTH_MAX: Final = 16
_PLAIN: Final = (str, int, bool, type(None))


class SharedStrings:
    def __init__(self, limit: int = SHARED_MAX) -> None:
        self._held: dict[str, str] = {}
        self._objects: dict[tuple[tuple[str, type, object], ...], dict[str, object]] = {}
        self._limit = limit

    def text(self, value: str) -> str:
        held = self._held.get(value)
        if held is not None:
            return held
        if len(value) <= SHARED_LENGTH_MAX and len(self._held) < self._limit:
            self._held[value] = value
        return value

    def row(self, value: object, depth: int = 0) -> object:
        """`value` with its dicts and lists copied and its short strings shared; past _DEPTH_MAX levels, as it was."""
        kind = type(value)
        if kind is str:
            return self.text(cast(str, value))
        if depth >= _DEPTH_MAX:
            return value
        if kind is dict:
            text, row = self.text, self.row
            copied = {
                text(key): text(item) if type(item) is str else row(item, depth + 1)
                for key, item in cast(dict[str, object], value).items()
            }
            if depth and len(copied) <= _OBJECT_KEYS_MAX and all(type(item) in _PLAIN for item in copied.values()):
                shape = tuple((key, type(item), item) for key, item in copied.items())
                held = self._objects.get(shape)
                if held is not None:
                    return held
                if len(self._objects) < _SHARED_OBJECTS_MAX:
                    self._objects[shape] = copied
            return copied
        if kind is list:
            return [self.row(item, depth + 1) for item in cast(list[object], value)]
        return value
