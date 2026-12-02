"""The Knowledge Base's write routes, ports of be/ai/server/routes/bot-knowledge.ts: PUT .../knowledge/enabled, POST
.../knowledge, PATCH and DELETE .../knowledge/<file id> and DELETE .../knowledge/damaged, with the same statuses,
bodies and headers (`cache-control: private, no-store` on each); and routes.py's reads while this app is the writer.

The Node server forwards the writes (groups.ts `knowledge-write`) only while this app is the store's writer, after the
route's own steps before the body (bot-knowledge.ts writePrelude: the agent, the right, for an upload the switch).
Here, in the route's order: the body's schema (400); then, under the agent's lock (write_routes.py), in a worker
thread, the right asked again (`/v1/kb-rights`, with the Data Room's files for the reply's view: the route reads its
rights in one synchronous step, so one answer stands for them all), the store read (a damaged file set aside once Node
says those bytes do not parse), the write (writer.py), the vectors' preparation where the route starts it
(`/v1/kb-prepare-vectors`), and the reply view's reads; then, the lock let go, the view's readiness for someone who may
ask a Knowledge Base that is on. A DELETE's body is never read, and an upload's switch is not checked again after its
body, as the route does neither. An agent deleted while a write waited for its lock has no rights: 403 where the route
checks them again after the body, and 404 "No such agent." for a DELETE, which the route answers so once it is gone.
"""

from __future__ import annotations

import json
import re
import sys
from collections.abc import Callable, Mapping
from dataclasses import dataclass
from functools import partial
from typing import Final, Literal, cast

from starlette.requests import Request
from starlette.responses import Response

from ..core.host import HostClient, HostError, HostThrew
from ..core.jscompat import JsonSyntaxError, js_json_loads
from ..core.principal import Principal
from .routes import (
    CANNOT_EDIT,
    NO_SUCH_AGENT,
    SOURCE_REMOVED,
    STORE_NEWER,
    Refused,
    Rights,
    StoreReads,
    no_store_json,
    rights_of,
    store_reads_from_node,
    store_unavailable,
    view_body,
    with_readiness,
)
from .store import Damaged, NodeRead, StoreNewer, damaged_copies
from .write_routes import (
    NO_LEASE,
    QUIESCED,
    SWITCHED_OFF,
    HostNode,
    KnowledgeWriteEndpoint,
    LockMisuse,
    NoLease,
    Quiesced,
)
from .writer import (
    Edit,
    Edited,
    FsError,
    KnowledgeWriter,
    NotCommitted,
    StoreUnavailable,
    Upload,
    parse_edit,
    parse_enabled,
    parse_upload,
)

# groups.ts knowledgeWriteTarget's paths, but for the PDF upload (the Node server's own route).
_WRITE_PATH: Final = re.compile(r"/api/bots/([0-9A-Za-z_-]{1,128})/knowledge(?:/(enabled|damaged|[a-f0-9]{64}))?")
Op = Literal["enabled", "upload", "edit", "remove", "damaged"]
CANNOT_SWITCH: Final = {
    "error": "Only an admin or the manager of this agent\N{RIGHT SINGLE QUOTATION MARK}s department can switch its "
    "Knowledge Base on or off."
}
_SAY_ENABLED: Final = {"error": "Say whether the Knowledge Base is on (enabled: true or false)."}
_BAD_UPLOAD: Final = {"error": "Choose a UTF-8 TXT, Markdown, or CSV file up to 128 KB."}
_KNOWN_EXTENSIONS: Final = (
    ".txt, .md, .markdown, .csv, .pdf, .docx, .xlsx, .pptx, .html, .htm, .png, .jpg, .jpeg, .tif, .tiff"
)
_BAD_EDIT: Final = {"error": f"Give the file a name ending in {_KNOWN_EXTENSIONS}, or UTF-8 text up to 128 KB."}
_SAME_CONTENT: Final = {"error": "A source with the same content is already in this Knowledge Base."}
_UPLOAD_REFUSED: Final[dict[str, tuple[int, Mapping[str, object]]]] = {
    "replace-missing": (
        409,
        {
            "code": "knowledge_scope_changed",
            "error": "The file you chose to replace is no longer in the Knowledge Base.",
        },
    ),
    "same-content": (409, _SAME_CONTENT),
    "unsearchable": (422, {"error": "This file has no searchable text."}),
    "full": (422, {"error": "This Knowledge Base holds up to 32 files."}),
}
# bot-knowledge.ts notTextError for a document of another kind than PDF.
_NOT_TEXT_DOCUMENT: Final = {
    "code": "knowledge_not_text",
    "error": "This file can be renamed or replaced, not edited as text.",
}
_SAME_NAME: Final = "A source with this name already exists. Replace it, or rename the new file."
_EDIT_REFUSED: Final[dict[str, tuple[int, Mapping[str, object]]]] = {
    "missing": (404, {"code": "knowledge_scope_changed", "error": "This source is no longer in the Knowledge Base."}),
    "same-name": (
        409,
        {"code": "knowledge_same_name", "error": "Another source already has this name. Choose another name."},
    ),
    "same-content": (409, _SAME_CONTENT),
    "unsearchable": (422, {"error": "This text has no searchable words."}),
    "other-type": (
        422,
        {
            "code": "knowledge_other_type",
            "error": f"Keep the file type when renaming ({_KNOWN_EXTENSIONS}): the type decides how the file is read.",
        },
    ),
    "not-text": (422, {"code": "knowledge_not_text", "error": "A PDF can be renamed or replaced, not edited as text."}),
}


def write_op(method: str, target: str | None) -> Op | None:
    """The write a request makes, as the route tells them apart (groups.ts knowledgeWriteTarget), PDF aside."""
    if target == "enabled":
        return "enabled" if method == "PUT" else None
    if target == "damaged":
        return "damaged" if method == "DELETE" else None
    if target is None:
        return "upload" if method == "POST" else None
    return "edit" if method == "PATCH" else "remove" if method == "DELETE" else None


@dataclass(frozen=True)
class _Answer:
    """What a write comes to under the lock: its status and body, and for a view, the rights its readiness needs and
    the id the PATCH names last."""

    status: int
    body: dict[str, object]
    rights: Rights | None = None
    edited_id: str | None = None


def _refusal(status: int, body: Mapping[str, object]) -> _Answer:
    return _Answer(status, dict(body))


def _copies(writer: KnowledgeWriter, node: HostNode, bot: str) -> Damaged | None:
    """store.ts `damaged`, as the view shows it; Node's own read for a copy this port cannot read."""
    try:
        return damaged_copies(writer.data_dir, bot)
    except NodeRead:
        return store_reads_from_node(node.copies(bot), listed=False, damaged=True, enabled=False).damaged


def _held_reads(writer: KnowledgeWriter, node: HostNode, bot: str, *, listed: bool, damaged: bool) -> StoreReads:
    """bot-knowledge.ts storeRead's reads, under the agent's lock: the file (set aside if it does not parse), the
    damaged copies, the switch."""
    stored = writer.read(bot)
    copies = _copies(writer, node, bot) if damaged else None
    return StoreReads(stored.documents if listed else [], copies, not stored.off)


@dataclass
class KnowledgeWrites:
    """The write routes and the writer's reads, over the writer's endpoint (its lease, locks and commit checks)."""

    host: HostClient
    endpoint: KnowledgeWriteEndpoint

    async def read(self, request: Request, rid: str, bot: str, *, listed: bool, damaged: bool) -> StoreReads | None:
        """routes.WriterReads: under the agent's lock, a damaged file set aside once Node says those bytes do not
        parse; None while the writer is held still or another process holds its lease."""
        node = HostNode(self.host, rid)
        writer = self.endpoint.writer_for(node, request, rid)
        try:
            return await self.endpoint.locked(
                bot, lambda _held: _held_reads(writer, node, bot, listed=listed, damaged=damaged)
            )
        except (NoLease, Quiesced):
            return None

    async def respond(self, request: Request) -> Response:
        """routes.WriteRoutes."""
        principal = request.state.principal
        assert isinstance(principal, Principal)
        rid = principal.request_id
        raw_path: bytes = request.scope.get("raw_path") or request.url.path.encode("utf-8")
        path = raw_path.decode("latin-1")
        match = _WRITE_PATH.fullmatch(path)
        op = write_op(request.method, match[2]) if match is not None else None
        if match is None or op is None:
            return no_store_json(404, {"error": f"no route: {request.method} {path}"})
        if not self.endpoint.writer:
            return no_store_json(403, {"error": "this app is not the Knowledge Base's writer"})
        bot, target = match[1], match[2]
        node = HostNode(self.host, rid)
        writer = self.endpoint.writer_for(node, request, rid)
        try:
            if op in ("enabled", "upload", "edit"):
                # Read (and kept by the request) before a commit asks whether the server is still there: Starlette's
                # is_disconnected takes whatever message comes next, the body's too.
                await request.body()
            if op == "upload":
                # The route checks the switch before it reads an upload's body, and that read of the store sets a
                # damaged file aside, whatever the body turns out to be (the server's own check here renamed nothing,
                # and leaves a damaged file that says it was switched off to be refused here).
                reads = await self.read(request, rid, bot, listed=False, damaged=False)
                if reads is not None and not reads.enabled:
                    return no_store_json(409, SWITCHED_OFF)
            work = await _work(request, op, bot, target)
            if isinstance(work, Response):
                return work
            answer = await self.endpoint.locked(bot, lambda _held: work(writer, node))
        except Refused as refusal:
            return refusal.response
        except StoreNewer:
            return no_store_json(409, STORE_NEWER)
        except StoreUnavailable as error:
            return store_unavailable(error.code)
        except FsError as error:
            # rmSync's own error, which index.ts's handler answers with its message.
            return no_store_json(500, {"error": error.message})
        except NoLease:
            return no_store_json(503, NO_LEASE)
        except Quiesced:
            return no_store_json(503, QUIESCED)
        except (NotCommitted, LockMisuse) as error:
            # Nobody waits for this answer any more (the server answered, or is gone), or a lock taken twice.
            return no_store_json(500, {"error": str(error)})
        body = answer.body
        if answer.rights is not None:
            try:
                await with_readiness(self.host, rid, bot, answer.rights, body)
            except HostThrew:
                raise
            except HostError as error:
                # The write has landed: the server out of reach does not make it an error; the view goes without its
                # readiness.
                _warn("kb-write-readiness", error)
        if answer.edited_id is not None:
            body["editedId"] = answer.edited_id
        return no_store_json(answer.status, body)


Work = Callable[[KnowledgeWriter, HostNode], _Answer]


async def _work(request: Request, op: Op, bot: str, target: str | None) -> Work | Response:
    """The write to make under the lock, or the route's 400 for a body its schema refuses (read only for the writes
    that take one)."""
    if op == "remove":
        return partial(_remove, bot=bot, target=cast(str, target))
    if op == "damaged":
        return partial(_clear, bot=bot)
    asked = await _json_body(request)
    if op == "enabled":
        on = parse_enabled(asked)
        return no_store_json(400, _SAY_ENABLED) if on is None else partial(_switch, bot=bot, on=on)
    if op == "upload":
        upload = parse_upload(asked)
        return no_store_json(400, _BAD_UPLOAD) if upload is None else partial(_upload, bot=bot, upload=upload)
    change = parse_edit(asked)
    if change is None:
        return no_store_json(400, _BAD_EDIT)
    return partial(_edit, bot=bot, target=cast(str, target), change=change)


async def _json_body(request: Request) -> object:
    """The body the Node server read and sent on (JSON.stringify of what JSON.parse gave), read as JSON.parse reads
    it."""
    try:
        return js_json_loads((await request.body()).decode("utf-8", "replace"))
    except JsonSyntaxError:
        return None


def _warn(event: str, error: Exception) -> None:
    print(json.dumps({"service": "clinicle-app", "event": event, "error": str(error)}), file=sys.stderr, flush=True)


def _prepare(node: HostNode, bot: str) -> None:
    """`/v1/kb-prepare-vectors`, after the write landed: Node's own preparation never fails the write either."""
    try:
        node.prepare_vectors(bot)
    except HostError as error:
        _warn("kb-prepare-vectors", error)


def _rights(node: HostNode, bot: str, op: Op) -> Rights | _Answer:
    """The right asked again under the lock, as the route checks it after the body (and its view reads it)."""
    facts = node.rights(bot, data_room=True)
    if facts.get("exists") is not True:
        if op in ("remove", "damaged"):
            return _refusal(404, NO_SUCH_AGENT)
        return _refusal(403, CANNOT_SWITCH if op == "enabled" else CANNOT_EDIT)
    rights = rights_of(facts, "/v1/kb-rights")
    if op == "enabled" and not rights.can_switch:
        return _refusal(403, CANNOT_SWITCH)
    if op != "enabled" and not rights.can_edit:
        return _refusal(403, CANNOT_EDIT)
    return rights


def _view(writer: KnowledgeWriter, node: HostNode, bot: str, rights: Rights, edited_id: str | None = None) -> _Answer:
    """The reply's view (bot-knowledge.ts viewOf) up to its readiness, read under the lock the write holds."""
    reads = _held_reads(writer, node, bot, listed=rights.can_ask or rights.can_edit, damaged=rights.can_edit)
    return _Answer(200, view_body(rights, reads), rights, edited_id)


def _switch(writer: KnowledgeWriter, node: HostNode, bot: str, on: bool) -> _Answer:
    rights = _rights(node, bot, "enabled")
    if isinstance(rights, _Answer):
        return rights
    writer.set_enabled(bot, on, writer.read(bot))
    if on and rights.can_ask:
        _prepare(node, bot)
    return _view(writer, node, bot, rights)


def _upload(writer: KnowledgeWriter, node: HostNode, bot: str, upload: Upload) -> _Answer:
    rights = _rights(node, bot, "upload")
    if isinstance(rights, _Answer):
        return rights
    stored = writer.read(bot)
    result = writer.add(bot, upload, stored)
    if result == "same-name":
        # The route's second read, of every file: nothing was written since this one.
        same = writer.same_name(bot, upload.name, stored)
        return _Answer(
            409,
            {"code": "knowledge_same_name", **({"documentId": same} if same is not None else {}), "error": _SAME_NAME},
        )
    if result in _UPLOAD_REFUSED:
        status, body = _UPLOAD_REFUSED[result]
        return _refusal(status, body)
    _prepare(node, bot)
    return _view(writer, node, bot, rights)


def _edit(writer: KnowledgeWriter, node: HostNode, bot: str, target: str, change: Edit) -> _Answer:
    rights = _rights(node, bot, "edit")
    if isinstance(rights, _Answer):
        return rights
    stored = writer.read(bot)
    result = writer.edit(bot, target, change, stored)
    if isinstance(result, Edited):
        # The switch as the edit left it: as it was.
        if rights.can_ask and not stored.off:
            _prepare(node, bot)
        return _view(writer, node, bot, rights, result.id)
    if result == "unchanged":
        return _view(writer, node, bot, rights, target)
    if result == "not-text" and any(document["id"] == target and "kind" in document for document in stored.documents):
        return _refusal(422, _NOT_TEXT_DOCUMENT)
    status, body = _EDIT_REFUSED[result]
    return _refusal(status, body)


def _remove(writer: KnowledgeWriter, node: HostNode, bot: str, target: str) -> _Answer:
    rights = _rights(node, bot, "remove")
    if isinstance(rights, _Answer):
        return rights
    if not writer.remove(bot, target, writer.read(bot)):
        return _refusal(404, SOURCE_REMOVED)
    return _view(writer, node, bot, rights)


def _clear(writer: KnowledgeWriter, node: HostNode, bot: str) -> _Answer:
    rights = _rights(node, bot, "damaged")
    if isinstance(rights, _Answer):
        return rights
    writer.clear_damaged(bot)
    return _view(writer, node, bot, rights)
