"""Who a forwarded request is from, as the Node server vouches for it.

The Node server stays the front door: it authenticates the request and runs the visibility and access gates, then
forwards the route to this app with one header, `x-clinicle-principal`:

    v1.<base64url(JSON claims)>.<base64url(HMAC-SHA256(key, "v1." + base64url(JSON claims)))>

The key is new for every launch of this process and reaches it only on stdin (sidecar.py), so nothing else on the
machine can mint the header. The server's own calls (its shadow comparisons and its liveness ping) are signed under a
prefix of their own, `s1.` (INTERNAL_VERSION), which its forwarding never signs: the app's `/internal/*` paths take only
those, and every other path only forwarded ones (app.py). The claims bind the method and path, carry a request id that
may be used once, and expire after a short skew window. This app never grants trust of its own: a request without a
valid header is refused. The Node side is be/ai/server/python-app/principal.ts; tests/crosslang checks that the two
agree.
"""

from __future__ import annotations

import base64
import binascii
import hashlib
import hmac
import json
import threading
import time
from collections import OrderedDict
from collections.abc import Callable, Mapping
from dataclasses import dataclass, field, replace
from typing import Final, Literal, cast

PRINCIPAL_HEADER: Final = "x-clinicle-principal"
VERSION: Final = "v1"
# The server's own calls to this app, never a forwarded request's (be/ai/server/python-app/principal.ts).
INTERNAL_VERSION: Final = "s1"
MAX_SKEW_MS: Final = 30_000
_MAX_HEADER_BYTES: Final = 8_192
_MAX_REMEMBERED: Final = 50_000


class PrincipalError(Exception):
    """The header is missing, malformed, forged, stale or replayed. The message is safe to send back."""


@dataclass(frozen=True, slots=True)
class SessionClaims:
    id: str
    user_id: str | None = None
    email: str | None = None
    team_role: Literal["owner", "admin", "member"] | None = None
    owner: str | None = None
    cookie_only: bool = False
    token: bool = False


@dataclass(frozen=True, slots=True)
class Principal:
    """The authenticated caller, as the Node server's `RequestAuth` described it."""

    kind: Literal["loopback", "session"]
    scopes: tuple[Literal["admin", "client"], ...]
    request_id: str
    issued_at_ms: int
    trust: Literal["service"] | None = None
    companion_device: str | None = None
    via: Literal["bearer", "cookie", "ticket"] | None = None
    session: SessionClaims | None = None
    # What the route group was told of the Node server for this request (`ctx`, groups.ts `context`), signed with it.
    context: Mapping[str, object] = field(default_factory=dict[str, object])
    # Signed for the server's own call (INTERNAL_VERSION), not for a request it forwarded.
    internal: bool = False

    @property
    def has_admin_scope(self) -> bool:
        """The session's `admin` scope, which the owner and every admin hold alike. It never tells the owner apart: an
        owner-only route takes the owner decision Node signs into the request, never this."""
        return "admin" in self.scopes


def is_server_call(principal: object) -> bool:
    """Whether `principal` is the one the server signs for its own calls (`s1.`, which its forwarding never signs). A
    forwarded caller's principal may be loopback with service trust too: it never opens the server's own endpoints."""
    return (
        isinstance(principal, Principal)
        and principal.internal
        and principal.kind == "loopback"
        and principal.trust == "service"
    )


def _b64url(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode("ascii")


def _unb64url(text: str) -> bytes:
    if not text or any(char not in "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_" for char in text):
        raise PrincipalError("malformed principal")
    try:
        return base64.urlsafe_b64decode(text + "=" * (-len(text) % 4))
    except (binascii.Error, ValueError) as error:
        raise PrincipalError("malformed principal") from error


def _mac(key: bytes, payload: str, version: str = VERSION) -> bytes:
    return hmac.new(key, f"{version}.{payload}".encode("ascii"), hashlib.sha256).digest()


def sign_principal(key: bytes, claims: dict[str, object], *, internal: bool = False) -> str:
    """The header value for these claims (`internal`: for the server's own call). Production signs in Node; this exists
    for tests and must match it."""
    version = INTERNAL_VERSION if internal else VERSION
    payload = _b64url(json.dumps(claims, separators=(",", ":"), ensure_ascii=False).encode("utf-8"))
    return f"{version}.{payload}.{_b64url(_mac(key, payload, version))}"


class PrincipalVerifier:
    """Checks headers against one launch's key, and remembers request ids so each is accepted once."""

    def __init__(self, key: bytes, clock_ms: Callable[[], int] | None = None) -> None:
        if len(key) < 32:
            raise ValueError("the principal key must be at least 32 bytes")
        self._key = key
        self._clock_ms = clock_ms or (lambda: time.time_ns() // 1_000_000)
        self._seen: OrderedDict[str, int] = OrderedDict()
        self._lock = threading.Lock()

    def verify(self, header: str | None, method: str, path: str) -> Principal:
        if not header:
            raise PrincipalError("this app answers only requests the server forwards")
        if len(header) > _MAX_HEADER_BYTES:
            raise PrincipalError("malformed principal")
        version, _, rest = header.partition(".")
        payload, _, signature = rest.partition(".")
        if version not in (VERSION, INTERNAL_VERSION) or not payload or not signature:
            raise PrincipalError("malformed principal")
        if not hmac.compare_digest(_unb64url(signature), _mac(self._key, payload, version)):
            raise PrincipalError("principal signature does not match")
        try:
            claims = json.loads(_unb64url(payload).decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError) as error:
            raise PrincipalError("malformed principal") from error
        if not isinstance(claims, dict):
            raise PrincipalError("malformed principal")
        principal = _principal_from(cast(dict[str, object], claims), method, path)
        context = cast(dict[str, object], claims).get("ctx", {})
        if not isinstance(context, dict):
            raise PrincipalError("principal claim ctx is invalid")
        principal = replace(principal, context=cast(dict[str, object], context), internal=version == INTERNAL_VERSION)
        now = self._clock_ms()
        if abs(now - principal.issued_at_ms) > MAX_SKEW_MS:
            raise PrincipalError("principal has expired")
        self._remember(principal.request_id, now)
        return principal

    def _remember(self, request_id: str, now: int) -> None:
        with self._lock:
            oldest_kept = now - 2 * MAX_SKEW_MS
            while self._seen and (next(iter(self._seen.values())) < oldest_kept or len(self._seen) >= _MAX_REMEMBERED):
                self._seen.popitem(last=False)
            if request_id in self._seen:
                raise PrincipalError("principal was already used")
            self._seen[request_id] = now


def _text(claims: dict[str, object], name: str, *, required: bool = False, limit: int = 512) -> str | None:
    value = claims.get(name)
    if value is None and not required:
        return None
    if not isinstance(value, str) or not value or len(value) > limit:
        raise PrincipalError(f"principal claim {name} is invalid")
    return value


def _principal_from(claims: dict[str, object], method: str, path: str) -> Principal:
    if claims.get("method") != method or claims.get("path") != path:
        raise PrincipalError("principal was issued for another request")
    request_id = _text(claims, "rid", required=True, limit=64)
    issued = claims.get("iat")
    if not isinstance(issued, int) or isinstance(issued, bool):
        raise PrincipalError("principal claim iat is invalid")
    auth = claims.get("auth")
    if not isinstance(auth, dict):
        raise PrincipalError("principal claim auth is invalid")
    auth = cast(dict[str, object], auth)
    raw_scopes = auth.get("scopes")
    if not isinstance(raw_scopes, list) or not raw_scopes:
        raise PrincipalError("principal claim scopes is invalid")
    scopes: list[Literal["admin", "client"]] = []
    for scope in cast(list[object], raw_scopes):
        if scope not in ("admin", "client"):
            raise PrincipalError("principal claim scopes is invalid")
        scopes.append(scope)
    kind = auth.get("kind")
    assert request_id is not None
    if kind == "loopback":
        trust = auth.get("trust")
        if trust not in (None, "service"):
            raise PrincipalError("principal claim trust is invalid")
        return Principal(
            kind="loopback",
            scopes=tuple(scopes),
            request_id=request_id,
            issued_at_ms=issued,
            trust=trust,
            companion_device=_text(auth, "companionDevice", limit=256),
        )
    if kind == "session":
        via = auth.get("via")
        if via not in ("bearer", "cookie", "ticket"):
            raise PrincipalError("principal claim via is invalid")
        session = auth.get("session")
        if not isinstance(session, dict):
            raise PrincipalError("principal claim session is invalid")
        session = cast(dict[str, object], session)
        team_role = session.get("teamRole")
        if team_role not in (None, "owner", "admin", "member"):
            raise PrincipalError("principal claim teamRole is invalid")
        session_id = _text(session, "id", required=True, limit=128)
        assert session_id is not None
        return Principal(
            kind="session",
            scopes=tuple(scopes),
            request_id=request_id,
            issued_at_ms=issued,
            via=via,
            session=SessionClaims(
                id=session_id,
                user_id=_text(session, "userId", limit=256),
                email=_text(session, "email", limit=320),
                team_role=team_role,
                owner=_text(session, "owner", limit=254),
                cookie_only=session.get("cookieOnly") is True,
                token=session.get("token") is True,
            ),
        )
    raise PrincipalError("principal claim kind is invalid")
