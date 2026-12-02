"""The string classes test_collation_parity.py sorts in both runtimes: every contraction and expansion ICU's own
collator defines, read from ICU itself (ucol_getContractionsAndExpansions), the Hangul syllables beside their jamo,
combining marks in every order on letters, completely ignorable characters between letters, two-letter ASCII and
Latin-1, supplementary characters and their halves, digits of several scripts, and seeded random strings."""

from __future__ import annotations

import ctypes
import random
import sys
import unicodedata
from typing import Final

from clinicle_app.core.jscollate import Collation

MARKS: Final = [
    0x0300, 0x0301, 0x0302, 0x0303, 0x0308, 0x030A, 0x030C, 0x0316, 0x0323, 0x0327, 0x0328, 0x0331, 0x0345, 0x05B0,
    0x05BC, 0x0651, 0x064B, 0x064E, 0x0650, 0x0670, 0x093C, 0x094D, 0x0E48, 0x0E31, 0x0F71, 0x0F72, 0x0F74, 0x0F80,
    0x1AB0, 0x1DC0, 0x20D0, 0x302A, 0x3099, 0x309A, 0xFE20, 0x1D165, 0x1D16D, 0x16FF0, 0x11127, 0x1E944,
]  # fmt: skip
# Code points in hex, `+` joining one string's: letters with case, width and script variants, digits of four scripts,
# marks and ignorables, Hangul and its jamo, astral characters, surrogate halves alone, noncharacters, compatibility
# forms, Thai and Tibetan.
_POOL_CODES: Final = """
    e4 c4 e5 e6 c6 f8 df 1e9e 131 130 1c5 fb01 ff21 ff41 661 6f1 967 661+660
    e9 65+301 301 328 0 ad 200b 200d feff 3000 a0
    639 640 627 623 65e5 672c ac00 1100 1161 11a8 3a9 3c9 3c2 3c3 3a3 436 416
    1f600 1f44d+1f3fd 1f468+200d+1f469 1d400 20000 e0001 d800 dc00 d83d de00
    fffd ffff 10ffff e000 216b 217b bd b2 210c 2103 338f e44 e01 e40 f00 f40 f90
"""
POOL: Final = [
    *"aAbBzZ09 _-.,'/\\",
    *("".join(chr(int(code, 16)) for code in item.split("+")) for item in _POOL_CODES.split()),
]
_BASES: Final = ("a", "A", "\u03bf", "\u0639", "\u0e01", "\u0f40")


def _items(i18n: ctypes.CDLL, uc: ctypes.CDLL, major: str, uset: int) -> list[str]:
    count = getattr(uc, f"uset_getItemCount_{major}")
    item = getattr(uc, f"uset_getItem_{major}")
    count.argtypes = [ctypes.c_void_p]
    count.restype = ctypes.c_int32
    item.argtypes = [
        ctypes.c_void_p, ctypes.c_int32, ctypes.POINTER(ctypes.c_int32), ctypes.POINTER(ctypes.c_int32),
        ctypes.c_void_p, ctypes.c_int32, ctypes.POINTER(ctypes.c_int),
    ]  # fmt: skip
    item.restype = ctypes.c_int32
    out: list[str] = []
    buffer = (ctypes.c_uint16 * 256)()
    for index in range(count(uset)):
        start, end, status = ctypes.c_int32(0), ctypes.c_int32(0), ctypes.c_int(0)
        length = item(uset, index, ctypes.byref(start), ctypes.byref(end), buffer, 256, ctypes.byref(status))
        if length > 0:
            out.append(bytes(buffer)[: length * 2].decode("utf-16-le", "surrogatepass"))
        else:
            out.extend(chr(code) for code in range(start.value, end.value + 1))
    return out


def contractions_and_expansions(collation: Collation) -> tuple[list[str], list[str]]:
    """Every string ICU's collator treats as a contraction (prefixes included) or expands, as ICU itself lists them."""
    major = collation.icu_version.split(".", 1)[0]
    i18n = ctypes.CDLL(collation.library)
    uc = ctypes.CDLL(
        collation.library.replace("libicui18n", "libicuuc") if sys.platform == "darwin" else f"libicuuc.so.{major}"
    )
    uset_open = getattr(uc, f"uset_openEmpty_{major}")
    uset_open.restype = ctypes.c_void_p
    ucol_open = getattr(i18n, f"ucol_open_{major}")
    ucol_open.argtypes = [ctypes.c_char_p, ctypes.POINTER(ctypes.c_int)]
    ucol_open.restype = ctypes.c_void_p
    listing = getattr(i18n, f"ucol_getContractionsAndExpansions_{major}")
    listing.argtypes = [ctypes.c_void_p, ctypes.c_void_p, ctypes.c_void_p, ctypes.c_int8, ctypes.POINTER(ctypes.c_int)]
    status = ctypes.c_int(0)
    collator = ucol_open(collation.locale.replace("-", "_").encode(), ctypes.byref(status))
    contractions, expansions = uset_open(), uset_open()
    listing(collator, contractions, expansions, 1, ctypes.byref(status))
    assert status.value <= 0, status.value
    return _items(i18n, uc, major, contractions), _items(i18n, uc, major, expansions)


def hangul() -> list[str]:
    """Every syllable, its NFD jamo, and jamo runs no syllable is."""
    out: list[str] = []
    for code in range(0xAC00, 0xD7A4):
        syllable = chr(code)
        out.extend((syllable, unicodedata.normalize("NFD", syllable), syllable + "ᅡ", syllable + "ᆨ"))
    rng = random.Random(5)
    jamo = [*range(0x1100, 0x1200), *range(0xA960, 0xA97D), *range(0xD7B0, 0xD7FC)]
    out.extend("".join(chr(rng.choice(jamo)) for _ in range(rng.randint(1, 4))) for _ in range(10_000))
    return out


def marked() -> list[str]:
    """Letters with combining marks in every order of two, and a mark on every BMP code point."""
    out = [f"{base}{chr(a)}{chr(b)}" for base in _BASES for a in MARKS for b in MARKS]
    out.extend(chr(code) + chr(mark) for code in range(0x10000) for mark in (0x0301, 0x0328, 0x094D, 0x0F71))
    return out


def ascii_and_latin1() -> list[str]:
    return [chr(a) + chr(b) for a in range(256) for b in range(256)]


def ignorables_between(ignorable: list[str]) -> list[str]:
    return [text for char in ignorable for text in (f"a{char}b", f"{char}ab", f"ab{char}", f"a{char}")] + ["ab", "a"]


def contracted(strings: list[str]) -> list[str]:
    """Each contraction or expansion alone, after a letter, before a letter and before a mark."""
    return [text for item in strings for text in (item, "a" + item, item + "a", item + "́", item + item[:1])]


def random_strings(seed: int, count: int) -> list[str]:
    rng = random.Random(seed)
    return ["".join(rng.choice(POOL) for _ in range(rng.randint(0, 12))) for _ in range(count)]
