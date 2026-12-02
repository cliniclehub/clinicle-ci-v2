"""The Python trace code against the Node server's own (traces_driver.ts), over the same inputs, byte for byte: what
a tool looks like, the ledger as ledger.ts reads it across appends (its cache and byte arithmetic included), the days a
trace spans, a root's title, and the trace list and detail for two readers, over a ledger and span files with
delegations, resumed and live turns, loops, hidden threads and corrupt rows.

What the Node server keeps in memory comes from a world both sides are given: its live turns and their bots, its
conversations' messages and who may read which thread. The titles Python's service asks for are answered by Node's own
askedTitle, as the host socket answers them.
"""

from __future__ import annotations

import asyncio
import base64
import calendar
import json
import os
import shutil
import subprocess
import tempfile
import time
from collections.abc import Iterator, Sequence
from pathlib import Path
from typing import Any, cast

import pytest

from clinicle_app.core.jscompat import UNDEFINED, js_json_dumps, js_json_loads, js_to_string
from clinicle_app.core.jsvalues import JsTypeError, JsURIError, decode_uri_component, encode_uri_component
from clinicle_app.records.common import parse_usage_range
from clinicle_app.records.views import odd_thread_key
from clinicle_app.traces.files import NodeReadError, TraceLedger, days_between
from clinicle_app.traces.look import trace_tool_look
from clinicle_app.traces.service import TraceService

from ..contract.launcher import node_24

pytestmark = pytest.mark.crosslang

DRIVER = Path(__file__).with_name("traces_driver.ts")
UNDEFINED_MARK = "__undefined__"


def ms(iso: str) -> int:
    return calendar.timegm(time.strptime(iso[:19], "%Y-%m-%dT%H:%M:%S")) * 1000 + int(iso[20:23] or 0)


def iso(at: int) -> str:
    return time.strftime("%Y-%m-%dT%H:%M:%S", time.gmtime(at // 1000)) + f".{at % 1000:03d}Z"


T0 = ms("2026-09-10T10:00:00.000Z")
DAY = 86_400_000


def row(thread: object, turn: object, started: int | None, ended: int | None, **fields: object) -> dict[str, object]:
    out: dict[str, object] = {
        "at": iso(ended if ended is not None else (started or T0)), "botId": "b-1", "botName": "Ada",
        "instanceId": "claude", "driverKind": "claudeAgent", "model": "m-1", "input": 100, "output": 20,
        "costUsd": 0.001, "costSource": "reported", "trigger": {"kind": "owner"},
    }  # fmt: skip
    if thread is not UNDEFINED:
        out["threadId"] = thread
    if turn is not UNDEFINED:
        out["turnId"] = turn
    if started is not None:
        out["startedAt"] = iso(started)
    if ended is not None:
        out["endedAt"] = iso(ended)
    out.update(fields)
    return out


SEPTEMBER: list[dict[str, object]] = [
    row("t-1", "u-1", T0, T0 + 5000, input=1000, output=200, cachedInput=300, cacheWrite=50, reasoning=20, costUsd=0.02,
        steps=2, tools=4, toolErrors=1, contextTokens=5000, contextWindow=200000, outcome={"status": "ok"},
        usageStatus="complete"),
    row("t-2", "u-2", T0 + 1000, T0 + 4000, parent={"threadId": "t-1", "turnId": "u-1"}, botId="b-2", botName="Researcher",
        trigger={"kind": "bot", "botId": "b-1"}, costUsd=0.01, costSource="estimated", input=400, output=100,
        outcome={"status": "error", "reason": "timeout"}, steps=1, tools=3),
    row("t-hidden", "u-3", T0 + 2000, T0 + 3000, parent={"threadId": "t-2", "turnId": "u-2"}, trigger={"kind": "helper"},
        botId="b-2", costUsd=None, input=0, output=0),
    row("t-1", "u-1", T0 + 8000, T0 + 9000, input=50, output=10, cachedInput="7", costUsd=0.005),
    row("t-3", "u-4", T0 + 60000, T0 + 61000, trigger={"kind": "routine", "routineId": "r-1", "label": "Nightly digest"},
        costUsd=0.03),
    row("t-4", UNDEFINED, None, None, at=iso(T0 + 120000), costUsd=0.001, trigger={"kind": "user", "email": "x@y.test"}),
    row("t-5", "u-5", None, None, at=iso(T0 + 180500), startedAt="2026-09-10T10:03:00Z",
        endedAt=["2026-09-10T10:03:01Z"], steps="2", tools=None, toolErrors="x", usageStatus=5, outcome="weird",
        parent="p", costSource=0, contextTokens="5", trigger={"kind": "constructor"}),
    row("t-6", "l-1", T0 + 200000, T0 + 200500, parent={"threadId": "t-6", "turnId": "l-2"}),
    row("t-6", "l-2", T0 + 201000, T0 + 201500, parent={"threadId": "t-6", "turnId": "l-1"}),
    row("t-7", "s-1", T0 + 250000, T0 + 250500, parent={"threadId": "t-7", "turnId": "s-1"}),
    row("t-hidden", "u-6", T0 + 300000, T0 + 301000, trigger={"kind": "__proto__"}),
    row(42, "o-1", T0 + 400000, T0 + 401000),
    row(UNDEFINED, "o-2", T0 + 410000, T0 + 411000),
    row("t 5/\u00e9", "u~1", T0 + 500000, T0 + 501000),
    row("t-8", "u-8", T0 + 600000, T0 + 601000),
    row("t-9", "u-9", T0 + 700000, T0 + 703000, costUsd=0.009, steps=3),
    row("t-12", "u-12", T0 + 800000, T0 + 801000, parent={"threadId": 5, "turnId": None}),
    row("t-13", "u-13", T0 + 900000, T0 + 901000, costUsd=None, botName=""),
    row("t-13", "u-13", T0 + 902000, T0 + 903000, costUsd=None),
    row("t-14", "u-14", T0 + 950000, T0 + 951000, usageStatus="partial", startedAt="nonsense"),
    row("t-17", "u-17", T0 + 1000000, T0 + DAY),
]  # fmt: skip
AUGUST = [row("t-15", "u-15", ms("2026-08-31T23:00:00.000Z"), ms("2026-08-31T23:30:00.000Z"),
              parent={"threadId": "t-1", "turnId": "u-1"})]  # fmt: skip
OCTOBER = [
    row("t-10", "\ud800x", ms("2026-10-05T10:00:00.000Z"), ms("2026-10-05T10:01:00.000Z")),
    row("t-16", "u-16", ms("2026-10-06T10:00:00.000Z"), ms("2026-10-06T10:01:00.000Z")),
]


def span(kind: str, span_id: str, thread: str, turn: str, started: object, **fields: object) -> dict[str, object]:
    return {"kind": kind, "id": span_id, "threadId": thread, "turnId": turn, "startedAt": started, **fields}


def tool(span_id: str, thread: str, turn: str, name: object, started: int, **fields: object) -> dict[str, object]:
    return span("tool", span_id, thread, turn, started, name=name, **{"status": "ok", "timedBy": "engine", **fields})


SPANS: list[object] = [
    span("step", "s-1", "t-1", "u-1", T0, endedAt=T0 + 1500, tokens={"input": 600, "cachedInput": 200, "output": 100},
         contextTokens=3000, contextWindow=200000),
    tool("k-1", "t-1", "u-1", "bash", T0 + 1600, endedAt=T0 + 1700, detail="ls -la"),
    tool("k-2", "t-1", "u-1", "bash", T0 + 1800, endedAt=T0 + 1900, status="error", error="exit 1"),
    tool("k-3", "t-1", "u-1", "Bash", T0 + 2000),
    span("step", "s-2", "t-1", "u-1", T0 + 2100, endedAt=T0 + 4500, tokens={"input": 400, "cachedInput": 100, "output": 100}),
    tool("k-4", "t-1", "u-1", "mcp__github__create_issue", T0 + 2200, endedAt=T0 + 2300),
    tool("k-5", "t-1", "u-1", "WebSearch", T0 + 2400, timedBy="omb"),
    tool("k-6", "t-1", "u-1", "GMAIL_SEND_EMAIL", T0 + 2500, endedAt=None),
    tool("k-7", "t-1", "u-1", "mcp__composio__X", T0 + 2600),
    tool("k-8", "t-1", "u-1", "mcp__constructor__x", T0 + 2700),
    tool("k-9", "t-1", "u-1", "mcp__toString__y", T0 + 2800),
    tool("k-11", "t-1", "u-1", "grep", T0 + 2850, endedAt=T0 + 2860),
    tool("k-12", "t-1", "u-1", "glob", T0 + 2870, endedAt=T0 + 2880),
    tool("k-1", "t-1", "u-1", "bash", T0 + 1600, endedAt=T0 + 1750, detail="ls -la"),
    tool("x-1", "t-x", "u-x", "bash", T0),
    "{oops",
    '{"kind":"tool","id":"k-10","threadId":"t\\u002d1","turnId":"u-1","name":"bash","startedAt":' + str(T0 + 2900) + "}",
    span("step", "s-bad", "t-1", "u-1", "soon"),
    span("step", "c-1", "t-2", "u-2", T0 + 1000, endedAt=T0 + 1100),
    tool("c-2", "t-2", "u-2", "list_bots", T0 + 1200, endedAt=T0 + 1300, timedBy="omb"),
    span("step", "c-3", "t-2", "u-2", T0 + 1350, endedAt=T0 + 1400),
    tool("c-4", "t-2", "u-2", "list_rooms", T0 + 1500, endedAt=T0 + 1600, timedBy="omb"),
    tool("c-5", "t-2", "u-2", "list_room_targets", T0 + 1700, endedAt=T0 + 1800, timedBy="omb", running=True),
    tool("g-1", "t-hidden", "u-3", "bash", T0 + 2500, endedAt=T0 + 2600),
    tool("b-1", "t-8", "u-8", 5, T0 + 600100),
    span("step", "d-1", "t-9", "u-9", T0 + 700000, endedAt=T0 + 701000, tokens={"input": 10, "cachedInput": 0, "output": 1}),
    span("step", "d-2", "t-9", "u-9", T0 + 700000, endedAt=T0 + 700500, tokens={"input": "20", "output": 2}),
    tool("d-3", "t-9", "u-9", "bash", T0 + 700000, endedAt=T0 + 700100),
    span("step", "d-4", "t-9", "u-9", T0 + 700000, tokens="abc"),
    tool("d-5", "t-9", "u-9", "read_file", T0 + 700000),
    span("step", "d-6", "t-9", "u-9", T0 + 700000, endedAt=T0 + 702000),
    tool("d-7", "t-9", "u-9", "read_file", T0 + 699999, endedAt="later"),
]  # fmt: skip

LIVE: list[dict[str, object]] = [
    {"threadId": "t-1", "turnId": "u-20", "provider": "claudeAgent", "startedAt": T0 + 10000,
     "parent": {"threadId": "t-1", "turnId": "u-1"},
     "spans": [span("step", "v-1", "t-1", "u-20", T0 + 10000, tokens={"input": 30, "cachedInput": 5, "output": 3},
                    running=True),
               tool("v-2", "t-1", "u-20", "bash", T0 + 10500, running=True)]},
    {"threadId": "t-11", "turnId": "u-21", "provider": "codex", "startedAt": T0 + 20000, "endedAt": T0 + 25000,
     "status": "interrupted", "spans": []},
    {"threadId": "t-3", "turnId": "u-4", "provider": "claudeAgent", "startedAt": T0 + 60000, "spans": []},
]  # fmt: skip
BOTS: dict[str, object] = {
    "t-1": {"botId": "b-1", "botName": "Ada", "model": "m-1", "driverKind": "claudeAgent"},
    "t-11": None,
    "t-3": {"botId": "b-3", "botName": "Router", "model": "m-2", "driverKind": "claudeAgent"},
}
MESSAGES: dict[str, list[object]] = {
    "t-1": [
        {"id": "m-1", "role": "user", "kind": "text", "text": "  Launch the new\n pricing page  ", "at": T0 - 1000},
        {"id": "m-2", "role": "bot", "kind": "text", "text": "On it", "turnId": "u-1", "requestMessageId": "m-1",
         "at": T0 + 5000},
    ],
    "t-4": [{"id": "m-3", "role": "user", "kind": "text", "text": "word " * 60, "at": T0 + 119000}],
    "t-11": [{"id": "m-4", "role": "user", "kind": "text", "text": "Interrupted ask", "at": T0 + 19000}],
    "42": [{"id": "m-5", "role": "user", "kind": "text", "text": "An odd thread", "at": T0 + 399000}],
    "t-9": [{"id": "m-6", "role": "user", "kind": "image", "text": "a picture", "at": T0}],
}  # fmt: skip
# Twelve hours after the first turn: a trace's window ends at now, and the live turn still running ends there too.
NOW = T0 + DAY // 2
WORLDS: list[dict[str, Any]] = [
    {"now": NOW, "hiddenThreads": [], "oddShown": True},
    {"now": NOW, "hiddenThreads": ["t-hidden", "t-3", "t-2"], "oddShown": False},
]
ROW_ID = "row~" + encode_uri_component(f"{iso(T0 + 120000)}|t-4|b-1")
REQUESTS: list[dict[str, object]] = [
    {"kind": "list", "from": "2026-09-01", "to": "2026-09-30", "offset": 0, "limit": 50},
    {"kind": "list", "from": "2026-09-01", "to": "2026-09-30", "offset": 1, "limit": 3},
    {"kind": "list", "from": "2026-09-10", "to": "2026-09-10", "offset": 0, "limit": 100},
    {"kind": "list", "from": "2026-09-01", "to": "2026-09-30", "offset": 1000, "limit": 10},
    {"kind": "list", "from": "2026-10-01", "to": "2026-10-31", "offset": 0, "limit": 50},
    {"kind": "list", "from": "2026-08-01", "to": "2026-08-31", "offset": 0, "limit": 50},
    {"kind": "detail", "id": "t-1~u-1", "around": T0},
    {"kind": "detail", "id": "t-2~u-2", "around": T0},
    {"kind": "detail", "id": "t-hidden~u-3", "around": T0},
    {"kind": "detail", "id": ROW_ID, "around": T0 + 120000},
    {"kind": "detail", "id": "t-9~u-9", "around": T0 + 700000},
    {"kind": "detail", "id": "t-8~u-8", "around": T0 + 600000},
    {"kind": "detail", "id": "t-6~l-1", "around": T0 + 200000},
    {"kind": "detail", "id": "t-7~s-1", "around": T0 + 250000},
    {"kind": "detail", "id": "t-5~u-5", "around": T0 + 180000},
    {"kind": "detail", "id": "t-1~u-20", "around": T0 + 10000},
    {"kind": "detail", "id": "t-11~u-21", "around": T0 + 20000},
    {"kind": "detail", "id": "t-1~u-1", "around": None},
    {"kind": "detail", "id": "%E0%A4%A", "around": T0},
    {"kind": "detail", "id": encode_uri_component("t 5/\u00e9") + "~u~1", "around": T0 + 500000},
    {"kind": "detail", "id": "42~o-1", "around": T0 + 400000},
    {"kind": "detail", "id": "undefined~o-2", "around": T0 + 410000},
    {"kind": "detail", "id": "t-13~u-13", "around": T0 + 900000},
    {"kind": "detail", "id": "t-14~u-14", "around": T0 + 950000},
    {"kind": "detail", "id": "t-12~u-12", "around": T0 + 800000},
    {"kind": "detail", "id": "t-15~u-15", "around": ms("2026-08-31T23:00:00.000Z")},
    {"kind": "detail", "id": "nobody~nothing", "around": T0},
    {"kind": "detail", "id": "t-17~u-17", "around": T0 + 1000000},
]  # fmt: skip
LOOKS: list[object] = [
    "bash", "Bash", "mcp__github__create_issue", "mcp__composio__GMAIL_SEND_EMAIL", "GMAIL_SEND_EMAIL",
    "COMPOSIO_SEARCH_TOOLS", "mcp__own_apps__x", "mcp__browser__click", "browser__navigate", "computer_click",
    "mcp__computer__screenshot", "agent_browser_open", "click", "list_bots", "coordinate_bots", "WebSearch", "web_fetch",
    "mcp__phone__tap", "mcp__data__query", "mcp__dweb__x", "mcp__agents__ask", "mcp__constructor__x", "mcp__toString__y",
    "mcp__hasOwnProperty__z", "mcp__srv__", "mcp__a\nb__c", "mcp__a\u2028b__c", "x__y", "server-name__tool", "A__b",
    "a" * 33 + "__x", "memory_search", "routine_create", "my_trigger_tool", "page_publish_x", "show_card", "x_card",
    "todowrite", "generate_image", "android_tap", "", "\u03a3\u0391\u03a3", "\u0130_X", "mcp__custom__Search",
    5, None, True, {}, [], ["bash"], UNDEFINED_MARK,
]  # fmt: skip
DAYS: list[tuple[int, int]] = [(T0, T0), (T0 - 1, T0 + 2 * DAY), (T0, T0 - 1), (0, 0)]
URIS: list[str] = [
    "", "plain", "a b/c?d=e&f#g", "~!*'()-_.", "\u00e9\u4e2d\U0001f600", "\ud800", "x\udc00y", "\ud83d\ude00",
    "%", "%2", "%zz", "%41%42", "%C3%A9", "%c3%a9", "%E2%82%AC", "%F0%9F%98%80", "%C3", "%C3%41", "%E0%A4%A",
    "%ED%A0%80", "%C0%80", "%F4%90%80%80", "%80", "%FF", "a%2Fb%3Fc", "%25", "%%41", "100%",
]  # fmt: skip


def _b64(data: bytes) -> str:
    return base64.b64encode(data).decode("ascii")


def _line(value: object) -> bytes:
    return (json.dumps(value, ensure_ascii=False) + "\n").encode("utf-8", "surrogatepass")


SEP_FILE = "usage/2026-09.jsonl"
OCT_FILE = "usage/2026-10.jsonl"
STEPS: list[dict[str, object]] = [
    {"folder": "usage"},
    {"write": SEP_FILE, "base64": _b64(_line(SEPTEMBER[0]) + _line(SEPTEMBER[1]))},
    {"read": [T0 - DAY, T0 + DAY]},
    {"append": SEP_FILE, "base64": _b64(b'{"at":"2026-09-10T10:00:09.000Z","botId":"b-1"')},
    {"read": [T0 - DAY, T0 + DAY]},
    {"append": SEP_FILE, "base64": _b64(b',"model":"m","input":1,"output":1,"trigger":{"kind":"owner"}}\n' + _line(SEPTEMBER[3]))},
    {"read": [T0 - DAY, T0 + DAY]},
    {"append": SEP_FILE, "base64": _b64(_line(SEPTEMBER[4]).replace(b"\n", b"\r\n") + _line(SEPTEMBER[7]).replace(b"\n", b"\r\n"))},
    {"read": [T0 - DAY, T0 + DAY]},
    {"append": SEP_FILE, "base64": _b64(_line(SEPTEMBER[8]).replace(b"\n", b"\r") + _line(SEPTEMBER[12]))},
    {"read": [T0 - DAY, T0 + DAY]},
    {"read": [T0 - DAY, T0 + DAY]},
    {"append": SEP_FILE, "base64": _b64(_line(SEPTEMBER[13]).replace(b'"Ada"', '"A\N{LINE SEPARATOR}da"'.encode())
                                        + _line(SEPTEMBER[14]).replace(b"\n", "\N{PARAGRAPH SEPARATOR}".encode())
                                        + _line(SEPTEMBER[15]))},
    {"read": [T0 - DAY, T0 + DAY]},
    {"append": SEP_FILE, "base64": _b64(_line(SEPTEMBER[9]).replace(b'"Ada"', b'"Ad\xff"') + b"{broken\n\n" + _line(SEPTEMBER[10]))},
    {"read": [T0 - DAY, T0 + DAY]},
    {"write": SEP_FILE, "base64": _b64(_line(SEPTEMBER[11]))},
    {"read": [T0 - DAY, T0 + DAY]},
    {"write": SEP_FILE, "base64": _b64(_line(SEPTEMBER[11]).replace(b"o-1", b"o-9"))},
    {"read": [T0 - DAY, T0 + DAY]},
    {"write": OCT_FILE, "base64": _b64(b"\xef\xbb\xbf" + _line(OCTOBER[1]) + _line(OCTOBER[1]))},
    {"read": [ms("2026-10-01T00:00:00.000Z"), ms("2026-10-31T00:00:00.000Z")]},
    {"remove": SEP_FILE},
    {"read": [T0 - DAY, T0 + DAY]},
    {"folder": SEP_FILE},
    {"read": [T0 - DAY, T0 + DAY]},
    {"read": [ms("2026-10-01T00:00:00.000Z"), ms("2026-10-31T00:00:00.000Z")]},
]  # fmt: skip


def _write_services(folder: Path) -> None:
    (folder / "usage" / "spans").mkdir(parents=True)
    (folder / "usage" / "2026-09.jsonl").write_bytes(b"".join(_line(one) for one in SEPTEMBER) + b"{torn")
    (folder / "usage" / "2026-08.jsonl").write_bytes(b"".join(_line(one) for one in AUGUST))
    # As an escape, the turn id's lone surrogate reaches JavaScript as one, which encodeURIComponent refuses.
    (folder / "usage" / "2026-10.jsonl").write_text("".join(json.dumps(one) + "\n" for one in OCTOBER), "ascii")
    lines = [one if isinstance(one, str) else json.dumps(one, ensure_ascii=False) for one in SPANS]
    (folder / "usage" / "spans" / "2026-09-10.jsonl").write_text("\n".join(lines) + "\n", "utf-8")
    (folder / "usage" / "spans" / "2026-09-11.jsonl").mkdir()


def _world(index: int) -> dict[str, Any]:
    return {**WORLDS[index], "live": LIVE, "bots": BOTS, "messages": MESSAGES}


class WorldHost:
    """The host socket's answers in a world: canSee, the live turns and their bots, and titles from a table."""

    def __init__(self, world: dict[str, Any], titles: dict[str, str] | None) -> None:
        self.world = world
        self.titles = titles
        self.asked: list[dict[str, object]] = []

    async def trace_live(self, rid: str) -> tuple[list[dict[str, object]], dict[str, object]]:
        turns = cast(list[dict[str, object]], js_json_loads(json.dumps(self.world["live"])))
        bots = {cast(str, turn["threadId"]): self.world["bots"].get(turn["threadId"]) for turn in turns}
        return turns, bots

    async def threads_shown(
        self, rid: str, threads: Sequence[str], odd: Sequence[object] = ()
    ) -> tuple[frozenset[str], dict[str, bool]]:
        hidden = set(self.world["hiddenThreads"])
        return frozenset(t for t in threads if t not in hidden), {
            odd_thread_key(v): self.world["oddShown"] for v in odd
        }

    async def trace_titles(self, rid: str, roots: Sequence[dict[str, object]]) -> tuple[list[str], str | None]:
        self.asked.extend(roots)
        if self.titles is None:
            return ["" for _ in roots], None
        return [self.titles[cast(str, js_json_dumps(root))] for root in roots], None


async def _run_services(folder: Path, titles: list[dict[str, str]] | None) -> tuple[list[list[str]], list[WorldHost]]:
    answers: list[list[str]] = []
    hosts: list[WorldHost] = []
    for index in range(len(WORLDS)):
        world = _world(index)
        host = WorldHost(world, None if titles is None else titles[index])
        service = TraceService(folder, host, lambda world=world: world["now"])
        out: list[str] = []
        for asked in REQUESTS:
            try:
                if asked["kind"] == "list":
                    date_range = parse_usage_range(cast(str, asked["from"]), cast(str, asked["to"]))
                    assert date_range is not None
                    result: object = await service.list(
                        "rid", date_range, cast(int, asked["offset"]), cast(int, asked["limit"])
                    )
                else:
                    result = await service.detail("rid", cast(str, asked["id"]), cast(int | None, asked["around"]))
                out.append(js_json_dumps(result) or "undefined")
            except (JsTypeError, JsURIError, NodeReadError) as error:
                name = {JsTypeError: "TypeError", JsURIError: "URIError", NodeReadError: "Error"}[type(error)]
                out.append(f"throws {name}: {error}")
        answers.append(out)
        hosts.append(host)
    return answers, hosts


@pytest.fixture(scope="module")
def folders() -> Iterator[dict[str, Path]]:
    with tempfile.TemporaryDirectory(prefix="omb-traces-parity-") as name:
        root = Path(name)
        paths = {key: root / key for key in ("node-ledger", "python-ledger", "node-services", "python-services")}
        for path in paths.values():
            path.mkdir()
        _write_services(paths["node-services"])
        _write_services(paths["python-services"])
        yield paths


@pytest.fixture(scope="module")
def node_answers(folders: dict[str, Path]) -> dict[str, Any]:
    node, reason = node_24()
    if node is None:
        pytest.skip(reason)
    # The titles Python's service asks for, answered by Node's askedTitle over the same messages.
    scratch = folders["python-services"].parent / "first-pass"
    shutil.copytree(folders["python-services"], scratch)
    _, hosts = asyncio.run(_run_services(scratch, None))
    # The driver's messages(threadId) reads world.messages[String(threadId)], as the asks are answered there.
    asks = [{"messages": MESSAGES.get(js_to_string(ask.get("threadId", UNDEFINED)), []), "root": ask}
            for host in hosts for ask in host.asked]  # fmt: skip
    request = {
        "looks": LOOKS, "ledgerDir": str(folders["node-ledger"]), "steps": STEPS, "days": DAYS, "titles": asks,
        "servicesDir": str(folders["node-services"]), "worlds": [{"world": _world(i), "requests": REQUESTS} for i in range(2)],
        "uris": URIS,
    }  # fmt: skip
    with tempfile.TemporaryDirectory(prefix="omb-traces-home-") as home:
        env = {"HOME": home, "OMB_DATA_DIR": home, "PATH": str(Path(node).parent)}
        if "TZ" in os.environ:
            env["TZ"] = os.environ["TZ"]
        result = subprocess.run(
            [node, "--experimental-strip-types", "--no-warnings", str(DRIVER)],
            input=json.dumps(request, ensure_ascii=True),
            capture_output=True, text=True, env=env, cwd=DRIVER.parent, timeout=300, check=False,
        )  # fmt: skip
    assert result.returncode == 0, result.stderr[-3000:]
    answers = cast(dict[str, Any], json.loads(result.stdout))
    answers["asks"] = asks
    answers["hosts"] = [len(host.asked) for host in hosts]
    return answers


def _compare(name: str, inputs: Sequence[Any], node: Sequence[Any], python: Sequence[Any]) -> None:
    wrong = [index for index, (left, right) in enumerate(zip(node, python, strict=True)) if left != right]
    lines = [f"{len(wrong)} of {len(inputs)} {name} differ"]
    for index in wrong[:5]:
        lines += [
            f"- input:  {inputs[index]!r:.300}",
            f"  node:   {node[index]!r:.1500}",
            f"  python: {python[index]!r:.1500}",
        ]
    assert not wrong, "\n".join(lines)


def _outcome(name: object) -> str:
    try:
        return js_json_dumps(trace_tool_look(UNDEFINED if name == UNDEFINED_MARK else name)) or "undefined"
    except JsTypeError as error:
        return f"throws TypeError: {error}"


def test_tools_look_alike(node_answers: dict[str, Any]) -> None:
    _compare("tool looks", LOOKS, node_answers["looks"], [_outcome(name) for name in LOOKS])


def test_the_ledger_is_read_alike_across_appends_rewrites_and_removals(
    node_answers: dict[str, Any], folders: dict[str, Path]
) -> None:
    ledger = TraceLedger()
    base = folders["python-ledger"]
    reads: list[str] = []
    for step in STEPS:
        if "folder" in step:
            (base / cast(str, step["folder"])).mkdir(parents=True, exist_ok=True)
        elif "write" in step:
            (base / cast(str, step["write"])).write_bytes(base64.b64decode(cast(str, step["base64"])))
        elif "append" in step:
            with (base / cast(str, step["append"])).open("ab") as file:
                file.write(base64.b64decode(cast(str, step["base64"])))
        elif "remove" in step:
            (base / cast(str, step["remove"])).unlink(missing_ok=True)
        else:
            low, high = cast(list[int], step["read"])
            try:
                reads.append(js_json_dumps(ledger.rows(base, low, high)) or "")
            except NodeReadError as error:
                reads.append(f"throws Error: {error}")
    _compare("ledger reads", [step for step in STEPS if "read" in step], node_answers["ledger"], reads)
    assert len({text for text in reads}) > 5, "the reads saw the file change"


def _uri(run: Any, text: str) -> str:
    try:
        return js_json_dumps(run(text)) or "undefined"
    except JsURIError as error:
        return f"throws URIError: {error}"


def test_uri_components_encode_and_decode_alike(node_answers: dict[str, Any]) -> None:
    python = [[_uri(encode_uri_component, text), _uri(decode_uri_component, text)] for text in URIS]
    _compare("URI components", URIS, node_answers["uris"], python)
    assert sum(pair[1].startswith("throws") for pair in node_answers["uris"]) >= 8


def test_days_and_titles_alike(node_answers: dict[str, Any]) -> None:
    _compare("day spans", DAYS, node_answers["days"], [days_between(low, high) for low, high in DAYS])
    assert node_answers["hosts"] and all(node_answers["hosts"]), "the services asked for titles"
    assert any(title for title in node_answers["titles"]), "some titles come from a message"


def test_each_readers_trace_list_and_detail_match(node_answers: dict[str, Any], folders: dict[str, Path]) -> None:
    titles: list[dict[str, str]] = [{}, {}]
    offset = 0
    for index, count in enumerate(node_answers["hosts"]):
        for ask, title in zip(
            node_answers["asks"][offset : offset + count], node_answers["titles"][offset : offset + count], strict=True
        ):
            titles[index][cast(str, js_json_dumps(ask["root"]))] = title
        offset += count
    python, _ = asyncio.run(_run_services(folders["python-services"], titles))
    for index in range(len(WORLDS)):
        _compare(f"world {index} answers", REQUESTS, node_answers["services"][index], python[index])
    flat = [answer for answers in node_answers["services"] for answer in answers]
    assert sum(answer.startswith("throws") for answer in flat) >= 4, "the corrupt cases fail as Node's do"
    assert sum(answer == "null" for answer in flat) >= 3, "some traces are not found"
    assert any('"running":true' in answer for answer in flat), "a live turn is running"
