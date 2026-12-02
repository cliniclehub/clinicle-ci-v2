"""The Python records code against the Node server's own (records_driver.ts), over the same inputs, byte for byte:
secret redaction (with a held secret), query parsing, Date.parse, report ranges, CSV cells, reading the decision and
admin activity logs, a reader's narrowed view of them, the merged activity list and both CSV exports."""

from __future__ import annotations

import json
import math
import os
import subprocess
import tempfile
from collections.abc import Iterator
from pathlib import Path
from typing import Any, cast

import pytest

from clinicle_app.core.jscompat import js_date_parse, js_json_dumps
from clinicle_app.core.redact import redact_secrets, redact_secrets_in_text
from clinicle_app.core.urlencoded import parse_search
from clinicle_app.records.common import DateRange, csv_cell, parse_usage_range
from clinicle_app.records.files import read_admin_activity_range, read_decision_range, read_decisions
from clinicle_app.records.views import (
    Seen,
    Visibility,
    activity_csv,
    activity_entries,
    admin_action_shown,
    decision_row,
    decisions_csv,
)

from ..contract.launcher import node_24

pytestmark = pytest.mark.crosslang

DRIVER = Path(__file__).with_name("records_driver.ts")
HELD = ["hunter2-secret-pw", "123456", "s3cr\u00e9t-v\u00e4lue"]
HELD_MASK = "\u2022" * 6


def held(text: str) -> str:
    for secret in HELD:
        text = text.replace(secret, HELD_MASK)
    return text


SHAPES = [
    "sk-ant-" + "a" * 20, "sk-" + "A" * 16, "sk-" + "A" * 15, "sk-proj-" + "x_" * 9, "rk_live_" + "a" * 16,
    "sk_test_" + "a" * 15, "xai-" + "a" * 20, "gsk_" + "a" * 40, "csk-" + "a" * 32, "LLM|123456|" + "a" * 16,
    "hf_" + "a" * 30, "pypi-AgE" + "a" * 82, "ghp_" + "a" * 20, "gho_" + "a" * 19, "github_pat_" + "a" * 20,
    "glpat-" + "x" * 20 + ".a.b", "glrtr-" + "x" * 20, "xoxb-" + "1" * 20, "xapp-1-" + "A" * 20,
    "AKIA" + "A" * 16, "AKIA" + "A" * 17, "ASIA" + "B" * 16, "AIza" + "a" * 30, "npm_" + "a" * 20, "ntn_" + "a" * 46,
    "ntn_" + "a" * 47, "pplx-" + "a" * 48, "whsec_" + "a" * 20, "SG." + "a" * 22 + "." + "b" * 43, "bak_" + "a" * 20,
    "eyJ" + "a" * 8 + "." + "b" * 8 + "." + "c" * 8, "omd_" + "a" * 43, "omg_" + "a" * 44,
]  # fmt: skip
PHRASES = [
    "Authorization: Bearer abcdefghijkl", "Bearer\u00a0abcdefghijklmno", "bearer abcdefghijklmno", "Bearer short",
    "Authorization: Basic dXNlcjpwYXNz", "authorization=basic dXNlcjpwYXNz==", '"Authorization": "Basic dXNlcjpwYXNz"',
    "Basic configuration", "-----BEGIN RSA PRIVATE KEY-----\nabc\ndef\n-----END RSA PRIVATE KEY-----",
    "-----BEGIN PRIVATE KEY-----  \t x \n-----END PRIVATE KEY-----", "api_key=abcdefgh", "API-KEY: 'abcdefgh'",
    'password="hunter2xx"', "token = abcdefghij", "my_secret=abcdefgh", "secrets=abcdefgh", "password: leave blank",
    "access_key=12345678", "private-key=abcdefgh", "authToken=abcdefgh", "auth_token\u3000=\u3000abcdefgh",
    "X_KEY=v", "xai-key=abc", "hotkey=abc", "keyboard=abc", "openai_keys=abc", "A_KEY='x'", 'B-KEY="y"',
    "--token abc", "--password=abc", "--api-key 'abc'", "--token --verbose", "--TOKEN abc", "--secret\u2028abc",
    "https://user:pass@host.example/x", "postgres://u:p%40ss@db:5432/x", "https://user@host.example",
    "HTTPS://U:P@H", "ftp://a:b\u00abc@d", "\u00abredacted 12 chars\u00bb", "key=\u00abredacted 8 chars\u00bb",
    "pw is hunter2-secret-pw ok", "123456", "code 123456 here", "s3cr\u00e9t-v\u00e4lue", "short", "",
    "\u00e9sk-" + "a" * 16, "xsk-" + "a" * 16, "_sk-" + "a" * 16, "(sk-" + "a" * 16 + ")",
    "token=\ud800abcdefghij", "\U0001f600 api_key=abcdefgh \U0001f600",
]  # fmt: skip
TEXTS = SHAPES + PHRASES + [f"see {shape} there" for shape in SHAPES]
VALUES: list[object] = [
    *TEXTS,
    None, True, 5, 1.5, [], {},
    {"token": "abc", "maxTokens": 5, "apiKey": "x", "keys": "x", "keyboard": "x", "Monkey": "x", "x_keys": "y",
     "omb_gate_upstream": "x", "OMB_REMOTE_MCP_CONFIG_A": "y", "auth_token": 7, "summary": "Bearer abcdefghijklm"},
    {"nested": {"password": "p", "list": [{"name": "API_KEY", "value": "v", "z": 1},
     {"name": "path", "value": "Bearer abcdefghijklm"}, {"name": 5, "value": "token=abcdefghij"},
     {"name": "x"}, ["Bearer abcdefghijklm"], "Bearer abcdefghijklm"]}},
    {"2": "Bearer abcdefghijklm", "1": {"secret": "s"}, "b": None},
    {"a": {"b": {"c": {"d": {"e": {"f": {"g": {"h": {"i": {"j": {"k": {"l": {"m": {"n": "Bearer abcdefghijklm"}}}}}}}}}}}}}},
    [[[[[[[[[[[[[["Bearer abcdefghijklm"]]]]]]]]]]]]]],
    {"summary": "uses hunter2-secret-pw", "summaryParams": {"name": "sk-" + "A" * 16}},
]  # fmt: skip

DATES = [
    "2026-11-24T10:00:00.000Z", "2026-11-24", "2026-11", "2026", "+002026-11-24T00:00:00Z", "-000001-01-01T00:00:00Z",
    "-000000-01-01T00:00:00Z", "2026-11-24T10:00", "2026-11-24T10:00:00", "2026-11-24T24:00:00Z", "2026-11-24T24:00:01Z",
    "2026-02-29", "2024-02-29", "2026-13-01", "2026-11-31", "2026-11-24T10:00:00.1234Z", "2026-11-24T10:00:00.5Z",
    "2026-11-24T10:00:00+05:30", "2026-11-24T10:00:00-23:59", "2026-11-24T23:59:59.999Z", "0000-01-01T00:00:00Z",
    "+275760-09-13T00:00:00Z", "2026-02-30", "2026-02-31T00:00:00+05:00", "2026-11-00", "2026-11-32", "2026-00-10", "+275760-09-13T00:00:00.001Z", "garbage", "", "2026-11-24T10:60:00Z",
    "2026-11-24T10:00:60Z", "2026-07-01T12:00:00",
]  # fmt: skip
QUERIES = [
    "from=2026-01-01&to=2026-02-01", "a=1&a=2", "a", "a=", "=b", "a=%zz", "a=%e2%82", "a=b+c", "a+b=c", "&&a=1&&",
    "a=%2B", "a=%00", "a=\u00e9", "who=%E2%80%AEx", "a=%f0%9f%98%80", "a==b", "%61=1", "a=%", "a=%4",
]  # fmt: skip
NOW = 1795867200000  # 2026-11-24T12:00:00Z
RANGES: list[tuple[str | None, str | None, int]] = [
    (None, None, NOW), ("2026-01-01", "2026-12-31", NOW), ("2026-01-01", "2027-01-02", NOW),
    ("2026-01-01", "2027-01-01", NOW), ("2026-02-31", "2026-03-01", NOW), ("0099-01-01", "0099-01-02", NOW),
    ("2026-1-01", "2026-02-01", NOW), ("", "2026-12-01", NOW), ("2026-03-01", "2026-02-01", NOW),
    (None, "2026-01-01", NOW), ("2024-02-29", "2024-02-29", NOW), ("2026-11-24", None, NOW), ("2026-11-25", None, NOW),
]  # fmt: skip
CELLS: list[str | int | float | None] = [
    "plain", "=1+2", "+x", "-x", "@x", "\tx", "\rx", 'a"b', "a,b", "a\nb", 5, 1.5, 1e21, None, "", "'x", " =x",
]  # fmt: skip


def _decision(at: str, thread: str, **extra: object) -> dict[str, object]:
    return {"at": at, "threadId": thread, "decision": "user-approved", "source": "user", **extra}


DECISIONS = {
    "decisions/2026-10.ndjson": [
        _decision(
            "2026-10-31T23:59:59.999Z",
            "t-1",
            botId="b-visible",
            botName="Helper",
            tool="shell",
            summary="ran with api_key=abcdefgh",
            summaryCode="code",
            summaryParams={"x": "hunter2-secret-pw"},
            rule="r",
            requestId="q1",
            actor={"kind": "session", "sessionId": "s", "label": "Phone", "email": "alice@example.test"},
        ),
        _decision(
            "2026-10-15T00:00:00.000Z",
            "t-hidden",
            botId="b-hidden",
            decision="auto-approved",
            source="rule",
            summary="secret words",
            rule="(?:x)",
            unattended=True,
        ),
    ],
    "decisions/2026-11.ndjson": [
        _decision(
            "2026-11-01T00:00:00.000Z",
            "t-hidden",
            botId="b-visible",
            summary="hidden but team bot",
            actor={"kind": "loopback"},
            via="call",
        ),
        _decision(
            "2026-11-02T00:00:00.000Z",
            "t-hidden",
            botId="b-gone",
            summary="bot since deleted",
            actor={"kind": "worker"},
            via="reaction",
        ),
        _decision(
            "2026-11-03T00:00:00.000Z", "t-hidden", summary="no bot", actor={"kind": "session", "label": "=SUM(A1)"}
        ),
        _decision("2026-11-04T00:00:00.000Z", "t-2", botName="", botId="b-visible", tool="", summary="", actor="weird"),
        _decision("2026-11-05T00:00:00.000Z", "t-2", decision="card-shown", source="auto-review", actor=None),
        {"at": "2026-11-06T00:00:00.000Z", "threadId": "t-2", "decision": "x"},
        "not a row",
        [1, 2],
        _decision("garbage", "t-2"),
        _decision("2026-11-07T00:00:00.000Z", "t-2", summary='says "hi", ok\nnext', botName=5, tool=True),
    ],
    "decisions.ndjson": [_decision("2026-09-01T00:00:00.000Z", "t-legacy", summary="legacy file")],
    "decisions.ndjson.1": [_decision("2026-08-01T00:00:00.000Z", "t-older", summary="older legacy")],
}
ADMIN = {
    "admin-activity/2026-11.ndjson": [
        {"at": "2026-11-10T00:00:00.000Z", "category": "bot", "action": "bot.update",
         "target": {"kind": "bot", "id": "b-hidden", "name": "Secret bot"}, "changed": ["name", "soul"],
         "before": {"name": "A"}, "after": {"name": "B", "2": 1}, "actor": {"kind": "session", "label": "Admin", "email": "admin@example.test"}},
        {"at": "2026-11-11T00:00:00.000Z", "category": "bot", "action": "bot.update", "target": {"kind": "bot", "id": "b-visible"},
         "actor": {"kind": "cli"}},
        {"at": "2026-11-12T00:00:00.000Z", "category": "data", "action": "records.export",
         "target": {"kind": "records", "id": "usage"}, "actor": {"kind": "loopback"}},
        {"at": "2026-11-13T00:00:00.000Z", "category": "config", "action": "config.update", "target": "",
         "changed": [], "before": {}, "after": None, "actor": {"kind": "worker"}},
        {"at": "2026-11-14T00:00:00.000Z", "category": "people", "action": "people.update", "target": {"kind": "person"},
         "actor": {"kind": "session", "label": "Bob"}},
        {"at": "2026-11-14T00:00:00.000Z", "category": "bot", "action": "bot.delete", "target": {"kind": "bot", "id": "b-gone"},
         "actor": {"kind": "session", "label": "Bob"}},
        {"at": "2026-11-15T00:00:00.000Z", "category": "bot", "action": "x", "actor": "not an object"},
    ],
    "admin-activity/2026-10.ndjson": [
        {"at": "2026-10-20T00:00:00.000Z", "category": "session", "action": "session.revoke", "actor": {"kind": "loopback"}},
    ],
}  # fmt: skip

VISIBILITIES = {
    "everything": {"filtersThreads": False, "hiddenThreads": [], "bots": {}},
    "team-member": {
        "filtersThreads": True,
        "hiddenThreads": ["t-hidden", "t-older"],
        "bots": {"b-visible": {"exists": True, "visible": True}, "b-hidden": {"exists": True, "visible": False}},
    },
    "hides-without-filtering": {"filtersThreads": False, "hiddenThreads": ["t-hidden"], "bots": {}},
}
VIEWS = [
    {"facts": facts, "what": what, "who": who}
    for facts in VISIBILITIES.values()
    for what in ("all", "approvals", "decisions", "bot", "config", "data")
    for who in ("", "this", " ADMIN@ ", "bob")
]


def _write_logs(data_dir: Path) -> None:
    for files in (DECISIONS, ADMIN):
        for name, rows in files.items():
            path = data_dir / name
            path.parent.mkdir(parents=True, exist_ok=True)
            lines = [json.dumps(row, ensure_ascii=False) for row in rows]
            text = "\n".join(lines) + "\n\n{broken\n" + "\r\n"
            path.write_bytes(text.encode() + b'{"at":"2026-11-20T00:00:00.000Z","bad":"\xff"}\n')


def _facts(raw: dict[str, Any]) -> Visibility:
    bots = {key: Seen(value["exists"], value["visible"]) for key, value in raw["bots"].items()}
    return Visibility(raw["filtersThreads"], frozenset(raw["hiddenThreads"]), bots)


@pytest.fixture(scope="module")
def data_dir() -> Iterator[Path]:
    with tempfile.TemporaryDirectory(prefix="omb-records-parity-") as name:
        path = Path(name)
        _write_logs(path)
        yield path


LIMITS = [1, 2, 5, 1000]
DAY_RANGES = [("2026-11-01", "2026-11-30"), ("2026-10-15", "2026-11-15"), ("2000-01-01", "2000-01-01")]


@pytest.fixture(scope="module")
def node_answers(data_dir: Path) -> dict[str, Any]:
    return _ask_node(data_dir, VIEWS)


def _ask_node(data_dir: Path, views: list[dict[str, Any]]) -> dict[str, Any]:
    node, reason = node_24()
    if node is None:
        pytest.skip(reason)
    request = {
        "held": HELD, "redact": VALUES, "texts": TEXTS, "dates": DATES, "queries": QUERIES, "ranges": RANGES,
        "cells": CELLS, "dataDir": str(data_dir), "limits": LIMITS, "dayRanges": DAY_RANGES, "views": views,
    }  # fmt: skip
    with tempfile.TemporaryDirectory(prefix="omb-records-home-") as home:
        env = {"HOME": home, "OMB_DATA_DIR": home, "PATH": str(Path(node).parent)}
        if "TZ" in os.environ:
            env["TZ"] = os.environ["TZ"]
        result = subprocess.run(
            [node, "--experimental-strip-types", "--no-warnings", str(DRIVER)],
            input=json.dumps(request, ensure_ascii=True),
            capture_output=True, text=True, env=env, cwd=DRIVER.parent, timeout=300, check=False,
        )  # fmt: skip
    assert result.returncode == 0, result.stderr[-3000:]
    return cast(dict[str, Any], json.loads(result.stdout))


def _compare(name: str, inputs: list[Any], node: list[Any], python: list[Any]) -> None:
    wrong = [index for index, (left, right) in enumerate(zip(node, python, strict=True)) if left != right]
    lines = [f"{len(wrong)} of {len(inputs)} {name} differ"]
    for index in wrong[:6]:
        lines += [
            f"- input:  {inputs[index]!r:.300}",
            f"  node:   {node[index]!r:.300}",
            f"  python: {python[index]!r:.300}",
        ]
    assert not wrong, "\n".join(lines)


def test_redaction_of_values_matches(node_answers: dict[str, Any]) -> None:
    # The driver runs with the held secrets registered; the Python side is handed the same scrub.
    python = [js_json_dumps(redact_secrets(value, held)) or "undefined" for value in VALUES]
    _compare("values", VALUES, node_answers["redact"], python)


def test_redaction_of_text_matches(node_answers: dict[str, Any]) -> None:
    _compare("texts", TEXTS, node_answers["texts"], [redact_secrets_in_text(text, held) for text in TEXTS])


def test_dates_parse_alike(node_answers: dict[str, Any]) -> None:
    python = [None if math.isnan(value := js_date_parse(text)) else int(value) for text in DATES]
    _compare("dates", DATES, node_answers["dates"], python)


def test_queries_parse_alike(node_answers: dict[str, Any]) -> None:
    python = [[list(pair) for pair in parse_search(query).pairs] for query in QUERIES]
    _compare("queries", QUERIES, node_answers["queries"], python)


def test_report_ranges_alike(node_answers: dict[str, Any]) -> None:
    def iso(value: DateRange | None) -> list[str] | None:
        return [value.from_iso, value.to_iso] if value else None

    _compare("ranges", RANGES, node_answers["ranges"], [iso(parse_usage_range(*args)) for args in RANGES])


def test_csv_cells_alike(node_answers: dict[str, Any]) -> None:
    _compare("cells", CELLS, node_answers["cells"], [csv_cell(value) for value in CELLS])


def test_the_logs_are_read_alike(node_answers: dict[str, Any], data_dir: Path) -> None:
    _compare(
        "limits", LIMITS, node_answers["limits"], [js_json_dumps(read_decisions(data_dir, limit)) for limit in LIMITS]
    )
    python = []
    for start, end in DAY_RANGES:
        first, last = parse_usage_range(start, start), parse_usage_range(end, end)
        assert first and last
        window = DateRange(first.from_ms, last.to_ms)
        python.append(
            [
                js_json_dumps(read_decision_range(data_dir, window)),
                js_json_dumps(read_admin_activity_range(data_dir, window)),
            ]
        )
    _compare("day ranges", DAY_RANGES, node_answers["dayRanges"], python)


def test_each_readers_view_and_export_matches(node_answers: dict[str, Any], data_dir: Path) -> None:
    wide = DateRange(915148800000, 1893456000000)  # 1999-01-01 to 2030-01-01
    python: list[dict[str, str]] = []
    for view in VIEWS:
        visible = _facts(view["facts"])
        decisions = [decision_row(row, visible) for row in read_decision_range(data_dir, wide)]
        actions = [row for row in read_admin_activity_range(data_dir, wide) if admin_action_shown(row, visible)]
        try:
            entries_list = activity_entries(decisions, actions, view["what"], view["who"], held)
            entries: object = entries_list
            csv = activity_csv(entries_list)
        except TypeError:
            entries, csv = "throws TypeError", ""
        python.append({
            "decisions": cast(str, js_json_dumps([decision_row(row, visible) for row in read_decisions(data_dir, 10_000)])),
            "entries": cast(str, js_json_dumps(entries)),
            "activityCsv": csv,
            "decisionsCsv": decisions_csv(decisions, held),
            "shown": str(len(actions)),
        })  # fmt: skip
    _compare("views", VIEWS, node_answers["views"], python)


# U+A7CB lowers to U+0264 in Node, and in no Unicode table of Python's: the first case needs the actor's label lowered
# as Node lowers it, the second the `who` asked for.
@pytest.mark.parametrize(
    ("held_letter", "asked"), [("\ua7cb", "\u0264"), ("\u0264", "\ua7cb")], ids=["the-label", "the-filter"]
)
def test_who_ignores_case_as_node_does(held_letter: str, asked: str, tmp_path: Path) -> None:
    actor = f"{held_letter}@clinic.test"
    row = {"at": "2026-11-12T00:00:00.000Z", "category": "data", "action": "records.export",
           "actor": {"kind": "session", "label": "Phone", "email": actor}}  # fmt: skip
    path = tmp_path / "admin-activity" / "2026-11.ndjson"
    path.parent.mkdir()
    path.write_text(json.dumps(row) + "\n", "utf-8")
    view = {"facts": VISIBILITIES["everything"], "what": "all", "who": asked}
    theirs = _ask_node(tmp_path, [view])["views"][0]["entries"]
    assert [entry["who"] for entry in json.loads(theirs)] == [actor]
    wide = DateRange(915148800000, 1893456000000)  # 1999-01-01 to 2030-01-01
    actions = read_admin_activity_range(tmp_path, wide)
    assert js_json_dumps(activity_entries([], actions, "all", asked, held)) == theirs
