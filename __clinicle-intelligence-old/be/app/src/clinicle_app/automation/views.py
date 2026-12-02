from __future__ import annotations

import math
from collections.abc import Hashable, Iterable, Mapping, Sequence
from dataclasses import dataclass
from types import MappingProxyType
from typing import Final, cast

from ..core.jscompat import UNDEFINED, is_js_number, js_string_to_number, js_truthy
from ..core.jsregex import js_regex
from ..core.jssort import js_sort
from ..core.jsvalues import JsTypeError, same_value_zero_key
from ..core.urlencoded import SearchParams
from ..routines._coerce import js_number
from ..routines.due import wake_hold_of

Row = Mapping[str, object]
_NONE: Final[Mapping[int, str]] = MappingProxyType({})

WEEK_MS: Final = 7 * 24 * 60 * 60_000
NEWEST_RUNS_PER_AUTOMATION: Final = 5
ACTIVE: Final = ("queued", "running", "waiting")
PROBLEM: Final = ("failed", "missed")
WEEK_STATUSES: Final = ("completed", "failed", "missed")
RUN_THREAD_KEYS: Final = ("threadId", "resultsThreadId", "sourceThreadId")
ROUTINE_THREAD_KEYS: Final = ("sourceThreadId", "resultsThreadId")

_PATH_END: Final = r"""[^\s"'`<>|)\]]*"""
_WINDOWS_PATHS: Final = js_regex(r"(?<![\w/\\:])(?:[A-Za-z]:[\\/](?![\\/])|\\\\[\w.$-]+\\)" + _PATH_END, "g")
_MAC_PATHS: Final = js_regex(r"(?<![\w.~:/\\-])/(?:Users|Volumes)/" + _PATH_END, "g")
_LINUX_HOME_PATHS: Final = js_regex(r"(?<![\w.~:/\\-])/home/" + _PATH_END, "g")
_TRAILING_PUNCTUATION: Final = js_regex(r"[.,;:]+$")


def _get(row: Row, key: str) -> object:
    return row.get(key, UNDEFINED)


def _nullish(value: object, fallback: object) -> object:
    return fallback if value is None or value is UNDEFINED else value


def _is_one_of(value: object, names: tuple[str, ...]) -> bool:
    return isinstance(value, str) and value in names


def _at_least(value: object, bound: float) -> bool:
    number = js_number(value)
    return not math.isnan(number) and number >= bound


def _at_most(value: object, bound: float) -> bool:
    number = js_number(value)
    return not math.isnan(number) and number <= bound


def _below(value: object, bound: float) -> bool:
    number = js_number(value)
    return not math.isnan(number) and number < bound


def _finite_number(value: object) -> bool:
    return is_js_number(value) and math.isfinite(cast(float, value))


def _by_routine(runs: Sequence[Row]) -> dict[Hashable, list[Row]]:
    grouped: dict[Hashable, list[Row]] = {}
    for run in runs:
        grouped.setdefault(same_value_zero_key(_get(run, "routineId")), []).append(run)
    return grouped


def _outcome_time(run: Row) -> object:
    return _nullish(_get(run, "finishedAt"), _get(run, "createdAt"))


def _newest_outcome_first(a: Row, b: Row) -> float:
    first = js_number(_outcome_time(b)) - js_number(_outcome_time(a))
    if first != 0 and not math.isnan(first):
        return first
    return js_number(_get(b, "createdAt")) - js_number(_get(a, "createdAt"))


def outcomes_newest_first(runs: Sequence[Row]) -> list[Row]:
    outcomes = [
        run
        for run in runs
        if _get(run, "id") is not UNDEFINED and _is_one_of(_get(run, "status"), ("failed", "completed"))
    ]
    outcomes.reverse()
    if all(_finite_number(_outcome_time(run)) and _finite_number(_get(run, "createdAt")) for run in outcomes):
        return sorted(
            outcomes,
            key=lambda run: (float(cast(float, _outcome_time(run))), float(cast(float, _get(run, "createdAt")))),
            reverse=True,
        )
    return js_sort(outcomes, _newest_outcome_first)


def week_runs(runs: Sequence[Row], now: float) -> dict[str, object] | None:
    ok = total = 0
    for run in runs:
        status = _get(run, "status")
        if not _is_one_of(status, WEEK_STATUSES) or _below(_outcome_time(run), now - WEEK_MS):
            continue
        total += 1
        if status == "completed":
            ok += 1
    return {"ok": ok, "total": total} if total else None


def _host_name(platform: str) -> str:
    return "Windows" if platform == "win32" else "macOS" if platform == "darwin" else "Linux"


def _match_all_target(text: object) -> str:
    if isinstance(text, str):
        return text
    if text is UNDEFINED or text is None:
        raise JsTypeError(
            f"Cannot read properties of {'undefined' if text is UNDEFINED else 'null'} (reading 'matchAll')"
        )
    raise JsTypeError("text.matchAll is not a function or its return value is not iterable")


def foreign_paths(texts: Iterable[object], platform: str) -> list[str]:
    patterns = (
        (_MAC_PATHS, _LINUX_HOME_PATHS)
        if platform == "win32"
        else (_WINDOWS_PATHS, _LINUX_HOME_PATHS)
        if platform == "darwin"
        else (_WINDOWS_PATHS, _MAC_PATHS)
    )
    found: dict[str, None] = {}
    for text in texts:
        target = _match_all_target(text)
        for pattern in patterns:
            for match in pattern.finditer(target):
                found[_TRAILING_PUNCTUATION.sub("", match.group(0), count=1)] = None
    return list(found)[:3]


def routine_host_warning(routine: Row, platform: str) -> str | None:
    host = "linux" if _get(routine, "runOn") == "cloud" else platform
    attachments = cast(list[Row], _nullish(_get(routine, "attachments"), []))
    foreign = foreign_paths([_get(routine, "prompt"), *(_get(attachment, "path") for attachment in attachments)], host)
    if not foreign:
        return None
    return (
        f"This routine names {', '.join(foreign)}, which cannot exist on the {_host_name(host)} computer that runs it."
        f" Change {'them' if len(foreign) > 1 else 'it'} to a path on that computer, or attach the file to the routine."
    )


def routine_with_health(routine: Row, own_runs: Sequence[Row], now: float, platform: str) -> dict[str, object]:
    outcomes = outcomes_newest_first(own_runs)
    success = next((index for index, run in enumerate(outcomes) if _get(run, "status") == "completed"), -1)
    failures = len(outcomes) if success < 0 else success
    warning = routine_host_warning(routine, platform)
    week = week_runs(own_runs, now)
    shown = dict(routine)
    if failures:
        shown["failureStreak"] = failures
    if week is not None:
        shown["weekRuns"] = week
    if warning:
        shown["warning"] = warning
    return shown


def routines_with_health(
    routines: Sequence[Row], runs: Sequence[Row], now: float, platform: str
) -> list[dict[str, object]]:
    grouped = _by_routine(runs)
    return [
        routine_with_health(routine, grouped.get(same_value_zero_key(_get(routine, "id")), []), now, platform)
        for routine in routines
    ]


def list_runs(runs: Sequence[Row], start: float | None = None, end: float | None = None) -> list[Row]:
    selected = [
        run
        for run in runs
        if (start is None or _at_least(_get(run, "scheduledFor"), start))
        and (end is None or _at_most(_get(run, "scheduledFor"), end))
    ]
    if all(_finite_number(_get(run, "scheduledFor")) for run in selected):
        return sorted(selected, key=lambda run: float(cast(float, _get(run, "scheduledFor"))), reverse=True)
    return js_sort(selected, lambda a, b: js_number(_get(b, "scheduledFor")) - js_number(_get(a, "scheduledFor")))


def app_run_window(newest_first: Sequence[Row], since: float) -> list[Row]:
    reach: dict[Hashable, list[int | bool]] = {}
    shown: list[Row] = []
    for run in newest_first:
        own = reach.setdefault(same_value_zero_key(_get(run, "routineId")), [0, False])
        reached = cast(int, own[0]) < NEWEST_RUNS_PER_AUTOMATION or not own[1]
        own[0] = cast(int, own[0]) + 1
        status = _get(run, "status")
        problem = _is_one_of(status, PROBLEM)
        if status != "cancelled" and not _is_one_of(status, ACTIVE) and not problem:
            own[1] = True
        if (
            reached
            or _at_least(_get(run, "scheduledFor"), since)
            or _is_one_of(status, ACTIVE)
            or (problem and not js_truthy(_get(run, "seenAt")))
        ):
            shown.append(run)
    return shown


def _query_time(params: SearchParams, name: str) -> float | None:
    raw = params.get(name)
    value = math.nan if raw is None else js_string_to_number(raw)
    return value if math.isfinite(value) else None


def routine_runs_for(runs: Sequence[Row], params: SearchParams, uncloned: Mapping[int, str] = _NONE) -> list[Row]:
    """`uncloned` names, by `id(run)`, the runs the server's listRuns cannot copy and what it threw: it copies every
    run its from and to take, newest first, before the window or the thread picks any, so the first of them throws."""

    def listed(start: float | None = None, end: float | None = None) -> list[Row]:
        selected = list_runs(runs, start, end)
        for run in selected:
            if (message := uncloned.get(id(run))) is not None:
                raise JsTypeError(message)
        return selected

    since, thread = _query_time(params, "since"), params.get("thread")
    if thread:
        return [run for run in listed() if _get(run, "threadId") == thread]
    if since is None:
        return listed(_query_time(params, "from"), _query_time(params, "to"))
    return app_run_window(listed(), since)


@dataclass(frozen=True, slots=True)
class Seen:
    everything: bool
    filters_threads: bool
    hidden_threads: frozenset[str]


def routine_for_viewer(routine: dict[str, object], seen: Seen) -> dict[str, object]:
    if not seen.filters_threads:
        return routine
    hidden = [
        key
        for key in ROUTINE_THREAD_KEYS
        if isinstance(value := _get(routine, key), str) and value in seen.hidden_threads
    ]
    if not hidden:
        return routine
    shown = dict(routine)
    for key in hidden:
        del shown[key]
    return shown


def run_threads_shown(run: Row, seen: Seen) -> bool:
    return all(
        not isinstance(value := _get(run, key), str) or not value or value not in seen.hidden_threads
        for key in RUN_THREAD_KEYS
    )


def routines_body(
    routines: Sequence[dict[str, object]],
    runs: Sequence[Row],
    seen: Seen,
    routine_shown: Sequence[bool],
    run_shown: Sequence[bool],
) -> dict[str, object]:
    return {
        "routines": [
            routine_for_viewer(routine, seen) for routine, shown in zip(routines, routine_shown, strict=True) if shown
        ],
        "runs": [run for run, shown in zip(runs, run_shown, strict=True) if shown and run_threads_shown(run, seen)],
    }


def webhooks_body(
    webhooks: Sequence[Row], attempts: Sequence[Row], ingress: object, seen: Seen, hook_shown: Sequence[bool]
) -> dict[str, object]:
    shown = [webhook for webhook, visible in zip(webhooks, hook_shown, strict=True) if visible]
    shown_ids = {same_value_zero_key(_get(webhook, "id")) for webhook in shown}
    return {
        "webhooks": shown,
        "attempts": [
            attempt
            for attempt in attempts
            if seen.everything or same_value_zero_key(_get(attempt, "webhookId")) in shown_ids
        ],
        "ingress": ingress,
    }


def wake_body(
    frozen: bool, routines: Sequence[Row], runs: Sequence[Row], now: float, horizon_ms: float
) -> dict[str, object]:
    return {"hold": False} if frozen else wake_hold_of(routines, runs, now, horizon_ms)
