"""The child-process protocol, run for real: handshake, Unix socket, ready line, and exit when stdin closes."""

from __future__ import annotations

import asyncio
import inspect
import io
import json
import os
import secrets
import socket
import stat
import subprocess
import sys
import tempfile
import time
from collections.abc import Iterator
from pathlib import Path
from typing import Any, cast

import httpx
import pytest

from clinicle_app import sidecar
from clinicle_app.automation.routes import AutomationEndpoint
from clinicle_app.core import jscollate, jstime, nodetables
from clinicle_app.core.host import HostClient
from clinicle_app.core.principal import sign_principal
from clinicle_app.knowledgebase.write_routes import WriterLease
from clinicle_app.records.routes import RecordsEndpoint
from clinicle_app.settings import AppSettings
from clinicle_app.sidecar import HandshakeError, build_services, parse_handshake

from .node_constants import ts_constant

APP_SRC = Path(__file__).resolve().parents[2] / "src"


def test_parse_handshake_accepts_the_documented_line() -> None:
    key = secrets.token_hex(32)
    handshake = parse_handshake(json.dumps({"v": 1, "key": key, "socket": "/tmp/x/app.sock"}) + "\n")
    assert handshake.key == bytes.fromhex(key)
    assert handshake.socket_path == "/tmp/x/app.sock"
    assert handshake.math_log == ()
    assert (handshake.tz, handshake.icu) == (None, None)


def test_parse_handshake_reads_the_servers_zone_rule_versions() -> None:
    line = json.dumps({"v": 1, "key": "00" * 32, "socket": "/s", "tz": "2026e", "icu": "79.1"})
    assert (parse_handshake(line).tz, parse_handshake(line).icu) == ("2026e", "79.1")


@pytest.mark.parametrize(
    ("versions", "match"),
    [
        ({"tz": jstime.TZ_VERSION, "icu": jstime.ICU_VERSION}, True),
        ({"tz": "2026f", "icu": jstime.ICU_VERSION}, False),
        ({}, False),
    ],
)
def test_the_zone_rules_are_said_once_at_start_versions_only(
    versions: dict[str, str], match: bool, tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    handshake = parse_handshake(json.dumps({"v": 1, "key": "00" * 32, "socket": "/s", **versions}))
    services = build_services(AppSettings.from_environ({"OMB_DATA_DIR": str(tmp_path)}), handshake)
    assert services.zone_rules == (versions.get("tz"), versions.get("icu"))
    said = [json.loads(line) for line in capsys.readouterr().err.splitlines()]
    zone_rules = [line for line in said if line["event"] == "zone-rules"]
    node = {"tz": versions.get("tz"), "icu": versions.get("icu")}
    app = {"tz": jstime.TZ_VERSION, "icu": jstime.ICU_VERSION}
    assert zone_rules == [{"service": "clinicle-app", "event": "zone-rules", "node": node, "app": app, "match": match}]


def _started(tmp_path: Path, **fields: object) -> object:
    handshake = parse_handshake(json.dumps({"v": 1, "key": "00" * 32, "socket": "/s", **fields}))
    return build_services(AppSettings.from_environ({"OMB_DATA_DIR": str(tmp_path)}), handshake)


# The other supported ICU: what a child that lost CLINICLE_NODE_UNICODE would be beside.
OTHER_ICU = next(icu for icu in nodetables.SUPPORTED.values() if icu != nodetables.ICU)


@pytest.mark.parametrize(
    "groups",
    [["knowledge-read"], ["python-health", "feature-notes", "knowledge-read"], ["automation-waits"]],
)
def test_a_group_with_a_typescript_twin_is_refused_under_another_icu(groups: list[str], tmp_path: Path) -> None:
    with pytest.raises(HandshakeError) as refused:
        _started(tmp_path, icu=OTHER_ICU, groups=groups)
    assert f"ICU {OTHER_ICU}" in str(refused.value) and f"ICU {nodetables.ICU}" in str(refused.value)
    assert not list(tmp_path.iterdir()), "refused before anything is made"


@pytest.mark.parametrize(
    "fields",
    [
        {"icu": OTHER_ICU, "groups": ["python-health", "feature-notes"]},
        {"icu": OTHER_ICU},
        {"icu": nodetables.ICU, "groups": ["python-health", "knowledge-read"]},
        {"groups": ["python-health", "knowledge-read"]},
    ],
    ids=["no-twin-group", "no-group", "the-tables-icu", "icu-not-sent"],
)
def test_the_app_starts_where_no_answer_could_differ(fields: dict[str, object], tmp_path: Path) -> None:
    _started(tmp_path, **fields)


@pytest.mark.parametrize(("writer", "held"), [("app", False), ("app", True), ("here", False)])
def test_the_knowledge_writer_removes_a_crashs_temp_files_as_it_starts(tmp_path: Path, writer: str, held: bool) -> None:
    folder = tmp_path / "knowledge-base"
    (folder / "b1.pdfs").mkdir(parents=True)
    uuid_ = "0e6f3a52-1111-4222-8333-444455556666"
    left = [folder / f"b1.json.4242.{uuid_}.tmp", folder / "b1.pdfs" / f"{'a' * 64}.pdf.4242.{uuid_}.tmp"]
    for path in left:
        path.write_bytes(b"LEFTOVER")
    other = WriterLease(tmp_path / "python-app" / "knowledge-writer.lock")
    if held:  # another process still writes: its temp files may be a save under way
        assert other.take()
    try:
        services = cast(Any, _started(tmp_path, host="/h", knowledgeWriter=writer))
        swept = writer == "app" and not held
        assert [path.exists() for path in left] == [not swept] * len(left)
        # Let go again: the first write takes it, as before.
        assert services.knowledge_write.lease is not None and not services.knowledge_write.lease.held()
        assert held or other.take()
    finally:
        other.release()


def test_the_automation_reads_are_built_in_the_report_routes_own_slots(tmp_path: Path) -> None:
    handshake = parse_handshake(json.dumps({"v": 1, "key": "00" * 32, "socket": "/s", "host": "/h"}))
    services = build_services(AppSettings.from_environ({"OMB_DATA_DIR": str(tmp_path)}), handshake)
    records = cast(RecordsEndpoint, services.records)
    assert cast(AutomationEndpoint, services.automation).slots is records.slots


def test_the_collation_is_nodes_only_when_its_icu_answers_the_probes_alike(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    probes = [["a_x", "a-x", -1], ["a", "a\u0000", 0], ["å", "z", -1]]
    base = {"v": 1, "key": "00" * 32, "socket": "/s", "icu": nodetables.ICU}
    settings = AppSettings.from_environ({"OMB_DATA_DIR": str(tmp_path)})
    try:
        handshake = parse_handshake(json.dumps({**base, "collation": {"locale": "en-US", "probes": probes}}))
        assert handshake.collation == ("en-US", (("a_x", "a-x", -1), ("a", "a\u0000", 0), ("å", "z", -1)))
        build_services(settings, handshake)
        opened = jscollate.active() is not None
        flipped = [["å", "z", 1]]
        build_services(
            settings, parse_handshake(json.dumps({**base, "collation": {"locale": "en-US", "probes": flipped}}))
        )
        assert jscollate.active() is None
        build_services(settings, parse_handshake(json.dumps(base)))
    finally:
        jscollate.use(None)
    said = [json.loads(line) for line in capsys.readouterr().err.splitlines()]
    collation = [line for line in said if line["event"] == "collation"]
    assert [line["match"] for line in collation] == [opened, False]
    if opened:
        assert collation[0]["detail"].startswith(f"ICU {nodetables.ICU} at ")
    assert all("a_x" not in line["detail"] for line in collation)


@pytest.mark.parametrize(
    "collation",
    [
        {"locale": "en US", "probes": [["a", "b", -1]]},
        {"locale": "en-US", "probes": [["a", "b"]]},
        {"locale": "en-US", "probes": [["a", "b", 2]]},
        {"locale": "en", "probes": [["a", "b", True]]},
        {"locale": "en", "probes": [["a" * 33, "b", 0]]},
        {"locale": "en", "probes": [["a", "b", 1]] * 65},
        ["en-US"],
    ],
)
def test_a_collation_that_cannot_be_read_turns_the_collation_off_and_nothing_else(
    collation: object, tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    line = json.dumps({"v": 1, "key": "00" * 32, "socket": "/s", "icu": nodetables.ICU, "collation": collation})
    handshake = parse_handshake(line)
    assert handshake.collation is None and handshake.collation_refused is not None
    assert handshake.icu == nodetables.ICU and handshake.key == bytes(32)
    earlier = jscollate.open_collation(nodetables.ICU, "en-US")
    jscollate.use(earlier)
    try:
        build_services(AppSettings.from_environ({"OMB_DATA_DIR": str(tmp_path)}), handshake)
        assert jscollate.active() is None
    finally:
        jscollate.use(None)
        if earlier is not None:
            earlier.close()
    said = [json.loads(line) for line in capsys.readouterr().err.splitlines()]
    assert [line for line in said if line["event"] == "collation"] == [
        {"service": "clinicle-app", "event": "collation", "match": False, "detail": handshake.collation_refused}
    ]


def test_parse_handshake_reads_the_servers_math_log_pairs() -> None:
    line = json.dumps(
        {"v": 1, "key": "00" * 32, "socket": "/s", "mathLog": [[14, 2.6390573296152584], [2.0, 0.6931471805599453]]}
    )
    assert parse_handshake(line).math_log == ((14.0, 2.6390573296152584), (2.0, 0.6931471805599453))


@pytest.mark.parametrize(
    "line",
    [
        "",
        "not json",
        "[]",
        json.dumps({"v": 2, "key": "00" * 32, "socket": "/s"}),
        json.dumps({"v": 1, "key": "00" * 8, "socket": "/s"}),
        json.dumps({"v": 1, "key": "zz" * 32, "socket": "/s"}),
        json.dumps({"v": 1, "key": "00" * 32, "socket": "relative.sock"}),
        json.dumps({"v": 1, "key": "00" * 32, "socket": "/s", "mathLog": {"14": 2.6}}),
        json.dumps({"v": 1, "key": "00" * 32, "socket": "/s", "mathLog": [[14]]}),
        json.dumps({"v": 1, "key": "00" * 32, "socket": "/s", "mathLog": [[14, "2.6"]]}),
        json.dumps({"v": 1, "key": "00" * 32, "socket": "/s", "mathLog": [[True, 0]]}),
        json.dumps({"v": 1, "key": "00" * 32, "socket": "/s", "mathLog": [[2, 0.69]] * 65}),
        json.dumps({"v": 1, "key": "00" * 32, "socket": "/s", "tz": 2026}),
        json.dumps({"v": 1, "key": "00" * 32, "socket": "/s", "icu": ""}),
        json.dumps({"v": 1, "key": "00" * 32, "socket": "/s", "tz": "x" * 33}),
    ],
)
def test_parse_handshake_refuses_anything_else(line: str) -> None:
    with pytest.raises(HandshakeError):
        parse_handshake(line)


@pytest.fixture
def short_dir() -> Iterator[Path]:
    # A Unix socket path must stay under about 100 bytes; macOS temp folders are long.
    with tempfile.TemporaryDirectory(dir="/tmp" if os.name == "posix" else None, prefix="omb-py-") as name:
        yield Path(name)


def start(socket_path: Path, key: bytes, data_dir: Path | None) -> subprocess.Popen[str]:
    env = {key: value for key, value in os.environ.items() if key != "OMB_DATA_DIR"}
    env.update({"PYTHONPATH": str(APP_SRC), "PYTHONUNBUFFERED": "1"})
    if data_dir is not None:
        env["OMB_DATA_DIR"] = str(data_dir)
    child = subprocess.Popen(
        [sys.executable, "-m", "clinicle_app"],
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        env=env,
    )
    assert child.stdin is not None and child.stdout is not None
    child.stdin.write(json.dumps({"v": 1, "key": key.hex(), "socket": str(socket_path)}) + "\n")
    child.stdin.flush()
    return child


@pytest.mark.skipif(os.name != "posix", reason="the sidecar serves a Unix socket")
def test_serves_on_the_socket_and_exits_when_stdin_closes(short_dir: Path) -> None:
    key = secrets.token_bytes(32)
    socket_path = short_dir / "app.sock"
    child = start(socket_path, key, short_dir)
    try:
        assert child.stdout is not None and child.stdin is not None
        ready = json.loads(child.stdout.readline())
        assert ready["ready"] is True and ready["pid"] == child.pid
        assert stat.S_IMODE(os.stat(socket_path).st_mode) == 0o600

        claims: dict[str, object] = {
            "rid": "sidecar-1",
            "iat": time.time_ns() // 1_000_000,
            "method": "GET",
            "path": "/api/python/health",
            "auth": {"kind": "loopback", "scopes": ["admin", "client"]},
        }
        with httpx.Client(transport=httpx.HTTPTransport(uds=str(socket_path)), base_url="http://python-app") as http:
            response = http.get("/api/python/health", headers={"x-clinicle-principal": sign_principal(key, claims)})
            assert response.status_code == 200
            assert response.json()["pid"] == child.pid
            assert http.get("/api/python/health").status_code == 401

        child.stdin.close()
        assert child.wait(timeout=10) == 0
        assert not socket_path.exists()
    finally:
        if child.poll() is None:
            child.kill()
            child.wait()


# The real serve() (handshake, socket, ready line, stdin watch) with the app swapped for one slow write: a worker thread
# that commits a file after a while, as a slow fsync or a queued write would (the 4c design review's linger case).
LINGER = """
import asyncio, sys, time
sys.path.insert(0, sys.argv[3])
import anyio
from starlette.applications import Starlette
from starlette.responses import JSONResponse
from starlette.routing import Route
from clinicle_app import sidecar
from clinicle_app.automation.routes import AutomationEndpoint

async def slow(request):
    def work():
        time.sleep(float(sys.argv[2]))
        with open(sys.argv[1], "w") as committed:
            committed.write("committed")
    await anyio.to_thread.run_sync(work)
    return JSONResponse({"ok": True})

app = Starlette(routes=[Route("/slow", slow, methods=["POST"])])
sidecar.create_app = lambda verifier, services: app
handshake = sidecar.parse_handshake(sys.stdin.readline())
asyncio.run(sidecar.serve(handshake, sys.stdin, sys.stdout, sidecar.AppServices(), exit_grace_s=float(sys.argv[4])))
"""


@pytest.mark.skipif(os.name != "posix", reason="the sidecar serves a Unix socket")
def test_a_parent_that_died_mid_request_leaves_no_process_working_past_the_grace(short_dir: Path) -> None:
    """With the parent gone (killed outright: its end of stdin closes), uvicorn would wait for the open request and the
    work behind it with no limit, and the orphan would commit that work after the parent died. It ends itself instead,
    the grace after stdin's end, and the work never lands."""
    socket_path, marker = short_dir / "app.sock", short_dir / "committed.txt"
    child = subprocess.Popen(
        [sys.executable, "-c", LINGER, str(marker), "4", str(APP_SRC), "0.5"],
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        env={**os.environ, "PYTHONUNBUFFERED": "1"},
    )
    try:
        assert child.stdin is not None and child.stdout is not None
        child.stdin.write(json.dumps({"v": 1, "key": secrets.token_hex(32), "socket": str(socket_path)}) + "\n")
        child.stdin.flush()
        assert json.loads(child.stdout.readline())["ready"] is True
        # A request whose work runs well past the grace, then the parent goes away mid-request.
        with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as asking:
            asking.connect(str(socket_path))
            asking.sendall(b"POST /slow HTTP/1.1\r\nhost: x\r\ncontent-length: 0\r\n\r\n")
            time.sleep(0.3)
            child.stdin.close()
            started = time.monotonic()
            assert child.wait(timeout=10) == 0
            assert time.monotonic() - started < 3, "it ended at its grace, not when the work finished"
        time.sleep(4.5)
        assert not marker.exists(), "the abandoned work never committed"
        assert child.stderr is not None
        assert any(json.loads(line)["event"] == "parent-gone-exit" for line in child.stderr.read().splitlines())
    finally:
        if child.poll() is None:
            child.kill()
            child.wait()


@pytest.mark.skipif(os.name != "posix", reason="the sidecar serves a Unix socket")
def test_the_knowledge_writer_commits_nothing_once_its_own_apps_stdin_closed(short_dir: Path) -> None:
    line = {"v": 1, "key": secrets.token_hex(32), "socket": str(short_dir / "app.sock"),
            "host": str(short_dir / "host.sock"), "knowledgeWriter": "app"}  # fmt: skip
    handshake = parse_handshake(json.dumps(line))
    settings = AppSettings.from_environ({"OMB_DATA_DIR": str(short_dir)})
    gone, other = build_services(settings, handshake), build_services(settings, handshake)
    writer = gone.knowledge_write
    assert writer is not None and writer.writer and not writer.parent_gone.is_set()
    # stdin already at its end, and a grace long enough that this test's own process is never ended by it.
    asyncio.run(asyncio.wait_for(sidecar.serve(handshake, io.StringIO(""), io.StringIO(), gone, exit_grace_s=1e7), 30))
    assert writer.parent_gone.is_set() and not writer.alive()
    # Another app built in the same process is not told its server went away.
    assert other.knowledge_write is not None and not other.knowledge_write.parent_gone.is_set()

    async def close() -> None:
        for each in other.on_shutdown:
            await each()

    asyncio.run(close())


@pytest.mark.skipif(os.name != "posix", reason="the sidecar serves a Unix socket")
def test_refuses_to_start_without_the_data_folder(short_dir: Path) -> None:
    """The Node server always passes OMB_DATA_DIR; without it there is no cache to read, so the app does not start."""
    child = start(short_dir / "app.sock", secrets.token_bytes(32), None)
    try:
        assert child.wait(timeout=30) == 2
        assert child.stderr is not None
        assert json.loads(child.stderr.read().splitlines()[-1])["event"] == "start-refused"
        assert not (short_dir / "app.sock").exists()
    finally:
        if child.poll() is None:
            child.kill()
            child.wait()


def test_a_bad_handshake_exits_with_status_2(short_dir: Path) -> None:
    env = {**os.environ, "PYTHONPATH": str(APP_SRC)}
    result = subprocess.run(
        [sys.executable, "-m", "clinicle_app"],
        input="nope\n",
        capture_output=True,
        text=True,
        env=env,
        timeout=30,
        check=False,
    )
    assert result.returncode == 2
    assert json.loads(result.stderr.splitlines()[-1])["event"] == "handshake-refused"


# Longer than any delay between a client's last use of an idle connection and its own timer letting the connection go.
_MARGIN_S = 1.0


def test_each_client_lets_an_idle_connection_go_at_least_a_second_before_the_other_sides_server_closes_it() -> None:
    assert ts_constant("sidecar.ts", "APP_SOCKET_IDLE_MS") / 1000 + _MARGIN_S <= sidecar.KEEP_ALIVE_S
    assert "timeout_keep_alive=KEEP_ALIVE_S" in inspect.getsource(sidecar.serve)
    pool = cast(Any, HostClient("/unused.sock", bytes(32)))._transport._pool
    assert pool._keepalive_expiry + _MARGIN_S <= ts_constant("host.ts", "HOST_KEEP_ALIVE_MS") / 1000
    assert pool._max_connections <= ts_constant("host.ts", "HOST_CONNECTIONS_MAX")


def test_an_orphan_ends_itself_within_the_servers_own_stop_and_well_within_a_new_servers_wait() -> None:
    assert inspect.signature(sidecar.serve).parameters["exit_grace_s"].default == sidecar.PARENT_GONE_GRACE_S
    assert ts_constant("sidecar.ts", "STOP_GRACE_MS") / 1000 >= sidecar.PARENT_GONE_GRACE_S + _MARGIN_S
    assert ts_constant("sidecar.ts", "EARLIER_APP_WAIT_MS") / 1000 >= sidecar.PARENT_GONE_GRACE_S + _MARGIN_S
