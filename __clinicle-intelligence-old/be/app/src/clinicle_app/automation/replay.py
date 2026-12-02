from __future__ import annotations

from collections.abc import Mapping, Sequence
from typing import cast

from ..core.jscompat import is_js_number
from ..routines.scheduler import Diverged, Span, Unknowable, same_value

__all__ = ["CallThrew", "Diverged", "Span", "Tape", "Unknowable", "canonical", "number", "same_value"]

Row = dict[str, object]


class CallThrew(Exception):
    def __init__(self, message: str | None) -> None:
        super().__init__(message or "")
        self.message = message


def number(value: object) -> float:
    if not is_js_number(value):
        raise Unknowable("shape")
    return float(cast(float, value))


class Tape:
    def __init__(self, expected: Sequence[object]) -> None:
        self.expected = expected
        self.calls: list[object] = []

    def _next(self) -> object:
        index = len(self.calls)
        return self.expected[index] if index < len(self.expected) else None

    def tell(self, *entry: object) -> None:
        if not same_value(list(entry), self._next()):
            raise Diverged
        self.calls.append(list(entry))
        after = self._next()
        if not isinstance(after, list):
            return
        marker = cast(list[object], after)
        if len(marker) == 2 and marker[0] == "threw":
            self.calls.append(marker)
            raise CallThrew(marker[1] if isinstance(marker[1], str) else None)

    def ask(self, *question: object) -> object:
        theirs = self._next()
        if not isinstance(theirs, list):
            raise Diverged
        recorded = cast(list[object], theirs)
        if len(recorded) != len(question) + 1 or not same_value(list(question), recorded[:-1]):
            raise Diverged
        self.calls.append(recorded)
        answer: object = recorded[-1]
        if isinstance(answer, dict) and "threw" in answer:
            thrown = cast(Mapping[str, object], answer)["threw"]
            raise CallThrew(thrown if isinstance(thrown, str) else None)
        return cast(object, answer)

    def finished(self) -> bool:
        return len(self.calls) == len(self.expected)


def canonical(row: Mapping[str, object], order: Sequence[str]) -> Row:
    known = {key: row[key] for key in order if key in row}
    return {**known, **{key: value for key, value in row.items() if key not in known}}
