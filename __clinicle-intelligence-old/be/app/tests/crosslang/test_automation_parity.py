"""The automation read routes (automation/views.py, routes.py) against the Node server's own reads.

automation_driver.ts walks the seeded scheduling states of tick_states.ts and hand-edited routines files of its own,
and at each snapshot answers the routine list (every query shape, three readers: one who sees everything, a member,
a Team Cloud reader whose threads and private routines are filtered), the wake hold (frozen or not) and the webhook
list as the TypeScript routes do. The Python endpoint answers the same asks through python-app/host.ts itself, served
by the driver: the bodies, as the server's forward re-sends them, must be identical. Then each deliberate bug, applied
alone to a copy of the port, must make some answer differ.
"""

from __future__ import annotations

import asyncio
import json
import secrets
import subprocess
import sys
import tempfile
import types
from collections import Counter
from collections.abc import Sequence
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass, field
from pathlib import Path
from typing import IO, Any, Final, cast

import pytest
from starlette.requests import Request

import clinicle_app.automation.routes as routes_module
import clinicle_app.automation.views as views_module
from clinicle_app.automation.routes import AutomationEndpoint
from clinicle_app.core.host import HostClient, HostError
from clinicle_app.core.jscompat import js_json_dumps, js_json_loads
from clinicle_app.core.principal import Principal

from ..contract.launcher import node_24

pytestmark = pytest.mark.crosslang

DRIVER: Final = Path(__file__).with_name("automation_driver.ts")
SEED: Final = 11
STATES: Final = 500
CUSTOM: Final = 200
ZONES: Final = ("UTC", "America/New_York", "Asia/Kolkata", "Australia/Lord_Howe")
WORKERS: Final = 4
# One snapshot in this many is kept, with everything the host said of it, to replay the deliberate bugs against.
RECORD_EVERY: Final = 4

# (name, file, the port's text, the bug)
BUGS: Final = (
    (
        "failure streak counts missed runs",
        "views",
        '_is_one_of(_get(run, "status"), ("failed", "completed"))',
        '_is_one_of(_get(run, "status"), ("failed", "completed", "missed"))',
    ),
    ("outcomes not reversed before the sort", "views", "    outcomes.reverse()\n", ""),
    (
        "week window inclusive at its edge",
        "views",
        "_below(_outcome_time(run), now - WEEK_MS)",
        "_at_most(_outcome_time(run), now - WEEK_MS)",
    ),
    (
        "week runs count cancelled",
        "views",
        'WEEK_STATUSES: Final = ("completed", "failed", "missed")',
        'WEEK_STATUSES: Final = ("completed", "failed", "missed", "cancelled")',
    ),
    (
        "4 newest runs per automation, not 5",
        "views",
        "NEWEST_RUNS_PER_AUTOMATION: Final = 5",
        "NEWEST_RUNS_PER_AUTOMATION: Final = 4",
    ),
    ("a seen problem run kept in the window", "views", '(problem and not js_truthy(_get(run, "seenAt")))', "problem"),
    (
        "from compared exclusively",
        "views",
        "number = js_number(value)\n    return not math.isnan(number) and number >= bound",
        "number = js_number(value)\n    return not math.isnan(number) and number > bound",
    ),
    (
        "thread matched loosely",
        "views",
        'if _get(run, "threadId") == thread]',
        'if str(_get(run, "threadId")) == thread]',
    ),
    (
        "routine thread hidden without filtersThreads",
        "views",
        "    if not seen.filters_threads:\n        return routine\n",
        "",
    ),
    (
        "a run's empty thread id asked as hidden",
        "views",
        "not isinstance(value := _get(run, key), str) or not value or",
        "not isinstance(value := _get(run, key), str) or",
    ),
    (
        "a routine's runs found by the text of its id",
        "views",
        'grouped.get(same_value_zero_key(_get(routine, "id")), [])',
        'grouped.get(same_value_zero_key(str(_get(routine, "id"))), [])',
    ),
    (
        "runs of one time in reverse order",
        "views",
        'return sorted(selected, key=lambda run: float(cast(float, _get(run, "scheduledFor"))), reverse=True)',
        'return sorted(selected, key=lambda run: float(cast(float, _get(run, "scheduledFor"))))[::-1]',
    ),
    (
        "foreign paths kept with their trailing punctuation",
        "views",
        '_TRAILING_PUNCTUATION.sub("", match.group(0), count=1)',
        "match.group(0)",
    ),
    ("up to 4 foreign paths named", "views", "return list(found)[:3]", "return list(found)[:4]"),
    (
        "the warning on the run's computer, not cloud's",
        "views",
        'host = "linux" if _get(routine, "runOn") == "cloud" else platform',
        "host = platform",
    ),
    (
        "attempts of hidden webhooks kept",
        "views",
        "if seen.everything or same_value_zero_key",
        "if True or same_value_zero_key",
    ),
    (
        "a wrong-typed prompt read as text",
        "views",
        "    if isinstance(text, str):\n        return text\n",
        "    return str(text)\n",
    ),
    (
        "a listed run given the view of the run at its place in the list",
        "routes",
        "listed_shown = [run_shown[position[id(run)]] for run in listed]",
        "listed_shown = [run_shown[index] for index, _ in enumerate(listed)]",
    ),
    (
        "a run the server cannot copy listed all the same",
        "views",
        "                raise JsTypeError(message)\n",
        "                break\n",
    ),
    (
        "a run the server cannot copy refused outside the window",
        "views",
        "        for run in selected:\n            if (message",
        "        for run in runs:\n            if (message",
    ),
    ("frozen ignored by the wake hold", "routes", 'if state.get("frozen") is True:', "if False:"),
    (
        "routines' threads never hidden",
        "routes",
        'view = Seen(False, seen.get("filtersThreads") is True, frozenset(cast(list[str], hidden)))',
        'view = Seen(False, seen.get("filtersThreads") is True, frozenset())',
    ),
)


@dataclass
class Outcome:
    compared: int = 0
    differing: list[str] = field(default_factory=list[str])
    coverage: Counter[str] = field(default_factory=Counter[str])
    snapshots: int = 0
    moving: int = 0
    kept: list[dict[str, Any]] = field(default_factory=list[dict[str, Any]])


class RecordedHost:
    """The host's answers about kept snapshots, as the driver recorded them."""

    def __init__(self) -> None:
        self.asks: dict[str, tuple[dict[str, Any], dict[str, Any]]] = {}

    def keep(self, snapshot: dict[str, Any]) -> None:
        self.asks.clear()
        for ask in snapshot["asks"]:
            self.asks[ask["rid"]] = (ask, snapshot["record"])

    async def auto_state(self, rid: str) -> dict[str, object]:
        ask, record = self.asks[rid]
        return cast(dict[str, object], js_json_loads(record[ask["viewer"]][ask["path"]]))


def _principal(rid: str) -> Principal:
    return Principal(kind="loopback", scopes=("admin", "client"), request_id=rid, issued_at_ms=0)


async def _receive() -> dict[str, object]:
    return {"type": "http.request", "body": b"", "more_body": False}


async def _python_answer(endpoint: AutomationEndpoint, ask: dict[str, str]) -> dict[str, object]:
    scope = {
        "type": "http", "method": "GET", "path": ask["path"], "raw_path": ask["path"].encode(),
        "query_string": ask["query"].encode(), "headers": [], "state": {"principal": _principal(ask["rid"])},
    }  # fmt: skip
    try:
        response = await endpoint.respond(Request(scope, _receive))
    except HostError as error:
        return {"status": -1, "body": str(error)}
    body = bytes(response.body).decode("utf-8")
    # What the server's forward sends on: the reply parsed with JSON.parse and written with JSON.stringify.
    return {"status": response.status_code, "body": js_json_dumps(js_json_loads(body))}


def _covered(coverage: Counter[str], ask: dict[str, str], answer: dict[str, Any]) -> None:
    coverage[f"{ask['path']} {answer['status']}"] += 1
    if answer["status"] != 200:
        coverage[f"thrown {json.loads(answer['body']).get('error', '')[:40]}"] += 1
        return
    body = json.loads(answer["body"])
    if ask["path"] == "/api/routines":
        for routine in body["routines"]:
            for name in ("failureStreak", "weekRuns", "warning"):
                coverage[name] += name in routine
        coverage["routines shown"] += len(body["routines"])
        coverage["runs shown"] += len(body["runs"])
        coverage["many runs"] += len(body["runs"]) >= 500
        coverage[f"query {ask['query'].split('=')[0] or 'none'}"] += 1
    elif ask["path"] == "/api/webhooks":
        coverage["webhooks shown"] += len(body["webhooks"])
        coverage["attempts shown"] += len(body["attempts"])
    else:
        coverage[f"wake {body.get('reason', body['hold'])}"] += 1


class Driver:
    def __init__(self, node: str, root: Path) -> None:
        self.key = secrets.token_bytes(32)
        self.socket = str(root / "host.sock")
        self.errors = root / "driver.err"
        self.stderr = self.errors.open("wb")
        self.process = subprocess.Popen(
            [node, "--experimental-strip-types", "--no-warnings", str(DRIVER), self.socket, self.key.hex()],
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=self.stderr, cwd=DRIVER.parent,
            env={"HOME": str(root), "OMB_DATA_DIR": str(root), "PATH": str(Path(node).parent), "TZ": "UTC"},
        )  # fmt: skip
        ready = self.read()
        assert ready.get("ready"), (root / "driver.err").read_text("utf-8")[-3000:]

    def read(self) -> dict[str, Any]:
        line = cast(IO[bytes], self.process.stdout).readline()
        if not line:
            raise AssertionError(f"the driver stopped:\n{self.errors.read_text('utf-8', 'replace')[-3000:]}")
        return cast(dict[str, Any], json.loads(line))

    def send(self, message: dict[str, object]) -> None:
        stdin = cast(IO[bytes], self.process.stdin)
        stdin.write(json.dumps(message).encode() + b"\n")
        stdin.flush()

    def close(self) -> None:
        if self.process.poll() is None:
            self.send({"op": "end"})
            cast(IO[bytes], self.process.stdin).close()
            try:
                self.process.wait(timeout=20)
            except subprocess.TimeoutExpired:
                self.process.kill()
                self.process.wait()
        self.stderr.close()


def _share(total: int, part: int) -> tuple[int, int]:
    size = -(-total // WORKERS)
    return min(total, part * size), max(0, min(size, total - part * size))


def _compare(node: str, states: int, custom: int) -> Outcome:
    def one(part: int) -> Outcome:
        with tempfile.TemporaryDirectory(prefix="omb-auto-", dir="/tmp") as name:
            driver = Driver(node, Path(name))
            try:
                return asyncio.run(_session(driver, _share(states, part), _share(custom, part)))
            finally:
                driver.close()

    with ThreadPoolExecutor(WORKERS) as pool:
        parts = list(pool.map(one, range(WORKERS)))
    merged = Outcome()
    for part in parts:
        merged.compared += part.compared
        merged.differing += part.differing
        merged.coverage.update(part.coverage)
        merged.snapshots += part.snapshots
        merged.moving += part.moving
        merged.kept += part.kept
    return merged


async def _session(driver: Driver, states: tuple[int, int], custom: tuple[int, int]) -> Outcome:
    host = HostClient(driver.socket, driver.key)
    endpoint = AutomationEndpoint(host=host)
    outcome = Outcome()
    try:
        message = {"op": "run", "seed": SEED, "first": states[0], "count": states[1], "zones": list(ZONES)}
        driver.send({**message, "customFirst": custom[0], "customCount": custom[1], "record": RECORD_EVERY})
        while True:
            snapshot = driver.read()
            if snapshot["op"] == "done":
                outcome.snapshots, outcome.moving = snapshot["snapshots"], snapshot["moving"]
                return outcome
            for ask, expected in zip(snapshot["asks"], snapshot["ts"], strict=True):
                answered = await _python_answer(endpoint, ask)
                outcome.compared += 1
                _covered(outcome.coverage, ask, expected)
                if answered != expected:
                    outcome.differing.append(
                        f"snapshot {snapshot['id']} {ask['viewer']} {ask['path']}?{ask['query']}:\n"
                        f"  ts {str(expected)[:600]}\n  py {str(answered)[:600]}"
                    )
            if "record" in snapshot:
                outcome.kept.append(snapshot)
            driver.send({"op": "next"})
    finally:
        await host.aclose()


@pytest.fixture(scope="module")
def node() -> str:
    binary, reason = node_24()
    if binary is None:
        pytest.skip(reason)
    return binary


@pytest.fixture(scope="module")
def outcome(node: str) -> Outcome:
    return _compare(node, STATES, CUSTOM)


def test_every_read_answers_as_the_server_does(outcome: Outcome) -> None:
    assert not outcome.differing, f"{len(outcome.differing)} of {outcome.compared} differ:\n" + "\n".join(
        outcome.differing[:6]
    )
    print(
        f"automation parity: {outcome.compared} compared over {outcome.snapshots} snapshots; {dict(outcome.coverage)}"
    )


def test_the_corpus_reaches_every_part_of_the_reads(outcome: Outcome) -> None:
    covered = outcome.coverage
    assert outcome.compared >= 20_000 and outcome.snapshots >= 2_500, (outcome.compared, outcome.snapshots)
    for name in ("failureStreak", "weekRuns", "warning", "many runs", "webhooks shown", "attempts shown"):
        assert covered[name] >= 20, (name, covered)
    for reason in ("wake running", "wake due", "wake False"):
        assert covered[reason] >= 20, (reason, covered)
    thrown = [key for key in covered if key.startswith("thrown ")]
    assert any("matchAll" in key for key in thrown) and any("primitive" in key for key in thrown), thrown
    assert any("iterable" in key for key in thrown), thrown
    assert covered["/api/routines 200"] >= 10_000, covered


def _mutant(file: str, old: str, new: str) -> types.ModuleType:
    module_of = {"views": views_module, "routes": routes_module}[file]
    path = Path(cast(str, module_of.__file__))
    source = path.read_text("utf-8")
    assert source.count(old) == 1, old
    name = f"clinicle_app.automation._{file}_mutant"
    module = types.ModuleType(name)
    module.__package__ = "clinicle_app.automation"
    module.__file__ = str(path)
    sys.modules[name] = module
    try:
        exec(compile(source.replace(old, new), str(path), "exec"), module.__dict__)  # noqa: S102
    finally:
        del sys.modules[name]
    return module


def _patched(monkeypatch: pytest.MonkeyPatch, file: str, mutant: types.ModuleType) -> None:
    if file == "routes":
        monkeypatch.setattr(routes_module.AutomationEndpoint, "respond", mutant.AutomationEndpoint.respond)
        return
    for name in dir(mutant):
        if hasattr(routes_module, name) and getattr(routes_module, name) is getattr(views_module, name, None):
            monkeypatch.setattr(routes_module, name, getattr(mutant, name))


async def _replay(snapshots: Sequence[dict[str, Any]], *, first_only: bool) -> int:
    """Asks of the kept snapshots answered by the endpoint as it is now, against what was recorded: how many differ."""
    host = RecordedHost()
    endpoint = routes_module.AutomationEndpoint(host=cast(HostClient, host))
    differing = 0
    for snapshot in snapshots:
        host.keep(snapshot)
        for ask, expected in zip(snapshot["asks"], snapshot["ts"], strict=True):
            if await _python_answer(endpoint, ask) != expected:
                differing += 1
                if first_only:
                    return differing
    return differing


def test_the_kept_snapshots_replay_alike(outcome: Outcome) -> None:
    assert len(outcome.kept) >= 600, len(outcome.kept)
    assert asyncio.run(_replay(outcome.kept, first_only=False)) == 0


def test_each_deliberate_bug_is_caught(outcome: Outcome) -> None:
    custom_first = sorted(outcome.kept, key=lambda snapshot: -len(snapshot["asks"]))
    caught: dict[str, int] = {}
    for name, file, old, new in BUGS:
        with pytest.MonkeyPatch.context() as monkeypatch:
            _patched(monkeypatch, file, _mutant(file, old, new))
            caught[name] = asyncio.run(_replay(custom_first, first_only=True))
    missed = [name for name, count in caught.items() if count == 0]
    assert not missed, f"not caught: {missed}"
    assert len(caught) >= 10
    print(f"automation deliberate bugs: {len(caught)} of {len(caught)} caught")
