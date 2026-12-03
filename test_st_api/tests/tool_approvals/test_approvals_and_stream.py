"""ST-API: tool approvals list/approve/deny + conversation message stream (P0 runtime)."""

from __future__ import annotations

import json
from datetime import datetime, timezone
from urllib.error import HTTPError, URLError
from urllib.request import Request, urlopen
from uuid import uuid4

import pytest

from conftest import (
    ApiClient,
    ApiRole,
    assert_camel_case_response,
    assert_error_envelope,
    assert_success_envelope,
    env_flag,
)

pytestmark = pytest.mark.api

AGENTS = "/api/v1/agents/"
CONVERSATIONS = "/api/v1/conversations/"
APPROVALS = "/api/v1/tool-approvals/"
MODES = ("ask", "edits", "auto", "full", "custom")


def _stamp() -> str:
    return datetime.now(timezone.utc).strftime("%H%M%S%f")


def _create_agent(api_client: ApiClient, token: str, *, approval_level: str = "ask") -> dict:
    payload = api_client.request(
        "POST",
        AGENTS,
        json_body={
            "name": f"ST approval {_stamp()}-{approval_level}",
            "instructions": "Be brief.",
            "approvalLevel": approval_level,
            "memoryEnabled": True,
        },
        token=token,
    )
    assert_success_envelope(payload)
    return payload["data"]


def _create_conversation(api_client: ApiClient, token: str, agent_id: str) -> dict:
    payload = api_client.request(
        "POST",
        CONVERSATIONS,
        json_body={"title": f"ST approvals {_stamp()}", "agentId": agent_id},
        token=token,
    )
    assert_success_envelope(payload)
    return payload["data"]


def _cleanup(api_client: ApiClient, token: str, *, conversation_id: str | None, agent_id: str | None) -> None:
    if conversation_id:
        api_client.request(
            "DELETE", f"{CONVERSATIONS}{conversation_id}", token=token, expected_status=200
        )
    if agent_id:
        api_client.request(
            "DELETE", f"{AGENTS}{agent_id}", token=token, expected_status=200
        )


def _pending_for_conversation(api_client: ApiClient, token: str, conversation_id: str) -> list[dict]:
    listed = api_client.request(
        "GET",
        f"{APPROVALS}?status=pending&conversation_id={conversation_id}",
        token=token,
    )
    assert_success_envelope(listed)
    assert_camel_case_response(listed)
    return listed["data"]


def _require_stub_pending(rows: list[dict]) -> dict:
    if not rows:
        pytest.skip(
            "No pending tool approval — live model provider likely ignored stub "
            "`!tool` directive; run against a keyless/stub intelligence provider"
        )
    return rows[0]


def _post_sse(
    api_client: ApiClient,
    path: str,
    *,
    token: str,
    json_body: dict,
    expected_status: int = 200,
) -> tuple[str, dict[str, str]]:
    headers = {
        "Accept": "text/event-stream",
        "Content-Type": "application/json",
        "Authorization": f"Bearer {token}",
    }
    request = Request(
        f"{api_client.base_url}{path}",
        data=json.dumps(json_body).encode("utf-8"),
        headers=headers,
        method="POST",
    )
    try:
        with urlopen(request, timeout=30) as response:
            body = response.read().decode("utf-8")
            status = response.status
            response_headers = dict(response.headers.items())
    except HTTPError as exc:
        body = exc.read().decode("utf-8")
        status = exc.code
        response_headers = dict(exc.headers.items())
    except URLError as exc:
        message = f"API is not reachable at {api_client.base_url}: {exc.reason}"
        if env_flag("API_TEST_STRICT"):
            pytest.fail(message)
        pytest.skip(message)

    assert status == expected_status, (
        f"POST {path} returned {status}, expected {expected_status}: {body}"
    )
    return body, response_headers


def _sse_event_types(raw: str) -> list[str]:
    types: list[str] = []
    for line in raw.splitlines():
        if line.startswith("event: "):
            types.append(line[len("event: ") :].strip())
    return types


def test_tool_approvals_require_auth_and_write_permission(
    api_client: ApiClient, user_role: ApiRole
):
    api_client.request("GET", APPROVALS, expected_status=401)
    fake_id = str(uuid4())
    api_client.request("POST", f"{APPROVALS}{fake_id}/approve", expected_status=401)
    api_client.request("POST", f"{APPROVALS}{fake_id}/deny", expected_status=401)

    user_token = api_client.access_token(user_role)
    # Org users without conversations.* should be denied.
    api_client.request("GET", APPROVALS, token=user_token, expected_status=403)
    api_client.request(
        "POST", f"{APPROVALS}{fake_id}/approve", token=user_token, expected_status=403
    )


def test_agent_approval_modes_round_trip(api_client: ApiClient, org_admin_role: ApiRole):
    token = api_client.access_token(org_admin_role)
    agent = _create_agent(api_client, token, approval_level="ask")
    agent_id = agent["id"]
    try:
        assert agent["approvalLevel"] == "ask"
        # Legacy alias normalizes to ask.
        aliased = api_client.request(
            "PATCH",
            f"{AGENTS}{agent_id}",
            json_body={"approvalLevel": "require_approval"},
            token=token,
        )
        assert aliased["data"]["approvalLevel"] == "ask"

        for mode in MODES:
            updated = api_client.request(
                "PATCH",
                f"{AGENTS}{agent_id}",
                json_body={"approvalLevel": mode},
                token=token,
            )
            assert_success_envelope(updated)
            assert updated["data"]["approvalLevel"] == mode

        rejected = api_client.request(
            "PATCH",
            f"{AGENTS}{agent_id}",
            json_body={"approvalLevel": "yolo"},
            token=token,
            expected_status=422,
        )
        assert_error_envelope(rejected)
    finally:
        _cleanup(api_client, token, conversation_id=None, agent_id=agent_id)


def test_ask_mode_memory_write_approve_deny_and_conflict(
    api_client: ApiClient, org_admin_role: ApiRole
):
    token = api_client.access_token(org_admin_role)
    agent = _create_agent(api_client, token, approval_level="ask")
    conversation = _create_conversation(api_client, token, agent["id"])
    agent_id = agent["id"]
    conversation_id = conversation["id"]
    try:
        turn = api_client.request(
            "POST",
            f"{CONVERSATIONS}{conversation_id}/messages",
            json_body={
                "content": '!tool memory_write {"title":"ST note","content":"held for approval"}'
            },
            token=token,
        )
        assert_success_envelope(turn)
        assert_camel_case_response(turn)

        pending = _require_stub_pending(
            _pending_for_conversation(api_client, token, conversation_id)
        )
        approval_id = pending["id"]
        assert pending["toolName"] == "memory_write"
        assert pending["status"] == "pending"
        assert pending["risk"] == "write"

        approved = api_client.request(
            "POST",
            f"{APPROVALS}{approval_id}/approve",
            json_body={"note": "ST approve"},
            token=token,
        )
        assert_success_envelope(approved)
        assert approved["data"]["approval"]["status"] == "approved"
        assert approved["data"]["assistantText"]

        conflict = api_client.request(
            "POST",
            f"{APPROVALS}{approval_id}/approve",
            token=token,
            expected_status=409,
        )
        assert_error_envelope(conflict)

        # Fresh hold for deny path.
        turn_deny = api_client.request(
            "POST",
            f"{CONVERSATIONS}{conversation_id}/messages",
            json_body={
                "content": '!tool memory_write {"title":"ST deny","content":"should be denied"}'
            },
            token=token,
        )
        assert_success_envelope(turn_deny)
        deny_row = _require_stub_pending(
            _pending_for_conversation(api_client, token, conversation_id)
        )
        denied = api_client.request(
            "POST",
            f"{APPROVALS}{deny_row['id']}/deny",
            json_body={"note": "ST deny"},
            token=token,
        )
        assert_success_envelope(denied)
        assert denied["data"]["approval"]["status"] == "denied"
    finally:
        _cleanup(api_client, token, conversation_id=conversation_id, agent_id=agent_id)


def test_unknown_and_cross_tenant_approval_not_found(
    api_client: ApiClient, org_admin_role: ApiRole, tenant_b_org_admin_role: ApiRole
):
    token = api_client.access_token(org_admin_role)
    missing = api_client.request(
        "GET", f"{APPROVALS}{uuid4()}", token=token, expected_status=404
    )
    assert_error_envelope(missing)

    agent = _create_agent(api_client, token, approval_level="ask")
    conversation = _create_conversation(api_client, token, agent["id"])
    try:
        api_client.request(
            "POST",
            f"{CONVERSATIONS}{conversation['id']}/messages",
            json_body={
                "content": '!tool memory_write {"title":"cross","content":"tenant check"}'
            },
            token=token,
        )
        pending = _require_stub_pending(
            _pending_for_conversation(api_client, token, conversation["id"])
        )
        other = api_client.access_token(tenant_b_org_admin_role)
        cross = api_client.request(
            "POST",
            f"{APPROVALS}{pending['id']}/approve",
            token=other,
            expected_status=404,
        )
        assert_error_envelope(cross)
    finally:
        # Leave pending rows decided so the inbox stays clean.
        rows = _pending_for_conversation(api_client, token, conversation["id"])
        for row in rows:
            api_client.request(
                "POST", f"{APPROVALS}{row['id']}/deny", token=token, expected_status=200
            )
        _cleanup(
            api_client, token, conversation_id=conversation["id"], agent_id=agent["id"]
        )


def test_conversation_message_stream_events(
    api_client: ApiClient, org_admin_role: ApiRole
):
    token = api_client.access_token(org_admin_role)
    # Missing conversation → normal JSON error before the stream opens.
    missing = api_client.request(
        "POST",
        f"{CONVERSATIONS}{uuid4()}/messages/stream",
        json_body={"content": "hello"},
        token=token,
        expected_status=404,
    )
    assert_error_envelope(missing)

    agent = _create_agent(api_client, token, approval_level="ask")
    conversation = _create_conversation(api_client, token, agent["id"])
    try:
        raw, headers = _post_sse(
            api_client,
            f"{CONVERSATIONS}{conversation['id']}/messages/stream",
            token=token,
            json_body={
                "content": '!tool memory_write {"title":"stream","content":"via sse"}'
            },
        )
        content_type = headers.get("Content-Type") or headers.get("content-type") or ""
        assert "text/event-stream" in content_type
        types = _sse_event_types(raw)
        assert "user_message" in types
        assert "done" in types
        if "approval_required" not in types:
            pytest.skip(
                "Stream completed without approval_required — stub `!tool` directive "
                "not honored by the configured model provider"
            )
        assert "assistant_saved" in types
    finally:
        rows = _pending_for_conversation(api_client, token, conversation["id"])
        for row in rows:
            api_client.request(
                "POST", f"{APPROVALS}{row['id']}/deny", token=token, expected_status=200
            )
        _cleanup(
            api_client, token, conversation_id=conversation["id"], agent_id=agent["id"]
        )
