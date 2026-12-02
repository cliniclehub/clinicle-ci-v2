"""knowledgebase/pdf_text.py: a PDF's page texts read in a child process, and what each limit really does. After every
case no child of the read is left running."""

from __future__ import annotations

import asyncio
import os
import subprocess
import sys
import time
from collections.abc import Iterator
from pathlib import Path
from typing import Any

import pytest

from clinicle_app.knowledgebase import pdf_text, pdf_text_process
from clinicle_app.knowledgebase.pdf_text import PdfRead, read_pdf_pages, resident_bytes

from .pdf_fixtures import encrypted, pdf, text_page, tree_pdf

MIB = 1024 * 1024
THREE_PAGES = pdf([text_page("Hello world", "line two"), b"", text_page("Page (three)")])
# About three seconds of pypdf's text extraction, from a 5 KB file.
SLOW_CONTENT = b"BT /F1 12 Tf " + b"(word ) Tj 1 0 Td " * 100_000 + b"ET"
SLOW = pdf([SLOW_CONTENT], compress=True)
# 60 MB of text from a 60 KB file: several hundred MB resident while pypdf reads it.
HUGE = pdf([b"BT /F1 12 Tf (" + b"A" * 60_000_000 + b") Tj ET"], compress=True)


def _gone(pid: int) -> bool:
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return True
    return False


@pytest.fixture(autouse=True)
def children(monkeypatch: pytest.MonkeyPatch) -> Iterator[list[int]]:
    """Each child a read starts; each must be gone, and reaped, once its read returned."""
    started: list[int] = []
    spawn = asyncio.create_subprocess_exec

    async def counted(*args: Any, **kwargs: Any) -> asyncio.subprocess.Process:
        process = await spawn(*args, **kwargs)
        started.append(process.pid)
        return process

    monkeypatch.setattr(pdf_text.asyncio, "create_subprocess_exec", counted)
    yield started
    assert all(_gone(pid) for pid in started), "a child outlived its read"


def read(data: bytes, max_pages: float = float("inf"), **limits: Any) -> tuple[PdfRead, float]:
    start = time.monotonic()
    answer = asyncio.run(read_pdf_pages(data, max_pages, **limits))
    return answer, time.monotonic() - start


def test_each_page_is_read_in_order_and_a_blank_page_is_empty() -> None:
    answer, _ = read(THREE_PAGES)
    assert answer == PdfRead(["Hello world\nline two\n", "", "Page (three)\n"], None)


def test_a_pdf_of_blank_pages_gives_empty_texts() -> None:
    assert read(pdf([b"", b"", b""]))[0] == PdfRead(["", "", ""], None)


def test_more_pages_than_allowed_are_refused_before_any_text_is_read() -> None:
    assert read(THREE_PAGES, 2)[0] == PdfRead(None, "too-many-pages")
    assert read(THREE_PAGES, 3)[0].texts is not None
    answer, seconds = read(pdf([SLOW_CONTENT, SLOW_CONTENT]), 1, timeout_s=30)
    assert answer == PdfRead(None, "too-many-pages")
    assert seconds < 2


def test_the_declared_page_count_is_trusted_neither_way() -> None:
    assert read(pdf([text_page("x")], count=10**9), 5)[0] == PdfRead(["x\n"], None)
    assert read(pdf([text_page("x")] * 3, count=1), 2)[0] == PdfRead(None, "too-many-pages")


def test_a_huge_page_tree_is_refused_without_being_built() -> None:
    data = tree_pdf(20)
    assert len(data) < 2048
    answer, seconds = read(data, 5, timeout_s=30)
    assert answer == PdfRead(None, "too-many-pages")
    assert seconds < 2


def test_a_page_tree_that_never_ends_is_unreadable() -> None:
    assert read(tree_pdf(3, cycle=True), 5, timeout_s=30)[0] == PdfRead(None, "unreadable")


def _child(monkeypatch: pytest.MonkeyPatch, *command: str) -> None:
    monkeypatch.setattr(pdf_text, "_command", lambda limits: [*command, *limits])


def test_a_child_without_pypdf_is_unreadable(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    (tmp_path / "clinicle_app").symlink_to(Path(pdf_text.__file__).resolve().parents[1])
    (tmp_path / "pypdf").mkdir()
    (tmp_path / "pypdf" / "__init__.py").write_text("raise ImportError('no pypdf here')\n")
    _child(monkeypatch, sys.executable, "-I", "-c", pdf_text._BOOT, str(tmp_path), pdf_text._MODULE)  # pyright: ignore[reportPrivateUsage]
    assert read(THREE_PAGES)[0] == PdfRead(None, "unreadable")


@pytest.mark.parametrize(
    "code",
    ["import sys; sys.exit(3)", "print('not json')", "pass", "print('{\"texts\": [1]}')",
     "import os, signal; os.kill(os.getpid(), signal.SIGSEGV)"],
    ids=["exits non-zero", "garbage on stdout", "nothing on stdout", "the wrong shape", "crashes"],
)  # fmt: skip
def test_any_other_failure_of_the_child_is_unreadable(monkeypatch: pytest.MonkeyPatch, code: str) -> None:
    _child(monkeypatch, sys.executable, "-I", "-c", code)
    assert read(THREE_PAGES)[0] == PdfRead(None, "unreadable")


def test_a_child_that_cannot_start_is_unreadable(monkeypatch: pytest.MonkeyPatch) -> None:
    _child(monkeypatch, "/nonexistent/python")
    assert read(THREE_PAGES)[0] == PdfRead(None, "unreadable")


def test_text_past_the_limit_is_refused() -> None:
    assert read(THREE_PAGES, text_chars_max=10)[0] == PdfRead(None, "too-much-text")
    assert read(THREE_PAGES, text_chars_max=34)[0].texts is not None
    assert read(THREE_PAGES, text_chars_max=33)[0] == PdfRead(None, "too-much-text")


@pytest.mark.parametrize(
    "data",
    [b"", b"not a pdf" * 100, THREE_PAGES[: len(THREE_PAGES) // 2], b"%PDF-1.4\n" + os.urandom(4096)],
    ids=["zero bytes", "garbage", "cut in half", "random after a header"],
)
def test_a_file_pypdf_cannot_open_is_unreadable(data: bytes) -> None:
    assert read(data)[0] == PdfRead(None, "unreadable")


def test_an_encrypted_pdf_opens_only_with_the_empty_password() -> None:
    assert read(encrypted(THREE_PAGES, "secret"))[0] == PdfRead(None, "unreadable")
    assert read(encrypted(THREE_PAGES, ""))[0] == read(THREE_PAGES)[0]


def test_a_time_bomb_is_stopped_at_the_time_limit() -> None:
    answer, seconds = read(SLOW, timeout_s=0.5)
    assert answer == PdfRead(None, "stopped")
    assert seconds < 1.5


def test_a_memory_bomb_is_stopped_at_the_memory_limit() -> None:
    answer, seconds = read(HUGE, memory_bytes=200 * MIB, text_chars_max=10**9)
    assert answer == PdfRead(None, "stopped")
    assert seconds < 10


def test_the_child_stops_itself_past_its_memory_cap() -> None:
    """The child's own watcher, with no parent watching: it dies of SIGKILL."""
    source = Path(pdf_text.__file__).resolve().parents[2]
    command = [sys.executable, "-I", "-c", pdf_text._BOOT, str(source), "clinicle_app.knowledgebase.pdf_text_process"]  # pyright: ignore[reportPrivateUsage]
    done = subprocess.run(
        [*command, "inf", str(200 * MIB), "60", str(10**9)],
        input=HUGE,
        capture_output=True,
        timeout=60,
        check=False,
        env={},
    )
    assert done.returncode == -9
    assert done.stdout == b""


def test_the_parent_stops_a_child_past_the_memory_cap() -> None:
    """The parent's watcher alone, on a child that holds 300 MB and never checks itself."""

    async def watched() -> tuple[bool, int | None]:
        hog = await asyncio.create_subprocess_exec(
            sys.executable, "-I", "-c", "import time; x = bytearray(300 * 1024 * 1024); time.sleep(30)",
            start_new_session=True,
        )  # fmt: skip
        try:
            killed = await asyncio.wait_for(pdf_text._watch(hog, 100 * MIB), 20)  # pyright: ignore[reportPrivateUsage]
            return killed, await hog.wait()
        finally:
            if hog.returncode is None:
                hog.kill()
                await hog.wait()

    assert asyncio.run(watched()) == (True, -9)


def test_resident_memory_is_read_on_this_platform() -> None:
    resident = resident_bytes(os.getpid())
    assert resident is not None and 10 * MIB < resident < 8 * 1024 * MIB


def test_a_read_cancelled_by_its_caller_takes_its_child_down(children: list[int]) -> None:
    async def cancelled() -> None:
        task = asyncio.ensure_future(read_pdf_pages(SLOW))
        while not children:
            await asyncio.sleep(0.01)
        await asyncio.sleep(0.2)
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task

    asyncio.run(cancelled())


def test_every_page_goes_through_ordinary_letters(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(pdf_text, "ordinary_letters", lambda text: f"<{text}>")
    assert read(THREE_PAGES)[0].texts == ["<Hello world\nline two\n>", "<>", "<Page (three)\n>"]


def test_only_lines_with_presentation_forms_are_normalised_and_none_reordered() -> None:
    logical = "\ufee3\ufeae\ufedb\ufeb0 Clinic"
    assert pdf_text.ordinary_letters(f"{logical}\nﬁ ① x²\n") == "مركز Clinic\nﬁ ① x²\n"
    assert pdf_text.ordinary_letters("ﬁ ①") == "ﬁ ①"


def test_the_child_sees_none_of_the_servers_environment(monkeypatch: pytest.MonkeyPatch) -> None:
    seen: dict[str, Any] = {}
    spawn = asyncio.create_subprocess_exec

    async def spy(*args: Any, **kwargs: Any) -> asyncio.subprocess.Process:
        seen.update(kwargs, args=args)
        return await spawn(*args, **kwargs)

    monkeypatch.setenv("OMB_SECRET_FOR_TEST", "x")
    monkeypatch.setattr(pdf_text.asyncio, "create_subprocess_exec", spy)
    read(THREE_PAGES)
    assert seen["env"] == {}
    assert seen["args"][:2] == (sys.executable, "-I")


def test_the_child_may_open_no_socket_and_start_no_program() -> None:
    for event in ("socket.connect", "socket.__new__", "subprocess.Popen", "os.system", "os.posix_spawn", "os.exec"):
        with pytest.raises(PermissionError):
            pdf_text_process._refuse_outside_calls(event, ())  # pyright: ignore[reportPrivateUsage]
    pdf_text_process._refuse_outside_calls("open", ())  # pyright: ignore[reportPrivateUsage]
