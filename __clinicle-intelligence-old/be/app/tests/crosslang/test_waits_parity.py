"""The Python owner of waits.json (Slice 7d) against the TypeScript WaitManager.

waits_driver.ts runs both through the same seeded operations over the same world (new waits of every kind up to the
limits, ticks, ticks with something else happening while their checks run, a stop during checks, cancels, a bot's
removal, a move's cancellations, clock jumps, failed saves, damaged files, server restarts and app restarts), the Python
side through the server's own client (python-app/waits-owner.ts) and the app's real endpoint. After every step the file's
bytes, the records, the wake time, the answers and every post, follow-up and card, with the file as each found it, must
be the same. waits_crash_driver.ts cuts a settle, a new wait and a cancel at every question, by the app dying or the
whole server. Then each deliberate bug, alone, must be caught. `OMB_WAITS_SEQUENCES` runs more sequences.
"""

from __future__ import annotations

import json
import os
import re
import subprocess
import sys
import tempfile
from pathlib import Path
from typing import Any, Final, cast

import pytest

from ..contract.launcher import node_24

pytestmark = pytest.mark.crosslang

HERE: Final = Path(__file__).parent
APP: Final = HERE.parents[1]
CLIENT: Final = APP.parent / "ai" / "server" / "python-app" / "waits-owner.ts"
SEQUENCES: Final = int(os.environ.get("OMB_WAITS_SEQUENCES", "150"))
STEPS: Final = 45
# The sequences a deliberate bug is given to show itself in (the run stops at its first difference).
BUG_SEQUENCES: Final = 250

# (name, the port's module, its text, the bug)
BUGS: Final = (
    ("expiry hours floored", "automation.waits_store", "js_round(span) if", "math.floor(span) if"),
    ("one more wait a bot", "automation.waits_store", "len(mine) >= PER_BOT", "len(mine) > PER_BOT"),
    (
        "expiry beats met",
        "automation.waits_store",
        'if js_truthy(verdict.get("met")):\n                record["ending"]',
        'if js_truthy(verdict.get("met")) and not expired:\n                record["ending"]',
    ),
    (
        "an expired wait followed up",
        "automation.waits_store",
        'if status == "fired" and js_truthy(record.get("followUp")):',
        'if js_truthy(record.get("followUp")):',
    ),
    (
        "errors never reset",
        "automation.waits_store",
        "+ 1 if failed else 0",
        '+ 1 if failed else _number_of(record["errors"])',
    ),
    (
        "no backoff",
        "automation.waits_store",
        'interval(condition["kind"], _number_of(record["errors"]))',
        'interval(condition["kind"], 0)',
    ),
    ("compact file", "automation.waits_store", '"waits": list(waits)}, indent=2)', '"waits": list(waits)})'),
    ("no rollback of the list", "automation.waits_store", "            self.waits = identity\n", ""),
    (
        "dropped chats not saved",
        "automation.waits_store",
        "            self.waits = kept\n            await self._save()\n",
        "            self.waits = kept\n",
    ),
    (
        "due only after its time",
        "automation.waits_store",
        'or not now >= _number_of(wait.data["nextCheckAt"])',
        'or not now > _number_of(wait.data["nextCheckAt"])',
    ),
    (
        "a page's text forgotten",
        "automation.waits_store",
        'if wait.serial == serial and condition["kind"] == "url_missing":',
        "if False:",
    ),
    (
        "a bot seen busy forgotten at a tick",
        "automation.waits_store",
        '                    condition["sawBusy"] = True\n',
        "",
    ),
    (
        "an ended wait noted busy",
        "automation.waits_store",
        'not js_truthy(wait.data.get("ending"))\n                and ',
        "",
    ),
    (
        "cancel ignores the bot",
        "automation.waits_store",
        'w.data["id"] == wait_id and w.data["botId"] == bot',
        'w.data["id"] == wait_id',
    ),
    (
        "followed up after the removal",
        "automation.waits_store",
        '            if status == "fired" and js_truthy(record.get("followUp")):\n'
        "                await host.follow_up(record)\n"
        "            await self._commit(lambda wait=wait: self._remove(lambda w: w is wait))\n",
        "            await self._commit(lambda wait=wait: self._remove(lambda w: w is wait))\n"
        '            if status == "fired" and js_truthy(record.get("followUp")):\n'
        "                await host.follow_up(record)\n",
    ),
    (
        "posted before the ending is saved",
        "automation.waits_store",
        "        if decided:\n            await self._save()\n",
        "",
    ),
    (
        "unknown keys kept",
        "automation.waits_store",
        "    return out\n\n\ndef _ending",
        "    return {**found, **out}\n\n\ndef _ending",
    ),
    ("infinite numbers read", "automation.waits_store", "or math.isfinite(value)", "or True"),
    (
        "a damaged record dropped",
        "automation.waits_store",
        "    if len(kept) != len(records):\n",
        "    if False:\n",
    ),
    (
        "a damaged file read as no waits",
        "automation.waits_owner",
        "return WaitsStore([], self._save, self.log, damaged=True)",
        "return WaitsStore([], self._save, self.log)",
    ),
    (
        "a bot that is gone ignored",
        "automation.waits_store",
        'elif js_truthy(verdict.get("gone")) and condition["kind"] == "bot_idle":',
        "elif False:",
    ),
)

# (name, driver, the client's text, the bug)
CLIENT_BUGS: Final = (
    ("a page's text never sent", "waits_driver.ts", 'this.send("saw", () => ({ boot, serial }))', "Promise.resolve()"),
    ("a stop ignored", "waits_driver.ts", "if (!this.stopped) await this.settle(", "await this.settle("),
    ("busy bots not noted", "waits_driver.ts", "if (!pending && !this.behind()) return;", "return;"),
    (
        "orphans kept",
        "waits_driver.ts",
        "for (const botId of gone.reverse()) {",
        "for (const botId of [] as string[]) {",
    ),
    (
        "a move cancels nothing",
        "waits_driver.ts",
        'await this.forMove("cancel-bot", () => ({ botId }), (wait) => wait.botId === botId);',
        "",
    ),
    (
        "nothing finished after the app dies",
        "waits_crash_driver.ts",
        "this.unfinished.push(...op.unanswered());",
        "",
    ),
)


@pytest.fixture(scope="module")
def node() -> str:
    found, why = node_24()
    if found is None:
        pytest.skip(why)
    return found


def drive(node: str, driver: str, *args: str, env: dict[str, str] | None = None, timeout: float = 1800) -> Any:
    run = subprocess.run(
        [node, str(HERE / driver), sys.executable, *args],
        cwd=APP,
        env={**os.environ, **(env or {})},
        capture_output=True,
        text=True,
        timeout=timeout,
        check=False,
    )
    assert run.returncode == 0, run.stderr[-4_000:]
    return json.loads(run.stdout)


def test_the_owner_changes_the_file_as_the_typescript_manager_does(node: str) -> None:
    out = drive(node, "waits_driver.ts", "1", str(SEQUENCES), str(STEPS))
    assert out["differences"] == []
    counts = cast("dict[str, int]", out["counts"])
    assert counts["sequences"] == SEQUENCES
    for key, share in (
        ("created", 3), ("posts", 0.5), ("followUps", 0.2), ("fired", 0.5), ("expired", 0.05), ("restarts", 0.5),
        ("childRestarts", 0.2), ("damaged", 0.3), ("unreadable", 0.1), ("failedSaves", 0.1), ("refused", 0.05), ("interleaved", 0.3),
        ("backedOff", 0.2),
    ):  # fmt: skip
        assert counts[key] >= SEQUENCES * share, (key, counts)


def test_a_cut_at_any_question_posts_once_and_follows_up_at_most_once(node: str) -> None:
    rows = cast("list[dict[str, Any]]", drive(node, "waits_crash_driver.ts"))
    seen = {(row["flow"], row["death"], row["when"], row["at"]) for row in rows}
    deaths = ("app", "server-py", "server-ts")
    expected = {("settle", d, w, at) for d in deaths for w in ("before", "after") for at in range(6)}
    expected |= {(flow, d, w, 0) for flow in ("create", "cancel") for d in deaths for w in ("before", "after")}
    assert seen == expected
    for row in rows:
        key = (row["flow"], row["death"], row["when"], row["at"])
        if row["flow"] == "settle":
            assert row["notices"] == [1, 1], row
            assert row["left"] == [], row
            if row["death"] == "app":
                # The server lives: everything TypeScript would have done is done, once.
                assert (row["followUps"], row["cards"]) == ([1, 1], ["a:fired", "b:fired"]), row
                continue
            # A server that dies loses no follow-up: it is asked for before the wait is removed, and asked again it is
            # the same run. Only a card is lost, when it dies between the removal and the card; nothing happens twice.
            wait, step = divmod(row["at"], 3)
            lost_card = row["when"] == "before" and step == 2
            assert row["followUps"] == [1, 1], (key, row)
            cards = [f"{label}:{'open' if lost_card and wait == n else 'fired'}" for n, label in enumerate("ab")]
            assert row["cards"] == cards, (key, row)
        elif row["flow"] == "create":
            # Saved before its card is shown, as TypeScript saves it: cut there, the wait stands without a stored card.
            assert row["left"] == ["a:open"], row
            assert row["followUps"] == [0, 0], row
        else:
            assert row["left"] == ["b:open"], row
            settled = row["death"] == "app" or row["when"] == "after"
            assert row["cards"] == ["a:cancelled:undone" if settled else "a:open", "b:open"], row


@pytest.mark.parametrize(("name", "module", "text", "bug"), BUGS, ids=[bug[0] for bug in BUGS])
def test_each_deliberate_bug_in_the_owner_is_caught(node: str, name: str, module: str, text: str, bug: str) -> None:
    source = (APP / "src" / "clinicle_app" / f"{module.replace('.', '/')}.py").read_text("utf-8")
    assert source.count(text) == 1, f"{name}: the bug's text is there {source.count(text)} times"
    env = {"OMB_WAITS_BUG": json.dumps([module, text, bug]), "OMB_WAITS_STOP": "1"}
    out = drive(node, "waits_driver.ts", "1", str(BUG_SEQUENCES), str(STEPS), env=env)
    assert out["differences"], f"{name}: {out['counts']}"


@pytest.mark.parametrize(("name", "driver", "text", "bug"), CLIENT_BUGS, ids=[bug[0] for bug in CLIENT_BUGS])
def test_each_deliberate_bug_in_the_client_is_caught(node: str, name: str, driver: str, text: str, bug: str) -> None:
    source = CLIENT.read_text("utf-8")
    assert source.count(text) == 1, f"{name}: the bug's text is there {source.count(text)} times"
    # A copy elsewhere, its imports still naming the server's own files.
    changed = re.sub(
        r'from "(\.{1,2}/[^"]+)"',
        lambda found: f'from "{(CLIENT.parent / found[1]).resolve().as_uri()}"',
        source.replace(text, bug),
    )
    with tempfile.TemporaryDirectory() as folder:
        copy = Path(folder) / "waits-owner.ts"
        copy.write_text(changed, "utf-8")
        env = {"OMB_WAITS_CLIENT": copy.as_uri(), "OMB_WAITS_STOP": "1"}
        args = ("1", str(BUG_SEQUENCES), str(STEPS)) if driver == "waits_driver.ts" else ()
        out = drive(node, driver, *args, env=env)
    if driver == "waits_driver.ts":
        assert out["differences"], f"{name}: {out['counts']}"
    else:
        rows = cast("list[dict[str, Any]]", out)
        # The client's own part after the app dies: the card of a wait the app removed before it could ask for it.
        settles = [row for row in rows if row["flow"] == "settle" and row["death"] == "app"]
        assert any(row["cards"] == ["a:open", "b:fired"] for row in settles), name
