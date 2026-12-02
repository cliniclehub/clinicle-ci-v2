"""Slice 4a's black-box contract: the Knowledge Base overview, an agent's view and one file's text answer the same,
byte for byte, whichever runtime serves them, and Node prepares the same vectors.

Each test starts the real Node server from the same seed: answering itself (TS mode), and forwarding `knowledge-read`
to the Python app (Python mode), which reads the store itself and asks the host socket for the rest. The engines are
stubs this test starts on 127.0.0.1, never the shared Ollama or Milvus: an Ollama with the embedding model, one
without it, one that fails, a closed port, a local OpenAI-compatible server that is not Ollama, the fake Claude CLI
(hosted, so the data-protection policy refuses it), and a Milvus that keeps vectors in memory and can be made to fail.

The steps: agents on each engine; files uploaded through the TypeScript routes (editions that supersede each other, a
PDF) and written straight into the store (a file without its text, a damaged file beside older damaged copies, a
version-2 file, a folder where the file should be); the owner and a paired client device reading the overview, each
view and each file's text; an agent that is hidden, one that is missing, one switched off and on; Milvus down and up;
a reader who leaves while the view waits on Milvus; a damaged copy that links nowhere (Node's own read throws).
Status, the headers a client reads and the bodies must be identical (ids masked by first appearance, the data folder
too). The stubs must have embedded the same passages, as often, in both modes: the view starts that preparation, and
Python must ask Node for it, its reader gone or not. The app's `served` count proves Python answered; with the app
unable to start, the answers equal TS mode.

Python mode alone: the app killed mid-request (Node's own 502, private, then its own route's answers until a new app
is ready), and the host socket gone (500, private). On a Team Cloud: a member whose rights come from each agent's access
settings, the visibility gate's 404, and the same answers through member narrowing in both modes.
"""

from __future__ import annotations

import base64
import contextlib
import hashlib
import hmac
import json
import os
import re
import secrets
import signal
import socket
import sys
import threading
import time
from collections import Counter
from collections.abc import Callable, Iterator
from dataclasses import dataclass, field
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any, cast

import httpx
import pytest

from .launcher import TsServer, launch
from .normalize import Normalizer
from .test_records_contract import APP_DIR, COMPARED_HEADERS, _forwarded_count, _wait_for_python
from .test_shadow_contract import _pdf_of

pytestmark = pytest.mark.contract

EMBEDDING = "qwen3-embedding:0.6b"
CHAT_MODEL = "qwen2.5:7b"
FIXED_MTIME = 1_700_000_000.25
KNOWLEDGE_READ = re.compile(r"^/api/knowledge-bases$|^/api/bots/[\w-]{1,128}/knowledge(?:/[a-f0-9]{64})?$")


class Stub:
    """One stub engine: what it answers and every call it was sent."""

    def __init__(self, kind: str) -> None:
        self.kind = kind
        self.calls: list[tuple[str, str, Any]] = []
        self.up = True
        self.collections: set[str] = set()
        self.vectors: set[str] = set()
        # Seconds a path waits before it is answered (and counted), and the requests being answered now.
        self.delays: dict[str, float] = {}
        self.active = 0
        self.lock = threading.Lock()
        self.server = ThreadingHTTPServer(("127.0.0.1", 0), _handler(self))
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()

    @property
    def url(self) -> str:
        return f"http://127.0.0.1:{self.server.server_port}"

    def reset(self) -> None:
        with self.lock:
            self.calls.clear()
            self.collections.clear()
            self.vectors.clear()
            self.delays.clear()
            self.up = True

    def answer(self, method: str, path: str, body: Any) -> tuple[int, object]:
        with self.lock:
            self.calls.append((method, path, body))
            if self.kind == "milvus":
                return self._milvus(path, body)
            if self.kind == "broken":
                return 500, {"error": "broken"}
            if path == "/api/tags":
                name = EMBEDDING if self.kind == "ollama" else "llama3:8b"
                return 200, {"models": [{"name": name, "model": name}, {"name": CHAT_MODEL, "model": CHAT_MODEL}]}
            if path == "/api/version":
                return 200, {"version": "0.40.15"}
            if path in ("/v1/models", "/models"):
                return 200, {"object": "list", "data": [{"id": CHAT_MODEL, "object": "model"}]}
            if path == "/api/embed" and self.kind == "ollama":
                inputs = cast(list[str], body.get("input", []))
                return 200, {"embeddings": [_vector(text) for text in inputs]}
            return 404, {"error": "not here"}

    def _milvus(self, path: str, body: Any) -> tuple[int, object]:
        if not self.up:
            return 503, {"code": 1, "message": "down"}
        name = path.removeprefix("/v2/vectordb/")
        if name == "collections/list":
            return 200, {"code": 0, "data": sorted(self.collections)}
        if name == "collections/has":
            return 200, {"code": 0, "data": {"has": body.get("collectionName") in self.collections}}
        if name == "collections/create":
            self.collections.add(str(body.get("collectionName")))
            return 200, {"code": 0, "data": {}}
        if name == "collections/load":
            return 200, {"code": 0, "data": {}}
        if name == "entities/query":
            asked = re.findall(r'"([0-9a-f]{64})"', str(body.get("filter", "")))
            return 200, {"code": 0, "data": [{"id": id_} for id_ in asked if id_ in self.vectors]}
        if name == "entities/upsert":
            self.vectors.update(str(row["id"]) for row in body.get("data", []))
            return 200, {"code": 0, "data": {"upsertCount": len(body.get("data", []))}}
        return 200, {"code": 1, "message": f"no {name}"}

    def prepared(self) -> dict[str, object]:
        """What the vectors' preparation sent: each embedding batch's inputs and each upsert's ids, as multisets (the
        background runs of different agents may interleave), with their counts."""
        with self.lock:
            embeds = sorted(json.dumps(body.get("input")) for method, path, body in self.calls if path == "/api/embed")
            upserts = sorted(
                json.dumps(sorted(row["id"] for row in body.get("data", [])))
                for _, path, body in self.calls
                if path.endswith("entities/upsert")
            )
            return {"embeds": len(embeds), "embedded": embeds, "upserts": len(upserts), "upserted": upserts}

    def close(self) -> None:
        self.server.shutdown()
        self.server.server_close()


def _vector(text: str) -> list[float]:
    digest = hashlib.sha256(text.encode("utf-8", "surrogatepass")).digest()
    return [(byte - 128) / 128 for byte in digest[:8]]


def _handler(stub: Stub) -> type[BaseHTTPRequestHandler]:
    class Handler(BaseHTTPRequestHandler):
        def log_message(self, format: str, *args: object) -> None:
            return

        def _reply(self, method: str) -> None:
            length = int(self.headers.get("content-length") or 0)
            raw = self.rfile.read(length) if length else b""
            try:
                body = json.loads(raw) if raw else {}
            except ValueError:
                body = {}
            path = self.path.split("?")[0]
            with stub.lock:
                stub.active += 1
                delay = stub.delays.get(path, 0.0)
            try:
                time.sleep(delay)
                status, answer = stub.answer(method, path, body)
            finally:
                with stub.lock:
                    stub.active -= 1
            data = json.dumps(answer).encode()
            self.send_response(status)
            self.send_header("content-type", "application/json")
            self.send_header("content-length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

        def do_GET(self) -> None:
            self._reply("GET")

        def do_POST(self) -> None:
            self._reply("POST")

    return Handler


@dataclass
class Stubs:
    ollama: Stub = field(default_factory=lambda: Stub("ollama"))
    no_model: Stub = field(default_factory=lambda: Stub("no-model"))
    broken: Stub = field(default_factory=lambda: Stub("broken"))
    milvus: Stub = field(default_factory=lambda: Stub("milvus"))
    closed_port: int = 0

    def all(self) -> list[Stub]:
        return [self.ollama, self.no_model, self.broken, self.milvus]


@pytest.fixture(scope="module")
def stubs() -> Iterator[Stubs]:
    made = Stubs()
    with socket.socket() as probe:
        probe.bind(("127.0.0.1", 0))
        made.closed_port = probe.getsockname()[1]
    try:
        yield made
    finally:
        for stub in made.all():
            stub.close()


def _ollama(name: str, url: str, *, catalog: bool = True) -> dict[str, object]:
    config: dict[str, object] = {"url": f"{url}/v1", "warmOnStart": False, "models": [CHAT_MODEL]}
    if catalog:
        config["catalog"] = "ollama"
    return {"driver": "openai-compat", "displayName": name, "config": config}


def _seeder(stubs: Stubs) -> Callable[[Path], None]:
    def seed(data_dir: Path) -> None:
        config = json.loads((data_dir / "config.json").read_text())
        config["instances"] |= {
            "ollama-ready": _ollama("Ward Ollama", stubs.ollama.url),
            "ollama-no-model": _ollama("Clinic Ollama", stubs.no_model.url),
            "ollama-broken": _ollama("Broken Ollama", stubs.broken.url),
            "ollama-down": _ollama("Stopped Ollama", f"http://127.0.0.1:{stubs.closed_port}"),
            "compat": _ollama("Local server", stubs.ollama.url, catalog=False),
        }
        (data_dir / "config.json").write_text(json.dumps(config, indent=2))

    return seed


def _id(name: str, text: str) -> str:
    """store.ts idOf: sha256 of the name, a NUL and the text (UTF-8)."""
    return hashlib.sha256(name.encode() + b"\0" + text.encode()).hexdigest()


GUIDE = "Patients fast for eight hours before surgery. Dressings are changed every morning."
LEGACY = ["Visitors sign the book at reception before entering a ward.", "Quiet hours run from ten at night."]
EDITIONS = [
    ("Leave policy v1.txt", "Vacation requests need three days of notice."),
    ("Leave policy v2.txt", "Vacation requests need five days of notice."),
    ("Fees 2025.md", "A consultation costs 150 SAR."),
]
PDF_PAGES = ["Clinic handbook\nFasting rules apply before surgery.", "Clinic handbook\nVisitors sign in at reception."]
LEAVING = "Night staff hand over at seven in the morning."
# What Milvus's ping waits while a reader leaves the view: well inside its 15 s timeout.
PING = "/v2/vectordb/collections/list"
PING_DELAY_S = 1.5


@dataclass
class Exchange:
    step: str
    record: dict[str, object]
    forwarded: bool
    ms: float


@dataclass
class Run:
    exchanges: list[Exchange]
    served: dict[str, int] | None
    prepared: dict[str, dict[str, object]]
    log: str
    data_dir: str = ""


def _record(response: httpx.Response) -> dict[str, object]:
    return {
        "request": f"{response.request.method} {response.request.url.raw_path.decode()}",
        "status": response.status_code,
        "headers": {name: response.headers.get(name) for name in COMPARED_HEADERS},
        "body": response.content.decode("utf-8"),
    }


def _settle(stubs: Stubs) -> None:
    """Waits until the background preparation stops sending: no call being answered and no new one for half a second."""
    last = -1
    deadline = time.monotonic() + 20
    while time.monotonic() < deadline:
        watched = (stubs.ollama, stubs.no_model, stubs.milvus)
        count = sum(len(stub.calls) for stub in watched)
        if count == last and not any(stub.active for stub in watched):
            return
        last = count
        time.sleep(0.5)


def _write_store(server: TsServer, bot: str, body: bytes | None, *, mtime: float = FIXED_MTIME) -> Path:
    folder = server.data_dir / "knowledge-base"
    folder.mkdir(exist_ok=True)
    path = folder / f"{bot}.json"
    if path.is_dir():
        path.rmdir()
    if body is None:
        path.mkdir()
    else:
        path.write_bytes(body)
        os.utime(path, (mtime, mtime))
    return path


def _steps(server: TsServer, stubs: Stubs) -> list[Exchange]:
    out: list[Exchange] = []
    with server.client() as client:

        def call(step: str, method: str, path: str, **kwargs: Any) -> httpx.Response:
            started = time.perf_counter()
            response = client.request(method, path, **kwargs)
            ms = (time.perf_counter() - started) * 1000
            forwarded = method == "GET" and KNOWLEDGE_READ.match(path) is not None
            out.append(Exchange(step, _record(response), forwarded, ms))
            return response

        def bot(name: str, instance: str, model: str = CHAT_MODEL) -> str:
            created = client.post(
                "/api/bots", json={"name": name, "modelSelection": {"instanceId": instance, "model": model}}
            )
            assert created.status_code == 201, created.text
            return cast(str, created.json()["bot"]["id"])

        atlas = bot("Atlas", "ollama-ready")
        nova = bot("Nova", "ollama-no-model")
        orion = bot("Orion", "ollama-broken")
        vega = bot("Vega", "ollama-down")
        lyra = bot("Lyra", "claude", "claude-sonnet-5")
        mira = bot("Mira", "compat")
        shade = bot("Shade", "claude", "claude-sonnet-5")
        gone = bot("Gone", "ollama-ready")
        assert client.patch(f"/api/bots/{shade}", json={"hidden": True}).status_code == 200
        assert client.delete(f"/api/bots/{gone}").status_code == 200
        origin = {"origin": server.url}
        code = client.post("/api/auth/pairing", json={"scopes": ["client"]}, headers=origin).json()["code"]
        token = client.post(
            "/api/auth/pair", json={"code": code}, headers={**origin, "user-agent": "kb-contract"}
        ).json()
        guest = {"authorization": f"Bearer {token['token']}", **origin}

        def kb(bot_id: str, rest: str = "") -> str:
            return f"/api/bots/{bot_id}/knowledge{rest}"

        # Empty Knowledge Bases, each engine's readiness.
        call("overview, nothing yet", "GET", "/api/knowledge-bases")
        for name, bot_id in [
            ("atlas", atlas),
            ("nova", nova),
            ("orion", orion),
            ("vega", vega),
            ("lyra", lyra),
            ("mira", mira),
        ]:
            call(f"{name} view, empty", "GET", kb(bot_id))
        # Files through the TypeScript routes.
        for name, text in EDITIONS:
            call(f"lyra upload {name}", "POST", kb(lyra), json={"name": name, "text": text})
            call(f"nova upload {name}", "POST", kb(nova), json={"name": name, "text": text})
            # Each upload starts a background preparation, and one still running makes the next one wait its turn.
            _settle(stubs)
        pdf = _pdf_of(PDF_PAGES)
        call("atlas pdf", "POST", kb(atlas, "/pdf"), params={"name": "Handbook.pdf"}, content=pdf,
             headers={"content-type": "application/pdf"})  # fmt: skip
        _settle(stubs)
        # Atlas's own files, written straight into the store: only the view starts their vectors.
        pdf_doc = json.loads((server.data_dir / "knowledge-base" / f"{atlas}.json").read_text())["documents"][0]
        documents = [
            {"id": _id("Ward guide v1.md", GUIDE), "name": "Ward guide v1.md", "passages": [GUIDE], "text": GUIDE},
            {"id": _id("Visitors.txt", "\n".join(LEGACY)), "name": "Visitors.txt", "passages": LEGACY},
            pdf_doc,
            {"id": _id("Ward guide v2.md", GUIDE + " Rev"), "name": "Ward guide v2.md", "passages": [GUIDE + " Rev"],
             "text": GUIDE + " Rev", "uploadedBy": "an older app"},
        ]  # fmt: skip
        _write_store(server, atlas, json.dumps({"version": 1, "documents": documents, "note": 1}).encode())
        call("atlas view, files written in place", "GET", kb(atlas))
        _settle(stubs)
        call("atlas view again", "GET", kb(atlas))
        for document in documents:
            call(f"atlas text {document['name']}", "GET", kb(atlas, f"/{document['id']}"))
        call("atlas text, unknown id", "GET", kb(atlas, "/" + "e" * 64))
        for name, text in EDITIONS:
            call(f"lyra text {name}", "GET", kb(lyra, f"/{_id(name, text)}"))
        call("lyra view, editions and a refused hosted model", "GET", kb(lyra))
        call("nova view, model not pulled", "GET", kb(nova))
        _settle(stubs)
        # A damaged file beside two older damaged copies: Node sets it aside, keeping the newest three.
        folder = server.data_dir / "knowledge-base"
        for index, at in enumerate((1_600_000_000_000, 1_650_000_000_000)):
            old = folder / f"{orion}.damaged-{at:015d}-0000000{index}.json"
            old.write_bytes(b"{ torn")
            os.utime(old, (FIXED_MTIME - 1000 * (index + 1), FIXED_MTIME - 1000 * (index + 1)))
        _write_store(server, orion, b'\xef\xbb\xbf{"version":1,"documents":[]}')
        call("orion view, a damaged file", "GET", kb(orion))
        call("orion view, set aside", "GET", kb(orion))
        _write_store(server, orion, b"{ torn again", mtime=FIXED_MTIME + 5)
        call("orion text, a damaged file", "GET", kb(orion, "/" + "e" * 64))
        call("orion view, four copies kept to three", "GET", kb(orion))
        # Newer and unreadable stores.
        _write_store(server, vega, json.dumps({"version": 3, "documents": []}).encode())
        call("vega view, newer store", "GET", kb(vega))
        call("vega text, newer store", "GET", kb(vega, "/" + "e" * 64))
        call("overview, a newer store", "GET", "/api/knowledge-bases")
        _write_store(server, vega, json.dumps({"version": 1, "off": True, "documents": []}).encode())
        _write_store(server, mira, None)
        call("mira view, a folder", "GET", kb(mira))
        call("overview, a folder", "GET", "/api/knowledge-bases")
        _write_store(server, mira, json.dumps({"version": 1, "documents": [documents[1]]}).encode())
        call("mira view, local but not Ollama", "GET", kb(mira))
        call("vega view, off", "GET", kb(vega))
        call("overview, the owner", "GET", "/api/knowledge-bases")
        # Switched off and on, through the TypeScript route.
        call("atlas off", "PUT", kb(atlas, "/enabled"), json={"enabled": False})
        call("atlas view, off", "GET", kb(atlas))
        call("overview, atlas off", "GET", "/api/knowledge-bases")
        call("atlas on", "PUT", kb(atlas, "/enabled"), json={"enabled": True})
        _settle(stubs)
        stubs.milvus.up = False
        call("atlas view, Milvus down", "GET", kb(atlas))
        _settle(stubs)
        stubs.milvus.up = True
        call("atlas view, Milvus up", "GET", kb(atlas))
        _settle(stubs)
        # A reader who leaves while the view waits on Milvus: the view goes on, as the TypeScript route does, and
        # prepares the new file's vectors (in Python mode the request stays Node's until the app answers it).
        documents.append(
            {"id": _id("Leaving.txt", LEAVING), "name": "Leaving.txt", "passages": [LEAVING], "text": LEAVING}
        )
        _write_store(server, atlas, json.dumps({"version": 1, "documents": documents}).encode())
        stubs.milvus.delays[PING] = PING_DELAY_S
        with server.client() as leaving, contextlib.suppress(httpx.ReadTimeout):
            leaving.get(kb(atlas), timeout=httpx.Timeout(20, read=PING_DELAY_S / 4))
        out.append(Exchange("atlas view, the reader left", {"request": f"GET {kb(atlas)}", "left": True}, True, 0))
        time.sleep(PING_DELAY_S)
        _settle(stubs)
        del stubs.milvus.delays[PING]
        # A damaged copy that is a link to nowhere: the view's read of the damaged copies throws in Node, and the
        # server's error handler answers 500 with its message (the run's data folder in it).
        dangling = server.data_dir / "knowledge-base" / f"{atlas}.damaged-000000000000001-00000000.json"
        dangling.symlink_to(server.data_dir / "nowhere")
        call("atlas view, a damaged copy that links nowhere", "GET", kb(atlas))
        dangling.unlink()
        # Hidden and missing agents.
        call("shade view, hidden", "GET", kb(shade))
        call("gone view, deleted", "GET", kb(gone))
        call("gone text, deleted", "GET", kb(gone, "/" + "e" * 64))
        call("no such agent", "GET", kb("b-nobody"))
        # A paired client device.
        call("guest overview", "GET", "/api/knowledge-bases", headers=guest)
        call("guest atlas view", "GET", kb(atlas), headers=guest)
        call("guest lyra text", "GET", kb(lyra, f"/{_id(*EDITIONS[0])}"), headers=guest)
        call("guest shade view", "GET", kb(shade), headers=guest)
        # Kept by the TypeScript handler in both modes.
        call("HEAD view", "HEAD", kb(atlas))
        call("original", "GET", kb(atlas, f"/{pdf_doc['id']}/original"), params={"revision": pdf_doc["revision"]})
        call("ask path read", "GET", kb(atlas, "/ask"))
        call("upper-case id", "GET", kb(atlas, "/" + "E" * 64))
        call("encoded id", "GET", "/api/bots/b%2Dx/knowledge")
        call("foreign origin", "GET", kb(atlas), headers={"origin": "https://outside.example"})
        call("bad bearer", "GET", "/api/knowledge-bases", headers={"authorization": "Bearer omb_sess_not-a-session"})
        _settle(stubs)
    return out


def _run(node: str, stubs: Stubs, *, python: bool, python_bin: str | None = None) -> Run:
    for stub in stubs.all():
        stub.reset()
    env = {"OMB_MILVUS_URL": stubs.milvus.url}
    if python:
        env |= {
            "OMB_PYTHON_APP": "1",
            "OMB_PYTHON_ROUTES": "knowledge-read",
            "OMB_PYTHON_BIN": python_bin or sys.executable,
            "OMB_PYTHON_APP_DIR": str(APP_DIR),
        }
    server = launch(node, env, seed=_seeder(stubs))
    try:
        if python and python_bin is None:
            _wait_for_python(server)
        exchanges = _steps(server, stubs)
        served = None
        if python and python_bin is None:
            with server.client() as client:
                served = client.get("/api/python/health").json()["served"]
        prepared = {stub.kind: stub.prepared() for stub in (stubs.ollama, stubs.no_model, stubs.milvus)}
        return Run(exchanges, served, prepared, server.log_tail(400_000), str(server.data_dir))
    finally:
        server.stop()
        server.remove()


def _normalized(run: Run) -> list[dict[str, object]]:
    normalizer = Normalizer(run.data_dir or None)
    return [
        {"step": exchange.step, **cast(dict[str, object], normalizer.value(exchange.record))}
        for exchange in run.exchanges
    ]


def _reached(exchange: Exchange) -> bool:
    """The request reached the route (which marks every answer private), or its reader left while it ran."""
    if exchange.record.get("left") is True:
        return True
    return cast(dict[str, object], exchange.record["headers"]).get("cache-control") == "private, no-store"


def _p95(values: list[float]) -> float:
    ordered = sorted(values)
    return ordered[min(len(ordered) - 1, round(0.95 * (len(ordered) - 1)))]


@pytest.fixture(scope="module")
def runs(node: str, stubs: Stubs) -> tuple[Run, Run]:
    return _run(node, stubs, python=False), _run(node, stubs, python=True)


def test_every_knowledge_read_answers_alike_in_both_runtimes(runs: tuple[Run, Run]) -> None:
    ts, py = runs
    left, right = _normalized(ts), _normalized(py)
    for index, (expected, answered) in enumerate(zip(left, right, strict=True)):
        assert answered == expected, f"step {index} ({expected['step']}) answered differently in Python mode"
    by_step = {exchange.step: exchange.record for exchange in ts.exchanges if "status" in exchange.record}
    views = [
        json.loads(str(record["body"]))
        for step, record in by_step.items()
        if "view" in step and record["status"] == 200
    ]
    reasons = Counter(
        f"{part}:{view['readiness'][part].get('reason', 'ready')}"
        for view in views
        if "readiness" in view
        for part in ("answers", "meaning")
    )
    assert set(reasons) == {
        "answers:ready", "answers:model-not-allowed", "meaning:ready", "meaning:not-local-ollama",
        "meaning:ollama-not-running", "meaning:model-not-pulled", "meaning:unreachable",
    }, reasons  # fmt: skip
    statuses = Counter(int(cast(int, by_step[step]["status"])) for step in by_step)
    assert statuses[409] >= 3 and statuses[503] >= 2 and statuses[403] >= 1 and statuses[404] >= 4, statuses
    thrown = by_step["atlas view, a damaged copy that links nowhere"]
    assert thrown["status"] == 500 and json.loads(str(thrown["body"]))["error"].startswith("ENOENT: "), thrown
    orion = json.loads(str(by_step["orion view, four copies kept to three"]["body"]))
    assert orion["damaged"]["copies"] == 3, orion
    lyra = json.loads(str(by_step["lyra view, editions and a refused hosted model"]["body"]))
    assert [document.get("supersededBy") for document in lyra["documents"]] == ["Leave policy v2.txt", None, None]
    assert lyra["model"]["allowed"] is False
    atlas = json.loads(str(by_step["atlas view again"]["body"]))
    assert [document.get("editable", False) for document in atlas["documents"]] == [True, False, False, True]
    assert atlas["documents"][0].get("supersededBy") == "Ward guide v2.md"
    # Every forwarded read the gates let through reached the route, which marks it private, refusals included.
    gated = {exchange.step for exchange in ts.exchanges if exchange.forwarded and not _reached(exchange)}
    assert gated == {"foreign origin", "bad bearer"}, gated


def test_python_answered_and_node_prepared_the_same_vectors(runs: tuple[Run, Run]) -> None:
    ts, py = runs
    assert py.prepared == ts.prepared, "the stubs were sent different embeddings in Python mode"
    # The PDF's upload, the view of the files written in place, and the view its reader left; Nova's three uploads and
    # its view (its Ollama has no embedding model, so each try embeds everything again); Milvus kept Atlas's three.
    counts = {kind: (prepared["embeds"], prepared["upserts"]) for kind, prepared in ts.prepared.items()}
    assert counts == {"ollama": (3, 0), "no-model": (4, 0), "milvus": (0, 3)}, counts
    assert json.dumps([LEAVING]) in cast(list[str], ts.prepared["ollama"]["embedded"]), (
        "the view its reader left still prepared the new file's vectors"
    )
    assert any("Quiet hours" in embedded for embedded in cast(list[str], ts.prepared["ollama"]["embedded"])), (
        "the files written in place were embedded: only the view prepares them"
    )
    assert py.served is not None
    expected = sum(1 for exchange in py.exchanges if exchange.forwarded and _reached(exchange))
    assert _forwarded_count(py.served) == expected, (py.served, expected)
    assert "the Knowledge Base of agent" in ts.log and "the Knowledge Base of agent" in py.log, (
        "Node set the file aside"
    )
    assert (
        ts.log.count("knowledge: store unavailable EISDIR") == py.log.count("knowledge: store unavailable EISDIR") > 0
    )
    forwarded = [index for index, exchange in enumerate(py.exchanges) if exchange.forwarded]
    timings = {
        "ts_p95_ms": round(_p95([ts.exchanges[index].ms for index in forwarded]), 1),
        "py_p95_ms": round(_p95([py.exchanges[index].ms for index in forwarded]), 1),
        "forwarded": len(forwarded),
    }
    print(f"knowledge-read timings: {json.dumps(timings)}")


def test_node_answers_as_before_while_the_python_app_is_down(node: str, stubs: Stubs, runs: tuple[Run, Run]) -> None:
    ts, _ = runs
    down = _run(node, stubs, python=True, python_bin="/nonexistent/python3")
    for index, (expected, answered) in enumerate(zip(_normalized(ts), _normalized(down), strict=True)):
        assert answered == expected, f"step {index} ({expected['step']}) answered differently with the app down"
    assert down.prepared == ts.prepared


def _python_env(stubs: Stubs) -> dict[str, str]:
    return {
        "OMB_MILVUS_URL": stubs.milvus.url,
        "OMB_PYTHON_APP": "1",
        "OMB_PYTHON_ROUTES": "knowledge-read",
        "OMB_PYTHON_BIN": sys.executable,
        "OMB_PYTHON_APP_DIR": str(APP_DIR),
    }


def _health(client: httpx.Client) -> tuple[int, int | None]:
    response = client.get("/api/python/health")
    pid = response.json().get("pid") if response.status_code == 200 else None
    return response.status_code, pid if isinstance(pid, int) else None


BAD_REPLY = {"error": "The Python app sent a reply the server could not read."}


def test_a_crash_mid_request_is_answered_privately_and_node_answers_until_the_app_is_back(
    node: str, stubs: Stubs
) -> None:
    """The Python app killed while it answers a view: Node answers 502 itself, private as the route's answers are. Until
    a new app is ready Node's own route answers the same view, and then the new app does. With the host socket gone the
    app fails the request (500, private) rather than guess what Node would have said."""
    for stub in stubs.all():
        stub.reset()
    server = launch(node, _python_env(stubs), seed=_seeder(stubs))
    try:
        _wait_for_python(server)
        with server.client() as client:
            created = client.post(
                "/api/bots",
                json={"name": "Atlas", "modelSelection": {"instanceId": "ollama-ready", "model": CHAT_MODEL}},
            )
            atlas = cast(str, created.json()["bot"]["id"])
            path = f"/api/bots/{atlas}/knowledge"
            name, text = EDITIONS[0]
            assert client.post(path, json={"name": name, "text": text}).status_code == 200
            _settle(stubs)
            baseline = _record(client.get(path))
            assert baseline["status"] == 200 and '"meaning":{"ready":true' in str(baseline["body"]), baseline
            _, first = _health(client)
            assert first is not None
            # The view waits on Milvus's ping while the app is killed.
            stubs.milvus.delays[PING] = PING_DELAY_S
            answers: list[httpx.Response] = []

            def ask() -> None:
                with server.client() as own:
                    answers.append(own.get(path))

            asking = threading.Thread(target=ask)
            asking.start()
            time.sleep(PING_DELAY_S / 3)
            os.kill(first, signal.SIGKILL)
            asking.join(20)
            del stubs.milvus.delays[PING]
            crashed = answers[0]
            assert (crashed.status_code, crashed.json(), crashed.headers.get("cache-control")) == (
                502,
                BAD_REPLY,
                "private, no-store",
            )
            # Until a new app is ready, Node's own route answers: the same view, byte for byte.
            fallbacks = 0
            deadline = time.monotonic() + 30
            while time.monotonic() < deadline:
                status, pid = _health(client)
                if status == 200 and pid not in (None, first):
                    break
                assert _record(client.get(path)) == baseline
                fallbacks += 1
                time.sleep(0.1)
            assert fallbacks > 0, "Node answered while the app was restarting"
            served = cast(dict[str, int], client.get("/api/python/health").json()["served"])
            assert _record(client.get(path)) == baseline
            after = cast(dict[str, int], client.get("/api/python/health").json()["served"])
            assert _forwarded_count(after) == _forwarded_count(served) + 1, "the new app answered"
            # The host socket gone: the app cannot ask its questions, and fails the request rather than guess. Its
            # kept-alive connection to the socket closes first (Node's 5 s keep-alive).
            (server.data_dir / "python-app" / "host.sock").unlink()
            time.sleep(6)
            for asked, question in ((path, "/v1/kb-facts"), ("/api/knowledge-bases", "/v1/kb-bots")):
                failed = client.get(asked)
                assert (failed.status_code, failed.json(), failed.headers.get("cache-control")) == (
                    500,
                    {"error": "The Knowledge Base request could not be completed."},
                    "private, no-store",
                ), asked
                # Why is in the server's log alone.
                assert f"the server did not answer {question}" in server.log_tail(20_000), asked
    finally:
        server.stop()
        server.remove()


# A Team Cloud (OMB_CLOUD_ROLE=team), paired as the Admin pairs it: a signed one-time code naming the member, redeemed
# at /api/auth/pair (devops/scripts/agent-app/testing/cloud-send-fixture.ts). There an agent's access settings give each
# member their level on it, which the Knowledge Base's rights follow, and the reader's bots are narrowed for members.
TEAM = {"id": "team-kb-1", "name": "Ward"}
CLOUD_HOST = "omb-t-5e6d7c8b9a0f.fly.dev"
EDGE = {
    "host": CLOUD_HOST,
    "x-forwarded-for": "203.0.113.9",
    "x-forwarded-proto": "https",
    "origin": f"https://{CLOUD_HOST}",
}
OWNER = "olive@ward.test"
MEMBER = "ada@ward.test"


def _team_env(secret: str) -> dict[str, str]:
    return {
        "OMB_CLOUD_ROLE": "team",
        "OMB_CLOUD_TEAM_ID": TEAM["id"],
        "OMB_CLOUD_TEAM_NAME": TEAM["name"],
        "OMB_CLOUD_MACHINE_ID": "0d9e8f7a-6b5c-4d3e-9f8a-7b6c5d4e3f2a",
        "OMB_CLOUD_ADMIN_URL": "https://cloud.example.test",
        "OMB_CLOUD_BOOTSTRAP_SECRET": secret,
        "OMB_PUBLIC_URL": f"https://{CLOUD_HOST}",
    }


def _b64url(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode("ascii")


def _pairing_signature(secret: str, timestamp: str, nonce: str, body: bytes) -> str:
    """cloud-home.ts cloudPairingSignature."""
    digest = _b64url(hashlib.sha256(body).digest())
    signed = f"v1\n{timestamp}\n{nonce}\nPOST\n/api/cloud/pairing\n{digest}".encode()
    return _b64url(hmac.new(secret.encode(), signed, hashlib.sha256).digest())


def _pair(client: httpx.Client, secret: str, email: str, role: str) -> dict[str, str]:
    """A member's bearer, as the Admin pairs them; the headers each of their requests carries through the edge."""
    body = json.dumps(
        {"label": "kb-contract", "ttlSeconds": 300, "team": TEAM, "member": {"email": email, "role": role}}
    )
    timestamp, nonce = str(int(time.time())), secrets.token_urlsafe(16)
    signature = _pairing_signature(secret, timestamp, nonce, body.encode())
    minted = client.post(
        "/api/cloud/pairing",
        content=body,
        headers={
            **EDGE, "content-type": "application/json", "x-omb-cloud-timestamp": timestamp,
            "x-omb-cloud-nonce": nonce, "x-omb-cloud-signature": f"v1={signature}",
        },
    )  # fmt: skip
    assert minted.status_code == 200, minted.text
    paired = client.post("/api/auth/pair", json={"code": minted.json()["code"]}, headers=EDGE)
    assert paired.status_code == 200, paired.text
    return {**EDGE, "authorization": f"Bearer {paired.json()['token']}"}


def _member_steps(server: TsServer, stubs: Stubs, secret: str, owner: dict[str, str]) -> list[Exchange]:
    out: list[Exchange] = []
    with server.client() as client:

        def call(step: str, path: str, headers: dict[str, str]) -> None:
            response = client.get(path, headers=headers)
            out.append(Exchange(step, _record(response), KNOWLEDGE_READ.match(path) is not None, 0))

        ada = _pair(client, secret, MEMBER, "member")
        # A new Team Cloud's Chief gets a name at random: fixed here, so both runs list the same overview.
        bots = client.get("/api/bots?messages=0", headers=owner).json()["bots"]
        chief = next(bot for bot in bots if bot.get("chiefOfStaff"))
        assert client.patch(f"/api/bots/{chief['id']}", json={"name": "Seedling"}, headers=owner).status_code == 200

        def bot(name: str, instance: str, model: str, level: str) -> str:
            selection = {"instanceId": instance, "model": model}
            created = client.post("/api/bots", json={"name": name, "modelSelection": selection}, headers=owner)
            assert created.status_code == 201, created.text
            bot_id = cast(str, created.json()["bot"]["id"])
            share(bot_id, level)
            for edition, text in EDITIONS[:2]:
                uploaded = client.post(
                    f"/api/bots/{bot_id}/knowledge", json={"name": edition, "text": text}, headers=owner
                )
                assert uploaded.status_code == 200, uploaded.text
                # One preparation per agent at a time: the next upload's would be skipped while this one runs.
                _settle(stubs)
            return bot_id

        def share(bot_id: str, level: str) -> None:
            people = {} if level == "none" else {MEMBER: level}
            shared = client.put(
                f"/api/bots/{bot_id}/access", json={"everyone": "none", "people": people}, headers=owner
            )
            assert shared.status_code == 200, shared.text

        chat = bot("Ward chat", "ollama-ready", CHAT_MODEL, "chat")
        edit = bot("Ward edit", "claude", "claude-sonnet-5", "edit")
        view = bot("Ward view", "claude", "claude-sonnet-5", "view")
        private = bot("Ward private", "claude", "claude-sonnet-5", "none")
        first = _id(*EDITIONS[0])
        # A file written straight into the chat agent's store: only a view prepares its vectors, the member's here.
        stored = json.loads((server.data_dir / "knowledge-base" / f"{chat}.json").read_text())
        stored["documents"].append({"id": _id("Leaving.txt", LEAVING), "name": "Leaving.txt", "passages": [LEAVING]})
        _write_store(server, chat, json.dumps(stored).encode())

        def kb(bot_id: str, rest: str = "") -> str:
            return f"/api/bots/{bot_id}/knowledge{rest}"

        call("member overview", "/api/knowledge-bases", ada)
        for name, bot_id in (("chat", chat), ("edit", edit), ("view", view), ("private", private)):
            call(f"member {name} view", kb(bot_id), ada)
            call(f"member {name} text", kb(bot_id, f"/{first}"), ada)
        call("member, no such agent", kb("b-nobody"), ada)
        _settle(stubs)
        call("owner overview", "/api/knowledge-bases", owner)
        call("owner private view", kb(private), owner)
        call("owner chat view", kb(chat), owner)
        _settle(stubs)
        # The owner changes the agents' access: Ada loses the chat agent, and may only view the one she edited.
        share(chat, "none")
        share(edit, "view")
        call("member overview, access changed", "/api/knowledge-bases", ada)
        call("member chat view, access taken away", kb(chat), ada)
        call("member edit view, made view only", kb(edit), ada)
        call("member edit text, made view only", kb(edit, f"/{first}"), ada)
        _settle(stubs)
    return out


def _member_run(node: str, stubs: Stubs, *, python: bool) -> Run:
    for stub in stubs.all():
        stub.reset()
    secret = secrets.token_urlsafe(32)
    env = {**_team_env(secret), **(_python_env(stubs) if python else {"OMB_MILVUS_URL": stubs.milvus.url})}
    server = launch(node, env, seed=_seeder(stubs))
    try:
        with server.client() as client:
            owner = _pair(client, secret, OWNER, "owner")
            # A Cloud home's loopback reaches only its health without a session: the owner asks the app's.
            deadline = time.monotonic() + 30
            while python and client.get("/api/python/health", headers=owner).status_code != 200:
                assert time.monotonic() < deadline, f"the Python app did not start:\n{server.log_tail()}"
                time.sleep(0.1)
        exchanges = _member_steps(server, stubs, secret, owner)
        served = None
        if python:
            with server.client() as client:
                served = client.get("/api/python/health", headers=owner).json()["served"]
        prepared = {stub.kind: stub.prepared() for stub in (stubs.ollama, stubs.no_model, stubs.milvus)}
        return Run(exchanges, served, prepared, server.log_tail(400_000), str(server.data_dir))
    finally:
        server.stop()
        server.remove()


def test_a_team_members_reads_follow_the_agents_access_alike_in_both_runtimes(node: str, stubs: Stubs) -> None:
    ts = _member_run(node, stubs, python=False)
    py = _member_run(node, stubs, python=True)
    for index, (expected, answered) in enumerate(zip(_normalized(ts), _normalized(py), strict=True)):
        assert answered == expected, f"step {index} ({expected['step']}) answered differently in Python mode"
    assert py.prepared == ts.prepared
    by_step = {exchange.step: exchange.record for exchange in ts.exchanges}

    def body(step: str) -> dict[str, Any]:
        return cast(dict[str, Any], json.loads(str(by_step[step]["body"])))

    # The access settings decide: chat asks, edit edits, view sees nothing of the files, none is not there at all.
    assert {key: body("member chat view")[key] for key in ("canEdit", "canAsk", "canSwitch")} == {
        "canEdit": False, "canAsk": True, "canSwitch": False,
    }  # fmt: skip
    assert [document.get("editable") for document in body("member edit view")["documents"]] == [True, True]
    assert body("member view view")["documents"] == [] and "readiness" not in body("member view view")
    assert [row["name"] for row in body("member overview")["knowledgeBases"]] == ["Ward edit"]
    statuses = {step: record["status"] for step, record in by_step.items()}
    assert statuses["member edit text"] == 200 and statuses["member chat text"] == 403
    assert statuses["member view text"] == 403 and statuses["member edit text, made view only"] == 403
    for step in (
        "member private view",
        "member private text",
        "member, no such agent",
        "member chat view, access taken away",
    ):
        assert (statuses[step], body(step)) == (404, {"error": "no such bot"}), step
        # The visibility gate answered, before any route could.
        assert cast(dict[str, Any], by_step[step]["headers"])["cache-control"] is None, step
    assert body("member overview, access changed")["knowledgeBases"] == []
    assert body("owner private view")["documents"] and body("owner chat view")["canEdit"] is True
    # The two uploads, and the member's chat view of the file written in place (only the chat agent runs on Ollama).
    assert ts.prepared["ollama"]["embeds"] == 3, ts.prepared
    assert json.dumps([LEAVING]) in cast(list[str], ts.prepared["ollama"]["embedded"]), ts.prepared
    assert py.served is not None
    expected = sum(1 for exchange in py.exchanges if exchange.forwarded and _reached(exchange))
    assert _forwarded_count(py.served) == expected, (py.served, expected)
