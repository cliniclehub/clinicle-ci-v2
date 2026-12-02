"""Both images take the app's Node from one pinned digest and give it ICU's library of that Node's version, built by one
script (devops/deploy/build-icu.sh, which stops a build whose Node is another)."""

from __future__ import annotations

import os
import re
import shutil
import socketserver
import subprocess
import threading
from collections.abc import Iterator
from contextlib import contextmanager
from pathlib import Path
from typing import Final

import pytest

from clinicle_app.core import nodetables

DEPLOY: Final = Path(__file__).resolve().parents[4] / "devops" / "deploy"
SCRIPT: Final = DEPLOY / "build-icu.sh"
PINNED: Final = re.compile(r"ARG NODE_IMAGE=node:24-bookworm-slim@sha256:[0-9a-f]{64}")
# The stages that run the app or its tests, by the name after AS ("" for none).
APP_STAGES: Final = {"Dockerfile": ["icu", "python-app", "runtime"], "python-test/Dockerfile": ["icu", ""]}
# ICU 78.3's source release, as ICU publishes it.
SHA256: Final = "3a2e7a47604ba702f345878308e6fefeca612ee895cf4a5f222e7955fabfe0c0"
LIBRARIES: Final = ("libicudata", "libicui18n", "libicuuc")
ICU_COPIES: Final = [
    "COPY --from=icu /opt/icu/ship/ /usr/local/lib/",
    "COPY --from=icu /opt/icu/LICENSE /usr/local/share/doc/icu/LICENSE",
    "RUN ldconfig",
]


def _instructions(name: str) -> list[str]:
    text = (DEPLOY / name).read_text("utf-8")
    joined = re.sub(r"\\\n", " ", re.sub(r"(?m)^\s*#.*\n", "", text))
    return [" ".join(line.split()) for line in joined.splitlines() if line.strip()]


def _stages(name: str) -> dict[str, tuple[str, list[str]]]:
    """Each stage's base and instructions."""
    stages: dict[str, tuple[str, list[str]]] = {}
    steps: list[str] = []
    for line in _instructions(name):
        start = re.fullmatch(r"FROM (?:--platform=\S+ )?(\S+)(?: AS (\S+))?", line)
        if start:
            steps = []
            stages[start[2] or ""] = (start[1], steps)
        else:
            steps.append(line)
    return stages


def test_both_images_pin_one_node_by_digest_above_their_first_stage() -> None:
    pins: list[str] = []
    for name in APP_STAGES:
        lines = _instructions(name)
        first = next(i for i, line in enumerate(lines) if line.startswith("FROM "))
        declared = [i for i, line in enumerate(lines) if line.startswith("ARG NODE_IMAGE")]
        # Declared later it expands to nothing in FROM, and a second one would override the pin for its stage.
        assert len(declared) == 1 and declared[0] < first, name
        assert PINNED.fullmatch(lines[declared[0]]), lines[declared[0]]
        pins.append(lines[declared[0]])
    assert pins[0] == pins[1]


@pytest.mark.parametrize("name", APP_STAGES)
def test_the_stages_that_run_the_app_start_from_the_pin(name: str) -> None:
    stages = _stages(name)
    assert {stage: stages[stage][0] for stage in APP_STAGES[name]} == dict.fromkeys(APP_STAGES[name], "${NODE_IMAGE}")


def test_both_images_build_icu_with_the_one_script_and_load_it() -> None:
    server, tests = _stages("Dockerfile"), _stages("python-test/Dockerfile")
    assert server["icu"] == tests["icu"]
    assert server["icu"][1][-2:] == [
        "COPY devops/deploy/build-icu.sh /usr/local/bin/",
        "RUN build-icu.sh /opt/icu",
    ]
    # ldconfig because the app's child process has no LD_LIBRARY_PATH.
    for steps, before in ((server["server"][1], "ENV OMB_PYTHON_APP_DIR"), (tests[""][1], "USER node")):
        at = steps.index(ICU_COPIES[0])
        assert steps[at : at + 3] == ICU_COPIES
        assert next(i for i, step in enumerate(steps) if step.startswith(before)) > at + 2, before


def test_the_script_builds_the_icu_of_the_images_tables() -> None:
    script = SCRIPT.read_text("utf-8")
    assert re.findall(r"(?m)^unicode=(\S+)$", script) == ["17.0"]
    assert re.findall(r"(?m)^version=(\S+)$", script) == [nodetables.SUPPORTED["17.0"]]
    assert re.findall(r"(?m)^sha256=[0-9a-f]{64}$", script) == [f"sha256={SHA256}"]
    assert os.access(SCRIPT, os.X_OK), "the Dockerfiles run it by name"


def test_the_server_image_keeps_icu_beneath_what_changes_more_often() -> None:
    """A layer above one that changed is downloaded again: the ICU libraries, about 39 MB, change only with Node. The
    engine CLIs alone sit beneath them (devops/scripts/agent-app/docker-image.test.ts keeps every copy above those)."""
    steps = _stages("Dockerfile")["server"][1]
    later = [i for i, step in enumerate(steps) if re.match(r"COPY (?!--from=icu )", step)]
    assert len(later) >= 5 and steps.index(ICU_COPIES[-1]) < min(later)


# Stand-ins for what the script runs. Each says in $LOG that it ran.
STUBS: Final = {
    "node": 'case "$2" in *icu) echo "$NODE_ICU";; *) echo "$NODE_UNICODE";; esac',
    "curl": 'echo "curl $*" >>"$LOG"; while [ "$1" != --output ]; do shift; done; echo "not ICU" >"$2"',
    "sha256sum": 'echo "sha256sum $* $(cat)" >>"$LOG"',
    "tar": """echo tar >>"$LOG"; mkdir -p "$4/icu/source"; echo "the licence" >"$4/icu/LICENSE"
printf '#!/bin/sh\n' >"$4/icu/source/runConfigureICU"; chmod +x "$4/icu/source/runConfigureICU"
""",
    "nproc": "echo 2",
    "make": """[ "${1-}" = install ] || exit 0; mkdir -p "$PREFIX/lib"; cd "$PREFIX/lib"
for name in libicudata libicui18n libicuuc libicuio libicutu; do
  echo "$name" >"$name.so.78.3"; ln -s "$name.so.78.3" "$name.so.78"; ln -s "$name.so.78.3" "$name.so"
done""",
}


def _build(
    tmp_path: Path, *, icu: str = "78.3", unicode: str = "17.0", real: tuple[str, ...] = (), curl: str | None = None
) -> tuple[subprocess.CompletedProcess[str], list[str]]:
    """The script run over the stubs (`real` ones left to the system): how it ended, and what they said they ran."""
    stubs = {**STUBS, **({"curl": curl} if curl else {})}
    bin_ = tmp_path / "bin"
    bin_.mkdir()
    for name, body in stubs.items():
        if name not in real:
            (bin_ / name).write_text(f"#!/bin/sh\nset -eu\n{body}\n", "utf-8")
            (bin_ / name).chmod(0o755)
    log = tmp_path / "log"
    log.touch()
    env = {
        "PATH": f"{bin_}:/usr/bin:/bin:/usr/sbin:/sbin", "TMPDIR": str(tmp_path), "LOG": str(log),
        "PREFIX": str(tmp_path / "icu"), "NODE_ICU": icu, "NODE_UNICODE": unicode,
    }  # fmt: skip
    command = ["/bin/sh", str(SCRIPT), str(tmp_path / "icu")]
    done = subprocess.run(command, env=env, capture_output=True, text=True, timeout=90, check=False)
    return done, log.read_text("utf-8").splitlines()


@pytest.mark.parametrize(("icu", "unicode"), [("79.1", "17.0"), ("78.3", "18.0")])
def test_the_script_stops_before_downloading_for_a_node_of_another_version(
    tmp_path: Path, icu: str, unicode: str
) -> None:
    done, ran = _build(tmp_path, icu=icu, unicode=unicode)
    assert done.returncode == 1 and f"this Node has ICU {icu} and Unicode {unicode}" in done.stderr, done.stderr
    assert ran == []


@pytest.mark.skipif(shutil.which("sha256sum") is None, reason="needs sha256sum")
def test_the_script_unpacks_nothing_from_an_archive_that_is_not_the_release(tmp_path: Path) -> None:
    done, ran = _build(tmp_path, real=("sha256sum",))
    assert done.returncode != 0
    assert [line.split()[0] for line in ran] == ["curl"], done.stderr
    assert not (tmp_path / "icu").exists()


def test_the_script_checks_the_release_and_ships_the_three_libraries_and_the_licence(tmp_path: Path) -> None:
    done, ran = _build(tmp_path)
    assert done.returncode == 0, done.stderr
    assert [line.split()[0] for line in ran] == ["curl", "sha256sum", "tar"]
    assert re.fullmatch(rf"sha256sum -c - {SHA256}  \S+/icu\.tgz", ran[1]), ran[1]
    assert ran[0].endswith("/release-78.3/icu4c-78.3-sources.tgz")
    shipped = {path.name: path.is_symlink() for path in (tmp_path / "icu" / "ship").iterdir()}
    versions = {".so": True, ".so.78": True, ".so.78.3": False}
    # The unversioned links are only for building against, and no other ICU library is loaded.
    assert shipped == {f"{name}{end}": link for name in LIBRARIES for end, link in versions.items() if end != ".so"}
    assert (tmp_path / "icu" / "LICENSE").read_text("utf-8") == "the licence\n"


@contextmanager
def _failing_twice() -> Iterator[tuple[str, list[str]]]:
    """A server that hangs up on the first request, answers 503 to the second, and then serves."""
    asked: list[str] = []

    class Handler(socketserver.StreamRequestHandler):
        def handle(self) -> None:
            line = self.rfile.readline().decode()
            while self.rfile.readline() not in (b"\r\n", b""):
                pass
            asked.append(line.split(" ")[1])
            if len(asked) == 2:
                self.wfile.write(b"HTTP/1.1 503 Busy\r\ncontent-length: 0\r\nconnection: close\r\n\r\n")
            elif len(asked) > 2:
                self.wfile.write(b"HTTP/1.1 200 OK\r\ncontent-length: 3\r\nconnection: close\r\n\r\nICU")

    with socketserver.ThreadingTCPServer(("127.0.0.1", 0), Handler) as server:
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            yield f"http://127.0.0.1:{server.server_address[1]}/icu.tgz", asked
        finally:
            server.shutdown()


@pytest.mark.skipif(not Path("/usr/bin/curl").exists(), reason="needs curl")
def test_the_script_tries_the_download_again(tmp_path: Path) -> None:
    with _failing_twice() as (url, asked):
        # The script's own flags, on this machine's curl, with the release's address replaced by the server's.
        curl = f"""n=$#; while [ "$n" -gt 1 ]; do set -- "$@" "$1"; shift; n=$((n - 1)); done; shift
exec /usr/bin/curl --noproxy '*' "$@" {url}"""
        done, ran = _build(tmp_path, curl=curl)
    assert done.returncode == 0, done.stderr
    assert asked == ["/icu.tgz"] * 3
    assert [line.split()[0] for line in ran] == ["sha256sum", "tar"]
