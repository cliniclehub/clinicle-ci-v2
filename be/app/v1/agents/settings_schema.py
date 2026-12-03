"""Typed, validated sections of Bot Settings (legacy bot-settings IA).

Each section is stored as JSONB on ``agents`` but always passes through these models,
so the DB never holds free-form blobs for first-class settings.
"""

from __future__ import annotations

import re
from typing import Any, Dict, List, Optional
from urllib.parse import urlparse
from uuid import UUID

from pydantic import Field, field_validator, model_validator

from app.common.base_schema import CamelModel

_SLUG_RE = re.compile(r"^[a-z0-9][a-z0-9_-]{0,63}$")
_TOOL_RE = re.compile(r"^[A-Za-z0-9_.:-]{1,128}$")
_HEX_RE = re.compile(r"^#[0-9a-fA-F]{6}$")
COMPUTER_MODES = ("none", "browser", "cloud", "vm", "folder")
RISKS = ("read", "write", "external", "destructive")
MCP_TRANSPORTS = ("http", "sse", "stdio")
_RAW_SECRET_PREFIXES = ("sk-", "sk_", "xoxb-", "xoxp-", "ghp_", "AKIA", "AIza", "eyJ")


def _slug(value: str, label: str) -> str:
    cleaned = (value or "").strip().lower()
    if not _SLUG_RE.match(cleaned):
        raise ValueError(f"{label} must be 1-64 chars of a-z, 0-9, '-' or '_'")
    return cleaned


def _tool_names(values: List[str], label: str) -> List[str]:
    out: List[str] = []
    for item in values:
        name = str(item).strip()
        if not name:
            continue
        if not _TOOL_RE.match(name):
            raise ValueError(f"{label} contains an invalid tool name: {name[:40]}")
        if name not in out:
            out.append(name)
    if len(out) > 200:
        raise ValueError(f"{label} allows at most 200 entries")
    return out


class AvatarMeta(CamelModel):
    emoji: Optional[str] = Field(None, max_length=8)
    color: Optional[str] = None
    image_url: Optional[str] = Field(None, max_length=500)
    blurb: Optional[str] = Field(None, max_length=280)

    @field_validator("color")
    @classmethod
    def _color(cls, value: Optional[str]) -> Optional[str]:
        if value is None or not value.strip():
            return None
        if not _HEX_RE.match(value.strip()):
            raise ValueError("color must be a #RRGGBB hex value")
        return value.strip()

    @field_validator("image_url")
    @classmethod
    def _image(cls, value: Optional[str]) -> Optional[str]:
        if value is None or not value.strip():
            return None
        parsed = urlparse(value.strip())
        if parsed.scheme not in ("https", "http") and not value.startswith("/api/local-media/"):
            raise ValueError("imageUrl must be http(s) or a hosted media path")
        return value.strip()


class ComputerAccess(CamelModel):
    """'Works on' — where the agent acts."""

    mode: str = "none"
    desktop_profile_id: Optional[str] = None
    label: Optional[str] = Field(None, max_length=120)
    record_steps: bool = False

    @field_validator("mode")
    @classmethod
    def _mode(cls, value: str) -> str:
        if value not in COMPUTER_MODES:
            raise ValueError(f"mode must be one of: {', '.join(COMPUTER_MODES)}")
        return value

    @field_validator("desktop_profile_id")
    @classmethod
    def _profile(cls, value: Optional[str]) -> Optional[str]:
        return _slug(value, "desktopProfileId") if value and value.strip() else None


class McpServer(CamelModel):
    id: str
    name: str = Field(..., min_length=1, max_length=120)
    transport: str = "http"
    url: Optional[str] = Field(None, max_length=500)
    command: Optional[str] = Field(None, max_length=300)
    secret_ref: Optional[str] = None
    enabled: bool = True
    tool_allow: List[str] = Field(default_factory=list)
    tool_deny: List[str] = Field(default_factory=list)

    @field_validator("id")
    @classmethod
    def _id(cls, value: str) -> str:
        return _slug(value, "id")

    @field_validator("transport")
    @classmethod
    def _transport(cls, value: str) -> str:
        if value not in MCP_TRANSPORTS:
            raise ValueError(f"transport must be one of: {', '.join(MCP_TRANSPORTS)}")
        return value

    @field_validator("secret_ref")
    @classmethod
    def _secret(cls, value: Optional[str]) -> Optional[str]:
        return _slug(value, "secretRef") if value and value.strip() else None

    @field_validator("tool_allow", "tool_deny")
    @classmethod
    def _tools(cls, value: List[str]) -> List[str]:
        return _tool_names(value, "tool list")

    @model_validator(mode="after")
    def _check(self) -> "McpServer":
        if self.transport in ("http", "sse"):
            parsed = urlparse(self.url or "")
            if parsed.scheme not in ("http", "https") or not parsed.netloc:
                raise ValueError("http/sse MCP servers need an http(s) url")
            if parsed.username or parsed.password:
                raise ValueError("url must not embed credentials; use secretRef")
        else:
            if not (self.command or "").strip():
                raise ValueError("stdio MCP servers need a command")
            # Hosted runtime never spawns local processes; stdio entries are stored for the
            # companion/desktop only and flagged so the runtime ignores them.
        return self


class ConnectorGrant(CamelModel):
    connector: str
    scopes: List[str] = Field(default_factory=list)
    always_allow: bool = False
    secret_ref: Optional[str] = None

    @field_validator("connector")
    @classmethod
    def _connector(cls, value: str) -> str:
        return _slug(value, "connector")

    @field_validator("scopes")
    @classmethod
    def _scopes(cls, value: List[str]) -> List[str]:
        return _tool_names(value, "scopes")

    @field_validator("secret_ref")
    @classmethod
    def _secret(cls, value: Optional[str]) -> Optional[str]:
        return _slug(value, "secretRef") if value and value.strip() else None


class ToolScope(CamelModel):
    """Tool selection + always-allow. Mirrors runtime `toolPolicy` (allow/deny/alwaysAllow/alwaysAsk/approveRisks)."""

    allow: List[str] = Field(default_factory=list)
    deny: List[str] = Field(default_factory=list)
    always_allow: List[str] = Field(default_factory=list)
    always_ask: List[str] = Field(default_factory=list)
    approve_risks: List[str] = Field(default_factory=list)

    @field_validator("allow", "deny", "always_allow", "always_ask")
    @classmethod
    def _tools(cls, value: List[str]) -> List[str]:
        return _tool_names(value, "tool list")

    @field_validator("approve_risks")
    @classmethod
    def _risks(cls, value: List[str]) -> List[str]:
        bad = [r for r in value if r not in RISKS]
        if bad:
            raise ValueError(f"approveRisks must be from: {', '.join(RISKS)}")
        return list(dict.fromkeys(value))

    def to_policy(self) -> Dict[str, Any]:
        """Runtime shape consumed by approval_policy (camelCase keys, empty lists dropped)."""
        raw = {
            "allow": self.allow,
            "deny": self.deny,
            "alwaysAllow": self.always_allow,
            "alwaysAsk": self.always_ask,
            "approveRisks": self.approve_risks,
        }
        return {k: v for k, v in raw.items() if v}


class OutboundPolicy(CamelModel):
    """What the agent may send outside the org (webhooks, Slack, email)."""

    allow_webhooks: bool = False
    allowed_hosts: List[str] = Field(default_factory=list)
    allow_slack: bool = False
    require_approval: bool = True

    @field_validator("allowed_hosts")
    @classmethod
    def _hosts(cls, value: List[str]) -> List[str]:
        out: List[str] = []
        for item in value:
            host = (item or "").strip().lower()
            if not host:
                continue
            if "/" in host or " " in host or ":" in host:
                raise ValueError("allowedHosts entries must be bare hostnames")
            out.append(host)
        return list(dict.fromkeys(out))


class ChiefOfStaff(CamelModel):
    enabled: bool = False
    delegate_agent_ids: List[UUID] = Field(default_factory=list)
    review_routine_runs: bool = False
    max_delegations_per_turn: int = Field(3, ge=1, le=10)


class SlackConfig(CamelModel):
    enabled: bool = False
    channel_id: Optional[str] = Field(None, max_length=64)
    bot_token_ref: Optional[str] = None
    signing_secret_ref: Optional[str] = None
    respond_to_mentions: bool = True
    respond_to_dms: bool = False

    @field_validator("bot_token_ref", "signing_secret_ref")
    @classmethod
    def _refs(cls, value: Optional[str]) -> Optional[str]:
        if value and value.strip().startswith(_RAW_SECRET_PREFIXES):
            raise ValueError("secret refs must name a vault entry, not contain a raw secret")
        return _slug(value, "secret ref") if value and value.strip() else None

    @field_validator("channel_id")
    @classmethod
    def _channel(cls, value: Optional[str]) -> Optional[str]:
        if value is None or not value.strip():
            return None
        cleaned = value.strip()
        if not re.match(r"^[A-Za-z0-9_-]{1,64}$", cleaned):
            raise ValueError("channelId may only contain letters, digits, '-' and '_'")
        return cleaned


class DataRoomConfig(CamelModel):
    enabled: bool = False
    provider: str = "coneshare"
    api_key_ref: Optional[str] = None
    folder: Optional[str] = Field(None, max_length=200)
    sync_pdfs: bool = True
    last_sync_at: Optional[str] = None
    last_sync_status: Optional[str] = None
    last_sync_count: int = 0
    knowledge_base_id: Optional[UUID] = None

    @field_validator("provider")
    @classmethod
    def _provider(cls, value: str) -> str:
        return _slug(value, "provider")

    @field_validator("api_key_ref")
    @classmethod
    def _ref(cls, value: Optional[str]) -> Optional[str]:
        if value and value.strip().startswith(_RAW_SECRET_PREFIXES):
            raise ValueError("apiKeyRef must name a vault entry, not contain a raw secret")
        return _slug(value, "apiKeyRef") if value and value.strip() else None


VOICE_PROVIDERS = ("platform", "openai", "elevenlabs", "local")
VOICE_REPLY_MODES = ("off", "push_to_talk", "auto_reply", "notes_only")


class VoiceConfig(CamelModel):
    """Hosted Voice & alerts section (no OS audio / Electron capture)."""

    enabled: bool = False
    tts_provider: str = "platform"
    stt_provider: str = "platform"
    voice_id: Optional[str] = Field(None, max_length=128)
    reply_mode: str = "off"
    speak_replies: bool = False
    speak_alerts: bool = False
    language: str = Field("en", max_length=16)

    @field_validator("tts_provider", "stt_provider")
    @classmethod
    def _provider(cls, value: str) -> str:
        cleaned = (value or "platform").strip().lower()
        if cleaned not in VOICE_PROVIDERS:
            raise ValueError(f"provider must be one of: {', '.join(VOICE_PROVIDERS)}")
        return cleaned

    @field_validator("reply_mode")
    @classmethod
    def _mode(cls, value: str) -> str:
        cleaned = (value or "off").strip().lower()
        if cleaned not in VOICE_REPLY_MODES:
            raise ValueError(f"replyMode must be one of: {', '.join(VOICE_REPLY_MODES)}")
        return cleaned

    @field_validator("language")
    @classmethod
    def _lang(cls, value: str) -> str:
        cleaned = (value or "en").strip().lower()
        if not re.match(r"^[a-z]{2}(-[a-z0-9]{2,8})?$", cleaned):
            raise ValueError("language must be a BCP-47-ish tag like en or en-us")
        return cleaned


def validate_cwd(value: Optional[str]) -> Optional[str]:
    """Works-on folder: relative workspace path or absolute path without traversal."""
    if value is None or not value.strip():
        return None
    cleaned = value.strip()
    if ".." in cleaned.replace("\\", "/").split("/"):
        raise ValueError("cwd must not contain '..' segments")
    if "\x00" in cleaned:
        raise ValueError("cwd contains invalid characters")
    return cleaned


def unique_by(items: List[Any], attr: str, label: str) -> None:
    keys = [getattr(i, attr) for i in items]
    if len(keys) != len(set(keys)):
        raise ValueError(f"{label} entries must be unique")
