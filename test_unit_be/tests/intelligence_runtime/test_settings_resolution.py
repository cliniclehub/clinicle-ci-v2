"""Org intelligence settings → turn model/provider/budget resolution."""

from __future__ import annotations

from unittest.mock import MagicMock, patch
from uuid import uuid4

from app.intelligence_runtime.settings_resolution import (
    resolve_model_name,
    resolve_turn_settings,
)
from app.intelligence_runtime.turn_engine import TurnBudget
from app.v1.intelligence_settings.schema import (
    BotDefaults,
    EngineEntry,
    EnginesConfig,
    IntelligenceSettingsResponse,
    ProviderEntry,
    ProvidersConfig,
    VaultConfig,
)
from app.v1.knowledge_base.model_provider import StubModelProvider


def _settings(**overrides) -> IntelligenceSettingsResponse:
    data = dict(
        organization_id=uuid4(),
        providers=ProvidersConfig(
            items=[
                ProviderEntry(
                    id="openai",
                    label="OpenAI",
                    kind="openai",
                    enabled=True,
                    default_model="gpt-4o-mini",
                )
            ],
            default_provider_id="openai",
        ),
        engines=EnginesConfig(
            items=[
                EngineEntry(
                    id="chat-default",
                    label="Chat",
                    provider_id="openai",
                    model="gpt-4o",
                    purpose="chat",
                    enabled=True,
                )
            ],
            default_engine_id="chat-default",
        ),
        bot_defaults=BotDefaults(
            default_engine_id="chat-default",
            max_tool_steps=8,
            max_turn_seconds=60,
        ),
        vault=VaultConfig(),
    )
    data.update(overrides)
    return IntelligenceSettingsResponse(**data)


def test_resolve_model_name_agent_override_wins():
    engine = EngineEntry(
        id="e1", label="E", provider_id="p", model="org-model", purpose="chat"
    )
    assert (
        resolve_model_name(
            agent_model_choice="agent-override",
            engine=engine,
            provider_entry=None,
        )
        == "agent-override"
    )
    assert (
        resolve_model_name(
            agent_model_choice="platform-default",
            engine=engine,
            provider_entry=None,
        )
        == "org-model"
    )


def test_resolve_turn_settings_uses_org_engine_and_budget():
    settings = _settings()
    with patch(
        "app.intelligence_runtime.settings_resolution.IntelligenceSettingsService._get_row",
        return_value=object(),
    ), patch(
        "app.intelligence_runtime.settings_resolution.IntelligenceSettingsService.get",
        return_value=settings,
    ), patch(
        "app.intelligence_runtime.settings_resolution.get_model_provider",
        return_value=StubModelProvider(),
    ):
        resolved = resolve_turn_settings(
            MagicMock(),
            settings.organization_id,
            agent_model_choice="platform-default",
            access_config={},
            egress_allowed=True,
        )
    assert resolved.model == "gpt-4o"
    assert resolved.engine_id == "chat-default"
    assert resolved.provider_id == "openai"
    assert resolved.use_org_budget is True
    assert resolved.max_tool_steps == 8
    assert resolved.max_turn_seconds == 60


def test_resolve_turn_settings_skips_org_budget_without_persisted_row():
    settings = _settings()
    with patch(
        "app.intelligence_runtime.settings_resolution.IntelligenceSettingsService._get_row",
        return_value=None,
    ), patch(
        "app.intelligence_runtime.settings_resolution.IntelligenceSettingsService.get",
        return_value=settings,
    ), patch(
        "app.intelligence_runtime.settings_resolution.get_model_provider",
        return_value=StubModelProvider(),
    ):
        resolved = resolve_turn_settings(
            MagicMock(),
            settings.organization_id,
            agent_model_choice="platform-default",
            access_config={},
            egress_allowed=True,
        )
    assert resolved.model == "gpt-4o"
    assert resolved.use_org_budget is False


def test_resolve_turn_settings_skips_org_budget_when_access_sets_it():
    settings = _settings()
    with patch(
        "app.intelligence_runtime.settings_resolution.IntelligenceSettingsService._get_row",
        return_value=object(),
    ), patch(
        "app.intelligence_runtime.settings_resolution.IntelligenceSettingsService.get",
        return_value=settings,
    ), patch(
        "app.intelligence_runtime.settings_resolution.get_model_provider",
        return_value=StubModelProvider(),
    ):
        resolved = resolve_turn_settings(
            MagicMock(),
            settings.organization_id,
            agent_model_choice="custom-model",
            access_config={"turnBudget": {"maxSteps": 3}},
            egress_allowed=True,
        )
    assert resolved.model == "custom-model"
    assert resolved.use_org_budget is False
    assert resolved.max_tool_steps is None


def test_turn_budget_from_org_defaults_clamps():
    from app.intelligence_runtime import turn_engine

    budget = TurnBudget.from_org_defaults(max_tool_steps=999, max_turn_seconds=9_999)
    assert budget.max_steps == turn_engine.HARD_MAX_STEPS
    assert budget.max_tool_calls == turn_engine.HARD_MAX_TOOL_CALLS
    assert budget.max_seconds == turn_engine.HARD_MAX_SECONDS
