"""The black-box contract of the starter Python feature, personal notes (group `feature-notes`), through the real Node
server and the real Python app on a clinic server: two people with password accounts (clinic_people_seed.ts).

Each person reaches only their own notes. A request holding a value the server holds (a SQL connection's password,
saved as test_sql_shadow_contract.py saves one) is answered 400 and never reaches the app. With the app down the routes
answer 503. With the app off, or the group not named, they are unknown routes, as before. Synthetic data only.
"""

from __future__ import annotations

import base64
import contextlib
import hashlib
import json
import os
import re
import sqlite3
import stat
import subprocess
import time
from collections.abc import Iterator
from pathlib import Path
from typing import Final, NamedTuple

import httpx
import pytest

from .launcher import TsServer, launch
from .test_knowledge_ask_contract import ADA, BOSS, CLINIC_PASSWORD, CLINIC_SEED
from .test_python_forwarding import python_env

pytestmark = [
    pytest.mark.contract,
    pytest.mark.skipif(os.name != "posix", reason="the Python app serves a Unix socket"),
]

NOTES: Final = "/api/features/notes"
ON: Final = {**python_env(), "OMB_PYTHON_ROUTES": "feature-notes"}
# One request of each kind the feature serves.
ASKS: Final[tuple[tuple[str, str, object], ...]] = (
    ("GET", NOTES, None),
    ("POST", NOTES, {"text": "synthetic"}),
    ("DELETE", f"{NOTES}/{'0' * 32}", None),
)
# Letters, digits and hyphens only, so it can also stand where a note's id does.
HELD: Final = "Synthetic-held-Zq7-value-9x"
REFUSAL: Final = "This holds a saved password or key, which stays in this server. Send it without that value."


class Clinic(NamedTuple):
    server: TsServer
    boss: httpx.Client  # the admin
    ada: httpx.Client  # a member of staff
    loopback: httpx.Client  # this machine with no session: nobody, on a clinic server


def _signed_in(server: TsServer, email: str) -> httpx.Client:
    signed = httpx.post(
        f"{server.url}/api/auth/password", json={"username": email, "password": CLINIC_PASSWORD, "label": email},
        timeout=30,
    )  # fmt: skip
    assert signed.status_code == 200, signed.text
    token = re.search(r"=([^;]+)", signed.headers["set-cookie"])
    assert token is not None
    return server.client(headers={"authorization": f"Bearer {token[1]}"})


@contextlib.contextmanager
def _clinic(node: str, env: dict[str, str]) -> Iterator[Clinic]:
    def seed(data_dir: Path) -> None:
        subprocess.run(
            [node, "--experimental-strip-types", "--no-warnings", str(CLINIC_SEED), str(data_dir), CLINIC_PASSWORD,
             BOSS, ADA],
            cwd=CLINIC_SEED.parent, env={"PATH": str(Path(node).parent), "HOME": str(data_dir)},
            capture_output=True, text=True, timeout=120, check=True,
        )  # fmt: skip

    server = launch(node, env, seed=seed)
    try:
        with _signed_in(server, BOSS) as boss, _signed_in(server, ADA) as ada, server.client() as loopback:
            yield Clinic(server, boss, ada, loopback)
    finally:
        server.stop()
        server.remove()


def _ready(clinic: Clinic) -> None:
    deadline = time.monotonic() + 30
    while clinic.boss.get("/api/python/health").status_code != 200:
        if time.monotonic() > deadline:
            pytest.fail(f"the Python app did not start:\n{clinic.server.log_tail()}")
        time.sleep(0.1)


def _reached_the_app(clinic: Clinic) -> dict[str, int]:
    """How many requests for notes the app has been sent, by route."""
    served: dict[str, int] = clinic.boss.get("/api/python/health").json()["served"]
    return {route: count for route, count in served.items() if route.startswith(NOTES)}


def _add(client: httpx.Client, text: str) -> str:
    added = client.post(NOTES, json={"text": text})
    assert added.status_code == 201, added.text
    return added.json()["note"]["id"]


def _texts(client: httpx.Client) -> list[str]:
    listed = client.get(NOTES)
    assert listed.status_code == 200, listed.text
    return [note["text"] for note in listed.json()["notes"]]


def _stored(server: TsServer) -> dict[str, str]:
    """Each stored note's text and the person it is kept for."""
    with contextlib.closing(sqlite3.connect(server.data_dir / "features" / "notes.db")) as db:
        return dict(db.execute("SELECT text, person FROM notes").fetchall())


def _person_key(email: str) -> str:
    """The server's key for a person with an address (be/ai/server/person-key.ts)."""
    digest = hashlib.sha256(f"email:{email}".encode()).digest()
    return "p_" + base64.urlsafe_b64encode(digest).decode()[:22]


def test_two_clinic_people_are_kept_apart(node: str) -> None:
    with _clinic(node, ON) as clinic:
        server, boss, ada, loopback = clinic
        _ready(clinic)
        assert ada.get("/api/python/health").status_code == 403, "Ada is staff: only the feature's own routes are hers"
        bosses = _add(boss, "Boss: order gauze.")
        adas = _add(ada, "Ada: swap the Friday shift.")
        assert _texts(boss) == ["Boss: order gauze."]
        assert _texts(ada) == ["Ada: swap the Friday shift."]

        # Another person's note reads as one that does not exist, to staff and to the admin alike.
        for client, others in ((ada, bosses), (boss, adas)):
            refused, missing = client.delete(f"{NOTES}/{others}"), client.delete(f"{NOTES}/{'0' * 32}")
            assert (refused.status_code, refused.json()) == (404, {"error": "No such note."})
            assert (missing.status_code, missing.json()) == (404, {"error": "No such note."})

        # No session is nobody here: the server refuses it before the app is asked.
        before = _reached_the_app(clinic)
        for method, path, body in (*ASKS, ("DELETE", f"{NOTES}/{adas}", None)):
            assert loopback.request(method, path, json=body).status_code == 403, (method, path)
        assert _reached_the_app(clinic) == before

        # Rows are kept on the person the server signed, not on the session: Ada's next sign-in reads the same note.
        assert _stored(server) == {
            "Boss: order gauze.": _person_key(BOSS),
            "Ada: swap the Friday shift.": _person_key(ADA),
        }
        with _signed_in(server, ADA) as again:
            assert _texts(again) == ["Ada: swap the Friday shift."]
        assert stat.S_IMODE((server.data_dir / "features").stat().st_mode) == 0o700
        assert stat.S_IMODE((server.data_dir / "features" / "notes.db").stat().st_mode) == 0o600

        deleted = ada.delete(f"{NOTES}/{adas}")
        assert (deleted.status_code, deleted.json()) == (200, {"ok": True})
        assert _texts(ada) == []
        assert _texts(boss) == ["Boss: order gauze."]


def test_a_request_holding_a_held_value_never_reaches_the_app(node: str) -> None:
    with _clinic(node, ON) as clinic:
        server, boss, ada, _ = clinic
        _ready(clinic)
        kept = _add(ada, "Ada: keep this one.")
        # Before the server holds the value, requests showing it are the app's to answer.
        assert ada.get(f"{NOTES}?q={HELD}").status_code == 200
        assert ada.delete(f"{NOTES}/{HELD}").json() == {"error": "No such note."}
        connector = boss.post("/api/agent-platform/sql/connectors", json={
            "name": "Reporting", "host": "127.0.0.1", "database": "Reporting", "username": "reader", "password": HELD,
        })  # fmt: skip
        assert connector.status_code == 200, connector.text

        escaped = json.dumps({"a": HELD}).replace("S", chr(92) + "u0053", 1)  # the S written as a JSON escape
        encoded = "".join(f"%{byte:02X}" for byte in HELD.encode())
        held: tuple[tuple[str, str, object], ...] = (
            ("POST", NOTES, {"text": f"the password is {HELD}"}),
            ("POST", NOTES, {"text": "synthetic", HELD: 1}),
            ("POST", NOTES, {"text": HELD[:12], "more": HELD[12:]}),
            ("POST", NOTES, {"text": escaped}),
            ("POST", NOTES, {"text": encoded}),
            ("GET", f"{NOTES}?q={HELD}", None),
            ("GET", f"{NOTES}?q={encoded}", None),
            ("DELETE", f"{NOTES}/{HELD}", None),
            ("DELETE", f"{NOTES}/{kept}", {"why": HELD}),
        )
        before = _reached_the_app(clinic)
        for client in (ada, boss):
            for method, path, body in held:
                refused = client.request(method, path, json=body)
                assert (refused.status_code, refused.json()) == (400, {"error": REFUSAL}), (method, path, body)
                assert refused.headers["cache-control"] == "private, no-store"
        assert _reached_the_app(clinic) == before, "a request holding the value was sent to the app"

        _add(ada, "Ada: and this one.")
        assert _texts(ada) == ["Ada: and this one.", "Ada: keep this one."]
        files = list((server.data_dir / "features").iterdir())
        assert files and not any(HELD.encode() in file.read_bytes() for file in files)
        assert HELD not in server.log_tail(500_000)


def test_the_notes_answer_503_while_the_app_is_down(node: str) -> None:
    with _clinic(node, {**ON, "OMB_PYTHON_BIN": "/nonexistent/python3"}) as clinic:
        for client in (clinic.boss, clinic.ada):
            for method, path, body in ASKS:
                answered = client.request(method, path, json=body)
                assert (answered.status_code, answered.json()) == (503, {"error": "The Python app is not running."})
                assert answered.headers["cache-control"] == "private, no-store"
        assert clinic.loopback.get(NOTES).status_code == 403, "the gate still answers first"
        assert not (clinic.server.data_dir / "features").exists()


def _answer(response: httpx.Response) -> tuple[int, str | None, str | None, str]:
    headers = response.headers
    return response.status_code, headers.get("content-type"), headers.get("cache-control"), response.text


WITHOUT: Final = {
    "flags off": {},
    "the group named, the app off": {"OMB_PYTHON_ROUTES": "feature-notes"},
    "the app on, the group not named": python_env(),
}


@pytest.mark.parametrize("env", list(WITHOUT.values()), ids=list(WITHOUT))
def test_without_the_app_or_the_group_the_notes_are_unknown_routes(node: str, env: dict[str, str]) -> None:
    unknown = "/api/features/nothing"
    with _clinic(node, env) as clinic:
        if "OMB_PYTHON_APP" in env:
            _ready(clinic)  # the app runs: only the group's name is missing
        for client, status in ((clinic.boss, 404), (clinic.ada, 403), (clinic.loopback, 403)):
            for method, path, body in ASKS:
                answered = _answer(client.request(method, path, json=body))
                assert answered[0] == status, (method, path, answered)
                # As a path nothing ever served is answered, to the same caller.
                other = _answer(client.request(method, path.replace(NOTES, unknown), json=body))
                assert answered == (*other[:3], other[3].replace(unknown, NOTES)), (method, path)
        assert clinic.boss.get(NOTES).json() == {"error": f"no route: GET {NOTES}"}
        assert not (clinic.server.data_dir / "features").exists()


def test_with_the_flags_off_the_owner_gets_no_route(ts_server: TsServer) -> None:
    with ts_server.client() as owner:
        for method, path, body in ASKS:
            answered = owner.request(method, path, json=body)
            assert (answered.status_code, answered.json()) == (404, {"error": f"no route: {method} {path}"})
    assert not (ts_server.data_dir / "features").exists()
