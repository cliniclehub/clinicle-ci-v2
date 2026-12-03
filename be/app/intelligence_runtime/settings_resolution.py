"""Resolve org intelligence settings into turn-time model/provider/limit defaults.

Agent-level overrides (model_choice, access_config.turnBudget) always win over org defaults.
"""

from __future__ import annotations

import os
from dataclasses import dataclass
from typing import Any, Optional
from uuid import UUID

from sqlalchemy.orm import Session

from app.v1.intelligence_settings.schema import (
    BotDefaults,
    EngineEntry,
    IntelligenceSettingsResponse,
    ProviderEntry,
    VaultConfig,
)
from app.v1.intelligence_settings.services import IntelligenceSettingsService
from app.v1.knowledge_base.model_provider import (
    ModelProvider,
    OpenAICompatibleProvider,
    StubModelProvider,
    get_model_provider,
)


@dataclass(frozen=True)
class ResolvedTurnSettings:
    """Org defaults applied when the agent does not override them."""

    model: Optional[str]
    provider: ModelProvider
    max_tool_steps: Optional[int] = None
    max_turn_seconds: Optional[int] = None
    engine_id: Optional[str] = None
    provider_id: Optional[str] = None
    use_org_budget: bool = False


def _access_has_turn_budget(access_config: Any) -> bool:
    return isinstance(access_config, dict) and isinstance(access_config.get("turnBudget"), dict)


def _resolve_vault_key(key_ref: Optional[str], vault: VaultConfig) -> Optional[str]:
    if not key_ref:
        return None
    for secret in vault.secrets:
        if secret.ref != key_ref:
            continue
        if secret.source == "env":
            value = (os.environ.get(secret.locator) or "").strip()
            return value or None
        return None
    return None


def _pick_engine(settings: IntelligenceSettingsResponse) -> Optional[EngineEntry]:
    engines = [e for e in settings.engines.items if e.enabled]
    preferred = settings.bot_defaults.default_engine_id or settings.engines.default_engine_id
    if preferred:
        for engine in engines:
            if engine.id == preferred:
                return engine
    for engine in engines:
        if engine.purpose == "chat":
            return engine
    return engines[0] if engines else None


def _pick_provider(settings: IntelligenceSettingsResponse, provider_id: str) -> Optional[ProviderEntry]:
    for provider in settings.providers.items:
        if provider.id == provider_id and provider.enabled:
            return provider
    return None


def _provider_for_entry(
    entry: ProviderEntry,
    vault: VaultConfig,
    *,
    engine_model: str,
) -> Optional[ModelProvider]:
    api_key = _resolve_vault_key(entry.key_ref, vault)
    if not api_key:
        # Allow providers that rely on the platform env key when no org key_ref is set.
        api_key = (
            os.getenv("INTELLIGENCE_MODEL_API_KEY") or os.getenv("OPENAI_API_KEY") or ""
        ).strip() or None
    if not api_key:
        return None
    base_url = (
        entry.base_url or os.getenv("INTELLIGENCE_MODEL_BASE_URL") or "https://api.openai.com/v1"
    ).strip()
    default_model = engine_model or entry.default_model or (
        os.getenv("INTELLIGENCE_MODEL_NAME") or "gpt-4o-mini"
    ).strip()
    return OpenAICompatibleProvider(api_key=api_key, base_url=base_url, default_model=default_model)


def resolve_model_name(
    *,
    agent_model_choice: Optional[str],
    engine: Optional[EngineEntry],
    provider_entry: Optional[ProviderEntry],
) -> Optional[str]:
    """Agent override wins; otherwise org engine/provider default; None → platform default."""
    if agent_model_choice and agent_model_choice != "platform-default":
        return agent_model_choice
    if engine and engine.model:
        return engine.model
    if provider_entry and provider_entry.default_model:
        return provider_entry.default_model
    return None


def bot_defaults_budget_fields(bot_defaults: BotDefaults) -> tuple[int, int]:
    return bot_defaults.max_tool_steps, bot_defaults.max_turn_seconds


def resolve_turn_settings(
    db: Session,
    organization_id: UUID,
    *,
    agent_model_choice: Optional[str] = None,
    access_config: Any = None,
    egress_allowed: bool = True,
) -> ResolvedTurnSettings:
    # Apply org bot-default budgets only when the org has persisted settings;
    # otherwise keep TurnEngine hardcoded defaults (do not inherit schema defaults).
    has_org_row = IntelligenceSettingsService._get_row(db, organization_id) is not None
    settings = IntelligenceSettingsService.get(db, organization_id)
    engine = _pick_engine(settings)
    provider_entry = _pick_provider(settings, engine.provider_id) if engine else None

    if not egress_allowed:
        provider: ModelProvider = StubModelProvider()
    elif provider_entry is not None:
        built = _provider_for_entry(
            provider_entry, settings.vault, engine_model=(engine.model if engine else "") or ""
        )
        provider = built if built is not None else get_model_provider()
    else:
        provider = get_model_provider()

    model = resolve_model_name(
        agent_model_choice=agent_model_choice,
        engine=engine,
        provider_entry=provider_entry,
    )

    use_org_budget = has_org_row and not _access_has_turn_budget(access_config)
    max_steps, max_seconds = bot_defaults_budget_fields(settings.bot_defaults)

    return ResolvedTurnSettings(
        model=model,
        provider=provider,
        max_tool_steps=max_steps if use_org_budget else None,
        max_turn_seconds=max_seconds if use_org_budget else None,
        engine_id=engine.id if engine else None,
        provider_id=provider_entry.id if provider_entry else None,
        use_org_budget=use_org_budget,
    )
