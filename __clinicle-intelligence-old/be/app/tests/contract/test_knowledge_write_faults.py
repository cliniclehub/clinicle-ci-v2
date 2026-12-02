"""Slice 4c2 with the app as the Knowledge Base's writer, on the real server: writes at once, a backup and a move during
writes, and the faults (the app killed mid-write, a write past its 30 s, the server gone, the writer's lease lost).

Writes are held where a sealed test arms them (writer.py pause_points, OMB_TEST_KB_WRITE_PAUSE, which the server hands
only to a sealed run's app): before the write asks to commit, between that and its rename, between a PDF's original and
its index, between a deletion's removals. Concurrent runs are checked against TypeScript replaying the order the app
took the agent's lock in, which the index records (each new file is appended).
"""

from __future__ import annotations

import json
import os
import shutil
import signal
import tempfile
import threading
import time
from collections.abc import Callable, Iterator
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from typing import Any, cast

import httpx
import pytest

from .kb_write_harness import PDF_NEXT, PDF_PAGES, WRITER, mode_env, wait_for_writer
from .launcher import TsServer, launch, relaunch
from .test_knowledge_contract import Stubs, _seeder, stubs
from .test_shadow_contract import _pdf_of

pytestmark = [
    pytest.mark.contract,
    pytest.mark.skipif(os.name != "posix", reason="the Python app serves a Unix socket"),
]
__all__ = ["stubs"]

NO_STORE = "private, no-store"
UNAVAILABLE = {"error": "The Python app is not running."}
TIMEOUT = {"error": "The Python app did not answer in time."}
BAD_REPLY = {"error": "The Python app sent a reply the server could not read."}
PDF = {"content-type": "application/pdf"}
BACKING_UP = {"error": "A workspace backup is in progress. Try again when it finishes."}
NOT_QUIET = "Wait for bot turns, approvals, sign-ins, and computer actions to finish before backing up or restoring."


def _client(server: TsServer, seconds: float = 90) -> httpx.Client:
    return httpx.Client(base_url=server.url, timeout=seconds)


def _bot(client: httpx.Client, name: str) -> str:
    created = client.post(
        "/api/bots", json={"name": name, "modelSelection": {"instanceId": "claude", "model": "claude-sonnet-5"}}
    )
    assert created.status_code == 201, created.text
    return cast(str, created.json()["bot"]["id"])


def _kb(bot: str, rest: str = "") -> str:
    return f"/api/bots/{bot}/knowledge{rest}"


def _index(server: TsServer, bot: str) -> dict[str, Any]:
    path = server.data_dir / "knowledge-base" / f"{bot}.json"
    return cast(dict[str, Any], json.loads(path.read_bytes())) if path.exists() else {"version": 1, "documents": []}


def _names(server: TsServer) -> list[str]:
    root = server.data_dir / "knowledge-base"
    return sorted(path.relative_to(root).as_posix() for path in root.rglob("*")) if root.exists() else []


def _eventually(check: Callable[[], bool], seconds: float = 20) -> bool:
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        if check():
            return True
        time.sleep(0.05)
    return check()


class Pause:
    """A point a write waits at, armed and let go by this test."""

    def __init__(self, server: TsServer, point: str) -> None:
        self.folder = server.data_dir / "python-app"
        self.armed = self.folder / f"kb-write-pause-{point}"
        self.reached = self.folder / f"kb-write-paused-{point}"

    def arm(self) -> None:
        self.reached.unlink(missing_ok=True)
        self.armed.write_bytes(b"")

    def wait(self, seconds: float = 20) -> None:
        assert _eventually(self.reached.exists, seconds), "the write did not reach the armed point"

    def let_go(self) -> None:
        self.armed.unlink(missing_ok=True)


def _in_background(work: Callable[[], httpx.Response]) -> tuple[threading.Thread, list[httpx.Response | BaseException]]:
    answers: list[httpx.Response | BaseException] = []

    def run() -> None:
        try:
            answers.append(work())
        except BaseException as error:
            answers.append(error)

    thread = threading.Thread(target=run, daemon=True)
    thread.start()
    return thread, answers


def _answer(answers: list[httpx.Response | BaseException]) -> httpx.Response:
    assert answers, "no answer yet"
    answer = answers[0]
    if isinstance(answer, BaseException):
        raise answer
    return answer


@pytest.fixture
def writer(node: str, stubs: Stubs) -> Iterator[TsServer]:
    for stub in stubs.all():
        stub.reset()
    # A home of its own outside the data folder, as a backup needs (no provider login is kept inside what it copies).
    home = Path(tempfile.mkdtemp(prefix="omb-kb-home-", dir="/tmp"))
    server = launch(node, mode_env(stubs, WRITER, pause=True) | _home_env(home), seed=_seeder(stubs))
    try:
        wait_for_writer(server)
        yield server
    finally:
        server.stop()
        server.remove()
        shutil.rmtree(home, ignore_errors=True)


def _home_env(home: Path) -> dict[str, str]:
    """Every login folder the server knows, under `home`."""
    return {
        "HOME": str(home),
        "USERPROFILE": str(home),
        "XDG_CONFIG_HOME": str(home / ".config"),
        "XDG_CACHE_HOME": str(home / ".cache"),
        "XDG_DATA_HOME": str(home / ".local" / "share"),
    }


def _upload(client: httpx.Client, bot: str, name: str, text: str, **more: object) -> httpx.Response:
    return client.post(_kb(bot), json={"name": name, "text": text, **more})


def test_writes_at_once_take_one_agents_lock_in_turn_as_typescript_would_in_that_order(
    node: str, stubs: Stubs, writer: TsServer
) -> None:
    with _client(writer) as client:
        empty, full, named, mixed, pdfs = (_bot(client, name) for name in ("Empty", "Full", "Named", "Mixed", "Pdfs"))
        many = [_bot(client, f"Ward {index}") for index in range(8)]
    texts = [f"Ward note {index}: the morning round starts at {index + 6} o'clock." for index in range(33)]

    def at_once(calls: list[Callable[[httpx.Client], httpx.Response]]) -> list[httpx.Response]:
        with ThreadPoolExecutor(len(calls)) as pool:

            def one(call: Callable[[httpx.Client], httpx.Response]) -> httpx.Response:
                with _client(writer) as own:
                    return call(own)

            return list(pool.map(one, calls))

    # 32 at once to an empty agent: 32 files; 33 to another: exactly one is refused as full.
    started = time.perf_counter()
    answers = at_once([lambda c, i=i: _upload(c, empty, f"Note {i:02d}.txt", texts[i]) for i in range(32)])
    python_wall = time.perf_counter() - started
    assert [answer.status_code for answer in answers] == [200] * 32
    assert len(_index(writer, empty)["documents"]) == 32
    answers = at_once([lambda c, i=i: _upload(c, full, f"Note {i:02d}.txt", texts[i]) for i in range(33)])
    assert sorted(answer.status_code for answer in answers) == [200] * 32 + [422]
    refused = next(answer for answer in answers if answer.status_code == 422)
    assert refused.json() == {"error": "This Knowledge Base holds up to 32 files."}
    # 8 under one name: one is added, seven are told the winner's id.
    answers = at_once(
        [lambda c, i=i: _upload(c, named, "Rota.md", f"Rota version {i}: nights by Omar.") for i in range(8)]
    )
    assert sorted(answer.status_code for answer in answers) == [200] + [409] * 7
    (winner,) = _index(writer, named)["documents"]
    assert {answer.json()["documentId"] for answer in answers if answer.status_code == 409} == {winner["id"]}
    # 8 agents at once.
    answers = at_once([lambda c, bot=bot: _upload(c, bot, "Shift.txt", f"Shift notes for {bot}.") for bot in many])
    assert [answer.status_code for answer in answers] == [200] * 8
    # Edits, a delete, the switch and uploads mixed on one agent: no write is lost.
    with _client(writer) as client:
        for index in range(4):
            assert _upload(client, mixed, f"Base {index}.txt", f"Base note {index} about beds.").status_code == 200
        base = _index(writer, mixed)["documents"]
    calls: list[Callable[[httpx.Client], httpx.Response]] = [
        lambda c: c.patch(_kb(mixed, f"/{base[0]['id']}"), json={"name": "Renamed base.txt"}),
        lambda c: c.delete(_kb(mixed, f"/{base[1]['id']}")),
        lambda c: c.put(_kb(mixed, "/enabled"), json={"enabled": True}),
        lambda c: c.patch(_kb(mixed, f"/{base[2]['id']}"), json={"text": "Base note two, rewritten."}),
        *[lambda c, i=i: _upload(c, mixed, f"Mixed {i}.txt", f"Mixed note {i} about meals.") for i in range(8)],
    ]
    answers = at_once(calls)
    assert [answer.status_code for answer in answers] == [200] * len(calls)
    names = sorted(document["name"] for document in _index(writer, mixed)["documents"])
    assert names == sorted(
        ["Renamed base.txt", base[2]["name"], base[3]["name"], *[f"Mixed {i}.txt" for i in range(8)]]
    )
    # Two PDFs, text uploads and the delete of a PDF at once: the originals left are exactly the files' revisions.
    with _client(writer) as client:
        first = client.post(_kb(pdfs, "/pdf"), params={"name": "First.pdf"}, content=_pdf_of(PDF_PAGES), headers=PDF)
        assert first.status_code == 200, first.text
        first_id = _index(writer, pdfs)["documents"][0]["id"]
    calls = [
        lambda c: c.post(_kb(pdfs, "/pdf"), params={"name": "Second.pdf"}, content=_pdf_of(PDF_NEXT), headers=PDF),
        lambda c: c.post(
            _kb(pdfs, "/pdf"), params={"name": "Third.pdf"}, content=_pdf_of(["Third handbook page."]), headers=PDF
        ),
        lambda c: c.delete(_kb(pdfs, f"/{first_id}")),
        *[lambda c, i=i: _upload(c, pdfs, f"Text {i}.txt", f"Text note {i} for the PDFs.") for i in range(4)],
    ]
    answers = at_once(calls)
    assert [answer.status_code for answer in answers] == [200] * len(calls), [answer.text for answer in answers]
    revisions = {
        f"{document['revision']}.pdf" for document in _index(writer, pdfs)["documents"] if "revision" in document
    }
    assert len(revisions) == 2
    assert sorted(path.name for path in (writer.data_dir / "knowledge-base" / f"{pdfs}.pdfs").iterdir()) == sorted(
        revisions
    )
    assert not any(name.endswith(".tmp") for name in _names(writer)), _names(writer)
    # TypeScript, given the same uploads in the order the app took them (each file is appended as it is written),
    # writes the same bytes.
    taken = {bot: _index(writer, bot)["documents"] for bot in (empty, full)}
    replay = launch(node, mode_env(stubs, None), seed=_seeder(stubs))
    try:
        with _client(replay) as client:
            for bot, documents in taken.items():
                twin = _bot(client, "Twin")
                for document in documents:
                    assert _upload(client, twin, document["name"], document["text"]).status_code == 200
                if bot == full:
                    left = next(text for index, text in enumerate(texts) if text not in {d["text"] for d in documents})
                    assert _upload(client, twin, "Left over.txt", left).status_code == 422
                assert (replay.data_dir / "knowledge-base" / f"{twin}.json").read_bytes() == (
                    writer.data_dir / "knowledge-base" / f"{bot}.json"
                ).read_bytes()
            parallel = _bot(client, "Parallel")

        def upload_there(index: int) -> int:
            with _client(replay) as own:
                return _upload(own, parallel, f"Note {index:02d}.txt", texts[index]).status_code

        started = time.perf_counter()
        with ThreadPoolExecutor(32) as pool:
            assert list(pool.map(upload_there, range(32))) == [200] * 32
        print(f"32 uploads at once: python {python_wall:.2f} s, typescript {time.perf_counter() - started:.2f} s")
    finally:
        replay.stop()
        replay.remove()


def test_a_write_past_its_time_lands_only_if_it_had_committed_and_a_backup_waits_for_it(writer: TsServer) -> None:
    """Held past the group's 30 s: a write that had committed gets one timeout more and answers 200; one that had
    not is answered 504 and never lands. A backup started while that one still holds its agent's lock waits for it
    (the app's quiesce) and then backs up the folder without it; writes go on once the backup ends."""
    with _client(writer) as client:
        landed, dropped = _bot(client, "Landed"), _bot(client, "Dropped")
    rename, commit = Pause(writer, "rename"), Pause(writer, "commit")
    rename.arm()
    late, late_answers = _in_background(
        lambda: _client(writer).post(_kb(landed), json={"name": "Late.txt", "text": "A late but committed note."})
    )
    rename.wait()
    commit.arm()
    gave_up, gave_up_answers = _in_background(
        lambda: _client(writer).post(_kb(dropped), json={"name": "Lost.txt", "text": "A note that never lands."})
    )
    commit.wait()
    gave_up.join(45)
    answer = _answer(gave_up_answers)
    assert (answer.status_code, answer.json(), answer.headers["cache-control"]) == (504, TIMEOUT, NO_STORE)
    assert late.is_alive(), "the committed write was answered 504"
    rename.let_go()
    late.join(45)
    answer = _answer(late_answers)
    assert answer.status_code == 200 and [document["name"] for document in answer.json()["documents"]] == [
        "Late.txt"
    ], answer.text
    # The backup: its flush waits for the write still holding its lock, which then may not commit.
    started = time.monotonic()
    backup, backup_answers = _in_background(
        lambda: _client(writer, 120).post(
            "/api/workspace-backup/export", json={"password": "a long synthetic password"}
        )
    )
    time.sleep(2)
    assert backup.is_alive(), "the backup did not wait for the write the app still held"
    # A move cannot begin meanwhile, so its hold and its release never meet the backup's (KnowledgeHolder).
    with _client(writer) as client:
        move = client.post("/api/move/freeze", json={"cloud": "https://cloud.example.test"})
        assert (move.status_code, move.json()) == (503, BACKING_UP), move.text
    commit.let_go()
    backup.join(60)
    answer = _answer(backup_answers)
    assert answer.status_code == 200, answer.text
    assert time.monotonic() - started >= 2
    assert not (writer.data_dir / "knowledge-base" / f"{dropped}.json").exists(), "a write answered 504 landed"
    with _client(writer) as client:
        assert client.get(_kb(dropped)).json()["documents"] == []
        assert _upload(client, dropped, "After.txt", "Written once the backup ended.").status_code == 200


def test_a_move_freeze_waits_for_a_write_refuses_the_rest_and_lifting_it_lets_them_in(writer: TsServer) -> None:
    with _client(writer) as client:
        bot = _bot(client, "Moving")
    rename = Pause(writer, "rename")
    rename.arm()
    write, write_answers = _in_background(
        lambda: _client(writer).post(_kb(bot), json={"name": "Moving.txt", "text": "Written as the move began."})
    )
    rename.wait()
    freeze, freeze_answers = _in_background(
        lambda: _client(writer).post("/api/move/freeze", json={"cloud": "https://cloud.example.test"})
    )
    time.sleep(1.5)
    assert freeze.is_alive(), "the freeze did not wait for the write"
    # Nor can a backup begin while a move waits for the app.
    with _client(writer) as client:
        export = client.post("/api/workspace-backup/export", json={"password": "a long synthetic password"})
        assert (export.status_code, export.json()["error"]) == (409, NOT_QUIET), export.text
    rename.let_go()
    write.join(30)
    freeze.join(30)
    assert _answer(write_answers).status_code == 200
    assert _answer(freeze_answers).json() == {"frozen": True}
    with _client(writer) as client:
        refused = _upload(client, bot, "Frozen.txt", "Refused while frozen.")
        assert refused.status_code == 409 and refused.json()["code"] == "moved", refused.text
        assert client.get(_kb(bot)).status_code == 200
        assert client.request("DELETE", "/api/move/freeze", json={}).json() == {"frozen": False}
        assert _upload(client, bot, "Thawed.txt", "Written once the freeze lifted.").status_code == 200
        assert [document["name"] for document in _index(writer, bot)["documents"]] == ["Moving.txt", "Thawed.txt"]


def _app_pid(server: TsServer) -> int:
    with _client(server) as client:
        return cast(int, client.get("/api/python/health").json()["pid"])


def _restarted(server: TsServer, old: int) -> int:
    def ready() -> bool:
        with _client(server) as client:
            answer = client.get("/api/python/health")
        return answer.status_code == 200 and answer.json().get("pid") != old

    assert _eventually(ready, 30), "the app did not come back"
    return _app_pid(server)


def _killed_at(server: TsServer, point: str, request: Callable[[httpx.Client], httpx.Response]) -> httpx.Response:
    """`request` held at `point` while the app is killed outright: what the caller is answered."""
    pause = Pause(server, point)
    pause.arm()
    pid = _app_pid(server)
    write, answers = _in_background(lambda: request(_client(server)))
    pause.wait()
    os.kill(pid, signal.SIGKILL)
    pause.let_go()
    write.join(30)
    return _answer(answers)


def test_the_app_killed_mid_write_leaves_the_old_or_the_new_folder_and_node_answers_until_it_is_back(
    writer: TsServer,
) -> None:
    folder = writer.data_dir / "knowledge-base"
    with _client(writer) as client:
        bot, other = _bot(client, "Crash"), _bot(client, "Gone soon")
        assert _upload(client, bot, "Before.txt", "Written before the crash.").status_code == 200
    before = (folder / f"{bot}.json").read_bytes()
    # Killed between the commit and the rename: 502, private; the index is the old one (a temp file is left, as Node's
    # own crash leaves one).
    pid = _app_pid(writer)
    answer = _killed_at(writer, "rename", lambda c: _upload(c, bot, "Crash.txt", "Never renamed."))
    assert (answer.status_code, answer.json(), answer.headers["cache-control"]) == (502, BAD_REPLY, NO_STORE)
    assert (folder / f"{bot}.json").read_bytes() == before
    pid = _restarted(writer, pid)
    with _client(writer) as client:
        assert _upload(client, bot, "After.txt", "Written once the app was back.").status_code == 200
    # Killed between a PDF's original and its index: 502; the original is left, and the agent's next save prunes it.
    answer = _killed_at(
        writer,
        "index",
        lambda c: c.post(_kb(bot, "/pdf"), params={"name": "Orphan.pdf"}, content=_pdf_of(PDF_NEXT), headers=PDF),
    )
    assert (answer.status_code, answer.json(), answer.headers["cache-control"]) == (502, BAD_REPLY, NO_STORE)
    originals = folder / f"{bot}.pdfs"
    assert len(list(originals.iterdir())) == 1 and not any(
        "revision" in document for document in _index(writer, bot)["documents"]
    )
    # While no app is ready (a second crash waits 3 s to restart): writes 503, private; reads from Node; a PDF 503; an
    # agent deleted has its files removed here.
    with _client(writer) as client:
        assert _eventually(lambda: client.get("/api/python/health").status_code != 200, 10)
        down = _upload(client, bot, "Down.txt", "Refused while the app is down.")
        assert (down.status_code, down.json(), down.headers["cache-control"]) == (503, UNAVAILABLE, NO_STORE)
        read = client.get(_kb(bot))
        assert read.status_code == 200 and [document["name"] for document in read.json()["documents"]] == [
            "Before.txt",
            "After.txt",
        ]
        pdf = client.post(_kb(bot, "/pdf"), params={"name": "Down.pdf"}, content=_pdf_of(PDF_PAGES), headers=PDF)
        assert (pdf.status_code, pdf.json(), pdf.headers["cache-control"]) == (503, UNAVAILABLE, NO_STORE)
        (folder / f"{other}.json").write_text('{"version":1,"documents":[]}')
        (folder / f"{other}.pdfs").mkdir()
        (folder / f"{other}.pdfs" / "x.pdf").write_bytes(b"%PDF-1.4")
        assert client.delete(f"/api/bots/{other}").status_code == 200
        assert not [name for name in _names(writer) if name.startswith(other)], _names(writer)
        assert client.get("/api/python/health").status_code != 200, "the app came back before the checks ended"
    pid = _restarted(writer, pid)
    with _client(writer) as client:
        assert _upload(client, bot, "Prune.txt", "The next save prunes the orphan.").status_code == 200
    assert list(originals.iterdir()) == []
    # Killed during an agent's deletion: the server removes what is left itself once the app is gone.
    with _client(writer) as client:
        assert (
            client.post(
                _kb(bot, "/pdf"), params={"name": "Kept.pdf"}, content=_pdf_of(PDF_PAGES), headers=PDF
            ).status_code
            == 200
        )
    answer = _killed_at(writer, "delete", lambda c: c.delete(f"/api/bots/{bot}"))
    assert answer.status_code == 200, answer.text
    assert not [name for name in _names(writer) if name.startswith(bot) and not name.endswith(".tmp")], _names(writer)


def test_a_frozen_copys_restarted_app_is_held_still_again(node: str, writer: TsServer) -> None:
    folder = writer.data_dir / "knowledge-base"
    with _client(writer) as client:
        bot = _bot(client, "Frozen")
        assert _upload(client, bot, "Before.txt", "Written before the move.").status_code == 200
        frozen = client.post("/api/move/freeze", json={"cloud": "https://cloud.example.test"})
        assert frozen.json() == {"frozen": True}, frozen.text

    def held_still(server: TsServer) -> None:
        # A held app reads a damaged file without setting it aside: the frozen copy is left as it is.
        time.sleep(1)
        (folder / f"{bot}.json").write_bytes(b"{ torn")
        with _client(server) as client:
            # The overview, which reads every agent's file and asks no readiness.
            read = client.get("/api/knowledge-bases")
        assert read.status_code == 200, read.text
        listed = {summary["botId"]: summary["documents"] for summary in read.json()["knowledgeBases"]}
        assert listed[bot] == 0, read.text
        # The agent's own view, with its readiness, for someone who may ask: on and empty, as TypeScript reads it.
        with _client(server) as client:
            view = client.get(_kb(bot))
        assert view.status_code == 200, view.text
        shown = view.json()
        assert (shown["canAsk"], shown["enabled"], shown["documents"]) == (True, True, []), view.text
        assert "readiness" in shown and "damaged" not in shown, view.text
        assert _names(server) == [f"{bot}.json"]
        assert (folder / f"{bot}.json").read_bytes() == b"{ torn"

    # The app killed: the server's next child is held again.
    pid = _app_pid(writer)
    os.kill(pid, signal.SIGKILL)
    _restarted(writer, pid)
    held_still(writer)
    # The server restarted too, with nobody left who asked for the hold: the copy is still frozen.
    writer.stop()
    again = relaunch(writer, node)
    writer.process = again.process
    wait_for_writer(again)
    held_still(again)


def test_a_write_held_when_its_server_dies_commits_nothing(node: str, writer: TsServer) -> None:
    with _client(writer) as client:
        bot = _bot(client, "Orphaned")
        assert _upload(client, bot, "Before.txt", "Written before the server died.").status_code == 200
    before = (writer.data_dir / "knowledge-base" / f"{bot}.json").read_bytes()
    pid = _app_pid(writer)
    pause = Pause(writer, "rename")
    pause.arm()
    _in_background(lambda: _client(writer).post(_kb(bot), json={"name": "Orphan.txt", "text": "Its server died."}))
    pause.wait()
    writer.process.send_signal(signal.SIGKILL)
    writer.process.wait(10)
    time.sleep(0.5)
    pause.let_go()
    assert _eventually(lambda: not _alive(pid), 10), "the app outlived its server"
    assert (writer.data_dir / "knowledge-base" / f"{bot}.json").read_bytes() == before
    again = relaunch(writer, node)
    writer.process = again.process
    wait_for_writer(again)
    with _client(again) as client:
        assert [document["name"] for document in client.get(_kb(bot)).json()["documents"]] == ["Before.txt"]
        assert _upload(client, bot, "After.txt", "Written by the new server's app.").status_code == 200


def test_a_write_whose_app_lost_the_writers_lease_commits_nothing(writer: TsServer) -> None:
    with _client(writer) as client:
        bot = _bot(client, "Leased")
        assert _upload(client, bot, "Before.txt", "Written under the lease.").status_code == 200
    before = (writer.data_dir / "knowledge-base" / f"{bot}.json").read_bytes()
    pause = Pause(writer, "rename")
    pause.arm()
    write, answers = _in_background(
        lambda: _client(writer).post(_kb(bot), json={"name": "Unleased.txt", "text": "Its lease was taken."})
    )
    pause.wait()
    lock = writer.data_dir / "python-app" / "knowledge-writer.lock"
    lock.unlink()
    lock.write_bytes(b"")
    pause.let_go()
    write.join(30)
    answer = _answer(answers)
    assert answer.status_code == 500 and answer.headers["cache-control"] == NO_STORE, answer.text
    assert (writer.data_dir / "knowledge-base" / f"{bot}.json").read_bytes() == before
    # No other process holds the new lock file: the app takes it, and writes again.
    with _client(writer) as client:
        assert _upload(client, bot, "After.txt", "Written under the new lease.").status_code == 200


def _alive(pid: int) -> bool:
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    return True


def test_only_a_sealed_runs_app_is_handed_the_pause_switch(node: str, stubs: Stubs) -> None:
    env = mode_env(stubs, WRITER, pause=True) | {"OMB_TEST_SEALED_PATH": "0"}
    server = launch(node, env, seed=_seeder(stubs))
    try:
        wait_for_writer(server)
        with _client(server) as client:
            bot = _bot(client, "Unsealed")
            Pause(server, "commit").arm()
            assert _upload(client, bot, "Free.txt", "Never held.").status_code == 200
        assert not Path(server.data_dir / "python-app" / "kb-write-paused-commit").exists()
    finally:
        server.stop()
        server.remove()
