from __future__ import annotations

import os
from datetime import datetime, timedelta, timezone
from typing import Any, Dict, Optional, Type, TypeVar
from uuid import UUID

import httpx
from pydantic import ValidationError as PydanticValidationError
from sqlalchemy import func
from sqlalchemy.orm import Session

from app.common.app_logger import get_logger
from app.common.business_exceptions import BadRequestError, ValidationError
from app.v1.intelligence_insights.model import IntelligenceUsageEvent
from app.v1.intelligence_settings.model import IntelligenceSettings
from app.v1.intelligence_settings.schema import (
    APPROVAL_MODES,
    DESKTOP_KINDS,
    ENGINE_PURPOSES,
    PROVIDER_KINDS,
    REPLY_STYLES,
    SECRET_KINDS,
    SECRET_SOURCES,
    BotDefaults,
    DesktopsConfig,
    EnginesConfig,
    IntelligenceSettingsResponse,
    IntelligenceSettingsUpdate,
    ProvidersConfig,
    SettingsCatalogResponse,
    UsageHooks,
    UsageSummaryResponse,
    VaultConfig,
)

class_logger = get_logger(__name__)

T = TypeVar("T")

USAGE_WINDOW_DAYS = 30

# column name -> (pydantic model, response/update field name)
_SECTIONS: Dict[str, Type[Any]] = {
    "providers": ProvidersConfig,
    "engines": EnginesConfig,
    "bot_defaults": BotDefaults,
    "desktops": DesktopsConfig,
    "vault": VaultConfig,
    "usage_hooks": UsageHooks,
}


def normalize_section(model_cls: Type[T], raw: Any) -> T:
    """Parse a stored JSONB blob into a typed section.

    Legacy opaque JSON (pre-P6) is tolerated: unknown keys are preserved under
    ``legacy`` and malformed blobs fall back to defaults with the raw value kept.
    """
    if not isinstance(raw, dict):
        return model_cls()
    known = set()
    for name, field in model_cls.model_fields.items():
        known.add(name)
        if field.alias:
            known.add(field.alias)
    data = dict(raw)
    extras = {k: v for k, v in data.items() if k not in known}
    if extras:
        legacy = dict(data.get("legacy") or {}) if isinstance(data.get("legacy"), dict) else {}
        legacy.update(extras)
        data = {k: v for k, v in data.items() if k in known}
        data["legacy"] = legacy
    try:
        return model_cls.model_validate(data)
    except PydanticValidationError:
        class_logger.get_method_logger("normalize_section").warning(
            "Stored settings section invalid; falling back to defaults",
            extra={"section": model_cls.__name__},
        )
        return model_cls(legacy=raw)


def validate_cross_refs(
    providers: ProvidersConfig,
    engines: EnginesConfig,
    bot_defaults: BotDefaults,
    desktops: DesktopsConfig,
    vault: VaultConfig,
    usage_hooks: UsageHooks,
) -> None:
    """Referential integrity between sections (raises business ValidationError)."""
    secret_refs = {s.ref for s in vault.secrets}
    provider_ids = {p.id for p in providers.items}
    engine_ids = {e.id for e in engines.items}
    profile_ids = {p.id for p in desktops.profiles}

    for provider in providers.items:
        if provider.key_ref and provider.key_ref not in secret_refs:
            raise ValidationError(f"Provider '{provider.id}' references unknown vault secret '{provider.key_ref}'")
    if providers.default_provider_id and providers.default_provider_id not in provider_ids:
        raise ValidationError(f"Default provider '{providers.default_provider_id}' is not configured")

    for engine in engines.items:
        if engine.provider_id not in provider_ids:
            raise ValidationError(f"Engine '{engine.id}' references unknown provider '{engine.provider_id}'")
    if engines.default_engine_id and engines.default_engine_id not in engine_ids:
        raise ValidationError(f"Default engine '{engines.default_engine_id}' is not configured")

    if bot_defaults.default_engine_id and bot_defaults.default_engine_id not in engine_ids:
        raise ValidationError(f"Bot default engine '{bot_defaults.default_engine_id}' is not configured")
    for fallback in bot_defaults.fallback_engine_ids:
        if fallback not in engine_ids:
            raise ValidationError(f"Fallback engine '{fallback}' is not configured")

    if desktops.default_profile_id and desktops.default_profile_id not in profile_ids:
        raise ValidationError(f"Default desktop profile '{desktops.default_profile_id}' is not configured")

    if usage_hooks.webhook_secret_ref and usage_hooks.webhook_secret_ref not in secret_refs:
        raise ValidationError(f"Usage webhook references unknown vault secret '{usage_hooks.webhook_secret_ref}'")
    if usage_hooks.webhook_secret_ref and not usage_hooks.webhook_url:
        raise ValidationError("Usage webhook secret requires a webhook URL")


class IntelligenceSettingsService:
    @staticmethod
    def catalog() -> SettingsCatalogResponse:
        return SettingsCatalogResponse(
            provider_kinds=list(PROVIDER_KINDS),
            engine_purposes=list(ENGINE_PURPOSES),
            approval_modes=list(APPROVAL_MODES),
            reply_styles=list(REPLY_STYLES),
            desktop_kinds=list(DESKTOP_KINDS),
            secret_kinds=list(SECRET_KINDS),
            secret_sources=list(SECRET_SOURCES),
        )

    @staticmethod
    def _get_row(db: Session, organization_id: UUID) -> IntelligenceSettings | None:
        return db.query(IntelligenceSettings).filter(IntelligenceSettings.organization_id == organization_id).first()

    @staticmethod
    def _sections_from_row(row: IntelligenceSettings | None) -> Dict[str, Any]:
        return {
            name: normalize_section(model_cls, getattr(row, name, None) if row is not None else None)
            for name, model_cls in _SECTIONS.items()
        }

    @staticmethod
    def _resolve_vault(vault: VaultConfig) -> VaultConfig:
        """Annotate env-sourced refs with whether the server environment provides them."""
        resolved = vault.model_copy(deep=True)
        for secret in resolved.secrets:
            secret.resolved = bool(os.environ.get(secret.locator)) if secret.source == "env" else None
        return resolved

    @staticmethod
    def _to_response(
        organization_id: UUID, sections: Dict[str, Any], updated_at: datetime | None
    ) -> IntelligenceSettingsResponse:
        return IntelligenceSettingsResponse(
            organization_id=organization_id,
            providers=sections["providers"],
            engines=sections["engines"],
            bot_defaults=sections["bot_defaults"],
            desktops=sections["desktops"],
            vault=IntelligenceSettingsService._resolve_vault(sections["vault"]),
            usage_hooks=sections["usage_hooks"],
            updated_at=updated_at,
        )

    @staticmethod
    def get(db: Session, organization_id: UUID) -> IntelligenceSettingsResponse:
        row = IntelligenceSettingsService._get_row(db, organization_id)
        sections = IntelligenceSettingsService._sections_from_row(row)
        return IntelligenceSettingsService._to_response(
            organization_id, sections, getattr(row, "updated_at", None) if row is not None else None
        )

    @staticmethod
    def update(db: Session, organization_id: UUID, payload: IntelligenceSettingsUpdate) -> IntelligenceSettingsResponse:
        row = IntelligenceSettingsService._get_row(db, organization_id)
        sections = IntelligenceSettingsService._sections_from_row(row)
        for name in _SECTIONS:
            value = getattr(payload, name)
            if value is not None:
                sections[name] = value

        validate_cross_refs(
            sections["providers"],
            sections["engines"],
            sections["bot_defaults"],
            sections["desktops"],
            sections["vault"],
            sections["usage_hooks"],
        )

        if row is None:
            row = IntelligenceSettings(organization_id=organization_id)
            db.add(row)
        for name, section in sections.items():
            exclude = {"secrets": {"__all__": {"resolved"}}} if name == "vault" else None
            setattr(row, name, section.model_dump(mode="json", exclude=exclude))
        db.commit()
        db.refresh(row)
        return IntelligenceSettingsService._to_response(
            organization_id,
            IntelligenceSettingsService._sections_from_row(row),
            getattr(row, "updated_at", None),
        )

    @staticmethod
    def export_settings(db: Session, organization_id: UUID) -> Dict[str, Any]:
        """Transfer document: secret references only (no values exist to leak)."""
        current = IntelligenceSettingsService.get(db, organization_id)
        data = current.model_dump(by_alias=True, mode="json")
        data.pop("organizationId", None)
        data.pop("updatedAt", None)
        for secret in data.get("vault", {}).get("secrets", []):
            secret.pop("resolved", None)
        return {"version": 1, "settings": data}

    @staticmethod
    def usage_summary(db: Session, organization_id: UUID) -> UsageSummaryResponse:
        hooks = normalize_section(
            UsageHooks,
            getattr(IntelligenceSettingsService._get_row(db, organization_id), "usage_hooks", None),
        )
        since = datetime.now(timezone.utc) - timedelta(days=USAGE_WINDOW_DAYS)
        rows = (
            db.query(IntelligenceUsageEvent.event_type, func.count(IntelligenceUsageEvent.id))
            .filter(
                IntelligenceUsageEvent.organization_id == organization_id,
                IntelligenceUsageEvent.created_at >= since,
            )
            .group_by(IntelligenceUsageEvent.event_type)
            .all()
        )
        by_type = {str(event_type): int(count) for event_type, count in rows}
        return UsageSummaryResponse(
            window_days=USAGE_WINDOW_DAYS,
            total_events=sum(by_type.values()),
            by_event_type=by_type,
            monthly_budget_usd=hooks.monthly_budget_usd,
            alert_threshold_pct=hooks.alert_threshold_pct,
            track_usage=hooks.track_usage,
        )

    @staticmethod
    def deliver_usage_webhook(
        db: Session,
        organization_id: UUID,
        *,
        dry_run: bool = False,
        client: Optional[httpx.Client] = None,
    ) -> Dict[str, Any]:
        """POST the current usage summary to the configured usage webhook URL (vault secret optional)."""
        row = IntelligenceSettingsService._get_row(db, organization_id)
        hooks = normalize_section(UsageHooks, getattr(row, "usage_hooks", None) if row else None)
        if not hooks.webhook_url:
            raise BadRequestError("No usage webhook URL is configured in Intelligence Settings")
        if not hooks.track_usage:
            raise BadRequestError("Usage tracking is disabled; enable it before delivering the webhook")

        # Lazy import: providers → settings_resolution → this module.
        from app.intelligence_runtime.providers import resolve_secret

        summary = IntelligenceSettingsService.usage_summary(db, organization_id)
        vault = normalize_section(VaultConfig, getattr(row, "vault", None) if row else None)
        secret = resolve_secret(
            {"secrets": [s.model_dump(mode="json") for s in vault.secrets]},
            hooks.webhook_secret_ref,
        ) if hooks.webhook_secret_ref else None
        if hooks.webhook_secret_ref and not secret:
            raise BadRequestError(
                f"Usage webhook secret '{hooks.webhook_secret_ref}' could not be resolved from the vault"
            )

        body = {
            "organizationId": str(organization_id),
            "deliveredAt": datetime.now(timezone.utc).isoformat(),
            "usage": summary.model_dump(by_alias=True, mode="json"),
            "monthlyBudgetUsd": hooks.monthly_budget_usd,
            "alertThresholdPct": hooks.alert_threshold_pct,
        }
        if dry_run:
            return {"status": "dry_run", "url": hooks.webhook_url, "body": body}

        headers = {"Content-Type": "application/json", "User-Agent": "Clinicle-Intelligence-Usage/1.0"}
        if secret:
            headers["X-Webhook-Secret"] = secret

        owns = client is None
        http = client or httpx.Client(timeout=20.0)
        try:
            response = http.post(hooks.webhook_url, headers=headers, json=body)
            status = "sent" if response.status_code < 400 else "failed"
            class_logger.get_method_logger("deliver_usage_webhook").info(
                "Usage webhook delivery",
                extra={"organization_id": str(organization_id), "status": status, "http": response.status_code},
            )
            return {
                "status": status,
                "httpStatus": response.status_code,
                "url": hooks.webhook_url,
                "totalEvents": summary.total_events,
            }
        except httpx.HTTPError as exc:
            class_logger.get_method_logger("deliver_usage_webhook").warning(
                "Usage webhook delivery failed",
                extra={"error": type(exc).__name__},
            )
            return {"status": "failed", "error": type(exc).__name__, "url": hooks.webhook_url}
        finally:
            if owns:
                http.close()
