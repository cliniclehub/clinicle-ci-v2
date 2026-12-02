"""The admit port (automation/) and its comparison (shadow.compare_admit), on decisions written out by hand as the
server's recorders show them; tests/crosslang/test_admit_parity.py holds them to the server's."""

from __future__ import annotations

import copy
import json
import math
from typing import Any

import pytest

from clinicle_app.automation.app_events import matches_filter, merges
from clinicle_app.automation.waits import interval
from clinicle_app.automation.webhooks import unmatched_payload_field, values_at
from clinicle_app.core.jscompat import UNDEFINED
from clinicle_app.shadow import ADMIT_AT_ONCE, MalformedShadow, ShadowEndpoint, compare_admit

from .test_shadow import _call  # pyright: ignore[reportPrivateUsage]

NOW = 1_795_000_000_000


def _admitted() -> dict[str, Any]:
    return {
        "input": {
            "kind": "webhook", "now": NOW, "byPerson": False, "options": ["findRun", "pendingRuns", "emit"],
            "trigger": {"enabled": True, "bot": 1, "payloadFilter": {"action": "opened"}},
            "event": {"delivery": 1, "payload": {"action": " OPENED"}},
            "deliveries": [[2, 1]], "inFlight": [], "rate": [NOW - 60_000, NOW - 59_999],
        },
        "output": {
            "calls": [["botState", 1, "ready"], ["findRun", 1, None], ["pendingRuns", 0]],
            "admitted": 1, "rate": [NOW - 59_999, NOW],
        },
    }  # fmt: skip


def test_an_admission_the_port_makes_alike_matches() -> None:
    assert compare_admit(_admitted()) == ([], None)


@pytest.mark.parametrize(
    ("change", "part"),
    [
        (lambda show: show["output"].update(rate=[NOW - 60_000, NOW - 59_999, NOW]), "rate"),
        (lambda show: show["output"].update(admitted="new"), "result"),
        (lambda show: show["output"]["calls"].pop(), "calls"),
        (lambda show: show["output"]["calls"][1].__setitem__(2, 2), "calls"),
        (lambda show: show["input"]["event"].update(payload={"action": "closed"}), "calls"),
    ],
)
def test_what_the_server_did_otherwise_names_its_part(change: Any, part: str) -> None:
    show = copy.deepcopy(_admitted())
    change(show)
    assert compare_admit(show) == ([part], None)


def test_a_decision_the_server_failed_part_way_is_skipped_and_a_malformed_one_refused() -> None:
    show = _admitted()
    show["output"] = {"calls": [], "threw": "other", "rate": None}
    assert compare_admit(show) == ([], "thrown")
    with pytest.raises(MalformedShadow):
        compare_admit({"input": {"kind": "other"}, "output": {}})
    with pytest.raises(MalformedShadow):
        compare_admit({"input": {"kind": "webhook"}, "output": {"calls": []}})


def test_the_payload_is_walked_as_javascript_reads_it() -> None:
    payload = {"items": [{"state": "open"}, {"state": True}], "0": {"state": None}, "\u0660": {"state": "zero"}}
    assert values_at(payload, ["items", "1", "state"]) == [True]
    assert values_at(payload, ["items", "state"]) == ["open", True]
    assert values_at(payload, ["items", "9", "state"]) == []
    assert values_at(payload, ["items", "9"]) == [UNDEFINED]
    assert values_at([{"\u0660": 1}], ["\u0660"]) == [1]
    assert unmatched_payload_field({"items.1.state": "TRUE ", "0.state": "null"}, payload) is None
    assert unmatched_payload_field({"1": "x", "a": "y"}, {"a": "y"}) == "1"
    assert unmatched_payload_field({"count": "1e+21"}, {"count": 1e21}) is None


def test_an_app_event_filter_and_a_merge_are_read_as_javascript_reads_them() -> None:
    data = {"user": ["Ada", "ΣΊΣΥΦΟΣ"], "subject": 42, "text": "Ünïcode"}
    assert matches_filter("slack", {"from": " σίσυφος ", "subject": "4"}, data)
    assert not matches_filter("slack", {"text": '"subject": 42'}, data)
    assert matches_filter("slack", {"text": '"subject":42'}, data)
    assert matches_filter("gmail", {"from": "nobody"}, data)
    full = {"open": True, "events": 19, "tail": 47_000, "block": 998, "merged": True}
    assert merges(full) and not merges({**full, "block": 999}) and not merges({**full, "events": 20})
    assert not merges({**full, "open": False})


def test_a_page_wait_backs_off_to_its_cap_without_overflowing() -> None:
    assert interval("url_contains", 0) == 60_000 and interval("url_missing", 3) == 480_000
    assert interval("url_contains", 2_000) == 900_000 and interval("file_exists", 9) == 5_000
    assert math.isclose(interval("url_contains", 1.5), 60_000 * 2**1.5)


def _settled_wait() -> dict[str, Any]:
    wait = {
        "key": 1, "kind": "file_exists", "createdAt": NOW - 3_600_000, "expiresAt": NOW - 1_800_000,
        "nextCheckAt": NOW, "errors": 0, "followUp": True, "card": True,
    }  # fmt: skip
    return {
        "input": {"kind": "wait", "now": NOW, "waits": [wait], "verdicts": [[1, {"met": False}]]},
        "output": {
            "calls": [["save"], ["post", 1, "expired", False]],
            "waits": [{**wait, "ending": {"status": "expired", "hours": "1 hour"}}],
        },
    }  # fmt: skip


def test_an_expired_wait_says_its_hours_as_javascript_rounds_them() -> None:
    assert compare_admit(_settled_wait()) == ([], None)
    show = _settled_wait()
    show["input"]["waits"][0]["createdAt"] = NOW - 10_800_000
    show["output"]["waits"][0] = {**show["input"]["waits"][0], "ending": {"status": "expired", "hours": "2 hours"}}
    assert compare_admit(show) == (["waits"], None)
    show["output"]["waits"][0]["ending"]["hours"] = "3 hours"
    assert compare_admit(show) == ([], None)


def test_the_endpoint_compares_admit_off_the_loop_and_refuses_more_at_once() -> None:
    endpoint = ShadowEndpoint()
    good = json.dumps(_admitted()).encode()
    assert _call(endpoint, "admit", good) == (200, {"match": True, "differs": []})
    bad = _admitted()
    bad["output"]["rate"] = None
    assert _call(endpoint, "admit", json.dumps(bad).encode()) == (200, {"match": False, "differs": ["rate"]})
    thrown = _admitted()
    thrown["output"]["threw"] = "other"
    assert _call(endpoint, "admit", json.dumps(thrown).encode()) == (
        200,
        {"match": True, "differs": [], "skipped": "thrown"},
    )
    assert _call(endpoint, "admit", b"[]")[0] == 400
    assert endpoint.counts["admit"] == {"compared": 2, "differed": 1}
    taken = [endpoint._admitting.acquire(blocking=False) for _ in range(ADMIT_AT_ONCE)]  # pyright: ignore[reportPrivateUsage]
    try:
        assert all(taken)
        assert _call(endpoint, "admit", good) == (503, {"error": "busy"})
    finally:
        for _ in taken:
            endpoint._admitting.release()  # pyright: ignore[reportPrivateUsage]
