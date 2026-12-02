"""The Python Knowledge Base reader and read routes (knowledgebase/store.py, routes.py) against the Node server's own
(kb_store_driver.ts), over the seeded folders of kb_store_corpus.py (more than 2,000 agents' files).

Two comparisons:
- The store: before Node touches a folder, the Python reader reads every agent's file and copies set aside, and says
  for each whether it read the file itself, refuses it as newer, or hands it to Node. Node's createKnowledgeStore then
  reads the same folder: a file Python read must be one Node reads to the same documents and switch without setting it
  aside; a file Python refuses as newer, Node refuses too; a file Python hands over, Node sets aside, cannot read, or
  (deeper JSON than Python reads) reads. The copies set aside must match before Node reads.
- The routes, as the two runtimes serve them: in one copy of the folder the TypeScript route answers (TS mode); in
  another the Python endpoint answers, asking python-app/host.ts itself (started by the driver, over its Unix socket,
  with createBotKnowledge().host behind it) for the rights, the readiness, Node's read of a file it cannot read, and
  the vectors. Each agent's view (for an editor, someone who may only ask, and someone who may do neither), one file's
  text and the overview are compared by status, cache-control and body bytes; then the vectors each folder prepared,
  and the folders themselves, which must hold the same files afterwards (Python writes nothing; Node sets the same
  files aside in both).
"""

from __future__ import annotations

import asyncio
import base64
import json
import os
import secrets
import shutil
import subprocess
import tempfile
from collections import Counter
from collections.abc import Iterator
from dataclasses import dataclass
from pathlib import Path
from typing import IO, Any, cast

import pytest
from starlette.requests import Request

from clinicle_app.core.host import HostClient, HostError, HostThrew
from clinicle_app.core.jscompat import js_json_dumps
from clinicle_app.core.principal import Principal
from clinicle_app.knowledgebase.routes import KnowledgeEndpoint
from clinicle_app.knowledgebase.store import NodeRead, StoreNewer, damaged_copies, read_store

from ..contract.launcher import node_24
from .kb_store_corpus import FILE_MTIME_NS, Case, corpus

pytestmark = pytest.mark.crosslang

DRIVER = Path(__file__).with_name("kb_store_driver.ts")
RID = "rid-kb-store-parity"
OTHER_ID = "f" * 64
# (folder, reader level, what is asked)
ROUTES: list[tuple[str, str, str]] = [
    ("view-edit", "edit", "view"),
    ("view-chat", "chat", "view"),
    ("view-none", "none", "view"),
    ("text", "edit", "text"),
    ("overview", "edit", "overview"),
]


def _write(folder: Path, cases: list[Case]) -> None:
    kb = folder / "knowledge-base"
    kb.mkdir(parents=True)
    for case in cases:
        path = kb / f"{case.bot}.json"
        if case.content is None:
            path.mkdir()
        elif not case.missing:
            path.write_bytes(case.content)
            os.utime(path, ns=(FILE_MTIME_NS, FILE_MTIME_NS))
        for name, content, mtime in case.damaged:
            (kb / name).write_bytes(content)
            os.utime(kb / name, ns=(mtime, mtime))


@dataclass
class Driver:
    process: subprocess.Popen[bytes]

    def ask(self, question: dict[str, object]) -> Any:
        stdin, stdout = cast(IO[bytes], self.process.stdin), cast(IO[bytes], self.process.stdout)
        stdin.write(json.dumps(question).encode() + b"\n")
        stdin.flush()
        line = stdout.readline()
        if not line:
            raise AssertionError("the driver stopped")
        return json.loads(line)


@dataclass
class World:
    root: Path
    cases: list[Case]
    driver: Driver
    host: HostClient


@pytest.fixture(scope="module")
def world() -> Iterator[World]:
    node, reason = node_24()
    if node is None:
        pytest.skip(reason)
    cases = corpus()
    with tempfile.TemporaryDirectory(prefix="omb-kbs-", dir="/tmp") as name:
        root = Path(name)
        template = root / "template"
        _write(template, cases)
        for folder in ["raw", *(f"ts-{label}" for label, _, _ in ROUTES), *(f"py-{label}" for label, _, _ in ROUTES)]:
            shutil.copytree(template, root / folder, copy_function=shutil.copy2)
        key = secrets.token_bytes(32)
        socket_path = str(root / "host.sock")
        env = {"HOME": name, "OMB_DATA_DIR": name, "PATH": str(Path(node).parent)}
        with (root / "driver.err").open("wb") as stderr:
            process = subprocess.Popen(
                [node, "--experimental-strip-types", "--no-warnings", str(DRIVER), socket_path, key.hex(), RID],
                stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=stderr, env=env, cwd=DRIVER.parent,
            )  # fmt: skip
            try:
                ready = cast(IO[bytes], process.stdout).readline()
                assert json.loads(ready or b"{}").get("ready"), (root / "driver.err").read_text("utf-8")[-3000:]
                yield World(root, cases, Driver(process), HostClient(socket_path, key))
            finally:
                if process.poll() is None:
                    cast(IO[bytes], process.stdin).write(b'{"op":"end"}\n')
                    cast(IO[bytes], process.stdin).close()
                    try:
                        process.wait(timeout=20)
                    except subprocess.TimeoutExpired:
                        process.kill()
                        process.wait()


def _python_store(folder: Path, bot: str) -> dict[str, object]:
    """What the Python reader decides alone, as JSON for the comparison."""
    out: dict[str, object] = {}
    try:
        out["damaged"] = damaged_copies(folder, bot)
    except NodeRead as error:
        out["damaged"] = f"node: {error}"
    try:
        stored = read_store(folder, bot)
    except StoreNewer:
        out["read"] = "newer"
    except NodeRead as error:
        out["read"] = f"node: {error}"
    else:
        out["read"] = "own"
        out["documents"] = js_json_dumps(stored.documents)
        out["enabled"] = not stored.off
    return out


@pytest.fixture(scope="module")
def stores(world: World) -> list[tuple[Case, dict[str, object], dict[str, Any]]]:
    folder = world.root / "raw"
    python = [_python_store(folder, case.bot) for case in world.cases]
    node = [world.driver.ask({"op": "raw", "dir": str(folder), "bot": case.bot}) for case in world.cases]
    return list(zip(world.cases, python, node, strict=True))


def test_the_corpus_is_big_and_varied_enough(stores: list[tuple[Case, dict[str, object], dict[str, Any]]]) -> None:
    reads = Counter(str(python["read"]).split(":")[0] for _, python, _ in stores)
    assert len(stores) >= 2_000, len(stores)
    assert reads["own"] >= 1_000 and reads["newer"] >= 40 and reads["node"] >= 600, reads
    kinds = {case.kind for case, _, _ in stores}
    assert len(kinds) >= 75, sorted(kinds)
    assert sum(1 for _, python, _ in stores if isinstance(python["damaged"], dict)) >= 500
    assert sum(1 for _, _, node in stores if node["setAside"]) >= 600


def test_python_reads_a_file_itself_only_where_node_reads_it_the_same(
    stores: list[tuple[Case, dict[str, object], dict[str, Any]]],
) -> None:
    wrong: list[str] = []
    handed: Counter[str] = Counter()
    for case, python, node in stores:
        documents = node["documents"]
        node_error = documents.get("error") if isinstance(documents, dict) else None
        if python["read"] == "own":
            same = (
                node_error is None
                and not node["setAside"]
                and python["documents"] == js_json_dumps(documents)
                and python["enabled"] == node["enabled"]
            )
        elif python["read"] == "newer":
            same = node_error == "KnowledgeStoreVersionError" and not node["setAside"]
        else:
            # Handed to Node: it sets the file aside, cannot read it (503), or reads what Python's JSON reader cannot.
            outcome = "set aside" if node["setAside"] else node_error or "read by Node"
            handed[f"{case.kind}: {outcome}"] += 1
            same = (
                (node["setAside"] and documents == [])
                or node_error == "KnowledgeStoreUnavailable"
                or (case.kind == "deep-nesting" and node_error is None)
            )
        if not same:
            wrong.append(f"{case.bot} ({case.kind}): python {python['read']}, node {json.dumps(node)[:300]}")
    assert not wrong, f"{len(wrong)} of {len(stores)} differ:\n" + "\n".join(wrong[:8])
    # Which files the Python reader hands to Node, and what Node did with them.
    assert handed["deep-nesting: read by Node"] >= 1, handed
    assert all(not outcome.startswith("valid:") for outcome in handed), handed


def test_the_copies_set_aside_are_counted_and_timed_alike(
    stores: list[tuple[Case, dict[str, object], dict[str, Any]]],
) -> None:
    wrong = [
        f"{case.bot}: python {python['damaged']!r}, node {node['damagedBefore']!r}"
        for case, python, node in stores
        if python["damaged"] != node["damagedBefore"]
    ]
    assert not wrong, f"{len(wrong)} differ:\n" + "\n".join(wrong[:8])


def _path(case: Case, asked: str, documents: object) -> str:
    if asked == "overview":
        return "/api/knowledge-bases"
    if asked == "view":
        return f"/api/bots/{case.bot}/knowledge"
    first = documents[0]["id"] if isinstance(documents, list) and documents else OTHER_ID
    return f"/api/bots/{case.bot}/knowledge/{first}"


async def _python_answer(world: World, folder: Path, path: str) -> dict[str, object]:
    endpoint = KnowledgeEndpoint(data_dir=folder, host=world.host)
    principal = Principal(kind="loopback", scopes=("admin", "client"), request_id=RID, issued_at_ms=0)
    scope = {
        "type": "http", "method": "GET", "path": path, "raw_path": path.encode(), "query_string": b"", "headers": [],
        "state": {"principal": principal},
    }  # fmt: skip
    try:
        response = await endpoint.respond(Request(scope))
    except HostThrew as error:
        # What Node's own step threw: the TypeScript route throws the same, with that message.
        return {"thrown": error.message}
    except HostError as error:
        return {"thrown": str(error)}
    return {
        "status": response.status_code,
        "cacheControl": response.headers.get("cache-control"),
        "body": bytes(response.body).decode("utf-8"),
    }


@pytest.fixture(scope="module")
def answers(world: World, stores: object) -> dict[str, list[tuple[Case, dict[str, Any], dict[str, Any]]]]:
    """Each route asked of each agent in both runtimes, each in its own folder (a read can set a file aside)."""

    async def run() -> dict[str, list[tuple[Case, dict[str, Any], dict[str, Any]]]]:
        out: dict[str, list[tuple[Case, dict[str, Any], dict[str, Any]]]] = {}
        for label, level, asked in ROUTES:
            rows: list[tuple[Case, dict[str, Any], dict[str, Any]]] = []
            ts_dir, py_dir = world.root / f"ts-{label}", world.root / f"py-{label}"
            for case in world.cases:
                try:
                    documents: object = read_store(world.root / "template", case.bot).documents
                except (NodeRead, StoreNewer):
                    documents = None
                path = _path(case, asked, documents)
                context = {"level": level, "bots": [case.bot]}
                ts = world.driver.ask({"op": "route", "dir": str(ts_dir), "path": path, **context})
                world.driver.ask({"op": "context", "dir": str(py_dir), "path": path, **context})
                py = await _python_answer(world, py_dir, path)
                rows.append((case, ts, py))
            out[label] = rows
        await world.host.aclose()
        return out

    return asyncio.run(run())


@pytest.mark.parametrize("label", [label for label, _, _ in ROUTES])
def test_each_route_answers_alike_in_both_runtimes(
    label: str, answers: dict[str, list[tuple[Case, dict[str, Any], dict[str, Any]]]]
) -> None:
    rows = answers[label]
    wrong = [f"{case.bot} ({case.kind}):\n  ts {ts}\n  py {py}" for case, ts, py in rows if ts != py]
    assert not wrong, f"{len(wrong)} of {len(rows)} differ:\n" + "\n".join(item[:700] for item in wrong[:6])
    statuses = Counter(int(ts.get("status", 0)) for _, ts, _ in rows)
    assert all(ts.get("cacheControl") == "private, no-store" for _, ts, _ in rows)
    assert statuses[200] >= 1_000 and statuses[409] >= 40 and statuses[503] >= 6, statuses


def test_the_views_show_what_the_files_hold(
    answers: dict[str, list[tuple[Case, dict[str, Any], dict[str, Any]]]],
) -> None:
    views = [json.loads(ts["body"]) for _, ts, _ in answers["view-edit"] if ts.get("status") == 200]
    documents = [document for view in views for document in view["documents"]]
    assert sum(1 for view in views if "damaged" in view) >= 500
    assert sum(1 for view in views if not view["enabled"]) >= 100
    assert sum(1 for document in documents if "supersededBy" in document) >= 200
    assert sum(1 for document in documents if document.get("editable")) >= 1_000
    assert sum(1 for document in documents if "editable" not in document) >= 1_000
    assert all("readiness" in view and "model" in view for view in views if view["enabled"])
    reasons = Counter(
        f"{part}:{view['readiness'][part].get('reason', 'ready')}"
        for view in views
        if "readiness" in view
        for part in ("answers", "meaning")
    )
    assert len(reasons) == 8 and min(reasons.values()) >= 20, reasons
    texts = [json.loads(ts["body"]) for _, ts, _ in answers["text"] if ts.get("status") == 200]
    assert sum(1 for text in texts if text["text"] is None) >= 100 and sum(1 for text in texts if text["text"]) >= 300
    chat = [json.loads(ts["body"]) for _, ts, _ in answers["view-chat"] if ts.get("status") == 200]
    readers = [view for view in chat if not view["canEdit"]]
    assert len(readers) >= 1_000 and all(view["canAsk"] for view in readers)
    assert not any("damaged" in view or any(d.get("editable") for d in view["documents"]) for view in readers)
    none = [json.loads(ts["body"]) for _, ts, _ in answers["view-none"] if ts.get("status") == 200]
    shut = [view for view in none if not view["canAsk"] and not view["canEdit"]]
    assert len(shut) >= 1_000 and all(view["documents"] == [] and "readiness" not in view for view in shut)
    managed = [view for view in none if view["canEdit"]]
    assert len(managed) >= 100 and all(view["canAsk"] for view in managed), "a manager edits and asks at any level"
    switches = Counter((view["canSwitch"], view["canEdit"]) for view in [*views, *chat, *none])
    assert len(switches) == 4 and min(switches.values()) >= 100, switches


def _listing(world: World, folder: str) -> list[list[object]]:
    """What a folder holds at the end. The file left in place of a damaged one that says it was switched off is written
    as that one is set aside, so its time is each runtime's own: "<now>" in both."""
    off = base64.b64encode(b'{"version":1,"off":true,"documents":[]}').decode()
    rows = cast(list[list[Any]], world.driver.ask({"op": "listing", "dir": str(world.root / folder)}))
    return [[name, held, "<now>" if held == off and at > 1_750_000_000_000 else at] for name, held, at in rows]


def test_both_runtimes_prepare_the_same_vectors_and_leave_the_same_files(
    world: World, answers: dict[str, list[tuple[Case, dict[str, Any], dict[str, Any]]]]
) -> None:
    for label, _, _ in ROUTES:
        ts = world.driver.ask({"op": "prepared", "dir": str(world.root / f"ts-{label}")})
        py = world.driver.ask({"op": "prepared", "dir": str(world.root / f"py-{label}")})
        assert py == ts, f"{label}: the views prepared different vectors"
        if label == "view-edit":
            assert len(ts) >= 800, len(ts)
        if label in ("text", "overview"):
            assert ts == [], f"{label} prepares no vectors"
        left, right = _listing(world, f"ts-{label}"), _listing(world, f"py-{label}")
        assert right == left, f"{label}: the folders differ after both runtimes read them"
        if label == "view-edit":
            assert sum(1 for *_, at in left if at == "<now>") >= 1, "no damaged switched-off file was set aside"
