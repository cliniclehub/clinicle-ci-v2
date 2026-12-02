"""semantic/analytics-graph.ts: a question, as a LangGraph state machine.

  resolve_intent -> retrieve_semantic_memory -> check_metric_readiness -> route
    ready:      build_typed_query_plan -> generate_sql -> validate_sql -> execute_read_only
                -> validate_result -> respond
    ambiguous:  generate_clarification -> await_clarification (interrupt) -> validate_response -> resolve_intent
    no source:  block_with_explanation
    bad plan:   repair (bounded) -> resolve_intent

The graph decides nothing a rule does not decide: planning, compiling and wording are the engine's functions; the
readiness gate and the registry say what may run. The state holds ids, statuses and the question only: query rows never
enter it, so they are never checkpointed. A question that ends is forgotten by the checkpointer at once; one that waits
for a person keeps its last checkpoint until it is resumed or expires.

Not ported, so injected: the analytics engine's settings, model, catalogs, answer rendering and history (answers.ts),
the SQL connections (sql-connectors.ts: `check_compiled`, `approved_mapping_set`, `run`), the audit log and the
held-secret scrub. They raise the platform's `PlatformError`, or the planner's `ModelError`.
"""

from __future__ import annotations

import asyncio
import contextlib
import hashlib
import math
import time
from collections.abc import Awaitable, Callable
from dataclasses import dataclass, field
from typing import Any, Final, Protocol, TypedDict, cast

from . import checkpoint as _checkpoint  # first: tracing off before LangGraph is imported

# isort: split
from langchain_core.runnables import RunnableConfig
from langgraph.graph import END, START, StateGraph  # pyright: ignore[reportMissingTypeStubs]
from langgraph.types import Command, interrupt

from ...analytics.catalog import metric_of, object_of
from ...analytics.compiler import compile_plan
from ...analytics.language import language_of, messages
from ...analytics.planner import (
    Model,
    ModelCall,
    ModelError,
    ModelReply,
    PlanContext,
    is_change_request,
    plan_question,
    validate_plan,
)
from ...analytics.resolver import content_stems, normalize, resolve
from ...core.jscompat import UNDEFINED, js_join, js_json_dumps, js_slice, js_trim, js_truthy, js_utf8
from ...core.jsvalues import js_to_number
from ..values import Json, nullish, prop, same
from .clarifications import Clarifications
from .readiness import ReadinessGate
from .registry import SemanticRegistry
from .retrieval import KnowledgeIndex
from .runs import ANALYTICS_WAIT_DAYS, RunStore
from .store import Audit, PlatformError, now_ms, principal_label

MAX_REPAIRS: Final = 2
"""A plan may be sent back to the planner this many times after the server refuses it."""
RECURSION_LIMIT: Final = 60
_WAITING: Final = ("open", "answered", "pending_approval", "conflict")

Planner = Callable[[PlanContext], Awaitable[Json]]


class Sql(Protocol):
    def check_compiled(self, grant: Json, query: Json) -> Json: ...
    def approved_mapping_set(self, mapping_set_id: str) -> Json: ...
    async def run(self, principal: Json, bot_id: str, grant: Json, query: Json) -> Json: ...


class Analytics(Protocol):
    def settings(self) -> Json: ...
    def model(self) -> Model | None: ...
    def previous_plan(self, bot_id: str, conversation_key: str, principal: Json) -> Json: ...
    def catalogs_for(self, grants: Json) -> list[Json]: ...
    def render(self, given: Json) -> Json: ...
    def record(self, entry: Json) -> Json: ...


async def planned_here(context: PlanContext) -> Json:
    """The deterministic planner and the model behind it (planner.ts `planQuestion`), off the event loop: a model
    call waits."""
    return await asyncio.to_thread(plan_question, context)


class State(TypedDict):
    runId: str
    question: str
    botId: str
    conversationKey: str
    plan: Any
    memory: Any
    gate: Any
    route: str
    repairs: int
    feedback: list[str]
    hinted: bool
    inferring: bool
    clarificationId: str | None
    waits: int
    final: Any


def _initial(**given: Any) -> State:
    defaults: State = {
        "runId": "", "question": "", "botId": "", "conversationKey": "", "plan": None, "memory": {}, "gate": None,
        "route": "", "repairs": 0, "feedback": [], "hinted": False, "inferring": False, "clarificationId": None,
        "waits": 0, "final": None,
    }  # fmt: skip
    return cast(State, {**defaults, **given})


@dataclass
class _Scratch:
    """What a run needs that must not be checkpointed: the person, their grants, and the rows on their way to an
    answer."""

    principal: Json
    grants: Json
    catalogs: list[Json]
    started: int
    usage: dict[str, int] = field(default_factory=lambda: {"calls": 0, "promptTokens": 0, "outputTokens": 0})
    compiled: Json = None
    result: Json = None
    query_plan: Json = None
    caveats: list[str] = field(default_factory=list[str])
    answer: Json = None


def _present(value: Json) -> bool:
    return value is not None and value is not UNDEFINED


def _optional(source: Json, *keys: str) -> dict[str, Json]:
    """`...(source.key ? { key: source.key } : {})` for each key."""
    return {key: source[key] for key in keys if js_truthy(prop(source, key))}


def _windowed(plan: Json) -> bool:
    when = plan["time"]
    return "preset" not in when or when["preset"] != "all_time" or js_truthy(prop(plan, "series"))


def _finite(value: Json) -> bool:
    return value is None or value is UNDEFINED or math.isfinite(js_to_number(value))


def _say(state: State) -> Any:
    return messages(language_of(state["question"]))


def _catalog(run: _Scratch, mapping_set_id: Json) -> Json:
    return next((one for one in run.catalogs if same(one["mappingSetId"], mapping_set_id)), None)


def _blocked(reason: str, **gate: Json) -> dict[str, Json]:
    return {"route": "block", "gate": {"ready": False, "outcome": "blocked", "reason": reason, **gate}}


class AnalyticsGraph:
    """`createAnalyticsGraph`."""

    def __init__(
        self,
        audit: Audit,
        sql: Sql,
        analytics: Analytics,
        registry: SemanticRegistry,
        readiness: ReadinessGate,
        clarifications: Clarifications,
        index: KnowledgeIndex,
        runs: RunStore,
        checkpointer: _checkpoint.PlatformCheckpointSaver,
        may_explain: Callable[[Json], bool],
        held: Callable[[str], str],
        server_time_zone: Callable[[], str],
        plan: Planner = planned_here,
        now: Callable[[], int] = now_ms,
        monotonic_ms: Callable[[], float] = lambda: time.perf_counter() * 1000,
    ) -> None:
        """`may_explain`: whether a person may also explain data (their confirmation makes an example verified).
        `held`: the Node server's scrub of held secrets."""
        self._audit, self._sql, self._analytics, self._registry = audit, sql, analytics, registry
        self._readiness, self._clarifications, self._index, self._runs = readiness, clarifications, index, runs
        self._checkpointer, self._may_explain, self._held = checkpointer, may_explain, held
        self._zone, self._planner, self._now, self._monotonic = server_time_zone, plan, now, monotonic_ms
        self._scratch: dict[str, _Scratch] = {}
        self.graph = self._build()

    def _of(self, state: State) -> _Scratch:
        found = self._scratch.get(state["runId"])
        if found is None:
            raise PlatformError(409, "This question's run is no longer in memory. Resume it to continue.")
        return found

    def _timed(self, name: str, work: Callable[[State], Any]) -> Callable[[State], Awaitable[Any]]:
        async def node(state: State) -> Any:
            started = self._monotonic()
            known = self._scratch.get(state["runId"])
            before = dict(known.usage) if known else {"calls": 0, "promptTokens": 0, "outputTokens": 0}
            try:
                update = work(state)
                return await update if asyncio.iscoroutine(update) else update
            finally:
                run = self._scratch.get(state["runId"])
                cost = None
                if run is not None and run.usage["calls"] > before["calls"]:
                    cost = {key: run.usage[key] - before[key] for key in ("calls", "promptTokens", "outputTokens")}
                self._runs.measure(state["runId"], name, self._monotonic() - started, cost)

        return node

    def _metered(self, run: _Scratch) -> Model | None:
        """The run's model, with what it costs added to the run."""
        model = self._analytics.model()
        if not model:
            return None

        def asked(call: ModelCall) -> ModelReply:
            reply = model(call)
            usage = reply.usage
            run.usage["calls"] += nullish(prop(usage, "calls"), reply.attempts)
            run.usage["promptTokens"] += nullish(prop(usage, "promptTokens"), 0)
            run.usage["outputTokens"] += nullish(prop(usage, "outputTokens"), 0)
            return reply

        return asked

    async def _resolve_intent(self, state: State) -> dict[str, Json]:
        run = self._of(state)
        settings = self._analytics.settings()
        # "auto" plans without the model first: it is asked only after approved knowledge and verified examples had
        # their turn and settled nothing (the `infer` route), so what is already known is never re-inferred.
        mode = (
            "deterministic"
            if same(settings["planner"], "auto") and not state["inferring"] and not state["feedback"]
            else settings["planner"]
        )
        try:
            previous = self._analytics.previous_plan(state["botId"], state["conversationKey"], run.principal)
            model = None if mode == "deterministic" else self._metered(run)
            zone = prop(settings, "timezone")
            hint = prop(state["memory"], "hint")
            outcome = await self._planner(PlanContext(
                question=state["question"], catalogs=run.catalogs, previous=previous, now=run.started, mode=mode,
                model=model, timezone=zone if _present(zone) else self._zone(),
                hint=hint if js_truthy(hint) else None, feedback=state["feedback"] or None,
            ))  # fmt: skip
            status = outcome["status"]
            if status == "planned":
                interpreted = prop(outcome, "interpreted")
                ignored = prop(outcome, "ignored")
                planned = {
                    "status": "planned", "plan": outcome["plan"], "planner": outcome["planner"],
                    **({"ignored": ignored} if _present(ignored) else {}),
                    **_optional(outcome, "model", "promptVersion"),
                    **({"interpreted": interpreted} if _present(interpreted) and interpreted else {}),
                }  # fmt: skip
                return {"plan": planned, "feedback": []}
            if status == "clarify":
                # It may be the plan's refusals, which Node's validatePlan masks for every caller.
                asked = {
                    "status": "clarify",
                    "question": self._held(outcome["question"]),
                    "options": outcome["options"],
                }
                return {"plan": asked, "feedback": []}
            return {"plan": {"status": "unsupported", "reason": outcome["reason"]}, "feedback": []}
        except Exception as error:
            # A planner that failed is a failure, not a question the approved data cannot answer.
            category = error.category if isinstance(error, ModelError) else "error"
            return {"plan": {"status": "failed", "reason": js_slice(self._held(str(error)), 0, 300),
                             "category": category}, "feedback": []}  # fmt: skip

    async def _retrieve_semantic_memory(self, state: State) -> dict[str, Json]:
        """What the organization already knows about the question's words, in the order of authority: approved
        knowledge first, verified examples next, then open questions."""
        run = self._of(state)
        plan = state["plan"]
        if not plan or plan["status"] == "failed":
            return {}
        memory_now = state["memory"]

        def in_catalogs(mapping_set_id: Json, metric_id: Json) -> bool:
            return (
                js_truthy(mapping_set_id)
                and js_truthy(metric_id)
                and any(
                    same(one["mappingSetId"], mapping_set_id) and metric_of(one["definition"], metric_id) is not None
                    for one in run.catalogs
                )
            )

        def metric_of_concept(concept_key: str) -> Json:
            for definition in self._registry.approved_list({"kind": "metric", "conceptKey": concept_key}):
                metric_id = definition["body"]["metric"]["id"]
                mapping_set = nullish(definition["mappingSetId"], UNDEFINED)
                if in_catalogs(mapping_set, metric_id):
                    return {"mappingSetId": mapping_set, "metricId": metric_id, "source": "retrieval"}
            return None

        def describe(definition_id: Json) -> Json:
            definition = None
            if js_truthy(definition_id):
                definition = self._registry.approved(definition_id) or self._registry.get(definition_id)
            if not definition:
                return None
            body = definition["body"]
            if definition["kind"] == "concept":
                return {"key": body["key"], "name": body["name"], "description": body["description"]}
            if definition["kind"] == "mapping" and js_truthy(prop(body, "missing")):
                key = body["conceptKey"]
                words = key.replace("_", " ")
                concept = self._registry.concept_for(words)
                return {
                    "key": key, "name": concept["body"]["name"] if concept else words,
                    "description": concept["body"]["description"] if concept else "", "missing": body["missing"],
                }  # fmt: skip
            return None

        def missing_for(key: str) -> Json:
            blocked = self._registry.list({"kind": "mapping", "conceptKey": key, "status": "blocked"})
            return next((found for found in (prop(one["body"], "missing") for one in blocked) if js_truthy(found)),
                        UNDEFINED)  # fmt: skip

        def understood(concept: Json) -> Json:
            missing = prop(concept, "missing")
            if not _present(missing):
                missing = missing_for(concept["key"])
            return {"name": concept["name"], "description": concept["description"],
                    **({"missing": missing} if js_truthy(missing) else {})}  # fmt: skip

        if plan["status"] == "planned":
            # The plan left words unused. If one of them is something the organization has defined and this metric is
            # not it, answering with this metric would put one number in another's place. A word match is enough here:
            # being wrong only withholds an answer. Words of the question as masked now.
            unused = prop(plan, "ignored")
            if not _present(unused) or not unused:
                return {"memory": {**memory_now, "reused": True}}
            said = set(normalize(self._held(state["question"])).split(" "))
            ignored = [word for word in unused if word in said]
            hits = (
                await self._index.search(js_join(ignored, " "), {"kinds": ["concept"], "limit": 5})
                if ignored else []
            )  # fmt: skip
            for hit in hits:
                if not (hit["how"] == "exact" or (hit["how"] == "keyword" and hit["score"] >= 15)):
                    continue
                concept = describe(prop(hit["ref"], "definitionId"))
                if not concept:
                    continue
                own = metric_of_concept(concept["key"])
                if own and same(own["metricId"], plan["plan"]["metric"]):
                    continue
                return {"memory": {**memory_now, "concern": concept["name"], "understood": understood(concept)}}
            return {"memory": {**memory_now, "reused": True}}
        if state["hinted"]:
            return {}
        hits = await self._index.search(state["question"], {"limit": 8})
        memory: dict[str, Json] = {}
        suggestions: list[Json] = []
        for hit in hits:
            kind, how, ref = hit["kind"], hit["how"], hit["ref"]
            if (
                kind == "metric"
                and hit["authoritative"]
                and in_catalogs(prop(ref, "mappingSetId"), prop(ref, "metricId"))
            ):
                if how == "exact" and "hint" not in memory:
                    memory["hint"] = {"mappingSetId": ref["mappingSetId"], "metricId": ref["metricId"],
                                      "source": "retrieval"}  # fmt: skip
                else:
                    suggestions.append(hit["title"])
            elif kind == "concept" and how == "exact" and "understood" not in memory:
                concept = describe(prop(ref, "definitionId"))
                if not concept:
                    continue
                own = metric_of_concept(concept["key"])
                if own and "hint" not in memory:
                    memory["hint"] = own
                elif not own:
                    memory["understood"] = understood(concept)
            elif (kind == "clarification" and how == "exact" and js_truthy(prop(ref, "clarificationId"))
                    and "clarificationId" not in memory):  # fmt: skip
                memory["clarificationId"] = ref["clarificationId"]
            elif kind == "example" and hit["authoritative"] and how != "exact":
                catalog = _catalog(run, prop(ref, "mappingSetId"))
                metric = None
                if catalog and js_truthy(prop(ref, "metricId")):
                    metric = metric_of(catalog["definition"], ref["metricId"])
                if metric:
                    suggestions.append(metric["name"])
        if "hint" in memory:
            return {"memory": {"hint": memory["hint"]}}
        # Next in authority: a verified example with this question's content words names its metric outright. A concept
        # defined as having no source comes first, so an example never answers in its place.
        granted = [
            {"mappingSetId": one["mappingSetId"],
             "metricIds": [metric["id"] for metric in nullish(prop(one["definition"], "metrics"), [])]}
            for one in run.catalogs
        ]  # fmt: skip
        example = None if "understood" in memory else self._index.example_for(state["question"], granted)
        if example:
            return {"memory": {"hint": {"mappingSetId": example["mappingSetId"], "metricId": example["metricId"],
                                        "source": "example"}}}  # fmt: skip
        unknown = resolve(self._held(state["question"]), run.catalogs).unexplained
        offered = {"suggestions": list(dict.fromkeys(suggestions))[:6]} if suggestions else {}
        return {"memory": {**memory, **offered, "unknown": unknown}}

    def _check_metric_readiness(self, state: State) -> dict[str, Json]:
        run = self._of(state)
        plan = state["plan"]
        if not plan or plan["status"] == "failed":
            return {"route": "fail"}
        memory = state["memory"]
        known = prop(memory, "understood")
        if plan["status"] == "planned":
            catalog = _catalog(run, plan["plan"]["mappingSetId"])
            if not catalog:
                return _blocked("The plan names a catalog this person and bot are not granted.")
            concern = prop(memory, "concern")
            if js_truthy(concern):
                missing = prop(known, "missing")
                reason = (
                    _say(state).understood_no_source(known["name"], known["description"], missing)
                    if js_truthy(missing) else _say(state).also_about(concern)
                )  # fmt: skip
                return _blocked(reason)
            checked = self._readiness.check(catalog, plan["plan"]["metric"], _windowed(plan["plan"]))
            if not checked["ready"]:
                return {"route": "block", "gate": {
                    "ready": False, "outcome": checked["outcome"], "reason": checked["reason"],
                    "definitionId": checked["definitionId"],
                }}  # fmt: skip
            return {"route": "ready", "gate": {
                "ready": True, "definitionId": checked["definitionId"],
                "definitionVersion": checked["definitionVersion"],
            }}  # fmt: skip
        # A request to change data was refused by the planner; it is not a word waiting to be defined.
        if is_change_request(state["question"]):
            return {"route": "unsupported"}
        if js_truthy(prop(memory, "hint")) and not state["hinted"]:
            return {"route": "replan", "hinted": True}
        # The planner's own question (which of two metrics, which period) is the asker's to answer.
        if plan["status"] == "clarify":
            return {"route": "ask_person"}
        if js_truthy(known):
            missing = prop(known, "missing")
            reason = (
                _say(state).understood_no_source(known["name"], known["description"], missing)
                if js_truthy(missing) else _say(state).understood_no_rule(known["name"])
            )  # fmt: skip
            return _blocked(reason)
        # A word nobody has defined is a question for those who can define it, when there is anything to define it on.
        definable = (bool(run.catalogs) or js_truthy(prop(run.grants, "sql"))) and run.principal["kind"] != "system"
        # The word was already asked about: that question is joined, and no model is consulted about it.
        if definable and js_truthy(prop(memory, "clarificationId")):
            return {"route": "clarify"}
        # Nothing the organization knows settles it: only now is the model asked, and only among approved metrics.
        if (same(self._analytics.settings()["planner"], "auto") and self._analytics.model()
                and not state["inferring"] and run.catalogs):  # fmt: skip
            return {"route": "infer", "inferring": True, "plan": None}
        suggestions = prop(memory, "suggestions")
        if js_truthy(suggestions) and suggestions:
            return {"route": "ask_person", "plan": {
                "status": "clarify", "question": _say(state).did_you_mean, "options": suggestions,
            }}  # fmt: skip
        unknown = prop(memory, "unknown")
        if definable and js_truthy(unknown) and unknown:
            return {"route": "clarify"}
        return {"route": "unsupported"}

    def _build_typed_query_plan(self, state: State) -> dict[str, Json]:
        run = self._of(state)
        plan = state["plan"]["plan"]
        # A refusal repeats the plan's text and goes back to the model: masked, as planner.ts `validatePlan` masks it.
        errors = [self._held(one) for one in validate_plan(plan, run.catalogs, language_of(state["question"]))]
        if errors:
            return {"route": "repair", "feedback": errors[:5]}
        catalog = _catalog(run, plan["mappingSetId"])
        metric = metric_of(catalog["definition"], plan["metric"])
        obj = object_of(catalog["definition"], metric["object"])
        rule = prop(metric, "transition")
        column, grouped, series = prop(metric, "column"), prop(plan, "groupBy"), prop(plan, "series")
        times = prop(obj, "time")
        columns = [
            *([column] if js_truthy(column) else []),
            *(one["column"] for one in nullish(prop(metric, "filters"), [])),
            *([rule["entity"], rule["state"], rule["orderBy"], *nullish(prop(rule, "tieBreakers"), [])]
              if js_truthy(rule) else []),
            *([grouped] if js_truthy(grouped) else []),
            *([times["column"]] if js_truthy(times) else []),
        ]  # fmt: skip
        if metric["aggregation"] == "count_distinct":
            distinct = nullish(column, None)
        else:
            distinct = rule["entity"] if same(prop(rule, "count"), "entities") else None
        run.query_plan = {
            "metricId": metric["id"], "metricName": metric["name"],
            "definitionId": nullish(prop(state["gate"], "definitionId"), None),
            "definitionVersion": nullish(prop(state["gate"], "definitionVersion"), None),
            "catalog": {"mappingSetId": catalog["mappingSetId"], "version": catalog["version"]},
            "source": obj["name"], "columns": list(dict.fromkeys(columns)), "aggregation": metric["aggregation"],
            "filters": [], "time": None, "groupBy": nullish(grouped, None), "series": nullish(series, None),
            "distinct": distinct, "shape": "value", "unit": nullish(prop(metric, "unit"), None),
            "limits": {"maxRows": run.grants["sql"]["maxRows"], "timeoutMs": run.grants["sql"]["timeoutMs"]},
        }  # fmt: skip
        return {"route": "ok"}

    def _generate_sql(self, state: State) -> dict[str, Json]:
        run = self._of(state)
        plan = state["plan"]["plan"]
        catalog = _catalog(run, plan["mappingSetId"])
        try:
            compiled = cast(Json, compile_plan(plan, catalog, run.started, run.grants["sql"]["maxRows"]))
            run.compiled = compiled
            obj = object_of(catalog["definition"], compiled["metric"]["object"])
            window, times = compiled["window"], prop(obj, "time")
            run.query_plan.update({
                "filters": compiled["labels"], "shape": compiled["shape"],
                "time": {**window["label"], "column": times["column"], "storedAs": times["storedAs"]}
                if js_truthy(window) and js_truthy(times) else None,
            })  # fmt: skip
            return {"route": "ok"}
        except Exception as error:
            return {"route": "repair", "feedback": [js_slice(self._held(str(error)), 0, 300)]}

    def _query(self, run: _Scratch) -> Json:
        return {"sql": run.compiled["sql"], "parameters": run.compiled["parameters"]}

    def _validate_sql(self, state: State) -> dict[str, Json]:
        run = self._of(state)
        checked = self._sql.check_compiled(run.grants["sql"], self._query(run))
        if checked["ok"]:
            return {"route": "ok"}
        self._audit.record({
            "actor": run.principal, "action": "analytics.sql_refused", "targetKind": "bot",
            "targetId": state["botId"], "outcome": "denied",
            "detail": {"run": state["runId"], "reason": js_slice(self._held(checked["reason"]), 0, 200)},
        })  # fmt: skip
        return {"route": "repair", "feedback": [js_slice(self._held(checked["reason"]), 0, 300)]}

    def _repair(self, state: State) -> dict[str, Json]:
        """A refused plan goes back to the planner with the reason, at most MAX_REPAIRS times, and only when a model
        wrote it: a deterministic plan would come back the same."""
        run = self._of(state)
        by_model = same(prop(state["plan"], "planner"), "ollama") and bool(self._analytics.model())
        if not by_model or state["repairs"] >= MAX_REPAIRS:
            reason = js_join(state["feedback"], " ") or "The query could not be prepared."
            return {"route": "fail", "plan": {"status": "failed", "reason": reason, "category": "sql_validation"}}
        self._audit.record({
            "actor": run.principal, "action": "analytics.repair", "targetKind": "bot", "targetId": state["botId"],
            "outcome": "allowed", "detail": {"run": state["runId"], "attempt": state["repairs"] + 1},
        })  # fmt: skip
        return {"route": "replan", "repairs": state["repairs"] + 1}

    async def _execute_read_only(self, state: State) -> dict[str, Json]:
        run = self._of(state)
        # The last moment before anything reaches the database: the definition may have been withdrawn, corrected or
        # made stale since the plan was checked. What is run is always what is approved now.
        planned = state["plan"]["plan"]
        used = _catalog(run, planned["mappingSetId"])
        current = self._sql.approved_mapping_set(planned["mappingSetId"])

        def metric_text(catalog: Json) -> Json:
            metrics = nullish(prop(prop(catalog, "definition"), "metrics"), [])
            return next((one for one in metrics if same(one["id"], planned["metric"])), None)

        if not used or not current or js_json_dumps(metric_text(current)) != js_json_dumps(metric_text(used)):
            return _blocked(_say(state).changed_meanwhile)
        still = self._readiness.check(used, planned["metric"], _windowed(planned))
        if not still["ready"]:
            return {"route": "block", "gate": {
                "ready": False, "outcome": still["outcome"], "reason": still["reason"],
                "definitionId": still["definitionId"],
            }}  # fmt: skip
        try:
            run.result = await self._sql.run(
                run.principal,
                state["botId"],
                run.grants["sql"],
                {"compiled": self._query(run), "trace": state["runId"]},
            )
            return {"route": "ok"}
        except Exception as error:
            refused = isinstance(error, PlatformError | ModelError) and error.status < 500
            return {"route": "fail", "plan": {
                **state["plan"], "status": "failed", "reason": js_slice(self._held(str(error)), 0, 300),
                "category": "refused" if refused else "execution",
            }}  # fmt: skip

    def _validate_result(self, state: State) -> dict[str, Json]:
        """The numbers, checked before anyone reads them: the shape the plan promised, real numbers, nothing
        impossible."""
        run = self._of(state)
        compiled, result = run.compiled, run.result

        def fail(reason: str) -> dict[str, Json]:
            return {"route": "fail", "plan": {
                **state["plan"], "status": "failed", "reason": reason, "category": "result_validation",
            }}  # fmt: skip

        if not compiled or not result:
            return fail("The query returned no result.")
        shape, rows, columns = compiled["shape"], result["rows"], result["columns"]

        def at(name: str) -> Json:
            index = columns.index(name) if name in columns else -1
            return rows[0][index] if 0 <= index < len(rows[0]) else UNDEFINED

        if shape in ("value", "ratio"):
            if len(rows) != 1:
                return fail(f"A total must be one row, and {len(rows)} came back.")
            if not all(map(_finite, rows[0])):
                return fail("The query returned something that is not a number.")
        if shape == "value":
            value = at("value")
            counts = compiled["metric"]["aggregation"] in ("count", "count_distinct", "transition_count")
            if counts and value is not None:
                number = js_to_number(value)
                if number < 0 or not (math.isfinite(number) and number.is_integer()):
                    return fail("A count came back that is not a whole, non-negative number.")
        elif shape == "ratio":
            numerator = js_to_number(nullish(at("numerator"), 0))
            denominator = js_to_number(nullish(at("denominator"), 0))
            if numerator < 0 or denominator < 0:
                return fail("A rate's parts cannot be negative.")
            catalog = _catalog(run, state["plan"]["plan"]["mappingSetId"])
            whole = metric_of(catalog["definition"], compiled["metric"]["denominator"])
            part = metric_of(catalog["definition"], compiled["metric"]["numerator"])
            # A part of the same rows cannot outnumber all of them.
            if (same(prop(whole, "aggregation"), "count") and not prop(whole, "filters")
                    and same(prop(part, "aggregation"), "count") and numerator > denominator):  # fmt: skip
                return fail("The numerator is larger than the denominator it is a part of.")
        else:
            if any(not all(map(_finite, row[1:])) for row in rows):
                return fail("The query returned something that is not a number.")
            if js_truthy(prop(result, "truncated")):
                run.caveats.append("The result was cut at the row limit.")
        return {"route": "ok"}

    def _respond(self, state: State) -> dict[str, Json]:
        run = self._of(state)
        plan = state["plan"]
        catalog = _catalog(run, plan["plan"]["mappingSetId"])
        result = run.result
        ignored, interpreted = prop(plan, "ignored"), prop(plan, "interpreted")
        answer = self._analytics.render({
            "question": state["question"], "plan": plan["plan"], "catalog": catalog, "compiled": run.compiled,
            "result": result, **({"ignored": ignored} if _present(ignored) else {}),
            **({"interpreted": interpreted} if _present(interpreted) and interpreted else {}),
        })  # fmt: skip
        if run.caveats:
            answer["caveats"] = [*nullish(prop(answer, "caveats"), []), *run.caveats]
        duration = self._now() - run.started
        rows = len(nullish(prop(answer, "rows"), []))
        authored = _optional(plan, "model", "promptVersion")
        planner = nullish(prop(plan, "planner"), "deterministic")
        definition_id = nullish(prop(state["gate"], "definitionId"), None)
        query_id = self._analytics.record({
            "botId": state["botId"], "conversationKey": state["conversationKey"], "principal": run.principal,
            "question": state["question"], "status": "answered", "planner": planner, "plan": plan["plan"],
            "catalog": catalog, "botVersion": run.grants["version"],
            "sqlHash": hashlib.sha256(js_utf8(result["sql"])).hexdigest()[:16], "rows": rows, "durationMs": duration,
            **authored, "outcome": "completed", "runId": state["runId"], "definitionId": definition_id,
            "definitionVersion": nullish(prop(state["gate"], "definitionVersion"), None),
        })  # fmt: skip
        window = run.compiled["window"]
        answer["provenance"] = {
            "queryId": query_id, "mappingSetId": catalog["mappingSetId"], "semanticVersion": catalog["version"],
            "botVersion": run.grants["version"], "planner": planner,
            "timeRange": {**window["label"]} if js_truthy(window) else None, "executedAt": result["executedAt"],
            "rows": rows, "durationMs": duration,
            **({"model": plan["model"], "promptVersion": nullish(prop(plan, "promptVersion"), None)}
               if js_truthy(prop(plan, "model")) else {}),
        }  # fmt: skip
        answer["runId"] = state["runId"]
        answer["queryPlan"] = run.query_plan
        self._audit.record({
            "actor": run.principal, "action": "analytics.ask", "targetKind": "bot", "targetId": state["botId"],
            "outcome": "allowed", "detail": {
                "query": query_id, "run": state["runId"], "mappingSet": catalog["mappingSetId"],
                "version": catalog["version"], "planner": prop(plan, "planner"), "metric": plan["plan"]["metric"],
                "rows": rows, "definition": definition_id,
                "reused": js_truthy(prop(state["memory"], "reused")), **authored,
            },
        })  # fmt: skip
        # A question answered through its own words teaches nothing new; one answered through a hint or a person's
        # choice is kept as an example, verified only when the asker may explain the data.
        if prop(plan, "planner") in ("example", "retrieval") or js_truthy(state["clarificationId"]):
            self._index.record_example({
                "question": state["question"], "plan": plan["plan"], "definitionId": definition_id,
                "queryId": query_id, "clarificationId": state["clarificationId"],
                "status": "verified" if self._may_explain(run.principal) else "candidate",
            }, run.principal)  # fmt: skip
        run.answer = answer
        return {"final": {"outcome": "completed", "status": "answered", "text": answer["text"]}}

    def _join(self, request: Json, question: str, principal: Json) -> dict[str, Json]:
        """The question already open is asked again, with this wording of it."""
        self._clarifications.open({
            "subject": request["subject"], "ambiguityType": request["ambiguityType"], "question": request["question"],
            "why": request["why"], "context": request["context"], "askedQuestion": question,
        }, principal)  # fmt: skip
        return {"clarificationId": request["id"]}

    def _generate_clarification(self, state: State) -> dict[str, Json]:
        """Asks the data team, once: the word, how it was used, and which views it could be about."""
        run = self._of(state)
        asked_before = prop(state["memory"], "clarificationId")
        known = self._clarifications.get(asked_before) if js_truthy(asked_before) else None
        # Words of the question as masked now: one held since they were read is respelled in them.
        said = set(normalize(self._held(state["question"])).split(" "))
        terms = [word for word in nullish(prop(state["memory"], "unknown"), []) if word in said]
        if known and known["status"] in _WAITING:
            return self._join(known, state["question"], run.principal)
        subject = js_slice(js_join(terms, " "), 0, 120) or js_slice(self._held(state["question"]), 0, 120)
        sql = prop(run.grants, "sql")
        connector_id = prop(sql, "connectorId")
        # The same word asked about in other words is the question already open, not a new one.
        mine = set(content_stems(subject))

        def alike(request: Json) -> bool:
            if request["ambiguityType"] != "unknown_term" or not same(
                nullish(prop(request["context"], "connectorId"), connector_id), connector_id
            ):
                return False
            theirs = set(content_stems(request["subject"]))
            shared = len(mine & theirs)
            return shared > 0 and shared / min(len(mine), len(theirs)) > 0.5

        found = next(filter(alike, self._clarifications.list({"status": list(_WAITING)})), None)
        if found:
            return self._join(found, state["question"], run.principal)
        opened = self._clarifications.open({
            "subject": subject, "ambiguityType": "unknown_term",
            "question": f'What does "{subject}" mean in your data, and how is it counted?',
            "why": f'Someone asked about "{subject}" and no approved definition covers it. Until it is defined, '
                   "questions about it cannot be answered.",
            "context": {**({"connectorId": connector_id} if js_truthy(connector_id) else {}),
                        "candidates": list(nullish(prop(sql, "allowedObjects"), []))[:20]},
            "runId": state["runId"], "askedQuestion": state["question"],
        }, run.principal)  # fmt: skip
        return {"clarificationId": opened["request"]["id"]}

    def _await_clarification(self, state: State) -> dict[str, Json]:
        interrupt({"waiting": "clarification", "clarificationId": state["clarificationId"]})
        return {"waits": state["waits"] + 1}

    def _validate_response(self, state: State) -> dict[str, Json]:
        wanted = state["clarificationId"]
        request = self._clarifications.get(wanted) if wanted else None
        if not request:
            return _blocked("The question that was asked of the data team no longer exists.")
        status = request["status"]
        if status == "resolved":
            return {"route": "replan", "plan": None, "memory": {}, "hinted": False, "inferring": False, "gate": None}
        if status in ("skipped", "cancelled", "expired"):
            said = "set aside" if status == "skipped" else status
            return _blocked(f'"{request["subject"]}" is still not defined: the data team\'s question was {said}.')
        return {"route": "wait"}

    def _block_with_explanation(self, state: State) -> dict[str, Json]:
        gate = state["gate"]
        return {"final": {
            "outcome": nullish(prop(gate, "outcome"), "blocked"),
            "status": "clarify" if same(prop(gate, "outcome"), "pending_approval") else "unsupported",
            "text": nullish(prop(gate, "reason"), _say(state).no_answer),
        }}  # fmt: skip

    def _ask_person(self, state: State) -> dict[str, Json]:
        asked = prop(state["plan"], "question")
        text = nullish(asked, _say(state).did_you_mean)
        return {"final": {
            "outcome": "needs_clarification", "status": "clarify", "text": text, "question": text,
            "options": nullish(prop(state["plan"], "options"), []),
        }}  # fmt: skip

    def _unsupported(self, state: State) -> dict[str, Json]:
        text = nullish(prop(state["plan"], "reason"), _say(state).no_answer)
        return {"final": {"outcome": "blocked", "status": "unsupported", "text": text}}

    def _fail_safely(self, state: State) -> dict[str, Json]:
        plan = state["plan"]
        category, reason = prop(plan, "category"), nullish(prop(plan, "reason"), "")
        if category == "refused":
            text = reason
        elif category in ("execution", "result_validation", "sql_validation"):
            text = _say(state).not_runnable(reason)
        else:
            text = _say(state).model_failed(reason)
        return {"final": {"outcome": "failed", "status": "refused", "text": text}}

    def _build(self) -> Any:
        builder: Any = StateGraph(State)

        def quiet(work: Callable[[State], dict[str, Json]]) -> Callable[[State], Awaitable[dict[str, Json]]]:
            # Every node runs on the event loop: a plain function would run in a thread, away from the SQLite store.
            async def node(state: State) -> dict[str, Json]:
                return work(state)

            return node

        async def routed(state: State) -> str:
            return state["route"]

        for name, work in (
            ("resolve_intent", self._resolve_intent),
            ("retrieve_semantic_memory", self._retrieve_semantic_memory),
            ("check_metric_readiness", self._check_metric_readiness),
            ("build_typed_query_plan", self._build_typed_query_plan),
            ("generate_sql", self._generate_sql),
            ("validate_sql", self._validate_sql),
            ("repair", self._repair),
            ("execute_read_only", self._execute_read_only),
            ("validate_result", self._validate_result),
            ("respond", self._respond),
            ("generate_clarification", self._generate_clarification),
        ):
            builder.add_node(name, self._timed(name, work))
        builder.add_node("await_clarification", quiet(self._await_clarification))
        builder.add_node("validate_response", self._timed("validate_response", self._validate_response))
        builder.add_node("block_with_explanation", self._timed("block_with_explanation", self._block_with_explanation))
        builder.add_node("ask_person", quiet(self._ask_person))
        builder.add_node("unsupported", quiet(self._unsupported))
        builder.add_node("fail_safely", self._timed("fail_safely", self._fail_safely))
        builder.add_edge(START, "resolve_intent")
        builder.add_edge("resolve_intent", "retrieve_semantic_memory")
        builder.add_edge("retrieve_semantic_memory", "check_metric_readiness")
        builder.add_conditional_edges("check_metric_readiness", routed, {
            "ready": "build_typed_query_plan", "replan": "resolve_intent", "infer": "resolve_intent",
            "block": "block_with_explanation", "ask_person": "ask_person", "clarify": "generate_clarification",
            "unsupported": "unsupported", "fail": "fail_safely",
        })  # fmt: skip
        builder.add_conditional_edges("build_typed_query_plan", routed, {"ok": "generate_sql", "repair": "repair"})
        builder.add_conditional_edges("generate_sql", routed, {"ok": "validate_sql", "repair": "repair"})
        builder.add_conditional_edges("validate_sql", routed, {"ok": "execute_read_only", "repair": "repair"})
        builder.add_conditional_edges("repair", routed, {"replan": "resolve_intent", "fail": "fail_safely"})
        builder.add_conditional_edges("execute_read_only", routed, {
            "ok": "validate_result", "fail": "fail_safely", "block": "block_with_explanation",
        })  # fmt: skip
        builder.add_conditional_edges("validate_result", routed, {"ok": "respond", "fail": "fail_safely"})
        builder.add_edge("generate_clarification", "await_clarification")
        builder.add_edge("await_clarification", "validate_response")
        builder.add_conditional_edges("validate_response", routed, {
            "replan": "resolve_intent", "wait": "await_clarification", "block": "block_with_explanation",
        })  # fmt: skip
        for name in ("respond", "block_with_explanation", "ask_person", "unsupported", "fail_safely"):
            builder.add_edge(name, END)
        return builder.compile(checkpointer=self._checkpointer)

    async def _drive(self, run_id: str, given: Any, run: _Scratch, context: dict[str, str]) -> Json:
        """Runs the graph to its end or to the point where it waits for a person, and says which in the answer."""
        self._scratch[run_id] = run
        try:
            # Checkpoints are written when the run stops, not after every node: a question that ends leaves none.
            config: RunnableConfig = {"configurable": {"thread_id": run_id}, "recursion_limit": RECURSION_LIMIT}
            state = await self.graph.ainvoke(given, config, durability="exit")
            wording = messages(language_of(context["question"]))
            if state.get("__interrupt__"):
                wanted = state.get("clarificationId")
                request = self._clarifications.get(wanted) if wanted else None
                pending = same(prop(request, "status"), "pending_approval")
                outcome = "pending_approval" if pending else "needs_clarification"
                text = (
                    wording.awaiting_approval(cast(Json, request)["subject"]) if pending
                    else wording.not_defined([nullish(prop(request, "subject"), context["question"])])
                )  # fmt: skip
                self._checkpointer.compact(run_id)
                self._runs.update(run_id, {
                    "status": outcome, "step": "await_clarification",
                    "summary": {"clarifications": [request["id"]] if request else []},
                    "expiresAt": self._now() + ANALYTICS_WAIT_DAYS * 86_400_000,
                })  # fmt: skip
                asked = {"clarificationId": request["id"]} if request else {}
                self._analytics.record({
                    **context, "principal": run.principal, "status": "clarify",
                    "planner": self._analytics.settings()["planner"], "detail": text, "outcome": outcome,
                    "runId": run_id, **asked,
                })  # fmt: skip
                self._audit.record({
                    "actor": run.principal, "action": "analytics.ask", "targetKind": "bot",
                    "targetId": context["botId"], "outcome": "denied",
                    "detail": {"status": outcome, "run": run_id, "clarification": request["id"] if request else None},
                })  # fmt: skip
                return {"status": "clarify", "outcome": outcome, "text": text, "runId": run_id, **asked,
                        "clarify": {"question": nullish(prop(request, "question"), text), "options": []}}  # fmt: skip
            final = state.get("final") or {"outcome": "failed", "status": "refused", "text": wording.no_answer}
            plan, gate = state.get("plan"), state.get("gate")
            await self._checkpointer.adelete_thread(run_id)
            failed = final["outcome"] == "failed"
            message = js_slice(self._held(final["text"]), 0, 300)
            error = {"category": nullish(prop(plan, "category"), "error"), "message": message}
            self._runs.update(run_id, {
                "status": final["outcome"], "step": "done", "expiresAt": None, **({"error": error} if failed else {}),
            })  # fmt: skip
            if run.answer:
                return run.answer
            planned = prop(plan, "plan")
            if failed:
                status = "refused" if same(prop(plan, "category"), "refused") else "failed"
            else:
                status = "clarify" if final["status"] == "clarify" else "unsupported"
            planner = prop(plan, "planner")
            definition_id = prop(gate, "definitionId")
            self._analytics.record({
                **context, "principal": run.principal, "status": status,
                "planner": planner if _present(planner) else self._analytics.settings()["planner"],
                "detail": final["text"], "outcome": final["outcome"], "runId": run_id,
                **({"plan": planned} if js_truthy(planned) else {}),
                **({"definitionId": definition_id} if js_truthy(definition_id) else {}),
            })  # fmt: skip
            category = prop(plan, "category")
            self._audit.record({
                "actor": run.principal, "action": "analytics.ask", "targetKind": "bot", "targetId": context["botId"],
                "outcome": "error" if failed else "denied", "detail": {
                    "status": final["outcome"], "run": run_id,
                    **({"category": category} if js_truthy(category) else {}),
                },
            })  # fmt: skip
            clarify: dict[str, Json] = {}
            if final["status"] == "clarify" and final["outcome"] == "needs_clarification":
                clarify = {"clarify": {"question": nullish(prop(final, "question"), final["text"]),
                                       "options": nullish(prop(final, "options"), [])}}  # fmt: skip
            return {"status": final["status"], "outcome": final["outcome"], "text": final["text"], "runId": run_id,
                    **({"plan": planned} if js_truthy(planned) else {}), **clarify}  # fmt: skip
        except BaseException as error:  # a cancelled request too: a run is never left "running"
            category = error.category if isinstance(error, ModelError) else "error"
            message = js_slice(self._held(str(error)), 0, 300) if isinstance(error, Exception) else "The run failed."
            self._runs.update(run_id, {"status": "failed", "error": {"category": category, "message": message}})
            with contextlib.suppress(Exception):  # the failure being raised is the one to report
                await self._checkpointer.adelete_thread(run_id)
            raise
        finally:
            self._scratch.pop(run_id, None)

    def _fresh(self, principal: Json, grants: Json) -> _Scratch:
        return _Scratch(principal, grants, self._analytics.catalogs_for(grants), self._now())

    async def ask(self, given: Json) -> Json:
        """A question, answered from the person's granted and approved knowledge only. The answer says what it came
        to: completed, waiting for a person, blocked with the reason, or failed."""
        # Masked before it is cut: every word, prompt and phrase made from it then holds no part of a held value.
        question = js_slice(js_trim(self._held(given["question"])), 0, 1000)
        if not question:
            raise PlatformError(400, "Ask a question.")
        created = self._runs.create({
            "kind": "analytics", "actor": given["principal"],
            "connectorId": nullish(prop(prop(given["grants"], "sql"), "connectorId"), None),
        })  # fmt: skip
        run_id = created["run"]["id"]
        context = {"question": question, "botId": given["botId"], "conversationKey": given["conversationKey"]}
        return await self._drive(
            run_id, _initial(runId=run_id, **context), self._fresh(given["principal"], given["grants"]), context
        )

    async def resume(self, run_id: str, principal: Json, grants_for: Callable[[str], Json]) -> Json:
        """Continues a question that waited for the data team. Only its asker may, with the grants they hold now."""
        run = self._runs.get(run_id)
        owner = self._runs.actor_of(run_id)
        if (not run or run["kind"] != "analytics" or not owner or not same(owner["id"], principal["id"])
                or not same(principal["workspaceId"], owner["workspaceId"])):  # fmt: skip
            raise PlatformError(404, "No waiting question of yours has that id.")
        waiting_as = run["status"]
        if waiting_as not in ("needs_clarification", "pending_approval"):
            raise PlatformError(
                409,
                "This question is already being continued."
                if waiting_as == "running"
                else f"This question is {waiting_as}. Ask it again.",
            )
        # The run is taken before anything is awaited, so a second resume of the same question (a double click, two
        # tabs) finds it running and is told so, instead of running the query a second time.
        self._runs.update(run_id, {"status": "running"})
        try:
            # The TypeScript's read of the checkpoint always yields here; a read of SQLite does not by itself.
            await asyncio.sleep(0)
            snapshot = await self.graph.aget_state({"configurable": {"thread_id": run_id}})
            values = snapshot.values
            if not values or not values.get("botId"):
                raise PlatformError(409, "This question can no longer be resumed. Ask it again.")
            grants = grants_for(values["botId"])
            if not js_truthy(prop(grants, "sql")):
                self._audit.record({
                    "actor": principal, "action": "analytics.resume", "targetKind": "semantic_run",
                    "targetId": run_id, "outcome": "denied", "detail": {"reason": "no sql grant"},
                })  # fmt: skip
                raise PlatformError(403, "This bot may no longer answer data questions for you.")
        except BaseException:
            self._runs.update(run_id, {"status": waiting_as})
            raise
        self._audit.record({
            "actor": principal, "action": "analytics.resume", "targetKind": "semantic_run", "targetId": run_id,
            "outcome": "allowed",
        })  # fmt: skip
        context = {key: values[key] for key in ("question", "botId", "conversationKey")}
        return await self._drive(
            run_id, Command(resume={"by": principal_label(principal)}), self._fresh(principal, grants), context
        )
