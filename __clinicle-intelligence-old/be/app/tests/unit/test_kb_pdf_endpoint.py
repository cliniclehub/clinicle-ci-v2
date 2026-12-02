"""POST /internal/kb-pdf (knowledgebase/served_pdf.py) through the whole app, as the Node caller sees it: the server's
own principal alone (signed for the path without its query), 200 with `{texts}` or `{refused}`, 400/413 with
`{error}`, and nothing of the file in the log."""

from __future__ import annotations

import asyncio
import time
from pathlib import Path

import httpx
import pytest
from fastapi.testclient import TestClient

from clinicle_app.app import create_app
from clinicle_app.core.principal import PrincipalVerifier, sign_principal
from clinicle_app.knowledgebase import pdf_text, served_pdf
from clinicle_app.knowledgebase.pdf_text import PdfRead
from clinicle_app.knowledgebase.served_pdf import BODY_BYTES_MAX, PDF_PATH, PDF_READS_MAX, max_pages_of

from . import slow_child
from .pdf_fixtures import pdf, text_page

KEY = bytes(range(1, 33))
PDF = pdf([text_page("Confidential clinic hours"), b""])
PDF_HEADERS = {"content-type": "application/pdf"}


def _principal(method: str, target: str, *, internal: bool = True, trust: str | None = "service") -> dict[str, str]:
    auth: dict[str, object] = {"kind": "loopback", "scopes": ["admin"]}
    if trust is not None:
        auth["trust"] = trust
    claims: dict[str, object] = {
        "rid": "s1", "iat": time.time_ns() // 1_000_000, "method": method, "path": target, "auth": auth,
    }  # fmt: skip
    return {"x-clinicle-principal": sign_principal(KEY, claims, internal=internal)}


def post(body: bytes, query: str = "", **principal: object) -> tuple[int, object]:
    client = TestClient(create_app(PrincipalVerifier(KEY)), base_url="http://python-app")
    headers = {**PDF_HEADERS, **_principal("POST", PDF_PATH, **principal)}  # type: ignore[arg-type]
    response = client.post(PDF_PATH + query, content=body, headers=headers)
    return response.status_code, response.json()


def test_the_pages_texts_come_back() -> None:
    assert post(PDF) == (200, {"texts": ["Confidential clinic hours\n", ""]})
    assert post(PDF, "?maxPages=2") == (200, {"texts": ["Confidential clinic hours\n", ""]})


def test_each_refusal_is_a_200() -> None:
    assert post(PDF, "?maxPages=1") == (200, {"refused": "too-many-pages"})
    assert post(b"") == (200, {"refused": "unreadable"})
    assert post(b"not a pdf") == (200, {"refused": "unreadable"})


MALFORMED = ["?maxPages=0", "?maxPages=-1", "?maxPages=1.5", "?maxPages=", "?maxPages=abc", "?maxPages=1&maxPages=2",
             "?maxPages=%2B3", "?maxPages=99999999999999999"]  # fmt: skip


@pytest.mark.parametrize("query", MALFORMED)
def test_a_malformed_max_pages_is_a_400(query: str) -> None:
    status, body = post(PDF, query)
    assert status == 400
    assert body == {"error": "maxPages must be a positive integer"}


def test_max_pages_reads_as_the_contract_says() -> None:
    assert max_pages_of("") == float("inf")
    assert max_pages_of("other=1") == float("inf")
    assert max_pages_of("maxPages=7") == 7


def test_a_body_over_64_mib_is_a_413() -> None:
    status, body = post(b"%" * (BODY_BYTES_MAX + 1))
    assert (status, body) == (413, {"error": "the PDF is over 64 MiB"})


def test_only_the_servers_own_principal_may_ask() -> None:
    assert post(PDF, internal=False)[0] == 401
    assert post(PDF, trust=None) == (403, {"error": "only the server reads PDFs here"})


def test_only_post_is_answered() -> None:
    client = TestClient(create_app(PrincipalVerifier(KEY)), base_url="http://python-app")
    response = client.get(PDF_PATH, headers=_principal("GET", PDF_PATH))
    assert (response.status_code, response.json()) == (405, {"error": "method not allowed"})


def test_nothing_of_the_file_is_logged(capfd: pytest.CaptureFixture[str]) -> None:
    post(PDF)
    post(b"Confidential garbage")
    out, err = capfd.readouterr()
    assert "Confidential" not in out + err


def test_past_the_cap_a_read_is_busy_and_each_slot_comes_back(monkeypatch: pytest.MonkeyPatch) -> None:
    """Reads held open fill the slots; the next is a 429 at once. A read that ends, or whose child dies, frees its
    slot."""
    release = asyncio.Event()
    entered = 0
    outcomes = iter([PdfRead(None, "stopped"), RuntimeError("the child could not start")])

    async def held(data: bytes, max_pages: float) -> PdfRead:
        nonlocal entered
        entered += 1
        await release.wait()
        outcome = next(outcomes)
        if isinstance(outcome, Exception):
            raise outcome
        return outcome

    monkeypatch.setattr(served_pdf, "read_pdf_pages", held)
    app = create_app(PrincipalVerifier(KEY))

    async def call(rid: str) -> int:
        headers = {**PDF_HEADERS, **_principal("POST", PDF_PATH)}
        headers["x-clinicle-principal"] = sign_principal(
            KEY,
            {"rid": rid, "iat": time.time_ns() // 1_000_000, "method": "POST", "path": PDF_PATH,
             "auth": {"kind": "loopback", "scopes": ["admin"], "trust": "service"}},
            internal=True,
        )  # fmt: skip
        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://python-app") as client:
            response = await client.post(PDF_PATH, content=PDF, headers=headers)
        return response.status_code

    async def scenario() -> list[int]:
        held_reads = [asyncio.ensure_future(call(f"h{index}")) for index in range(PDF_READS_MAX)]
        while entered < PDF_READS_MAX:
            await asyncio.sleep(0.01)
        busy = await call("busy")
        release.set()
        finished = await asyncio.gather(*held_reads)
        monkeypatch.setattr(served_pdf, "read_pdf_pages", lambda data, max_pages: _read_now())
        after = [await call(f"a{index}") for index in range(PDF_READS_MAX + 1)]
        return [busy, *finished, *after]

    statuses = asyncio.run(scenario())
    assert statuses[0] == 429
    assert sorted(statuses[1 : 1 + PDF_READS_MAX]) == [200, 500]
    assert statuses[1 + PDF_READS_MAX :] == [200] * (PDF_READS_MAX + 1)


async def _read_now() -> PdfRead:
    return PdfRead(["page"], None)


def test_a_busy_answer_says_busy(monkeypatch: pytest.MonkeyPatch) -> None:
    endpoint = served_pdf.PdfTextEndpoint()
    endpoint.reading = PDF_READS_MAX
    monkeypatch.setattr(served_pdf, "is_server_call", lambda principal: True)
    scope = {"type": "http", "method": "POST", "path": PDF_PATH, "headers": [], "query_string": b"", "state": {}}
    response = asyncio.run(endpoint.respond(served_pdf.Request(scope)))
    assert (response.status_code, response.body) == (429, b'{"error":"busy"}')


def test_a_client_that_goes_away_ends_the_read_and_frees_the_slot_at_once(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    pids = tmp_path / "pids"
    monkeypatch.setattr(pdf_text, "_command", lambda limits: slow_child.command(pids))  # pyright: ignore[reportUnknownLambdaType]
    monkeypatch.setattr(served_pdf, "is_server_call", lambda principal: True)
    endpoint = served_pdf.PdfTextEndpoint()
    gone = asyncio.run(slow_child.leave_while_reading(endpoint, b"", pids))
    assert gone.seconds_to_answer < 1
    assert gone.status == 499
    assert endpoint.reading == 0
    assert slow_child.gone_within(gone.pids, 1)


def test_a_read_that_ends_first_is_answered_whatever_the_client_does_next() -> None:
    async def never() -> dict[str, object]:
        await asyncio.sleep(60)
        return {}

    async def work() -> str:
        return "read"

    assert asyncio.run(served_pdf.while_connected(work(), never)) == "read"  # type: ignore[arg-type]
