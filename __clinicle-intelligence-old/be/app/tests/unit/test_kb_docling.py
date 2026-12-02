"""POST /internal/kb-docling (knowledgebase/served_docling.py) and the Docling reader's parts that need no Docling: the
query, the principal, the limits, the busy answer, the reply's shape, the child's refusals and its offline guard."""

from __future__ import annotations

import asyncio
import io
import re
import subprocess
import sys
import time
import zipfile
from collections.abc import Iterator
from pathlib import Path
from types import SimpleNamespace

import pytest
from fastapi.testclient import TestClient

from clinicle_app.app import create_app
from clinicle_app.core.principal import PrincipalVerifier, sign_principal
from clinicle_app.knowledgebase import docling_process, docling_read, served_docling
from clinicle_app.knowledgebase.docling_read import (
    BASE_SECONDS,
    HOST_MEMORY_SHARE,
    MEMORY_BYTES,
    MODEL_PATHS,
    PAGE_SECONDS,
    SECTIONS_MAX,
    TIME_UP_EXIT,
    DocumentRead,
    Section,
    host_memory_bytes,
    memory_cap,
    models_folder,
    parsed,
    read_document,
    time_limit,
)
from clinicle_app.knowledgebase.served_docling import (
    BODY_BYTES_MAX,
    DOCLING_PATH,
    DOCLING_READS_MAX,
    DOCLING_STATUS_PATH,
    Query,
    query_of,
)

from . import slow_child

KEY = bytes(range(1, 33))
GIB = 1024**3
SOURCE = Path(__file__).resolve().parents[2] / "src"
SHARED = Path(__file__).resolve().parents[3] / "ai" / "shared" / "knowledge-document.ts"


def _principal(
    method: str, *, path: str = DOCLING_PATH, internal: bool = True, trust: str | None = "service"
) -> dict[str, str]:
    auth: dict[str, object] = {"kind": "loopback", "scopes": ["admin"]}
    if trust is not None:
        auth["trust"] = trust
    claims: dict[str, object] = {
        "rid": "s1", "iat": time.time_ns() // 1_000_000, "method": method, "path": path, "auth": auth,
    }  # fmt: skip
    return {"x-clinicle-principal": sign_principal(KEY, claims, internal=internal)}


def post(body: bytes, query: str = "?kind=docx", **principal: object) -> tuple[int, object]:
    client = TestClient(create_app(PrincipalVerifier(KEY)), base_url="http://python-app")
    headers = {"content-type": "application/octet-stream", **_principal("POST", **principal)}  # type: ignore[arg-type]
    response = client.post(DOCLING_PATH + query, content=body, headers=headers)
    return response.status_code, response.json()


@pytest.fixture
def answered(monkeypatch: pytest.MonkeyPatch) -> Iterator[list[tuple[str, bytes, int]]]:
    """The endpoint's reads, each answered with two sections."""
    seen: list[tuple[str, bytes, int]] = []

    async def fake(kind: str, data: bytes, max_pages: int, **options: object) -> DocumentRead:
        seen.append((kind, data, max_pages))
        return DocumentRead([Section(1, "Sheet one", "Branches"), Section(2, "")], True, None)

    monkeypatch.setattr(served_docling, "read_document", fake)
    yield seen


def test_the_sections_come_back_with_their_labels(answered: list[tuple[str, bytes, int]]) -> None:
    assert post(b"PK", "?kind=xlsx&maxPages=7") == (
        200,
        {"sections": [{"page": 1, "label": "Branches", "text": "Sheet one"}, {"page": 2, "text": ""}], "ocr": True},
    )
    assert answered == [("xlsx", b"PK", 7)]


def test_max_pages_defaults_to_the_contracts_cap_and_never_passes_it(answered: list[tuple[str, bytes, int]]) -> None:
    post(b"x", "?kind=pdf")
    post(b"x", "?kind=pdf&maxPages=5000")
    assert [pages for _, _, pages in answered] == [SECTIONS_MAX, SECTIONS_MAX]


def test_a_refusal_is_a_200(monkeypatch: pytest.MonkeyPatch) -> None:
    async def refusing(kind: str, data: bytes, max_pages: int, **options: object) -> DocumentRead:
        return docling_read.refused("unsupported")

    monkeypatch.setattr(served_docling, "read_document", refusing)
    assert post(b"x") == (200, {"refused": "unsupported"})


BAD_QUERIES = [
    ("", "kind must be one of pdf, docx, xlsx, pptx, html, image"),
    ("?kind=txt", "kind must be one of pdf, docx, xlsx, pptx, html, image"),
    ("?kind=pdf&kind=pdf", "kind must be one of pdf, docx, xlsx, pptx, html, image"),
    ("?kind=pdf&maxPages=0", "maxPages must be a positive integer"),
    ("?kind=pdf&maxPages=-1", "maxPages must be a positive integer"),
    ("?kind=pdf&maxPages=1.5", "maxPages must be a positive integer"),
    ("?kind=pdf&maxPages=", "maxPages must be a positive integer"),
    ("?kind=pdf&maxPages=1&maxPages=2", "maxPages must be a positive integer"),
    ("?kind=pdf&memoryBytes=0", "memoryBytes must be a positive integer"),
    ("?kind=pdf&memoryBytes=1e9", "memoryBytes must be a positive integer"),
    ("?kind=pdf&memoryBytes=", "memoryBytes must be a positive integer"),
    ("?kind=pdf&memoryBytes=1&memoryBytes=2", "memoryBytes must be a positive integer"),
    ("?kind=pdf&timeoutMs=0", "timeoutMs must be a positive integer"),
    ("?kind=pdf&timeoutMs=2.5", "timeoutMs must be a positive integer"),
]


@pytest.mark.parametrize(("query", "message"), BAD_QUERIES)
def test_a_malformed_query_is_a_400(query: str, message: str) -> None:
    assert post(b"x", query) == (400, {"error": message})


def test_the_query_reads_as_the_contract_says() -> None:
    assert query_of("kind=image") == Query("image", SECTIONS_MAX, None, None)
    assert query_of("kind=pptx&maxPages=3&other=1&memoryBytes=1048576&timeoutMs=90000") == Query(
        "pptx", 3, 1024 * 1024, 90.0
    )


def test_the_callers_time_limit_never_passes_the_reads_own() -> None:
    assert query_of("kind=pdf&maxPages=2&timeoutMs=999999999").timeout_s == time_limit(2)


@pytest.mark.parametrize("kind", ["html", "image", "pdf"])
def test_a_body_over_its_kinds_limit_is_a_413(kind: str, answered: list[tuple[str, bytes, int]]) -> None:
    limit = BODY_BYTES_MAX[kind]  # type: ignore[index]
    status, body = post(b"<" * (limit + 1), f"?kind={kind}")
    assert (status, body) == (413, {"error": f"the file is over {limit // (1024 * 1024)} MiB"})
    assert post(b"<" * limit, f"?kind={kind}")[0] == 200
    assert len(answered) == 1


def test_the_limits_are_the_shared_contracts() -> None:
    source = SHARED.read_text("utf-8")
    limits = source[source.index("KNOWLEDGE_DOCUMENT_LIMITS") :]
    for kind, limit in BODY_BYTES_MAX.items():
        found = re.search(rf"^\s+{kind}: ([\d ]+(?:\* [\d ]+)*),$", limits, re.MULTILINE)
        assert found, kind
        value = 1
        for factor in found[1].split("*"):
            value *= int(factor)
        assert value == limit, kind
    assert f"KNOWLEDGE_DOCUMENT_SECTIONS = {SECTIONS_MAX};" in source


def test_the_apps_clock_grows_with_the_pages_up_to_the_contracts_cap() -> None:
    assert time_limit(3) == BASE_SECONDS + 3 * PAGE_SECONDS
    assert time_limit(float("inf")) == BASE_SECONDS + SECTIONS_MAX * PAGE_SECONDS


def test_only_the_servers_own_principal_may_ask(answered: list[tuple[str, bytes, int]]) -> None:
    assert post(b"x", internal=False)[0] == 401
    assert post(b"x", trust=None) == (403, {"error": "only the server reads documents here"})
    assert answered == []


def test_only_post_is_answered() -> None:
    client = TestClient(create_app(PrincipalVerifier(KEY)), base_url="http://python-app")
    response = client.get(DOCLING_PATH + "?kind=pdf", headers=_principal("GET"))
    assert (response.status_code, response.json()) == (405, {"error": "method not allowed"})


def test_past_the_cap_a_read_is_busy(monkeypatch: pytest.MonkeyPatch) -> None:
    endpoint = served_docling.DoclingEndpoint()
    endpoint.reading = DOCLING_READS_MAX
    monkeypatch.setattr(served_docling, "is_server_call", lambda principal: True)
    scope = {"type": "http", "method": "POST", "path": DOCLING_PATH, "headers": [], "query_string": b"", "state": {}}
    response = asyncio.run(endpoint.respond(served_docling.Request(scope)))
    assert (response.status_code, response.body) == (429, b'{"error":"busy"}')


def test_a_read_that_fails_is_a_500_and_frees_its_slot(monkeypatch: pytest.MonkeyPatch) -> None:
    async def broken(kind: str, data: bytes, max_pages: int, **options: object) -> DocumentRead:
        raise RuntimeError("Confidential detail")

    monkeypatch.setattr(served_docling, "read_document", broken)
    assert post(b"x") == (500, {"error": "the document could not be read"})
    assert post(b"x")[0] == 500


def test_nothing_of_the_file_is_logged(monkeypatch: pytest.MonkeyPatch, capfd: pytest.CaptureFixture[str]) -> None:
    async def broken(kind: str, data: bytes, max_pages: int, **options: object) -> DocumentRead:
        raise RuntimeError("Confidential detail")

    monkeypatch.setattr(served_docling, "read_document", broken)
    post(b"Confidential bytes")
    out, err = capfd.readouterr()
    assert "Confidential" not in out + err


def _install_models(folder: Path) -> None:
    for name in MODEL_PATHS:
        (folder / name).parent.mkdir(parents=True, exist_ok=True)
        if "." in name:
            (folder / name).write_bytes(b"")
        else:
            (folder / name).mkdir()


def test_the_models_folder_must_hold_every_model(tmp_path: Path) -> None:
    assert models_folder({"DOCLING_ARTIFACTS_PATH": str(tmp_path)}) == ""
    _install_models(tmp_path)
    assert models_folder({"DOCLING_ARTIFACTS_PATH": str(tmp_path)}) == str(tmp_path)
    (tmp_path / "EasyOcr" / "arabic.pth").unlink()
    assert models_folder({"DOCLING_ARTIFACTS_PATH": str(tmp_path)}) == ""


def test_without_the_variable_the_models_are_looked_for_in_their_usual_places(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    beside, image = tmp_path / "beside", tmp_path / "image"
    monkeypatch.setattr(docling_read, "DEFAULT_MODELS", (beside, image))
    assert models_folder({}) == ""
    _install_models(image)
    assert models_folder({}) == str(image)
    _install_models(beside)
    assert models_folder({}) == str(beside)
    assert models_folder({"DOCLING_ARTIFACTS_PATH": str(tmp_path / "none")}) == ""


@pytest.mark.parametrize("kind", ["pdf", "image"])
def test_without_the_models_pdfs_and_images_are_unsupported_at_once(kind: docling_read.Kind) -> None:
    started = time.monotonic()
    assert asyncio.run(read_document(kind, b"%PDF-1.4", models="")) == docling_read.refused("unsupported")
    assert time.monotonic() - started < 1


def _docling_absent() -> bool:
    import importlib.util

    return importlib.util.find_spec("docling") is None


@pytest.mark.skipif(not _docling_absent(), reason="Docling is installed here")
@pytest.mark.parametrize("kind", ["docx", "xlsx", "pptx", "html", "pdf", "image"])
def test_without_docling_every_kind_is_unsupported(kind: docling_read.Kind, tmp_path: Path) -> None:
    assert asyncio.run(read_document(kind, b"<p>hi</p>", models=str(tmp_path))) == docling_read.refused("unsupported")


def test_a_child_past_its_limits_is_stopped_and_gone() -> None:
    assert asyncio.run(read_document("html", b"<p>x</p>", timeout_s=0.001)) == docling_read.refused("stopped")
    assert asyncio.run(read_document("html", b"<p>x</p>", memory_bytes=1)) == docling_read.refused("stopped")


def test_the_child_hears_nothing_of_this_process(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("OMB_SECRET_SETTING", "x")
    env = docling_read._environment("/tmp/home", "/models")  # pyright: ignore[reportPrivateUsage]
    assert "OMB_SECRET_SETTING" not in env and "PATH" not in env and "PYTHONPATH" not in env
    assert env["HF_HUB_OFFLINE"] == env["HF_HUB_DISABLE_TELEMETRY"] == env["DO_NOT_TRACK"] == "1"
    assert env["HOME"] == env["HF_HOME"] == env["TORCH_HOME"] == env["EASYOCR_MODULE_PATH"] == "/tmp/home"
    assert env["DOCLING_ARTIFACTS_PATH"] == "/models"


def _lines(*records: str) -> bytes:
    return "".join(record + "\n" for record in records).encode()


PAGES_2 = '{"pages": 2}'
DONE = '{"done": true}'
PARSED = [
    (b"", "unreadable"),
    (b"[]\n", "unreadable"),
    (b"not json\n", "unreadable"),
    (_lines('{"refused": "nope"}'), "unreadable"),
    (_lines('{"refused": "stopped"}'), "unreadable"),
    (_lines(PAGES_2), "unreadable"),
    (_lines(PAGES_2, '{"page": 1, "text": "a", "ocr": false}'), "unreadable"),
    (_lines('{"page": 1, "text": "", "ocr": false}', DONE), "unreadable"),
    (_lines('{"pages": 0}', DONE), "unreadable"),
    (_lines(PAGES_2, PAGES_2, DONE), "unreadable"),
    (_lines(PAGES_2, '{"page": 0, "text": "", "ocr": false}', DONE), "unreadable"),
    (_lines(PAGES_2, '{"page": true, "text": "", "ocr": false}', DONE), "unreadable"),
    (_lines(PAGES_2, '{"page": 1, "text": 3, "ocr": false}', DONE), "unreadable"),
    (_lines(PAGES_2, '{"page": 1, "text": "", "label": 3, "ocr": false}', DONE), "unreadable"),
    (_lines(PAGES_2, '{"page": 1, "text": ""}', DONE), "unreadable"),
    (_lines(PAGES_2, '{"page": 1, "text": "", "ocr": 1}', DONE), "unreadable"),
    (_lines(PAGES_2, *['{"page": 1, "text": "", "ocr": false}'] * 3, DONE), "unreadable"),
    (_lines(PAGES_2, DONE, '{"page": 1, "text": "", "ocr": false}'), "unreadable"),
    (_lines('{"refused": "too-many-pages"}'), "too-many-pages"),
    (_lines('{"refused": "unsupported"}'), "unsupported"),
    (_lines(PAGES_2, '{"page": 1, "text": "a", "ocr": false}', '{"refused": "too-much-text"}'), "too-much-text"),
]


@pytest.mark.parametrize(("out", "reason"), PARSED)
def test_a_reply_out_of_shape_is_unreadable(out: bytes, reason: str) -> None:
    assert parsed(out, 2).refused == reason


def test_a_good_reply_keeps_its_sections_in_ordinary_letters() -> None:
    out = _lines(
        PAGES_2, '{"page": 1, "text": "ﻻ", "label": "S", "ocr": false}', '{"page": 2, "text": "b", "ocr": true}', DONE
    )
    assert parsed(out, 2) == DocumentRead([Section(1, "لا", "S"), Section(2, "b")], True, None)


def test_ocr_is_said_only_when_ocr_found_text() -> None:
    out = _lines(PAGES_2, '{"page": 1, "text": "a", "ocr": false}', '{"page": 2, "text": " ", "ocr": true}', DONE)
    assert parsed(out, 2).ocr is False


def test_past_its_time_a_read_keeps_the_pages_it_finished() -> None:
    first = '{"page": 1, "text": "Clinic hours", "ocr": true}'
    cut_short = '{"page": 2, "te'
    answer = parsed(_lines(PAGES_2, first) + cut_short.encode(), 2, time_up=True)
    assert answer == DocumentRead([Section(1, "Clinic hours")], True, None, partial=True)
    assert answer.wire() == {"sections": [{"page": 1, "text": "Clinic hours"}], "ocr": True, "partial": True}
    assert parsed(_lines(PAGES_2, first), 2).refused == "unreadable"


def test_past_its_time_a_read_with_no_text_is_stopped() -> None:
    assert parsed(b"", 2, time_up=True) == docling_read.refused("stopped")
    assert parsed(_lines(PAGES_2, '{"page": 1, "text": " ", "ocr": true}'), 2, time_up=True).refused == "stopped"


def test_a_finished_read_is_never_partial() -> None:
    out = _lines(PAGES_2, '{"page": 1, "text": "a", "ocr": false}', DONE)
    assert parsed(out, 2, time_up=True) == DocumentRead([Section(1, "a")], False, None)
    assert "partial" not in DocumentRead([Section(1, "a")], False, None).wire()


def _zip(names: list[str]) -> bytes:
    out = io.BytesIO()
    with zipfile.ZipFile(out, "w") as archive:
        for name in names:
            archive.writestr(name, "<x/>")
    return out.getvalue()


def test_sheets_and_slides_are_counted_before_docling_loads() -> None:
    sheets = _zip(["xl/workbook.xml", "xl/worksheets/sheet1.xml", "xl/worksheets/sheet2.xml",
                   "xl/worksheets/_rels/sheet1.xml.rels", "xl/chartsheets/sheet1.xml"])  # fmt: skip
    assert docling_process.page_count("xlsx", sheets) == 3
    slides = _zip(["ppt/presentation.xml", "ppt/slides/slide1.xml", "ppt/slides/slide2.xml",
                   "ppt/slides/_rels/slide1.xml.rels", "ppt/slideLayouts/slideLayout1.xml"])  # fmt: skip
    assert docling_process.page_count("pptx", slides) == 2
    assert docling_process.page_count("docx", _zip(["word/document.xml"])) == 1
    assert docling_process.page_count("html", b"<p>") == 1


def test_an_office_file_that_is_no_zip_or_expands_too_far_is_unreadable(monkeypatch: pytest.MonkeyPatch) -> None:
    for kind in ("docx", "xlsx", "pptx"):
        with pytest.raises(docling_process.Refused, match="unreadable"):
            docling_process.page_count(kind, b"not a zip")
    monkeypatch.setattr(docling_process, "_ZIP_ENTRIES_MAX", 2)
    with pytest.raises(docling_process.Refused, match="unreadable"):
        docling_process.checked_zip(_zip(["a", "b", "c"]))
    monkeypatch.setattr(docling_process, "_ZIP_ENTRIES_MAX", 10)
    monkeypatch.setattr(docling_process, "_ZIP_BYTES_MAX", 7)
    with pytest.raises(docling_process.Refused, match="unreadable"):
        docling_process.checked_zip(_zip(["a", "b"]))


def test_an_image_is_counted_by_frames_and_capped_in_pixels(monkeypatch: pytest.MonkeyPatch) -> None:
    image = pytest.importorskip("PIL.Image")
    monkeypatch.setattr(image, "MAX_IMAGE_PIXELS", image.MAX_IMAGE_PIXELS)
    out = io.BytesIO()
    frames = [image.new("L", (20, 10)), image.new("L", (20, 10))]
    frames[0].save(out, "TIFF", save_all=True, append_images=frames[1:])
    assert docling_process.image_frames(out.getvalue()) == ("image.tiff", 2)
    png = io.BytesIO()
    frames[0].save(png, "PNG")
    assert docling_process.image_frames(png.getvalue()) == ("image.png", 1)
    gif = io.BytesIO()
    frames[0].save(gif, "GIF")
    for data in (gif.getvalue(), b"not an image"):
        with pytest.raises(docling_process.Refused, match="unreadable"):
            docling_process.image_frames(data)
    monkeypatch.setattr(docling_process, "_IMAGE_PIXELS_MAX", 199)
    with pytest.raises(docling_process.Refused, match="unreadable"):
        docling_process.image_frames(png.getvalue())


def _records(
    monkeypatch: pytest.MonkeyPatch, found: list[docling_process.Section], **limits: float
) -> list[dict[str, object]]:
    monkeypatch.setattr(docling_process.importlib.util, "find_spec", lambda name: object())
    monkeypatch.setattr(docling_process, "page_count", lambda kind, data: len(found))
    monkeypatch.setattr(docling_process, "Converters", lambda models, guard: None)
    monkeypatch.setattr(docling_process, "sections", lambda kind, data, converters: iter(found))
    pages: list[int] = []
    bounds = docling_process.Limits(limits.get("max_pages", 10), int(limits.get("text_chars_max", 100)))
    guard = docling_process._Guard()  # pyright: ignore[reportPrivateUsage]
    answer = list(docling_process.records("xlsx", b"", bounds, "/models", guard, pages.append))
    assert pages in ([], [len(found)])
    return answer


def test_the_child_writes_the_page_count_then_each_section_then_done(monkeypatch: pytest.MonkeyPatch) -> None:
    Found = docling_process.Section
    assert _records(monkeypatch, [Found(1, "a", False, "Sheet"), Found(2, " ", True)]) == [
        {"pages": 2},
        {"page": 1, "text": "a", "ocr": False, "label": "Sheet"},
        {"page": 2, "text": " ", "ocr": True},
        {"done": True},
    ]


def test_the_childs_limits_are_refusals(monkeypatch: pytest.MonkeyPatch) -> None:
    Found = docling_process.Section
    assert _records(monkeypatch, [Found(1, "a", False)] * 3, max_pages=2) == [{"refused": "too-many-pages"}]
    assert _records(monkeypatch, [Found(1, "a" * 60, False)] * 2, text_chars_max=100)[-1] == {
        "refused": "too-much-text"
    }
    assert _records(monkeypatch, [Found(1, "\U0001f600" * 50, False)], text_chars_max=99)[-1] == {
        "refused": "too-much-text"
    }


def test_whatever_a_reader_raises_is_unreadable(monkeypatch: pytest.MonkeyPatch) -> None:
    def hostile(kind: str, data: bytes, converters: object) -> Iterator[docling_process.Section]:
        raise RecursionError
        yield

    _records(monkeypatch, [])
    monkeypatch.setattr(docling_process, "sections", hostile)
    bounds = docling_process.Limits(10, 100)
    guard = docling_process._Guard()  # pyright: ignore[reportPrivateUsage]
    assert list(docling_process.records("docx", b"", bounds, "", guard, lambda pages: None))[-1] == {
        "refused": "unreadable"
    }


def test_pdfs_and_images_need_the_models_even_in_the_child() -> None:
    guard = docling_process._Guard()  # pyright: ignore[reportPrivateUsage]
    for kind in ("pdf", "image"):
        answer = docling_process.records(kind, b"", docling_process.Limits(10, 100), "", guard, lambda pages: None)
        assert list(answer) == [{"refused": "unsupported"}]


def test_the_guard_refuses_sockets_always_and_programs_once_closed() -> None:
    guard = docling_process._Guard()  # pyright: ignore[reportPrivateUsage]
    with pytest.raises(PermissionError):
        guard("socket.connect", ())
    guard("subprocess.Popen", ())
    guard.programs_closed = True
    for event in ("subprocess.Popen", "os.system", "os.posix_spawn"):
        with pytest.raises(PermissionError):
            guard(event, ())
    guard("open", ())


def test_the_child_runs_this_very_code() -> None:
    command = docling_read._command("pdf", 3, 10, 20, "/m")  # pyright: ignore[reportPrivateUsage]
    assert command[:2] == [sys.executable, "-I"]
    assert command[-7:] == ["pdf", "3", "10", repr(BASE_SECONDS), repr(PAGE_SECONDS), "20", "/m"]


def _status(method: str, **principal: object) -> tuple[int, object]:
    client = TestClient(create_app(PrincipalVerifier(KEY)), base_url="http://python-app")
    headers = _principal(method, path=DOCLING_STATUS_PATH, **principal)  # type: ignore[arg-type]
    response = client.request(method, DOCLING_STATUS_PATH, headers=headers)
    return response.status_code, response.json()


@pytest.mark.parametrize("method", ["GET", "POST"])
def test_the_status_says_whether_docling_and_its_models_are_installed(
    method: str, monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    monkeypatch.setattr(served_docling, "docling_ready", lambda: True)
    assert _status(method) == (200, {"docling": True})
    monkeypatch.setattr(served_docling, "docling_ready", lambda: False)
    assert _status(method) == (200, {"docling": False})
    assert _status(method, trust=None) == (403, {"error": "only the server reads documents here"})


def test_docling_is_ready_only_with_the_library_and_the_models(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    _install_models(tmp_path)
    monkeypatch.setenv("DOCLING_ARTIFACTS_PATH", str(tmp_path))
    monkeypatch.setattr(docling_read.importlib.util, "find_spec", lambda name: object())
    assert docling_read.docling_ready() is True
    monkeypatch.setattr(docling_read.importlib.util, "find_spec", lambda name: None)
    assert docling_read.docling_ready() is False
    monkeypatch.setattr(docling_read.importlib.util, "find_spec", lambda name: object())
    monkeypatch.setenv("DOCLING_ARTIFACTS_PATH", str(tmp_path / "none"))
    assert docling_read.docling_ready() is False


def test_the_endpoint_passes_the_callers_memory_and_time_limits_on(monkeypatch: pytest.MonkeyPatch) -> None:
    asked: list[dict[str, object]] = []

    async def fake(kind: str, data: bytes, max_pages: int, **options: object) -> DocumentRead:
        asked.append(options)
        return DocumentRead([], False, None)

    monkeypatch.setattr(served_docling, "read_document", fake)
    post(b"x", "?kind=docx&memoryBytes=1048576&timeoutMs=1500")
    post(b"x", "?kind=docx")
    assert asked == [{"memory_bytes": 1024 * 1024, "timeout_s": 1.5}, {"memory_bytes": None, "timeout_s": None}]


def test_the_memory_cap_is_six_gib_or_less_on_a_small_host() -> None:
    assert memory_cap(None) == MEMORY_BYTES == 6 * GIB
    assert memory_cap(64 * GIB) == MEMORY_BYTES
    assert memory_cap(4 * GIB) == int(4 * GIB * HOST_MEMORY_SHARE) < MEMORY_BYTES


def test_the_host_memory_is_the_lower_of_the_physical_and_the_containers(tmp_path: Path) -> None:
    physical = host_memory_bytes(())
    assert physical is not None and physical > 256 * 1024**2
    limit = tmp_path / "memory.max"
    limit.write_text("1073741824\n", "ascii")
    assert host_memory_bytes((str(limit),)) == GIB
    limit.write_text(str(physical * 2), "ascii")
    assert host_memory_bytes((str(limit),)) == physical
    limit.write_text("max\n", "ascii")
    assert host_memory_bytes((str(limit), str(tmp_path / "absent"))) == physical


def test_without_any_reading_of_the_host_the_cap_is_six_gib(monkeypatch: pytest.MonkeyPatch) -> None:
    def unknown(name: str) -> int:
        raise ValueError(name)

    monkeypatch.setattr(docling_read.os, "sysconf", unknown)
    assert host_memory_bytes(()) is None


def test_a_read_never_takes_more_memory_than_the_cap(monkeypatch: pytest.MonkeyPatch) -> None:
    given: list[int] = []

    def command(kind: str, max_pages: float, memory_bytes: int, text_chars_max: int, models: str) -> list[str]:
        given.append(memory_bytes)
        return [sys.executable, "-c", "pass"]

    monkeypatch.setattr(docling_read, "_command", command)
    monkeypatch.setattr(docling_read, "host_memory_bytes", lambda: 2 * GIB)
    cap = int(2 * GIB * HOST_MEMORY_SHARE)
    for asked in (None, 10 * GIB, 5 * 1024**2):
        asyncio.run(read_document("docx", b"x", memory_bytes=asked))
    assert given == [cap, cap, 5 * 1024**2]


def _child_writes(monkeypatch: pytest.MonkeyPatch, script: str) -> None:
    def command(kind: str, max_pages: float, memory_bytes: int, text_chars_max: int, models: str) -> list[str]:
        return [sys.executable, "-c", script]

    monkeypatch.setattr(docling_read, "_command", command)


FIRST_PAGE = (
    "import os, sys\n"
    'sys.stdout.write(\'{"pages": 2}\\n{"page": 1, "text": "Clinic hours", "ocr": true}\\n\')\n'
    "sys.stdout.flush()\n"
)


def test_a_child_whose_time_ran_out_gives_the_pages_it_finished(monkeypatch: pytest.MonkeyPatch) -> None:
    _child_writes(monkeypatch, FIRST_PAGE + f"os._exit({TIME_UP_EXIT})\n")
    answer = asyncio.run(read_document("docx", b"x"))
    assert answer == DocumentRead([Section(1, "Clinic hours")], True, None, partial=True)


def test_a_child_stopped_by_the_parents_clock_gives_the_pages_it_finished(monkeypatch: pytest.MonkeyPatch) -> None:
    _child_writes(monkeypatch, FIRST_PAGE + "import time; time.sleep(60)\n")
    started = time.monotonic()
    answer = asyncio.run(read_document("docx", b"x", timeout_s=1))
    assert answer == DocumentRead([Section(1, "Clinic hours")], True, None, partial=True)
    assert time.monotonic() - started < 10


def test_a_child_killed_for_memory_keeps_nothing(monkeypatch: pytest.MonkeyPatch) -> None:
    _child_writes(monkeypatch, FIRST_PAGE + "import signal; os.kill(os.getpid(), signal.SIGKILL)\n")
    assert asyncio.run(read_document("docx", b"x")) == docling_read.refused("stopped")


def test_a_child_that_fails_otherwise_is_unreadable(monkeypatch: pytest.MonkeyPatch) -> None:
    _child_writes(monkeypatch, FIRST_PAGE + "os._exit(1)\n")
    assert asyncio.run(read_document("docx", b"x")) == docling_read.refused("unreadable")


def test_the_childs_watcher_ends_it_with_the_time_up_code_once_its_time_is_up() -> None:
    script = "from clinicle_app.knowledgebase import docling_process as d; d._watch(1 << 50, d._Clock(0))"
    done = subprocess.run([sys.executable, "-c", script], env={"PYTHONPATH": str(SOURCE)}, timeout=30, check=False)
    assert done.returncode == TIME_UP_EXIT


def test_the_markdown_has_no_image_placeholders_or_escaped_underscores(monkeypatch: pytest.MonkeyPatch) -> None:
    layers = SimpleNamespace(ContentLayer=SimpleNamespace(BODY="body", FURNITURE="furniture"))
    monkeypatch.setattr(docling_process, "optional", lambda module: layers)
    asked: list[dict[str, object]] = []

    class Document:
        def export_to_markdown(self, **options: object) -> str:
            asked.append(options)
            return "text"

    docling_process._markdown(Document(), 3)  # pyright: ignore[reportPrivateUsage]
    docling_process._markdown(Document())  # pyright: ignore[reportPrivateUsage]
    for options in asked:
        assert options["escape_underscores"] is False and options["image_placeholder"] == ""
    assert [options["page_no"] for options in asked] == [3, None]


def test_a_client_that_goes_away_ends_the_read_and_frees_the_slot_at_once(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    pids = tmp_path / "pids"
    monkeypatch.setattr(docling_read, "_command", lambda *limits: slow_child.command(pids))  # pyright: ignore[reportUnknownLambdaType]
    monkeypatch.setattr(served_docling, "is_server_call", lambda principal: True)
    endpoint = served_docling.DoclingEndpoint()
    gone = asyncio.run(slow_child.leave_while_reading(endpoint, b"kind=docx", pids))
    assert gone.seconds_to_answer < 1
    assert gone.status == 499
    assert endpoint.reading == 0
    assert slow_child.gone_within(gone.pids, 1)
