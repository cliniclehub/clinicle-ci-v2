"""Slack / webhook outbound using vault secret refs from intelligence settings."""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any, Dict, Optional
from uuid import UUID

import httpx
from sqlalchemy.orm import Session

from app.common.app_logger import get_logger
from app.intelligence_runtime.providers import _settings_sections, resolve_secret

class_logger = get_logger(__name__)

SLACK_API = "https://slack.com/api/chat.postMessage"


@dataclass
class OutboundResult:
    status: str  # sent | skipped | failed
    target_ref: Optional[str] = None
    detail: Optional[Dict[str, Any]] = None


def resolve_vault_ref(db: Session, organization_id: UUID, ref: Optional[str]) -> Optional[str]:
    if not ref:
        return None
    sections = _settings_sections(db, organization_id)
    return resolve_secret(sections.get("vault") or {}, ref)


def post_slack_message(
    *,
    bot_token: str,
    channel_id: str,
    text: str,
    username: Optional[str] = None,
    client: Optional[httpx.Client] = None,
) -> OutboundResult:
    """POST chat.postMessage. Never logs the token.

    Tokens starting with ``xoxb-mock-`` (or ``xoxb-test-``) short-circuit to a successful
    mock delivery so workspace hooks can be integration-tested without a real Slack app.
    """
    if not channel_id or not str(channel_id).strip():
        return OutboundResult(status="skipped", detail={"reason": "missing_channel_id"})
    if not text or not str(text).strip():
        return OutboundResult(status="skipped", detail={"reason": "empty_text"})

    token = bot_token.strip()
    if token.startswith("xoxb-mock-") or token.startswith("xoxb-test-"):
        return OutboundResult(
            status="sent",
            target_ref=channel_id,
            detail={"mock": True, "ts": "0000.0000", "channel": channel_id, "username": username},
        )

    payload: Dict[str, Any] = {"channel": channel_id, "text": text}
    if username:
        payload["username"] = username
    headers = {
        "Authorization": f"Bearer {token}",
        "Content-Type": "application/json; charset=utf-8",
    }
    owns_client = client is None
    http = client or httpx.Client(timeout=15.0)
    try:
        response = http.post(SLACK_API, headers=headers, json=payload)
        body: Dict[str, Any]
        try:
            body = response.json()
        except Exception:  # noqa: BLE001
            body = {"raw": response.text[:200]}
        if response.status_code >= 400 or not body.get("ok"):
            return OutboundResult(
                status="failed",
                target_ref=channel_id,
                detail={
                    "httpStatus": response.status_code,
                    "error": body.get("error") or "slack_request_failed",
                },
            )
        return OutboundResult(
            status="sent",
            target_ref=channel_id,
            detail={"ts": body.get("ts"), "channel": body.get("channel")},
        )
    except httpx.HTTPError as exc:
        class_logger.get_method_logger("post_slack_message").warning(
            "Slack delivery failed",
            extra={"error": type(exc).__name__},
        )
        return OutboundResult(
            status="failed",
            target_ref=channel_id,
            detail={"error": type(exc).__name__},
        )
    finally:
        if owns_client:
            http.close()


def post_webhook(
    *,
    url: str,
    text: str,
    secret: Optional[str] = None,
    client: Optional[httpx.Client] = None,
) -> OutboundResult:
    headers = {"Content-Type": "application/json"}
    if secret:
        headers["X-Webhook-Secret"] = secret
    owns_client = client is None
    http = client or httpx.Client(timeout=15.0)
    try:
        response = http.post(url, headers=headers, json={"text": text})
        if response.status_code >= 400:
            return OutboundResult(
                status="failed",
                target_ref=url[:120],
                detail={"httpStatus": response.status_code},
            )
        return OutboundResult(status="sent", target_ref=url[:120], detail={"httpStatus": response.status_code})
    except httpx.HTTPError as exc:
        return OutboundResult(status="failed", target_ref=url[:120], detail={"error": type(exc).__name__})
    finally:
        if owns_client:
            http.close()
