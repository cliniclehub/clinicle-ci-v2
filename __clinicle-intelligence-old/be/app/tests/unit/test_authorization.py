"""The two rules of a host about one item (authorization.ts `denied` and `granted`): a person's untick refuses a
knowledge space, mapping set or API tool before its audience is looked at, and a clinic role's grant adds a space or
mapping set to what the audience allows."""

from __future__ import annotations

from typing import Any

import pytest

from clinicle_app.agentplatform.authorization import Authorizer

from .test_grants_shadow import ALICE, _config, _World  # pyright: ignore[reportPrivateUsage]

ITEMS = (("knowledgeSpaces", "knowledge-space", "ks_1"), ("mappingSets", "mapping-set", "ms_1"),
         ("tools", "api-tool", "tool_1"))  # fmt: skip
REMOVED = {"allowed": False, "reason": "Removed for this person."}


class _Items(_World):
    """One bot with one item of each kind; `audience` is the knowledge space's and the mapping set's."""

    has_denied = True
    has_granted = True

    def __init__(self, *, everyone: bool, unticked: object = False, held: object = False) -> None:
        super().__init__()
        self.audience = {"everyone": everyone, "teams": [], "people": []}
        self.unticked, self.held = unticked, held
        config = _config()
        caps = config["capabilities"]
        caps["rag"].update(enabled=True, knowledgeSpaceIds=["ks_1"])
        caps["sqlKnowledge"] = {"enabled": True, "mappingSetIds": ["ms_1"]}
        caps["taskExecution"] = {"enabled": True, "toolIds": ["tool_1"]}
        self.configs = {"bot_1": config}

    def space(self, space_id: Any) -> Any:
        return {"name": "Guides", "archived": False, "audience": self.audience}

    def approved_mapping_set(self, set_id: Any) -> Any:
        return {"name": "Delivery", "connectorId": "conn_1", "audience": self.audience, "definition": {"objects": []}}

    def tool(self, tool_id: Any) -> Any:
        return {"name": "Follow up", "disabled": False}

    def denied(self, principal: Any, kind: str, item_id: Any) -> Any:
        return self._kept("denied", [kind, item_id], self.unticked)

    def granted(self, principal: Any, kind: str, item_id: Any) -> Any:
        return self._kept("granted", [kind, item_id], self.held)


def _decided(world: _Items) -> tuple[dict[str, Any], dict[str, Any]]:
    answer: Any = Authorizer(world).evaluate(ALICE, "bot_1")
    decisions = {part: answer["view"][part][0]["decision"] for part, _kind, _id in ITEMS}
    return decisions, answer["grants"]


@pytest.mark.parametrize("held", [False, True])
def test_an_untick_refuses_an_item_its_audience_and_a_role_allow(held: bool) -> None:
    world = _Items(everyone=True, unticked=True, held=held)
    decisions, grants = _decided(world)
    assert decisions == {part: REMOVED for part, _kind, _id in ITEMS}
    assert (grants["spaces"], grants["mappingSets"], grants["tools"]) == ([], [], [])
    asked = [call["args"] for call in world.calls if call["source"] == "denied"]
    assert asked == [[kind, item] for _part, kind, item in ITEMS]
    assert not [call for call in world.calls if call["source"] == "granted"]


def test_a_role_s_grant_adds_to_an_item_s_audience() -> None:
    decisions, grants = _decided(_Items(everyone=False, held=True))
    assert decisions["knowledgeSpaces"] == decisions["mappingSets"] == {"allowed": True}
    assert (grants["spaces"], grants["mappingSets"]) == (["ks_1"], ["ms_1"])


@pytest.mark.parametrize("held", [False, 1, "yes", None])
def test_only_a_grant_that_is_true_itself_adds_to_an_audience(held: object) -> None:
    decisions, grants = _decided(_Items(everyone=False, held=held))
    assert not decisions["knowledgeSpaces"]["allowed"] and not decisions["mappingSets"]["allowed"]
    assert (grants["spaces"], grants["mappingSets"]) == ([], [])


def test_a_role_is_asked_only_where_the_audience_leaves_the_person_out() -> None:
    world = _Items(everyone=True, held=True)
    assert _decided(world)[1]["spaces"] == ["ks_1"]
    assert not [call for call in world.calls if call["source"] == "granted"]
    assert Authorizer(world).through_role(ALICE, ["ms_1"]) is False


def test_through_role_names_a_set_held_only_by_a_role_s_grant() -> None:
    assert Authorizer(_Items(everyone=False, held=True)).through_role(ALICE, ["ms_1"]) is True
    assert Authorizer(_Items(everyone=False)).through_role(ALICE, ["ms_1"]) is False
    assert Authorizer(_Items(everyone=False, held=True)).through_role(ALICE, []) is False


def test_a_host_without_the_rules_is_not_asked_them() -> None:
    world = _Items(everyone=False, unticked=True, held=True)
    world.has_denied = world.has_granted = False
    decisions, _grants = _decided(world)
    assert decisions["knowledgeSpaces"]["reason"] == "This person is not granted this knowledge space."
    assert decisions["tools"]["allowed"]
    assert not [call for call in world.calls if call["source"] in ("denied", "granted")]
