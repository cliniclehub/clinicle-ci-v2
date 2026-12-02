"""The writer RPC end to end: the real app, started as the Node server starts it (python-app/sidecar.ts, the launch line
naming the route groups), the host socket (python-app/host.ts) with the store's write questions behind it, and the
client (python-app/knowledge-writer.ts), all run by kb_write_driver.ts.

Launched as the Knowledge Base's writer, a PDF written through the RPC leaves the folder the TypeScript PDF route
leaves (its right and switch checked again, then addPdf, and its answer), answer for answer, in two copies of one
folder; an agent's deletion too. Launched without the write group, the app refuses every write and the folder is left
as it was.
"""

from __future__ import annotations

import base64
import hashlib
import json
import os
import shutil
import subprocess
import sys
import tempfile
from collections.abc import Iterator
from pathlib import Path
from typing import IO, Any, cast

import pytest

from clinicle_app.core.jscompat import js_json_dumps
from clinicle_app.knowledgebase import store, write_routes

from ..contract.launcher import node_24
from .test_kb_write_parity import DRIVER, Driver, listing

pytestmark = pytest.mark.crosslang

APP_DIR = Path(__file__).resolve().parents[2]
WRITER_GROUPS = ["python-health", "knowledge-read", "knowledge-write"]
NESTED = (
    b'{"x":'
    + b"[" * 12_000
    + b"]" * 12_000
    + b',"version":1,"documents":[{"id":"'
    + b"d" * 64
    + b'","name":"Deep.txt","passages":["Deep."]}]}'
)


@pytest.fixture(scope="module")
def world() -> Iterator[tuple[Driver, Path]]:
    node, reason = node_24()
    if node is None:
        pytest.skip(reason)
    with tempfile.TemporaryDirectory(prefix="omb-kbr-", dir="/tmp") as name:
        env = {"HOME": name, "PATH": f"{Path(node).parent}:{Path(sys.executable).parent}"}
        with (Path(name) / "driver.err").open("wb") as stderr:
            process = subprocess.Popen(
                [node, "--experimental-strip-types", "--no-warnings", str(DRIVER)],
                stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=stderr, env=env, cwd=DRIVER.parent,
            )  # fmt: skip
            try:
                ready = cast(IO[bytes], process.stdout).readline()
                assert json.loads(ready or b"{}").get("ready"), (Path(name) / "driver.err").read_text("utf-8")[-3000:]
                yield Driver(process), Path(name)
            finally:
                if process.poll() is None:
                    cast(IO[bytes], process.stdin).write(b'{"op":"end"}\n')
                    cast(IO[bytes], process.stdin).close()
                    try:
                        process.wait(timeout=30)
                    except subprocess.TimeoutExpired:
                        process.kill()
                        process.wait()


def _pdf(content: bytes, name: str = "Guide.pdf", **more: object) -> dict[str, object]:
    return {
        "name": name,
        "bytes": base64.b64encode(content).decode(),
        "passages": [f"Page of {name}."],
        "pages": [1],
        **more,
    }


def _same(answer: dict[str, Any]) -> str:
    """An answer as both sides give it: a store error by kind and code (its message is each side's own)."""
    if answer.get("error") == "unavailable":
        return js_json_dumps({"error": "unavailable", "code": answer.get("code")}) or ""
    if answer.get("result") == "same-name" and answer.get("documentId") is None:
        answer = {"result": "same-name"}
    return js_json_dumps(answer) or ""


def _folders(root: Path, label: str) -> tuple[Path, Path]:
    node_dir, python_dir = root / f"{label}-node", root / f"{label}-python"
    for folder in (node_dir, python_dir):
        shutil.rmtree(folder, ignore_errors=True)
        (folder / "knowledge-base").mkdir(parents=True)
    return node_dir, python_dir


SHEET: dict[str, object] = {"docKind": "xlsx", "passages": ["Ward B: Grace."], "pages": [2], "labels": ["", "April"]}


def _start(driver: Driver, folder: Path, groups: list[str], writer: str) -> None:
    question: dict[str, object] = {
        "op": "rpc-start",
        "dir": str(folder),
        "python": sys.executable,
        "appDir": str(APP_DIR),
        "groups": groups,
    }
    started = driver.ask(question | {"knowledgeWriter": writer})
    assert started == {"ready": True, "inflight": 0}, started


def test_a_pdf_written_through_the_rpc_leaves_the_folder_the_typescript_route_leaves(
    world: tuple[Driver, Path],
) -> None:
    driver, root = world
    node_dir, python_dir = _folders(root, "writer")
    first, second = b"%PDF-1.4 first", b"%PDF-1.4 second"
    revision = hashlib.sha256(first).hexdigest()
    steps: list[tuple[str, str, bytes | None, dict[str, object]]] = [
        ("added", "b-rpc", None, _pdf(first)),
        ("unchanged", "b-rpc", None, _pdf(first)),
        ("same name, by Node's keys", "b-rpc", None, _pdf(second, "GUIDE.PDF")),
        ("same content", "b-rpc", None, _pdf(second, "Other.pdf") | {"passages": ["Page of Guide.pdf."]}),
        ("a replace missing", "b-rpc", None, _pdf(second, "Other.pdf", replaces="0" * 64)),
        ("may not edit", "view-1", None, _pdf(first)),
        ("an agent gone", "gone-1", None, _pdf(first)),
        ("switched off", "b-off", b'{"version":1,"off":true,"documents":[]}', _pdf(first)),
        ("a damaged file, set aside", "b-torn", b"{ torn", _pdf(first)),
        ("a file nested past Python's reader", "b-deep", NESTED, _pdf(first)),
        ("newer", "b-new", b'{"version":3,"documents":[]}', _pdf(first)),
        ("a folder for the file", "b-folder", b"<folder>", _pdf(first)),
        ("a workbook", "b-rpc", None, _pdf(b"PK\x03\x04 rota", "Rota.xlsx") | SHEET),
        (
            "an image",
            "b-rpc",
            None,
            _pdf(b"\xff\xd8\xff poster", "Poster.JPG") | {"docKind": "image", "passages": ["Wash."]},
        ),
    ]
    answers: dict[str, str] = {}
    _start(driver, python_dir, WRITER_GROUPS, "app")
    try:
        for label, bot, content, write in steps:
            for folder in (node_dir, python_dir):
                path = folder / "knowledge-base" / f"{bot}.json"
                if content == b"<folder>":
                    path.mkdir(exist_ok=True)
                elif content is not None:
                    # A copy set aside keeps its file's time: the same in both folders.
                    path.write_bytes(content)
                    os.utime(path, ns=(1_710_000_000_000_000_000, 1_710_000_000_000_000_000))
            node = driver.ask(
                {"op": "apply", "dir": str(node_dir), "bot": bot, "action": {"kind": "routePdf", **write}}
            )
            rpc = driver.ask({"op": "rpc-pdf", "bot": bot, **write})
            assert _same(rpc["answer"]) == _same(node["answer"]), (label, rpc, node)
            assert rpc["inflight"] == 0, label
            assert listing(python_dir) == listing(node_dir), label
            answers[label] = _same(rpc["answer"])
        # Replacing the first PDF: its original is pruned once no file refers to it.
        listed = json.loads((node_dir / "knowledge-base" / "b-rpc.json").read_bytes())["documents"]
        replace = _pdf(second, "Guide v2.pdf", replaces=listed[0]["id"]) | {"passages": ["A new page."]}
        node = driver.ask(
            {"op": "apply", "dir": str(node_dir), "bot": "b-rpc", "action": {"kind": "routePdf", **replace}}
        )
        rpc = driver.ask({"op": "rpc-pdf", "bot": "b-rpc", **replace})
        assert _same(rpc["answer"]) == _same(node["answer"]) == '{"result":"added"}'
        assert listing(python_dir) == listing(node_dir)
        assert not (python_dir / "knowledge-base" / "b-rpc.pdfs" / f"{revision}.pdf").exists()
        # An agent's deletion, and one that fails (a folder where its file should be).
        for bot in ("b-rpc", "b-folder"):
            rpc_delete = driver.ask({"op": "rpc-delete", "bot": bot})
            node_delete = driver.ask(
                {"op": "apply", "dir": str(node_dir), "bot": bot, "action": {"kind": "deleteForBot"}}
            )
            assert ("error" in rpc_delete["answer"]) == ("error" in node_delete["answer"]), (
                bot,
                rpc_delete,
                node_delete,
            )
            assert listing(python_dir) == listing(node_dir), bot
    finally:
        stopped = driver.ask({"op": "rpc-stop"})
    assert answers["added"] == '{"result":"added"}' and answers["unchanged"] == '{"result":"unchanged"}'
    assert json.loads(answers["same name, by Node's keys"])["result"] == "same-name"
    assert json.loads(answers["may not edit"])["status"] == 403 and json.loads(answers["switched off"])["status"] == 409
    assert (
        answers["newer"] == '{"error":"newer"}'
        and answers["a folder for the file"] == '{"error":"unavailable","code":"EISDIR"}'
    )
    # The app logged Node's own line when it set the damaged file aside (relayed with the app's prefix).
    said = "knowledge: the Knowledge Base of agent b-torn was unreadable; it was set aside and an empty one started"
    assert f"python-app: {said}" in stopped["logs"]
    assert any('"event": "knowledge-writer", "writer": true' in line for line in stopped["logs"])


def test_the_app_reads_every_header_and_pdf_the_server_can_send_and_no_more(world: tuple[Driver, Path]) -> None:
    driver, _ = world
    limits = driver.ask({"op": "limits"})
    assert (limits["headerMax"], limits["fileMax"], limits["limits"], limits["labelMax"]) == (
        write_routes.HEADER_MAX,
        write_routes.FILE_MAX,
        write_routes.DOCUMENT_LIMITS,
        write_routes.LABEL_MAX,
    )
    assert (limits["extensions"], tuple(limits["storedKinds"])) == (store.DOCUMENT_EXTENSIONS, store.STORED_KINDS)


def test_an_app_launched_without_the_write_group_refuses_every_write(world: tuple[Driver, Path]) -> None:
    driver, root = world
    _, python_dir = _folders(root, "reader")
    (python_dir / "knowledge-base" / "b-1.json").write_bytes(b'{"version":1,"documents":[]}')
    before = listing(python_dir)
    _start(driver, python_dir, ["python-health", "knowledge-read"], "here")
    try:
        rpc = driver.ask({"op": "rpc-pdf", "bot": "b-1", **_pdf(b"%PDF-1.4 first")})
        assert rpc["answer"] == {"failed": 502, "error": "The Python app sent a reply the server could not read."}
        assert rpc["inflight"] == 0
        assert "error" in driver.ask({"op": "rpc-delete", "bot": "b-1"})["answer"]
        assert listing(python_dir) == before
    finally:
        stopped = driver.ask({"op": "rpc-stop"})
    assert any('"event": "knowledge-writer", "writer": false' in line for line in stopped["logs"])
