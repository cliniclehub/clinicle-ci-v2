"""The internal MCP route's black-box contract while no platform write group exists: the real Node server answers a
turn's governed tool calls the same whether the Python app is off, or on with every platform group named in
OMB_PYTHON_ROUTES (only `platform-read`, Slice 5d's GETs, is a group, so the server stays the store's writer and runs
every call itself).

Each run starts the real server, publishes a task bot and an orchestrator that delegates to it, mints a turn's
capability (the server's test route) and calls `/api/internal/platform/mcp` as a turn's tool server does: the tools,
a workflow started and read, and every refusal. Status and body must be identical in both modes and match the golden
recorded from the server before the forward hook; the app serves nothing but its health.
"""

from __future__ import annotations

import json
import re
import subprocess
import sys
import time
from typing import Any

import httpx
import pytest

from .conftest import Golden
from .launcher import REPO, TsServer, launch
from .normalize import Normalizer

pytestmark = pytest.mark.contract

APP_DIR = REPO / "be" / "app"
P = "/api/agent-platform"
MCP = "/api/internal/platform/mcp"
CAPABILITY_KEY = "synthetic-contract-capability-key-0123456789"
GROUPS = "platform-read,platform-write,platform-tick,platform-mcp"
NO_SUCH_GROUPS = "platform-write, platform-tick, platform-mcp"


def _environment(python: bool) -> dict[str, str]:
    environment = {"OMB_TEST_INTERNAL_CAPABILITY_KEY": CAPABILITY_KEY}
    if not python:
        return environment
    return environment | {
        "OMB_PYTHON_APP": "1",
        "OMB_PYTHON_ROUTES": GROUPS,
        "OMB_PYTHON_BIN": sys.executable,
        "OMB_PYTHON_APP_DIR": str(APP_DIR),
    }


def _configs(node: str) -> dict[str, Any]:
    """The server's own default configurations, as the Bot Builder starts one."""
    script = (
        "const { defaultCapabilityConfig: make } = await import('./be/ai/shared/agent-platform.ts');"
        "console.log(JSON.stringify({ workflow: make('workflow'), orchestrator: make('orchestrator') }));"
    )
    command = [node, "--experimental-strip-types", "--no-warnings", "--input-type=module", "-e", script]
    return json.loads(subprocess.run(command, cwd=REPO, capture_output=True, check=True, timeout=60).stdout)


def _wait_for_python(server: TsServer) -> None:
    deadline = time.monotonic() + 30
    with server.client() as client:
        while time.monotonic() < deadline:
            if client.get("/api/python/health").status_code == 200:
                return
            time.sleep(0.1)
    pytest.fail(f"the Python app did not start:\n{server.log_tail()}")


def _made(response: httpx.Response) -> Any:
    assert response.status_code in (200, 201), (str(response.request.url), response.status_code, response.text)
    return response.json()


def _setup(client: httpx.Client, configs: dict[str, Any]) -> dict[str, str]:
    bots = {name: _made(client.post("/api/bots", json={"name": name}))["bot"]["id"] for name in ("Tasks", "Lead")}
    tool = _made(client.post(f"{P}/tools", json={"name": "Follow-ups", "kind": "follow_up"}))
    everyone = {"everyone": True, "teams": [], "people": []}
    tasks, lead = configs["workflow"], configs["orchestrator"]
    tasks["access"] = lead["access"] = everyone
    tasks["capabilities"]["taskExecution"]["toolIds"] = [tool["id"]]
    lead["capabilities"]["delegation"] |= {"agentIds": [bots["Tasks"]], "scope": "listed"}
    for name, config in (("Tasks", tasks), ("Lead", lead)):
        _made(client.put(f"{P}/bots/{bots[name]}/draft", json={"config": config}))
        _made(client.post(f"{P}/bots/{bots[name]}/publish", json={}))
    return bots | {"tool": tool["id"]}


def _calls(ids: dict[str, str]) -> list[tuple[str, str, str, object]]:
    """(who calls: a bot's capability of a kind, or none), the method and the body."""
    step = {"id": "a", "agent_id": ids["Tasks"], "kind": "prepare_action", "input": {"tool_id": ids["tool"]}}
    step["input"] |= {"title": "Synthetic", "detail": "Synthetic"}

    def tool(name: str, arguments: object = None) -> dict[str, object]:
        params: dict[str, object] = {"name": name} if arguments is None else {"name": name, "arguments": arguments}
        return {"method": "tools/call", "params": params}

    listing = {"method": "tools/list", "params": {}}
    start = {"goal": "Synthetic goal", "steps": [step]}
    to_itself = step | {"agent_id": ids["Lead"]}
    return [
        ("Lead", "platform", "POST", listing),
        ("Tasks", "platform", "POST", listing),
        ("Lead", "platform", "POST", tool("list_agents")),
        ("Lead", "platform", "POST", tool("conversation_context", {"limit": 3})),
        ("Lead", "platform", "POST", tool("start_workflow", start)),
        ("Lead", "platform", "POST", tool("start_workflow", json.dumps(start))),
        ("Lead", "platform", "POST", tool("start_workflow", {"goal": "g", "steps": json.dumps([json.dumps(step)])})),
        ("Lead", "platform", "POST", tool("start_workflow", {"goal": "g", "steps": "not json"})),
        ("Lead", "platform", "POST", tool("start_workflow", {"goal": "", "steps": [step]})),
        ("Lead", "platform", "POST", tool("start_workflow", {"goal": "g", "steps": [to_itself]})),
        ("Lead", "platform", "POST", tool("workflow_history", {"limit": 0})),
        ("Lead", "platform", "POST", tool("sql_query", {"sql": "SELECT 1"})),
        ("Tasks", "platform", "POST", tool("start_workflow", start)),
        ("Lead", "platform", "POST", {"method": "tools/call"}),
        ("Lead", "platform", "POST", {"method": "resources/list"}),
        ("Lead", "platform", "POST", "{ not json"),
        ("Lead", "platform", "GET", None),
        ("Lead", "agents", "POST", listing),
        ("", "", "POST", listing),
    ]


def _stable(exchange: object) -> Any:
    text = json.dumps(exchange)
    for pattern, stand in (
        (r"\b(?:run|act|tool|team|ws)_[0-9a-f-]{8,}\b", "<platform id>"),
        (r'\\"createdAt\\": \\"[0-9TZ:.-]+\\"', r'\\"createdAt\\": \\"<at>\\"'),
        (r'\\"(createdAt|updatedAt|startedAt)\\": \d+', r'\\"\1\\": <n>'),
    ):
        text = re.sub(pattern, stand, text)
    return json.loads(text)


def _run(node: str, python: bool) -> tuple[list[Any], dict[str, int] | None, str]:
    server = launch(node, _environment(python))
    try:
        if python:
            _wait_for_python(server)
        normalizer = Normalizer(str(server.data_dir))
        with server.client() as client:
            ids = _setup(client, _configs(node))
            threads: dict[str, str] = {}
            for name in ("Tasks", "Lead"):
                task = _made(client.post(f"/api/bots/{ids[name]}/tasks", json={"select": False}))
                threads[name] = task["task"]["threadId"]
            exchanges: list[object] = []
            for who, kind, method, body in _calls(ids):
                headers = {"content-type": "application/json"}
                if who:
                    mint = {"botId": ids[who], "threadId": threads[who], "kind": kind}
                    proof = {"x-openmausbot-test-capability": CAPABILITY_KEY}
                    token = _made(client.post("/api/testing/internal-capability", json=mint, headers=proof))["token"]
                    headers["authorization"] = f"Bearer {token}"
                content = None if body is None else body if isinstance(body, str) else json.dumps(body)
                reply = client.request(method, MCP, content=content, headers=headers)
                text = reply.text
                for name, value in ids.items():
                    text = text.replace(value, f"<{name}>")
                request = f"{who or 'nobody'} {kind} {method}"
                exchanges.append({"request": request, "status": reply.status_code, "body": json.loads(text)})
            served = client.get("/api/python/health").json()["served"] if python else None
        return [_stable(normalizer.value(exchange)) for exchange in exchanges], served, server.log_tail(200_000)
    finally:
        server.stop()
        server.remove()


def test_a_turns_tool_calls_answer_alike_with_the_app_off_and_on_with_every_platform_group_named(
    node: str, golden: Golden
) -> None:
    ts, _, _ = _run(node, python=False)
    py, served, log = _run(node, python=True)
    for index, (left, right) in enumerate(zip(ts, py, strict=True)):
        assert right == left, f"call {index} answered differently"
    assert served is not None and set(served) == {"/api/python/health"}, served
    assert f"OMB_PYTHON_ROUTES names no route group: {NO_SUCH_GROUPS}" in log
    assert '"event": "platform-writer", "writer": false' in log
    assert {200, 400, 401, 403, 405} <= {exchange["status"] for exchange in ts}
    # The server ran the workflow itself.
    assert "run_id" in json.dumps(ts[4]), ts[4]
    golden("agent-platform-mcp", ts)
