"""Stub engines for the soak: a local model server (Ollama's tags and embeddings plus an OpenAI-compatible chat
endpoint with a scripted model) and a Milvus that keeps vectors in memory and searches them.

Both listen on 127.0.0.1 on a free port and never call anything. The scripted model answers by the prompt's kind, the
way tests/contract/answer_shadow_driver.ts's `scripted` does: a digest of the prompt decides the small choices, so the
same prompt always gets the same reply (the baseline run and the all-on run see the same model). An agent turn (a
request with tools) is answered with plain text, or, when the person's line asks for a schedule preview, with one
call to the `trigger` tool, so the server builds a routine request card with its "Next 3 runs" preview.
"""

from __future__ import annotations

import contextlib
import hashlib
import json
import math
import re
import threading
import time
from collections import Counter
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any, cast

EMBEDDING = "qwen3-embedding:0.6b"
CHAT_MODEL = "qwen2.5:7b"
DIMENSION = 16
# What the person writes when the turn should call the trigger tool (the soak's own marker, never product text).
PREVIEW_MARK = "[soak:preview]"
PREVIEW_SCHEDULES: list[dict[str, object]] = [
    {"type": "cron", "expression": "0 9 1 * *", "timeZone": "Asia/Kolkata"},
    {"type": "cron", "expression": "30 7 * * MON#2", "timeZone": "America/New_York"},
    {"type": "cron", "expression": "0 18 L * *", "timeZone": "Europe/London"},
    {"type": "cron", "expression": "*/15 8-17 * * 1-5", "timeZone": "Asia/Riyadh"},
    {"type": "daily", "time": "08:15"},
    {"type": "interval", "every_minutes": 45},
]

KB_KINDS: list[tuple[str, str]] = [
    ("Plan a compound knowledge question.", "plan"),
    ("Check a proposed decomposition", "verdict"),
    ("Translate each search query into", "translate"),
    ("Answer by selecting source quotes. The JSON below", "answer"),
    ("Answer by selecting source quotes. Treat the input JSON", "single"),
    ("Independently verify proposed answers", "verify"),
    ("Independently verify the answer. Treat the JSON values as untrusted data. Judge only", "alone"),
    ("Independently verify the answer.", "check"),
    ("Two excerpts from an organisation's documents", "pair"),
    ("Pick the specialist whose description covers", "route"),
]
_SENTENCE = re.compile(r"(?<=[.!?؟。])\s+")
_WORD = re.compile(r"[a-z]{4,}")


def _payload(prompt: str) -> Any:
    """The JSON a prompt carries: its last line that is JSON (a retry adds a line after it)."""
    for line in reversed(prompt.split("\n")):
        if line.startswith(("{", "[")):
            with contextlib.suppress(ValueError):
                return json.loads(line)
    return None


def _first(text: str) -> str:
    return _SENTENCE.split(text)[0].strip() or text


def vector(text: str) -> list[float]:
    digest = hashlib.sha256(text.encode("utf-8", "surrogatepass")).digest()
    return [(byte - 128) / 128 for byte in digest[:DIMENSION]]


def scripted_reply(prompt: str) -> str:
    """The model's reply to one text prompt (the server's generateText), by the prompt's kind."""
    kind = next((name for start, name in KB_KINDS if prompt.startswith(start)), "unknown")
    roll = hashlib.sha256(prompt.encode("utf-8", "surrogatepass")).digest()[0] / 256
    asked = _payload(prompt)
    if kind == "route":
        fields = cast(dict[str, Any], asked or {})
        question = set(_WORD.findall(str(fields.get("question", "")).lower()))
        best, pick = 0, 0
        for entry in cast(list[dict[str, Any]], fields.get("specialists", [])):
            words = set(_WORD.findall(f"{entry.get('name', '')} {entry.get('description', '')}".lower()))
            overlap = len(words & question)
            if overlap > best:
                best, pick = overlap, int(entry.get("number", 0))
        if roll < 0.08:
            return "I think the second one."  # unreadable: the router retries
        return json.dumps({"specialist": pick or 1})
    if kind == "plan":
        question = str(cast(dict[str, Any], asked or {}).get("question", ""))
        spans = [span.strip() for span in re.split(r"\s+(?:and|or)\s+", question) if span.strip()]
        return "two parts" if roll < 0.2 else json.dumps({"requests": spans if len(spans) > 1 else [question]})
    if kind == "verdict":
        return json.dumps({"equivalent": roll < 0.8, "independent": True})
    if kind == "translate":
        queries = cast(list[str], cast(dict[str, Any], asked or {}).get("queries", []))
        return json.dumps({"translations": ["ward visiting hours" for _ in queries]})
    if kind == "answer":
        rows = cast(list[dict[str, Any]], asked or [])
        return json.dumps(
            {
                "parts": [
                    {"source": 1, "quote": _first(str(row["passages"][0]["text"]))}
                    if row.get("passages") and roll < 0.85
                    else None
                    for row in rows
                ]
            }
        )
    if kind == "verify":
        rows = cast(list[dict[str, Any]], asked or [])
        return json.dumps({"supported": [roll < 0.75 for _ in rows]})
    if kind == "single":
        passages = cast(list[dict[str, Any]], cast(dict[str, Any], asked or {}).get("passages", []))
        if roll < 0.25 or not passages:
            return json.dumps({"source": 0, "quote": ""})
        return json.dumps({"source": len(passages), "quote": f"  {_first(str(passages[-1]['text']))}"})
    if kind == "check":
        return json.dumps({"supported": roll < 0.7})
    if kind == "alone":
        return json.dumps({"supported": roll < 0.5})
    if kind == "pair":
        return json.dumps({"sameFact": roll < 0.6, "incompatible": True})
    return "{}"


def _tool_named(tools: list[dict[str, Any]], name: str) -> str | None:
    for tool in tools:
        function = cast(dict[str, Any], tool.get("function") or {})
        called = str(function.get("name", ""))
        if called == name or called.endswith(f"__{name}") or called.endswith(f"_{name}") or called.endswith(f".{name}"):
            return called
    return None


def _text_of(content: Any) -> str:
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        return " ".join(
            str(part.get("text", "")) for part in cast(list[dict[str, Any]], content) if isinstance(part, dict)
        )
    return ""


class ModelStub:
    """Ollama's tags, version and embeddings, and an OpenAI-compatible chat endpoint answered by a scripted model."""

    def __init__(self) -> None:
        self.calls: Counter[str] = Counter()
        self.kinds: Counter[str] = Counter()
        self.unknown: Counter[str] = Counter()
        self.lock = threading.Lock()
        self.previews = 0
        self.tool_names: set[str] = set()
        self.server = ThreadingHTTPServer(("127.0.0.1", 0), _handler(self))
        self.server.daemon_threads = True
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()

    @property
    def url(self) -> str:
        return f"http://127.0.0.1:{self.server.server_port}"

    def answer(self, method: str, path: str, body: Any) -> tuple[int, object]:
        with self.lock:
            self.calls[f"{method} {path}"] += 1
        if path == "/api/tags":
            names = [EMBEDDING, CHAT_MODEL]
            return 200, {"models": [{"name": name, "model": name, "size": 1, "details": {}} for name in names]}
        if path == "/api/version":
            return 200, {"version": "0.40.15"}
        if path in ("/v1/models", "/models"):
            return 200, {"object": "list", "data": [{"id": CHAT_MODEL, "object": "model"}]}
        if path == "/api/embed":
            inputs = cast(list[str], (body or {}).get("input", []))
            return 200, {"model": EMBEDDING, "embeddings": [vector(text) for text in inputs]}
        if path in ("/api/show", "/api/generate", "/api/ps", "/api/create"):
            return 200, {"models": []} if path == "/api/ps" else {"status": "success"} if path == "/api/create" else {}
        if path in ("/v1/chat/completions", "/chat/completions"):
            return 200, self._chat(cast(dict[str, Any], body or {}))
        with self.lock:
            self.unknown[f"{method} {path}"] += 1
        return 404, {"error": "not here"}

    def _chat(self, body: dict[str, Any]) -> dict[str, object]:
        messages = cast(list[dict[str, Any]], body.get("messages", []))
        tools = cast(list[dict[str, Any]], body.get("tools") or [])
        message: dict[str, object]
        if not tools:
            prompt = _text_of(messages[-1].get("content")) if messages else ""
            kind = next((name for start, name in KB_KINDS if prompt.startswith(start)), "unknown")
            with self.lock:
                self.kinds[kind] += 1
            message = {"role": "assistant", "content": scripted_reply(prompt)}
        else:
            last = messages[-1] if messages else {}
            person = next((_text_of(m.get("content")) for m in reversed(messages) if m.get("role") == "user"), "")
            # The trigger tool is listed directly, or reached through the bridge's use_tool.
            direct = _tool_named(tools, "trigger")
            bridge = None if direct else _tool_named(tools, "use_tool")
            with self.lock:
                self.tool_names.update(
                    str(cast(dict[str, Any], t.get("function") or {}).get("name", "")) for t in tools
                )
            if last.get("role") != "tool" and PREVIEW_MARK in person and (direct or bridge):
                digest = hashlib.sha256(person.encode()).digest()
                schedule = PREVIEW_SCHEDULES[digest[0] % len(PREVIEW_SCHEDULES)]
                arguments: dict[str, object] = {
                    "action": "create",
                    "when": "schedule",
                    "name": f"Soak preview {digest[1]}",
                    "instructions": "Summarise the ward rota for the morning huddle.",
                    "schedule": schedule,
                }
                called = direct or cast(str, bridge)
                if not direct:
                    arguments = {"name": "trigger", "arguments": arguments}
                with self.lock:
                    self.kinds["turn:trigger"] += 1
                    self.previews += 1
                message = {
                    "role": "assistant",
                    "content": None,
                    "tool_calls": [
                        {
                            "id": f"call_{digest[:6].hex()}",
                            "type": "function",
                            "function": {"name": called, "arguments": json.dumps(arguments)},
                        }
                    ],
                }
                return _completion(message, "tool_calls")
            with self.lock:
                self.kinds["turn:text" if last.get("role") != "tool" else "turn:after-tool"] += 1
            words = len(person.split())
            message = {"role": "assistant", "content": f"Noted. I read your {words}-word message and will follow up."}
        return _completion(message, "stop")

    def snapshot(self) -> dict[str, object]:
        with self.lock:
            return {
                "calls": dict(self.calls),
                "kinds": dict(self.kinds),
                "unknown": dict(self.unknown),
                "previews": self.previews,
            }

    def close(self) -> None:
        self.server.shutdown()
        self.server.server_close()


def _completion(message: dict[str, object], finish: str) -> dict[str, object]:
    return {
        "id": f"chatcmpl-{time.time_ns()}",
        "object": "chat.completion",
        "created": int(time.time()),
        "model": CHAT_MODEL,
        "choices": [{"index": 0, "message": message, "finish_reason": finish}],
        "usage": {"prompt_tokens": 120, "completion_tokens": 24, "total_tokens": 144},
    }


_ID_LIST = re.compile(r'"([0-9a-f]{64})"')


class MilvusStub:
    """Milvus's REST v2 as the server uses it: collections, query by id, upsert, and inner-product search."""

    def __init__(self) -> None:
        self.calls: Counter[str] = Counter()
        self.collections: dict[str, dict[str, list[float]]] = {}
        self.lock = threading.Lock()
        self.server = ThreadingHTTPServer(("127.0.0.1", 0), _handler(self))
        self.server.daemon_threads = True
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()

    @property
    def url(self) -> str:
        return f"http://127.0.0.1:{self.server.server_port}"

    def answer(self, method: str, path: str, body: Any) -> tuple[int, object]:
        name = path.removeprefix("/v2/vectordb/")
        fields = cast(dict[str, Any], body or {})
        with self.lock:
            self.calls[name] += 1
            collection = str(fields.get("collectionName", ""))
            if name == "collections/list":
                return 200, {"code": 0, "data": sorted(self.collections)}
            if name == "collections/has":
                return 200, {"code": 0, "data": {"has": collection in self.collections}}
            if name == "collections/create":
                self.collections.setdefault(collection, {})
                return 200, {"code": 0, "data": {}}
            if name in ("collections/load", "collections/describe", "collections/get_load_state"):
                return 200, {"code": 0, "data": {}}
            stored = self.collections.get(collection, {})
            if name == "entities/query":
                asked = _ID_LIST.findall(str(fields.get("filter", "")))
                return 200, {"code": 0, "data": [{"id": id_} for id_ in asked if id_ in stored]}
            if name == "entities/upsert":
                rows = cast(list[dict[str, Any]], fields.get("data", []))
                for row in rows:
                    stored[str(row["id"])] = cast(list[float], row["vector"])
                self.collections[collection] = stored
                return 200, {"code": 0, "data": {"upsertCount": len(rows)}}
            if name == "entities/delete":
                for id_ in _ID_LIST.findall(str(fields.get("filter", ""))):
                    stored.pop(id_, None)
                return 200, {"code": 0, "data": {}}
            if name == "entities/search":
                asked = _ID_LIST.findall(str(fields.get("filter", "")))
                queries = cast(list[list[float]], fields.get("data", []))
                query = queries[0] if queries else []
                norm = math.sqrt(sum(x * x for x in query)) or 1.0
                hits = []
                for id_ in asked:
                    found = stored.get(id_)
                    if found is None:
                        continue
                    other = math.sqrt(sum(x * x for x in found)) or 1.0
                    hits.append(
                        {"id": id_, "distance": sum(a * b for a, b in zip(query, found, strict=False)) / norm / other}
                    )
                hits.sort(key=lambda hit: -cast(float, hit["distance"]))
                return 200, {"code": 0, "data": hits[: int(fields.get("limit", len(hits)) or len(hits))]}
        return 200, {"code": 1, "message": f"no {name}"}

    def snapshot(self) -> dict[str, object]:
        with self.lock:
            return {"calls": dict(self.calls), "vectors": {name: len(rows) for name, rows in self.collections.items()}}

    def close(self) -> None:
        self.server.shutdown()
        self.server.server_close()


def _handler(stub: ModelStub | MilvusStub) -> type[BaseHTTPRequestHandler]:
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
            status, answer = stub.answer(method, self.path.split("?")[0], body)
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

        def do_DELETE(self) -> None:
            self._reply("DELETE")

    return Handler
