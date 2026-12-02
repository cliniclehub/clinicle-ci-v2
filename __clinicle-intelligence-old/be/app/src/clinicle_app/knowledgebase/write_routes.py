"""The writer RPC's end in the app: `POST /internal/kb-write/<op>`, from be/ai/server/python-app/
knowledge-writer.ts, for the two Knowledge Base writes the Node server still starts itself while this app is the
store's writer: a document it has read (`add-document`, or `add-pdf` for a PDF framed without its kind) and an agent it
has deleted (`delete-bot`); and `quiesce`, a backup's or
a move's quiet moment: `{hold: true}` lets every write already begun or waiting for its agent's lock finish, then
answers, and gives no agent's lock again (a write is refused, a read reads without setting anything aside) until
`{hold: false}`.

Refused, before anything is read, unless the launch line made this app the writer (`knowledgeWriter: "app"`, the one
value the Node server works out: sidecar.py) and the principal is the one the server signs for its own calls (`s1.`,
as for the shadow's comparisons), which its forwarding never signs: no client reaches it, even one whose forwarded
principal is loopback with service trust.

The writer's lease: an exclusive flock on `DATA_DIR/python-app/knowledge-writer.lock`, taken before the first agent's
lock is (a write's, or a read's that may set a damaged file aside) and held for the process's life. It is held only
while the file at that path is the one locked: a lock file removed or replaced under this process is no lease, so a
process that locks the new file never writes beside it. While another process holds it (an earlier app that outlived
its server), this one writes and sets aside nothing (503), so two writers never overlap. As the app starts it is also
taken once, if free, and let go: taking it removes the temp files a crash left.

One lock per agent, in memory, first come first served. A write waits for it (and, cancelled while it waits, holds
nothing); once it holds it, the write runs to its end in a task of its own, in a worker thread on this module's capacity
limiter, and only then lets the lock go: a cancelled request never lets the next write in while its thread still
writes. The lock is not re-entrant: what runs under it gets a token (`Held`) and reads through `read_held`, never
through the lock again; taking a lock while holding one (the same agent's or another's) raises LockMisuse at once,
where it would wait for ever.

Under the lock, as the TypeScript upload route and store take them: the caller's right to edit asked again of the Node
server (`/v1/kb-rights`: an agent deleted meanwhile has none, so 403), the store read (a damaged file set aside once
Node says those bytes do not parse), the switch from that read, then addDocument (writer.py), its same-name answer's id
from the same read. This replies `{result, documentId?}`, `{refused: "newer" | "unavailable", code?}` (the store's
errors, which the server throws as its own) or `{status, body}` (the route's 403 and 409). Nothing is asked of the Node
server once the write is committed, so a host failure never turns a write that landed into an error.

A document's body is framed: four bytes (big-endian) giving the length of a JSON header ({bot, name, kind, replaces?,
passages, pages, labels?}; a PDF's on `add-pdf` has no kind), the header, then the file's bytes; at most its kind's
limit of them. A body is refused by its Content-Length before any of it is read, and held only as it arrives; the file's
bytes are copied out of it, so the header's bytes are let go before the write.

Before each rename and removal the write checks that the server is still there (stdin open) and, at each rename and
removal that commits it, that its request is still open: the connection, and for a request the server holds in flight (a
forwarded read or write, a document's RPC) the server's own word (`/v1/kb-commit`), which it gives only while it still
waits for the answer, and which gives the write one more timeout before the server would answer 504, and a whole one
from each later commit. An agent's deletion holds no request in flight there, so only its connection is checked.
"""

from __future__ import annotations

import asyncio
import contextvars
import errno
import fcntl
import os
import re
import sys
import threading
from collections.abc import Callable, Sequence
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Final, Literal, TypeVar, cast

import anyio
import anyio.from_thread
import anyio.to_thread
from starlette.requests import Request
from starlette.types import Receive, Scope, Send

from ..core.host import HostClient, HostError
from ..core.js_response import JsJSONResponse
from ..core.jscompat import JsonSyntaxError, js_json_loads
from ..core.principal import Principal, is_server_call
from ..core.zodlike import code_points
from .routes import CANNOT_EDIT
from .store import DOCUMENT_SECTIONS, STORE_DIR, Stored, StoreNewer, document_kind
from .writer import (
    FsError,
    KnowledgeWriter,
    NodeQuestions,
    NotCommitted,
    StoreUnavailable,
    is_knowledge_id,
    make_folders,
    no_pause,
    parse_document_name,
    parse_pdf_name,
    sweep_temps,
)

WRITE_PATH: Final = "/internal/kb-write/{op}"
# shared/knowledge-document.ts KNOWLEDGE_DOCUMENT_LIMITS: the upload route reads no more of each kind.
DOCUMENT_LIMITS: Final = {
    "pdf": 30 * 1024 * 1024, "docx": 30 * 1024 * 1024, "xlsx": 30 * 1024 * 1024, "pptx": 30 * 1024 * 1024,
    "html": 5 * 1024 * 1024, "image": 20 * 1024 * 1024,
}  # fmt: skip
# knowledge-writer.ts KNOWLEDGE_WRITE_FILE_MAX.
FILE_MAX: Final = max(DOCUMENT_LIMITS.values())
# store.ts LABEL_MAX: the longest label, in code points.
LABEL_MAX: Final = 100
# knowledge-writer.ts KNOWLEDGE_WRITE_HEADER_MAX: more than the longest header the server can build, from the 16 MiB of
# passages it hands over at most, and a label of each section, as JSON escapes them.
HEADER_MAX: Final = 6 * 16 * 1024 * 1024 + 7 * 512 * 1024 + DOCUMENT_SECTIONS * (6 * LABEL_MAX + 3) + 4 * 1024
DELETE_BOT_BODY_MAX: Final = 4 * 1024
QUIESCE_BODY_MAX: Final = 64
COMMIT_PATH: Final = "/v1/kb-commit"
# Writes of different agents at once, each in a thread of its own; more wait for one to finish.
WRITES_AT_ONCE: Final = 4
# How long a write waits for the writer's lease (another process that still holds it) before the server is told 503.
LEASE_WAIT_S: Final = 5.0
_SAFE_INTEGER_MAX: Final = 2**53 - 1
_LENGTH: Final = re.compile(r"[0-9]{1,16}")
_BOT_ID: Final = re.compile(r"[0-9A-Za-z_-]{1,128}")
NOT_WRITER: Final = {"error": "this app is not the Knowledge Base's writer"}
NO_LEASE: Final = {"error": "another process still writes the Knowledge Base"}
QUIESCED: Final = {
    "error": "The Knowledge Base is paused while this workspace is backed up or moved. Try again when that finishes."
}
SWITCHED_OFF: Final = {
    "code": "knowledge_off",
    "error": "This agent\N{RIGHT SINGLE QUOTATION MARK}s Knowledge Base is switched off. Its files are kept; an admin "
    "or the department's manager can switch it on again.",
}
T = TypeVar("T")


def _stderr(line: str) -> None:
    sys.stderr.write(line + "\n")
    sys.stderr.flush()


def _same_file(fd: int, path: Path) -> bool:
    try:
        mine, there = os.fstat(fd), os.stat(path)
    except OSError:
        return False
    return (mine.st_dev, mine.st_ino) == (there.st_dev, there.st_ino)


class WriterLease:
    """An exclusive flock on the file at one path, taken once and held for the process's life: the one Knowledge Base
    writer."""

    def __init__(self, path: Path, taken: Callable[[], None] | None = None) -> None:
        self.path = path
        # Run once the flock is taken and before anything is told it is held: nothing is being written meanwhile.
        self._taken = taken
        self._fd: int | None = None
        self._taking = threading.Lock()

    def held(self) -> bool:
        """Whether this process holds the flock of the file at the path now (not of one since removed or replaced)."""
        fd = self._fd
        return fd is not None and _same_file(fd, self.path)

    def take(self) -> bool:
        """Takes the lease if no other process holds it (never waits); true once this process holds it."""
        if self.held():
            return True
        with self._taking:
            if self.held():
                return True
            self._let_go()
            make_folders(self.path.parent)
            fd = os.open(self.path, os.O_RDWR | os.O_CREAT, 0o600)
            try:
                fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except OSError as error:
                os.close(fd)
                if error.errno in (errno.EWOULDBLOCK, errno.EAGAIN):
                    return False
                raise
            if not _same_file(fd, self.path):
                os.close(fd)
                return False
            if self._taken is not None:
                self._taken()
            self._fd = fd
            return True

    def _let_go(self) -> None:
        if self._fd is not None:
            os.close(self._fd)
            self._fd = None

    def release(self) -> None:
        """Lets the lease go (tests; the process's exit lets it go otherwise)."""
        with self._taking:
            self._let_go()


class LockMisuse(RuntimeError):
    """An agent's lock asked for by what already holds one: it would wait for ever, so it fails at once."""


class NoLease(RuntimeError):
    """Another process still holds the writer's lease: nothing may be written or set aside here."""


class Quiesced(RuntimeError):
    """The server holds the writer still (a backup, a move): no agent's lock is given until it lets it go."""


@dataclass(frozen=True)
class Held:
    """The token of one agent's lock, given to what runs under it."""

    bot: str
    serial: int


# The agent whose lock this context runs under (the write's task, its thread and what that thread asks the loop).
_HOLDING: Final[contextvars.ContextVar[str | None]] = contextvars.ContextVar("knowledge_lock_holding", default=None)


@dataclass
class _Lock:
    lock: asyncio.Lock = field(default_factory=asyncio.Lock)
    users: int = 0
    token: Held | None = None


class AgentLocks:
    """One lock per agent, first come first served, kept only while someone holds or waits for it."""

    def __init__(self) -> None:
        self._locks: dict[str, _Lock] = {}
        self._serial = 0

    def held(self, bot: str) -> bool:
        found = self._locks.get(bot)
        return found is not None and found.lock.locked()

    def busy(self) -> bool:
        """Whether any agent's lock is held or waited for."""
        return bool(self._locks)

    def holds(self, token: Held) -> bool:
        found = self._locks.get(token.bot)
        return found is not None and found.token == token

    def _leave(self, bot: str, entry: _Lock) -> None:
        entry.users -= 1
        if not entry.users:
            del self._locks[bot]

    async def acquire(self, bot: str) -> Held:
        """Waits for the agent's lock; cancelled while waiting, it holds nothing."""
        holding = _HOLDING.get()
        if holding is not None:
            raise LockMisuse(f"already under agent {holding}'s lock: read through its token, and never take two")
        entry = self._locks.setdefault(bot, _Lock())
        entry.users += 1
        try:
            await entry.lock.acquire()
        except BaseException:
            self._leave(bot, entry)
            raise
        self._serial += 1
        entry.token = Held(bot, self._serial)
        return entry.token

    def release(self, token: Held) -> None:
        entry = self._locks[token.bot]
        if entry.token != token:
            raise LockMisuse("a lock let go by what does not hold it")
        entry.token = None
        entry.lock.release()
        self._leave(token.bot, entry)


class _Refused(Exception):
    def __init__(self, status: int, error: str) -> None:
        super().__init__(error)
        self.status = status
        self.error = error


def node_read(answer: dict[str, object]) -> Stored | Literal["damaged", "changed"]:
    """routes/bot-knowledge.ts `write.store`'s answer (KnowledgeWriteRead) as writer.NodeQuestions.read gives it."""
    if answer.get("damaged") is True:
        return "damaged"
    if answer.get("changed") is True:
        return "changed"
    if answer.get("refused") == "newer":
        raise StoreNewer("Knowledge Base format is newer than this app supports")
    if answer.get("refused") == "unavailable":
        raise StoreUnavailable("Knowledge Base file is unreadable", None)
    documents, enabled = answer.get("documents"), answer.get("enabled")
    if not isinstance(documents, list) or not isinstance(enabled, bool):
        raise HostError("the server answered /v1/kb-store with no files")
    return Stored(cast(list[dict[str, object]], documents), not enabled)


class HostNode:
    """writer.NodeQuestions over the host socket, asked from the worker thread a write runs in, for request `rid`."""

    def __init__(self, host: HostClient, rid: str) -> None:
        self._host = host
        self._rid = rid

    def _ask(self, path: str, question: dict[str, object]) -> dict[str, object]:
        return anyio.from_thread.run(self._host.ask, self._rid, path, question)

    def rights(self, bot: str, *, data_room: bool = False) -> dict[str, object]:
        """`/v1/kb-rights`: whether the agent exists and what the caller may do with it now; with `data_room`, the Data
        Room's files a view shows them too."""
        return self._ask("/v1/kb-rights", {"bot": bot, "dataRoom": data_room})

    def prepare_vectors(self, bot: str) -> None:
        """`/v1/kb-prepare-vectors`: Node embeds the agent's passages in the background, as the route starts it."""
        self._ask("/v1/kb-prepare-vectors", {"bot": bot})

    def copies(self, bot: str) -> dict[str, object]:
        """`/v1/kb-store` of the damaged copies alone, as Node's store reads them (for a copy this port cannot read)."""
        return self._ask("/v1/kb-store", {"bot": bot, "want": ["damaged"]})

    def name_keys(self, names: Sequence[str]) -> list[str]:
        keys = self._ask("/v1/kb-name-keys", {"names": list(names)}).get("keys")
        if not isinstance(keys, list) or not all(isinstance(key, str) for key in cast(list[object], keys)):
            raise HostError("the server answered /v1/kb-name-keys with no keys")
        return cast(list[str], keys)

    def read(self, bot: str, digest: str) -> Stored | Literal["damaged", "changed"]:
        return node_read(self._ask("/v1/kb-store", {"bot": bot, "digest": digest}))


class _NoNode:
    """A write that asks Node nothing (an agent's deletion)."""

    def name_keys(self, names: Sequence[str]) -> list[str]:
        raise HostError("this write asks the server nothing")

    def read(self, bot: str, digest: str) -> Stored | Literal["damaged", "changed"]:
        raise HostError("this write asks the server nothing")


@dataclass(frozen=True)
class DocumentWrite:
    bot: str
    name: str
    kind: str
    replaces: str | None
    passages: list[str]
    pages: list[int]
    labels: list[str] | None
    data: bytes


def _page(value: object) -> bool:
    return isinstance(value, int) and not isinstance(value, bool) and 0 < value <= _SAFE_INTEGER_MAX


def _labels(value: object) -> list[str] | None:
    """A document's labels as the route makes them: at most one a section, each at most LABEL_MAX code points."""
    if not isinstance(value, list) or len(cast(list[object], value)) > DOCUMENT_SECTIONS:
        return None
    labels = cast(list[object], value)
    if not all(isinstance(label, str) and code_points(label) <= LABEL_MAX for label in labels):
        return None
    return cast(list[str], labels)


def document_write(body: memoryview, *, pdf: bool = False) -> DocumentWrite:
    """A document's write as knowledge-writer.ts frames it, the name as knowledgeDocumentName left it; `pdf`: a PDF's
    frame on `add-pdf`, which has no kind. Raises _Refused."""
    if len(body) < 4:
        raise _Refused(400, "expected a framed document")
    length = int.from_bytes(body[:4], "big")
    if length > HEADER_MAX or 4 + length > len(body):
        raise _Refused(400, "expected a framed document")
    if len(body) - 4 - length > FILE_MAX:
        raise _Refused(413, "too large")
    asked = _object(body[4 : 4 + length])
    bot, name, replaces = asked.get("bot"), asked.get("name"), asked.get("replaces")
    passages, pages = asked.get("passages"), asked.get("pages")
    kind = "pdf" if pdf else asked.get("kind")
    if not isinstance(bot, str) or not _BOT_ID.fullmatch(bot):
        raise _Refused(400, "bot must be an agent id")
    if not isinstance(kind, str) or kind not in DOCUMENT_LIMITS:
        raise _Refused(400, "kind must be a document's kind")
    parse = parse_pdf_name if pdf else parse_document_name
    if not isinstance(name, str) or parse(name) != name or document_kind(name) != kind:
        raise _Refused(400, "name must be a file name of its kind")
    if "replaces" in asked and not is_knowledge_id(replaces):
        raise _Refused(400, "replaces must be a file's id")
    if not isinstance(passages, list) or not all(isinstance(passage, str) for passage in cast(list[object], passages)):
        raise _Refused(400, "passages must be a list of strings")
    if not isinstance(pages, list) or not all(_page(page) for page in cast(list[object], pages)):
        raise _Refused(400, "pages must be a list of page numbers")
    labels: list[str] | None = None
    if not pdf and "labels" in asked:
        labels = _labels(asked["labels"])
        if labels is None or kind == "pdf":
            raise _Refused(400, "labels must be a list of a section's labels, for a kind other than PDF")
    if len(body) - 4 - length > DOCUMENT_LIMITS[kind]:
        raise _Refused(413, "too large")
    data = bytes(body[4 + length :])
    return DocumentWrite(
        bot, name, kind, cast(str | None, replaces), cast(list[str], passages), cast(list[int], pages), labels, data
    )


async def _body(request: Request, limit: int) -> memoryview:
    """The body its Content-Length gives, in one buffer that grows as it arrives; refused past `limit` before any of it
    is read."""
    declared = request.headers.get("content-length", "")
    if not _LENGTH.fullmatch(declared):
        raise _Refused(411, "a Content-Length is required")
    size = int(declared)
    if size > limit:
        raise _Refused(413, "too large")
    body = bytearray()
    async for part in request.stream():
        if len(part) > size - len(body):
            raise _Refused(400, "the body is longer than its Content-Length")
        body += part
    if len(body) != size:
        raise _Refused(400, "the body is shorter than its Content-Length")
    return memoryview(body)


def _object(body: memoryview) -> dict[str, object]:
    try:
        asked = js_json_loads(str(body, "utf-8", "replace"))
    except JsonSyntaxError as error:
        raise _Refused(400, "expected JSON") from error
    if not isinstance(asked, dict):
        raise _Refused(400, "expected an object")
    return cast(dict[str, object], asked)


def _from_the_server(request: Request) -> bool:
    return is_server_call(getattr(request.state, "principal", None))


@dataclass
class KnowledgeWriteEndpoint:
    """An ASGI app for `/internal/kb-write/{op}`, and the writer's lock and reads for the routes that write."""

    data_dir: Path
    host: HostClient | None
    # The launch line made this app the Knowledge Base's writer (`knowledgeWriter: "app"`); fixed for its life.
    writer: bool
    # Set once the Node server's end of stdin closed: nothing is renamed or removed after that.
    parent_gone: threading.Event = field(default_factory=threading.Event)
    log: Callable[[str], None] = _stderr
    locks: AgentLocks = field(default_factory=AgentLocks)
    lease: WriterLease | None = None
    # Held still by the server (`quiesce`): no agent's lock is given meanwhile.
    quiet: bool = False
    # Sealed tests only (writer.py `pause_points`): where a write waits for the test.
    pause: Callable[[str], bool] = no_pause
    _limiter: anyio.CapacityLimiter | None = None
    # Writes running, each in a task of its own (asyncio keeps only weak references to tasks).
    _running: set[asyncio.Future[Any]] = field(default_factory=set[asyncio.Future[Any]])

    def __post_init__(self) -> None:
        if self.lease is None:
            self.lease = WriterLease(
                self.data_dir / "python-app" / "knowledge-writer.lock",
                lambda: sweep_temps(self.data_dir / STORE_DIR, self.log),
            )

    def sweep_at_start(self) -> None:
        """store.ts removes what a crash left as the writer starts: here the lease is taken, which does that, and let
        go again. While another process holds it, nothing is removed until this app takes it for a write."""
        lease = cast(WriterLease, self.lease)
        try:
            if lease.take():
                lease.release()
        except OSError as error:
            self.log(f"knowledge: leftover temp files were not looked for {error.errno}")

    def _limit(self) -> anyio.CapacityLimiter:
        if self._limiter is None:
            self._limiter = anyio.CapacityLimiter(WRITES_AT_ONCE)
        return self._limiter

    def alive(self) -> bool:
        """Whether this process may still rename and remove: its server is there, and it holds the writer's lease."""
        return not self.parent_gone.is_set() and self.lease is not None and self.lease.held()

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        response = await self.respond(Request(scope, receive))
        await response(scope, receive, send)

    async def respond(self, request: Request) -> JsJSONResponse:
        if not self.writer or self.host is None:
            return JsJSONResponse(NOT_WRITER, status_code=403)
        if not _from_the_server(request):
            return JsJSONResponse({"error": "only the server writes the Knowledge Base"}, status_code=403)
        if request.method != "POST":
            return JsJSONResponse({"error": "method not allowed"}, status_code=405)
        op = cast(str, request.path_params.get("op", ""))
        if op not in ("add-document", "add-pdf", "delete-bot", "quiesce"):
            return JsJSONResponse({"error": f"no Knowledge Base write {op}"}, status_code=404)
        try:
            if op == "quiesce":
                return JsJSONResponse(await self._quiesce(request))
            if not await self._leased():
                return JsJSONResponse(NO_LEASE, status_code=503)
            if op in ("add-document", "add-pdf"):
                return JsJSONResponse(await self._add_document(request, self.host, pdf=op == "add-pdf"))
            return JsJSONResponse(await self._delete_bot(request))
        except _Refused as refusal:
            return JsJSONResponse({"error": refusal.error}, status_code=refusal.status)
        except NoLease:
            return JsJSONResponse(NO_LEASE, status_code=503)
        except (HostError, FsError, NotCommitted, LockMisuse) as error:
            # The server did not answer a question, a removal after a failed save failed, nobody waits any more.
            return JsJSONResponse({"error": str(error)}, status_code=500)

    async def _leased(self) -> bool:
        """The writer's lease, waited for a little (an earlier app may be finishing); false if still held elsewhere."""
        lease = cast(WriterLease, self.lease)
        if lease.held():
            return True
        deadline = asyncio.get_running_loop().time() + LEASE_WAIT_S
        while not await anyio.to_thread.run_sync(lease.take):
            if asyncio.get_running_loop().time() >= deadline:
                return False
            await asyncio.sleep(0.1)
        return True

    async def locked(self, bot: str, work: Callable[[Held], T]) -> T:
        """`work(held)` under the agent's lock, in a worker thread, to its end whatever happens to the request.

        The request may be cancelled while it waits for the lock (it then holds nothing and writes nothing), but not
        once it holds it: the write and the lock's release run in a task of their own, which the request only waits
        for (a cancel scope's shield does not hold against asyncio's own Task.cancel, and the thread would write on
        after the lock was let go). The writer's lease is taken first: raises NoLease while another process holds it,
        and Quiesced while the server holds the writer still."""
        if _HOLDING.get() is None and not await self._leased():
            raise NoLease("another process still writes the Knowledge Base")
        if self.quiet:
            raise Quiesced("the server holds the Knowledge Base's writer still")
        token = await self.locks.acquire(bot)

        async def section() -> T:
            _HOLDING.set(bot)
            try:
                return await anyio.to_thread.run_sync(work, token, limiter=self._limit())
            finally:
                self.locks.release(token)

        task = asyncio.ensure_future(section())
        self._running.add(task)
        task.add_done_callback(self._settled)
        return await asyncio.shield(task)

    def _settled(self, task: asyncio.Future[Any]) -> None:
        self._running.discard(task)
        # A write whose request was cancelled still ends: its outcome is nobody's to read.
        if not task.cancelled():
            task.exception()

    def read_held(self, writer: KnowledgeWriter, held: Held, bot: str) -> Stored:
        """The writer's read (a damaged file set aside) of the agent whose lock `held` is: for what runs under it, such
        as a write's reply view, which never takes the lock again."""
        if held.bot != bot or not self.locks.holds(held):
            raise LockMisuse("a read under a lock this token does not hold")
        return writer.read(bot)

    async def read(self, writer: KnowledgeWriter, bot: str) -> Stored:
        """The writer's read of an agent's store from outside its lock: taken for the read."""
        return await self.locked(bot, lambda held: self.read_held(writer, held, bot))

    def _may_commit(self, request: Request, rid: str | None) -> Callable[[], bool]:
        """Asked from the write's thread just before each rename or removal that commits it: the connection is open,
        and for a request the server holds in flight (`rid`), the server still waits for it."""
        host = self.host

        def may_commit() -> bool:
            if anyio.from_thread.run(request.is_disconnected):
                return False
            if rid is None:
                return True
            if host is None:
                return False
            try:
                anyio.from_thread.run(host.ask, rid, COMMIT_PATH, dict[str, object]())
            except HostError:
                return False
            return True

        return may_commit

    def writer_for(self, node: NodeQuestions, request: Request, rid: str | None = None) -> KnowledgeWriter:
        """The writer one request's work runs on: `rid`, the request the server holds in flight for it, if any."""
        commit = self._may_commit(request, rid)
        lease = cast(WriterLease, self.lease)
        return KnowledgeWriter(
            self.data_dir, node, log=self.log, may_commit=commit, alive=self.alive, leased=lease.held, pause=self.pause
        )

    async def _quiesce(self, request: Request) -> dict[str, object]:
        hold = _object(await _body(request, QUIESCE_BODY_MAX)).get("hold")
        if not isinstance(hold, bool):
            raise _Refused(400, "hold must be true or false")
        self.quiet = hold
        while hold and self.locks.busy():
            await asyncio.sleep(0.01)
        return {"quiet": hold}

    async def _add_document(self, request: Request, host: HostClient, *, pdf: bool) -> dict[str, object]:
        write = document_write(await _body(request, 4 + HEADER_MAX + FILE_MAX), pdf=pdf)
        rid = cast(Principal, request.state.principal).request_id
        node = HostNode(host, rid)
        writer = self.writer_for(node, request, rid)
        try:
            return await self.locked(write.bot, lambda held: self._write_document(node, writer, write))
        except Quiesced:
            return {"status": 503, "body": QUIESCED}

    def _write_document(self, node: HostNode, writer: KnowledgeWriter, write: DocumentWrite) -> dict[str, object]:
        # Under the lock: an agent deleted meanwhile, or a caller who may no longer edit, writes nothing.
        if node.rights(write.bot).get("canEdit") is not True:
            return {"status": 403, "body": CANNOT_EDIT}
        try:
            stored = writer.read(write.bot)
            if stored.off:
                return {"status": 409, "body": SWITCHED_OFF}
            result = writer.add_document(
                write.bot,
                write.name,
                write.kind,
                write.data,
                write.passages,
                write.pages,
                write.labels,
                write.replaces,
                stored,
            )
            if result != "same-name":
                return {"result": result}
            # The id the route names is of the file read under this lock, not of a later write's (nothing was written).
            same = writer.same_name(write.bot, write.name, stored)
            return {"result": result, **({"documentId": same} if same is not None else {})}
        except StoreNewer:
            return {"refused": "newer"}
        except StoreUnavailable as error:
            return {"refused": "unavailable", **({"code": error.code} if error.code is not None else {})}

    async def _delete_bot(self, request: Request) -> dict[str, object]:
        bot = _object(await _body(request, DELETE_BOT_BODY_MAX)).get("bot")
        if not isinstance(bot, str) or not _BOT_ID.fullmatch(bot):
            raise _Refused(400, "bot must be an agent id")
        writer = self.writer_for(_NoNode(), request)
        try:
            return await self.locked(bot, lambda held: self._remove_bot(writer, bot))
        except Quiesced:
            return {"failed": "quiesced"}

    @staticmethod
    def _remove_bot(writer: KnowledgeWriter, bot: str) -> dict[str, object]:
        try:
            writer.delete_for_bot(bot)
        except FsError as error:
            return {"failed": error.code}
        except StoreUnavailable as error:
            return {"failed": error.code or "unknown"}
        except NotCommitted:
            return {"failed": "not-committed"}
        return {}
