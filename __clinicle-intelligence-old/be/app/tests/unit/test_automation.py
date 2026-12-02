"""The automation reads' JavaScript meanings, and the host questions they ask."""

from __future__ import annotations

import asyncio
import json
from typing import cast

import httpx
import pytest

from clinicle_app.automation.views import (
    Seen,
    app_run_window,
    foreign_paths,
    list_runs,
    routine_for_viewer,
    routine_runs_for,
    routine_with_health,
    webhooks_body,
)
from clinicle_app.core.host import HostClient
from clinicle_app.core.jsvalues import JsTypeError
from clinicle_app.core.urlencoded import parse_search

NOW = 1_790_000_000_000
DAY = 86_400_000


def test_foreign_paths_are_the_three_first_another_computer_names_without_trailing_punctuation() -> None:
    texts = ["Open C:\\Users\\a\\b.txt, then /home/x/y.", "\\\\share\\docs\\z.csv; /Users/me/f", "/home/x/y"]
    assert foreign_paths(texts, "darwin") == ["C:\\Users\\a\\b.txt", "/home/x/y", "\\\\share\\docs\\z.csv"]
    assert foreign_paths(texts, "linux") == ["C:\\Users\\a\\b.txt", "\\\\share\\docs\\z.csv", "/Users/me/f"]
    assert foreign_paths(["x/home/no ~/Users/no file:///Users/no"], "win32") == []
    with pytest.raises(JsTypeError, match="not a function or its return value is not iterable"):
        foreign_paths([5], "darwin")
    with pytest.raises(JsTypeError, match=r"Cannot read properties of null \(reading 'matchAll'\)"):
        foreign_paths([None], "darwin")


def _run(index: int, status: str, at: int, **rest: object) -> dict[str, object]:
    return {"id": f"run-{index}", "routineId": "r", "status": status, "createdAt": at, "scheduledFor": at, **rest}


def test_health_counts_failures_since_the_last_success_and_the_weeks_outcomes() -> None:
    runs = [
        _run(1, "completed", NOW - 3 * DAY, finishedAt=NOW - 3 * DAY),
        _run(2, "failed", NOW - 2 * DAY, finishedAt=NOW - 2 * DAY),
        _run(3, "missed", NOW - DAY),
        _run(4, "failed", NOW - 8 * DAY, finishedAt=NOW - 8 * DAY),
        _run(5, "cancelled", NOW - DAY),
    ]
    routine = {"id": "r", "prompt": "Read /home/a", "runOn": "maus", "attachments": [], "warning": "stored"}
    shown = routine_with_health(routine, runs, NOW, "darwin")
    assert list(shown) == ["id", "prompt", "runOn", "attachments", "warning", "failureStreak", "weekRuns"]
    assert shown["failureStreak"] == 1 and shown["weekRuns"] == {"ok": 1, "total": 3}
    assert str(shown["warning"]).startswith("This routine names /home/a, which cannot exist on the macOS computer")
    assert routine_with_health({**routine, "runOn": "cloud"}, [], NOW, "darwin")["warning"] == "stored"


def test_runs_sort_newest_first_keeping_ties_in_order_whatever_their_types() -> None:
    runs = [_run(1, "completed", 5), _run(2, "completed", 7), _run(3, "completed", 5), _run(4, "completed", 6)]
    assert [run["id"] for run in list_runs(runs)] == ["run-2", "run-4", "run-1", "run-3"]
    odd = [*runs, {**_run(5, "completed", 0), "scheduledFor": "6"}]
    assert [run["id"] for run in list_runs(odd)] == ["run-2", "run-4", "run-5", "run-1", "run-3"]
    assert [run["id"] for run in list_runs(runs, 6, 7)] == ["run-2", "run-4"]
    with pytest.raises(JsTypeError, match="Cannot convert object to primitive value"):
        list_runs([*runs, {**_run(6, "completed", 0), "scheduledFor": {"toString": "x"}}])


def test_the_app_window_keeps_unfinished_and_unseen_problems_and_each_automations_newest() -> None:
    newest = [_run(index, "completed", 100 - index) for index in range(8)]
    newest += [_run(8, "failed", 50), _run(9, "failed", 40, seenAt=1), _run(10, "queued", 30)]
    assert [run["id"] for run in app_run_window(newest, 99)] == [f"run-{index}" for index in (0, 1, 2, 3, 4, 8, 10)]


@pytest.mark.parametrize(
    ("query", "count"),
    [("", 3), ("since=", 3), ("thread=", 3), ("thread=t-1", 1), ("from=2&to=2", 1), ("since=abc", 3), ("from=1e0", 2)],
)
def test_the_query_picks_runs_as_url_search_params_and_number_read_it(query: str, count: int) -> None:
    runs = [_run(1, "completed", 3, threadId="t-1"), _run(2, "completed", 2), _run(3, "completed", 0)]
    assert len(routine_runs_for(runs, parse_search(query))) == count


def test_a_routine_loses_only_the_threads_hidden_from_a_reader_whose_threads_are_filtered() -> None:
    routine: dict[str, object] = {"id": "r", "sourceThreadId": "hidden", "resultsThreadId": "open"}
    assert routine_for_viewer(routine, Seen(False, True, frozenset({"hidden"}))) == {
        "id": "r",
        "resultsThreadId": "open",
    }
    assert routine_for_viewer(routine, Seen(False, False, frozenset({"hidden"}))) is routine


def test_attempts_follow_their_webhook_unless_the_reader_sees_everything() -> None:
    hooks = [{"id": "w-1"}, {"id": "w-2"}]
    attempts = [{"webhookId": "w-1"}, {"webhookId": "w-2"}, {"webhookId": 1}]
    body = webhooks_body(hooks, attempts, {"available": True}, Seen(False, False, frozenset()), [True, False])
    assert body == {"webhooks": [{"id": "w-1"}], "attempts": [{"webhookId": "w-1"}], "ingress": {"available": True}}
    everything = webhooks_body(hooks, attempts, {}, Seen(True, False, frozenset()), [True, False])
    assert len(cast(list[object], everything["attempts"])) == 3


def test_the_host_client_asks_for_the_state_and_chooses_nothing() -> None:
    asked: list[tuple[str, object]] = []

    def answer(request: httpx.Request) -> httpx.Response:
        asked.append((request.url.path, json.loads(request.content)))
        return httpx.Response(200, json={"now": NOW, "routines": [], "runs": []})

    async def scenario() -> None:
        client = HostClient("/unused.sock", bytes(32), network=httpx.MockTransport(answer))
        try:
            assert await client.auto_state("rid-1") == {"now": NOW, "routines": [], "runs": []}
        finally:
            await client.aclose()

    asyncio.run(scenario())
    assert asked == [("/v1/auto-state", {})]
