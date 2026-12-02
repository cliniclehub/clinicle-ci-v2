"""`/api/announcements` in the app: be/ai/server/routes/announcements.ts's answers, behind the principal check."""

from __future__ import annotations

import asyncio
import json
import time
from collections.abc import Iterator
from pathlib import Path
from typing import cast

import pytest
from fastapi.testclient import TestClient
from starlette.requests import Request

from clinicle_app.announcements.routes import AnnouncementsEndpoint
from clinicle_app.announcements.schema import Card, Feed
from clinicle_app.announcements.store import (
    ANNOUNCEMENTS_DISABLE_ENV,
    ANNOUNCEMENTS_ENABLE_ENV,
    AnnouncementStore,
)
from clinicle_app.app import AppServices, create_app
from clinicle_app.core.principal import PrincipalVerifier, sign_principal

from .fake_feed import FakeTransport, reply

KEY = bytes(range(32))
CARD = {
    "id": "phone-app",
    "kind": "product",
    "title": "Odd \ud800 title",
    "body": "Body.",
    "primary": {"label": "Open", "action": {"open_url": "https://example.com/"}},
    "ends": "2099-01-01T00:00:00Z",
    "audience": {"2": 1, "1": 2, "b": 0.1},
}


def signed(method: str, path: str = "/api/announcements") -> dict[str, str]:
    claims: dict[str, object] = {
        "rid": f"r-{time.monotonic_ns()}",
        "iat": time.time_ns() // 1_000_000,
        "method": method,
        "path": path,
        "auth": {"kind": "loopback", "scopes": ["admin", "client"]},
    }
    return {"x-clinicle-principal": sign_principal(KEY, claims)}


def client_for(tmp_path: Path, env: dict[str, str] | None = None) -> tuple[TestClient, FakeTransport]:
    body = json.dumps({"version": 1, "updatedAt": "2026-11-20T00:00:00Z", "cards": [CARD]}, ensure_ascii=True)
    transport = FakeTransport([reply(body)])
    store = AnnouncementStore(
        data_dir=tmp_path,
        bundled=Feed("2026-11-01T00:00:00Z", ()),
        transport=transport,
        env={ANNOUNCEMENTS_ENABLE_ENV: "1"} if env is None else env,
    )
    app = create_app(PrincipalVerifier(KEY), AppServices(announcements=store))
    return TestClient(app, base_url="http://python-app"), transport


@pytest.fixture
def client(tmp_path: Path) -> Iterator[TestClient]:
    test_client, _ = client_for(tmp_path)
    with test_client:
        yield test_client


def test_get_answers_the_live_cards_in_json_stringify_bytes(client: TestClient) -> None:
    response = client.get("/api/announcements", headers=signed("GET"))
    assert response.status_code == 200
    assert response.headers["content-type"] == "application/json"
    # JSON.stringify's bytes: array-index keys first, a lone surrogate escaped, 0.1 as JavaScript prints it.
    assert b'"title":"Odd \\ud800 title"' in response.content
    assert b'"audience":{"1":2,"2":1,"b":0.1}' in response.content
    assert response.content.startswith(b'{"cards":[{"id":"phone-app",')


@pytest.mark.parametrize("env", [{}, {ANNOUNCEMENTS_ENABLE_ENV: "1", ANNOUNCEMENTS_DISABLE_ENV: "1"}])
def test_switched_off_it_answers_no_cards_and_says_so(tmp_path: Path, env: dict[str, str]) -> None:
    test_client, transport = client_for(tmp_path, env)
    with test_client:
        response = test_client.get("/api/announcements", headers=signed("GET"))
    assert response.content == b'{"cards":[],"disabled":true}'
    assert transport.calls == []


@pytest.mark.parametrize("method", ["POST", "PUT", "PATCH", "DELETE", "OPTIONS", "PROPFIND"])
def test_any_other_method_is_told_to_use_get(client: TestClient, method: str) -> None:
    response = client.request(method, "/api/announcements", headers=signed(method))
    assert response.status_code == 405
    assert response.content == b'{"error":"Use GET."}'


def test_refuses_a_request_the_node_server_did_not_sign(client: TestClient) -> None:
    assert client.get("/api/announcements").status_code == 401
    assert client.get("/api/announcements", headers=signed("POST")).status_code == 401


def test_health_counts_what_the_app_answered(client: TestClient) -> None:
    client.get("/api/announcements", headers=signed("GET"))
    client.get("/api/announcements", headers=signed("GET"))
    health = client.get("/api/python/health", headers=signed("GET", "/api/python/health")).json()
    assert health["served"] == {"/api/announcements": 2, "/api/python/health": 1}


class ChangingStore:
    """A store whose cards and switch a test sets between two requests."""

    def __init__(self, cards: list[Card]) -> None:
        self.cards = cards
        self.disabled = False

    async def cards_for_page(self) -> list[Card]:
        return self.cards


def _answer(endpoint: AnnouncementsEndpoint) -> bytes:
    request = Request({"type": "http", "method": "GET", "path": "/api/announcements", "headers": []})
    return bytes(asyncio.run(endpoint.respond(request)).body)


def test_the_answer_follows_the_cards_and_the_switch_however_many_cards_there_are() -> None:
    store = ChangingStore([{**CARD, "id": "first"}])
    endpoint = AnnouncementsEndpoint(cast(AnnouncementStore, store))
    assert json.loads(_answer(endpoint))["cards"][0]["id"] == "first"
    store.cards = [{**CARD, "id": "second"}]
    assert json.loads(_answer(endpoint))["cards"][0]["id"] == "second"
    store.disabled = True
    assert json.loads(_answer(endpoint))["disabled"] is True
    store.disabled = False
    assert "disabled" not in json.loads(_answer(endpoint))
