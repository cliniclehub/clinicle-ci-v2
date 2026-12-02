"""The ASGI app: nothing is served without a principal, and errors keep the Node server's shape."""

from __future__ import annotations

import time

from fastapi.testclient import TestClient

from clinicle_app.app import AppServices, create_app
from clinicle_app.core.principal import PrincipalVerifier, sign_principal

KEY = bytes(range(1, 33))


def client() -> TestClient:
    return TestClient(create_app(PrincipalVerifier(KEY)), base_url="http://python-app")


def principal_for(method: str, path: str, rid: str, scopes: list[str] | None = None) -> dict[str, str]:
    claims: dict[str, object] = {
        "rid": rid,
        "iat": time.time_ns() // 1_000_000,
        "method": method,
        "path": path,
        "auth": {"kind": "loopback", "scopes": scopes or ["admin", "client"]},
    }
    return {"x-clinicle-principal": sign_principal(KEY, claims)}


def test_health_answers_a_forwarded_request() -> None:
    response = client().get("/api/python/health", headers=principal_for("GET", "/api/python/health", "r1"))
    assert response.status_code == 200
    body = response.json()
    assert body["ok"] is True
    assert body["service"] == "clinicle-app"
    assert body["principal"] == {"kind": "loopback", "scopes": ["admin", "client"]}


def test_every_route_refuses_a_request_without_a_principal() -> None:
    for path in ("/api/python/health", "/api/anything", "/docs", "/openapi.json"):
        response = client().get(path)
        assert response.status_code == 401
        assert response.json() == {"error": "this app answers only requests the server forwards"}


def test_unknown_routes_answer_like_the_node_server() -> None:
    response = client().get("/api/nothing-here", headers=principal_for("GET", "/api/nothing-here", "r2"))
    assert response.status_code == 404
    assert response.json() == {"error": "no route: GET /api/nothing-here"}


def test_wrong_method_is_refused_in_the_same_shape() -> None:
    response = client().post("/api/python/health", headers=principal_for("POST", "/api/python/health", "r3"))
    assert response.status_code == 405
    assert response.json() == {"error": "method not allowed"}


def test_percent_encoded_paths_are_checked_as_sent() -> None:
    path = "/api/python/caf%C3%A9"
    response = client().get(path, headers=principal_for("GET", path, "r4"))
    assert response.status_code == 404  # the principal verified against the raw path; the route just does not exist


def test_the_shadow_compares_local_time_only_under_the_zone_rules_the_server_said() -> None:
    """The handshake's tz and ICU versions (sidecar.py) reach the shadow: other rules than the app's skip local time."""
    path = "/internal/shadow/schedule"
    asked = {"input": {"fn": "nextOccurrence", "schedule": {"type": "once", "at": 2}, "after": 1, "zone": "UTC",
                       "offsetMs": 0}, "output": {"next": 2}}  # fmt: skip
    claims: dict[str, object] = {"rid": "s1", "iat": time.time_ns() // 1_000_000, "method": "POST", "path": path,
                                 "auth": {"kind": "loopback", "scopes": ["admin"], "trust": "service"}}  # fmt: skip
    answers = []
    for services in (AppServices(), AppServices(zone_rules=("2026f", "79.1"))):
        app = TestClient(create_app(PrincipalVerifier(KEY), services), base_url="http://python-app")
        header = sign_principal(KEY, claims, internal=True)  # the server's own call, as shadow.ts signs it
        answers.append(app.post(path, json=asked, headers={"x-clinicle-principal": header}).json())
    assert answers == [{"match": True, "differs": []}, {"match": True, "differs": [], "skipped": "zone"}]


SERVICE: dict[str, object] = {"kind": "loopback", "scopes": ["admin"], "trust": "service"}


def _signed(method: str, path: str, rid: str, *, internal: bool, auth: dict[str, object] = SERVICE) -> dict[str, str]:
    claims: dict[str, object] = {"rid": rid, "iat": time.time_ns() // 1_000_000, "method": method, "path": path,
                                 "auth": auth}  # fmt: skip
    return {"x-clinicle-principal": sign_principal(KEY, claims, internal=internal)}


def test_the_servers_own_paths_take_only_its_own_principal_and_no_other_path_takes_it() -> None:
    """A forwarded request's principal may be loopback with service trust too (a service caller's): it never opens a
    shadow comparison or the liveness ping, and the server's own principal never opens a forwarded route."""
    app = client()
    refused = (401, {"error": "principal was issued for another request"})
    shadow, live = "/internal/shadow/redact", "/internal/live"
    forwarded = app.post(shadow, json={}, headers=_signed("POST", shadow, "f1", internal=False))
    assert (forwarded.status_code, forwarded.json()) == refused
    forwarded = app.get(live, headers=_signed("GET", live, "f2", internal=False))
    assert (forwarded.status_code, forwarded.json()) == refused
    own = app.get("/api/python/health", headers=_signed("GET", "/api/python/health", "o1", internal=True))
    assert (own.status_code, own.json()) == refused
    answered = app.get(live, headers=_signed("GET", live, "o2", internal=True))
    assert (answered.status_code, answered.json()) == (200, {"ok": True})
    # The prefix is part of what is signed: the server's own header read under the forwarding's prefix does not verify.
    header = _signed("GET", live, "o3", internal=True)["x-clinicle-principal"]
    swapped = app.get(live, headers={"x-clinicle-principal": "v1." + header.split(".", 1)[1]})
    assert (swapped.status_code, swapped.json()) == (401, {"error": "principal signature does not match"})


def test_the_served_count_names_routes_not_paths_and_stays_small() -> None:
    """Every forwarded request is counted under its route's template (a thread's trace or a file's id never shows),
    so the count does not grow with the paths asked; the server's own calls are not counted."""
    app = client()
    for n in range(300):
        path = f"/api/usage/traces/private-thread-of-someone~turn-{n}"
        app.get(path, headers=principal_for("GET", path, f"t{n}"))
        path = f"/api/bots/hr-bot/knowledge/{n:064x}"
        app.get(path, headers=principal_for("GET", path, f"k{n}"))
    live = "/internal/live"
    app.get(live, headers=_signed("GET", live, "own-1", internal=True))
    health = app.get("/api/python/health", headers=principal_for("GET", "/api/python/health", "h1")).json()
    assert health["served"] == {"(no route)": 600, "/api/python/health": 1}
    assert "private-thread" not in str(health)
