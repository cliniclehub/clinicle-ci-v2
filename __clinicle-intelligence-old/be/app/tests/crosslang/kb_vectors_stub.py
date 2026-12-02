"""The recording stub test_kb_vectors_parity.py runs each case against: an Ollama and a Milvus on loopback, answering
from the case's script, recording every request byte for byte (method, target, header names, values and order, body)
and how it ended for the client (answered, abandoned before the reply was out, reset, cut short).

Built on raw asyncio sockets rather than http.server so the headers arrive as sent and a reply can be held back,
dripped, cut or reset. The servers run on a loop of their own in a background thread, so Node (another process) and
the Python client (the test's own loop) reach them alike. Every case gets fresh ports, never one a case used before in
the same worker: Node keeps its back-off and status caches per process, keyed by URL.

What the default servers answer (the script overrides any request by `<path>#<n>`, the n-th to that path, or
`<path>#*`):
- Ollama: /api/tags lists the case's models; /api/embed embeds each input from its SHA-256 (the case's dimension and
  number style), so the same request gets the same reply in both runs.
- Milvus: an in-memory Milvus 2.5 REST v2 (collections, has, create, load, query, upsert, search by inner product or
  by the case's scripted distances, list).
"""

from __future__ import annotations

import asyncio
import base64
import gzip
import hashlib
import json
import math
import random
import socket
import struct
import threading
import zlib
from collections.abc import Mapping
from dataclasses import dataclass, field
from typing import Any, cast

Script = Mapping[str, Any]

_REASONS = {
    200: "OK", 204: "No Content", 299: "OK", 300: "Multiple Choices", 301: "Moved Permanently", 302: "Found",
    307: "Temporary Redirect", 400: "Bad Request", 404: "Not Found", 500: "Internal Server Error", 503: "Unavailable",
}  # fmt: skip


@dataclass
class Recorded:
    server: str
    seq: int
    method: str
    target: str
    headers: list[tuple[str, str]]
    body: bytes
    outcome: str = "pending"

    def shown(self, ports: Mapping[int, str]) -> dict[str, Any]:
        headers = []
        for name, value in self.headers:
            if name.lower() == "host":
                for port, label in ports.items():
                    value = value.replace(f":{port}", f":{label}")
            headers.append([name, value])
        return {
            "server": self.server, "method": self.method, "target": self.target, "headers": headers,
            "body": base64.b64encode(self.body).decode("ascii"), "outcome": self.outcome,
        }  # fmt: skip


@dataclass
class _Collection:
    dim: int | None
    rows: dict[str, tuple[list[float] | None, str]] = field(default_factory=dict)


class _Connection:
    """A buffered reader over one client connection."""

    def __init__(self, reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
        self.reader = reader
        self.writer = writer
        self.buffer = b""
        self.closed = False
        self.busy = False

    async def _more(self, timeout: float | None = None) -> bool:
        try:
            data = await asyncio.wait_for(self.reader.read(65536), timeout)
        except TimeoutError:
            return True
        except (ConnectionError, OSError):
            data = b""
        if not data:
            self.closed = True
            return False
        self.buffer += data
        return True

    async def head(self) -> bytes | None:
        while b"\r\n\r\n" not in self.buffer:
            if self.closed or not await self._more():
                return None
        head, _, self.buffer = self.buffer.partition(b"\r\n\r\n")
        return head

    async def exactly(self, count: int) -> bytes | None:
        while len(self.buffer) < count:
            if self.closed or not await self._more():
                return None
        data, self.buffer = self.buffer[:count], self.buffer[count:]
        return data

    async def hold(self, seconds: float) -> bool:
        """Waits `seconds`; False as soon as the client closes the connection."""
        loop = asyncio.get_running_loop()
        end = loop.time() + seconds
        while not self.closed:
            left = end - loop.time()
            if left <= 0:
                return True
            if not await self._more(left):
                return False
        return False

    async def send(self, data: bytes) -> bool:
        if self.closed:
            return False
        try:
            self.writer.write(data)
            await self.writer.drain()
        except (ConnectionError, OSError):
            self.closed = True
            return False
        return True

    def reset(self) -> None:
        sock = self.writer.get_extra_info("socket")
        if sock is not None:
            sock.setsockopt(socket.SOL_SOCKET, socket.SO_LINGER, struct.pack("ii", 1, 0))
        self.writer.transport.abort()
        self.closed = True

    def close(self) -> None:
        self.closed = True
        self.writer.close()


def _unit(seed: bytes, dim: int, style: str) -> list[str]:
    """A vector's components as JSON literals, from a seed."""
    rng = random.Random(seed)
    out: list[str] = []
    for _ in range(dim):
        if style == "ints":
            out.append(str(rng.randint(-9, 9)))
        elif style == "wide":
            out.append(repr(rng.choice((-1, 1)) * 10 ** rng.uniform(-30, 30)))
        elif style == "tiny":
            out.append(repr(rng.uniform(-1, 1) * 1e-160))
        elif style == "positive":
            out.append(repr(rng.uniform(0.05, 1)))
        else:
            out.append(repr(rng.uniform(-1, 1)))
    return out


def _floats_of(value: object) -> list[float] | None:
    if isinstance(value, list) and all(isinstance(item, int | float) and not isinstance(item, bool) for item in value):
        return [float(item) for item in cast(list[float], value)]
    return None


class CaseServers:
    """The two servers of one case run, and what they recorded."""

    def __init__(self, case: Mapping[str, Any]) -> None:
        self.case = case
        self.records: list[Recorded] = []
        self.seq = 0
        self.counts: dict[str, int] = {}
        self.collections: dict[str, _Collection] = {}
        milvus = case.get("milvus", {})
        for name, spec in milvus.get("collections", {}).items():
            collection = _Collection(spec.get("dim"))
            for id_ in spec.get("ids", []):
                collection.rows[id_] = (None, "")
            self.collections[name] = collection
        self.servers: list[asyncio.Server] = []
        self.ports: dict[str, int] = {}
        self.connections: set[_Connection] = set()

    # --- answers ---

    def _spec(self, server: str, path: str) -> Mapping[str, Any] | None:
        key = f"{server}:{path}"
        count = self.counts.get(key, 0)
        self.counts[key] = count + 1
        script = self.case.get(server, {}).get("script", {})
        return script.get(f"{path}#{count}") or script.get(f"{path}#*")

    def _json(self, value: object, status: int = 200) -> dict[str, Any]:
        return {"status": status, "body": json.dumps(value, ensure_ascii=False).encode("utf-8", "surrogatepass")}

    def answer(self, server: str, path: str, body: bytes) -> dict[str, Any]:
        spec = self._spec(server, path)
        default = self._ollama(path, body) if server == "ollama" else self._milvus(path, body)
        if spec is None:
            return default
        reply = dict(default)
        if "reply" in spec:  # a JSON value, as Python's json writes it
            reply.update(self._json(spec["reply"], spec.get("status", 200)))
        if "raw" in spec:  # the exact bytes (base64)
            reply["body"] = base64.b64decode(spec["raw"])
        if "text" in spec:
            reply["body"] = spec["text"].encode("utf-8", "surrogatepass")
        if "embed" in spec and server == "ollama":
            reply["body"] = self._embed_reply(body, spec["embed"])
        for key in (
            "status", "delay", "drip", "reset", "truncate", "garbage", "encoding", "location", "headers", "pad",
            "overrun", "wire",
        ):  # fmt: skip
            if key in spec:
                reply[key] = spec[key]
        return reply

    def _ollama(self, path: str, body: bytes) -> dict[str, Any]:
        if path == "/api/tags":
            return self._json({"models": self.case.get("ollama", {}).get("tags", [])})
        if path == "/api/embed":
            return {"status": 200, "body": self._embed_reply(body, {})}
        return self._json({"error": "not found"}, 404)

    def _embed_reply(self, body: bytes, how: Mapping[str, Any]) -> bytes:
        embed = {**self.case.get("ollama", {}).get("embed", {}), **how}
        try:
            inputs = json.loads(body)["input"]
        except (ValueError, KeyError, TypeError):
            inputs = []
        dim = embed.get("dim", 4)
        style = embed.get("style", "plain")
        vectors: list[str] = []
        for index, text in enumerate(inputs):
            seed = hashlib.sha256(json.dumps(text).encode("ascii")).digest()
            size = dim + (index % 3 if embed.get("ragged") else 0)
            components = _unit(seed, size, style)
            for at, literal in embed.get("set", {}).items():  # components replaced by literals
                if int(at) < len(components):
                    components[int(at)] = literal
            vectors.append("[" + ",".join(components) + "]")
        for at, literal in embed.get("vectors", {}).items():  # whole vectors replaced by a literal
            if int(at) < len(vectors):
                vectors[int(at)] = literal
        change = embed.get("count", 0)
        if change < 0:
            vectors = vectors[: max(0, len(vectors) + change)]
        else:
            vectors.extend(vectors[-1:] * change if vectors else ["[1]"] * change)
        return ('{"model":"m","embeddings":[' + ",".join(vectors) + "]}").encode("utf-8")

    def _milvus(self, path: str, body: bytes) -> dict[str, Any]:
        name = path.removeprefix("/v2/vectordb/")
        try:
            asked = json.loads(body)
        except ValueError:
            asked = {}
        if not isinstance(asked, dict):
            asked = {}
        asked = cast(dict[str, Any], asked)
        collection_name = str(asked.get("collectionName"))
        ids = _filter_ids(str(asked.get("filter", "")))
        collection = self.collections.get(collection_name)
        if name == "collections/list":
            return self._json({"code": 0, "data": list(self.collections)})
        if name == "collections/has":
            return self._json({"code": 0, "data": {"has": collection is not None}})
        if name == "collections/create":
            if collection is not None and self.case.get("milvus", {}).get("create_exists", "error") == "error":
                return self._json({"code": 1100, "message": f"collection {collection_name} already exists"})
            fields = asked.get("schema", {}).get("fields", [{}, {}])
            dim = int(fields[1].get("elementTypeParams", {}).get("dim", 0)) if len(fields) > 1 else 0
            self.collections.setdefault(collection_name, _Collection(dim))
            return self._json({"code": 0, "data": {}})
        if name == "collections/load":
            return self._json({"code": 0, "data": {}})
        if collection is None:
            return self._json({"code": 100, "message": f"collection not found[collection={collection_name}]"})
        if name == "entities/query":
            found = [{"id": id_} for id_ in dict.fromkeys(ids) if id_ in collection.rows]
            return self._json({"code": 0, "cost": 0, "data": found[: int(asked.get("limit", 100))]})
        if name == "entities/upsert":
            rows = asked.get("data", [])
            for row in rows:
                collection.rows[str(row.get("id"))] = (_floats_of(row.get("vector")), str(row.get("text", "")))
            return self._json({"code": 0, "cost": 0, "data": {"upsertCount": len(rows)}})
        if name == "entities/search":
            data = asked.get("data", [[]])
            query = _floats_of(data[0] if isinstance(data, list) and data else None) or []
            hits = self._search(collection, query, ids)
            return self._json({"code": 0, "cost": 0, "data": hits[: int(asked.get("limit", 10))]})
        return self._json({"code": 1, "message": f"no {name}"})

    def _search(self, collection: _Collection, query: list[float], ids: list[str]) -> list[dict[str, Any]]:
        distance = self.case.get("milvus", {}).get("distance", {"mode": "ip"})
        mode = distance.get("mode", "ip")
        hits: list[dict[str, Any]] = []
        query_seed = hashlib.sha256(json.dumps(query).encode()).hexdigest()
        unique = list(dict.fromkeys(ids))
        for position, id_ in enumerate(ids if mode == "list" else unique):
            if id_ not in collection.rows:
                continue
            vector = collection.rows[id_][0]
            if mode == "fixed":
                value: object = distance["value"]
            elif mode == "list":
                values = distance["values"]
                value = values[position % len(values)]
            elif mode == "hash" or vector is None or len(vector) != len(query):
                rng = random.Random(f"{id_}{query_seed}")
                low, high = distance.get("low", 0.2), distance.get("high", 0.95)
                value = low + (high - low) * rng.random() ** distance.get("power", 3)
            else:
                total = 0.0
                for left, right in zip(query, vector, strict=True):
                    total += left * right
                value = total
            hits.append({"id": id_, "distance": value})
        if mode != "list":
            hits.sort(key=lambda hit: -float(hit["distance"]) if isinstance(hit["distance"], int | float) else 0)
        return hits

    # --- the wire ---

    async def handle(self, server: str, reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
        connection = _Connection(reader, writer)
        self.connections.add(connection)
        try:
            while True:
                connection.busy = False
                head = await connection.head()
                if head is None:
                    return
                connection.busy = True
                lines = head.decode("latin-1").split("\r\n")
                method, target, _version = ([*lines[0].split(" ", 2), "", ""])[:3]
                headers = [(line.split(":", 1)[0], line.split(":", 1)[1].strip()) for line in lines[1:] if ":" in line]
                length = next((int(value) for name, value in headers if name.lower() == "content-length"), 0)
                body = await connection.exactly(length) if length else b""
                if body is None:
                    return
                record = Recorded(server, self.seq, method, target, headers, body)
                self.seq += 1
                self.records.append(record)
                path = target.split("?")[0].split("#")[0]
                reply = self.answer(server, path, body)
                if not await self._reply(connection, record, reply):
                    return
        finally:
            connection.busy = False
            if not connection.closed:
                connection.close()

    async def _reply(self, connection: _Connection, record: Recorded, reply: Mapping[str, Any]) -> bool:
        if reply.get("reset"):
            record.outcome = "reset"
            connection.reset()
            return False
        if reply.get("delay") and not await connection.hold(reply["delay"]):
            record.outcome = "abandoned"
            return False
        if "garbage" in reply:
            await connection.send(reply["garbage"].encode("latin-1"))
            record.outcome = "garbage"
            connection.close()
            return False
        if "wire" in reply:  # the whole reply, head and body, as given (base64)
            sent = await connection.send(base64.b64decode(reply["wire"]))
            record.outcome = "answered" if sent else "abandoned"
            connection.close()
            return False
        status = int(reply.get("status", 200))
        body = cast(bytes, reply.get("body", b""))
        headers = [("content-type", "application/json")]
        encoding = reply.get("encoding")
        if encoding == "gzip":
            body = gzip.compress(body, mtime=0)
            headers.append(("content-encoding", "gzip"))
        elif encoding == "deflate":
            body = zlib.compress(body)
            headers.append(("content-encoding", "deflate"))
        elif encoding == "deflate-raw":
            compressor = zlib.compressobj(wbits=-15)
            body = compressor.compress(body) + compressor.flush()
            headers.append(("content-encoding", "deflate"))
        elif encoding:
            headers.append(("content-encoding", str(encoding)))
        body += base64.b64decode(reply.get("pad", ""))  # inside the Content-Length, after the coding
        overrun = base64.b64decode(reply.get("overrun", ""))  # past the Content-Length, in the same write
        if "location" in reply:
            port = self.ports["ollama" if record.server == "ollama" else "milvus"]
            headers.append(("location", f"http://127.0.0.1:{port}{reply['location']}"))
        headers.extend((str(name), str(value)) for name, value in reply.get("headers", []))
        headers.append(("content-length", str(len(body))))
        head = f"HTTP/1.1 {status} {_REASONS.get(status, 'Status')}\r\n" + "".join(
            f"{name}: {value}\r\n" for name, value in headers
        )
        cut = reply.get("truncate")
        sent = body if cut is None else body[: int(cut)]
        drip = reply.get("drip")
        if not await connection.send(head.encode("latin-1") + b"\r\n" + (b"" if drip else sent + overrun)):
            record.outcome = "abandoned"
            return False
        if drip:
            size, interval = int(drip["size"]), float(drip["interval"])
            for at in range(0, len(sent), size):
                if not await connection.hold(interval) or not await connection.send(sent[at : at + size]):
                    record.outcome = "abandoned"
                    return False
        if cut is not None:
            record.outcome = "truncated"
            connection.close()
            return False
        record.outcome = "answered"
        return True


def _filter_ids(text: str) -> list[str]:
    import re

    return re.findall(r'"([^"]*)"', text)


class StubLoop:
    """One background event loop per worker, starting and stopping each case's servers."""

    def __init__(self) -> None:
        self.loop = asyncio.new_event_loop()
        self.thread = threading.Thread(target=self.loop.run_forever, daemon=True)
        self.thread.start()
        self.used: set[int] = set()

    def _free_port(self, host: str) -> int:
        family = socket.AF_INET6 if ":" in host else socket.AF_INET
        while True:
            with socket.socket(family, socket.SOCK_STREAM) as probe:
                probe.bind((host, 0))
                port = probe.getsockname()[1]
            if port not in self.used:
                self.used.add(port)
                return port

    async def _start(self, servers: CaseServers) -> None:
        for name in ("ollama", "milvus"):
            spec = servers.case.get(name, {})
            host = spec.get("host", "127.0.0.1")
            listen = "127.0.0.1" if host == "localhost" else host.strip("[]")
            if spec.get("state") == "closed":
                servers.ports[name] = self._free_port(listen)
                continue
            for _ in range(50):
                port = self._free_port(listen)
                try:
                    server = await asyncio.start_server(
                        lambda reader, writer, name=name: servers.handle(name, reader, writer), listen, port
                    )
                except OSError:
                    continue
                servers.servers.append(server)
                servers.ports[name] = port
                break
            else:
                raise RuntimeError("no free port")

    async def _stop(self, servers: CaseServers) -> None:
        for server in servers.servers:
            server.close()
        # Let a reply being written finish and be counted (the client has what it needs already); idle keep-alive
        # connections are then reset. A clean close would leave a port in TIME_WAIT for each, and one run of the corpus
        # then uses up the machine's ephemeral ports.
        await asyncio.sleep(0.01)
        for _ in range(300):
            if not any(connection.busy for connection in servers.connections):
                break
            await asyncio.sleep(0.01)
        for connection in list(servers.connections):
            if not connection.closed:
                connection.reset()
        for server in servers.servers:
            close_clients = getattr(server, "close_clients", None)  # Python 3.13: also any not yet handed over
            if close_clients is not None:
                close_clients()
        for server in servers.servers:
            await server.wait_closed()

    def start(self, case: Mapping[str, Any]) -> CaseServers:
        servers = CaseServers(case)
        asyncio.run_coroutine_threadsafe(self._start(servers), self.loop).result(30)
        return servers

    def stop(self, servers: CaseServers) -> None:
        asyncio.run_coroutine_threadsafe(self._stop(servers), self.loop).result(30)

    def close(self) -> None:
        self.loop.call_soon_threadsafe(self.loop.stop)
        self.thread.join(5)


def is_finite_number(value: object) -> bool:
    return isinstance(value, int | float) and not isinstance(value, bool) and math.isfinite(value)
