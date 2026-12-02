"""The Python owner of webhooks.json (Slice 7e) against the TypeScript WebhookManager.

webhooks_driver.ts runs both through the same seeded operations over the same world (new, changed, adopted, removed,
restored and rotated webhooks; addresses; deliveries of every kind, with wrong secrets, duplicates, filters, both limits
and bursts; the person's own test; room posts with something else happening while they run; a bot's removal; a move's
switching off; clock jumps; failed saves; damaged files; restarts), the Python side through the server's own client
(python-app/webhooks-owner.ts) and the app's real endpoint. After every step the file's bytes, both lists, the answers,
the frames and every callback with the file as it found it must be the same, ids and secrets named by first appearance.
Then each deliberate bug, alone, must be caught. `OMB_WEBHOOKS_SEQUENCES` runs more sequences.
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
CLIENT: Final = HERE.parents[2] / "ai" / "server" / "python-app" / "webhooks-owner.ts"
SEQUENCES: Final = int(os.environ.get("OMB_WEBHOOKS_SEQUENCES", "150"))
STEPS: Final = 40
# The sequences a deliberate bug is given to show itself in (the run stops at its first difference).
BUG_SEQUENCES: Final = 300
STORE: Final = "automation.webhooks_store"

# (name, the port's module, its text, the bug)
BUGS: Final = (
    ("compact file", STORE, "js_json_dumps(whole, indent=2)", "js_json_dumps(whole)"),
    (
        "Python's own JSON",
        STORE,
        "return cast(str, js_json_dumps(whole, indent=2))",
        "return __import__('json').dumps(whole, indent=2)",
    ),
    (
        "unknown keys kept",
        STORE,
        "            out[key] = parsed\n        return out\n",
        "            out[key] = parsed\n        return {**found, **out}\n",
    ),
    (
        "keys reordered on adopt",
        STORE,
        'for key in cast(list[str], patch.get("drop", [])):',
        "for key in cast(list[str], []):",
    ),
    ("an unset field written", STORE, "trigger[key] = UNDEFINED", "trigger[key] = None"),
    ("rate limit one more", STORE, "if len(recent) >= RATE_LIMIT:", "if len(recent) > RATE_LIMIT:"),
    ("rate window forgotten each time", STORE, "self.rate.get(endpoint, [])", "[]"),
    ("rate window closed late", STORE, "if now - at < RATE_WINDOW_MS]", "if now - at <= RATE_WINDOW_MS]"),
    ("pending limit one more", STORE, "if pending >= limit:", "if pending > limit:"),
    (
        "duplicates by receipts only",
        STORE,
        "                committed\n                if committed is not None\n                else ",
        "                ",
    ),
    (
        "receipts not looked at",
        STORE,
        'next((one["runId"] for one in self.state.deliveries if one["key"] == key), None)',
        "None",
    ),
    ("a paused webhook runs", STORE, 'if not js_truthy(trigger["enabled"]) and not by_person:', "if False:"),
    (
        "no capture while pending",
        STORE,
        "            return await self._capture(trigger, delivery, event, now)\n",
        "            pass\n",
    ),
    (
        "refusals not recorded",
        STORE,
        "            if not by_person:\n                await self._reject",
        "            if False:\n                await self._reject",
    ),
    (
        "saved before the run",
        STORE,
        '            run = _answer(await ask("enqueue", {}), "enqueue", "run", str)\n',
        '            await self.save()\n            run = _answer(await ask("enqueue", {}), "enqueue", "run", str)\n',
    ),
    ("run not kept", STORE, '            trigger["lastRunId"] = run\n', "            pass\n"),
    (
        "deliveries unbounded by endpoint",
        STORE,
        'state.deliveries = [one for one in state.deliveries if not cast(str, one["key"]).startswith(prefix)]',
        "pass",
    ),
    (
        "attempts kept after removal",
        STORE,
        '        state.attempts = [one for one in state.attempts if one["webhookId"] != webhook]\n',
        "",
    ),
    (
        "restore window open",
        STORE,
        'if cast(Row, one["webhook"])["id"] == webhook and cast(float, one["at"]) >= now - RESTORE_WINDOW_MS',
        'if cast(Row, one["webhook"])["id"] == webhook',
    ),
    ("expired deletions loaded", STORE, '            if cast(float, entry["at"]) >= now - RESTORE_WINDOW_MS\n', ""),
    ("queued runs kept on pause", STORE, '        if patch.get("cancel") is True:', "        if False:"),
    ("bursts not joined", STORE, "        if burst is not None and not fresh:", "        if False:"),
    (
        "unauthorized saved at once",
        STORE,
        '        self.frames.append({"kind": "webhook.attempt", "attempt": attempt})\n\n\ndef',
        '        self.frames.append({"kind": "webhook.attempt", "attempt": attempt})\n        self.state.attempts.pop(0)\n\n\ndef',
    ),
    ("room record without its thread", STORE, '"threadId": thread, "at": at})', '"at": at})'),
    (
        "a room post's failure unrecorded",
        STORE,
        '            await self.record_rejected(webhook, done["status"], cast(str, done["message"]), event, now)\n',
        "",
    ),
    ("no filter code points", STORE, "len(key) > 200 or", "len(key) > 100 or"),
    ("no byte-order mark", STORE, 'text.removeprefix("\\ufeff")', "text"),
    (
        "a rotation that cannot be saved made",
        STORE,
        "await self._save_or(lambda: _put_back(trigger, before))",
        "await self.save()",
    ),
    (
        "a change that cannot be saved made",
        STORE,
        'None if patch.get("cancel") is True else _put_back(trigger, before)',
        "None",
    ),
    (
        "a pause that cannot be saved undone",
        STORE,
        'None if patch.get("cancel") is True else _put_back(trigger, before)',
        "_put_back(trigger, before)",
    ),
    (
        "a webhook that cannot be saved made",
        STORE,
        "await self._save_or(lambda: self.state.webhooks.pop(0))",
        "await self.save()",
    ),
)

# (name, the client's text, the bug)
CLIENT_BUGS: Final = (
    ("no second secret check", "|| !secretMatches(secret, found.secretHash) || (again", "|| (again"),
    (
        "a room retry not waited for",
        "if (room && !captured && (waiting = this.roomInFlight.get(key))) return null;",
        "",
    ),
    ("in flight never said", "inFlight: Boolean(requested) && this.roomInFlight.has(key),", "inFlight: false,"),
    (
        "deliveries sent before the post is known",
        "    this.roomInFlight.set(key, posting);\n",
        "    queueMicrotask(() => this.roomInFlight.set(key, posting));\n",
    ),
    ("a person's test filtered", "if (!byPerson) {", "if (true) {"),
    ("orphans kept", "for (const botId of gone.reverse()) {", "for (const botId of [] as string[]) {"),
    (
        "a doubled record cancelled once",
        'const times = name === "cancel-queued" ? this.mirror.filter((trigger) => trigger.id === webhookId).length : 1;',
        "const times = 1;",
    ),
    ("a move switches nothing off", "const on = this.mirror.filter(", "const on = [].filter("),
    (
        "a deleted webhook's attempts shown",
        'if (frame.kind === "webhook.deleted") this.attempts',
        'if (frame.kind === "never") this.attempts',
    ),
    ("wrong secrets counted once", "      waiting.count++;\n", ""),
    ("a refusal after a wait unrecorded", "if (!again && statusOf(error) === 401)", "if (false)"),
    ("an address made when not asked for", "if (!mintIfUnreached || webhookReached(", "if (webhookReached("),
)


def test_the_owner_changes_the_file_as_the_typescript_manager_does(node: str) -> None:
    out = drive(node, "webhooks_driver.ts", "1", str(SEQUENCES), str(STEPS))
    assert out["differences"] == []
    counts = cast("dict[str, int]", out["counts"])
    assert counts["sequences"] == SEQUENCES
    for key, share in (
        ("created", 3), ("accepted", 2), ("duplicates", 0.5), ("ignored", 0.5), ("captured", 0.02), ("rate", 0.05),
        ("pending", 0.05), ("unauthorized", 1), ("rooms", 0.5), ("roomFailures", 0.05), ("gated", 0.2),
        ("restored", 0.05), ("removes", 0.3), ("minted", 0.05), ("adopts", 0.2), ("switchedOff", 0.2),
        ("restarts", 0.3), ("damaged", 0.3), ("failedSaves", 0.2),
    ):  # fmt: skip
        assert counts[key] >= SEQUENCES * share, (key, counts)


@pytest.mark.parametrize(("name", "module", "text", "bug"), BUGS, ids=[bug[0] for bug in BUGS])
def test_each_deliberate_bug_in_the_owner_is_caught(node: str, name: str, module: str, text: str, bug: str) -> None:
    source = (HERE.parents[1] / "src" / "clinicle_app" / f"{module.replace('.', '/')}.py").read_text("utf-8")
    assert source.count(text) == 1, f"{name}: the bug's text is there {source.count(text)} times"
    env = {"OMB_WEBHOOKS_BUG": json.dumps([module, text, bug]), "OMB_WEBHOOKS_STOP": "1"}
    out = drive(node, "webhooks_driver.ts", "1", str(BUG_SEQUENCES), str(STEPS), env=env)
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
        copy = Path(folder) / "webhooks-owner.ts"
        copy.write_text(changed, "utf-8")
        env = {"OMB_WEBHOOKS_CLIENT": copy.as_uri(), "OMB_WEBHOOKS_STOP": "1"}
        out: Any = drive(node, "webhooks_driver.ts", "1", str(BUG_SEQUENCES), str(STEPS), env=env)
    assert out["differences"], f"{name}: {out['counts']}"
