"""Seeded operation sequences test_kb_write_parity.py runs through Node's store and the Python writer, on copies of one
folder after every step. No real data.

Two sets:
- One short sequence (one to three steps) on each of kb_store_corpus.py's 2,128 agents' files, so every kind of file
  the 4a reader met (damaged, newer, nested past Python's JSON reader, a folder where the file should be, copies set
  aside) meets a write first.
- GENERATED sequences of up to MAX_STEPS steps from an empty folder: uploads, PDFs, edits, removals, the switch, the
  damaged copies, an agent's deletion and plain reads, with damage between them.

Names come in families Node's nameKey folds together: trimmed (JS whitespace; and characters Python's `strip` takes
that JavaScript's `trim` does not), NFKC (a ligature, fullwidth letters, a circled digit), format characters (a soft
hyphen, a zero-width joiner, U+180E), case (the Kelvin sign, sigma and final sigma, dotted capital I) and a letter newer
than Python's Unicode 15.1 (U+1C89, Unicode 16), plus lone surrogates, 180 and 181 code points with astral characters,
`..txt`, `.TXT`. Texts: prose, CSV, Markdown tables, unsearchable ones, the same passages with other whitespace,
128 KiB and one byte more in three-byte characters with a lone surrogate at the edge, and refused ones. A step's file
or passages may be named by position ({"pick": k}, {"likePassages": k}, {"likeName": k}), resolved by the test from the
folder at that step, so both runtimes get the same request.

Every special character is written with chr(), so this file holds no escapes a tool could turn into raw characters.
"""

from __future__ import annotations

import hashlib
import json
import random
from dataclasses import dataclass, field
from typing import Any, Final

from .kb_store_corpus import Case, corpus

SEED: Final = 4_2026_11_25_4
GENERATED: Final = 1_000
MAX_STEPS: Final = 40
# Copies set aside long ago: the copies Node and Python set aside now sort after these.
OLD_MS: Final = 1_600_000_000_000
DAMAGE_MTIME_NS: Final = 1_710_000_000_123_456_789

SHY, ZWJ, MVS = chr(0xAD), chr(0x200D), chr(0x180E)
FI, FULL_A, FULL_B, CIRCLED_ONE = chr(0xFB01), chr(0xFF21), chr(0xFF42), chr(0x2460)
KELVIN, SIGMA, FINAL_SIGMA, CAPITAL_SIGMA = chr(0x212A), chr(0x3C3), chr(0x3C2), chr(0x3A3)
DOTTED_I, COMBINING_DOT = chr(0x130), chr(0x307)
# CYRILLIC CAPITAL and SMALL LETTER TJE: Unicode 16.0, so Python 3.13's lower() leaves the capital as it is.
NEW_CAPITAL, NEW_SMALL = chr(0x1C89), chr(0x1C8A)
HIGH, LOW, GRIN, EURO = chr(0xD800), chr(0xDC00), chr(0x1F600), chr(0x20AC)
IDEO_SPACE, BOM, LINE_SEP, NBSP = chr(0x3000), chr(0xFEFF), chr(0x2028), chr(0xA0)
NEL, FILE_SEP, RLO, ZWSP = chr(0x85), chr(0x1C), chr(0x202E), chr(0x200B)
ARABIC = "".join(map(chr, (0x62F, 0x644, 0x64A, 0x644)))
CJK = "".join(map(chr, (0x75C5, 0x9662)))

NAME_FAMILIES: Final[list[list[str]]] = [
    ["file.txt", f"{FI}le.txt", "FILE.txt", f"fi{SHY}le.txt", f"fi{ZWJ}le.txt"],
    ["A1.md", f"{FULL_A}1.md", f"A{CIRCLED_ONE}.md", f"a{CIRCLED_ONE}.MD"],
    ["kelvin.csv", f"{KELVIN}elvin.csv", "KELVIN.csv"],
    [f"{CAPITAL_SIGMA}{CAPITAL_SIGMA}.txt", f"{SIGMA}{SIGMA}.txt", f"{SIGMA}{FINAL_SIGMA}.txt"],
    [f"{DOTTED_I}stanbul.txt", f"i{COMBINING_DOT}stanbul.txt", "istanbul.txt"],
    [f"{NEW_CAPITAL}a.txt", f"{NEW_SMALL}a.txt"],
    ["notes.txt", "  notes.txt ", f"{IDEO_SPACE}notes.txt{BOM}", f"{LINE_SEP}notes.txt{NBSP}", f"{MVS}notes.txt",
     f"{NEL}notes.txt", f"{FILE_SEP}notes.txt", f"notes.txt{NEL}"],
    ["..txt", "a..txt", ".txt", "Report.TXT", "report.txt", "Report.Md", "x.markdown", "data.CSV", "noext", "dot.txt."],
    ["x" * 176 + ".txt", "x" * 177 + ".txt", GRIN * 176 + ".txt", GRIN * 177 + ".txt", "x" * 175 + GRIN + ".txt"],
    [f"lone {HIGH}.txt", f"lone {LOW}.txt", f"pair {HIGH}{LOW}.txt", f"lone {HIGH}.TXT"],
    [f"evil{RLO}txt.md", f"zw{ZWSP}.txt", "slash/name.txt", "back\\slash.txt", ""],
    ["Leave policy v1.txt", "Leave policy v2.txt", "Guide 2024.md", "Guide 2025.md", f"{ARABIC} v1.txt", f"{CJK}.md"],
    [f"{FULL_B}ook.md", "book.md", "Book.MD", "ab.pdf"],
]  # fmt: skip
PDF_NAMES: Final = [
    "Handbook.pdf", "handbook.PDF", f"Hand{SHY}book.pdf", "Guide v1.pdf", "Guide v2.pdf", " spaced.pdf ", "x.txt",
    "..pdf", GRIN * 176 + ".pdf", GRIN * 177 + ".pdf", f"lone {HIGH}.pdf", "book.pdf", f"{IDEO_SPACE}Handbook.pdf",
]  # fmt: skip
# Documents of other kinds, by name: the kind each is sent as is its own, or (for the last two) one it does not have.
DOCUMENT_NAMES: Final = [
    ("Rota.xlsx", "xlsx"), ("rota.XLSX", "xlsx"), ("Notes.docx", "docx"), ("Poster.jpg", "image"), ("Poster.JPEG", "image"),
    ("Slides.pptx", "pptx"), ("Page.htm", "html"), ("Scan.tiff", "image"), ("Handbook.docx", "docx"), (f"Hand{SHY}book.docx", "docx"),
    ("Rota.docx", "xlsx"), ("x.txt", "docx"),
]  # fmt: skip
WORDS: Final = (
    "vacation requests need five days of notice patients fast eight hours before surgery dressings change daily "
    f"{ARABIC} {CJK} caf{chr(0xE9)} {GRIN} {HIGH} {LOW} 2024 v2 dose 5mg ward"
).split(" ")
PDF_BYTES: Final = [b"%PDF-1.4\n" + hashlib.sha256(bytes([index])).digest() * (index + 1) for index in range(5)]


@dataclass
class Step:
    """A write or read made by both runtimes (`action`), or damage done to both folders alike (`damage`); `note` names
    what the step is there to reach, counted with its outcome."""

    action: dict[str, Any] | None = None
    damage: dict[str, Any] | None = None
    note: str | None = None


@dataclass
class Sequence:
    label: str
    bot: str
    steps: list[Step]
    # The agent's files to start from (a kb_store_corpus case), or none.
    case: Case | None = None
    # Another agent's files beside them, whose id the first one's begins: never touched.
    neighbour: bool = False
    # No knowledge-base/ folder at all to start with: the first write makes it.
    fresh: bool = False
    damaged: list[tuple[str, bytes, int]] = field(default_factory=list[tuple[str, bytes, int]])


def _words(rng: random.Random, count: int) -> str:
    return " ".join(rng.choice(WORDS) for _ in range(count))


def _prose(rng: random.Random) -> str:
    paragraphs = []
    for _ in range(rng.randint(1, 4)):
        sentences = [
            _words(rng, rng.randint(1, 18)).capitalize() + rng.choice([".", "!", "?", ""])
            for _ in range(rng.randint(1, 6))
        ]
        paragraphs.append(" ".join(sentences))
    return rng.choice(["\n\n", "\n", "\r\n\r\n"]).join(paragraphs)


def _big(rng: random.Random, extra: int) -> str:
    """128 KiB of UTF-8 plus `extra` bytes: three-byte characters, ASCII to fit, a lone surrogate (3 bytes) at the edge."""
    target = 128 * 1024 + extra - 3
    body = (EURO + " ") * (target // 4)
    body += "a" * (target - len(body.encode("utf-8")))
    return body + HIGH if rng.random() < 0.5 else HIGH + body


def text(rng: random.Random, earlier: list[str]) -> str:
    roll = rng.random()
    if roll < 0.40:
        return _prose(rng)
    if roll < 0.50:
        rows = [",".join(_words(rng, 1) for _ in range(3)) for _ in range(rng.randint(1, 8))]
        return "name,dose,ward\n" + "\n".join(rows)
    if roll < 0.58:
        rows = [f"| {_words(rng, 2)} | {_words(rng, 1)} |" for _ in range(rng.randint(0, 6))]
        return "Intro line.\n\n| a | b |\n|---|---|\n" + "\n".join(rows) + "\n\nAfter."
    if roll < 0.64:
        return rng.choice(["!!! --- ???", f"{GRIN}{GRIN}", ". . .", chr(0x2022) * 6, " \n\t "])
    if roll < 0.74 and earlier:
        # The same passages with other whitespace: same-content, but another id.
        before = rng.choice(earlier)
        return before.replace(" ", rng.choice(["  ", " \t", f"{NBSP}"]), rng.randint(1, 3)) + rng.choice(
            ["\n", "  ", ""]
        )
    if roll < 0.78 and earlier:
        return rng.choice(earlier)
    if roll < 0.81:
        return _big(rng, rng.choice([0, 0, 1]))
    if roll < 0.86:
        return rng.choice(["", "nul \0 inside", f"bad {chr(0xFFFD)} char", _words(rng, 3) + f" {HIGH}{LOW} {LOW}"])
    return _words(rng, rng.randint(1, 60))


def _name(rng: random.Random) -> str:
    return rng.choice(rng.choice(NAME_FAMILIES))


def _target(rng: random.Random) -> object:
    roll = rng.random()
    if roll < 0.85:
        return {"pick": rng.randint(0, 40)}
    if roll < 0.95:
        return "0" * 64
    return "NOT-AN-ID"


def _upload(rng: random.Random, earlier: list[str]) -> dict[str, Any]:
    body: dict[str, Any] = {"name": _name(rng), "text": text(rng, earlier)}
    earlier.append(body["text"])
    roll = rng.random()
    if roll < 0.25:
        body["replaces"] = _target(rng)
    elif roll < 0.27:
        body["extra"] = 1
    elif roll < 0.29:
        body["name"] = {"likeName": rng.randint(0, 40), "variant": rng.choice(["same", "spaced", "upper", "full"])}
    elif roll < 0.31:
        del body["text"]
    elif roll < 0.33:
        body["name"] = 7
    elif roll < 0.43:
        # A file's own name and text again: unchanged, or the same content under another name.
        pick = rng.randint(0, 40)
        variant = rng.choice(["same", "same", "spaced", "ext"])
        body = {
            "name": {"likeName": pick, "variant": variant},
            "text": {"likeText": pick if rng.random() < 0.7 else pick + 1},
        }
    return {"kind": "add", "body": body}


def _pdf(rng: random.Random) -> dict[str, Any]:
    action: dict[str, Any] = {
        "kind": "addPdf",
        "name": rng.choice(PDF_NAMES),
        "bytes": rng.choice(range(len(PDF_BYTES))),
    }
    roll = rng.random()
    if roll < 0.15:
        action["passages"] = {"likePassages": rng.randint(0, 40)}
        action["pages"] = None
    elif roll < 0.22:
        action["passages"], action["pages"] = [], []
    else:
        passages = [_words(rng, rng.randint(1, 25)) for _ in range(rng.randint(1, 5))]
        action["passages"] = passages
        action["pages"] = sorted(rng.randint(1, 200) for _ in passages)
        if rng.random() < 0.08:
            action["pages"] = action["pages"][:-1]
    if rng.random() < 0.25:
        action["replaces"] = _target(rng)
    if rng.random() < 0.4:
        # Another kind of document: its original kept by its extension, a workbook's sheets labelled.
        action["kind"] = "addDocument"
        action["name"], action["docKind"] = rng.choice(DOCUMENT_NAMES)
        if action["docKind"] == "xlsx" and rng.random() < 0.6:
            action["labels"] = [
                rng.choice(["", "March", GRIN * 3, f"{ARABIC} {HIGH}"]) for _ in range(rng.randint(1, 6))
            ]
    return action


def _edit(rng: random.Random, earlier: list[str]) -> dict[str, Any]:
    roll = rng.random()
    body: dict[str, Any]
    if roll < 0.35:
        body = {
            "name": _name(rng)
            if rng.random() < 0.7
            else rng.choice([*PDF_NAMES, *(name for name, _ in DOCUMENT_NAMES)])
        }
    elif roll < 0.60:
        body = {"text": text(rng, earlier)}
    elif roll < 0.80:
        body = {"name": _name(rng), "text": text(rng, earlier)}
    elif roll < 0.88:
        body = {
            "name": {"likeName": rng.randint(0, 40), "variant": rng.choice(["same", "spaced", "upper", "ext", "full"])}
        }
    elif roll < 0.94:
        # Another file's text (the same content), or this one's (unchanged).
        body = {"text": {"likeText": rng.randint(0, 40)}}
    else:
        body = rng.choice([{}, {"name": "bad/one.txt"}, {"text": ""}, {"extra": True}, {"name": None}])
    return {"kind": "edit", "id": _target(rng), "body": body}


def _valid_store(rng: random.Random, count: int, *, off: bool = False, extra: bool = False) -> dict[str, Any]:
    documents: list[dict[str, Any]] = []
    for _ in range(count):
        passages = [_words(rng, rng.randint(1, 12)) for _ in range(rng.randint(1, 4))]
        document: dict[str, Any] = {
            "id": hashlib.sha256(str(rng.random()).encode()).hexdigest(),
            "name": _name(rng) or "x.txt",
            "passages": passages,
        }
        roll = rng.random()
        if roll < 0.5:
            document["text"] = "\n\n".join(passages)
        elif roll < 0.8:
            document["pages"] = [rng.randint(1, 9) for _ in passages]
            document["revision"] = hashlib.sha256(rng.choice(PDF_BYTES)).hexdigest()
            if rng.random() < 0.3:
                document["name"], document["kind"], document["labels"] = "Rota.xlsx", "xlsx", ["March", "", "April"]
        if extra:
            document["uploadedAt"] = 1
        documents.append(document)
    store: dict[str, Any] = {"version": 1}
    if off:
        store["off"] = True
    store["documents"] = documents
    if extra:
        store["savedBy"] = "older"
    return store


def _json(value: object) -> bytes:
    """Compact JSON with every non-ASCII character escaped (a lone surrogate has no UTF-8)."""
    return json.dumps(value, separators=(",", ":")).encode("ascii")


def _damage(rng: random.Random, bot: str) -> dict[str, Any]:
    kinds = [
        "garbage", "bom", "bad-utf8", "too-many", "refine", "unknown-keys", "version-2", "nested", "folder", "mode-0",
        "off-damaged", "valid-off", "valid", "pdf-junk", "pdfs-file", "lock", "unlock", "repair", "old-copy",
        "unlock", "repair", "full", "pdfs-link",
    ]  # fmt: skip
    kind = rng.choice(kinds)
    damage: dict[str, Any] = {"kind": kind}
    if kind == "garbage":
        damage["content"] = rng.choice([b"not json {", b"", b"   ", b"[]", b"null", b'{"version":1,"documents":[{]}'])
    elif kind == "bom":
        damage["content"] = b"\xef\xbb\xbf" + _json(_valid_store(rng, rng.randint(0, 3)))
    elif kind == "bad-utf8":
        damage["content"] = _json(_valid_store(rng, rng.randint(1, 3))).replace(b'"name":"', b'"name":"\xff\xfe', 1)
    elif kind == "too-many":
        damage["content"] = _json(_valid_store(rng, 33))
    elif kind == "refine":
        store = _valid_store(rng, rng.randint(1, 3))
        store["documents"][0]["pages"] = [1]
        store["documents"][0].pop("revision", None)
        damage["content"] = _json(store)
    elif kind == "unknown-keys":
        damage["content"] = _json(_valid_store(rng, rng.randint(1, 5), extra=True))
    elif kind == "version-2":
        damage["content"] = _json({"version": rng.choice([2, 3, 1.5, 10]), "documents": []})
    elif kind == "nested":
        deep = "[" * 12_000 + "]" * 12_000
        damage["content"] = _json(_valid_store(rng, rng.randint(1, 3))).replace(
            b'"version":1', b'"deep":' + deep.encode() + b',"version":1', 1
        )
    elif kind == "off-damaged":
        store = _valid_store(rng, 2, off=True)
        store["documents"][1]["id"] = "NOT-HEX"
        damage["content"] = _json(store)
    elif kind == "full":
        damage["content"] = _json(_valid_store(rng, rng.choice([31, 32, 32]), off=rng.random() < 0.2))
    elif kind in ("valid-off", "valid"):
        damage["content"] = _json(
            _valid_store(rng, rng.randint(0, 32 if rng.random() < 0.1 else 6), off=kind == "valid-off")
        )
    elif kind == "pdf-junk":
        # No name that is not UTF-8: APFS refuses one (EILSEQ).
        damage["entry"] = rng.choice(
            ["junk.bin", "a" * 64 + ".pdf", "x.pdf.123.0e6f.tmp", "sub/", f"caf{chr(0xE9)} junk.pdf", ".hidden"]
        )
        damage["revision"] = rng.random() < 0.3
    elif kind == "old-copy":
        at = OLD_MS + rng.randint(0, 10**11)
        damage["name"] = f"{bot}.damaged-{at:015d}-{rng.getrandbits(32):08x}.json"
    return damage


def _step(rng: random.Random, bot: str, earlier: list[str]) -> Step:
    roll = rng.random()
    if roll < 0.32:
        return Step(action=_upload(rng, earlier))
    if roll < 0.44:
        return Step(action=_pdf(rng))
    if roll < 0.58:
        return Step(action=_edit(rng, earlier))
    if roll < 0.65:
        return Step(action={"kind": "remove", "id": _target(rng)})
    if roll < 0.71:
        body = rng.choice(
            [{"enabled": True}, {"enabled": False}, {"enabled": False}, {"enabled": "yes"}, {"enabled": True, "x": 1}]
        )
        return Step(action={"kind": "enabled", "body": body})
    if roll < 0.74:
        return Step(action={"kind": "clearDamaged"})
    if roll < 0.755:
        return Step(action={"kind": "deleteForBot"})
    if roll < 0.78:
        return Step(action={"kind": "sameName", "name": _name(rng)})
    if roll < 0.81:
        return Step(action={"kind": "list"})
    return Step(damage=_damage(rng, bot))


def sequences() -> list[Sequence]:
    rng = random.Random(SEED)
    out: list[Sequence] = []
    for index, case in enumerate(corpus()):
        earlier: list[str] = []
        # The first step meets the corpus file: a write (or a read) of any kind.
        steps = [Step(action=rng.choice([_upload(rng, earlier), _pdf(rng), _edit(rng, earlier), {"kind": "remove", "id": {"pick": 0}},
                                         {"kind": "enabled", "body": {"enabled": rng.random() < 0.5}}, {"kind": "list"},
                                         {"kind": "clearDamaged"}, {"kind": "deleteForBot"}, {"kind": "sameName", "name": _name(rng)}]))]  # fmt: skip
        steps += [_step(rng, case.bot, earlier) for _ in range(rng.randint(0, 2))]
        out.append(Sequence(f"c{index:05d}", case.bot, steps, case=case))
    for index in range(GENERATED):
        bot = rng.choice(["ward", "ward_2", "w-9"])
        earlier = []
        length = rng.randint(1, MAX_STEPS) if rng.random() < 0.3 else rng.randint(1, 14)
        steps = [_step(rng, bot, earlier) for _ in range(length)]
        if rng.random() < 0.15:
            # The first write makes knowledge-base/: often a PDF, which makes its own folder inside it too.
            steps.insert(0, Step(action=_pdf(rng) if rng.random() < 0.6 else _upload(rng, earlier)))
            out.append(Sequence(f"g{index:05d}", bot, steps, fresh=True))
            continue
        damaged = [
            (f"{bot}.damaged-{OLD_MS + k:015d}-0000abc{k}.json", b"{ torn", DAMAGE_MTIME_NS)
            for k in range(rng.choice([0, 0, 1, 3, 5]))
        ]
        out.append(Sequence(f"g{index:05d}", bot, steps, neighbour=rng.random() < 0.5, damaged=damaged))
    return out


def copies_in_utf16_order() -> list[Sequence]:
    """Copies set aside whose names sort one way by UTF-16 units (JavaScript's sort) and another by code points: setting
    one more aside keeps the newest three by UTF-16 units, and the copies are cleared and deleted all the same."""
    names = [f"ward.damaged-{tail}.json" for tail in (GRIN, chr(0xE000), chr(0xF000), chr(0xFFFD))]
    aside = [Step(damage={"kind": "old-copy", "name": name}) for name in names]
    torn = Step(damage={"kind": "garbage", "content": b"not json {"})
    return [
        Sequence("utf16-set-aside", "ward", [*aside, torn, Step(action={"kind": "list"})]),
        Sequence("utf16-twice", "ward", [*aside, torn, Step(action={"kind": "list"}), torn,
                                         Step(action={"kind": "add", "body": {"name": "a.txt", "text": "A text."}})]),
        Sequence("utf16-cleared", "ward", [*aside, Step(action={"kind": "clearDamaged"})]),
        Sequence("utf16-deleted", "ward", [*aside, Step(action={"kind": "deleteForBot"})]),
    ]  # fmt: skip


def _itself(action: dict[str, Any]) -> Step:
    return Step(action=action, note="itself")


def _upload_of(name: object, text: object, **more: object) -> dict[str, Any]:
    return {"kind": "add", "body": {"name": name, "text": text, **more}}


def _pdf_of(name: object, data: int, passages: list[str] | dict[str, int], **more: object) -> dict[str, Any]:
    pages = None if isinstance(passages, dict) else list(range(1, len(passages) + 1))
    return {"kind": "addPdf", "name": name, "bytes": data, "passages": passages, "pages": pages, **more}


def replaced_by_itself() -> list[Sequence]:
    """Uploads and PDFs that replace the very file they are (the same name, or the same file again): unchanged when it
    is the same file, and otherwise compared with every file but the one replaced (same name, same content, full),
    the original of a PDF kept while the file replaced still names it."""
    first, own = {"pick": 0}, {"likeName": 0, "variant": "same"}
    full = _json(_valid_store(random.Random(SEED), 32))
    uploads = [
        Step(action=_upload_of("notes.txt", "Wash hands before every dressing.")),
        _itself(_upload_of("notes.txt", "Wash hands before every dressing.", replaces=first)),
        _itself(_upload_of({"likeName": 0, "variant": "spaced"}, {"likeText": 0}, replaces=first)),
        _itself(_upload_of("notes.txt", "Wash hands before and after every dressing.", replaces=first)),
        _itself(_upload_of("NOTES.txt", "Gloves on, then wash hands.", replaces=first)),
        Step(action=_upload_of("other.txt", "Change the dressing daily.")),
        _itself(_upload_of("notes.txt", {"likeText": 0}, replaces=first)),
        _itself(_upload_of({"likeName": 1, "variant": "upper"}, "Change the dressing twice a day.", replaces={"pick": 1})),
        Step(damage={"kind": "full", "content": full}),
        _itself(_upload_of({"likeName": 5, "variant": "same"}, "A new version of the sixth file.", replaces={"pick": 5})),
        Step(action=_upload_of("one too many.txt", "Not stored: the Knowledge Base is full.")),
        _itself(_upload_of({"likeName": 31, "variant": "same"}, "The last file again.", replaces={"pick": 31})),
    ]  # fmt: skip
    pdfs = [
        Step(action=_pdf_of("Handbook.pdf", 0, ["Wash hands."])),
        _itself(_pdf_of("Handbook.pdf", 0, ["Wash hands."], replaces=first)),
        _itself(_pdf_of(own, 0, ["Other passages, the same bytes."], replaces=first)),
        _itself(_pdf_of("Handbook.pdf", 1, ["Wash hands twice."], replaces=first)),
        _itself(_pdf_of("handbook.PDF", 1, {"likePassages": 0}, replaces=first)),
        Step(damage={"kind": "lock"}),
        _itself(_pdf_of("Guide v1.pdf", 1, ["The guide."], replaces=first)),
        Step(damage={"kind": "unlock"}),
        _itself(_pdf_of("Guide v1.pdf", 2, ["The guide."], replaces=first)),
        Step(action=_pdf_of("book.pdf", 3, ["A book."])),
        _itself(_pdf_of({"likeName": 1, "variant": "same"}, 3, ["A book, again."], replaces={"pick": 1})),
        Step(damage={"kind": "full", "content": full}),
        _itself(_pdf_of("Handbook.pdf", 4, ["Replaces the first of 32."], replaces=first)),
        Step(action=_pdf_of("book.pdf", 4, ["Not stored: full."])),
    ]  # fmt: skip
    return [
        Sequence("itself-uploads", "ward", uploads),
        Sequence("itself-pdfs", "ward", pdfs),
        Sequence("itself-pdfs-fresh", "w-9", pdfs[:5], fresh=True),
    ]
