"""The internal MCP route's forward hook across the two runtimes, run by platform_mcp_driver.ts: the real app, started
as the Node server starts it, takes every call the server's own client builds (framing, claims and body) and, launched
as the platform's writer, refuses only for not running the tools yet; a forwarded request's principal never reaches the
route; and the server's route answers its turn without running the call itself.
"""

from __future__ import annotations

import json
import random
import subprocess
import sys
import tempfile
from collections.abc import Iterator
from pathlib import Path
from typing import IO, cast

import pytest

from clinicle_app.agentplatform import mcp_route
from clinicle_app.agentplatform.write_routes import NOT_WRITER

from ..contract.launcher import node_24
from .test_kb_write_parity import Driver

pytestmark = pytest.mark.crosslang

DRIVER = Path(__file__).with_name("platform_mcp_driver.ts")
APP_DIR = Path(__file__).resolve().parents[2]
TURN = {"botId": "orchestrator", "threadId": "t-1", "generation": "g-1"}
ALICE = {"workspaceId": "ws_test", "kind": "person", "id": "p:a@x.test", "email": "a@x.test", "admin": False}
CONTEXT = {"turn": TURN, "principal": ALICE}
UNREADABLE = "The Python app sent a reply the server could not read."
NOT_RUN = {"failed": 502, "error": UNREADABLE, "unstarted": True}
STEP = {"id": "q", "agent_id": "sql-bot", "kind": "sql_query", "input": {"sql": "SELECT Day FROM dbo.vw_DeliveryDaily"}}
START = {
    "method": "tools/call",
    "params": {"name": "start_workflow", "arguments": {"goal": "Synthetic", "steps": [STEP]}},
}


@pytest.fixture(scope="module")
def node() -> Iterator[tuple[Driver, Path]]:
    binary, reason = node_24()
    if binary is None:
        pytest.skip(reason)
    with tempfile.TemporaryDirectory(prefix="omb-plm-", dir="/tmp") as name:
        env = {"HOME": name, "PATH": f"{Path(binary).parent}:{Path(sys.executable).parent}"}
        with (Path(name) / "driver.err").open("wb") as stderr:
            process = subprocess.Popen(
                [binary, "--experimental-strip-types", "--no-warnings", str(DRIVER)],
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
    question: dict[str, object] = {"op": "start", "dir": str(folder), "python": sys.executable}
    started = driver.ask(question | {"appDir": str(APP_DIR), "platformWriter": writer})
    assert started == {"ready": True}, started


def _calls(rng: random.Random) -> Iterator[dict[str, object]]:
    """Calls as the route makes them, with what the turn, the principal and the model vary."""
    words = ["clinic", "Arabic مرحبا", "emoji \U0001f511", 'quote "x"', "line\u2028break", "", "x" * 3000, "\ud800"]
    person: dict[str, object] = dict(ALICE)
    principals: list[dict[str, object]] = [
        person,
        {"workspaceId": "ws_test", "kind": "owner", "id": "owner", "email": None, "admin": True, "platformOwner": True},
        person | {"admin": True, "organizationOwner": True},
        {"workspaceId": "ws_test", "kind": "system", "id": "system:unproven", "email": None, "admin": False},
        person | {"id": "p:" + "é" * 300, "email": "é" * 250 + "@x.test"},
    ]
    for index in range(150):
        word = rng.choice(words)
        turn = {"botId": f"b-{index}", "threadId": "t" * rng.randrange(1, 128), "generation": f"g-{index}"}
        params: object = rng.choice(
            [
                {"name": "sql_query", "arguments": {"sql": word, "n": 1.5e300, "deep": [[[word]]]}},
                {"name": word, "arguments": json.dumps({"query": word})},
                {"__proto__": {"x": 1}, "name": 7},
                {},
                None,
                [word],
                word,
            ]
        )
        method = rng.choice(["tools/list", "tools/call", "tools/call"])
        call: dict[str, object] = {"turn": turn, "principal": rng.choice(principals), "method": method}
        if method == "tools/call":
            call["params"] = params
            if rng.random() < 0.2:
                call["params"] = {"name": "start_workflow", "arguments": {"goal": word}}
                call["run"] = f"run_{index}"
        yield call


def test_the_limit_and_the_path_are_the_servers_own(node: tuple[Driver, Path]) -> None:
    driver, _ = node
    assert driver.ask({"op": "limits"}) == {"body": mcp_route.BODY_MAX, "path": mcp_route.MCP_PATH}


def test_the_writer_takes_every_call_the_servers_client_builds_and_runs_none_yet(node: tuple[Driver, Path]) -> None:
    driver, root = node
    _start(driver, root, "writer", "app")
    try:
        for call in _calls(random.Random(11)):
            ctx = {"turn": call["turn"], "principal": call["principal"]}
            if "run" in call:
                ctx["run"] = call["run"]
            body = {key: call[key] for key in ("method", "params") if key in call}
            # The app's own words to what the client builds: every check passed, nothing run.
            raw = driver.ask({"op": "raw", "signer": "internal", "ctx": ctx, "body": json.dumps(body)})
            assert raw == {"status": 501, "json": mcp_route.NOT_BUILT}, (call, raw)
            assert driver.ask({"op": "call", "call": call})["answer"] == NOT_RUN, call
        # The largest body the client sends is read; one byte more it never sends, and the app would not read.
        empty = {"method": "tools/call", "params": {"name": ""}}
        size = mcp_route.BODY_MAX - len(json.dumps(empty, separators=(",", ":")))
        for extra, status in ((0, 501), (1, 413)):
            params = {"name": "x" * (size + extra)}
            body = json.dumps({"method": "tools/call", "params": params}, separators=(",", ":"))
            raw = driver.ask({"op": "raw", "signer": "internal", "ctx": CONTEXT, "body": body})
            assert raw["status"] == status, extra
            call = {"turn": TURN, "principal": ALICE, "method": "tools/call", "params": params}
            answer = driver.ask({"op": "call", "call": call})["answer"]
            assert answer == (NOT_RUN if extra == 0 else {"failed": 413, "error": "body too large", "unstarted": True})
    finally:
        driver.ask({"op": "stop"})


def test_no_forwarded_or_unsigned_request_reaches_the_route(node: tuple[Driver, Path]) -> None:
    driver, root = node
    _start(driver, root, "forged", "app")
    try:
        body = json.dumps({"method": "tools/list"})
        for signer in ("forwarded", "none"):
            raw = driver.ask({"op": "raw", "signer": signer, "ctx": CONTEXT, "body": body})
            assert raw["status"] == 401, (signer, raw)
        # The path the turns call on the server is not one of the app's.
        public: dict[str, object] = {"path": "/api/internal/platform/mcp", "ctx": CONTEXT, "body": body}
        for signer, status in (("internal", 401), ("forwarded", 404)):
            question: dict[str, object] = {"op": "raw", "signer": signer}
            assert driver.ask(question | public)["status"] == status, signer
        # The server's own principal without the claims its client signs.
        for ctx in (None, {"turn": TURN}, CONTEXT | {"run": "run_1"}):
            question = {"op": "raw", "signer": "internal", "body": body}
            assert driver.ask(question | ({"ctx": ctx} if ctx else {}))["status"] == 400, ctx
    finally:
        driver.ask({"op": "stop"})


def test_the_servers_route_forwards_its_turns_call_and_answers_that_it_was_not_run(node: tuple[Driver, Path]) -> None:
    driver, root = node
    _start(driver, root, "route", "app")
    try:
        for body in ({"method": "tools/list", "params": {}}, START):
            answered = driver.ask({"op": "route", "turn": TURN, "body": body})
            assert answered["reply"] == {"status": 502, "body": {"error": UNREADABLE}}, answered
            (forwarded,) = answered["forwarded"]
            assert forwarded["answer"] == NOT_RUN and forwarded["call"]["turn"] == TURN
            # Nobody proven for the turn on a shared server: the server's own principal for it, never the service.
            assert forwarded["call"]["principal"]["id"] == "system:unproven"
            if body is START:
                # Recorded before the call, under the server's own id; forgotten once the app ran nothing of it.
                assert forwarded["call"]["run"].startswith("run_") and answered["pinned"] is None
            else:
                assert "run" not in forwarded["call"] and answered["pinned"] is None
        # Refused by the server itself: the app is not asked.
        answered = driver.ask({"op": "route", "turn": TURN, "body": {"method": "resources/list"}})
        assert answered["reply"]["status"] == 400 and answered["forwarded"] == []
    finally:
        driver.ask({"op": "stop"})


def test_an_app_not_launched_as_the_writer_refuses_the_servers_own_call(node: tuple[Driver, Path]) -> None:
    driver, root = node
    _start(driver, root, "reader", "here")
    try:
        body = json.dumps({"method": "tools/list"})
        raw = driver.ask({"op": "raw", "signer": "internal", "ctx": CONTEXT, "body": body})
        assert raw == {"status": 403, "json": NOT_WRITER}
        call = {"turn": TURN, "principal": ALICE, "method": "tools/list"}
        assert driver.ask({"op": "call", "call": call})["answer"] == NOT_RUN
    finally:
        stopped = driver.ask({"op": "stop"})
    assert any('"event": "platform-writer", "writer": false' in line for line in stopped["logs"])
