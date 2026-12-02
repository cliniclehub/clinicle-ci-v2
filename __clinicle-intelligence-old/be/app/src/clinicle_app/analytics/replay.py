"""The `analytics` shadow's replays (shadow.py `compare_analytics`): what the Node server showed, recomputed with the
port from the server's own model replies and catalog search results, in order. Nothing asks a model.

- `plan`: the planner's context and every call it made. A local-model call made through ollama.ts carries its
  attempts: the port parses each reply as V8's JSON.parse and zod would, and builds the retry turn ollama.ts sends (V8's
  SyntaxError message or zod's issues, cut at 300 UTF-16 units, after the reply cut at 2,000), so every prompt of every
  attempt is compared. A model that is not ollama.ts's is answered with the value it returned. Parts: "calls" (the
  port would make more, fewer or other calls), "prompts" (a call's task, budget, prompts, schema or retry turn is not
  byte for byte the server's), "search" (other phrases looked up), "suggest" (another word kept as an alias) and
  "plan" (another outcome, or another error).
- `compile`: "sql", "parameters" (values and order), "compiled" (the rest), or "error" (another refusal).
- `render`: "text" and "answer" (the rest).

A comparison the port cannot know is skipped with its reason: "zone" (a time zone the rules Node wrote do not hold,
or the server's tz or ICU is not theirs), "domain" (an instant outside those rules' years) and "depth" (a reply JSON
nested deeper than Python's parser reads).
"""

from __future__ import annotations

from collections.abc import Mapping, Sequence
from typing import Any, Final, cast

from ..core import jstime
from ..core.jscompat import JsonSyntaxError, js_json_dumps, js_json_loads, js_slice
from ..core.jsjson import json_parse_error
from . import dates
from .compiler import PlanRefused, compile_plan
from .planner import Model, ModelCall, ModelError, ModelReply, PlanContext, ZodFailure
from .render import render
from .similarity import Index, plan_with_similarity

Json = Any

PLAN_PARTS: Final = ("calls", "prompts", "search", "suggest", "plan")
COMPILE_PARTS: Final = ("error", "sql", "parameters", "compiled")
RENDER_PARTS: Final = ("text", "answer")
_CALL_KINDS: Final = frozenset({"model", "search", "suggest"})


class Malformed(ValueError):
    """The body is not what the server sends for this kind of comparison."""


class Unknowable(Exception):
    def __init__(self, reason: str) -> None:
        super().__init__(reason)
        self.reason = reason


class _Exhausted(Exception):
    """The port made a call the server did not."""


def _dumps(value: object) -> str | None:
    return js_json_dumps(value)


def _fields(asked: Mapping[str, object]) -> tuple[dict[str, Json], Json]:
    fields, output = asked.get("input"), asked.get("output")
    if not isinstance(fields, dict):
        raise Malformed("input must be an object")
    if "output" not in asked:
        raise Malformed("output is required")
    return cast(dict[str, Json], fields), output


def _string(value: object, what: str) -> str:
    if not isinstance(value, str):
        raise Malformed(f"{what} must be a string")
    return value


def _catalogs(value: object) -> list[Json]:
    if not isinstance(value, list) or not all(isinstance(one, dict) for one in cast(list[object], value)):
        raise Malformed("input.catalogs must be a list of objects")
    return cast(list[Json], value)


def _number(value: object, what: str) -> float:
    if isinstance(value, bool) or not isinstance(value, int | float):
        raise Malformed(f"{what} must be a number")
    return float(value)


def _object(value: object) -> dict[str, Json] | None:
    return cast(dict[str, Json], value) if isinstance(value, dict) else None


def _ollama(call: ModelCall, exchanges: Sequence[Json], differs: set[str]) -> ModelReply:
    """ollama.ts's attempts, answered with the server's replies: JSON.parse, the schema's parse and the retry turn."""
    problem, previous = "", ""
    for attempt in (1, 2):
        if attempt > len(exchanges):
            differs.add("calls")
            raise _Exhausted
        exchange = _object(exchanges[attempt - 1])
        if exchange is None or not isinstance(exchange.get("content"), str):
            raise Malformed("each exchange must carry its reply's content")
        retry = f"Your previous reply was rejected: {problem}. Reply again with JSON that matches the schema."
        turn = (
            [*([{"role": "assistant", "content": previous}] if previous else []), {"role": "user", "content": retry}]
            if problem
            else []
        )
        if _dumps(turn) != _dumps(exchange.get("sent")):
            differs.add("prompts")
        content = cast(str, exchange["content"])
        syntax = json_parse_error(content)
        if syntax is None:
            try:
                parsed = js_json_loads(content)
            except JsonSyntaxError as error:
                raise Unknowable("depth") from error
            try:
                value = call.parse(parsed)
            except ZodFailure as failure:
                problem = js_slice(failure.message, 0, 300)
            else:
                if attempt < len(exchanges):
                    differs.add("calls")
                return ModelReply(value, exchange.get("model"))
        else:
            problem = js_slice(syntax, 0, 300)
        previous = js_slice(content, 0, 2000)
    if len(exchanges) != 2:
        differs.add("calls")
    raise ModelError(502, "invalid_output", f"The local model did not return valid structured output: {problem}")


def compare_plan(fields: Mapping[str, Json], theirs: Json) -> list[str]:
    question = _string(fields.get("question"), "input.question")
    catalogs = _catalogs(fields.get("catalogs"))
    calls = fields.get("calls")
    recorded = [_object(call) for call in cast(list[object], calls)] if isinstance(calls, list) else None
    if recorded is None or not all(call is not None and call.get("kind") in _CALL_KINDS for call in recorded):
        raise Malformed("input.calls must be a list of model, search and suggest calls")
    mode = _string(fields.get("mode"), "input.mode")
    timezone = _string(fields.get("timezone"), "input.timezone")
    now = _number(fields.get("now"), "input.now")
    feedback = fields.get("feedback")
    texts = cast(list[object], feedback) if isinstance(feedback, list) else None
    if feedback is not None and (texts is None or not all(isinstance(one, str) for one in texts)):
        raise Malformed("input.feedback must be a list of strings or null")
    differs: set[str] = set()
    taken = 0

    def take(kind: str) -> Json:
        nonlocal taken
        if taken >= len(recorded) or cast(dict[str, Json], recorded[taken])["kind"] != kind:
            differs.add("calls")
            raise _Exhausted
        taken += 1
        return cast(dict[str, Json], recorded[taken - 1])

    def model(call: ModelCall) -> ModelReply:
        shown = take("model")
        asked = (call.task, call.max_output_tokens, call.system, call.user)
        if asked != (shown.get("task"), shown.get("maxOutputTokens"), shown.get("system"), shown.get("user")) or _dumps(
            call.format
        ) != _dumps(shown.get("format")):
            differs.add("prompts")
        exchanges = shown.get("exchanges")
        if exchanges is None:
            result = _object(shown.get("result"))
            if result is None:
                raise Malformed("a model call without exchanges must carry its result")
            return ModelReply(result.get("value"), result.get("model"))
        if not isinstance(exchanges, list):
            raise Malformed("a model call's exchanges must be a list or null")
        return _ollama(call, cast(list[Json], exchanges), differs)

    def search(phrases: list[str], _catalogs: Sequence[Json]) -> Json:
        shown = take("search")
        if _dumps(phrases) != _dumps(shown.get("phrases")):
            differs.add("search")
        return shown.get("output")

    def suggest(entry: dict[str, object]) -> None:
        shown = take("suggest")
        if _dumps(entry) != _dumps(shown.get("entry")):
            differs.add("suggest")

    context = PlanContext(
        question=question,
        catalogs=catalogs,
        previous=fields.get("previous"),
        now=now,
        mode=mode,
        model=cast(Model, model) if fields.get("model") is True else None,
        timezone=timezone,
        hint=fields.get("hint"),
        feedback=cast("list[str] | None", texts),
    )
    index = Index(search, suggest) if fields.get("index") is True else None
    ours: object
    try:
        ours = plan_with_similarity(context, index)
    except ModelError as error:
        ours = {"error": {"status": error.status, "category": error.category, "message": error.message}}
    except _Exhausted:
        ours = None
    if taken != len(recorded):
        differs.add("calls")
    if ours is None or _dumps(ours) != _dumps(theirs):
        differs.add("plan")
    return [part for part in PLAN_PARTS if part in differs]


def compare_compile(fields: Mapping[str, Json], theirs: Json) -> list[str]:
    plan, catalog = fields.get("plan"), fields.get("catalog")
    if not isinstance(plan, dict) or not isinstance(catalog, dict):
        raise Malformed("input.plan and input.catalog must be objects")
    now = _number(fields.get("now"), "input.now")
    try:
        ours: Json = compile_plan(plan, catalog, now, fields.get("maxRows"))
    except PlanRefused as refused:
        ours = {"error": {"status": refused.status, "message": refused.message}}
    answer = _object(theirs)
    if answer is None:
        raise Malformed("output must be an object")
    if "error" in ours or "error" in answer:
        return [] if _dumps(ours) == _dumps(answer) else ["error"]
    differs: list[str] = []
    if ours.get("sql") != answer.get("sql"):
        differs.append("sql")
    if _dumps(ours.get("parameters")) != _dumps(answer.get("parameters")):
        differs.append("parameters")
    rest = {key: value for key, value in ours.items() if key not in ("sql", "parameters")}
    their_rest = {key: value for key, value in answer.items() if key not in ("sql", "parameters")}
    if _dumps(rest) != _dumps(their_rest):
        differs.append("compiled")
    return differs


def compare_render(fields: Mapping[str, Json], theirs: Json) -> list[str]:
    question = _string(fields.get("question"), "input.question")
    plan, catalog, compiled, result = (fields.get(name) for name in ("plan", "catalog", "compiled", "result"))
    if not all(isinstance(value, dict) for value in (plan, catalog, compiled, result)):
        raise Malformed("input.plan, catalog, compiled and result must be objects")
    ours = render(question, plan, catalog, compiled, result, fields.get("ignored"), fields.get("interpreted"))
    answer = _object(theirs)
    if answer is None:
        raise Malformed("output must be an object")
    differs: list[str] = []
    if ours.get("text") != answer.get("text"):
        differs.append("text")
    rest = {key: value for key, value in ours.items() if key != "text"}
    their_rest = {key: value for key, value in answer.items() if key != "text"}
    if _dumps(rest) != _dumps(their_rest):
        differs.append("answer")
    return differs


def compare(asked: Mapping[str, object], *, zone_rules_match: bool = True) -> tuple[list[str], str | None]:
    """The parts of the server's planning, compiling or wording the port does not agree with, or why it cannot know."""
    fields, theirs = _fields(asked)
    kind = fields.get("kind")
    token = dates.ZONES_TRUSTED.set(zone_rules_match)
    try:
        if kind == "plan":
            return compare_plan(fields, theirs), None
        if kind == "compile":
            return compare_compile(fields, theirs), None
        if kind == "render":
            return compare_render(fields, theirs), None
        raise Malformed("input.kind must be plan, compile or render")
    except Unknowable as unknowable:
        return [], unknowable.reason
    except (jstime.UnknownZone, dates.ZoneRulesUnknown):
        return [], "zone"
    except (jstime.DomainError, dates.NotADate):
        return [], "domain"
    except RecursionError:
        return [], "depth"
    finally:
        dates.ZONES_TRUSTED.reset(token)
