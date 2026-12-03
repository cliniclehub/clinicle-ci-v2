"""Approval modes + per-tool gating (port of legacy ask|edits|auto|full|custom)."""

from __future__ import annotations

from typing import Any, Dict, FrozenSet, Iterable, Optional

#: Legacy product modes.
MODE_ASK = "ask"
MODE_EDITS = "edits"
MODE_AUTO = "auto"
MODE_FULL = "full"
MODE_CUSTOM = "custom"
#: Hold the whole turn for a human (pre-parity hosted mode, kept for compatibility).
MODE_MANUAL_ONLY = "manual_only"

APPROVAL_MODES: FrozenSet[str] = frozenset(
    {MODE_ASK, MODE_EDITS, MODE_AUTO, MODE_FULL, MODE_CUSTOM}
)
#: Every value accepted for `agents.approval_level` (modes + hosted legacy aliases).
APPROVAL_LEVELS: FrozenSet[str] = APPROVAL_MODES | {MODE_MANUAL_ONLY, "require_approval"}

_LEVEL_ALIASES = {"require_approval": MODE_ASK}

RISK_READ = "read"
RISK_WRITE = "write"
RISK_EXTERNAL = "external"
RISK_DESTRUCTIVE = "destructive"
TOOL_RISKS: FrozenSet[str] = frozenset(
    {RISK_READ, RISK_WRITE, RISK_EXTERNAL, RISK_DESTRUCTIVE}
)

DECISION_ALLOW = "allow"
DECISION_ASK = "ask"
DECISION_DENY = "deny"

# Risks that auto-run per mode; anything else is held for approval.
_AUTO_RISKS: Dict[str, FrozenSet[str]] = {
    MODE_ASK: frozenset({RISK_READ}),
    MODE_EDITS: frozenset({RISK_READ, RISK_WRITE}),
    MODE_AUTO: frozenset({RISK_READ, RISK_WRITE, RISK_EXTERNAL}),
    MODE_FULL: TOOL_RISKS,
}

_DEFAULT_CUSTOM_ASK_RISKS: FrozenSet[str] = frozenset(
    {RISK_WRITE, RISK_EXTERNAL, RISK_DESTRUCTIVE}
)


def normalize_approval_mode(level: Optional[str]) -> str:
    """Map a stored `approval_level` to a runtime mode (unknown values fail closed to ask)."""
    cleaned = (level or "").strip()
    cleaned = _LEVEL_ALIASES.get(cleaned, cleaned)
    if cleaned == MODE_MANUAL_ONLY or cleaned in APPROVAL_MODES:
        return cleaned
    return MODE_ASK


def _names(policy: Dict[str, Any], key: str) -> FrozenSet[str]:
    raw = policy.get(key)
    if not isinstance(raw, (list, tuple, set, frozenset)):
        return frozenset()
    return frozenset(str(item).strip() for item in raw if str(item).strip())


def tool_policy_from_access(access_config: Any) -> Dict[str, Any]:
    """Extract `toolPolicy` from agent access_config (always returns a dict)."""
    if not isinstance(access_config, dict):
        return {}
    policy = access_config.get("toolPolicy")
    return policy if isinstance(policy, dict) else {}


def tool_policy_for_agent(agent: Any) -> Dict[str, Any]:
    """Effective tool policy: first-class `tool_scope` column wins per key over legacy
    `access_config.toolPolicy`."""
    legacy = tool_policy_from_access(getattr(agent, "access_config", None))
    scope = getattr(agent, "tool_scope", None)
    if not isinstance(scope, dict) or not scope:
        return dict(legacy)

    def pick(*keys: str) -> Any:
        for key in keys:
            if scope.get(key):
                return scope[key]
        return None

    first_class = {
        "allow": pick("allow"),
        "deny": pick("deny"),
        "alwaysAllow": pick("alwaysAllow", "always_allow"),
        "alwaysAsk": pick("alwaysAsk", "always_ask"),
        "approveRisks": pick("approveRisks", "approve_risks"),
    }
    return {**legacy, **{k: v for k, v in first_class.items() if v}}


def is_tool_allowed(name: str, policy: Dict[str, Any]) -> bool:
    """Exposure filter: deny list always wins; a non-empty allow list is exclusive."""
    if name in _names(policy, "deny"):
        return False
    allow = _names(policy, "allow")
    return not allow or name in allow


def decide_tool_approval(
    mode: str,
    tool_name: str,
    risk: str,
    policy: Optional[Dict[str, Any]] = None,
) -> str:
    """Return allow | ask | deny for one tool call.

    Order: deny list > alwaysAsk > alwaysAllow > mode matrix.
    `custom` asks for `approveRisks` (default write/external/destructive).
    """
    policy = policy or {}
    if not is_tool_allowed(tool_name, policy):
        return DECISION_DENY
    if tool_name in _names(policy, "alwaysAsk"):
        return DECISION_ASK
    if tool_name in _names(policy, "alwaysAllow"):
        return DECISION_ALLOW

    normalized = normalize_approval_mode(mode)
    if normalized == MODE_MANUAL_ONLY:
        return DECISION_ASK
    if normalized == MODE_CUSTOM:
        ask_risks = _names(policy, "approveRisks") or _DEFAULT_CUSTOM_ASK_RISKS
        return DECISION_ASK if risk in ask_risks else DECISION_ALLOW

    auto = _AUTO_RISKS.get(normalized, _AUTO_RISKS[MODE_ASK])
    return DECISION_ALLOW if risk in auto else DECISION_ASK


def filter_tool_names(names: Iterable[str], policy: Dict[str, Any]) -> list[str]:
    return [name for name in names if is_tool_allowed(name, policy)]
