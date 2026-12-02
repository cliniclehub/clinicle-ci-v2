from __future__ import annotations

import math
from collections.abc import Mapping
from contextlib import suppress
from typing import Final, cast

from ..core.jscompat import js_number, js_round, js_truthy
from ..core.jsvalues import js_math_min
from .replay import CallThrew, Tape, Unknowable, canonical, number

Row = dict[str, object]

WAIT_TICK_MS: Final = 5_000
URL_CHECK_MS: Final = 60_000
URL_BACKOFF_MAX_MS: Final = 15 * 60_000
HOUR_MS: Final = 3_600_000
_PAGES: Final = frozenset({"url_contains", "url_missing"})
WAIT_ORDER: Final = ("key", "kind", "createdAt", "expiresAt", "nextCheckAt", "errors", "followUp", "card", "ending")


def _power_of_two(exponent: float) -> float:
    try:
        return 2.0**exponent
    except OverflowError:
        return math.inf


def interval(kind: object, errors: float) -> float:
    if kind not in _PAGES:
        return WAIT_TICK_MS
    return js_math_min(URL_CHECK_MS * _power_of_two(errors), URL_BACKOFF_MAX_MS)


def _expired(wait: Row) -> Row:
    span = (number(wait["expiresAt"]) - number(wait["createdAt"])) / HOUR_MS
    if not math.isfinite(span):
        raise Unknowable("shape")
    hours = js_round(span)
    return {"status": "expired", "hours": f"{js_number(hours)} hour{'' if hours == 1 else 's'}"}


def settle(fields: Mapping[str, object], output: Mapping[str, object]) -> Row:
    tape = Tape(cast(list[object], output["calls"]))
    now = number(fields["now"])
    waits = [dict(cast(Row, one)) for one in cast(list[object], fields["waits"])]
    verdicts = {cast(int, one[0]): cast(Row, one[1]) for one in cast(list[list[object]], fields["verdicts"])}
    decided = False
    for wait in list(waits):
        if js_truthy(wait.get("ending")):
            continue
        verdict = verdicts.get(cast(int, wait["key"]))
        expired = now >= number(wait["expiresAt"])
        if verdict is None:
            if expired and now < number(wait["nextCheckAt"]):
                wait["ending"] = _expired(wait)
                decided = True
            continue
        if js_truthy(verdict["met"]):
            wait["ending"] = {"status": "fired"}
        elif js_truthy(verdict.get("gone")) and wait["kind"] == "bot_idle":
            wait["ending"] = {"status": "stopped"}
        elif expired:
            wait["ending"] = _expired(wait)
        else:
            page = verdict.get("page")
            failed = isinstance(page, dict) and not js_truthy(cast(Row, page).get("ok"))
            wait["errors"] = number(wait["errors"]) + 1 if failed else 0
            wait["nextCheckAt"] = now + interval(wait["kind"], number(wait["errors"]))
            decided = True
            continue
        decided = True
    if decided:
        tape.tell("save")
    for wait in list(waits):
        ending = wait.get("ending")
        if not js_truthy(ending):
            continue
        status = cast(Row, ending)["status"]
        posted = tape.ask("post", wait["key"], status)
        if posted is not True:
            continue
        if status == "fired" and js_truthy(wait["followUp"]):
            with suppress(CallThrew):
                tape.tell("followUp", wait["key"])
        waits.remove(wait)
        tape.tell("save")
        if js_truthy(wait["card"]):
            with suppress(CallThrew):
                tape.tell("card", wait["key"], "fired" if status == "fired" else "expired")
    return {"finished": tape.finished(), "waits": [canonical(wait, WAIT_ORDER) for wait in waits]}
