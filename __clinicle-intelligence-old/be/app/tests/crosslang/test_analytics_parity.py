"""The agent platform's analytics engine (Slice 5 step b): Node's own pipeline (analytics_driver.ts) against the Python
port (clinicle_app/analytics), compared as the `analytics` shadow compares them (shadow.py `compare_analytics`).

Node runs every case of analytics_corpus.py through createAnalytics' own `plan`, compilePlan and `render` with the
`analytics` shadow on, and a test hook keeps what analytics-shadow.ts shows: each planning with every model, search
and suggestion call it made (each local-model attempt ollama.ts sent, with the reply's content), each compiled plan,
each answer's wording. compare_analytics replays each through the port and must find no part that differs: the same
calls in the same order, every prompt, schema and retry turn byte for byte, the same outcome or error, the same
statement and parameters in order, the same answer. Each case also ran with no shadow: its result and every request
its model and index were sent are the same. The function-level checks compare JSON.parse's error messages, the
answer's two number formats and the model's reply schema (zod's issues and toJSONSchema) with Node's own.
"""

from __future__ import annotations

import json
import os
import subprocess
import tempfile
from collections import Counter
from concurrent.futures import ProcessPoolExecutor
from pathlib import Path
from typing import Any, cast

import pytest

from clinicle_app.analytics import zod
from clinicle_app.analytics.numbers import format_number, format_percent
from clinicle_app.analytics.planner import llm_plan_json_schema, llm_plan_schema
from clinicle_app.core.jscompat import js_json_dumps, js_json_loads
from clinicle_app.core.jsjson import json_parse_error
from clinicle_app.shadow import compare_analytics

from ..contract.launcher import node_24
from .analytics_corpus import DST_ZONES, FOLDED, request

pytestmark = pytest.mark.crosslang

DRIVER = Path(__file__).with_name("analytics_driver.ts")
WORKERS = max(1, min(10, (os.cpu_count() or 2) - 2))
PLANS_MIN = 3_000
COMPILES_MIN = 2_000
RENDERS_MIN = 2_000
# The reasons a comparison may be skipped: a zone the rules Node wrote do not hold ("+05:30"), an instant or a
# date outside them (0050-01-01, 9999-12-31 in a UTC column).
SKIPPABLE = {"zone", "domain"}


def _compared(shown: list[str]) -> list[dict[str, Any]]:
    """One worker's share: each comparison through compare_analytics, with what it was of."""
    found: list[dict[str, Any]] = []
    for raw in shown:
        asked = cast(dict[str, Any], js_json_loads(raw))
        fields, output = asked["input"], asked["output"]
        result: dict[str, Any] = {"kind": fields["kind"]}
        try:
            result["differs"], result["skipped"] = compare_analytics(asked)
        except Exception as error:
            result["differs"], result["skipped"] = [f"threw {type(error).__name__}: {error}"], None
        if fields["kind"] == "plan":
            result["outcome"] = "error" if "error" in output else f"{output['status']}:{output.get('planner', '')}"
            result["similarity"] = output.get("similarity")
            result["interpreted"] = bool(output.get("interpreted"))
            result["calls"] = [
                f"{call['kind']}:{len(call.get('exchanges') or [])}:{'error' if call.get('error') else ''}"
                for call in fields["calls"]
            ]
        elif fields["kind"] == "compile":
            result["shape"] = "error" if "error" in output else output["shape"]
            result["catalog"] = fields["catalog"]["mappingSetId"]
            result["transition"] = fields["plan"]["metric"] in ("completed_lifts", "latches_lifted", "drops")
        else:
            result["shape"] = fields["compiled"]["shape"]
            result["rows"] = len(fields["result"]["rows"])
        if result["differs"]:
            result["question"] = fields.get("question")
            result["raw"] = raw[:4000]
        found.append(result)
    return found


@pytest.fixture(scope="module")
def corpus() -> dict[str, Any]:
    return request()


@pytest.fixture(scope="module")
def node(corpus: dict[str, Any]) -> dict[str, Any]:
    node_binary, reason = node_24()
    if node_binary is None:
        pytest.skip(reason)
    with tempfile.TemporaryDirectory(prefix="omb-analytics-") as home:
        env = {"HOME": home, "OMB_DATA_DIR": home, "PATH": str(Path(node_binary).parent)}
        if "TZ" in os.environ:
            env["TZ"] = os.environ["TZ"]
        folder = Path(home)
        (folder / "request.json").write_text(json.dumps(corpus, ensure_ascii=True), "ascii")
        with (
            (folder / "request.json").open("rb") as stdin,
            (folder / "out").open("wb") as stdout,
            (folder / "err").open("wb") as stderr,
        ):
            process = subprocess.Popen(
                [node_binary, "--experimental-strip-types", "--no-warnings", str(DRIVER)],
                stdin=stdin, stdout=stdout, stderr=stderr, env=env, cwd=DRIVER.parent,
            )  # fmt: skip
            try:
                returncode = process.wait(timeout=1500)
            finally:
                if process.poll() is None:
                    process.kill()
                    process.wait()
        assert returncode == 0, (folder / "err").read_text("utf-8")[-3000:]
        return cast(dict[str, Any], json.loads((folder / "out").read_text("utf-8")))


@pytest.fixture(scope="module")
def compared(node: dict[str, Any]) -> list[dict[str, Any]]:
    shown = [raw for case in node["cases"] for raw in case["shows"]]
    shares = [shown[at::WORKERS] for at in range(WORKERS)]
    with ProcessPoolExecutor(WORKERS) as pool:
        return [result for share in pool.map(_compared, shares) for result in share]


def test_every_case_runs_the_same_with_the_shadow_off(corpus: dict[str, Any], node: dict[str, Any]) -> None:
    assert len(node["cases"]) == len(corpus["cases"])
    different = [index for index, case in enumerate(node["cases"]) if not case["same"]]
    assert different == [], f"{len(different)} cases differ with the shadow off: {different[:10]}"
    assert all(case["offSkips"] == 0 for case in node["cases"])


def test_every_comparison_agrees(compared: list[dict[str, Any]]) -> None:
    differed = [result for result in compared if result["differs"]]
    assert not differed, f"{len(differed)} of {len(compared)} differ; first: {differed[:3]}"
    skipped = Counter(result["skipped"] for result in compared if result["skipped"])
    assert set(skipped) <= SKIPPABLE, skipped
    kinds = Counter(result["kind"] for result in compared if not result["skipped"])
    assert kinds["plan"] >= PLANS_MIN, kinds
    assert kinds["compile"] >= COMPILES_MIN, kinds
    assert kinds["render"] >= RENDERS_MIN, kinds


def test_the_corpus_reaches_every_path(compared: list[dict[str, Any]]) -> None:
    """What the comparisons above covered: every planner and outcome, the model's retry and its failure, the search
    index's reads and choices, every compiled shape, transitions, and answers past ten rows."""
    plans = [result for result in compared if result["kind"] == "plan" and not result["skipped"]]
    outcomes = Counter(result["outcome"] for result in plans)
    for outcome in (
        "planned:deterministic",
        "planned:ollama",
        "planned:follow-up",
        "planned:example",
        "planned:retrieval",
        "clarify:",
        "unsupported:",
        "error",
    ):
        assert outcomes[outcome] >= 25, outcomes
    calls = Counter(call for result in plans for call in result["calls"])
    assert (
        calls["model:0:"] >= 50
        and calls["model:1:"] >= 200
        and calls["model:2:"] >= 100
        and calls["model:2:error"] >= 200
    ), calls
    assert calls["search:0:"] >= 500 and calls["suggest:0:"] >= 100, calls
    assert sum(result["interpreted"] for result in plans) >= 40
    assert Counter(result["similarity"] for result in plans if result["outcome"] == "clarify:")["used"] >= 50
    compiles = [result for result in compared if result["kind"] == "compile" and not result["skipped"]]
    shapes = Counter(result["shape"] for result in compiles)
    assert all(shapes[shape] >= 100 for shape in ("value", "ratio", "breakdown", "series")), shapes
    assert sum(result["transition"] for result in compiles) >= 100
    renders = [result for result in compared if result["kind"] == "render" and not result["skipped"]]
    assert sum(result["rows"] > 10 for result in renders) >= 100
    # Every clock change of the zones that change at midnight or by part of an hour, from a catalog stored in UTC.
    changes = Counter(
        result["catalog"]
        for result in compiles
        if result["catalog"].startswith("ms_dst") and result["shape"] != "error"
    )
    assert len(changes) == len(DST_ZONES) and min(changes.values()) >= 20, changes


def test_a_held_value_folded_or_past_what_is_printed_is_never_shown(
    corpus: dict[str, Any], node: dict[str, Any]
) -> None:
    held = [(case, shown) for case, shown in zip(corpus["cases"], node["cases"], strict=True) if case.get("held")]
    assert Counter(case["heldIn"] for case, _ in held) == {
        "question": len(FOLDED),
        "reply": 2,
        "feedback": 1,
        "rows": 5,
    }
    for case, shown in held:
        assert any(skip == "analytics:held" for skip in shown["skips"]), case["question"]
        for raw in shown["shows"]:
            assert all(value.lower() not in raw.lower() for value in case["held"])
            # The question holds the value folded (upper case, camelCase, a plural): it is never shown at all.
            if case["heldIn"] == "question":
                assert case["question"] not in raw


def test_json_parse_messages_are_v8s(corpus: dict[str, Any], node: dict[str, Any]) -> None:
    texts, theirs = corpus["functions"]["json"], node["functions"]["json"]
    assert len(texts) == len(theirs) >= 4_000
    differed = [
        (text, mine, node_says)
        for text, node_says in zip(texts, theirs, strict=True)
        if (mine := json_parse_error(text)) != node_says
    ]
    assert not differed, differed[:5]
    assert sum(message is not None for message in theirs) >= 3_000


def test_the_answer_formats_numbers_as_intl_does(corpus: dict[str, Any], node: dict[str, Any]) -> None:
    numbers, theirs = corpus["functions"]["numbers"], node["functions"]["numbers"]
    differed = [(value, [format_number(value), format_percent(value)], node_says) for value, node_says in zip(numbers, theirs, strict=True)
                if [format_number(value), format_percent(value)] != node_says]  # fmt: skip
    assert not differed, differed[:5]


def test_the_reply_schema_is_zods(corpus: dict[str, Any], node: dict[str, Any]) -> None:
    for asked, theirs in zip(corpus["functions"]["replies"], node["functions"]["replies"], strict=True):
        metrics, values, columns = asked["ids"]
        assert js_json_dumps(llm_plan_json_schema(metrics, values, columns)) == theirs["schema"]
        parsed = zod.safe_parse(llm_plan_schema(metrics, values, columns), asked["value"])
        if parsed.issues:
            assert js_json_dumps(zod.issues_json(parsed), indent=2) == theirs.get("error"), asked
        else:
            assert js_json_dumps(parsed.value) == theirs.get("value"), asked


def test_a_comparison_names_what_differs(node: dict[str, Any]) -> None:
    """A changed outcome, prompt, statement or text is reported by part, so a parity of zero means something."""
    by_kind: dict[str, dict[str, Any]] = {}
    for case in node["cases"]:
        for raw in case["shows"]:
            asked = cast(dict[str, Any], js_json_loads(raw))
            fields = asked["input"]
            if fields["kind"] == "plan" and any(
                call["kind"] == "model" and call.get("exchanges") for call in fields["calls"]
            ):
                by_kind.setdefault("plan", asked)
            elif fields["kind"] in ("compile", "render") and "error" not in asked["output"]:
                by_kind.setdefault(fields["kind"], asked)
    plan = by_kind["plan"]
    model_call = next(call for call in plan["input"]["calls"] if call["kind"] == "model" and call.get("exchanges"))
    model_call["user"] += " "
    assert "prompts" in compare_analytics(plan)[0]
    compiled = by_kind["compile"]
    compiled["output"]["sql"] += " "
    assert compare_analytics(compiled)[0] == ["sql"]
    rendered = by_kind["render"]
    rendered["output"]["text"] += "!"
    assert compare_analytics(rendered)[0] == ["text"]
