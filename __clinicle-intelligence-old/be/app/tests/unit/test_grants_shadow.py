"""The `grants` shadow's comparison (Slice 5 step c): a decision, view, hash or fingerprint recomputed from the reads
the server showed matches, a changed one names its part, a read the port makes that the server did not is "calls",
an order that needs a collation this app does not have is skipped, and the endpoint runs it off the event loop in its
own slots. Parity with Node itself is tests/crosslang/test_grants_parity.py's; the collation's is
test_collation_parity.py's."""

from __future__ import annotations

import copy
import json
from collections.abc import Iterator
from typing import Any, cast

import pytest

from clinicle_app.agentplatform import access_map, discovery, registry
from clinicle_app.agentplatform.authorization import Authorizer
from clinicle_app.core import jscollate, nodetables
from clinicle_app.core.jscompat import UNDEFINED, js_json_dumps, js_json_loads
from clinicle_app.shadow import GRANTS_AT_ONCE, GRANTS_LARGE_BYTES, MalformedShadow, ShadowEndpoint, compare_grants

from .test_shadow import _call  # pyright: ignore[reportPrivateUsage]

WS = "ws_a"
ALICE = {"workspaceId": WS, "kind": "person", "id": "p_alice", "email": "alice@clinic.test", "admin": False}


@pytest.fixture(autouse=True)
def node_collation() -> Iterator[None]:
    opened = jscollate.open_collation(nodetables.ICU, "en-US")
    if opened is None:
        pytest.skip(f"no ICU {nodetables.ICU} library here")
    jscollate.use(opened)
    yield
    jscollate.use(None)


def _config(**changes: Any) -> dict[str, Any]:
    off = {"enabled": False}
    config: dict[str, Any] = {
        "schemaVersion": 1,
        "botType": "analytics",
        "orchestratorId": None,
        "capabilities": {
            "conversationMemory": {
                "enabled": True,
                "recentMessageLimit": 40,
                "summaryStrategy": "rolling",
                "retentionDays": None,
            },
            "longTermMemory": {**off, "access": "read", "scopes": ["user"], "collections": [], "retentionDays": 365},
            "rag": {**off, "knowledgeSpaceIds": [], "maxResults": 5, "strategy": "hybrid", "citations": "required"},
            "sqlKnowledge": {**off, "mappingSetIds": []},
            "sqlExecution": {
                "enabled": True,
                "connectorId": "conn_1",
                "mappingSetIds": ["ms_1"],
                "allowedObjects": ["[DBO].[Daily]"],
                "access": "read_only",
                "maxRows": 200,
                "timeoutMs": 15000,
            },
            "workflowContext": {**off, "history": "own"},
            "episodicMemory": {**off, "access": "read", "scope": "own", "retentionDays": 180},
            "sharedTaskMemory": {**off, "access": "read"},
            "taskExecution": {**off, "toolIds": []},
            "delegation": {"enabled": True, "agentIds": [], "scope": "accessible"},
        },
        "access": {"everyone": False, "teams": ["team_ops"], "people": []},
    }
    config.update(changes)
    return config


class _World:
    """Sources over plain values, each read kept the first time it is made, as grants-shadow.ts keeps them."""

    has_usable = False
    has_own_only = False
    has_denied = False
    has_granted = False

    def __init__(self) -> None:
        self.workspace_id = WS
        self.calls: list[dict[str, Any]] = []
        self._seen: set[str] = set()
        other = _config(botType="document", access={"everyone": True, "teams": [], "people": []})
        other["capabilities"]["rag"]["enabled"] = True
        self.configs = {"bot_1": _config(), "bot_2": other, "bot_3": other}
        self.names = {"bot_1": "Reports", "bot_2": "a-x", "bot_3": "a_x"}

    def _kept(self, source: str, args: list[Any], answer: Any) -> Any:
        key = cast(str, js_json_dumps([source, args]))
        if key not in self._seen:
            self._seen.add(key)
            self.calls.append({"source": source, "args": args, **({} if answer is UNDEFINED else {"answer": answer})})
        return answer

    def published(self, bot_id: Any) -> Any:
        found = self.configs.get(bot_id)
        return self._kept("published", [bot_id], {"version": 1, "config": found} if found else None)

    def configured_bots(self) -> list[Any]:
        return self._kept("configuredBots", [], list(self.configs))

    def pinned(self, bot_id: Any, version: Any) -> Any:
        return self._kept("pinned", [bot_id, version], self.configs.get(bot_id))

    def bot_name(self, bot_id: Any) -> Any:
        return self._kept("botName", [bot_id], self.names.get(bot_id))

    def teams(self) -> list[Any]:
        return self._kept("teams", [], [{"id": "team_ops", "members": ["alice@clinic.test"]}])

    def space(self, space_id: Any) -> Any:
        return self._kept("space", [space_id], None)

    def approved_mapping_set(self, set_id: Any) -> Any:
        found = {"name": "Delivery", "connectorId": "conn_1", "audience": {"everyone": True, "teams": [], "people": []},
                 "definition": {"objects": [{"name": "dbo.daily"}]}}  # fmt: skip
        return self._kept("approvedMappingSet", [set_id], found)

    def connector(self, connector_id: Any) -> Any:
        return self._kept("connector", [connector_id], {"disabled": False, "hasCredential": True})

    def tool(self, tool_id: Any) -> Any:
        return self._kept("tool", [tool_id], None)

    def usable(self, principal: Any, bot_id: Any) -> Any:
        return True

    def own_only(self) -> Any:
        return False

    def denied(self, principal: Any, kind: str, item_id: Any) -> Any:
        return self._kept("denied", [kind, item_id], False)

    def granted(self, principal: Any, kind: str, item_id: Any) -> Any:
        return self._kept("granted", [kind, item_id], False)


def _as_json(value: object) -> Any:
    return js_json_loads(cast(str, js_json_dumps(value)))


def _evaluation() -> dict[str, Any]:
    world = _World()
    answer = Authorizer(world).evaluate(ALICE, "bot_1")
    shown = {
        "kind": "evaluate",
        "principal": ALICE,
        "botId": "bot_1",
        "workspaceId": WS,
        "usable": False,
        "ownOnly": False,
    }
    return cast(dict[str, Any], _as_json({"input": {**shown, "calls": world.calls}, "output": answer}))


def test_a_decision_recomputed_from_its_reads_matches() -> None:
    case = _evaluation()
    assert compare_grants(case) == ([], None)
    view = case["output"]["view"]
    assert view["sqlObjects"] == ["[DBO].[Daily]"] and [entry["name"] for entry in view["delegates"]] == ["a_x", "a-x"]
    assert [call["source"] for call in case["input"]["calls"]][-2:] == ["botName", "botName"]


def test_a_changed_decision_names_its_part() -> None:
    case = _evaluation()
    changed = copy.deepcopy(case)
    changed["output"]["view"]["person"] = "bob@clinic.test"
    assert compare_grants(changed) == (["view"], None)
    changed = copy.deepcopy(case)
    changed["output"]["grants"]["sql"]["maxRows"] = 201
    assert compare_grants(changed) == (["grants"], None)
    reordered = copy.deepcopy(case)
    calls = reordered["input"]["calls"]
    calls[-1], calls[-2] = calls[-2], calls[-1]
    assert compare_grants(reordered) == (["calls"], None)
    missing = copy.deepcopy(case)
    missing["input"]["calls"] = [call for call in missing["input"]["calls"] if call["source"] != "connector"]
    assert compare_grants(missing) == (["calls"], None)
    asked_more = copy.deepcopy(case)
    asked_more["input"]["calls"].append({"source": "tool", "args": ["tool_1"], "answer": None})
    assert compare_grants(asked_more) == (["calls"], None)


def test_invokable_the_hash_and_the_fingerprint_name_their_parts() -> None:
    world = _World()
    allowed = Authorizer(world).invokable(ALICE, "bot_1")
    shown = {"kind": "invokable", "principal": ALICE, "botId": "bot_1", "workspaceId": WS, "usable": False}
    invokable = _as_json({"input": {**shown, "ownOnly": False, "calls": world.calls}, "output": allowed})
    assert allowed is True and compare_grants(invokable) == ([], None)
    assert compare_grants({**invokable, "output": False}) == (["invokable"], None)
    config = _config()
    hashed = {"input": {"kind": "configHash", "config": config}, "output": registry.config_hash(config)}
    assert compare_grants(hashed) == ([], None)
    assert compare_grants({**hashed, "output": "0" * 64}) == (["hash"], None)
    objects = [
        {
            "name": "dbo.Visits",
            "type": "view",
            "columns": [{"name": "Day", "type": "decimal", "precision": 10, "scale": 2, "nullable": False}],
        }
    ]
    printed = {"input": {"kind": "fingerprint", "objects": objects}, "output": discovery.fingerprint(objects)}
    assert compare_grants(printed) == ([], None)
    assert discovery.column_signature(objects[0]["columns"][0]) == "decimal(10,2) not null"
    assert compare_grants({**printed, "output": "0" * 64}) == (["fingerprint"], None)


def test_a_view_recomputed_from_its_reads_matches_and_a_changed_one_differs() -> None:
    reads: dict[str, Any] = {
        "teams": [{"id": "team_b", "name": "B", "members": ["b@x.test", "a@x.test"], "description": "", "color": None}],
        "bots": [{"id": "x", "name": "ab", "description": ""}, {"id": "bx", "name": "a", "description": ""}],
        "people": [{"email": "a@x.test", "name": "A", "role": "member"}],
        "ranked": [],
        "layout": [{"node_key": "everyone", "x": 1.5, "y": -2}],
    }
    calls = [
        {"source": "teams", "args": [], "answer": reads["teams"]},
        {"source": "bots", "args": [], "answer": reads["bots"]},
    ]
    for bot in ("x", "bx"):
        calls += [
            {"source": "publication", "args": [bot], "answer": None},
            {"source": "config", "args": [bot], "answer": None},
            {"source": "hasDraft", "args": [bot], "answer": False},
        ]
    calls += [{"source": name, "args": [], "answer": reads[name]} for name in ("people", "ranked", "layout")]

    class Reads:
        def __getattr__(self, name: str) -> Any:
            return lambda *args: next(
                call["answer"]
                for call in calls
                if call["source"] == {"has_draft": "hasDraft"}.get(name, name) and call["args"] == list(args)
            )

    view = access_map.view_of(cast(access_map.MapReads, Reads()))
    assert [bot["id"] for bot in view["bots"]] == ["bx", "x"]
    case = _as_json({"input": {"kind": "accessMap", "calls": calls}, "output": view})
    assert compare_grants(case) == ([], None)
    changed = copy.deepcopy(case)
    changed["output"]["revision"] = "0" * 32
    assert compare_grants(changed) == (["view"], None)


def test_an_order_without_nodes_collation_is_skipped_and_one_without_an_order_is_not() -> None:
    case = _evaluation()
    jscollate.use(None)
    assert compare_grants(case) == ([], "collation")
    one_key = {"input": {"kind": "configHash", "config": {"a": 1}}, "output": registry.config_hash({"a": 1})}
    assert compare_grants(one_key) == ([], None)
    with pytest.raises(jscollate.CollationUnavailable):
        registry.canonical({"a": 1, "b": 2})


@pytest.mark.parametrize(
    "broken",
    [
        {"input": None, "output": None},
        {"input": {"kind": "nothing"}, "output": None},
        {"input": {"kind": "evaluate"}, "output": None},
        {"input": {"kind": "evaluate", "calls": [{"source": 1, "args": []}]}, "output": None},
        {"input": {"kind": "fingerprint", "objects": {}}, "output": ""},
    ],
)
def test_a_body_the_server_would_not_send_is_refused(broken: dict[str, Any]) -> None:
    with pytest.raises(MalformedShadow):
        compare_grants(broken)


def test_the_endpoint_compares_counts_skips_and_refuses_as_busy() -> None:
    endpoint = ShadowEndpoint()
    body = json.dumps(_evaluation()).encode()
    assert _call(endpoint, "grants", body) == (200, {"match": True, "differs": []})
    changed = _evaluation()
    changed["output"]["view"]["person"] = "bob@clinic.test"
    assert _call(endpoint, "grants", json.dumps(changed).encode()) == (200, {"match": False, "differs": ["view"]})
    assert endpoint.counts["grants"] == {"compared": 2, "differed": 1}
    assert _call(endpoint, "grants", b'{"input": {"kind": "evaluate"}}')[0] == 400
    jscollate.use(None)
    assert _call(endpoint, "grants", body) == (200, {"match": True, "differs": [], "skipped": "collation"})
    assert endpoint.counts["grants"] == {"compared": 2, "differed": 1}
    taken = [endpoint._granting.acquire(blocking=False) for _ in range(GRANTS_AT_ONCE)]  # pyright: ignore[reportPrivateUsage]
    try:
        assert all(taken) and _call(endpoint, "grants", body) == (503, {"error": "busy"})
    finally:
        for _ in taken:
            endpoint._granting.release()  # pyright: ignore[reportPrivateUsage]
    assert _call(endpoint, "grants", body, auth={"kind": "loopback", "scopes": ["admin"]})[0] == 403
    assert _call(endpoint, "grants", body, internal=False)[0] == 403


def test_a_fault_in_the_port_is_a_difference() -> None:
    case = _evaluation()
    case["input"]["calls"][0]["answer"]["config"]["capabilities"] = None
    assert ShadowEndpoint._grants_one(case) == (["raised"], None)  # pyright: ignore[reportPrivateUsage]


def test_a_large_body_takes_a_slot_of_its_own_and_never_the_small_ones() -> None:
    endpoint = ShadowEndpoint()
    small = json.dumps(_evaluation()).encode()
    large = json.dumps({**_evaluation(), "padding": "x" * GRANTS_LARGE_BYTES}).encode()
    matched = (200, {"match": True, "differs": []})
    taken = [endpoint._granting.acquire(blocking=False) for _ in range(GRANTS_AT_ONCE)]  # pyright: ignore[reportPrivateUsage]
    try:
        assert all(taken) and _call(endpoint, "grants", small) == (503, {"error": "busy"})
        assert _call(endpoint, "grants", large) == matched
    finally:
        for _ in taken:
            endpoint._granting.release()  # pyright: ignore[reportPrivateUsage]
    assert endpoint._granting_large.acquire(blocking=False)  # pyright: ignore[reportPrivateUsage]
    try:
        assert _call(endpoint, "grants", large) == (503, {"error": "busy"})
        assert _call(endpoint, "grants", small) == matched
    finally:
        endpoint._granting_large.release()  # pyright: ignore[reportPrivateUsage]
    assert endpoint.counts["grants"] == {"compared": 2, "differed": 0}
