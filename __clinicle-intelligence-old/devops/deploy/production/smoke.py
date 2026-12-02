#!/usr/bin/env python3
"""`smoke.py <tag>`: a disposable test of the built images with synthetic data only, through the Compose files.

Starts its own project (clinicle-prodtest, a free loopback port, its own volumes), checks the server, the compiled
Python app behind it, the documents service and sandbox and the speech service, then removes the project with its
volumes. It refuses to start while anything of that project already exists. `--keep` leaves it running.
"""

from __future__ import annotations

import base64
import io
import json
import os
import secrets
import socket
import subprocess
import sys
import time
import urllib.request
import wave
from pathlib import Path

DEPLOY = Path(__file__).resolve().parents[1]
PROJECT = "clinicle-prodtest"
SERVER = "http://127.0.0.1:8799"
NOTE = "synthetic production smoke note"


def free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def environment(tag: str, port: int) -> dict[str, str]:
    return {
        **os.environ,
        "COMPOSE_PROJECT_NAME": PROJECT,
        "OMB_DATA_VOLUME": f"{PROJECT}_data",
        "OMB_DATA_EXTERNAL": "false",
        "OMB_BIND_ADDRESS": "127.0.0.1",
        "OMB_HTTP_PORT": str(port),
        "OMB_PUBLIC_URL": "",
        "OMB_PYTHON_APP": "1",
        "OMB_PYTHON_ROUTES": "feature-notes",
        "OMB_SPEECH_TOKEN": secrets.token_hex(32),
        "CLINICLE_IMAGE": f"clinicle-intelligence:{tag}",
        "CLINICLE_DOCUMENTS_IMAGE": f"clinicle-documents-production:{tag}",
        "OMB_SPEECH_IMAGE": f"clinicle-speech-production:{tag}",
    }


class Stack:
    def __init__(self, env: dict[str, str]) -> None:
        self.env = env
        self.base = ["docker", "compose", "-p", PROJECT, "--env-file", "/dev/null", "-f", str(DEPLOY / "compose.yaml"),
                     "-f", str(DEPLOY / "production" / "compose.production.yaml"), "--profile", "speech"]

    def compose(self, *args: str, stdin: bytes | None = None, check: bool = True) -> str:
        run = subprocess.run([*self.base, *args], env=self.env, input=stdin, capture_output=True)
        if check and run.returncode:
            raise SystemExit(f"docker compose {' '.join(args[:6])} failed:\n{run.stderr.decode()[-3000:]}")
        return run.stdout.decode()

    def sh(self, service: str, script: str, stdin: bytes | None = None, check: bool = True) -> str:
        return self.compose("exec", "-T", service, "sh", "-c", script, stdin=stdin, check=check)

    def curl(self, args: str, stdin: bytes | None = None) -> str:
        return self.sh("omb", f"curl -sS --max-time 180 {args}", stdin=stdin)


def wait(what: str, ready, seconds: int = 240):
    deadline = time.monotonic() + seconds
    while True:
        try:
            value = ready()
            if value:
                return value
        except (SystemExit, OSError, ValueError, KeyError) as error:
            last = str(error)[-800:]
        else:
            last = "not ready"
        if time.monotonic() > deadline:
            raise SystemExit(f"{what} never became ready: {last}")
        time.sleep(3)


def passed(text: str) -> None:
    print(f"PASS {text}", flush=True)


def expect(condition: object, text: str, detail: object = "") -> None:
    if not condition:
        raise SystemExit(f"FAIL {text}: {str(detail)[:1500]}")
    passed(text)


def through_caddy(port: int, path: str, token: str, body: object = None, method: str = "GET") -> dict:
    request = urllib.request.Request(
        f"http://localhost:{port}{path}", method=method, data=None if body is None else json.dumps(body).encode(),
        headers={"Authorization": f"Bearer {token}", "content-type": "application/json"},
    )
    with urllib.request.urlopen(request, timeout=30) as response:
        return json.load(response)


def server_and_python(stack: Stack, port: int) -> None:
    health = wait("the server", lambda: json.loads(stack.curl(f"-f {SERVER}/api/health")))
    passed("packaged Node server answers /api/health")
    python = wait("the Python app", lambda: json.loads(stack.curl(f"-f {SERVER}/api/python/health")))
    expect(python["python"].startswith("3.13."), f"/api/python/health answers from Python {python['python']}", python)

    # The sidecar's process: started as before, and running compiled extensions of the app.
    found = stack.sh("omb", 'for p in /proc/[0-9]*; do c=$(tr "\\0" " " < $p/cmdline 2>/dev/null); case "$c" in '
                            '*python*"-m clinicle_app"*) echo "$c"; grep -o "/app/be/app/src/clinicle_app.*\\.so" '
                            '$p/maps | sort -u;; esac; done')
    loaded = [line for line in found.splitlines() if line.endswith(".so")]
    expect("-m clinicle_app" in found and loaded, f"Node started `python -m clinicle_app`, which loaded {len(loaded)} compiled modules", found)
    sources = stack.sh("omb", "find /app/be/app/src -name '*.py' | sort; echo ---; sort /app/be/app/launchers.txt")
    present, listed = sources.split("---\n")
    expect(sorted(p.removeprefix("/app/be/app/src/") for p in present.split()) == listed.split(), "only the listed launchers and stubs are .py files", present)

    post = "-X POST -H 'content-type: application/json'"
    code = json.loads(stack.curl(f"-f {post} -d '{{\"label\":\"smoke\",\"scopes\":[\"client\"]}}' {SERVER}/api/auth/pairing"))["code"]
    token = json.loads(stack.curl(f"-f {post} -d '{{\"code\":\"{code}\"}}' {SERVER}/api/auth/pair"))["token"]
    note = through_caddy(port, "/api/features/notes", token, {"text": NOTE}, "POST")["note"]["id"]
    listed_notes = through_caddy(port, "/api/features/notes", token)["notes"]
    expect(any(n["id"] == note and n["text"] == NOTE for n in listed_notes), "a paired browser session creates and lists a note through Caddy, Node and the Python route", listed_notes)
    # A new container, so only what is on the volume is left.
    stack.compose("up", "-d", "--no-build", "--force-recreate", "--no-deps", "omb")
    wait("the restarted Python app", lambda: json.loads(stack.curl(f"-f {SERVER}/api/python/health")))
    listed_notes = wait("the note route", lambda: through_caddy(port, "/api/features/notes", token))["notes"]
    expect(any(n["id"] == note for n in listed_notes), "the note and the session survive a new container on the same data volume", listed_notes)
    expect(through_caddy(port, f"/api/features/notes/{note}", token, method="DELETE")["ok"], "the note is deleted")
    page = urllib.request.urlopen(f"http://localhost:{port}/", timeout=30).read()
    expect(b"<html" in page.lower(), f"the web app's page is served ({len(page)} bytes)")


def documents(stack: Stack) -> None:
    sandbox = "--unix-socket /run/clinicle-sandbox/sandbox.sock"
    render = "--unix-socket /run/clinicle-documents/documents.sock"
    wait("the documents service", lambda: json.loads(stack.curl(f"-f {render} http://localhost/v1/health"))["ok"])
    health = wait("the sandbox", lambda: json.loads(stack.curl(f"-f {sandbox} http://localhost/v1/health")))
    expect(not health["checks"]["selfCheck"], "documents and sandbox answer; the sandbox self-check is clean", health["checks"])
    limits = {"timeoutMs": 120000, "cpuSeconds": 60, "memoryMb": 1024, "maxOutputs": 5, "maxFileBytes": 52428800,
              "outputTypes": ["docx", "pdf"], "outputChars": 4000, "queueMs": 30000, "maxProblems": 50, "paramChars": 500}
    code = ("from docx import Document\nd = Document()\nd.add_heading('Synthetic report')\n"
            "d.add_paragraph('Smoke test. No patient data.')\nd.save('out/report.docx')\nprint('written')\n")
    body = json.dumps({"code": code, "limits": limits}).encode()
    post = "-X POST -H 'content-type: application/json' --data-binary @-"
    ran = json.loads(stack.curl(f"{sandbox} {post} http://localhost/v1/run", stdin=body))
    expect(ran.get("exitCode") == 0 and ran.get("outputs"), "run_python: the sandbox launcher runs code that writes a .docx", ran)
    made = ran["outputs"][0]
    check = {"file": {"name": made["name"], "mime": made["mime"], "base64": made["base64"]},
             "limits": {"timeoutMs": 180000, "convertTimeoutMs": 120000, "maxFileBytes": 52428800, "queueMs": 30000,
                        "maxProblems": 50, "paramChars": 500}}
    checked = json.loads(stack.curl(f"{render} {post} http://localhost/v1/check", stdin=json.dumps(check).encode()))
    expect(checked.get("pages", 0) and checked.get("kind") == "document" and checked.get("preview"), f"documents: the worker checks it with LibreOffice ({checked.get('pages')} page)", checked)


def speech(stack: Stack) -> None:
    url = "http://speech:8000"
    health = wait("the speech service", lambda: json.loads(stack.curl(f"-f {url}/health")))
    expect(health["ok"], "speech answers /health with its models loaded", health)
    audio = io.BytesIO()
    with wave.open(audio, "wb") as clip:
        clip.setnchannels(1)
        clip.setsampwidth(2)
        clip.setframerate(16000)
        clip.writeframes(b"\0\0" * 16000 * 2)
    options = json.dumps({"language": "auto", "stt": {"url": "http://stt:8000/v1", "model": "none"}})
    send = (f"-X POST -H 'content-type: audio/wav' -H 'x-clinicle-speech-options: {options}' --data-binary @- "
            f"-w '\\n%{{http_code}}' {url}/v1/transcribe")
    refused = stack.curl(send, stdin=audio.getvalue())
    expect(refused.rsplit("\n", 1)[1] == "401", "speech refuses a request without the token", refused)
    answer = stack.sh("omb", f'curl -sS --max-time 120 -H "Authorization: Bearer $OMB_SPEECH_TOKEN" {send}', stdin=audio.getvalue())
    body, status = answer.rsplit("\n", 1)
    expect(status == "200" and json.loads(body)["seconds"] == 2.0, "speech runs voice detection on 2 s of silence (no STT engine is called)", answer)


def main(argv: list[str]) -> int:
    tag, keep = argv[0], "--keep" in argv
    existing = subprocess.run(
        ["docker", "ps", "-aq", "--filter", f"label=com.docker.compose.project={PROJECT}"], capture_output=True, check=True
    ).stdout + subprocess.run(
        ["docker", "volume", "ls", "-q", "--filter", f"name={PROJECT}"], capture_output=True, check=True
    ).stdout
    if existing.strip():
        raise SystemExit(f"a {PROJECT} project already exists; remove it first")
    port = free_port()
    stack = Stack(environment(tag, port))
    try:
        stack.compose("up", "-d", "--no-build", "omb", "caddy", "documents", "sandbox", "speech")
        passed(f"compose started the production images on 127.0.0.1:{port}")
        server_and_python(stack, port)
        documents(stack)
        speech(stack)
        print("all checks passed")
        return 0
    except BaseException:
        print(stack.compose("logs", "--no-color", "--tail", "60", "omb", "documents", "sandbox", "speech", check=False))
        raise
    finally:
        if not keep:
            stack.compose("down", "-v", "--remove-orphans", check=False)


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
