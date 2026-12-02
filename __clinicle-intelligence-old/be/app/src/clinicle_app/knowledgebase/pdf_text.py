"""A PDF's text, page by page, read the way the Node server's knowledge-base/pdf.ts reads it: in a process of its own
(pdf_text_process.py) killed past the time and memory limits, with Arabic presentation forms made ordinary letters.
Nothing a PDF holds can raise out of `read_pdf_pages`; the worst it can do is take its child down.
"""

from __future__ import annotations

import asyncio
import contextlib
import ctypes
import json
import math
import os
import re
import signal
import sys
import unicodedata
from dataclasses import dataclass
from pathlib import Path
from typing import Final, Literal, cast

Refusal = Literal["too-many-pages", "too-much-text", "unreadable", "stopped"]
_REFUSALS: Final[frozenset[str]] = frozenset({"too-many-pages", "too-much-text", "unreadable"})
_MODULE: Final = "clinicle_app.knowledgebase.pdf_text_process"
# The directory holding this clinicle_app, so the child runs this very code even when -I hides PYTHONPATH from it.
_SOURCE_ROOT: Final = str(Path(__file__).resolve().parents[2])
_BOOT: Final = (
    "import runpy, sys; sys.path.insert(0, sys.argv.pop(1)); "
    "runpy.run_module(sys.argv.pop(1), run_name='__main__', alter_sys=True)"
)
_WATCH_SECONDS: Final = 0.05
_PRESENTATION_FORM: Final = re.compile("[\ufb50-\ufdff\ufe70-\ufeff]")


@dataclass(frozen=True)
class PdfRead:
    """The page texts (index 0 is page 1; a page without a text layer is ""), or why there are none."""

    texts: list[str] | None
    refused: Refusal | None


def _linux_rss(pid: int) -> int | None:
    try:
        resident = Path(f"/proc/{pid}/statm").read_text("ascii").split()[1]
    except (OSError, IndexError):
        return None
    return int(resident) * os.sysconf("SC_PAGE_SIZE")


class _RusageInfoV0(ctypes.Structure):
    # struct rusage_info_v0 of <sys/resource.h> (macOS), read with proc_pid_rusage(pid, RUSAGE_INFO_V0, ...).
    _fields_ = [
        ("uuid", ctypes.c_uint8 * 16),
        ("user_time", ctypes.c_uint64),
        ("system_time", ctypes.c_uint64),
        ("pkg_idle_wkups", ctypes.c_uint64),
        ("interrupt_wkups", ctypes.c_uint64),
        ("pageins", ctypes.c_uint64),
        ("wired_size", ctypes.c_uint64),
        ("resident_size", ctypes.c_uint64),
        ("phys_footprint", ctypes.c_uint64),
        ("proc_start_abstime", ctypes.c_uint64),
        ("proc_exit_abstime", ctypes.c_uint64),
    ]


def _libproc() -> ctypes.CDLL | None:
    if sys.platform != "darwin":
        return None
    try:
        return ctypes.CDLL("/usr/lib/libproc.dylib")
    except OSError:
        return None


_LIBPROC: Final = _libproc()


def _darwin_rss(pid: int) -> int | None:
    if _LIBPROC is None:
        return None
    info = _RusageInfoV0()
    if _LIBPROC.proc_pid_rusage(ctypes.c_int(pid), ctypes.c_int(0), ctypes.byref(info)) != 0:
        return None
    return int(info.resident_size)


def resident_bytes(pid: int) -> int | None:
    """The resident memory of process `pid`, or None where it cannot be read."""
    return _darwin_rss(pid) if sys.platform == "darwin" else _linux_rss(pid)


def _kill(process: asyncio.subprocess.Process) -> None:
    with contextlib.suppress(ProcessLookupError, PermissionError):
        os.killpg(process.pid, signal.SIGKILL)


async def _watch(process: asyncio.subprocess.Process, memory_bytes: int) -> bool:
    """Kills the child once its resident memory passes the cap; True if it did."""
    while process.returncode is None:
        resident = resident_bytes(process.pid)
        if resident is not None and resident > memory_bytes:
            _kill(process)
            return True
        await asyncio.sleep(_WATCH_SECONDS)
    return False


def _parsed(out: bytes) -> PdfRead:
    """The child's reply; anything else is unreadable, so the caller reads the file its own way."""
    try:
        answer = json.loads(out.decode("utf-8", "surrogatepass"))
    except ValueError:
        return PdfRead(None, "unreadable")
    fields = cast(dict[str, object], answer) if isinstance(answer, dict) else {}
    texts = fields.get("texts")
    if isinstance(texts, list) and all(isinstance(text, str) for text in cast(list[object], texts)):
        return PdfRead(cast(list[str], texts), None)
    refused = fields.get("refused")
    if refused in _REFUSALS:
        return PdfRead(None, cast(Refusal, refused))
    return PdfRead(None, "unreadable")


def _command(limits: list[str]) -> list[str]:
    return [sys.executable, "-I", "-c", _BOOT, _SOURCE_ROOT, _MODULE, *limits]


async def _run(data: bytes, max_pages: float, memory_bytes: int, timeout_s: float, text_chars_max: int) -> PdfRead:
    """ "stopped" only when a limit killed the child: the parent's clock or watcher, or the child's own watcher, whose
    only way out is SIGKILL. Any other failure of the child is "unreadable"."""
    limits = [str(max_pages), str(memory_bytes), repr(timeout_s), str(text_chars_max)]
    try:
        process = await asyncio.create_subprocess_exec(
            *_command(limits),
            stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.DEVNULL,
            env={}, start_new_session=True,
        )  # fmt: skip
    except OSError:
        return PdfRead(None, "unreadable")
    watcher = asyncio.ensure_future(_watch(process, memory_bytes))
    out = b""
    timed_out = False
    try:
        async with asyncio.timeout(timeout_s):
            out, _ = await process.communicate(data)
    except TimeoutError:
        timed_out = True
    except (BrokenPipeError, ConnectionResetError):
        pass
    finally:  # also when the caller went away
        watcher.cancel()
        if process.returncode is None:
            _kill(process)
        await asyncio.shield(process.wait())
    over_memory = watcher.done() and not watcher.cancelled() and watcher.result()
    if timed_out or over_memory or process.returncode == -signal.SIGKILL:
        return PdfRead(None, "stopped")
    if process.returncode != 0:
        return PdfRead(None, "unreadable")
    return _parsed(out)


async def read_pdf_pages(
    data: bytes,
    max_pages: float = math.inf,
    *,
    memory_bytes: int = 1024**3,
    timeout_s: float = 60.0,
    text_chars_max: int = 16 * 1024 * 1024,
) -> PdfRead:
    """The text of each page of the PDF `data`, read in a child process; refused past `max_pages` pages (counted before
    any text is read), past `text_chars_max` characters, when pypdf cannot open it, or "stopped" once the child passed
    `timeout_s` or `memory_bytes` of resident memory."""
    read = await _run(data, max_pages, memory_bytes, timeout_s, text_chars_max)
    if read.texts is None:
        return read
    return PdfRead(await asyncio.to_thread(lambda: [ordinary_letters(text) for text in read.texts or []]), None)


def ordinary_letters(text: str) -> str:
    """Each line holding an Arabic presentation form, in ordinary letters (NFKC); every other line as it is.

    pypdf 7.1.1 already gives the presentation forms of visual-order PDFs (Chrome's, Word's) in logical order, so
    arabic_pdf.arabic_reading_order, which pdf.js output needs, would reverse correct text here."""
    if _PRESENTATION_FORM.search(text) is None:
        return text
    lines = text.split("\n")
    return "\n".join(unicodedata.normalize("NFKC", line) if _PRESENTATION_FORM.search(line) else line for line in lines)
