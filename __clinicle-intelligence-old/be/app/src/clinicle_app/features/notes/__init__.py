"""Personal notes (group `feature-notes`), the starter feature: each person lists, adds and deletes their own.

`GET /api/features/notes`, `POST /api/features/notes` with `{"text"}`, `DELETE /api/features/notes/<id>`. The person is
the one the Node server signs into the request (`ctx.person`); a caller without one is refused. Note text is stored in
`features/notes.db` and written to no log.
"""

from __future__ import annotations

import json
import sqlite3
import sys
import time
import uuid
from collections.abc import Awaitable, Callable
from pathlib import Path
from typing import Final, cast

from starlette.concurrency import run_in_threadpool
from starlette.requests import Request
from starlette.responses import JSONResponse, Response
from starlette.routing import Route

from ...core.errors import error_response
from ...core.principal import Principal
from ..storage import FeatureStorageError, empty_wal, open_feature_db

NOTES_PATH: Final = "/api/features/notes"
TEXT_MAX: Final = 2_000
NOTES_MAX: Final = 500
MIGRATIONS: Final = (
    """
    CREATE TABLE notes (id TEXT PRIMARY KEY, person TEXT NOT NULL, text TEXT NOT NULL, created_at INTEGER NOT NULL);
    CREATE INDEX notes_person ON notes (person);
    """,
)
NO_PERSON: Final = "Notes belong to a person; this caller is none."
BAD_TEXT: Final = f"A note is text of 1 to {TEXT_MAX} characters."
FULL: Final = f"You have {NOTES_MAX} notes, the most one person can keep. Delete one first."
NOT_FOUND: Final = "No such note."
UNAVAILABLE: Final = "Your notes could not be read or saved. Try again."

Note = dict[str, str | int]


# The SQL, each in a worker thread. Every statement names the person, so no one reaches another's note.


def _list(data_dir: Path, person: str) -> list[Note]:
    with open_feature_db(data_dir, "notes", MIGRATIONS) as db:
        rows = db.execute(
            "SELECT id, text, created_at FROM notes WHERE person = ? ORDER BY created_at DESC, rowid DESC", (person,)
        ).fetchall()
    return [{"id": note, "text": text, "createdAt": created} for note, text, created in rows]


def _add(data_dir: Path, person: str, text: str) -> Note | None:
    """The new note, or None when the person already keeps NOTES_MAX."""
    with open_feature_db(data_dir, "notes", MIGRATIONS) as db, db:
        db.execute("BEGIN IMMEDIATE")  # before the count, so two requests cannot both take the last place
        if db.execute("SELECT count(*) FROM notes WHERE person = ?", (person,)).fetchone()[0] >= NOTES_MAX:
            return None
        note, created = uuid.uuid4().hex, time.time_ns() // 1_000_000
        insert = "INSERT INTO notes (id, person, text, created_at) VALUES (?, ?, ?, ?)"
        db.execute(insert, (note, person, text, created))
    return {"id": note, "text": text, "createdAt": created}


def _delete(data_dir: Path, person: str, note: str) -> bool:
    with open_feature_db(data_dir, "notes", MIGRATIONS) as db:
        with db:
            db.execute("BEGIN IMMEDIATE")
            deleted = db.execute("DELETE FROM notes WHERE id = ? AND person = ?", (note, person)).rowcount > 0
        if deleted:
            empty_wal(db, "notes")
    return deleted


def _text(body: bytes) -> str | None:
    """The note's text, or None when the body holds none that can be kept."""
    try:
        value: object = json.loads(body)
        text = cast(dict[str, object], value).get("text") if isinstance(value, dict) else None
        if not isinstance(text, str) or not 0 < len(text) <= TEXT_MAX:
            return None
        text.encode("utf-8")  # refuses half a surrogate pair, which JSON can spell and SQLite cannot keep
    except (ValueError, RecursionError):
        return None
    return text


def routes(data_dir: Path) -> list[Route]:
    """The group's routes. The database is made by the first request a person sends, never here."""

    async def collection(request: Request, person: str) -> Response:
        if request.method != "POST":
            return JSONResponse({"notes": await run_in_threadpool(_list, data_dir, person)})
        text = _text(await request.body())
        if text is None:
            return error_response(400, BAD_TEXT)
        note = await run_in_threadpool(_add, data_dir, person, text)
        return error_response(400, FULL) if note is None else JSONResponse({"note": note}, status_code=201)

    async def one(request: Request, person: str) -> Response:
        if not await run_in_threadpool(_delete, data_dir, person, request.path_params["note"]):
            return error_response(404, NOT_FOUND)
        return JSONResponse({"ok": True})

    def for_a_person(serve: Callable[[Request, str], Awaitable[Response]]) -> Callable[[Request], Awaitable[Response]]:
        async def answer(request: Request) -> Response:
            person = cast(Principal, request.state.principal).context.get("person")
            if not isinstance(person, str) or not person:
                return error_response(403, NO_PERSON)
            try:
                return await serve(request, person)
            except (FeatureStorageError, sqlite3.Error, OSError) as error:
                # The kind only: SQLite's own messages can quote a stored value.
                line = {"service": "clinicle-app", "event": "feature-storage-failed", "database": "notes",
                        "error": type(error).__name__}  # fmt: skip
                print(json.dumps(line), file=sys.stderr, flush=True)
                return error_response(503, UNAVAILABLE)

        return answer

    return [
        Route(NOTES_PATH, for_a_person(collection), methods=["GET", "POST"]),
        # `:path`, so a trailing or extra slash is answered here, never redirected (the server reads no redirect).
        Route(NOTES_PATH + "/{note:path}", for_a_person(one), methods=["DELETE"]),
    ]
