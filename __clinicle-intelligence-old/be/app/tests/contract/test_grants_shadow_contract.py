"""Slice 5 step c's end-to-end checks of the `grants` shadow: the agent platform's authorizer, configHash, Access Map
and fingerprints, compared by the real Python app over its socket.

Driver level (grants_shadow_driver.ts): the server's python-app module starts the app with OMB_PYTHON_SHADOW=grants,
and the platform's own code decides, simulates, maps, hashes and fingerprints over platform.testkit.ts's store, with a
held value only the port's folds would rebuild (an approved object's key, a bot's name lower-cased). Every computation
the client sent the app compared and agreed with; the held ones were skipped, exactly those (with nothing held, the
same run compares them all); the answers are the same with the shadow off; nothing logged holds content.

The real server, black box: started with OMB_PYTHON_SHADOW=grants, its bots, groups and task tool are made over HTTP
with Unicode names, published with audiences, delegation and memory, simulated and asked for, mapped, changed on the
map (a new group, members, grants, the orchestrators' order, the layout), disabled, rolled back and archived. The app
compares what the server shows and differs on none, its collation is the server's ICU, and nothing it logs holds a
name or address; every answer is the one the server gives with the shadow off.
"""

from __future__ import annotations

import copy
import json
import re
import subprocess
import sys
import tempfile
import time
from pathlib import Path
from typing import Any, Final, cast

import httpx
import pytest

from .launcher import TsServer, launch
from .normalize import Normalizer
from .test_records_contract import APP_DIR, _wait_for_python  # pyright: ignore[reportPrivateUsage]

pytestmark = pytest.mark.contract

DRIVER: Final = Path(__file__).with_name("grants_shadow_driver.ts")
HELD: Final = ("dbo.held_view", "held desk")
NAMES: Final = ("\u00c4rzte desk", "a_x", "a-x", "Zo\u00eb", "zoe", "\u4e2d\u6587", "\ua7cb desk", "Front desk")
GROUPS: Final = ("\u00c4rzte", "Front desk team")
EMAILS: Final = ("alice@clinic.test", "bob@clinic.test", "zoe.n@clinic.test", "carol@clinic.test")
CONTENT: Final = (*NAMES, *GROUPS, *HELD, "Held_View", "HELD Desk", "alice@", "bob@", "carol@", "Follow up desk")


def _drive(node: str, held: tuple[str, ...]) -> dict[str, Any]:
    with tempfile.TemporaryDirectory(prefix="omb-gr-", dir="/tmp") as data:
        env = {
            "HOME": data, "PATH": str(Path(node).parent), "OMB_PYTHON_APP": "1", "OMB_PYTHON_BIN": sys.executable,
            "OMB_PYTHON_APP_DIR": str(APP_DIR), "OMB_PYTHON_SHADOW": "grants",
        }  # fmt: skip
        result = subprocess.run(
            [node, "--experimental-strip-types", "--no-warnings", str(DRIVER)],
            input=json.dumps({"dataDir": data, "held": list(held), "rounds": 3}),
            capture_output=True, text=True, env=env, cwd=DRIVER.parent, timeout=600, check=False,
        )  # fmt: skip
    assert result.returncode == 0, result.stderr[-3000:]
    return cast(dict[str, Any], json.loads(result.stdout))


def test_every_grant_the_platform_decides_is_compared_and_held_folds_are_skipped(node: str) -> None:
    held = _drive(node, HELD)
    clean = _drive(node, ())
    server, app = held["clientCounts"]["grants"], held["counts"]["grants"]
    print(f"\ndriver level, values held: server {server}; app {app}")
    print(f"driver level, nothing held: server {clean['clientCounts']['grants']}; app {clean['counts']['grants']}")
    assert held["shadowed"] == held["alone"], "the shadow changed an answer"
    assert clean["shadowed"] == held["shadowed"]
    assert server["differed"] == 0 and server["failed"] == 0 and server["dropped"] == 0, server
    assert app == {"compared": server["compared"], "differed": 0}, (app, server)
    assert server["skipped"] >= 20 and server["compared"] >= 300, server
    assert clean["clientCounts"]["grants"] == {
        "compared": server["compared"] + server["skipped"],
        "differed": 0,
        "dropped": 0,
        "failed": 0,
        "skipped": 0,
    }
    for run in (held, clean):
        log = "\n".join(run["logs"])
        assert '"event": "collation", "match": true' in log, log[-2000:]
        assert "differed" not in log
        assert not [text for text in CONTENT if text in log], log[-2000:]


def _server_steps(server: TsServer) -> list[dict[str, object]]:
    """The scenario over HTTP; each answer as the client got it, its ids, times and hashes numbered by appearance."""
    normalizer = _HashNormalizer(str(server.data_dir))
    exchanges: list[httpx.Response] = []
    with server.client() as client:

        def ask(method: str, path: str, body: object | None = None) -> httpx.Response:
            response = client.request(method, path, json=body)
            exchanges.append(response)
            return response

        platform = "/api/agent-platform"
        bots = [
            ask("POST", "/api/bots", {"name": name, "description": f"Synthetic {index}"})
            for index, name in enumerate(NAMES)
        ]
        ids = [cast(str, response.json()["bot"]["id"]) for response in bots]
        teams = [
            ask("POST", f"{platform}/teams", {"name": name, "members": list(EMAILS[index::2])})
            for index, name in enumerate(GROUPS)
        ]
        team_ids = [cast(str, response.json()["id"]) for response in teams]
        tool = cast(
            str,
            ask("POST", f"{platform}/tools", {"name": "Follow up desk", "description": "", "kind": "follow_up"}).json()[
                "id"
            ],
        )
        for index in (1, 2, 3, 5, 6, 7, 4, 0):  # a bot's delegates are published before it
            bot = ids[index]
            draft = ask("POST", f"{platform}/bots/{bot}/from-current").json()["draft"]["config"]
            config = copy.deepcopy(draft)
            caps = config["capabilities"]
            config["access"] = (
                {"everyone": True, "teams": [], "people": []} if index % 3 == 0
                else {"everyone": False, "teams": [team_ids[index % 2]], "people": [EMAILS[index % len(EMAILS)]]}
            )  # fmt: skip
            caps["longTermMemory"] = {
                **caps["longTermMemory"],
                "enabled": True,
                "access": "read_write",
                "scopes": ["user", "team"],
            }
            caps["workflowContext"] = {"enabled": True, "history": "team"}
            caps["taskExecution"] = {"enabled": index % 2 == 0, "toolIds": [tool]}
            if index == 0:
                config["botType"] = "orchestrator"
                caps["delegation"] = {"enabled": True, "agentIds": [], "scope": "accessible"}
            if index == 4:
                config["botType"] = "hybrid"
                caps["delegation"] = {"enabled": True, "agentIds": ids[1:4], "scope": "listed"}
            ask("PUT", f"{platform}/bots/{bot}/draft", {"config": config})
            ask("POST", f"{platform}/bots/{bot}/publish", {})
        for bot in ids:
            ask("POST", f"{platform}/bots/{bot}/simulate", {"person": "owner"})
            ask("GET", f"{platform}/me/access/{bot}")
        ask("GET", f"{platform}/me/sql-agents")
        view = ask("GET", f"{platform}/access-map").json()
        changes = [
            {"kind": "createTeam", "teamId": "new:clinic", "name": "Clinic \u00e4", "color": "teal", "description": ""},
            {"kind": "addMember", "teamId": "new:clinic", "email": "dana@clinic.test"},
            {"kind": "addMember", "teamId": team_ids[0], "email": "dana@clinic.test"},
            {"kind": "grant", "botId": ids[1], "target": {"kind": "team", "id": "new:clinic"}},
            {"kind": "grant", "botId": ids[2], "target": {"kind": "person", "email": "Dana@Clinic.test"}},
            {"kind": "revoke", "botId": ids[3], "target": {"kind": "everyone"}},
            {"kind": "orderOrchestrators", "botIds": [ids[0]]},
        ]
        ask("POST", f"{platform}/access-map/apply", {"revision": view.get("revision", ""), "changes": changes})
        ask("POST", f"{platform}/access-map/apply", {"revision": view.get("revision", ""), "changes": changes})
        ask(
            "PUT",
            f"{platform}/access-map/layout",
            {"nodes": {"everyone": {"x": 1.5, "y": -2}, f"team:{team_ids[1]}": {"x": 40, "y": 7.25}}},
        )
        ask("POST", f"{platform}/bots/{ids[5]}/state", {"state": "disabled"})
        ask("POST", f"{platform}/bots/{ids[6]}/rollback", {"version": 1})
        ask("DELETE", f"{platform}/teams/{team_ids[1]}")
        for bot in ids:
            ask("POST", f"{platform}/bots/{bot}/simulate", {"person": "owner"})
            ask("GET", f"{platform}/bots/{bot}/versions")
            ask("GET", f"{platform}/me/access/{bot}")
        ask("GET", f"{platform}/access-map")
        ask("GET", f"{platform}/me/sql-agents")
        ask("GET", f"{platform}/overview")
    return [normalizer.exchange(response) for response in exchanges]


class _HashNormalizer(Normalizer):
    """Also numbers the platform's own ids (`team_...`, `tool_...`), its revisions and hashes, by first appearance."""

    PLATFORM_ID = re.compile(r"\b(?:team|tool|ks|sc|ms|act)_[0-9a-f-]{12}\b|\b[0-9a-f]{32}\b|\b[0-9a-f]{64}\b")

    def text(self, value: str) -> str:
        return self.PLATFORM_ID.sub(lambda match: self._id(match.group()), super().text(value))

    def exchange(self, response: httpx.Response) -> dict[str, object]:
        try:
            body: object = self.value(response.json())
        except ValueError:
            body = response.text
        request = f"{response.request.method} {response.request.url.path}"
        if request == "POST /api/bots" and isinstance(body, dict):
            made = cast(dict[str, dict[str, object]], body)["bot"]  # its look (colour, mascot) is drawn at random
            body = {"bot": {key: made[key] for key in ("id", "name", "description")}}
        return {"request": self.text(request), "status": response.status_code, "body": body}


def _app_grants(server: TsServer) -> dict[str, int]:
    with server.client() as client:
        return cast(dict[str, int], client.get("/api/python/health").json()["shadow"]["grants"])


def _settled(server: TsServer) -> dict[str, int]:
    deadline = time.monotonic() + 30
    last: dict[str, int] | None = None
    while time.monotonic() < deadline:
        counts = _app_grants(server)
        if counts == last:
            return counts
        last = counts
        time.sleep(0.5)
    pytest.fail(f"the app's grants counts kept changing: {last}")


def test_the_real_servers_grants_are_compared_and_change_no_answer(node: str) -> None:
    alone = launch(node, {"VITEST": "true"})
    try:
        expected = _server_steps(alone)
    finally:
        alone.stop()
        alone.remove()
    shadowed = launch(node, {
        "VITEST": "true", "OMB_PYTHON_APP": "1", "OMB_PYTHON_BIN": sys.executable, "OMB_PYTHON_APP_DIR": str(APP_DIR),
        "OMB_PYTHON_SHADOW": "grants",
    })  # fmt: skip
    try:
        _wait_for_python(shadowed)
        answered = _server_steps(shadowed)
        counts = _settled(shadowed)
        log = shadowed.log_tail(2_000_000)
    finally:
        shadowed.stop()
        shadowed.remove()
    missed = re.findall(r"shadow grants not compared \(skipped (\d+), dropped (\d+), failed (\d+) so far\)", log)
    skipped, dropped, failed = (int(count) for count in missed[-1]) if missed else (0, 0, 0)
    print(
        f"\n{len(answered)} answers; the app's grants {counts}; skipped {skipped}, dropped {dropped}, failed {failed}"
    )
    assert len(answered) == len(expected)
    for index, (left, right) in enumerate(zip(expected, answered, strict=True)):
        assert right == left, f"step {index} ({left['request']}) answered differently with the shadow on"
    refused = [(step["request"], step["status"], step["body"]) for step in expected if cast(int, step["status"]) >= 300]
    assert len(refused) <= 2, refused
    assert counts["compared"] >= 60 and counts["differed"] == 0 and dropped <= 2, (counts, dropped)
    assert failed == 0 and skipped == 0, log[-3000:]
    assert "shadow grants differed" not in log
    assert "python-app: shadowing grants (demo and synthetic data only)" in log
    assert '"event": "collation", "match": true' in log
    shadow_lines = [line for line in log.splitlines() if "python-app" in line or "shadow" in line]
    assert shadow_lines and not [line for line in shadow_lines if any(text in line for text in CONTENT)]


def test_the_launch_line_carries_no_collation_unless_the_grants_are_shadowed(node: str) -> None:
    server = launch(node, {
        "VITEST": "true", "OMB_PYTHON_APP": "1", "OMB_PYTHON_BIN": sys.executable, "OMB_PYTHON_APP_DIR": str(APP_DIR),
        "OMB_PYTHON_SHADOW": "redact",
    })  # fmt: skip
    try:
        _wait_for_python(server)
        log = server.log_tail(200_000)
    finally:
        server.stop()
        server.remove()
    assert "python-app: shadowing redact" in log and '"event": "ready"' in log, log[-2000:]
    assert '"event": "collation"' not in log
