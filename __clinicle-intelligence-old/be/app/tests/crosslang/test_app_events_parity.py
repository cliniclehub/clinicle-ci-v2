"""The Python owner of app-triggers.json (Slice 7f) against the TypeScript AppTriggerManager.

app_events_driver.ts runs both through the same seeded operations over the same world (automations made, changed,
adopted, removed, restored, tested and reconciled with a connected-apps service that fails in every way it can; batches
of events of every kind, matched, filtered, repeated, joined, skipped and given up on; the poll; batches arriving while
a call to the service is under way; a bot's removal; a move's switching off; clock jumps across days; failed saves;
damaged files; restarts), the Python side through the server's own client (python-app/app-triggers-owner.ts) and the
app's real endpoint. After every step the file's bytes, the lists, the answers, the frames and every call with the file
as it found it must be the same, random ids named by first appearance. Then each deliberate bug, alone, must be caught.
`OMB_APP_EVENTS_SEQUENCES` runs more sequences.
"""

from __future__ import annotations

import json
import os
import re
import tempfile
from pathlib import Path
from typing import Any, Final, cast

import pytest

from .test_waits_parity import drive, node

__all__ = ["node"]

pytestmark = pytest.mark.crosslang

HERE: Final = Path(__file__).parent
CLIENT: Final = HERE.parents[2] / "ai" / "server" / "python-app" / "app-triggers-owner.ts"
SEQUENCES: Final = int(os.environ.get("OMB_APP_EVENTS_SEQUENCES", "150"))
STEPS: Final = 40
# The sequences a deliberate bug is given to show itself in (the run stops at its first difference).
BUG_SEQUENCES: Final = 400
STORE: Final = "automation.app_events_store"

# (name, the port's module, its text, the bug)
BUGS: Final = (
    ("compact file", STORE, "js_json_dumps(whole, indent=2)", "js_json_dumps(whole)"),
    (
        "Python's own JSON",
        STORE,
        "return cast(str, js_json_dumps(whole, indent=2))",
        "return __import__('json').dumps(whole, indent=2)",
    ),
    ("unknown filter fields kept", STORE, 'mode="strict",', 'mode="loose",'),
    ("the ack ignored", STORE, "reached = max(reached, ack)", "reached = reached"),
    (
        "the cursor moved before the file",
        STORE,
        "        await self.save(cursor)\n        self.state.cursor = cursor",
        "        self.state.cursor = cursor\n        await self.save(cursor)",
    ),
    (
        "a batch that threw not saved",
        STORE,
        "            await self._acked(reached)\n            raise\n",
        "            raise\n",
    ),
    ("an event given up on later", STORE, "if tries < POISON_TRIES:", "if tries <= POISON_TRIES:"),
    ("failures kept once given up on", STORE, "                    del self.failures[key]\n", ""),
    ("a paused automation runs", STORE, 'if not js_truthy(trigger["enabled"]):', "if False:"),
    (
        "a filter never asked about",
        STORE,
        'filtered = js_truthy(trigger.get("filter", UNDEFINED))',
        "filtered = False and js_truthy(1)",
    ),
    (
        "pending limit one more",
        STORE,
        "if pending >= DEFAULT_MAX_PENDING_RUNS:",
        "if pending > DEFAULT_MAX_PENDING_RUNS:",
    ),
    ("receipts not looked at", STORE, "if seen is not None:", "if False:"),
    (
        "joined events not counted",
        STORE,
        'trigger["received"] = cast(float, trigger["received"]) + 1',
        'trigger["received"] = cast(float, trigger["received"]) + (joined is None)',
    ),
    ("a reconnect never cleared", STORE, 'and kind == "message":', "and False:"),
    ("a test clears a reconnect", STORE, 'and kind == "message":', ":"),
    ("the day's skips never reset", STORE, 'and cast(Row, skipped)["day"] == day', ""),
    ("an event id kept whole", STORE, 'js_slice(cast(str, event["id"]), 0, 200)', 'cast(str, event["id"])'),
    (
        "expired removals loaded",
        STORE,
        '[entry for entry in cast(list[Row], found["deleted"]) if cast(float, entry["at"]) >= now - RESTORE_WINDOW_MS],',
        'list(cast(list[Row], found["deleted"])),',
    ),
    (
        "old removals kept",
        STORE,
        'if cast(float, entry["at"]) >= now - RESTORE_WINDOW_MS and cast(Row, entry["trigger"])["id"] != ident',
        'if cast(Row, entry["trigger"])["id"] != ident',
    ),
    ("every change saved at once", STORE, "        if save:\n", "        if True:\n"),
    ("removed keys kept", STORE, "if key not in drop}", "}"),
    ("drop counts shown", STORE, 'if key != "drops"}', "}"),
    (
        "frames out of order",
        STORE,
        '        self.frames.append({"kind": "app-trigger.attempt", "botId": trigger["botId"], "attempt": attempt})\n'
        "        self._emit(trigger)",
        "        self._emit(trigger)\n"
        '        self.frames.append({"kind": "app-trigger.attempt", "botId": trigger["botId"], "attempt": attempt})',
    ),
    (
        "a disabled event ignored",
        STORE,
        '            for _, trigger in self._bound(event.get("trigger")):\n'
        "                self._set_problem(trigger, now)\n",
        "",
    ),
    ("every account expired", STORE, 'if one["accountId"] == account]', 'if one["accountId"] != account]'),
    (
        "new automations last",
        STORE,
        "self.state.triggers.insert(0, _checked(record))",
        "self.state.triggers.append(_checked(record))",
    ),
    (
        "a byte-order mark read past",
        STORE,
        "value = js_json_loads(text)",
        'value = js_json_loads(text.removeprefix("\\ufeff"))',
    ),
)

# (name, the client's text, the bug)
CLIENT_BUGS: Final = (
    ("removed fields not said", '...(next.filter ? [] : ["filter"]), ', ""),
    ("reconciliation not rebased", "    replaceWith(copy, Object.assign(now, assign));\n", ""),
    (
        "a stale copy told",
        "super.emitTrigger(this.drafts.get(trigger)?.held ?? trigger);",
        "super.emitTrigger(trigger);",
    ),
    (
        "changes not sent before the service answers",
        "return this.push(copy, false);",
        "return Promise.resolve();",
    ),
    (
        "a removed record kept in the copy",
        "      this.triggers = this.triggers.filter((candidate) => candidate !== trigger);\n",
        "",
    ),
    ("a moved key left in place", "if (at !== -1 && at < last) drop.push(key);", "if (false) drop.push(key);"),
    ("records replaced, not changed", "if (!held) return next;", "return next;"),
    ("the cursor not taken", "    this.cursor = Math.min(reply.cursor, furthest);\n", ""),
    (
        "every filter matches",
        "const matches = matchesFilter(trigger.app, trigger.filter, data);",
        "const matches = true;",
    ),
    (
        "attempts not added",
        'if (frame.kind === "app-trigger.attempt") this.attemptLog.push(frame.attempt);',
        'if (frame.kind === "never" as string) this.attemptLog.push((frame as never));',
    ),
    ("a move switches nothing off", "const on = this.list().filter(", "const on = [].filter("),
    (
        "a bot's automations stay",
        "await Promise.all(this.list().filter((candidate) => candidate.botId === botId)",
        "await Promise.all(this.list().filter(() => false)",
    ),
)


def test_the_owner_changes_the_file_as_the_typescript_manager_does(node: str) -> None:
    out = drive(node, "app_events_driver.ts", "1", str(SEQUENCES), str(STEPS))
    assert out["differences"] == []
    counts = cast("dict[str, int]", out["counts"])
    assert counts["sequences"] == SEQUENCES
    for key, share in (
        ("created", 2), ("started", 1), ("joined", 3), ("filtered", 1), ("duplicate", 0.8), ("skipped", 3),
        ("rejected", 0.05), ("poisoned", 0.03), ("threw", 0.15), ("problems", 4), ("updated", 0.5), ("removed", 0.3),
        ("restored", 0.05), ("reconciled", 1), ("ran", 0.4), ("polled", 0.4), ("during", 1), ("botRemoved", 0.2),
        ("switchedOff", 0.1), ("restarts", 0.5), ("damaged", 0.4), ("unreadable", 0.2), ("failedSaves", 0.3),
    ):  # fmt: skip
        assert counts[key] >= SEQUENCES * share, (key, counts)


@pytest.mark.parametrize(("name", "module", "text", "bug"), BUGS, ids=[bug[0] for bug in BUGS])
def test_each_deliberate_bug_in_the_owner_is_caught(node: str, name: str, module: str, text: str, bug: str) -> None:
    source = (HERE.parents[1] / "src" / "clinicle_app" / f"{module.replace('.', '/')}.py").read_text("utf-8")
    assert source.count(text) == 1, f"{name}: the bug's text is there {source.count(text)} times"
    env = {"OMB_APP_EVENTS_BUG": json.dumps([module, text, bug]), "OMB_APP_EVENTS_STOP": "1"}
    out = drive(node, "app_events_driver.ts", "1", str(BUG_SEQUENCES), str(STEPS), env=env)
    assert out["differences"], f"{name}: {out['counts']}"


@pytest.mark.parametrize(("name", "text", "bug"), CLIENT_BUGS, ids=[bug[0] for bug in CLIENT_BUGS])
def test_each_deliberate_bug_in_the_client_is_caught(node: str, name: str, text: str, bug: str) -> None:
    source = CLIENT.read_text("utf-8")
    assert source.count(text) == 1, f"{name}: the bug's text is there {source.count(text)} times"
    # A copy elsewhere, its imports still naming the server's own files.
    changed = re.sub(
        r'from "(\.{1,2}/[^"]+)"',
        lambda found: f'from "{(CLIENT.parent / found[1]).resolve().as_uri()}"',
        source.replace(text, bug),
    )
    with tempfile.TemporaryDirectory() as folder:
        copy = Path(folder) / "app-triggers-owner.ts"
        copy.write_text(changed, "utf-8")
        env = {"OMB_APP_EVENTS_CLIENT": copy.as_uri(), "OMB_APP_EVENTS_STOP": "1"}
        out: Any = drive(node, "app_events_driver.ts", "1", str(BUG_SEQUENCES), str(STEPS), env=env)
    assert out["differences"], f"{name}: {out['counts']}"
