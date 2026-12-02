"""Volatile values become stable placeholders, so a recorded response can be compared with a later one.

Ids become `<id:N>` numbered by first appearance, which keeps the relations a client relies on (a bot's `threadId`
equals its task's `threadId`) while dropping the random values. Epoch milliseconds become `<ms>`, process ids `<pid>`,
the run's data folder `<data>` and SSE stream cursors `<stream>:<seq>`. Everything else must match exactly.
"""

from __future__ import annotations

import re
from collections.abc import Mapping, Sequence
from typing import cast

UUID = re.compile(r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}")
STREAM_CURSOR = re.compile(r"^[A-Za-z0-9_-]{6,16}:\d+$")
ISO_TIME = re.compile(r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?Z$")
EPOCH_MS_MIN = 1_000_000_000_000  # 2001
EPOCH_MS_MAX = 10_000_000_000_000  # 2286
PID_KEYS = frozenset({"pid"})


class Normalizer:
    def __init__(self, data_dir: str | None = None) -> None:
        self.data_dir = data_dir
        self.ids: dict[str, str] = {}

    def _id(self, value: str) -> str:
        return self.ids.setdefault(value, f"<id:{len(self.ids) + 1}>")

    def text(self, value: str) -> str:
        if self.data_dir:
            value = value.replace(self.data_dir, "<data>")
        if STREAM_CURSOR.match(value) and not UUID.search(value):
            return "<stream>:" + value.rsplit(":", 1)[1]
        if ISO_TIME.match(value):
            return "<iso>"
        return UUID.sub(lambda match: self._id(match.group()), value)

    def value(self, value: object, key: str | None = None) -> object:
        if isinstance(value, bool) or value is None:
            return value
        if isinstance(value, int | float):
            if key in PID_KEYS:
                return "<pid>"
            if isinstance(value, int) and EPOCH_MS_MIN <= value <= EPOCH_MS_MAX:
                return "<ms>"
            return value
        if isinstance(value, str):
            return self.text(value)
        if isinstance(value, Mapping):
            mapping = cast(Mapping[str, object], value)
            return {self.text(name): self.value(item, name) for name, item in mapping.items()}
        if isinstance(value, Sequence):
            return [self.value(item, key) for item in cast(Sequence[object], value)]
        raise TypeError(f"cannot normalize {type(value).__name__}")
