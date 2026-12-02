"""The automation reads (`GET /api/routines`, `/api/routines/wake`, `/api/webhooks`) answer the same whichever runtime
serves them, for every reader.

Each run starts the real Node server: answering itself (TS mode), or forwarding `automation-read` to the Python app,
which asks the host socket for Node's in-memory state and the reader's view. A desktop run reads an empty state, then a
large seeded routines.json (every schedule kind, 2,000 runs of every status and trigger, waits' follow-ups, a week of
outcomes, foreign paths, a restricted bot), then lives through routines made through the TypeScript routes, a run held
running and then waiting on a sign-in, a cancel, webhook deliveries, and a freeze; read by the owner, a paired admin
device and a paired guest. A Team Cloud run is read by its owner, an admin and two members, one with private routines.
Status, the headers a client reads and the bodies are compared, ids masked by first appearance and times masked.

Python mode alone: the app killed mid-request (Node's 502), Node's own answers until a new app is ready, and the host
socket gone (500, failing closed). And with the group off, or the app unable to start, nothing changes at all.
"""

from __future__ import annotations

import json
import os
import re
import secrets
import signal
import sys
import threading
import time
from collections.abc import Callable
from dataclasses import dataclass
from typing import Any, Final, cast

import httpx
import pytest

from .launcher import FAKE_CLAUDE, TsServer, launch, relaunch
from .normalize import Normalizer
from .test_knowledge_contract import _pair, _team_env
from .test_records_contract import APP_DIR, COMPARED_HEADERS, _forwarded_count, _wait_for_python

pytestmark = pytest.mark.contract

GROUP: Final = "automation-read"
AUTOMATION: Final = re.compile(r"^/api/(?:routines|routines/wake|webhooks)$")
ENDPOINT: Final = re.compile(r"\bwh_[A-Za-z0-9_-]{12,}")
ISO_IN_TEXT: Final = re.compile(r"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z")
CLOCK_IN_TEXT: Final = re.compile(r"[A-Z][a-z]+day, \d{4}-\d{2}-\d{2} \d{2}:\d{2} UTC")
MIN: Final = 60_000
HOUR: Final = 60 * MIN
DAY: Final = 24 * HOUR
BAD_REPLY: Final = {"error": "The Python app sent a reply the server could not read."}
FAILED: Final = {"error": "The report could not be built."}


@dataclass
class Exchange:
    step: str
    record: dict[str, object]
    forwarded: bool


@dataclass
class Run:
    exchanges: list[Exchange]
    served: dict[str, int] | None
    log: str
    data_dir: str
    url: str
    secrets: tuple[str, ...] = ()
    polls: int = 0
    # The app's count starts again with each launch: the exchanges from this one on were all served by the last.
    counted_from: int = 0


def _python_env(routes: str = GROUP, python_bin: str | None = None) -> dict[str, str]:
    return {
        "OMB_PYTHON_APP": "1",
        "OMB_PYTHON_ROUTES": routes,
        "OMB_PYTHON_BIN": python_bin or sys.executable,
        "OMB_PYTHON_APP_DIR": str(APP_DIR),
    }


def _record(response: httpx.Response) -> dict[str, object]:
    return {
        "request": f"{response.request.method} {response.request.url.raw_path.decode()}",
        "status": response.status_code,
        "headers": {name: response.headers.get(name) for name in COMPARED_HEADERS},
        "body": response.content.decode("utf-8"),
    }


class Steps:
    def __init__(self, client: httpx.Client) -> None:
        self.client = client
        self.out: list[Exchange] = []
        self.polls = 0

    def runs(self, headers: dict[str, str] | None = None) -> list[dict[str, Any]]:
        self.polls += 1
        return cast(
            list[dict[str, Any]], self.client.get("/api/routines?since=0", headers=headers or {}).json()["runs"]
        )

    def get(self, step: str, path: str, headers: dict[str, str] | None = None) -> httpx.Response:
        response = self.client.get(path, headers=headers or {})
        # A gate's refusal (401, 403, the visibility gate's 404) is answered before anything is forwarded.
        reached = response.status_code not in (401, 403, 404)
        self.out.append(Exchange(step, _record(response), bool(AUTOMATION.match(path.split("?")[0])) and reached))
        return response

    def reads(self, label: str, readers: dict[str, dict[str, str]], queries: list[str]) -> None:
        for reader, headers in readers.items():
            for query in queries:
                self.get(f"{label}: {reader} routines{query}", f"/api/routines{query}", headers)
            self.get(f"{label}: {reader} wake", "/api/routines/wake", headers)
            self.get(f"{label}: {reader} webhooks", "/api/webhooks", headers)


def _until(done: Callable[[], bool], what: str, timeout: float = 30) -> None:
    deadline = time.monotonic() + timeout
    while not done():
        if time.monotonic() > deadline:
            pytest.fail(f"timed out waiting for {what}")
        time.sleep(0.1)


def _paired(client: httpx.Client, server: TsServer, scopes: list[str]) -> dict[str, str]:
    origin = {"origin": server.url}
    code = client.post("/api/auth/pairing", json={"scopes": scopes}, headers=origin).json()["code"]
    token = client.post(
        "/api/auth/pair", json={"code": code}, headers={**origin, "user-agent": "automation-contract"}
    ).json()
    return {"authorization": f"Bearer {token['token']}", **origin}


def _schedules(now: int) -> list[dict[str, object]]:
    return [
        {"type": "daily", "time": "06:30", "weekdays": [0, 1, 2, 3, 4, 5, 6]},
        {"type": "daily", "time": "08:15", "weekdays": [1, 3]},
        {
            "type": "interval",
            "everyMinutes": 90,
            "anchorAt": now - 3 * DAY,
            "weekdays": [1, 2, 3, 4, 5],
            "window": {"start": "09:00", "end": "17:00"},
            "endsAt": now + 60 * DAY,
        },
        {"type": "interval", "everyMinutes": 1440, "anchorAt": now - DAY},
        {"type": "once", "at": now + 5 * DAY},
        {"type": "cron", "expression": "30 7 * * 1-5", "timeZone": "Europe/London"},
        {"type": "cron", "expression": "*/15 * * * *", "timeZone": "Asia/Kolkata"},
        {"type": "limit_reset", "engine": "claude", "repeat": "every_reset", "at": now + 3 * HOUR},
        {"type": "limit_reset", "engine": "codex", "repeat": "once", "at": None},
    ]


PROMPTS: Final = [
    "Collect yesterday's discharge summaries.",
    "Open C:\\Users\\ward\\rota.xlsx and the share \\\\ward-files\\daily\\beds.csv.",
    "Read /home/clinic/notes.txt; then /Users/ward/Desktop/list.pdf.",
    "Check the lab queue.",
]
OUTPUT: Final = "Synthetic result line. " * 20


def _seed_state(
    now: int, atlas: str, vega: str, threads: list[str], routine_count: int = 200, run_count: int = 2_000
) -> dict[str, object]:
    """A routines.json whose runs are all settled, or due later than a test runs."""
    schedules = _schedules(now)
    routines: list[dict[str, object]] = []
    for index in range(routine_count):
        schedule = schedules[index % len(schedules)]
        enabled = index % 5 != 4
        bot = vega if index % 7 == 3 else atlas
        routine: dict[str, object] = {
            "id": f"routine-{index:03d}",
            "name": f"Seeded routine {index}",
            "prompt": PROMPTS[index % len(PROMPTS)],
            "target": "bot",
            "botId": bot,
            "runOn": "cloud" if index % 11 == 5 else "maus",
            "enabled": enabled,
            "schedule": schedule,
            "durationMinutes": 30,
            "nextRunAt": (now + 50 * MIN if index == 1 else now + (2 + index) * HOUR) if enabled else None,
            "createdAt": now - 40 * DAY,
            "updatedAt": now - (index % 9) * DAY,
        }
        if schedule["type"] == "limit_reset":
            routine["nextRunAt"] = schedule["at"] if enabled else None
        if index % 4 == 1:
            routine["resultsThreadId"] = threads[index % len(threads)]
        if index % 6 == 2:
            routine["sourceThreadId"] = threads[(index + 1) % len(threads)]
        if index % 10 == 3:
            routine["overlap"] = "queue"
        if index % 13 == 0:
            routine["timeoutMinutes"] = 120
        routines.append(routine)
    statuses = ["completed", "completed", "failed", "missed", "cancelled", "completed", "failed", "queued"]
    triggers: list[dict[str, object]] = [
        {"triggerSource": "schedule"},
        {"triggerSource": "manual", "manual": True},
        {"triggerSource": "startup"},
        {"triggerSource": "webhook", "webhookId": "wh-seeded", "deliveryId": "seeded"},
        {"triggerSource": "webhook", "eventSource": "wait", "webhookId": "wait:seeded", "deliveryId": "wait-seeded"},
        {"triggerSource": "webhook", "eventSource": "app", "webhookId": "app:seeded", "deliveryId": "app-seeded"},
    ]
    runs: list[dict[str, object]] = []
    for index in range(run_count):
        routine = routines[(index * 7) % len(routines)]
        status = statuses[index % len(statuses)]
        created = now - (index * 23 * MIN) % (30 * DAY) - HOUR
        run: dict[str, object] = {
            "id": f"run-{index:04d}",
            "routineId": routine["id"],
            "routineName": routine["name"],
            "prompt": routine["prompt"],
            "target": "bot",
            "botId": routine["botId"],
            "runOn": routine["runOn"],
            "scheduledFor": created - (index % 3) * MIN,
            "status": status,
            "manual": False,
            "createdAt": created,
            **triggers[index % len(triggers)],
        }
        if "deliveryId" in run:
            run["deliveryId"] = f"{run['deliveryId']}-{index}"
        if status == "queued":
            run["retryAt"] = now + 6 * HOUR + index * MIN
        else:
            run["startedAt"] = created + MIN
            run["finishedAt"] = created + (index % 40) * MIN
            run["threadId"] = threads[index % len(threads)] if index % 3 else f"thread-gone-{index}"
            run["output"] = OUTPUT
        if status in ("failed", "missed"):
            run["error"] = (
                "Synthetic failure" if status == "failed" else "This computer was offline for more than 12 hours"
            )
            if index % 2:
                run["seenAt"] = created + HOUR
        if index % 5 == 1:
            run["resultsThreadId"] = threads[(index + 2) % len(threads)]
        runs.append(run)
    return {
        "version": 1,
        "frozenResultsCleared": True,
        "routines": routines,
        "runs": runs,
        "routineRequestReceipts": [],
        "webhookRunReceipts": [],
    }


GATED_CLI: Final = """#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { join } from "node:path";
const at = process.argv.indexOf("--mcp-config");
const config = at < 0 ? null : JSON.parse(readFileSync(process.argv[at + 1], "utf8"));
const thread = config?.mcpServers?.agents?.env?.OMB_THREAD_ID ?? "probe";
process.env.FAKE_CLAUDE_MODE = thread === "probe" ? "happy" : "slow";
process.env.FAKE_CLAUDE_SLOW_FINISH_GATE = join(DATA, thread + ".gate");
process.env.FAKE_CLAUDE_DUMP = join(DATA, thread + ".json");
await import(CLI);
"""


def _run_of(steps: Steps, run_id: str) -> dict[str, Any] | None:
    return next((run for run in steps.runs() if run["id"] == run_id), None)


def _status(steps: Steps, run_id: str, wanted: str) -> Callable[[], bool]:
    return lambda: (_run_of(steps, run_id) or {}).get("status") == wanted


def _live(
    server: TsServer,
    steps: Steps,
    readers: dict[str, dict[str, str]],
    now: int,
    atlas: str,
    hooks: list[dict[str, Any]],
) -> None:
    client = steps.client
    made = []
    for index, schedule in enumerate(_schedules(now)):
        body = {"name": f"Made {index}", "prompt": PROMPTS[index % len(PROMPTS)], "botId": atlas, "schedule": schedule}
        created = client.post("/api/routines", json=body)
        assert created.status_code == 201, created.text
        made.append(cast(str, created.json()["routine"]["id"]))
    steps.reads("made", readers, ["", "?since=0"])
    # A run held running by its turn, then waiting on a sign-in nobody answers.
    wrapper = server.data_dir / "gated-cli.mjs"
    wrapper.write_text(
        GATED_CLI.replace("DATA", json.dumps(str(server.data_dir))).replace("CLI", json.dumps(FAKE_CLAUDE.as_uri()))
    )
    wrapper.chmod(0o700)
    assert client.patch("/api/instances/claude", json={"cli": str(wrapper)}).status_code == 200
    assert client.patch("/api/config", json={"features": {"browser": True}}).status_code == 200
    assert client.patch(f"/api/bots/{atlas}", json={"computer": "browser"}).status_code == 200
    run = cast(dict[str, Any], client.post(f"/api/routines/{made[0]}/run").json()["run"])
    _until(_status(steps, run["id"], "running"), "the run to start")
    thread = cast(str, cast(dict[str, Any], _run_of(steps, run["id"]))["threadId"])
    dump = server.data_dir / f"{thread}.json"
    _until(dump.exists, "the turn's launch")
    token = json.loads(dump.read_text())["mcpConfig"]["mcpServers"]["agents"]["env"]["OMB_COMMS_TOKEN"]
    steps.reads("running", readers, ["", f"?thread={thread}"])
    asked = client.post(
        "/api/internal/request-sign-in",
        json={"site": "portal.example.test"},
        headers={"authorization": f"Bearer {token}"},
    )
    assert asked.status_code == 201, asked.text
    (server.data_dir / f"{thread}.gate").write_text("finish")
    _until(_status(steps, run["id"], "waiting"), "the run to wait on its sign-in")
    steps.reads("waiting", readers, ["", "?since=0"])
    assert client.post(f"/api/routine-runs/{run['id']}/cancel").status_code == 200
    _until(_status(steps, run["id"], "cancelled"), "the cancel")
    assert client.patch("/api/instances/claude", json={"cli": str(FAKE_CLAUDE)}).status_code == 200
    steps.reads("cancelled", readers, [""])
    # Deliveries on the webhook port: one with a wrong secret, and the app's own test delivery, run to its end.
    port = int(server.url.rsplit(":", 1)[1]) + 1
    refused = httpx.post(
        f"http://127.0.0.1:{port}/hooks/{hooks[0]['endpointId']}/not-the-secret", json={"ping": 1}, timeout=10
    )
    assert refused.status_code == 401, refused.text
    tested = client.post(f"/api/webhooks/{hooks[0]['id']}/test")
    assert tested.status_code == 202, tested.text
    _until(_status(steps, cast(str, tested.json()["runId"]), "completed"), "the test delivery's run", 60)
    steps.reads("delivered", readers, ["", "?since=0"])
    assert client.post("/api/move/freeze", json={"cloud": "https://home.example.test"}).status_code == 200
    steps.get("frozen: owner wake", "/api/routines/wake")
    assert client.request("DELETE", "/api/move/freeze", json={}).status_code == 200
    steps.get("thawed: owner wake", "/api/routines/wake")


def _desktop(node: str, env: dict[str, str], now: int, *, live: bool = True) -> Run:
    python = env.get("OMB_PYTHON_APP") == "1" and env.get("OMB_PYTHON_BIN") == sys.executable
    server = launch(node, env)
    try:
        if python:
            _wait_for_python(server)
        with server.client() as client:
            steps = Steps(client)
            guest = _paired(client, server, ["client"])
            steps.reads("empty", {"owner": {}, "guest": guest}, ["", "?since=0"])
            bots = [client.post("/api/bots", json={"name": name}).json()["bot"]["id"] for name in ("Atlas", "Vega")]
            atlas, vega = cast(list[str], bots)
            assert client.patch(f"/api/bots/{vega}", json={"visibility": "admins"}).status_code == 200
            threads = [
                cast(
                    str,
                    client.post(f"/api/bots/{bot}/tasks", json={"title": f"Task {index}"}).json()["task"]["threadId"],
                )
                for index, bot in enumerate((atlas, atlas, vega, atlas))
            ]
            created = [
                client.post(
                    "/api/webhooks", json={"name": f"Hook {index}", "prompt": "Summarize the event", "botId": bot}
                ).json()
                for index, bot in enumerate((atlas, vega))
            ]
            hooks = [hook["webhook"] for hook in created]
            kept = tuple(cast(str, hook["credential"]["secret"]) for hook in created)
        server.stop()
        (server.data_dir / "routines.json").write_text(json.dumps(_seed_state(now, atlas, vega, threads)))
        server = relaunch(server, node)
        if python:
            _wait_for_python(server)
        with server.client() as client:
            steps.client = client
            counted_from = len(steps.out)
            readers = {
                "owner": {},
                "admin": _paired(client, server, ["admin", "client"]),
                "guest": _paired(client, server, ["client"]),
            }
            queries = [
                "",
                "?since=0",
                f"?since={now - 3 * DAY}",
                f"?from={now - 10 * DAY}&to={now - 2 * DAY}",
                f"?thread={threads[0]}",
                f"?thread={threads[2]}",
                "?thread=thread-gone-3",
                "?since=abc",
                "?from=1e12&to=-1",
                "?since=&thread=",
            ]
            steps.reads("seeded", readers, queries)
            if live:
                _live(server, steps, readers, now, atlas, cast(list[dict[str, Any]], hooks))
            served = client.get("/api/python/health").json()["served"] if python else None
        return Run(
            steps.out,
            served,
            server.log_tail(200_000),
            str(server.data_dir),
            server.url,
            kept,
            steps.polls,
            counted_from,
        )
    finally:
        server.stop()
        server.remove()


def _normalized(run: Run) -> list[dict[str, object]]:
    normalizer = Normalizer(run.data_dir)
    webhook_port = f"127.0.0.1:{int(run.url.rsplit(':', 1)[1]) + 1}"
    endpoints: dict[str, str] = {}

    def masked(record: dict[str, object]) -> dict[str, object]:
        body = str(record["body"]).replace(webhook_port, "127.0.0.1:<webhook port>")
        body = ENDPOINT.sub(lambda match: endpoints.setdefault(match.group(), f"<endpoint:{len(endpoints) + 1}>"), body)
        body = CLOCK_IN_TEXT.sub("<clock>", ISO_IN_TEXT.sub("<iso>", body))
        # Times and ids inside the body too, its key order kept.
        return {**record, "body": json.dumps(normalizer.value(json.loads(body)), ensure_ascii=False)}

    return [
        {"step": normalizer.text(exchange.step), **cast(dict[str, object], normalizer.value(masked(exchange.record)))}
        for exchange in run.exchanges
    ]


def _alike(ts: Run, py: Run) -> None:
    left, right = _normalized(ts), _normalized(py)
    assert len(left) == len(right)
    for index, (expected, answered) in enumerate(zip(left, right, strict=True)):
        assert answered == expected, f"step {index} ({expected['step']}) answered differently in Python mode"


@pytest.fixture(scope="module")
def now() -> int:
    return (time.time_ns() // 1_000_000 // MIN) * MIN


@pytest.fixture(scope="module")
def desktop(node: str, now: int) -> tuple[Run, Run]:
    return _desktop(node, {}, now), _desktop(node, _python_env(), now)


def test_every_desktop_reader_gets_the_same_answers_in_both_runtimes(desktop: tuple[Run, Run], now: int) -> None:
    ts, py = desktop
    _alike(ts, py)
    by_step = {exchange.step: exchange.record for exchange in ts.exchanges}

    def body(step: str) -> dict[str, Any]:
        return cast(dict[str, Any], json.loads(str(by_step[step]["body"])))

    seeded = body("seeded: owner routines")
    assert len(seeded["routines"]) == 200 and len(seeded["runs"]) == 2_000
    assert {"failureStreak", "weekRuns", "warning"} <= {key for routine in seeded["routines"] for key in routine}
    guest = body("seeded: guest routines")
    assert 0 < len(guest["routines"]) < 200 and 0 < len(guest["runs"]) < 2_000, (
        "the guest is shown the restricted bot's"
    )
    assert len(body("seeded: owner routines?since=abc")["runs"]) == 2_000, "a since that is no number"
    assert 0 < len(body(f"seeded: owner routines?since={now - 3 * DAY}")["runs"]) < 2_000, "the app's window"
    assert by_step["seeded: guest wake"]["status"] == 403 and by_step["seeded: owner wake"]["status"] == 200
    assert body("seeded: owner wake") == {"hold": True, "reason": "due", "at": seeded["routines"][1]["nextRunAt"]}
    assert body("running: owner wake") == {"hold": True, "reason": "running"}
    assert body("frozen: owner wake") == {"hold": False}
    statuses = {run["status"] for run in body("waiting: owner routines")["runs"]}
    assert {"waiting", "queued", "completed", "failed", "missed", "cancelled"} <= statuses, statuses
    webhooks = body("delivered: owner webhooks")
    assert len(webhooks["webhooks"]) == 2 and len(body("delivered: guest webhooks")["webhooks"]) == 1
    assert {attempt["outcome"] for attempt in webhooks["attempts"]} >= {"rejected", "accepted"}, webhooks["attempts"]
    assert body("empty: owner routines") == {"routines": [], "runs": []}
    assert py.served is not None
    forwarded = sum(exchange.forwarded for exchange in py.exchanges[py.counted_from :])
    assert _forwarded_count(py.served) == forwarded + py.polls, py.served


def test_no_webhook_secret_reaches_a_reader_or_the_app(desktop: tuple[Run, Run]) -> None:
    for run in desktop:
        assert len(run.secrets) == 2 and all(len(secret) >= 16 for secret in run.secrets)
        for exchange in run.exchanges:
            text = str(exchange.record["body"])
            for secret in run.secrets:
                assert secret not in text, exchange.step
            assert "secretHash" not in text and "sealedSecret" not in text, exchange.step
        for secret in run.secrets:
            assert secret not in run.log


def test_with_the_group_off_or_the_app_unable_to_start_nothing_changes(
    node: str, now: int, desktop: tuple[Run, Run]
) -> None:
    ts, _ = desktop
    expected = _normalized(ts)[: sum(1 for exchange in ts.exchanges if exchange.step.startswith(("empty", "seeded")))]
    other = _desktop(node, _python_env("records"), now, live=False)
    down = _desktop(node, _python_env(GROUP, "/nonexistent/python3"), now, live=False)
    off = _desktop(node, {**_python_env(GROUP), "OMB_PYTHON_APP": "0"}, now, live=False)
    for run in (other, down, off):
        assert _normalized(run) == expected
    assert other.served is not None and not any(AUTOMATION.match(path) for path in other.served), other.served
    assert "python-app:" not in off.log


def _team_run(node: str, *, python: bool) -> Run:
    secret = secrets.token_urlsafe(32)
    env = {**_team_env(secret), **(_python_env() if python else {})}
    server = launch(node, env)
    try:
        with server.client() as client:
            owner = _pair(client, secret, "olive@ward.test", "owner")
            deadline = time.monotonic() + 30
            while python and client.get("/api/python/health", headers=owner).status_code != 200:
                assert time.monotonic() < deadline, f"the Python app did not start:\n{server.log_tail()}"
                time.sleep(0.1)
            admin = _pair(client, secret, "ari@ward.test", "admin")
            bob = _pair(client, secret, "bob@ward.test", "member")
            ben = _pair(client, secret, "ben@ward.test", "member")
            steps = Steps(client)

            def call(method: str, path: str, headers: dict[str, str], body: object = None) -> dict[str, Any]:
                response = client.request(method, path, headers=headers, json=body)
                assert response.status_code < 300, f"{method} {path}: {response.text}"
                return cast(dict[str, Any], response.json())

            scout = call("POST", "/api/bots", owner, {"name": "Scout", "visibility": "everyone"})["bot"]["id"]
            ledger = call("POST", "/api/bots", owner, {"name": "Ledger", "visibility": "everyone"})["bot"]["id"]
            call(
                "PUT",
                f"/api/bots/{ledger}/access",
                owner,
                {"everyone": "none", "people": {"bob@ward.test": "chat", "ben@ward.test": "chat"}},
            )
            bob_thread = call("POST", f"/api/bots/{scout}/tasks", bob, {"title": "Bob's plans"})["task"]["threadId"]
            later = {"type": "interval", "everyMinutes": 1440, "anchorAt": time.time_ns() // 1_000_000 + DAY}
            private = call(
                "POST",
                "/api/routines",
                bob,
                {
                    "name": "Kumquat follow-up",
                    "prompt": "Ask about my offer",
                    "botId": scout,
                    "schedule": later,
                    "resultsThreadId": bob_thread,
                },
            )["routine"]["id"]
            shared = call(
                "POST",
                "/api/routines",
                bob,
                {
                    "name": "Shared standup",
                    "prompt": "Post the standup",
                    "botId": scout,
                    "schedule": later,
                    "resultsThreadId": None,
                },
            )["routine"]["id"]
            call(
                "POST",
                "/api/routines",
                bob,
                {
                    "name": "Ledger tally",
                    "prompt": "Add up the week",
                    "botId": ledger,
                    "schedule": later,
                    "resultsThreadId": None,
                },
            )
            call(
                "POST",
                "/api/routines",
                owner,
                {
                    "name": "Owner digest",
                    "prompt": "Digest C:\\Users\\olive\\x.txt",
                    "botId": scout,
                    "schedule": {"type": "daily", "time": "07:00"},
                },
            )
            ran: list[str] = []
            for routine in (private, shared):
                ran.append(call("POST", f"/api/routines/{routine}/run", bob)["run"]["id"])
                _until(
                    lambda run=ran[-1]: any(
                        one["id"] == run and one["status"] in ("completed", "failed") for one in steps.runs(bob)
                    ),
                    "a run to finish",
                    60,
                )
            private_run = next(one for one in steps.runs(bob) if one["id"] == ran[0])
            for name, bot in (("Scout hook", scout), ("Ledger hook", ledger)):
                call("POST", "/api/webhooks", owner, {"name": name, "prompt": "Summarize", "botId": bot})
            readers = {"owner": owner, "admin": admin, "bob": bob, "ben": ben}
            steps.reads("team", readers, ["", "?since=0", f"?thread={private_run['threadId']}"])
            served = client.get("/api/python/health", headers=owner).json()["served"] if python else None
        return Run(steps.out, served, server.log_tail(200_000), str(server.data_dir), server.url, (), steps.polls)
    finally:
        server.stop()
        server.remove()


def test_a_team_clouds_readers_see_alike_in_both_runtimes(node: str) -> None:
    ts = _team_run(node, python=False)
    py = _team_run(node, python=True)
    _alike(ts, py)
    by_step = {exchange.step: exchange.record for exchange in ts.exchanges}

    def names(step: str) -> set[str]:
        return {routine["name"] for routine in json.loads(str(by_step[step]["body"]))["routines"]}

    assert "Kumquat follow-up" in names("team: bob routines")
    for reader in ("owner", "admin", "ben"):
        assert "Kumquat follow-up" not in names(f"team: {reader} routines"), reader
        assert "Shared standup" in names(f"team: {reader} routines"), reader
    assert "Ledger tally" in names("team: ben routines")
    in_bobs_run = {
        step.split(" routines?thread=")[0]: len(json.loads(str(record["body"]))["runs"])
        for step, record in by_step.items()
        if " routines?thread=" in step
    }
    assert in_bobs_run["team: bob"] == 1 and not any(
        in_bobs_run[f"team: {reader}"] for reader in ("owner", "admin", "ben")
    ), in_bobs_run
    assert py.served is not None
    assert _forwarded_count(py.served) == sum(exchange.forwarded for exchange in py.exchanges) + py.polls, py.served


def _pid(client: httpx.Client) -> int | None:
    response = client.get("/api/python/health")
    pid = response.json().get("pid") if response.status_code == 200 else None
    return pid if isinstance(pid, int) else None


def test_a_crash_fails_closed_then_node_answers_until_the_app_is_back(node: str, now: int) -> None:
    server = launch(node, _python_env())
    try:
        _wait_for_python(server)
        with server.client() as client:
            atlas = client.post("/api/bots", json={"name": "Atlas"}).json()["bot"]["id"]
        server.stop()
        (server.data_dir / "routines.json").write_text(json.dumps(_seed_state(now, atlas, atlas, ["thread-x"])))
        server = relaunch(server, node)
        _wait_for_python(server)
        with server.client() as client:
            baseline = _record(client.get("/api/routines"))
            assert baseline["status"] == 200
            first = _pid(client)
            assert first is not None
            # A request the app has taken but not answered, on a connection of its own, when the app dies.
            time.sleep(4.5)
            os.kill(first, signal.SIGSTOP)
            answers: list[httpx.Response] = []
            asking = threading.Thread(target=lambda: answers.append(server.client().get("/api/routines")))
            asking.start()
            time.sleep(0.5)
            os.kill(first, signal.SIGKILL)
            asking.join(20)
            crashed = answers[0]
            assert (crashed.status_code, crashed.json()) == (502, BAD_REPLY)
            fallbacks = 0
            deadline = time.monotonic() + 30
            while time.monotonic() < deadline:
                pid = _pid(client)
                if pid not in (None, first):
                    break
                assert _record(client.get("/api/routines")) == baseline
                fallbacks += 1
                time.sleep(0.1)
            assert fallbacks > 0, "Node answered while the app was restarting"
            served = cast(dict[str, int], client.get("/api/python/health").json()["served"])
            assert _record(client.get("/api/routines")) == baseline
            after = cast(dict[str, int], client.get("/api/python/health").json()["served"])
            assert _forwarded_count(after) == _forwarded_count(served) + 1, "the new app answered"
            (server.data_dir / "python-app" / "host.sock").unlink()
            time.sleep(6)
            for path in ("/api/routines", "/api/routines/wake", "/api/webhooks"):
                failed = client.get(path)
                assert (failed.status_code, failed.json(), failed.headers.get("cache-control")) == (
                    500,
                    FAILED,
                    "no-store",
                ), path
    finally:
        server.stop()
        server.remove()
