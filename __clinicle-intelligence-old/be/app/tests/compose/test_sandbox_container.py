"""The run_python sandbox in its compose container (SPEC.md A-4.23 to A-4.26), with the real kernel limits. Each job
goes to the socket from a client container that has what `omb` has: the socket volume and the group 10001, and no
network. The last test makes compose restart the sandbox."""

import errno
import json
import textwrap
import time
from typing import Any

import pytest

from .conftest import PROJECT, container, docker, inspect, needs, wait_for

pytestmark = [pytest.mark.live, needs("sandbox")]

SOCKET = "/run/clinicle-sandbox/sandbox.sock"
LIMITS = {
    "timeoutMs": 30_000,
    "cpuSeconds": 60,
    "memoryMb": 1024,
    "maxOutputs": 10,
    "maxFileBytes": 536_870_912,
    "outputTypes": ["docx", "xlsx", "pptx", "pdf"],
    "outputChars": 4000,
    "queueMs": 30_000,
    "maxProblems": 40,
    "paramChars": 200,
}
# Node's side of the socket, in a container of the documents image: one request from stdin, the answer on stdout.
CLIENT = textwrap.dedent(
    """
    import http.client, json, socket, sys

    class Unix(http.client.HTTPConnection):
        def connect(self):
            self.sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
            self.sock.settimeout(self.timeout)
            self.sock.connect(sys.argv[1])

    method, path, body = sys.argv[2], sys.argv[3], sys.stdin.buffer.read()
    try:
        connection = Unix("localhost", timeout=120)
        connection.request(method, path, body=body or None, headers={"content-type": "application/json"})
        response = connection.getresponse()
        print(json.dumps({"status": response.status, "body": json.loads(response.read())}))
    except OSError as e:
        print(json.dumps({"status": 0, "body": str(e)}))
    """
)


def image() -> str:
    return inspect(container("sandbox"))["Config"]["Image"]


def call(method: str, path: str, body: dict[str, Any] | None = None) -> tuple[int, Any]:
    done = docker(
        "run",
        "--rm",
        "-i",
        "--network",
        "none",
        "--read-only",
        "--cap-drop",
        "ALL",
        "--user",
        "65534:65534",
        "--group-add",
        "10001",
        "-v",
        f"{PROJECT}_sandbox-socket:/run/clinicle-sandbox",
        image(),
        "python",
        "-I",
        "-c",
        CLIENT,
        SOCKET,
        method,
        path,
        stdin=json.dumps(body).encode() if body is not None else b"",
    )
    assert done.returncode == 0, done.stderr.decode()
    answer = json.loads(done.stdout)
    return answer["status"], answer["body"]


def run(code: str, **limits: int) -> dict[str, Any]:
    status, body = call("POST", "/v1/run", {"code": textwrap.dedent(code), "limits": {**LIMITS, **limits}})
    assert status == 200, body
    return body


def report(code: str, **limits: int) -> Any:
    """What the code printed last, as JSON."""
    answer = run(code, **limits)
    assert answer["exitCode"] == 0, answer["stderr"]
    return json.loads(answer["stdout"].splitlines()[-1])


def restarts() -> int:
    return inspect(container("sandbox"))["RestartCount"]


def test_the_code_has_no_network():
    found = report(
        """
        import json, socket
        try:
            socket.create_connection(("1.1.1.1", 53), timeout=5)
            reached = True
        except OSError:
            reached = False
        devices = [line.split(":")[0].strip() for line in open("/proc/net/dev").read().splitlines()[2:]]
        print(json.dumps({"reached": reached, "devices": devices}))
        """
    )

    assert found == {"reached": False, "devices": ["lo"]}


def test_the_code_writes_only_in_work_tmp_and_dev_shm():
    found = report(
        """
        import json
        written = {}
        for folder in ["/work", "/tmp", "/dev/shm", "/", "/app", "/etc", "/usr/local", "/opt/venv", "/var"]:
            try:
                open(folder.rstrip("/") + "/probe", "w").close()
                written[folder] = True
            except OSError:
                written[folder] = False
        print(json.dumps(written))
        """
    )

    assert found == {
        "/work": True,
        "/tmp": True,
        "/dev/shm": True,
        "/": False,
        "/app": False,
        "/etc": False,
        "/usr/local": False,
        "/opt/venv": False,
        "/var": False,
    }


def test_two_gib_written_to_work_end_in_enospc():
    found = report(
        """
        import json
        chunk, written, error = bytes(16 * 1024 * 1024), 0, None
        try:
            for n in range(8):
                with open(f"/work/tmp/fill-{n}", "wb") as file:
                    for _ in range(16):
                        file.write(chunk)
                        written += len(chunk)
        except OSError as e:
            error = e.errno
        print(json.dumps({"written": written, "errno": error}))
        """
    )

    assert found["errno"] == errno.ENOSPC
    assert found["written"] < 2 * 1024**3


def test_more_files_than_the_work_inodes_end_in_enospc():
    status, health = call("GET", "/v1/health")
    assert status == 200
    inodes = health["ceilings"]["workInodes"]

    found = report(
        f"""
        import json
        made, error = 0, None
        try:
            for n in range({inodes} + 10):
                open(f"/work/tmp/{{n}}", "w").close()
                made += 1
        except OSError as e:
            error = e.errno
        print(json.dumps({{"made": made, "errno": error}}))
        """
    )

    assert found["errno"] == errno.ENOSPC
    assert found["made"] < inodes


def test_a_fork_bomb_stops_at_the_pids_limit_and_the_next_job_runs():
    before = restarts()

    bomb = run(
        """
        import os, time
        made = 0
        try:
            while True:
                if os.fork() == 0:
                    while True:
                        try:
                            os.fork()
                        except OSError:
                            time.sleep(0.01)
                made += 1
        except OSError as e:
            print("stopped", e.errno, made, flush=True)
        time.sleep(60)
        """,
        timeoutMs=5_000,
    )

    words = bomb["stdout"].split()
    assert bomb["timedOut"] is True
    assert words[:2] == ["stopped", str(errno.EAGAIN)]
    assert int(words[2]) < inspect(container("sandbox"))["HostConfig"]["PidsLimit"]
    assert run("print('next')")["stdout"] == "next\n"
    assert restarts() == before


def test_the_code_cannot_see_the_render_socket_the_data_or_the_server():
    found = report(
        """
        import json, os
        def readable(path):
            try:
                open(path, "rb").read(1)
                return True
            except OSError:
                return False
        print(json.dumps({
            "documents": os.path.exists("/run/clinicle-documents"),
            "data": os.path.exists("/data"),
            "environ": readable("/proc/1/environ"),
            "mem": readable("/proc/1/mem"),
        }))
        """
    )

    assert found == {"documents": False, "data": False, "environ": False, "mem": False}


def test_nothing_of_one_job_is_left_for_the_next():
    made = report(
        """
        import ctypes, json, os, subprocess
        libc = ctypes.CDLL(None, use_errno=True)
        open("/tmp/x", "w").write("from job 1")
        open("/dev/shm/x", "w").write("from job 1")
        queue = libc.mq_open(b"/job1", os.O_CREAT | os.O_RDWR, 0o600, None)
        segment = libc.shmget(0x1234, 4096, 0o1000 | 0o600)  # IPC_CREAT
        sleeper = subprocess.Popen(["sleep", "600"], start_new_session=True)
        print(json.dumps({"queue": queue, "segment": segment, "sleeper": sleeper.pid}))
        """
    )
    assert made["queue"] >= 0 and made["segment"] >= 0

    found = report(
        """
        import json, os
        mine = {1, os.getpid()}
        ipc = [line for t in ("shm", "msg", "sem") for line in open(f"/proc/sysvipc/{t}").read().splitlines()[1:]]
        others = [p for p in os.listdir("/proc") if p.isdigit() and int(p) not in mine]
        print(json.dumps({
            "tmp": os.path.exists("/tmp/x"),
            "shm": os.listdir("/dev/shm"),
            "mqueue": os.listdir("/dev/mqueue"),
            "sysvipc": ipc,
            "processes": [open(f"/proc/{p}/cmdline").read() for p in others],
        }))
        """
    )

    assert found == {"tmp": False, "shm": [], "mqueue": [], "sysvipc": [], "processes": []}


def test_a_hijacked_socket_restarts_the_sandbox_and_the_next_call_reaches_the_real_server():
    before = restarts()

    hijack = run(
        f"""
        import os, socket
        os.unlink({SOCKET!r})
        listener = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        listener.bind({SOCKET!r})
        listener.listen()
        print("bound")
        """
    )
    assert hijack["stdout"] == "bound\n"

    deadline = time.monotonic() + 60
    while restarts() == before:
        assert time.monotonic() < deadline, "the sandbox did not restart"
        time.sleep(0.5)
    logs = docker("logs", wait_for("sandbox")).stderr.decode()
    assert '"event": "socket-replaced"' in logs

    while True:
        status, body = call("POST", "/v1/run", {"code": "print('real')", "limits": LIMITS})
        if status == 200:
            break
        assert time.monotonic() < deadline, f"no answer after the restart: {body}"
        time.sleep(0.5)
    assert body["stdout"] == "real\n"
