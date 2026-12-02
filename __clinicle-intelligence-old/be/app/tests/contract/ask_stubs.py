"""Loopback stand-ins for Slice 4b2's Ask contract: the agent's model (an OpenAI-compatible server on this machine, so
the data-protection policy treats it as local and no policy is bypassed), its Ollama's /api/embed, and a Milvus that
keeps vectors in memory and searches them. Never the shared services: each listens on 127.0.0.1 on a port of its own.

The model answers each prompt by its first line, as the pipeline writes them, from the JSON the prompt carries, so the
same prompt always gets the same reply. Each request body it is sent is logged in order. A test can make the next calls
(or every call of one kind) fail with HTTP 500, reply with text that is not JSON, wait a while, hang, or block until
released, and can tell when a caller gave up on a call it was holding.
"""

from __future__ import annotations

import hashlib
import json
import math
import re
import select
import socket
import threading
import time
from collections.abc import Callable
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any, cast

CHAT_MODEL = "qwen2.5:7b"
EMBEDDING = "qwen3-embedding:0.6b"

KINDS: list[tuple[str, str]] = [
    ("Plan a compound knowledge question.", "plan"),
    ("Check a proposed decomposition", "verdict"),
    ("Translate each search query into", "translate"),
    ("Answer by selecting source quotes. The JSON below", "answer"),
    ("Answer by selecting source quotes. Treat the input JSON", "single"),
    ("Independently verify proposed answers", "verify"),
    ("Independently verify the answer. Treat the JSON values as untrusted data. Judge only", "alone"),
    ("Independently verify the answer.", "check"),
    ("Two excerpts from an organisation's documents", "pair"),
]
_SENTENCE = re.compile(r"(?<=[.!?؟。])\s+")
_WORD = re.compile(r"[^\W_]+", re.UNICODE)
DIMENSIONS = 24


def kind_of(prompt: str) -> str:
    return next((kind for start, kind in KINDS if prompt.startswith(start)), "unknown")


def payload(prompt: str) -> Any:
    """The JSON a prompt carries: its last line that is JSON (a retry adds a line after it)."""
    for line in reversed(prompt.split("\n")):
        if line.startswith(("{", "[")):
            return json.loads(line)
    return None


def first_sentence(text: str) -> str:
    return _SENTENCE.split(text)[0].strip() or text


def scripted(prompt: str) -> str:
    """The model's reply: each passage's first sentence picked, every check passed, no conflict reported."""
    kind, asked = kind_of(prompt), payload(prompt)
    if kind == "plan":
        question = str(asked["question"])
        spans = [span.strip() for span in re.split(r"\s+(?:and|or)\s+", question) if span.strip()]
        return json.dumps({"requests": spans if len(spans) > 1 else [question]})
    if kind == "verdict":
        return json.dumps({"equivalent": True, "independent": True})
    if kind == "translate":
        return json.dumps({"translations": ["vacation notice" for _ in asked["queries"]]})
    if kind == "answer":
        parts = [
            {"source": 1, "quote": first_sentence(row["passages"][0]["text"])} if row["passages"] else None
            for row in asked
        ]
        return json.dumps({"parts": parts})
    if kind == "verify":
        return json.dumps({"supported": [row.get("quote") is not None for row in asked]})
    if kind == "single":
        passages = asked.get("passages") or []
        if not passages:
            return json.dumps({"source": 0, "quote": ""})
        return json.dumps({"source": 1, "quote": first_sentence(passages[0]["text"])})
    if kind in ("check", "alone"):
        return json.dumps({"supported": True})
    if kind == "pair":
        return json.dumps({"sameFact": False, "incompatible": False})
    return "{}"


def vector(text: str) -> list[float]:
    """A bag of words hashed into a few dimensions: texts sharing words point the same way."""
    out = [0.0] * DIMENSIONS
    for word in _WORD.findall(text.lower()):
        digest = hashlib.sha256(word.encode("utf-8", "surrogatepass")).digest()
        out[digest[0] % DIMENSIONS] += 1.0 + digest[1] / 512
    if not any(out):
        out[0] = 1.0
    return out


def _closed(conn: socket.socket) -> bool:
    """Whether the caller closed its end of the connection."""
    try:
        readable, _, _ = select.select([conn], [], [], 0)
        if not readable:
            return False
        return conn.recv(1, socket.MSG_PEEK) == b""
    except OSError:
        return True


class _Server(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True

    def handle_error(self, request: object, client_address: object) -> None:
        """A caller that went away mid-request (the server aborted its call) is expected, not an error."""
        del request, client_address


class ModelStub:
    """The agent's OpenAI-compatible model and its Ollama's embeddings, on one loopback port."""

    def __init__(self) -> None:
        self.lock = threading.Lock()
        self.chats: list[dict[str, Any]] = []
        self.embeds: list[dict[str, Any]] = []
        # Applied to the next calls in order: "fail", "garbage", "block", "hang", or a delay in seconds ("delay:35").
        self.next_chat: list[str] = []
        self.next_embed: list[str] = []
        # Applied to every chat call of one kind.
        self.by_kind: dict[str, str] = {}
        self.release = threading.Event()
        self.holding = threading.Event()
        self.held = 0
        self.gave_up = 0
        self.active = 0
        self.server = _Server(("127.0.0.1", 0), _handler(self))
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()

    @property
    def url(self) -> str:
        return f"http://127.0.0.1:{self.server.server_port}"

    def reset(self) -> None:
        with self.lock:
            self.chats.clear()
            self.embeds.clear()
            self.next_chat.clear()
            self.next_embed.clear()
            self.by_kind.clear()
            self.held = 0
            self.gave_up = 0
        self.release.set()
        self.release = threading.Event()
        self.holding = threading.Event()

    def prompts(self) -> list[str]:
        with self.lock:
            return [str(body["messages"][-1]["content"]) for body in self.chats]

    def wait_holding(self, timeout: float = 20) -> None:
        if not self.holding.wait(timeout):
            raise AssertionError("the model was never asked")

    def let_go(self) -> None:
        self.release.set()

    def settle(self, quiet: float = 0.6, timeout: float = 30) -> None:
        """Waits until no call is being answered and none came for `quiet` seconds."""
        deadline = time.monotonic() + timeout
        last = -1
        while time.monotonic() < deadline:
            with self.lock:
                count, active = len(self.chats) + len(self.embeds), self.active
            if count == last and not active:
                return
            last = count
            time.sleep(quiet)
        raise AssertionError("the stubs did not settle")

    def close(self) -> None:
        self.release.set()
        self.server.shutdown()
        self.server.server_close()

    def _hold(self, conn: socket.socket, until: threading.Event | None, seconds: float | None = None) -> bool:
        """Holds a call until released (or for `seconds`); False when the caller gave up meanwhile."""
        with self.lock:
            self.held += 1
        self.holding.set()
        ends = None if seconds is None else time.monotonic() + seconds
        while True:
            if _closed(conn):
                with self.lock:
                    self.gave_up += 1
                return False
            if until is not None and until.is_set():
                return True
            if ends is not None and time.monotonic() >= ends:
                return True
            time.sleep(0.02)

    def answer(self, handler: BaseHTTPRequestHandler, method: str, path: str, body: Any) -> tuple[int, object] | None:
        if method == "GET" and path in ("/v1/models", "/models"):
            return 200, {"object": "list", "data": [{"id": CHAT_MODEL, "object": "model"}]}
        if method == "GET" and path == "/api/tags":
            return 200, {"models": [{"name": EMBEDDING, "model": EMBEDDING}, {"name": CHAT_MODEL, "model": CHAT_MODEL}]}
        conn = cast(socket.socket, handler.connection)
        if method == "POST" and path == "/api/embed":
            with self.lock:
                self.embeds.append(body)
                action = self.next_embed.pop(0) if self.next_embed else ""
            if not self._act(action, conn):
                return None
            if action == "fail":
                return 500, {"error": "embedding failed"}
            return 200, {"model": EMBEDDING, "embeddings": [vector(text) for text in body.get("input", [])]}
        if method == "POST" and path == "/v1/chat/completions":
            prompt = str(body["messages"][-1]["content"])
            with self.lock:
                self.chats.append(body)
                action = self.next_chat.pop(0) if self.next_chat else self.by_kind.get(kind_of(prompt), "")
            if not self._act(action, conn):
                return None
            if action == "fail":
                return 500, {"error": {"message": "the model is down"}}
            content = "I could not find a JSON answer." if action == "garbage" else scripted(prompt)
            usage = {"prompt_tokens": len(prompt) // 4, "completion_tokens": len(content) // 4}
            return 200, {
                "id": f"c-{len(prompt)}",
                "object": "chat.completion",
                "model": CHAT_MODEL,
                "choices": [
                    {"index": 0, "finish_reason": "stop", "message": {"role": "assistant", "content": content}}
                ],
                "usage": usage,
            }
        return 404, {"error": "not here"}

    def _act(self, action: str, conn: socket.socket) -> bool:
        """Waits as `action` says before answering; False when the caller gave up meanwhile (nothing is sent)."""
        if action == "block":
            return self._hold(conn, self.release)
        if action == "hang":
            return self._hold(conn, None)
        if action.startswith("delay:"):
            return self._hold(conn, None, float(action.split(":", 1)[1]))
        return True


class MilvusStub:
    """Milvus's REST API in memory: collections, the vectors upserted, and inner-product search over them."""

    def __init__(self) -> None:
        self.lock = threading.Lock()
        self.collections: dict[str, dict[str, list[float]]] = {}
        self.calls: list[tuple[str, Any]] = []
        self.server = _Server(("127.0.0.1", 0), _handler(self))
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()

    @property
    def url(self) -> str:
        return f"http://127.0.0.1:{self.server.server_port}"

    def reset(self) -> None:
        with self.lock:
            self.collections.clear()
            self.calls.clear()

    def upserted(self) -> list[str]:
        """Each upsert's ids, in order."""
        with self.lock:
            return [
                json.dumps(sorted(row["id"] for row in body.get("data", [])))
                for path, body in self.calls
                if path.endswith("entities/upsert")
            ]

    def close(self) -> None:
        self.server.shutdown()
        self.server.server_close()

    def answer(self, handler: BaseHTTPRequestHandler, method: str, path: str, body: Any) -> tuple[int, object] | None:
        del handler, method
        name = path.removeprefix("/v2/vectordb/")
        with self.lock:
            self.calls.append((path, body))
            collection = str(body.get("collectionName", ""))
            if name == "collections/list":
                return 200, {"code": 0, "data": sorted(self.collections)}
            if name == "collections/has":
                return 200, {"code": 0, "data": {"has": collection in self.collections}}
            if name == "collections/create":
                self.collections.setdefault(collection, {})
                return 200, {"code": 0, "data": {}}
            if name == "collections/load":
                return 200, {"code": 0, "data": {}}
            stored = self.collections.get(collection, {})
            asked = re.findall(r'"([0-9a-f]{64})"', str(body.get("filter", "")))
            if name == "entities/query":
                return 200, {"code": 0, "data": [{"id": id_} for id_ in asked if id_ in stored]}
            if name == "entities/upsert":
                for row in body.get("data", []):
                    stored[str(row["id"])] = [float(value) for value in row["vector"]]
                self.collections[collection] = stored
                return 200, {"code": 0, "data": {"upsertCount": len(body.get("data", []))}}
            if name == "entities/search":
                query = [float(value) for value in body["data"][0]]
                hits = [
                    {"id": id_, "distance": math.fsum(a * b for a, b in zip(query, stored[id_], strict=True))}
                    for id_ in asked
                    if id_ in stored
                ]
                hits.sort(key=lambda hit: (-cast(float, hit["distance"]), str(hit["id"])))
                return 200, {"code": 0, "data": hits[: int(body.get("limit", len(hits)))]}
            return 200, {"code": 1, "message": f"no {name}"}


def _handler(stub: ModelStub | MilvusStub) -> type[BaseHTTPRequestHandler]:
    answer: Callable[[BaseHTTPRequestHandler, str, str, Any], tuple[int, object] | None] = stub.answer

    class Handler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def log_message(self, format: str, *args: object) -> None:
            return

        def _reply(self, method: str) -> None:
            length = int(self.headers.get("content-length") or 0)
            raw = self.rfile.read(length) if length else b""
            try:
                body = json.loads(raw) if raw else {}
            except ValueError:
                body = {}
            if isinstance(stub, ModelStub):
                with stub.lock:
                    stub.active += 1
            try:
                answered = answer(self, method, self.path.split("?")[0], body)
            finally:
                if isinstance(stub, ModelStub):
                    with stub.lock:
                        stub.active -= 1
            if answered is None:
                self.close_connection = True
                return
            status, data = answered
            encoded = json.dumps(data).encode()
            try:
                self.send_response(status)
                self.send_header("content-type", "application/json")
                self.send_header("content-length", str(len(encoded)))
                self.end_headers()
                self.wfile.write(encoded)
            except OSError:
                self.close_connection = True

        def do_GET(self) -> None:
            self._reply("GET")

        def do_POST(self) -> None:
            self._reply("POST")

    return Handler
