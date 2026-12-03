"""Agent-facing browser tool handlers (agent_browser_* parity subset).

Handlers share the same sandbox policy and session registry as the REST session API, so
every agent action is domain-checked, budgeted, and recorded as evidence.
"""

from __future__ import annotations

from typing import Any, Dict, Optional

from app.common.app_logger import get_logger
from app.common.business_exceptions import BadRequestError
from app.intelligence_runtime.browser.policy import browser_feature_enabled
from app.v1.computer.schema import SessionActionRequest
from app.v1.computer.services import ComputerSessionService

class_logger = get_logger(__name__)


def _run(action: str, args: Dict[str, Any], ctx: Any) -> Dict[str, Any]:
    if not browser_feature_enabled():
        return {"ok": False, "error": "Browser tools are disabled on this deployment"}
    if ctx.db is None or ctx.organization_id is None:
        return {"ok": False, "error": "Browser session is unavailable"}
    try:
        session = ComputerSessionService.get_or_create_agent_session(
            ctx.db, ctx.organization_id, ctx.user_id, ctx.agent_id
        )
        result = ComputerSessionService.execute_action(
            ctx.db, ctx.organization_id, session.id, SessionActionRequest(action=action, args=args)
        )
    except BadRequestError as exc:
        return {"ok": False, "error": str(getattr(exc, "message", None) or exc)[:300]}
    result["sessionId"] = str(session.id)
    if "text" in result:
        result["text"] = result["text"][:4000]
    return result


def browser_navigate(args: Dict[str, Any], ctx: Any) -> Dict[str, Any]:
    return _run("navigate", {"url": args.get("url")}, ctx)


def browser_click(args: Dict[str, Any], ctx: Any) -> Dict[str, Any]:
    return _run("click", {"selector": args.get("selector")}, ctx)


def browser_type(args: Dict[str, Any], ctx: Any) -> Dict[str, Any]:
    return _run(
        "type",
        {"selector": args.get("selector"), "text": args.get("text"), "submit": bool(args.get("submit"))},
        ctx,
    )


def browser_extract_text(args: Dict[str, Any], ctx: Any) -> Dict[str, Any]:
    return _run("extract_text", {"selector": args.get("selector")}, ctx)


def browser_screenshot(_args: Dict[str, Any], ctx: Any) -> Dict[str, Any]:
    return _run("screenshot", {}, ctx)


BROWSER_TOOL_DEFS = [
    {
        "name": "browser_navigate",
        "description": "Open a URL in the sandboxed browser (http/https, allow-listed domains only).",
        "handler": browser_navigate,
        "risk": "external",
        "parameters": {"type": "object", "properties": {"url": {"type": "string"}}, "required": ["url"]},
    },
    {
        "name": "browser_extract_text",
        "description": "Read visible text from the current page (optionally scoped by CSS selector).",
        "handler": browser_extract_text,
        "risk": "read",
        "parameters": {"type": "object", "properties": {"selector": {"type": "string"}}},
    },
    {
        "name": "browser_screenshot",
        "description": "Capture a screenshot of the current page as evidence.",
        "handler": browser_screenshot,
        "risk": "read",
        "parameters": {"type": "object", "properties": {}},
    },
    {
        "name": "browser_click",
        "description": "Click an element on the current page by CSS selector.",
        "handler": browser_click,
        "risk": "write",
        "parameters": {"type": "object", "properties": {"selector": {"type": "string"}}, "required": ["selector"]},
    },
    {
        "name": "browser_type",
        "description": "Type text into a form field by CSS selector; optionally press Enter.",
        "handler": browser_type,
        "risk": "write",
        "parameters": {
            "type": "object",
            "properties": {
                "selector": {"type": "string"},
                "text": {"type": "string"},
                "submit": {"type": "boolean"},
            },
            "required": ["selector", "text"],
        },
    },
]
