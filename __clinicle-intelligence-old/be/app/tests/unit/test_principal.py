"""The principal header: accepted when Node signed it for this request, refused in every other case."""

from __future__ import annotations

import pytest

from clinicle_app.core.principal import MAX_SKEW_MS, PrincipalError, PrincipalVerifier, sign_principal

KEY = bytes(range(32))
NOW = 1_732_406_400_000


def claims(**overrides: object) -> dict[str, object]:
    base: dict[str, object] = {
        "rid": "req-1",
        "iat": NOW,
        "method": "GET",
        "path": "/api/python/health",
        "auth": {"kind": "loopback", "scopes": ["admin", "client"]},
    }
    base.update(overrides)
    return base


def verifier(now: int = NOW) -> PrincipalVerifier:
    return PrincipalVerifier(KEY, clock_ms=lambda: now)


def test_accepts_a_loopback_principal() -> None:
    principal = verifier().verify(sign_principal(KEY, claims()), "GET", "/api/python/health")
    assert principal.kind == "loopback"
    assert principal.scopes == ("admin", "client")
    assert principal.has_admin_scope
    assert principal.request_id == "req-1"


def test_accepts_a_session_principal() -> None:
    session_claims = claims(
        auth={
            "kind": "session",
            "via": "cookie",
            "scopes": ["client"],
            "session": {"id": "s_1", "email": "staff@example.test", "teamRole": "member", "cookieOnly": True},
        }
    )
    principal = verifier().verify(sign_principal(KEY, session_claims), "GET", "/api/python/health")
    assert principal.kind == "session"
    assert principal.via == "cookie"
    assert not principal.has_admin_scope
    assert principal.session is not None
    assert principal.session.email == "staff@example.test"
    assert principal.session.cookie_only


def test_refuses_a_missing_header() -> None:
    with pytest.raises(PrincipalError, match="only requests the server forwards"):
        verifier().verify(None, "GET", "/api/python/health")


def test_refuses_another_key() -> None:
    forged = sign_principal(bytes(32), claims())
    with pytest.raises(PrincipalError, match="signature"):
        verifier().verify(forged, "GET", "/api/python/health")


def test_refuses_edited_claims() -> None:
    header = sign_principal(KEY, claims())
    version, payload, signature = header.split(".")
    other_payload = sign_principal(KEY, claims(auth={"kind": "loopback", "scopes": ["admin"]})).split(".")[1]
    assert other_payload != payload
    with pytest.raises(PrincipalError, match="signature"):
        verifier().verify(f"{version}.{other_payload}.{signature}", "GET", "/api/python/health")


OTHER_REQUESTS = [("POST", "/api/python/health"), ("GET", "/api/python/other"), ("GET", "/api/python/health/")]


@pytest.mark.parametrize(("method", "path"), OTHER_REQUESTS)
def test_refuses_a_principal_issued_for_another_request(method: str, path: str) -> None:
    with pytest.raises(PrincipalError, match="another request"):
        verifier().verify(sign_principal(KEY, claims()), method, path)


@pytest.mark.parametrize("skew", [MAX_SKEW_MS + 1, -(MAX_SKEW_MS + 1)])
def test_refuses_a_stale_or_future_principal(skew: int) -> None:
    with pytest.raises(PrincipalError, match="expired"):
        verifier(now=NOW + skew).verify(sign_principal(KEY, claims()), "GET", "/api/python/health")


def test_refuses_a_replayed_request_id() -> None:
    check = verifier()
    header = sign_principal(KEY, claims())
    check.verify(header, "GET", "/api/python/health")
    with pytest.raises(PrincipalError, match="already used"):
        check.verify(header, "GET", "/api/python/health")


@pytest.mark.parametrize("header", ["", "v2.abc.def", "v1..", "v1.abc", "v1.!!!.???", "v1." + "a" * 9000 + ".b"])
def test_refuses_malformed_headers(header: str) -> None:
    with pytest.raises(PrincipalError):
        verifier().verify(header, "GET", "/api/python/health")


@pytest.mark.parametrize(
    "auth",
    [
        {"kind": "loopback", "scopes": []},
        {"kind": "loopback", "scopes": ["root"]},
        {"kind": "loopback", "scopes": ["admin"], "trust": "owner"},
        {"kind": "session", "via": "bearer", "scopes": ["admin"]},
        {"kind": "session", "via": "smoke", "scopes": ["admin"], "session": {"id": "s"}},
        {"kind": "session", "via": "bearer", "scopes": ["admin"], "session": {"id": "s", "teamRole": "king"}},
        {"kind": "robot", "scopes": ["admin"]},
    ],
)
def test_refuses_claims_outside_the_known_shapes(auth: dict[str, object]) -> None:
    with pytest.raises(PrincipalError):
        verifier().verify(sign_principal(KEY, claims(auth=auth)), "GET", "/api/python/health")


def test_refuses_a_short_key() -> None:
    with pytest.raises(ValueError, match="32 bytes"):
        PrincipalVerifier(b"short")
