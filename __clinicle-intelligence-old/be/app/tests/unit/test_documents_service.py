"""The render role's routes (A-3.4): the envelope, the size cap, the slot, the worker's timeout, and the socket check.
A stand-in worker replaces the real one where the test is about the service, not the files."""

import asyncio
import json
import os
import socket
import subprocess
import sys
import threading
import time
from collections.abc import Iterator
from pathlib import Path
from types import SimpleNamespace

import pytest
from fastapi.testclient import TestClient

from clinicle_app.documents import selfcheck, service

LIMITS = {
    "timeoutMs": 5_000,
    "convertTimeoutMs": 5_000,
    "maxFileBytes": 1_048_576,
    "queueMs": 0,
    "maxProblems": 40,
    "paramChars": 200,
}
RENDER = {"kind": "pdf", "spec": {"title": "t", "blocks": []}, "limits": LIMITS}
# macOS has no /proc and hides the environment of Apple's own binaries from other processes, so not every process of a
# job can be found there. The service refuses to start (tested below).
needs_proc = pytest.mark.skipif(
    sys.platform == "darwin", reason="a job's processes are ended through /proc, which macOS does not have"
)
INVALID = {"kind": "document", "spec": {"blocks": [{"type": "heading", "level": 7, "text": "x"}]}, "limits": LIMITS}


def sleeper(pid_file: Path) -> list[str]:
    code = f"import os, time; open({str(pid_file)!r}, 'w').write(str(os.getpid())); time.sleep(60)"
    return [sys.executable, "-c", code]


def alive(pid: int) -> bool:
    try:
        return Path(f"/proc/{pid}/stat").read_text().split()[2] != "Z"
    except OSError:
        return False


@pytest.fixture
def client(tmp_path: Path) -> Iterator[TestClient]:
    env = {"DOCUMENTS_MAX_REQUEST_BYTES": "5000", "DOCUMENTS_JOBS_DIR": str(tmp_path / "jobs")}
    with TestClient(service.create_documents_app(env)) as client:
        yield client


def test_an_envelope_that_fails_validation_is_a_400(client: TestClient):
    missing_limit = {**RENDER, "limits": {k: v for k, v in LIMITS.items() if k != "timeoutMs"}}

    for body in [missing_limit, {**RENDER, "limits": {**LIMITS, "timeoutMs": 1}}, {**RENDER, "kind": "slides"}]:
        response = client.post("/v1/render", json=body)
        assert (response.status_code, response.json()["error"]) == (400, "bad_request")
    assert client.post("/v1/render", content=b"{not json").status_code == 400


def test_a_body_over_the_cap_is_a_413_before_it_is_parsed(client: TestClient):
    assert client.post("/v1/render", content=b"{not json" + b" " * 6000).status_code == 413
    assert client.post("/v1/render", content=b"{not json").status_code == 400


def test_a_path_that_is_not_a_route_of_this_role_is_a_404(client: TestClient):
    for method, path in [("get", "/v1/nope"), ("post", "/v1/run"), ("get", "/"), ("get", "/v1/render")]:
        response = client.request(method, path)
        assert (response.status_code, response.json()["error"]) == (404 if path != "/v1/render" else 405, "not_found")


@needs_proc
def test_a_spec_error_is_a_422_with_the_plain_sentences_and_no_file(client: TestClient):
    response = client.post("/v1/render", json=INVALID)

    body = response.json()
    assert (response.status_code, body["error"]) == (422, "invalid_spec")
    assert "title: Field required" in body["errors"]
    assert "blocks[0].level: Input should be less than or equal to 3" in body["errors"]
    assert "file" not in body


def test_an_asset_with_a_mime_outside_the_allow_list_is_a_415_and_a_bad_id_a_400(client: TestClient):
    asset = {"id": "logo", "name": "a.exe", "mime": "application/x-msdownload", "base64": ""}

    assert client.post("/v1/render", json={**RENDER, "assets": [asset]}).status_code == 415
    assert client.post("/v1/render", json={**RENDER, "assets": [{**asset, "id": "../x"}]}).status_code == 400
    check = {"file": {"name": "notes.txt", "mime": "text/plain", "base64": ""}, "limits": LIMITS}
    assert client.post("/v1/check", json=check).status_code == 415


@needs_proc
def test_the_worker_is_killed_and_a_504_returned_at_the_timeout(client: TestClient, tmp_path: Path, monkeypatch):
    monkeypatch.setattr(service, "worker_argv", lambda _job: sleeper(tmp_path / "pid"))
    started = time.monotonic()

    response = client.post("/v1/render", json=RENDER)

    assert (response.status_code, response.json()["error"]) == (504, "timeout")
    assert 4.5 < time.monotonic() - started < 15
    assert not alive(int((tmp_path / "pid").read_text()))


LEAVER = """
import os, subprocess, sys, tempfile, time
from pathlib import Path
detached = subprocess.Popen(["sleep", "60"], start_new_session=True)  # as Playwright starts Chromium
Path(sys.argv[1]).write_text(f"{detached.pid} {tempfile.mkdtemp()}")
time.sleep(60)
"""


@needs_proc
def test_a_killed_worker_leaves_no_process_and_no_temporary_files(client: TestClient, tmp_path: Path, monkeypatch):
    monkeypatch.setattr(service, "worker_argv", lambda _job: [sys.executable, "-c", LEAVER, str(tmp_path / "left")])

    response = client.post("/v1/render", json=RENDER)

    assert (response.status_code, response.json()["error"]) == (504, "timeout")
    pid, folder = (tmp_path / "left").read_text().split()
    assert Path(folder).is_relative_to(tmp_path / "jobs")
    assert not Path(folder).exists()
    assert not alive(int(pid))


def test_a_second_job_that_finds_no_free_slot_within_queue_ms_is_a_503(client: TestClient, tmp_path: Path, monkeypatch):
    monkeypatch.setattr(service, "worker_argv", lambda _job: sleeper(tmp_path / "pid"))
    first = threading.Thread(target=lambda: client.post("/v1/render", json=RENDER))
    first.start()
    while not (tmp_path / "pid").exists():
        time.sleep(0.05)

    response = client.post("/v1/render", json=RENDER)

    assert (response.status_code, response.json()["error"]) == (503, "busy")
    first.join()


@needs_proc
def test_a_client_that_goes_away_kills_its_worker(tmp_path: Path, monkeypatch):
    path = f"/tmp/documents-test-{time.monotonic_ns()}.sock"
    monkeypatch.setattr(service, "worker_argv", lambda _job: sleeper(tmp_path / "pid"))
    monkeypatch.setenv("DOCUMENTS_JOBS_DIR", str(tmp_path / "jobs"))
    threading.Thread(
        target=lambda: __import__("asyncio").run(service.serve(path, __import__("os").environ)), daemon=True
    ).start()
    while not Path(path).exists() or Path(path).stat().st_mode & 0o060 == 0:
        time.sleep(0.05)
    body = json.dumps(RENDER).encode()
    with socket.socket(socket.AF_UNIX) as client:
        client.connect(path)
        client.sendall(
            b"POST /v1/render HTTP/1.1\r\nhost: x\r\ncontent-type: application/json\r\n"
            + f"content-length: {len(body)}\r\n\r\n".encode()
            + body
        )
        while not (tmp_path / "pid").exists():
            time.sleep(0.05)
        pid = int((tmp_path / "pid").read_text())
        assert alive(pid)
    deadline = time.monotonic() + 8
    while alive(pid) and time.monotonic() < deadline:
        time.sleep(0.1)
    assert not alive(pid)
    Path(path).unlink()


def test_a_socket_path_that_no_longer_leads_here_ends_the_process_after_the_answer(tmp_path: Path, monkeypatch):
    path = tmp_path / "documents.sock"
    path.touch()
    exits: list[int] = []
    monkeypatch.setattr(service.os, "_exit", exits.append)
    app = service.create_documents_app({"DOCUMENTS_JOBS_DIR": str(tmp_path / "jobs")}, str(path))
    app.state.listening_on(path.stat().st_ino)
    held = path.open()  # the server's open socket keeps its inode from being reused, as it does for the real one
    with TestClient(app) as client:
        assert client.post("/v1/render", content=b"{").status_code == 400
        assert exits == []
        path.unlink()
        path.touch()  # another file, another inode: someone else's socket

        assert client.post("/v1/render", content=b"{").status_code == 400

    held.close()
    assert exits == [service.EXIT_REPLACED]


def test_a_socket_path_that_was_removed_ends_the_process_after_the_answer(tmp_path: Path, monkeypatch):
    path = tmp_path / "documents.sock"
    path.touch()
    exits: list[int] = []
    monkeypatch.setattr(service.os, "_exit", exits.append)
    app = service.create_documents_app({"DOCUMENTS_JOBS_DIR": str(tmp_path / "jobs")}, str(path))
    app.state.listening_on(path.stat().st_ino)
    with TestClient(app) as client:
        path.unlink()

        assert client.post("/v1/render", content=b"{").status_code == 400

    assert exits == [service.EXIT_REPLACED]


def fake_proc(tmp_path: Path, *, caps: str, no_new_privs: str, devices: list[str], mounts: list[str]) -> Path:
    proc = tmp_path / "proc"
    (proc / "self").mkdir(parents=True)
    (proc / "net").mkdir()
    (proc / "self" / "status").write_text(f"CapEff:\t{caps}\nNoNewPrivs:\t{no_new_privs}\n")
    (proc / "net" / "dev").write_text("h1\nh2\n" + "".join(f"  {d}: 0 0\n" for d in devices))
    (proc / "self" / "mountinfo").write_text(
        "".join(f"1 0 0:1 / {point} rw,relatime - tmpfs tmpfs rw\n" for point in mounts)
    )
    return proc


def test_the_render_role_reports_each_failed_container_check_and_a_healthy_one_nothing(tmp_path, monkeypatch):
    healthy = {"caps": "0000000000000000", "no_new_privs": "1", "devices": ["lo"], "mounts": ["/tmp", "/run/docs"]}
    monkeypatch.setattr(os, "getuid", lambda: 10001)
    monkeypatch.setattr(os, "statvfs", lambda _path: SimpleNamespace(f_flag=os.ST_RDONLY))

    assert selfcheck.failures("/run/docs", fake_proc(tmp_path / "a", **healthy)) == []
    cases = {
        "capabilities": {"caps": "00000000a80425fb"},
        "no-new-privileges": {"no_new_privs": "0"},
        "network": {"devices": ["lo", "eth0"]},
        "writable mount /data": {"mounts": ["/tmp", "/data"]},
    }
    for failure, change in cases.items():
        assert selfcheck.failures(
            "/run/docs", fake_proc(tmp_path / failure.replace(" ", "_"), **{**healthy, **change})
        ) == [failure]
    monkeypatch.setattr(os, "getuid", lambda: 0)
    assert selfcheck.failures("/run/docs", fake_proc(tmp_path / "root", **healthy)) == ["uid 0"]
    monkeypatch.setattr(os, "getuid", lambda: 10001)
    monkeypatch.setattr(os, "statvfs", lambda _path: SimpleNamespace(f_flag=0))
    assert selfcheck.failures("/run/docs", fake_proc(tmp_path / "rw", **healthy)) == ["writable root"]


def test_a_system_without_proc_fails_every_container_check_with_that_reason(tmp_path: Path):
    nothing = tmp_path / "proc"

    assert selfcheck.unsupported(nothing) == [selfcheck.NEEDS_LINUX]
    assert selfcheck.failures("/run/docs", nothing) == [selfcheck.NEEDS_LINUX]
    assert selfcheck.refusals("/run/docs", tmp_path / "work", nothing) == [selfcheck.NEEDS_LINUX]


def test_the_render_role_does_not_start_where_there_is_no_proc(tmp_path: Path, monkeypatch, capsys):
    path = tmp_path / "documents.sock"
    monkeypatch.setattr(selfcheck, "unsupported", lambda *_args: [selfcheck.NEEDS_LINUX])

    with pytest.raises(SystemExit) as refused:
        asyncio.run(asyncio.wait_for(service.serve(str(path), {}), 10))

    assert refused.value.code == 2
    assert not path.exists()
    assert json.loads(capsys.readouterr().err.splitlines()[-1]) == {
        "service": "clinicle-documents",
        "event": "start-refused",
        "failures": [selfcheck.NEEDS_LINUX],
    }


@pytest.mark.skipif(sys.platform != "darwin", reason="the refusal on a real system without /proc: macOS")
@pytest.mark.parametrize("role", ["render", "sandbox"])
def test_on_macos_neither_role_starts_and_each_says_why(tmp_path: Path, role: str):
    path = tmp_path / "documents.sock"
    command = [sys.executable, "-m", "clinicle_app.documents", "serve", "--role", role, "--socket", str(path)]

    done = subprocess.run(command, capture_output=True, text=True, timeout=60, check=False)

    assert done.returncode == 2, done.stderr
    assert not path.exists()
    assert json.loads(done.stderr.splitlines()[-1])["failures"] == [selfcheck.NEEDS_LINUX]
