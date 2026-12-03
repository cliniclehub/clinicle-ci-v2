"""Approval modes and per-tool gating (legacy ask|edits|auto|full|custom)."""

from __future__ import annotations

import pytest

from app.intelligence_runtime.approval_policy import (
    DECISION_ALLOW,
    DECISION_ASK,
    DECISION_DENY,
    decide_tool_approval,
    is_tool_allowed,
    normalize_approval_mode,
    tool_policy_from_access,
)


@pytest.mark.parametrize(
    "level,expected",
    [
        ("ask", "ask"),
        ("edits", "edits"),
        ("auto", "auto"),
        ("full", "full"),
        ("custom", "custom"),
        ("manual_only", "manual_only"),
        ("require_approval", "ask"),
        ("nonsense", "ask"),
        (None, "ask"),
    ],
)
def test_normalize_approval_mode(level, expected):
    assert normalize_approval_mode(level) == expected


@pytest.mark.parametrize(
    "mode,risk,expected",
    [
        ("ask", "read", DECISION_ALLOW),
        ("ask", "write", DECISION_ASK),
        ("ask", "external", DECISION_ASK),
        ("edits", "write", DECISION_ALLOW),
        ("edits", "external", DECISION_ASK),
        ("auto", "external", DECISION_ALLOW),
        ("auto", "destructive", DECISION_ASK),
        ("full", "destructive", DECISION_ALLOW),
        ("manual_only", "read", DECISION_ASK),
        ("custom", "read", DECISION_ALLOW),
        ("custom", "write", DECISION_ASK),
    ],
)
def test_mode_matrix(mode, risk, expected):
    assert decide_tool_approval(mode, "some_tool", risk, {}) == expected


def test_custom_approve_risks_override():
    policy = {"approveRisks": ["external"]}
    assert decide_tool_approval("custom", "memory_write", "write", policy) == DECISION_ALLOW
    assert decide_tool_approval("custom", "http_webhook", "external", policy) == DECISION_ASK


def test_deny_beats_always_allow_and_full():
    policy = {"deny": ["http_webhook"], "alwaysAllow": ["http_webhook"]}
    assert decide_tool_approval("full", "http_webhook", "external", policy) == DECISION_DENY


def test_always_ask_beats_always_allow_and_mode():
    policy = {"alwaysAsk": ["memory_read"], "alwaysAllow": ["memory_read"]}
    assert decide_tool_approval("full", "memory_read", "read", policy) == DECISION_ASK


def test_always_allow_bypasses_mode():
    policy = {"alwaysAllow": ["memory_write"]}
    assert decide_tool_approval("ask", "memory_write", "write", policy) == DECISION_ALLOW


def test_allow_list_is_exclusive():
    policy = {"allow": ["echo"]}
    assert is_tool_allowed("echo", policy) is True
    assert is_tool_allowed("memory_read", policy) is False
    assert decide_tool_approval("full", "memory_read", "read", policy) == DECISION_DENY


def test_tool_policy_from_access_defaults():
    assert tool_policy_from_access(None) == {}
    assert tool_policy_from_access({"toolPolicy": "bad"}) == {}
    assert tool_policy_from_access({"toolPolicy": {"deny": ["x"]}}) == {"deny": ["x"]}


def test_agent_schema_accepts_legacy_modes_and_normalizes_alias():
    import pytest as _pytest

    from app.v1.agents.schema import AgentCreate, AgentUpdate

    assert AgentCreate(name="a").approval_level == "ask"
    for mode in ("ask", "edits", "auto", "full", "custom", "manual_only"):
        assert AgentCreate(name="a", approval_level=mode).approval_level == mode
    assert AgentCreate(name="a", approval_level="require_approval").approval_level == "ask"
    assert AgentUpdate(approval_level="full").approval_level == "full"
    assert AgentUpdate().approval_level is None
    with _pytest.raises(ValueError):
        AgentCreate(name="a", approval_level="yolo")
    with _pytest.raises(ValueError):
        AgentUpdate(approval_level="yolo")
