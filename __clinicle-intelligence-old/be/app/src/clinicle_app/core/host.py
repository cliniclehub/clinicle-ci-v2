"""Asking the Node server, while answering one of its requests: the other end of be/ai/server/python-app/host.ts.

What a reader may see, the held secrets' scrub and the usage report's prices and budget stay the Node server's to
answer. Each question is signed with the launch key (HMAC-SHA256 over "host-v1." + payload) and names the forwarded
request it is for (`rid`), so the answer is always about that request's reader. The questions go over the Node
server's own Unix socket, never TCP.
"""

from __future__ import annotations

import base64
import hashlib
import hmac
import json
import secrets
import time
from collections.abc import Iterable, Sequence
from typing import Final, cast

import httpx

from ..records.views import Seen, Visibility, odd_thread_key
from .jscompat import UNDEFINED, JsonSyntaxError, js_json_dumps, js_json_loads
from .threads import in_thread

HOST_HEADER: Final = "x-clinicle-host"
_PREFIX: Final = b"host-v1."
_TIMEOUT_S: Final = 20.0
# The host socket takes at most 64 connections at once (host.ts HOST_CONNECTIONS_MAX): past this many, a question waits
# for a connection here rather than being turned away there. An idle connection is let go after 4 s, before the Node
# server's own 5 s keep-alive closes it, so a question is never written on one it is closing.
_CONNECTIONS: Final = httpx.Limits(max_connections=32, max_keepalive_connections=16, keepalive_expiry=4.0)
# What the host socket takes of one request's held-secret scrub (host.ts LIST_MAX, BODY_MAX, SCRUB_QUESTIONS_MAX): texts
# a question, bytes a question, and questions a request.
SCRUB_TEXTS_MAX: Final = 200_000
SCRUB_BODY_MAX: Final = 32 * 1024 * 1024
SCRUB_QUESTIONS_MAX: Final = 2
_SCRUB_OPEN: Final = b'{"texts":['
_SCRUB_CLOSE: Final = b"]}"
# Ask's questions (`/v1/kb-ask-*`, Slice 4b2) wait as long as the server's own answer can take: a model call or a
# ranking runs up to Ask's 120 s time limit. Above that limit, so the server's own answer (its 504 among them) always
# comes first; below the server's 180 s wait for this app's reply (python-app/groups.ts KNOWLEDGE_ASK_TIMEOUT_MS).
KB_ASK_TIMEOUT_S: Final = 150.0
_SCRUB_KEY: Final = b'{"texts":'


class HostError(RuntimeError):
    """The Node server did not answer a question; the request that needed it fails rather than guessing."""


class HostThrew(HostError):
    """A Knowledge Base step threw in the Node server (`/v1/kb-*` answers 500 with `thrown`): what the TypeScript route
    would have thrown there, so the route answers it as index.ts's error handler would, with its status and message."""

    def __init__(self, path: str, message: str, status: int) -> None:
        super().__init__(f"the server's {path} threw: {message}")
        self.message = message
        self.status = status


def _thrown(path: str, response: httpx.Response) -> HostThrew | None:
    """The error a 500 answer says a Knowledge Base step threw, or None for any other refusal."""
    if response.status_code != 500:
        return None
    try:
        answer = js_json_loads(response.content.decode("utf-8", "replace"))
    except JsonSyntaxError:
        return None
    thrown = cast(dict[str, object], answer).get("thrown") if isinstance(answer, dict) else None
    if not isinstance(thrown, dict):
        return None
    fields = cast(dict[str, object], thrown)
    message, status = fields.get("message"), fields.get("status", 500)
    if not isinstance(message, str) or isinstance(status, bool) or not isinstance(status, int | float):
        return None
    # A status json() could not send (not a whole number from 100 to 599) is answered 500.
    whole = isinstance(status, int) or status.is_integer()
    code = int(status) if whole else 500
    return HostThrew(path, message, code if 100 <= code <= 599 else 500)


def _seen(raw: object) -> dict[str, Seen]:
    records = cast(dict[str, dict[str, object]], raw if isinstance(raw, dict) else {})
    return {key: Seen(value.get("exists") is True, value.get("visible") is True) for key, value in records.items()}


def visibility_question(
    threads: Sequence[str], bots: Sequence[str], routines: Sequence[str] = (), odd: Sequence[object] = ()
) -> tuple[dict[str, object], list[object]]:
    """The `/v1/visibility` question for these ids, and the distinct odd thread ids in the order it asks of them."""
    question: dict[str, object] = {"threads": sorted(set(threads)), "bots": sorted(set(bots))}
    if routines:
        question["routines"] = sorted(set(routines))
    odd_values = list({odd_thread_key(value): value for value in odd}.values())
    if odd_values:
        question["odd"] = [{} if value is UNDEFINED else {"value": value} for value in odd_values]
    return question, odd_values


def visibility_from(answer: dict[str, object], odd_values: Sequence[object]) -> Visibility:
    """The reader's view as the server answered the question."""
    odd_hidden = cast(list[object], answer.get("oddHidden") or [])
    if len(odd_hidden) != len(odd_values):
        raise HostError("the server answered a different number of odd thread ids")
    return Visibility(
        filters_threads=bool(answer.get("filtersThreads")),
        hidden_threads=frozenset(cast(list[str], answer.get("hiddenThreads") or [])),
        bots=_seen(answer.get("bots")),
        routines=_seen(answer.get("routines")),
        odd_hidden={
            odd_thread_key(value): hidden is True for value, hidden in zip(odd_values, odd_hidden, strict=True)
        },
    )


def _b64url(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode("ascii")


def sign_host_request(
    key: bytes, rid: str, path: str, body: bytes, *, nonce: str | None = None, iat: int | None = None
) -> str:
    claims = {
        "rid": rid,
        "nonce": nonce or secrets.token_urlsafe(18),
        "iat": time.time_ns() // 1_000_000 if iat is None else iat,
        "path": path,
        "body": _b64url(hashlib.sha256(body).digest()),
    }
    payload = _b64url(json.dumps(claims, separators=(",", ":")).encode("utf-8"))
    mac = hmac.new(key, _PREFIX + payload.encode("ascii"), hashlib.sha256).digest()
    return f"v1.{payload}.{_b64url(mac)}"


def scrub_questions(texts: Iterable[str]) -> tuple[list[str], list[tuple[int, bytes]]]:
    """The distinct texts in order, and the `/v1/scrub-held` questions that ask them, as few as fit the host socket's
    limits on one: each its number of texts and its body."""
    unique = sorted(set(texts))
    whole = _whole_questions(unique)
    if whole is not None:
        return unique, whole
    questions: list[tuple[int, bytes]] = []
    parts: list[bytes] = []
    empty = len(_SCRUB_OPEN) + len(_SCRUB_CLOSE)
    size = empty
    for text in unique:
        part = cast(str, js_json_dumps(text)).encode("utf-8")
        if parts and (len(parts) == SCRUB_TEXTS_MAX or size + 1 + len(part) > SCRUB_BODY_MAX):
            questions.append((len(parts), _SCRUB_OPEN + b",".join(parts) + _SCRUB_CLOSE))
            parts, size = [], empty
        size += len(part) + (1 if parts else 0)
        parts.append(part)
    if parts:
        questions.append((len(parts), _SCRUB_OPEN + b",".join(parts) + _SCRUB_CLOSE))
    return unique, questions


def _whole_questions(unique: list[str]) -> list[tuple[int, bytes]] | None:
    """The questions when every run of SCRUB_TEXTS_MAX texts fits in one body (then they split only there), written
    whole by json's C encoder; None otherwise."""
    questions: list[tuple[int, bytes]] = []
    for start in range(0, len(unique), SCRUB_TEXTS_MAX):
        run = unique[start : start + SCRUB_TEXTS_MAX]
        try:
            listed = json.dumps(run, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
        except UnicodeEncodeError:  # a surrogate, which JSON.stringify escapes and json does not
            return None
        body = _SCRUB_KEY + listed + b"}"
        if len(body) > SCRUB_BODY_MAX:
            return None
        questions.append((len(run), body))
    return questions


class HostClient:
    def __init__(self, socket_path: str, key: bytes, *, network: httpx.AsyncBaseTransport | None = None) -> None:
        self._key = key
        self._transport = network or httpx.AsyncHTTPTransport(uds=socket_path, limits=_CONNECTIONS)
        self._client: httpx.AsyncClient | None = None

    def _http(self) -> httpx.AsyncClient:
        if self._client is None:
            self._client = httpx.AsyncClient(
                transport=self._transport, base_url="http://host", trust_env=False, timeout=_TIMEOUT_S
            )
        return self._client

    async def ask(self, rid: str, path: str, question: dict[str, object]) -> dict[str, object]:
        return await self._post(rid, path, cast(str, js_json_dumps(question)).encode("utf-8"))

    async def _post(self, rid: str, path: str, body: bytes, *, timeout: float = _TIMEOUT_S) -> dict[str, object]:
        headers = {HOST_HEADER: sign_host_request(self._key, rid, path, body), "content-type": "application/json"}
        try:
            response = await self._http().post(path, content=body, headers=headers, timeout=timeout)
        except httpx.HTTPError as error:
            raise HostError(f"the server did not answer {path}") from error
        if response.status_code != 200:
            thrown = _thrown(path, response)
            if thrown is not None:
                raise thrown
            raise HostError(f"the server refused {path}: {response.status_code} {response.text[:200]}")
        try:
            # Read as JSON.parse reads it, so a number the server sent is the same double here.
            answer = js_json_loads(response.content.decode("utf-8", "replace"))
        except JsonSyntaxError as error:
            raise HostError(f"the server answered {path} with no JSON") from error
        if not isinstance(answer, dict):
            raise HostError(f"the server answered {path} with no object")
        return cast(dict[str, object], answer)

    async def visibility(
        self,
        rid: str,
        threads: Sequence[str],
        bots: Sequence[str],
        routines: Sequence[str] = (),
        odd: Sequence[object] = (),
    ) -> Visibility:
        """The reader's view of these threads, bots and routines. `odd` holds thread ids a row has that are not
        strings (UNDEFINED for a row with none); each is asked of as it is, once."""
        question, odd_values = visibility_question(threads, bots, routines, odd)
        return visibility_from(await self.ask(rid, "/v1/visibility", question), odd_values)

    async def threads_shown(
        self, rid: str, threads: Sequence[str], odd: Sequence[object] = ()
    ) -> tuple[frozenset[str], dict[str, bool]]:
        """Which of these threads the reader may read (the trace routes' canSee), and of each odd thread id, by
        odd_thread_key."""
        odd_values = list({odd_thread_key(value): value for value in odd}.values())
        question: dict[str, object] = {
            "threads": sorted(set(threads)),
            "odd": [{} if value is UNDEFINED else {"value": value} for value in odd_values],
        }
        answer = await self.ask(rid, "/v1/threads-shown", question)
        odd_shown = cast(list[object], answer.get("oddShown") or [])
        if len(odd_shown) != len(odd_values):
            raise HostError("the server answered a different number of odd thread ids")
        shown = frozenset(cast(list[str], answer.get("shown") or []))
        return shown, {odd_thread_key(value): seen is True for value, seen in zip(odd_values, odd_shown, strict=True)}

    async def trace_live(self, rid: str) -> tuple[list[dict[str, object]], dict[str, object]]:
        """The recorder's running and just-ended turns, and each one's bot now."""
        answer = await self.ask(rid, "/v1/trace-live", {})
        turns, bots = answer.get("turns"), answer.get("bots")
        if not isinstance(turns, list) or not isinstance(bots, dict):
            raise HostError("the server answered /v1/trace-live with no turns")
        return cast(list[dict[str, object]], turns), cast(dict[str, object], bots)

    async def trace_titles(self, rid: str, roots: Sequence[dict[str, object]]) -> tuple[list[str], str | None]:
        """Each root's title from its conversation, in order, up to one the server could not read: then its error's
        message too."""
        if not roots:
            return [], None
        answer = await self.ask(rid, "/v1/trace-titles", {"roots": list(roots)})
        titles, error = answer.get("titles"), answer.get("error")
        if not isinstance(titles, list) or (error is not None and not isinstance(error, str)):
            raise HostError("the server answered /v1/trace-titles with no titles")
        count = len(cast(list[object], titles))
        if (error is None and count != len(roots)) or (error is not None and count >= len(roots)):
            raise HostError("the server answered a different number of titles")
        return cast(list[str], titles), error

    async def usage_facts(self, rid: str, want: Sequence[str]) -> dict[str, object]:
        """What the usage report reads of the server besides the ledger, in the order asked: `prices`, `budget` and
        `currency`, as routes/usage.ts reads them."""
        return await self.ask(rid, "/v1/usage-facts", {"want": list(want)})

    async def scrub_held(self, rid: str, texts: Iterable[str]) -> dict[str, str]:
        """Each text as the Node server's held-secret scrub leaves it. The questions are written in a worker thread: a
        busy year's report asks about 200,000 distinct texts."""
        unique, questions = await in_thread(scrub_questions, texts)
        if len(questions) > SCRUB_QUESTIONS_MAX:
            raise HostError(f"more texts to scrub than the server takes for one request ({len(unique)})")
        scrubbed: list[str] = []
        for count, body in questions:
            answer = cast(list[str], (await self._post(rid, "/v1/scrub-held", body)).get("texts") or [])
            if len(answer) != count:
                raise HostError("the server scrubbed a different number of texts")
            scrubbed.extend(answer)
        return dict(zip(unique, scrubbed, strict=True))

    async def kb_facts(self, rid: str, bot: str, *, data_room: bool) -> dict[str, object]:
        """Whether the agent exists and what the reader may do with its Knowledge Base (canEdit, canAsk, canSwitch),
        with the Data Room's files when `data_room` and the reader may ask or edit (bot-knowledge.ts `host.facts`)."""
        answer = await self.ask(rid, "/v1/kb-facts", {"bot": bot, "dataRoom": data_room})
        if not isinstance(answer.get("exists"), bool):
            raise HostError("the server answered /v1/kb-facts with no agent")
        return answer

    async def kb_bots(self, rid: str) -> list[dict[str, object]]:
        """The overview's agents in order, before their files are read: botId, name, section, canEdit, canSwitch."""
        bots = (await self.ask(rid, "/v1/kb-bots", {})).get("bots")
        if not isinstance(bots, list) or not all(isinstance(bot, dict) for bot in cast(list[object], bots)):
            raise HostError("the server answered /v1/kb-bots with no agents")
        return cast(list[dict[str, object]], bots)

    async def kb_store(self, rid: str, bot: str, want: Sequence[str]) -> dict[str, object]:
        """The store as Node reads it, in its order (`list`, `damaged`, `enabled`, each only when asked), for a file
        this app cannot read itself; or `{refused: "newer" | "unavailable"}`. Node sets a damaged file aside here."""
        return await self.ask(rid, "/v1/kb-store", {"bot": bot, "want": list(want)})

    async def kb_readiness(self, rid: str, bot: str) -> dict[str, object]:
        """The view's `model` (when there is a data-protection decision) and `readiness`, from one decision."""
        answer = await self.ask(rid, "/v1/kb-readiness", {"bot": bot})
        if not isinstance(answer.get("readiness"), dict):
            raise HostError("the server answered /v1/kb-readiness with no readiness")
        return answer

    async def kb_prepare_vectors(self, rid: str, bot: str) -> None:
        """Asks Node to embed the agent's passages in the background, as the view does; it answers at once."""
        await self.ask(rid, "/v1/kb-prepare-vectors", {"bot": bot})

    async def kb_ask(self, rid: str, path: str, question: dict[str, object]) -> dict[str, object]:
        """One of Ask's questions about the answer to this request (be/ai/server/routes/knowledge-ask-bridge.ts), with
        Ask's own wait: `/v1/kb-ask-begin` `{}` | `{busy: true}`, `-generate` `{prompt}`, `-rank` `{queries, passages}`
        (or `{queries, ids}`), `-cached` `{ids}`,
        `-finish` `{answer}` | `{error: "invalid-reply"}` | `{failed: true}`. The server's answer as it gave it."""
        if not path.startswith("/v1/kb-ask-"):
            raise ValueError(f"{path} is not one of Ask's questions")
        body = cast(str, js_json_dumps(question)).encode("utf-8")
        return await self._post(rid, path, body, timeout=KB_ASK_TIMEOUT_S)

    async def kb_vector(self, rid: str, path: str, question: dict[str, object]) -> dict[str, object]:
        """One question about a vectors' preparation the server runs here (be/ai/server/python-app/vectors.ts)."""
        if not path.startswith("/v1/kb-vector-"):
            raise ValueError(f"{path} is not a preparation's question")
        return await self.ask(rid, path, question)

    async def auto_state(self, rid: str) -> dict[str, object]:
        """What the request's automation route reads of the server's memory, chosen by the server from its path, with
        its reader's view of it."""
        return await self.ask(rid, "/v1/auto-state", {})

    async def platform_facts(self, rid: str, want: Sequence[str]) -> dict[str, object]:
        """What the agent platform's reads need that only the server has (python-app/platform-read.ts): the bots, the
        people, who may use which bot, which connection or tool has a stored secret (never the secret), and the like."""
        return await self.ask(rid, "/v1/platform-facts", {"want": list(want)})

    async def aclose(self) -> None:
        if self._client is not None:
            await self._client.aclose()
            self._client = None
