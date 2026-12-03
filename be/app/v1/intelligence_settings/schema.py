from __future__ import annotations

import re
from datetime import datetime
from typing import Any, Dict, List, Optional
from urllib.parse import urlparse
from uuid import UUID

from pydantic import Field, field_validator, model_validator

from app.common.base_schema import CamelModel

SLUG_RE = re.compile(r"^[a-z0-9][a-z0-9_-]{0,63}$")
ENV_NAME_RE = re.compile(r"^[A-Z_][A-Z0-9_]{0,127}$")

PROVIDER_KINDS = (
    "openai",
    "anthropic",
    "google",
    "azure_openai",
    "openrouter",
    "ollama",
    "custom_openai",
)
ENGINE_PURPOSES = ("chat", "fast", "reasoning", "embedding", "vision")
# Legacy approval modes (old bot-settings): ask | edits | auto | full | custom
APPROVAL_MODES = ("ask", "edits", "auto", "full", "custom")
REPLY_STYLES = ("default", "concise", "detailed")
DESKTOP_KINDS = ("browser", "computer")
SECRET_KINDS = ("api_key", "oauth", "webhook", "db_password", "other")
SECRET_SOURCES = ("env", "external")

# Prefixes of well-known raw credentials; locators must be references, never values.
_RAW_SECRET_PREFIXES = ("sk-", "sk_", "xoxb-", "xoxp-", "ghp_", "gho_", "AKIA", "AIza", "eyJ")


def _slug(value: str, field: str) -> str:
    value = (value or "").strip().lower()
    if not SLUG_RE.match(value):
        raise ValueError(f"{field} must be 1-64 chars of a-z, 0-9, '-' or '_'")
    return value


def _unique(ids: List[str], label: str) -> None:
    if len(ids) != len(set(ids)):
        raise ValueError(f"{label} ids must be unique")


class _Section(CamelModel):
    """Base for stored settings sections: unknown keys are preserved under ``legacy``."""

    legacy: Dict[str, Any] = Field(default_factory=dict)


#---------------------------------
# Providers
#---------------------------------
class ProviderEntry(CamelModel):
    id: str
    label: str = Field(..., min_length=1, max_length=120)
    kind: str = "openai"
    base_url: Optional[str] = Field(default=None, max_length=500)
    enabled: bool = True
    key_ref: Optional[str] = None
    default_model: Optional[str] = Field(default=None, max_length=200)
    models: List[str] = Field(default_factory=list)

    @field_validator("id")
    @classmethod
    def _id(cls, v: str) -> str:
        return _slug(v, "id")

    @field_validator("key_ref")
    @classmethod
    def _key_ref(cls, v: Optional[str]) -> Optional[str]:
        if v is None or not v.strip():
            return None
        return _slug(v, "keyRef")

    @field_validator("kind")
    @classmethod
    def _kind(cls, v: str) -> str:
        if v not in PROVIDER_KINDS:
            raise ValueError(f"kind must be one of: {', '.join(PROVIDER_KINDS)}")
        return v

    @field_validator("base_url")
    @classmethod
    def _base_url(cls, v: Optional[str]) -> Optional[str]:
        if v is None or not v.strip():
            return None
        parsed = urlparse(v.strip())
        if parsed.scheme not in ("http", "https") or not parsed.netloc:
            raise ValueError("baseUrl must be an http(s) URL")
        return v.strip()

    @field_validator("models")
    @classmethod
    def _models(cls, v: List[str]) -> List[str]:
        cleaned = [m.strip() for m in v if m and m.strip()]
        if len(cleaned) > 200:
            raise ValueError("at most 200 models per provider")
        return cleaned


class ProvidersConfig(_Section):
    items: List[ProviderEntry] = Field(default_factory=list)
    default_provider_id: Optional[str] = None

    @model_validator(mode="after")
    def _check(self) -> "ProvidersConfig":
        _unique([p.id for p in self.items], "provider")
        if self.default_provider_id is not None:
            self.default_provider_id = _slug(self.default_provider_id, "defaultProviderId")
        return self


#---------------------------------
# Engines
#---------------------------------
class EngineEntry(CamelModel):
    id: str
    label: str = Field(..., min_length=1, max_length=120)
    provider_id: str
    model: str = Field(..., min_length=1, max_length=200)
    purpose: str = "chat"
    enabled: bool = True
    temperature: Optional[float] = Field(default=None, ge=0, le=2)
    max_output_tokens: Optional[int] = Field(default=None, ge=1, le=1_000_000)

    @field_validator("id", "provider_id")
    @classmethod
    def _slugs(cls, v: str) -> str:
        return _slug(v, "id")

    @field_validator("purpose")
    @classmethod
    def _purpose(cls, v: str) -> str:
        if v not in ENGINE_PURPOSES:
            raise ValueError(f"purpose must be one of: {', '.join(ENGINE_PURPOSES)}")
        return v


class EnginesConfig(_Section):
    items: List[EngineEntry] = Field(default_factory=list)
    default_engine_id: Optional[str] = None

    @model_validator(mode="after")
    def _check(self) -> "EnginesConfig":
        _unique([e.id for e in self.items], "engine")
        if self.default_engine_id is not None:
            self.default_engine_id = _slug(self.default_engine_id, "defaultEngineId")
        return self


#---------------------------------
# Bot defaults / limits
#---------------------------------
class BotDefaults(_Section):
    approval_mode: str = "ask"
    default_engine_id: Optional[str] = None
    fallback_engine_ids: List[str] = Field(default_factory=list)
    reply_style: str = "default"
    browser_enabled: bool = False
    memory_enabled: bool = True
    max_tool_steps: int = Field(default=12, ge=1, le=100)
    max_turn_seconds: int = Field(default=120, ge=5, le=3600)
    max_concurrent_runs: int = Field(default=5, ge=1, le=100)
    daily_token_limit: Optional[int] = Field(default=None, ge=1)
    monthly_spend_limit_usd: Optional[float] = Field(default=None, ge=0)

    @field_validator("approval_mode")
    @classmethod
    def _approval(cls, v: str) -> str:
        if v not in APPROVAL_MODES:
            raise ValueError(f"approvalMode must be one of: {', '.join(APPROVAL_MODES)}")
        return v

    @field_validator("reply_style")
    @classmethod
    def _reply(cls, v: str) -> str:
        if v not in REPLY_STYLES:
            raise ValueError(f"replyStyle must be one of: {', '.join(REPLY_STYLES)}")
        return v

    @field_validator("default_engine_id")
    @classmethod
    def _engine(cls, v: Optional[str]) -> Optional[str]:
        return _slug(v, "defaultEngineId") if v else None

    @field_validator("fallback_engine_ids")
    @classmethod
    def _fallbacks(cls, v: List[str]) -> List[str]:
        out = [_slug(item, "fallbackEngineIds") for item in v]
        _unique(out, "fallback engine")
        return out


#---------------------------------
# Desktops
#---------------------------------
class DesktopProfile(CamelModel):
    id: str
    label: str = Field(..., min_length=1, max_length=120)
    kind: str = "browser"
    start_url: Optional[str] = Field(default=None, max_length=500)
    allowed_domains: List[str] = Field(default_factory=list)
    viewport_width: int = Field(default=1280, ge=320, le=7680)
    viewport_height: int = Field(default=800, ge=240, le=4320)
    headless: bool = True
    record_steps: bool = False
    max_actions: int = Field(default=60, ge=1, le=500)
    cwd: Optional[str] = Field(default=None, max_length=500)

    @field_validator("id")
    @classmethod
    def _id(cls, v: str) -> str:
        return _slug(v, "id")

    @field_validator("kind")
    @classmethod
    def _kind(cls, v: str) -> str:
        if v not in DESKTOP_KINDS:
            raise ValueError(f"kind must be one of: {', '.join(DESKTOP_KINDS)}")
        return v

    @field_validator("start_url")
    @classmethod
    def _url(cls, v: Optional[str]) -> Optional[str]:
        if v is None or not v.strip():
            return None
        parsed = urlparse(v.strip())
        if parsed.scheme not in ("http", "https") or not parsed.netloc:
            raise ValueError("startUrl must be an http(s) URL")
        return v.strip()

    @field_validator("allowed_domains")
    @classmethod
    def _domains(cls, v: List[str]) -> List[str]:
        out = []
        for item in v:
            d = (item or "").strip().lower()
            if not d:
                continue
            if "/" in d or " " in d:
                raise ValueError("allowedDomains entries must be bare hostnames")
            out.append(d)
        return out


class DesktopsConfig(_Section):
    enabled: bool = False
    profiles: List[DesktopProfile] = Field(default_factory=list)
    default_profile_id: Optional[str] = None

    @model_validator(mode="after")
    def _check(self) -> "DesktopsConfig":
        _unique([p.id for p in self.profiles], "desktop profile")
        if self.default_profile_id is not None:
            self.default_profile_id = _slug(self.default_profile_id, "defaultProfileId")
        return self


#---------------------------------
# Vault (secret references only)
#---------------------------------
class SecretRef(CamelModel):
    ref: str
    label: str = Field(..., min_length=1, max_length=120)
    kind: str = "api_key"
    source: str = "env"
    locator: str = Field(..., min_length=1, max_length=500)
    # Computed on read; never persisted.
    resolved: Optional[bool] = None

    @field_validator("ref")
    @classmethod
    def _ref(cls, v: str) -> str:
        return _slug(v, "ref")

    @field_validator("kind")
    @classmethod
    def _kind(cls, v: str) -> str:
        if v not in SECRET_KINDS:
            raise ValueError(f"kind must be one of: {', '.join(SECRET_KINDS)}")
        return v

    @field_validator("source")
    @classmethod
    def _source(cls, v: str) -> str:
        if v not in SECRET_SOURCES:
            raise ValueError(f"source must be one of: {', '.join(SECRET_SOURCES)}")
        return v

    @model_validator(mode="after")
    def _locator(self) -> "SecretRef":
        loc = self.locator.strip()
        if loc.startswith(_RAW_SECRET_PREFIXES):
            raise ValueError("locator must be a reference (env var name or vault path), not a raw secret")
        if self.source == "env" and not ENV_NAME_RE.match(loc):
            raise ValueError("env locator must be an UPPER_SNAKE_CASE environment variable name")
        if self.source == "external" and (" " in loc or len(loc) < 3):
            raise ValueError("external locator must be a vault path or URI without spaces")
        self.locator = loc
        return self


class VaultConfig(_Section):
    secrets: List[SecretRef] = Field(default_factory=list)

    @model_validator(mode="after")
    def _check(self) -> "VaultConfig":
        _unique([s.ref for s in self.secrets], "secret ref")
        return self


#---------------------------------
# Usage hooks
#---------------------------------
class UsageHooks(_Section):
    track_usage: bool = True
    per_agent_breakdown: bool = True
    monthly_budget_usd: Optional[float] = Field(default=None, ge=0)
    alert_threshold_pct: int = Field(default=80, ge=1, le=100)
    alert_emails: List[str] = Field(default_factory=list)
    webhook_url: Optional[str] = Field(default=None, max_length=500)
    webhook_secret_ref: Optional[str] = None
    retention_days: int = Field(default=90, ge=7, le=3650)

    @field_validator("alert_emails")
    @classmethod
    def _emails(cls, v: List[str]) -> List[str]:
        out = []
        for item in v:
            e = (item or "").strip().lower()
            if not e:
                continue
            if not re.match(r"^[^@\s]+@[^@\s]+\.[^@\s]+$", e):
                raise ValueError(f"invalid email: {e}")
            out.append(e)
        if len(out) > 20:
            raise ValueError("at most 20 alert emails")
        return out

    @field_validator("webhook_url")
    @classmethod
    def _webhook(cls, v: Optional[str]) -> Optional[str]:
        if v is None or not v.strip():
            return None
        parsed = urlparse(v.strip())
        if parsed.scheme != "https" or not parsed.netloc:
            raise ValueError("webhookUrl must be an https URL")
        return v.strip()

    @field_validator("webhook_secret_ref")
    @classmethod
    def _secret(cls, v: Optional[str]) -> Optional[str]:
        return _slug(v, "webhookSecretRef") if v and v.strip() else None


#---------------------------------
# API payloads
#---------------------------------
class IntelligenceSettingsUpdate(CamelModel):
    providers: Optional[ProvidersConfig] = None
    engines: Optional[EnginesConfig] = None
    bot_defaults: Optional[BotDefaults] = None
    desktops: Optional[DesktopsConfig] = None
    vault: Optional[VaultConfig] = None
    usage_hooks: Optional[UsageHooks] = None


class IntelligenceSettingsResponse(CamelModel):
    organization_id: UUID
    providers: ProvidersConfig = Field(default_factory=ProvidersConfig)
    engines: EnginesConfig = Field(default_factory=EnginesConfig)
    bot_defaults: BotDefaults = Field(default_factory=BotDefaults)
    desktops: DesktopsConfig = Field(default_factory=DesktopsConfig)
    vault: VaultConfig = Field(default_factory=VaultConfig)
    usage_hooks: UsageHooks = Field(default_factory=UsageHooks)
    updated_at: Optional[datetime] = None


class SettingsCatalogResponse(CamelModel):
    provider_kinds: List[str]
    engine_purposes: List[str]
    approval_modes: List[str]
    reply_styles: List[str]
    desktop_kinds: List[str]
    secret_kinds: List[str]
    secret_sources: List[str]


class UsageSummaryResponse(CamelModel):
    window_days: int
    total_events: int
    by_event_type: Dict[str, int]
    monthly_budget_usd: Optional[float] = None
    alert_threshold_pct: int
    track_usage: bool


class SettingsImportPayload(CamelModel):
    """Settings transfer document (secret references only; never raw values)."""

    settings: IntelligenceSettingsUpdate
