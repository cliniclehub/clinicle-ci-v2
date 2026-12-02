"""Ask, served: POST /api/bots/<id>/knowledge/ask (be/ai/server/routes/bot-knowledge.ts), Slice 4 step b2.

The Node server forwards Ask (python-app/groups.ts `knowledge-ask`) only after its own steps before the body (the agent,
the right to ask, the switch) and the body's read; everything that decides, sends, records or answers stays there, on
its session and the agent's one lock (routes/knowledge-ask-bridge.ts). The server answers the asker itself: it never
sends on this app's reply. This app runs the answer's pipeline only (answer.py, the port shadow-checked in Slice 4b1):

1. `/v1/kb-ask-begin`: `{}` (the question and scope are the body the server read, never this request's), or
   `{busy: true}` when ASKS_AT_ONCE answers are running here already, so the server answers this one itself as it
   does in TypeScript mode. The server answers the session (the question as it trimmed it, the files in scope, the
   masking, one part at a time or not, ranking or not, the ids of every file the agent's Ask could search, and an
   epoch that changes whenever what it holds secret does), or that it answered the request (Ask's refusal, the
   question answered there: a library a held secret could be rebuilt from never leaves it), or that the request ended.
2. The pipeline, in a worker thread on its own limiter (never the pool the store reads use), each model call and
   ranking asked of the server (`/v1/kb-ask-generate`, `/v1/kb-ask-rank`) from the thread with anyio.from_thread.run.
   The server makes each call as Ask makes it (the checks, the data-protection guard, the time limit) and gives the
   reply, or that the call failed (`failed`): it has then decided the outcome as Ask maps that error and answered the
   request with it, or the request ended. The pipeline stops there (`Stopped`, which it never catches): nothing more is
   asked, nothing retried.
3. `/v1/kb-ask-finish` with the answer, `{error: "invalid-reply"}` (the model's reply never parsed, twice) or
   `{failed: true}` (this app failed): the server's checks after an answer and its sources filled in from stored data,
   and the server answers the request.

While the server turned the app's vectors on (Slice 4d2), a session carries `embedding` (the loopback Ollama, its
model and keep_alive) and this app ranks itself (vectors.py, Node's ranking ported): `/v1/kb-ask-rank-permit` with the
queries and passages first (every check `rank` makes), then `/v1/kb-ask-rank-check` by place before each batch it sends
the embedding model and before it stores vectors; `{held: true}` ends that ranking (the pipeline answers without it, as
Node's does) and nothing more of it is sent. The asker leaving, or the server answering the request, cuts the embedding
call and counts no failure against the model (no back-off), as the caller's signal does in Node.

Before it chooses the pool it ranks, the pipeline asks which passages have a vector already (`/v1/kb-ask-cached`, by
the hash each is stored under; the server answers it in both modes), as Ask's own ranking does. A ranking's passages
too large to send back as text are named the same way (`ids` in place of `passages`, to either question).
Every reply is JSON and private (`cache-control: private, no-store`), this app's own faults too, though the server sends
none of them on. Nothing is written to disk, and no question, file or reply is logged.
"""

from __future__ import annotations

import asyncio
import json
import re
import sys
from collections.abc import Sequence
from dataclasses import dataclass, field
from typing import Final, cast

import anyio
import anyio.from_thread
import anyio.to_thread
from starlette.requests import Request
from starlette.responses import Response
from starlette.types import Message, Receive, Scope, Send

from ..core.host import HostClient, HostError
from ..core.js_response import JsJSONResponse
from ..core.jscompat import UNDEFINED
from ..core.principal import Principal
from . import ranking
from .answer import Answer, InvalidKnowledgeReply, Ranking, answer_from_knowledge
from .served_vectors import Embedding, ServedVectors, embedding_of
from .vectors import CallerSignal, passage_id

ASK_PATH: Final = "/api/bots/{bot}/knowledge/ask"
# bot-knowledge.ts KNOWLEDGE_ROUTE with the `ask` target and nothing after it (groups.ts KNOWLEDGE_ASK_PATH).
_ASK_PATH: Final = re.compile(r"/api/bots/([0-9A-Za-z_-]{1,128})/knowledge/ask")
_NO_STORE: Final = {"cache-control": "private, no-store"}
# Answers this app runs at once, each in a worker thread that holds one of the host client's connections (32, shared
# with every other route) while the server makes its call: half of them, so another route always finds one. Ask answers
# one question per agent at a time (the server's lock); past this many agents asking at once, the server answers.
ASKS_AT_ONCE: Final = 16
# The reply once the server answered the request: it never sends this on. Private and an error, should it ever be read.
_ENDED: Final = {"error": "This question's answer was given by the server."}
_FAILED: Final = {"error": "The Python app could not answer this question."}

_BEGIN: Final = "/v1/kb-ask-begin"
_GENERATE: Final = "/v1/kb-ask-generate"
_RANK: Final = "/v1/kb-ask-rank"
_PERMIT: Final = "/v1/kb-ask-rank-permit"
_CHECK: Final = "/v1/kb-ask-rank-check"
_CACHED: Final = "/v1/kb-ask-cached"
# The most strings one question to the server may list (host.ts LIST_MAX).
_LIST_MAX: Final = 200_000
# The most characters of passages a ranking's question sends as their text. A pool holds every passage with a vector,
# so a large library's would pass the host socket's body limit (host.ts BODY_MAX, 32 MiB; JSON writes a character in 6
# bytes at most): past this they are named by hash, as `cached` names them.
_TEXT_MAX: Final = 4_000_000
_FINISH: Final = "/v1/kb-ask-finish"


def _json(status: int, body: object) -> Response:
    return JsJSONResponse(body, status_code=status, headers=_NO_STORE)


def _log(event: str, **fields: object) -> None:
    """One line, never a question, a file's text or a reply."""
    print(json.dumps({"service": "clinicle-app", "event": event, **fields}), file=sys.stderr)


class Stopped(Exception):
    """The server took the answer from this app (a call failed, the time limit came, the asker left): it decided the
    outcome and answered the request, or the request ended. The pipeline never catches it; nothing more is asked."""

    def __init__(self, kind: str) -> None:
        super().__init__(f"the server stopped this answer ({kind})")
        self.kind = kind


@dataclass(frozen=True)
class Session:
    """What `/v1/kb-ask-begin` gives to answer on (knowledge-ask-bridge.ts AskBegun's session)."""

    question: str
    documents: list[dict[str, object]]
    hosted: bool
    individual: bool
    ranking: bool
    library: frozenset[str] = frozenset()
    held_epoch: int = 0
    # Where this app ranks itself (Slice 4d2); None while the server ranks.
    embedding: Embedding | None = None


def _strings(value: object) -> bool:
    return isinstance(value, list) and all(isinstance(item, str) for item in cast(list[object], value))


def session_of(raw: object) -> Session:
    """The session as the server gave it; a HostError when it is not one."""
    fields = cast(dict[str, object], raw) if isinstance(raw, dict) else {}
    question, documents = fields.get("question"), fields.get("documents")
    library, epoch = fields.get("library"), fields.get("heldEpoch")
    flags = [fields.get(name) for name in ("hosted", "individual", "ranking")]
    if not isinstance(question, str) or not isinstance(documents, list) or not all(isinstance(f, bool) for f in flags):
        raise HostError(f"the server answered {_BEGIN} with no session")
    if not _strings(library) or isinstance(epoch, bool) or not isinstance(epoch, int):
        raise HostError(f"the server answered {_BEGIN} with no library")
    files: list[dict[str, object]] = []
    for document in cast(list[object], documents):
        one = cast(dict[str, object], document) if isinstance(document, dict) else {}
        named = isinstance(one.get("id"), str) and isinstance(one.get("name"), str)
        if not named or not _strings(one.get("passages")):
            raise HostError(f"the server answered {_BEGIN} with a file that is not one")
        files.append({"id": one["id"], "name": one["name"], "passages": one["passages"]})
    known = frozenset(cast(list[str], library))
    embedding = embedding_of(fields["embedding"], _BEGIN) if "embedding" in fields else None
    return Session(question, files, flags[0] is True, flags[1] is True, flags[2] is True, known, epoch, embedding)


def _ranked(queries: object, passages: list[str]) -> dict[str, object]:
    """A ranking's question: the queries, and the passages as their text or, for a large pool, by hash."""
    if sum(map(len, passages)) <= _TEXT_MAX:
        return {"queries": queries, "passages": passages}
    return {"queries": queries, "ids": [passage_id(passage) for passage in passages]}


def _stopped(answer: dict[str, object]) -> Stopped:
    """What a call's answer says when it holds no result: `{failed: kind}` (the outcome decided and answered)."""
    failed = answer.get("failed")
    if not isinstance(failed, str):
        raise HostError("the server answered a call with neither a result nor a failure")
    return Stopped(failed)


async def _watch(receive: Receive, signal: CallerSignal) -> None:
    """Aborts `signal` once the server ends the request (it answered it, or the asker left): its connection closes."""
    message: Message = await receive()
    while message["type"] != "http.disconnect":
        message = await receive()
    signal.abort()


@dataclass
class AskEndpoint:
    """An ASGI app for Ask's path; Starlette routes each method here, and only POST is forwarded."""

    host: HostClient
    limiter: anyio.CapacityLimiter = field(default_factory=lambda: anyio.CapacityLimiter(ASKS_AT_ONCE))
    # Answers begun here and not yet finished: at the limiter's size, the server answers the next one itself.
    running: int = 0
    # This app's own embeddings and vector database, only when the launch line turned them on (Slice 4d2).
    vectors: ServedVectors | None = None

    async def _rank_here(
        self, rid: str, embedding: Embedding, queries: list[str], passages: list[str], signal: CallerSignal
    ) -> list[list[float]] | None:
        """One ranking in this app (Slice 4d2): the server's permit, then Node's ranking, each batch and the vectors'
        storing checked with the server first. Stopped once the server stops the answer or the request ends."""
        vectors = self.vectors
        if vectors is None:
            raise HostError("the server asked this app to rank, which has no vector database")
        permitted = await self.host.kb_ask(rid, _PERMIT, _ranked(queries, passages))
        if permitted.get("permit") is not True:
            raise _stopped(permitted)
        ended: list[str] = []

        async def may_send(asked: Sequence[int], sent: Sequence[int]) -> bool:
            try:
                answer = await self.host.kb_ask(rid, _CHECK, {"queries": list(asked), "passages": list(sent)})
            except HostError:  # the request ended (or the server is gone): as the caller leaving, nothing more is sent
                ended.append("ended")
                return False
            if answer.get("send") is True:
                return True
            if answer.get("held") is not True:  # the answer failed, or no answer: never a failure of the model's
                ended.append(str(answer.get("failed", "unreadable")))
            return False

        vectors.ranked += 1
        ranking_here = vectors.client.ranking(
            embedding.url, vectors.store, signal=signal, model=embedding.model, keep_alive=embedding.keep_alive,
            may_send=may_send,
        )  # fmt: skip
        ranked = await ranking_here(queries, passages)
        if ended or signal.aborted:
            raise Stopped(ended[0] if ended else "aborted")
        return ranked

    def _answer(self, rid: str, session: Session, signal: CallerSignal) -> dict[str, object] | None:
        """The pipeline on the session, in a worker thread: what finish is told, or None when the server stopped it."""

        def ask(path: str, question: dict[str, object]) -> dict[str, object]:
            return anyio.from_thread.run(self.host.kb_ask, rid, path, question)

        def generate(prompt: str) -> object:
            answer = ask(_GENERATE, {"prompt": prompt})
            reply = answer.get("reply")
            if isinstance(reply, str):
                return reply
            raise _stopped(answer)

        def rank(queries: list[object], passages: list[str]) -> object:
            if session.embedding is not None:
                asked = cast(list[str], queries)
                return anyio.from_thread.run(self._rank_here, rid, session.embedding, asked, passages, signal)
            answer = ask(_RANK, _ranked(queries, passages))
            if "output" in answer:
                return answer["output"]
            if "failed" in answer:
                raise _stopped(answer)
            # The server's ranking gave undefined, which JSON leaves out.
            return UNDEFINED

        def cached(passages: list[str]) -> object:
            if len(passages) > _LIST_MAX:  # none known: only the lexical pool is ranked, as before it was asked
                return [False for _ in passages]
            answer = ask(_CACHED, {"ids": [passage_id(passage) for passage in passages]})
            flags = answer.get("cached")
            if isinstance(flags, list) and len(cast(list[object], flags)) == len(passages):
                return cast(list[object], flags)
            raise _stopped(answer)

        ranked = Ranking(rank, cached) if session.ranking else None
        try:
            answered: Answer = answer_from_knowledge(
                session.question, session.documents, generate, ranked, session.individual, session.hosted
            )
        except Stopped:
            return None
        except HostError:
            raise
        except InvalidKnowledgeReply:
            return {"error": "invalid-reply"}
        except Exception as error:  # the port failed: the server answers it as Ask answers any other error (503)
            _log("kb-ask", failed=type(error).__name__)
            return {"failed": True}
        return {"answer": answered}

    async def respond(self, request: Request, receive: Receive) -> Response:
        principal = request.state.principal
        assert isinstance(principal, Principal)
        rid = principal.request_id
        raw_path: bytes = request.scope.get("raw_path") or request.url.path.encode("utf-8")
        path = raw_path.decode("latin-1")
        target = _ASK_PATH.fullmatch(path)
        if request.method != "POST" or target is None:
            return _json(404, {"error": f"no route: {request.method} {path}"})
        if self.running >= self.limiter.total_tokens:
            await self.host.kb_ask(rid, _BEGIN, {"busy": True})
            return _json(500, _ENDED)
        self.running += 1
        try:
            begun = await self.host.kb_ask(rid, _BEGIN, {})
            if begun.get("ended") is True:
                return _json(500, _ENDED)
            session = session_of(begun.get("session"))
            ranking.served(target[1], session.library, session.held_epoch)
            signal = CallerSignal()
            watching = asyncio.ensure_future(_watch(receive, signal)) if session.embedding is not None else None
            try:
                result = await anyio.to_thread.run_sync(self._answer, rid, session, signal, limiter=self.limiter)
            finally:
                if watching is not None:
                    watching.cancel()
            if result is not None:
                await self.host.kb_ask(rid, _FINISH, result)
            return _json(500, _ENDED)
        finally:
            self.running -= 1

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        try:
            response = await self.respond(Request(scope, receive), receive)
        except HostError:
            # The server stopped or ended the answer, or was out of reach: it answers the asker itself.
            response = _json(500, _ENDED)
        except Exception as error:  # every reply stays JSON and private
            _log("kb-ask", failed=type(error).__name__)
            response = _json(500, _FAILED)
        await response(scope, receive, send)
