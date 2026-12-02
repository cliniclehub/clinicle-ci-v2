"""The agent platform's groundwork across the two runtimes, run by platform_driver.ts.

The writer RPC and the ticks: the real app, started as the Node server starts it, takes every write and tick Node's own
client builds (framing, caps and fields) and, launched as the platform's writer, refuses only for not writing the
store yet; launched otherwise it refuses every one unread. Raw framing the client never sends is refused before any
op runs.

The host questions: this app's own host client (agentplatform/host_questions.py) asking Node's host socket over a store
Node opened in "app" mode: each answer read as the client reads it, each bound to its request, and no SQL Server
password, signing secret or other Vault value ever in an answer's bytes.
"""

from __future__ import annotations

import asyncio
import base64
import json
import random
import subprocess
import sys
import tempfile
from collections.abc import Awaitable, Iterator
from pathlib import Path
from typing import IO, Any, cast

import httpx
import pytest

from clinicle_app.agentplatform import write_routes
from clinicle_app.agentplatform.host_questions import BodyRefused, PlatformHost
from clinicle_app.core.host import HostClient, HostError
from clinicle_app.core.jscompat import js_json_dumps

from ..contract.launcher import node_24
from .test_kb_write_parity import Driver

pytestmark = pytest.mark.crosslang

DRIVER = Path(__file__).with_name("platform_driver.ts")
APP_DIR = Path(__file__).resolve().parents[2]
PREFIX = "/api/agent-platform"
ACTOR = {"workspaceId": "ws_test", "kind": "system", "id": "system:member-left", "email": None, "admin": False}
OWNER = {"workspaceId": "ws_test", "kind": "owner", "id": "owner", "email": None, "admin": True, "platformOwner": True}
UNREAD = {"failed": {"failed": 502, "error": "The Python app sent a reply the server could not read."}}
COMPILED = {"sql": "SELECT Day, Delivered FROM dbo.vw_DeliveryDaily", "parameters": {}}


@pytest.fixture(scope="module")
def world() -> Iterator[tuple[Driver, Path]]:
    node, reason = node_24()
    if node is None:
        pytest.skip(reason)
    with tempfile.TemporaryDirectory(prefix="omb-plr-", dir="/tmp") as name:
        env = {"HOME": name, "PATH": f"{Path(node).parent}:{Path(sys.executable).parent}"}
        with (Path(name) / "driver.err").open("wb") as stderr:
            process = subprocess.Popen(
                [node, "--experimental-strip-types", "--no-warnings", str(DRIVER)],
                stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=stderr, env=env, cwd=DRIVER.parent,
            )  # fmt: skip
            try:
                ready = cast(IO[bytes], process.stdout).readline()
                assert json.loads(ready or b"{}").get("ready"), (Path(name) / "driver.err").read_text("utf-8")[-3000:]
                yield Driver(process), Path(name)
            finally:
                if process.poll() is None:
                    cast(IO[bytes], process.stdin).write(b'{"op":"end"}\n')
                    cast(IO[bytes], process.stdin).close()
                    try:
                        process.wait(timeout=30)
                    except subprocess.TimeoutExpired:
                        process.kill()
                        process.wait()


def _start(driver: Driver, root: Path, label: str, writer: str) -> None:
    folder = root / label
    folder.mkdir(exist_ok=True)
    question: dict[str, object] = {"op": "rpc-start", "dir": str(folder), "python": sys.executable}
    started = driver.ask(question | {"appDir": str(APP_DIR), "groups": ["python-health"], "platformWriter": writer})
    assert started == {"ready": True}, started


def _writes(rng: random.Random) -> Iterator[tuple[str, dict[str, object]]]:
    """Writes as the server makes them, of every op, with what varies varied."""
    words = ["clinic", "Arabic مرحبا", "emoji \U0001f511", 'quote "x"', "line\u2028break", "", "x" * 300]
    for index in range(60):
        word = rng.choice(words)
        bot = f"b-{index}"
        yield "forget-bot", {"bot": bot}
        config = {"botType": "analytics", "capabilities": {"conversationMemory": {"enabled": False}}, "note": word}
        actor = {
            "workspaceId": "ws_test",
            "kind": "owner",
            "id": "owner",
            "email": None,
            "admin": True,
            "platformOwner": True,
        }
        yield "sql-agent-draft", {"bot": bot, "config": config, "actor": actor, "note": word[:500]}
        yield "person-left", {"email": f"p{index}@clinic.test", "actor": ACTOR}
        row = {
            "at": 1_710_000_000_000 + index,
            "actor": f"p{index}@clinic.test",
            "action": rng.choice(["delegation", "sql.snapshot"]),
            "targetKind": "bot",
            "targetId": bot,
            "outcome": rng.choice(["allowed", "denied", "error"]),
            "detail": {"from": word, "rows": index, "truncated": index % 2 == 0},
        }
        yield "audit", {"row": row}
        connector = {
            "name": f"c{index}",
            "slug": f"c{index}",
            "host": "sql.clinic.test",
            "port": 1433,
            "database": word or "d",
        }
        yield (
            "save-connector",
            {
                "connector": f"sc_{index}",
                "input": connector,
                "credentialRef": rng.choice([None, f"v_{index}"]),
                "actor": ACTOR,
            },
        )


def test_the_limits_are_the_servers_own(world: tuple[Driver, Path]) -> None:
    driver, _ = world
    limits = driver.ask({"op": "limits"})
    assert (limits["writeBody"], limits["tickBody"]) == (write_routes.BODY_MAX, write_routes.TICK_BODY_MAX)


def test_an_app_not_launched_as_the_writer_refuses_every_write_and_tick_unread(world: tuple[Driver, Path]) -> None:
    driver, root = world
    _start(driver, root, "reader", "here")
    try:
        for op, fields in list(_writes(random.Random(1)))[:5]:
            answer = driver.ask({"op": "rpc-write", "write": op, "fields": fields})["answer"]
            assert answer == {
                "failed": {"failed": 502, "error": "The Python app sent a reply the server could not read."}
            }, op
            raw = driver.ask({"op": "rpc-raw", "path": f"/internal/platform-write/{op}", "body": _b64(fields)})["reply"]
            assert raw == {"status": 403, "json": write_routes.NOT_WRITER}, op
        # Not the writer, this server never ticks it; a tick sent anyway is refused.
        tick = driver.ask({"op": "rpc-tick", "kind": "start", "fields": {"auditRetentionDays": 180}})
        assert tick == {"answer": {"ran": False, "reason": "here"}, "inflight": 0}
        raw = driver.ask({"op": "rpc-raw", "path": "/internal/platform-tick/work", "body": _b64({})})["reply"]
        assert raw == {"status": 403, "json": write_routes.NOT_WRITER}
    finally:
        stopped = driver.ask({"op": "rpc-stop"})
    assert any('"event": "platform-writer", "writer": false' in line for line in stopped["logs"])


def test_the_writer_takes_every_write_the_servers_client_builds_and_refuses_the_rest_before_any_op(
    world: tuple[Driver, Path],
) -> None:
    driver, root = world
    _start(driver, root, "writer", "app")
    rng = random.Random(5)
    try:
        taken = 0
        for op, fields in _writes(rng):
            raw = driver.ask({"op": "rpc-raw", "path": f"/internal/platform-write/{op}", "body": _b64(fields)})["reply"]
            assert raw == {"status": 501, "json": write_routes.NOT_BUILT}, (op, fields, raw)
            taken += 1
        assert taken == 300
        # Through the client itself: a write the app did not take is one the server keeps knowing it did not.
        answer = driver.ask({"op": "rpc-write", "write": "forget-bot", "fields": {"bot": "b-1"}})["answer"]
        assert answer["failed"]["failed"] == 502
        # The largest body the client sends is read; the client never sends a longer one.
        row = {"at": 1, "actor": "a", "action": "delegation", "targetKind": "bot", "targetId": "b", "outcome": "denied"}
        empty = len(_json({"row": row | {"detail": {"n": ""}}}))
        fits = {"row": row | {"detail": {"n": "x" * (write_routes.BODY_MAX - empty)}}}
        assert len(_json(fits)) == write_routes.BODY_MAX
        assert driver.ask({"op": "rpc-write", "write": "audit", "fields": fits})["answer"]["failed"]["failed"] == 502
        raw = driver.ask({"op": "rpc-raw", "path": "/internal/platform-write/audit", "body": _b64(fits)})["reply"]
        assert raw["status"] == 501
        over = {"row": row | {"detail": {"n": "x" * (write_routes.BODY_MAX - empty + 1)}}}
        answer = driver.ask({"op": "rpc-write", "write": "audit", "fields": over})["answer"]
        assert answer["failed"]["failed"] == "too-large"
        raw = driver.ask({"op": "rpc-raw", "path": "/internal/platform-write/audit", "body": _b64(over)})["reply"]
        assert raw == {"status": 413, "json": {"error": "too large"}}
        # Every tick the server sends is taken, held in flight while it runs and let go after.
        for kind, fields in (("start", {"auditRetentionDays": 180}), ("start", {})):
            tick = driver.ask({"op": "rpc-tick", "kind": kind, "fields": fields})
            assert tick["answer"]["failed"] == 502 and tick["inflight"] == 0
        for kind in ("work", "semantic", "memory-sweep"):
            raw = driver.ask({"op": "rpc-raw", "path": f"/internal/platform-tick/{kind}", "body": _b64({})})["reply"]
            assert raw == {"status": 501, "json": write_routes.NOT_BUILT}, kind
        # Random bodies, as raw bytes on the server's own call: refused or taken, never a failure of the app.
        statuses: set[int] = set()
        for _ in range(300):
            op = rng.choice([*write_routes.WRITES, *write_routes.TICKS])
            kind = "tick" if op in write_routes.TICKS else "write"
            body = bytes(rng.choice(b'{}[]",:0123456789abtrue\\ \xff') for _ in range(rng.randrange(0, 40)))
            path = f"/internal/platform-{kind}/{op}"
            raw = driver.ask({"op": "rpc-raw", "path": path, "body": base64.b64encode(body).decode()})["reply"]
            statuses.add(raw["status"])
            assert raw["status"] in (400, 501), (path, body, raw)
        assert 400 in statuses
    finally:
        driver.ask({"op": "rpc-stop"})


@pytest.mark.parametrize(
    ("raw", "status"),
    [
        (b"POST /internal/platform-write/forget-bot HTTP/1.1\r\nhost: a\r\n{{PRINCIPAL}}\r\n\r\n", "411"),
        (
            b"POST /internal/platform-write/forget-bot HTTP/1.1\r\nhost: a\r\n{{PRINCIPAL}}\r\n"
            b'transfer-encoding: chunked\r\n\r\nd\r\n{"bot":"b-1"}\r\n0\r\n\r\n',
            "411",
        ),
        (
            b"POST /internal/platform-write/forget-bot HTTP/1.1\r\nhost: a\r\n{{PRINCIPAL}}\r\n"
            b'content-length: 13\r\ncontent-length: 14\r\n\r\n{"bot":"b-1"}',
            "400",
        ),
        (
            b"POST /internal/platform-write/forget-bot HTTP/1.1\r\nhost: a\r\n{{PRINCIPAL}}\r\n"
            b"content-length: 65537\r\n\r\n{}",
            "413",
        ),
        (
            b"POST /internal/platform-write/forget-bot HTTP/1.1\r\nhost: a\r\n{{PRINCIPAL}}\r\n"
            b'content-length: 30\r\n\r\n{"bot":"b-1"}',
            "400",
        ),
        (
            b"POST /internal/platform-write/forget-bot HTTP/1.1\r\nhost: a\r\n{{PRINCIPAL}}\r\n"
            b'content-length: 13\r\n\r\n{"bot":"b-1"}',
            "501",
        ),
    ],
)
def test_framing_the_client_never_sends_is_refused_before_any_op(
    world: tuple[Driver, Path], raw: bytes, status: str
) -> None:
    driver, root = world
    _start(driver, root, f"framing-{status}", "app")
    try:
        path = "/internal/platform-write/forget-bot"
        answer = driver.ask({"op": "rpc-socket", "path": path, "raw": base64.b64encode(raw).decode()})
        # A truncated body: the connection closes before its end, so no status line, or the 400 h11 gives it.
        assert answer["reply"].split(" ")[1:2] == [status] or (status == "400" and answer["reply"] == ""), answer
    finally:
        driver.ask({"op": "rpc-stop"})


def _json(value: object) -> bytes:
    return cast(str, js_json_dumps(value)).encode("utf-8")


def _b64(value: object) -> str:
    return base64.b64encode(_json(value)).decode()


class Recording(httpx.AsyncBaseTransport):
    """The host socket's transport, keeping every answer's bytes."""

    def __init__(self, socket: str) -> None:
        self.inner = httpx.AsyncHTTPTransport(uds=socket)
        self.answers: list[bytes] = []

    async def handle_async_request(self, request: httpx.Request) -> httpx.Response:
        response = await self.inner.handle_async_request(request)
        content = await response.aread()
        self.answers.append(content)
        return httpx.Response(response.status_code, headers=response.headers, content=content)

    async def aclose(self) -> None:
        await self.inner.aclose()


def run(coroutine: Awaitable[Any]) -> Any:
    return asyncio.run(coroutine)  # pyright: ignore[reportArgumentType]


def test_the_apps_host_client_asks_nodes_host_socket_bound_to_each_request_and_reads_no_secret(
    world: tuple[Driver, Path],
) -> None:
    driver, _ = world
    started = driver.ask({"op": "world-start"})
    recording = Recording(started["socket"])
    platform = PlatformHost(HostClient(started["socket"], bytes.fromhex(started["key"]), network=recording))
    connector = started["connector"]
    rid = iter(f"rid-{n}" for n in range(1_000))

    def in_flight(**entry: object) -> str:
        name = next(rid)
        driver.ask({"op": "in-flight", "rid": name, **entry})
        return name

    try:
        # The body, read where the handler reads it: its password a stand-in of its length's class, kept by Node on
        # request for the connection the body describes, under the id this app gives it.
        body = {
            "name": "New",
            "host": "sql.clinic.test",
            "database": "Reporting",
            "username": "reader",
            "password": "Fresh-Synthetic-pass-\U0001f511",
        }
        creating = in_flight(path=f"{PREFIX}/sql/connectors", body=body)
        read = run(platform.body(creating))
        assert read == body | {"password": "•" * 16}
        with pytest.raises(HostError, match="409"):
            run(platform.body(creating))
        with pytest.raises(HostError, match="400"):
            run(platform.keep_secret(creating, "password"))
        ref = run(platform.keep_secret(creating, "password", "sc_new"))
        assert body["password"] in driver.ask({"op": "world-record"})["secrets"]
        with pytest.raises(HostError, match="403"):
            run(platform.remove_secret(creating, ref))
        # A compiled plan under Node's policy for the caller; a refusal for a bot the caller may not query.
        asking = in_flight(path=f"{PREFIX}/analytics/ask", who="alice@clinic.test")
        outcome = run(platform.run_compiled(asking, "sql-bot", COMPILED["sql"], {}, trace="sr_1"))
        assert outcome.outcome == "allowed" and outcome.objects == ("dbo.vw_DeliveryDaily",)
        assert outcome.result is not None and outcome.result["rows"] == [["2026-11-01", 97]]
        denied = run(platform.run_compiled(asking, "sql-bot", "SELECT PatientId FROM dbo.vw_Patients", {}))
        assert (denied.outcome, denied.status) == ("denied", 400)
        with pytest.raises(HostError, match="403"):
            run(platform.run_compiled(asking, "task-bot", COMPILED["sql"], {}))
        # A tick's leased step, run as stored; a step of another tick is refused.
        run_id = driver.ask({"op": "leased-step"})["run"]
        work = in_flight(path="/internal/platform-tick/work", tick=True)
        assert run(platform.run_step(work, run_id, "q")).outcome == "allowed"
        semantic = in_flight(path="/internal/platform-tick/semantic", tick=True)
        with pytest.raises(HostError, match="403"):
            run(platform.run_step(semantic, run_id, "q"))
        # The connection's own checks, for the connection the path names.
        testing = in_flight(path=f"{PREFIX}/sql/connectors/{connector}/test")
        assert run(platform.check_connector(testing, "test", connector=connector))["ok"] is True
        with pytest.raises(HostError, match="403"):
            run(platform.check_connector(testing, "test", connector="sc_other"))
        # The webhook of the action the path approves, signed in Node.
        action = driver.ask({"op": "executing-action"})["action"]
        approving = in_flight(path=f"{PREFIX}/actions/{action}/approve", who="alice@clinic.test")
        run(platform.approve(approving, action))
        assert run(platform.deliver(approving, action)) == 200
        # A request that is no longer in flight is asked about no more.
        driver.ask({"op": "done", "rid": approving})
        with pytest.raises(HostError, match="401"):
            run(platform.deliver(approving, action))
        recorded = driver.ask({"op": "world-record"})
        assert recorded["hooks"] == 1
        assert all(call["sql"].startswith("SELECT TOP (200) ") for call in recorded["sql"])
        answers = b"\n".join(recording.answers).decode("utf-8")
        assert len(recording.answers) >= 12
        for secret in [*started["secrets"], *recorded["secrets"]]:
            assert secret not in answers
        assert isinstance(BodyRefused(400, "x"), BodyRefused)
    finally:
        run(recording.aclose())
        driver.ask({"op": "world-stop"})


def test_a_host_socket_not_told_the_app_writes_the_store_answers_no_platform_question(
    world: tuple[Driver, Path],
) -> None:
    driver, _ = world
    started = driver.ask({"op": "world-start", "told": "here"})
    platform = PlatformHost(HostClient(started["socket"], bytes.fromhex(started["key"])))
    try:
        driver.ask({"op": "in-flight", "rid": "rid-x", "path": f"{PREFIX}/analytics/ask", "who": "alice@clinic.test"})
        with pytest.raises(HostError, match="not this server's agent platform writer"):
            run(platform.run_compiled("rid-x", "sql-bot", COMPILED["sql"], {}))
        assert driver.ask({"op": "world-record"})["sql"] == []
    finally:
        run(platform.host.aclose())
        driver.ask({"op": "world-stop"})
