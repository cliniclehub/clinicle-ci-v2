"""Browser sandbox policy: SSRF guard, domain allow-list, and action budgets."""

from __future__ import annotations

import ipaddress
import os
import socket
from dataclasses import dataclass, field
from typing import Any, Callable, Dict, List, Optional
from urllib.parse import urlparse

from app.common.business_exceptions import BadRequestError

DEFAULT_MAX_ACTIONS = 60
HARD_MAX_ACTIONS = 500
DEFAULT_ACTION_TIMEOUT_MS = 15000
MAX_TEXT_CHARS = 20000
MAX_TYPE_CHARS = 2000
MAX_ARTIFACT_BYTES = 2 * 1024 * 1024
ALLOWED_SCHEMES = ("http", "https")

Resolver = Callable[[str], List[str]]


def browser_feature_enabled() -> bool:
    """Feature flag for browser tools and sessions (default off)."""
    return os.getenv("INTELLIGENCE_BROWSER_ENABLED", "").strip().lower() in ("1", "true", "yes", "on")


def _first(raw: Dict[str, Any], *keys: str, default: Any = None) -> Any:
    for key in keys:
        if key in raw and raw[key] is not None:
            return raw[key]
    return default


@dataclass
class BrowserPolicy:
    allowed_domains: List[str] = field(default_factory=list)
    max_actions: int = DEFAULT_MAX_ACTIONS
    action_timeout_ms: int = DEFAULT_ACTION_TIMEOUT_MS
    viewport_width: int = 1280
    viewport_height: int = 800
    headless: bool = True
    record_steps: bool = False
    #: Local development only: lets sessions reach loopback/private hosts.
    allow_private_network: bool = False

    @classmethod
    def from_profile(cls, profile: Optional[Dict[str, Any]], *, extra_domains: Optional[List[str]] = None) -> "BrowserPolicy":
        raw = profile if isinstance(profile, dict) else {}
        domains = _first(raw, "allowedDomains", "allowed_domains", default=[]) or []
        merged = [str(d).strip().lower() for d in list(domains) + list(extra_domains or []) if str(d).strip()]
        try:
            max_actions = int(_first(raw, "maxActions", "max_actions", default=DEFAULT_MAX_ACTIONS))
        except (TypeError, ValueError):
            max_actions = DEFAULT_MAX_ACTIONS
        return cls(
            allowed_domains=sorted(set(merged)),
            max_actions=max(1, min(max_actions, HARD_MAX_ACTIONS)),
            viewport_width=int(_first(raw, "viewportWidth", "viewport_width", default=1280)),
            viewport_height=int(_first(raw, "viewportHeight", "viewport_height", default=800)),
            headless=bool(_first(raw, "headless", default=True)),
            record_steps=bool(_first(raw, "recordSteps", "record_steps", default=False)),
            allow_private_network=os.getenv("INTELLIGENCE_BROWSER_ALLOW_PRIVATE", "").strip().lower()
            in ("1", "true", "yes", "on"),
        )


def _default_resolver(host: str) -> List[str]:
    try:
        infos = socket.getaddrinfo(host, None)
    except socket.gaierror:
        return []
    return sorted({info[4][0] for info in infos})


def _is_blocked_ip(raw_ip: str) -> bool:
    try:
        ip = ipaddress.ip_address(raw_ip.split("%")[0])
    except ValueError:
        return True
    return bool(
        ip.is_private
        or ip.is_loopback
        or ip.is_link_local
        or ip.is_multicast
        or ip.is_reserved
        or ip.is_unspecified
    )


def host_matches(host: str, allowed: List[str]) -> bool:
    host = host.lower().rstrip(".")
    return any(host == d or host.endswith("." + d) for d in allowed)


def validate_url(url: str, policy: BrowserPolicy, resolver: Optional[Resolver] = None) -> str:
    """Return the normalized URL or raise BadRequestError when the sandbox forbids it."""
    parsed = urlparse((url or "").strip())
    if parsed.scheme not in ALLOWED_SCHEMES or not parsed.hostname:
        raise BadRequestError("Only absolute http(s) URLs are allowed in the browser sandbox")
    if parsed.username or parsed.password:
        raise BadRequestError("URLs with embedded credentials are not allowed")
    host = parsed.hostname.lower().rstrip(".")
    if policy.allowed_domains and not host_matches(host, policy.allowed_domains):
        raise BadRequestError(f"Domain '{host}' is not in this browser profile's allow-list")
    if not policy.allow_private_network:
        if host in ("localhost",) or host.endswith(".localhost") or host.endswith(".internal"):
            raise BadRequestError("Private network targets are blocked in the browser sandbox")
        try:
            literal = ipaddress.ip_address(host)
            addresses = [str(literal)]
        except ValueError:
            addresses = (resolver or _default_resolver)(host)
        if not addresses:
            raise BadRequestError(f"Could not resolve host '{host}'")
        if any(_is_blocked_ip(addr) for addr in addresses):
            raise BadRequestError("Private network targets are blocked in the browser sandbox")
    return parsed.geturl()
