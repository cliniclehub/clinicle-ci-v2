"""Structured intelligence settings: schema validation, cross-refs, legacy normalization."""

from __future__ import annotations

from datetime import datetime, timezone
from types import SimpleNamespace
from unittest.mock import MagicMock
from uuid import uuid4

import pytest
from pydantic import ValidationError as PydanticValidationError

from app.common.business_exceptions import ValidationError
from app.v1.intelligence_settings.schema import (
    BotDefaults,
    DesktopsConfig,
    EnginesConfig,
    IntelligenceSettingsUpdate,
    ProvidersConfig,
    SecretRef,
    UsageHooks,
    VaultConfig,
)
from app.v1.intelligence_settings.services import (
    IntelligenceSettingsService,
    normalize_section,
    validate_cross_refs,
)


def _q(row):
    q = MagicMock()
    q.filter.return_value = q
    q.first.return_value = row
    return q


def _row(**overrides):
    data = {
        "organization_id": uuid4(),
        "providers": {},
        "engines": {},
        "bot_defaults": {},
        "desktops": {},
        "vault": {},
        "usage_hooks": {},
        "updated_at": datetime.now(timezone.utc),
    }
    data.update(overrides)
    return SimpleNamespace(**data)


def test_legacy_opaque_json_is_preserved_under_legacy():
    providers = normalize_section(ProvidersConfig, {"openai": {"apiKey": "x"}})
    assert providers.items == []
    assert providers.legacy == {"openai": {"apiKey": "x"}}


def test_malformed_section_falls_back_to_defaults():
    providers = normalize_section(ProvidersConfig, {"items": [{"id": "BAD ID"}]})
    assert providers.items == []


def test_secret_ref_rejects_raw_secret_and_bad_env_name():
    with pytest.raises(PydanticValidationError):
        SecretRef(ref="openai", label="OpenAI", source="env", locator="sk-live-123")
    with pytest.raises(PydanticValidationError):
        SecretRef(ref="openai", label="OpenAI", source="env", locator="not an env")
    ok = SecretRef(ref="openai", label="OpenAI", source="env", locator="OPENAI_API_KEY")
    assert ok.locator == "OPENAI_API_KEY"


def test_bot_defaults_validates_modes_and_limits():
    assert BotDefaults().approval_mode == "ask"
    for mode in ("ask", "edits", "auto", "full", "custom"):
        assert BotDefaults(approval_mode=mode).approval_mode == mode
    with pytest.raises(PydanticValidationError):
        BotDefaults(approval_mode="manual_only")
    with pytest.raises(PydanticValidationError):
        BotDefaults(max_tool_steps=0)


def test_usage_hooks_require_https_webhook():
    with pytest.raises(PydanticValidationError):
        UsageHooks(webhook_url="http://example.com/hook")
    assert UsageHooks(webhook_url="https://example.com/hook").webhook_url == "https://example.com/hook"


def test_duplicate_ids_rejected():
    with pytest.raises(PydanticValidationError):
        ProvidersConfig(items=[{"id": "a", "label": "A"}, {"id": "a", "label": "B"}])


def test_camel_case_payload_is_accepted():
    payload = IntelligenceSettingsUpdate.model_validate(
        {"botDefaults": {"approvalMode": "auto", "maxToolSteps": 5}, "usageHooks": {"alertThresholdPct": 50}}
    )
    assert payload.bot_defaults.approval_mode == "auto"
    assert payload.usage_hooks.alert_threshold_pct == 50


def test_cross_refs_unknown_vault_secret():
    providers = ProvidersConfig(items=[{"id": "openai", "label": "OpenAI", "keyRef": "missing"}])
    with pytest.raises(ValidationError, match="unknown vault secret"):
        validate_cross_refs(providers, EnginesConfig(), BotDefaults(), DesktopsConfig(), VaultConfig(), UsageHooks())


def test_cross_refs_engine_requires_provider_and_defaults_exist():
    engines = EnginesConfig(items=[{"id": "main", "label": "Main", "providerId": "nope", "model": "m"}])
    with pytest.raises(ValidationError, match="unknown provider"):
        validate_cross_refs(ProvidersConfig(), engines, BotDefaults(), DesktopsConfig(), VaultConfig(), UsageHooks())
    with pytest.raises(ValidationError, match="Bot default engine"):
        validate_cross_refs(
            ProvidersConfig(),
            EnginesConfig(),
            BotDefaults(default_engine_id="ghost"),
            DesktopsConfig(),
            VaultConfig(),
            UsageHooks(),
        )


def test_get_returns_defaults_when_no_row():
    db = MagicMock()
    db.query.return_value = _q(None)
    org_id = uuid4()
    data = IntelligenceSettingsService.get(db, org_id)
    assert data.organization_id == org_id
    assert data.bot_defaults.approval_mode == "ask"
    assert data.providers.items == []


def test_vault_resolution_flags_env_without_exposing_value(monkeypatch):
    monkeypatch.setenv("CI_TEST_PRESENT_KEY", "super-secret")
    monkeypatch.delenv("CI_TEST_ABSENT_KEY", raising=False)
    row = _row(
        vault={
            "secrets": [
                {"ref": "present", "label": "P", "source": "env", "locator": "CI_TEST_PRESENT_KEY"},
                {"ref": "absent", "label": "A", "source": "env", "locator": "CI_TEST_ABSENT_KEY"},
            ]
        }
    )
    db = MagicMock()
    db.query.return_value = _q(row)
    data = IntelligenceSettingsService.get(db, row.organization_id)
    flags = {s.ref: s.resolved for s in data.vault.secrets}
    assert flags == {"present": True, "absent": False}
    assert "super-secret" not in data.model_dump_json()


def test_update_persists_sections_without_resolved_flag():
    row = _row()
    db = MagicMock()
    db.query.return_value = _q(row)
    payload = IntelligenceSettingsUpdate.model_validate(
        {
            "vault": {"secrets": [{"ref": "k", "label": "K", "source": "env", "locator": "SOME_KEY", "resolved": True}]},
            "providers": {"items": [{"id": "openai", "label": "OpenAI", "keyRef": "k"}], "defaultProviderId": "openai"},
            "engines": {
                "items": [{"id": "main", "label": "Main", "providerId": "openai", "model": "gpt"}],
                "defaultEngineId": "main",
            },
            "botDefaults": {"approvalMode": "edits", "defaultEngineId": "main"},
        }
    )
    result = IntelligenceSettingsService.update(db, row.organization_id, payload)
    assert row.vault["secrets"][0] == {
        "ref": "k",
        "label": "K",
        "kind": "api_key",
        "source": "env",
        "locator": "SOME_KEY",
    }
    assert row.bot_defaults["approval_mode"] == "edits"
    assert result.engines.default_engine_id == "main"
    db.commit.assert_called_once()


def test_update_rejects_dangling_reference_without_commit():
    row = _row()
    db = MagicMock()
    db.query.return_value = _q(row)
    payload = IntelligenceSettingsUpdate.model_validate({"botDefaults": {"defaultEngineId": "ghost"}})
    with pytest.raises(ValidationError):
        IntelligenceSettingsService.update(db, row.organization_id, payload)
    db.commit.assert_not_called()


def test_export_contains_no_resolved_or_org_fields():
    row = _row(vault={"secrets": [{"ref": "k", "label": "K", "source": "env", "locator": "SOME_KEY"}]})
    db = MagicMock()
    db.query.return_value = _q(row)
    doc = IntelligenceSettingsService.export_settings(db, row.organization_id)
    assert doc["version"] == 1
    assert "organizationId" not in doc["settings"]
    assert "resolved" not in doc["settings"]["vault"]["secrets"][0]
    # round-trips through the import payload schema
    from app.v1.intelligence_settings.schema import SettingsImportPayload

    SettingsImportPayload.model_validate({"settings": doc["settings"]})


def test_catalog_lists_legacy_approval_modes():
    cat = IntelligenceSettingsService.catalog()
    assert cat.approval_modes == ["ask", "edits", "auto", "full", "custom"]
