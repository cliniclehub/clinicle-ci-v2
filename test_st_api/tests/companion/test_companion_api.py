from __future__ import annotations

from datetime import datetime, timezone

import pytest

from conftest import ApiClient, ApiRole, assert_camel_case_response, assert_success_envelope

pytestmark = pytest.mark.api

BASE = "/api/v1/companion"


def test_pairing_lifecycle(api_client: ApiClient, org_admin_role: ApiRole):
    token = api_client.access_token(org_admin_role)
    stamp = datetime.now(timezone.utc).strftime("%H%M%S%f")

    created = api_client.request(
        "POST", f"{BASE}/pairings", json_body={"label": f"ST phone {stamp}", "platform": "ios"}, token=token
    )
    assert_success_envelope(created)
    assert_camel_case_response(created)
    code = created["data"]["pairingCode"]
    device_id = created["data"]["device"]["id"]
    assert created["data"]["device"]["status"] == "pending"
    assert "pairingCodeHash" not in created["data"]["device"]

    try:
        paired = api_client.request("POST", f"{BASE}/pair", json_body={"code": code, "platform": "ios"})
        device_token = paired["data"]["deviceToken"]
        assert device_token.startswith("ccd_")
        assert paired["data"]["deviceId"] == device_id

        # Code is single-use.
        api_client.request("POST", f"{BASE}/pair", json_body={"code": code}, expected_status=422)

        beat = api_client.request("POST", f"{BASE}/heartbeat", token=device_token)
        assert beat["data"]["status"] == "paired"
        assert "approvalMode" in beat["data"]["config"]

        listed = api_client.request("GET", f"{BASE}/devices", token=token)
        row = next(d for d in listed["data"] if d["id"] == device_id)
        assert row["status"] == "paired"
        assert row["lastSeenAt"]

        api_client.request("POST", f"{BASE}/devices/{device_id}/revoke", token=token)
        api_client.request("POST", f"{BASE}/heartbeat", token=device_token, expected_status=401)
    finally:
        api_client.request("DELETE", f"{BASE}/devices/{device_id}", token=token)


def test_invalid_code_and_token_rejected(api_client: ApiClient):
    api_client.request("POST", f"{BASE}/pair", json_body={"code": "ZZZZ-ZZZZ"}, expected_status=422)
    api_client.request("POST", f"{BASE}/heartbeat", expected_status=401)
    api_client.request("POST", f"{BASE}/heartbeat", token="ccd_not-a-real-token", expected_status=401)


def test_staff_routes_require_auth_and_permission(api_client: ApiClient, user_role: ApiRole):
    api_client.request("GET", f"{BASE}/devices", expected_status=401)
    api_client.request(
        "POST", f"{BASE}/pairings", json_body={"label": "x"}, token=api_client.access_token(user_role), expected_status=403
    )
