"""The platform's database (agent-platform/db.ts, DATA_DIR/agent-platform.db), read only.

The Node server is its only writer (DECISIONS 31: this app may open it read only before it owns it). It is opened with
`mode=ro` and `query_only`, so nothing here can change it, create it or run its schema, and every read of one request
happens in one read transaction, as the server's own synchronous handler sees one state. A value the server's SQLite
binding would not hand JavaScript as this one hands Python (a blob, a text with a NUL or bytes that are not UTF-8, an
integer past 2^53) is a `Defer`.
"""

from __future__ import annotations

import contextlib
import sqlite3
from collections.abc import Generator
from pathlib import Path
from typing import Final, cast

from ..core.jscompat import JsonSyntaxError, js_json_loads
from .stored import Defer
from .values import Json

PLATFORM_DB_FILE: Final = "agent-platform.db"
_BUSY_SECONDS: Final = 5.0
_MAX_SAFE: Final = 2**53 - 1

Row = dict[str, Json]


def _text(raw: bytes) -> str:
    if b"\x00" in raw:
        raise Defer("stored-text")
    try:
        return raw.decode("utf-8")
    except UnicodeDecodeError as error:
        raise Defer("stored-text") from error


def parse_json(text: Json) -> Json:
    """`JSON.parse` of a stored column; one that does not parse is the server's to answer."""
    if not isinstance(text, str):
        raise Defer("stored-json")
    try:
        return js_json_loads(text)
    except JsonSyntaxError as error:
        raise Defer("stored-json") from error


class PlatformDB:
    def __init__(self, connection: sqlite3.Connection) -> None:
        self._connection = connection
        row = self.get("SELECT value FROM platform_meta WHERE key = 'workspace_id'")
        if row is None or not isinstance(row["value"], str):
            raise Defer("no-workspace")
        self.workspace_id: str = row["value"]

    def all(self, sql: str, *params: object) -> list[Row]:
        cursor = self._connection.execute(sql, params)
        try:
            names = [column[0] for column in cursor.description]
            rows: list[Row] = []
            for values in cast(list[tuple[object, ...]], cursor.fetchall()):
                for value in values:
                    if isinstance(value, bytes) or (isinstance(value, int) and abs(value) > _MAX_SAFE):
                        raise Defer("stored-value")
                rows.append(dict(zip(names, values, strict=True)))
            return rows
        finally:
            cursor.close()

    def get(self, sql: str, *params: object) -> Row | None:
        rows = self.all(sql, *params)
        return rows[0] if rows else None


@contextlib.contextmanager
def open_platform_db(data_dir: Path) -> Generator[PlatformDB]:
    """The database for one request's reads (blocking: use in a worker thread)."""
    uri = (data_dir / PLATFORM_DB_FILE).absolute().as_uri() + "?mode=ro"
    connection = sqlite3.connect(uri, uri=True, timeout=_BUSY_SECONDS, isolation_level=None)
    try:
        connection.text_factory = _text
        connection.execute("PRAGMA query_only = ON")
        connection.execute("BEGIN")
        yield PlatformDB(connection)
    finally:
        connection.close()
