"""The ported semantic layer (agentplatform/semantic: the registry, interpretation, the keyword index, the two LangGraph
workflows and what they use) does as the Node server's does.

semantic_recorder.ts records Node's own semantic tests (analytics, contracts, governance, latch, onboarding, recovery:
real discovery, profiling, planner and SQL on synthetic rows) and a seeded fuzz of the registry, the questions and the
index (semantic_fuzz.record.ts); semantic_replay.py makes the port do each operation again and compares every call,
answer, refusal and row. Then each deliberate bug of semantic_graph_mutants.py, alone in a copy of the package, must
make some recording differ."""

from __future__ import annotations

import asyncio
import collections
import http.server
import importlib
import importlib.util
import json
import os
import shutil
import subprocess
import sys
import tempfile
import threading
from pathlib import Path
from types import ModuleType, SimpleNamespace
from typing import Any, ClassVar, Final

import pytest

pytest.importorskip("langgraph", reason="the `semantic` extra is not installed")

from clinicle_app.agentplatform import semantic
from clinicle_app.analytics import planner
from clinicle_app.analytics.catalog import validate_semantics
from clinicle_app.core import jscollate, nodetables
from clinicle_app.core.jscompat import js_json_dumps, js_json_loads

from ..contract.launcher import node_24
from . import semantic_pure_corpus as pure
from .semantic_graph_mutants import MUTANTS
from .semantic_replay import _canonical, replay_all

pytestmark = pytest.mark.crosslang

ROOT: Final = Path(__file__).resolve().parents[4]
DRIVER: Final = Path(__file__).with_name("semantic_pure_driver.ts")
CONFIG: Final = "be/app/tests/crosslang/semantic.vitest.config.ts"
PACKAGE: Final = Path(semantic.__file__).parent
MODULES: Final = (
    "store", "runs", "roles", "schemas", "clarifications", "readiness", "ambiguity", "profiling", "registry",
    "interpret", "retrieval", "checkpoint", "analytics_graph", "onboarding_graph",
)  # fmt: skip


@pytest.fixture(scope="module")
def recordings() -> Any:
    node, reason = node_24()
    if node is None:
        pytest.skip(reason)
    vitest = ROOT / "node_modules" / "vitest" / "vitest.mjs"
    if not vitest.exists():
        pytest.skip("needs pnpm install")
    with tempfile.TemporaryDirectory(prefix="omb-semantic-record-") as made:
        out = Path(made) / "recorded"
        environment = {
            "HOME": made, "PATH": os.pathsep.join([str(Path(node).parent), "/usr/bin", "/bin"]), "TZ": "UTC",
            "OMB_SEMANTIC_RECORD": str(out), "OMB_VITEST_WORKERS": "2",
        }  # fmt: skip
        result = subprocess.run(
            [node, str(vitest), "run", "--config", CONFIG, "--root", "."], cwd=ROOT, env=environment,
            capture_output=True, text=True, timeout=600, check=False,
        )  # fmt: skip
        assert result.returncode == 0, (result.stdout + result.stderr)[-6000:]
        found: list[Any] = [js_json_loads(path.read_text("utf-8")) for path in sorted(out.glob("*.json"))]
        # The short recordings first: a deliberate bug is mostly found by one of them, long before the random fuzz.
        found.sort(key=lambda one: (len(one["ops"]), one["file"], one["workspaceId"]))
        if jscollate.open_collation(found[0]["icu"], found[0]["locale"]) is None:
            pytest.skip("no ICU here orders as this Node does, which a schema fingerprint depends on")
        yield found


@pytest.fixture(scope="module")
def functions() -> Any:
    """Node's answers to the function corpus, the inputs as the port reads them, and the empty database the port's
    registry writes (a copy of the one Node made)."""
    node, reason = node_24()
    if node is None:
        pytest.skip(reason)
    with tempfile.TemporaryDirectory(prefix="omb-semantic-pure-") as made:
        home = Path(made)
        inputs = {
            "interpret": pure.interpretations(21, 12_000), "strategy": pure.strategies(22, 6000),
            "keys": pure.keys(23, 4000), "catalogs": pure.catalogs(24, 6000),
            "definitions": pure.definitions(25, 4000), "saver": pure.saver(26, 6000),
        }  # fmt: skip
        database = home / "node.db"
        request = {"held": pure.HELD, "snapshot": pure.SNAPSHOT, "database": str(home / "template.db"), **inputs}
        # The port's registry starts from the database as Node first made it.
        made_first = _run(node, {**{key: [] for key in inputs}, "held": pure.HELD, "snapshot": pure.SNAPSHOT,
                                 "database": str(home / "template.db")}, made)  # fmt: skip
        assert made_first["definitions"] == []
        shutil.copy(home / "template.db", database)
        expected = _run(node, {**request, "database": str(database)}, made)
        yield {
            "inputs": js_json_loads(json.dumps(inputs)), "expected": expected, "template": home / "template.db",
        }  # fmt: skip


def _run(node: str, request: dict[str, Any], home: str) -> Any:
    result = subprocess.run(
        [node, "--experimental-strip-types", "--no-warnings", str(DRIVER)], input=json.dumps(request),
        capture_output=True, text=True, timeout=600, check=False, cwd=DRIVER.parent,
        env={"HOME": home, "PATH": str(Path(node).parent)},
    )  # fmt: skip
    assert result.returncode == 0, result.stderr[-3000:]
    return js_json_loads(result.stdout)


class _Stubs:
    """The registry's SQL, discovery, roles and audit for the definitions corpus."""

    def connector(self, connector_id: str) -> Any:
        return {"id": connector_id, "name": "Plant"} if connector_id == "c1" else None

    def mapping_set(self, mapping_set_id: str, options: Any = None) -> Any:
        return None

    def list_mapping_sets(self, options: Any = None) -> list[Any]:
        return []

    def latest(self, connector_id: str) -> Any:
        return js_json_loads(json.dumps(pure.SNAPSHOT))

    def role_for(self, principal: Any, right: str) -> str:
        return "steward"

    def record(self, event: Any) -> int:
        return 0


async def _interpreted(port: Any, given: Any) -> Any:
    calls: list[Any] = []
    held = lambda text: text.replace(*pure.HELD)  # noqa: E731

    async def model(call: Any) -> Any:
        calls.append({"task": call.task, "maxOutputTokens": call.max_output_tokens, "system": call.system,
                      "user": call.user, "format": call.format})  # fmt: skip
        if given["reply"] is None:
            raise RuntimeError("no model")
        return planner.ModelReply(call.parse(given["reply"]), "m")

    interpreter = port.interpret.Interpreter(held, (lambda: model) if "reply" in given else None)
    views = given["views"]
    context = {
        "connectorId": given["connectorId"], "objects": given["objects"],
        "profiles": lambda name: views.get(name, {}).get("profiles", []),
        "mapped": lambda name: views.get(name, {}).get("mapped"), "metrics": lambda name: [],
    }  # fmt: skip
    answer: Any = js_json_loads(js_json_dumps(given["input"]) or "null")
    try:
        read = await interpreter.read(given["request"], answer, context)
        return {"ok": read, "input": answer, "calls": calls}
    except Exception as error:
        return {"crash": type(error).__name__, "calls": calls}


def _same_answer(ours: Any, theirs: Any) -> bool:
    """Equal; a crash of one is a crash of the other, whatever each runtime calls it."""
    if "crash" in theirs and "status" not in theirs:
        return (
            "crash" in ours
            and "status" not in ours
            and js_json_dumps(ours.get("calls")) == js_json_dumps(theirs.get("calls"))
        )
    if "status" in theirs:
        theirs = {key: value for key, value in theirs.items() if key != "crash"}
    return bool(js_json_dumps(ours) == js_json_dumps(theirs))


def _function_difference(port: Any, functions: Any, home: Path) -> str | None:
    """The first function case the port answers otherwise than Node, or None."""
    inputs, expected = functions["inputs"], functions["expected"]
    database = home / "definitions.db"
    shutil.copy(functions["template"], database)
    store = port.store.PlatformStore(database)
    store.run("PRAGMA synchronous = OFF")
    stubs = _Stubs()
    registry = port.registry.SemanticRegistry(store, stubs, stubs, stubs, stubs, lambda: 1000)

    def proposed(given: Any) -> Any:
        try:
            return {"ok": registry.propose(given["kind"], given["body"], "tester", {"submit": True})}
        except port.store.PlatformError as error:
            issues = {} if error.issues is None else {"issues": error.issues}
            return {"status": error.status, "message": str(error), **issues}

    saver = port.checkpoint.PlatformCheckpointSaver(store, lambda: 7)
    saver.create_tables()

    def tuple_of(found: Any) -> Any:
        """A CheckpointTuple as the TypeScript's reads: without the two keys only Python's checkpoints have."""
        if found is None:
            return None
        checkpoint = {key: value for key, value in found.checkpoint.items()
                      if key not in ("pending_sends", "updated_channels")}  # fmt: skip
        return {
            "config": found.config,
            "checkpoint": checkpoint,
            "metadata": found.metadata,
            "pendingWrites": [list(write) for write in found.pending_writes],
            **({"parentConfig": found.parent_config} if found.parent_config else {}),
        }

    def saved(given: Any) -> Any:
        op, config = given["op"], given.get("config")
        if op == "put":
            return saver.put(config, given["checkpoint"], given["metadata"], {})
        if op == "putWrites":
            writes = [(channel, value) for channel, value in given["writes"]]
            return saver.put_writes(config, writes, given["task"], given["path"] or "")
        if op == "getTuple":
            return tuple_of(saver.get_tuple(config))
        if op == "list":
            return [tuple_of(found) for found in saver.list(config, **given["options"])]
        return saver.compact(given["thread"]) if op == "compact" else saver.delete_thread(given["thread"])

    async def every() -> str | None:
        answers: dict[str, Any] = {
            "definitions": proposed,
            "interpret": lambda given: _interpreted(port, given),
            "strategy": lambda given: {
                **port.profiling.strategy_for(given["column"], given["classification"], given["objectName"]),
                "tenant": port.profiling.looks_like_tenant(given["column"]["name"]),
            },
            "keys": lambda text: [port.registry.concept_key_of(text), port.retrieval.pattern_key_of(text)],
            "catalogs": lambda given: {"ok": validate_semantics(given)},
            "saver": saved,
        }  # fmt: skip
        for name, answer in answers.items():
            for number, (given, theirs) in enumerate(zip(inputs[name], expected[name], strict=True)):
                try:
                    ours = answer(given)
                    if asyncio.iscoroutine(ours):
                        ours = await ours
                except Exception as error:
                    ours = {"crash": type(error).__name__}
                if name == "saver":
                    same = _canonical(ours) == _canonical(theirs) or (
                        "crash" in (theirs or {}) and "crash" in (ours or {})
                    )
                elif isinstance(theirs, dict):
                    same = _same_answer(ours, theirs)
                else:
                    same = js_json_dumps(ours) == js_json_dumps(theirs)
                if not same:
                    shown, mine, node = (str(js_json_dumps(value))[:900] for value in (given, ours, theirs))
                    return f"{name} {number} ({shown}): {mine} where Node answered {node}"
        return None

    try:
        return asyncio.run(every())
    finally:
        store.close()
        database.unlink()


def test_the_functions_answer_as_node_does(functions: Any, tmp_path: Path) -> None:
    difference = _function_difference(_load(semantic.__name__), functions, tmp_path)
    assert difference is None, difference
    expected = functions["expected"]
    read = collections.Counter(
        f"{one['ok']['status']} {one['ok']['reader']}" if "ok" in one else "crash" for one in expected["interpret"]
    )
    proposed = collections.Counter(
        "ok" if "ok" in one else str(one.get("status", "crash")) for one in expected["definitions"]
    )
    strategies = collections.Counter(one["strategy"] for one in expected["strategy"])
    sys.stdout.write(f"\ninterpretations {dict(read)}\ndefinitions {dict(proposed)}\nstrategies {dict(strategies)}\n")
    for outcome in ("valid structured", "valid patterns", "valid model", "incomplete patterns", "invalid structured"):
        assert read[outcome] > 20, f"the corpus reached {outcome!r} {read[outcome]} times"
    assert proposed["ok"] > 300 and proposed["400"] > 300 and proposed["422"] > 50
    assert len(strategies) == 6 and min(strategies.values()) > 30


def _load(package: str) -> SimpleNamespace:
    loaded = {name: importlib.import_module(f"{package}.{name}") for name in MODULES}
    return SimpleNamespace(**loaded, planner=planner)


def test_the_port_does_what_node_recorded(recordings: list[Any], tmp_path: Path) -> None:
    assert not [one["dead"] for one in recordings if one["dead"] and "embedding" not in one["dead"]]
    usable = [one for one in recordings if not one["dead"]]
    coverage: collections.Counter[str] = collections.Counter()
    difference = asyncio.run(replay_all(_load(semantic.__name__), usable, tmp_path, coverage))
    assert difference is None, difference
    sys.stdout.write(f"\n{len(usable)} layers\n{json.dumps(dict(sorted(coverage.items())), indent=1)}\n")
    missing = [name for name in REACHED if coverage[name] == 0]
    assert not missing, f"the recordings never reached: {missing}"


# What the recordings must reach, so that a path never taken cannot pass as agreeing.
REACHED: Final = (
    "analyticsGraph.ask", "analyticsGraph.resume", "analyticsGraph.resume refused", "onboarding.start",
    "onboarding.advance", "onboarding.retry", "onboarding.cancel", "onboarding.proposals", "registry.propose",
    "registry.propose refused", "registry.submit", "registry.decide", "registry.decide refused", "registry.deprecate",
    "registry.revalidate", "registry.markStale", "registry.counts", "index.search", "index.exampleFor",
    "index.recordExample", "index.reviewExample", "index.addDocument", "index.rebuild", "index.sync",
    "index.repair", "index.reindex refused", "clarifications.answer", "clarifications.decide", "call plan",
    "call plan threw", "call sql.run", "call sql.run threw", "call interpreterModelCall", "call checkTransition",
    "call metadataAgent.propose threw", "call discovery.snapshot threw", "written between operations",
)  # fmt: skip


class _Listener(http.server.BaseHTTPRequestHandler):
    """Where tracing is told to send: counts every request."""

    requests: ClassVar[list[str]] = []

    def _take(self) -> None:
        self.requests.append(f"{self.command} {self.path}")
        self.rfile.read(int(self.headers.get("content-length") or 0))
        self.send_response(200)
        self.send_header("content-type", "application/json")
        self.send_header("content-length", "2")
        self.end_headers()
        self.wfile.write(b"{}")

    do_GET = do_POST = do_PATCH = _take

    def log_message(self, format: str, *args: Any) -> None:
        pass


def test_the_real_graphs_with_tracing_asked_for_send_nothing(recordings: list[Any], tmp_path: Path) -> None:
    chosen = [
        one for one in recordings
        if not one["dead"] and Path(one["file"]).name in ("semantic.latch.test.ts", "semantic.onboarding.test.ts")
    ]  # fmt: skip
    given = tmp_path / "recordings.json"
    given.write_text(js_json_dumps(chosen) or "", "utf-8")
    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), _Listener)
    serving = threading.Thread(target=server.serve_forever, daemon=True)
    serving.start()
    endpoint = f"http://127.0.0.1:{server.server_address[1]}"
    environment = {
        "HOME": str(tmp_path), "PATH": os.environ["PATH"],
        "DYLD_FALLBACK_LIBRARY_PATH": os.environ.get("DYLD_FALLBACK_LIBRARY_PATH", ""),
        "CLINICLE_NODE_UNICODE": nodetables.UNICODE,
        **{name: "true" for name in ("LANGSMITH_TRACING", "LANGSMITH_TRACING_V2", "LANGCHAIN_TRACING_V2",
                                     "LANGSMITH_OTEL_ENABLED")},
        "LANGSMITH_API_KEY": "synthetic-key", "LANGCHAIN_API_KEY": "synthetic-key",
        "LANGSMITH_ENDPOINT": endpoint, "LANGCHAIN_ENDPOINT": endpoint, "LANGSMITH_PROJECT": "synthetic",
        # With OpenTelemetry asked for, the control still sends to the listener over HTTP.
        "LANGSMITH_OTEL_ONLY": "false",
    }  # fmt: skip

    def child(mode: str) -> Any:
        home = tmp_path / mode
        home.mkdir()
        result = subprocess.run(
            [sys.executable, "-m", "tests.crosslang.semantic_traced", str(given), str(home), mode],
            cwd=ROOT / "be" / "app", env=environment, capture_output=True, text=True, timeout=300, check=False,
        )  # fmt: skip
        assert result.returncode == 0, result.stderr[-3000:]
        return json.loads(result.stdout.splitlines()[-1])

    try:
        saw = child("defended")
        assert saw["difference"] is None, saw["difference"]
        assert saw["asks"] > 5 and saw["runs"] > 5
        assert saw["reached"] == [] and saw["tracing"] is False and _Listener.requests == []
        assert saw["orjson"] == 0
        control = child("control")
        assert control["tracing"] is True and "socket.connect" in control["reached"] and _Listener.requests
    finally:
        server.shutdown()
        server.server_close()
    sys.stdout.write(f"\ndefended: nothing; control: {len(_Listener.requests)} requests\n")


def _mutated(tmp: Path, name: str) -> Any:
    package = "semantic_graph_" + "".join(char if char.isalnum() else "_" for char in name)
    target = tmp / package
    shutil.copytree(PACKAGE, target, ignore=shutil.ignore_patterns("__pycache__"))
    for file, text, replacement in MUTANTS[name]:
        path = target / file
        source = path.read_text("utf-8")
        count = source.count(text)
        assert count == 1, f"{name}: {text[:70]!r} occurs {count} times in {file}"
        path.write_text(source.replace(text, replacement, 1), "utf-8")
    full = f"clinicle_app.agentplatform.{package}"
    spec = importlib.util.spec_from_file_location(
        full, target / "__init__.py", submodule_search_locations=[str(target)]
    )
    assert spec is not None and spec.loader is not None
    module: ModuleType = importlib.util.module_from_spec(spec)
    sys.modules[full] = module
    spec.loader.exec_module(module)
    return _load(full)


@pytest.mark.parametrize("name", list(MUTANTS))
def test_each_deliberate_bug_is_caught(name: str, recordings: list[Any], functions: Any, tmp_path: Path) -> None:
    usable = [one for one in recordings if not one["dead"]]
    port = _mutated(tmp_path, name)
    # The function corpus runs no graph, so a bug in one is only looked for in the recordings.
    graphs = all(file.endswith("_graph.py") for file, _, _ in MUTANTS[name])
    caught = (None if graphs else _function_difference(port, functions, tmp_path)) or asyncio.run(
        replay_all(port, usable, tmp_path, collections.Counter())
    )
    sys.stdout.write(f"\n{name}: caught by {(caught or 'nothing')[:300]}\n")
    assert caught is not None, f"{name} was not caught"
