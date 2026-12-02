"""The report routes' kept parses (core/filecache.py), the usage report's kept fields, rows kept unchanged by the
reports built from them, and the report queue's turns by caller."""

from __future__ import annotations

import asyncio
import ctypes
import gc
import json
import os
import random
import sys
import threading
import time
from pathlib import Path
from types import SimpleNamespace
from typing import Any, cast

import pytest

from clinicle_app.core import changetime, filecache
from clinicle_app.core.filecache import ParsedFiles, sweep_kept
from clinicle_app.core.js_response import JsJSONResponse
from clinicle_app.core.jscompat import js_json_dumps
from clinicle_app.core.principal import Principal, SessionClaims
from clinicle_app.core.reports import Busy, ReportSlots, answer_report, report_caller
from clinicle_app.core.shared import SharedStrings
from clinicle_app.knowledgebase import routes as kb_routes
from clinicle_app.knowledgebase import store as kb_store
from clinicle_app.records import files as record_files
from clinicle_app.records.common import DateRange, parse_usage_range
from clinicle_app.records.views import Seen, Visibility, activity_entries, decision_row, decisions_csv, usage_row
from clinicle_app.traces import files as trace_files
from clinicle_app.traces.files import TraceLedger, readline_lines
from clinicle_app.usage.ledger import LEDGER_FILES, read_report_rows, read_usage
from clinicle_app.usage.summary import USAGE_GROUPINGS, summarize_usage, usage_csv

from .test_fast_paths import PRICES, outcome, secretish
from .test_fast_paths import usage_row as random_usage_row
from .test_kb_routes import Host as KbHost
from .test_kb_routes import _answer as kb_answer  # pyright: ignore[reportPrivateUsage]
from .test_reports import Request


def _counting(path: Path, budget: int = 1 << 20) -> tuple[ParsedFiles[bytes], list[bytes]]:
    parsed: list[bytes] = []

    def parse(data: bytes) -> bytes:
        parsed.append(data)
        return data

    return ParsedFiles(parse, budget), parsed


def test_an_unchanged_file_is_parsed_once_and_a_changed_one_again(tmp_path: Path) -> None:
    path = tmp_path / "2026-06.ndjson"
    path.write_bytes(b"one\n")
    files, parsed = _counting(path)
    assert files.read(path) == files.read(path) == b"one\n"
    assert parsed == [b"one\n"]
    with path.open("ab") as appended:
        appended.write(b"two\n")
    assert files.read(path) == b"one\ntwo\n"
    # The same size, rewritten in place: the change and modification times tell it apart.
    stamp = os.stat(path).st_mtime_ns
    path.write_bytes(b"ONE\nTWO\n")
    os.utime(path, ns=(stamp + 1_000, stamp + 1_000))
    assert files.read(path) == b"ONE\nTWO\n"
    # Another file renamed over it.
    other = tmp_path / "next"
    other.write_bytes(b"won\nToo\n")
    other.replace(path)
    assert files.read(path) == b"won\nToo\n"
    assert len(parsed) == 4
    path.unlink()
    with pytest.raises(OSError):
        files.read(path)
    with pytest.raises(OSError):
        files.read(tmp_path)  # a folder fails as read_bytes fails


def test_a_file_appended_while_it_is_read_is_used_but_not_kept(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    path = tmp_path / "2026-06.ndjson"
    path.write_bytes(b"one\n")
    files, parsed = _counting(path)
    real = os.fstat
    appended: list[bool] = []

    def fstat(fd: int) -> os.stat_result:
        found = real(fd)
        if not appended:
            appended.append(True)
            with path.open("ab") as more:
                more.write(b"two\n")
        return found

    monkeypatch.setattr(filecache.os, "fstat", fstat)
    assert files.read(path) == b"one\ntwo\n"
    assert files.held_bytes() == 0
    assert files.read(path) == b"one\ntwo\n"
    assert parsed == [b"one\ntwo\n", b"one\ntwo\n"]
    assert files.read(path) == b"one\ntwo\n"
    assert len(parsed) == 2


def test_kept_files_stay_within_their_budget_the_least_recent_let_go_first(tmp_path: Path) -> None:
    paths = [tmp_path / f"{n}" for n in range(4)]
    for path in paths:
        path.write_bytes(b"x" * 100)
    files, parsed = _counting(paths[0], budget=250)
    for path in paths[:2]:
        files.read(path)
    files.read(paths[0])
    files.read(paths[2])  # 300 bytes: the least recently read (1) goes
    assert files.held_bytes() == 200
    files.read(paths[0])
    assert len(parsed) == 3
    files.read(paths[1])
    assert len(parsed) == 4
    (tmp_path / "big").write_bytes(b"x" * 300)
    files.read(tmp_path / "big")
    assert files.held_bytes() <= 250


def _ledger(folder: Path, rows: list[dict[str, object]]) -> None:
    (folder / "usage").mkdir(parents=True, exist_ok=True)
    by_month: dict[str, list[str]] = {}
    for row in rows:
        try:
            line = cast(str, js_json_dumps(row))
        except OverflowError:  # an integer past a double, which JSON.stringify never wrote
            continue
        by_month.setdefault(cast(str, row["at"])[:7], []).append(line)
    for month, lines in by_month.items():
        (folder / "usage" / f"{month}.jsonl").write_text("\n".join(lines) + "\n", "utf-8")


@pytest.mark.parametrize("seed", range(4))
def test_the_usage_report_from_its_kept_fields_is_the_report_from_whole_rows(tmp_path: Path, seed: int) -> None:
    rng = random.Random(seed)
    rows = [random_usage_row(rng) for _ in range(300)]
    for row in rows[::3]:
        row["parent"] = {"threadId": "t-1", "turnId": "u-1"}
        row["promptBytes"] = {"stable": 1, "volatile": 2}
    _ledger(tmp_path, rows)
    window = parse_usage_range("2026-09-01", "2026-10-31", 1_800_000_000_000)
    assert window is not None
    whole, kept = read_usage(tmp_path, window), read_report_rows(tmp_path, window)
    assert len(whole) == len(kept) > 0
    views = [
        Visibility(filters_threads=False),
        Visibility(
            filters_threads=True,
            hidden_threads=frozenset({"t-1"}),
            bots={"b-2": Seen(True, False)},
            routines={"private": Seen(True, False)},
        ),
    ]
    for visible in views:
        shown_whole = [usage_row(row, visible) for row in whole]
        shown_kept = [usage_row(row, visible) for row in kept]
        for prices in PRICES:
            assert outcome(usage_csv, (shown_whole, prices), {}) == outcome(usage_csv, (shown_kept, prices), {})
            for group_by in USAGE_GROUPINGS:
                assert outcome(summarize_usage, (shown_whole, group_by, prices), {}) == outcome(
                    summarize_usage, (shown_kept, group_by, prices), {}
                )


def test_reports_never_change_the_rows_they_are_built_from(tmp_path: Path) -> None:
    rng = random.Random(3)
    (tmp_path / "decisions").mkdir()
    lines = []
    for n in range(200):
        row: dict[str, object] = {
            "at": f"2026-06-{1 + n % 28:02d}T10:00:00.000Z", "threadId": f"t-{n % 5}", "botId": f"b-{n % 3}",
            "botName": "Ada", "tool": "Bash", "summary": secretish(rng), "decision": "user-approved", "source": "user",
            "actor": {"kind": "session", "email": "a@b.test", "token": "sk-" + "x" * 30}, "requestId": f"q-{n}",
            "summaryParams": [{"name": "password", "value": "hunter2hunter2"}, {"name": "x", "value": secretish(rng)}],
        }  # fmt: skip
        lines.append(cast(str, js_json_dumps(row)))
    (tmp_path / "decisions" / "2026-06.ndjson").write_text("\n".join(lines) + "\n", "utf-8")
    window = parse_usage_range("2026-06-01", "2026-06-30", 1_800_000_000_000)
    assert window is not None
    rows = record_files.read_decision_range(tmp_path, window)
    before = js_json_dumps(rows)
    visible = Visibility(filters_threads=True, hidden_threads=frozenset({"t-1"}), bots={"b-1": Seen(True, False)})

    def held(text: str) -> str:
        return text.replace("Ada", "***")

    shown = [decision_row(row, visible) for row in rows]
    decisions_csv(shown, held)
    activity_entries(shown, [], "all", "", held)
    activity_entries(shown, [], "decisions", "a@b", held)
    assert js_json_dumps(record_files.read_decision_range(tmp_path, window)) == before
    assert record_files.read_decision_range(tmp_path, window)[0] is rows[0]


def _principal(session: SessionClaims | None, kind: str = "session") -> Principal:
    return Principal(kind=cast(Any, kind), scopes=("admin",), request_id="r", issued_at_ms=0, session=session)


def test_a_reports_caller_is_its_person_else_its_session_else_its_kind() -> None:
    assert report_caller(_principal(SessionClaims(id="s-1", user_id="u-1"))) == "user:u-1"
    assert report_caller(_principal(SessionClaims(id="s-2", user_id="u-1"))) == "user:u-1"
    assert report_caller(_principal(SessionClaims(id="s-3"))) == "session:s-3"
    assert report_caller(_principal(None, "loopback")) == "loopback:"


def _turns(arrivals: list[tuple[str, str]]) -> list[str]:
    """One report holds the only slot while `arrivals` (name, caller) queue up in order; then each runs in turn."""

    async def scenario() -> list[str]:
        slots = ReportSlots(at_once=1, waiting=16)
        gate = asyncio.Event()
        order: list[str] = []

        async def held(name: str, caller: str, wait: bool = False) -> None:
            async with slots.held(cast(Any, Request()), caller):
                order.append(name)
                if wait:
                    await gate.wait()

        first = asyncio.create_task(held("first", "x", True))
        await asyncio.sleep(0.01)
        tasks = []
        for name, caller in arrivals:
            tasks.append(asyncio.create_task(held(name, caller)))
            await asyncio.sleep(0)
        await asyncio.sleep(0.01)
        gate.set()
        await asyncio.gather(first, *tasks)
        return order

    return asyncio.run(scenario())


def test_waiting_reports_go_round_their_callers() -> None:
    arrivals = [(f"a{n}", "a") for n in range(1, 7)] + [("b1", "b"), ("c1", "c"), ("b2", "b")]
    assert _turns(arrivals) == ["first", "a1", "b1", "c1", "a2", "b2", "a3", "a4", "a5", "a6"]
    # One caller alone is served in the order it asked.
    assert _turns([(f"a{n}", "a") for n in range(1, 5)]) == ["first", "a1", "a2", "a3", "a4"]


class GrantLog(ReportSlots):
    """The queue, noting each turn as it is given (a free slot taken at once, or `_give` handing it on), with how many
    turns had been given when its request asked."""

    def __init__(self, at_once: int, waiting: int = 16) -> None:
        super().__init__(at_once=at_once, waiting=waiting)
        self.grants: list[tuple[str, int]] = []
        self.asked: dict[int, int] = {}

    async def _take(self, request: Any, caller: str) -> None:
        if self._free and not self._count:  # pyright: ignore[reportPrivateUsage]
            self.grants.append((caller, len(self.grants)))
        await super()._take(request, caller)  # pyright: ignore[reportPrivateUsage]

    def _enqueue(self, caller: str) -> asyncio.Future[None]:
        turn = super()._enqueue(caller)  # pyright: ignore[reportPrivateUsage]
        self.asked[id(turn)] = len(self.grants)
        return turn

    def _give(self) -> None:
        if self._turns:  # pyright: ignore[reportPrivateUsage]
            caller, queue = next(iter(self._turns.items()))  # pyright: ignore[reportPrivateUsage]
            self.grants.append((caller, self.asked[id(queue[0])]))
        super()._give()  # pyright: ignore[reportPrivateUsage]


@pytest.mark.parametrize("seed", range(40))
def test_no_waiting_caller_is_passed_twice_by_another(seed: int) -> None:
    """Between two turns of a caller who was waiting all along, as the turns are given, no other caller has two; and
    nothing is lost."""
    rng = random.Random(seed)
    slots = GrantLog(at_once=rng.choice([1, 2]))

    async def scenario() -> None:
        async def held(caller: str) -> None:
            try:
                async with slots.held(cast(Any, Request()), caller):
                    await asyncio.sleep(rng.uniform(0, 0.004))
            except Exception as error:
                assert type(error).__name__ == "Busy"

        tasks = []
        for _ in range(rng.randrange(20, 60)):
            tasks.append(asyncio.create_task(held(rng.choice("aaaabbc"))))
            await asyncio.sleep(rng.uniform(0, 0.002))
        await asyncio.gather(*tasks)

    asyncio.run(scenario())
    assert slots._count == 0 and slots._free in (1, 2)  # pyright: ignore[reportPrivateUsage]
    order = [caller for caller, _ in slots.grants]
    for index, (caller, asked) in enumerate(slots.grants):
        previous = [at for at in range(index) if order[at] == caller and at >= asked]
        if not previous:
            continue
        between = order[previous[-1] + 1 : index]
        assert all(between.count(other) <= 1 for other in set(between)), (caller, "".join(order[: index + 1]))


def test_a_caller_holding_every_waiting_place_gives_its_newest_up_to_another() -> None:
    """One admin's eighteen exports (two building, sixteen waiting) do not refuse another admin's one: that admin's
    newest waiting export is refused busy instead, and then a third caller's, and each waits its turn."""

    async def scenario() -> dict[str, list[str]]:
        slots = ReportSlots()
        gate = asyncio.Event()
        outcomes: dict[str, list[str]] = {"a": [], "b": [], "c": []}

        async def held(caller: str) -> None:
            try:
                async with slots.held(cast(Any, Request()), caller):
                    await gate.wait()
                outcomes[caller].append("done")
            except Busy:
                outcomes[caller].append("busy")

        tasks = [asyncio.create_task(held("a")) for _ in range(18)]
        await asyncio.sleep(0.01)
        tasks += [asyncio.create_task(held("b")), asyncio.create_task(held("c"))]
        await asyncio.sleep(0.01)
        assert slots._count == 16  # pyright: ignore[reportPrivateUsage]
        gate.set()
        await asyncio.gather(*tasks)
        return outcomes

    outcomes = asyncio.run(scenario())
    assert outcomes["b"] == ["done"] and outcomes["c"] == ["done"]
    assert sorted(outcomes["a"]) == ["busy"] * 2 + ["done"] * 16
    # a's second place goes to b; then neither holds more than one beyond the other, so both are refused as before.
    assert _slots_refused(["a", "a", "b", "b", "a"]) == ["a", "b", "a"]
    # One place more than the newcomer is not more than its share: the newcomer is refused, not a's place.
    assert _slots_refused(["a", "a", "b", "b"], waiting=3) == ["b"]


def _slots_refused(callers: list[str], waiting: int = 2) -> list[str]:
    """One slot held and `waiting` waiting places: who is refused as `callers` arrive in turn."""

    async def scenario() -> list[str]:
        slots = ReportSlots(at_once=1, waiting=waiting)
        gate = asyncio.Event()
        refused: list[str] = []

        async def held(caller: str) -> None:
            try:
                async with slots.held(cast(Any, Request()), caller):
                    await gate.wait()
            except Busy:
                refused.append(caller)

        tasks = [asyncio.create_task(held("x"))]
        await asyncio.sleep(0.01)
        for caller in callers:
            tasks.append(asyncio.create_task(held(caller)))
            await asyncio.sleep(0.01)
        gate.set()
        await asyncio.gather(*tasks)
        return refused

    return asyncio.run(scenario())


def test_report_turns_go_round_the_signed_in_callers_answer_report_names() -> None:
    """answer_report gives each request's principal its own place in the round, not one line for everyone."""

    async def scenario() -> list[str]:
        slots = ReportSlots(at_once=1)
        gate = asyncio.Event()
        order: list[str] = []

        def scope(user: str) -> dict[str, object]:
            principal = _principal(SessionClaims(id=f"s-{user}", user_id=user))
            return {"type": "http", "method": "GET", "path": "/api/usage", "headers": [], "query_string": b"",
                    "state": {"principal": principal}}  # fmt: skip

        async def respond(request: Any) -> Any:
            principal = request.scope["state"]["principal"]
            order.append(cast(SessionClaims, principal.session).user_id or "")
            await gate.wait()
            return JsJSONResponse({})

        async def receive() -> Any:
            await asyncio.Event().wait()

        async def send(message: Any) -> None:
            return None

        users = ["first", "a", "a", "a", "b"]
        tasks = []
        for user in users:
            tasks.append(asyncio.create_task(answer_report(cast(Any, scope(user)), receive, send, slots, respond)))
            await asyncio.sleep(0.01)
        gate.set()
        await asyncio.gather(*tasks)
        return order

    assert asyncio.run(scenario()) == ["first", "a", "b", "a", "a"]


def SETTLED() -> int:
    return time.time_ns() + 60 * 10**9


class PinnedTimes:
    """os.fstat as a filesystem with coarse times would give it: each file's times stay at the first ones seen."""

    def __init__(self, real: Any) -> None:
        self.real = real
        self.first: dict[int, tuple[int, int]] = {}

    def __call__(self, fd: int) -> Any:
        found = self.real(fd)
        mtime, ctime = self.first.setdefault(found.st_ino, (found.st_mtime_ns, found.st_ctime_ns))
        fields = {name: getattr(found, name) for name in ("st_dev", "st_ino", "st_size", "st_mode")}
        return SimpleNamespace(**fields, st_mtime_ns=mtime, st_ctime_ns=ctime)


def test_a_rewrite_within_the_times_tick_is_found_by_the_bytes(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """On a filesystem whose times are coarse (HFS+, FAT), a same-size rewrite in place keeps the whole identity: a
    parse kept within RACY_NS of the file's time is checked against the bytes it was parsed from."""
    monkeypatch.setattr(filecache.os, "fstat", PinnedTimes(os.fstat))
    path = tmp_path / "2026-09.ndjson"
    path.write_bytes(b'{"a":"one"}\n')
    files, parsed = _counting(path)
    assert files.read(path) == b'{"a":"one"}\n'
    with path.open("r+b") as out:
        out.write(b'{"a":"two"}\n')
    assert files.read(path) == b'{"a":"two"}\n'
    assert files.read(path) == b'{"a":"two"}\n'
    assert parsed == [b'{"a":"one"}\n', b'{"a":"two"}\n']


def test_a_parse_kept_after_the_tick_is_not_read_again(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    path = tmp_path / "2026-09.ndjson"
    path.write_bytes(b"one\n")
    digests: list[int] = []
    real = filecache._digest  # pyright: ignore[reportPrivateUsage]

    def counted(data: bytes) -> bytes:
        digests.append(len(data))
        return real(data)

    monkeypatch.setattr(filecache, "_digest", counted)
    now = [time.time_ns()]
    files = ParsedFiles(lambda data: data, 1 << 20, clock=lambda: now[0])
    files.read(path)
    files.read(path)
    assert len(digests) == 2
    now[0] += filecache.RACY_NS
    for _ in range(3):
        files.read(path)
    assert len(digests) == 3


def test_a_same_size_rewrite_with_its_time_put_back_is_read_again(tmp_path: Path) -> None:
    path = tmp_path / "2026-09.ndjson"
    path.write_bytes(b'{"a":"one"}\n')
    files = ParsedFiles(lambda data: data, 1 << 20, clock=SETTLED)
    files.read(path)
    before = os.stat(path)
    with path.open("r+b") as out:
        out.write(b'{"a":"two"}\n')
    os.utime(path, ns=(before.st_atime_ns, before.st_mtime_ns))
    assert os.stat(path).st_mtime_ns == before.st_mtime_ns
    assert files.read(path) == b'{"a":"two"}\n'


def test_a_file_changed_during_its_read_is_not_kept(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    path = tmp_path / "2026-09.ndjson"
    path.write_bytes(b'{"a":"one"}\n')
    real = os.fstat
    calls = [0]

    def fstat(fd: int) -> Any:
        found = real(fd)
        calls[0] += 1
        if calls[0] % 2 == 0:
            names = ("st_dev", "st_ino", "st_size", "st_mode", "st_ctime_ns")
            return SimpleNamespace(**{name: getattr(found, name) for name in names}, st_mtime_ns=found.st_mtime_ns + 1)
        return found

    monkeypatch.setattr(filecache.os, "fstat", fstat)
    parsed: list[bytes] = []
    files = ParsedFiles(lambda data: parsed.append(data) or data, 1 << 20, clock=SETTLED)
    files.read(path)
    assert files.held_bytes() == 0
    files.read(path)
    assert len(parsed) == 2


def test_a_read_longer_than_the_size_it_began_with_is_not_kept(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    path = tmp_path / "2026-09.ndjson"
    path.write_bytes(b"one\ntwo\n")
    real = os.fstat

    def fstat(fd: int) -> Any:
        found = real(fd)
        fields = {name: getattr(found, name) for name in ("st_dev", "st_ino", "st_mode", "st_mtime_ns", "st_ctime_ns")}
        return SimpleNamespace(**fields, st_size=4)

    monkeypatch.setattr(filecache.os, "fstat", fstat)
    files = ParsedFiles(lambda data: data, 1 << 20, clock=SETTLED)
    assert files.read(path) == b"one\ntwo\n"
    assert files.held_bytes() == 0


def test_a_file_grown_with_its_times_unchanged_is_read_again(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(filecache.os, "fstat", PinnedTimes(os.fstat))
    path = tmp_path / "2026-09.ndjson"
    path.write_bytes(b"one\n")
    files = ParsedFiles(lambda data: data, 1 << 20, clock=SETTLED)
    files.read(path)
    with path.open("ab") as out:
        out.write(b"two\n")
    assert files.read(path) == b"one\ntwo\n"


def test_a_file_that_is_gone_is_forgotten(tmp_path: Path) -> None:
    kept, gone = tmp_path / "2026-08.ndjson", tmp_path / "2026-09.ndjson"
    kept.write_bytes(b"x" * 10)
    gone.write_bytes(b"y" * 20)
    files = ParsedFiles(lambda data: data, 1 << 20, clock=SETTLED)
    files.read(kept)
    files.read(gone)
    gone.unlink()
    with pytest.raises(FileNotFoundError):
        files.read(gone)
    assert files.held_bytes() == 10
    kept.unlink()
    files.forget_stale()
    assert files.held_bytes() == 0


PATIENT = "Patient Jane Roe, DOB 1970-01-01"


def _patient_text_alive() -> int:
    gc.collect()
    tables = [table for table in gc.get_objects() if isinstance(table, SharedStrings)]
    texts = [text for table in tables for text in table._held if PATIENT in text]  # pyright: ignore[reportPrivateUsage]
    rows = [
        row
        for row in gc.get_objects()
        if isinstance(row, dict)
        and row is not globals()
        # Text only: a numpy array another test left in a dict has no single answer to `==`.
        and any(isinstance(value, str) and value == PATIENT for value in cast(dict[str, Any], row).values())
    ]
    return len(texts) + len(rows)


def test_a_deleted_month_leaves_no_row_nor_shared_text_behind(tmp_path: Path) -> None:
    """Retention deletes whole months: nothing of them stays kept, in any report's cache or table."""
    (tmp_path / "decisions").mkdir()
    (tmp_path / "usage").mkdir()
    decision = {"at": "2026-09-02T00:00:00.000Z", "threadId": "t-1", "decision": "user-approved", "source": "user",
                "summary": PATIENT, "actor": {"kind": "session", "label": PATIENT}}  # fmt: skip
    spent = {"at": "2026-09-02T00:00:00.000Z", "botId": "b-1", "model": "m", "input": 1, "output": 1,
             "trigger": {"kind": "routine", "label": PATIENT}, "section": PATIENT}  # fmt: skip
    (tmp_path / "decisions" / "2026-09.ndjson").write_text(json.dumps(decision) + "\n")
    (tmp_path / "decisions" / "2026-10.ndjson").write_text(
        json.dumps({**decision, "at": "2026-10-02T00:00:00.000Z", "summary": "kept", "actor": {"kind": "loopback"}})
        + "\n"
    )
    (tmp_path / "usage" / "2026-09.jsonl").write_text(json.dumps(spent) + "\n")
    september = parse_usage_range("2026-09-01", "2026-09-30", 1_800_000_000_000)
    october = parse_usage_range("2026-10-01", "2026-10-31", 1_800_000_000_000)
    assert september is not None and october is not None
    assert len(record_files.read_decision_range(tmp_path, september)) == 1
    assert len(read_report_rows(tmp_path, september)) == 1
    ledger_held = LEDGER_FILES.held_bytes() - (tmp_path / "usage" / "2026-09.jsonl").stat().st_size
    ledger = TraceLedger()
    assert len(ledger.rows(tmp_path, september.from_ms, september.to_ms)) == 1
    (tmp_path / "decisions" / "2026-09.ndjson").unlink()
    (tmp_path / "usage" / "2026-09.jsonl").unlink()
    assert len(record_files.read_decision_range(tmp_path, october)) == 1
    assert read_report_rows(tmp_path, october) == []
    assert LEDGER_FILES.held_bytes() <= ledger_held
    assert ledger.rows(tmp_path, october.from_ms, october.to_ms) == []
    del decision, spent
    assert _patient_text_alive() == 0


def _ledger_row(at: str, **extra: object) -> dict[str, object]:
    return {"at": at, "botId": "b1", "model": "m", "input": 1, "output": 2, "trigger": {"kind": "owner"},
            "threadId": "t1", **extra}  # fmt: skip


def test_a_row_with_a_time_nested_thousands_deep_is_read_as_v8_reads_it(tmp_path: Path) -> None:
    """String() of a startedAt nested thousands deep is "" in V8, so the row is read, with no time of its own; its
    month's rows and times stay paired, and every read answers alike."""
    (tmp_path / "usage").mkdir()
    path = tmp_path / "usage" / "2026-10.jsonl"
    path.write_text(json.dumps(_ledger_row("2026-10-01T00:00:00.000Z")) + "\n")
    ledger = TraceLedger()
    low, high = 1_790_000_000_000.0, 1_793_000_000_000.0
    assert len(ledger.rows(tmp_path, low, high)) == 1
    nested = "[" * 1200 + "]" * 1200
    with path.open("a") as out:
        out.write(json.dumps(_ledger_row("2026-10-02T00:00:00.000Z"))[:-1] + ',"startedAt":' + nested + "}\n")
    for _ in range(3):
        rows, times = ledger.entries(tmp_path, low, high)
        assert len(rows) == len(times) == 2
        assert times[1][1] is None


def test_a_month_read_that_fails_leaves_the_kept_month_as_it_was(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    (tmp_path / "usage").mkdir()
    path = tmp_path / "usage" / "2026-10.jsonl"
    path.write_text(json.dumps(_ledger_row("2026-10-01T00:00:00.000Z")) + "\n")
    ledger = TraceLedger()
    low, high = 1_790_000_000_000.0, 1_793_000_000_000.0
    ledger.rows(tmp_path, low, high)
    with path.open("a") as out:
        out.write(json.dumps(_ledger_row("2026-10-02T00:00:00.000Z")) + "\n")
    real = trace_files.row_times
    calls = [0]

    def failing(row: Any) -> Any:
        calls[0] += 1
        if calls[0] == 1:
            raise RuntimeError("a row the month could not take")
        return real(row)

    monkeypatch.setattr(trace_files, "row_times", failing)
    with pytest.raises(RuntimeError):
        ledger.rows(tmp_path, low, high)
    rows, times = ledger.entries(tmp_path, low, high)
    assert len(rows) == len(times) == 2


def test_the_trace_ledger_takes_a_row_by_when_it_was_booked(tmp_path: Path) -> None:
    (tmp_path / "usage").mkdir()
    booked = _ledger_row("2026-10-10T00:00:00.000Z", startedAt="2026-09-01T00:00:00.000Z")
    started = _ledger_row("2026-10-20T00:00:00.000Z", startedAt="2026-10-10T00:00:00.000Z")
    (tmp_path / "usage" / "2026-10.jsonl").write_text(json.dumps(booked) + "\n" + json.dumps(started) + "\n")
    window = parse_usage_range("2026-10-09", "2026-10-11", 1_800_000_000_000)
    assert window is not None
    assert TraceLedger().rows(tmp_path, window.from_ms, window.to_ms) == [booked]


def test_a_ledger_month_that_shrank_is_read_again_from_its_start(tmp_path: Path) -> None:
    (tmp_path / "usage").mkdir()
    path = tmp_path / "usage" / "2026-10.jsonl"
    rows = [_ledger_row(f"2026-10-0{day}T00:00:00.000Z") for day in (1, 2, 3)]
    path.write_text("".join(json.dumps(row) + "\n" for row in rows))
    ledger = TraceLedger()
    low, high = 1_790_000_000_000.0, 1_793_000_000_000.0
    assert len(ledger.rows(tmp_path, low, high)) == 3
    rewritten = _ledger_row("2026-10-05T00:00:00.000Z", botId="b9")
    path.write_text(json.dumps(rewritten) + "\n")
    assert ledger.rows(tmp_path, low, high) == [rewritten]


def test_readline_splits_where_node_24s_readline_does() -> None:
    # Node 24.22's readline.createInterface({ crlfDelay: Infinity }) over this text gives exactly these lines.
    text = "a" + chr(0x2028) + "b" + chr(0x2029) + "c\r\nd\re\nf" + chr(0x85) + "g\n" + chr(0x2028)
    assert readline_lines(text) == ["a", "b", "c", "d", "e", "f" + chr(0x85) + "g", ""]


class OldModification:
    """PinnedTimes on a file whose modification time was put back long ago, its change time still the write's."""

    def __init__(self, real: Any, modified: int = 1_600_000_000 * 10**9) -> None:
        self.pinned = PinnedTimes(real)
        self.modified = modified

    def __call__(self, fd: int) -> Any:
        found = self.pinned(fd)
        found.st_mtime_ns = self.modified
        return found


def _rewrite(path: Path, data: bytes) -> None:
    with path.open("r+b") as out:
        out.write(data)


def test_a_parse_settles_by_the_change_time_too(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """A modification time put back long ago says nothing of when the file was written; on a filesystem whose times
    are coarse, a rewrite within the change time's tick is then found only by the bytes."""
    monkeypatch.setattr(filecache.os, "fstat", OldModification(os.fstat))
    path = tmp_path / "2026-09.ndjson"
    path.write_bytes(b"one\n")
    files, _ = _counting(path)
    assert files.read(path) == b"one\n"
    _rewrite(path, b"two\n")
    assert files.read(path) == b"two\n"


def test_a_parse_settles_by_the_modification_time_too(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """A modification time at or past the read's start keeps the digest, however old the change time is."""
    ahead = time.time_ns() + 3600 * 10**9
    monkeypatch.setattr(filecache.os, "fstat", OldModification(os.fstat, ahead))
    path = tmp_path / "2026-09.ndjson"
    path.write_bytes(b"one\n")
    later = time.time_ns() + 60 * 10**9  # past the change time, short of the modification time
    files = ParsedFiles(lambda data: data, 1 << 20, clock=lambda: later, steady=lambda: 0)
    assert files.read(path) == b"one\n"
    _rewrite(path, b"two\n")
    assert files.read(path) == b"two\n"


def test_a_rewrite_with_its_old_time_put_back_at_once_is_read_again(tmp_path: Path) -> None:
    """`cp -p` over a file, twice at once: on this filesystem as it is."""
    old = 1_600_000_000
    path = tmp_path / "2026-09.ndjson"
    path.write_bytes(b"one\n")
    os.utime(path, (old, old))
    files = ParsedFiles(lambda data: data, 1 << 20)
    assert files.read(path) == b"one\n"
    _rewrite(path, b"two\n")
    os.utime(path, (old, old))
    assert files.read(path) == b"two\n"


class Clocks:
    """The clock and the steady one, in nanoseconds: `pass_` moves both, `set` the clock alone."""

    def __init__(self) -> None:
        self.wall = SETTLED()
        self.steady = 10**12

    def pass_(self, seconds: float) -> None:
        self.wall += int(seconds * 10**9)
        self.steady += int(seconds * 10**9)

    def set(self, seconds: float) -> None:
        self.wall += int(seconds * 10**9)

    def cache(self, parse: Any = None) -> ParsedFiles[bytes]:
        return ParsedFiles(parse or (lambda data: data), 1 << 20, lambda: self.wall, lambda: self.steady)


@pytest.mark.parametrize("run_past", [0, 3600])
def test_after_the_clock_is_set_back_a_parse_without_a_digest_is_not_trusted(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, run_past: int
) -> None:
    """A clock set back can give a later write the times the parsed file had, also when the clock has since run past
    where it was."""
    monkeypatch.setattr(filecache.os, "fstat", PinnedTimes(os.fstat))
    path = tmp_path / "2026-09.ndjson"
    path.write_bytes(b"one\n")
    clocks = Clocks()
    files = clocks.cache()
    assert files.read(path) == b"one\n"
    clocks.set(-10)
    _rewrite(path, b"two\n")
    clocks.pass_(run_past)
    assert files.read(path) == b"two\n"


def test_a_clock_that_runs_or_is_set_forward_keeps_its_parses(tmp_path: Path) -> None:
    path = tmp_path / "2026-09.ndjson"
    path.write_bytes(b"one\n")
    clocks = Clocks()
    parsed: list[bytes] = []
    files = clocks.cache(lambda data: parsed.append(data) or data)
    files.read(path)
    for change in (lambda: clocks.pass_(86_400), lambda: clocks.set(3600), lambda: clocks.set(-0.5)):
        change()
        files.forget_stale()
        files.read(path)
    assert len(parsed) == 1
    # Set back from where it was at the parse, not from where it has been since.
    clocks.set(-3600)
    files.read(path)
    assert len(parsed) == 1
    # Small steps back add up.
    clocks.set(-0.6)
    clocks.set(-0.6)
    files.read(path)
    assert len(parsed) == 2


def test_a_sweep_drops_a_parse_without_a_digest_after_the_clock_is_set_back(tmp_path: Path) -> None:
    path = tmp_path / "2026-09.ndjson"
    path.write_bytes(b"one\n")
    clocks = Clocks()
    files = clocks.cache()
    files.read(path)
    files.forget_stale()
    assert files.held_bytes() == 4
    clocks.set(-10)
    files.forget_stale()
    assert files.held_bytes() == 0


def test_a_parse_the_clock_was_set_back_during_is_not_trusted(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(filecache.os, "fstat", PinnedTimes(os.fstat))
    path = tmp_path / "2026-09.ndjson"
    path.write_bytes(b"one\n")
    clocks = Clocks()

    def parse(data: bytes) -> bytes:
        if data == b"one\n":
            clocks.set(-10)
            _rewrite(path, b"two\n")
        return data

    files = clocks.cache(parse)
    assert files.read(path) == b"one\n"
    assert files.read(path) == b"two\n"


def test_a_set_back_is_seen_against_the_real_steady_clock(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(filecache.os, "fstat", PinnedTimes(os.fstat))
    path = tmp_path / "2026-09.ndjson"
    path.write_bytes(b"one\n")
    skew = [60 * 10**9]
    files = ParsedFiles(lambda data: data, 1 << 20, clock=lambda: time.time_ns() + skew[0])
    files.read(path)
    _rewrite(path, b"two\n")
    assert files.read(path) == b"one\n"  # settled, and the clock has run on: nothing to see
    skew[0] -= 10 * 10**9
    assert files.read(path) == b"two\n"
    # And with the steady clock moved instead, which is what the default one reads: not the clock itself.
    _rewrite(path, b"six\n")
    assert files.read(path) == b"two\n"
    real = filecache.time.clock_gettime_ns
    monkeypatch.setattr(filecache.time, "clock_gettime_ns", lambda clock: real(clock) + 10 * 10**9)
    assert files.read(path) == b"six\n"


def test_a_parse_with_a_digest_is_checked_by_its_bytes_after_a_set_back_not_dropped(tmp_path: Path) -> None:
    path = tmp_path / "2026-09.ndjson"
    path.write_bytes(b"one\n")
    clocks = Clocks()
    clocks.wall = time.time_ns()  # within RACY_NS of the file's times
    parsed: list[bytes] = []
    files = clocks.cache(lambda data: parsed.append(data) or data)
    files.read(path)
    clocks.set(-10)
    files.forget_stale()
    assert files.read(path) == b"one\n"
    assert len(parsed) == 1


def test_the_steady_clock_runs_with_the_clock() -> None:
    assert filecache.steady_ns() < time.time_ns() // 2  # not the clock itself: it counts from the machine's start
    first = time.time_ns() - filecache.steady_ns()
    time.sleep(0.05)
    assert abs(time.time_ns() - filecache.steady_ns() - first) < filecache.SET_BACK_NS
    assert filecache.SET_BACK_NS < filecache.RACY_NS - 10**9  # less than the window's margin over HFS+'s tick


def test_a_sweep_checks_the_bytes_of_a_parse_with_a_digest(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """A rewrite within the times' tick leaves the identity as it was: the sweep finds it by the bytes, and so keeps
    nothing of what was removed."""
    monkeypatch.setattr(filecache.os, "fstat", PinnedTimes(os.fstat))
    path = tmp_path / "2026-09.ndjson"
    path.write_bytes(b"one\n")
    files, parsed = _counting(path)
    files.read(path)
    files.forget_stale()
    assert files.held_bytes() == 4
    files.read(path)
    assert len(parsed) == 1
    _rewrite(path, b"two\n")
    files.forget_stale()
    assert files.held_bytes() == 0


def test_a_sweep_reads_a_files_bytes_only_until_they_are_checked_after_the_window(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    path = tmp_path / "2026-09.ndjson"
    path.write_bytes(b"one\n")
    digests: list[int] = []
    real = filecache._digest  # pyright: ignore[reportPrivateUsage]

    def counted(data: bytes) -> bytes:
        digests.append(len(data))
        return real(data)

    monkeypatch.setattr(filecache, "_digest", counted)
    clocks = Clocks()
    clocks.wall = time.time_ns()  # within RACY_NS of the file's times
    parsed: list[bytes] = []
    files = clocks.cache(lambda data: parsed.append(data) or data)
    files.read(path)
    files.forget_stale()
    files.forget_stale()
    assert len(digests) == 3
    # Set back and then past the window: the check that settles the parse is of the clock as it is then.
    clocks.set(-10)
    clocks.pass_(20)
    for _ in range(3):
        files.forget_stale()
    assert len(digests) == 4
    assert files.read(path) == b"one\n"
    assert len(parsed) == 1 and len(digests) == 4
    clocks.set(-10)
    files.forget_stale()
    assert files.held_bytes() == 0


def test_a_sweep_leaves_the_kept_files_in_their_order(tmp_path: Path) -> None:
    paths = [tmp_path / f"{n}" for n in range(3)]
    for path in paths:
        path.write_bytes(b"x" * 100)
    clocks = Clocks()
    clocks.wall = time.time_ns()
    files = ParsedFiles(lambda data: data, 250, lambda: clocks.wall, lambda: clocks.steady)
    files.read(paths[0])  # with a digest
    clocks.pass_(20)
    files.read(paths[1])  # settled
    files.forget_stale()  # drops the first one's digest
    files.read(paths[2])  # over the budget: the least recently read goes, not the last one swept
    assert list(files._kept) == [str(paths[1]), str(paths[2])]  # pyright: ignore[reportPrivateUsage]


def test_a_read_that_keeps_a_file_anew_during_a_sweep_is_not_undone(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    path = tmp_path / "2026-09.ndjson"
    path.write_bytes(b"one\n")
    files = ParsedFiles(lambda data: data, 1 << 20, clock=SETTLED)
    files.read(path)
    _rewrite(path, b"three\n")
    real = os.stat

    def stat_then_read(name: Any, *args: Any, **kwargs: Any) -> os.stat_result:
        found = real(name, *args, **kwargs)
        if name == str(path):
            monkeypatch.setattr(filecache.os, "stat", real)
            files.read(path)
        return found

    monkeypatch.setattr(filecache.os, "stat", stat_then_read)
    files.forget_stale()
    assert files.held_bytes() == len(b"three\n")


@pytest.mark.parametrize("settled", [False, True])
def test_a_sweep_forgets_a_file_rewritten_or_replaced(tmp_path: Path, settled: bool) -> None:
    changed, replaced, unchanged = tmp_path / "a", tmp_path / "b", tmp_path / "c"
    for path in (changed, replaced, unchanged):
        path.write_bytes(b"Jane Roe\n")
    files = ParsedFiles(lambda data: data, 1 << 20, clock=SETTLED if settled else time.time_ns)
    for path in (changed, replaced, unchanged):
        files.read(path)
    changed.write_bytes(b"purged\n")
    (tmp_path / "next").write_bytes(b"Jane Roe\n")
    (tmp_path / "next").replace(replaced)
    files.forget_stale()
    assert files.held_bytes() == 9
    assert list(files._kept) == [str(unchanged)]  # pyright: ignore[reportPrivateUsage]


def test_nothing_is_kept_where_the_filesystem_keeps_no_change_time(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """exFAT answers the modification time for the change time: a same-size rewrite with that time put back changes
    nothing stat gives, at any age."""
    monkeypatch.setattr(filecache.os, "fstat", PinnedTimes(os.fstat))
    monkeypatch.setattr(filecache, "keeps_change_time", lambda fd: False)
    path = tmp_path / "2026-09.ndjson"
    path.write_bytes(b"one\n")
    files = ParsedFiles(lambda data: data, 1 << 20, clock=SETTLED)
    assert files.read(path) == b"one\n"
    assert files.held_bytes() == 0
    _rewrite(path, b"two\n")
    assert files.read(path) == b"two\n"


def test_a_kept_parse_is_let_go_when_its_filesystem_no_longer_keeps_change_times(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Another volume mounted in the first one's place, giving the same identity."""
    monkeypatch.setattr(filecache.os, "fstat", PinnedTimes(os.fstat))
    path = tmp_path / "2026-09.ndjson"
    path.write_bytes(b"one\n")
    files = ParsedFiles(lambda data: data, 1 << 20, clock=SETTLED)
    files.read(path)
    _rewrite(path, b"two\n")
    monkeypatch.setattr(filecache, "keeps_change_time", lambda fd: False)
    assert files.read(path) == b"two\n"
    assert files.held_bytes() == 0


def test_the_folder_the_tests_run_in_keeps_change_times(tmp_path: Path) -> None:
    (tmp_path / "file").write_bytes(b"x")
    with (tmp_path / "file").open("rb") as file:
        assert changetime.keeps_change_time(file.fileno())
    assert not changetime.keeps_change_time(-1)


def _darwin_statfs(name: bytes) -> bytes:
    return b"\x1a" * 72 + name.ljust(16, b"\0") + b"/Volumes/x\0" * 4


def _linux_statfs(magic: int) -> bytes:
    return magic.to_bytes(ctypes.sizeof(ctypes.c_long), sys.byteorder) + b"\x11" * 112


@pytest.mark.parametrize(
    ("system", "answer", "keeps"),
    [
        ("darwin", _darwin_statfs(b"apfs"), True),
        ("darwin", _darwin_statfs(b"hfs"), True),
        ("darwin", _darwin_statfs(b"exfat"), False),
        ("darwin", _darwin_statfs(b"msdos"), False),
        ("darwin", _darwin_statfs(b"smbfs"), False),
        ("darwin", _darwin_statfs(b"nfs"), False),
        ("darwin", _darwin_statfs(b"apfsx"), False),
        ("darwin", None, False),
        ("linux", _linux_statfs(0xEF53), True),
        ("linux", _linux_statfs(0x9123683E), True),
        ("linux", _linux_statfs(0x794C7630), True),
        ("linux", _linux_statfs(0x2011BAB0), False),  # exFAT
        ("linux", _linux_statfs(0x4D44), False),  # FAT
        ("linux", _linux_statfs(0x6969), False),  # NFS
        ("linux", _linux_statfs(0x65735546), False),  # FUSE
        ("linux", None, False),
        ("win32", _linux_statfs(0xEF53), False),
    ],
)
def test_only_named_filesystems_keep_change_times(
    monkeypatch: pytest.MonkeyPatch, system: str, answer: bytes | None, keeps: bool
) -> None:
    monkeypatch.setattr(changetime, "sys", SimpleNamespace(platform=system, byteorder=sys.byteorder))
    monkeypatch.setattr(changetime, "_statfs", lambda fd: answer)
    assert changetime.keeps_change_time(0) is keeps


def test_a_read_that_is_not_whole_forgets_what_was_kept(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    path = tmp_path / "2026-09.ndjson"
    path.write_bytes(b"one\n")
    pinned = PinnedTimes(os.fstat)
    monkeypatch.setattr(filecache.os, "fstat", pinned)
    files = ParsedFiles(lambda data: data, 1 << 20)
    files.read(path)  # kept with a digest
    assert files.held_bytes() == 4
    _rewrite(path, b"two\n")
    calls = [0]

    def changing(fd: int) -> Any:
        found = pinned(fd)
        calls[0] += 1
        if calls[0] == 2:
            found.st_size += 1
        return found

    monkeypatch.setattr(filecache.os, "fstat", changing)
    assert files.read(path) == b"two\n"
    assert files.held_bytes() == 0


def test_a_parse_over_the_budget_still_drops_what_was_kept_of_the_file(tmp_path: Path) -> None:
    """Another read keeps the file, now small, while a read of it from when it was over the budget is parsing."""
    path = tmp_path / "2026-09.ndjson"
    path.write_bytes(b"x" * 300)
    holder: list[ParsedFiles[bytes]] = []

    def parse(data: bytes) -> bytes:
        if len(data) == 300:
            path.write_bytes(b"y" * 100)
            holder[0].read(path)
            assert holder[0].held_bytes() == 100
        return data

    holder.append(ParsedFiles(parse, 250))
    holder[0].read(path)
    assert holder[0].held_bytes() == 0


_SEPTEMBER = DateRange(1_788_220_800_000, 1_790_812_799_999)


class _HeldReads:
    """routes.WriterReads: the writer's reads, which pass the kept parses by."""

    async def read(self, *_asked: object, **_which: object) -> kb_routes.StoreReads:
        return kb_routes.StoreReads([], None, True)


def _writer_knowledge_read(folder: Path) -> None:
    endpoint = kb_routes.KnowledgeEndpoint(folder, cast(Any, None), writer_reads=_HeldReads())
    asyncio.run(
        endpoint._read(cast(Any, None), "rid-1", "b-1", listed=True, damaged=False, enabled=True)  # pyright: ignore[reportPrivateUsage]
    )


_REPORT_READS: dict[str, Any] = {
    "decisions": lambda folder: record_files.read_decisions(folder, 5),
    "decision-range": lambda folder: record_files.read_decision_range(folder, _SEPTEMBER),
    "admin-activity": lambda folder: record_files.read_admin_activity_range(folder, _SEPTEMBER),
    "usage": lambda folder: read_report_rows(folder, _SEPTEMBER),
    "traces": lambda folder: TraceLedger().rows(folder, _SEPTEMBER.from_ms, _SEPTEMBER.to_ms),
    "knowledge": lambda folder: kb_store.read_store(folder, "b-1"),
    "knowledge-writer": _writer_knowledge_read,
}


@pytest.mark.parametrize("change", ["deleted", "rewritten"])
@pytest.mark.parametrize("report", _REPORT_READS)
def test_every_reports_read_sweeps_every_cache(tmp_path: Path, report: str, change: str) -> None:
    """A removed or rewritten file's parse, and a removed or shortened trace month, go at the next report of any
    kind, not at the next one that reads them."""
    path = tmp_path / "kept.ndjson"
    path.write_bytes(b"Jane Roe\n")
    files = ParsedFiles(lambda data: data, 1 << 20, clock=SETTLED)
    files.read(path)
    elsewhere = tmp_path / "elsewhere"
    (elsewhere / "usage").mkdir(parents=True)
    month = elsewhere / "usage" / "2026-09.jsonl"
    month.write_text(json.dumps(_ledger_row("2026-09-02T00:00:00.000Z", section=PATIENT)) + "\n")
    ledger = TraceLedger()
    assert len(ledger.rows(elsewhere, _SEPTEMBER.from_ms, _SEPTEMBER.to_ms)) == 1
    sweep_kept()
    assert files.held_bytes() == 9 and ledger._cache  # pyright: ignore[reportPrivateUsage]
    if change == "deleted":
        path.unlink()
        month.unlink()
    else:
        path.write_bytes(b"purged\n")
        month.write_text("")
    _REPORT_READS[report](tmp_path / "data")
    assert files.held_bytes() == 0
    assert not ledger._cache  # pyright: ignore[reportPrivateUsage]


@pytest.mark.parametrize("agents", [0, 3])
def test_the_knowledge_overview_sweeps_once_whatever_its_agents(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, agents: int
) -> None:
    """A sweep looks at every kept file: one for each agent's store would cost the square of their number."""
    gone = tmp_path / "gone.ndjson"
    gone.write_bytes(b"Jane Roe\n")
    files = ParsedFiles(lambda data: data, 1 << 20, clock=SETTLED)
    files.read(gone)
    gone.unlink()
    sweeps: list[None] = []

    def counted() -> None:
        sweeps.append(None)
        sweep_kept()

    monkeypatch.setattr(kb_store, "sweep_kept", counted)
    monkeypatch.setattr(kb_routes, "sweep_kept", counted)
    bots = {"bots": [{"botId": f"b-{n}", "name": "A", "canEdit": True, "canSwitch": True} for n in range(agents)]}
    answer = kb_answer(tmp_path, KbHost({"/v1/kb-bots": bots}), "/api/knowledge-bases")
    assert answer.status == 200 and len(answer.json()["knowledgeBases"]) == agents
    assert len(sweeps) == 1
    assert files.held_bytes() == 0


def test_a_sweep_leaves_a_ledger_month_that_grew_to_be_read_from_where_it_was(tmp_path: Path) -> None:
    (tmp_path / "usage").mkdir()
    path = tmp_path / "usage" / "2026-10.jsonl"
    path.write_text(json.dumps(_ledger_row("2026-10-01T00:00:00.000Z")) + "\n")
    ledger = TraceLedger()
    low, high = 1_790_000_000_000.0, 1_793_000_000_000.0
    first = ledger.rows(tmp_path, low, high)
    sweep_kept()
    with path.open("a") as out:
        out.write(json.dumps(_ledger_row("2026-10-02T00:00:00.000Z")) + "\n")
    sweep_kept()
    assert ledger.rows(tmp_path, low, high)[0] is first[0]


def test_a_trace_read_forgets_for_itself_what_a_passing_sweep_left(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A sweep passes by a ledger another read holds: the read that has its turn next looks again, at every month."""
    (tmp_path / "usage").mkdir()
    path = tmp_path / "usage" / "2026-09.jsonl"
    path.write_text(json.dumps(_ledger_row("2026-09-02T00:00:00.000Z")) + "\n")
    ledger = TraceLedger()
    ledger.rows(tmp_path, _SEPTEMBER.from_ms, _SEPTEMBER.to_ms)
    path.unlink()
    monkeypatch.setattr(trace_files, "sweep_kept", lambda: None)
    ledger.rows(tmp_path, 1_793_600_000_000.0, 1_793_700_000_000.0)  # November
    assert not ledger._cache  # pyright: ignore[reportPrivateUsage]


def test_a_sweep_neither_waits_for_a_trace_read_nor_changes_its_months_under_it(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """While one trace read is parsing, another report's sweep returns at once and leaves the ledger be, and a second
    trace read waits its turn."""
    (tmp_path / "usage").mkdir()
    old = tmp_path / "usage" / "2026-09.jsonl"
    old.write_text(json.dumps(_ledger_row("2026-09-02T00:00:00.000Z")) + "\n")
    ledger = TraceLedger()
    ledger.rows(tmp_path, _SEPTEMBER.from_ms, _SEPTEMBER.to_ms)
    (tmp_path / "usage" / "2026-10.jsonl").write_text(json.dumps(_ledger_row("2026-10-02T00:00:00.000Z")) + "\n")
    parsing, go = threading.Event(), threading.Event()
    real = trace_files.row_times

    def slow(row: Any) -> Any:
        parsing.set()
        assert go.wait(10)
        return real(row)

    monkeypatch.setattr(trace_files, "row_times", slow)
    answers: list[int] = []

    def read() -> None:
        answers.append(len(ledger.rows(tmp_path, 1_790_812_800_000.0, 1_793_000_000_000.0)))

    first, second = threading.Thread(target=read), threading.Thread(target=read)
    first.start()
    try:
        assert parsing.wait(10)
        old.unlink()
        sweeping = threading.Thread(target=sweep_kept)
        sweeping.start()
        sweeping.join(5)
        assert not sweeping.is_alive()
        assert str(old) in ledger._cache  # pyright: ignore[reportPrivateUsage]
        second.start()
        second.join(0.1)
        assert second.is_alive() and not answers
    finally:
        go.set()
    first.join(10)
    second.join(10)
    assert answers == [1, 1]
    assert str(old) not in ledger._cache  # pyright: ignore[reportPrivateUsage]


def test_a_waiter_cancelled_as_it_is_evicted_gives_back_no_slot() -> None:
    """A turn refused busy never held a slot: cancelled before it hears so, it must not give one back."""

    async def scenario() -> None:
        slots = ReportSlots(at_once=1, waiting=2)
        gate = asyncio.Event()
        running: list[str] = []

        async def held(caller: str) -> None:
            async with slots.held(cast(Any, Request()), caller):
                running.append(caller)
                await gate.wait()

        tasks = []
        for _ in range(3):
            tasks.append(asyncio.create_task(held("a")))
            await asyncio.sleep(0.01)
        # Evicted and cancelled before it runs again.
        assert slots._make_room("b")  # pyright: ignore[reportPrivateUsage]
        tasks[-1].cancel()
        await asyncio.sleep(0.01)
        assert tasks[-1].cancelled()
        assert running == ["a"]
        assert slots._free == 0 and slots._count == 1  # pyright: ignore[reportPrivateUsage]
        gate.set()
        await asyncio.gather(*tasks, return_exceptions=True)
        assert slots._free == 1 and slots._count == 0  # pyright: ignore[reportPrivateUsage]

    asyncio.run(scenario())


def test_the_newest_waiting_turn_is_the_one_given_up() -> None:
    async def scenario() -> list[str]:
        slots = ReportSlots(at_once=1, waiting=2)
        gate = asyncio.Event()
        refused: list[str] = []

        async def held(name: str) -> None:
            try:
                async with slots.held(cast(Any, Request()), name[0]):
                    await gate.wait()
            except Busy:
                refused.append(name)

        tasks = []
        for name in ("x", "a1", "a2", "b1"):
            tasks.append(asyncio.create_task(held(name)))
            await asyncio.sleep(0.01)
        gate.set()
        await asyncio.gather(*tasks)
        return refused

    assert asyncio.run(scenario()) == ["a2"]
