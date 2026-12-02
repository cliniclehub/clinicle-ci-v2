"""Webhook admission, app-event batches and wait settling (automation/) against the Node server's own managers.

admit_driver.ts runs the server's WebhookManager, AppTriggerManager and WaitManager over seeded states (admit_states.ts)
with stub options and an injected clock, and prints every decision the admit shadow showed. Each is replayed here by
compare_admit as the app replays what the server sends: none may differ, and only held inputs may be skipped. Every
state also runs with no shadow hook: its transcript must be the same. No shown decision may hold a secret, an id, a
name or another text the shadow never shows. Then the deliberate bugs, in the port and in the server's recorders, each
applied alone: each must be caught.
"""

from __future__ import annotations

import copy
import json
import subprocess
import sys
import tempfile
import types
from collections import Counter
from collections.abc import Iterator
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from typing import Any, Final, cast

import pytest

import clinicle_app.automation.app_events as app_events_module
import clinicle_app.automation.waits as waits_module
import clinicle_app.automation.webhooks as webhooks_module
from clinicle_app import shadow
from clinicle_app.core.jscompat import js_json_loads

from ..contract.launcher import node_24
from .admit_coverage import coverage

pytestmark = pytest.mark.crosslang

DRIVER: Final = Path(__file__).with_name("admit_driver.ts")
SEED: Final = 7
STATES: Final = {"webhook": 1_200, "app": 1_200, "wait": 1_200}
BATCH: Final = 100
WORKERS: Final = 8
MUTANT_STATES: Final = {"webhook": 200, "app": 100, "wait": 100}

# The deliberate bugs in the port: (module, name, the port's text, the bug).
PORT_BUGS: Final = (
    ("webhooks", "the rate window 59 s", "RATE_WINDOW_MS: Final = 60_000", "RATE_WINDOW_MS: Final = 59_000"),
    ("webhooks", "the rate window <= for <", "self.now - number(at) < RATE_WINDOW_MS", "self.now - number(at) <= RATE_WINDOW_MS"),
    ("webhooks", "the rate window reset per request", "for at in self.rate or []", "for at in []"),
    ("webhooks", "dedupe by deliveries only", 'self.tape.ask("findRun", requested) if "findRun" in self.options else None', "None"),
    ("webhooks", "dedupe by the run receipt only", "next((one[1] for one in self.deliveries if one[0] == requested), None)", "None"),
    ("webhooks", "the pending limit > for >=", "if number(pending) >= number(limit):", "if number(pending) > number(limit):"),
    ("webhooks", "the default pending limit 2", "DEFAULT_MAX_PENDING_RUNS: Final = 3", "DEFAULT_MAX_PENDING_RUNS: Final = 2"),
    ("webhooks", "maxPendingRuns ignored", 'trigger.get("maxPendingRuns", DEFAULT_MAX_PENDING_RUNS)', "DEFAULT_MAX_PENDING_RUNS"),
    ("webhooks", "a paused webhook admitted", 'if not js_truthy(trigger["enabled"]) and not self.by_person:', "if False:"),
    ("webhooks", "the person's Run now refused while paused", 'if not js_truthy(trigger["enabled"]) and not self.by_person:',
     'if not js_truthy(trigger["enabled"]):'),
    ("webhooks", "filter values not trimmed", "want = to_lower(js_trim(expected))", "want = to_lower(expected)"),
    ("webhooks", "payload values compared case by case", "to_lower(js_trim(js_to_string(value))) == want",
     "js_trim(js_to_string(value)) == want"),
    ("webhooks", "Python's \\d for a list index", '_INDEX: Final = re.compile(r"[0-9]+")', '_INDEX: Final = re.compile(r"\\d+")'),
    ("webhooks", "Python's str() for a payload value", "to_lower(js_trim(js_to_string(value))) == want",
     "to_lower(js_trim(str(value))) == want"),
    ("webhooks", "null and booleans never matched", "return value is None or isinstance(value, str | bool) or is_js_number(value)",
     "return isinstance(value, str) or is_js_number(value)"),
    ("webhooks", "a list searched item by item at an index", "        if _INDEX.fullmatch(step):", "        if False:"),
    ("app_events", "the text filter on Python's json.dumps", "js_json_dumps(record)", '__import__("json").dumps(record)'),
    ("app_events", "a run merged at 20 events", "number(inner[\"events\"]) >= MAX_EVENTS_PER_RUN", "number(inner[\"events\"]) > MAX_EVENTS_PER_RUN"),
    ("app_events", "the app pending limit > for >=", 'number(self.tape.ask("pending", trigger["key"])) >= DEFAULT_MAX_PENDING_RUNS',
     'number(self.tape.ask("pending", trigger["key"])) > DEFAULT_MAX_PENDING_RUNS'),
    ("app_events", "an event rejected after 4 failures", "POISON_TRIES: Final = 5", "POISON_TRIES: Final = 4"),
    ("app_events", "the cursor not moved to the batch's own", "next_seq = js_math_max(next_seq, self.ack)", "pass"),
    ("app_events", "a reconnect problem kept after a message", 'del trigger["problem"]', "pass"),
    ("app_events", "tooMany kept from another day", 'cast(Row, skipped).get("day") == day', "True"),
    ("app_events", "a paused automation's event started", 'if not js_truthy(trigger["enabled"]):', "if False:"),
    ("app_events", "the filtered count not kept", 'trigger["filtered"] = number(trigger["filtered"]) + 1', "pass"),
    ("app_events", "filter words not lower-cased", "wanted = to_lower(js_trim(raw))", "wanted = js_trim(raw)"),
    ("app_events", "the user_name field not read", '"user", "user_name", "username"', '"user", "username"'),
    ("app_events", "the username field not read", '"user_name", "username", "email"', '"user_name", "email"'),
    ("app_events", "the channel_name field not read", '"channel", "channel_name", "tags"', '"channel", "tags"'),
    ("waits", "expiry wins over met", 'if js_truthy(verdict["met"]):', 'if js_truthy(verdict["met"]) and not expired:'),
    ("waits", "Python's round for the hours", "hours = js_round(span)", "hours = round(span)"),
    ("waits", "the page backoff without its cap", "js_math_min(URL_CHECK_MS * _power_of_two(errors), URL_BACKOFF_MAX_MS)",
     "URL_CHECK_MS * _power_of_two(errors)"),
    ("waits", "2 ** errors overflowing", "URL_CHECK_MS * _power_of_two(errors)", "URL_CHECK_MS * 2.0**errors"),
    ("waits", "errors kept after a good check", 'number(wait["errors"]) + 1 if failed else 0', 'number(wait["errors"]) + 1 if failed else wait["errors"]'),
    ("waits", "the follow-up after the remove", """        if status == "fired" and js_truthy(wait["followUp"]):
            with suppress(CallThrew):
                tape.tell("followUp", wait["key"])
        waits.remove(wait)
        tape.tell("save")""", """        waits.remove(wait)
        tape.tell("save")
        if status == "fired" and js_truthy(wait["followUp"]):
            with suppress(CallThrew):
                tape.tell("followUp", wait["key"])"""),
    ("waits", "the ending not saved before its post", """    if decided:
        tape.tell("save")""", "    pass"),
    ("waits", "a follow-up for an expired wait", 'if status == "fired" and js_truthy(wait["followUp"]):', 'if js_truthy(wait["followUp"]):'),
)  # fmt: skip

# The deliberate bugs in the server's recorders and their wiring: (kind, name, file, its text, the bug).
RECORDER_BUGS: Final = (
    ("webhook", "the payload shown without a filter", "automation-admit-shadow.ts",
     "return !this.view.byPerson && filter != null && Object.keys(filter).length > 0;", "return true;"),
    ("webhook", "a payload value under a filter path not kept", "automation-admit-shadow.ts",
     "return ends || !primitive(node) ? kept(node, spend) : null;", "return !primitive(node) ? kept(node, spend) : null;"),
    ("app", "a text filter shown only the other keys' fields", "automation-admit-shadow.ts",
     'if (key === "text") fields = null;', 'if (key === "text") continue;'),
    ("webhook", "the delivery id shown as it is", "automation-admit-shadow.ts",
     'delivery: ids ? this.tape.key("delivery", this.requested) : null', "delivery: ids ? this.requested : null"),
    ("webhook", "the delivery's own secret not checked", "automation-admit-shadow.ts",
     "if (heldInAdmit(sent, secret)) return true;", 'if (heldInAdmit(sent, "")) return true;'),
    ("webhook", "the secret mark not lower-cased", "automation-admit-shadow.ts",
     "if (lower.includes(SECRET_MARK) ||", "if (text.includes(SECRET_MARK) ||"),
    ("webhook", "a held secret not checked lower-cased", "automation-admit-shadow.ts",
     "(lower !== text && scrubHeldSecrets(lower) !== lower)", "false"),
    ("app", "the event data's JSON not checked", "automation-admit-shadow.ts",
     'return anyText(sent, holds) || asJson.some((value) => holds(JSON.stringify(value) ?? ""));', "return anyText(sent, holds);"),
    ("webhook", "a generated delivery id given a key", "automation-admit-shadow.ts",
     'return id !== "" && id === this.requested ? this.tape.key("delivery", id) : "new";', 'return this.tape.key("delivery", id);'),
    ("webhook", "the run receipt's answer not recorded", "automation-admit-shadow.ts",
     ": found ? this.run((found as { id: string }).id) : null]);", ": null]);"),
    ("webhook", "a callback called without its own this", "automation-admit-shadow.ts",
     "const receiver = this === wrapped ? own : this;", "const receiver = undefined;"),
    ("app", "a callback's throw swallowed", "automation-admit-shadow.ts",
     """        tape.threw(error, () => (before ? ["threw", threwMark(error).threw] : call(args, threwMark(error))));
        throw error;""", """        tape.threw(error, () => (before ? ["threw", threwMark(error).threw] : call(args, threwMark(error))));
        return undefined;"""),
    ("app", "a callback called twice", "automation-admit-shadow.ts",
     "answer = original.apply(receiver, args);", "original.apply(receiver, args); answer = original.apply(receiver, args);"),
    ("app", "a merge recorded as merged whatever it did", "automation-admit-shadow.ts", "merged: out !== null };", "merged: true };"),
    ("wait", "a verdict's met not recorded", "automation-admit-shadow.ts", "met: verdict.met, ", "met: false, "),
    ("app", "the event id shown as it is", "automation-admit-shadow.ts",
     'seq: event.seq, id: tape.key("event", event.id),', "seq: event.seq, id: event.id,"),
    ("app", "the data shown for every event", "automation-admit-shadow.ts",
     "...(reads ? { data: fields ? namedFields(data, fields, spend) : data } : {}),", "data,"),
    ("wait", "a wait's label shown", "automation-admit-shadow.ts",
     'key: this.tape.key("wait", wait), kind: wait.condition.kind,', 'key: this.tape.key("wait", wait), label: wait.label, kind: wait.condition.kind,'),
    ("webhook", "the delivery's secret not given to the recorder", "webhooks.ts",
     "this.dispatch(trigger, event, byPerson, secret);", "this.dispatch(trigger, event, byPerson);"),
    ("webhook", "an attempt not recorded", "webhooks.ts", "    this.shown?.attempted(details);\n", ""),
    ("app", "the event block not measured", "app-triggers.ts", "      this.shown?.block(block);\n", ""),
    ("app", "the save's cursor recorded as the manager's", "app-triggers.ts",
     "this.shown?.saved(overrides.cursor ?? this.cursor);", "this.shown?.saved(this.cursor);"),
)  # fmt: skip


def _driver(
    node: str, kind: str, first: int, count: int, out: Path, mutant: dict[str, str] | None = None
) -> dict[str, Any]:
    request = {
        "seed": SEED,
        "kind": kind,
        "first": first,
        "count": count,
        "identity": True,
        **({"mutant": mutant} if mutant else {}),
    }
    with out.open("w", encoding="utf-8") as sink:
        result = subprocess.run(
            [node, "--experimental-strip-types", "--no-warnings", str(DRIVER)],
            input=json.dumps(request), stdout=sink, stderr=subprocess.PIPE, text=True, cwd=DRIVER.parent, timeout=1_800,
            check=False,
        )  # fmt: skip
    if result.returncode != 0:
        return {"failed": result.stderr[-3000:]}
    return cast(dict[str, Any], js_json_loads(out.read_text("utf-8")))


@pytest.fixture(scope="module")
def node() -> str:
    found, reason = node_24()
    if found is None:
        pytest.skip(reason)
    return found


@pytest.fixture(scope="module")
def batches(node: str) -> Iterator[list[Path]]:
    with tempfile.TemporaryDirectory(prefix="omb-admit-parity-") as folder:
        jobs = [(kind, first) for kind, states in STATES.items() for first in range(0, states, BATCH)]
        paths = [Path(folder) / f"{kind}-{first}.json" for kind, first in jobs]
        with ThreadPoolExecutor(WORKERS) as pool:
            done = list(
                pool.map(
                    lambda job: _driver(node, job[0], job[1], BATCH, Path(folder) / f"{job[0]}-{job[1]}.json"), jobs
                )
            )
        assert not [one for one in done if "failed" in one], [one["failed"] for one in done if "failed" in one][:1]
        yield paths


def _batch(path: Path) -> tuple[dict[str, Any], list[dict[str, Any]]]:
    batch = cast(dict[str, Any], js_json_loads(path.read_text("utf-8")))
    return batch, cast(list[dict[str, Any]], batch.pop("shows"))


def _result(show: dict[str, Any]) -> str:
    try:
        differs, skipped = shadow.compare_admit(show)
    except shadow.MalformedShadow as error:
        return f"malformed: {error}"
    except Exception as error:
        return f"raised {type(error).__name__}: {error}"
    return f"skipped:{skipped}" if skipped else ("ok" if not differs else ",".join(differs))


def _shown_beyond_its_need(show: dict[str, Any]) -> str | None:
    """A payload shown without the filter that reads it, or event data with no bound trigger whose filter reads it."""
    shown = show["input"]
    if shown["kind"] == "webhook":
        event, trigger = shown["event"], shown["trigger"]
        if "payload" in event and ("payloadFilter" not in trigger or shown["byPerson"]):
            return "a payload no filter reads"
        if "eventName" in event and not trigger.get("eventTypes"):
            return "an event name no event type reads"
    if shown["kind"] == "app":
        filtering = {
            trigger["remote"] for trigger in shown["triggers"] if "filter" in trigger and trigger["app"] != "gmail"
        }
        if any("data" in event and event["trigger"] not in filtering for event in shown["events"]):
            return "event data no filter reads"
    return None


def test_the_port_agrees_with_every_decision_the_server_shows(batches: list[Path]) -> None:
    results: Counter[str] = Counter()
    by_kind: Counter[str] = Counter()
    seen: Counter[str] = Counter()
    skipped: Counter[str] = Counter()
    states = identical = 0
    different: list[str] = []
    leaks: list[str] = []
    beyond: list[str] = []
    for path in batches:
        batch, shows = _batch(path)
        states += batch["states"]
        identical += batch["identical"]
        different += [f"{path.stem}:{index}" for index in batch["different"]]
        leaks += batch["leaks"]
        skipped.update(batch["skipped"])
        for show in shows:
            result = _result(show)
            results[result] += 1
            by_kind[f"{show['input']['kind']}:{result}"] += 1
            reason = _shown_beyond_its_need(show)
            if reason:
                beyond.append(reason)
        seen.update(coverage(shows))
    print(f"\nadmit parity: {states} states, {sum(results.values())} decisions shown: {dict(sorted(by_kind.items()))}")
    print(f"not shown (counted by the server): {dict(skipped)}; identical with the shadow off: {identical}")
    print("coverage:", dict(sorted(seen.items())))
    assert states == sum(STATES.values())
    assert not different, f"states that ran otherwise with the shadow on: {different[:20]}"
    assert identical == states
    assert not leaks, leaks[:20]
    assert not beyond, Counter(beyond)
    assert set(results) <= {"ok", "skipped:thrown"}, results
    assert results["skipped:thrown"] <= results["ok"] // 1_000, results
    assert results["ok"] >= 40_000, results
    assert set(skipped) == {"held"} and skipped["held"] >= 100, skipped
    for kind, least in (("webhook", 25_000), ("app", 5_000), ("wait", 5_000)):
        assert by_kind[f"{kind}:ok"] >= least, kind
    for found in (
        "webhook admitted:its id", "webhook admitted:new id", "webhook duplicate by the run receipt",
        "webhook duplicate by its deliveries", "webhook ignored:Event", "webhook ignored:Field", "webhook by the person",
        "webhook failed:409:This webhook is paused", "webhook failed:410:The assigned MAUS no lon",
        "webhook failed:429:This webhook already has", "webhook room post in flight", "webhook payload filtered",
        "app started", "app joined", "app duplicate", "app filtered", "app rejected", "app skipped", "app merge full",
        "app merge joined", "app data filtered", "app rethrown", "app event:account_expired", "app event:trigger_disabled",
        "app event:test", "wait ended:expired", "wait ended:fired", "wait posted and removed", "wait post:False",
        "wait post:threw", "wait followUp", "wait card", "wait rechecked:url", "wait rechecked:file",
    ):  # fmt: skip
        assert seen[found] >= 20, found
    for rare in ("webhook failed:429:Webhook rate limit excee", "webhook rate list full", "webhook a callback threw", "app poisoned",
                 "wait ended:stopped"):  # fmt: skip
        assert seen[rare] >= 1, rare


def _mutant(module: types.ModuleType, old: str, new: str) -> types.ModuleType:
    source = Path(cast(str, module.__file__)).read_text("utf-8")
    assert source.count(old) == 1, old
    name = f"{module.__name__}_mutant"
    copy_module = types.ModuleType(name)
    copy_module.__package__ = module.__package__
    copy_module.__file__ = module.__file__
    sys.modules[name] = copy_module
    try:
        exec(compile(source.replace(old, new), cast(str, module.__file__), "exec"), copy_module.__dict__)  # noqa: S102
    finally:
        del sys.modules[name]
    return copy_module


def test_each_deliberate_bug_in_the_port_is_caught(batches: list[Path], monkeypatch: pytest.MonkeyPatch) -> None:
    modules = {"webhooks": webhooks_module, "app_events": app_events_module, "waits": waits_module}
    corpus: dict[str, list[dict[str, Any]]] = {"webhooks": [], "app_events": [], "waits": []}
    for path in batches:
        kind = path.stem.split("-")[0]
        target = {"webhook": "webhooks", "app": "app_events", "wait": "waits"}[kind]
        corpus[target] += _batch(path)[1]
    unmutated = {name: [_result(show) for show in shows] for name, shows in corpus.items()}
    caught: dict[str, int] = {}
    for module_name, name, old, new in PORT_BUGS:
        monkeypatch.setattr(shadow, f"automation_{module_name}", _mutant(modules[module_name], old, new))
        shows = corpus[module_name]
        caught[name] = sum(
            1 for show, before in zip(shows, unmutated[module_name], strict=True) if _result(show) != before
        )
        monkeypatch.setattr(shadow, f"automation_{module_name}", modules[module_name])
    assert [_result(show) for show in corpus["waits"][:2_000]] == unmutated["waits"][:2_000]
    print(f"\ndeliberate bugs in the port ({len(PORT_BUGS)}):", caught)
    assert all(count > 0 for count in caught.values()), caught


def test_each_deliberate_bug_in_the_recorders_is_caught(node: str) -> None:
    with tempfile.TemporaryDirectory(prefix="omb-admit-mutants-") as folder:

        def run(bug: tuple[str, str, str, str, str]) -> tuple[str, str]:
            kind, name, file, old, new = bug
            batch = _driver(
                node,
                kind,
                0,
                MUTANT_STATES[kind],
                Path(folder) / f"{abs(hash(name))}.json",
                {"file": file, "old": old, "new": new},
            )
            if "failed" in batch:
                return name, "the driver failed" if "exactly once" not in batch["failed"] else "NOT APPLIED"
            shows = cast(list[dict[str, Any]], batch["shows"])
            ways = [
                *(["differed"] if any(_result(show) not in ("ok", "skipped:thrown") for show in shows) else []),
                *(["ran otherwise"] if batch["different"] else []),
                *(["leaked"] if batch["leaks"] or any(_shown_beyond_its_need(show) for show in shows) else []),
            ]
            return name, ",".join(ways)

        with ThreadPoolExecutor(WORKERS) as pool:
            caught = dict(pool.map(run, RECORDER_BUGS))
    print(f"\ndeliberate bugs in the recorders ({len(RECORDER_BUGS)}):", caught)
    assert "NOT APPLIED" not in caught.values(), caught
    assert all(caught.values()), caught


def _tampered(shows: list[dict[str, Any]], kind: str, change: Any) -> dict[str, Any] | None:
    for show in shows:
        if show["input"]["kind"] != kind or _result(show) != "ok":
            continue
        changed = copy.deepcopy(show)
        if change(changed["output"]):
            return changed
    return None


def test_a_value_of_another_type_than_the_servers_differs(batches: list[Path]) -> None:
    shows = [show for path in batches[:: max(1, len(batches) // 6)] for show in _batch(path)[1]]

    def duplicate_as_number(output: dict[str, Any]) -> bool:
        if "receipt" not in output:
            return False
        output["receipt"]["duplicate"] = int(output["receipt"]["duplicate"])
        return True

    def enabled_as_number(output: dict[str, Any]) -> bool:
        if not output["triggers"]:
            return False
        output["triggers"][0]["enabled"] = int(output["triggers"][0]["enabled"])
        return True

    def follow_up_as_number(output: dict[str, Any]) -> bool:
        if not output["waits"]:
            return False
        output["waits"][0]["followUp"] = int(output["waits"][0]["followUp"])
        return True

    for kind, change, part in (
        ("webhook", duplicate_as_number, "result"),
        ("app", enabled_as_number, "triggers"),
        ("wait", follow_up_as_number, "waits"),
    ):
        changed = _tampered(shows, kind, change)
        assert changed is not None, kind
        assert _result(changed) == part, (kind, _result(changed))
