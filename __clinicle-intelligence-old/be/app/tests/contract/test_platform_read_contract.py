"""Slice 5d's black-box contract: the agent platform's GETs, the Access Map and the SQL Server connections answer the
same, byte for byte and for every reader, whichever runtime serves them, and the platform's database ends the same.

One real Node server seeds a data folder through its own routes (and writes straight into agent-platform.db the rows
that need SQL Server, a model or a turn). Two copies of that folder are then served: one answering itself (TS mode),
one forwarding `platform-read`, `access-map-read` and `sqlserver-read` to the Python app (Python mode). Every status,
header (but the date) and body byte must match, with no normalizing: both read the same rows with the same ids and
times. Only the audit rows each run writes itself differ in `at`.

Readers: this computer's owner, a paired admin, a paired client device, a revoked session, a bad bearer and a
service-trust local caller; on a clinic server its owner, an admin, a staff member and Clinicle support (people's work
stays their own there); on a Team Cloud its owner, an admin and a member.

The app's own counts prove Python answered every GET the groups name, and that it handed back only refusals, missing
items and the rows it will not read as the server would. No engine, database or model is reached.
"""

from __future__ import annotations

import json
import re
import secrets
import shutil
import socket
import sqlite3
import subprocess
import sys
import tempfile
import time
from collections.abc import Callable, Iterator
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, cast

import httpx
import pytest

from clinicle_app.agentplatform.read_routes import READ_ROUTES, match

from . import platform_rows as rows
from .launcher import REPO, TsServer, launch
from .test_knowledge_contract import EDGE, _pair, _team_env
from .test_records_contract import APP_DIR

pytestmark = pytest.mark.contract

GROUPS = "platform-read,access-map-read,sqlserver-read"
PREFIX = "/api/agent-platform"
ACCESS_MAP = f"{PREFIX}/access-map"
SEED_BOT = "legacy-order"
ODD_BOT = "legacy-spaces"
BAD_BOT = "legacy-bad"

Headers = Callable[[str], dict[str, str]]


def _closed_port() -> int:
    with socket.socket() as probe:
        probe.bind(("127.0.0.1", 0))
        return int(probe.getsockname()[1])


MILVUS_CLOSED = f"http://127.0.0.1:{_closed_port()}"


def _env(extra: dict[str, str], *, python: bool, groups: str = GROUPS, python_bin: str | None = None) -> dict[str, str]:
    env = {"OMB_MILVUS_URL": MILVUS_CLOSED, **extra}
    if python:
        env |= {
            "OMB_PYTHON_APP": "1",
            "OMB_PYTHON_ROUTES": groups,
            "OMB_PYTHON_BIN": python_bin or sys.executable,
            "OMB_PYTHON_APP_DIR": str(APP_DIR),
        }
    return env


@dataclass
class Golden:
    """A seeded data folder, the readers' headers and the GETs each of them asks, in order."""

    data_dir: Path
    env: dict[str, str]
    steps: list[tuple[str, str, str]]
    readers: dict[str, Headers]
    seeded_audit: int
    ids: dict[str, str] = field(default_factory=dict[str, str])


@dataclass
class Answer:
    step: tuple[str, str, str]
    status: int
    headers: dict[str, str]
    body: bytes
    ms: float = 0.0


@dataclass
class Run:
    answers: list[Answer]
    tables: dict[str, list[tuple[object, ...]]]
    counts: dict[str, dict[str, int]]
    served: dict[str, int]
    log: str


class Seeder:
    """The seeding server's routes, as one reader."""

    def __init__(self, server: TsServer, headers: dict[str, str] | None = None) -> None:
        self.server = server
        self.client = server.client(headers=headers or {})

    def ok(self, method: str, path: str, body: object = None) -> dict[str, Any]:
        response = self.client.request(method, path, json=body)
        assert response.status_code < 300, (method, path, response.status_code, response.text)
        return cast(dict[str, Any], response.json())

    def bot(self, name: str, **extra: object) -> str:
        selection = {"instanceId": "claude", "model": "claude-sonnet-5"}
        return str(self.ok("POST", "/api/bots", {"name": name, "modelSelection": selection, **extra})["bot"]["id"])

    def db(self) -> sqlite3.Connection:
        return sqlite3.connect(self.server.data_dir / "agent-platform.db", timeout=10, isolation_level=None)


def _definition() -> dict[str, object]:
    return {
        "domain": "Clinic activity",
        "objects": [
            {
                "name": "dbo.vw_Activity",
                "description": "Synthetic activity",
                "columns": [
                    {"name": "Day", "type": "date", "role": "time"},
                    {"name": "Ward", "description": "Ward \u0642\u0633\u0645", "synonyms": ["unit"]},
                    {"name": "Gone", "classification": "restricted"},
                ],
                "time": {"column": "Day", "storedAs": "local", "timezone": "Asia/Amman"},
            },
            {"name": "dbo.vw_Missing", "columns": [{"name": "Id"}]},
        ],
        "metrics": [
            {"id": "lifts", "name": "Lifts", "object": "dbo.vw_Activity", "aggregation": "count",
             "filters": [{"column": "Ward", "op": "eq", "values": ["ICU"]}]},
        ],
        "values": [{"id": "icu", "object": "dbo.vw_Activity", "column": "Ward", "canonical": "ICU",
                    "aliases": ["intensive care"]}],
        "statusMappings": [{"object": "dbo.vw_Activity", "column": "Ward", "values": {"b": "Two", "1": "One"}}],
    }  # fmt: skip


def _seed_platform(owner: Seeder, people: list[str | None], member_email: str) -> dict[str, str]:
    """The platform's state through its routes, then the rows only SQL Server, a model or a turn would write."""
    ids: dict[str, str] = {}
    for key, name in (("atlas", "Atlas"), ("nova", "nova"), ("orch", "Orchestrator"), ("shade", "Shade"),
                      ("gone", "Gone"), ("off", "Switched off")):  # fmt: skip
        ids[key] = owner.bot(name)
    upload = {"name": "Guide.txt", "text": "Patients fast for eight hours before surgery."}
    owner.ok("POST", f"/api/bots/{ids['atlas']}/knowledge", upload)

    db = owner.db()
    ws = rows.workspace_of(db)
    ids["ws"] = ws
    rows.space_row(db, ws, "ks_live", "ward guides", ids["atlas"])
    rows.space_row(db, ws, "ks_old", "Archived guides", ids["atlas"], archived=True)

    teams = {}
    for name, members, extra in (
        ("Ward A", [member_email, "ben@ward.test"], {"color": "teal", "description": "Day shift"}),
        ("ward b", [member_email], {}),
        ("\u00c4rzte", [], {}),
    ):
        teams[name] = owner.ok("POST", f"{PREFIX}/teams", {"name": name, "members": members, **extra})["id"]

    # Names whose collation order (a_x, a-x, a0, ab) is not their code point order.
    for slug in ("a0", "ab", "a-x", "a_x", "zeta", "unkept", "restricted-db", "turned-off"):
        saved = owner.ok("POST", f"{PREFIX}/sql/connectors", {
            "name": slug.title() if slug != "zeta" else "Clinic \u2014 reporting", "slug": slug, "host": "sql.invalid",
            "database": "clinic", "username": "reader", "password": f"synthetic-{secrets.token_hex(8)}",
            **({"tier": "restricted"} if slug == "restricted-db" else {}),
            **({"timeoutMs": 2500} if slug == "ab" else {}),
        })  # fmt: skip
        ids[slug] = saved["id"]
    owner.ok("POST", f"{PREFIX}/sql/connectors/{ids['turned-off']}/disable", {})
    audience = {"everyone": True, "teams": [], "people": []}
    approved = owner.ok("POST", f"{PREFIX}/sql/mapping-sets", {
        "connectorId": ids["a0"], "name": "Activity", "definition": _definition(), "audience": audience,
    })  # fmt: skip
    owner.ok("POST", f"{PREFIX}/sql/mapping-sets/{approved['id']}/approve", {"note": "checked"})
    ids["set"] = approved["id"]
    owner.ok("PUT", f"{PREFIX}/sql/mapping-sets/{approved['id']}", {
        "connectorId": ids["a0"], "name": "Activity (next)", "definition": _definition(), "audience": audience,
    })  # fmt: skip
    ids["draft_set"] = owner.ok("POST", f"{PREFIX}/sql/mapping-sets", {
        "connectorId": ids["restricted-db"], "name": "Restricted", "definition": _definition(),
        "audience": {"everyone": False, "teams": [teams["Ward A"]], "people": []},
    })["id"]  # fmt: skip

    for key, tool in (
        ("follow", {"name": "Follow up", "kind": "follow_up"}),
        ("hook", {"name": "Hook", "kind": "webhook", "url": "https://hooks.example.test/x",
                  "signingSecret": f"synthetic-{secrets.token_hex(16)}"}),
        ("unsigned", {"name": "Unsigned", "kind": "webhook", "url": "https://hooks.example.test/y",
                      "signingSecret": f"synthetic-{secrets.token_hex(16)}"}),
    ):  # fmt: skip
        ids[key] = owner.ok("POST", f"{PREFIX}/tools", tool)["id"]
    owner.ok("POST", f"{PREFIX}/tools/{ids['follow']}/disable", {})

    defaults = owner.ok("GET", f"{PREFIX}/capability-types")["defaults"]

    def publish(bot: str, kind: str, access: dict[str, object], change: Callable[[dict[str, Any]], None]) -> None:
        config = json.loads(json.dumps(defaults[kind]))
        config["access"] = access
        change(config["capabilities"])
        owner.ok("PUT", f"{PREFIX}/bots/{ids[bot]}/draft", {"config": config, "note": f"{bot} first"})
        owner.ok("POST", f"{PREFIX}/bots/{ids[bot]}/publish", {})

    def analytics(capabilities: dict[str, Any]) -> None:
        capabilities["sqlKnowledge"] = {"enabled": True, "mappingSetIds": [ids["set"]]}
        capabilities["sqlExecution"] = {
            "enabled": True, "connectorId": ids["a0"], "mappingSetIds": [ids["set"]],
            "allowedObjects": ["dbo.vw_Activity", "dbo.vw_Missing"], "access": "read_only", "maxRows": 100,
            "timeoutMs": 5000,
        }  # fmt: skip
        capabilities["taskExecution"] = {"enabled": True, "toolIds": [ids["hook"], ids["unsigned"]]}
        capabilities["longTermMemory"] |= {"enabled": True, "scopes": ["user", "team"], "collections": ["Rota"]}
        capabilities["rag"] |= {"enabled": True, "knowledgeSpaceIds": ["ks_live"]}
        capabilities["delegation"] = {"enabled": False, "agentIds": []}

    everyone = {"everyone": True, "teams": [], "people": []}
    publish("atlas", "hybrid", everyone, analytics)
    publish("atlas", "hybrid", {"everyone": False, "teams": [teams["Ward A"]], "people": ["owner", member_email]},
            analytics)  # fmt: skip
    publish("nova", "document", {"everyone": False, "teams": [teams["ward b"]], "people": []},
            lambda c: c["rag"].update(knowledgeSpaceIds=["ks_live"]))  # fmt: skip
    publish("shade", "document", everyone, lambda c: c["rag"].update(knowledgeSpaceIds=["ks_live"]))
    publish("gone", "document", everyone, lambda c: c["rag"].update(knowledgeSpaceIds=["ks_live"]))
    publish("off", "custom", everyone, lambda c: None)
    publish("orch", "orchestrator", everyone, lambda c: None)
    owner.ok("POST", f"{PREFIX}/bots/{ids['off']}/state", {"state": "disabled"})
    draft = json.loads(json.dumps(defaults["workflow"]))
    owner.ok("PUT", f"{PREFIX}/bots/{ids['nova']}/draft", {"config": draft})
    assert owner.client.patch(f"/api/bots/{ids['shade']}", json={"hidden": True}).status_code == 200
    assert owner.client.delete(f"/api/bots/{ids['gone']}").status_code == 200
    owner.ok("PUT", "/api/agent-platform/access-map/layout", {"nodes": {
        "everyone": {"x": 1.5, "y": -2}, f"team:{teams['Ward A']}": {"x": 10, "y": 0},
        f"orchestrator:{ids['orch']}": {"x": 0.125, "y": 7},
    }})  # fmt: skip
    owner.ok("PUT", f"{PREFIX}/analytics/settings", {
        "ollamaUrl": "http://127.0.0.1:9", "model": "", "planner": "deterministic", "timeoutMs": 60000,
        "contextTokens": 4096,
    })  # fmt: skip
    policy = owner.ok("GET", f"{PREFIX}/builder-policy")
    if policy["canManage"]:
        saved = owner.ok("PUT", f"{PREFIX}/builder-policy", {
            "revision": policy["revision"], "modes": {"delegation": "review", "episodicMemory": "hidden"},
        })  # fmt: skip
        templates = {"revision": saved["revision"], "sqlAgentTemplate": True}
        owner.ok("PUT", f"{PREFIX}/builder-templates", templates)

    rows.analytics_rows(db, ws, ids["a0"], ids["restricted-db"])
    rows.work_rows(db, ws, ids["hook"], people)
    db.execute("INSERT INTO access_map_orchestrators VALUES (?, ?, 0)", (ws, ids["orch"]))
    # A connection and a tool whose stored secret is gone: only the server can tell.
    db.execute("UPDATE sql_connectors SET credential_ref = 'cred_missing' WHERE id = ?", (ids["unkept"],))
    db.execute(
        "UPDATE task_tools SET config_json = json_set(config_json, '$.secretRef', 'cred_missing') WHERE id = ?",
        (ids["unsigned"],),
    )
    # Rows no route would write: keys out of order and defaults left out (this app puts them back), a value a schema
    # transform would change (handed back), and one the schema refuses (the server's 400).
    legacy = json.loads(json.dumps(defaults["custom"]))
    legacy = {key: legacy[key] for key in reversed(list(legacy))}
    rows.version_row(db, ws, SEED_BOT, 1, "draft", rows.compact(legacy))
    legacy["capabilities"]["sqlExecution"]["allowedObjects"] = ["  dbo.vw_Activity  "]
    rows.version_row(db, ws, ODD_BOT, 1, "draft", rows.compact(legacy))
    legacy["schemaVersion"] = 2
    rows.version_row(db, ws, BAD_BOT, 1, "draft", rows.compact(legacy))
    db.close()
    return ids


def _admin_paths(ids: dict[str, str]) -> list[str]:
    bots = [ids[key] for key in ("atlas", "nova", "orch", "shade", "off", "gone")]
    paths = [
        "/audit", "/audit?limit=5", "/audit?before=12&limit=3", f"/audit?targetKind=bot&targetId={ids['atlas']}",
        "/audit?limit=abc", "/audit?limit=0x10&before=1e3", "/audit?limit=-3", "/audit?limit=2.5",
        "/audit?targetKind=%F0%9F%8F%A5&targetId=+a", "/audit?before=Infinity&limit=1000&limit=1",
        "/builder-policy", "/capability-types", "/overview",
        *[f"/bots/{bot}" for bot in [*bots, "nobody"]],
        *[f"/bots/{bot}/versions" for bot in [*bots, SEED_BOT, ODD_BOT, BAD_BOT, "nobody"]],
        *[f"/bots/{bot}/published" for bot in [*bots, "nobody"]],
        "/knowledge-spaces", "/sql/connectors", f"/sql/connectors/{ids['a0']}/snapshots",
        "/sql/connectors/nothing/snapshots", "/sql/snapshots/snap_a", "/sql/snapshots/snap_b",
        "/sql/snapshots/snap_r", "/sql/snapshots/nothing",
        "/sql/snapshots/snap_a/profiles/dbo.vw_Activity", "/sql/snapshots/snap_r/profiles/dbo.vw_Activity",
        "/sql/snapshots/snap_a/profiles/dbo%2Evw_Activity", "/sql/snapshots/nothing/profiles/dbo.vw_Activity",
        "/runs/%0Ab", "/sql/snapshots/%0A/profiles/%00",
        "/sql/proposals", "/sql/mapping-sets", "/tools", "/teams", "/analytics/settings", "/analytics/history",
        "/runs", "/runs/run_0", "/runs/run_1", "/runs/run_2", "/runs/nothing", "/actions",
    ]  # fmt: skip
    return [PREFIX + path for path in paths] + [ACCESS_MAP, "/api/sqlserver-connections"]


def _member_paths(ids: dict[str, str]) -> list[str]:
    bots = [ids[key] for key in ("atlas", "nova", "orch", "shade", "off", "gone")]
    paths = ["/me/sql-agents", "/me/memory", "/me/actions", "/me/runs", "/me/follow-ups"]
    return [PREFIX + path for path in [*paths, *[f"/me/access/{bot}" for bot in [*bots, "nobody"]]]]


def _kept_paths(ids: dict[str, str]) -> list[tuple[str, str]]:
    """Requests the groups leave to the TypeScript handlers."""
    paths = [
        "/people", f"/libraries/{ids['atlas']}", "/analytics/alias-suggestions",
        f"/sql/mapping-sets/{ids['set']}/index", "/semantic/overview", "/semantic/glossary", "/semantic/roles",
        "/me/managed-groups", "/overview/", "/overview/more", "/me/access/a/b", "/nothing", "/bots/a.b",
    ]  # fmt: skip
    return [("GET", PREFIX + path) for path in paths] + [
        ("HEAD", PREFIX + "/overview"),
        ("HEAD", ACCESS_MAP),
        ("GET", "/api/agent-platform/access-map/apply"),
        ("GET", "/api/sqlserver-connections/a0"),
    ]


def _freeze(server: TsServer) -> Path:
    """The stopped server's data folder, kept to serve copies of."""
    kept = Path(tempfile.mkdtemp(prefix="omb-platform-golden-", dir="/tmp"))
    shutil.copytree(
        server.data_dir, kept, dirs_exist_ok=True, symlinks=True,
        ignore=shutil.ignore_patterns("server.log", "python-app", "tmp", "*.sock"),
    )  # fmt: skip
    server.remove()
    return kept


def _max_audit(data_dir: Path) -> int:
    with sqlite3.connect(data_dir / "agent-platform.db") as db:
        return int(db.execute("SELECT COALESCE(MAX(id), 0) FROM audit_events").fetchone()[0])


def _bearer(token: str) -> Headers:
    return lambda url: {"authorization": f"Bearer {token}", "origin": url}


def _local_golden(node: str) -> Golden:
    server = launch(node, _env({}, python=False))
    try:
        owner = Seeder(server)
        member = "ada@ward.test"
        ids = _seed_platform(owner, [None, member, "ben@ward.test", "cleo@ward.test"], member)
        origin = {"origin": server.url}

        def paired(scopes: list[str]) -> str:
            code = owner.client.post("/api/auth/pairing", json={"scopes": scopes}, headers=origin).json()["code"]
            pair = owner.client.post(
                "/api/auth/pair", json={"code": code}, headers={**origin, "user-agent": f"platform-{scopes[0]}"}
            )
            return str(pair.json()["token"])

        admin, client, revoked = paired(["admin", "client"]), paired(["client"]), paired(["client"])
        left = server.client().post("/api/auth/logout", headers={**origin, "authorization": f"Bearer {revoked}"})
        assert left.status_code == 200, left.text
    except BaseException:
        server.stop()
        server.remove()
        raise
    server.stop()
    data = _freeze(server)
    readers: dict[str, Headers] = {
        "owner": lambda _url: {},
        "admin": _bearer(admin),
        "client": _bearer(client),
        "revoked": _bearer(revoked),
        "bad bearer": _bearer("omb_sess_not-a-session"),
        "foreign origin": lambda _url: {"origin": "https://outside.example"},
    }
    everything = _admin_paths(ids) + _member_paths(ids)
    steps = [("owner", "GET", path) for path in everything]
    steps += [("owner", method, path) for method, path in _kept_paths(ids)]
    steps += [("admin", "GET", path) for path in everything]
    steps += [("client", "GET", path) for path in everything]
    steps += [(who, "GET", path) for who in ("revoked", "bad bearer", "foreign origin")
              for path in (PREFIX + "/overview", PREFIX + "/me/memory", ACCESS_MAP)]  # fmt: skip
    steps.append(("owner", "GET", PREFIX + "/audit?limit=500"))
    return Golden(data, {}, steps, readers, _max_audit(data), ids)


def _service_golden(local: Golden) -> Golden:
    """The same folder on a shared server, where a local caller without a session is a service."""
    steps = [
        (who, "GET", path)
        for who in ("owner", "admin", "client")
        for path in (PREFIX + "/overview", PREFIX + "/me/memory", ACCESS_MAP, "/api/sqlserver-connections")
    ]
    return Golden(local.data_dir, {"OMB_LOOPBACK_TRUST": "service"}, steps, local.readers, local.seeded_audit)


ACCOUNTS = {
    "clinic owner": "owner@clinic.example",
    "clinic admin": "admin@clinic.example",
    "staff": "staff@clinic.example",
    "support": "support@clinicle.example",
}


def _clinic_golden(node: str) -> Golden:
    password = f"synthetic-{secrets.token_hex(12)}"

    def seed(data_dir: Path) -> None:
        script = Path(__file__).with_name("platform_people_seed.ts")
        subprocess.run(
            [node, str(script), str(data_dir), password], cwd=REPO, check=True, capture_output=True, timeout=60
        )

    server = launch(node, _env({}, python=False), seed=seed)
    try:
        tokens: dict[str, str] = {}
        for who, email in ACCOUNTS.items():
            signed = httpx.post(
                f"{server.url}/api/auth/password", json={"username": email, "password": password, "label": who}
            )
            assert signed.status_code == 200, (who, signed.text)
            found = re.search(r"=([^;]+)", signed.headers["set-cookie"])
            assert found is not None
            tokens[who] = found.group(1)
        owner = Seeder(server, {"authorization": f"Bearer {tokens['clinic owner']}"})
        people: list[str | None] = [ACCOUNTS["clinic admin"], ACCOUNTS["staff"], ACCOUNTS["clinic owner"]]
        ids = _seed_platform(owner, people, ACCOUNTS["staff"])
    except BaseException:
        server.stop()
        server.remove()
        raise
    server.stop()
    data = _freeze(server)
    readers = {who: _bearer(token) for who, token in tokens.items()}
    everything = _admin_paths(ids) + _member_paths(ids)
    steps = [(who, "GET", path) for who in ACCOUNTS for path in everything]
    steps.append(("clinic owner", "GET", PREFIX + "/audit?limit=500"))
    return Golden(data, {}, steps, readers, _max_audit(data), ids)


def _team_golden(node: str) -> Golden:
    secret = secrets.token_urlsafe(32)
    env = _team_env(secret)
    server = launch(node, _env(env, python=False))
    try:
        with server.client() as client:
            owner_headers = _pair(client, secret, "olive@ward.test", "owner")
            admin_headers = _pair(client, secret, "ian@ward.test", "admin")
            member_headers = _pair(client, secret, "ada@ward.test", "member")
        owner = Seeder(server, owner_headers)
        # A new Team Cloud's Chief gets a name at random: any name, the same in both copies.
        ids = _seed_platform(owner, ["olive@ward.test", "ada@ward.test", "ian@ward.test"], "ada@ward.test")
        shared = owner.client.put(
            f"/api/bots/{ids['atlas']}/access", json={"everyone": "none", "people": {"ada@ward.test": "chat"}}
        )
        assert shared.status_code == 200, shared.text
    except BaseException:
        server.stop()
        server.remove()
        raise
    server.stop()
    data = _freeze(server)
    readers: dict[str, Headers] = {
        "team owner": lambda _url: owner_headers,
        "team admin": lambda _url: admin_headers,
        "member": lambda _url: member_headers,
        "no session": lambda _url: dict(EDGE),
    }
    everything = _admin_paths(ids) + _member_paths(ids)
    steps = [(who, "GET", path) for who in ("team owner", "team admin", "member") for path in everything]
    steps += [("no session", "GET", path) for path in (PREFIX + "/overview", ACCESS_MAP)]
    steps.append(("team owner", "GET", PREFIX + "/audit?limit=500"))
    return Golden(data, env, steps, readers, _max_audit(data), ids)


def _tables(data_dir: Path) -> dict[str, list[tuple[object, ...]]]:
    """Every row of the platform's database; of the audit rows, everything but when."""
    with sqlite3.connect(data_dir / "agent-platform.db") as db:
        names = [str(row[0]) for row in db.execute("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")]
        found: dict[str, list[tuple[object, ...]]] = {}
        for name in names:
            columns = [str(row[1]) for row in db.execute(f"PRAGMA table_info({name})")]
            kept = [column for column in columns if not (name == "audit_events" and column == "at")]
            query = f"SELECT {', '.join(kept)} FROM {name}"  # noqa: S608
            found[name] = sorted((tuple(row) for row in db.execute(query)), key=repr)
        return found


def _counts(client: httpx.Client, headers: dict[str, str]) -> tuple[dict[str, dict[str, int]], dict[str, int]]:
    health = client.get("/api/python/health", headers=headers).json()
    return health.get("platformReads", {"answered": {}, "deferred": {}}), health["served"]


def _run(
    node: str, golden: Golden, *, python: bool, groups: str = GROUPS, python_bin: str | None = None
) -> Run:  # fmt: skip
    def seed(data_dir: Path) -> None:
        shutil.copytree(golden.data_dir, data_dir, dirs_exist_ok=True, symlinks=True)

    server = launch(node, _env(golden.env, python=python, groups=groups, python_bin=python_bin), seed=seed)
    try:
        health_as = golden.readers.get("team owner") or golden.readers.get("clinic owner")
        if health_as is None:
            health_as = golden.readers["admin" if golden.env.get("OMB_LOOPBACK_TRUST") else "owner"]
        answers: list[Answer] = []
        with server.client() as client:
            if python and python_bin is None:
                deadline = time.monotonic() + 30
                while client.get("/api/python/health", headers=health_as(server.url)).status_code != 200:
                    assert time.monotonic() < deadline, f"the Python app did not start:\n{server.log_tail()}"
                    time.sleep(0.1)
            for step in golden.steps:
                who, method, path = step
                asked = time.perf_counter()
                response = client.request(method, path, headers=golden.readers[who](server.url))
                ms = (time.perf_counter() - asked) * 1000
                headers = {name: value for name, value in response.headers.items() if name != "date"}
                answers.append(Answer(step, response.status_code, headers, response.content, ms))
            counts: dict[str, dict[str, int]] = {"answered": {}, "deferred": {}}
            served: dict[str, int] = {}
            if python and python_bin is None:
                counts, served = _counts(client, health_as(server.url))
        server.stop()
        return Run(answers, _tables(server.data_dir), counts, served, server.log_tail(400_000))
    finally:
        server.stop()
        server.remove()


def _comparable(golden: Golden, answer: Answer) -> tuple[object, ...]:
    """The audit rows this run wrote itself carry its own times; everything else is compared as it came."""
    body = answer.body
    if "/audit" in answer.step[2] and answer.status == 200:
        events = json.loads(body)["events"]
        for event in events:
            if event["id"] > golden.seeded_audit:
                written = f'"id":{event["id"]},"at":{event["at"]},'.encode()
                assert written in body
                body = body.replace(written, f'"id":{event["id"]},"at":0,'.encode())
    headers = {name: value for name, value in answer.headers.items() if name != "set-cookie"}
    return (answer.status, headers, body)


def _assert_alike(golden: Golden, ts: Run, py: Run) -> None:
    for left, right in zip(ts.answers, py.answers, strict=True):
        assert _comparable(golden, right) == _comparable(golden, left), f"{left.step} answered differently"
    assert py.tables.keys() == ts.tables.keys()
    for name, expected in ts.tables.items():
        assert py.tables[name] == expected, f"the table {name} ended differently"


def _reached(answer: Answer) -> bool:
    """A GET one of the groups names that passed the server's gates to the route, which marks it private."""
    _, method, path = answer.step
    named = method == "GET" and match(path.split("?")[0]) is not None
    return named and answer.headers.get("cache-control") == "private, no-store"


def _p95(run: Run) -> float:
    """The p95 of the forwarded reads the run answered 200."""
    times = sorted(answer.ms for answer in run.answers if _reached(answer) and answer.status == 200)
    return round(times[min(len(times) - 1, round(0.95 * (len(times) - 1)))], 1) if times else 0.0


def _report(name: str, ts: Run, py: Run) -> None:
    counted = {
        "requests": len(ts.answers), "forwarded": sum(_reached(answer) for answer in py.answers),
        "answered": sum(py.counts["answered"].values()), "handed_back": sum(py.counts["deferred"].values()),
        "ts_p95_ms": _p95(ts), "py_p95_ms": _p95(py),
    }  # fmt: skip
    print(f"platform reads, {name}: {json.dumps(counted)}")


def _assert_python_answered(py: Run) -> None:
    """Python answered every 200 of the forwarded GETs, and handed back only what is expected of it."""
    # A support session is never forwarded (routes/platform.ts servedHereForSupport).
    reached = [answer for answer in py.answers if _reached(answer) and answer.step[0] != "support"]
    answered = sum(py.counts["answered"].values())
    deferred = py.counts["deferred"]
    unexpected = {key for key in deferred if key.split(" ", 1)[1] not in ("not-admin", "not-found")}
    # The three seeded oddities: a transform's value, a refused configuration and a limit SQLite refuses.
    assert unexpected <= {"bots/id/versions stored-shape", "audit limit"}, (deferred, py.log[-4000:])
    handed_back = sum(deferred.values())
    assert answered + handed_back == len(reached), (py.counts, len(reached))
    odd = sum(1 for answer in reached if ODD_BOT in answer.step[2] and answer.status == 200)
    assert answered == sum(1 for answer in reached if answer.status == 200) - odd, py.counts


@pytest.fixture(scope="module")
def local(node: str) -> Iterator[Golden]:
    golden = _local_golden(node)
    try:
        yield golden
    finally:
        shutil.rmtree(golden.data_dir, ignore_errors=True)


@pytest.fixture(scope="module")
def local_runs(node: str, local: Golden) -> tuple[Run, Run]:
    return _run(node, local, python=False), _run(node, local, python=True)


def _body(run: Run, who: str, path: str) -> tuple[int, Any]:
    answer = next(answer for answer in run.answers if answer.step == (who, "GET", path))
    return answer.status, json.loads(answer.body)


def test_every_read_answers_alike_in_both_runtimes(local: Golden, local_runs: tuple[Run, Run]) -> None:
    ts, py = local_runs
    _assert_alike(local, ts, py)
    _assert_python_answered(py)
    _report("local", ts, py)
    assert set(py.counts["answered"]) == {route.name for route in READ_ROUTES}, "every route was answered by Python"
    assert py.counts["deferred"]["bots/id/versions stored-shape"] == 4, py.counts  # the odd and the bad row, twice
    assert py.counts["deferred"]["audit limit"] == 2, py.counts
    # The scenario reaches what it is meant to reach.
    status, overview = _body(ts, "owner", PREFIX + "/overview")
    assert status == 200 and len(overview["connectors"]) == 8 and overview["libraries"] and overview["spaces"]
    kept = {connector["slug"]: connector["hasCredential"] for connector in overview["connectors"]}
    assert kept["unkept"] is False and kept["a0"] is True, kept
    signed = {tool["name"]: tool["hasSigningSecret"] for tool in overview["tools"]}
    assert signed == {"Follow up": False, "Hook": True, "Unsigned": False}, signed
    _, connections = _body(ts, "owner", "/api/sqlserver-connections")
    names = [connection["name"] for connection in connections["connections"]]
    assert names[:4] == ["a_x", "a-x", "a0", "ab"] and names != sorted(names), names
    _, restricted = _body(ts, "owner", PREFIX + "/sql/snapshots/snap_r/profiles/dbo.vw_Activity")
    assert all("topValues" not in profile and "min" not in profile for profile in restricted["profiles"]), restricted
    _, snapshot = _body(ts, "owner", PREFIX + "/sql/snapshots/snap_a")
    assert snapshot["impact"][0]["missing"] == ["dbo.vw_Activity.Gone", "dbo.vw_Missing"], snapshot["impact"]
    _, versions = _body(ts, "owner", PREFIX + f"/bots/{SEED_BOT}/versions")
    assert next(iter(versions["versions"][0]["config"])) == "schemaVersion"
    assert _body(ts, "owner", PREFIX + f"/bots/{BAD_BOT}/versions")[0] == 400
    assert _body(ts, "owner", PREFIX + "/audit?limit=2.5")[0] == 500
    assert _body(ts, "owner", PREFIX + "/bots/nobody")[0] == 404
    status, refused = _body(ts, "client", PREFIX + "/me/actions")
    assert status == 200 and refused == {"actions": []}
    assert _body(ts, "client", PREFIX + "/overview")[0] == 403
    status, agents = _body(ts, "client", PREFIX + "/me/sql-agents")
    assert status == 200, agents


def test_a_shared_servers_local_caller_is_refused_alike(node: str, local: Golden) -> None:
    golden = _service_golden(local)
    ts, py = _run(node, golden, python=False), _run(node, golden, python=True)
    _assert_alike(golden, ts, py)
    _assert_python_answered(py)
    assert {answer.status for answer in ts.answers if answer.step[0] == "owner"} == {403}
    assert not any(_reached(answer) for answer in ts.answers if answer.step[0] == "owner")


def test_a_clinics_readers_see_the_same_in_both_runtimes(node: str) -> None:
    golden = _clinic_golden(node)
    try:
        ts, py = _run(node, golden, python=False), _run(node, golden, python=True)
    finally:
        shutil.rmtree(golden.data_dir, ignore_errors=True)
    _assert_alike(golden, ts, py)
    _assert_python_answered(py)
    _report("clinic", ts, py)
    # People's work stays their own: an administrator sees that another's run exists, and none of its words.
    _, runs = _body(ts, "clinic admin", PREFIX + "/runs")
    by_id = {run["id"]: run for run in runs["runs"]}
    assert by_id["run_0"]["goal"] == "Goal of admin@clinic.example", by_id["run_0"]
    assert (by_id["run_1"]["goal"], by_id["run_1"]["requestedBy"]) == ("", ""), by_id["run_1"]
    _, other = _body(ts, "clinic admin", PREFIX + "/runs/run_1")
    assert other["checkpoints"] == []
    _, actions = _body(ts, "clinic admin", PREFIX + "/actions")
    assert {action["summary"] for action in actions["actions"]} == {"", "Summary of admin@clinic.example"}
    _, follow = _body(ts, "clinic admin", PREFIX + "/me/follow-ups")
    assert [row["created_for"] for row in follow["followUps"]] == ["admin@clinic.example"]
    # A staff member is refused the administrator's routes by the server's gates, before any route.
    assert _body(ts, "staff", PREFIX + "/overview")[0] == 403
    assert _body(ts, "staff", ACCESS_MAP)[0] == 403
    assert not any(
        _reached(answer) and "/me/" not in answer.step[2] for answer in ts.answers if answer.step[0] == "staff"
    )
    # Of these GETs Clinicle support holds the Access Map's view alone (permissions/platform.ts), answered by Node.
    support = [answer for answer in ts.answers if answer.step[0] == "support"]
    assert {answer.step[2] for answer in support if answer.status != 403} == {ACCESS_MAP}
    assert {answer.step[2] for answer in support if _reached(answer)} == {ACCESS_MAP}
    status, agents = _body(ts, "staff", PREFIX + "/me/sql-agents")
    assert status == 200, agents


def test_a_team_clouds_readers_see_the_same_in_both_runtimes(node: str) -> None:
    golden = _team_golden(node)
    try:
        ts, py = _run(node, golden, python=False), _run(node, golden, python=True)
    finally:
        shutil.rmtree(golden.data_dir, ignore_errors=True)
    _assert_alike(golden, ts, py)
    _assert_python_answered(py)
    _report("team", ts, py)
    status, view = _body(ts, "team owner", ACCESS_MAP)
    assert status == 200 and view["revision"] and view["teams"] and view["people"], view
    assert _body(ts, "member", ACCESS_MAP)[0] == 403
    status, agents = _body(ts, "member", PREFIX + "/me/sql-agents")
    assert status == 200 and [agent["name"] for agent in agents["agents"]] == ["Atlas"], agents


def test_node_answers_as_before_while_the_python_app_is_down(
    node: str, local: Golden, local_runs: tuple[Run, Run]
) -> None:
    ts, _ = local_runs
    down = _run(node, local, python=True, python_bin="/nonexistent/python3")
    _assert_alike(local, ts, down)


def test_each_group_is_forwarded_only_while_it_is_named(node: str, local: Golden, local_runs: tuple[Run, Run]) -> None:
    """Rollback is removing the name: one group on answers only its own paths, and none on answers none."""
    ts, _ = local_runs
    for groups, expected in (
        ("", set[str]()),
        ("access-map-read", {"access-map"}),
        ("sqlserver-read", {"sqlserver-connections"}),
        ("platform-read", {route.name for route in READ_ROUTES} - {"access-map", "sqlserver-connections"}),
    ):
        run = _run(node, local, python=True, groups=groups)
        _assert_alike(local, ts, run)
        assert set(run.counts["answered"]) == expected, (groups, run.counts)
        assert (sum(run.served.values()) > run.served.get("/api/python/health", 0)) == bool(expected), run.served


def test_a_library_the_server_cannot_read_is_the_servers_to_answer(node: str, local: Golden) -> None:
    """Every read that decides about a knowledge space counts its library, as the TypeScript handler does: a library a
    newer version saved refuses them alike."""
    broken = Path(tempfile.mkdtemp(prefix="omb-platform-golden-", dir="/tmp"))
    shutil.copytree(local.data_dir, broken, dirs_exist_ok=True, symlinks=True)
    (broken / "knowledge-base" / f"{local.ids['atlas']}.json").write_text('{"version":3,"documents":[]}')
    tails = ("/me/sql-agents", f"/me/access/{local.ids['atlas']}", "/knowledge-spaces", "/overview")
    steps = [("owner", "GET", PREFIX + tail) for tail in tails]
    golden = Golden(broken, {}, steps, local.readers, local.seeded_audit, local.ids)
    try:
        ts, py = _run(node, golden, python=False), _run(node, golden, python=True)
    finally:
        shutil.rmtree(broken, ignore_errors=True)
    _assert_alike(golden, ts, py)
    assert all(answer.status != 200 for answer in ts.answers), [(a.step, a.status) for a in ts.answers]
    assert not py.counts["answered"], py.counts
