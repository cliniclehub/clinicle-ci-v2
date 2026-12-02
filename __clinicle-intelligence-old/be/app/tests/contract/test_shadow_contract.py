"""Slices 3a and 3c-1's black-box contract: with de-identification, redaction and Knowledge Base chunking shadowed,
the server answers exactly as it does without, and the Python app agrees with every answer it was shown.

The server is started twice from the same data: alone (TS mode), and with the Python app shadowing `deidentify`,
`redact` and `chunk` (no route moved). In each, a Knowledge Base is switched on and given a synthetic clinical note
(every passage is cut, de-identified and redacted on the way in), Markdown files short and long, a CSV file and a
four-page PDF, and read back.
Every answer must match between the two runs (ids and times normalised), and the app's own count must show that it
compared real calls and differed on none. With the shadow named but the app unable to start, the server answers as
before too.
"""

from __future__ import annotations

import sys
import time
from collections.abc import Callable
from typing import cast

import httpx
import pytest

from .launcher import TsServer, launch
from .normalize import Normalizer
from .test_records_contract import APP_DIR, _wait_for_python

pytestmark = pytest.mark.contract

NOTE = (
    "Patient Name: Layla Haddad; MRN: 00482913; DOB: 1980-03-12\n"
    "Pt. Omar Saleh was admitted on 2026-03-14 and discharged on 2026-03-20.\n"
    "Next of kin: Mona Haddad, phone 055-7654321. Email mona.haddad@example.test\n"
    "\u0631\u0642\u0645 \u0627\u0644\u0645\u0644\u0641: 5521873\u060c \u0627\u0644\u0645\u0631\u064a\u0636 "
    "\u0623\u062d\u0645\u062f \u0627\u0644\u062d\u0631\u0628\u064a "
    "\u064a\u062d\u062a\u0627\u062c \u0633\u0631\u064a\u0631\u0627\u064b.\n\n"
    "Normal WBC is 4500 \u2013 11000 cells. Give 10-20 mg twice daily.\n"
    "Access with Bearer abcdefghijklmnopqrstuvwx and IBAN SA03 8000 0000 6080 1016 7519.\n"
)
LONG_GUIDE = "# Ward handbook\n\n" + "\n\n".join(
    f"Section {n}. Visitors sign the book at reception before entering ward {n}. Patients fast for {n + 4} hours "
    f"before surgery, and dressings on ward {n} are changed every morning by the duty nurse. " * 4
    for n in range(1, 9)
)
PDF_PAGES = [
    f"Clinic handbook, edition two\n{topic}\nPage {n} of 4"
    for n, topic in enumerate(
        ("Fasting rules apply before surgery.", "Visitors sign in at reception.", "Dressings are changed daily.",
         "Pain is scored every hour."), 1
    )
]  # fmt: skip
GUIDE = "# Ward guide\n\nPatients must fast for 8 hours. Patient Safety Policy applies to every ward.\n"
DOSES = (
    "drug,adult dose,child dose\nibuprofen,400 mg,10 mg/kg\nparacetamol,1 g,15 mg/kg\n"
    '"saline, 0.9%","500 ml\nslowly",-\n'
)


def _pdf_of(pages: list[str]) -> bytes:
    """A small real PDF, one page per text, one Helvetica line per "\n": be/ai/server/testing/pdf-fixture.ts's pdfOf."""
    font = 3 + len(pages) * 2
    kids = " ".join(f"{3 + index * 2} 0 R" for index in range(len(pages)))
    objects = ["<< /Type /Catalog /Pages 2 0 R >>", f"<< /Type /Pages /Kids [{kids}] /Count {len(pages)} >>"]
    for index, page in enumerate(pages):
        content = "BT /F1 10 Tf 12 TL 20 760 Td " + " ".join(f"({line}) Tj T*" for line in page.split("\n")) + " ET"
        objects.append(
            f"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents {4 + index * 2} 0 R "
            f"/Resources << /Font << /F1 {font} 0 R >> >> >>"
        )
        objects.append(f"<< /Length {len(content)} >>\nstream\n{content}\nendstream")
    objects.append("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>")
    out = "%PDF-1.4\n"
    offsets: list[int] = []
    for index, body in enumerate(objects):
        offsets.append(len(out))
        out += f"{index + 1} 0 obj\n{body}\nendobj\n"
    xref = len(out)
    out += f"xref\n0 {len(objects) + 1}\n0000000000 65535 f \n" + "".join(f"{at:010d} 00000 n \n" for at in offsets)
    out += f"trailer\n<< /Size {len(objects) + 1} /Root 1 0 R >>\nstartxref\n{xref}\n%%EOF"
    return out.encode("ascii")


def _environment(*, shadow: bool, python_bin: str | None = None) -> dict[str, str]:
    if not shadow:
        return {}
    return {
        "OMB_PYTHON_APP": "1",
        "OMB_PYTHON_SHADOW": "deidentify,redact,chunk",
        "OMB_PYTHON_BIN": python_bin or sys.executable,
        "OMB_PYTHON_APP_DIR": str(APP_DIR),
    }


def _exchange(normalizer: Normalizer, response: httpx.Response) -> dict[str, object]:
    try:
        body: object = normalizer.value(response.json())
    except ValueError:
        body = response.text
    return {
        "request": normalizer.text(f"{response.request.method} {response.request.url.path}"),
        "status": response.status_code,
        "body": body,
    }


def _steps(server: TsServer, shadowed: bool = False) -> list[dict[str, object]]:
    """The Knowledge Base scenario. With the shadow on, each upload waits for the app to have compared its chunking:
    the app takes two at a time and refuses a third as busy (counted dropped), so uploads sent back to back would make
    the count depend on the machine's speed."""
    normalizer = Normalizer(str(server.data_dir))
    with server.client() as client:
        bot = cast(str, client.get("/api/bots").json()["bots"][0]["id"])
        base = f"/api/bots/{bot}/knowledge"
        uploads: list[Callable[[], httpx.Response]] = [
            lambda: client.post(base, json={"name": "ward-note.txt", "text": NOTE}),
            lambda: client.post(base, json={"name": "ward-guide.md", "text": GUIDE}),
            lambda: client.post(base, json={"name": "doses.csv", "text": DOSES}),
            lambda: client.post(base, json={"name": "ward-handbook.md", "text": LONG_GUIDE}),
            lambda: client.post(
                f"{base}/pdf",
                params={"name": "handbook.pdf"},
                content=_pdf_of(PDF_PAGES),
                headers={"content-type": "application/pdf"},
            ),
        ]
        exchanges = [client.put(f"{base}/enabled", json={"enabled": True})]
        for count, upload in enumerate(uploads, 1):
            exchanges.append(upload())
            if shadowed:
                _chunked(client, count)
        exchanges.append(client.get(base))
        return [_exchange(normalizer, response) for response in exchanges]


def _chunked(client: httpx.Client, count: int) -> None:
    """Waits until the app has compared `count` chunkings."""
    deadline = time.monotonic() + 15
    while client.get("/api/python/health").json()["shadow"]["chunk"]["compared"] < count:
        if time.monotonic() > deadline:
            pytest.fail(f"the app compared fewer than {count} chunkings")
        time.sleep(0.05)


def _shadow_counts(server: TsServer) -> dict[str, dict[str, int]]:
    """The app's counts once they stop changing: comparisons run after the answer, on their own."""
    with server.client() as client:
        last: object = None
        deadline = time.monotonic() + 15
        while time.monotonic() < deadline:
            counts = client.get("/api/python/health").json()["shadow"]
            if counts == last:
                return cast(dict[str, dict[str, int]], counts)
            last = counts
            time.sleep(0.5)
    pytest.fail(f"the shadow counts kept changing: {last}")


def test_shadowing_changes_no_answer_and_the_app_agrees_with_every_one(node: str) -> None:
    alone = launch(node, _environment(shadow=False))
    try:
        expected = _steps(alone)
    finally:
        alone.stop()
        alone.remove()
    shadowed = launch(node, _environment(shadow=True))
    try:
        _wait_for_python(shadowed)
        answered = _steps(shadowed, shadowed=True)
        counts = _shadow_counts(shadowed)
        log = shadowed.log_tail(200_000)
    finally:
        shadowed.stop()
        shadowed.remove()
    for index, (left, right) in enumerate(zip(expected, answered, strict=True)):
        assert right == left, f"step {index} answered differently with the shadow on"
    assert expected[1]["status"] == 200, expected[1]
    assert counts["deidentify"]["compared"] >= 2 and counts["deidentify"]["differed"] == 0, counts
    assert counts["redact"]["compared"] >= 2 and counts["redact"]["differed"] == 0, counts
    assert counts["chunk"] == {"compared": 5, "differed": 0}, counts  # one per file, the PDF once
    assert "shadow chunk not compared" not in log, "no chunk comparison was dropped, skipped or failed"
    assert "python-app: shadowing deidentify, redact, chunk" in log
    assert "differed" not in log
    assert "Layla" not in log and "00482913" not in log, "the shadow logs no content"


def test_the_server_answers_as_before_when_the_shadow_cannot_start(node: str) -> None:
    alone = launch(node, _environment(shadow=False))
    try:
        expected = _steps(alone)
    finally:
        alone.stop()
        alone.remove()
    broken = launch(node, _environment(shadow=True, python_bin="/nonexistent/python3"))
    try:
        answered = _steps(broken)
    finally:
        broken.stop()
        broken.remove()
    assert answered == expected
