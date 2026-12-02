"""A Knowledge Base document of any kind read by Docling (the optional `docling` extra), in a process of its own
(docling_process.py) killed past its time and memory limits. Offline only: the models come from a folder installed
beside the app, and without them PDFs and images are "unsupported", so the Node server reads them itself.
Nothing a file holds can raise out of `read_document`; the worst it can do is take its child down.
"""

from __future__ import annotations

import asyncio
import contextlib
import importlib.util
import json
import math
import os
import signal
import sys
import tempfile
from collections.abc import Mapping
from dataclasses import dataclass
from pathlib import Path
from typing import Final, Literal, cast

from .pdf_text import ordinary_letters, resident_bytes

Kind = Literal["pdf", "docx", "xlsx", "pptx", "html", "image"]
KINDS: Final[tuple[Kind, ...]] = ("pdf", "docx", "xlsx", "pptx", "html", "image")
Refusal = Literal["too-many-pages", "too-much-text", "unreadable", "stopped", "unsupported"]
_REFUSALS: Final[frozenset[str]] = frozenset({"too-many-pages", "too-much-text", "unreadable", "unsupported"})

# be/ai/shared/knowledge-document.ts KNOWLEDGE_DOCUMENT_SECTIONS.
SECTIONS_MAX: Final = 200
TEXT_CHARS_MAX: Final = 16 * 1024 * 1024
# Docling's cold start is 12-15 s once the OCR models load, then 1-10 s a page on an idle 8-core arm64 Mac; with the
# machine's load near 20, a one-page scan took over 70 s.
BASE_SECONDS: Final = 120.0
PAGE_SECONDS: Final = 20.0
# Peaks measured on macOS arm64: Office and HTML 0.35 GB, text PDFs 1.4 GB, scans 2.6 GB, a photo with EasyOCR 4.7 GB.
MEMORY_BYTES: Final = 6 * 1024**3
# The share of the host's memory (or its container's limit) a read may take, so the Node server and its own readers
# keep the rest on a small machine.
HOST_MEMORY_SHARE: Final = 0.6
# cgroup v2, then v1: a container sees the host's physical memory, not its own limit.
_CGROUP_LIMITS: Final = ("/sys/fs/cgroup/memory.max", "/sys/fs/cgroup/memory/memory.limit_in_bytes")
# How the child says its time ran out (its sections so far stand); any other way out but 0 is a failure.
TIME_UP_EXIT: Final = 75
# What `docling-tools models download layout tableformer easyocr --easyocr-lang ar --easyocr-lang en` writes that a
# PDF or an image needs.
MODEL_PATHS: Final = (
    "docling-project--docling-layout-heron",
    "docling-project--docling-models",
    "EasyOcr/craft_mlt_25k.pth",
    "EasyOcr/arabic.pth",
    "EasyOcr/english_g2.pth",
)
# Where the models are looked for when DOCLING_ARTIFACTS_PATH is unset (the Node server hands the app no such variable):
# beside the app in a checkout, and where the server image installs them.
DEFAULT_MODELS: Final = (Path(__file__).resolve().parents[3] / "docling-models", Path("/opt/docling-models"))

_MODULE: Final = "clinicle_app.knowledgebase.docling_process"
_SOURCE_ROOT: Final = str(Path(__file__).resolve().parents[2])
_BOOT: Final = (
    "import runpy, sys; sys.path.insert(0, sys.argv.pop(1)); "
    "runpy.run_module(sys.argv.pop(1), run_name='__main__', alter_sys=True)"
)
_WATCH_SECONDS: Final = 0.05
# What the child's environment says, and nothing of this process's: offline, no telemetry, caches in its own folder.
_OFFLINE: Final = {
    "HF_HUB_OFFLINE": "1",
    "HF_HUB_DISABLE_TELEMETRY": "1",
    "TRANSFORMERS_OFFLINE": "1",
    "HF_DATASETS_OFFLINE": "1",
    "DO_NOT_TRACK": "1",
    "ORT_DISABLE_TELEMETRY": "1",
    "OMP_NUM_THREADS": "4",
    "LANG": "C.UTF-8",
}


@dataclass(frozen=True)
class Section:
    page: int
    text: str
    label: str | None = None


@dataclass(frozen=True)
class DocumentRead:
    """The sections and whether any text came from OCR, or why there are none. `partial`: the time ran out, and these
    are the pages read until then."""

    sections: list[Section] | None
    ocr: bool
    refused: Refusal | None
    partial: bool = False

    def wire(self) -> dict[str, object]:
        if self.sections is None:
            return {"refused": self.refused}
        out: list[dict[str, object]] = []
        for section in self.sections:
            entry: dict[str, object] = {"page": section.page, "text": section.text}
            if section.label is not None:
                entry["label"] = section.label
            out.append(entry)
        return (
            {"sections": out, "ocr": self.ocr, "partial": True} if self.partial else {"sections": out, "ocr": self.ocr}
        )


def refused(reason: Refusal) -> DocumentRead:
    return DocumentRead(None, False, reason)


def models_folder(env: Mapping[str, str] = os.environ) -> str:
    """The first Docling models folder (DOCLING_ARTIFACTS_PATH, else DEFAULT_MODELS) that holds every one of
    MODEL_PATHS, or "" when none does."""
    named = env.get("DOCLING_ARTIFACTS_PATH")
    for folder in (Path(named),) if named else DEFAULT_MODELS:
        if all((folder / name).exists() for name in MODEL_PATHS):
            return str(folder)
    return ""


def docling_ready() -> bool:
    """Whether Docling is installed beside the app and its models are found: a lookup, nothing is imported."""
    return importlib.util.find_spec("docling") is not None and models_folder() != ""


def host_memory_bytes(cgroup_limits: tuple[str, ...] = _CGROUP_LIMITS) -> int | None:
    """The physical memory, or the container's limit when it is lower; None when neither can be read."""
    found: list[int] = []
    with contextlib.suppress(ValueError, OSError):
        found.append(os.sysconf("SC_PHYS_PAGES") * os.sysconf("SC_PAGE_SIZE"))
    for path in cgroup_limits:
        with contextlib.suppress(OSError, UnicodeDecodeError):
            limit = Path(path).read_text("ascii").strip()
            if limit.isdigit():
                found.append(int(limit))
    usable = [value for value in found if value > 0]
    return min(usable) if usable else None


def memory_cap(host_bytes: int | None) -> int:
    """The most resident memory a read may take: MEMORY_BYTES, or HOST_MEMORY_SHARE of the host when that is less."""
    return MEMORY_BYTES if host_bytes is None else min(MEMORY_BYTES, int(host_bytes * HOST_MEMORY_SHARE))


def time_limit(max_pages: float) -> float:
    """The parent's clock: the child's own grows with the pages it counted, up to this."""
    return BASE_SECONDS + PAGE_SECONDS * min(max_pages, SECTIONS_MAX)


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


def _page(value: object) -> int | None:
    return value if isinstance(value, int) and not isinstance(value, bool) and value >= 1 else None


def _record(line: bytes) -> dict[str, object] | None:
    try:
        record = json.loads(line.decode("utf-8", "surrogatepass"))
    except ValueError:
        return None
    return cast(dict[str, object], record) if isinstance(record, dict) else None


def _section(record: dict[str, object]) -> tuple[Section, bool] | None:
    page, text, label, ocr = _page(record.get("page")), record.get("text"), record.get("label"), record.get("ocr")
    if page is None or not isinstance(text, str) or not (label is None or isinstance(label, str)):
        return None
    if not isinstance(ocr, bool):
        return None
    return Section(page, ordinary_letters(text), label), ocr and text.strip() != ""


def parsed(out: bytes, max_pages: float, time_up: bool = False) -> DocumentRead:
    """The child's records (docling_process.py). Anything out of shape is unreadable, so the caller reads the file its
    own way. When `time_up`, the sections read until then come back `partial`, or "stopped" when they hold no text."""
    lines = out.split(b"\n")[:-1]
    pages: int | None = None
    sections: list[Section] = []
    ocr = done = False
    for line in lines:
        record = _record(line)
        if record is None or done:
            return refused("unreadable")
        if "refused" in record:
            reason = record["refused"]
            return (
                refused(cast(Refusal, reason))
                if isinstance(reason, str) and reason in _REFUSALS
                else refused("unreadable")
            )
        if "pages" in record:
            if pages is not None or _page(record["pages"]) is None:
                return refused("unreadable")
            pages = cast(int, record["pages"])
            continue
        if record.get("done") is True:
            done = True
            continue
        section = _section(record)
        if section is None or pages is None or len(sections) >= min(pages, max_pages):
            return refused("unreadable")
        sections.append(section[0])
        ocr = ocr or section[1]
    if done:
        return DocumentRead(sections, ocr, None)
    if time_up:
        return DocumentRead(sections, ocr, None, True) if any(s.text.strip() for s in sections) else refused("stopped")
    return refused("unreadable")


def _command(kind: Kind, max_pages: float, memory_bytes: int, text_chars_max: int, models: str) -> list[str]:
    limits = [kind, str(max_pages), str(memory_bytes), repr(BASE_SECONDS), repr(PAGE_SECONDS), str(text_chars_max)]
    return [sys.executable, "-I", "-c", _BOOT, _SOURCE_ROOT, _MODULE, *limits, models]


def _environment(home: str, models: str) -> dict[str, str]:
    caches = {name: home for name in ("HOME", "TMPDIR", "XDG_CACHE_HOME", "HF_HOME", "TORCH_HOME")}
    return {**_OFFLINE, **caches, "EASYOCR_MODULE_PATH": home, "DOCLING_ARTIFACTS_PATH": models}


async def read_document(
    kind: Kind,
    data: bytes,
    max_pages: float = SECTIONS_MAX,
    *,
    memory_bytes: int | None = None,
    timeout_s: float | None = None,
    text_chars_max: int = TEXT_CHARS_MAX,
    models: str | None = None,
) -> DocumentRead:
    """The sections of the file `data` of `kind`, read by Docling in a child process; refused past `max_pages` pages
    (counted before Docling loads), past `text_chars_max` characters, "unsupported" when Docling or (for PDFs and
    images) its models are not installed, or "stopped" once the child passed its memory (`memory_bytes`, never above
    `memory_cap`) or its time with no text read; past its time with text, the pages read until then, `partial`."""
    cap = memory_cap(host_memory_bytes())
    memory = cap if memory_bytes is None else min(memory_bytes, cap)
    folder = models_folder() if models is None else models
    if kind in ("pdf", "image") and not folder:
        return refused("unsupported")
    limit = time_limit(max_pages) if timeout_s is None else timeout_s
    pages = max_pages if math.isinf(max_pages) else int(max_pages)
    with tempfile.TemporaryDirectory(prefix="clinicle-docling-") as home:
        try:
            process = await asyncio.create_subprocess_exec(
                *_command(kind, pages, memory, text_chars_max, folder),
                stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.DEVNULL,
                env=_environment(home, folder), cwd=home, start_new_session=True,
            )  # fmt: skip
        except OSError:
            return refused("unreadable")
        watcher = asyncio.ensure_future(_watch(process, memory))
        out = bytearray()
        timed_out = False
        try:
            async with asyncio.timeout(limit):
                await _exchange(process, data, out)
        except TimeoutError:
            timed_out = True
        finally:  # also when the caller went away
            watcher.cancel()
            if process.returncode is None:
                _kill(process)
            await asyncio.shield(process.wait())
    over_memory = watcher.done() and not watcher.cancelled() and watcher.result()
    time_up = timed_out or process.returncode == TIME_UP_EXIT
    if over_memory or (process.returncode == -signal.SIGKILL and not time_up):
        return refused("stopped")
    if process.returncode != 0 and not time_up:
        return refused("unreadable")
    return await asyncio.to_thread(parsed, bytes(out), max_pages, time_up)


async def _exchange(process: asyncio.subprocess.Process, data: bytes, out: bytearray) -> None:
    """Writes `data` to the child and gathers what it writes into `out` as it comes, until it closes its output."""
    stdin, stdout = process.stdin, process.stdout
    assert stdin is not None and stdout is not None

    async def feed() -> None:
        with contextlib.suppress(BrokenPipeError, ConnectionResetError):
            stdin.write(data)
            await stdin.drain()
            stdin.close()

    feeding = asyncio.ensure_future(feed())
    try:
        while chunk := await stdout.read(1 << 16):
            out += chunk
        await feeding
    finally:
        feeding.cancel()
    await process.wait()
