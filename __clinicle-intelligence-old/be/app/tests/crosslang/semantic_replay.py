"""Replays what semantic_recorder.ts wrote down of the Node server's semantic layer, on the Python port: each operation
into a ported module is made again, on a scratch database of the same schema; every call the port makes to what is not
ported must be Node's next one, with its arguments, and is answered as Node's was; the result or refusal and every
row of the semantic tables must be Node's, as must the state each waiting workflow keeps."""

from __future__ import annotations

import asyncio
import collections
import contextvars
import re
import sqlite3
from collections.abc import Awaitable, Callable
from pathlib import Path
from typing import Any, Final, cast

from clinicle_app.core import jscollate
from clinicle_app.core.jscompat import UNDEFINED, js_json_dumps, js_json_loads

TABLES: Final = (
    "semantic_runs", "clarification_requests", "clarification_answers", "semantic_definitions", "semantic_approvals",
    "semantic_proposals", "semantic_examples", "semantic_index", "semantic_index_jobs", "platform_settings",
)  # fmt: skip
_WHERE: Final = {"platform_settings": " WHERE key LIKE 'semantic%'"}
_STATE_KEYS: Final = (
    "runId", "question", "botId", "conversationKey", "plan", "memory", "gate", "route", "repairs", "feedback", "hinted",
    "inferring", "clarificationId", "waits", "final", "connectorId", "objects", "mappingSetId", "sampleRows",
    "useModel", "snapshotId", "fingerprint", "present", "proposals", "blocked", "warnings", "reused", "proposed",
    "clarificationIds", "rediscovered", "outcome",
)  # fmt: skip
_TARGETS: Final = {"analyticsGraph": "analytics_graph"}


_CRASHES: Final = (TypeError, KeyError, AttributeError, IndexError)


class Differs(Exception):
    """The port did not do what Node did."""


class _Frame:
    """One operation being replayed: its clock, its ids and the calls it must still make."""

    def __init__(self, op: Any) -> None:
        self.op = op
        self.now: int = op["now"]
        self.uuids = collections.deque(op["uuids"])
        self.calls: collections.deque[Any] = collections.deque(op["calls"])
        self.reply: Any = None  # what the run's model answers while the recorded planner calls it


def _dump(value: Any) -> str:
    return cast(str, js_json_dumps(value))


def _encoded(value: Any) -> Any:
    """A value as semantic_recorder.ts writes it: a function is only said to be one."""
    if callable(value):
        return {"__fn__": True}
    if isinstance(value, dict):
        return {key: _encoded(item) for key, item in cast("dict[str, Any]", value).items()}
    if isinstance(value, list | tuple):
        return [_encoded(item) for item in cast("list[Any]", value)]
    return value


def _encoded_args(args: tuple[Any, ...]) -> list[Any]:
    given = list(args)
    while given and given[-1] is UNDEFINED:
        given.pop()
    return [{"__undefined__": True} if value is UNDEFINED else _encoded(value) for value in given]


def _camel(name: str) -> str:
    return re.sub(r"_(\w)", lambda found: found[1].upper(), name)


def _snake(name: str) -> str:
    return re.sub(r"[A-Z]", lambda found: "_" + found[0].lower(), name)


class Replay:
    """One layer: the port wired for one workspace of a database."""

    def __init__(
        self, port: Any, recording: Any, database: Path, coverage: collections.Counter[str], expected: dict[str, Any]
    ) -> None:
        self.port, self.recording, self.coverage = port, recording, coverage
        jscollate.use(jscollate.open_collation(recording["icu"], recording["locale"]))
        self.frame: contextvars.ContextVar[_Frame] = contextvars.ContextVar("frame")
        self.wrong: str | None = None
        # A database another layer made (a second workspace, a restart) keeps its rows and the port's checkpoints.
        if not database.exists():
            connection = sqlite3.connect(database, isolation_level=None)
            for statement in ("PRAGMA synchronous = OFF", "PRAGMA journal_mode = MEMORY", "BEGIN"):
                connection.execute(statement)
            for statement in recording["schema"]:
                connection.execute(statement)
            connection.execute(
                "INSERT INTO platform_meta (key, value) VALUES ('workspace_id', ?)", (recording["workspaceId"],)
            )
            connection.execute("COMMIT")
            connection.close()
        self.store = port.store.PlatformStore(database)
        # Node's testkit opens a shared file as another workspace than the one it was made with.
        self.store.workspace_id = recording["workspaceId"]
        for pragma in ("synchronous = OFF", "journal_mode = MEMORY"):  # a scratch copy: no waiting for the disk
            self.store.run(f"PRAGMA {pragma}")
        self.expected = expected  # the rows Node holds, shared by the layers of one database
        self.compared = -1
        self.objects = self._assemble()

    def differ(self, what: str) -> Differs:
        self.wrong = self.wrong or what
        return Differs(what)

    # What is not ported.

    def _take(self, dep: str, args: list[Any]) -> tuple[_Frame, Any]:
        frame = self.frame.get()
        expected = frame.calls.popleft() if frame.calls else None
        if expected is None or expected["dep"] != dep or _dump(args) != _dump(expected["args"]):
            raise self.differ(f"{dep}({_dump(args)[:1500]}) where Node made {_dump(expected)[:1500]}")
        count = self.store.get("SELECT COUNT(*) AS n FROM graph_checkpoints_py")
        if count is None or count["n"] != expected["saved"]:
            raise self.differ(f"{dep}: {count and count['n']} checkpoints saved where Node had {expected['saved']}")
        self.coverage[f"call {dep}{' threw' if 'error' in expected else ''}"] += 1
        return frame, expected

    def _outcome(self, entry: Any) -> Any:
        if "error" in entry:
            error = entry["error"]
            if error["kind"] == "model":
                raise self.port.planner.ModelError(error["status"], error["category"], error["message"])
            if error["kind"] == "platform":
                raise self.port.store.PlatformError(error["status"], error["message"], error.get("issues"))
            raise RuntimeError(error["message"])
        return js_json_loads(_dump(entry.get("result")))

    def call(self, dep: str) -> Callable[..., Any]:
        def stand_in(*args: Any) -> Any:
            frame, entry = self._take(dep, _encoded_args(args))
            for nested in entry["nested"]:
                self._nested_now(frame, nested)
            return self._outcome(entry)

        return stand_in

    def awaited(self, dep: str) -> Callable[..., Awaitable[Any]]:
        async def stand_in(*args: Any) -> Any:
            frame, entry = self._take(dep, _encoded_args(args))
            await asyncio.sleep(0)
            for nested in entry["nested"]:
                self._nested_now(frame, nested)
            return self._outcome(entry)

        return stand_in

    def _nested_now(self, frame: _Frame, op: Any) -> None:
        """An operation Node made from inside this call, made here too (every one is of a synchronous method)."""
        token = self.frame.set(_Frame(op))
        try:
            made = self._invoke(op)
            if asyncio.iscoroutine(made[0]):
                made[0].close()
                raise self.differ(f"{op['target']}.{op['method']} was nested and is awaited: not replayable")
            self._check_result(op, *made)
        finally:
            self.frame.reset(token)

    def _object(self, prefix: str, awaited: tuple[str, ...] = (), special: dict[str, Any] | None = None) -> Any:
        replay = self

        class Standin:
            def __getattr__(self, name: str) -> Any:
                if special and name in special:
                    return special[name]
                make = replay.awaited if name in awaited else replay.call
                return make(f"{prefix}.{_camel(name)}")

        return Standin()

    def _model(self, dep: str) -> Callable[..., Any]:
        """analytics.model(): the recorded answer, a function or none. The function answers the planner's calls."""
        looked = self.call(dep)

        def model() -> Any:
            if not looked():
                return None

            def asked(call: Any) -> Any:
                frame = self.frame.get()
                if frame.reply is None:
                    raise self.differ("the model was called outside the recorded planner")
                entry, frame.reply = frame.reply, None
                reply = self._outcome(entry)
                return self.port.planner.ModelReply(
                    reply["value"], reply["model"], reply.get("attempts", 1), reply.get("usage", UNDEFINED)
                )

            return asked

        return model

    def _reading_model(self) -> Any:
        """The interpreter's model (awaited)."""
        looked = self.call("interpreterModel")

        def model() -> Any:
            if not looked():
                return None

            async def asked(call: Any) -> Any:
                given = {"task": call.task, "maxOutputTokens": call.max_output_tokens, "system": call.system,
                         "user": call.user, "format": call.format, "parse": call.parse}  # fmt: skip
                reply = await self.awaited("interpreterModelCall")(given)
                return self.port.planner.ModelReply(reply["value"], reply["model"])

            return asked

        return model

    async def _plan(self, context: Any) -> Any:
        given: dict[str, Any] = {
            "question": context.question, "catalogs": context.catalogs, "previous": context.previous,
            "now": context.now, "mode": context.mode, "model": context.model, "timezone": context.timezone,
            **({"hint": context.hint} if context.hint is not None else {}),
            **({"feedback": context.feedback} if context.feedback is not None else {}),
        }  # fmt: skip
        frame, entry = self._take("plan", [_encoded(given)])
        await asyncio.sleep(0)
        for asked in entry["modelCalls"]:
            frame.reply = asked
            made = asked["call"]
            call = self.port.planner.ModelCall(
                made["task"], made["maxOutputTokens"], made["system"], made["user"], made["format"], lambda value: value
            )
            try:
                context.model(call)
            except self.port.planner.ModelError:
                if "error" not in asked:
                    raise
        return self._outcome(entry)

    def _context(self) -> Callable[..., Any]:
        looked = self.call("answerContext")

        def context(request: Any, actor: Any) -> Any:
            found = looked(request, actor)
            if not found:
                return found
            return {**found, **{name: self.call(f"context.{name}") for name in ("profiles", "mapped", "metrics")}}

        return context

    def _uuid(self) -> str:
        frame = self.frame.get()
        if not frame.uuids:
            raise self.differ("the port made an id Node did not")
        return cast(str, frame.uuids.popleft())

    def _assemble(self) -> dict[str, Any]:
        """The port, wired as service.ts wires the TypeScript; every closure of service.ts's is a stand-in."""
        port, now = self.port, lambda: self.frame.get().now

        def held(text: str) -> str:
            value = self.recording["held"]
            return text.replace(*value) if value else text

        audit = self._object("audit")
        sql = self._object("sql", ("run",))
        discovery = self._object("discovery", ("snapshot",))
        analytics = self._object("analytics", special={"model": self._model("analytics.model")})
        retry = next((op["retry"] for op in self.recording["ops"] if op.get("configuration") == "onboarding"), None)
        roles = port.roles.SemanticRoles(self.store, audit, self.call("teams"), now)
        checkpointer = port.checkpoint.PlatformCheckpointSaver(self.store, now)
        checkpointer.create_tables()
        runs = port.runs.RunStore(self.store, now, self._uuid)
        registry = port.registry.SemanticRegistry(
            self.store, audit, sql, discovery, roles, now, self.call("definitionChangedHook")
        )
        interpreter = port.interpret.Interpreter(held, self._reading_model())
        clarifications = port.clarifications.Clarifications(
            self.store, audit, roles, registry, interpreter, self._context(), held=held,
            check_transition=self.awaited("checkTransition"), evidence_for=self.call("evidenceFor"),
            changed=self.call("requestChangedHook"), now=now, new_uuid=self._uuid,
        )  # fmt: skip
        index = port.retrieval.KnowledgeIndex(
            self.store,
            audit,
            registry,
            lambda: clarifications,
            self.call("metricLive"),
            held,
            now,
            self._uuid,
            self.recording["vectorStore"],
        )
        readiness = port.readiness.ReadinessGate(sql, discovery, registry)
        onboarding = port.onboarding_graph.OnboardingGraph(
            self.store, audit, sql, discovery, self._object("profiler", ("profile",)),
            self._object("metadataAgent", ("propose",)), registry, clarifications, runs, checkpointer,
            self.call("hasModel"), now, retry, monotonic_ms=lambda: 0, held=held,
        )  # fmt: skip
        graph = port.analytics_graph.AnalyticsGraph(
            audit, sql, analytics, registry, readiness, clarifications, index, runs, checkpointer,
            self.call("mayExplain"), held, lambda: "UTC", self._plan, now, monotonic_ms=lambda: 0,
        )  # fmt: skip
        return {
            "runs": runs, "roles": roles, "registry": registry, "clarifications": clarifications, "index": index,
            "readiness": readiness, "onboarding": onboarding, "analytics_graph": graph, "checkpointer": checkpointer,
        }  # fmt: skip

    # The operations.

    def _invoke(self, op: Any) -> tuple[Any, None] | tuple[None, BaseException]:
        target = self.objects[_TARGETS.get(op["target"]) or op["target"]]
        method = getattr(target, _snake(op["method"]))
        args: list[Any] = []
        for index, value in enumerate(cast("list[Any]", js_json_loads(_dump(op["args"])))):
            if value == {"__undefined__": True}:
                value = UNDEFINED
            elif value == {"__fn__": True}:
                value = self.call(f"argument{index}")
            args.append(value)
        try:
            return method(*args), None
        except Exception as error:
            return None, error

    def _failure(self, error: Any) -> Any:
        if isinstance(error, self.port.planner.ModelError):
            return {"kind": "model", "message": str(error), "status": error.status, "category": error.category}
        if isinstance(error, self.port.store.PlatformError):
            issues = {} if error.issues is None else {"issues": error.issues}
            return {"kind": "platform", "message": str(error), "status": error.status, **issues}
        return {"kind": "error", "message": str(error) or type(error).__name__}

    def _check_result(self, op: Any, result: Any, error: BaseException | None) -> None:
        name = f"{op['target']}.{op['method']}"
        if self.wrong:
            raise Differs(self.wrong)
        theirs = op.get("error")
        # Both crashed on what neither expects (a TypeError, which a route answers with 500): the same, whatever each
        # runtime calls it. Every call up to it must still have been Node's.
        crashed = theirs is not None and theirs["name"] == "TypeError" and isinstance(error, _CRASHES)
        if theirs is not None and not crashed:
            theirs = {key: theirs[key] for key in ("kind", "message", "status", "category", "issues") if key in theirs}
        ours = None if error is None else self._failure(error)
        if not crashed and (
            (ours is None) != (theirs is None) or (ours is not None and _canonical(ours) != _canonical(theirs))
        ):
            raise self.differ(f"{name} failed with {_dump(ours)} ({error!r}) where Node failed with {_dump(theirs)}")
        if ours is None and _dump(result) != _dump(op.get("result")):
            raise self.differ(f"{name} answered {_difference(_dump(result), _dump(op.get('result')))}")
        left = self.frame.get().calls
        if left:
            raise self.differ(f"{name} never made Node's call {_dump(left[0])[:900]}")
        self.coverage[f"{name}{' refused' if error else ''}"] += 1

    async def _operation(self, op: Any) -> None:
        self.frame.set(_Frame(op))
        result, error = self._invoke(op)
        if asyncio.iscoroutine(result):
            try:
                result = await result
            except Exception as raised:
                result, error = None, raised
        self._check_result(op, result, error)

    def _write(self, tables: dict[str, Any]) -> None:
        """What code that is not ported wrote between operations."""
        self.store.run("PRAGMA foreign_keys = OFF")
        for table, rows in tables.items():
            if table == "checkpoints":
                continue
            self.store.run(f"DELETE FROM {table}{_WHERE.get(table, '')}")  # noqa: S608
            for row in rows:
                columns = ", ".join(row)
                marks = ", ".join("?" for _ in row)
                values = [None if value == "blob" else value for value in row.values()]
                self.store.run(f"INSERT INTO {table} ({columns}) VALUES ({marks})", *values)  # noqa: S608
            self.coverage["written between operations"] += 1
        self.store.run("PRAGMA foreign_keys = ON")

    def _checkpoints(self) -> Any:
        serde = self.port.checkpoint.JsonSerde()
        threads: dict[str, Any] = {}
        for row in self.store.all("SELECT * FROM graph_checkpoints_py ORDER BY thread_id, checkpoint_id"):
            values = serde.loads_typed((row["checkpoint_type"], row["checkpoint"]))["channel_values"]
            writes = self.store.all(
                "SELECT value_type, value FROM graph_writes_py WHERE thread_id = ? AND checkpoint_id = ? "
                "AND channel = '__interrupt__'", row["thread_id"], row["checkpoint_id"],
            )  # fmt: skip
            threads[row["thread_id"]] = {
                "checkpoints": threads.get(row["thread_id"], {}).get("checkpoints", 0) + 1,
                "state": {key: values[key] for key in _STATE_KEYS if key in values},
                "interrupts": [
                    pause.value for write in writes
                    for pause in serde.loads_typed((write["value_type"], write["value"]))
                ],
            }  # fmt: skip
        return threads

    def _compare_tables(self, op: Any) -> None:
        self.expected |= op.get("tables", {})
        for table in TABLES:
            rows = self.store.all(f"SELECT * FROM {table}{_WHERE.get(table, '')} ORDER BY rowid")  # noqa: S608
            for row in rows:
                row.update({key: "blob" for key, value in row.items() if isinstance(value, bytes)})
            ours, theirs = _dump(rows), _dump(self.expected[table])
            if ours != theirs:
                raise self.differ(f"{table} differs: {_difference(ours, theirs)}")
        ours, theirs = _canonical(self._checkpoints()), _canonical(self.expected["checkpoints"])
        if ours != theirs:
            raise self.differ(f"checkpoints differ: {_difference(ours, theirs)}")

    async def step(self, group: list[Any]) -> None:
        """Operations that overlapped in Node, made to overlap here, then what they left in the database."""
        self._write(group[0].get("reset", {}))
        # Node's concurrent operations started in this order, and are started so here.
        await asyncio.gather(*(self._operation(op) for op in group))
        # The tables are written down when the last of them ends, by whichever operation that was.
        final: dict[str, Any] = {}
        for op in group:
            final |= op.get("tables", {})
        # Nothing written here and nothing changed in Node: the rows are as they were last compared.
        written = self.store.get("SELECT total_changes() AS n")
        if final or written is None or written["n"] != self.compared:
            self._compare_tables({"tables": final})
            self.compared = written["n"] if written else -1


def grouped(recordings: list[Any]) -> list[list[Any]]:
    """Each database's layers together."""
    groups: dict[tuple[str, str], list[Any]] = {}
    for recording in recordings:
        groups.setdefault((recording["file"], recording["database"]), []).append(recording)
    return list(groups.values())


async def _replay_database(
    port: Any, group: list[Any], database: Path, coverage: collections.Counter[str]
) -> str | None:
    """The first operation on one database the port does differently, or None. Its layers' operations are made in the
    order Node started them."""
    ordered = sorted(
        ((op, number) for number, one in enumerate(group) for op in one["ops"] if "target" in op),
        key=lambda entry: entry[0]["seq"],
    )
    expected: dict[str, Any] = {table: [] for table in TABLES} | {"checkpoints": {}}
    replays: dict[int, Replay] = {}
    at = 0
    try:
        while at < len(ordered):
            end = at + 1
            while end < len(ordered) and ordered[end][0].get("overlaps"):
                end += 1
            number = ordered[at][1]
            if any(other != number for _, other in ordered[at:end]):
                return "overlapping operations of two layers: not replayable"
            if number not in replays:
                replays[number] = Replay(port, group[number], database, coverage, expected)
            replay = replays[number]
            try:
                await replay.step([op for op, _ in ordered[at:end]])
            except Differs as difference:
                return f"operation {at} {_named(ordered[at][0])}: {replay.wrong or difference}"
            except Exception as error:  # a planted bug may break the replay itself: that differs too
                broke = f"{type(error).__name__}: {error}"
                return f"operation {at} {_named(ordered[at][0])}: {replay.wrong or broke}"
            at = end
        return None
    finally:
        for replay in replays.values():
            replay.store.close()


def _named(op: Any) -> str:
    return f"{op['target']}.{op['method']}"


async def replay_all(port: Any, recordings: list[Any], home: Path, coverage: collections.Counter[str]) -> str | None:
    """The first thing the port does differently over every recording, or None."""
    before = jscollate.active()
    try:
        for number, group in enumerate(grouped(recordings)):
            database = home / f"replay{number}.db"
            try:
                difference = await _replay_database(port, group, database, coverage)
            finally:
                for left in home.glob(f"replay{number}.db*"):
                    left.unlink()
            if difference:
                return f"database {number} ({group[0]['file']} {group[0]['workspaceId']}), {difference}"
        return None
    finally:
        jscollate.use(before)


def _canonical(value: Any) -> str:
    """Object keys sorted: the two runtimes keep a checkpoint's state, or a row's, in their own order."""

    def ordered(one: Any) -> Any:
        if isinstance(one, dict):
            entries = cast("dict[str, Any]", one)
            return {key: ordered(entries[key]) for key in sorted(entries)}
        return [ordered(item) for item in cast("list[Any]", one)] if isinstance(one, list) else one

    return _dump(ordered(value))


def _difference(ours: str, theirs: str) -> str:
    at = next((n for n, (a, b) in enumerate(zip(ours, theirs, strict=False)) if a != b), min(len(ours), len(theirs)))
    return f"{ours[max(at - 400, 0) : at + 400]!s}  WHERE NODE HAS  {theirs[max(at - 400, 0) : at + 400]!s}"
