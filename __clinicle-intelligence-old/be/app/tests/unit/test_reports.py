"""The report routes under load: built off the event loop a few at a time, stopped for a caller who is gone, and failing
without the Node server's own words; and the held-secret scrub asked within the host socket's limits."""

from __future__ import annotations

import asyncio
import contextlib
import json
import random
import threading
import time
from collections.abc import Iterable, Sequence
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, cast

import httpx
import pytest

from clinicle_app.core import host as host_module
from clinicle_app.core.host import SCRUB_QUESTIONS_MAX, SCRUB_TEXTS_MAX, HostClient, HostError, scrub_questions
from clinicle_app.core.principal import Principal
from clinicle_app.core.reports import BUSY, FAILED, STOPPED, Busy, CallerGone, ReportSlots
from clinicle_app.core.threads import in_thread
from clinicle_app.records import routes as records_routes
from clinicle_app.records.files import Row
from clinicle_app.records.routes import RecordsEndpoint
from clinicle_app.records.views import Visibility
from clinicle_app.settings import AppSettings
from clinicle_app.sidecar import build_services, parse_handshake
from clinicle_app.traces import service as traces_service
from clinicle_app.traces.routes import TracesEndpoint
from clinicle_app.usage import routes as usage_routes
from clinicle_app.usage.routes import UsageEndpoint

from .node_constants import ts_constant

NOW = 1_798_675_200_000  # 2026-12-31T00:00:00Z
ROW = {
    "at": "2026-06-01T10:00:00.000Z", "threadId": "t-1", "botId": "b-1", "botName": "Ada", "tool": "Bash",
    "summary": "Run the export", "decision": "user-approved", "source": "user",
}  # fmt: skip


@dataclass
class Host:
    """The host socket's answers: everything visible, the scrub as given, the usage facts and trace questions empty.
    `fail` names a question answered with Node's own refusal; every question waits for `gate` when there is one; and
    the caller leaves (`gone`) while `leave_on` is asked for the `leave_at`-th time."""

    fail: str | None = None
    gate: asyncio.Event | None = None
    leave_on: str | None = None
    leave_at: int = 1
    gone: asyncio.Event | None = None
    asked: list[str] = field(default_factory=lambda: [])

    async def _asked(self, question: str) -> None:
        self.asked.append(question)
        if self.gate is not None:
            await self.gate.wait()
        if question == self.leave_on and self.asked.count(question) == self.leave_at and self.gone is not None:
            self.gone.set()
        if question == self.fail:
            raise HostError(f'the server refused {question}: 413 {{"error":"host: a Node server\'s own words"}}')

    async def visibility(self, rid: str, threads: Sequence[str], bots: Sequence[str], *_: object) -> Visibility:
        await self._asked("/v1/visibility")
        return Visibility(filters_threads=False)

    async def scrub_held(self, rid: str, texts: Iterable[str]) -> dict[str, str]:
        await self._asked("/v1/scrub-held")
        return {text: text for text in texts}

    async def usage_facts(self, rid: str, want: Sequence[str]) -> dict[str, object]:
        await self._asked("/v1/usage-facts")
        return {"prices": None, "budget": None}

    async def trace_live(self, rid: str) -> tuple[list[dict[str, object]], dict[str, object]]:
        await self._asked("/v1/trace-live")
        return [], {}

    async def threads_shown(self, rid: str, threads: Sequence[str], odd: Sequence[object] = ()) -> Any:
        await self._asked("/v1/threads-shown")
        return frozenset(threads), {}

    async def trace_titles(self, rid: str, roots: Sequence[dict[str, object]]) -> tuple[list[str], str | None]:
        await self._asked("/v1/trace-titles")
        return ["title"] * len(roots), None


@dataclass
class Answer:
    status: int
    body: bytes

    def json(self) -> object:
        return json.loads(self.body)


def _decisions(folder: Path) -> Path:
    (folder / "decisions").mkdir(parents=True, exist_ok=True)
    (folder / "decisions" / "2026-06.ndjson").write_text(json.dumps(ROW) + "\n")
    return folder


async def _call(endpoint: Any, path: str, query: bytes = b"", *, gone: asyncio.Event | None = None) -> Answer:
    """One request through the endpoint as uvicorn hands it over; its caller leaves once `gone` is set (uvicorn then
    answers every receive with the disconnect, the request's own body unread or not)."""
    principal = Principal(kind="loopback", scopes=("admin",), request_id="rid-1", issued_at_ms=0)
    scope = {
        "type": "http", "method": "GET", "path": path, "raw_path": path.encode(), "query_string": query, "headers": [],
        "state": {"principal": principal},
    }  # fmt: skip
    given = False

    async def receive() -> dict[str, object]:
        nonlocal given
        if gone is not None and gone.is_set():
            return {"type": "http.disconnect"}
        if not given:
            given = True
            return {"type": "http.request", "body": b"", "more_body": False}
        await (gone or asyncio.Event()).wait()
        return {"type": "http.disconnect"}

    sent: list[dict[str, Any]] = []

    async def send(message: dict[str, Any]) -> None:
        sent.append(message)

    await endpoint(scope, receive, send)
    return Answer(int(sent[0]["status"]), b"".join(bytes(m.get("body", b"")) for m in sent[1:]))


def _records(folder: Path, host: Host, slots: ReportSlots | None = None) -> RecordsEndpoint:
    return RecordsEndpoint(data_dir=folder, host=cast(HostClient, host), now=lambda: NOW, slots=slots or ReportSlots())


CSV = ("/api/decisions.csv", b"from=2026-01-01&to=2026-12-31")
YEAR = b"from=2026-01-01&to=2026-12-31"


def _endpoint(make: str, folder: Path, host: Host) -> Any:
    client = cast(HostClient, host)
    return {
        "records": lambda: RecordsEndpoint(data_dir=folder, host=client, now=lambda: NOW),
        "usage": lambda: UsageEndpoint(data_dir=folder, host=client, now=lambda: NOW),
        "traces": lambda: TracesEndpoint(data_dir=folder, host=client, now=lambda: NOW),
    }[make]()


@pytest.mark.parametrize(
    ("make", "path", "module", "step"),
    [
        ("records", "/api/decisions", records_routes, "read_decisions"),
        ("records", "/api/decisions.csv", records_routes, "decisions_csv"),
        ("records", "/api/admin-activity", records_routes, "activity_entries"),
        ("records", "/api/admin-activity.csv", records_routes, "activity_csv"),
        ("usage", "/api/usage", usage_routes, "summarize_usage"),
        ("usage", "/api/usage.csv", usage_routes, "usage_csv"),
        ("traces", "/api/usage/traces", traces_service, "link_turns"),
        ("traces", "/api/usage/traces/row~x", traces_service, "read_spans"),
    ],
)
def test_a_report_is_built_off_the_event_loop(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, make: str, path: str, module: object, step: str
) -> None:
    real = getattr(module, step)

    def slow(*args: object) -> object:
        time.sleep(1.0)
        return real(*args)

    monkeypatch.setattr(module, step, slow)
    if step == "read_spans":
        # A trace to show: one ledger row, whose root the detail reads the spans of.
        (tmp_path / "usage").mkdir()
        usage = {
            "at": "2026-12-30T10:00:00.000Z",
            "botId": "b",
            "model": "m",
            "input": 1,
            "output": 1,
            "trigger": {"kind": "chat"},
        }
        (tmp_path / "usage" / "2026-12.jsonl").write_text(
            json.dumps({**usage, "threadId": "t-1", "turnId": "x"}) + "\n"
        )
        path = "/api/usage/traces/t-1~x"

    async def scenario() -> tuple[Answer, float]:
        longest = 0.0
        done = False

        async def ticker() -> None:
            nonlocal longest
            last = time.perf_counter()
            while not done:
                await asyncio.sleep(0.01)
                now = time.perf_counter()
                longest, last = max(longest, now - last), now

        ticking = asyncio.create_task(ticker())
        await asyncio.sleep(0.05)
        answer = await _call(
            _endpoint(make, _decisions(tmp_path), Host()), path, YEAR if "traces/" not in path else b""
        )
        done = True
        await ticking
        return answer, longest

    answer, longest = asyncio.run(scenario())
    assert answer.status == 200, answer.body
    assert longest < 0.5, f"the event loop was held {longest:.2f} s"


def _slots_scenario(at_once: int, waiting: int, requests: int) -> list[str]:
    """`requests` concurrent requests over slots of this size, each holding its slot until all have arrived."""

    async def scenario() -> list[str]:
        slots = ReportSlots(at_once=at_once, waiting=waiting)
        release = asyncio.Event()
        order: list[str] = []

        async def held(name: str) -> str:
            request = cast(Any, Request())
            try:
                async with slots.held(request):
                    order.append(f"{name} in")
                    await release.wait()
                return f"{name} done"
            except Exception as error:
                return f"{name} {type(error).__name__}"

        tasks = [asyncio.create_task(held(str(n))) for n in range(requests)]
        await asyncio.sleep(0.05)
        order.append("released")
        release.set()
        return order + list(await asyncio.gather(*tasks))

    return asyncio.run(scenario())


@dataclass
class Request:
    gone: bool = False

    async def is_disconnected(self) -> bool:
        return self.gone


def test_reports_take_a_few_slots_at_once_the_next_wait_in_turn_and_one_more_is_refused_busy() -> None:
    assert _slots_scenario(at_once=1, waiting=1, requests=3) == [
        "0 in", "released", "1 in", "0 done", "1 done", "2 Busy",
    ]  # fmt: skip
    assert _slots_scenario(at_once=2, waiting=0, requests=3) == [
        "0 in",
        "1 in",
        "released",
        "0 done",
        "1 done",
        "2 Busy",
    ]


def test_a_turn_handed_over_as_its_request_is_cancelled_passes_the_slot_on() -> None:
    async def scenario() -> list[str]:
        slots = ReportSlots(at_once=1, waiting=2)
        order: list[str] = []
        tasks: dict[str, asyncio.Task[None]] = {}

        async def held(name: str) -> None:
            try:
                async with slots.held(cast(Any, Request())):
                    order.append(f"{name} in")
                    if name == "first":
                        await asyncio.sleep(0.05)
                        # Its slot goes to the next turn as it leaves, and that request is cancelled before it wakes.
                        tasks["second"].cancel()
            except asyncio.CancelledError:
                order.append(f"{name} cancelled")

        for name in ("first", "second", "third"):
            tasks[name] = asyncio.create_task(held(name))
            await asyncio.sleep(0.01)
        await asyncio.wait_for(asyncio.gather(*tasks.values()), 3)
        # And the slot is free again: one more gets in at once.
        await asyncio.wait_for(held("fourth"), 1)
        return order

    assert asyncio.run(scenario()) == ["first in", "second cancelled", "third in", "fourth in"]


def _race_round(seed: int, thread_counts: list[int]) -> tuple[int, int, int]:
    """The review's slots_race scenario, one round: requests that take a slot and work in worker threads, some cancelled
    (asyncio's own cancel) and some whose caller leaves, at random. Gives the free slots after it, the turns left, and
    the most holders at once."""
    rng = random.Random(seed)
    running = [0]
    lock = threading.Lock()

    def work(seconds: float) -> None:
        with lock:
            running[0] += 1
            thread_counts.append(running[0])
        time.sleep(seconds)
        with lock:
            running[0] -= 1

    async def scenario() -> tuple[int, int, int]:
        slots = ReportSlots(2, 16)
        holders = most = 0

        async def request(caller: Request) -> None:
            nonlocal holders, most
            with contextlib.suppress(Busy, CallerGone, asyncio.CancelledError):
                async with slots.held(cast(Any, caller)):
                    holders += 1
                    most = max(most, holders)
                    try:
                        for _ in range(rng.randrange(1, 3)):
                            await in_thread(work, rng.uniform(0.005, 0.04))
                            await asyncio.sleep(0)
                    finally:
                        holders -= 1

        started: list[tuple[asyncio.Task[None], Request]] = []
        for _ in range(rng.randrange(10, 40)):
            caller = Request()
            started.append((asyncio.create_task(request(caller)), caller))
            if rng.random() < 0.3:
                await asyncio.sleep(rng.uniform(0, 0.01))
        for task, caller in started:
            roll = rng.random()
            await asyncio.sleep(rng.uniform(0, 0.01))
            if roll < 0.25:
                task.cancel()
            elif roll < 0.45:
                caller.gone = True
        await asyncio.gather(*(task for task, _ in started), return_exceptions=True)
        return slots._free, len(slots._turns), most

    return asyncio.run(scenario())


def test_slots_are_never_lost_nor_exceeded_with_requests_cancelled_mid_thread_or_left_at_random() -> None:
    thread_counts: list[int] = []
    for seed in range(30):
        free, turns, most = _race_round(seed, thread_counts)
        assert (free, turns) == (2, 0) and most <= 2, seed
    # A request cancelled while its thread ran gave its slot back only once the thread had ended.
    assert max(thread_counts) <= 2


def test_a_waiting_request_whose_caller_left_gives_its_turn_up_and_a_slot_is_never_lost() -> None:
    async def scenario() -> list[str]:
        slots = ReportSlots(at_once=1, waiting=2)
        release = asyncio.Event()
        leaving = Request()
        order: list[str] = []

        async def held(name: str, request: Request, until: asyncio.Event) -> None:
            try:
                async with slots.held(cast(Any, request)):
                    order.append(f"{name} in")
                    await until.wait()
            except Exception as error:
                order.append(f"{name} {type(error).__name__}")

        first = asyncio.create_task(held("first", Request(), release))
        await asyncio.sleep(0.01)
        gone = asyncio.create_task(held("gone", leaving, release))
        last = asyncio.create_task(held("last", Request(), release))
        await asyncio.sleep(0.01)
        leaving.gone = True
        await asyncio.sleep(0.6)
        release.set()
        await asyncio.gather(first, gone, last)
        # The one slot is free again, and only the one.
        never = asyncio.Event()
        again = [asyncio.create_task(held(f"again {n}", Request(), never)) for n in range(2)]
        await asyncio.sleep(0.05)
        for task in again:
            task.cancel()
        await asyncio.gather(*again, return_exceptions=True)
        return order

    assert asyncio.run(scenario()) == ["first in", "gone CallerGone", "last in", "again 0 in"]


def test_twelve_busy_exports_answer_or_are_refused_busy(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(records_routes, "decisions_csv", lambda rows, held: time.sleep(0.2) or "built\n")
    endpoint = _records(_decisions(tmp_path), Host(), ReportSlots(at_once=2, waiting=6))

    async def scenario() -> list[Answer]:
        return list(await asyncio.gather(*(_call(endpoint, *CSV) for _ in range(12))))

    answers = asyncio.run(scenario())
    assert sorted(answer.status for answer in answers) == [200] * 8 + [503] * 4
    assert [answer.json() for answer in answers if answer.status == 503] == [{"error": BUSY}] * 4


def test_the_three_report_routes_take_their_turns_in_one_pool_of_two(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    release = threading.Event()
    read: list[str] = []

    def held_decisions(data_dir: Path, limit: int) -> list[Row]:
        read.append("decisions")
        release.wait(5)
        return []

    monkeypatch.setattr(records_routes, "read_decisions", held_decisions)
    monkeypatch.setattr(usage_routes, "read_report_rows", lambda data_dir, date_range: read.append("usage") or [])
    handshake = parse_handshake(json.dumps({"v": 1, "key": "00" * 32, "socket": "/app.sock", "host": "/host.sock"}))
    services = build_services(AppSettings.from_environ({"OMB_DATA_DIR": str(tmp_path)}), handshake)
    records, usage = services.records, services.usage
    assert records is not None and usage is not None
    records.host = usage.host = cast(HostClient, Host())

    async def scenario() -> tuple[list[str], list[int]]:
        building = [asyncio.create_task(_call(records, "/api/decisions")) for _ in range(2)]
        await asyncio.sleep(0.2)
        waiting = asyncio.create_task(_call(usage, "/api/usage"))
        await asyncio.sleep(0.3)
        seen = list(read)
        release.set()
        return seen, [answer.status for answer in await asyncio.gather(*building, waiting)]

    seen, statuses = asyncio.run(scenario())
    assert seen == ["decisions", "decisions"], "a third report began while two were being built"
    assert statuses == [200, 200, 200]


def test_trace_requests_read_the_ledger_cache_one_at_a_time(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """The cache grows a month's rows in place: two worker threads reading it at once could each see the other's."""
    reading = 0
    most = 0
    real = traces_service.TraceLedger.entries

    def entries(self: object, *args: Any) -> Any:
        nonlocal reading, most
        reading += 1
        most = max(most, reading)
        time.sleep(0.2)
        reading -= 1
        return real(cast(Any, self), *args)

    monkeypatch.setattr(traces_service.TraceLedger, "entries", entries)
    endpoint = _endpoint("traces", tmp_path, Host())

    async def scenario() -> list[Answer]:
        return list(await asyncio.gather(*(_call(endpoint, "/api/usage/traces", YEAR) for _ in range(2))))

    assert [answer.status for answer in asyncio.run(scenario())] == [200, 200]
    assert most == 1


@pytest.mark.parametrize(
    ("make", "path", "first", "then"),
    [
        ("records", "/api/decisions", "/v1/visibility", "anything"),
        ("records", "/api/decisions.csv", "/v1/visibility", "/v1/scrub-held"),
        ("records", "/api/admin-activity", "/v1/visibility", "/v1/scrub-held"),
        ("usage", "/api/usage", "/v1/visibility", "/v1/usage-facts"),
        ("traces", "/api/usage/traces", "/v1/trace-live", "/v1/threads-shown"),
    ],
)
def test_a_report_stops_at_its_next_step_once_its_caller_is_gone(
    tmp_path: Path, make: str, path: str, first: str, then: str
) -> None:
    async def scenario() -> tuple[Answer, list[str]]:
        host = Host(gate=asyncio.Event())
        gone = asyncio.Event()
        answering = asyncio.create_task(_call(_endpoint(make, _decisions(tmp_path), host), path, YEAR, gone=gone))
        await asyncio.sleep(0.05)
        # The server stopped waiting (its 504) while the app asked its first question.
        gone.set()
        await asyncio.sleep(0.01)
        assert host.gate is not None
        host.gate.set()
        return await answering, host.asked

    answer, asked = asyncio.run(scenario())
    assert (answer.status, answer.json()) == (503, {"error": STOPPED})
    assert asked == [first], f"asked {then} too"


@pytest.mark.parametrize(
    ("make", "path", "question", "at"),
    [("usage", "/api/usage", "/v1/usage-facts", 2), ("traces", "/api/usage/traces", "/v1/trace-titles", 1)],
)
def test_a_report_whose_caller_left_at_its_last_question_is_not_sent(
    tmp_path: Path, make: str, path: str, question: str, at: int
) -> None:
    # A trace to title: one ledger row in the range.
    (tmp_path / "usage").mkdir()
    row = {
        "at": "2026-12-30T10:00:00.000Z",
        "botId": "b",
        "model": "m",
        "input": 1,
        "output": 1,
        "trigger": {"kind": "chat"},
    }
    (tmp_path / "usage" / "2026-12.jsonl").write_text(json.dumps({**row, "threadId": "t-1", "turnId": "x"}) + "\n")

    async def scenario() -> tuple[Answer, list[str]]:
        gone = asyncio.Event()
        host = Host(leave_on=question, leave_at=at, gone=gone)
        return await _call(_endpoint(make, tmp_path, host), path, YEAR, gone=gone), host.asked

    answer, asked = asyncio.run(scenario())
    assert (answer.status, answer.json()) == (503, {"error": STOPPED})
    assert asked[-1] == question and asked.count(question) == at


def test_a_report_whose_caller_left_while_it_was_scrubbed_is_never_built(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    built: list[str] = []
    monkeypatch.setattr(records_routes, "decisions_csv", lambda rows, held: built.append("csv") or "built\n")

    async def scenario() -> Answer:
        gone = asyncio.Event()
        host = Host(leave_on="/v1/scrub-held", gone=gone)
        return await _call(_records(_decisions(tmp_path), host), *CSV, gone=gone)

    answer = asyncio.run(scenario())
    assert (answer.status, answer.json()) == (503, {"error": STOPPED})
    assert built == []


@pytest.mark.parametrize(
    ("make", "path", "query", "fails"),
    [
        ("records", "/api/decisions.csv", b"from=2026-01-01&to=2026-12-31", "/v1/scrub-held"),
        ("records", "/api/admin-activity", b"", "/v1/visibility"),
        ("usage", "/api/usage", b"", "/v1/usage-facts"),
        ("traces", "/api/usage/traces", b"", "/v1/trace-live"),
    ],
)
def test_a_report_the_host_socket_refused_fails_without_the_servers_own_words(
    tmp_path: Path, capsys: pytest.CaptureFixture[str], make: str, path: str, query: bytes, fails: str
) -> None:
    host = cast(HostClient, Host(fail=fails))
    folder = _decisions(tmp_path)
    endpoint = {
        "records": lambda: RecordsEndpoint(data_dir=folder, host=host, now=lambda: NOW),
        "usage": lambda: UsageEndpoint(data_dir=folder, host=host, now=lambda: NOW),
        "traces": lambda: TracesEndpoint(data_dir=folder, host=host, now=lambda: NOW),
    }[make]()
    answer = asyncio.run(_call(endpoint, path, query))
    assert (answer.status, answer.json()) == (500, {"error": FAILED})
    assert b"host" not in answer.body and b"refused" not in answer.body
    logged = [json.loads(line) for line in capsys.readouterr().err.splitlines()]
    assert [line["event"] for line in logged] == ["report-failed"]
    assert "own words" in logged[0]["reason"]


def test_the_scrub_limits_are_the_host_sockets() -> None:
    assert ts_constant("host.ts", "LIST_MAX") == SCRUB_TEXTS_MAX
    assert ts_constant("host.ts", "BODY_MAX") == host_module.SCRUB_BODY_MAX
    assert ts_constant("host.ts", "SCRUB_QUESTIONS_MAX") == SCRUB_QUESTIONS_MAX


def _scrubbing(texts: list[str]) -> tuple[dict[str, str] | str, list[int]]:
    """What scrub_held gives for these texts, or the error it raises; and the number of texts in each question."""
    asked: list[int] = []

    def answer(request: httpx.Request) -> httpx.Response:
        given = json.loads(request.content)["texts"]
        asked.append(len(given))
        return httpx.Response(200, json={"texts": [text.replace("hunter2", "******") for text in given]})

    async def scenario() -> dict[str, str] | str:
        client = HostClient("/unused.sock", bytes(32), network=httpx.MockTransport(answer))
        try:
            return await client.scrub_held("rid-1", texts)
        except HostError as error:
            return str(error)
        finally:
            await client.aclose()

    return asyncio.run(scenario()), asked


def test_a_busy_years_texts_are_scrubbed_in_as_few_questions_as_the_host_socket_takes() -> None:
    texts = [f"row {n:07d} hunter2" for n in range(SCRUB_TEXTS_MAX + 6_786)]
    scrubbed, asked = _scrubbing(texts + texts[:10])
    assert asked == [SCRUB_TEXTS_MAX, 6_786]
    assert isinstance(scrubbed, dict) and len(scrubbed) == len(texts)
    assert scrubbed[texts[-1]] == texts[-1].replace("hunter2", "******")
    # More than the host socket takes for one request: refused here, before anything is asked.
    too_many = [f"{n}" for n in range(SCRUB_TEXTS_MAX * SCRUB_QUESTIONS_MAX + 1)]
    refused, asked = _scrubbing(too_many)
    assert asked == [] and isinstance(refused, str) and "more texts to scrub" in refused


def test_a_scrub_question_stays_within_the_host_sockets_body_limit(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(host_module, "SCRUB_BODY_MAX", 40)
    unique, questions = scrub_questions(["c" * 10, "a" * 10, "b" * 10, "a" * 10])
    assert unique == ["a" * 10, "b" * 10, "c" * 10]
    assert [count for count, _ in questions] == [2, 1]
    for count, body in questions:
        assert len(body) <= 40 and len(json.loads(body)["texts"]) == count
    assert [text for _, body in questions for text in json.loads(body)["texts"]] == unique
    # As many bytes as the host socket takes, and not one more: two texts make a body of exactly 37 bytes.
    two = len(b'{"texts":["aaaaaaaaaa","bbbbbbbbbb"]}')
    for limit, counts in ((two, [2, 1]), (two - 1, [1, 1, 1])):
        monkeypatch.setattr(host_module, "SCRUB_BODY_MAX", limit)
        questions = scrub_questions(unique)[1]
        assert [count for count, _ in questions] == counts, limit
        assert max(len(body) for _, body in questions) <= limit


def test_a_scrub_answer_of_another_number_of_texts_fails_the_report() -> None:
    async def scenario() -> str:
        answer = httpx.MockTransport(lambda request: httpx.Response(200, json={"texts": ["only one"]}))
        client = HostClient("/unused.sock", bytes(32), network=answer)
        try:
            await client.scrub_held("rid-1", ["a", "b"])
        except HostError as error:
            return str(error)
        finally:
            await client.aclose()
        return "taken"

    assert asyncio.run(scenario()) == "the server scrubbed a different number of texts"


def test_the_scrub_questions_are_written_off_the_event_loop(monkeypatch: pytest.MonkeyPatch) -> None:
    real = host_module.scrub_questions

    def slow(texts: Iterable[str]) -> tuple[list[str], list[tuple[int, bytes]]]:
        time.sleep(1.0)
        return real(texts)

    monkeypatch.setattr(host_module, "scrub_questions", slow)

    async def scenario() -> float:
        longest = 0.0
        done = False

        async def ticker() -> None:
            nonlocal longest
            last = time.perf_counter()
            while not done:
                await asyncio.sleep(0.01)
                now = time.perf_counter()
                longest, last = max(longest, now - last), now

        ticking = asyncio.create_task(ticker())
        await asyncio.sleep(0.05)
        answer = httpx.MockTransport(
            lambda request: httpx.Response(200, json={"texts": json.loads(request.content)["texts"]})
        )
        client = HostClient("/unused.sock", bytes(32), network=answer)
        try:
            assert await client.scrub_held("rid-1", ["a"]) == {"a": "a"}
        finally:
            await client.aclose()
        done = True
        await ticking
        return longest

    assert asyncio.run(scenario()) < 0.5


@dataclass
class ScrubHost(Host):
    """The host socket as Host answers it, keeping the texts each scrub question asked; `leaves_out` is a text it
    answers no scrub for."""

    scrubbed: list[str] = field(default_factory=lambda: [])
    leaves_out: str | None = None

    async def scrub_held(self, rid: str, texts: Iterable[str]) -> dict[str, str]:
        await self._asked("/v1/scrub-held")
        asked = list(texts)
        self.scrubbed += asked
        return {text: text for text in asked if text != self.leaves_out}


def _two_decisions(folder: Path) -> Path:
    (folder / "decisions").mkdir(parents=True, exist_ok=True)
    answered = {**ROW, "summary": "an answer someone gave"}
    ruled = {**ROW, "summary": "a rule's own decision", "decision": "auto-approved", "source": "rule"}
    (folder / "decisions" / "2026-06.ndjson").write_text(json.dumps(answered) + "\n" + json.dumps(ruled) + "\n")
    return folder


def test_the_activity_list_scrubs_only_the_decisions_it_shows(tmp_path: Path) -> None:
    host = ScrubHost()
    answer = asyncio.run(_call(_records(_two_decisions(tmp_path), host), "/api/admin-activity", YEAR))
    assert answer.status == 200
    assert "an answer someone gave" in host.scrubbed
    assert "a rule's own decision" not in host.scrubbed
    # Every decision, when every decision is asked for.
    host = ScrubHost()
    asyncio.run(_call(_records(tmp_path, host), "/api/admin-activity", YEAR + b"&what=decisions"))
    assert "a rule's own decision" in host.scrubbed


def test_a_text_the_scrub_did_not_answer_fails_the_report_rather_than_show_it_unscrubbed(tmp_path: Path) -> None:
    for path, query in (CSV, ("/api/admin-activity", YEAR), ("/api/admin-activity.csv", YEAR)):
        host = ScrubHost(leaves_out="an answer someone gave")
        answer = asyncio.run(_call(_records(_two_decisions(tmp_path), host), path, query))
        assert (answer.status, answer.json()) == (500, {"error": FAILED}), path
        assert b"an answer someone gave" not in answer.body


def test_a_lone_surrogate_in_a_csv_goes_out_as_the_replacement_character_as_node_writes_it(tmp_path: Path) -> None:
    (tmp_path / "decisions").mkdir()
    odd = {**ROW, "summary": "odd " + chr(0xD800) + " text"}
    (tmp_path / "decisions" / "2026-06.ndjson").write_text(json.dumps(odd) + "\n")
    answer = asyncio.run(_call(_records(tmp_path, Host()), *CSV))
    assert answer.status == 200
    assert b"odd \xef\xbf\xbd text" in answer.body
