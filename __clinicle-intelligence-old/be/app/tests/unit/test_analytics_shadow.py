"""The `analytics` shadow's comparison (Slice 5 step b): a planning, compiling or wording replayed from what the server
recorded matches, a changed one names its part, one the port cannot know is skipped, and the endpoint runs it off the
event loop in its own slots. Parity with Node itself is tests/crosslang/test_analytics_parity.py's."""

from __future__ import annotations

import copy
import json
from typing import Any, cast

import pytest

from clinicle_app import shadow as shadow_module
from clinicle_app.analytics.catalog import column_of
from clinicle_app.analytics.compiler import compile_plan
from clinicle_app.analytics.planner import ModelCall, ModelReply, PlanContext
from clinicle_app.analytics.render import render
from clinicle_app.analytics.resolver import normalize, sql_object_key
from clinicle_app.analytics.similarity import Index, plan_with_similarity
from clinicle_app.core.jscompat import js_json_dumps, js_json_loads
from clinicle_app.core.jsjson import json_parse_error
from clinicle_app.shadow import ANALYTICS_AT_ONCE, MalformedShadow, ShadowEndpoint, compare_analytics

from ..crosslang.analytics_corpus import catalogs
from .test_shadow import _call  # pyright: ignore[reportPrivateUsage]

NOW = 1_795_413_600_000  # Wednesday 2026-11-18 06:00 UTC
CLINIC = catalogs()[0]
VALID = json.dumps(
    {
        "metric": "0/visits",
        "valueIds": [],
        "timePreset": "last_month",
        "from": "",
        "to": "",
        "groupBy": "",
        "series": "none",
        "clarification": "",
    }
)


def _as_json(value: object) -> Any:
    return js_json_loads(cast(str, js_json_dumps(value)))


def _recorded_plan(
    question: str, mode: str, contents: list[str], index: dict[str, Any] | None = None
) -> dict[str, Any]:
    """A planning as the server shows it, recorded from the port's own run (a model answering with `contents`, attempt
    by attempt as ollama.ts asks), with the port's outcome as the server's."""
    calls: list[dict[str, Any]] = []
    replies = iter(contents)

    def model(call: ModelCall) -> ModelReply:
        exchanges: list[dict[str, Any]] = []
        sent: list[dict[str, str]] = []
        for _ in range(2):
            content = next(replies)
            exchanges.append({"sent": sent, "content": content, "model": "qwen2.5:7b-instruct"})
            problem = json_parse_error(content)
            if problem is None:
                try:
                    value = call.parse(js_json_loads(content))
                except Exception as failure:
                    problem = str(failure)
                else:
                    calls.append(
                        {
                            "kind": "model",
                            "task": call.task,
                            "maxOutputTokens": call.max_output_tokens,
                            "system": call.system,
                            "user": call.user,
                            "format": call.format,
                            "exchanges": exchanges,
                            "result": {"value": value, "model": "qwen2.5:7b-instruct"},
                        }
                    )
                    return ModelReply(value, "qwen2.5:7b-instruct")
            retry = f"Your previous reply was rejected: {problem[:300]}. Reply again with JSON that matches the schema."
            sent = [{"role": "assistant", "content": content[:2000]}, {"role": "user", "content": retry}]
        raise AssertionError("the recording asks for a reply that parses")

    def search(phrases: list[str], _catalogs: object) -> object:
        calls.append({"kind": "search", "phrases": phrases, "output": index})
        return index

    def suggest(entry: dict[str, object]) -> None:
        calls.append({"kind": "suggest", "entry": entry})

    context = PlanContext(question, [CLINIC], None, NOW, mode, model, "Asia/Amman")
    outcome = plan_with_similarity(context, Index(search, suggest) if index is not None else None)
    shown = {
        "kind": "plan",
        "question": question,
        "catalogs": [CLINIC],
        "previous": None,
        "now": NOW,
        "mode": mode,
        "timezone": "Asia/Amman",
        "hint": None,
        "feedback": None,
        "model": True,
        "index": index is not None,
        "calls": calls,
    }
    return _as_json({"input": shown, "output": outcome})


def test_a_planning_replayed_from_the_servers_calls_matches_and_a_changed_one_names_its_part() -> None:
    asked = _recorded_plan("frobnicate the gizmos", "ollama", ["not json", VALID])
    assert [len(call["exchanges"]) for call in asked["input"]["calls"]] == [2]
    assert compare_analytics(asked) == ([], None)
    changed = copy.deepcopy(asked)
    changed["output"]["plan"]["metric"] = "revenue"
    assert compare_analytics(changed) == (["plan"], None)
    retry = copy.deepcopy(asked)
    retry["input"]["calls"][0]["exchanges"][1]["sent"][1]["content"] += " "
    assert compare_analytics(retry) == (["prompts"], None)
    format_ = copy.deepcopy(asked)
    format_["input"]["calls"][0]["format"]["properties"]["metric"]["enum"].reverse()
    assert compare_analytics(format_) == (["prompts"], None)
    missing = copy.deepcopy(asked)
    missing["input"]["calls"] = []
    assert compare_analytics(missing) == (["calls", "plan"], None)
    extra = copy.deepcopy(asked)
    extra["input"]["calls"].append({"kind": "suggest", "entry": {}})
    assert compare_analytics(extra) == (["calls"], None)


def test_two_refused_replies_are_the_planners_error() -> None:
    asked = _recorded_plan("frobnicate", "ollama", ["not json", VALID])
    call = asked["input"]["calls"][0]
    call["exchanges"][1]["content"] = "[]"
    del call["result"]
    message = json_parse_error("not json")
    zod = (
        '[\n  {\n    "expected": "object",\n    "code": "invalid_type",\n    "path": [],\n'
        '    "message": "Invalid input: expected object, received array"\n  }\n]'
    )
    asked["output"] = {
        "error": {
            "status": 502,
            "category": "invalid_output",
            "message": f"The local model did not return valid structured output: {zod}",
        }
    }
    assert message is not None
    assert compare_analytics(asked) == ([], None)


def test_a_model_that_is_not_ollamas_is_answered_with_its_value() -> None:
    asked = _recorded_plan("frobnicate", "ollama", [VALID])
    asked["input"]["calls"][0]["exchanges"] = None
    assert compare_analytics(asked) == ([], None)
    asked["input"]["calls"][0]["result"]["value"]["metric"] = "0/revenue"
    assert compare_analytics(asked) == (["plan"], None)


def test_a_search_and_a_kept_word_are_compared() -> None:
    doc = {
        "mappingSetId": "ms_clinic",
        "kind": "value",
        "ref": "department_cardiology",
        "label": "Cardiology",
        "text": "department: Cardiology",
        "object": "dbo.ci_visits",
        "column": "department",
        "names": ["Cardiology", "cardiology", "القلب"],
    }
    found = {
        "matches": [
            {"phrase": "cardio", "hits": [{"doc": doc, "vector": 0.6, "keyword": 0, "fused": 0.02}], "margin": 0.6}
        ],
        "vectors": "used",
        "model": "qwen3-embedding:0.6b",
    }
    asked = _recorded_plan("How many visits in cardio", "deterministic", [], found)
    assert [call["kind"] for call in asked["input"]["calls"]] == ["search", "suggest"]
    assert asked["output"]["interpreted"][0]["as"] == "Cardiology"
    assert compare_analytics(asked) == ([], None)
    other = copy.deepcopy(asked)
    other["input"]["calls"][0]["phrases"] = ["cardiac"]
    assert compare_analytics(other) == (["search"], None)
    kept = copy.deepcopy(asked)
    kept["input"]["calls"][1]["entry"]["how"] = "offered"
    assert compare_analytics(kept) == (["suggest"], None)


def _compiled(plan: dict[str, Any], catalog: dict[str, Any] = CLINIC, max_rows: int = 200) -> dict[str, Any]:
    return _as_json(
        {
            "input": {"kind": "compile", "plan": plan, "catalog": catalog, "now": NOW, "maxRows": max_rows},
            "output": compile_plan(plan, catalog, NOW, max_rows),
        }
    )


def test_a_compiled_plan_names_its_statement_parameters_or_rest() -> None:
    asked = _compiled(
        {
            "mappingSetId": "ms_clinic",
            "metric": "no_show_rate",
            "filters": [{"valueId": "clinic_irbid_north_clinic"}],
            "time": {"preset": "last_month"},
            "groupBy": "clinic",
            "order": "asc",
            "limit": 1,
        }
    )
    assert compare_analytics(asked) == ([], None)
    sql = copy.deepcopy(asked)
    sql["output"]["sql"] = sql["output"]["sql"].replace("ASC", "DESC")
    assert compare_analytics(sql) == (["sql"], None)
    order = copy.deepcopy(asked)
    order["output"]["parameters"] = dict(reversed(list(order["output"]["parameters"].items())))
    assert compare_analytics(order) == (["parameters"], None)
    window = copy.deepcopy(asked)
    window["output"]["window"]["label"]["timezone"] = "UTC"
    assert compare_analytics(window) == (["compiled"], None)
    refused = _as_json(
        {
            "input": {**asked["input"], "plan": {**asked["input"]["plan"], "metric": "nothing"}},
            "output": {"error": {"status": 400, "message": "nothing is not an approved metric."}},
        }
    )
    assert compare_analytics(refused) == ([], None)
    refused["output"]["error"]["message"] = "no"
    assert compare_analytics(refused) == (["error"], None)


def test_a_wording_names_its_text_or_the_rest() -> None:
    plan = {
        "mappingSetId": "ms_clinic",
        "metric": "visits",
        "filters": [],
        "time": {"preset": "all_time"},
        "groupBy": "clinic",
    }
    compiled = compile_plan(plan, CLINIC, NOW)
    result = {
        "columns": ["group_value", "value"],
        "rows": [[f"Clinic {at}", at * 1.005] for at in range(12)],
        "truncated": True,
        "sql": compiled["sql"],
    }
    asked = _as_json(
        {
            "input": {
                "kind": "render",
                "question": "visits by clinic",
                "plan": plan,
                "catalog": CLINIC,
                "compiled": compiled,
                "result": result,
                "ignored": ["banana"],
                "interpreted": None,
            },
            "output": render("visits by clinic", plan, CLINIC, compiled, result, ["banana"]),
        }
    )
    assert "and 2 more" in asked["output"]["text"] and "1.01" in asked["output"]["text"]
    assert compare_analytics(asked) == ([], None)
    text = copy.deepcopy(asked)
    text["output"]["text"] = text["output"]["text"].replace("1.01", "1")
    assert compare_analytics(text) == (["text"], None)
    rows = copy.deepcopy(asked)
    rows["output"]["rows"].pop()
    assert compare_analytics(rows) == (["answer"], None)


def test_what_the_port_cannot_know_is_skipped() -> None:
    offset = _recorded_plan("visits in the last 3 days", "deterministic", [])
    offset["input"]["timezone"] = "+05:30"
    offset["input"]["catalogs"] = [
        {
            **CLINIC,
            "definition": {**CLINIC["definition"], "objects": [{**CLINIC["definition"]["objects"][0], "time": None}]},
        }
    ]
    assert compare_analytics(offset) == ([], "zone")
    zoned = _recorded_plan("visits in the last 3 days", "deterministic", [])
    assert compare_analytics(zoned, zone_rules_match=False) == ([], "zone")
    assert compare_analytics(zoned) == ([], None)
    berlin = catalogs()[2]
    far = {
        "input": {
            "kind": "compile",
            "plan": {
                "mappingSetId": "ms_berlin",
                "metric": "visits",
                "filters": [],
                "time": {"from": "9999-12-31", "to": "9999-12-31"},
            },
            "catalog": berlin,
            "now": NOW,
            "maxRows": 200,
        },
        "output": {},
    }
    assert compare_analytics(far) == ([], "domain")


@pytest.mark.parametrize(
    "broken",
    [
        {"input": [], "output": {}},
        {"input": {"kind": "plan"}, "output": {}},
        {"input": {"kind": "other"}, "output": {}},
        {"input": {"kind": "compile"}, "output": {}},
        {"input": {"kind": "render", "question": "x"}, "output": {}},
        {"input": {"kind": "plan", "question": "x", "catalogs": [], "calls": [{"kind": "rank"}]}, "output": {}},
    ],
)
def test_a_comparison_the_server_would_not_send_is_refused(broken: dict[str, Any]) -> None:
    with pytest.raises(MalformedShadow):
        compare_analytics(broken)


def test_the_endpoint_compares_analytics_off_the_event_loop_in_its_own_slots(monkeypatch: pytest.MonkeyPatch) -> None:
    endpoint = ShadowEndpoint()
    body = json.dumps(_recorded_plan("visits in the last 3 days", "deterministic", [])).encode()
    assert _call(endpoint, "analytics", body) == (200, {"match": True, "differs": []})
    with monkeypatch.context() as patched:
        patched.setattr(
            shadow_module.analytics_replay, "compare_plan", lambda *_: (_ for _ in ()).throw(IndexError("a bug"))
        )
        assert _call(endpoint, "analytics", body) == (200, {"match": False, "differs": ["raised"]})
    assert _call(endpoint, "analytics", json.dumps({"input": {"kind": "plan"}, "output": {}}).encode())[0] == 400
    endpoint.zone_rules = ("2020a", "60.1")
    assert _call(endpoint, "analytics", body) == (200, {"match": True, "differs": [], "skipped": "zone"})
    endpoint.zone_rules = shadow_module.ZONE_RULES
    taken = [endpoint._analysing.acquire(blocking=False) for _ in range(ANALYTICS_AT_ONCE)]  # pyright: ignore[reportPrivateUsage]
    try:
        assert all(taken)
        assert _call(endpoint, "analytics", body) == (503, {"error": "busy"})
    finally:
        for _ in taken:
            endpoint._analysing.release()  # pyright: ignore[reportPrivateUsage]
    assert _call(endpoint, "analytics", body, gone=True) == (503, {"error": "the server stopped waiting"})
    assert endpoint.counts["analytics"] == {"compared": 2, "differed": 1}


def test_the_port_changes_case_with_nodes_tables() -> None:
    # U+A7CB and U+10D50 are capitals from Unicode 16 on; Python 3.13's own tables (15.1) leave them as they are.
    assert "\ua7cb".lower() == "\ua7cb"
    assert normalize("\ua7cbam \U00010d50") == "\u0264am \U00010d70"
    assert column_of({"columns": [{"name": "\ua7cbzone"}]}, "\u0264ZONE") == {"name": "\ua7cbzone"}
    assert sql_object_key("[\ua7cbS].T") == "\u0264s.t"
