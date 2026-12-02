"""The synthetic, seeded Knowledge Base folders test_kb_store_parity.py gives Node's store and the Python reader. No
real data.

Each case is one agent's `<bot>.json` (raw bytes, so a file can be anything), the copies already set aside beside it,
and the file's modification time (a damaged file keeps it when Node sets it aside, so the view's `latestAt` is fixed).
- Files Node reads: 0 to 32 documents of text (with their text, or legacy ones without), PDFs (pages and a revision),
  documents of other kinds (a kind its name's extension has, a workbook's labels), at version 1 or 2,
  names with editions ("v1", "2024", "rev 3") so files supersede one another, other scripts, astral characters, lone
  surrogates written as escapes, unknown keys at both levels, keys in any order, duplicate and `__proto__` keys, `off`,
  pages as `2.0`, `1e2` and the largest safe integer, compact and indented JSON, raw and escaped non-ASCII, invalid
  UTF-8 inside a string (U+FFFD in a name or text) and a version written `1.0`.
- Files Node sets aside or refuses: a BOM, invalid UTF-8 outside a string, CESU-8 surrogates, truncated JSON, NaN,
  trailing commas, a raw control character, `01`, empty and whitespace-only files, JSON that is not an object; version
  3, 1.5, 0, "1", true, null, 1e400 or none; `off` false, null, 1 or "true"; no documents, 33 of them, or documents
  that are not objects; ids in capitals, too short or long, or numbers; names, passages, texts, pages and revisions of
  the wrong type; empty passages; pages without a revision and the reverse; a page per passage missing; pages of 0,
  -1, 1.5, 2^53, "1", true or null.
- Files the Python reader cannot read but Node can: JSON nested 30,000 deep (past Python's reader), in an unknown key.
- A folder where the file should be (Node answers 503), and agents with no file but copies set aside.
- Copies set aside: none, or one to five, with names Node made and odd ones (`.damaged-` alone, a letter, non-ASCII).
"""

from __future__ import annotations

import hashlib
import json
import random
from dataclasses import dataclass, field
from typing import Any, Final

SEED: Final = 4_2026_11_25
VALID_CASES: Final = 1_000
MUTATED_CASES: Final = 1_100
# Copies set aside long ago: Node's own new copies are named for now, which sorts after these.
OLD_MS: Final = 1_600_000_000_000
FILE_MTIME_NS: Final = 1_700_000_000_123_456_789

NAMES: Final = [
    "Leave policy v1.txt", "Leave policy v2.txt", "Leave policy v2.1.md", "Guide 2024.md", "Guide 2025.md",
    "Fees rev 3.csv", "Fees revision 4.csv", "Handbook.pdf", "Ward guide.md", "notes.txt", "doses.csv",
    "\u062f\u0644\u064a\u0644 \u0627\u0644\u0645\u0631\u064a\u0636 v1.txt", "\u0434\u043e\u043a\u0443\u043c\u0435\u043d\u0442 2023.md",
    "\u75c5\u9662\u306e\u6848\u5185.txt", "Caf\u00e9 menu.txt", "emoji \U0001f600 v3.md", "lone \ud800 surrogate.txt",
    "low \udc00 v2.txt", "pair \U0001f600 2026.md", "Version 5 policy.md", "policy version 6.md", "x" * 180 + ".txt",
    "Long.txt", "VACATION v9.TXT", "\u017fpecial v2.txt",
]  # fmt: skip
# A document of another kind than PDF: its name and the kind its extension gives.
KIND_NAMES: Final = [
    ("Rota 2024.xlsx", "xlsx"), ("Rota 2025.XLSX", "xlsx"), ("Induction v1.pptx", "pptx"), ("Guide.docx", "docx"),
    ("Visiting.htm", "html"), ("Poster.JPEG", "image"), ("Scan v2.tif", "image"),
]  # fmt: skip
WORDS: Final = (  # noqa: SIM905
    "vacation requests need five days of notice patients fast eight hours before surgery dressings change daily "
    "\u0627\u0644\u0645\u0631\u064a\u0636 \u064a\u062d\u062a\u0627\u062c \u0645\u0648\u0639\u062f \u75c5\u9662 "
    "\u00e9t\u00e9 \u00fcber \U0001f600 \ud800 \udfff 2024 v2"
).split(" ")


@dataclass
class Case:
    bot: str
    kind: str
    # None: a folder where the file should be; b"": no file at all when `missing`.
    content: bytes | None
    missing: bool = False
    damaged: list[tuple[str, bytes, int]] = field(default_factory=list[tuple[str, bytes, int]])


def _hex(rng: random.Random) -> str:
    return hashlib.sha256(str(rng.random()).encode()).hexdigest()


def _text(rng: random.Random, words: int) -> str:
    return " ".join(rng.choice(WORDS) for _ in range(words))


def _document(rng: random.Random) -> dict[str, Any]:
    kind = rng.random()
    passages = [_text(rng, rng.randint(1, 30)) for _ in range(rng.randint(1, 6))]
    document: dict[str, Any] = {"id": _hex(rng), "name": rng.choice(NAMES), "passages": passages}
    if kind < 0.55:
        document["text"] = "\n\n".join(passages)
    elif kind < 0.8:
        document["pages"] = [rng.randint(1, 40) for _ in passages]
        document["revision"] = _hex(rng)
        if rng.random() < 0.4:
            document["name"], document["kind"] = rng.choice(KIND_NAMES)
            if document["kind"] == "xlsx" and rng.random() < 0.7:
                document["labels"] = [rng.choice(["", "March", "\u0634\u0647\u0631", "\U0001f600"]) for _ in range(3)]
    if rng.random() < 0.15:
        document[rng.choice(["extra", "owner", "uploadedAt", "pagesCount"])] = rng.choice([1, "x", None, [1], {"a": 1}])
    if rng.random() < 0.3:
        keys = list(document)
        rng.shuffle(keys)
        document = {key: document[key] for key in keys}
    return document


def _store(rng: random.Random, count: int | None = None) -> dict[str, Any]:
    documents = [_document(rng) for _ in range(rng.randint(0, 12) if count is None else count)]
    store: dict[str, Any] = {
        "version": 2 if any("kind" in document for document in documents) and rng.random() < 0.9 else 1
    }
    if rng.random() < 0.2:
        store["off"] = True
    store["documents"] = documents
    if rng.random() < 0.1:
        store["savedBy"] = "an older app"
    return store


def _dump(rng: random.Random, value: object) -> bytes:
    """JSON as Node or a person might write it: compact or indented, non-ASCII raw or escaped (a lone surrogate is
    always escaped: it has no UTF-8)."""
    indent = rng.choice([None, None, 2, "\t"])
    text = json.dumps(value, ensure_ascii=True, indent=indent, separators=(",", ":") if indent is None else None)
    if rng.random() < 0.5:
        # Raw UTF-8 for everything but lone surrogates.
        text = json.dumps(value, ensure_ascii=False, indent=indent, separators=(",", ":") if indent is None else None)
        text = "".join(f"\\u{ord(char):04x}" if 0xD800 <= ord(char) <= 0xDFFF else char for char in text)
    return text.encode("utf-8")


def _damaged(rng: random.Random, bot: str) -> list[tuple[str, bytes, int]]:
    if rng.random() < 0.65:
        return []
    copies: list[tuple[str, bytes, int]] = []
    for index in range(rng.randint(1, 5)):
        at = OLD_MS + rng.randint(0, 10**11)
        name = f"{bot}.damaged-{at:015d}-{rng.getrandbits(32):08x}.json"
        if rng.random() < 0.1:
            name = rng.choice([f"{bot}.damaged-", f"{bot}.damaged-x.json", f"{bot}.damaged-\u00e9{index}.json"])
        copies.append((name, b"{ torn", FILE_MTIME_NS - rng.randint(0, 10**15)))
    return copies


def _mutations(rng: random.Random) -> list[tuple[str, bytes]]:
    """(kind, file bytes) for files Node sets aside, refuses or reads in a way worth checking."""
    base = _store(rng, rng.randint(1, 4))
    doc = base["documents"][0]
    # Compact, so the byte-level edits below find what they replace.
    raw = json.dumps(base, separators=(",", ":")).encode()

    def with_store(**changes: Any) -> bytes:
        return _dump(rng, {**base, **changes})

    def with_doc(**changes: Any) -> bytes:
        return _dump(rng, {**base, "documents": [{**doc, **changes}, *base["documents"][1:]]})

    def without(key: str) -> bytes:
        return _dump(rng, {**base, "documents": [{k: v for k, v in doc.items() if k != key}, *base["documents"][1:]]})

    pdf = {k: v for k, v in doc.items() if k != "text"} | {"pages": [1] * len(doc["passages"]), "revision": _hex(rng)}
    sheet = pdf | {"name": "Rota.xlsx", "kind": "xlsx", "labels": ["March"]}
    cut = rng.randint(1, max(1, len(raw) - 1))
    at = raw.index(b'"name":') + 8 if b'"name":' in raw else 1
    nested = "[" * 30_000 + "]" * 30_000
    options: list[tuple[str, bytes]] = [
        ("bom", b"\xef\xbb\xbf" + raw),
        (
            "invalid-utf8-in-string",
            raw[:at]
            + rng.choice(
                [b"\xff", b"\xc3", b"\xe2\x82", b"\xf0\x9f\x98", b"\x80\x80", b"\xc0\xaf", b"\xf4\x90\x80\x80"]
            )
            + raw[at:],
        ),
        ("invalid-utf8-outside", raw[:1] + b"\xff" + raw[1:]),
        ("cesu8-surrogate", raw[:at] + b"\xed\xa0\x80\xed\xb0\x80" + raw[at:]),
        ("truncated", raw[:cut]),
        ("nan", raw.replace(b'"version":1', b'"version":NaN', 1)),
        ("trailing-comma", raw[:-1] + b",}"),
        ("control-char", raw[:at] + b"\x01" + raw[at:]),
        ("leading-zero", raw.replace(b'"version":1', b'"version":01', 1)),
        ("empty", b""),
        ("whitespace", b" \n\t "),
        ("not-object", rng.choice([b"null", b"[]", b"1", b'"x"', b"true", b'[{"version":1,"documents":[]}]'])),
        ("version-3", with_store(version=3)),
        ("version-1.5", with_store(version=1.5)),
        ("version-0", with_store(version=0)),
        ("version-string", with_store(version="1")),
        ("version-true", with_store(version=True)),
        ("version-null", with_store(version=None)),
        ("version-1e400", raw.replace(b'"version":1', b'"version":1e400', 1)),
        ("version-1.0", raw.replace(b'"version":1', b'"version":1.0', 1)),
        ("version-missing", _dump(rng, {k: v for k, v in base.items() if k != "version"})),
        ("version-duplicate-newer", raw.replace(b'"version":1', b'"version":1,"version":3', 1)),
        ("version-duplicate-older", raw.replace(b'"version":1', b'"version":3,"version":1', 1)),
        ("off-false", with_store(off=False)),
        ("off-null", with_store(off=None)),
        ("off-1", with_store(off=1)),
        ("off-string", with_store(off="true")),
        ("off-true", with_store(off=True)),
        ("documents-missing", _dump(rng, {"version": 1})),
        ("documents-null", with_store(documents=None)),
        ("documents-object", with_store(documents={})),
        ("documents-33", _dump(rng, {"version": 1, "documents": [_document(rng) for _ in range(33)]})),
        ("documents-32", _dump(rng, {"version": 1, "documents": [_document(rng) for _ in range(32)]})),
        ("document-not-object", with_store(documents=[rng.choice([None, [], "x", 1])])),
        ("id-capitals", with_doc(id=doc["id"].upper())),
        ("id-63", with_doc(id=doc["id"][:63])),
        ("id-65", with_doc(id=doc["id"] + "a")),
        ("id-number", with_doc(id=12)),
        ("id-missing", without("id")),
        ("name-number", with_doc(name=5)),
        ("name-null", with_doc(name=None)),
        ("name-missing", without("name")),
        ("passages-empty", with_doc(passages=[])),
        ("passages-number", with_doc(passages=[1])),
        ("passages-string", with_doc(passages="x")),
        ("passages-missing", without("passages")),
        ("text-null", with_doc(text=None)),
        ("text-number", with_doc(text=1)),
        ("legacy-no-text", without("text")),
        ("pages-no-revision", _dump(rng, {**base, "documents": [{k: v for k, v in pdf.items() if k != "revision"}]})),
        ("revision-no-pages", _dump(rng, {**base, "documents": [{k: v for k, v in pdf.items() if k != "pages"}]})),
        ("pages-short", _dump(rng, {**base, "documents": [{**pdf, "pages": pdf["pages"][:-1] or []}]})),
        ("pages-long", _dump(rng, {**base, "documents": [{**pdf, "pages": [*pdf["pages"], 2]}]})),
        ("pdf", _dump(rng, {**base, "documents": [pdf]})),
        ("revision-capitals", _dump(rng, {**base, "documents": [{**pdf, "revision": pdf["revision"].upper()}]})),
        ("kind", _dump(rng, {**base, "version": 2, "documents": [{**sheet}]})),
        ("kind-version-1", _dump(rng, {**base, "documents": [{**sheet}]})),
        ("kind-version-3", _dump(rng, {**base, "version": 3, "documents": [{**sheet}]})),
        ("version-10", _dump(rng, {**base, "version": 10})),
        ("kind-pdf", _dump(rng, {**base, "version": 2, "documents": [{**pdf, "kind": "pdf"}]})),
        ("kind-unknown", _dump(rng, {**base, "version": 2, "documents": [{**sheet, "kind": "doc"}]})),
        ("kind-other-extension", _dump(rng, {**base, "version": 2, "documents": [{**sheet, "kind": "docx"}]})),
        ("kind-no-extension", _dump(rng, {**base, "version": 2, "documents": [{**sheet, "name": "Rota"}]})),
        (
            "kind-proto-extension",
            _dump(rng, {**base, "version": 2, "documents": [{**sheet, "name": "Rota.__proto__"}]}),
        ),
        (
            "kind-no-revision",
            _dump(
                rng,
                {
                    **base,
                    "version": 2,
                    "documents": [{k: v for k, v in sheet.items() if k not in ("pages", "revision")}],
                },
            ),
        ),
        ("kind-text", _dump(rng, {**base, "version": 2, "documents": [{**doc, "name": "Rota.xlsx", "kind": "xlsx"}]})),
        ("labels-no-kind", _dump(rng, {**base, "documents": [{**pdf, "labels": ["One"]}]})),
        ("labels-201", _dump(rng, {**base, "version": 2, "documents": [{**sheet, "labels": [""] * 201}]})),
        ("labels-200", _dump(rng, {**base, "version": 2, "documents": [{**sheet, "labels": ["a"] * 200}]})),
        ("labels-number", _dump(rng, {**base, "version": 2, "documents": [{**sheet, "labels": [1]}]})),
        ("labels-string", _dump(rng, {**base, "version": 2, "documents": [{**sheet, "labels": "March"}]})),
        ("version-2-text", _dump(rng, {**base, "version": 2})),
    ]
    page_values: list[tuple[str, bytes]] = [
        ("page-0", b"0"), ("page-negative", b"-1"), ("page-half", b"1.5"), ("page-2.0", b"2.0"), ("page-1e2", b"1e2"),
        ("page-max-safe", b"9007199254740991"), ("page-2^53", b"9007199254740992"), ("page-string", b'"1"'),
        ("page-true", b"true"), ("page-null", b"null"), ("page-1e400", b"1e400"), ("page-negative-zero", b"-0"),
        ("page-0.0", b"0.0"), ("page-max-safe-float", b"9007199254740991.0"),
    ]  # fmt: skip
    single = {**base, "documents": [{**pdf, "passages": pdf["passages"][:1], "pages": [7]}]}
    page_raw = json.dumps(single, separators=(",", ":")).encode()
    for kind, value in page_values:
        options.append((kind, page_raw.replace(b'"pages":[7]', b'"pages":[' + value + b"]", 1)))
    options += [
        ("unknown-keys", _dump(rng, {**base, "x": 1, "documents": [{**doc, "y": [1, 2]}, *base["documents"][1:]]})),
        (
            "proto-keys",
            raw.replace(b'"version":1', b'"__proto__":{"off":true},"version":1', 1).replace(
                b'"id":', b'"__proto__":{"text":"t"},"id":', 1
            ),
        ),
        ("deep-nesting", raw.replace(b'"version":1', b'"deep":' + nested.encode() + b',"version":1', 1)),
        ("escapes", raw.replace(b'"name":"', b'"name":"\\/\\u00E9\\uD83D\\uDE00\\ud800\\b\\f', 1)),
        ("lone-surrogates", with_doc(name="a\ud800b", passages=["\udfff end", "\ud83d"], text="\udc00")),
    ]
    return options


def corpus() -> list[Case]:
    rng = random.Random(SEED)
    cases: list[Case] = []

    def bot() -> str:
        return f"b{len(cases):05d}" + rng.choice(["", "-x", "_y", "-Z9"])

    for _ in range(VALID_CASES):
        name = bot()
        cases.append(Case(name, "valid", _dump(rng, _store(rng)), damaged=_damaged(rng, name)))
    while len(cases) < VALID_CASES + MUTATED_CASES:
        for kind, content in _mutations(rng):
            name = bot()
            cases.append(Case(name, kind, content, damaged=_damaged(rng, name)))
    for _ in range(6):
        name = bot()
        cases.append(Case(name, "folder", None, damaged=_damaged(rng, name)))
    for _ in range(12):
        name = bot()
        cases.append(
            Case(
                name,
                "missing",
                b"",
                missing=True,
                damaged=_damaged(rng, name) or [(f"{name}.damaged-{OLD_MS:015d}-0000abcd.json", b"x", FILE_MTIME_NS)],
            )
        )
    return cases
