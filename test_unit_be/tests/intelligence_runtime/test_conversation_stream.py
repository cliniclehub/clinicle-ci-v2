"""ConversationService SSE turn: persistence + event relay (incl. room route)."""

from __future__ import annotations

from types import SimpleNamespace
from unittest.mock import MagicMock, patch
from uuid import uuid4

from app.intelligence_runtime.turn_engine import TurnEvent, TurnResult
from app.v1.conversations.room_routing import RoomRouteDecision, build_queue
from app.v1.conversations.schema import ConversationMessageCreate
from app.v1.conversations.services import ConversationService


def _conversation(**overrides):
    agent_id = overrides.pop("agent_id", uuid4())
    data = dict(
        id=uuid4(),
        title="New conversation",
        agent_id=agent_id,
        knowledge_base_id=None,
        status="active",
        mode="direct",
        participant_agent_ids=[str(agent_id)] if agent_id else [],
        routing_mode="mention",
        turn_cursor=0,
        channel_hook_id=None,
        room_settings={},
    )
    data.update(overrides)
    return SimpleNamespace(**data)


def _result(**overrides):
    data = dict(
        assistant_text="hello",
        citations=[],
        approval_required=False,
        tool_calls=[{"id": "1", "name": "echo", "status": "ok"}],
        provider="stub",
        stubbed=True,
        approval_ids=[],
        steps=1,
        budget_exhausted=False,
    )
    data.update(overrides)
    return TurnResult(**data)


def _fake_engine(events, result):
    def gen():
        for event in events:
            yield event
        return result

    return gen()


def _patches(conversation, engine_gen, decision=None):
    saved = []

    def add(obj):
        if getattr(obj, "id", None) is None:
            obj.id = len(saved) + 1
        saved.append(obj)

    agent_id = conversation.agent_id or uuid4()
    route = decision or RoomRouteDecision(
        agent_ids=[agent_id],
        reason="primary",
        queue=build_queue([agent_id]),
    )
    return saved, add, [
        patch.object(ConversationService, "_get_or_404", return_value=conversation),
        patch.object(ConversationService, "_route", return_value=route),
        patch(
            "app.v1.conversations.services.DataProtectionService.protect_text",
            return_value=SimpleNamespace(text="protected question"),
        ),
        patch("app.v1.conversations.services.TurnEngine.run", return_value=engine_gen),
        patch("app.v1.conversations.services.InsightsService.record_usage"),
        patch("app.v1.conversations.services.InsightsService.record_trace"),
    ]


def test_stream_persists_both_messages_and_relays_events():
    conversation = _conversation()
    result = _result(approval_required=True)
    engine = _fake_engine(
        [TurnEvent("turn_start"), TurnEvent("assistant_message", {"content": "hello"})],
        result,
    )
    saved, add, patches = _patches(conversation, engine)
    db = MagicMock()
    db.add.side_effect = add
    for p in patches:
        p.start()
    try:
        events = list(
            ConversationService.post_message_stream(
                db, uuid4(), uuid4(), conversation.id, ConversationMessageCreate(content="hi")
            )
        )
    finally:
        for p in patches:
            p.stop()

    types = [e.type for e in events]
    assert types == [
        "user_message",
        "room_route",
        "room_queue",
        "turn_start",
        "assistant_message",
        "assistant_saved",
        "done",
    ]
    assert events[0].data["content"] == "protected question"
    assert events[1].data["reason"] == "primary"
    assistant = saved[1]
    assert assistant.role == "assistant"
    assert assistant.tool_calls == result.tool_calls
    assert events[-2].data["approvalRequired"] is True
    assert conversation.title == "protected question"
    assert events[-1].data == {"ok": True}


def test_stream_failure_emits_error_and_rolls_back():
    conversation = _conversation()

    def broken():
        yield TurnEvent("turn_start")
        raise RuntimeError("model exploded")

    saved, add, patches = _patches(conversation, broken())
    db = MagicMock()
    db.add.side_effect = add
    for p in patches:
        p.start()
    try:
        events = list(
            ConversationService.post_message_stream(
                db, uuid4(), uuid4(), conversation.id, ConversationMessageCreate(content="hi")
            )
        )
    finally:
        for p in patches:
            p.stop()

    types = [e.type for e in events]
    assert types[-2:] == ["error", "done"]
    assert "exploded" not in events[-2].data["message"]
    assert events[-1].data == {"ok": False}
    db.rollback.assert_called_once()
    assert len(saved) == 1  # only the user message was persisted


def test_room_stream_runs_multiple_agents_sequentially():
    a1, a2 = uuid4(), uuid4()
    conversation = _conversation(mode="room", agent_id=a1, participant_agent_ids=[str(a1), str(a2)])
    result = _result()
    calls = []

    def engine_factory(*_args, **kwargs):
        calls.append(kwargs.get("agent_id"))

        def gen():
            yield TurnEvent("assistant_delta", {"content": "x"})
            return result

        return gen()

    decision = RoomRouteDecision(
        agent_ids=[a1, a2],
        reason="all",
        queue=build_queue([a1, a2]),
    )
    saved = []

    def add(obj):
        if getattr(obj, "id", None) is None:
            obj.id = len(saved) + 1
        saved.append(obj)

    patches = [
        patch.object(ConversationService, "_get_or_404", return_value=conversation),
        patch.object(ConversationService, "_route", return_value=decision),
        patch(
            "app.v1.conversations.services.DataProtectionService.protect_text",
            return_value=SimpleNamespace(text="hi all"),
        ),
        patch("app.v1.conversations.services.TurnEngine.run", side_effect=engine_factory),
        patch("app.v1.conversations.services.InsightsService.record_usage"),
        patch("app.v1.conversations.services.InsightsService.record_trace"),
        patch.object(ConversationService, "_advance_cursor"),
    ]
    db = MagicMock()
    db.add.side_effect = add
    for p in patches:
        p.start()
    try:
        events = list(
            ConversationService.post_message_stream(
                db, uuid4(), uuid4(), conversation.id, ConversationMessageCreate(content="hi all")
            )
        )
    finally:
        for p in patches:
            p.stop()

    assert calls == [a1, a2]
    assert [e.type for e in events].count("assistant_saved") == 2
    assert events[-1].data == {"ok": True}
    assert sum(1 for m in saved if getattr(m, "role", None) == "assistant") == 2
