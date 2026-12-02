"""What holds of Slice 5f's LangGraph pieces without Node: the app sends nothing to LangSmith whatever the environment
says, the checkpoint serialiser reads rows as data only, the saver keeps to its own tables, and the app that serves
loads none of it. Their behaviour is held to Node's by tests/crosslang/test_semantic_replay.py."""

from __future__ import annotations

import asyncio
import json
import os
import pickle
import re
import sqlite3
import subprocess
import sys
from pathlib import Path
from types import SimpleNamespace
from typing import Any, Final, TypedDict

import pytest

pytest.importorskip("langgraph", reason="the `semantic` extra is not installed")

from langgraph.graph import END, START, StateGraph
from langgraph.types import Command, Interrupt, interrupt

import clinicle_app
from clinicle_app.agentplatform.semantic import analytics_graph, checkpoint, clarifications, onboarding_graph
from clinicle_app.agentplatform.semantic.store import PlatformStore
from clinicle_app.core.outbound import fetch_client

TYPESCRIPT: Final = Path(__file__).resolve().parents[3] / "ai" / "server" / "agent-platform" / "semantic"

# Everything that turns LangSmith's or LangChain's tracing on, or says where to send it.
TRACING: Final = {
    "LANGSMITH_TRACING": "true", "LANGSMITH_TRACING_V2": "true", "LANGCHAIN_TRACING": "true",
    "LANGCHAIN_TRACING_V2": "true", "LANGSMITH_API_KEY": "synthetic-key", "LANGCHAIN_API_KEY": "synthetic-key",
    "LANGSMITH_ENDPOINT": "http://127.0.0.1:9", "LANGCHAIN_ENDPOINT": "http://127.0.0.1:9",
    "LANGSMITH_OTEL_ENABLED": "true", "LANGCHAIN_HANDLER": "langchain", "LANGSMITH_PROJECT": "synthetic",
}  # fmt: skip


@pytest.fixture
def database(tmp_path: Path) -> Path:
    path = tmp_path / "agent-platform.db"
    connection = sqlite3.connect(path)
    connection.executescript(
        "CREATE TABLE platform_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);"
        "INSERT INTO platform_meta VALUES ('workspace_id', 'ws_1');"
        "CREATE TABLE graph_checkpoints (workspace_id TEXT);"
        "CREATE TABLE graph_writes (workspace_id TEXT);"
    )
    connection.close()
    return path


class _State(TypedDict):
    said: list[str]


def _waiting_graph(saver: checkpoint.PlatformCheckpointSaver) -> Any:
    async def ask(state: _State) -> _State:
        answer = interrupt({"waiting": "clarification"})
        return {"said": [*state["said"], answer["by"]]}

    builder: Any = StateGraph(_State)
    builder.add_node("ask", ask)
    builder.add_edge(START, "ask")
    builder.add_edge("ask", END)
    return builder.compile(checkpointer=saver)


def test_a_graph_waits_and_resumes_in_the_ports_own_tables(database: Path) -> None:
    store = PlatformStore(database)
    saver = checkpoint.PlatformCheckpointSaver(store, lambda: 5)
    tables = "SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name"
    # Making the saver makes nothing: whoever owns the store says when its tables are made.
    assert "graph_checkpoints_py" not in [row["name"] for row in store.all(tables)]
    saver.create_tables()
    saver.create_tables()
    graph = _waiting_graph(saver)
    config: Any = {"configurable": {"thread_id": "ask_1"}}

    async def run() -> tuple[Any, Any]:
        first = await graph.ainvoke({"said": []}, config, durability="sync")
        assert store.all("SELECT COUNT(*) AS n FROM graph_writes_py")[0]["n"] > 0
        second = await graph.ainvoke(Command(resume={"by": "ada"}), config, durability="sync")
        return first, second

    first, second = asyncio.run(run())
    assert [pause.value for pause in first["__interrupt__"]] == [{"waiting": "clarification"}]
    assert second == {"said": ["ada"]}
    for table in ("graph_checkpoints", "graph_writes"):  # Node's: never written, never read
        assert store.all(f"SELECT * FROM {table}") == []  # noqa: S608
    kinds = {row["value_type"] for row in store.all("SELECT value_type FROM graph_writes_py")}
    assert kinds == {"json", "interrupts"}
    stored = store.all("SELECT checkpoint_type, checkpoint, metadata_type, metadata FROM graph_checkpoints_py")
    assert stored and all(row["checkpoint_type"] == row["metadata_type"] == "json" for row in stored)
    for row in stored:
        json.loads(row["checkpoint"])
        json.loads(row["metadata"])
    saver.delete_thread("ask_1")
    assert store.all("SELECT * FROM graph_checkpoints_py") == store.all("SELECT * FROM graph_writes_py") == []
    store.close()


class _Planted:
    """What a pickled row would run."""

    def __reduce__(self) -> tuple[Any, tuple[str]]:
        return exec, ("raise SystemExit('a checkpoint row ran code')",)


def test_a_row_another_process_wrote_is_read_as_data_or_refused() -> None:
    serde = checkpoint.JsonSerde()
    for kind in ("pickle", "msgpack", "msgpack+pickle", "bytes", "null", ""):
        with pytest.raises(ValueError, match="is not read"):
            serde.loads_typed((kind, pickle.dumps(_Planted())))
    with pytest.raises((ValueError, UnicodeDecodeError)):
        serde.loads_typed(("json", pickle.dumps(_Planted())))
    # LangChain's own JSON marks a class to rebuild; here it is a dict like any other.
    marked = {"lc": 2, "type": "constructor", "id": ["subprocess", "Popen"], "kwargs": {"args": ["false"]}}
    assert serde.loads_typed(("json", json.dumps(marked).encode())) == marked
    pause = serde.loads_typed(("interrupts", json.dumps([[marked, "abc"]]).encode()))
    assert pause == [Interrupt(value=marked, id="abc")]
    with pytest.raises(ValueError, match="id is a string"):
        serde.loads_typed(("interrupts", b"[[1, 2]]"))
    with pytest.raises((TypeError, ValueError)):
        serde.loads_typed(("interrupts", b'{"a": 1}'))


def test_only_plain_data_is_stored() -> None:
    serde = checkpoint.JsonSerde()
    mixed = [Interrupt(value=1, id="a"), 1]
    for value in (object(), b"bytes", {1: "a"}, {"a": {"b": {1, 2}}}, Command(resume=1), mixed):
        with pytest.raises(TypeError):
            serde.dumps_typed(value)
    with pytest.raises(TypeError):
        serde.dumps_typed([Interrupt(value=1, id="a", response_schema={"type": "string"})])
    # A failed step's write keeps what the error said, never the object.
    kind, raw = serde.dumps_typed(RuntimeError("no"))
    assert (kind, json.loads(raw)) == ("json", {"name": "RuntimeError", "message": "no"})
    value = {"text": "\ud800 half, \U0001f600", "n": 1.5, "none": None, "list": [True, (2,)]}
    assert serde.loads_typed(serde.dumps_typed(value)) == {**value, "list": [True, [2]]}


@pytest.mark.parametrize(
    ("file", "module"), [("analytics-graph.ts", analytics_graph), ("onboarding-graph.ts", onboarding_graph)]
)
def test_each_graph_runs_with_the_typescripts_durability_and_limit(file: str, module: Any) -> None:
    """No flow reaches either limit, so replays cannot see it: the settings are compared with the TypeScript's."""
    invoked = re.search(r'durability: "(\w+)", recursionLimit: (\d+)', (TYPESCRIPT / file).read_text("utf-8"))
    assert invoked is not None
    seen: list[tuple[str, int]] = []

    class Spy:
        async def ainvoke(self, given: Any, config: Any, durability: str) -> Any:
            seen.append((durability, config["recursion_limit"]))
            raise _Stop

    class Nothing:
        def __getattr__(self, name: str) -> Any:
            return lambda *args: None

    class _Stop(Exception):
        pass

    if module is analytics_graph:
        graph = object.__new__(module.AnalyticsGraph)
        graph.__dict__.update(graph=Spy(), _scratch={}, _runs=Nothing(), _checkpointer=_Async(), _held=str)
        with pytest.raises(_Stop):
            asyncio.run(graph._drive("ask_1", {}, None, {"question": "q"}))
    else:
        graph = object.__new__(module.OnboardingGraph)
        graph.__dict__.update(graph=Spy(), _checkpointer=Nothing())
        with pytest.raises(_Stop):
            asyncio.run(graph._invoke("onb_1", {}))
    assert seen == [(invoked[1], int(invoked[2]))]


class _Async:
    async def adelete_thread(self, thread_id: str) -> None:
        return None


# A child process: records every attempt to reach a network, runs a graph, and says what it saw.
_CHILD: Final = """
import asyncio, json, os, sqlite3, sys
reached = []
sys.addaudithook(lambda event, args: reached.append(event) if event in (
    "socket.connect", "socket.getaddrinfo", "socket.gethostbyname", "socket.sendto", "socket.sendmsg") else None)
# Counted from before any library can bind it: nothing here is to reach orjson's `dumps` (DECISIONS 83).
import orjson
dumped = []
original = orjson.dumps
orjson.dumps = lambda *args, **kwargs: (dumped.append(1), original(*args, **kwargs))[1]
import clinicle_app
from clinicle_app.agentplatform.semantic import analytics_graph, onboarding_graph
sys.path.insert(0, os.getcwd())
from tests.unit.test_semantic_graphs import _waiting_graph
from clinicle_app.agentplatform.semantic import checkpoint
from clinicle_app.agentplatform.semantic.store import PlatformStore
from langgraph.types import Command
from langsmith.utils import tracing_is_enabled
from langchain_core.tracers.langchain import wait_for_all_tracers
saver = checkpoint.PlatformCheckpointSaver(PlatformStore(__import__("pathlib").Path(sys.argv[1])))
saver.create_tables()
graph = _waiting_graph(saver)
config = {"configurable": {"thread_id": "ask_1"}}
async def run():
    await graph.ainvoke({"said": []}, config)
    return await graph.ainvoke(Command(resume={"by": "ada"}), config)
done = asyncio.run(run())
wait_for_all_tracers()
left = sorted(name for name in os.environ if name.startswith(("LANGSMITH_", "LANGCHAIN_")))
print(json.dumps({"done": done, "reached": reached, "tracing": tracing_is_enabled(), "left": left,
                  "environment": [os.environ[name] for name in left], "orjson": len(dumped)}))
"""


def test_a_graph_run_with_tracing_asked_for_sends_nothing(database: Path, tmp_path: Path) -> None:
    profile = tmp_path / ".langsmith"
    profile.mkdir()
    (profile / "config.json").write_text(json.dumps(
        {"current_profile": "default", "profiles": {"default": {"api_key": "synthetic-key",
                                                                "api_url": "http://127.0.0.1:9"}}}
    ))  # fmt: skip
    result = subprocess.run(
        [sys.executable, "-c", _CHILD, str(database)], capture_output=True, text=True, timeout=120, check=False,
        cwd=Path(__file__).resolve().parents[2],
        env={**TRACING, "HOME": str(tmp_path), "PATH": os.environ["PATH"],
             "DYLD_FALLBACK_LIBRARY_PATH": os.environ.get("DYLD_FALLBACK_LIBRARY_PATH", "")},
    )  # fmt: skip
    assert result.returncode == 0, result.stderr[-3000:]
    saw = json.loads(result.stdout.splitlines()[-1])
    assert saw["done"] == {"said": ["ada"]}
    assert saw["reached"] == [] and saw["tracing"] is False and saw["orjson"] == 0
    assert saw["left"] == ["LANGCHAIN_TRACING_V2", "LANGSMITH_TRACING_V2"] and saw["environment"] == ["false", "false"]
    assert "127.0.0.1:9" not in result.stderr


def test_the_app_that_serves_loads_none_of_it() -> None:
    """With every flag off or on, what runs imports neither LangGraph nor LangChain: the default install lacks them.
    (FastAPI imports orjson when it is installed, and uses it only for a response class the app does not name.)"""
    script = (
        "import sys, clinicle_app.app, clinicle_app.sidecar\n"
        "print(sorted({name.split('.')[0] for name in sys.modules if name.startswith(('lang', 'ormsgpack'))}))"
    )
    libraries = os.environ.get("DYLD_FALLBACK_LIBRARY_PATH", "")
    result = subprocess.run(
        [sys.executable, "-c", script], capture_output=True, text=True, timeout=120, check=False,
        env={"PATH": os.environ["PATH"], "DYLD_FALLBACK_LIBRARY_PATH": libraries},
    )  # fmt: skip
    assert result.returncode == 0, result.stderr[-3000:]
    assert result.stdout.strip() == "[]"


def test_the_extras_packages_change_nothing_the_app_sends_or_takes() -> None:
    """With `websockets` and `zstandard` installed, outbound requests ask for no zstd (which they could not decode), and
    each server is told to take no websocket."""
    client = fetch_client(timeout=1)
    assert "zstd" not in client.headers["accept-encoding"]
    assert client.headers["accept-encoding"].startswith("gzip, deflate")
    asyncio.run(client.aclose())
    for file in ("sidecar.py", "documents/service.py", "speech/service.py"):
        source = (Path(clinicle_app.__file__).parent / file).read_text("utf-8")
        servers = len(re.findall(r"uvicorn\.(?:Config|run)\(", source))
        assert servers and source.count('ws="none"') == servers, file


# What of a held value the graph gives away (agent-platform/held-values.test.ts holds Node to the same).
_WORD: Final = "Zq7HeldPassw0rd"


def _across(limit: int) -> str:
    """A text whose first `limit` characters end eight characters into the held value."""
    return "d" * (limit - 8) + _WORD


def _held_graph(**parts: Any) -> tuple[Any, list[Any]]:
    """The analytics graph's steps alone, holding `_WORD`, over stand-ins; and the audit rows they record."""
    rows: list[Any] = []
    run = SimpleNamespace(
        catalogs=[], principal={"id": "p"}, grants={"sql": {"maxRows": 10}}, started=0,
        compiled={"sql": "SELECT 1", "parameters": {}}, usage={"calls": 0, "promptTokens": 0, "outputTokens": 0},
    )  # fmt: skip
    graph: Any = object.__new__(analytics_graph.AnalyticsGraph)
    graph.__dict__.update(
        _held=lambda text: text.replace(_WORD, "••••••"), _of=lambda state: run,
        _audit=SimpleNamespace(record=rows.append), run=run, **parts,
    )  # fmt: skip
    return graph, rows


def test_a_refused_statement_and_a_refused_plan_repeat_no_part_of_a_held_value() -> None:
    sql = SimpleNamespace(check_compiled=lambda grant, query: {"ok": False, "reason": _across(200)})
    graph, rows = _held_graph(_sql=sql)
    assert graph._validate_sql({"runId": "ask_1", "botId": "b"})["route"] == "repair"
    assert rows[0]["detail"]["reason"].startswith("ddd")
    assert "Zq7" not in json.dumps(rows)

    graph.run.catalogs = [{
        "mappingSetId": "ms", "name": "Staff", "version": 1,
        "definition": {"metrics": [{"id": "staff", "name": "Staff", "object": "dbo.v", "aggregation": "count"}],
                       "objects": [{"name": "dbo.v", "columns": []}]},
    }]  # fmt: skip
    plan = {"mappingSetId": "ms", "metric": "staff", "filters": [{"column": _WORD, "values": ["x"]}],
            "time": {"preset": "all_time"}}  # fmt: skip
    refused = graph._build_typed_query_plan({"plan": {"plan": plan}, "question": "How many?"})
    assert refused == {"route": "repair", "feedback": ["•••••• is not an approved column of dbo.v."]}


def test_a_failed_planner_and_a_failed_query_give_no_part_of_a_held_value() -> None:
    async def failing(*args: Any) -> Any:
        raise RuntimeError(_across(300))

    analytics = SimpleNamespace(
        settings=lambda: {"planner": "ollama", "timezone": "UTC"}, previous_plan=lambda *a: None
    )
    graph, _ = _held_graph(_analytics=analytics, _planner=failing, _metered=lambda run: None, _zone=lambda: "UTC")
    state = {"botId": "b", "conversationKey": "c", "question": "q", "inferring": False, "feedback": [], "memory": {}}
    failed = asyncio.run(graph._resolve_intent(state))["plan"]
    assert failed["status"] == "failed" and failed["reason"].startswith("ddd") and "Zq7" not in failed["reason"]

    catalog = {"mappingSetId": "ms", "definition": {"metrics": []}}
    graph.run.catalogs = [catalog]
    graph.__dict__.update(
        _sql=SimpleNamespace(approved_mapping_set=lambda name: catalog, run=failing),
        _readiness=SimpleNamespace(check=lambda *a: {"ready": True}),
    )
    planned = {"mappingSetId": "ms", "metric": "staff", "filters": [], "time": {"preset": "all_time"}}
    ran = asyncio.run(graph._execute_read_only({**state, "runId": "ask_1", "plan": {"plan": planned}}))
    assert ran["route"] == "fail" and ran["plan"]["reason"].startswith("ddd") and "Zq7" not in ran["plan"]["reason"]


def test_a_value_held_since_the_questions_words_were_read_is_left_out_of_the_data_teams_question() -> None:
    opened: list[Any] = []

    def open_question(given: Any, actor: Any) -> Any:
        opened.append(given)
        return {"request": {"id": "clr_1"}}

    clarifications = SimpleNamespace(list=lambda of: [], open=open_question)
    graph, _ = _held_graph(_clarifications=clarifications)
    state = {"runId": "ask_1", "question": f"How many frobnicators in {_WORD}?",
             "memory": {"unknown": ["frobnicators", "zq7held", "passw0rd"]}}  # fmt: skip
    graph._generate_clarification(state)
    assert opened[0]["subject"] == "frobnicators"
    assert "passw0rd" not in json.dumps([opened[0]["subject"], opened[0]["question"], opened[0]["why"]])


def test_a_clarify_question_the_planner_hands_the_graph_repeats_no_held_value() -> None:
    # Node's validatePlan masks its refusals for every caller; plan_question's become the graph's question here.
    async def refusing(*args: Any) -> Any:
        return {"status": "clarify", "question": f"{_WORD} belongs to dbo.w, not dbo.v.", "options": []}

    analytics = SimpleNamespace(
        settings=lambda: {"planner": "deterministic", "timezone": "UTC"}, previous_plan=lambda *a: None
    )
    graph, _ = _held_graph(_analytics=analytics, _planner=refusing, _zone=lambda: "UTC")
    state = {"botId": "b", "conversationKey": "c", "question": "q", "inferring": False, "feedback": [], "memory": {}}
    asked = asyncio.run(graph._resolve_intent(state))["plan"]
    assert asked["question"] == "•••••• belongs to dbo.w, not dbo.v."


@pytest.mark.parametrize("thrown", [True, False])
def test_a_question_runs_error_is_masked_before_it_is_cut(thrown: bool) -> None:
    updates: list[Any] = []

    async def invoked(*args: Any, **kwargs: Any) -> Any:
        if thrown:
            raise RuntimeError(_across(300))
        return {"final": {"outcome": "failed", "status": "refused", "text": _across(300)}}

    async def deleted(*args: Any) -> None:
        return None

    graph, _ = _held_graph(
        graph=SimpleNamespace(ainvoke=invoked), _checkpointer=SimpleNamespace(adelete_thread=deleted),
        _runs=SimpleNamespace(update=lambda run_id, fields: updates.append(fields)), _scratch={},
        _analytics=SimpleNamespace(record=lambda entry: None, settings=lambda: {"planner": "deterministic"}),
    )  # fmt: skip
    context = {"question": "How many?", "botId": "b", "conversationKey": "c"}
    drive = graph._drive("ask_1", {}, graph.run, context)
    if thrown:
        with pytest.raises(RuntimeError):
            asyncio.run(drive)
    else:
        graph.run.answer = None
        asyncio.run(drive)
    message = updates[0]["error"]["message"]
    assert message.startswith("ddd") and "Zq7" not in message


def test_an_onboarding_runs_reasons_warnings_and_error_are_masked_before_they_are_cut() -> None:
    updates: list[Any] = []

    async def unreadable(*args: Any) -> Any:
        raise analytics_graph.PlatformError(422, _across(400))

    async def undescribed(*args: Any) -> Any:
        raise RuntimeError(_across(200))

    graph: Any = object.__new__(onboarding_graph.OnboardingGraph)
    graph.__dict__.update(
        _held=lambda text: text.replace(_WORD, "••••••"), _ws="ws_1", _failures={}, _attempts=1,
        _has_model=lambda: True, _audit=SimpleNamespace(record=lambda row: None),
        _runs=SimpleNamespace(actor_of=lambda run_id: {"workspaceId": "ws_1"},
                              update=lambda run_id, fields: updates.append(fields)),
        _profiler=SimpleNamespace(get=lambda *a: [], profile=unreadable),
        _agent=SimpleNamespace(list=lambda snapshot: [], propose=undescribed),
    )  # fmt: skip
    state = {"runId": "onb_1", "snapshotId": "s", "sampleRows": 5, "present": ["dbo.v"], "blocked": [],
             "useModel": True, "warnings": []}  # fmt: skip
    reason = asyncio.run(graph._profile_data(state))["blocked"][0]["reason"]
    warning = asyncio.run(graph._infer_semantics(state))["warnings"][0]
    graph._failed("onb_1", RuntimeError(_across(400)))
    for text in (reason, warning, updates[0]["error"]["message"]):
        assert "ddd" in text and "Zq7" not in text


def test_who_a_question_was_handed_to_is_masked_before_it_is_cut() -> None:
    handed: list[Any] = []
    saved = {
        "id": "ans_1", "request_id": "clr_1", "kind": "ask_owner", "answer_text": "", "input_json": "{}",
        "actor": "a", "actor_role": "answerer", "extracted_json": "[]",
        "validation_json": '{"status": "valid", "issues": []}', "status": "accepted", "created_at": 0,
    }  # fmt: skip
    rows = iter([None, saved])
    service: Any = object.__new__(clarifications.Clarifications)
    service.__dict__.update(
        _held=lambda text: text.replace(_WORD, "••••••"), _ws="ws_1", _now=lambda: 0, _uuid=lambda: "1",
        _roles=SimpleNamespace(require=lambda *a: "answerer"), _audit=SimpleNamespace(record=lambda row: None),
        _platform=SimpleNamespace(get=lambda *a: next(rows), run=lambda *a: None),
        _required=lambda request_id: {}, _announce=lambda request_id: None,
        _view=lambda row: {"status": "open", "definitionIds": []},
        _set_status=lambda *a, **given: handed.append(given["assigned_to"]),
    )  # fmt: skip
    actor = {"workspaceId": "ws_1", "kind": "person", "id": "p", "email": "a@example.test", "admin": True}
    asyncio.run(service.answer("clr_1", {"kind": "ask_owner", "text": _across(200)}, actor))
    assert handed[0].startswith("ddd") and "Zq7" not in handed[0]


def test_a_failed_run_whose_saved_progress_is_gone_is_not_tried_again() -> None:
    """As a restored copy leaves it (workspace-backup.ts keeps no checkpoint)."""
    wrote: list[Any] = []
    graph: Any = object.__new__(onboarding_graph.OnboardingGraph)
    graph.__dict__.update(
        _runs=SimpleNamespace(get=lambda run_id: {"kind": "onboarding", "status": "failed", "error": None},
                              update=lambda *a: wrote.append(a)),
        _checkpointer=SimpleNamespace(get_tuple=lambda config: None), _audit=SimpleNamespace(record=wrote.append),
    )  # fmt: skip
    with pytest.raises(analytics_graph.PlatformError) as refused:
        asyncio.run(graph.retry("onb_1", {}))
    assert refused.value.status == 409 and str(refused.value) == "This run can't be tried again. Start it again."
    assert wrote == []
