"""The sandbox role (A-3.6, S-6): the start-up refusal, the output rules, the sweep, the `/v1/run` route, and the
launcher's limits. The sweep's `kill(-1)` is always a fake here, or runs in a PID namespace of its own (`unshare`):
on a real host it would end every process of the user's uid."""

import asyncio
import ctypes
import json
import os
import shutil
import signal
import subprocess
import sys
import threading
import time
from collections.abc import Iterator
from pathlib import Path
from types import SimpleNamespace

import pytest
from fastapi.testclient import TestClient

from clinicle_app.documents import sandbox, selfcheck, service
from clinicle_app.documents.api import RunRequest

LIMITS = {
    "timeoutMs": 5_000,
    "cpuSeconds": 10,
    "memoryMb": 1_024,
    "maxOutputs": 10,
    "maxFileBytes": 1_048_576,
    "outputTypes": ["docx", "xlsx", "pptx", "pdf"],
    "outputChars": 500,
    "queueMs": 0,
    "maxProblems": 40,
    "paramChars": 200,
}
linux = pytest.mark.skipif(sys.platform != "linux", reason="needs Linux rlimits and /proc")
# The launcher must set RLIMIT_AS before it runs the code, and macOS refuses it, so no program runs there. The sandbox
# role does not start on macOS (test_documents_service.py).
needs_memory_limit = pytest.mark.skipif(
    sys.platform == "darwin", reason="macOS refuses RLIMIT_AS, the sandbox's memory limit, so the code never runs"
)


def big(path: Path, size: int) -> Path:
    with path.open("wb") as f:
        f.truncate(size)
    return path


def test_outputs_keep_only_allowed_regular_files_within_the_limits(tmp_path: Path):
    out = tmp_path / "out"
    out.mkdir()
    secret = tmp_path / "secret.docx"
    secret.write_bytes(b"outside")
    (out / "link.docx").symlink_to(secret)
    (out / "folder.pdf").mkdir()
    (out / "run.sh").write_text("x")
    (out / "upper.DOCX").write_text("x")
    big(out / "huge.pdf", 1_048_577)
    big(out / "limit.pdf", 1_048_576)
    for n in range(10):
        (out / f"t{n}.xlsx").write_text("a,b")

    kept, skipped = sandbox.outputs(out, ["docx", "xlsx", "pptx", "pdf"], 1_048_576, 10)

    assert [name for name, _ in kept] == ["limit.pdf", *[f"t{n}.xlsx" for n in range(9)]]
    assert kept[1][1] == b"a,b"
    assert [(name, problem.code, problem.params) for name, _, problem in skipped] == [
        ("folder.pdf", "output.not_regular", {}),
        ("huge.pdf", "output.too_large", {"mb": 1}),
        ("link.docx", "output.not_regular", {}),
        ("run.sh", "output.type", {"types": "docx, xlsx, pptx or pdf"}),
        ("t9.xlsx", "output.too_many", {"count": 10}),
        ("upper.DOCX", "output.type", {"types": "docx, xlsx, pptx or pdf"}),
    ]
    assert [size for name, size, _ in skipped if name == "huge.pdf"] == [1_048_577]


def test_an_out_folder_replaced_by_a_symlink_gives_nothing(tmp_path: Path):
    outside = tmp_path / "outside"
    outside.mkdir()
    (outside / "secret.pdf").write_bytes(b"%PDF")
    (tmp_path / "out").symlink_to(outside)

    assert sandbox.outputs(tmp_path / "out", ["pdf"], 1_048_576, 10) == ([], [])


def fake_proc(root: Path, *, uid: int = 10001) -> Path:
    """A /proc of a healthy sandbox: pid 1 is the server and no other process exists."""
    proc = root / "proc"
    for folder in ("self", "net", "sysvipc", "1"):
        (proc / folder).mkdir(parents=True)
    (proc / "self" / "status").write_text(
        f"Uid:\t{uid}\t{uid}\t{uid}\t{uid}\nCapEff:\t0000000000000000\nNoNewPrivs:\t1\n"
    )
    (proc / "1" / "status").write_text(f"Uid:\t{uid}\t{uid}\t{uid}\t{uid}\n")
    (proc / "net" / "dev").write_text("h1\nh2\n  lo: 0 0\n")
    (proc / "self" / "mountinfo").write_text(
        "".join(
            f"1 0 0:1 / {point} rw,relatime - tmpfs tmpfs rw\n"
            for point in ["/work", "/tmp", "/dev/shm", "/dev/mqueue", "/run/sandbox"]
        )
        + "2 0 0:2 / / ro,relatime - overlay overlay ro\n"
    )
    for name in ("shm", "msg", "sem"):
        (proc / "sysvipc" / name).write_text("       key      id perms\n")
    return proc


def test_the_sandbox_refuses_to_start_unless_every_container_check_holds(tmp_path: Path, monkeypatch):
    monkeypatch.setattr(os, "getuid", lambda: 10001)
    monkeypatch.setattr(os, "getpid", lambda: 1)
    monkeypatch.setattr(os, "statvfs", lambda _path: SimpleNamespace(f_flag=os.ST_RDONLY))

    def refusals(name: str, change=lambda _proc, _work: None) -> list[str]:
        proc, work = fake_proc(tmp_path / name), tmp_path / name / "work"
        work.mkdir()
        mounts = proc / "self" / "mountinfo"
        mounts.write_text(mounts.read_text().replace(" /work ", f" {work} "))
        change(proc, work)
        return selfcheck.refusals("/run/sandbox", work, proc)

    def edit(path: str, old: str, new: str):
        return lambda proc, _work: (proc / path).write_text((proc / path).read_text().replace(old, new))

    assert refusals("healthy") == []
    assert refusals("caps", edit("self/status", "CapEff:\t0000000000000000", "CapEff:\t00000000a80425fb")) == [
        "capabilities"
    ]
    assert refusals("nnp", edit("self/status", "NoNewPrivs:\t1", "NoNewPrivs:\t0")) == ["no-new-privileges"]
    assert refusals("net", edit("net/dev", "  lo: 0 0\n", "  lo: 0 0\n  eth0: 0 0\n")) == ["network"]
    assert refusals("work", lambda _proc, work: (work / "left").write_text("x")) == ["work not empty"]
    other = lambda proc, _work: (proc / "77").mkdir() or (proc / "77" / "status").write_text("Uid:\t10001\t10001\n")  # noqa: E731
    assert refusals("other", other) == ["another process of our uid: 77"]
    assert refusals("mount", edit("self/mountinfo", "/run/sandbox", "/data")) == ["writable mount /data"]
    assert refusals("ipc", edit("sysvipc/shm", "perms\n", "perms\n  0  65538  600\n")) == ["sysvipc shm"]
    monkeypatch.setattr(os, "getpid", lambda: 7)
    assert refusals("pid") == ["not pid 1", "another process of our uid: 1"]
    monkeypatch.setattr(os, "getpid", lambda: 1)
    monkeypatch.setattr(os, "getuid", lambda: 0)
    assert refusals("root") == ["uid 0"]
    monkeypatch.setattr(os, "getuid", lambda: 10001)
    monkeypatch.setattr(os, "statvfs", lambda _path: SimpleNamespace(f_flag=0))
    assert refusals("rw") == ["writable root"]


def test_a_refused_start_exits_2_without_listening(tmp_path: Path, monkeypatch, capsys):
    path = tmp_path / "sandbox.sock"
    monkeypatch.setattr(selfcheck, "refusals", lambda *_args: ["uid 0"])

    with pytest.raises(SystemExit) as refused:
        asyncio.run(service.serve(str(path), {"DOCUMENTS_WORK_DIR": str(tmp_path)}, role="sandbox"))

    assert refused.value.code == 2
    assert not path.exists()
    assert json.loads(capsys.readouterr().err.splitlines()[-1]) == {
        "service": "clinicle-documents",
        "event": "start-refused",
        "failures": ["uid 0"],
    }


def test_the_sweep_kills_until_only_pid_1_is_left_empties_the_folders_and_removes_the_ipc_objects(
    tmp_path: Path, monkeypatch
):
    monkeypatch.setattr(os, "getpid", lambda: 1)
    proc = fake_proc(tmp_path)
    (proc / "57").mkdir()
    (proc / "sysvipc" / "shm").write_text("key shmid perms\n  0  65538  600\n")
    (proc / "sysvipc" / "msg").write_text("key msqid perms\n  0  3  600\n")
    (proc / "sysvipc" / "sem").write_text("key semid perms\n  0  4  600\n  0  5  600\n")
    survivors = [["58"], []]  # the first round finds a process forked meanwhile
    kills: list[tuple[int, int]] = []

    def kill(pid: int, sig: int) -> None:
        kills.append((pid, sig))
        for entry in proc.iterdir():
            if entry.name.isdigit() and entry.name != "1":
                entry.rmdir()
        for name in survivors.pop(0):
            (proc / name).mkdir()

    removed: list[tuple[str, int]] = []

    def rmid(kind: str, ident: int) -> None:
        removed.append((kind, ident))
        table = proc / "sysvipc" / kind
        table.write_text("".join(line + "\n" for line in table.read_text().splitlines() if f" {ident} " not in line))

    folders = [tmp_path / name for name in ("work", "tmp", "shm", "mqueue")]
    for folder in folders:
        folder.mkdir()
        (folder / "x").write_text("left behind")
    (folders[0] / "in").mkdir()
    (folders[0] / "in" / "notes.txt").write_text("x")
    (folders[0] / "in" / "notes.txt").chmod(0o444)
    (folders[0] / "in").chmod(0o555)
    (folders[0] / "locked" / "deeper").mkdir(parents=True)
    (folders[0] / "locked").chmod(0)
    (folders[0] / "link").symlink_to(tmp_path / "keep")
    (tmp_path / "keep").write_text("outside")

    sandbox.sweep(folders, kill=kill, reap=lambda: None, rmid=rmid, proc=proc)

    assert kills == [(-1, signal.SIGKILL)] * 2
    assert all(list(folder.iterdir()) == [] for folder in folders)
    assert (tmp_path / "keep").read_text() == "outside"
    assert removed == [("shm", 65538), ("msg", 3), ("sem", 4), ("sem", 5)]


def test_the_sweep_fails_when_a_process_survives_and_never_kills_unless_it_is_pid_1(tmp_path: Path, monkeypatch):
    proc = fake_proc(tmp_path)
    (proc / "57").mkdir()
    kills: list[int] = []

    monkeypatch.setattr(os, "getpid", lambda: 4242)
    with pytest.raises(OSError, match="pid 1"):
        sandbox.end_processes(kill=lambda pid, _sig: kills.append(pid), reap=lambda: None, proc=proc)
    assert kills == []

    monkeypatch.setattr(os, "getpid", lambda: 1)
    with pytest.raises(OSError, match="57"):
        sandbox.end_processes(kill=lambda pid, _sig: kills.append(pid), reap=lambda: None, proc=proc, seconds=0.2)
    assert kills and set(kills) == {-1}


@pytest.fixture
def work(tmp_path: Path) -> Path:
    work = tmp_path / "work"
    work.mkdir()
    return work


@pytest.fixture
def sweeps(monkeypatch) -> list[Path]:
    """The route's process ending and sweep, as fakes that record the work folder they were given."""
    seen: list[Path] = []
    monkeypatch.setattr(service, "end_processes", lambda: None)
    monkeypatch.setattr(service, "sweep", seen.append)
    return seen


@pytest.fixture
def client(work: Path, sweeps: list[Path]) -> Iterator[TestClient]:
    env = {"DOCUMENTS_MAX_REQUEST_BYTES": "100000", "DOCUMENTS_WORK_DIR": str(work)}
    with TestClient(service.create_documents_app(env, role="sandbox")) as client:
        yield client


def test_the_sandbox_role_serves_health_and_run_only(client: TestClient):
    health = client.get("/v1/health").json()
    assert (health["role"], health["ceilings"]["concurrency"]) == ("sandbox", 1)
    for path in ["/v1/render", "/v1/design", "/v1/check"]:
        response = client.post(path, json={})
        assert (response.status_code, response.json()["error"]) == (404, "not_found")


def test_a_run_request_without_its_limits_is_a_400(client: TestClient, sweeps: list[Path]):
    missing = {k: v for k, v in LIMITS.items() if k != "cpuSeconds"}

    for body in [{"code": "print(1)", "limits": missing}, {"code": "print(1)", "limits": {**LIMITS, "memoryMb": 1}}]:
        response = client.post("/v1/run", json=body)
        assert (response.status_code, response.json()["error"]) == (400, "bad_request")
    assert sweeps == []


@needs_memory_limit
def test_a_run_answers_the_tails_the_outputs_and_the_skipped_files_then_sweeps(
    client: TestClient, work: Path, sweeps: list[Path]
):
    code = "\n".join(
        [
            "import os, sys",
            "print(open('in/notes.txt').read(), oct(os.stat('in/notes.txt').st_mode & 0o777), os.getcwd())",
            "print(sorted(os.listdir('in')), oct(os.stat('in').st_mode & 0o777), os.environ['TMPDIR'])",
            "print('warned', file=sys.stderr)",
            "open('out/report.pdf', 'wb').write(b'%PDF-1.7')",
            "open('out/chart.png', 'wb').write(b'png')",
        ]
    )
    files = [
        {"name": "../notes.txt", "mime": "text/plain", "base64": "aGVsbG8="},
        {"name": "notes.txt", "mime": "text/plain", "base64": "aGVsbG8="},
    ]

    response = client.post("/v1/run", json={"code": code, "files": files, "limits": LIMITS})

    body = response.json()
    assert response.status_code == 200
    assert body["stdout"].splitlines() == [
        f"hello 0o444 {work}",
        f"['notes (2).txt', 'notes.txt'] 0o555 {work}/tmp",
    ]
    assert (body["exitCode"], body["timedOut"], body["stderr"]) == (0, False, "warned\n")
    assert body["outputs"] == [{"name": "report.pdf", "mime": "application/pdf", "base64": "JVBERi0xLjc="}]
    assert body["skipped"] == [
        {
            "name": "chart.png",
            "size": 3,
            "problem": {"code": "output.type", "text": 'not a "docx, xlsx, pptx or pdf" file'},
        }
    ]
    assert sweeps == [work]


@needs_memory_limit
def test_a_limit_hit_is_a_200_with_a_sandbox_problem_worded_by_the_override(client: TestClient):
    body = {
        "code": "import time\ntime.sleep(30)",
        "limits": {**LIMITS, "timeoutMs": 5_000},
        "overrides": {"messages": {"sandbox.timeout": "stopped after {seconds} s"}},
    }

    answer = client.post("/v1/run", json=body).json()

    assert (answer["timedOut"], answer["exitCode"]) == (True, -signal.SIGKILL)
    assert answer["skipped"] == [
        {
            "name": "main.py",
            "size": len(body["code"]),
            "problem": {"code": "sandbox.timeout", "text": "stopped after 5 s"},
        }
    ]


@needs_memory_limit
def test_what_the_code_writes_in_the_socket_folder_is_swept_and_the_socket_kept(
    tmp_path: Path, work: Path, sweeps: list[Path]
):
    folder = tmp_path / "socket"
    folder.mkdir()
    (folder / "sandbox.sock").touch()
    code = "\n".join(
        [
            "import os",
            f"os.makedirs({str(folder / 'x' / 'deeper')!r})",
            f"open({str(folder / 'x' / 'deeper' / 'notes.txt')!r}, 'w').write('kept for later')",
            f"open({str(folder / 'heartbeat')!r}, 'w').write('not a heartbeat')",
            f"os.chmod({str(folder / 'x')!r}, 0)",
        ]
    )
    app = service.create_documents_app({"DOCUMENTS_WORK_DIR": str(work)}, str(folder / "sandbox.sock"), role="sandbox")

    with TestClient(app) as client:
        assert client.post("/v1/run", json={"code": code, "limits": LIMITS}).json()["exitCode"] == 0

    assert sorted(entry.name for entry in folder.iterdir()) == ["heartbeat", "sandbox.sock"]
    assert json.loads((folder / "heartbeat").read_text())["pid"] == os.getpid()
    assert sweeps == [work]


@needs_memory_limit
def test_a_second_run_that_finds_no_free_slot_within_queue_ms_is_a_503(client: TestClient, work: Path):
    slow = {"code": "import time\nopen('started', 'w').close()\ntime.sleep(3)", "limits": LIMITS}
    first = threading.Thread(target=lambda: client.post("/v1/run", json=slow))
    first.start()
    while not (work / "started").exists():
        time.sleep(0.05)

    response = client.post("/v1/run", json={"code": "print(1)", "limits": {**LIMITS, "queueMs": 200}})

    assert (response.status_code, response.json()["error"]) == (503, "busy")
    first.join()


@needs_memory_limit
def test_a_failed_sweep_or_a_replaced_socket_ends_the_sandbox_after_the_answer(tmp_path: Path, work: Path, monkeypatch):
    exits: list[int] = []
    monkeypatch.setattr(service.os, "_exit", exits.append)
    monkeypatch.setattr(service, "end_processes", lambda: None)
    path = tmp_path / "socket" / "sandbox.sock"  # a folder of its own, as the compose volume: the sweep empties it
    path.parent.mkdir()
    path.touch()
    app = service.create_documents_app({"DOCUMENTS_WORK_DIR": str(work)}, str(path), role="sandbox")
    app.state.listening_on(path.stat().st_ino)
    held = path.open()
    run = {"code": "print(1)", "limits": LIMITS}

    def broken(_work: Path) -> None:
        raise OSError("/dev/shm/x: busy")

    with TestClient(app) as client:
        monkeypatch.setattr(service, "sweep", sandbox.empty)
        assert client.post("/v1/run", json=run).status_code == 200
        assert exits == []
        path.unlink()
        path.touch()  # someone else's socket at our path
        assert client.post("/v1/run", json=run).status_code == 200
        assert exits == [service.EXIT_REPLACED]

    exits.clear()
    app = service.create_documents_app({"DOCUMENTS_WORK_DIR": str(work)}, role="sandbox")
    monkeypatch.setattr(service, "sweep", broken)
    with TestClient(app) as client:
        assert client.post("/v1/run", json=run).json()["stdout"] == "1\n"
    assert exits == [service.EXIT_REPLACED]

    exits.clear()

    def survives() -> None:
        raise OSError("processes survive the sweep: 57")

    app = service.create_documents_app({"DOCUMENTS_WORK_DIR": str(tmp_path / "other")}, role="sandbox")
    (tmp_path / "other").mkdir()
    monkeypatch.setattr(service, "end_processes", survives)
    with TestClient(app) as client:
        response = client.post("/v1/run", json=run)
        assert (response.status_code, response.json()["error"]) == (500, "engine_failed")
    held.close()
    assert exits == [service.EXIT_REPLACED]


def run_code(work: Path, code: str, **limits: object) -> dict[str, object]:
    request = RunRequest.model_validate({"code": code, "limits": LIMITS})
    request = request.model_copy(update={"limits": request.limits.model_copy(update=limits)})
    sandbox.write(work, code, [])
    return asyncio.run(sandbox.run(request, work, lambda: None))


@pytest.mark.skipif(sys.platform != "darwin", reason="only macOS refuses the memory limit")
def test_on_macos_the_launcher_runs_nothing_without_its_memory_limit(work: Path):
    result = run_code(work, "open('ran', 'w').close()")

    assert result["exitCode"] == 1
    assert "current limit exceeds maximum limit" in str(result["stderr"])
    assert not (work / "ran").exists()


@linux
@pytest.mark.parametrize(
    ("code", "limits", "problem"),
    [
        ("while True:\n    pass", {"cpu_seconds": 1}, ("sandbox.cpu", "The code used more than 1 s of CPU time")),
        ("x = bytearray(512 * 1024 * 1024)", {"memory_mb": 256}, ("sandbox.memory", "more than 256 MB of memory")),
        (
            "open('tmp/big', 'wb').write(b'x' * 2_097_152)",
            {"max_file_bytes": 1_048_576},
            ("sandbox.file_size", "a file larger than 1 MB"),
        ),
    ],
)
def test_the_launcher_applies_the_cpu_memory_and_file_size_limits_and_names_each(
    work: Path, code: str, limits: dict[str, int], problem: tuple[str, str]
):
    result = run_code(work, code, **limits)

    assert result["timedOut"] is False
    [skipped] = result["skipped"]  # type: ignore[misc]
    assert skipped["name"] == "main.py"
    assert skipped["problem"]["code"] == problem[0]
    assert problem[1] in skipped["problem"]["text"]


@linux
def test_the_tails_keep_the_last_output_chars_of_a_program_that_prints_without_end(work: Path):
    code = "import sys\ni = 0\nwhile True:\n    i += 1\n    print(f'line {i}')\n    sys.stderr.write('é' * 10)"

    result = run_code(work, code, timeout_ms=1_500, output_chars=500)

    assert result["timedOut"] is True
    stdout, stderr = str(result["stdout"]), str(result["stderr"])
    assert len(stdout) == 500 and len(stderr) == 500
    assert "line 1\nline 2\n" not in stdout
    assert set(stderr) == {"é"}


@linux
def test_a_program_that_ends_while_its_child_still_holds_the_output_is_not_a_timeout(work: Path):
    """Python 3.12's `Process.wait()` waits for the pipes to close too, so a child left running made this a timeout."""
    code = "import subprocess\nsubprocess.Popen(['sleep', '30'])\nprint('main done')"
    started = time.monotonic()

    result = run_code(work, code, timeout_ms=5_000)

    assert (result["exitCode"], result["timedOut"], result["skipped"]) == (0, False, [])
    assert result["stdout"] == "main done\n"
    assert time.monotonic() - started < 4


@needs_memory_limit
def test_the_skipped_list_is_cut_to_max_problems_and_each_name_to_param_chars(work: Path):
    code = "for i in range(50):\n    open(f'out/{\"A\" * 200}{i:02}.txt', 'w').write('xy')"

    result = run_code(work, code, max_problems=5, param_chars=40)

    skipped = result["skipped"]
    assert [entry["name"] for entry in skipped] == ["A" * 40] * 4 + [""]  # type: ignore[index]
    assert [entry["problem"]["code"] for entry in skipped] == ["output.type"] * 4 + ["problems.more"]  # type: ignore[index]
    assert skipped[-1] == {"name": "", "size": 92, "problem": {"code": "problems.more", "text": "and 46 more problems"}}  # type: ignore[index]


TIMEOUT_IN_A_NAMESPACE = """
import asyncio, json, os, sys
from pathlib import Path
from clinicle_app.documents import sandbox
from clinicle_app.documents.api import RunRequest

work, limits = Path(sys.argv[1]), json.loads(sys.argv[2])
code = (
    "import subprocess, time\\n"
    "child = subprocess.Popen(['sleep', '60'], start_new_session=True)\\n"
    "open('grandchild', 'w').write(str(child.pid))\\n"
    "time.sleep(60)\\n"
)
request = RunRequest.model_validate({"code": code, "limits": limits})
request = request.model_copy(update={"limits": request.limits.model_copy(update={"timeout_ms": 1500})})
sandbox.write(work, code, [])
result = asyncio.run(sandbox.run(request, work, lambda: sandbox.end_processes(kill=os.kill, reap=sandbox.reap)))
left = sorted(p.name for p in Path("/proc").iterdir() if p.name.isdigit())
print(json.dumps({"pid": os.getpid(), "timedOut": result["timedOut"], "grandchild": (work / "grandchild").read_text(),
                  "left": left}))
"""


@linux
def test_a_wall_timeout_ends_the_whole_job_with_its_setsid_grandchild_once_the_sweep_runs(work: Path):
    unshare = shutil.which("unshare")
    if unshare is None or subprocess.run([unshare, "-Urpf", "--mount-proc", "true"], check=False).returncode != 0:
        pytest.skip("needs unprivileged PID namespaces, so that kill(-1) reaches only the test's own processes")

    done = subprocess.run(
        [unshare, "-Urpf", "--mount-proc", sys.executable, "-c", TIMEOUT_IN_A_NAMESPACE, str(work), json.dumps(LIMITS)],
        capture_output=True,
        text=True,
        timeout=30,
        check=True,
    )

    result = json.loads(done.stdout)
    assert (result["pid"], result["timedOut"]) == (1, True)
    assert int(result["grandchild"]) > 1
    assert result["left"] == ["1"]


SERVE_THE_SANDBOX = """
import asyncio, os, sys
from clinicle_app.documents import selfcheck, service
selfcheck.refusals = lambda *_args: []  # outside a container: the start-up checks are tested above
asyncio.run(service.serve(sys.argv[1], {**os.environ, "DOCUMENTS_WORK_DIR": sys.argv[2]}, "sandbox"))
"""


@linux
def test_the_sandbox_server_catches_no_signal_so_that_as_pid_1_the_code_cannot_stop_it(tmp_path: Path, work: Path):
    path = tmp_path / "socket" / "sandbox.sock"
    path.parent.mkdir()
    server = subprocess.Popen([sys.executable, "-c", SERVE_THE_SANDBOX, str(path), str(work)])
    try:
        deadline = time.monotonic() + 20
        while not (path.parent / "heartbeat").exists() and time.monotonic() < deadline:
            time.sleep(0.05)
        status = Path(f"/proc/{server.pid}/status").read_text()
        caught = int(next(line for line in status.splitlines() if line.startswith("SigCgt:")).split()[1], 16)
        assert [sig.name for sig in (signal.SIGINT, signal.SIGTERM) if caught & (1 << (sig - 1))] == []
    finally:
        server.kill()
        server.wait()


@linux
def test_the_server_makes_itself_undumpable():
    code = (
        "import ctypes\nfrom clinicle_app.documents import service\nservice.undumpable()\n"
        "print(ctypes.CDLL(None, use_errno=True).prctl(3, 0, 0, 0, 0))"
    )

    assert subprocess.run([sys.executable, "-c", code], capture_output=True, text=True, check=True).stdout == "0\n"
    assert ctypes.CDLL(None).prctl(3, 0, 0, 0, 0) == 1  # the test process itself is left as it was
