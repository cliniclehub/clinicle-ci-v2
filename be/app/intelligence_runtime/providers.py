"""Resolve an agent's model choice to a concrete provider using Intelligence Settings.

`model_choice` may be:
- ``platform-default``  -> bot default engine (settings) or the env-configured provider
- an engine id          -> that engine's provider + model
- ``<providerId>:<model>`` -> a configured provider with an explicit model
- anything else         -> passed as a raw model name to the env-configured provider

API keys are never stored in settings: providers reference a vault entry (``key_ref``) whose
source is an environment variable resolved server-side.
"""

from __future__ import annotations

import os
from dataclasses import dataclass
from typing import Any, Dict, List, Optional
from uuid import UUID

from sqlalchemy.orm import Session

from app.common.app_logger import get_logger
from app.v1.knowledge_base.model_provider import (
    ModelProvider,
    OpenAICompatibleProvider,
    ModelCompletion,
    ModelMessage,
    ProviderError,
    StubModelProvider,
)

class_logger = get_logger(__name__)

#: OpenAI-compatible base URLs per provider kind (``base_url`` in settings overrides).
KIND_BASE_URLS: Dict[str, str] = {
    "openai": "https://api.openai.com/v1",
    "openrouter": "https://openrouter.ai/api/v1",
    "google": "https://generativelanguage.googleapis.com/v1beta/openai",
    "anthropic": "https://api.anthropic.com/v1",
    "ollama": "http://localhost:11434/v1",
}
KEYLESS_KINDS = frozenset({"ollama"})
DEFAULT_MODELS: Dict[str, str] = {
    "openai": "gpt-4o-mini",
    "openrouter": "openai/gpt-4o-mini",
    "google": "gemini-2.0-flash",
    "anthropic": "claude-3-5-haiku-latest",
    "ollama": "llama3.1",
}
PLATFORM_DEFAULT = "platform-default"


@dataclass
class ResolvedModel:
    provider: ModelProvider
    model: Optional[str]
    label: str


def _get(raw: Any, snake: str, camel: str, default: Any = None) -> Any:
    if isinstance(raw, dict):
        if raw.get(snake) is not None:
            return raw[snake]
        if raw.get(camel) is not None:
            return raw[camel]
    return default


def _settings_sections(db: Optional[Session], organization_id: UUID) -> Dict[str, Any]:
    if db is None:
        return {}
    try:
        from app.v1.intelligence_settings.model import IntelligenceSettings

        row = (
            db.query(IntelligenceSettings)
            .filter(IntelligenceSettings.organization_id == organization_id)
            .first()
        )
    except Exception:  # noqa: BLE001 - settings are optional for the runtime
        class_logger.get_method_logger("_settings_sections").warning("Settings unavailable", exc_info=True)
        try:
            db.rollback()
        except Exception:  # noqa: BLE001
            pass
        return {}
    if row is None:
        return {}
    return {
        "providers": row.providers if isinstance(row.providers, dict) else {},
        "engines": row.engines if isinstance(row.engines, dict) else {},
        "bot_defaults": row.bot_defaults if isinstance(row.bot_defaults, dict) else {},
        "vault": row.vault if isinstance(row.vault, dict) else {},
    }


def resolve_secret(vault: Dict[str, Any], ref: Optional[str]) -> Optional[str]:
    """Resolve a vault reference to its value (env-sourced only; external vaults not supported)."""
    if not ref:
        return None
    for secret in vault.get("secrets", []) or []:
        if isinstance(secret, dict) and secret.get("ref") == ref:
            if secret.get("source") == "env":
                value = os.environ.get(str(secret.get("locator") or ""), "").strip()
                return value or None
            return None
    return None


def _provider_for(entry: Dict[str, Any], vault: Dict[str, Any], model: Optional[str]) -> Optional[ResolvedModel]:
    if not entry.get("enabled", True):
        return None
    kind = str(entry.get("kind") or "openai")
    base_url = _get(entry, "base_url", "baseUrl") or KIND_BASE_URLS.get(kind)
    if not base_url:
        return None  # azure_openai / custom_openai without an explicit base URL
    key_ref = _get(entry, "key_ref", "keyRef")
    api_key = resolve_secret(vault, key_ref)
    if not api_key and kind not in KEYLESS_KINDS:
        return None
    chosen = model or _get(entry, "default_model", "defaultModel") or DEFAULT_MODELS.get(kind, "gpt-4o-mini")
    provider = OpenAICompatibleProvider(
        api_key=api_key or "ollama",
        base_url=base_url,
        default_model=str(chosen),
        strict=True,
        label=f"{kind}:{entry.get('id')}",
    )
    return ResolvedModel(provider=provider, model=str(chosen), label=provider.label)


def _find(items: Any, ident: str) -> Optional[Dict[str, Any]]:
    for item in items or []:
        if isinstance(item, dict) and item.get("id") == ident:
            return item
    return None


def resolve_model_choice(
    db: Optional[Session], organization_id: UUID, choice: Optional[str]
) -> Optional[ResolvedModel]:
    """Return a settings-backed provider for the choice, or None to use the env provider."""
    sections = _settings_sections(db, organization_id)
    if not sections:
        return None
    providers = (sections["providers"] or {}).get("items") or []
    engines = (sections["engines"] or {}).get("items") or []
    vault = sections["vault"] or {}
    choice = (choice or "").strip() or PLATFORM_DEFAULT

    engine: Optional[Dict[str, Any]] = None
    if choice == PLATFORM_DEFAULT:
        default_engine = _get(sections["bot_defaults"], "default_engine_id", "defaultEngineId") or _get(
            sections["engines"], "default_engine_id", "defaultEngineId"
        )
        engine = _find(engines, str(default_engine)) if default_engine else None
    else:
        engine = _find(engines, choice)

    if engine is not None and engine.get("enabled", True):
        provider_entry = _find(providers, str(_get(engine, "provider_id", "providerId")))
        if provider_entry:
            return _provider_for(provider_entry, vault, str(engine.get("model") or "") or None)
        return None

    if ":" in choice:
        provider_id, _, model = choice.partition(":")
        provider_entry = _find(providers, provider_id)
        if provider_entry:
            return _provider_for(provider_entry, vault, model or None)
    return None


def fallback_choices(db: Optional[Session], organization_id: UUID, agent: Any) -> List[str]:
    """Agent fallbacks (model_fallback entries) then bot-default fallback engines."""
    choices: List[str] = []
    for entry in (getattr(agent, "model_fallback", None) or []) if agent is not None else []:
        value = entry.get("model") or entry.get("engineId") or entry.get("id") if isinstance(entry, dict) else entry
        if isinstance(value, str) and value.strip():
            choices.append(value.strip())
    sections = _settings_sections(db, organization_id)
    if sections:
        for engine_id in _get(sections["bot_defaults"], "fallback_engine_ids", "fallbackEngineIds", []) or []:
            if isinstance(engine_id, str) and engine_id not in choices:
                choices.append(engine_id)
    return choices[:5]


class FallbackProvider(ModelProvider):
    """Try the primary provider; when it degrades to the stub (network/provider failure),
    walk the agent's fallback models in order. Never retries when the primary is the stub."""

    def __init__(self, primary: ModelProvider, fallbacks: List[ResolvedModel]):
        self.primary = primary
        self.fallbacks = fallbacks

    def complete(
        self,
        messages: List[ModelMessage],
        *,
        model: Optional[str] = None,
        tools: Optional[List[Dict[str, Any]]] = None,
    ) -> ModelCompletion:
        result = self.primary.complete(messages, model=model, tools=tools)
        if not result.stubbed or isinstance(self.primary, StubModelProvider):
            return result
        for fb in self.fallbacks:
            try:
                alt = fb.provider.complete(messages, model=fb.model, tools=tools)
            except ProviderError:
                continue
            if not alt.stubbed:
                class_logger.get_method_logger("FallbackProvider.complete").warning(
                    "Primary model failed; used fallback %s", fb.label
                )
                return alt
        return result


def with_fallbacks(
    db: Optional[Session], organization_id: UUID, agent: Any, primary: ModelProvider
) -> ModelProvider:
    """Wrap the primary provider with the agent's configured model fallbacks (if any resolve)."""
    if isinstance(primary, StubModelProvider) or agent is None:
        return primary
    resolved: List[ResolvedModel] = []
    try:
        for choice in fallback_choices(db, organization_id, agent):
            item = resolve_model_choice(db, organization_id, choice)
            if item is not None:
                resolved.append(item)
    except Exception:  # noqa: BLE001 - fallbacks are best-effort; never break the turn
        class_logger.get_method_logger("with_fallbacks").warning("Fallback resolution failed", exc_info=True)
        return primary
    return FallbackProvider(primary, resolved) if resolved else primary
