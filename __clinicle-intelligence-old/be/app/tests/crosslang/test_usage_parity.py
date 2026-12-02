"""The Python usage code against the Node server's own (usage_driver.ts), over the same inputs, byte for byte: reading
the ledger, the months a range spans, trigger keys and labels, the operator's prices, grouping and totals for every
groupBy, the CSV export, and a reader's narrowed rows, with the facts Node's visibilityFacts gives for the question
the Python app asks."""

from __future__ import annotations

import json
import os
import subprocess
import tempfile
from collections.abc import Callable, Iterator
from pathlib import Path
from typing import Any, cast

import pytest

from clinicle_app.core.host import visibility_from, visibility_question
from clinicle_app.core.jscompat import js_json_dumps, js_json_loads
from clinicle_app.records.common import parse_usage_range
from clinicle_app.records.views import JsTypeError, usage_row
from clinicle_app.usage.ledger import months_between, read_usage
from clinicle_app.usage.prices import billable_for, price_for
from clinicle_app.usage.routes import usage_ask
from clinicle_app.usage.summary import USAGE_GROUPINGS, summarize_usage, trigger_key, trigger_label, usage_csv

from ..contract.launcher import node_24

pytestmark = pytest.mark.crosslang

DRIVER = Path(__file__).with_name("usage_driver.ts")
DROP = object()


def _row(at: str, **changes: object) -> dict[str, object]:
    row: dict[str, object] = {
        "at": at, "botId": "b-1", "botName": "Ada", "threadId": "t-1", "instanceId": "i-1", "driverKind": "claude",
        "model": "m-1", "input": 100, "output": 50, "costUsd": 0.01, "costSource": "reported",
        "trigger": {"kind": "owner"},
    }  # fmt: skip
    for key, value in changes.items():
        if value is DROP:
            row.pop(key, None)
        else:
            row[key] = value
    return row


ROUTINE = {"kind": "routine", "routineId": "r-1", "label": "Nightly", "email": "carol@x.test"}
SEPTEMBER = [
    _row("2026-09-01T00:00:00.000Z", cachedInput=20, section="Sales", turnId="turn-0"),
    _row(
        "2026-09-02T10:00:00.000Z",
        trigger={"kind": "user", "email": "Bob@Example.COM", "label": "Bob"},
        costUsd=None,
        input=1.9,
        output=-5,
    ),
    _row("2026-09-03T10:00:00.000Z", trigger=ROUTINE, costUsd=0.2, costSource="estimated", botId="b-2", botName=""),
    _row(
        "2026-09-04T10:00:00.000Z",
        trigger={"kind": "routine", "routineId": "r-secret", "label": "Private stuff"},
        threadId="t-hidden",
        botId="b-own",
        botName="Own",
        section="HR",
    ),
    _row(
        "2026-09-05T10:00:00.000Z",
        trigger={"kind": "bot", "botId": "b-1", "email": "dan@x.test"},
        threadId="t-hidden",
        parent={"threadId": "t-1", "turnId": "turn-0"},
        turnId="turn-1",
        section="Ops",
    ),
    _row(
        "2026-09-06T10:00:00.000Z",
        trigger={"kind": "helper", "botId": "b-1", "job": "title"},
        botId="b-gone",
        botName="Gone",
        threadId="t-hidden",
        costUsd=0.03,
        costSource="estimated",
    ),
    _row("2026-09-07T10:00:00.000Z", trigger={"kind": "user", "label": "Guest"}, model="m-2"),
    _row("2026-09-08T10:00:00.000Z", trigger={"kind": "user"}),
    _row("2026-09-09T10:00:00.000Z", trigger={"kind": "user", "email": "", "label": "X"}, costUsd=1e-7),
    _row("2026-09-10T10:00:00.000Z", trigger={"kind": "weird", "email": "eve@x.test"}, costUsd=-1),
    _row("2026-09-11T10:00:00.000Z", costUsd="0.5", cachedInput="5", input=1e20, output=12345678901234567),
    _row("2026-09-12T10:00:00.000Z", driverKind=DROP, model="m-2", section=None),
    _row("2026-09-13T10:00:00.000Z", section=5, botName=0, costUsd=0),
    _row("2026-09-14T10:00:00.000Z", botName={"x": 1}, threadId=DROP, trigger={"kind": "routine", "routineId": "r-1"}),
    _row("2026-09-15T10:00:00.000Z", threadId=42, botId="b-own", trigger={"kind": "helper"}),
    _row("2026-09-16T10:00:00.000Z", threadId=None, trigger={"kind": "routine", "label": "No id", "routineId": 7}),
    _row(
        "2026-09-17T12:00:00+02:00",
        trigger={"kind": "user", "email": "\u00c0NNA@X.TEST"},
        botName="Zo\u00eb \U0001f680",
    ),
    _row("2026-09-18T10:00:00", trigger={"kind": "user", "email": "\u03a3\u0391\u03a3@X.TEST"}),
    _row(
        "2026-09-30T23:59:59.999Z",
        botName="=SUM(A1)",
        section="-1",
        trigger={"kind": "user", "email": "@x.test", "label": "+cmd"},
    ),
    _row("2026-09", botName='Ada, "the" bot\nnext', threadId="t,2", model="m\r1"),
    _row("2026-10-02T00:00:00.000Z", trigger={"kind": "routine", "routineId": "private", "label": "Whatever"}),
    _row("2026-09-20T10:00:00.000Z", trigger={"kind": "routine", "routineId": "", "label": ""}, driverKind="codex"),
    _row(
        "2026-09-21T10:00:00.000Z",
        costUsd=2.5,
        costSource="other",
        input=3,
        output=4,
        cachedInput=9,
        model="m-3",
        driverKind="codex",
    ),
    {**_row("2026-09-22T10:00:00.000Z"), "__proto__": {"x": 1}, "2": "index"},
]
OCTOBER = [
    _row("2026-10-05T10:00:00.000Z", costUsd=0.05, trigger={"kind": "user", "email": "bob@example.com"}),
    _row("2026-10-06T10:00:00.000Z", costUsd=0.05, trigger={"kind": "user", "email": "BOB@example.com"}, botId="b-2"),
    _row("2026-10-31T23:59:59.999Z", costUsd=None, input=0, output=0),
]
# A row whose person is a number: grouping by person throws in Node's handler.
NOVEMBER = [
    _row("2026-11-02T10:00:00.000Z", trigger={"kind": "user", "email": 5}),
    _row("2026-11-03T10:00:00.000Z", trigger={"kind": "user", "label": 7}),
]
NOT_ROWS = [
    "", "{broken", '{"at":"2026-10-07T00:00:00.000Z"}', "[1,2]", "null",
    json.dumps({**_row("2026-10-08T00:00:00.000Z"), "trigger": {"kind": 5}}),
    json.dumps({**_row("2026-10-08T00:00:00.000Z"), "trigger": ["owner"]}),
    json.dumps({**_row("2026-10-08T00:00:00.000Z"), "input": "100"}),
    json.dumps({**_row("2026-10-08T00:00:00.000Z"), "botId": 5}),
    json.dumps({**_row("nonsense")}),
]  # fmt: skip


def _lines(rows: list[dict[str, object]]) -> str:
    return "".join(json.dumps(row, ensure_ascii=False) + "\n" for row in rows)


def _write_ledger(data_dir: Path) -> None:
    usage = data_dir / "usage"
    usage.mkdir(parents=True)
    (usage / "2026-08.jsonl").mkdir()  # a folder where a month file would be: read as no rows
    (usage / "2026-09.jsonl").write_text(_lines(SEPTEMBER), "utf-8")
    october = "\ufeff" + _lines(OCTOBER[:1]) + "\n".join(NOT_ROWS) + "\n" + _lines(OCTOBER[1:]).replace("\n", "\r\n")
    big = '{"at":"2026-10-09T00:00:00.000Z","botId":"b-1","model":"m-1","input":1e400,"output":2,"trigger":{"kind":"owner"}}'
    (usage / "2026-10.jsonl").write_bytes(
        october.encode() + big.encode() + b'\n{"at":"2026-10-10T00:00:00.000Z","bad":"\xff"}\n'
        + _lines([_row("2026-10-11T00:00:00.000Z", botName="caf\xe9")]).encode("latin-1", "replace")
    )  # fmt: skip
    (usage / "2026-11.jsonl").write_text(_lines(NOVEMBER), "utf-8")


PRICES: dict[str, dict[str, object]] = {
    "full": {
        "claude/m-1": {"inputPerMillion": 3, "outputPerMillion": 15, "cachedInputPerMillion": 0.3},
        "m-2": {"inputPerMillion": 1, "outputPerMillion": 2},
        "default": {"inputPerMillion": 0.5, "outputPerMillion": 1.5},
    },
    "partial": {"m-1": {"inputPerMillion": 10, "outputPerMillion": 30}},
    "free": {"default": {"inputPerMillion": 0, "outputPerMillion": 0, "cachedInputPerMillion": 0}},
    "odd keys": {"undefined/m-1": {"inputPerMillion": 7, "outputPerMillion": 7}, "5": {"inputPerMillion": 1e6,
                 "outputPerMillion": 1e6}, "codex/m-3": {"inputPerMillion": 0.1, "outputPerMillion": 0.7}},
}  # fmt: skip
TURNS: list[dict[str, object]] = [
    {"driverKind": "claude", "model": "m-1", "input": 1000, "output": 500, "cachedInput": 200},
    {"driverKind": "claude", "model": "m-1", "input": 1000, "output": 500, "cachedInput": 5000},
    {"driverKind": "codex", "model": "m-1", "input": 1, "output": 1},
    {"driverKind": "codex", "model": "m-2", "input": -5, "output": 2.5, "cachedInput": -1},
    {"driverKind": "x", "model": "m-9", "input": 123456789, "output": 987654321},
    {"model": "m-1", "input": 10, "output": 10},
    {"driverKind": "codex", "model": 5, "input": 10, "output": "10"},
    {"driverKind": "codex", "model": "m-3", "input": 1e20, "output": 0.1, "cachedInput": 3.3},
    {"driverKind": "claude", "model": "m-1", "input": 0.1, "output": 0.2, "cachedInput": 0.1},
]
TRIGGERS: list[dict[str, object]] = [
    {"kind": "owner"}, {"kind": "helper", "job": "x"}, {"kind": "bot"}, {"kind": "other", "label": "x"},
    {"kind": "user", "email": "A@B.C"}, {"kind": "user", "label": "Mixed Case"}, {"kind": "user"},
    {"kind": "user", "email": None, "label": "L"}, {"kind": "user", "email": "", "label": "L"},
    {"kind": "user", "email": 5}, {"kind": "user", "label": 7}, {"kind": "user", "email": None, "label": None},
    {"kind": "user", "email": ["A"]}, {"kind": "user", "email": True}, {"kind": "user", "email": {"a": 1}},
    {"kind": "user", "email": "\u0130STANBUL \u03a3\u039f\u03a3 \u00df \u01c5"},
    {"kind": "routine"}, {"kind": "routine", "routineId": "r-1"}, {"kind": "routine", "label": "Only label"},
    {"kind": "routine", "routineId": "private", "label": "x"}, {"kind": "routine", "routineId": 7, "label": None},
    {"kind": "routine", "routineId": None, "label": ["a", "b"]}, {"kind": "routine", "routineId": "", "label": ""},
    {"kind": "routine", "routineId": {"x": 1}}, {"kind": "routine", "label": 1.5e300},
]  # fmt: skip
MONTHS: list[tuple[int, int]] = [
    (1788220800000, 1793404800000), (1764547200000, 1772323199999), (1790000000000, 1780000000000),
    (1790812800000, 1790812800000), (1790812800000, 1793491199999), (-2208988800000, -2203891200000),
]  # fmt: skip
READS = [
    ("2026-09-01", "2026-10-31"), ("2026-08-15", "2026-11-30"), ("2026-09-15", "2026-09-15"),
    ("2026-10-01", "2026-10-01"), ("2025-12-01", "2026-01-31"),
]  # fmt: skip
RANGES = [("2026-09-01", "2026-10-31"), ("2026-08-15", "2026-11-30")]
WORLDS: dict[str, dict[str, Any]] = {
    "owner": {"filtersThreads": False, "hiddenThreads": [], "oddHidden": True, "bots": {}, "routines": {}},
    "team, all seen": {
        "filtersThreads": True, "hiddenThreads": [], "oddHidden": False,
        "bots": {bot: {"exists": True, "visible": True} for bot in ("b-1", "b-2", "b-own", "b-gone")},
        "routines": {routine: {"exists": True, "visible": True} for routine in ("r-1", "r-secret", "private")},
    },
    "member": {
        "filtersThreads": True, "hiddenThreads": ["t-hidden"], "oddHidden": True,
        "bots": {"b-1": {"exists": True, "visible": True}, "b-2": {"exists": True, "visible": True},
                 "b-own": {"exists": True, "visible": False}},
        "routines": {"r-1": {"exists": True, "visible": True}, "r-secret": {"exists": True, "visible": False}},
    },
    "another member": {
        "filtersThreads": True, "hiddenThreads": ["t-1"], "oddHidden": False,
        "bots": {"b-1": {"exists": True, "visible": True}, "b-2": {"exists": True, "visible": False},
                 "b-gone": {"exists": False, "visible": False}},
        "routines": {"r-1": {"exists": True, "visible": False}, "r-secret": {"exists": False, "visible": False}},
    },
}  # fmt: skip


def _json_row(row: dict[str, object]) -> dict[str, object]:
    """A row as the app reads it from the ledger."""
    return cast(dict[str, object], js_json_loads(json.dumps(row)))


SINGLES: list[tuple[dict[str, object], str, str | None]] = [
    (_json_row(row), group_by, prices)
    for row in [*SEPTEMBER, *OCTOBER, *NOVEMBER]
    for group_by in USAGE_GROUPINGS
    for prices in (None, "full")
]


def _range(days: tuple[str, str]) -> Any:
    found = parse_usage_range(days[0], days[1])
    assert found is not None
    return found


@pytest.fixture(scope="module")
def data_dir() -> Iterator[Path]:
    with tempfile.TemporaryDirectory(prefix="omb-usage-parity-") as name:
        path = Path(name)
        _write_ledger(path)
        yield path


def _views(data_dir: Path) -> list[dict[str, Any]]:
    views: list[dict[str, Any]] = []
    for world_name, world in WORLDS.items():
        for days in RANGES:
            ask = usage_ask(read_usage(data_dir, _range(days)))
            question, _ = visibility_question(
                *(cast(list[Any], ask[name]) for name in ("threads", "bots", "routines", "odd"))
            )
            for group_by in USAGE_GROUPINGS:
                for prices in (None, "full"):
                    views.append({"name": world_name, "world": world, "ask": question, "range": days, "groupBy": group_by,
                                  "prices": prices})  # fmt: skip
    return views


@pytest.fixture(scope="module")
def node_answers(data_dir: Path) -> dict[str, Any]:
    node, reason = node_24()
    if node is None:
        pytest.skip(reason)
    request = {
        "dataDir": str(data_dir),
        "reads": READS,
        "months": MONTHS,
        "triggers": TRIGGERS,
        "prices": [[turn, prices] for turn in TURNS for prices in PRICES.values()],
        "singles": [[row, group_by, PRICES[prices] if prices else None] for row, group_by, prices in SINGLES],
        "views": [{**view, "prices": PRICES[view["prices"]] if view["prices"] else None} for view in _views(data_dir)],
    }
    with tempfile.TemporaryDirectory(prefix="omb-usage-home-") as home:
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


def _outcome(run: Callable[..., object], *args: object) -> str:
    try:
        return js_json_dumps(run(*args)) or "undefined"
    except JsTypeError as error:
        return f"throws TypeError: {error}"


def _compare(name: str, inputs: list[Any], node: list[Any], python: list[Any]) -> None:
    wrong = [index for index, (left, right) in enumerate(zip(node, python, strict=True)) if left != right]
    lines = [f"{len(wrong)} of {len(inputs)} {name} differ"]
    for index in wrong[:6]:
        lines += [
            f"- input:  {inputs[index]!r:.300}",
            f"  node:   {node[index]!r:.600}",
            f"  python: {python[index]!r:.600}",
        ]
    assert not wrong, "\n".join(lines)


def test_the_ledger_is_read_alike(node_answers: dict[str, Any], data_dir: Path) -> None:
    python = [js_json_dumps(read_usage(data_dir, _range(days))) for days in READS]
    _compare("ledger reads", READS, node_answers["reads"], python)
    assert any(len(cast(list[object], json.loads(text))) > 20 for text in node_answers["reads"]), "the corpus was read"


def test_ranges_span_the_same_months(node_answers: dict[str, Any]) -> None:
    _compare("month spans", MONTHS, node_answers["months"], [months_between(start, end) for start, end in MONTHS])


def test_trigger_keys_and_labels_alike(node_answers: dict[str, Any]) -> None:
    python = [[_outcome(trigger_key, t), _outcome(trigger_label, t)] for t in map(_json_row, TRIGGERS)]
    _compare("triggers", TRIGGERS, node_answers["triggers"], python)


def test_prices_and_billable_amounts_alike(node_answers: dict[str, Any]) -> None:
    cases = [(_json_row(turn), prices) for turn in TURNS for prices in PRICES.values()]
    python = [[_outcome(price_for, turn, prices), _outcome(billable_for, turn, prices)] for turn, prices in cases]
    _compare("prices", cases, node_answers["prices"], python)


def test_each_row_groups_and_exports_alike(node_answers: dict[str, Any]) -> None:
    python = [
        [
            _outcome(summarize_usage, [row], group_by, PRICES[prices] if prices else None),
            _outcome(usage_csv, [row], PRICES[prices] if prices else None),
        ]
        for row, group_by, prices in SINGLES
    ]
    _compare("single rows", SINGLES, node_answers["singles"], python)


def test_each_readers_report_matches(node_answers: dict[str, Any], data_dir: Path) -> None:
    views = _views(data_dir)
    python: list[dict[str, Any]] = []
    for view, node in zip(views, node_answers["views"], strict=True):
        raw = read_usage(data_dir, _range(view["range"]))
        ask = usage_ask(raw)
        _, odd = visibility_question(*(cast(list[Any], ask[name]) for name in ("threads", "bots", "routines", "odd")))
        # The view Python builds from what Node's visibilityFacts answered for Python's own question.
        visible = visibility_from(cast(dict[str, object], node["facts"]), odd)
        rows = [usage_row(row, visible) for row in raw]
        prices = PRICES[view["prices"]] if view["prices"] else None
        python.append(
            {
                "facts": node["facts"],
                "rows": js_json_dumps(rows),
                "summary": _outcome(summarize_usage, rows, view["groupBy"], prices),
                "csv": _outcome(usage_csv, rows, prices),
            }
        )
    labels = [f"{view['name']} {view['range']} {view['groupBy']} {view['prices']}" for view in views]
    _compare("reader views", labels, node_answers["views"], python)
    narrowed = [view for view in node_answers["views"] if '"threadId":""' in view["rows"]]
    assert narrowed, "some views narrow rows"
    assert any(view["summary"].startswith("throws") for view in node_answers["views"]), "a view throws as Node's does"
