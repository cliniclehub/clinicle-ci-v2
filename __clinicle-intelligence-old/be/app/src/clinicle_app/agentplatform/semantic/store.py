"""agent-platform/db.ts's writing store and principal.ts's error and label, as the semantic layer uses them.

The file and its schema are Node's: this opens an existing database, never creates or alters one. A bound string is
written as node:sqlite writes it (a lone surrogate becomes U+FFFD).
"""

from __future__ import annotations

import contextlib
import sqlite3
import time
from collections.abc import Generator
from pathlib import Path
from typing import Protocol, cast

from ...core.jscompat import js_utf8
from ..values import Json, nullish, prop

Row = dict[str, Json]


class PlatformError(Exception):
    def __init__(self, status: int, message: str, issues: Json = None) -> None:
        super().__init__(message)
        self.status = status
        self.issues = issues


class Audit(Protocol):
    def record(self, event: dict[str, Json]) -> object: ...


def principal_label(principal: Json) -> str:
    """`principalLabel`."""
    return cast(str, nullish(prop(principal, "email"), prop(principal, "id")))


def now_ms() -> int:
    return time.time_ns() // 1_000_000


class PlatformStore:
    def __init__(self, path: Path) -> None:
        self._db = sqlite3.connect(path.absolute().as_uri() + "?mode=rw", uri=True, timeout=5.0, isolation_level=None)
        self._depth = 0
        try:
            for pragma in ("synchronous = FULL", "foreign_keys = ON", "busy_timeout = 5000"):
                self._db.execute(f"PRAGMA {pragma}")
            row = self.get("SELECT value FROM platform_meta WHERE key = 'workspace_id'")
            if row is None:
                raise PlatformError(500, "The platform store has no workspace id.")
        except BaseException:
            self._db.close()
            raise
        self.workspace_id: str = row["value"]

    def _execute(self, sql: str, params: tuple[object, ...]) -> sqlite3.Cursor:
        bound = [js_utf8(value).decode("utf-8") if isinstance(value, str) else value for value in params]
        return self._db.execute(sql, bound)

    def all(self, sql: str, *params: object) -> list[Row]:
        cursor = self._execute(sql, params)
        names = [column[0] for column in cursor.description]
        return [dict(zip(names, values, strict=True)) for values in cast(list[tuple[object, ...]], cursor.fetchall())]

    def get(self, sql: str, *params: object) -> Row | None:
        rows = self.all(sql, *params)
        return rows[0] if rows else None

    def run(self, sql: str, *params: object) -> int:
        """Runs one statement and answers how many rows it changed."""
        return self._execute(sql, params).rowcount

    @contextlib.contextmanager
    def transaction(self) -> Generator[None]:
        """`BEGIN IMMEDIATE` around the block; a nested one is part of the outer one. Nothing may be awaited inside."""
        if self._depth:
            yield
            return
        self._depth += 1
        try:
            self._db.execute("BEGIN IMMEDIATE")
            try:
                yield
                self._db.execute("COMMIT")
            except BaseException:
                self._db.execute("ROLLBACK")
                raise
        finally:
            self._depth -= 1

    def close(self) -> None:
        self._db.close()
