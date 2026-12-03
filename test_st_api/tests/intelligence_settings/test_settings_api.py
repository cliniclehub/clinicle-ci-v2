from __future__ import annotations

import pytest

from conftest import ApiClient, ApiRole, assert_camel_case_response, assert_success_envelope

pytestmark = pytest.mark.api

BASE = "/api/v1/intelligence-settings/"


def _structured_payload() -> dict:
    return {
        "vault": {
            "secrets": [
                {"ref": "st-openai", "label": "ST OpenAI", "kind": "api_key", "source": "env", "locator": "ST_OPENAI_API_KEY"}
            ]
        },
        "providers": {
            "items": [{"id": "st-openai", "label": "ST OpenAI", "kind": "openai", "keyRef": "st-openai", "models": ["gpt-x"]}],
            "defaultProviderId": "st-openai",
        },
        "engines": {
            "items": [{"id": "st-main", "label": "ST main", "providerId": "st-openai", "model": "gpt-x", "purpose": "chat"}],
            "defaultEngineId": "st-main",
        },
        "botDefaults": {"approvalMode": "edits", "defaultEngineId": "st-main", "maxToolSteps": 7},
        "desktops": {
            "enabled": True,
            "profiles": [{"id": "st-browser", "label": "ST browser", "kind": "browser", "allowedDomains": ["example.com"]}],
            "defaultProfileId": "st-browser",
        },
        "usageHooks": {"monthlyBudgetUsd": 50, "alertThresholdPct": 70},
    }


def test_structured_settings_round_trip_and_restore(api_client: ApiClient, org_admin_role: ApiRole):
    token = api_client.access_token(org_admin_role)
    original = api_client.request("GET", BASE, token=token)
    assert_success_envelope(original)
    assert_camel_case_response(original)
    before = original["data"]
    restore = {
        key: before[key]
        for key in ("providers", "engines", "botDefaults", "desktops", "vault", "usageHooks")
    }
    try:
        updated = api_client.request("PATCH", BASE, json_body=_structured_payload(), token=token)
        assert_success_envelope(updated)
        data = updated["data"]
        assert data["botDefaults"]["approvalMode"] == "edits"
        assert data["engines"]["defaultEngineId"] == "st-main"
        assert data["vault"]["secrets"][0]["ref"] == "st-openai"
        # Never echoes a secret value; only a resolved flag.
        assert "value" not in data["vault"]["secrets"][0]

        exported = api_client.request("GET", f"{BASE}export", token=token)
        assert exported["data"]["version"] == 1
        assert "organizationId" not in exported["data"]["settings"]
    finally:
        api_client.request("PATCH", BASE, json_body=restore, token=token)


def test_dangling_reference_is_rejected(api_client: ApiClient, org_admin_role: ApiRole):
    token = api_client.access_token(org_admin_role)
    payload = api_client.request(
        "PATCH",
        BASE,
        json_body={"botDefaults": {"defaultEngineId": "does-not-exist"}},
        token=token,
        expected_status=422,
    )
    assert payload["success"] is False


def test_raw_secret_locator_is_rejected(api_client: ApiClient, org_admin_role: ApiRole):
    token = api_client.access_token(org_admin_role)
    api_client.request(
        "PATCH",
        BASE,
        json_body={
            "vault": {"secrets": [{"ref": "raw", "label": "Raw", "source": "env", "locator": "sk-live-abcdef"}]}
        },
        token=token,
        expected_status=422,
    )


def test_catalog_and_usage_summary(api_client: ApiClient, org_admin_role: ApiRole):
    token = api_client.access_token(org_admin_role)
    catalog = api_client.request("GET", f"{BASE}catalog", token=token)
    assert catalog["data"]["approvalModes"] == ["ask", "edits", "auto", "full", "custom"]
    usage = api_client.request("GET", f"{BASE}usage-summary", token=token)
    assert usage["data"]["windowDays"] == 30


def test_requires_authentication_and_write_permission(api_client: ApiClient, user_role: ApiRole):
    api_client.request("GET", BASE, expected_status=401)
    api_client.request("GET", BASE, token=api_client.access_token(user_role), expected_status=403)
