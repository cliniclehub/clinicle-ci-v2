"""The agent platform's host questions (agentplatform/host_questions.py) over a stand-in host socket: each asks exactly
what the server's host.ts reads, signed for its request, and takes only an answer of the shape the server sends."""

from __future__ import annotations

import asyncio
import json
from collections.abc import Awaitable, Callable
from typing import Any

import httpx
import pytest

from clinicle_app.agentplatform.host_questions import BodyRefused, PlatformHost, SqlOutcome
from clinicle_app.core.host import HOST_HEADER, HostClient, HostError

KEY = b"k" * 32
RID = "rid-1"


def host_answering(answer: object, status: int = 200) -> tuple[PlatformHost, list[tuple[str, Any, str]]]:
    asked: list[tuple[str, Any, str]] = []

    def handle(request: httpx.Request) -> httpx.Response:
        asked.append((request.url.path, json.loads(request.content), request.headers[HOST_HEADER]))
        return httpx.Response(status, json=answer)

    return PlatformHost(HostClient("/nowhere", KEY, network=httpx.MockTransport(handle))), asked


def run(coroutine: Awaitable[Any]) -> Any:
    return asyncio.run(coroutine)  # pyright: ignore[reportArgumentType]


ALLOWED = {
    "outcome": "allowed",
    "result": {"columns": ["Day"], "rows": [["2026-11-01"]], "truncated": False},
    "sql": "SELECT TOP (500) [Day] FROM [dbo].[vw]",
    "objects": ["dbo.vw"],
    "executedAt": 1_710_000_000_000,
    "detail": {"connector": "sc_1", "rows": 1},
}


def test_the_body_is_asked_with_nothing_and_comes_back_as_the_server_read_it() -> None:
    host, asked = host_answering({"body": {"name": "clinic", "password": "•••"}})
    assert run(host.body(RID)) == {"name": "clinic", "password": "•••"}
    assert [(path, body) for path, body, _ in asked] == [("/v1/body", {})]
    assert asked[0][2].startswith("v1.")
    host, _ = host_answering({"refused": {"status": 413, "error": "body too large"}})
    assert run(host.body(RID)) == BodyRefused(413, "body too large")


def test_a_compiled_plan_and_a_leased_step_are_asked_as_host_ts_reads_them() -> None:
    host, asked = host_answering(ALLOWED)
    outcome = run(host.run_compiled(RID, "b-1", "SELECT [Day] FROM [dbo].[vw]", {"p0": "x"}, trace="sr_1"))
    assert outcome == SqlOutcome(
        "allowed",
        ALLOWED["detail"],  # pyright: ignore[reportArgumentType]
        result=ALLOWED["result"],  # pyright: ignore[reportArgumentType]
        sql=ALLOWED["sql"],  # pyright: ignore[reportArgumentType]
        objects=("dbo.vw",),
        executed_at=1_710_000_000_000,
    )
    run(host.run_step(RID, "run_1", "s1"))
    assert [body for _, body, _ in asked] == [
        {"bot": "b-1", "compiled": {"sql": "SELECT [Day] FROM [dbo].[vw]", "parameters": {"p0": "x"}}, "trace": "sr_1"},
        {"run": "run_1", "step": "s1"},
    ]
    denied = {"outcome": "denied", "status": 400, "reason": "Use TOP (n).", "detail": {"reason": "Use TOP (n)."}}
    host, _ = host_answering(denied)
    assert run(host.run_step(RID, "run_1", "s1")) == SqlOutcome(
        "denied", {"reason": "Use TOP (n)."}, status=400, reason="Use TOP (n)."
    )


@pytest.mark.parametrize(
    "answer",
    [
        {"outcome": "allowed", "detail": {}},
        ALLOWED | {"executedAt": "now"},
        ALLOWED | {"objects": [1]},
        ALLOWED | {"result": {"columns": [], "rows": [], "truncated": "no"}},
        ALLOWED | {"detail": []},
        {"outcome": "refused", "status": 403, "reason": "x", "detail": {}},
        {"outcome": "error", "status": True, "reason": "x", "detail": {}},
    ],
)
def test_a_query_answer_of_another_shape_is_refused(answer: dict[str, object]) -> None:
    host, _ = host_answering(answer)
    with pytest.raises(HostError):
        run(host.run_step(RID, "run_1", "s1"))


def test_a_refusal_is_a_host_error() -> None:
    host, _ = host_answering({"error": "host: this request runs no governed query"}, status=403)
    with pytest.raises(HostError, match="403"):
        run(host.run_compiled(RID, "b-1", "SELECT 1", {}))


Ask = Callable[[PlatformHost], Awaitable[object]]


@pytest.mark.parametrize(
    ("ask", "question", "good", "bad"),
    [
        (
            lambda h: h.check_connector(RID, "test", connector="sc_1"),
            {"op": "test", "connector": "sc_1"},
            {"ok": True, "value": {"serverVersion": "16"}},
            {"value": 1},
        ),
        (
            lambda h: h.check_connector(RID, "validate", slug="clinic"),
            {"op": "validate", "connectorSlug": "clinic"},
            {"ok": False, "status": 502, "error": "login failed"},
            {"ok": "no"},
        ),
        (lambda h: h.deliver(RID, "act_1"), {"action": "act_1"}, {"status": 200}, {"status": 200, "error": "x"}),
        (
            lambda h: h.deliver(RID, "act_1"),
            {"action": "act_1"},
            {"error": "The webhook answered 5."},
            {"status": "200"},
        ),
        (lambda h: h.approve(RID, "act_1"), {"action": "act_1"}, {}, {"approved": True}),
        (lambda h: h.keep_secret(RID, "password"), {"keep": "password"}, {"ref": "v1"}, {"ref": ""}),
        (
            lambda h: h.keep_secret(RID, "password", "sc_new"),
            {"keep": "password", "owner": "sc_new"},
            {"ref": "v1"},
            {"ref": 7},
        ),
        (lambda h: h.rebind_secret(RID, "password"), {"rebind": "password"}, {}, {"rebound": True}),
        (lambda h: h.remove_secret(RID, "v1"), {"remove": "v1"}, {}, {"removed": True}),
    ],
)
def test_each_question_is_asked_as_host_ts_reads_it_and_takes_only_its_answer(
    ask: Ask, question: dict[str, object], good: dict[str, object], bad: dict[str, object]
) -> None:
    host, asked = host_answering(good)
    run(ask(host))
    assert asked[0][1] == question
    host, _ = host_answering(bad)
    with pytest.raises(HostError):
        run(ask(host))
