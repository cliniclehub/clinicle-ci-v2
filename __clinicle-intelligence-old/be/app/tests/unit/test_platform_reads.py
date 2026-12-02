"""Slice 5d's endpoint and its read-only store, with a stand-in for the Node server's facts: who is answered, what is
handed back, that nothing is written and that no stored value reaches the log. The answers themselves are checked
against the Node server's in tests/crosslang and tests/contract."""

from __future__ import annotations

import sqlite3
import threading
import time
import zoneinfo
from collections.abc import Sequence
from pathlib import Path
from typing import Any, cast

import pytest
from fastapi.testclient import TestClient

from clinicle_app.agentplatform import read_routes
from clinicle_app.agentplatform.builder import default_config
from clinicle_app.agentplatform.platformdb import PlatformDB, open_platform_db
from clinicle_app.agentplatform.read_routes import DEFER_HEADER, READ_ROUTES, PlatformReadEndpoint, match
from clinicle_app.agentplatform.reads import Facts, reader_from
from clinicle_app.agentplatform.stored import BUILDER_POLICY, CAPABILITY_CONFIG, MAPPING_DEFINITION, Defer
from clinicle_app.app import AppServices, create_app
from clinicle_app.core.host import HostClient, HostError
from clinicle_app.core.principal import PrincipalVerifier, sign_principal
from clinicle_app.core.reports import ReportSlots

KEY = bytes(range(1, 33))
PREFIX = "/api/agent-platform/"
PATIENT_WORDS = "patient words that stay out of the log"


class Server:
    """What `HostClient.platform_facts` answers."""

    def __init__(self, answer: dict[str, object] | Exception | None = None) -> None:
        self.answer = answer if answer is not None else {}
        self.asked: list[list[str]] = []

    async def platform_facts(self, rid: str, want: Sequence[str]) -> dict[str, object]:
        self.asked.append(list(want))
        if isinstance(self.answer, Exception):
            raise self.answer
        return self.answer


def _database(folder: Path) -> Path:
    with sqlite3.connect(folder / "agent-platform.db") as db:
        db.executescript(
            """
            PRAGMA journal_mode = WAL;
            CREATE TABLE platform_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
            CREATE TABLE access_teams (id TEXT PRIMARY KEY, workspace_id TEXT, name TEXT, members_json TEXT,
              archived_at INTEGER, description TEXT, color TEXT);
            CREATE TABLE memory_records (id TEXT, workspace_id TEXT, memory_type TEXT, scope TEXT, owner_ref TEXT,
              bot_id TEXT, collection TEXT, content TEXT, classification TEXT, provenance_json TEXT, confidence REAL,
              status TEXT, created_at INTEGER, updated_at INTEGER, expires_at INTEGER);
            INSERT INTO platform_meta VALUES ('workspace_id', 'ws_1');
            """
        )
        db.execute("INSERT INTO access_teams VALUES ('team_1', 'ws_1', 'Ward', '[\"a@b.co\"]', NULL, 'd', 'teal')")
        db.execute(
            "INSERT INTO memory_records VALUES ('mem_1', 'ws_1', 'long_term', 'user', 'owner', 'b', '', ?, 'internal',"
            " '{}', 1.0, 'active', 1, 2, NULL)",
            (PATIENT_WORDS,),
        )
    return folder


def _context(*, admin: bool = True, workspace: str = "ws_1") -> dict[str, object]:
    principal = {"workspaceId": workspace, "kind": "owner", "id": "owner", "email": None, "admin": admin}
    return {"workspaceId": workspace, "principal": principal, "isAdmin": admin, "ownOnly": False}


class App:
    def __init__(self, folder: Path, server: Server) -> None:
        self.endpoint = PlatformReadEndpoint(data_dir=folder, host=cast(HostClient, server))
        verifier = PrincipalVerifier(KEY)
        self.client = TestClient(
            create_app(verifier, AppServices(platform_reads=self.endpoint)), base_url="http://python-app"
        )
        self.next = 0

    def get(self, path: str, context: dict[str, object] | None = None, method: str = "GET") -> Any:
        self.next += 1
        claims: dict[str, object] = {
            "rid": f"r{self.next}", "iat": time.time_ns() // 1_000_000, "method": method, "path": path,
            "auth": {"kind": "loopback", "scopes": ["admin", "client"]}, "ctx": context or _context(),
        }  # fmt: skip
        return self.client.request(method, path, headers={"x-clinicle-principal": sign_principal(KEY, claims)})


def _deferred(response: Any) -> bool:
    return (response.status_code, response.headers.get(DEFER_HEADER), response.content) == (200, "1", b"{}")


def test_an_answer_is_private_and_node_s_bytes(tmp_path: Path) -> None:
    app = App(_database(tmp_path), Server())
    response = app.get(PREFIX + "teams")
    assert response.content == (
        b'{"teams":[{"id":"team_1","name":"Ward","members":["a@b.co"],"description":"d","color":"teal"}]}'
    )
    assert response.headers["cache-control"] == "private, no-store" and DEFER_HEADER not in response.headers
    assert app.endpoint.counts() == {"answered": {"teams": 1}, "deferred": {}}


def test_only_an_administrator_s_routes_ask_for_more_than_the_reader_s_own(tmp_path: Path) -> None:
    server = Server()
    app = App(_database(tmp_path), server)
    for route in READ_ROUTES:
        path = route.pattern.pattern.replace("([A-Za-z0-9_-]{1,128})", "b1").replace("([^/]{1,600})", "s1")
        assert match(path) is not None, path
        if route.admin:
            response = app.get(path, _context(admin=False))
            assert _deferred(response) and response.headers["cache-control"] == "private, no-store", route.name
    assert server.asked == [], "a refused reader's request asks the server nothing: it is handed back"
    own = {route.name for route in READ_ROUTES if not route.admin}
    assert own == {"me/sql-agents", "me/memory", "me/actions", "me/runs", "me/follow-ups", "me/access"}
    for route in READ_ROUTES:
        if not route.admin:
            assert set(route.facts) <= {"bots", "usable", "denied", "granted", "credentials", "spaceCounts"}, route.name
    assert app.get(PREFIX + "me/memory", _context(admin=False)).json()["records"][0]["content"] == PATIENT_WORDS


def test_the_app_log_never_carries_a_stored_value(tmp_path: Path, capsys: pytest.CaptureFixture[str]) -> None:
    folder = _database(tmp_path)
    app = App(folder, Server())
    assert app.get(PREFIX + "me/memory").status_code == 200
    with sqlite3.connect(folder / "agent-platform.db") as db:
        db.execute("UPDATE access_teams SET members_json = ?", (PATIENT_WORDS,))
    assert _deferred(app.get(PREFIX + "teams"))
    logged = capsys.readouterr()
    assert '"event": "platform-read-deferred", "route": "teams", "reason": "stored-json"' in logged.err
    assert PATIENT_WORDS not in logged.err + logged.out
    assert PATIENT_WORDS not in str(app.endpoint.counts())
    # An error of another kind is logged by its type alone: its message may hold what the server or the store said.
    failing = App(folder, Server(RuntimeError(PATIENT_WORDS)))
    assert _deferred(failing.get(PREFIX + "sql/connectors"))
    logged = capsys.readouterr()
    assert '"reason": "error:RuntimeError"' in logged.err and PATIENT_WORDS not in logged.err + logged.out
    assert failing.endpoint.deferred == {"sql/connectors error:RuntimeError": 1}


@pytest.mark.parametrize(
    ("path", "context", "answer"),
    [
        ("teams", {}, None),
        ("teams", {**_context(), "isAdmin": "yes"}, None),
        ("teams", {**_context(), "principal": {"id": "owner"}}, None),
        ("teams", _context(workspace="ws_2"), None),
        ("sql/connectors", _context(), HostError("the server did not answer /v1/platform-facts")),
        ("overview", _context(), {"bots": "none"}),
        ("analytics/settings", _context(), {}),
        ("builder-policy", _context(), None),  # a table this database does not have: SQLite's error
        ("nothing", _context(), None),
        ("bots/a.b", _context(), None),
    ],
)
def test_whatever_this_app_cannot_answer_for_certain_is_handed_back(
    tmp_path: Path, path: str, context: dict[str, object], answer: dict[str, object] | Exception | None
) -> None:
    app = App(_database(tmp_path), Server(answer))
    response = app.get(PREFIX + path, context or {"none": True})
    assert _deferred(response), (path, response.content)
    assert app.endpoint.answered.total() == 0 and app.endpoint.deferred.total() == 1


def test_a_path_it_does_not_serve_is_handed_back_whatever_it_holds(tmp_path: Path) -> None:
    app = App(_database(tmp_path), Server())
    for tail in ("runs/%0Ab", "runs/a%0A", "%0A", "teams/%0D%0A", "teams/", "semantic/overview", "people"):
        response = app.get(PREFIX + tail)
        assert _deferred(response), (tail, response.status_code, response.content)


def test_only_a_get_is_answered(tmp_path: Path) -> None:
    app = App(_database(tmp_path), Server())
    for method in ("POST", "PUT", "DELETE", "PATCH"):
        assert _deferred(app.get(PREFIX + "teams", method=method)), method
    assert app.endpoint.answered.total() == 0


def test_a_reply_too_large_for_the_server_to_send_on_is_handed_back(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    app = App(_database(tmp_path), Server())
    size = len(app.get(PREFIX + "teams").content)
    monkeypatch.setattr(read_routes, "REPLY_MAX", size)
    assert not _deferred(app.get(PREFIX + "teams"))
    monkeypatch.setattr(read_routes, "REPLY_MAX", size - 1)
    assert _deferred(app.get(PREFIX + "teams"))
    assert app.endpoint.deferred == {"teams too-large": 1}


def test_the_database_is_read_and_never_written_or_made(tmp_path: Path) -> None:
    folder = _database(tmp_path)
    before = (folder / "agent-platform.db").read_bytes()
    with open_platform_db(folder) as db:
        assert db.workspace_id == "ws_1"
        for statement in (
            "UPDATE access_teams SET name = 'x'", "DELETE FROM memory_records", "CREATE TABLE more (a)",
            "INSERT INTO platform_meta VALUES ('k', 'v')", "ALTER TABLE access_teams ADD COLUMN more TEXT",
        ):  # fmt: skip
            with pytest.raises(sqlite3.OperationalError, match=r"readonly|read-only"):
                db.all(statement)
    assert (folder / "agent-platform.db").read_bytes() == before
    empty = tmp_path / "empty"
    empty.mkdir()
    with pytest.raises(sqlite3.OperationalError), open_platform_db(empty):
        pass
    assert list(empty.iterdir()) == []


def test_one_request_reads_one_state(tmp_path: Path) -> None:
    folder = _database(tmp_path)
    writer = sqlite3.connect(folder / "agent-platform.db")
    try:
        with open_platform_db(folder) as db:
            writer.execute("UPDATE access_teams SET name = 'Later'")
            writer.commit()
            assert db.all("SELECT name FROM access_teams") == [{"name": "Ward"}]
    finally:
        writer.close()


@pytest.mark.parametrize(
    ("statement", "reason"),
    [
        ("SELECT x'00' AS v", "stored-value"),
        ("SELECT 9007199254740992 AS v", "stored-value"),
        ("SELECT -9007199254740992 AS v", "stored-value"),
        ("SELECT 'a' || char(0) AS v", "stored-text"),
        ("SELECT CAST(x'ff' AS TEXT) AS v", "stored-text"),
    ],
)
def test_a_value_node_would_read_otherwise_is_handed_back(tmp_path: Path, statement: str, reason: str) -> None:
    with open_platform_db(_database(tmp_path)) as db:
        assert isinstance(db, PlatformDB)
        assert db.all("SELECT 9007199254740991 AS v") == [{"v": 9007199254740991}]
        with pytest.raises(Defer, match=reason):
            db.all(statement)


def test_a_stored_configuration_is_rebuilt_in_the_schema_s_order_and_nothing_is_changed() -> None:
    config = default_config("custom")
    shuffled = {key: config[key] for key in reversed(list(config))}
    parsed = cast(dict[str, Any], CAPABILITY_CONFIG(shuffled))
    assert list(parsed) == ["schemaVersion", "botType", "orchestratorId", "capabilities", "access"]
    assert parsed == config

    def changed(path: tuple[str, ...], value: object) -> object:
        copy = default_config("custom")
        at: Any = copy
        for key in path[:-1]:
            at = at[key]
        at[path[-1]] = value
        return copy

    for path, value in (
        (("access", "people"), [" a@b.co"]), (("access", "people"), ["A@b.co"]), (("access", "people"), ["a"]),
        (("access", "people"), ["a@b.co", "a@b.co"]), (("access", "teams"), ["t"] * 2), (("extra",), 1),
        (("schemaVersion",), True), (("schemaVersion",), 2), (("capabilities", "rag", "maxResults"), 1.5),
        (("capabilities", "rag", "maxResults"), True), (("capabilities", "longTermMemory", "collections"), ["a/b"]),
        (("capabilities", "longTermMemory", "collections"), [" a"]),
        (("capabilities", "sqlExecution", "allowedObjects"), ["x" * 257]),
        (("capabilities", "delegation", "scope"), None),
    ):  # fmt: skip
        with pytest.raises(Defer):
            CAPABILITY_CONFIG(changed(path, value))


def test_a_stored_mapping_definition_gets_zod_s_defaults_in_zod_s_order() -> None:
    stored = {"objects": [{"columns": [{"name": "Day"}], "name": "dbo.v"}]}
    parsed = cast(dict[str, Any], MAPPING_DEFINITION(stored))
    assert parsed == {
        "domain": "", "objects": [{"name": "dbo.v", "description": "",
        "columns": [{"name": "Day", "description": "", "synonyms": []}]}], "entities": [], "relationships": [],
        "definitions": [], "statusMappings": [], "templates": [],
    }  # fmt: skip
    assert list(parsed["objects"][0]) == ["name", "description", "columns"]
    for bad in (
        {"objects": []}, {"objects": [{"name": "a.b.c", "columns": [{"name": "d"}]}]},
        {**stored, "metrics": [{"id": "M", "name": "n", "object": "o", "aggregation": "count"}]},
        {**stored, "statusMappings": [{"object": "o", "column": "c", "values": {"__proto__": "x"}}]},
    ):  # fmt: skip
        with pytest.raises(Defer):
            MAPPING_DEFINITION(bad)
    assert BUILDER_POLICY({"modes": {}, "revision": 1}) == {"revision": 1, "modes": {}}
    with pytest.raises(Defer):
        BUILDER_POLICY({"revision": -1, "modes": {}})


def test_a_stored_time_zone_is_one_intl_accepts_whatever_this_machines_tzdata_lists(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    # A machine's tzdata can list names Intl refuses: files like posix/ and right/ copies, or a zone newer than Node's.
    listed = frozenset({"Asia/Amman", "Mars/Base", "posix/Asia/Amman", "right/Asia/Amman"})
    monkeypatch.setattr(zoneinfo, "available_timezones", lambda: set(listed))

    def mapping(zone: str) -> object:
        time_rule = {"column": "Day", "storedAs": "utc", "timezone": zone}
        return MAPPING_DEFINITION({"objects": [{"columns": [{"name": "Day"}], "name": "dbo.v", "time": time_rule}]})

    for refused in ("Mars/Base", "posix/Asia/Amman", "right/Asia/Amman", "localtime", "Factory", "posixrules", "EST"):
        with pytest.raises(Defer):
            mapping(refused)
    for accepted in ("UTC", "Asia/Amman", "US/Pacific-New", "asia/amman"):
        mapping(accepted)


def test_facts_the_server_did_not_give_are_never_assumed() -> None:
    facts = Facts(
        {"bots": [{"id": "b", "name": "B"}], "usable": {"b": False}, "credentials": {"connectors": {"c": True}}}
    )
    assert facts.usable("b") is False and facts.credential("connectors", "c") is True
    for ask in (
        lambda: facts.usable("other"), lambda: facts.credential("connectors", "other"),
        lambda: facts.credential("tools", "c"), facts.people, facts.map_people, facts.libraries, facts.not_migrated,
        facts.analytics_defaults, lambda: facts.space_counts("ks"),
    ):  # fmt: skip
        with pytest.raises(Defer):
            ask()
    with pytest.raises(Defer):
        reader_from({"workspaceId": "ws"})


def test_a_missing_answer_about_an_item_never_allows_it() -> None:
    answers = {"mapping-set": {"kept": False, "unticked": True, "odd": "no"}}
    facts = Facts({"denied": answers, "granted": {"mapping-set": {"held": True, "odd": 1}}})
    denied = {item: facts.denied("mapping-set", item) for item in ("kept", "unticked", "odd", "new")}
    assert denied == {"kept": False, "unticked": True, "odd": True, "new": True}
    assert facts.denied("api-tool", "kept") is True
    assert [facts.granted("mapping-set", item) for item in ("held", "odd", "new")] == [True, False, False]
    assert Facts({}).denied("mapping-set", "kept") is True and Facts({}).granted("mapping-set", "held") is False
    # null: the server has no such rule, so nothing is unticked and no role grants anything.
    none = Facts({"denied": None, "granted": None})
    assert none.denied("mapping-set", "kept") is False and none.granted("mapping-set", "held") is False


def test_no_secret_reference_is_read_into_this_process(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    folder = _database(tmp_path)
    with sqlite3.connect(folder / "agent-platform.db") as db:
        db.executescript(
            """
            CREATE TABLE sql_connectors (id TEXT, workspace_id TEXT, name TEXT, host TEXT, port INTEGER,
              database_name TEXT, username TEXT, credential_ref TEXT, encrypt INTEGER, trust_server_certificate INTEGER,
              max_rows INTEGER, timeout_ms INTEGER, created_by TEXT, created_at INTEGER, updated_at INTEGER,
              disabled_at INTEGER, slug TEXT, tier TEXT);
            CREATE TABLE task_tools (id TEXT, workspace_id TEXT, name TEXT, description TEXT, kind TEXT,
              config_json TEXT, created_by TEXT, created_at INTEGER, updated_at INTEGER, disabled_at INTEGER);
            INSERT INTO sql_connectors VALUES ('sc_1', 'ws_1', 'Reporting', 'h', 1433, 'd', 'u', 'SECREF-connector',
              1, 0, 500, 30000, 'owner', 1, 1, NULL, 'reporting', 'general');
            INSERT INTO task_tools VALUES ('tool_1', 'ws_1', 'Hook', '', 'webhook',
              '{"url":"https://example.test/h","secretRef":"SECREF-tool"}', 'owner', 1, 1, NULL);
            """
        )
    read: list[object] = []
    every = PlatformDB.all

    def seen(self: PlatformDB, sql: str, *params: object) -> list[dict[str, Any]]:
        rows = every(self, sql, *params)
        read.extend(rows)
        return rows

    monkeypatch.setattr(PlatformDB, "all", seen)
    app = App(folder, Server({"credentials": {"connectors": {"sc_1": True}, "tools": {"tool_1": True}}}))
    connectors = app.get(PREFIX + "sql/connectors")
    tools = app.get(PREFIX + "tools")
    assert not _deferred(connectors) and not _deferred(tools), app.endpoint.counts()
    assert connectors.json()["connectors"][0]["slug"] == "reporting"
    assert tools.json()["tools"][0]["url"] == "https://example.test/h"
    assert read and "SECREF" not in repr(read)
    # A configuration the server could not parse is still the server's to answer, JSON5 included.
    for stored in ("{'url':'https://example.test/h'}", '{"url":"u",}', "not json", "[]"):
        with sqlite3.connect(folder / "agent-platform.db") as db:
            db.execute("UPDATE task_tools SET config_json = ?", (stored,))
        assert _deferred(app.get(PREFIX + "tools")), stored


def test_a_read_past_the_slots_is_handed_back_while_they_are_taken(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    app = App(_database(tmp_path), Server())
    app.endpoint.slots = ReportSlots(1, 0)
    started, release = threading.Event(), threading.Event()
    render = read_routes.render

    def slow(*args: Any) -> bytes:
        if not started.is_set():
            started.set()
            assert release.wait(10)
        return render(*args)

    monkeypatch.setattr(read_routes, "render", slow)
    first: list[Any] = []
    thread = threading.Thread(target=lambda: first.append(app.get(PREFIX + "teams")))
    thread.start()
    try:
        assert started.wait(10)
        assert _deferred(app.get(PREFIX + "teams"))
        assert app.endpoint.deferred == {"teams busy": 1}
    finally:
        release.set()
        thread.join(10)
    assert not _deferred(first[0]) and not _deferred(app.get(PREFIX + "teams"))
