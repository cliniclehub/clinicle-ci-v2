"""The Python chief router against the Node server's own (router_driver.ts): every decision, every prompt it sends the
model and every token budget, byte for byte, for hand-written and seeded random routed questions, and the token, clause,
decision, privacy and CJK functions it is built on over the same texts.

The cases are synthetic: fifteen teammates in English, Arabic, Spanish and Japanese (one with a de-identifiable
passage, one with an identifier in its description), questions that name one, several or none of their subjects,
lists with a lead-in, compound and follow-up questions, words no teammate uses (a general English vocabulary), history,
rules, learned priors and notes. Each case's model is
scripted (`reply`, the driver's twin): a schedule of replies, valid and not, or a pick by name, so tournaments,
rotations, retries and the invalid-reply error all run. The routes run in one order in one router on both sides, so
the documents' token index (kept per process, as Node keeps it) also evicts and goes stale alike.
"""

from __future__ import annotations

import json
import os
import subprocess
import tempfile
from pathlib import Path
from typing import Any, cast

import pytest

from clinicle_app.chiefrouter.clauses import list_items
from clinicle_app.chiefrouter.decision import looks_like_question, planned_handoffs
from clinicle_app.chiefrouter.router import InvalidKnowledgeReply, Router, RouteRequest, habits_from
from clinicle_app.chiefrouter.tokens import (
    normalize_routing_question,
    question_parts,
    routing_terms,
    search_key,
    search_terms,
    stem,
    stems,
    terms,
)
from clinicle_app.core import jsmath
from clinicle_app.core.cjk import cjk_token_parts, has_cjk
from clinicle_app.core.jscompat import js_json_dumps, utf16_key
from clinicle_app.knowledgebase.privacy import knowledge_model_text, searchable_text

from ..contract.launcher import node_24
from .router_corpus import (
    BOTS,
    EDGE_DECISIONS,
    PINNED_DECISIONS,
    QUESTIONS,
    TEXT_FUZZ,
    VOCABULARY_TEXTS,
    Row,
    reply,
    routes,
)

pytestmark = pytest.mark.crosslang

DRIVER = Path(__file__).with_name("router_driver.ts")


@pytest.fixture(scope="module")
def corpus() -> Row:
    routed = routes()
    texts = list(dict.fromkeys(
        QUESTIONS + TEXT_FUZZ + VOCABULARY_TEXTS + [route["question"] for route in routed[:3_000]]
        + [text for bot in BOTS for text in (bot[1], bot[2], *bot[3], *(p for _, ps in bot[4] for p in ps))]
    ))  # fmt: skip
    logs = [*jsmath.LOG_PROBES, *(n / s for n in range(2, 65) for s in range(1, n + 1)), *map(float, range(2, 65))]
    return {"routes": routed, "texts": texts, "logs": logs}


@pytest.fixture(scope="module")
def node_answers(corpus: Row) -> Row:
    node, reason = node_24()
    if node is None:
        pytest.skip(reason)
    with tempfile.TemporaryDirectory(prefix="omb-router-home-") as home:
        env = {"HOME": home, "OMB_DATA_DIR": home, "PATH": str(Path(node).parent)}
        if "TZ" in os.environ:
            env["TZ"] = os.environ["TZ"]
        result = subprocess.run(
            [node, "--experimental-strip-types", "--no-warnings", str(DRIVER)],
            input=json.dumps(corpus, ensure_ascii=True),
            capture_output=True, text=True, env=env, cwd=DRIVER.parent, timeout=900, check=False,
        )  # fmt: skip
    assert result.returncode == 0, result.stderr[-3000:]
    return cast(Row, json.loads(result.stdout))


@pytest.fixture(scope="module")
def python_routes(corpus: Row) -> list[Row]:
    router = Router()  # one, as the server has one: its document index lives across the routes
    answers: list[Row] = []
    for route in corpus["routes"]:
        prompts: list[list[object]] = []

        def generate(
            prompt: str, max_output_tokens: int, route: Row = route, prompts: list[list[object]] = prompts
        ) -> str:
            prompts.append([prompt, max_output_tokens])
            return reply(route["policy"], prompt, len(prompts) - 1)

        request = RouteRequest(
            question=route["question"], candidates=route["candidates"], history=route["history"], generate=generate,
            habits=habits_from(route.get("habits")), notes=route.get("notes", ""),
        )  # fmt: skip
        decision: Row | None = None
        try:
            decision = router.route(request)
            shown = cast(str, js_json_dumps(decision))
        except InvalidKnowledgeReply:
            shown = "InvalidKnowledgeReply"
        handoffs = None if decision is None else js_json_dumps(planned_handoffs(decision, route["question"]))
        answers.append({"prompts": prompts, "decision": shown, "handoffs": handoffs})
    return answers


def _report(name: str, wrong: list[int], total: int, show: Any) -> str:
    lines = [f"{len(wrong)} of {total} {name} differ"]
    for index in wrong[:5]:
        lines.append(show(index))
    return "\n".join(lines)


def test_every_routed_question_is_decided_alike(corpus: Row, node_answers: Row, python_routes: list[Row]) -> None:
    node, python = node_answers["routes"], python_routes
    wrong = [
        index
        for index, (left, right) in enumerate(zip(node, python, strict=True))
        if left["decision"] != right["decision"]
    ]

    def show(index: int) -> str:
        return (f"- question {corpus['routes'][index]['question']!r}\n  node:   {node[index]['decision']}\n"
                f"  python: {python[index]['decision']}")  # fmt: skip

    assert not wrong, _report("decisions", wrong, len(node), show)
    kinds = {json.loads(one["decision"])["kind"] for one in node if one["decision"].startswith("{")}
    assert kinds == {"single", "parts", "choose", "none"}, kinds
    shown = [one["decision"] for one in node]
    assert "InvalidKnowledgeReply" in shown
    assert not [one for one in shown if one.startswith("threw")], "no case throws anything else"
    for part in ('"followUpTo"', '"rule"', '"clauses"', '"botId":null'):
        assert any(part in one for one in shown), part


def test_the_edge_routes_decide_as_node_does(node_answers: Row, python_routes: list[Row]) -> None:
    edges = len(EDGE_DECISIONS)
    assert [one["decision"] for one in node_answers["routes"][:edges]] == EDGE_DECISIONS
    assert [one["decision"] for one in python_routes[:edges]] == EDGE_DECISIONS


def test_the_pinned_routes_decide_as_node_does(node_answers: Row, python_routes: list[Row]) -> None:
    """A question whose only subject word is "doing", and a compound question routed to a botId of "" (router_corpus.py
    pinned_routes): Node's decisions, asserted on both sides."""
    pinned = slice(len(EDGE_DECISIONS), len(EDGE_DECISIONS) + len(PINNED_DECISIONS))
    assert [one["decision"] for one in node_answers["routes"][pinned]] == PINNED_DECISIONS
    assert [one["decision"] for one in python_routes[pinned]] == PINNED_DECISIONS


def test_every_prompt_and_token_budget_is_the_servers(corpus: Row, node_answers: Row, python_routes: list[Row]) -> None:
    node, python = node_answers["routes"], python_routes
    wrong = [
        index
        for index, (left, right) in enumerate(zip(node, python, strict=True))
        if left["prompts"] != right["prompts"]
    ]

    def show(index: int) -> str:
        theirs, ours = node[index]["prompts"], python[index]["prompts"]
        first = next((at for at, (left, right) in enumerate(zip(theirs, ours, strict=False)) if left != right), None)
        detail = (
            f"{len(theirs)} vs {len(ours)} calls"
            if first is None
            else f"call {first}:\n    node:   {theirs[first]!r}\n    python: {ours[first]!r}"
        )
        return f"- question {corpus['routes'][index]['question']!r}: {detail}"

    assert not wrong, _report("prompt sequences", wrong, len(node), show)
    calls = [len(one["prompts"]) for one in node]
    assert max(calls) >= 4 and sum(calls) > len(calls), "tournaments, rotations and retries all ran"


def test_every_decision_is_handed_off_alike(node_answers: Row, python_routes: list[Row]) -> None:
    node, python = node_answers["routes"], python_routes
    wrong = [
        index
        for index, (left, right) in enumerate(zip(node, python, strict=True))
        if left["handoffs"] != right["handoffs"]
    ]
    assert not wrong, _report(
        "hand-off plans", wrong, len(node), lambda i: f"- {node[i]['handoffs']}\n  {python[i]['handoffs']}"
    )
    assert any('"briefs"' in (one["handoffs"] or "") for one in node)


def _text_answer(text: str) -> str:
    words = terms(text)
    lead, items = list_items(text)
    return cast(str, js_json_dumps({
        "terms": words, "searchKeys": [search_key(word) for word in words], "stems": [stem(word) for word in words],
        "searchTerms": search_terms(text), "stemSet": sorted(stems(text), key=utf16_key), "routingTerms": routing_terms(text),
        "normalized": normalize_routing_question(text), "parts": question_parts(text), "model": knowledge_model_text(text),
        "searchable": searchable_text(text), "plain": searchable_text(text, False), "list": {"lead": lead, "items": items},
        "question": looks_like_question(text), "cjk": has_cjk(text),
        "cjkParts": [dict(zip(("other", "bigrams"), cjk_token_parts(term), strict=True)) for term in search_terms(text)],
    }))  # fmt: skip


def test_the_text_functions_answer_alike(corpus: Row, node_answers: Row) -> None:
    texts, node = corpus["texts"], node_answers["texts"]
    python = [_text_answer(text) for text in texts]
    wrong = [index for index, (left, right) in enumerate(zip(node, python, strict=True)) if left != right]

    def show(index: int) -> str:
        theirs, ours = json.loads(node[index]), json.loads(python[index])
        fields = [name for name in theirs if theirs[name] != ours.get(name)]
        return f"- {texts[index]!r}: " + "; ".join(
            f"{name}: node {theirs[name]!r}, python {ours.get(name)!r}" for name in fields
        )

    assert not wrong, _report("texts", wrong, len(texts), show)
    assert len(texts) > 1_000


def test_math_log_is_nodes_and_the_probes_pick_the_variant_in_use(corpus: Row, node_answers: Row) -> None:
    logs = cast(list[float], corpus["logs"])
    wrong = [x for x, theirs in zip(logs, node_answers["logs"], strict=True) if jsmath.js_math_log(x) != theirs]
    assert not wrong, f"{len(wrong)} of {len(logs)} logarithms differ, first {wrong[:5]}"
    pairs = list(zip(jsmath.LOG_PROBES, node_answers["logs"][: len(jsmath.LOG_PROBES)], strict=True))
    in_use = jsmath.log_variant()
    assert jsmath.calibrate(pairs) == in_use
    assert [name for name, log in jsmath.VARIANTS.items() if all(log(x) == y for x, y in pairs)] == [in_use], (
        "the probes tell the variants apart"
    )
