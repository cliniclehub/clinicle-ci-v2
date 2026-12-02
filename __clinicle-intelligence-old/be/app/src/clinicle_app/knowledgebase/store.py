"""An agent's Knowledge Base files read as be/ai/server/knowledge-base/store.ts reads them, never written (Slice 4a).

`DATA_DIR/knowledge-base/<bot>.json` holds `{"version": 1 | 2, "off"?: true, "documents": [...]}`. Node reads it with
`readFileSync(path, "utf8")` (a bad UTF-8 sequence becomes U+FFFD, a BOM is kept), `JSON.parse`, a version check (a
number above 2 throws, and the routes answer 409), and zod 4: unknown keys are stripped, there are at most 32
documents, each `{id, name, passages >= 1, text?, pages?, revision?, kind?, labels?}` with ids of 64 lowercase hex
digits, pages safe positive integers, and `pages` and `revision` both there or both not, with a page for each passage;
`kind` (a document of a kind other than PDF) only with a revision and a name whose extension is of that kind, and
`labels` (at most 200 strings) only with a kind.

Node sets a file that does not parse aside as damaged while it reads it; this port never renames or writes anything.
Whenever it cannot read or parse a file itself it raises `NodeRead`, and the route asks Node's own read instead
(python-app/host.ts `/v1/kb-store`), which answers what Node would have, setting the file aside included.

    read_store(data_dir, bot_id) -> Stored           # raises StoreNewer or NodeRead
    damaged_copies(data_dir, bot_id) -> Damaged | None   # raises NodeRead
"""

from __future__ import annotations

import math
import os
import re
from dataclasses import dataclass
from pathlib import Path
from typing import Final, TypedDict, cast

from ..core.filecache import ParsedFiles, sweep_kept
from ..core.jscompat import (
    UNDEFINED,
    JsonSyntaxError,
    is_js_number,
    iso_ms,
    js_json_loads,
    js_lower,
    utf8_decode,
    utf16_key,
)
from .chunks import node_extname

STORE_DIR: Final = "knowledge-base"
STORES_KEPT_BYTES: Final = 48 * 2**20
DOCUMENT_MAX: Final = 32
_MAX_SAFE_INTEGER: Final = 2**53 - 1
# store.ts `path`: /^[\w-]{1,128}$/ (ASCII \w; `$` is the end of the text).
_BOT_ID: Final = re.compile(r"[0-9A-Za-z_-]{1,128}")
# store.ts knowledgeId: /^[a-f\d]{64}$/.
_KNOWLEDGE_ID: Final = re.compile(r"[a-f0-9]{64}")
_SHAPE: Final = ("id", "name", "passages", "text", "pages", "revision", "kind", "labels")
# shared/knowledge-document.ts KNOWLEDGE_DOCUMENT_EXTENSIONS and KNOWLEDGE_DOCUMENT_SECTIONS; store.ts STORED_KINDS
# (every kind but a PDF, which has no `kind`) and STORE_VERSION.
DOCUMENT_EXTENSIONS: Final = {
    ".pdf": "pdf", ".docx": "docx", ".xlsx": "xlsx", ".pptx": "pptx", ".html": "html", ".htm": "html",
    ".png": "image", ".jpg": "image", ".jpeg": "image", ".tif": "image", ".tiff": "image",
}  # fmt: skip
DOCUMENT_SECTIONS: Final = 200
STORED_KINDS: Final = ("docx", "xlsx", "pptx", "html", "image")
STORE_VERSION: Final = 2


class StoreNewer(Exception):
    """store.ts KnowledgeStoreVersionError: a version this app does not know. Nothing is set aside."""


class NodeRead(Exception):
    """This port cannot read the file as Node would: the route asks Node's own read instead."""


Document = dict[str, object]


@dataclass(frozen=True)
class Stored:
    documents: list[Document]
    off: bool


class Damaged(TypedDict):
    copies: int
    latestAt: str


def bot_file(data_dir: Path, bot_id: str) -> Path:
    if not _BOT_ID.fullmatch(bot_id):
        # Node throws "Invalid bot id" (a 500): its own read answers that.
        raise NodeRead("not a bot id this store has")
    return data_dir / STORE_DIR / f"{bot_id}.json"


def _knowledge_id(value: object) -> bool:
    return isinstance(value, str) and _KNOWLEDGE_ID.fullmatch(value) is not None


def _page(value: object) -> bool:
    """`z.number().int().positive()` in zod 4: finite, a safe integer, above 0."""
    if not is_js_number(value):
        return False
    number = cast(float, value)
    if isinstance(number, float) and not (math.isfinite(number) and number.is_integer()):
        return False
    return 0 < number <= _MAX_SAFE_INTEGER


def _document(value: object) -> Document | None:
    """store.ts documentSchema: the document with its known keys in the schema's order, or None."""
    if not isinstance(value, dict):
        return None
    found = cast(dict[str, object], value)
    document_id, name, passages = found.get("id", UNDEFINED), found.get("name", UNDEFINED), found.get("passages")
    if not _knowledge_id(document_id) or not isinstance(name, str):
        return None
    if not isinstance(passages, list) or not passages:
        return None
    texts = cast(list[object], passages)
    if not all(isinstance(passage, str) for passage in texts):
        return None
    out: Document = {"id": document_id, "name": name, "passages": list(texts)}
    if "text" in found:
        if not isinstance(found["text"], str):
            return None
        out["text"] = found["text"]
    if "pages" in found:
        pages = found["pages"]
        if not isinstance(pages, list) or not all(_page(page) for page in cast(list[object], pages)):
            return None
        out["pages"] = [int(cast(float, page)) for page in cast(list[object], pages)]
    if "revision" in found:
        if not _knowledge_id(found["revision"]):
            return None
        out["revision"] = found["revision"]
    if "kind" in found:
        if found["kind"] not in STORED_KINDS:
            return None
        out["kind"] = found["kind"]
    if "labels" in found:
        labels = found["labels"]
        if not isinstance(labels, list) or len(cast(list[object], labels)) > DOCUMENT_SECTIONS:
            return None
        if not all(isinstance(label, str) for label in cast(list[object], labels)):
            return None
        out["labels"] = list(cast(list[str], labels))
    # The refine: pages and revision together, as many pages as passages, a kind with a revision and a name of that
    # kind, labels with a kind.
    if ("pages" in out) != ("revision" in out):
        return None
    if "pages" in out and len(cast(list[object], out["pages"])) != len(texts):
        return None
    if "kind" in out and ("revision" not in out or document_kind(name) != out["kind"]):
        return None
    if "labels" in out and "kind" not in out:
        return None
    return out


def document_kind(name: str) -> str | None:
    """shared/knowledge-document.ts knowledgeDocumentKind as store.ts reads it: the kind of a name's extension."""
    return DOCUMENT_EXTENSIONS.get(js_lower(node_extname(name)))


def parse_stored(value: object) -> Stored | None:
    """store.ts `stored.safeParse`: the documents and the switch, or None where zod fails."""
    if not isinstance(value, dict):
        return None
    found = cast(dict[str, object], value)
    version = found.get("version", UNDEFINED)
    if not is_js_number(version) or version not in (1, 2):
        return None
    if "off" in found and found["off"] is not True:
        return None
    documents = found.get("documents", UNDEFINED)
    if not isinstance(documents, list) or len(cast(list[object], documents)) > DOCUMENT_MAX:
        return None
    parsed: list[Document] = []
    for document in cast(list[object], documents):
        kept = _document(document)
        if kept is None:
            return None
        parsed.append(kept)
    return Stored(parsed, "off" in found)


def _version(value: object) -> object:
    """`json && typeof json === "object" ? json.version : undefined` for a value JSON.parse gave."""
    return cast(dict[str, object], value).get("version", UNDEFINED) if isinstance(value, dict) else UNDEFINED


def parse_store_text(text: str) -> Stored:
    """store.ts `read` after the file was read: JSON.parse, the version check, the schema. Raises StoreNewer, or
    NodeRead where Node would set the file aside (or where this port's JSON reader stops short of V8's)."""
    value: object
    try:
        value = js_json_loads(text)
    except JsonSyntaxError:
        value = UNDEFINED
    version = _version(value)
    if is_js_number(version) and cast(float, version) > STORE_VERSION:
        raise StoreNewer(f"Knowledge Base format {version} is newer than this app supports")
    stored = parse_stored(value)
    if stored is None:
        raise NodeRead("the file does not parse")
    return stored


_STORES: Final = ParsedFiles(lambda data: parse_store_text(utf8_decode(data, strip_bom=False)), STORES_KEPT_BYTES)


def read_store(data_dir: Path, bot_id: str) -> Stored:
    """The agent's documents and switch, as `list` and `enabled` read them. A missing file is an empty, switched-on
    Knowledge Base. A file is parsed once while it is unchanged (core/filecache.py): what this returns is shared, and
    never changed."""
    bot_file(data_dir, bot_id)
    sweep_kept()
    return read_swept_store(data_dir, bot_id)


def read_swept_store(data_dir: Path, bot_id: str) -> Stored:
    """read_store for a report that has swept the kept parses itself: once for all the stores it reads, not once for
    each, which would look at every kept file as many times as there are agents."""
    path = bot_file(data_dir, bot_id)
    try:
        return _STORES.read(path)
    except FileNotFoundError:
        return Stored([], False)
    except OSError as error:
        # Node answers 503 (and logs it): its own read does.
        raise NodeRead("the file could not be read") from error


def _mtime_ms(path: Path) -> float:
    """fs.statSync(path).mtimeMs: `sec * 1000 + nsec / 1e6` in doubles, as Node computes it."""
    seconds, nanoseconds = divmod(os.stat(path).st_mtime_ns, 1_000_000_000)
    return float(seconds) * 1000.0 + float(nanoseconds) / 1e6


def damaged_copies(data_dir: Path, bot_id: str) -> Damaged | None:
    """store.ts `damaged`, as the view shows it: how many copies were set aside, and the time of the newest by name."""
    bot_file(data_dir, bot_id)
    folder = data_dir / STORE_DIR
    try:
        names = os.listdir(folder)
    except FileNotFoundError:
        return None
    except OSError as error:
        raise NodeRead("the folder could not be read") from error
    prefix = f"{bot_id}.damaged-"
    matching = [name for name in names if name.startswith(prefix)]
    if not matching:
        return None
    try:
        for name in matching:
            name.encode("utf-8")
    except UnicodeEncodeError as error:
        # A name that is not UTF-8: Node reads it with U+FFFD in it, which this port cannot match.
        raise NodeRead("a damaged copy's name is not UTF-8") from error
    matching.sort(key=utf16_key)
    try:
        latest = _mtime_ms(folder / matching[-1])
    except OSError as error:
        raise NodeRead("a damaged copy could not be read") from error
    return {"copies": len(matching), "latestAt": iso_ms(math.trunc(latest))}
