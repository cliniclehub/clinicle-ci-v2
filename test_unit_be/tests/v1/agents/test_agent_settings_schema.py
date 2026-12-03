"""Structured Bot Settings sections validate and never accept raw secrets."""

from __future__ import annotations

import pytest
from pydantic import ValidationError

from app.v1.agents.settings_schema import (
    ComputerAccess,
    ConnectorGrant,
    McpServer,
    OutboundPolicy,
    SlackConfig,
    ToolScope,
    validate_cwd,
)


def test_computer_mode_validated():
    assert ComputerAccess(mode="browser").mode == "browser"
    with pytest.raises(ValidationError):
        ComputerAccess(mode="root-shell")


def test_mcp_http_requires_url_without_credentials():
    ok = McpServer(id="docs", name="Docs", transport="http", url="https://mcp.example.com/sse")
    assert ok.enabled
    with pytest.raises(ValidationError):
        McpServer(id="docs", name="Docs", transport="http", url=None)
    with pytest.raises(ValidationError):
        McpServer(id="docs", name="Docs", transport="http", url="https://u:p@host/")
    with pytest.raises(ValidationError):
        McpServer(id="docs", name="Docs", transport="stdio")


def test_tool_scope_policy_shape_and_risk_validation():
    scope = ToolScope(allow=["echo"], always_allow=["memory_read"], approve_risks=["read", "read", "write"])
    assert scope.to_policy() == {
        "allow": ["echo"],
        "alwaysAllow": ["memory_read"],
        "approveRisks": ["read", "write"],
    }
    with pytest.raises(ValidationError):
        ToolScope(approve_risks=["nuclear"])
    with pytest.raises(ValidationError):
        ToolScope(deny=["bad name!"])


def test_slack_rejects_raw_tokens():
    with pytest.raises(ValidationError):
        SlackConfig(bot_token_ref="xoxb-123456789012-abcdef")
    assert SlackConfig(bot_token_ref="slack_bot").bot_token_ref == "slack_bot"


def test_outbound_hosts_must_be_bare():
    assert OutboundPolicy(allowed_hosts=["API.example.com", "api.example.com"]).allowed_hosts == ["api.example.com"]
    with pytest.raises(ValidationError):
        OutboundPolicy(allowed_hosts=["https://x.com/path"])


def test_connector_grant_slug():
    assert ConnectorGrant(connector="google-drive", scopes=["read"]).connector == "google-drive"
    with pytest.raises(ValidationError):
        ConnectorGrant(connector="Bad Name")


def test_cwd_rejects_traversal():
    assert validate_cwd(" src/app ") == "src/app"
    assert validate_cwd("") is None
    with pytest.raises(ValueError):
        validate_cwd("../etc")
