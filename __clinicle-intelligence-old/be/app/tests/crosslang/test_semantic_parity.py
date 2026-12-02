"""The semantic port (clinicle_app/agentplatform/semantic) answers as Node's own modules do (semantic_driver.ts), on
scratch databases Node makes.

The corpus (semantic_corpus.py): 160 sequences of 60 operations on the run index, the roles and the clarifications,
each on its own pair of databases, with seeded stand-ins for the unported registry, interpreter, transition check and
evidence, one more sequence that sweeps a run in each status and one that asks for more rows than a list answers. After
every operation (in the last sequence, at its end) the result or refusal, the calls made to the stand-ins and the audit
log in order, and every row the store holds must be Node's. 4,000 views for ambiguity detection, 1,501 sets of views
for relationship candidates, 6,000 readiness checks, about 6,000 names and values and 8,000 values for the three
schemas. Then each deliberate bug of semantic_mutants.py, alone in a copy of the package, must make some case differ.
"""

from __future__ import annotations

import asyncio
import collections
import importlib.util
import json
import shutil
import sqlite3
import subprocess
import sys
import tempfile
from collections.abc import Callable
from pathlib import Path
from types import ModuleType
from typing import Any, Final, cast

import pytest

from clinicle_app.agentplatform import semantic
from clinicle_app.analytics import zod
from clinicle_app.core.jscompat import js_json_dumps, js_json_loads

from ..contract.launcher import node_24
from . import semantic_corpus as corpora
from .semantic_mutants import MUTANTS

pytestmark = pytest.mark.crosslang

DRIVER: Final = Path(__file__).with_name("semantic_driver.ts")
PACKAGE: Final = Path(semantic.__file__).parent
MODULES: Final = ("store", "runs", "roles", "schemas", "clarifications", "readiness", "ambiguity")
METHODS: Final = {"actorOf": "actor_of", "roleFor": "role_for", "resolveConflict": "resolve_conflict",
                  "definitionChanged": "definition_changed", "setAside": "set_aside"}  # fmt: skip
TABLES: Final = ("semantic_runs", "clarification_requests", "clarification_answers", "platform_settings",
                 "semantic_definitions")  # fmt: skip
BATCH: Final = 40


@pytest.fixture(scope="module")
def node() -> str:
    binary, reason = node_24()
    if binary is None:
        pytest.skip(reason)
    return binary


def _run(node: str, request: dict[str, Any], home: Path) -> dict[str, Any]:
    result = subprocess.run(
        [node, "--experimental-strip-types", "--no-warnings", str(DRIVER)],
        input=json.dumps({"held": corpora.HELD, **request}), capture_output=True, text=True, timeout=900, check=False,
        env={"HOME": str(home), "PATH": str(Path(node).parent)}, cwd=DRIVER.parent,
    )  # fmt: skip
    assert result.returncode == 0, result.stderr[-3000:]
    return cast(dict[str, Any], js_json_loads(result.stdout))


@pytest.fixture(scope="module")
def corpus(node: str) -> Any:
    """Node's answers to the whole corpus, and the empty databases the port writes (copied before each replay)."""
    with tempfile.TemporaryDirectory(prefix="omb-semantic-") as made:
        home = Path(made)
        scenarios = corpora.scenarios(7, 160, 60)
        answers: list[Any] = []
        for start in range(0, len(scenarios), BATCH):
            batch = scenarios[start : start + BATCH]
            for offset, scenario in enumerate(batch):
                scenario |= {"ts": str(home / f"ts{start + offset}.db"), "py": str(home / f"py{start + offset}.db")}
            answers += _run(node, {"scenarios": batch}, home)["scenarios"]
        pure = {
            "ambiguity": corpora.ambiguity(11, 4000), "relationships": corpora.relationships(12, 1500),
            "readiness": corpora.readiness(13, 6000), "names": corpora.names(14, 3000),
            "values": corpora.values(15, 3000), "schemas": corpora.schemas(16, 8000),
        }  # fmt: skip
        # The inputs as the port reads them: what JSON.parse would give, as Node was given them.
        read = {name: js_json_loads(json.dumps(inputs)) for name, inputs in pure.items()}
        yield {
            "scenarios": js_json_loads(json.dumps(scenarios)), "answers": answers, "inputs": read,
            "expected": _run(node, pure, home), "home": home,
        }  # fmt: skip


def _load(package: str) -> dict[str, Any]:
    return {name: importlib.import_module(f"{package}.{name}") for name in MODULES}


def _dump(value: Any) -> str:
    return cast(str, js_json_dumps(value))


class _Standins:
    """What is not ported, answering as Node's stand-ins did: each call must be the next one Node made, with its
    arguments; the statements the stand-in registry ran there are run here."""

    def __init__(self, port: dict[str, Any], store: Any, new_uuid: Callable[[], str]) -> None:
        self.port, self.store, self.new_uuid = port, store, new_uuid
        self.queue: collections.deque[Any] = collections.deque()
        self.wrong: str | None = None

    def take(self, dep: str, *args: Any) -> Any:
        expected = self.queue.popleft() if self.queue else None
        if expected is None or expected["dep"] != dep or _dump(list(args)) != _dump(expected["args"]):
            self.wrong = self.wrong or f"{dep}({_dump(list(args))[:600]}) where Node made {_dump(expected)[:900]}"
            raise AssertionError("not Node's call")
        for sql, params in expected.get("sql", []):
            self.store.run(sql, *params)
        if "throw" in expected:
            raise self.port["store"].PlatformError(expected["throw"]["status"], expected["throw"]["message"])
        return js_json_loads(_dump(expected["out"])) if "out" in expected else None

    def record(self, event: Any) -> None:
        self.take("audit", event)

    def get(self, definition_id: str) -> Any:
        return self.take("registry.get", definition_id)

    def propose(self, kind: str, body: Any, actor: Any, options: Any) -> Any:
        self.new_uuid()  # Node's stand-in names its definition with one of the counted UUIDs
        return self.take("registry.propose", kind, body, actor, options)

    def decide(self, definition_id: str, version: Any, approve: bool, actor: Any, comment: str) -> Any:
        return self.take("registry.decide", definition_id, version, approve, actor, comment)

    async def read(self, request: Any, given: Any, context: Any) -> Any:
        return self.take("interpreter.read", request, given, context)

    def context(self, request: Any, actor: Any) -> Any:
        return self.take("context", request, actor)

    async def check(self, connector_id: str, obj: str, rule: Any, actor: Any, said: str) -> Any:
        return self.take("checkTransition", connector_id, obj, rule, actor, said)

    def evidence(self, connector_id: str, obj: Any) -> Any:
        return self.take("evidenceFor", connector_id, obj)

    def changed(self, request: Any) -> None:
        self.take("changed", request)


async def _replay(port: dict[str, Any], scenario: Any, answers: list[Any], database: Path,
                  coverage: collections.Counter[str] | None) -> str | None:  # fmt: skip
    """The first operation of a sequence the port answers differently, or None."""
    store = port["store"].PlatformStore(database)
    try:
        clock = 0
        uuids = 0

        def now() -> int:
            return clock

        def new_uuid() -> str:
            nonlocal uuids
            uuids += 1
            return f"00000000-0000-4000-8000-{uuids:012d}"

        standins = _Standins(port, store, new_uuid)
        roles = port["roles"].SemanticRoles(store, standins, lambda: scenario["teams"], now)
        targets = {
            "runs": port["runs"].RunStore(store, now, new_uuid),
            "roles": roles,
            "clarifications": port["clarifications"].Clarifications(
                store, standins, roles, standins, standins, standins.context,
                held=lambda text: text.replace(*corpora.HELD),
                check_transition=standins.check if scenario["checks"] else None,
                evidence_for=standins.evidence if scenario["evidence"] else None,
                changed=standins.changed, now=now, new_uuid=new_uuid,
            ),
        }  # fmt: skip
        store.run("PRAGMA synchronous = OFF")  # a scratch copy: no need to wait for the disk
        held: dict[str, str] = {}
        for index, (op, expected) in enumerate(zip(scenario["ops"], answers, strict=True)):
            clock = op["now"]
            standins.queue = collections.deque(expected["calls"])
            args = cast(list[Any], js_json_loads(_dump(expected["args"])))
            where = f"operation {index} {op['target']}.{op['method']}({_dump(args)[:700]})"
            got: dict[str, Any] = {}
            try:
                if op["method"] == "registryStatus":
                    store.run("UPDATE semantic_definitions SET status = ? WHERE id = ?", args[1], args[0])
                    targets["clarifications"].definition_changed(args[0])
                    got["result"] = None
                else:
                    name = cast(str, op["method"])
                    method = getattr(targets[op["target"]], METHODS.get(name, name))
                    result = method(*args)
                    got["result"] = await result if asyncio.iscoroutine(result) else result
            except port["store"].PlatformError as error:
                issues = {} if error.issues is None else {"issues": error.issues}
                got["error"] = {"status": error.status, "message": str(error), **issues}
            except Exception as error:  # a planted bug may raise: that differs too
                got["error"] = {"crash": str(error) if isinstance(error, sqlite3.Error) else type(error).__name__}
            if standins.wrong:
                return f"{where}: {standins.wrong}"
            theirs = {"error": expected["error"]} if "error" in expected else {"result": expected.get("result")}
            if "crash" in theirs.get("error", {}):  # Node's text starts with the error's class
                theirs = {"error": {"crash": theirs["error"]["crash"].removeprefix("Error: ")}}
            if _dump(got) != _dump(theirs):
                return f"{where}: {_dump(got)[:900]} where Node answered {_dump(theirs)[:900]}"
            if standins.queue:
                return f"{where}: never made Node's call {_dump(standins.queue[0])[:600]}"
            # Node sends a table's rows when the operation changed them; otherwise it holds what it held. A quiet
            # sequence's rows come with its last operation.
            tables = expected.get("tables")
            held |= {table: _dump(rows) for table, rows in (tables or {}).items()}
            for table in TABLES if tables is not None else ():
                rows = _dump(store.all(f"SELECT * FROM {table} ORDER BY rowid"))  # noqa: S608
                if rows != held[table]:
                    at = next((n for n, (a, b) in enumerate(zip(rows, held[table], strict=False)) if a != b), 0)
                    ours, nodes = (text[max(at - 300, 0) : at + 300] for text in (rows, held[table]))
                    return f"{where}: {table} differs: {ours} / {nodes}"
            if coverage is not None:
                outcome = str(theirs["error"].get("status", "crash")) if "error" in theirs else "ok"
                coverage[f"{op['target']}.{op['method']} {outcome}"] += 1
                for call in expected["calls"]:
                    coverage[f"call {call['dep']}{' thrown' if 'throw' in call else ''}"] += 1
                    if call["dep"] == "audit":
                        event = call["args"][0]
                        coverage[f"audit {event['action']} {event['outcome']}"] += 1
        return None
    finally:
        store.close()


def _sequences(
    port: dict[str, Any], corpus: Any, label: str, coverage: collections.Counter[str] | None = None
) -> str | None:
    for number, (scenario, answers) in enumerate(zip(corpus["scenarios"], corpus["answers"], strict=True)):
        database = corpus["home"] / f"{label}{number}.db"
        shutil.copy(scenario["py"], database)
        try:
            difference = asyncio.run(_replay(port, scenario, answers, database, coverage))
        finally:
            database.unlink()
        if difference:
            return f"sequence {number}, {difference}"
    return None


class _Fixed:
    """The readiness gate's SQL, discovery and registry, over one case's data."""

    def __init__(self, data: Any) -> None:
        self.data = data

    def approved_mapping_set(self, mapping_set_id: str) -> Any:
        return self.data["mappingSet"]

    def latest(self, connector_id: str) -> Any:
        mapping = self.data["mappingSet"]
        return self.data["snapshot"] if mapping and mapping["connectorId"] == connector_id else None

    def approved(self, definition_id: str) -> Any:
        return self.data["definitions"].get(definition_id, {}).get("approved")

    def get(self, definition_id: str) -> Any:
        return self.data["definitions"].get(definition_id, {}).get("latest")

    def versions(self, definition_id: str) -> Any:
        return self.data["definitions"].get(definition_id, {}).get("versions", [])


def _pure_answers(port: dict[str, Any]) -> dict[str, Callable[[Any], Any]]:
    schemas = {"audience": "AUDIENCE", "filter": "METRIC_FILTER", "transition": "TRANSITION_RULE"}

    def readiness(data: Any) -> Any:
        fixed = _Fixed(data)
        gate = port["readiness"].ReadinessGate(fixed, fixed, fixed)
        return {"ok": gate.check(data["catalog"], data["metricId"], data["timed"])}

    def schema(given: Any) -> Any:
        parsed = zod.safe_parse(getattr(port["schemas"], schemas[given["schema"]]), given["value"])
        return {"issues": port["schemas"].problems(parsed)} if parsed.issues else {"data": parsed.value}

    return {
        "ambiguity": lambda given: {"ok": port["ambiguity"].detect(given)},
        "relationships": lambda given: {"ok": port["ambiguity"].relationship_candidates(given)},
        "readiness": readiness,
        "names": lambda name: port["ambiguity"].name_tokens(name),
        "values": lambda value: port["ambiguity"].self_describing(value),
        "schemas": schema,
    }  # fmt: skip


def _pure(port: dict[str, Any], corpus: Any) -> str | None:
    answers = _pure_answers(port)
    for name, answer in answers.items():
        for index, (given, expected) in enumerate(zip(corpus["inputs"][name], corpus["expected"][name], strict=True)):
            if name == "schemas" and "issues" in expected:
                expected = {"issues": expected["issues"][:10]}
            try:
                got = answer(given)
            except Exception as error:
                got = {"crash": type(error).__name__}
            if _dump(got) != _dump(expected):
                return f"{name} {index} ({_dump(given)[:700]}): {_dump(got)[:900]} where Node answered {_dump(expected)[:900]}"
    return None


def test_the_run_index_roles_and_clarifications_do_as_node_does(corpus: Any) -> None:
    coverage: collections.Counter[str] = collections.Counter()
    operations = sum(len(answers) for answers in corpus["answers"])
    # The one crash both may have: an empty idempotency key is not looked up, yet is stored under the unique index.
    crashed = {answer["error"]["crash"] for answers in corpus["answers"] for answer in answers
               if "crash" in answer.get("error", {})}  # fmt: skip
    assert crashed == {"Error: UNIQUE constraint failed: semantic_runs.workspace_id, semantic_runs.idempotency_key"}
    difference = _sequences(_load(semantic.__name__), corpus, "plain", coverage)
    assert difference is None, difference
    sys.stdout.write(f"\n{operations} operations; {json.dumps(dict(sorted(coverage.items())), indent=1)}\n")
    missing = [name for name in REACHED if coverage[name] == 0]
    assert not missing, f"the corpus never reached: {missing}"


def test_the_pure_functions_answer_as_node_does(corpus: Any) -> None:
    difference = _pure(_load(semantic.__name__), corpus)
    assert difference is None, difference
    expected = corpus["expected"]
    assert not [one for name in ("ambiguity", "relationships", "readiness") for one in expected[name] if "crash" in one]
    findings = collections.Counter(
        finding["type"] for one in expected["ambiguity"] for finding in one["ok"]["findings"]
    )
    ready = collections.Counter(
        "ready" if one["ok"]["ready"] else one["ok"]["reason"].split(" ", 3)[-1][:24] for one in expected["readiness"]
    )
    parsed = collections.Counter("data" if "data" in one else "issues" for one in expected["schemas"])
    sys.stdout.write(
        f"\nfindings {dict(findings)}\nreadiness {len(ready)} kinds, {ready['ready']} ready\n{dict(parsed)}\n"
    )
    assert set(findings) == {"coded_values", "time_basis", "deduplication", "metric_definition"}
    assert ready["ready"] > 100 and len(ready) > 12 and parsed["data"] > 500 and parsed["issues"] > 500


# Outcomes the corpus must reach, so a path that is never taken cannot pass as agreeing.
REACHED: Final = (
    "runs.create ok", "runs.update ok", "runs.measure ok", "runs.sweep ok", "runs.list ok",
    "roles.save ok", "roles.save 400", "roles.save 403", "roles.require ok", "roles.require 403",
    "clarifications.open ok", "clarifications.open 400", "clarifications.answer ok", "clarifications.answer 400",
    "clarifications.answer 403", "clarifications.answer 404", "clarifications.answer 409",
    "clarifications.resolveConflict ok", "clarifications.resolveConflict 403", "clarifications.resolveConflict 404",
    "clarifications.resolveConflict 409", "clarifications.resolveConflict 422", "clarifications.decide ok",
    "clarifications.decide 409", "clarifications.cancel ok", "clarifications.sweep ok",
    "call registry.propose", "call registry.decide", "call registry.propose thrown", "call registry.decide thrown",
    "call checkTransition", "call evidenceFor", "call changed",
    "audit semantic.clarification.conflict allowed", "audit semantic.clarification.resolve_conflict allowed",
    "audit semantic.clarification.cancel allowed", "audit semantic.approve denied",
)  # fmt: skip


def _mutated(tmp: Path, name: str) -> dict[str, Any]:
    package = "semantic_" + "".join(char if char.isalnum() else "_" for char in name)
    target = tmp / package
    shutil.copytree(PACKAGE, target, ignore=shutil.ignore_patterns("__pycache__"))
    for file, text, replacement in MUTANTS[name]:
        if file == "zod.py" and not (target / "_zod.py").exists():
            # The shared zod port is copied beside the package's own modules, and the copy's schemas use that one.
            source = Path(zod.__file__).read_text("utf-8").replace("from ..core", "from ...core")
            (target / "_zod.py").write_text(source, "utf-8")
            schemas = (target / "schemas.py").read_text("utf-8")
            assert "from ...analytics import zod\n" in schemas
            (target / "schemas.py").write_text(
                schemas.replace("from ...analytics import zod\n", "from . import _zod as zod\n"), "utf-8"
            )
            roles = (target / "roles.py").read_text("utf-8")
            (target / "roles.py").write_text(
                roles.replace("from ...analytics import zod\n", "from . import _zod as zod\n"), "utf-8"
            )
            clarifications = (target / "clarifications.py").read_text("utf-8")
            (target / "clarifications.py").write_text(
                clarifications.replace("from ...analytics import zod\n", "from . import _zod as zod\n"), "utf-8"
            )
        path = target / ("_zod.py" if file == "zod.py" else file)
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
    loaded = _load(full)
    loaded["zod"] = sys.modules.get(f"{full}._zod", zod)
    return loaded


@pytest.mark.parametrize("name", list(MUTANTS))
def test_each_deliberate_bug_is_caught(name: str, corpus: Any, tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    port = _mutated(tmp_path, name)
    # The schema corpus parses with whichever zod the copy's schemas were built on.
    monkeypatch.setattr(sys.modules[__name__], "zod", port["zod"])
    caught = _pure(port, corpus) or _sequences(port, corpus, "bug")
    sys.stdout.write(f"\n{name}: caught by {(caught or 'nothing')[:300]}\n")
    assert caught is not None, f"{name} was not caught"
