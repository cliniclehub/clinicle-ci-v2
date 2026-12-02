"""The outbound audit log: a port of be/ai/server/data-protection/audit.ts, and a verifier for its hash chain.

Node writes one JSON line per model-call decision to `<data folder>/audit/ai-outbound.jsonl`. Each line holds its `seq`
and the `prev` hash of the line before it, and the chain head is anchored in the operating system's log. This module
reproduces that writer and its tail read byte for byte. Slice 6a builds it and proves it against Node's own writer;
nothing in the app constructs a writer, so Node stays the chain's only writer.

What Node does, and so what this does:
- A row is `JSON.stringify({seq, prev, ...record})` and a newline. `seq` is a JavaScript number (a double, so it stops
  advancing past 2**53, prints `1e+21`, and prints `null` once it is infinite); `prev` is the first 32 hex digits of the
  SHA-256 of the line before, or "none".
- On its first row a writer reads the live log's last line (JavaScript's `trimEnd`, then `JSON.parse`). If that gives
  no numeric `seq`, it takes the last whole row before it, also one appended to a torn row's line or followed on its
  line by rows cut before the end of their `{"seq":`; if the live log is absent or holds no row, it reads the newest
  older log (`.1`) the same way; with nothing to continue it starts at seq 1 with prev "none". Neither log is read
  through a symlink, and a live log that is there but cannot be read stops the row (and the next row reads again), so no
  chain is begun over it.
- Before each row, a log larger than 5,242,880 bytes is renamed to `.1`, after the older logs have moved up one number
  as far as the first free one; 20 are kept, so with none free the oldest is replaced. The row is written on a
  descriptor opened with O_APPEND and O_NOFOLLOW, on a new line if the log does not end in one, again after a short
  write until it is whole, and synced to the disk (the folder too with a new log's first row that syncs). The chain
  advances only past a row that is whole in the file. A failure never stops the call; a writer warns once of a row
  lost and once of a failure after a row was kept.
- Each anchor ends with `folder=`: the first 16 hex digits of the SHA-256 of the log folder's path as the writer is
  given it (made absolute and normalised, no link followed), so the OS log's anchors of different data folders can be
  told apart, and a link put in the folder's place does not rename the chain. Anchors written before have none.

`verify_chain` has no Node counterpart: it reads a folder and its OS-log anchors and reports every place the chain does
not simply follow. It reads logs written by every version of the writer. Its verdict is "broken" where a row or an
anchor contradicts what Node's writer leaves under any fault, "unverifiable" where something could not be checked (a
log missing or unreadable, a torn or foreign line, a restart, no anchors, an anchor Node sent that is missing or that
no row answers for), and "intact" only when every row and every anchor was checked and anchors name rows here.
"""

from __future__ import annotations

import bisect
import errno
import hashlib
import itertools
import json
import math
import os
import re
import stat
import subprocess
import sys
import threading
from collections.abc import Callable, Collection, Iterator, Mapping, Sequence
from dataclasses import dataclass
from typing import Final, cast

from ..core.jscompat import js_json_dumps, js_number, js_trim_end, merge_surrogate_pairs, utf8_decode
from ..core.jspath import dirname as _dirname
from ..core.jspath import resolve as _resolve

__all__ = [
    "ANCHOR_EVERY",
    "BROKEN",
    "FORGED_ANCHORS",
    "INTACT",
    "LOG_NAME",
    "ROTATED_KEPT",
    "ROTATE_AT",
    "UNVERIFIABLE",
    "WARNING",
    "AuditWriter",
    "ChainEvent",
    "ChainHead",
    "ChainReport",
    "audit_line",
    "folder_id",
    "hash_of",
    "last_entry",
    "outbound_audit_log",
    "system_log",
    "verify_chain",
]

ROTATE_AT: Final = 5 * 1024 * 1024
ROTATED_KEPT: Final = 20
ANCHOR_EVERY: Final = 50
LOG_NAME: Final = "ai-outbound.jsonl"
WARNING: Final = "data-protection: the outbound audit log could not be written"
LOGGER: Final = "/usr/bin/logger"
LOG_TAG: Final = "clinicle-data-protection"
_LOGGER_TIMEOUT_S: Final = 5.0
_OPEN_FLAGS: Final = os.O_RDWR | os.O_APPEND | os.O_CREAT | os.O_NOFOLLOW
_ROW_START: Final = '{"seq":'
# How many rows cut before the end of their `{"seq":`, one after another, are read as such (audit.ts has the same).
_SHORT_CUTS: Final = 64
# A row's seq as JSON.stringify writes it, and the start of a row (audit.ts's `ROW`).
_SEQ_SOURCE: Final = r"null|-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:e[+-][0-9]+)?"
_ROW: Final = re.compile(r'\{"seq":(' + _SEQ_SOURCE + r'),"prev":"(none|[0-9a-f]{32})"(?=[,}])')
_REPLACEMENT: Final = chr(0xFFFD)
_LONE_SURROGATE: Final = re.compile("[" + chr(0xD800) + "-" + chr(0xDFFF) + "]")


@dataclass(frozen=True)
class ChainHead:
    """Where a writer's chain stands: the last row's `seq` (a JavaScript number) and the hash of its line."""

    seq: float
    hash: str


class _NodeError(Exception):
    """An error Node throws before any system call, with its `code`."""

    def __init__(self, code: str) -> None:
        super().__init__(code)
        self.code = code


def _utf8(text: str) -> bytes:
    """A JavaScript string's UTF-8, as hash.update, fs.writeSync and path arguments encode it: a surrogate pair held as
    two code points is one character, and a lone surrogate becomes U+FFFD."""
    try:
        return text.encode("utf-8")
    except UnicodeEncodeError:
        return _LONE_SURROGATE.sub(_REPLACEMENT, merge_surrogate_pairs(text)).encode("utf-8")


def _node_path(path: str) -> bytes:
    """A path as Node hands it to the system: refused with ERR_INVALID_ARG_VALUE when it holds a NUL."""
    if "\0" in path:
        raise _NodeError("ERR_INVALID_ARG_VALUE")
    return _utf8(path)


def _code(error: BaseException) -> str:
    """`error.code ?? "unknown"` for what the writer can throw."""
    if isinstance(error, _NodeError):
        return error.code
    if isinstance(error, OSError) and error.errno is not None:
        return errno.errorcode.get(error.errno, "unknown")
    return "unknown"


def hash_of(line: str) -> str:
    """`hashOf`: the first 32 lowercase hex digits of the SHA-256 of the line's UTF-8, without its newline."""
    return hashlib.sha256(_utf8(line)).hexdigest()[:32]


# JSON.parse's grammar, read iteratively: V8's parser keeps its own stack, so it reads nesting deeper than Python's
# json module (or any recursive reader) can.
_JSON_SPACE: Final = re.compile(r"[ \t\n\r]*")
_JSON_STRING: Final = re.compile(r'"(?:[^"\\\x00-\x1f]++|\\(?:["\\/bfnrt]|u[0-9a-fA-F]{4}))*+"')
_JSON_NUMBER: Final = re.compile(r"-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?")
_JSON_LITERALS: Final = ("true", "false", "null")
_SEQ_KEY: Final = frozenset({"seq"})


def _space(text: str, at: int) -> int:
    match = _JSON_SPACE.match(text, at)
    return match.end() if match else at


def _member_key(text: str, at: int, top: bool, wanted: frozenset[str]) -> tuple[int, str | None] | None:
    """An object member's key and its colon at `at`: where its value starts, and the key when it is a wanted key of the
    outermost object."""
    match = _JSON_STRING.match(text, at)
    if match is None:
        return None
    raw = match.group()
    at = _space(text, match.end())
    if at >= len(text) or text[at] != ":":
        return None
    key: str | None = None
    if top:
        name = cast(str, json.loads(raw)) if "\\" in raw else raw[1:-1]
        key = name if name in wanted else None
    return _space(text, at + 1), key


def _scan_json(text: str, wanted: frozenset[str]) -> tuple[str, dict[str, tuple[str, str]]] | None:
    """`JSON.parse(text)` as V8 reads it, without building the value. None where it throws; otherwise the value's kind
    ("object", "array", "string", "number", "true", "false" or "null") and, for an object, the kind and source text of
    each wanted key among its own keys (a repeated key keeps its last value, as JSON.parse does)."""
    end = len(text)
    at = _space(text, 0)
    stack: list[bool] = []  # True inside an object, False inside an array
    top = ""
    found: dict[str, tuple[str, str]] = {}
    key: str | None = None
    while True:
        if at >= end:
            return None
        char = text[at]
        container = char in "{["
        if container:
            kind, raw = ("object" if char == "{" else "array"), ""
        elif char == '"':
            match = _JSON_STRING.match(text, at)
            if match is None:
                return None
            kind, raw, at = "string", match.group(), match.end()
        elif char == "-" or "0" <= char <= "9":
            match = _JSON_NUMBER.match(text, at)
            if match is None:
                return None
            kind, raw, at = "number", match.group(), match.end()
        else:
            literal = next((word for word in _JSON_LITERALS if text.startswith(word, at)), None)
            if literal is None:
                return None
            kind, raw, at = literal, literal, at + len(literal)
        if not stack:
            top = kind
        if key is not None:
            found[key] = (kind, raw)
            key = None
        if container:
            at = _space(text, at + 1)
            if at < end and text[at] == ("}" if char == "{" else "]"):
                at += 1
            else:
                stack.append(char == "{")
                if char == "{":
                    member = _member_key(text, at, len(stack) == 1, wanted)
                    if member is None:
                        return None
                    at, key = member
                continue
        # After a value: a separator, the end of its container, or the end of the text.
        while True:
            at = _space(text, at)
            if not stack:
                return (top, found) if at == end else None
            if at >= end:
                return None
            char = text[at]
            if char == ",":
                at = _space(text, at + 1)
                if stack[-1]:
                    member = _member_key(text, at, len(stack) == 1, wanted)
                    if member is None:
                        return None
                    at, key = member
                break
            if char != ("}" if stack[-1] else "]"):
                return None
            stack.pop()
            at += 1


def _tail_read(text: str) -> tuple[ChainHead | None, str]:
    """`lastEntry` on a file's text, and why it gives null when it does."""
    last = js_trim_end(text).rsplit("\n", 1)[-1]
    if not last:
        return None, "the log was empty or absent"
    parsed = _scan_json(last, _SEQ_KEY)
    if parsed is None:
        return None, "its last line is not JSON (a torn or foreign tail)"
    kind, found = parsed
    seq = found.get("seq") if kind == "object" else None
    if seq is None or seq[0] != "number":
        return None, "its last line has no numeric seq"
    return ChainHead(float(seq[1]), hash_of(last)), ""


def _read_regular(path: str | bytes) -> bytes:
    """A file's bytes, never through a symlink."""
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW)
    try:
        with os.fdopen(fd, "rb", closefd=False) as handle:
            return handle.read()
    finally:
        os.close(fd)


def _short_starts(text: str) -> list[int]:
    """Where each row cut before the end of its `{"seq":` begins, in the run of them that ends `text` (an older
    server's very short partial writes)."""
    found: list[int] = []
    end = len(text)
    while len(found) < _SHORT_CUTS:
        at = text.rfind("{", max(0, end - len(_ROW_START) + 1), end)
        if at < 0 or not _ROW_START.startswith(text[at:end]):
            break
        found.append(at)
        end = at
    return found[::-1]


def _head_in(data: bytes) -> tuple[bool, ChainHead | None]:
    """`headIn`: whether a log holds something to go by, and the head a new writer continues from there (None: begin
    again). The last line counts when it has a numeric `seq`; else the last whole row before it, also one appended to a
    torn row's line."""
    last = True
    for raw in reversed(data.split(b"\n")):
        line = js_trim_end(utf8_decode(raw, strip_bom=False))
        if not line:
            continue
        head = _tail_read(line)[0] if last else None
        if head is not None:
            return True, head
        last = False
        for part in (line, *reversed(re.split(r'(?=\{"seq":)', line))):
            cuts = _short_starts(part)
            row = js_trim_end(part[: cuts[0]] if cuts else part)
            if _ROW.match(row) and _scan_json(row, _SEQ_KEY) is not None:
                return True, _tail_read(row)[0]
    return False, None


def last_entry(file: str) -> ChainHead | None:
    """`openingHead(file)`: the chain head a new writer continues from, or None (start at seq 1, prev "none").

    As Node: the live log is read, never through a symlink, line by line from its end, each decoded as UTF-8 (bad
    UTF-8 becomes U+FFFD, a BOM stays) and trimmed with JavaScript's whitespace; `seq` counts only when its `typeof`
    is "number", and the hash is of that trimmed, decoded text. A live log that is absent or holds no row sends it to
    `.1`, where any error gives None. Any other error on the live log is raised.
    """
    try:
        found, head = _head_in(_read_regular(_node_path(file)))
        if found:
            return head
    except FileNotFoundError:
        pass
    try:
        return _head_in(_read_regular(_node_path(file + ".1")))[1]
    except Exception:
        return None


def folder_id(folder: str) -> str:
    """The `folder=` of a writer's anchors: 16 hex digits of the SHA-256 of the log folder's path, absolute and
    normalised, with no link followed."""
    return hashlib.sha256(_node_path(_resolve(folder))).hexdigest()[:16]


def audit_line(seq: float, prev: str, record: Mapping[str, object]) -> str:
    """`JSON.stringify({seq, prev, ...record})`: the record's keys follow in its own order (a `seq` or `prev` of its
    own replaces the value and keeps the first place, as a spread does)."""
    fields: dict[str, object] = {"seq": seq, "prev": prev}
    fields.update(record)
    return cast(str, js_json_dumps(fields))


def _fail(code: int, path: bytes) -> OSError:
    return OSError(code, os.strerror(code), path)


def _mkdirp(path: bytes, mode: int) -> None:
    """`mkdirSync(path, {recursive: true, mode})`: Node's MKDirpSync. Every folder it creates gets `mode` (less the
    umask), and an existing path that is not a folder gives EEXIST, or ENOTDIR when it sits above the last part."""
    paths = [path]
    while paths:
        next_path = paths.pop()
        try:
            os.mkdir(next_path, mode)
            err = 0
        except OSError as error:
            err = error.errno or errno.EIO
        while True:
            if err == 0:
                if not paths:
                    return
                break
            if err in (errno.EACCES, errno.ENOSPC, errno.ENOTDIR, errno.EPERM):
                raise _fail(err, next_path)
            if err == errno.ENOENT:
                cut = next_path.rfind(b"/")
                parent = next_path if cut < 0 else next_path[:cut]
                if parent != next_path:
                    paths.append(next_path)
                    paths.append(parent)
                elif not paths:
                    err = errno.EEXIST
                    continue
                break
            found = os.stat(next_path)
            if not stat.S_ISDIR(found.st_mode):
                raise _fail(errno.ENOTDIR if err == errno.EEXIST and paths else errno.EEXIST, next_path)
            break


class _ShortWrite(Exception):
    """A write that stopped with `written` bytes in the file."""

    def __init__(self, written: int, error: OSError) -> None:
        super().__init__(written, error)
        self.written = written
        self.error = error


def _write_all(fd: int, data: bytes) -> None:
    """Writes `data` whole, again after a short write, or raises _ShortWrite."""
    view = memoryview(data)
    total = 0
    while view:
        try:
            written = os.write(fd, view)
        except OSError as error:
            raise _ShortWrite(total, error) from error
        if written <= 0:
            raise _ShortWrite(total, OSError(errno.EIO, "the audit row was not written"))
        total += written
        view = view[written:]


def _sync(fd: int) -> None:
    """`fsyncSync` as libuv runs it: on macOS F_FULLFSYNC, which also flushes the drive's cache, else fsync."""
    if sys.platform == "darwin":
        import fcntl

        try:
            fcntl.fcntl(fd, fcntl.F_FULLFSYNC)
            return
        except OSError:
            pass
    os.fsync(fd)


def _sync_folder(folder: str) -> None:
    """A new or renamed file survives a power loss only once its folder is synced too (Windows cannot open one)."""
    if sys.platform == "win32":
        return
    fd = os.open(_node_path(folder), os.O_RDONLY)
    try:
        _sync(fd)
    finally:
        os.close(fd)


def _taken(path: str) -> bool:
    try:
        os.lstat(_node_path(path))
    except FileNotFoundError:
        return False
    return True


def _make_room(file: str) -> None:
    """`makeRoom`: each older log moves up one number, as far as the first free one; with none free the oldest is
    replaced."""
    free = 1
    while free < ROTATED_KEPT and _taken(f"{file}.{free}"):
        free += 1
    for number in range(free, 1, -1):
        os.rename(_node_path(f"{file}.{number - 1}"), _node_path(f"{file}.{number}"))


def _seq_text(chain: ChainHead | None) -> str:
    return js_number(chain.seq) if chain is not None else "0"


def _head_text(chain: ChainHead | None) -> str:
    return chain.hash if chain is not None else "none"


def _console_warn(message: str, code: str) -> None:
    print(message, code, file=sys.stderr)


def _reap(child: subprocess.Popen[bytes]) -> None:
    try:
        child.wait(timeout=_LOGGER_TIMEOUT_S)
    except subprocess.TimeoutExpired:
        child.terminate()
        child.wait()


def system_log(message: str) -> None:
    """`systemLog`: one line to the operating system's log through /usr/bin/logger, tagged clinicle-data-protection, on
    macOS and Linux only. Never waited for, killed after 5 seconds, and every error ignored."""
    if sys.platform not in ("darwin", "linux"):
        return
    try:
        child = subprocess.Popen(
            [LOGGER, "-t", LOG_TAG, f"{LOG_TAG}: {message}"],
            stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
        )  # fmt: skip
    except (OSError, ValueError):
        return
    threading.Thread(target=_reap, args=(child,), name="audit-anchor", daemon=True).start()


class _Appender:
    """`outboundAuditLog`'s closure: the chain it holds, and one call."""

    def __init__(
        self,
        file: str,
        anchor: Callable[[str], None],
        warn: Callable[[str, str], None],
        sync: Callable[[int], None],
    ) -> None:
        self._file = file
        self._anchor = anchor
        self._warn = warn
        self._sync = sync
        # Warned of already: a row lost (False), or a row kept with a failure after it (True).
        self._warned: set[bool] = set()
        self._kept = False
        self._new_file = False  # a new log whose folder entry is not yet known to be on disk
        self._opened = False
        self._chain: ChainHead | None = None
        self._folder = ""

    def _at(self) -> str:
        return f"seq={_seq_text(self._chain)} head={_head_text(self._chain)} folder={self._folder}"

    def __call__(self, record: Mapping[str, object]) -> None:
        self._kept = False
        try:
            _mkdirp(_node_path(_dirname(self._file)), 0o700)
            if not self._opened:
                self._folder = folder_id(_dirname(self._file))
                self._chain = last_entry(self._file)
                self._opened = True
                self._anchor(f"audit chain opened at {self._at()}")
            chain = self._chain
            try:
                path = _node_path(self._file)
                if os.lstat(path).st_size > ROTATE_AT:  # the log itself, never what a link points to
                    _make_room(self._file)
                    os.rename(path, _node_path(self._file + ".1"))
                    self._anchor(f"audit log rotated at {self._at()}")
            except Exception as error:
                if _code(error) != "ENOENT":
                    raise
            seq = (chain.seq if chain is not None else 0.0) + 1.0
            line = audit_line(seq, _head_text(chain), record)
            fd = os.open(_node_path(self._file), _OPEN_FLAGS, 0o600)
            try:
                self._append(fd, seq, line)
            finally:
                os.close(fd)
        except Exception as error:
            if self._kept not in self._warned:
                self._warn(WARNING, _code(error))
            self._warned.add(self._kept)

    def _append(self, fd: int, seq: float, line: str) -> None:
        size = os.fstat(fd).st_size
        self._new_file = self._new_file or size == 0
        # A row a crash or a failed write left unfinished keeps its own line.
        unfinished = size > 0 and os.pread(fd, 1, size - 1) not in (b"", b"\n")
        data = (b"\n" if unfinished else b"") + _utf8(line + "\n")
        failure: Exception | None = None
        try:
            _write_all(fd, data)
        except _ShortWrite as short:
            # The chain moves on only past a row that is whole in the file; its newline can follow with the next row.
            if short.written < len(data) - 1:
                raise short.error from None
            failure = short.error
        self._chain = ChainHead(seq, hash_of(line))
        self._kept = True
        try:
            self._sync(fd)
            if self._new_file:
                _sync_folder(_dirname(self._file))
                self._new_file = False
        except Exception as error:
            failure = error
        if math.isfinite(seq) and math.fmod(seq, ANCHOR_EVERY) == 0:
            self._anchor(f"audit chain {self._at()}")
        if failure is not None:
            raise failure


class AuditWriter:
    """What `outboundAuditLog(file, anchor)` returns: call it with each record. One per process, as in Node.

    Calls run one at a time, as on Node's single thread: two at once would read the same head, write the same seq and
    prev, and fork the chain."""

    def __init__(
        self,
        file: str,
        anchor: Callable[[str], None] = system_log,
        warn: Callable[[str, str], None] = _console_warn,
        sync: Callable[[int], None] = _sync,
    ) -> None:
        self._append = _Appender(file, anchor, warn, sync)
        self._lock = threading.Lock()

    def __call__(self, record: Mapping[str, object]) -> None:
        with self._lock:
            self._append(record)


def outbound_audit_log(
    file: str,
    anchor: Callable[[str], None] = system_log,
    warn: Callable[[str, str], None] = _console_warn,
    sync: Callable[[int], None] = _sync,
) -> AuditWriter:
    """`outboundAuditLog(file, anchor, sync)`. `warn` stands for Node's console.warn (message, then the error's code);
    `sync` is the row's fsync, which only a test replaces."""
    return AuditWriter(file, anchor, warn, sync)


# The verifier.

INTACT: Final = "intact"
BROKEN: Final = "broken"
UNVERIFIABLE: Final = "unverifiable"
BREAK_KINDS: Final = frozenset({"break", "anchor", "anchor-conflict"})
UNVERIFIED_KINDS: Final = frozenset(
    {
        "missing", "unreadable", "not-a-file", "too-large", "empty", "torn", "foreign", "blank", "padded",
        "unterminated", "not-utf8", "not-canonical", "partial", "restart", "unverifiable", "replaced", "no-anchors",
        "unanchored", "anchor-unmatched", "anchor-rewound", "anchor-missing", "anchor-unreadable", "anchor-other",
        "anchor-deleted",
    }
)  # fmt: skip
# Node renames a log once it passes 5 MiB, before writing one row more, and its rows are small.
_LARGEST: Final = 16 * 1024 * 1024
_KEPT_EVENTS: Final = 1_000
_TORN_SEQ: Final = re.compile(r'\{"seq":(' + _SEQ_SOURCE + r"),")
_TORN_PREV: Final = re.compile(r'\{"seq":(' + _SEQ_SOURCE + r'),"prev":"(none|[0-9a-f]{32})"')
_PARTIAL_STRING: Final = re.compile(
    r'"(?:[^"\\\x00-\x1f]++|\\(?:["\\/bfnrt]|u[0-9a-fA-F]{4}))*+(?:\\(?:u[0-9a-fA-F]{0,3})?)?'
)
_PARTIAL_NUMBER: Final = re.compile(r"-?(?:(?:0|[1-9][0-9]*)(?:\.(?:[0-9]+(?:[eE][+-]?[0-9]*)?)?|[eE][+-]?[0-9]*)?)?")
_TAGGED: Final = r"(?:^|" + re.escape(LOG_TAG) + r": )audit"
_ANCHOR: Final = re.compile(
    _TAGGED + r" (chain opened at|log rotated at|chain) seq=(\S+) head=(\S+)(?: folder=([0-9a-f]{16}))?\s*\Z"
)
_ANCHOR_LIKE: Final = re.compile(_TAGGED + r"\b")
_ANCHOR_SEQ: Final = re.compile(r"-?(?:(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:e[+-][0-9]+)?|Infinity)")
_ANCHOR_HEAD: Final = re.compile(r"none|[0-9a-f]{32}")
_ANCHOR_KIND: Final = {"chain opened at": "opened", "log rotated at": "rotated", "chain": "chain"}
_APPENDED: Final = "with a row appended to it"
_AT_END: Final = "at the end of the file"
_BEFORE_NEWLINE: Final = "before a newline"
FORGED_ANCHORS: Final = (
    "any program that can run logger, the server's own user included, can add anchors: a forged one can make the "
    "verdict broken or unverifiable, and anchors forged for forged rows cannot be told from the writer's"
)


@dataclass(frozen=True)
class ChainEvent:
    """One place worth reporting. `line` is the physical line in `file`, from 1 (0 for the file itself); an anchor's
    event has no file, and `line` is the anchor's line (0 for the anchors as a whole)."""

    kind: str
    file: str
    line: int
    seq: str | None
    detail: str


@dataclass(frozen=True)
class ChainReport:
    """What `verify_chain` found, and its verdict:

    - "broken": a row or an anchor contradicts the chain as Node's writer leaves it, under any fault;
    - else "unverifiable": something could not be checked (a log missing or unreadable, text the writer did not write
      as a row, a link nothing on disk confirms, no anchors, an anchor Node sent that is missing or names no row here);
    - else "intact": every row and every anchor was checked (but those of folders the operator named to set aside), and
      anchors name rows here.

    `ok` holds when nothing contradicts the chain, whether or not all of it could be checked. `anchored_through` is the
    seq of the last row an anchor names (None when none does) and `unanchored` the number of rows after it: no anchor
    covers them, since Node anchors every 50th row, and so they could be changed or cut unseen.
    """

    files: tuple[str, ...]
    rows: int
    links: int
    events: tuple[ChainEvent, ...]
    anchored_through: str | None = None
    unanchored: int = 0

    @property
    def breaks(self) -> tuple[ChainEvent, ...]:
        return tuple(event for event in self.events if event.kind in BREAK_KINDS)

    @property
    def unverified(self) -> tuple[ChainEvent, ...]:
        return tuple(event for event in self.events if event.kind in UNVERIFIED_KINDS)

    @property
    def ok(self) -> bool:
        return not self.breaks

    @property
    def verdict(self) -> str:
        if self.breaks:
            return BROKEN
        return UNVERIFIABLE if self.unverified else INTACT

    def count(self, kind: str) -> int:
        return sum(1 for event in self.events if event.kind == kind)


@dataclass(frozen=True)
class _Head:
    """The chain as a writer held it after a row: the row's seq (a double; infinite where it printed null), as written,
    the hash of its line, and its place among the folder's lines."""

    seq: float
    seq_text: str
    hash: str
    place: int


def _seq_value(text: str) -> float:
    return math.inf if text == "null" else float(text)


def _next_seq(seq: float) -> str:
    return js_number(seq + 1.0, for_json=True)


def _same_seq(row: str, anchor: str) -> bool:
    """A row's seq (JSON) and an anchor's (Number's toString) name the same number."""
    if row == "null":
        return anchor in ("Infinity", "-Infinity")
    try:
        return float(row) == float(anchor)
    except ValueError:
        return False


def _begins(text: str, seq: str, prev: str) -> bool:
    """Whether `text` and a row that begins with this seq and prev agree as far as both go."""
    head = _ROW_START + seq + ',"prev":"' + prev + '"'
    return text.startswith(head) or head.startswith(text)


def _begins_with_seq(text: str, seq: str) -> bool:
    head = _ROW_START + seq + ","
    return text.startswith(head) or head.startswith(text)


def _sent_by_node(what: str, seq: str, head: str) -> bool:
    """Whether Node's writer can send this anchor: a head of "none" only from a writer holding no chain (so at seq 0),
    and the periodic anchor only after a row, at a finite multiple of 50."""
    if what == "chain":
        value = float(seq)
        return head != "none" and math.isfinite(value) and math.fmod(value, ANCHOR_EVERY) == 0
    return head != "none" or seq == "0"


def _canonical(text: str) -> bool:
    """Whether `text` is what JSON.stringify writes for the value it holds: no spaces, no needless escapes, numbers as
    JavaScript prints them, and no key twice (a repeated key does not survive the value)."""
    try:
        value = json.loads(text)
    except (ValueError, RecursionError):
        return False
    return js_json_dumps(value) == text


def _json_prefix(text: str) -> bool:
    """Whether `text` is the start of some JSON text: reading it meets its end before any error, as reading a row that
    a partial write cut short does."""
    end = len(text)
    stack: list[bool] = []  # True inside an object, False inside an array
    want = "value"
    at = _space(text, 0)
    while at < end:
        char = text[at]
        if want == "after":
            if not stack:
                return False
            if char == ",":
                want = "key" if stack[-1] else "value"
            elif char == ("}" if stack[-1] else "]"):
                stack.pop()
            else:
                return False
            at = _space(text, at + 1)
            continue
        if want == "key":
            match = _JSON_STRING.match(text, at)
            if match is None:
                return _PARTIAL_STRING.fullmatch(text, at) is not None
            at = _space(text, match.end())
            if at >= end:
                return True
            if text[at] != ":":
                return False
            want = "value"
            at = _space(text, at + 1)
            continue
        if char in "{[":
            stack.append(char == "{")
            at = _space(text, at + 1)
            if at < end and text[at] == ("}" if char == "{" else "]"):
                stack.pop()
                want = "after"
                at = _space(text, at + 1)
            else:
                want = "key" if char == "{" else "value"
            continue
        if char == '"':
            match = _JSON_STRING.match(text, at)
            if match is None:
                return _PARTIAL_STRING.fullmatch(text, at) is not None
            at = match.end()
        elif char == "-" or "0" <= char <= "9":
            if _PARTIAL_NUMBER.fullmatch(text, at):
                return True
            match = _JSON_NUMBER.match(text, at)
            if match is None:
                return False
            at = match.end()
        else:
            literal = next((word for word in _JSON_LITERALS if text.startswith(word, at)), None)
            if literal is None:
                rest = text[at:]
                return any(word.startswith(rest) for word in _JSON_LITERALS)
            at += len(literal)
        want = "after"
        at = _space(text, at)
    return True


@dataclass(frozen=True)
class _Unit:
    """A row, part of one, or other text, from a physical line (a line can hold several when a row was appended to a
    torn one). `padded`: a row with whitespace after it."""

    offset: int
    text: str
    kind: str  # row, torn, foreign, unreadable or blank
    seq: str | None = None
    prev: str | None = None
    padded: bool = False


def _row_unit(offset: int, text: str) -> _Unit:
    trimmed = js_trim_end(text)
    parsed = _scan_json(trimmed, frozenset())
    if parsed is not None:
        match = _ROW.match(trimmed)
        if match and parsed[0] == "object":
            return _Unit(offset, text, "row", match[1], match[2], trimmed != text)
        return _Unit(offset, text, "foreign")
    if not text.startswith(_ROW_START) and not _ROW_START.startswith(text):  # or cut before its seq
        return _Unit(offset, text, "unreadable")
    prev_match = _TORN_PREV.match(text)
    if prev_match:
        return _Unit(offset, text, "torn", prev_match[1], prev_match[2])
    seq_match = _TORN_SEQ.match(text)
    return _Unit(offset, text, "torn", seq_match[1] if seq_match else None)


def _pieces(line: str) -> Iterator[str]:
    """A physical line, or, when it is not JSON, the rows and parts of rows on it: rows appended to a torn one share its
    line. `{"seq":` never occurs inside a row's strings (a quote there is escaped), so each occurrence starts a row or
    part of one. So does each row cut before the end of its `{"seq":`, in a run of them that makes up such a part or
    follows a whole row."""
    if _scan_json(js_trim_end(line), frozenset()) is not None:
        yield line
        return
    starts = (match.start() for match in re.finditer(re.escape(_ROW_START), line))
    start = 0
    for finish in itertools.chain(starts, (len(line),)):
        if finish == start:
            continue
        part = line[start:finish]
        start = finish
        cuts = _short_starts(part)
        if cuts and cuts[0] and _scan_json(js_trim_end(part[: cuts[0]]), frozenset()) is None:
            cuts = []  # after part of a row, the run may be the rest of that row: `follows` reads it both ways
        low = 0
        for high in (*(at for at in cuts if at), len(part)):
            yield part[low:high]
            low = high


def _units(line: str) -> Iterator[_Unit]:
    if not js_trim_end(line):
        yield _Unit(0, line, "blank")
        return
    whole = _row_unit(0, line)
    if whole.kind in ("row", "foreign"):  # most lines: read once
        yield whole
        return
    offset = 0
    for piece in _pieces(line):
        if len(piece) == len(line) or piece.startswith(_ROW_START) or _ROW_START.startswith(piece):
            yield _row_unit(offset, piece)
        else:
            yield _Unit(offset, piece, "unreadable")
        offset += len(piece)


def _not_utf8(raw: bytes) -> frozenset[int]:
    """Which of a line's units hold bytes that are not UTF-8 (`raw` is the line's bytes)."""
    try:
        raw.decode("utf-8")
    except UnicodeDecodeError:
        pass
    else:
        return frozenset()
    pieces = _pieces(raw.decode("utf-8", "surrogateescape"))
    return frozenset(index for index, piece in enumerate(pieces) if _LONE_SURROGATE.search(piece))


@dataclass(frozen=True)
class _Entry:
    """A row (with its hash), a torn row or a foreign line (without), in the order the two files hold them. `epoch`
    counts the rows that begin the chain at seq 1 up to it."""

    hash: str | None
    prev: str | None
    seq: str | None
    file: str
    line: int
    epoch: int


@dataclass(frozen=True)
class _Fragment:
    """A row cut short with nothing between it and the next unit, as a partial write leaves one: the seqs the row after
    it may have, from the writer that cut it (None: any, when no row comes before it). A new writer would start again
    at seq 1 instead. `place` is the cut row's in `order`, `head` that of the row the writer held before it."""

    follows: frozenset[str] | None
    place: int
    head: int | None


@dataclass(frozen=True)
class _Cut:
    """A row that continues one a partial write cut short, at `row` in `order`, with the event that reports it."""

    fragment: _Fragment
    row: int
    event: int | None


@dataclass(frozen=True)
class _Need:
    """An anchor Node sent for this folder: "chain" after the row at `place`, "rotated" when it renamed the log with
    that line as the chain's head, "opened" when a writer read that line as the log's last."""

    kind: str
    place: int
    seq: str
    head: str


@dataclass(frozen=True)
class _Anchor:
    number: int
    quoted: str
    kind: str
    seq: str
    head: str
    sent: bool
    folder: str | None  # None: sent before anchors named their data folder

    @property
    def fresh(self) -> bool:
        return self.sent and self.kind == "opened" and self.head == "none"


_ANCHOR_TEXT: Final = {"chain": "audit chain", "rotated": "audit log rotated at", "opened": "audit chain opened at"}


def _periodic_before(anchors: list[_Anchor], index: int) -> bool:
    """Whether the anchors before `anchors[index]`, back to a writer that opened on nothing, hold the periodic anchor
    of every multiple of 50 up to its seq, with no anchor of that part naming one of those seqs with another head: the
    anchors Node sent on its way there, which a forger appending to the OS log cannot place before it."""
    start = index
    while start > 0 and not anchors[start - 1].fresh:
        start -= 1
    end = index + 1
    while end < len(anchors) and not anchors[end].fresh:
        end += 1
    value = float(anchors[index].seq)
    needed = int(value // ANCHOR_EVERY) if math.isfinite(value) and value >= ANCHOR_EVERY else 0
    if needed > index - start:
        return False
    periodic = {float(anchor.seq) for anchor in anchors[start:index] if anchor.sent and anchor.kind == "chain"}
    heads: dict[float, set[str]] = {}
    for anchor in anchors[start:end]:
        if anchor.sent and anchor.head != "none":
            heads.setdefault(float(anchor.seq), set()).add(anchor.head)
    for multiple in range(1, needed + 1):
        seq = float(multiple * ANCHOR_EVERY)
        if seq not in periodic or len(heads[seq]) > 1:
            return False
    return True


def _last_line_before(first: _Unit, index: int, previous: str) -> str | None:
    """The text whose tail read a writer appending at a line's unit `index` took: at a line's start, the last line
    before it with more than whitespace; later on the line, the line's `first` unit. None after two units, which never
    parse."""
    if index == 0:
        return previous
    return first.text if index == 1 else None


def _tail_of(before: str | None) -> tuple[ChainHead | None, str]:
    if before is None:
        return None, "its last line is not JSON (a torn or foreign tail)"
    return _tail_read(before)


class _Walk:
    """One pass over the rotated logs, oldest first, and the live one, then over the anchors."""

    def __init__(self, live: str, folder: str, named: frozenset[str]) -> None:
        self.live = live
        self.folder = folder  # this folder's `folder=` in an anchor
        self.named = named  # other folders' ids the operator says are not this log's
        self.here: set[str | None] = set()  # the folders whose anchors name a line here
        self.oldest: str | None = None  # the oldest rotated log read
        self.events: list[ChainEvent] = []
        self.rows = 0
        self.links = 0
        # The last whole row: a writer's chain head after it. Rows another process appended (a torn or foreign line)
        # do not move a running writer's head, so the next row may still continue this one.
        self.last: _Head | None = None
        self.last_file = ""
        self.fragment: _Fragment | None = None
        self.rotated_tail: ChainHead | None = None
        self.previous = ""
        self.stalled: tuple[str, int, str, int] | None = None  # file, line, seq, rows
        # Each row's or JSON line's hash (and its trimmed text's, which a tail read takes) -> its place in `order`.
        self.by_hash: dict[str, int] = {}
        self.order: list[_Entry] = []
        self.epoch = 0
        self.fresh: list[int] = []
        self.needs: list[_Need] = []
        self.first_row: int | None = None
        self.partial: int | None = None
        self.last_row: dict[str, int] = {}
        self.counts: dict[str, int] = {}
        self.cuts: list[_Cut] = []
        self.cut_run = 0
        self.cut_place = -1
        self.cut_head: int | None = None
        self.cut_at = ("", 0)
        self.foreign: tuple[str, _Entry] | None = None

    def event(self, kind: str, file: str, line: int, seq: str | None, detail: str) -> int | None:
        """Records an event and returns its index; past _KEPT_EVENTS of a kind, only counts it."""
        self.flush_stalled()
        count = self.counts[kind] = self.counts.get(kind, 0) + 1
        if count > _KEPT_EVENTS:
            return None
        self.events.append(ChainEvent(kind, file, line, seq, detail))
        return len(self.events) - 1

    def finish(self) -> None:
        for kind, count in self.counts.items():
            if count > _KEPT_EVENTS:
                self.events.append(ChainEvent(kind, "", 0, None, f"and {count - _KEPT_EVENTS} more like it"))

    def flush_stalled(self) -> None:
        if self.stalled is not None:
            file, line, seq, count = self.stalled
            self.stalled = None
            what = "is null: the chain's seq is infinite" if seq == "null" else "did not advance (a double this large)"
            self.events.append(ChainEvent("stalled", file, line, seq, f"seq {what}; {count} row(s) from here"))

    def note_stalled(self, file: str, line: int, seq: str) -> None:
        if self.stalled is not None and self.stalled[2] == seq and self.stalled[0] == file:
            self.stalled = (file, self.stalled[1], seq, self.stalled[3] + 1)
            return
        self.flush_stalled()
        self.stalled = (file, line, seq, 1)

    def file(self, label: str, text: str, data: bytes) -> None:
        first = True
        self.previous = ""
        at = at_byte = number = 0
        while at < len(text):
            end, end_byte = text.find("\n", at), data.find(b"\n", at_byte)
            last = end < 0
            piece = text[at:] if last else text[at:end]
            number += 1
            units = _units(piece)
            head = next(units)
            unit: _Unit | None = head
            bad: frozenset[int] = frozenset()
            if _REPLACEMENT in piece:
                bad = _not_utf8(data[at_byte:] if last else data[at_byte:end_byte])
            index = 0
            while unit is not None:
                after = next(units, None)
                where = _APPENDED if after is not None else _AT_END if last else _BEFORE_NEWLINE
                self.unit(
                    label, number, unit, _last_line_before(head, index, self.previous), first, where, index in bad
                )
                if unit.kind in ("row", "torn"):
                    first = False
                unit, index = after, index + 1
            self.end_cuts()
            if js_trim_end(piece):
                self.previous = piece
            at, at_byte = (len(text), len(data)) if last else (end + 1, end_byte + 1)
        self.keep_foreign()
        self.flush_stalled()

    def unit(self, label: str, line: int, unit: _Unit, before: str | None, first: bool, where: str, bad: bool) -> None:
        # A file's first row, where a rotation may have left one file and begun the next.
        first_live = first and label != self.oldest
        fragment, self.fragment = self.fragment, None
        if unit.kind != "torn":
            self.end_cuts()
        if unit.kind != "foreign":
            self.keep_foreign()
        if unit.kind == "blank":
            self.event("blank", label, line, None, "a blank line (Node writes none)")
        elif unit.kind == "unreadable":
            self.event("unreadable", label, line, None, "text that is neither JSON nor part of a row")
        elif unit.kind == "foreign":
            self.event("foreign", label, line, None, "JSON that is not a row of this log")
            self.foreign = (unit.text, _Entry(None, None, None, label, line, self.epoch))
        elif unit.kind == "torn":
            self.torn(label, line, unit, before, first_live, where, fragment)
        else:
            self.row(label, line, unit, before, first_live, where, fragment, bad)

    def keep_foreign(self) -> None:
        """Indexes the foreign line before this unit. Of foreign lines in a row only the last is kept: only it can be
        the log's last line when a writer opens, or have a row follow it."""
        if self.foreign is not None:
            self.index(*self.foreign)
            self.foreign = None

    def end_cuts(self) -> None:
        if self.cut_run > 1:
            label, line = self.cut_at
            self.event("torn", label, line, None, f"and {self.cut_run - 1} more part(s) of rows after it on this line")
        self.cut_run = 0

    def index(self, text: str, entry: _Entry) -> None:
        place = len(self.order)
        self.order.append(entry)
        for candidate in {hash_of(text), hash_of(js_trim_end(text))}:
            self.by_hash.setdefault(candidate, place)

    def follows_last(self, seq: str, prev: str) -> bool:
        last = self.last
        return last is not None and prev == last.hash and seq == _next_seq(last.seq)

    def need(self, kind: str, head: ChainHead | _Head) -> None:
        place = head.place if isinstance(head, _Head) else self.by_hash.get(head.hash)
        if place is not None:
            self.needs.append(_Need(kind, place, js_number(head.seq), head.hash))

    def starts(self, before: str | None, first_live: bool) -> list[tuple[str, str]] | None:
        """The seq and prev a writer could begin a row with here, as it prints them; None when no row comes before."""
        if self.last is None:
            return None
        found = [(_next_seq(self.last.seq), self.last.hash), ("1", "none")]
        heads = [_tail_of(before)[0]]
        if first_live:
            heads.append(self.rotated_tail)
        found += [(_next_seq(head.seq), head.hash) for head in heads if head is not None]
        return found

    def follows(
        self, unit: _Unit, before: str | None, first_live: bool, fragment: _Fragment | None
    ) -> frozenset[str] | None:
        """The seqs a row continuing this cut-short row may have; None for any. The text may end in rows cut before the
        end of their `{"seq":`, written with nothing between: each moved their writer on by one."""
        starts: list[tuple[str, str]] = []
        if fragment is None:
            found = self.starts(before, first_live)
            if found is None:
                return None
            starts = found
        elif fragment.follows is None:
            return None
        allowed: set[str] = set()
        # The text read as one row, then as a row with the last one, two, ... of those after it.
        for count, end in enumerate([len(unit.text), *reversed(_short_starts(unit.text))]):
            if not end:
                break
            text = unit.text[:end]
            if fragment is None:
                seqs = {_next_seq(_seq_value(seq)) for seq, prev in starts if _begins(text, seq, prev)}
            else:
                after = cast(frozenset[str], fragment.follows)
                seqs = {_next_seq(_seq_value(seq)) for seq in after if _begins_with_seq(text, seq)}
                seqs |= {"2"} if _begins(text, "1", "none") else set()
            for _ in range(count):
                seqs = {_next_seq(_seq_value(seq)) for seq in seqs}
            allowed |= seqs
        return frozenset(allowed)

    def torn(
        self,
        label: str,
        line: int,
        unit: _Unit,
        before: str | None,
        first_live: bool,
        where: str,
        fragment: _Fragment | None,
    ) -> None:
        follows = self.follows(unit, before, first_live, fragment)
        cuts = _short_starts(unit.text)
        cut = _json_prefix(unit.text) or bool(cuts and cuts[0] and _json_prefix(unit.text[: cuts[0]]))
        if self.cut_run and (unit.seq, unit.prev) != ("1", "none"):
            self.cut_run += 1
            self.keep_cut(cut, where, follows)
            return
        if not self.cut_run:
            if unit.seq is None:
                named = "too short to name its seq"
            elif unit.prev is None:
                named = f"whose start names seq {unit.seq}"
            else:
                named = f"whose start names seq {unit.seq} and prev {unit.prev}"
            what = "part of a row" if cut else "text that no row begins with"
            if follows is not None and not follows:
                named += ", which no writer could begin a row with here"
            self.event("torn", label, line, unit.seq, f"{what}, {named} ({where})")
            self.cut_at = (label, line)
            self.cut_head = self.last.place if self.last is not None else None
        if (unit.seq, unit.prev) == ("1", "none"):
            self.epoch += 1
            self.fresh.append(len(self.order))
        self.order.append(_Entry(None, unit.prev, unit.seq, label, line, self.epoch))
        self.cut_place = len(self.order) - 1
        self.cut_run += 1
        self.keep_cut(cut, where, follows)

    def keep_cut(self, cut: bool, where: str, follows: frozenset[str] | None) -> None:
        """A cut row with a unit straight after it may be continued by the row there; of cut rows in a row on one line,
        only the first is kept in `order`."""
        if cut and where != _BEFORE_NEWLINE and (follows is None or follows):
            self.fragment = _Fragment(follows, self.cut_place, self.cut_head)

    def row(
        self,
        label: str,
        line: int,
        unit: _Unit,
        before: str | None,
        first_live: bool,
        where: str,
        fragment: _Fragment | None,
        bad: bool,
    ) -> None:
        seq, prev = cast(str, unit.seq), cast(str, unit.prev)
        place = len(self.order)
        self.rows += 1
        if self.first_row is None:
            self.first_row = place
        if (seq, prev) == ("1", "none"):
            self.epoch += 1
            self.fresh.append(place)
        last = self.last
        if self.follows_last(seq, prev):
            self.links += 1
            if first_live and self.last_file != label:
                which = "the live log's" if label == self.live else "this log's"
                self.event("rotation", label, line, seq, f"{which} first row continues the rotated log")
                self.need("rotated", cast(_Head, last))
            elif last is not None and last.seq_text == seq:
                self.note_stalled(label, line, seq)
            else:
                self.flush_stalled()
        else:
            self.classify(label, line, seq, prev, before, first_live, fragment)
        trimmed = js_trim_end(unit.text)
        if unit.padded:
            self.event("padded", label, line, seq, "a row with whitespace after it (Node writes none)")
        if where != _BEFORE_NEWLINE:
            self.event("unterminated", label, line, seq, "a row without the newline Node writes after it")
        if bad:
            self.event("not-utf8", label, line, seq, "a row holding bytes that are not UTF-8 (Node writes none)")
        if not _canonical(trimmed):
            self.event("not-canonical", label, line, seq, "a row JSON.stringify would not write: spaces, escapes, "
                       "number forms or a repeated key")  # fmt: skip
        value = _seq_value(seq)
        self.last = _Head(value, seq, hash_of(trimmed), place)
        self.last_file = label
        self.last_row[label] = place
        self.index(unit.text, _Entry(self.last.hash, prev, seq, label, line, self.epoch))
        if math.isfinite(value) and math.fmod(value, ANCHOR_EVERY) == 0:
            self.need("chain", self.last)

    def classify(
        self,
        label: str,
        line: int,
        seq: str,
        prev: str,
        before: str | None,
        first_live: bool,
        fragment: _Fragment | None,
    ) -> None:
        tail, reason = _tail_of(before)
        if tail is not None and (seq, prev) == (_next_seq(tail.seq), tail.hash):
            self.event("reopen", label, line, seq, "a new writer continued the log's last line as a tail read takes it")
            self.need("opened", tail)
            return
        if (seq, prev) == ("1", "none"):
            if self.rows == 1:
                self.event("start", label, line, seq, "the chain's first row")
                return
            if tail is not None:
                reason = f"its last line reads as seq {js_number(tail.seq)}: Node restarts there only if it cannot read"
            self.event("restart", label, line, seq, f"a new writer started again at seq 1: {reason}")
            return
        rotated = self.rotated_tail
        if first_live and rotated is not None and (seq, prev) == (_next_seq(rotated.seq), rotated.hash):
            self.event("rotation", label, line, seq, "a new writer read the log, rotated it, then wrote this row")
            self.need("opened", rotated)
            self.need("rotated", rotated)
            return
        if fragment is not None and (fragment.follows is None or seq in fragment.follows):
            index = self.event("unverifiable", label, line, seq, "continues a row a partial write cut short just "
                               "before it: a row between anchors may have been replaced")  # fmt: skip
            self.cuts.append(_Cut(fragment, len(self.order), index))
            return
        if self.rows == 1:
            self.partial = len(self.events)
            self.event("partial", label, line, seq, "the first row continues one this folder does not hold")
            return
        expected = f"seq {_next_seq(self.last.seq)}, prev {self.last.hash}" if self.last is not None else "no row"
        self.event("break", label, line, seq, f"seq {seq}, prev {prev}: follows neither the row before ({expected}) "
                   "nor what a new writer would read")  # fmt: skip

    def read_anchors(self, lines: Sequence[str]) -> list[_Anchor]:
        found: list[_Anchor] = []
        for number, message in enumerate(lines, start=1):
            quoted = repr(message[:200])
            if _LONE_SURROGATE.search(message):
                self.event("anchor-unreadable", "", number, None, f"{quoted}: not UTF-8")
            match = _ANCHOR.search(message)
            if match is None:
                if _ANCHOR_LIKE.search(message):
                    self.event("anchor-unreadable", "", number, None, f"{quoted} cannot be read as an anchor")
                continue
            what, seq, head, folder = match.groups()
            if _ANCHOR_SEQ.fullmatch(seq) is None or _ANCHOR_HEAD.fullmatch(head) is None:
                self.event("anchor-unreadable", "", number, None, f"{quoted} cannot be read as an anchor")
                continue
            sent = _sent_by_node(what, seq, head)
            if not sent:
                self.event("anchor-unreadable", "", number, seq, f"{quoted} is not an anchor Node's writer sends")
            found.append(_Anchor(number, quoted, _ANCHOR_KIND[what], seq, head, sent, folder))
        if not found:
            if any(line.strip() for line in lines):
                self.event("anchor-unreadable", "", 0, None, "no line of the anchors is one of the writer's anchors")
            else:
                self.event("no-anchors", "", 0, None, "the anchors given hold none")
        return found

    def own(self, anchors: list[_Anchor]) -> list[_Anchor]:
        """The anchors without other data folders': one naming another folder is set aside when no anchor of that folder
        names a line here (as one would after the data folder moved or was copied), and only once an anchor naming this
        path does, so a copy checked somewhere else sets none aside. Anchors naming this path are never set aside. What
        is set aside is not checked, so unless the operator named its folder the chain is not fully verified: a log
        replaced by one written at another path leaves the same."""
        here = {anchor.folder for anchor in anchors if anchor.sent and anchor.head in self.by_hash}
        self.here = here
        if self.folder not in here:
            return anchors
        kept: list[_Anchor] = []
        others: dict[str, list[int]] = {}
        for anchor in anchors:
            if anchor.folder is None or anchor.folder == self.folder or anchor.folder in here:
                kept.append(anchor)
            else:
                others.setdefault(anchor.folder, []).append(anchor.number)
        for folder, numbers in others.items():
            about = f"{len(numbers)} anchor(s) of another data folder (folder={folder}), from this line on,"
            if folder in self.named:
                self.event("anchor-ignored", "", numbers[0], None, f"{about} name no row here and are set aside, as "
                           "you named that folder")  # fmt: skip
            else:
                self.event("anchor-other", "", numbers[0], None, f"{about} name no row here and were not checked. A "
                           "log replaced by one written at another path looks like this: only if you know that folder "
                           f"is another server's or a copy's, pass --other-folder {folder}")  # fmt: skip
        return kept

    def check(self, anchor: _Anchor, place: int) -> None:
        """An anchor naming a line here must agree with it: its seq, the row after an "opened" anchor's, and the place
        of a "rotated" anchor's."""
        entry = self.order[place]
        quoted, seq, head = anchor.quoted, anchor.seq, anchor.head
        if entry.hash is not None and not _same_seq(cast(str, entry.seq), seq):
            self.event("anchor", "", anchor.number, seq, f"{quoted} names a row whose seq is {entry.seq}")
        elif anchor.kind == "opened":
            # The writer's first row continues the head it read, unless it wrote none: then the next writer read the
            # same log, and continued it too or (the log gone or torn) started again.
            following = self.order[place + 1].prev if place + 1 < len(self.order) else None
            if following is not None and following not in (head, "none"):
                self.event("anchor", "", anchor.number, seq, f"{quoted}: the row after it does not continue it")
        elif anchor.kind == "rotated":
            later = self.last_row.get(entry.file, -1) > place
            if entry.file == self.live and place == self.last_row.get(entry.file):
                self.event("anchor-rewound", "", anchor.number, seq, f"{quoted} names the live log's last row: the "
                           "rename did not reach the disk (a power loss) or the folder was restored, and no row was "
                           "written since")  # fmt: skip
            elif entry.file == self.live or later:
                self.event("anchor", "", anchor.number, seq, f"{quoted}: the log was rotated right after this row, "
                           "yet it is not the last row of a rotated log")  # fmt: skip

    def voucher(self, anchors: list[_Anchor], matched: dict[int, int]) -> _Anchor | None:
        """A "rotated" anchor naming the row before the first row of the oldest rotated log, so that it begins where
        Node's rotation left it (the live log never does while the rotated logs are missing or empty). It must come
        before every anchor naming a row here but the first row's own periodic anchor (two logger processes may swap
        the two): the OS log takes no line into its past. And the anchors before it, back to the writer that opened on
        nothing, must hold every periodic anchor up to its seq."""
        if self.partial is None or self.first_row is None:
            return None
        first = self.order[self.first_row]
        if first.file == self.live:
            return None
        for index, anchor in enumerate(anchors):
            place = matched.get(anchor.number)
            if place is not None and not (anchor.kind == "chain" and place == self.first_row):
                return None
            vouches = anchor.sent and anchor.kind == "rotated" and anchor.head == first.prev
            if vouches and _next_seq(float(anchor.seq)) == first.seq:
                return anchor if _periodic_before(anchors, index) else None
        return None

    def anchors(self, lines: Sequence[str]) -> tuple[str | None, int]:
        """Checks the anchors against the folder. Returns the seq of the last row an anchor names (None when none
        does) and how many rows come after it."""
        anchors = self.own(self.read_anchors(lines))
        matched: dict[int, int] = {}
        for anchor in anchors:
            place = self.by_hash.get(anchor.head) if anchor.head != "none" else None
            if place is not None:
                self.check(anchor, place)
                if anchor.sent:
                    matched[anchor.number] = place
        voucher = self.voucher(anchors, matched)
        if voucher is not None:
            self.deleted(voucher)
        pins = {number: self.order[place].epoch for number, place in matched.items()}
        if voucher is not None:
            pins[voucher.number] = 0
            if self.partial is not None:
                old = self.events[self.partial]
                detail = f"the first row continues the log rotated away, as anchor line {voucher.number} names"
                self.events[self.partial] = ChainEvent("start", old.file, old.line, old.seq, detail)
        parts: list[list[_Anchor]] = [[]]
        for anchor in anchors:
            if anchor.fresh:
                parts.append([])
            parts[-1].append(anchor)
        homes, exact = self.homes(parts, pins)
        held = self.held()
        named_by_periodic = [matched[anchor.number] for anchor in anchors
                             if anchor.kind == "chain" and anchor.number in matched]  # fmt: skip
        vouched = {
            (entry.epoch, _seq_value(cast(str, entry.seq)))
            for entry in (self.order[place] for place in named_by_periodic)
            if entry.hash is not None
        }
        precedes = True
        for k, part in enumerate(parts):
            self.unmatched(part, matched, pins, homes[k], exact and k >= 1, precedes, held, vouched)
            precedes = precedes and homes[k] is None
        self.require(anchors, matched, voucher is not None, homes)
        self.bracket(anchors, matched)
        return self.coverage(matched, bool(anchors))

    def bracket(self, anchors: list[_Anchor], matched: dict[int, int]) -> None:
        """A row that continues a cut-short one, between two rows anchors name in its run, with no writer opening right
        before the cut (whose first write a file-size limit cuts): the writer that cut the row wrote on past it. Node's
        writer does so on a disk that fills and then frees space (libuv does not throw after a partial write), and an
        edited row followed by a cut-short copy of the next leaves the same bytes, so it is named, not a break."""
        if not self.cuts:
            return
        named = sorted(place for place in matched.values() if self.order[place].hash is not None)
        opened = {matched[anchor.number] for anchor in anchors if anchor.kind == "opened" and anchor.number in matched}
        for cut in self.cuts:
            run = self.order[cut.row].epoch
            low = bisect.bisect_left(named, cut.fragment.place) - 1
            high = bisect.bisect_right(named, cut.row)
            if low < 0 or high >= len(named) or cut.fragment.head in opened:
                continue
            if self.order[named[low]].epoch != run or self.order[named[high]].epoch != run:
                continue
            entry = self.order[cut.row]
            around = f"seq {self.order[named[low]].seq} and {self.order[named[high]].seq}"
            detail = "a row between anchors may have been replaced: this row continues one cut short between rows "
            detail += f"anchors name ({around}) by a writer that went on, as only a disk that filled and freed allows"
            if cut.event is None:
                self.event("replaced", entry.file, entry.line, entry.seq, detail)
            else:
                self.events[cut.event] = ChainEvent("replaced", entry.file, entry.line, entry.seq, detail)
                self.counts["replaced"] = self.counts.get("replaced", 0) + 1

    def homes(self, parts: list[list[_Anchor]], pins: dict[int, int]) -> tuple[list[int | None], bool]:
        """Which run of rows from seq 1 (an `epoch` of `order`) each part of the anchors is about, parts being split
        where a writer opened with no chain: the run of a row one of its anchors names, or else, in order, a run its
        opening began. `exact` when the folder holds every run from its first row and the parts match them one for
        one."""
        pinned = [next((pins[anchor.number] for anchor in part if anchor.number in pins), None) for part in parts]
        runs = [self.order[place].epoch for place in self.fresh]
        if (
            len(parts) - 1 == len(runs)
            and pinned[0] is None
            and self.first_row is not None
            and self.order[self.first_row].epoch != 0
            and all(pinned[k] in (None, runs[k - 1]) for k in range(1, len(parts)))
        ):
            return [None, *runs], True
        homes = list(pinned)
        floor = 0 if pinned[0] is None else pinned[0] + 1
        ceilings: list[float] = [math.inf] * len(parts)
        for k in range(len(parts) - 2, -1, -1):
            after = pinned[k + 1]
            ceilings[k] = min(after, ceilings[k + 1]) if after is not None else ceilings[k + 1]
        free = 0
        for k in range(1, len(parts)):
            home = pinned[k]
            if home is None:
                while free < len(runs) and runs[free] < floor:
                    free += 1
                if free < len(runs) and runs[free] < ceilings[k]:
                    home = homes[k] = runs[free]
            if home is not None:
                floor = home + 1
        return homes, False

    def held(self) -> dict[int, tuple[dict[float, str], float]]:
        """For each run of rows from seq 1: each seq it holds (with one of its heads), and its first seq."""
        runs: dict[int, tuple[dict[float, str], float]] = {}
        for entry in self.order:
            if entry.hash is not None:
                value = _seq_value(cast(str, entry.seq))
                seqs, _ = runs.setdefault(entry.epoch, ({}, value))
                seqs.setdefault(value, entry.hash)
        return runs

    def unmatched(
        self,
        part: list[_Anchor],
        matched: dict[int, int],
        pins: dict[int, int],
        home: int | None,
        exact: bool,
        precedes: bool,
        held: dict[int, tuple[dict[float, str], float]],
        vouched: set[tuple[int, float]],
    ) -> None:
        """Each anchor of a part that names no line here: from before the folder's first row; rewound past by a later
        "opened" anchor; at a seq whose row another anchor names (so not this chain's); in conflict with the row the
        folder holds at that seq; or (rows removed, or another folder's anchor) unmatched."""
        first = _seq_value(cast(str, self.order[self.first_row].seq)) if self.first_row is not None else math.inf
        starts_partial = self.first_row is not None and self.order[self.first_row].epoch == 0
        before_pin: list[int | None] = []
        pin: int | None = None
        for anchor in part:
            before_pin.append(pin)
            pin = pins.get(anchor.number, pin)
        rewinds: dict[int, float] = {}
        after_pin: int | None = None
        for index in range(len(part) - 1, -1, -1):
            anchor = part[index]
            if anchor.number in pins:
                after_pin = pins[anchor.number]
                place = matched.get(anchor.number)
                if anchor.kind == "opened" and place is not None and self.order[place].seq is not None:
                    seq = _seq_value(cast(str, self.order[place].seq))
                    rewinds[after_pin] = min(rewinds.get(after_pin, math.inf), seq)
                continue
            if not anchor.sent:
                continue
            if anchor.fresh:
                if home is None or home == 0:
                    before = home == 0 or (precedes and starts_partial)
                    self.unmatched_event(anchor, "before" if before else "unmatched")
                continue
            near = before_pin[index] if before_pin[index] is not None else after_pin
            run = near if near is not None else home
            trusted = near is not None or exact
            value = float(anchor.seq)
            if run is None or run not in held:
                self.unmatched_event(anchor, "before" if value < first else "unmatched")
                continue
            seqs, low = held[run]
            if value in seqs:
                if rewinds.get(run, math.inf) < value:
                    self.unmatched_event(anchor, "rewound")
                elif (run, value) in vouched:
                    self.unmatched_event(anchor, "foreign")
                else:
                    self.unmatched_event(anchor, "conflict" if trusted and anchor.kind == "chain" else "unmatched")
            else:
                self.unmatched_event(anchor, "before" if value < low else "unmatched")

    def deleted(self, anchor: _Anchor) -> bool:
        """For an anchor of a line before the folder's first row: reports it, and is true, when this log's writer sent
        it (it names this path, or a folder whose anchors name lines here: the path may be spelled another way, or the
        folder moved) and that writer's retention cannot have removed the line. The writer deletes a log only when it
        replaces `.20`, so after it has, `.20` holds rows and so do all of `.1` to `.19` but at most one (a rotation a
        crash stopped). Older writers' anchors name no folder, and their retention was shorter."""
        if anchor.folder not in {self.folder, *self.here} - {None}:
            return False
        older = [f"{self.live}.{number}" in self.last_row for number in range(1, ROTATED_KEPT + 1)]
        if older[-1] and older.count(False) <= 1:
            return False
        self.event("anchor-deleted", "", anchor.number, anchor.seq, f"{anchor.quoted} is of a row before this "
                   f"folder's first, which the writer cannot have deleted: it deletes only past {ROTATED_KEPT} rotated "
                   f"logs, and {older.count(True)} are here. An older server (it keeps one) or someone else removed "
                   "rows")  # fmt: skip
        return True

    def unmatched_event(self, anchor: _Anchor, how: str) -> None:
        quoted, seq = anchor.quoted, anchor.seq
        if how == "before":
            if not self.deleted(anchor):
                self.event("anchor-before", "", anchor.number, seq, f"{quoted} is from before this folder's first row "
                           f"(Node keeps {ROTATED_KEPT} rotated logs)")  # fmt: skip
        elif how == "conflict":
            self.event("anchor-conflict", "", anchor.number, seq, f"{quoted}: this folder holds seq {seq} with "
                       "another head, and no anchor names that row, so the rows were rewritten. A restore from a "
                       "backup forks the chain too (then the writer's next 'opened' anchor names the restored row, "
                       "and none here does), as can another data folder's anchors on this machine that do not name "
                       "their folder (older servers' anchors)")  # fmt: skip
        elif how == "rewound":
            self.event("anchor-rewound", "", anchor.number, seq, f"{quoted}: a later 'opened' anchor shows the writer "
                       "went back past this row (a power loss before it reached the disk, or a restore)")  # fmt: skip
        elif how == "foreign":
            self.event("anchor-unmatched", "", anchor.number, seq, f"{quoted}: another anchor names this folder's row "
                       f"at seq {seq}, so this one is another data folder's, or forged")  # fmt: skip
        else:
            self.event("anchor-unmatched", "", anchor.number, seq, f"{quoted} names a row this folder does not hold: "
                       "rows were removed, or the anchor is another data folder's")  # fmt: skip

    def require(self, anchors: list[_Anchor], matched: dict[int, int], vouched: bool, homes: list[int | None]) -> None:
        """From the first line an anchor accounts for, every anchor Node sent for the lines after it must be here."""
        claimed = {home for home in homes[1:] if home is not None and home != 0}
        starts = [*matched.values(), *(place for place in self.fresh if self.order[place].epoch in claimed)]
        if vouched:
            starts.append(-1)
        if not starts:
            return
        start = min(starts)
        present = {(anchor.kind, matched[anchor.number]) for anchor in anchors if anchor.number in matched}
        for need in self.needs:
            if need.place > start and (need.kind, need.place) not in present:
                entry = self.order[need.place]
                sent = f"{_ANCHOR_TEXT[need.kind]} seq={need.seq} head={need.head}"
                detail = f"Node sends '{sent}' for this line; the anchors given do not hold it"
                self.event("anchor-missing", entry.file, entry.line, entry.seq, detail)
        for place in self.fresh:
            if place > start and self.order[place].epoch not in claimed:
                entry = self.order[place]
                self.event("anchor-missing", entry.file, entry.line, "1", "Node sends 'audit chain opened at seq=0 "
                           "head=none' before this row; the anchors given do not hold it")  # fmt: skip

    def coverage(self, matched: dict[int, int], read: bool) -> tuple[str | None, int]:
        named = [place for place in matched.values() if self.order[place].hash is not None]
        if not named:
            if self.rows and read:
                self.event("unanchored", "", 0, None, "no anchor names a row here: nothing outside this folder shows "
                           "its rows are the writer's")  # fmt: skip
            return None, self.rows
        through = max(named)
        return self.order[through].seq, sum(1 for entry in self.order[through + 1 :] if entry.hash is not None)


def verify_chain(
    folder: str | os.PathLike[str],
    anchors: Sequence[str] | None = None,
    name: str = LOG_NAME,
    other_folders: Collection[str] = (),
) -> ChainReport:
    """Read `<folder>/<name>.20` down to `<folder>/<name>.1` (those there are) and then `<folder>/<name>`, oldest
    first, and check that every row follows the one before as Node's writer chains them, and that the writer's OS-log
    anchors agree. Reads only, and never through a symlink.

    Each place a link is not plain is reported as what it is. Checked: the chain's first row at seq 1, a first row
    that continues the rotated-away log as a "rotated" anchor names it, a rotation, a reopen whose tail read read a
    foreign line, and a seq that stopped advancing. Consistent with Node's writer (this one or an older one) but not
    checkable, so the verdict is "unverifiable": a log missing, unreadable or empty; a torn row, a row a partial write
    cut short and the row after it (older writers went on past it); foreign, blank, padded or unterminated text; a row
    that is not UTF-8 or not as JSON.stringify writes it; a restart at seq 1; a first row that continues rows the
    folder does not hold. A break is a row none of these explain.

    `anchors` are the lines of the writer's OS-log anchors, oldest first, as Node sends them
    (`clinicle-data-protection: audit chain ...`) or as `log show` and `journalctl` print them (with a time and source
    before it). Each must agree with the line it names. One naming a seq the folder holds with another head is a
    break, unless a later "opened" anchor shows the writer went back before it; one from before the folder's first row
    is noted; any other naming no row here leaves the chain unverifiable. From the first line an anchor accounts for,
    every anchor Node sent after it (each 50th row, each rotation, each writer that opened on an empty or unreadable
    log or on a foreign line) must be given. No anchors (None), or none naming a row here, leave the chain
    unverifiable: the hash is unkeyed, so anyone can rebuild a chain. See FORGED_ANCHORS for what anchors cannot show.

    Anchors name their data folder by a hash of the audit folder's path as the writer was given it, so `folder` should
    be that path. Once one naming this path names a row here, those naming another folder that accounts for no row here
    are set aside unchecked ("anchor-other", so the verdict is at best "unverifiable"), or only noted when
    `other_folders` names their folder ("anchor-ignored"). Anchors naming this path or no folder, and every anchor when
    this folder is a copy read at another path, are all checked. An anchor naming this path, or a folder whose anchors
    name rows here, for a row before the folder's first one leaves the chain unverifiable ("anchor-deleted") unless the
    rotated logs are as full as the writer's retention leaves them when it deletes.

    What a forger who can edit the folder and append to the OS log can still do: rewrite or cut the rows after the
    last row an anchor names (`unanchored` counts them) and append anchors that fit; make any folder broken or
    unverifiable with anchors of their own; and turn a break into "unverifiable" with an "opened" anchor that looks
    like a rewind. To pass a whole rewritten folder as intact, a forger must rebuild the rotated logs with seqs above
    every real anchor's, and append after the real anchors a periodic anchor for each 50th seq from there up to a
    forged "rotated" anchor, then that anchor and the forged rows' own: dozens of anchors the OS log times as sent
    together, after the real ones, which only reading those times shows; where the real anchors name another path than
    the one verified, the operator would also have to name that folder. Deleting the oldest rows looks like the
    writer's own retention only once 20 rotated logs are there (then the oldest one can go unseen), or where only
    anchors naming no folder (older servers') are from before the first row left.

    Two false breaks remain possible without any forger. With anchors that name no folder (older servers'): when the OS
    log lost this folder's own periodic anchor at a seq (a logger child that failed) and another data folder on the
    machine sent a periodic anchor at the same seq, that anchor reads as naming a rewritten row; it needs both the lost
    anchor and the coincident seq. With a log an older server wrote: one of its rows is cut short, it restarts, its next
    write is cut to the first 1 to 6 bytes, and that same process then writes whole rows.
    """
    root = os.fspath(folder)
    try:
        own = folder_id(root)
    except (_NodeError, OSError, ValueError):
        own = ""  # no path a writer could have had: no anchor is set aside
    walk = _Walk(name, own, frozenset(other_folders))
    rotated = [f"{name}.{number}" for number in range(ROTATED_KEPT, 0, -1)]
    files: list[str] = []
    absent: set[str] = set()
    for label in (*rotated, name):
        path = os.path.join(root, label)
        try:
            found = os.lstat(path)
        except FileNotFoundError:
            absent.add(label)
            continue
        except (OSError, ValueError) as error:
            walk.event("unreadable", label, 0, None, f"cannot be read: {_code(error)}")
            continue
        if not stat.S_ISREG(found.st_mode):
            walk.event("not-a-file", label, 0, None, "not a regular file (not followed)")
            continue
        if found.st_size > _LARGEST:
            walk.event("too-large", label, 0, None, f"{found.st_size} bytes, not read: Node renames a log once it "
                       "passes 5 MiB, so its writer leaves none this large")  # fmt: skip
            continue
        try:
            data = _read_regular(path)
        except OSError as error:
            walk.event("unreadable", label, 0, None, f"cannot be read: {_code(error)}")
            continue
        files.append(label)
        text = utf8_decode(data, strip_bom=False)
        if label != name and walk.oldest is None:
            walk.oldest = label
        walk.file(label, text, data)
        if label != name:
            walk.rotated_tail = _tail_read(text)[0]
    if name in absent:
        if not os.path.isdir(root):
            detail = "the folder does not exist"
        elif absent.issuperset(rotated):
            detail = "no log in this folder"
        else:
            detail = "the live log is absent: deleted, or a write failed right after a rotation"
        walk.event("missing", name, 0, None, detail)
    elif files and not walk.rows:
        walk.event("empty", files[-1], 0, None, "no row to check")
    through: str | None = None
    after = walk.rows
    if anchors is None:
        walk.event("no-anchors", "", 0, None, "no anchors given: the hash is unkeyed, so a chain rebuilt whole or cut "
                   "at its end looks the same without them")  # fmt: skip
    else:
        through, after = walk.anchors(anchors)
    walk.finish()
    return ChainReport(tuple(files), walk.rows, walk.links, tuple(walk.events), through, after)
