"""Room mention resolution, queue shape, and responder decisions."""

from uuid import uuid4

from app.v1.conversations.room_routing import (
    RoomMember,
    build_queue,
    decide_responders,
    parse_mention_names,
    resolve_mentions,
)


def _members(*names: str):
    return [RoomMember(id=uuid4(), name=name) for name in names]


def test_parse_and_resolve_mentions():
    ada, ben = _members("Ada", "Ben")
    text = "Hey @Ada and @Ben — please review."
    assert parse_mention_names(text) == ["Ada", "Ben"]
    assert resolve_mentions(text, [ada, ben]) == [ada.id, ben.id]


def test_mention_prefers_longer_name():
    ada, ada_l = (
        RoomMember(id=uuid4(), name="Ada"),
        RoomMember(id=uuid4(), name="Ada Lovelace"),
    )
    assert resolve_mentions("Ask @Ada Lovelace", [ada, ada_l]) == [ada_l.id]


def test_build_queue_marks_first_running():
    a, b = uuid4(), uuid4()
    queue = build_queue([a, b])
    assert queue[0]["state"] == "running"
    assert queue[1]["state"] == "queued"
    assert queue[1]["waitingForAgentId"] == str(a)
    assert queue[1]["position"] == 2


def test_direct_mode_uses_primary():
    primary = uuid4()
    decision = decide_responders(
        mode="direct",
        routing_mode="mention",
        primary_agent_id=primary,
        participant_ids=[primary],
        members=[RoomMember(id=primary, name="Solo")],
        message_text="hello",
    )
    assert decision.agent_ids == [primary]
    assert decision.reason == "primary"


def test_room_mention_routes_to_named_member():
    ada, ben = _members("Ada", "Ben")
    decision = decide_responders(
        mode="room",
        routing_mode="round_robin",
        primary_agent_id=ada.id,
        participant_ids=[ada.id, ben.id],
        members=[ada, ben],
        message_text="@Ben take this",
    )
    assert decision.agent_ids == [ben.id]
    assert decision.reason == "mention"


def test_round_robin_advances_with_cursor():
    ada, ben = _members("Ada", "Ben")
    first = decide_responders(
        mode="room",
        routing_mode="round_robin",
        primary_agent_id=ada.id,
        participant_ids=[ada.id, ben.id],
        members=[ada, ben],
        message_text="anyone",
        turn_cursor=0,
    )
    second = decide_responders(
        mode="room",
        routing_mode="round_robin",
        primary_agent_id=ada.id,
        participant_ids=[ada.id, ben.id],
        members=[ada, ben],
        message_text="anyone",
        turn_cursor=1,
    )
    assert first.agent_ids == [ada.id]
    assert second.agent_ids == [ben.id]
    assert first.reason == "round_robin"


def test_all_routing_returns_everyone():
    ada, ben = _members("Ada", "Ben")
    decision = decide_responders(
        mode="room",
        routing_mode="all",
        primary_agent_id=ada.id,
        participant_ids=[ada.id, ben.id],
        members=[ada, ben],
        message_text="sync please",
    )
    assert decision.agent_ids == [ada.id, ben.id]
    assert decision.reason == "all"


def test_explicit_targets_win():
    ada, ben = _members("Ada", "Ben")
    decision = decide_responders(
        mode="room",
        routing_mode="all",
        primary_agent_id=ada.id,
        participant_ids=[ada.id, ben.id],
        members=[ada, ben],
        message_text="@Ada",
        explicit_targets=[ben.id],
    )
    assert decision.agent_ids == [ben.id]
    assert decision.reason == "explicit"
