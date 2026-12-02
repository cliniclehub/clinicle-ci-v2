"""The routine scheduler's port (routines/scheduler.py) and its comparison (shadow.compare_tick), on decisions written
out by hand as routine-tick-shadow.ts shows them; tests/crosslang/test_tick_parity.py holds them to the server's."""

from __future__ import annotations

import copy
import json
import math
from typing import Any, cast

import pytest

from clinicle_app.routines.scheduler import Span, rows_differ, same_value
from clinicle_app.shadow import TICK_AT_ONCE, MalformedShadow, ShadowEndpoint, compare_tick

from .test_shadow import _call  # pyright: ignore[reportPrivateUsage]

NOW = 1_795_000_000_000
ROUTINE: dict[str, Any] = {
    "key": 0, "bot": 0, "enabled": True, "target": "bot", "nextRunAt": NOW, "schedule": {"type": "once", "at": NOW},
    "updatedAt": NOW - 1_000, "prompt": "set", "runOn": "maus",
}  # fmt: skip


def _once_due() -> dict[str, Any]:
    """A one-time routine due now with its bot ready: one run made, the routine switched off, the run started; then
    the tick goes on after the start, to its end."""
    started = {
        "key": 0, "rid": 0, "bot": 0, "status": "running", "target": "bot", "scheduledFor": NOW, "manual": False,
        "createdAt": NOW + 1, "triggerSource": "schedule", "runOn": "maus", "prompt": "set", "thread": True,
        "startedAt": NOW + 2,
    }  # fmt: skip
    segment = {
        "clock": [NOW, NOW + 3], "zone": "UTC", "offsetMs": 0, "closing": False, "unreadable": False, "launch": "none",
        "checking": {"routines": [], "runs": []}, "nextRun": 0,
    }  # fmt: skip
    return {
        "input": {
            "fn": "tick", "now": NOW, "bootedAt": NOW - 600_000, "options": ["emit", "onRunChanged"],
            "segments": [
                {**segment, "at": {"phase": "start"}, "routines": {"rows": [copy.deepcopy(ROUTINE)]},
                 "runs": {"rows": []}},
                {**segment, "at": {"phase": "dispatch", "ids": [0], "next": 1}, "nextRun": 1,
                 "routines": {"rows": []}, "runs": {"rows": []}},
            ],
        },
        "output": {
            "segments": [
                {
                    "calls": [["target", 0, "ready"], ["target", 0, "ready"], ["save"], ["routine", 0], ["run", 0],
                              ["changed", 0], ["target", 0, "ready"], ["task", 0, 0, True], ["save"], ["run", 0],
                              ["changed", 0]],
                    "routines": {"rows": [{**ROUTINE, "nextRunAt": None, "enabled": False, "updatedAt": NOW}]},
                    "runs": {"rows": [started], "order": [0]}, "launch": "none",
                    "pause": {"why": "turn", "runOn": "maus", "trigger": "schedule",
                              "next": {"phase": "dispatch", "ids": [0], "next": 1}},
                },
                {"calls": [], "routines": {"rows": []}, "runs": {"rows": []}, "launch": "none", "pause": None},
            ],
        },
    }  # fmt: skip


def test_a_decision_the_port_makes_alike_matches() -> None:
    assert compare_tick(_once_due()) == ([], None)


@pytest.mark.parametrize(
    ("change", "part"),
    [
        (
            lambda shown: shown["output"]["segments"][0]["calls"].pop(),
            "calls",
        ),  # a call the port makes and Node did not
        (lambda shown: shown["output"]["segments"][0]["calls"].insert(2, ["save"]), "calls"),
        (lambda shown: shown["output"]["segments"][0]["runs"]["rows"][0].update(status="queued"), "runs"),
        (
            lambda shown: shown["output"]["segments"][0]["runs"]["rows"][0].update(startedAt=NOW + 4),
            "runs",
        ),  # outside the clock
        (lambda shown: shown["output"]["segments"][0]["routines"]["rows"][0].update(updatedAt=NOW + 1), "routines"),
        (lambda shown: shown["output"]["segments"][0]["pause"].update(why="goal"), "pause"),
        (lambda shown: shown["output"]["segments"][1].update(launch="same"), "launch"),
    ],
)
def test_what_the_server_did_otherwise_names_its_part(change: Any, part: str) -> None:
    shown = _once_due()
    change(shown)
    assert compare_tick(shown) == ([part], None)


def test_a_clock_read_agrees_with_any_instant_the_segment_spans() -> None:
    assert same_value(Span(NOW, NOW + 3), NOW + 3) and not same_value(Span(NOW, NOW + 3), NOW + 4)
    assert not same_value(Span(NOW, NOW + 3), True) and not same_value(True, 1) and same_value(1, 1.0)


def test_a_value_agrees_only_with_the_same_javascript_value_of_its_type() -> None:
    assert (
        same_value(1, 1.0)
        and same_value(-0.0, 0)
        and same_value([1, {"a": True, "b": None}], [1.0, {"a": True, "b": None}])
    )
    for ours, theirs in [
        (True, 1), (1, True), (False, 0), (0, False), (None, 0), ("1", 1),
        (math.nan, None), (math.inf, None), (-math.inf, None), (math.nan, math.nan), ({"at": math.nan}, {"at": None}),
        ([True], [1]), ([1], [1, 2]), ({"a": 1}, {"a": True}), ({"a": 1, "b": 2}, {"b": 2, "a": 1}),
        (Span(NOW, NOW + 3), True),
    ]:  # fmt: skip
        assert not same_value(ours, theirs), (ours, theirs)


def test_rows_pythons_equality_takes_for_the_same_differ_where_javascript_would() -> None:
    row: dict[str, Any] = {"key": 0, "enabled": True, "schedule": {"type": "daily", "weekdays": [1, 2]}, "nextRunAt": 5}
    changes = [
        ("enabled", 1),
        ("schedule", {"weekdays": [1, 2], "type": "daily"}),
        ("schedule", {"type": "daily", "weekdays": [True, 2]}),
    ]
    for field, value in changes:
        theirs = {**row, field: value}
        assert row == theirs
        assert rows_differ([row], {0: theirs}, [0], _key), field
    assert not rows_differ([dict(row)], {0: row}, [0], _key)
    assert not rows_differ([row], {0: {**row, "nextRunAt": 5.0}}, [0], _key)


def _key(row: dict[str, object]) -> int:
    return cast(int, row["key"])


def test_the_same_rows_in_another_order_differ() -> None:
    first, second = {"key": 0, "enabled": True}, {"key": 1, "enabled": False}
    assert not rows_differ([first, second], {0: first, 1: second}, [0, 1], _key)
    assert rows_differ([second, first], {0: first, 1: second}, [0, 1], _key)


def _startup(
    *, skip: bool, given: bool, launch: str, done_launch: str, calls: list[object], returned: bool
) -> dict[str, Any]:
    """A startup decision over no routines and no runs, as routine-tick-shadow.ts shows one."""
    segment = {
        "at": {"phase": "startup"}, "clock": [NOW, NOW], "zone": "UTC", "offsetMs": 0, "closing": False,
        "unreadable": False, "launch": launch, "checking": {"routines": [], "runs": []}, "nextRun": 0,
        "routines": {"rows": []}, "runs": {"rows": []},
    }  # fmt: skip
    return {
        "input": {
            "fn": "startup", "now": NOW, "bootedAt": NOW, "options": ["emit", "onRunChanged"],
            "startup": {"skip": skip, "given": given}, "segments": [segment],
        },
        "output": {
            "segments": [
                {"calls": calls, "routines": {"rows": []}, "runs": {"rows": []}, "launch": done_launch, "pause": None}
            ],
            "returned": returned,
        },
    }  # fmt: skip


def test_what_the_startup_runs_returned_is_compared() -> None:
    skipped = {"skip": True, "given": False, "launch": "none", "done_launch": "none", "calls": []}
    assert compare_tick(_startup(**skipped, returned=True)) == ([], None)
    assert compare_tick(_startup(**skipped, returned=False)) == (["returned"], None)
    # A launch id given and not yet saved: saved, nothing to start, and true.
    given = {"skip": False, "given": True, "launch": "other", "calls": [["save"]], "returned": True}
    assert compare_tick(_startup(**given, done_launch="same")) == ([], None)
    assert compare_tick(_startup(**given, done_launch="other")) == (["launch"], None)


@pytest.mark.parametrize(
    ("table", "field", "value"),
    [("routines", "enabled", 0), ("runs", "manual", 0), ("runs", "thread", 1), ("runs", "scheduledFor", True)],
)
def test_the_server_showing_a_number_for_a_bool_or_a_bool_for_a_number_differs(
    table: str, field: str, value: object
) -> None:
    shown = _once_due()
    shown["output"]["segments"][0][table]["rows"][0][field] = value
    assert compare_tick(shown) == ([table], None)


def test_what_the_port_cannot_know_is_skipped_with_its_reason() -> None:
    assert compare_tick({**_once_due(), "output": {"segments": [], "threw": True}}) == ([], "thrown")
    assert compare_tick({**_once_due(), "output": {"segments": [], "detached": True}}) == ([], "detached")
    daily = _once_due()
    routine = daily["input"]["segments"][0]["routines"]["rows"][0]
    routine["schedule"] = {"type": "daily", "time": "09:00", "weekdays": [0, 1, 2, 3, 4, 5, 6]}
    daily["input"]["segments"][0]["zone"] = None  # a TZ Intl does not resolve: a daily time cannot be known
    assert compare_tick(daily) == ([], "zone")


@pytest.mark.parametrize(
    "broken",
    [
        {"input": {"fn": "tick", "bootedAt": 0, "segments": [{}]}, "output": {"segments": []}},
        {"input": {"fn": "sometimes", "bootedAt": 0, "segments": []}, "output": {"segments": []}},
        {"input": {"fn": "tick", "bootedAt": 0, "segments": [{"at": {}}]}, "output": {"segments": [{}]}},
    ],
)
def test_a_decision_the_server_would_not_send_is_refused(broken: dict[str, Any]) -> None:
    with pytest.raises(MalformedShadow):
        compare_tick(broken)


def test_the_endpoint_compares_ticks_in_their_slots_and_refuses_one_more_as_busy() -> None:
    endpoint = ShadowEndpoint()
    good = json.dumps(_once_due()).encode()
    assert _call(endpoint, "tick", good) == (200, {"match": True, "differs": []})
    bad = _once_due()
    bad["output"]["segments"][0]["runs"]["rows"][0]["status"] = "queued"
    assert _call(endpoint, "tick", json.dumps(bad).encode()) == (200, {"match": False, "differs": ["runs"]})
    skipped = {**_once_due(), "output": {"segments": [], "threw": True}}
    assert _call(endpoint, "tick", json.dumps(skipped).encode()) == (
        200, {"match": True, "differs": [], "skipped": "thrown"},
    )  # fmt: skip
    assert _call(endpoint, "tick", b"[]")[0] == 400
    taken = [endpoint._ticking.acquire(blocking=False) for _ in range(TICK_AT_ONCE)]  # pyright: ignore[reportPrivateUsage]
    assert all(taken)
    try:
        assert _call(endpoint, "tick", good) == (503, {"error": "busy"})
    finally:
        for _ in taken:
            endpoint._ticking.release()  # pyright: ignore[reportPrivateUsage]
    assert _call(endpoint, "tick", good, gone=True) == (503, {"error": "the server stopped waiting"})
    assert endpoint.counts["tick"] == {"compared": 2, "differed": 1}
    assert copy.deepcopy(_once_due()) == _once_due(), "the comparison changes nothing it is shown"
