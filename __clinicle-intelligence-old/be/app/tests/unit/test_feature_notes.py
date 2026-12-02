"""The notes feature (group `feature-notes`): each person's own notes, in `features/notes.db`. Synthetic text only."""

from __future__ import annotations

import asyncio
import itertools
import json
import re
import sqlite3
import time
from collections.abc import Iterator
from contextlib import closing
from pathlib import Path
from typing import Any

import httpx
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from clinicle_app.app import create_app
from clinicle_app.core.principal import PrincipalVerifier, sign_principal
from clinicle_app.features import storage
from clinicle_app.settings import AppSettings
from clinicle_app.sidecar import build_services, parse_handshake

KEY = bytes(range(32))
NOTES = "/api/features/notes"
ALICE, BOB = "p_synthetic-alice", "p_synthetic-bob"
NOBODY = object()
REQUEST_IDS = itertools.count()


def app_for(data_dir: Path, groups: list[str] | None = None) -> FastAPI:
    """The app as the sidecar builds it from a handshake naming these groups."""
    line = {"v": 1, "key": KEY.hex(), "socket": "/s", "groups": ["feature-notes"] if groups is None else groups}
    settings = AppSettings.from_environ({"OMB_DATA_DIR": str(data_dir)})
    return create_app(PrincipalVerifier(KEY), build_services(settings, parse_handshake(json.dumps(line))))


def signed(method: str, path: str, person: object = ALICE) -> dict[str, str]:
    claims: dict[str, object] = {
        "rid": f"r-{next(REQUEST_IDS)}",
        "iat": time.time_ns() // 1_000_000,
        "method": method,
        "path": path,
        "auth": {"kind": "loopback", "scopes": ["client"]},
    }
    if person is not NOBODY:
        claims["ctx"] = {"person": person}
    return {"x-clinicle-principal": sign_principal(KEY, claims)}


@pytest.fixture
def client(tmp_path: Path) -> Iterator[TestClient]:
    with TestClient(app_for(tmp_path), base_url="http://python-app") as test_client:
        yield test_client


def ask(client: TestClient, method: str, path: str = NOTES, person: object = ALICE, **request: Any) -> Any:
    return client.request(method, path, headers=signed(method, path, person), follow_redirects=False, **request)


def add(client: TestClient, text: str, person: object = ALICE) -> dict[str, Any]:
    response = ask(client, "POST", person=person, json={"text": text})
    assert response.status_code == 201, response.text
    return response.json()["note"]


def listed(client: TestClient, person: object = ALICE) -> list[dict[str, Any]]:
    response = ask(client, "GET", person=person)
    assert response.status_code == 200, response.text
    return response.json()["notes"]


def database(data_dir: Path) -> sqlite3.Connection:
    return sqlite3.connect(data_dir / "features" / "notes.db", timeout=5.0, isolation_level=None)


def seed(data_dir: Path, person: str, count: int) -> None:
    with closing(database(data_dir)) as db, db:
        db.execute("BEGIN")
        db.executemany(
            "INSERT INTO notes (id, person, text, created_at) VALUES (?, ?, 'seeded', 0)",
            [(f"{person}-{n}", person) for n in range(count)],
        )


@pytest.mark.parametrize("groups", [[], ["announcements", "feature-other"], ["feature-notes-2"]])
def test_the_routes_and_the_database_exist_only_while_the_handshake_names_the_group(
    tmp_path: Path, groups: list[str]
) -> None:
    with TestClient(app_for(tmp_path, groups), base_url="http://python-app") as off:
        for method, path in (("GET", NOTES), ("POST", NOTES), ("DELETE", f"{NOTES}/abc")):
            response = ask(off, method, path, json={"text": "synthetic"})
            assert (response.status_code, response.json()) == (404, {"error": f"no route: {method} {path}"})
    assert not (tmp_path / "features").exists()


def test_a_handshake_without_groups_serves_no_feature(tmp_path: Path) -> None:
    settings = AppSettings.from_environ({"OMB_DATA_DIR": str(tmp_path)})
    handshake = parse_handshake(json.dumps({"v": 1, "key": KEY.hex(), "socket": "/s"}))
    assert build_services(settings, handshake).features == []
    assert build_services(settings).features == []


def test_nothing_is_made_before_the_first_request(tmp_path: Path) -> None:
    app_for(tmp_path)
    assert not (tmp_path / "features").exists()


def test_a_note_is_added_listed_newest_first_and_deleted(client: TestClient) -> None:
    assert listed(client) == []
    before = time.time_ns() // 1_000_000
    first = add(client, "synthetic: order more gloves")
    second = add(client, "synthetic: \u0645\u0644\u0627\u062d\u0638\u0629 \U0001f600\u0000 two\nlines")
    assert set(first) == {"id", "text", "createdAt"}
    assert re.fullmatch(r"[A-Za-z0-9_-]{1,64}", first["id"])  # CLIENT_ALLOW's `[\w-]{1,64}` (request-auth.ts)
    assert before <= first["createdAt"] <= time.time_ns() // 1_000_000
    assert first["id"] != second["id"]
    assert listed(client) == [second, first]
    deleted = ask(client, "DELETE", f"{NOTES}/{first['id']}")
    assert (deleted.status_code, deleted.json()) == (200, {"ok": True})
    assert listed(client) == [second]
    again = ask(client, "DELETE", f"{NOTES}/{first['id']}")
    assert (again.status_code, again.json()) == (404, {"error": "No such note."})


def test_notes_are_kept_across_a_restart(tmp_path: Path) -> None:
    with TestClient(app_for(tmp_path), base_url="http://python-app") as one:
        note = add(one, "synthetic: kept")
    with TestClient(app_for(tmp_path), base_url="http://python-app") as two:
        assert listed(two) == [note]


@pytest.mark.parametrize("person", [NOBODY, None, "", 7, ["p_x"]])
def test_without_a_person_every_method_is_refused_and_nothing_is_made(
    client: TestClient, tmp_path: Path, person: object
) -> None:
    for method, path in (("GET", NOTES), ("POST", NOTES), ("DELETE", f"{NOTES}/abc")):
        response = ask(client, method, path, person, json={"text": "synthetic"})
        assert (response.status_code, response.json()) == (
            403,
            {"error": "Notes belong to a person; this caller is none."},
        )
    assert not (tmp_path / "features").exists()


def test_one_person_never_lists_or_deletes_anothers(client: TestClient) -> None:
    bobs = add(client, "synthetic: bob only", BOB)
    assert listed(client, ALICE) == []
    refused = ask(client, "DELETE", f"{NOTES}/{bobs['id']}", ALICE)
    # The same answer as for an id nobody has, so it says nothing about what exists.
    assert (refused.status_code, refused.json()) == (404, {"error": "No such note."})
    assert listed(client, BOB) == [bobs]


@pytest.mark.parametrize("path", [f"{NOTES}/", f"{NOTES}/abc/", f"{NOTES}/a/b", f"{NOTES}/%27%20OR%201=1--"])
def test_an_odd_path_below_the_prefix_deletes_nothing_and_never_redirects(client: TestClient, path: str) -> None:
    note = add(client, "synthetic: stays")
    assert ask(client, "DELETE", path).status_code == 404
    assert ask(client, "GET", path).status_code == 405
    assert listed(client) == [note]


def test_other_methods_are_refused_in_the_apps_shape(client: TestClient) -> None:
    for method, path in (("PUT", NOTES), ("DELETE", NOTES), ("POST", f"{NOTES}/abc")):
        response = ask(client, method, path)
        assert (response.status_code, response.json()) == (405, {"error": "method not allowed"})


@pytest.mark.parametrize(
    "body",
    [
        b"",
        b"not json",
        b"\xff\xfe\xfd",
        b"null",
        b'"text"',
        b'["text"]',
        b"{}",
        b'{"text": 7}',
        b'{"text": null}',
        b'{"text": ["a"]}',
        b'{"text": ""}',
        json.dumps({"text": "x" * 2001}).encode(),
        b'{"text": "half a pair \\ud800"}',
        b"[" * 100_000 + b"]" * 100_000,
    ],
)
def test_a_text_outside_the_limits_is_refused_and_not_stored(client: TestClient, body: bytes) -> None:
    response = ask(client, "POST", content=body)
    assert (response.status_code, response.json()) == (400, {"error": "A note is text of 1 to 2000 characters."})
    assert listed(client) == []


@pytest.mark.parametrize("text", ["x", "x" * 2000, "\U0001f600" * 2000, " "])
def test_the_limits_themselves_are_accepted_counted_in_characters(client: TestClient, text: str) -> None:
    assert add(client, text)["text"] == text
    assert [note["text"] for note in listed(client)] == [text]


def test_a_person_keeps_at_most_500_notes(client: TestClient, tmp_path: Path) -> None:
    assert listed(client) == []  # makes the database
    seed(tmp_path, ALICE, 499)
    last = add(client, "synthetic: the 500th")
    full = ask(client, "POST", json={"text": "synthetic: one too many"})
    assert (full.status_code, full.json()) == (
        400,
        {"error": "You have 500 notes, the most one person can keep. Delete one first."},
    )
    assert len(listed(client)) == 500
    add(client, "synthetic: another person's own count", BOB)
    assert ask(client, "DELETE", f"{NOTES}/{last['id']}").status_code == 200
    add(client, "synthetic: room again")


def test_requests_at_once_cannot_pass_the_limit(tmp_path: Path) -> None:
    app = app_for(tmp_path)
    with TestClient(app, base_url="http://python-app") as client:
        assert listed(client) == []
        seed(tmp_path, ALICE, 499)

    async def run(holder: sqlite3.Connection) -> list[int]:
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://python-app") as http:
            posts = [
                asyncio.create_task(http.post(NOTES, headers=signed("POST", NOTES), json={"text": "synthetic"}))
                for _ in range(3)
            ]
            await asyncio.sleep(0.5)  # all three are in, waiting while another connection holds the write lock
            holder.execute("ROLLBACK")
            return sorted([(await post).status_code for post in posts])

    with closing(database(tmp_path)) as holder:
        holder.execute("BEGIN IMMEDIATE")
        assert asyncio.run(run(holder)) == [201, 400, 400]
        assert holder.execute("SELECT count(*) FROM notes").fetchone()[0] == 500


def test_a_write_that_waits_for_the_database_leaves_the_event_loop_free(tmp_path: Path) -> None:
    """The server pings the app's event loop and restarts it when it does not answer (sidecar.ts)."""
    app = app_for(tmp_path)
    with TestClient(app, base_url="http://python-app") as client:
        assert listed(client) == []
    live = "/internal/live"
    claims: dict[str, object] = {"rid": "live", "iat": time.time_ns() // 1_000_000, "method": "GET", "path": live,
                                 "auth": {"kind": "loopback", "scopes": ["admin"], "trust": "service"}}  # fmt: skip
    ping = {"x-clinicle-principal": sign_principal(KEY, claims, internal=True)}

    async def run(holder: sqlite3.Connection) -> None:
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://python-app") as http:
            posted = asyncio.create_task(
                http.post(NOTES, headers=signed("POST", NOTES), json={"text": "synthetic: waits"})
            )
            await asyncio.sleep(0.2)
            started = time.monotonic()
            assert (await http.get(live, headers=ping)).status_code == 200
            assert time.monotonic() - started < 2 and not posted.done()
            holder.execute("ROLLBACK")
            assert (await posted).status_code == 201

    with closing(database(tmp_path)) as holder:
        holder.execute("BEGIN IMMEDIATE")
        asyncio.run(run(holder))


MARK_HEAD, MARK_TAIL = b"SYNTHETIC-ERASE-HEAD", b"SYNTHETIC-ERASE-TAIL"


def files(data_dir: Path) -> tuple[bytes, bytes]:
    folder = data_dir / "features"
    return (folder / "notes.db").read_bytes(), (folder / "notes.db-wal").read_bytes()


@pytest.mark.parametrize("checkpointed", [True, False], ids=["in-the-database", "still-in-the-wal"])
@pytest.mark.parametrize("filler", ["x" * 40, "\U0001f600" * 1900], ids=["short", "over-a-page"])
def test_a_deleted_notes_text_is_left_in_neither_the_database_nor_its_wal(
    client: TestClient, tmp_path: Path, checkpointed: bool, filler: str
) -> None:
    kept = add(client, "synthetic: stays")
    with closing(database(tmp_path)) as other:
        # Open throughout, as a backup or another request may be: the app's own close then checkpoints nothing.
        other.execute("SELECT count(*) FROM notes").fetchone()
        note = add(client, f"{MARK_HEAD.decode()}{filler}{MARK_TAIL.decode()}")
        if checkpointed:
            assert other.execute("PRAGMA wal_checkpoint(TRUNCATE)").fetchone()[0] == 0
        main, wal = files(tmp_path)
        where = main if checkpointed else wal
        assert MARK_HEAD in where and MARK_TAIL in where
        assert ask(client, "DELETE", f"{NOTES}/{note['id']}").status_code == 200
        for content in files(tmp_path):
            assert MARK_HEAD not in content and MARK_TAIL not in content
        assert listed(client) == [kept]


def test_a_delete_still_answers_when_a_reader_keeps_the_wal_and_says_so(
    client: TestClient, tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    note = add(client, "synthetic-secret-body")
    monkeypatch.setattr(storage, "BUSY_TIMEOUT_S", 0.2)
    with closing(database(tmp_path)) as reader:
        reader.execute("BEGIN")
        reader.execute("SELECT count(*) FROM notes").fetchone()
        capsys.readouterr()
        response = ask(client, "DELETE", f"{NOTES}/{note['id']}")
        assert (response.status_code, response.json()) == (200, {"ok": True})
        reader.execute("ROLLBACK")
    said = capsys.readouterr().err
    assert [json.loads(line) for line in said.splitlines()] == [
        {"service": "clinicle-app", "event": "feature-wal-not-emptied", "database": "notes"}
    ]
    assert listed(client) == []


def test_the_checkpoint_after_a_delete_never_holds_other_peoples_writes_for_seconds(tmp_path: Path) -> None:
    """The checkpoint holds the write lock while it waits for a reader: it waits a moment, then logs and lets go."""
    app = app_for(tmp_path)
    with TestClient(app, base_url="http://python-app") as client:
        note = add(client, "synthetic: to delete")

    async def run() -> tuple[int, int, float]:
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://python-app") as http:
            path = f"{NOTES}/{note['id']}"
            deleted = asyncio.create_task(http.delete(path, headers=signed("DELETE", path)))
            await asyncio.sleep(0.3)  # the delete has committed and its checkpoint waits for the reader
            started = time.monotonic()
            posted = await http.post(NOTES, headers=signed("POST", NOTES, BOB), json={"text": "synthetic: bob"})
            waited = time.monotonic() - started
            return (await deleted).status_code, posted.status_code, waited

    with closing(database(tmp_path)) as reader:
        reader.execute("BEGIN")
        reader.execute("SELECT count(*) FROM notes").fetchone()
        try:
            deleted, posted, waited = asyncio.run(run())
        finally:
            reader.execute("ROLLBACK")
    assert (deleted, posted) == (200, 201)
    assert waited < 1.5, waited


def test_the_checkpoint_gives_the_connection_its_busy_timeout_back(tmp_path: Path) -> None:
    with storage.open_feature_db(tmp_path, "notes", ()) as db:
        storage.empty_wal(db, "notes")
        assert db.execute("PRAGMA busy_timeout").fetchone()[0] == int(storage.BUSY_TIMEOUT_S * 1000)


def test_a_checkpoint_that_cannot_run_is_logged_not_raised(tmp_path: Path, capsys: pytest.CaptureFixture[str]) -> None:
    with storage.open_feature_db(tmp_path, "notes", ()) as db:
        pass
    storage.empty_wal(db, "notes")  # closed: any SQLite error
    assert "feature-wal-not-emptied" in capsys.readouterr().err


def test_a_database_that_cannot_be_opened_is_a_503_that_names_no_content(
    client: TestClient, tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    elsewhere = tmp_path / "elsewhere"
    elsewhere.write_bytes(b"")
    (tmp_path / "features").mkdir()
    (tmp_path / "features" / "notes.db").symlink_to(elsewhere)
    unavailable = (503, {"error": "Your notes could not be read or saved. Try again."})
    for method, path in (("GET", NOTES), ("POST", NOTES), ("DELETE", f"{NOTES}/abc")):
        response = ask(client, method, path, json={"text": "synthetic-secret-body"})
        assert (response.status_code, response.json()) == unavailable
    assert elsewhere.read_bytes() == b""
    said = capsys.readouterr().err
    assert "feature-storage-failed" in said and "synthetic-secret-body" not in said


def test_a_stored_text_that_cannot_be_read_is_a_503_and_never_logged(
    client: TestClient, tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    assert listed(client) == []
    with closing(database(tmp_path)) as db:
        # Edited by hand into bytes that are no UTF-8: SQLite's error message quotes the value.
        db.execute(
            "INSERT INTO notes VALUES ('a', ?, CAST(x'53454352455442ff' AS TEXT), 0)",
            (ALICE,),
        )
    response = ask(client, "GET")
    assert response.status_code == 503
    said = capsys.readouterr().err
    assert "feature-storage-failed" in said and "SECRETB" not in said
