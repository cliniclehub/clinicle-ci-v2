"""One PDF's page texts, read in a process of its own (pdf_text.py starts it): the PDF on stdin, one JSON reply on
stdout, `{"texts": [...]}` or `{"refused": "too-many-pages" | "too-much-text" | "unreadable"}`, then exit 0.

A PDF built to exhaust memory or time only ever takes this process down: a watcher thread kills it once its peak
resident memory passes the cap or its time is up, and the parent watches it too, for whenever pypdf holds the
interpreter in C. Nothing here opens a socket or starts a program.

Arguments: the most pages accepted (`inf` for any), the memory cap in bytes, the time limit in seconds, the most text
characters (UTF-16 code units, as the Node reader counts them) sent back.
"""

from __future__ import annotations

import io
import json
import os
import resource
import signal
import sys
import threading
import time
from typing import Final, cast

from pypdf import PasswordType, PdfReader
from pypdf.generic import ArrayObject, DictionaryObject, PdfObject

# ru_maxrss is in bytes on macOS and in KiB on Linux (getrusage(2) of each).
_MAXRSS_UNIT: Final = 1 if sys.platform == "darwin" else 1024
_TREE_NODES_MAX: Final = 100_000
_REFUSED_EVENTS: Final = ("socket.", "subprocess.", "os.system", "os.exec", "os.posix_spawn", "os.fork", "os.spawn")


class _Refused(Exception):
    def __init__(self, reason: str) -> None:
        super().__init__(reason)
        self.reason = reason


def _refuse_outside_calls(event: str, _: tuple[object, ...]) -> None:
    if event.startswith(_REFUSED_EVENTS):
        raise PermissionError(f"{event} is not allowed while reading a PDF")


def _watch(memory_bytes: int, deadline: float) -> None:
    while True:
        peak = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss * _MAXRSS_UNIT
        if peak > memory_bytes or time.monotonic() > deadline:
            os.kill(os.getpid(), signal.SIGKILL)
        time.sleep(0.01)


def _utf16_length(text: str) -> int:
    return len(text) + sum(1 for char in text if ord(char) > 0xFFFF)


def _declared_count(reader: PdfReader) -> int | None:
    pages = reader.root_object.get("/Pages")
    pages = pages.get_object() if pages is not None else None
    count = pages.get("/Count") if isinstance(pages, DictionaryObject) else None
    count = count.get_object() if count is not None else None
    return count if isinstance(count, int) and not isinstance(count, bool) else None


def _leaves_past(reader: PdfReader, max_pages: float) -> bool:
    """Whether the page tree really holds more than `max_pages` pages: walked until one past, never built whole. A
    tree that takes more than _TREE_NODES_MAX nodes to tell is broken (a cycle, or a nest of empty nodes)."""
    stack: list[object] = [reader.root_object["/Pages"]]
    leaves = nodes = 0
    while stack:
        nodes += 1
        if nodes > _TREE_NODES_MAX:
            raise ValueError("the page tree does not end")
        node = cast(PdfObject, stack.pop()).get_object()
        kids = node.get("/Kids") if isinstance(node, DictionaryObject) else None
        kids = kids.get_object() if kids is not None else None
        if isinstance(kids, ArrayObject):
            stack.extend(reversed(kids))
            continue
        leaves += 1
        if leaves > max_pages:
            return True
    return False


def page_texts(data: bytes, max_pages: float, text_chars_max: int) -> list[str]:
    """The text of each page, or _Refused. Any other exception: pypdf could not read the file."""
    reader = PdfReader(io.BytesIO(data))
    if reader.is_encrypted and reader.decrypt("") == PasswordType.NOT_DECRYPTED:
        raise _Refused("unreadable")
    declared = _declared_count(reader)
    if declared is not None and declared > max_pages and _leaves_past(reader, max_pages):
        raise _Refused("too-many-pages")
    if len(reader.pages) > max_pages:
        raise _Refused("too-many-pages")
    texts: list[str] = []
    chars = 0
    for page in reader.pages:
        text = page.extract_text()
        chars += _utf16_length(text)
        if chars > text_chars_max:
            raise _Refused("too-much-text")
        texts.append(text)
    return texts


def reply(data: bytes, max_pages: float, text_chars_max: int) -> dict[str, object]:
    try:
        return {"texts": page_texts(data, max_pages, text_chars_max)}
    except _Refused as refused:
        return {"refused": refused.reason}
    except MemoryError:
        raise
    except Exception:  # whatever a hostile PDF makes pypdf raise, RecursionError included
        return {"refused": "unreadable"}


def main(argv: list[str]) -> None:
    max_pages, memory_bytes, timeout_s, text_chars_max = float(argv[0]), int(argv[1]), float(argv[2]), int(argv[3])
    threading.Thread(target=_watch, args=(memory_bytes, time.monotonic() + timeout_s), daemon=True).start()
    sys.addaudithook(_refuse_outside_calls)
    data = sys.stdin.buffer.read()
    answer = reply(data, max_pages, text_chars_max)
    sys.stdout.buffer.write(json.dumps(answer, ensure_ascii=False).encode("utf-8", "surrogatepass"))
    sys.stdout.buffer.flush()


if __name__ == "__main__":
    main(sys.argv[1:])
