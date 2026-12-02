"""The shadow endpoint agrees with an answer the Node server would give, and says only which part differs."""

from __future__ import annotations

import asyncio
import copy
import json
import threading
import time
import uuid
from typing import Any

import pytest
from starlette.types import Message

from clinicle_app import shadow as shadow_module
from clinicle_app.chiefrouter.passages import passages_for_brief
from clinicle_app.chiefrouter.router import InvalidKnowledgeReply, Router, RouteRequest
from clinicle_app.core.jscompat import js_json_loads
from clinicle_app.core.principal import Principal, PrincipalVerifier, sign_principal
from clinicle_app.core.redact import redact_secrets_in_text
from clinicle_app.dataprotection.deidentify import deidentify
from clinicle_app.knowledgebase.answer import InvalidKnowledgeReply as AnswerInvalid
from clinicle_app.knowledgebase.answer import Ranking, answer_from_knowledge
from clinicle_app.knowledgebase.chunks import chunk, page_passages
from clinicle_app.knowledgebase.ranking import data_room_search
from clinicle_app.knowledgebase.retrieval import retrieval_trace
from clinicle_app.shadow import (
    ANSWERING_AT_ONCE,
    CHUNKING_AT_ONCE,
    RANKING_AT_ONCE,
    TEXT_AT_ONCE,
    MalformedShadow,
    ShadowEndpoint,
    compare,
    compare_answer,
    compare_chunk,
    compare_rank,
    compare_route,
    passages_digest,
)

HELD = "hunter2-pass"


def _held(text: str) -> str:
    return text.replace(HELD, "\u2022" * 6)


def test_a_held_secret_counts_as_one_secret_as_deidentify_counts_it() -> None:
    for text in (f"password {HELD}", f"MRN: 77812 then {HELD}", f"token=abcdefghijklmnop {HELD}", "no secret here"):
        node = deidentify(text, _held)  # what Node answers (the parity tests hold the port to Node)
        scrubbed = _held(text)
        assert compare("deidentify", scrubbed, scrubbed != text, node) == [], text


def test_a_different_answer_names_the_part_that_differs() -> None:
    node = deidentify("Patient Name: John Smith")
    assert compare("deidentify", "Patient Name: John Smith", False, {**node, "text": "Patient Name: John"}) == ["text"]
    assert compare("deidentify", "Patient Name: John Smith", False, {**node, "found": {"name": 2}}) == ["found"]
    assert compare("deidentify", "Patient Name: John Smith", False, "not an answer") == ["text", "found"]
    assert compare("redact", "token=abcdefghijklmnop", False, "token=abcdefghijklmnop") == ["text"]


KEY = b"k" * 32
# What the server signs for its comparisons (shadow.ts).
SERVER: dict[str, object] = {"kind": "loopback", "scopes": ["admin"], "trust": "service"}


def _principal(method: str, path: str, auth: dict[str, object], *, internal: bool = True) -> Principal:
    """The principal as the app's middleware reads it from a header signed with `auth`: the server's own (as shadow.ts
    signs it) unless `internal` is False, as forward.ts signs a forwarded request's."""
    now = time.time_ns() // 1_000_000
    claims = {"rid": str(uuid.uuid4()), "iat": now, "method": method, "path": path, "auth": auth}
    return PrincipalVerifier(KEY).verify(sign_principal(KEY, claims, internal=internal), method, path)


async def _ask(
    endpoint: ShadowEndpoint,
    library: str,
    body: bytes,
    method: str = "POST",
    *,
    auth: dict[str, object] | None = SERVER,
    internal: bool = True,
    chunk: int | None = None,
    gone: bool = False,
    reads: list[int] | None = None,
) -> tuple[int, Any]:
    """One request as the server sends it: `chunk` splits the body, `gone` disconnects once it is read, `reads` gets
    the size of each part read."""
    sent: list[Message] = []
    path = f"/internal/shadow/{library}"
    scope = {
        "type": "http",
        "method": method,
        "path": path,
        "path_params": {"library": library},
        "headers": [],
        "query_string": b"",
        "state": {} if auth is None else {"principal": _principal(method, path, auth, internal=internal)},
    }
    parts = [body[at : at + chunk] for at in range(0, len(body), chunk)] if chunk else [body]

    async def receive() -> Message:
        if parts:
            part = parts.pop(0)
            if reads is not None:
                reads.append(len(part))
            return {"type": "http.request", "body": part, "more_body": bool(parts)}
        if gone:
            return {"type": "http.disconnect"}
        return {"type": "http.request", "body": b"", "more_body": False}

    async def send(message: Message) -> None:
        sent.append(message)

    await endpoint(scope, receive, send)
    status = next(message["status"] for message in sent if message["type"] == "http.response.start")
    return status, json.loads(
        b"".join(message.get("body", b"") for message in sent if message["type"] == "http.response.body")
    )


def _call(endpoint: ShadowEndpoint, library: str, body: bytes, method: str = "POST", **options: Any) -> tuple[int, Any]:
    return asyncio.run(_ask(endpoint, library, body, method, **options))


def test_the_endpoint_counts_what_it_compared() -> None:
    endpoint = ShadowEndpoint()
    node = deidentify("Mr. Karim Haddad called the ward.")
    good = json.dumps({"text": "Mr. Karim Haddad called the ward.", "heldChanged": False, "output": node}).encode()
    assert _call(endpoint, "deidentify", good) == (200, {"match": True, "differs": []})
    bad = json.dumps(
        {"text": "Mr. Karim Haddad called the ward.", "heldChanged": False, "output": {"text": "x", "found": {}}}
    )
    assert _call(endpoint, "deidentify", bad.encode()) == (200, {"match": False, "differs": ["text", "found"]})
    assert endpoint.counts["deidentify"] == {"compared": 2, "differed": 1}
    assert _call(endpoint, "cron", good)[0] == 404
    assert _call(endpoint, "redact", b"{")[0] == 400
    assert _call(endpoint, "redact", json.dumps({"text": 5}).encode())[0] == 400
    assert _call(endpoint, "redact", good, method="GET")[0] == 405
    assert endpoint.counts["redact"] == {"compared": 0, "differed": 0}


def test_de_identify_and_redact_comparisons_run_off_the_event_loop_in_slots_of_their_own(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """De-identifying 256 KB took about half a second on the event loop, holding every other request and the server's
    liveness ping behind it (security review of the coexistence layer): each library now runs in a thread, at most
    TEXT_AT_ONCE at a time, one more refused at once as busy."""
    endpoint = ShadowEndpoint()
    on_loop: list[bool] = []
    real = shadow_module.compare

    def watched(library: str, text: str, held_changed: bool, output: object) -> list[str]:
        on_loop.append(threading.current_thread() is threading.main_thread())
        return real(library, text, held_changed, output)

    monkeypatch.setattr(shadow_module, "compare", watched)
    named = "Mr. Karim Haddad called the ward."
    deidentified = json.dumps({"text": named, "heldChanged": False, "output": deidentify(named)}).encode()
    token = "token=abcdefghijklmnop"  # noqa: S105 - a made-up value the redaction masks
    redacted = json.dumps({"text": token, "heldChanged": False, "output": redact_secrets_in_text(token)}).encode()
    assert _call(endpoint, "deidentify", deidentified) == (200, {"match": True, "differs": []})
    assert _call(endpoint, "redact", redacted) == (200, {"match": True, "differs": []})
    assert on_loop == [False, False]
    slots = endpoint._deidentifying  # pyright: ignore[reportPrivateUsage]
    taken = [slots.acquire(blocking=False) for _ in range(TEXT_AT_ONCE)]
    assert all(taken)
    try:
        assert _call(endpoint, "deidentify", deidentified) == (503, {"error": "busy"})
        assert _call(endpoint, "redact", redacted) == (200, {"match": True, "differs": []}), "redact has its own slots"
    finally:
        for _ in taken:
            slots.release()
    assert _call(endpoint, "redact", redacted, gone=True) == (503, {"error": "the server stopped waiting"})
    assert _call(endpoint, "deidentify", deidentified) == (200, {"match": True, "differs": []}), "every slot was let go"
    assert endpoint.counts["deidentify"] == {"compared": 2, "differed": 0}
    assert endpoint.counts["redact"] == {"compared": 2, "differed": 0}


def _bot(bot_id: str, name: str, description: str, passages: list[str] | None = None) -> dict[str, Any]:
    documents = [{"id": f"{bot_id}-1", "name": f"{bot_id}.md", "passages": passages}] if passages else []
    return {"botId": bot_id, "name": name, "description": description, "documents": documents}


CANDIDATES = [
    _bot(
        "dosage",
        "Dosage assistant",
        "Medication doses for adults and children.",
        ["The daily dose of ibuprofen is 1200 mg."],
    ),
    _bot("billing", "Billing", "Invoices, payments, insurance claims and refunds."),
    _bot("appointments", "Appointments", "Booking and cancelling appointments."),
]


def _routed(question: str, replies: list[str]) -> dict[str, Any]:
    """What the server sends for one routed question: the parity tests hold this port to the server, so the calls it
    makes here are the ones the server's router makes."""
    calls: list[dict[str, Any]] = []

    def generate(prompt: str, max_output_tokens: int) -> str:
        reply = replies[len(calls)] if len(calls) < len(replies) else '{"specialist":0}'
        calls.append({"prompt": prompt, "maxOutputTokens": max_output_tokens, "reply": reply})
        return reply

    output: dict[str, Any] = {"calls": calls}
    try:
        output["decision"] = Router().route(RouteRequest(question, copy.deepcopy(CANDIDATES), [], generate))
    except InvalidKnowledgeReply:
        output["error"] = "InvalidKnowledgeReply"
    # as it arrives: through JSON
    return js_json_loads(
        json.dumps({"input": {"question": question, "candidates": CANDIDATES, "history": []}, "output": output})
    )  # type: ignore[return-value]


def test_a_route_decided_from_the_servers_own_replies_matches() -> None:
    routed = _routed("Who handles refunds?", ['{"specialist":1}'])
    assert routed["output"]["decision"] == {"kind": "single", "botId": "billing"} and routed["output"]["calls"]
    assert compare_route(Router(), routed) == []
    invalid = _routed("Who handles refunds?", ["garbage", "still garbage"])
    assert invalid["output"] == {"calls": invalid["output"]["calls"], "error": "InvalidKnowledgeReply"}
    assert len(invalid["output"]["calls"]) == 2
    assert compare_route(Router(), invalid) == []


def test_a_route_names_what_differs() -> None:
    routed = _routed("Who handles refunds?", ['{"specialist":1}'])
    other = copy.deepcopy(routed)
    other["output"]["decision"] = {"kind": "single", "botId": "dosage"}
    assert compare_route(Router(), other) == ["decision"]
    reworded = copy.deepcopy(routed)
    reworded["output"]["calls"][0]["prompt"] += " "
    assert compare_route(Router(), reworded) == ["prompts"]
    budget = copy.deepcopy(routed)
    budget["output"]["calls"][0]["maxOutputTokens"] = 121
    assert compare_route(Router(), budget) == ["prompts"]
    fewer = copy.deepcopy(routed)
    fewer["output"]["calls"] = []
    assert compare_route(Router(), fewer) == ["calls", "decision"]  # the port would have asked the model
    more = copy.deepcopy(routed)
    more["output"]["calls"].append(dict(more["output"]["calls"][0]))
    assert compare_route(Router(), more) == ["calls"]
    thrown = copy.deepcopy(routed)
    thrown["output"] = {"calls": thrown["output"]["calls"], "error": "InvalidKnowledgeReply"}
    assert compare_route(Router(), thrown) == ["decision"]


def _asked(output: dict[str, Any] | None = None, **fields: object) -> dict[str, Any]:
    return {"input": {"question": "q", "candidates": [], "history": [], **fields}, "output": output or {"calls": []}}


CALL = {"prompt": "p", "maxOutputTokens": 120, "reply": "r"}


@pytest.mark.parametrize(
    "broken",
    [
        {}, {"input": [], "output": {}}, _asked({"calls": [], "decision": {}}, question=1),
        _asked({"calls": [], "decision": {}}, candidates={}), _asked({"calls": {}}),
        _asked({"calls": [{**CALL, "maxOutputTokens": "120"}], "decision": {}}),
        _asked({"calls": [{"prompt": "p", "maxOutputTokens": 120}], "decision": {}}),
        _asked({"calls": []}), _asked({"calls": [], "error": "Other"}),
        _asked({"calls": [], "decision": {}}, notes=3), _asked({"calls": [], "decision": {}}, habits=[]),
    ],
)  # fmt: skip
def test_a_route_the_server_would_not_send_is_refused(broken: dict[str, Any]) -> None:
    with pytest.raises(MalformedShadow):
        compare_route(Router(), broken)


def test_the_endpoint_compares_routes_and_counts_a_fault_in_the_port_as_a_difference() -> None:
    endpoint = ShadowEndpoint()
    routed = _routed("Who handles refunds?", ['{"specialist":1}'])
    assert _call(endpoint, "route", json.dumps(routed).encode()) == (200, {"match": True, "differs": []})
    assert _call(endpoint, "route", json.dumps({"input": {}}).encode())[0] == 400
    big = json.dumps({**routed, "pad": "x" * (2 * 1024 * 1024)}).encode()
    assert _call(endpoint, "redact", big)[0] == 413  # a text library's limit is 1 MB
    assert _call(endpoint, "route", big) == (200, {"match": True, "differs": []})  # a route's is 16 MB
    assert _call(endpoint, "route", b"x" * (16 * 1024 * 1024 + 1))[0] == 413

    def broken(request: RouteRequest) -> dict[str, object]:
        raise KeyError("a bug in the port")

    endpoint.router.route = broken  # type: ignore[method-assign]
    assert _call(endpoint, "route", json.dumps(routed).encode()) == (200, {"match": False, "differs": ["raised"]})
    assert endpoint.counts["route"] == {"compared": 3, "differed": 1}


def test_only_the_server_itself_may_ask() -> None:
    endpoint = ShadowEndpoint()
    routed = json.dumps(_routed("Who handles refunds?", ['{"specialist":1}'])).encode()
    owner = {"kind": "session", "scopes": ["admin"], "via": "cookie", "session": {"id": "s1", "teamRole": "owner"}}
    refused = (403, {"error": "only the server compares in shadow"})
    for auth in (None, owner, {"kind": "loopback", "scopes": ["admin"]}):  # none, a person, loopback without trust
        reads: list[int] = []
        assert _call(endpoint, "route", routed, auth=auth, reads=reads) == refused, auth
        assert reads == [], "refused before the body is read"
        assert _call(endpoint, "redact", b"{}", auth=auth) == refused
    # A forwarded request's principal, though loopback with service trust as the server's own is (a service caller's).
    for library, body in (("route", routed), ("redact", b"{}")):
        reads: list[int] = []
        assert _call(endpoint, library, body, internal=False, reads=reads) == refused, library
        assert reads == [], "refused before the body is read"
    assert endpoint.counts["route"] == {"compared": 0, "differed": 0}
    assert _call(endpoint, "route", routed) == (200, {"match": True, "differs": []})


def test_the_body_is_read_only_until_it_passes_the_limit() -> None:
    endpoint = ShadowEndpoint()
    reads: list[int] = []
    megabyte = 1024 * 1024
    assert _call(endpoint, "route", b"x" * (20 * megabyte), chunk=megabyte, reads=reads)[0] == 413
    assert reads == [megabyte] * 17, "16 MB for a route, and not one part more"
    reads.clear()
    assert _call(endpoint, "redact", b"x" * (3 * megabyte), chunk=megabyte // 4, reads=reads)[0] == 413
    assert len(reads) == 5, "1 MB for a text library"
    routed = json.dumps(_routed("Who handles refunds?", ['{"specialist":1}'])).encode()
    assert _call(endpoint, "route", routed, chunk=7) == (200, {"match": True, "differs": []})


def test_a_route_that_arrives_during_a_replay_is_refused_at_once_as_busy() -> None:
    endpoint = ShadowEndpoint()
    routed = json.dumps(_routed("Who handles refunds?", ['{"specialist":1}'])).encode()
    replaying, finish = threading.Event(), threading.Event()
    real = endpoint.router.route

    def slow(request: RouteRequest) -> dict[str, object]:
        replaying.set()
        finish.wait(5)
        return real(request)

    endpoint.router.route = slow  # type: ignore[method-assign]

    async def both() -> tuple[tuple[int, Any], tuple[int, Any]]:
        first = asyncio.create_task(_ask(endpoint, "route", routed))
        while not replaying.is_set():
            await asyncio.sleep(0.001)
        second = await _ask(endpoint, "route", routed)  # answered while the first still replays
        assert not first.done()
        finish.set()
        return await first, second

    first, second = asyncio.run(both())
    assert second == (503, {"error": "busy"})
    assert first == (200, {"match": True, "differs": []})
    assert endpoint.counts["route"] == {"compared": 1, "differed": 0}

    endpoint.router.route = real  # type: ignore[method-assign]
    assert endpoint._routing.acquire(blocking=False)  # held, as by a replay
    try:
        assert _call(endpoint, "route", routed) == (503, {"error": "busy"})
    finally:
        endpoint._routing.release()
    assert _call(endpoint, "route", routed) == (200, {"match": True, "differs": []})
    assert endpoint.counts["route"] == {"compared": 2, "differed": 0}


def test_a_route_the_server_stopped_waiting_for_is_not_replayed() -> None:
    endpoint = ShadowEndpoint()
    routed = json.dumps(_routed("Who handles refunds?", ['{"specialist":1}'])).encode()
    replayed: list[RouteRequest] = []
    real = endpoint.router.route

    def watched(request: RouteRequest) -> dict[str, object]:
        replayed.append(request)
        return real(request)

    endpoint.router.route = watched  # type: ignore[method-assign]
    assert _call(endpoint, "route", routed, gone=True) == (503, {"error": "the server stopped waiting"})
    assert replayed == [] and endpoint.counts["route"] == {"compared": 0, "differed": 0}
    assert _call(endpoint, "route", routed) == (200, {"match": True, "differs": []}), "the lock was let go"
    assert len(replayed) == 1


PROSE = "The ward opens at eight. Visitors sign the book at reception. " * 40
TOPICS = (
    "Fasting rules apply before surgery.",
    "Visitors sign in at reception.",
    "Dressings are changed daily.",
    "Pain is scored hourly.",
)
PAGES = [
    f"Clinic handbook, edition two\n{topic} " + f"Page {n} notes: {topic} " * 25 for n, topic in enumerate(TOPICS, 1)
]


def _chunked(kind: str = "text") -> dict[str, Any]:
    if kind == "text":
        return {"input": {"kind": "text", "name": "guide.md", "text": PROSE, "balanced": False},
                "output": {"passages": chunk("guide.md", PROSE)}}  # fmt: skip
    passages, pages = page_passages("handbook.pdf", PAGES)
    return {
        "input": {"kind": "pages", "name": "handbook.pdf", "texts": PAGES},
        "output": {"passages": passages, "pages": pages},
    }


def test_a_chunking_the_port_agrees_with_matches_and_a_changed_one_names_its_part() -> None:
    assert compare_chunk(_chunked()) == [] and compare_chunk(_chunked("pages")) == []
    assert len(_chunked("pages")["output"]["pages"]) >= 4, "every page has passages of its own"
    cut = _chunked()
    cut["output"]["passages"] = cut["output"]["passages"][:-1]
    assert compare_chunk(cut) == ["passages"]
    balanced = _chunked()
    balanced["input"]["balanced"] = True
    assert chunk("guide.md", PROSE, balanced=True) != chunk("guide.md", PROSE), "the prose cuts apart when balanced"
    assert compare_chunk(balanced) == ["passages"]
    paged = _chunked("pages")
    paged["output"]["pages"] = [page + 1 for page in paged["output"]["pages"]]
    assert compare_chunk(paged) == ["pages"]
    both = _chunked("pages")
    both["output"] = {"passages": [], "pages": []}
    assert compare_chunk(both) == ["passages", "pages"]


@pytest.mark.parametrize(
    "broken",
    [
        {}, {"input": {"kind": "text", "name": "a", "text": "b", "balanced": False}},
        {"input": {"kind": "zip"}, "output": {}},
        {"input": {"kind": "text", "name": 1, "text": "b", "balanced": False}, "output": {}},
        {"input": {"kind": "text", "name": "a", "text": "b", "balanced": "no"}, "output": {}},
        {"input": {"kind": "pages", "name": "a", "texts": ["x", 2]}, "output": {}},
    ],
)  # fmt: skip
def test_a_chunking_the_server_would_not_send_is_refused(broken: dict[str, Any]) -> None:
    with pytest.raises(MalformedShadow):
        compare_chunk(broken)


def test_the_endpoint_compares_chunks_with_the_structured_limit() -> None:
    endpoint = ShadowEndpoint()
    assert _call(endpoint, "chunk", json.dumps(_chunked()).encode()) == (200, {"match": True, "differs": []})
    assert _call(endpoint, "chunk", json.dumps(_chunked("pages")).encode()) == (200, {"match": True, "differs": []})
    assert _call(endpoint, "chunk", json.dumps({"input": {"kind": "zip"}, "output": {}}).encode())[0] == 400
    big = {"input": {"kind": "text", "name": "big.txt", "text": "Word " * 400_000, "balanced": False}}
    big["output"] = {"passages": chunk("big.txt", big["input"]["text"])}
    assert _call(endpoint, "chunk", json.dumps(big).encode()) == (200, {"match": True, "differs": []})  # 2 MB of text
    assert endpoint.counts["chunk"] == {"compared": 3, "differed": 0}


def test_a_fault_in_the_chunker_is_a_difference_and_a_busy_or_abandoned_one_is_refused(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    endpoint = ShadowEndpoint()
    body = json.dumps(_chunked()).encode()

    def broken(name: str, text: str, *, balanced: bool = False) -> list[str]:
        raise IndexError("a bug in the port")

    with monkeypatch.context() as patched:
        patched.setattr(shadow_module, "chunk", broken)
        assert _call(endpoint, "chunk", body) == (200, {"match": False, "differs": ["raised"]})
    taken = [endpoint._chunking.acquire(blocking=False) for _ in range(CHUNKING_AT_ONCE)]  # pyright: ignore[reportPrivateUsage]
    assert all(taken)
    try:
        assert _call(endpoint, "chunk", body) == (503, {"error": "busy"})
    finally:
        for _ in taken:
            endpoint._chunking.release()  # pyright: ignore[reportPrivateUsage]
    assert _call(endpoint, "chunk", body, gone=True) == (503, {"error": "the server stopped waiting"})
    assert _call(endpoint, "chunk", body) == (200, {"match": True, "differs": []}), "every slot was let go"
    assert endpoint.counts["chunk"] == {"compared": 2, "differed": 1}


LIBRARY = [
    {"id": "fees", "name": "Fees.md", "passages": ["Consultation costs forty dollars.", "Refunds take ten days."]},
    {"id": "rota", "name": "Rota.txt", "passages": ["Nurses start at eight."]},
]


def _ranked(kind: str, hosted: bool = True) -> dict[str, Any]:
    if kind == "brief":
        question = "What does a consultation cost?"
        return {"input": {"kind": "brief", "question": question, "hosted": hosted, "documents": LIBRARY},
                "output": {"brief": passages_for_brief(question, LIBRARY, hosted)}}  # fmt: skip
    hits = data_room_search("nurses start", LIBRARY, hosted, None)
    return {"input": {"kind": "search", "query": "nurses start", "hosted": hosted, "limit": None, "documents": LIBRARY},
            "output": {"hits": hits}}  # fmt: skip


def test_a_ranking_the_port_agrees_with_matches_and_a_changed_one_names_its_part() -> None:
    for kind in ("brief", "search"):
        for hosted in (True, False):
            assert compare_rank(_ranked(kind, hosted)) == [], (kind, hosted)
    assert "Fees.md" in _ranked("brief")["output"]["brief"] and _ranked("search")["output"]["hits"]
    brief = _ranked("brief")
    brief["output"]["brief"] += " "
    assert compare_rank(brief) == ["brief"]
    search = _ranked("search")
    search["output"]["hits"] = []
    assert compare_rank(search) == ["hits"]
    limited = _ranked("search")
    limited["input"]["limit"] = 0
    assert compare_rank(limited) == ["hits"], "a limit of 0 finds nothing"


@pytest.mark.parametrize(
    "broken",
    [
        {}, {"input": {"kind": "brief", "question": "q", "hosted": True, "documents": []}},
        {"input": {"kind": "sort", "hosted": True, "documents": []}, "output": {}},
        {"input": {"kind": "brief", "question": "q", "hosted": "yes", "documents": []}, "output": {}},
        {"input": {"kind": "brief", "question": 1, "hosted": True, "documents": []}, "output": {}},
        {"input": {"kind": "search", "query": "q", "hosted": True, "limit": "3", "documents": []}, "output": {}},
        {"input": {"kind": "search", "query": "q", "hosted": True, "limit": None, "documents": [{"id": "a"}]},
         "output": {}},
        {"input": {"kind": "brief", "question": "q", "hosted": True,
                   "documents": [{"id": "a", "name": "b", "passages": [1]}]}, "output": {}},
    ],
)  # fmt: skip
def test_a_ranking_the_server_would_not_send_is_refused(broken: dict[str, Any]) -> None:
    with pytest.raises(MalformedShadow):
        compare_rank(broken)


def test_the_endpoint_compares_rankings_one_at_a_time(monkeypatch: pytest.MonkeyPatch) -> None:
    endpoint = ShadowEndpoint()
    assert _call(endpoint, "rank", json.dumps(_ranked("brief")).encode()) == (200, {"match": True, "differs": []})
    assert _call(endpoint, "rank", json.dumps(_ranked("search", False)).encode()) == (
        200,
        {"match": True, "differs": []},
    )
    with monkeypatch.context() as patched:
        patched.setattr(shadow_module, "data_room_search", lambda *_: (_ for _ in ()).throw(IndexError("a bug")))
        assert _call(endpoint, "rank", json.dumps(_ranked("search")).encode()) == (
            200,
            {"match": False, "differs": ["raised"]},
        )
    taken = [endpoint._ranking.acquire(blocking=False) for _ in range(RANKING_AT_ONCE)]  # pyright: ignore[reportPrivateUsage]
    try:
        assert _call(endpoint, "rank", json.dumps(_ranked("brief")).encode()) == (503, {"error": "busy"})
        assert _call(endpoint, "chunk", json.dumps(_chunked()).encode())[0] == 200, "chunking has its own slots"
    finally:
        for _ in taken:
            endpoint._ranking.release()  # pyright: ignore[reportPrivateUsage]
    assert endpoint.counts["rank"] == {"compared": 3, "differed": 1}


def _answered(
    question: str = "What does a consultation cost? And refunds?",
    parts: list[str] | None = None,
    hosted: bool = True,
    follow_ups: list[int] | None = None,
) -> dict[str, Any]:
    """An answer's retrieval as the server shows it; the parity tests hold retrieval_trace to Node's own trace."""
    parts = ["What does a consultation cost?", "And refunds?"] if parts is None else parts
    follow_ups = [1] if follow_ups is None else follow_ups
    trace = dict(retrieval_trace(question, LIBRARY, hosted, parts, None, None, None, False, follow_ups))
    trace.pop("questionParts")
    request = {
        "kind": "answer", "question": question, "hosted": hosted, "ranking": False, "documents": LIBRARY,
        "parts": parts, "translated": None, "cached": None, "ranked": None, "followUps": follow_ups,
    }  # fmt: skip
    return js_json_loads(json.dumps({"input": request, "output": trace}))  # type: ignore[return-value]


def test_an_answer_retrieval_the_port_agrees_with_matches_and_a_changed_one_names_its_parts() -> None:
    assert compare_rank(_answered()) == [] and compare_rank(_answered(hosted=False)) == []
    assert _answered()["output"]["hasEvidence"] is True and _answered()["output"]["rows"][0]
    for part, key, value in (
        ("superseded", "superseded", ["fees"]), ("evidence", "hasEvidence", False), ("requests", "requests", []),
        ("lexical", "lexical", [[0, 0, 0]]), ("pool", "pool", [9]), ("rank", "rankQueries", ["q"]),
        ("rows", "rows", [[], []]), ("followUps", "followUps", []),
    ):  # fmt: skip
        changed = _answered()
        changed["output"][key] = value
        assert compare_rank(changed) == [part], part
    # Without evidence there is no second look, and the parts are the question's own: a model's split is a difference.
    split = _answered("Who won the match?", ["Who won", "the match?"], follow_ups=[])
    assert split["output"]["hasEvidence"] is False
    assert compare_rank(split) == ["parts"]
    assert compare_rank(_answered("Who won the match?", ["Who won the match?"], follow_ups=[])) == []


@pytest.mark.parametrize(
    "field, value",
    [("parts", "one"), ("parts", [1]), ("translated", "x"), ("ranking", 1), ("followUps", ["0"]), ("followUps", [0.5]),
     ("question", None)],
)  # fmt: skip
def test_an_answer_the_server_would_not_send_is_refused(field: str, value: object) -> None:
    broken = _answered()
    broken["input"][field] = value
    with pytest.raises(MalformedShadow):
        compare_rank(broken)


# Slice 3d-1: routine schedules and due dates.

NEW_YORK = "America/New_York"
AFTER = 1_792_832_400_000  # 2026-10-24T09:00:00Z
DAY = 86_400_000


def _scheduled(fn: str, zone: str = NEW_YORK, after: int = AFTER, **fields: object) -> dict[str, Any]:
    """What the server shows of one schedule call in `zone` (Date in that zone too), with the port's answer."""
    from clinicle_app.core import jstime
    from clinicle_app.routines import intervals, schedules

    where = jstime.zone(zone)
    if fn == "nextOccurrence":
        next_run = schedules.next_occurrence(fields["schedule"], after, where)  # type: ignore[arg-type]
        output: dict[str, object] = {"next": next_run}
    elif fn == "latestIntervalOccurrence":
        output = {"latest": intervals.latest_interval_occurrence(fields["schedule"], after, where)}  # type: ignore[arg-type]
    else:
        output = {"schedule": schedules.clean_schedule(fields["value"], after)}
    offset = jstime.offset_at(where, after)
    request = {"fn": fn, "after": after, "at": after, "zone": zone, "offsetMs": offset, **fields}
    return js_json_loads(json.dumps({"input": request, "output": output}))  # type: ignore[return-value]


DAILY = {"type": "daily", "time": "09:00", "weekdays": [1, 2, 3, 4, 5]}
EVERY = {"type": "interval", "everyMinutes": 90, "anchorAt": 1_790_000_000_000, "weekdays": [1, 3, 5]}


def test_a_schedule_the_port_agrees_with_matches_and_a_changed_one_names_its_part() -> None:
    from clinicle_app.shadow import compare_schedule

    for asked in (_scheduled("nextOccurrence", schedule=DAILY), _scheduled("latestIntervalOccurrence", schedule=EVERY),
                  _scheduled("cleanSchedule", value=DAILY)):  # fmt: skip
        assert compare_schedule(asked) == ([], None), asked["input"]["fn"]
    moved = _scheduled("nextOccurrence", schedule=DAILY)
    moved["output"]["next"] += 1
    assert compare_schedule(moved) == (["next"], None)
    late = {"type": "daily", "time": "25:00"}
    refused = {"input": {"fn": "cleanSchedule", "value": late, "after": AFTER, "zone": NEW_YORK},
               "output": {"schedule": DAILY}}  # fmt: skip
    assert compare_schedule(refused) == (["error"], None), "the port refuses what the server accepted"
    unknown = _scheduled("nextOccurrence", schedule=DAILY)
    unknown["input"]["zone"] = "Not/AZone"
    assert compare_schedule(unknown) == ([], "zone")
    cron = {"input": {"fn": "cleanSchedule", "value": {"type": "cron", "expression": "0 9 * * 1", "timeZone": "UTC"},
                      "after": AFTER, "zone": NEW_YORK}, "output": {"schedule": {}}}  # fmt: skip
    assert compare_schedule(cron) == (["schedule"], None), "a cron schedule is compared (Slice 3d-2)"
    with pytest.raises(MalformedShadow):
        compare_schedule({"input": {"fn": "sort", "zone": NEW_YORK}, "output": {}})
    without_offset = _scheduled("nextOccurrence", schedule=DAILY)
    del without_offset["input"]["offsetMs"]
    with pytest.raises(MalformedShadow):
        compare_schedule(without_offset)


def test_a_zone_whose_date_is_elsewhere_is_skipped_not_compared() -> None:
    """With TZ=PST, Intl names America/Los_Angeles while Date stays in UTC (offset 0): the server's answer is UTC's."""
    from clinicle_app.shadow import compare_schedule

    for fn, schedule in (("nextOccurrence", DAILY), ("latestIntervalOccurrence", EVERY)):
        utc = _scheduled(fn, zone="UTC", schedule=schedule)
        parted = copy.deepcopy(utc)
        parted["input"]["zone"] = "America/Los_Angeles"  # Date's offset, 0, is still UTC's
        assert compare_schedule(parted) == ([], "zone"), fn
        assert compare_schedule(_scheduled(fn, zone="America/Los_Angeles", schedule=schedule)) == ([], None), fn
    for name in ("Etc/Unknown", "+05:00"):  # TZ "" or Factory, and GMT+5
        parted = _scheduled("nextOccurrence", zone="UTC", schedule=DAILY)
        parted["input"]["zone"] = name
        assert compare_schedule(parted) == ([], "zone"), name


def test_other_zone_rules_than_the_apps_skip_local_time_but_not_cleaning() -> None:
    from clinicle_app.core import jstime
    from clinicle_app.shadow import ZONE_RULES

    assert ZONE_RULES == (jstime.TZ_VERSION, jstime.ICU_VERSION)
    asked = json.dumps(_scheduled("nextOccurrence", schedule=DAILY)).encode()
    cleaned = json.dumps(_scheduled("cleanSchedule", value=DAILY)).encode()
    for rules in (("2026f", jstime.ICU_VERSION), (jstime.TZ_VERSION, "80.1"), (None, None)):
        endpoint = ShadowEndpoint(zone_rules=rules)
        assert _call(endpoint, "schedule", asked) == (200, {"match": True, "differs": [], "skipped": "zone"}), rules
        assert _call(endpoint, "schedule", cleaned) == (200, {"match": True, "differs": []}), rules
    assert _call(ShadowEndpoint(zone_rules=ZONE_RULES), "schedule", asked) == (200, {"match": True, "differs": []})


@pytest.mark.parametrize(
    "schedule",
    [
        {"type": "interval", "everyMinutes": 1e-300, "anchorAt": 0, "weekdays": [1]},  # searches without end
        {"type": "interval", "everyMinutes": 0, "anchorAt": 0, "weekdays": [1]},
        {"type": "interval", "everyMinutes": 0.001, "anchorAt": 0, "window": {"start": "09:00", "end": "09:01"}},
        {"type": "interval", "everyMinutes": 4, "anchorAt": 0},
        {"type": "interval", "everyMinutes": 30, "anchorAt": 0, "weekdays": []},
        {"type": "daily", "time": "09:00", "weekdays": [5, 1]},  # cleanSchedule sorts the days
        {"type": "daily", "time": ["09:00"], "weekdays": [1]},
        {"type": "once", "at": 5, "note": "x"},
        {"type": "daily", "weekdays": [1]},
    ],
)  # fmt: skip
def test_a_schedule_the_server_never_cleans_is_not_replayed(schedule: dict[str, object]) -> None:
    from clinicle_app.shadow import compare_schedule

    for fn in ("nextOccurrence", "latestIntervalOccurrence"):
        asked = _scheduled(fn, schedule=DAILY)
        asked["input"]["schedule"] = schedule
        started = time.monotonic()
        assert compare_schedule(asked) == ([], "input"), fn
        assert time.monotonic() - started < 1


def test_instants_near_two_changes_v8_cannot_tell_apart_are_skipped() -> None:
    """Gaza changes on 2040-10-20 and again on 2040-10-26: within 19 days of either, Node's own Date may answer the
    outer offset, depending on what it read before."""
    from clinicle_app.core import jstime
    from clinicle_app.core.jscompat import js_date_parse
    from clinicle_app.shadow import compare_schedule

    gaza = "Asia/Gaza"
    near = int(js_date_parse("2040-09-25T12:00:00Z"))  # 25 days before the first change: a daily reach of 10 days
    assert jstime.near_short_pair(jstime.zone(gaza), near - DAY, near + 10 * DAY)
    assert compare_schedule(_scheduled("nextOccurrence", zone=gaza, after=near, schedule=DAILY)) == ([], "domain")
    every = {**EVERY, "anchorAt": near - 30 * DAY}
    assert compare_schedule(_scheduled("nextOccurrence", zone=gaza, after=near, schedule=every)) == ([], "domain")
    after_pair = int(js_date_parse("2040-11-20T12:00:00Z"))  # 25 days after the second: looking back 9 days and more
    assert compare_schedule(_scheduled("latestIntervalOccurrence", zone=gaza, after=after_pair, schedule=every)) == (
        [], "domain",
    )  # fmt: skip
    for clear in ("2040-09-01T12:00:00Z", "2040-12-15T12:00:00Z", "2041-10-15T12:00:00Z"):
        at = int(js_date_parse(clear))
        for fn, schedule in (("nextOccurrence", DAILY), ("latestIntervalOccurrence", every)):
            assert compare_schedule(_scheduled(fn, zone=gaza, after=at, schedule=schedule)) == ([], None), (clear, fn)
    # read without local time, a once schedule is compared there too
    once = {"type": "once", "at": near + DAY}
    assert compare_schedule(_scheduled("nextOccurrence", zone=gaza, after=near, schedule=once)) == ([], None)


def test_arrays_nested_past_what_the_port_joins_are_skipped_not_raised() -> None:
    from clinicle_app.routines._coerce import MAX_NESTING

    def nested(depth: int) -> object:
        value: object = "09:00"
        for _ in range(depth):
            value = [value]
        return value

    endpoint = ShadowEndpoint()
    cleaned = {"type": "daily", "time": "09:00", "weekdays": [0, 1, 2, 3, 4, 5, 6]}
    for depth, answer in ((MAX_NESTING, {"match": True, "differs": []}),
                          (MAX_NESTING + 1, {"match": True, "differs": [], "skipped": "depth"})):  # fmt: skip
        asked = {"input": {"fn": "cleanSchedule", "value": {"type": "daily", "time": nested(depth)}, "after": AFTER,
                           "zone": NEW_YORK, "offsetMs": 0}, "output": {"schedule": cleaned}}  # fmt: skip
        assert _call(endpoint, "schedule", json.dumps(asked).encode()) == (200, answer), depth
    assert endpoint.counts["schedule"] == {"compared": 1, "differed": 0}


def test_due_dates_the_port_agrees_with_match_and_the_endpoint_answers_a_skip_uncounted() -> None:
    from clinicle_app.routines import due as routine_due
    from clinicle_app.shadow import compare_due

    routines = [{"enabled": True, "nextRunAt": AFTER + 60_000, "checks": 0, "wakeAt": AFTER + 30_000, "skip": False},
                {"enabled": True, "nextRunAt": None, "checks": 1, "checkedAt": AFTER - 1, "skip": True}]  # fmt: skip
    runs = [{"status": "queued", "retryAt": AFTER + 10_000}]
    hold = routine_due.wake_hold_of(routines, runs, AFTER, 3_600_000)
    due = routine_due.scheduler_due_of(routines, runs, AFTER, AFTER + 1, lambda routine: routine.get("skip") is True)
    asked = {"input": {"fn": "wakeHoldOf", "now": AFTER, "horizonMs": 3_600_000, "routines": routines, "runs": runs},
             "output": {"hold": hold}}  # fmt: skip
    assert compare_due(asked) == ([], None)
    when = {"now": AFTER, "checksFrom": AFTER + 1}
    scheduled = {"input": {"fn": "schedulerDueOf", **when, "routines": routines, "runs": runs},
                 "output": {"due": due}}  # fmt: skip
    assert compare_due(scheduled) == ([], None)
    scheduled["output"]["due"] = 0
    assert compare_due(scheduled) == (["due"], None)
    endpoint = ShadowEndpoint()
    unknown = _scheduled("nextOccurrence", schedule=DAILY)
    unknown["input"]["zone"] = "Not/AZone"
    assert _call(endpoint, "schedule", json.dumps(unknown).encode()) == (
        200,
        {"match": True, "differs": [], "skipped": "zone"},
    )
    assert _call(endpoint, "due", json.dumps(asked).encode()) == (200, {"match": True, "differs": []})
    assert endpoint.counts["schedule"] == {"compared": 0, "differed": 0} and endpoint.counts["due"] == {
        "compared": 1,
        "differed": 0,
    }


def _whole(question: str = "What does a consultation cost? And refunds?", **flags: Any) -> dict[str, Any]:
    """A whole answer as the server shows it (Slice 4 step b1): the port's own calls, recorded as answer.ts records
    them, with what a scripted model and ranking returned; the parity tests hold the port to Node's own."""
    individual, hosted, ranking = flags.get("individual", False), flags.get("hosted", True), flags.get("ranking", True)
    calls: list[dict[str, Any]] = []
    replies = iter(
        flags.get(
            "replies",
            ['{"parts":[{"source":1,"quote":"Consultation costs forty dollars."},null]}', '{"supported":[true,true]}'],
        )
    )

    def generate(prompt: str) -> object:
        reply = next(replies, '{"source":0,"quote":""}')
        calls.append({"kind": "generate", "prompt": prompt, "reply": reply})
        return reply

    def cached(passages: list[str]) -> object:
        calls.append({"kind": "cached", "passages": passages_digest(passages), "output": [True] * len(passages)})
        return [True] * len(passages)

    def rank(queries: list[object], passages: list[str]) -> object:
        rows = [[0.5] * len(passages) for _ in queries]
        calls.append({"kind": "rank", "queries": queries, "passages": passages_digest(passages), "output": rows})
        return rows

    try:
        output: dict[str, Any] = {
            "answer": answer_from_knowledge(
                question, LIBRARY, generate, Ranking(rank, cached) if ranking else None, individual, hosted
            )
        }
    except AnswerInvalid:
        output = {"error": "InvalidKnowledgeReply"}
    request = {
        "question": question, "documents": LIBRARY, "individual": individual, "hosted": hosted, "ranking": ranking,
        "cached": ranking, "calls": calls,
    }  # fmt: skip
    return js_json_loads(json.dumps({"input": request, "output": output}))  # type: ignore[return-value]


def test_a_whole_answer_the_port_agrees_with_matches_and_a_changed_one_names_its_parts() -> None:
    every: list[dict[str, Any]] = [
        {}, {"hosted": False}, {"individual": True}, {"ranking": False}, {"replies": ["no", "no"]},
    ]  # fmt: skip
    for flags in every:
        assert compare_answer(_whole(**flags)) == [], flags
    whole = _whole()
    kinds = [call["kind"] for call in whole["input"]["calls"]]
    assert kinds == ["cached", "rank", "generate", "generate"], kinds
    assert "answer" in whole["output"] and "error" in _whole(replies=["no", "no"])["output"]
    prompt = _whole()
    prompt["input"]["calls"][2]["prompt"] += " "
    assert compare_answer(prompt) == ["prompts"]
    ranked = _whole()
    ranked["input"]["calls"][1]["queries"] = ["another"]
    assert compare_answer(ranked) == ["rank"]
    digest = _whole()
    digest["input"]["calls"][0]["passages"] = "0" * 64
    assert compare_answer(digest) == ["rank"]
    fewer = _whole()
    fewer["input"]["calls"].pop()
    assert compare_answer(fewer) == ["calls", "answer"]
    more = _whole()
    more["input"]["calls"].append({"kind": "generate", "prompt": "p", "reply": "r"})
    assert compare_answer(more) == ["calls"]
    other = _whole()
    other["input"]["calls"][0], other["input"]["calls"][1] = other["input"]["calls"][1], other["input"]["calls"][0]
    assert "calls" in compare_answer(other)
    answer = _whole()
    answer["output"]["answer"]["status"] = "none"
    assert compare_answer(answer) == ["answer"]
    invalid = _whole()
    invalid["output"] = {"error": "InvalidKnowledgeReply"}
    assert compare_answer(invalid) == ["answer"]
    no_cached = _whole()
    no_cached["input"]["cached"] = False  # the port would not ask cached: the calls part
    assert compare_answer(no_cached)[0] == "calls"


@pytest.mark.parametrize(
    "path, value",
    [(("input", "question"), 1), (("input", "documents"), "x"), (("input", "individual"), 1),
     (("input", "cached"), None), (("input", "calls"), {}), (("input", "calls", 0), "x"),
     (("input", "calls", 0, "kind"), "embed"), (("input", "calls", 1, "queries"), [1]),
     (("input", "calls", 2, "reply"), None), (("input", "calls", 0, "passages"), []), (("output",), {"answer2": 1}),
     (("output",), {"error": "Other"}), (("input",), [])],
)  # fmt: skip
def test_a_whole_answer_the_server_would_not_send_is_refused(path: tuple[object, ...], value: object) -> None:
    broken: Any = _whole()
    target = broken
    for key in path[:-1]:
        target = target[key]
    target[path[-1]] = value
    with pytest.raises(MalformedShadow):
        compare_answer(broken)


def test_the_endpoint_compares_answers_one_at_a_time_beside_rankings(monkeypatch: pytest.MonkeyPatch) -> None:
    endpoint = ShadowEndpoint()
    body = json.dumps(_whole()).encode()
    assert _call(endpoint, "answer", body) == (200, {"match": True, "differs": []})
    with monkeypatch.context() as patched:
        patched.setattr(shadow_module, "answer_from_knowledge", lambda *_: (_ for _ in ()).throw(IndexError("a bug")))
        assert _call(endpoint, "answer", body) == (200, {"match": False, "differs": ["raised"]})
    assert _call(endpoint, "answer", json.dumps({"input": {}, "output": {}}).encode())[0] == 400
    taken = [endpoint._answering.acquire(blocking=False) for _ in range(ANSWERING_AT_ONCE)]  # pyright: ignore[reportPrivateUsage]
    try:
        assert _call(endpoint, "answer", body) == (503, {"error": "busy"})
        assert _call(endpoint, "rank", json.dumps(_ranked("brief")).encode())[0] == 200, "ranking has its own slot"
    finally:
        for _ in taken:
            endpoint._answering.release()  # pyright: ignore[reportPrivateUsage]
    assert _call(endpoint, "answer", body, gone=True) == (503, {"error": "the server stopped waiting"})
    assert endpoint.counts["answer"] == {"compared": 2, "differed": 1}


# Slice 3d-2: cron schedules.

CRON = {"type": "cron", "expression": "0 9 * * 1", "timeZone": "Asia/Kolkata"}


def _cron(fn: str, output: dict[str, object], **fields: object) -> dict[str, Any]:
    """What the server shows of one cron call: no local time (a cron schedule runs in its own timezone, so the server
    shows none, and a TZ Intl does not resolve skips none of them)."""
    request = {"fn": fn, "after": AFTER, **fields}
    return js_json_loads(json.dumps({"input": request, "output": output}))  # type: ignore[return-value]


def test_cron_calls_the_port_agrees_with_match_and_a_changed_one_names_its_part() -> None:
    from clinicle_app.routines import cron_schedule
    from clinicle_app.shadow import compare_schedule, is_cron

    runs = cron_schedule.next_cron_runs(CRON, AFTER, 3)
    asked = [
        _cron("nextCronRuns", {"runs": runs}, schedule=CRON, count=3),
        _cron("normalizeCronSchedule", {"schedule": CRON}, value=CRON),
        _cron("cleanSchedule", {"schedule": CRON}, value=CRON),
        _cron("nextOccurrence", {"next": runs[0]}, schedule=CRON),
        _cron("nextCronRuns", {"error": "Choose between 1 and 1000 cron preview runs"}, schedule=CRON, count=0),
        _cron("normalizeCronSchedule", {"error": "Invalid cron expression: CronPattern: Syntax error, stepping with "
              "numeric prefix ('5/10') is not allowed. Use wildcard (*/step) or range (min-max/step) instead."},
              value={**CRON, "expression": "5/10 * * * *"}),
    ]  # fmt: skip
    for one in asked:
        assert is_cron(one) and compare_schedule(one) == ([], None), one["input"]["fn"]
    moved = copy.deepcopy(asked[0])
    moved["output"]["runs"][2] += 60_000
    assert compare_schedule(moved) == (["runs"], None)
    later = copy.deepcopy(asked[3])
    later["output"]["next"] += 1
    assert compare_schedule(later) == (["next"], None)
    accepted = _cron(
        "cleanSchedule", {"schedule": {**CRON, "expression": "0 9 30 2 *"}}, value={**CRON, "expression": "0 9 30 2 *"}
    )
    assert compare_schedule(accepted) == (["error"], None), "the port refuses what the server accepted"
    assert not is_cron(_scheduled("cleanSchedule", value=DAILY)) and not is_cron({"input": {"fn": ["cleanSchedule"]}})


def test_a_cron_answer_the_port_cannot_know_is_skipped() -> None:
    from clinicle_app.shadow import compare_schedule

    deep = {**CRON, "expression": "0 9 31 4,6,9,11 *"}  # Node runs out of stack here
    assert compare_schedule(
        _cron("nextCronRuns", {"error": "Maximum call stack size exceeded"}, schedule=deep, count=1)
    ) == ([], "depth")
    as_date = {**CRON, "expression": "0 9:30 * * *"}  # croner reads it with Date.parse
    assert compare_schedule(_cron("normalizeCronSchedule", {"error": "x"}, value=as_date)) == ([], "date")
    far = _cron("nextCronRuns", {"runs": []}, schedule={**CRON, "expression": "0 0 1 1 *"}, count=3)
    far["input"]["after"] = 4_200_000_000_000  # 2103: past the zone rules
    assert compare_schedule(far) == ([], "domain")
    far["input"]["after"] = 32_503_766_400_000  # 3000-01-02Z: no runs in any zone
    assert compare_schedule(far) == ([], None)
    # A cron schedule runs in its own timezone: a local zone and offset, if shown, are not read (Date's own offset under
    # TZ=PST, a zone Intl does not name), the rules' versions are.
    parted = _cron("nextOccurrence", {"next": cron_next()}, schedule=CRON)
    parted["input"]["zone"], parted["input"]["offsetMs"] = "America/Los_Angeles", 0
    assert compare_schedule(parted) == ([], None)
    assert compare_schedule(parted, zone_rules_match=False) == ([], "zone")
    parted["input"]["zone"], parted["input"]["offsetMs"] = None, None
    assert compare_schedule(parted) == ([], None)


def test_a_search_node_ran_out_of_stack_on_is_skipped_as_each_function_shows_it_and_before_any_search(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Node shows the overflow as the error's message (cleanSchedule's RoutineScheduleError keeps it, and a toTZ that
    failed would quote it); nextOccurrence throws it before it shows anything. The port does not search for those."""
    from clinicle_app.routines import cron_schedule
    from clinicle_app.shadow import STACK_OVERFLOW, compare_schedule

    def never(*_: object) -> None:
        raise AssertionError("searched")

    deep = {**CRON, "expression": "0 9 31 4,6,9,11 *"}
    wrapped = f"toTZ: Invalid timezone 'Asia/Kolkata' or date. Original error: {STACK_OVERFLOW}"
    with monkeypatch.context() as patched:
        patched.setattr(cron_schedule, "Cron", never)
        for asked in (_cron("nextCronRuns", {"error": STACK_OVERFLOW}, schedule=deep, count=3),
                      _cron("normalizeCronSchedule", {"error": STACK_OVERFLOW}, value=deep),
                      _cron("cleanSchedule", {"error": STACK_OVERFLOW}, value=deep),
                      _cron("normalizeCronSchedule", {"error": wrapped}, value=deep)):  # fmt: skip
            assert compare_schedule(asked) == ([], "depth"), asked["input"]["fn"]
    # Any other answer is compared: the port follows the search to its end (8,761 calls), and finds no run.
    assert compare_schedule(_cron("nextCronRuns", {"runs": []}, schedule=deep, count=3)) == ([], None)
    assert compare_schedule(_cron("nextCronRuns", {"runs": [AFTER + 1]}, schedule=deep, count=3)) == (["runs"], None)
    assert compare_schedule(_cron("cleanSchedule", {"schedule": deep}, value=deep)) == (["error"], None)


@pytest.mark.parametrize("expression", ["0 9 31 4,6 *", "0 9 31 2,4 *", "0 9 31 9,11 *", "0 9 31 4,6,9 *"])
def test_a_search_node_finishes_thousands_of_calls_deep_is_compared(expression: str) -> None:
    """From 2026-11-18 in New York Node goes 4,867 to 6,813 calls deep on these and answers that there is no run: the
    port answers too, and a wrong answer differs."""
    from clinicle_app.shadow import compare_schedule

    value = {"type": "cron", "expression": expression, "timeZone": NEW_YORK}
    none: dict[str, object] = {"error": "This cron expression has no future runs. Choose dates that exist."}
    accepted: dict[str, object] = {"schedule": value}
    for answer, expected in ((none, ([], None)), (accepted, (["error"], None))):
        asked = _cron("normalizeCronSchedule", answer, value=value)
        asked["input"]["after"] = 1_795_000_000_000
        assert compare_schedule(asked) == expected, answer
    runs = _cron("nextCronRuns", {"runs": []}, schedule=value, count=3)
    runs["input"]["after"] = 1_795_000_000_000
    assert compare_schedule(runs) == ([], None)


def test_latest_interval_occurrence_of_a_cron_schedule_is_skipped_off_the_event_loop(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """The server asks latestIntervalOccurrence only of interval schedules; of a cron one (which cleanSchedule would
    search from 1970 to check) the port answers "input" without searching, and off the event loop."""
    from clinicle_app.routines import cron_schedule
    from clinicle_app.shadow import CRON_AT_ONCE, compare_schedule, is_cron

    def never(*_: object) -> None:
        raise AssertionError("searched")

    asked = _cron("latestIntervalOccurrence", {"latest": None}, schedule={**CRON, "expression": "0 9 31 4,6,9,11 *"})
    asked["input"] |= {"at": AFTER, "zone": NEW_YORK, "offsetMs": -4 * 3_600_000}
    assert is_cron(asked)
    with monkeypatch.context() as patched:
        patched.setattr(cron_schedule, "Cron", never)
        assert compare_schedule(asked) == ([], "input")
    endpoint = ShadowEndpoint()
    body = json.dumps(asked).encode()
    taken = [endpoint._cron.acquire(blocking=False) for _ in range(CRON_AT_ONCE)]  # pyright: ignore[reportPrivateUsage]
    assert all(taken)
    try:
        assert _call(endpoint, "schedule", body) == (503, {"error": "busy"}), "it waits for a cron slot"
    finally:
        for _ in taken:
            endpoint._cron.release()  # pyright: ignore[reportPrivateUsage]
    assert _call(endpoint, "schedule", body) == (200, {"match": True, "differs": [], "skipped": "input"})
    assert endpoint.counts["schedule"] == {"compared": 0, "differed": 0}


def cron_next() -> float:
    from clinicle_app.routines import cron_schedule

    return float(cron_schedule.next_cron_runs(CRON, AFTER, 1)[0])


def test_cron_comparisons_run_off_the_event_loop_in_their_own_slots() -> None:
    from clinicle_app.shadow import CRON_AT_ONCE

    assert CRON_AT_ONCE == 2, "a cleanSchedule and its loadSchedule arrive together"
    endpoint = ShadowEndpoint()
    body = json.dumps(_cron("nextOccurrence", {"next": cron_next()}, schedule=CRON)).encode()
    assert _call(endpoint, "schedule", body) == (200, {"match": True, "differs": []})
    taken = [endpoint._cron.acquire(blocking=False) for _ in range(CRON_AT_ONCE)]  # pyright: ignore[reportPrivateUsage]
    try:
        assert _call(endpoint, "schedule", body) == (503, {"error": "busy"})
        daily = json.dumps(_scheduled("nextOccurrence", schedule=DAILY)).encode()
        assert _call(endpoint, "schedule", daily) == (200, {"match": True, "differs": []}), "local time stays inline"
    finally:
        for _ in taken:
            endpoint._cron.release()  # pyright: ignore[reportPrivateUsage]
    deep = json.dumps(_cron("nextCronRuns", {"error": "Maximum call stack size exceeded"},
                            schedule={**CRON, "expression": "0 9 31 4,6,9,11 *"}, count=1)).encode()  # fmt: skip
    assert _call(endpoint, "schedule", deep) == (200, {"match": True, "differs": [], "skipped": "depth"})
    assert endpoint.counts["schedule"] == {"compared": 2, "differed": 0}
