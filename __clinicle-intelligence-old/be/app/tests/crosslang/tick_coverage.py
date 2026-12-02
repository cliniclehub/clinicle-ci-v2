"""What a set of shown scheduler decisions (tick_driver.ts, or the server's shadow) exercised, read from what the
server showed: the decision kinds, where segments paused, the runs they made and how, the waits, stops, deferrals,
checks, recoveries and evictions, by schedule type. test_tick_parity.py asserts each is there."""

from __future__ import annotations

from collections import Counter
from typing import Any, cast

HOUR = 3_600_000
CATCH_UP = 12 * HOUR


def _rows(
    base: dict[int, Any], order: list[int], shown: dict[str, Any], whole: bool
) -> tuple[dict[int, Any], list[int]]:
    if whole:
        return {row["key"]: row for row in shown["rows"]}, [row["key"] for row in shown["rows"]]
    merged = dict(base)
    for row in shown["rows"]:
        merged[row["key"]] = row
    new_order = shown.get("order", order)
    return {key: merged[key] for key in new_order}, new_order


def coverage(shows: list[dict[str, Any]]) -> Counter[str]:
    seen: Counter[str] = Counter()
    for show in shows:
        fields, answer = show["input"], show["output"]
        seen[f"fn:{fields['fn']}"] += 1
        if answer.get("threw") or answer.get("detached"):
            continue
        now = fields.get("now")
        routines: dict[int, Any] = {}
        runs: dict[int, Any] = {}
        routine_order: list[int] = []
        run_order: list[int] = []
        for index, (shown, done) in enumerate(zip(fields["segments"], answer["segments"], strict=True)):
            routines, routine_order = _rows(routines, routine_order, shown["routines"], not index)
            runs, run_order = _rows(runs, run_order, shown["runs"], not index)
            clock = shown["clock"]
            if clock is not None and clock[0] != clock[1]:
                seen["clock moved"] += 1
            if len(run_order) >= 1_990:
                seen["near MAX_RUNS"] += 1
            if any(run["status"] == "waiting" for run in runs.values()):
                seen["a run waits"] += 1
            pause = done.get("pause")
            if pause:
                seen[f"pause:{pause['why']}"] += 1
                if "interrupt" in pause:
                    seen[f"interrupt:{pause['interrupt']}"] += 1
            for call in done["calls"]:
                seen[f"call:{call[0]}"] += 1
                if call[0] == "check":
                    seen[f"check hold:{call[3]}"] += 1
                if call[0] == "failed" and len(call) > 2:
                    seen[f"alert:{call[2]}"] += 1
            after_routines, _ = _rows(routines, routine_order, done["routines"], False)
            after_runs, after_order = _rows(runs, run_order, done["runs"], False)
            if len(after_order) < len(run_order) and len(run_order) >= 2_000:
                seen["evicted"] += 1
            for key, row in after_runs.items():
                before = runs.get(key)
                routine = routines.get(row["rid"])
                kind = cast(dict[str, Any], routine["schedule"])["type"] if routine else "none"
                if before is None:
                    seen[f"new:{row['status']}:{row.get('triggerSource')}"] += 1
                    seen[f"new by schedule:{kind}"] += 1
                    if row.get("error") in ("offline", "skipped"):
                        seen[f"missed:{row['error']}:{kind}"] += 1
                    if now is not None and row["status"] == "queued" and now - row["scheduledFor"] > CATCH_UP:
                        seen[f"late past 12 h, queued:{kind}"] += 1
                    if (
                        now is not None
                        and row["status"] == "queued"
                        and 11 * HOUR < now - row["scheduledFor"] <= CATCH_UP
                    ):
                        seen[f"caught up 11-12 h:{kind}"] += 1
                    if (
                        routine
                        and routine.get("overlap") == "queue"
                        and any(
                            other["rid"] == row["rid"] and other["status"] in ("queued", "running", "waiting")
                            for other in runs.values()
                        )
                    ):
                        seen["queued behind an active run"] += 1
                    continue
                if before["status"] != row["status"]:
                    seen[f"status:{before['status']}->{row['status']}"] += 1
                if str(row.get("error", "")).startswith("limit:") and before.get("error") != row.get("error"):
                    seen["stopped at its limit"] += 1
                if row.get("error") == "superseded" and before.get("error") != "superseded":
                    seen["superseded wait"] += 1
                if row.get("deferredAt") is not None and before.get("deferredAt") is None:
                    seen["deferred"] += 1
                if row.get("retried") == "restarted" and before.get("retried") is None:
                    seen["requeued after a restart"] += 1
                if row.get("error") == "restarted" and before.get("error") != "restarted":
                    seen["failed by a restart"] += 1
                if row.get("attention") == "handoff" and before.get("attention") != "handoff":
                    seen["waits on a hand-off"] += 1
                if row.get("scheduledFor") != before.get("scheduledFor"):
                    seen["interval run moved to its latest occurrence"] += 1
            for key, row in after_routines.items():
                before = routines.get(key)
                if before is None:
                    continue
                kind = row["schedule"]["type"]
                if row.get("skippedRuns") != before.get("skippedRuns"):
                    seen[f"skipped behind a run:{kind}"] += 1
                if row.get("nextRunAt") != before.get("nextRunAt"):
                    seen[f"advanced:{kind}"] += 1
                if before.get("enabled") and not row.get("enabled"):
                    seen[f"switched off:{kind}"] += 1
                    if any(call[0] == "failed" and call[2:] == ["off"] for call in done["calls"]):
                        seen["switched off by its computer not starting"] += 1
                if row["schedule"] != before["schedule"]:
                    seen[f"retimed:{kind}"] += 1
            routines, routine_order = after_routines, list(after_routines)
            runs, run_order = after_runs, after_order
    return seen
