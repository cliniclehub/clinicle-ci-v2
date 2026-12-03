"""TurnEngine unit tests (no DB integration)."""

from __future__ import annotations

from types import SimpleNamespace
from unittest.mock import MagicMock, patch
from uuid import uuid4

from app.intelligence_runtime.settings_resolution import ResolvedTurnSettings
from app.intelligence_runtime.tools import run_tool
from app.intelligence_runtime.turn_engine import TurnEngine, TurnResult
from app.v1.knowledge_base.model_provider import ModelCompletion


def test_echo_tool():
    result = run_tool("echo", {"text": "hi"})
    assert result["ok"] is True
    assert result["echo"] == "hi"


def test_unknown_tool():
    result = run_tool("nope", {})
    assert result["ok"] is False


def test_turn_engine_manual_only_requires_approval():
    db = MagicMock()
    agent = SimpleNamespace(
        id=uuid4(),
        organization_id=uuid4(),
        approval_level="manual_only",
        knowledge_base_id=None,
        access_config={},
        soul="",
        instructions="",
        reply_style="default",
        model_choice="platform-default",
    )
    q = MagicMock()
    q.filter.return_value = q
    q.first.return_value = agent
    db.query.return_value = q

    result = TurnEngine.run(
        db,
        organization_id=agent.organization_id,
        user_id=uuid4(),
        user_text="hello",
        agent_id=agent.id,
        stream=False,
    )
    assert isinstance(result, TurnResult)
    assert result.approval_required is True
    assert "manual" in result.assistant_text.lower()


def test_turn_engine_streams_and_completes():
    db = MagicMock()
    q = MagicMock()
    q.filter.return_value = q
    q.first.return_value = None
    db.query.return_value = q

    completion = ModelCompletion(
        content="Hello from stub",
        provider="stub",
        model="platform-default",
        stubbed=True,
    )
    provider = MagicMock()
    provider.complete.return_value = completion
    resolved = ResolvedTurnSettings(model=None, provider=provider, use_org_budget=False)
    with patch(
        "app.intelligence_runtime.turn_engine.DataProtectionService.assert_model_egress_allowed"
    ), patch(
        "app.intelligence_runtime.turn_engine.resolve_turn_settings", return_value=resolved
    ):
        events = []
        gen = TurnEngine.run(
            db,
            organization_id=uuid4(),
            user_id=uuid4(),
            user_text="hi",
            stream=True,
        )
        result = None
        try:
            while True:
                events.append(next(gen))
        except StopIteration as stop:
            result = stop.value

    assert result is not None
    assert result.assistant_text == "Hello from stub"
    assert any(e.type == "assistant_delta" for e in events)
    assert any(e.type == "turn_end" for e in events)
