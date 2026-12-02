"""The Knowledge Base's writes, made as be/ai/server/knowledge-base/store.ts makes them, byte for byte.

While the Python app is the store's writer (`knowledge-write` and `knowledge-read` both on, fixed at launch), the Node
server's store never writes, renames or deletes anything (its "app" mode) and every write is made here, one agent at a
time under the app's lock (write_routes.py). Each method is store.ts's of the same name, its steps in the same order:

- The file is `JSON.stringify({version, off?, documents})`: compact, each document's keys in zod's order, no newline;
  `version` is 2 while a document has a `kind` (one of another kind than PDF), else 1.
- Ids are SHA-256 over JavaScript's UTF-8 (a lone surrogate is EF BF BD). Names are trimmed as String.prototype.trim
  trims, counted in code points as zod 4.6 counts them, and typed by Node's POSIX `path.extname`.
- Two names are the same name when the Node server's `nameKey` (NFKC, no format characters, lower case, on its own
  Unicode tables) says so: asked of it for each write that compares names, never worked out here.
- A file this port cannot read as Node reads it is set aside only once Node says those very bytes (by their SHA-256)
  do not parse, and only if the file still holds them (the same inode and bytes) just before the rename. One that says
  it was switched off is linked aside and replaced by an empty, switched-off one, so it never reads as switched on.
- The temp files a crash left (they hold a file's text) are removed when this process takes the writer's lease, and an
  agent's with its files.
- A write is atomic.ts's: a temp file at 0600 beside the target, written, flushed as libuv's fsync flushes it
  (F_FULLFSYNC on macOS, then F_BARRIERFSYNC, then fsync; fsync elsewhere), closed and renamed, the rename retried on
  EPERM, EACCES and EBUSY after 5, 10, 20, 40 and 80 ms; no directory fsync. Folders are made at 0700.
- After each save, the agent's originals no document refers to are removed (pruneOriginals): a PDF's in
  `<bot>.pdfs/<revision>.pdf`, another kind's in `<bot>.originals/<revision><its name's extension, lower case>`.
- Before every rename and every removal `alive` is asked (the Node server that started this app is still there, and
  this process holds the writer's lease): false stops the write there (NotCommitted), or ends a prune early. Before the
  rename that commits a write (and the first removal of a deletion), `may_commit` too (its request is still open).
  Taking back an original the write itself put down, when its index could not be saved, asks only `leased` (this
  process still holds the writer's lease), so a write cut off by its server's end leaves no orphan.

Everything here blocks: run it in a worker thread. Node's answers come through `NodeQuestions`.
"""

from __future__ import annotations

import contextlib
import errno
import fcntl
import hashlib
import os
import re
import secrets
import shutil
import stat
import sys
import time
import uuid
from collections.abc import Buffer, Callable, Collection, Mapping, Sequence
from dataclasses import dataclass, field
from pathlib import Path
from typing import Final, Literal, Protocol, cast

from ..core.jscompat import (
    JsonSyntaxError,
    js_json_dumps,
    js_json_loads,
    js_lower,
    js_trim,
    merge_surrogate_pairs,
    utf8_decode,
    utf16_key,
)
from ..core.jsregex import js_regex
from ..core.zodlike import code_points
from .chunks import chunk, node_extname
from .store import (
    DOCUMENT_EXTENSIONS,
    DOCUMENT_MAX,
    STORE_DIR,
    STORE_VERSION,
    Document,
    NodeRead,
    Stored,
    document_kind,
    parse_store_text,
)

NAME_MAX: Final = 180
# shared/knowledge-base.ts KNOWLEDGE_FILE_LIMIT and KNOWLEDGE_FILE_EXTENSIONS.
KNOWLEDGE_FILE_LIMIT: Final = 128 * 1024
FILE_EXTENSIONS: Final = (".txt", ".md", ".markdown", ".csv")
EDIT_EXTENSIONS: Final = (*FILE_EXTENSIONS, *DOCUMENT_EXTENSIONS)
PDF_EXTENSIONS: Final = (".pdf",)
# store.ts ORIGINALS: the folders beside the index that hold an agent's originals.
ORIGINALS: Final = (".pdfs", ".originals")
DAMAGED_KEPT: Final = 3
# atomic.ts RENAME_RETRY_DELAYS_MS and RETRYABLE_RENAME_CODES.
RENAME_RETRY_DELAYS_S: Final = (0.005, 0.01, 0.02, 0.04, 0.08)
_RETRYABLE_RENAME: Final = frozenset({errno.EPERM, errno.EACCES, errno.EBUSY})
# fcntl's F_BARRIERFSYNC on macOS (not in Python's fcntl module): libuv's second try.
F_BARRIERFSYNC: Final = 85
_BOT_ID: Final = re.compile(r"[0-9A-Za-z_-]{1,128}")
_KNOWLEDGE_ID: Final = re.compile(r"[a-f0-9]{64}")
_REPLACEMENT: Final = chr(0xFFFD)
_LONE_SURROGATE: Final = re.compile(f"[{chr(0xD800)}-{chr(0xDFFF)}]")
# nameWith's refine: no `/`, `\`, \p{Cc}, U+061C, U+200B, U+200E, U+200F, U+202A-202E, U+2060, U+2066-2069 or U+FEFF.
_NAME_FORBIDDEN_RANGES: Final = (
    (0x2F, 0x2F), (0x5C, 0x5C), (0x00, 0x1F), (0x7F, 0x9F), (0x061C, 0x061C), (0x200B, 0x200B), (0x200E, 0x200F),
    (0x202A, 0x202E), (0x2060, 0x2060), (0x2066, 0x2069), (0xFEFF, 0xFEFF),
)  # fmt: skip
_NAME_FORBIDDEN: Final = frozenset(chr(code) for low, high in _NAME_FORBIDDEN_RANGES for code in range(low, high + 1))
# store.ts TEMP_FILE, OFF_AND_EMPTY and saysOff's pattern.
_TEMP_FILE: Final = js_regex(r"\.(?:json|pdf|docx|xlsx|pptx|html|htm|png|jpg|jpeg|tif|tiff)\.\d+\.[0-9a-f-]+\.tmp$")
_OFF_AND_EMPTY: Final = b'{"version":1,"off":true,"documents":[]}'
_OFF_HEADER: Final = js_regex(r'^\s*\{[^[\]]*?"off"\s*:\s*true\b')

AddResult = Literal["added", "unchanged", "replace-missing", "same-name", "same-content", "unsearchable", "full"]
EditRefusal = Literal["missing", "unchanged", "same-name", "same-content", "unsearchable", "other-type", "not-text"]


class StoreUnavailable(Exception):
    """store.ts KnowledgeStoreUnavailable: the routes answer 503, and Node logs `code`, its cause's (or "unknown")."""

    def __init__(self, message: str, code: str | None) -> None:
        super().__init__(message)
        self.message = message
        self.code = code


class FsError(Exception):
    """A file system error store.ts lets through as it is (rmSync's), with the code and the message Node 24's rmSync
    gives it."""

    def __init__(self, code: str, message: str | None = None) -> None:
        super().__init__(code)
        self.code = code
        self.message = message or code


def _rm_error(error: OSError, path: Path) -> FsError:
    """rmSync's error for a failed lstat or unlink: `<CODE>, <strerror>: '<path>'`."""
    code = _code(error)
    return FsError(code, f"{code}, {os.strerror(error.errno or 0)}: '{path}'")


class NotCommitted(Exception):
    """A write left uncommitted: the request it was for, or the Node server that started this app, is gone."""


class InvalidBotId(ValueError):
    """store.ts `path`: Error("Invalid bot id")."""


class NodeQuestions(Protocol):
    """What the writer asks the Node server (host.ts `/v1/kb-name-keys`, `/v1/kb-store`)."""

    def name_keys(self, names: Sequence[str]) -> list[str]:
        """store.ts nameKey of each name, in order."""
        ...

    def read(self, bot: str, digest: str) -> Stored | Literal["damaged", "changed"]:
        """The agent's file as Node's store reads it, never set aside, if it still holds the bytes whose SHA-256 (hex)
        is `digest`: their files and switch, or "damaged"; "changed" when it holds others. Raises StoreNewer or
        StoreUnavailable as Node's read refuses it."""
        ...


@dataclass(frozen=True)
class Upload:
    name: str
    text: str
    replaces: str | None = None


@dataclass(frozen=True)
class Edit:
    name: str | None
    text: str | None


@dataclass(frozen=True)
class Edited:
    id: str


# ---- JavaScript's strings, bytes and ids ----


def js_utf8(text: str) -> bytes:
    """`Buffer.from(text)` and what `hash.update(text)` hashes: UTF-8, a lone surrogate as EF BF BD."""
    merged = merge_surrogate_pairs(text)
    return _LONE_SURROGATE.sub(_REPLACEMENT, merged).encode("utf-8")


def byte_length(text: str) -> int:
    """`Buffer.byteLength(text)`."""
    return len(js_utf8(text))


def _sha256(*parts: bytes) -> str:
    digest = hashlib.sha256()
    for part in parts:
        digest.update(part)
    return digest.hexdigest()


def text_id(name: str, text: str) -> str:
    """store.ts idOf: sha256(name, "\\0", text)."""
    return _sha256(js_utf8(name), b"\0", js_utf8(text))


def document_id(kind: str, name: str, revision: str) -> str:
    """A document's id: sha256(kind, "\\0", name, "\\0", revision); a PDF's kind is "pdf"."""
    return _sha256(kind.encode("ascii"), b"\0", js_utf8(name), b"\0", revision.encode("ascii"))


def pdf_id(name: str, revision: str) -> str:
    """A PDF's id: sha256("pdf\\0", name, "\\0", revision)."""
    return document_id("pdf", name, revision)


def renamed_id(name: str, old_id: str) -> str:
    """A file renamed without its text kept: sha256("renamed\\0", name, "\\0", its old id)."""
    return _sha256(b"renamed\0", js_utf8(name), b"\0", old_id.encode("ascii"))


def is_knowledge_id(value: object) -> bool:
    """store.ts knowledgeId: 64 lowercase hex digits."""
    return isinstance(value, str) and _KNOWLEDGE_ID.fullmatch(value) is not None


# ---- The upload and edit schemas (store.ts nameWith, knowledgeText, knowledgeUpload, knowledgeEdit) ----


def knowledge_name(value: object, extensions: Collection[str]) -> str | None:
    """`z.string().trim().min(1).max(180).refine(...)`: the trimmed name, or None where zod fails."""
    if not isinstance(value, str):
        return None
    name = js_trim(merge_surrogate_pairs(value))
    if not 1 <= code_points(name) <= NAME_MAX:
        return None
    if any(char in _NAME_FORBIDDEN for char in name):
        return None
    if js_lower(node_extname(name)) not in extensions:
        return None
    return name


def knowledge_text(value: object) -> str | None:
    """knowledgeText: at least one character, no NUL or U+FFFD, at most 128 KiB as UTF-8."""
    if not isinstance(value, str):
        return None
    text = merge_surrogate_pairs(value)
    if not text or "\0" in text or _REPLACEMENT in text or byte_length(text) > KNOWLEDGE_FILE_LIMIT:
        return None
    return text


def _fields(body: object, allowed: Collection[str]) -> dict[str, object] | None:
    """A strict zod object's input: an object with no key it does not know."""
    if not isinstance(body, dict):
        return None
    fields = cast(dict[str, object], body)
    return fields if all(key in allowed for key in fields) else None


def parse_upload(body: object) -> Upload | None:
    """routes/bot-knowledge.ts uploadInput: `{name, text, replaces?}`, strict."""
    fields = _fields(body, ("name", "text", "replaces"))
    if fields is None or "name" not in fields or "text" not in fields:
        return None
    name, text = knowledge_name(fields["name"], FILE_EXTENSIONS), knowledge_text(fields["text"])
    if name is None or text is None:
        return None
    replaces = fields.get("replaces")
    if "replaces" in fields and not is_knowledge_id(replaces):
        return None
    return Upload(name, text, cast(str | None, replaces))


def parse_edit(body: object) -> Edit | None:
    """store.ts knowledgeEdit: `{name?, text?}`, strict, with at least one of them."""
    fields = _fields(body, ("name", "text"))
    if fields is None:
        return None
    name = knowledge_name(fields["name"], EDIT_EXTENSIONS) if "name" in fields else None
    text = knowledge_text(fields["text"]) if "text" in fields else None
    if ("name" in fields and name is None) or ("text" in fields and text is None) or (name is None and text is None):
        return None
    return Edit(name, text)


def parse_pdf_name(value: object) -> str | None:
    """store.ts knowledgePdfName."""
    return knowledge_name(value, PDF_EXTENSIONS)


def parse_document_name(value: object) -> str | None:
    """store.ts knowledgeDocumentName."""
    return knowledge_name(value, tuple(DOCUMENT_EXTENSIONS))


def parse_enabled(body: object) -> bool | None:
    """The switch's body: `z.object({enabled: z.boolean()}).strict()`."""
    fields = _fields(body, ("enabled",))
    if fields is None or not isinstance(fields.get("enabled"), bool):
        return None
    return cast(bool, fields["enabled"])


# ---- Files as Node's fs writes and removes them ----


def _code(error: OSError) -> str:
    """The code Node gives a system error (`error.code`)."""
    return errno.errorcode.get(error.errno or 0, "unknown")


def full_fsync(fd: int) -> None:
    """libuv's uv__fs_fsync (1.53, the build Node 24 runs): on macOS fcntl(F_FULLFSYNC), and if that fails
    fcntl(F_BARRIERFSYNC), and if that fails too fsync(2); elsewhere fsync(2)."""
    if sys.platform == "darwin":
        try:
            fcntl.fcntl(fd, fcntl.F_FULLFSYNC)
            return
        except OSError:
            pass
        try:
            fcntl.fcntl(fd, F_BARRIERFSYNC)
            return
        except OSError:
            pass
    os.fsync(fd)


def _always() -> bool:
    return True


def no_pause(point: str) -> bool:
    """Where a write would wait in a sealed test: nowhere (it did not wait)."""
    return False


# Where a sealed test may hold a write (pause_points): before it asks to commit, between that and its rename, between a
# PDF's original and its index, and between a deletion's removals.
PAUSE_POINTS: Final = frozenset({"commit", "rename", "index", "delete"})
_PAUSE_LONGEST_S: Final = 120.0


def pause_points(folder: Path) -> Callable[[str], bool]:
    """For a sealed test (the server hands OMB_TEST_KB_WRITE_PAUSE only to a sealed run's app): at a point the test
    armed, with an empty file `kb-write-pause-<point>` in `folder`, the write says so (`kb-write-paused-<point>`) and
    waits until the test removes it, at most two minutes; true when it waited."""

    def pause(point: str) -> bool:
        armed = folder / f"kb-write-pause-{point}"
        if point not in PAUSE_POINTS or not armed.exists():
            return False
        (folder / f"kb-write-paused-{point}").write_text(str(os.getpid()))
        until = time.monotonic() + _PAUSE_LONGEST_S
        while armed.exists() and time.monotonic() < until:
            time.sleep(0.02)
        return True

    return pause


def rename_with_retry(tmp: str, path: str, rename: Callable[[str, str], None] = os.rename) -> None:
    """atomic.ts renameWithRetry."""
    attempt = 0
    while True:
        try:
            rename(tmp, path)
            return
        except OSError as error:
            if error.errno not in _RETRYABLE_RENAME or attempt >= len(RENAME_RETRY_DELAYS_S):
                raise
            time.sleep(RENAME_RETRY_DELAYS_S[attempt])
            attempt += 1


def write_atomic(
    path: Path,
    data: Buffer,
    *,
    mode: int = 0o600,
    fsync: Callable[[int], None] = full_fsync,
    may_commit: Callable[[], bool] = _always,
) -> None:
    """atomic.ts writeFileAtomic: `<path>.<pid>.<uuid>.tmp` opened "w" at `mode` (the umask applies), written, flushed,
    closed and renamed onto `path`; on any failure closed and removed. `may_commit` is asked just before the rename:
    false leaves the old file in place (NotCommitted)."""
    tmp = f"{path}.{os.getpid()}.{uuid.uuid4()}.tmp"
    fd: int | None = None
    try:
        fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, mode)
        view = memoryview(data)
        while view:
            view = view[os.write(fd, view) :]
        fsync(fd)
        os.close(fd)
        fd = None
        if not may_commit():
            raise NotCommitted("the write's request or the server is gone")
        rename_with_retry(tmp, str(path))
    except BaseException:
        if fd is not None:
            with contextlib.suppress(OSError):
                os.close(fd)
        with contextlib.suppress(OSError):
            os.unlink(tmp)
        raise


def make_folders(path: Path, mode: int = 0o700) -> None:
    """`mkdirSync(path, {recursive: true, mode})`: each folder made at `mode`; one already there is fine, anything
    else there is EEXIST."""
    try:
        os.mkdir(path, mode)
    except FileNotFoundError:
        make_folders(path.parent, mode)
        try:
            os.mkdir(path, mode)
        except FileExistsError:
            if not path.is_dir():
                raise
    except FileExistsError:
        if not path.is_dir():
            raise


def remove(path: Path) -> None:
    """`rmSync(path, {force: true})`: nothing there is fine; a folder is ERR_FS_EISDIR."""
    try:
        info = os.lstat(path)
    except FileNotFoundError:
        return
    except OSError as error:
        raise _rm_error(error, path) from error
    if stat.S_ISDIR(info.st_mode):
        raise FsError("ERR_FS_EISDIR", f"Path is a directory: rm returned EISDIR (is a directory) {path}")
    try:
        os.unlink(path)
    except FileNotFoundError:
        return
    except OSError as error:
        raise _rm_error(error, path) from error


def remove_tree(path: Path) -> None:
    """`rmSync(path, {recursive: true, force: true})`: a folder and all in it (links not followed), or a file."""
    try:
        info = os.lstat(path)
    except FileNotFoundError:
        return
    except OSError as error:
        raise FsError(_code(error)) from error
    if not stat.S_ISDIR(info.st_mode):
        remove(path)
        return
    try:
        shutil.rmtree(path)
    except FileNotFoundError:
        return
    except OSError as error:
        raise FsError(_code(error)) from error


@dataclass(frozen=True)
class _Read:
    """A file's bytes as read, their SHA-256 (hex), and the inode they came from."""

    data: bytes
    digest: str
    identity: tuple[int, int]


# A file Node finds holding other bytes than this port read is read again, this many times in all.
_READS_MAX: Final = 3


def _read_file(path: Path) -> _Read:
    fd = os.open(path, os.O_RDONLY)
    try:
        info = os.fstat(fd)
        chunks: list[bytes] = []
        while chunk := os.read(fd, 1 << 20):
            chunks.append(chunk)
    finally:
        os.close(fd)
    data = b"".join(chunks)
    return _Read(data, hashlib.sha256(data).hexdigest(), (info.st_dev, info.st_ino))


def _names(folder: Path) -> list[str]:
    """readdirSync's names: UTF-8, each bad sequence as U+FFFD."""
    return [utf8_decode(name, strip_bom=False) for name in os.listdir(os.fsencode(folder))]


def _stderr(line: str) -> None:
    sys.stderr.write(line + "\n")
    sys.stderr.flush()


def _same_passages(left: object, right: Sequence[str]) -> bool:
    return isinstance(left, list) and cast(list[object], left) == list(right)


def _says_off(data: bytes) -> bool:
    """store.ts saysOff: whether a damaged file still says it was switched off, in what it parses to or, where it does
    not parse, ahead of its files, where a save writes the switch."""
    body = utf8_decode(data, strip_bom=False)
    try:
        value = js_json_loads(body)
    except (JsonSyntaxError, RecursionError):
        return _OFF_HEADER.search(body) is not None
    return isinstance(value, dict) and cast(dict[str, object], value).get("off") is True


def _remove_temps(
    folder: Path,
    log: Callable[[str], None],
    named: Callable[[str], bool] = lambda _: True,
    unlink: Callable[[Path], None] = remove,
) -> None:
    """store.ts removeTemps: the temp files `named` picks out of `folder`. A failure is logged, never raised."""
    try:
        for name in _names(folder):
            if _TEMP_FILE.search(name) and named(name):
                unlink(folder / name)
    except FileNotFoundError:
        return
    except (OSError, FsError) as error:
        code = error.code if isinstance(error, FsError) else _code(error)
        log(f"knowledge: a leftover temp file could not be deleted {code}")


def sweep_temps(folder: Path, log: Callable[[str], None] = _stderr) -> None:
    """What store.ts does as the writer starts: every temp file in the store's folder and its originals folders is one
    a crash left, for nothing is being saved yet."""
    _remove_temps(folder, log)
    try:
        names = _names(folder)
    except FileNotFoundError:
        return
    except OSError as error:
        log(f"knowledge: the Knowledge Base folder could not be read {_code(error)}")
        return
    for name in names:
        if any(name.endswith(originals) for originals in ORIGINALS):
            _remove_temps(folder / name, log)


@dataclass
class KnowledgeWriter:
    """createKnowledgeStore's writes over `data_dir`, for the app that is its only writer."""

    data_dir: Path
    node: NodeQuestions
    # Node's console.warn lines, as it logs them.
    log: Callable[[str], None] = _stderr
    # Asked before the rename that commits a write (and a deletion's first removal): false leaves the store as it is.
    may_commit: Callable[[], bool] = _always
    fsync: Callable[[int], None] = field(default=full_fsync)
    # Asked before every rename and removal: false stops there (NotCommitted), or ends a prune early.
    alive: Callable[[], bool] = _always
    # Asked before a write takes back a file of its own that it did not commit.
    leased: Callable[[], bool] = _always
    # Sealed tests only: told each point a write reaches (pause_points).
    pause: Callable[[str], bool] = no_pause
    # Node's nameKey of each name asked so far: a pure function of the name.
    _keys: dict[str, str] = field(default_factory=dict[str, str], init=False, repr=False)

    @property
    def folder(self) -> Path:
        return self.data_dir / STORE_DIR

    def _path(self, bot: str) -> Path:
        if not _BOT_ID.fullmatch(bot):
            raise InvalidBotId("Invalid bot id")
        return self.folder / f"{bot}.json"

    def _originals_dir(self, bot: str, folder: str) -> Path:
        return self._path(bot).with_name(f"{bot}{folder}")

    def _original_path(self, bot: str, document: Document) -> Path:
        """store.ts originalPath: `<revision>.pdf` among the PDFs, or `<revision><extension of its name>`."""
        revision, kind, name = document.get("revision"), document.get("kind", "pdf"), cast(str, document["name"])
        if not is_knowledge_id(revision):
            raise ValueError("Invalid document revision")
        if kind == "pdf":
            return self._originals_dir(bot, ".pdfs") / f"{revision}.pdf"
        if document_kind(name) != kind:
            raise ValueError("Invalid document extension")
        return self._originals_dir(bot, ".originals") / f"{revision}{js_lower(node_extname(name))}"

    def _guard(self) -> None:
        if not self.alive():
            raise NotCommitted("the server that started this app is gone, or another process writes the store")

    def _commit(self) -> None:
        if not self._committing():
            raise NotCommitted("the write's request, or the server that started this app, is gone")

    def _committing(self) -> bool:
        self.pause("commit")
        if not (self.alive() and self.may_commit()):
            return False
        # A sealed test held the write here: the server may have gone meanwhile.
        return not self.pause("rename") or self.alive()

    def _remove(self, path: Path) -> None:
        self._guard()
        remove(path)

    def _remove_tree(self, path: Path) -> None:
        self._guard()
        remove_tree(path)

    def _take_back(self, path: Path) -> None:
        if not self.leased():
            raise NotCommitted("another process writes the store")
        remove(path)

    def damaged_names(self, bot: str) -> list[str]:
        """store.ts damagedNames: the copies set aside, in JavaScript's sort order (UTF-16 units)."""
        try:
            names = _names(self.folder)
        except FileNotFoundError:
            return []
        except OSError as error:
            raise StoreUnavailable("Knowledge Base folder is unreadable", _code(error)) from error
        prefix = f"{self._path(bot).stem}.damaged-"
        return sorted((name for name in names if name.startswith(prefix)), key=utf16_key)

    def _set_aside(self, bot: str, file: Path, read: _Read, off: bool) -> None:
        """store.ts quarantine: renamed to `<bot>.damaged-<ms, 15 digits>-<8 hex>.json` (its time kept), and all but
        the newest three copies by name removed; only while the file is still the one read (`read`). `off`: linked
        there instead (its time kept too), an empty, switched-off one renamed over it."""
        try:
            now = _read_file(file)
        except FileNotFoundError:
            now = None
        except OSError as error:
            raise StoreUnavailable("Knowledge Base file could not be set aside", _code(error)) from error
        if now is None or now.identity != read.identity or now.digest != read.digest:
            raise StoreUnavailable("Knowledge Base file changed before it could be set aside", None)
        self._commit()
        kept = self.folder / f"{bot}.damaged-{time.time_ns() // 1_000_000:015d}-{secrets.token_hex(4)}.json"
        try:
            if off:
                self._replace_off(file, kept)
            else:
                os.rename(file, kept)
            for name in self.damaged_names(bot)[:-DAMAGED_KEPT]:
                self._remove(self.folder / name)
        except OSError as error:
            raise StoreUnavailable("Knowledge Base file could not be set aside", _code(error)) from error
        except FsError as error:
            raise StoreUnavailable("Knowledge Base file could not be set aside", error.code) from error
        except StoreUnavailable as error:
            raise StoreUnavailable("Knowledge Base file could not be set aside", None) from error
        self.log(
            f"knowledge: the Knowledge Base of agent {bot} was unreadable; it was set aside and an empty one started"
        )

    def _replace_off(self, file: Path, kept: Path) -> None:
        os.link(file, kept)
        try:
            write_atomic(file, _OFF_AND_EMPTY, fsync=self.fsync, may_commit=self.alive)
        except BaseException:
            with contextlib.suppress(OSError):
                os.unlink(kept)
            raise

    def read(self, bot: str) -> Stored:
        """store.ts read: the files and switch; a missing file is an empty Knowledge Base that is on. A file Node says
        does not parse is set aside (this is the store's only writer) and read as that. Raises StoreNewer or
        StoreUnavailable."""
        file = self._path(bot)
        for _ in range(_READS_MAX):
            try:
                read = _read_file(file)
            except FileNotFoundError:
                return Stored([], False)
            except OSError as error:
                raise StoreUnavailable("Knowledge Base file is unreadable", _code(error)) from error
            try:
                return parse_store_text(utf8_decode(read.data, strip_bom=False))
            except NodeRead:
                pass
            # This port could not read it (it does not parse, or is nested past Python's JSON reader): Node's store
            # says, of these bytes.
            answer = self.node.read(bot, read.digest)
            if answer == "changed":
                continue
            if answer == "damaged":
                off = _says_off(read.data)
                self._set_aside(bot, file, read, off)
                return Stored([], off)
            return answer
        raise StoreUnavailable("Knowledge Base file kept changing while it was read", None)

    def _prune(self, bot: str, documents: Sequence[Document]) -> None:
        """store.ts pruneOriginals: removes every entry of the originals folders that is not a saved document's."""
        kept = {self._original_path(bot, document) for document in documents if document.get("revision")}
        for originals in ORIGINALS:
            folder = self._originals_dir(bot, originals)
            try:
                names = _names(folder)
            except OSError as error:
                if error.errno != errno.ENOENT:
                    self.log(f"knowledge: the originals folder could not be read {_code(error)}")
                continue
            for name in names:
                if folder / name in kept:
                    continue
                if not self.alive():
                    # The save landed; what is left is pruned at the agent's next save.
                    return
                try:
                    remove(folder / name)
                except FsError as error:
                    self.log(f"knowledge: an original no file refers to could not be deleted {error.code}")

    def _save(self, bot: str, documents: list[Document], off: bool) -> None:
        """store.ts save: `off` as given, then prunePdfs."""
        try:
            make_folders(self.folder)
            version = STORE_VERSION if any("kind" in document for document in documents) else 1
            body = cast(
                str, js_json_dumps({"version": version, **({"off": True} if off else {}), "documents": documents})
            )
            write_atomic(self._path(bot), body.encode("utf-8"), fsync=self.fsync, may_commit=self._committing)
        except OSError as error:
            raise StoreUnavailable("Knowledge Base file could not be saved", _code(error)) from error
        self._prune(bot, documents)

    def _save_original(self, file: Path, data: Buffer) -> None:
        try:
            make_folders(file.parent)
            write_atomic(file, data, fsync=self.fsync, may_commit=self._committing)
        except OSError as error:
            raise StoreUnavailable("Knowledge Base original could not be saved", _code(error)) from error

    def _name_keys(self, name: str, documents: Sequence[Document]) -> dict[str, str]:
        """Node's nameKey of `name` and of every file's name, asked once."""
        names = list(dict.fromkeys([name, *(cast(str, document["name"]) for document in documents)]))
        unknown = [known for known in names if known not in self._keys]
        if unknown:
            keys = self.node.name_keys(unknown)
            if len(keys) != len(unknown):
                raise RuntimeError("the server answered a different number of name keys")
            self._keys.update(zip(unknown, keys, strict=True))
        return {known: self._keys[known] for known in names}

    @staticmethod
    def _named(keys: Mapping[str, str], name: str, documents: Sequence[Document]) -> Document | None:
        """The first file whose name is the same name as `name`."""
        return next((document for document in documents if keys[cast(str, document["name"])] == keys[name]), None)

    def same_name(self, bot: str, name: str, stored: Stored | None = None) -> str | None:
        """store.ts sameName: the id of the first file (of all) whose name is the same name."""
        documents = (stored or self.read(bot)).documents
        found = self._named(self._name_keys(name, documents), name, documents)
        return cast(str, found["id"]) if found is not None else None

    def add(self, bot: str, upload: Upload, stored: Stored | None = None) -> AddResult:
        """store.ts add."""
        current = stored or self.read(bot)
        everything = current.documents
        replaces = upload.replaces
        documents = [document for document in everything if document["id"] != replaces] if replaces else everything
        if replaces and len(documents) == len(everything):
            return "replace-missing"
        document_id = text_id(upload.name, upload.text)
        if any(document["id"] == document_id for document in everything):
            return "unchanged"
        if self._named(self._name_keys(upload.name, everything), upload.name, documents) is not None:
            return "same-name"
        passages = chunk(upload.name, upload.text)
        if not passages:
            return "unsearchable"
        if any(_same_passages(document["passages"], passages) for document in documents):
            return "same-content"
        if len(documents) >= DOCUMENT_MAX:
            return "full"
        added: Document = {"id": document_id, "name": upload.name, "passages": passages, "text": upload.text}
        self._save(bot, [*documents, added], current.off)
        return "added"

    def add_document(
        self,
        bot: str,
        name: str,
        kind: str,
        data: Buffer,
        passages: Sequence[str],
        pages: Sequence[int],
        labels: Sequence[str] | None = None,
        replaces: str | None = None,
        stored: Stored | None = None,
    ) -> AddResult:
        """store.ts addDocument: the original saved before the index, and removed again when the index cannot be saved
        (unless a file already kept that original)."""
        current = stored or self.read(bot)
        everything = current.documents
        documents = [document for document in everything if document["id"] != replaces] if replaces else everything
        if replaces and len(documents) == len(everything):
            return "replace-missing"
        revision = hashlib.sha256(data).hexdigest()
        identity = document_id(kind, name, revision)
        if any(document["id"] == identity for document in everything):
            return "unchanged"
        if self._named(self._name_keys(name, everything), name, documents) is not None:
            return "same-name"
        if not passages or len(passages) != len(pages):
            return "unsearchable"
        if any(_same_passages(document["passages"], passages) for document in documents):
            return "same-content"
        if len(documents) >= DOCUMENT_MAX:
            return "full"
        added: Document = {"id": identity, "name": name, "passages": list(passages), "pages": list(pages)}
        added["revision"] = revision
        if kind != "pdf":
            added["kind"] = kind
            if labels is not None:
                added["labels"] = list(labels)
        file = self._original_path(bot, added)
        self._save_original(file, data)
        try:
            self.pause("index")
            self._save(bot, [*documents, added], current.off)
        except BaseException:
            if not any(
                document.get("revision") and self._original_path(bot, document) == file for document in everything
            ):
                self._take_back(file)
            raise
        return "added"

    def add_pdf(
        self,
        bot: str,
        name: str,
        data: Buffer,
        passages: Sequence[str],
        pages: Sequence[int],
        replaces: str | None = None,
        stored: Stored | None = None,
    ) -> AddResult:
        """store.ts addPdf: addDocument of a PDF."""
        return self.add_document(bot, name, "pdf", data, passages, pages, None, replaces, stored)

    def edit(self, bot: str, target: str, change: Edit, stored: Stored | None = None) -> EditRefusal | Edited:
        """store.ts edit: renames a file, replaces its text, or both, in its place in the list."""
        current = stored or self.read(bot)
        everything = current.documents
        at = next((index for index, document in enumerate(everything) if document["id"] == target), -1)
        if at < 0:
            return "missing"
        document = everything[at]
        if document.get("revision") and change.text is not None:
            return "not-text"
        name = cast(str, document["name"])
        next_name = change.name if change.name is not None else name
        if js_lower(node_extname(next_name)) != js_lower(node_extname(name)):
            return "other-type"
        others = [other for index, other in enumerate(everything) if index != at]
        if self._named(self._name_keys(next_name, everything), next_name, others) is not None:
            return "same-name"
        next_text = change.text if change.text is not None else cast(str | None, document.get("text"))
        if next_text is None:
            # Uploaded before texts were kept (or a document), and renamed only: its passages stay as they are.
            if next_name == name:
                return "unchanged"
            renamed = renamed_id(next_name, cast(str, document["id"]))
            kept = [{**other, "id": renamed, "name": next_name} if index == at else other
                    for index, other in enumerate(everything)]  # fmt: skip
            self._save(bot, kept, current.off)
            return Edited(renamed)
        next_id = text_id(next_name, next_text)
        if next_id == document["id"]:
            return "unchanged"
        passages = cast(list[str], document["passages"]) if change.text is None else chunk(next_name, next_text)
        if not passages:
            return "unsearchable"
        if any(_same_passages(other["passages"], passages) for other in others):
            return "same-content"
        replaced: Document = {"id": next_id, "name": next_name, "passages": passages, "text": next_text}
        self._save(bot, [replaced if index == at else other for index, other in enumerate(everything)], current.off)
        return Edited(next_id)

    def set_enabled(self, bot: str, on: bool, stored: Stored | None = None) -> None:
        """store.ts setEnabled: no write when it is already so."""
        current = stored or self.read(bot)
        if (not current.off) == on:
            return
        self._save(bot, current.documents, not on)

    def remove(self, bot: str, target: str, stored: Stored | None = None) -> bool:
        """store.ts remove: false when the file is not there."""
        current = stored or self.read(bot)
        kept = [document for document in current.documents if document["id"] != target]
        if len(kept) == len(current.documents):
            return False
        self._save(bot, kept, current.off)
        return True

    def clear_damaged(self, bot: str) -> int:
        """store.ts clearDamaged: never reads the index."""
        names = self.damaged_names(bot)
        self._commit()
        for name in names:
            self._remove(self.folder / name)
        return len(names)

    def delete_for_bot(self, bot: str) -> None:
        """store.ts deleteForBot: the index, the originals, the copies set aside and the index's temp files."""
        path = self._path(bot)
        self._commit()
        self._remove(path)
        self.pause("delete")
        for originals in ORIGINALS:
            self._remove_tree(self._originals_dir(bot, originals))
        for name in self.damaged_names(bot):
            self._remove(self.folder / name)
        _remove_temps(self.folder, self.log, lambda name: name.startswith(f"{bot}.json."), self._remove)
