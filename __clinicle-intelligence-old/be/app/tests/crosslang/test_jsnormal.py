"""The selected core/jsnormaltable*.py is Node's own (tests/fixtures/gen-jsnormal.mjs); core/jsnormal.py normalises
as Node's own normalize("NFD") and normalize("NFC") do (jsnormal_driver.ts): every code point from U+0000 to U+10FFFF,
lone surrogates among them, and seeded random texts of letters, combining characters of many classes, every pair that
composes (also with a mark between its halves), Hangul jamo and syllables, characters newer than Python's Unicode
tables, characters outside the BMP and lone surrogates, with terms()'s fold (NFD, marks removed, NFC)."""

from __future__ import annotations

import json
import random
import subprocess
import tempfile
import unicodedata
from pathlib import Path
from typing import Final, cast

import pytest

from clinicle_app.core import jsnormal, jsregex
from clinicle_app.core.jscompat import merge_surrogate_pairs
from clinicle_app.core.nodetables import jsnormaltable

from ..contract.launcher import node_24

pytestmark = pytest.mark.crosslang

APP: Final = Path(__file__).resolve().parents[2]
GENERATOR: Final = APP / "tests" / "fixtures" / "gen-jsnormal.mjs"
TABLES: Final = Path(str(jsnormaltable.__file__))
DRIVER: Final = Path(__file__).with_name("jsnormal_driver.ts")
RANDOM_TEXTS: Final = 20_000
MARKS: Final = jsregex.js_regex(r"\p{M}", "gu")
# Characters that decompose since Unicode 15.1 (Vithkuqi, Tulu-Tigalari, Gurung Khema, Kirat Rai): Python's own tables
# leave them as they are.
NEWER: Final = [0x105C9, 0x105E4, 0x11383, 0x11385, 0x1138E, 0x11391, 0x113C5, 0x113C7, 0x113C8,
                *range(0x16121, 0x16129), 0x16D68, 0x16D69, 0x16D6A]  # fmt: skip
MARK_POOL: Final = [0x300, 0x301, 0x308, 0x316, 0x323, 0x327, 0x328, 0x334, 0x345, 0x5B0, 0x591, 0x93C, 0x94D, 0x3099,
                    0x309A, 0xF71, 0xF72, 0xF74, 0x653, 0x654, 0x655, 0x1D167, 0xE48]  # fmt: skip
LETTER_POOL: Final = [0x61, 0x41, 0x65, 0x45, 0x6F, 0x4F, 0x75, 0x55, 0x63, 0x43, 0x73, 0x53, 0x6E, 0x20, 0xC5, 0xC7,
                      0x1E08, 0x212B, 0x2126, 0x1F00, 0x3B1, 0x304B, 0x30AB, 0x627, 0x648, 0x64A, 0x622, 0x624, 0x626,
                      0xB47, 0xB3E, 0xB4B, 0xCC6, 0xCC2, 0xCD5, 0xCCB, 0xDD9, 0xDCF, 0x1100, 0x1112, 0x1161, 0x1175,
                      0x11A8, 0x11C2, 0xAC00, 0xAC01, 0xD7A3, 0x1F600, 0xD800, 0xDC00, 0xD83D, 0xDE00, 0x105C9, 0x105C2,
                      0x16121, 0x16D68, 0x16D63, 0x11383, 0x11382, 0x113C5, 0x113C2, 0x113B8, 0xF40, 0xFB5]  # fmt: skip


@pytest.fixture(scope="module")
def node() -> str:
    binary, reason = node_24()
    if binary is None:
        pytest.skip(reason)
    return binary


def _run(node: str, *args: str, stdin: str = "") -> object:
    with tempfile.TemporaryDirectory(prefix="omb-normal-") as home:
        result = subprocess.run(
            [node, "--experimental-strip-types", "--no-warnings", str(DRIVER), *args],
            input=stdin, capture_output=True, text=True, timeout=300, check=False,
            env={"HOME": home, "PATH": str(Path(node).parent)}, cwd=DRIVER.parent,
        )  # fmt: skip
    assert result.returncode == 0, result.stderr[-2000:]
    return json.loads(result.stdout)


def test_the_normalisation_tables_are_nodes_own(node: str) -> None:
    result = subprocess.run([node, str(GENERATOR)], capture_output=True, text=True, timeout=300, check=False)
    assert result.returncode == 0, result.stderr[-2000:]
    assert result.stdout == TABLES.read_text("utf-8"), f"regenerate it: node {GENERATOR.relative_to(APP)} --write"


def test_every_code_point_normalises_as_node(node: str) -> None:
    theirs = cast(dict[str, dict[str, str]], _run(node, "all"))
    nfd = {int(code): text for code, text in theirs["nfd"].items()}
    nfc = {int(code): text for code, text in theirs["nfc"].items()}
    differ: list[tuple[str, str]] = []
    for code in range(0x110000):
        char = chr(code)
        if jsnormal.nfd(char) != nfd.get(code, char):
            differ.append((hex(code), "nfd"))
        if jsnormal.nfc(char) != nfc.get(code, char):
            differ.append((hex(code), "nfc"))
    assert len(nfd) > 13_000 and len(nfc) > 1_000 and not differ, (len(differ), differ[:10])
    # Python's own tables are older: these decompose only in Node, so the check can tell them apart.
    assert all(code in nfd and unicodedata.normalize("NFD", chr(code)) == chr(code) for code in NEWER)


def _texts() -> list[str]:
    pairs = [
        "".join(chr(int(code, 16)) for code in entry.split(":")[0].split("+"))
        for entry in jsnormaltable.COMPOSE.split()
    ]
    between = [pair[:-1] + mark + pair[-1] for pair in pairs for mark in (chr(0x316), chr(0x301))]
    texts = pairs + between
    pool = [chr(code) for code in MARK_POOL + LETTER_POOL]
    rng = random.Random(20261125)
    for _ in range(RANDOM_TEXTS):
        texts.append("".join(rng.choice(pool) for _ in range(rng.randint(1, 10))))
    return [json.loads(json.dumps(text)) for text in texts]  # as JSON carries them: a pair side by side is one


def _folded(text: str) -> str:
    """terms()'s fold: a lone surrogate the removed marks leave beside its other half is one character in JavaScript."""
    return jsnormal.nfc(merge_surrogate_pairs(MARKS.sub("", jsnormal.nfd(text))))


def test_texts_normalise_as_node(node: str) -> None:
    texts = _texts()
    theirs = cast(list[list[str]], _run(node, stdin=json.dumps(texts, ensure_ascii=True)))
    ours = [[jsnormal.nfd(text), jsnormal.nfc(text), _folded(text)] for text in texts]
    differ = [(text, their, our) for text, their, our in zip(texts, theirs, ours, strict=True) if their != our]
    assert len(texts) > 20_000 and not differ, (len(differ), differ[:5])
    # Python's own tables are older: some of these texts normalise only in Node.
    whole = [
        (text, their)
        for text, their in zip(texts, theirs, strict=True)
        if text.encode("utf-8", "ignore").decode() == text
    ]
    assert any(unicodedata.normalize("NFD", text) != their[0] for text, their in whole)
