from __future__ import annotations

from datetime import datetime, timezone

import pytest

from conftest import ApiClient, ApiRole, assert_camel_case_response, assert_success_envelope

pytestmark = pytest.mark.api

SKILLS = "/api/v1/skills"
AGENTS = "/api/v1/agents"
COMPUTER = "/api/v1/computer"


def _stamp() -> str:
    return datetime.now(timezone.utc).strftime("%H%M%S%f")


def test_skill_staged_review_lifecycle(api_client: ApiClient, org_admin_role: ApiRole):
    token = api_client.access_token(org_admin_role)
    created = api_client.request(
        "POST",
        f"{SKILLS}/",
        json_body={"name": f"ST skill {_stamp()}", "content": "Always greet the user."},
        token=token,
    )
    assert_success_envelope(created)
    assert_camel_case_response(created)
    skill_id = created["data"]["id"]
    assert created["data"]["status"] == "draft"
    try:
        # Cannot approve without being submitted for review.
        api_client.request("POST", f"{SKILLS}/{skill_id}/approve", json_body={}, token=token, expected_status=422)
        submitted = api_client.request("POST", f"{SKILLS}/{skill_id}/submit", token=token)
        assert submitted["data"]["status"] == "in_review"
        approved = api_client.request("POST", f"{SKILLS}/{skill_id}/approve", json_body={}, token=token)
        assert approved["data"]["status"] == "approved"
    finally:
        api_client.request("DELETE", f"{SKILLS}/{skill_id}", token=token)


def test_skill_with_credential_cannot_be_approved(api_client: ApiClient, org_admin_role: ApiRole):
    token = api_client.access_token(org_admin_role)
    created = api_client.request(
        "POST",
        f"{SKILLS}/",
        json_body={"name": f"ST leaky {_stamp()}", "content": "token sk-abcdefghijklmnopqrstuvwx"},
        token=token,
    )
    skill_id = created["data"]["id"]
    try:
        api_client.request("POST", f"{SKILLS}/{skill_id}/submit", token=token)
        api_client.request("POST", f"{SKILLS}/{skill_id}/approve", json_body={}, token=token, expected_status=422)
        review = api_client.request("GET", f"{SKILLS}/{skill_id}/review", token=token)
        assert any(flag["severity"] == "block" for flag in review["data"])
    finally:
        api_client.request("DELETE", f"{SKILLS}/{skill_id}", token=token)


def test_agent_history_preview_and_usage(api_client: ApiClient, org_admin_role: ApiRole):
    token = api_client.access_token(org_admin_role)
    created = api_client.request(
        "POST", f"{AGENTS}/", json_body={"name": f"ST agent {_stamp()}"}, token=token
    )
    agent_id = created["data"]["id"]
    try:
        api_client.request(
            "PATCH", f"{AGENTS}/{agent_id}", json_body={"instructions": "Be brief."}, token=token
        )
        revisions = api_client.request("GET", f"{AGENTS}/{agent_id}/revisions", token=token)
        assert revisions["data"], "create + update should each record a revision"
        update_rev = next(r for r in revisions["data"] if "instructions" in (r.get("changedFields") or []))

        preview = api_client.request("GET", f"{AGENTS}/{agent_id}/prompt-preview", token=token)
        assert "Be brief." in preview["data"]["systemPrompt"]

        restored = api_client.request(
            "POST", f"{AGENTS}/{agent_id}/revisions/{update_rev['id']}/restore", token=token
        )
        assert restored["data"]["instructions"] != "Be brief."

        usage = api_client.request("GET", f"{AGENTS}/{agent_id}/usage?windowDays=7", token=token)
        assert_success_envelope(usage)
    finally:
        api_client.request("DELETE", f"{AGENTS}/{agent_id}", token=token)


def test_agent_rejects_raw_secret_in_structured_settings(api_client: ApiClient, org_admin_role: ApiRole):
    token = api_client.access_token(org_admin_role)
    created = api_client.request("POST", f"{AGENTS}/", json_body={"name": f"ST slack {_stamp()}"}, token=token)
    agent_id = created["data"]["id"]
    try:
        api_client.request(
            "PATCH",
            f"{AGENTS}/{agent_id}",
            json_body={"slack": {"enabled": True, "botTokenRef": "xoxb-123456789012-abcdefghij"}},
            token=token,
            expected_status=422,
        )
    finally:
        api_client.request("DELETE", f"{AGENTS}/{agent_id}", token=token)


def test_computer_session_is_not_live_until_started(
    api_client: ApiClient, org_admin_role: ApiRole
):
    """Creating a session never launches a driver; only /start does (and only when the feature flag is on)."""
    token = api_client.access_token(org_admin_role)
    created = api_client.request(
        "POST", f"{COMPUTER}/sessions", json_body={"label": f"ST session {_stamp()}"}, token=token
    )
    session_id = created["data"]["id"]
    try:
        status = api_client.request("GET", f"{COMPUTER}/sessions/{session_id}/status", token=token)
        assert status["data"]["live"] is False
        assert "browserFeatureEnabled" in status["data"]
    finally:
        api_client.request("DELETE", f"{COMPUTER}/sessions/{session_id}", token=token)


def test_endpoints_require_auth(api_client: ApiClient):
    api_client.request("GET", f"{SKILLS}/", expected_status=401)
    api_client.request("GET", f"{COMPUTER}/sessions", expected_status=401)
