"""semantic/onboarding-graph.ts: bringing a connection's approved views into the semantic registry, as a LangGraph
state machine.

  discover_schema -> profile_data -> load_existing_memory -> infer_semantics -> validate_proposals
  -> detect_ambiguities -> route
    nothing left to ask:  finalize
    a meaning is missing: await_clarification (interrupt) -> apply_answers -> route
    answers await an owner: await_approval (interrupt) -> apply_answers -> route
    a view cannot be read or fenced: recorded as blocked, with the reason
    a step fails: retried when the failure is passing, else the run stops as failed with its diagnostics kept

The run's state holds ids, names of views and counts; values and rows stay in the profile tables and never enter a
checkpoint. A checkpoint is written after every step, so a run waiting on a person, or cut short, continues from where
it was.

Not ported, so injected: the SQL connections, discovery, profiling, the metadata agent, the audit log and the Node
server's scrub of held secrets. The services raise the platform's `PlatformError`, or the planner's `ModelError`.
"""

from __future__ import annotations

import asyncio
import contextlib
import time
from collections.abc import AsyncGenerator, Awaitable, Callable
from typing import Any, Final, Protocol, TypedDict, cast

from . import checkpoint as _checkpoint  # first: tracing off before LangGraph is imported

# isort: split
from langchain_core.runnables import RunnableConfig
from langgraph.graph import END, START, StateGraph  # pyright: ignore[reportMissingTypeStubs]
from langgraph.types import Command, RetryPolicy, interrupt

from ...analytics.planner import ModelError
from ...analytics.resolver import sql_object_key
from ...core.jscompat import UNDEFINED, js_json_dumps, js_json_loads, js_slice, js_trim, js_truthy
from ..discovery import fingerprint
from ..values import Json, nullish, prop, same
from .ambiguity import detect
from .clarifications import Clarifications
from .registry import SemanticRegistry
from .runs import ONBOARDING_WAIT_DAYS, RunStore
from .store import Audit, PlatformError, PlatformStore, now_ms

RECURSION_LIMIT: Final = 200
_PASSING: Final = ("unavailable", "timeout", "http")


class Sql(Protocol):
    def connector(self, connector_id: str) -> Json: ...
    def mapping_set(self, mapping_set_id: str) -> Json: ...
    def approved_mapping_set(self, mapping_set_id: str) -> Json: ...


class Discovery(Protocol):
    async def snapshot(self, connector_id: str, actor: Json) -> Json: ...
    def get(self, snapshot_id: str) -> Json: ...
    def latest(self, connector_id: str) -> Json: ...


class Profiler(Protocol):
    def get(self, snapshot_id: str, obj: str) -> list[Json]: ...
    def profiled_at(self, snapshot_id: str, obj: str) -> Json: ...
    async def profile(self, snapshot_id: str, obj: str, policy: Json, actor: Json) -> Json: ...


class MetadataAgent(Protocol):
    def get(self, proposal_id: str) -> Json: ...
    def list(self, snapshot_id: str) -> list[Json]: ...
    async def propose(self, snapshot_id: str, obj: str, actor: Json) -> Json: ...


def transient(error: BaseException) -> bool:
    """A failure that may pass on its own: the server did not answer, a timeout, a model that is loading."""
    if isinstance(error, ModelError):
        return error.category in _PASSING
    return isinstance(error, PlatformError) and error.status in (502, 503, 504)


class State(TypedDict):
    runId: str
    connectorId: str
    objects: list[str]
    mappingSetId: str | None
    sampleRows: int
    useModel: bool
    snapshotId: str
    fingerprint: str
    present: list[str]
    proposals: dict[str, str]
    blocked: list[Any]
    warnings: list[str]
    reused: int
    proposed: int
    clarificationIds: list[str]
    route: str
    rediscovered: bool
    waits: int
    outcome: str | None


def _initial(**given: Any) -> State:
    defaults: State = {
        "runId": "", "connectorId": "", "objects": [], "mappingSetId": None, "sampleRows": 10_000, "useModel": True,
        "snapshotId": "", "fingerprint": "", "present": [], "proposals": {}, "blocked": [], "warnings": [],
        "reused": 0, "proposed": 0, "clarificationIds": [], "route": "", "rediscovered": False, "waits": 0,
        "outcome": None,
    }  # fmt: skip
    return cast(State, {**defaults, **given})


def _definition(entry: Json) -> Json:
    return prop(nullish(entry, None), "definition")


class OnboardingGraph:
    """`createOnboardingGraph`. `retry`: how often a passing failure is tried again, and how long to wait first."""

    def __init__(
        self,
        platform: PlatformStore,
        audit: Audit,
        sql: Sql,
        discovery: Discovery,
        profiler: Profiler,
        metadata_agent: MetadataAgent,
        registry: SemanticRegistry,
        clarifications: Clarifications,
        runs: RunStore,
        checkpointer: _checkpoint.PlatformCheckpointSaver,
        has_model: Callable[[], bool],
        now: Callable[[], int] = now_ms,
        retry: Json = None,
        monotonic_ms: Callable[[], float] = lambda: time.perf_counter() * 1000,
        *,
        held: Callable[[str], str],
    ) -> None:
        self._platform, self._audit, self._sql, self._discovery = platform, audit, sql, discovery
        self._profiler, self._agent, self._registry = profiler, metadata_agent, registry
        self._clarifications, self._runs, self._checkpointer = clarifications, runs, checkpointer
        self._has_model, self._now, self._monotonic, self._held = has_model, now, monotonic_ms, held
        self._ws = platform.workspace_id
        self._attempts = nullish(prop(retry, "maxAttempts"), 3)
        self._retry = RetryPolicy(
            max_attempts=self._attempts, initial_interval=nullish(prop(retry, "initialInterval"), 500) / 1000,
            backoff_factor=2.0, jitter=False, retry_on=cast("Callable[[Exception], bool]", transient),
        )  # fmt: skip
        self._failures: dict[str, dict[str, Json]] = {}
        self._turns: dict[str, tuple[asyncio.Lock, int]] = {}
        self.graph = self._build()

    def _actor_of(self, state: State) -> Json:
        """The person the run acts for: whoever started it. Read from the run, so a restart loses nothing."""
        actor = self._runs.actor_of(state["runId"])
        if not actor or not same(actor["workspaceId"], self._ws):
            raise PlatformError(403, "This run belongs to another workspace.")
        return actor

    def _step(self, name: str, work: Callable[[State], Any]) -> Callable[[State], Awaitable[Any]]:
        async def node(state: State) -> Any:
            started = self._monotonic()
            known = self._failures.get(state["runId"])
            again = known is not None and known["node"] == name
            self._failures[state["runId"]] = {"node": name, "attempts": known["attempts"] + 1 if again else 1}  # type: ignore[index]
            try:
                update = work(state)
                if asyncio.iscoroutine(update):
                    update = await update
                self._failures.pop(state["runId"], None)
                return update
            finally:
                self._runs.measure(state["runId"], name, self._monotonic() - started)

        return node

    def _catalog_for(self, state: State) -> Json:
        """The catalog whose approved content counts as already known for these views."""
        wanted = state["mappingSetId"]
        if wanted is None:
            targets = [self._registry.target_for(state["connectorId"], name) for name in state["present"]]
            wanted = next((target for target in targets if js_truthy(target)), None)
        if not wanted:
            return None
        approved = _definition(self._sql.approved_mapping_set(wanted))
        if approved is not None and approved is not UNDEFINED:
            return approved
        return nullish(_definition(self._sql.mapping_set(wanted)), None)

    def _evidence_for(self, state: State, obj: str) -> list[Json]:
        evidence: list[Json] = [
            {"kind": "schema_snapshot", "id": state["snapshotId"],
             "version": js_slice(state["fingerprint"], 0, 16)}
        ]  # fmt: skip
        if js_truthy(self._profiler.profiled_at(state["snapshotId"], obj)):
            evidence.append({"kind": "profile", "id": f"{state['snapshotId']}:{obj}",
                             "version": self._profiler.profiled_at(state["snapshotId"], obj)})  # fmt: skip
        if state["proposals"].get(obj):
            evidence.append({"kind": "proposal", "id": state["proposals"][obj]})
        return evidence

    def _findings(self, state: State) -> tuple[list[Json], list[Json]]:
        snapshot = self._discovery.get(state["snapshotId"])
        catalog = self._catalog_for(state)
        proposals: list[Json] = []
        findings: list[Json] = []
        for name in state["present"]:
            key = sql_object_key(name)
            objects = nullish(prop(nullish(snapshot, None), "objects"), [])
            obj = next((entry for entry in objects if sql_object_key(entry["name"]) == key), None)
            if obj is None:
                continue
            wanted = state["proposals"].get(name)
            proposal = self._agent.get(wanted) if wanted else None
            profiles = self._profiler.get(state["snapshotId"], obj["name"])
            detected = detect({
                "tenantId": self._ws, "connectorId": state["connectorId"], "fingerprint": fingerprint([obj]),
                "object": obj, "profiles": profiles,
                "proposal": {"id": proposal["id"], "model": nullish(prop(proposal["provenance"], "model"), None),
                             "value": proposal["proposal"]} if proposal else None,
                "catalog": catalog, "evidence": self._evidence_for(state, obj["name"]), "runId": state["runId"],
                "now": self._now(),
            })  # fmt: skip
            proposals.extend(detected["proposals"])
            findings.extend({**finding, "object": obj["name"]} for finding in detected["findings"])
        return proposals, findings

    async def _discover_schema(self, state: State) -> dict[str, Json]:
        actor = self._actor_of(state)
        taken = await self._discovery.snapshot(state["connectorId"], actor)
        snapshot = taken["snapshot"]
        by_key = {sql_object_key(obj["name"]): obj["name"] for obj in snapshot["objects"]}
        present = [by_key[sql_object_key(name)] for name in state["objects"] if sql_object_key(name) in by_key]
        # A view that cannot be read is said so; nothing is inferred about it.
        blocked = [
            {
                "subject": name,
                "reason": f"{name} is not a view this connection's login can read. Grant the login SELECT on it, or "
                "check its name.",
            }
            for name in state["objects"]
            if sql_object_key(name) not in by_key
        ]
        kept = [entry for entry in state["blocked"] if entry["subject"] not in state["objects"]]
        return {
            "snapshotId": snapshot["id"], "fingerprint": snapshot["fingerprint"],
            "present": list(dict.fromkeys(present)), "blocked": [*kept, *blocked],
        }  # fmt: skip

    async def _profile_data(self, state: State) -> dict[str, Json]:
        actor = self._actor_of(state)
        blocked = [*state["blocked"]]
        present: list[str] = []
        for obj in state["present"]:
            # The same snapshot is the same structure: a profile taken under it is reused.
            if self._profiler.get(state["snapshotId"], obj):
                present.append(obj)
                continue
            try:
                policy = {"sampleRows": state["sampleRows"], "topValues": 20, "timeoutMs": 30_000}
                await self._profiler.profile(state["snapshotId"], obj, policy, actor)
                present.append(obj)
            except (PlatformError, ModelError) as error:
                # A view that cannot be read within one tenant's rows is not profiled across tenants.
                if error.status not in (403, 409, 422):
                    raise
                blocked.append({"subject": obj, "reason": js_slice(self._held(str(error)), 0, 400)})
        return {"present": present, "blocked": blocked}

    def _load_existing_memory(self, state: State) -> dict[str, Json]:
        catalog = self._catalog_for(state)
        keys = {sql_object_key(name) for name in state["present"]}
        approved = sum(
            1 for definition in self._registry.approved_list({"connectorId": state["connectorId"]})
            if js_truthy(definition["object"]) and sql_object_key(definition["object"]) in keys
        )  # fmt: skip
        metrics = sum(
            1 for metric in nullish(prop(catalog, "metrics"), [])
            if sql_object_key(metric["object"]) in keys and not js_truthy(prop(metric, "governed"))
        )  # fmt: skip
        statuses = sum(
            1 for entry in nullish(prop(catalog, "statusMappings"), []) if sql_object_key(entry["object"]) in keys
        )
        return {"reused": approved + metrics + statuses}

    async def _infer_semantics(self, state: State) -> dict[str, Json]:
        if not state["useModel"] or not self._has_model():
            return {"proposals": {}}
        actor = self._actor_of(state)
        proposals: dict[str, str] = {}
        warnings = [*state["warnings"]]
        # A proposal that already exists for the same evidence comes back without a model call.
        known = {entry["id"] for entry in self._agent.list(state["snapshotId"])}
        for obj in state["present"]:
            attempt = 1
            while True:
                try:
                    proposed = await self._agent.propose(state["snapshotId"], obj, actor)
                    proposals[obj] = proposed["id"]
                    if proposed["id"] not in known:
                        cost = proposed["provenance"]
                        self._runs.measure(state["runId"], "infer_semantics", 0, {
                            "calls": nullish(prop(cost, "calls"), prop(cost, "attempts")),
                            "promptTokens": nullish(prop(cost, "promptTokens"), 0),
                            "outputTokens": nullish(prop(cost, "outputTokens"), 0),
                        })  # fmt: skip
                    break
                except Exception as error:
                    if transient(error) and attempt < self._attempts:
                        attempt += 1
                        continue
                    # Descriptions are a convenience: the run still finds what must be asked, and says the model
                    # failed.
                    category = error.category if isinstance(error, ModelError) else "error"
                    said = js_slice(self._held(str(error)), 0, 200)
                    warnings.append(f"The model could not describe {obj} ({category}): {said}")
                    self._audit.record({
                        "actor": actor, "action": "semantic.onboarding.model", "targetKind": "semantic_run",
                        "targetId": state["runId"], "outcome": "error",
                        "detail": {"object": obj, "category": category, "attempts": attempt},
                    })  # fmt: skip
                    break
        return {"proposals": proposals, "warnings": warnings}

    def _validate_proposals(self, state: State) -> dict[str, Json]:
        proposals, _ = self._findings(state)
        with self._platform.transaction():
            for proposal in proposals:
                self._platform.run(
                    "INSERT INTO semantic_proposals (id, workspace_id, proposal_key, connector_id, object_name, "
                    "column_name, requires_clarification, validation_status, payload_json, run_id, created_at) "
                    "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(workspace_id, proposal_key) DO UPDATE SET "
                    "requires_clarification = excluded.requires_clarification, "
                    "validation_status = excluded.validation_status, payload_json = excluded.payload_json, "
                    "run_id = excluded.run_id",
                    proposal["id"], self._ws, proposal["id"], proposal["sourceId"], proposal["object"],
                    proposal["columnName"], int(js_truthy(proposal["requiresClarification"])),
                    proposal["validationStatus"], js_json_dumps(proposal), state["runId"], proposal["createdAt"],
                )  # fmt: skip
        return {"proposed": len(proposals)}

    def _detect_ambiguities(self, state: State) -> dict[str, Json]:
        actor = self._actor_of(state)
        ids = dict.fromkeys(state["clarificationIds"])
        for finding in self._findings(state)[1]:
            # "Not known" and "skip for now" are answers too: the question is not put again until it is due.
            asked = {"ambiguityType": finding["type"], "subject": finding["subject"], "context": finding["context"]}
            if self._clarifications.set_aside(asked):
                continue
            opened = self._clarifications.open({
                "subject": finding["subject"], "ambiguityType": finding["type"], "question": finding["question"],
                "why": finding["why"], "options": finding["options"], "context": finding["context"],
                "runId": state["runId"],
            }, actor)  # fmt: skip
            ids[opened["request"]["id"]] = None
        return {"clarificationIds": list(ids)}

    def _requests(self, state: State) -> list[Json]:
        found = (self._clarifications.get(one) for one in state["clarificationIds"])
        return [request for request in found if request]

    def _decide_route(self, state: State) -> dict[str, Json]:
        requests = self._requests(state)
        waiting = [one["id"] for one in requests if one["status"] in ("open", "answered", "conflict")]
        pending = [one["id"] for one in requests if one["status"] == "pending_approval"]
        self._runs.update(state["runId"], {"summary": {
            "reused": state["reused"], "proposed": state["proposed"], "clarifications": waiting,
            "pendingApprovals": pending, "blocked": state["blocked"], "warnings": state["warnings"],
        }})  # fmt: skip
        return {"route": "await_clarification" if waiting else "await_approval" if pending else "finalize"}

    def _await_clarification(self, state: State) -> dict[str, Json]:
        interrupt({"waiting": "clarification"})
        return {"waits": state["waits"] + 1}

    def _await_approval(self, state: State) -> dict[str, Json]:
        interrupt({"waiting": "approval"})
        return {"waits": state["waits"] + 1}

    def _apply_answers(self, state: State) -> dict[str, Json]:
        """After someone answered or decided: if the connection's structure changed while the run waited, it is read
        again once, so nothing is concluded from views as they no longer are."""
        latest = self._discovery.latest(state["connectorId"])
        if latest and latest["fingerprint"] != state["fingerprint"] and not state["rediscovered"]:
            changed = "The connection's structure changed while this run waited; it was read again."
            return {"route": "rediscover", "rediscovered": True, "warnings": [*state["warnings"], changed]}
        return {"route": "continue"}

    def _finalize(self, state: State) -> dict[str, Json]:
        requests = self._requests(state)
        made = dict.fromkeys(
            one for request in requests if request["status"] == "resolved" for one in request["definitionIds"]
        )
        published = [one for one in made if self._registry.approved(one) is not None]
        left = [
            {"subject": request["subject"], "reason": "Left undefined: the question was "
             f"{'set aside' if request['status'] == 'skipped' else request['status']}."}
            for request in requests if request["status"] in ("skipped", "cancelled", "expired")
        ]  # fmt: skip
        blocked = [*state["blocked"], *left]
        # Nothing readable at all is a blocked run, not a completed one.
        outcome = "completed" if state["present"] else "blocked"
        self._runs.update(state["runId"], {"summary": {
            "reused": state["reused"], "proposed": state["proposed"], "clarifications": [], "pendingApprovals": [],
            "blocked": blocked, "published": published, "warnings": state["warnings"],
        }})  # fmt: skip
        return {"outcome": outcome, "blocked": blocked}

    def _build(self) -> Any:
        builder: Any = StateGraph(State)

        def quiet(work: Callable[[State], dict[str, Json]]) -> Callable[[State], Awaitable[dict[str, Json]]]:
            # Every node runs on the event loop: a plain function would run in a thread, away from the SQLite store.
            async def node(state: State) -> dict[str, Json]:
                return work(state)

            return node

        async def routed(state: State) -> str:
            return state["route"]

        builder.add_node(
            "discover_schema", self._step("discover_schema", self._discover_schema), retry_policy=self._retry
        )
        builder.add_node("profile_data", self._step("profile_data", self._profile_data), retry_policy=self._retry)
        for name, work in (
            ("load_existing_memory", self._load_existing_memory),
            ("infer_semantics", self._infer_semantics),
            ("validate_proposals", self._validate_proposals),
            ("detect_ambiguities", self._detect_ambiguities),
        ):
            builder.add_node(name, self._step(name, work))
        builder.add_node("decide_route", quiet(self._decide_route))
        builder.add_node("await_clarification", quiet(self._await_clarification))
        builder.add_node("await_approval", quiet(self._await_approval))
        builder.add_node("apply_answers", self._step("apply_answers", self._apply_answers))
        builder.add_node("finalize", self._step("finalize", self._finalize))
        for source, target in (
            (START, "discover_schema"), ("discover_schema", "profile_data"), ("profile_data", "load_existing_memory"),
            ("load_existing_memory", "infer_semantics"), ("infer_semantics", "validate_proposals"),
            ("validate_proposals", "detect_ambiguities"), ("detect_ambiguities", "decide_route"),
            ("await_clarification", "apply_answers"), ("await_approval", "apply_answers"), ("finalize", END),
        ):  # fmt: skip
            builder.add_edge(source, target)
        builder.add_conditional_edges("decide_route", routed, {
            "await_clarification": "await_clarification", "await_approval": "await_approval", "finalize": "finalize",
        })  # fmt: skip
        builder.add_conditional_edges(
            "apply_answers", routed, {"rediscover": "discover_schema", "continue": "decide_route"}
        )
        return builder.compile(checkpointer=self._checkpointer)

    @contextlib.asynccontextmanager
    async def _turn(self, run_id: str) -> AsyncGenerator[None]:
        """One at a time per run: two people acting on the same run take turns, in the order they came."""
        lock, holders = self._turns.get(run_id) or (asyncio.Lock(), 0)
        self._turns[run_id] = (lock, holders + 1)
        try:
            async with lock:
                yield
        finally:
            lock, holders = self._turns[run_id]
            if holders == 1:
                del self._turns[run_id]
            else:
                self._turns[run_id] = (lock, holders - 1)

    async def _drive(self, run_id: str, given: Any) -> Json:
        async with self._turn(run_id):
            try:
                state = await self._invoke(run_id, given)
                pauses = state.get("__interrupt__")
                waiting = prop(pauses[0].value, "waiting") if pauses else None
                if js_truthy(waiting):
                    approval = waiting == "approval"
                    self._checkpointer.compact(run_id)
                    self._runs.update(run_id, {
                        "status": "pending_approval" if approval else "needs_clarification",
                        "step": "await_approval" if approval else "await_clarification", "error": None,
                        "expiresAt": self._now() + ONBOARDING_WAIT_DAYS * 86_400_000,
                    })  # fmt: skip
                else:
                    outcome = state.get("outcome")
                    self._runs.update(run_id, {
                        "status": nullish(outcome, "completed"), "step": "finalize", "error": None, "expiresAt": None,
                    })  # fmt: skip
                    await self._checkpointer.adelete_thread(run_id)
                    self._audit.record({
                        "actor": nullish(self._runs.actor_of(run_id), "system"),
                        "action": "semantic.onboarding.finish", "targetKind": "semantic_run", "targetId": run_id,
                        "outcome": "allowed", "detail": {
                            "outcome": outcome, "reused": state["reused"], "proposed": state["proposed"],
                            "blocked": len(state["blocked"]), "questions": len(state["clarificationIds"]),
                        },
                    })  # fmt: skip
            except Exception as error:
                self._failed(run_id, error)
            except BaseException as error:  # a cancelled request: the run is not left "running"
                self._failed(run_id, error)
                raise
            return self._runs.get(run_id)

    async def _invoke(self, run_id: str, given: Any) -> Any:
        config: RunnableConfig = {"configurable": {"thread_id": run_id}, "recursion_limit": RECURSION_LIMIT}
        # A run that is finished or gone by the time its turn comes (two people moved it at once). LangGraph's two
        # runtimes differ here, so what the TypeScript's does is done: told to go on, it runs no node and answers the
        # empty state; tried again, it refuses.
        if (given is None or isinstance(given, Command)) and self._checkpointer.get_tuple(config) is None:
            if given is None:
                raise RuntimeError('Received no input writes for "__start__"')
            return _initial()
        return await self.graph.ainvoke(given, config, durability="sync")

    def _failed(self, run_id: str, error: BaseException) -> None:
        # The checkpoint of the last step that worked is kept, so the run can be tried again from there.
        failure = self._failures.pop(run_id, None)
        if isinstance(error, ModelError):
            category = error.category
        elif isinstance(error, PlatformError):
            category = "unavailable" if transient(error) else "forbidden" if error.status == 403 else "refused"
        else:
            category = "error"
        message = js_slice(self._held(str(error)), 0, 400) if isinstance(error, Exception) else "The run failed."
        where = {"node": failure["node"], "attempts": failure["attempts"]} if failure else {}
        self._runs.update(run_id, {
            "status": "failed", **({"step": failure["node"]} if failure else {}),
            "error": {"category": category, "message": message, **where},
        })  # fmt: skip
        self._audit.record({
            "actor": nullish(self._runs.actor_of(run_id), "system"), "action": "semantic.onboarding.fail",
            "targetKind": "semantic_run", "targetId": run_id, "outcome": "error", "detail": {
                "category": category, "node": nullish(prop(failure, "node"), None),
                "attempts": nullish(prop(failure, "attempts"), None),
            },
        })  # fmt: skip

    async def start(self, given: Json, actor: Json) -> Json:
        """Starts a run over the named views. The same idempotency key is the same run."""
        connector_id = given["connectorId"]
        if not js_truthy(self._sql.connector(connector_id)):
            raise PlatformError(404, "No such SQL connection.")
        mapping_set_id = nullish(prop(given, "mappingSetId"), None)
        if mapping_set_id:
            existing = self._sql.mapping_set(mapping_set_id)
            if not existing or not same(existing["connectorId"], connector_id):
                raise PlatformError(409, "That catalog belongs to another SQL connection.")
        objects = list(dict.fromkeys(name for name in map(js_trim, given["objects"]) if name))
        key = prop(given, "idempotencyKey")
        created = self._runs.create({
            "kind": "onboarding", "actor": actor, "connectorId": connector_id, "objects": objects,
            "mappingSetId": mapping_set_id, **({"idempotencyKey": key} if js_truthy(key) else {}),
        })  # fmt: skip
        run = created["run"]
        if not created["created"]:
            return run
        self._audit.record({
            "actor": actor, "action": "semantic.onboarding.start", "targetKind": "semantic_run",
            "targetId": run["id"], "outcome": "allowed",
            "detail": {"connector": connector_id, "objects": len(objects)},
        })  # fmt: skip
        return await self._drive(run["id"], _initial(
            runId=run["id"], connectorId=connector_id, objects=objects, mappingSetId=mapping_set_id,
            sampleRows=nullish(prop(given, "sampleRows"), 10_000), useModel=nullish(prop(given, "useModel"), True),
        ))  # fmt: skip

    async def advance(self, run_id: str) -> Json:
        """Continues a run that waits on people, after one of them acted. A run that is not waiting is returned as
        it is."""
        run = self._runs.get(run_id)
        if not run or run["kind"] != "onboarding":
            return None
        if run["status"] not in ("needs_clarification", "pending_approval"):
            return run
        return await self._drive(run_id, Command(resume={"at": self._now()}))

    async def retry(self, run_id: str, actor: Json) -> Json:
        """Tries a failed run again from its last completed step."""
        run = self._runs.get(run_id)
        if not run or run["kind"] != "onboarding":
            raise PlatformError(404, "No such onboarding run.")
        if run["status"] != "failed":
            raise PlatformError(409, f"This run is {run['status'].replace('_', ' ', 1)}, not failed.")
        # A restored copy keeps no checkpoint (workspace-backup.ts): there is no step to go on from.
        if self._checkpointer.get_tuple({"configurable": {"thread_id": run_id}}) is None:
            raise PlatformError(409, "This run can't be tried again. Start it again.")
        self._audit.record({
            "actor": actor, "action": "semantic.onboarding.retry", "targetKind": "semantic_run", "targetId": run_id,
            "outcome": "allowed", "detail": {"from": nullish(prop(run["error"], "node"), None)},
        })  # fmt: skip
        self._runs.update(run_id, {"status": "running", "error": None})
        return await self._drive(run_id, None)

    async def cancel(self, run_id: str, actor: Json) -> Json:
        run = self._runs.get(run_id)
        if not run or run["kind"] != "onboarding":
            raise PlatformError(404, "No such onboarding run.")
        if run["status"] in ("completed", "cancelled", "expired"):
            return run
        async with self._turn(run_id):
            self._runs.update(run_id, {"status": "cancelled", "expiresAt": None})
            await self._checkpointer.adelete_thread(run_id)
            self._audit.record({
                "actor": actor, "action": "semantic.onboarding.cancel", "targetKind": "semantic_run",
                "targetId": run_id, "outcome": "allowed",
            })  # fmt: skip
            return self._runs.get(run_id)

    def proposals(self, wanted: Json = None) -> list[Json]:
        """The typed proposals of a connection's views, newest first. Proposals are never knowledge."""
        connector_id, run_id, obj = (prop(wanted, key) for key in ("connectorId", "runId", "object"))
        where = ["workspace_id = ?"]
        params: list[object] = [self._ws]
        if js_truthy(connector_id):
            where.append("connector_id = ?")
            params.append(connector_id)
        if js_truthy(run_id):
            where.append("run_id = ?")
            params.append(run_id)
        sql = f"SELECT payload_json FROM semantic_proposals WHERE {' AND '.join(where)} ORDER BY created_at DESC LIMIT 2000"  # noqa: E501, S608
        found = [js_json_loads(row["payload_json"]) for row in self._platform.all(sql, *params)]
        if not js_truthy(obj):
            return cast("list[Json]", found)
        key = sql_object_key(obj)
        return [one for one in cast("list[Json]", found) if sql_object_key(one["object"]) == key]
