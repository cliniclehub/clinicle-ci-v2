"""Arabic as PDF readers take it from many PDFs (Chrome, Word, most report tools), put back into reading order: the port
of the Node server's knowledge-base/arabic-pdf.ts, answer for answer (tests/crosslang/test_kb_arabic_pdf_parity.py).

Each glyph is a presentation form (U+FB50-U+FDFF, U+FE70-U+FEFF) and a line comes out in visual order, right to left
reversed. A line holding presentation forms is turned back into reading order, and the forms into ordinary letters; a
line without them is left exactly as it is. Runs of ordinary Arabic letters inside such a line already arrive in reading
order, so those runs are turned back first and the whole line is then reversed once.
"""

from __future__ import annotations

import re
import unicodedata
from typing import Final

from ..core.jsnormal import nfc
from ..core.jsregex import js_regex

_PRESENTATION_FORM: Final = js_regex(r"[ﭐ-﷿ﹰ-﻿]", "u")
_ORDINARY_ARABIC_RUN: Final = js_regex(r"(?:(?=\p{L})[؀-ۿݐ-ݿ]){2,}", "gu")
_LEFT_TO_RIGHT: Final = js_regex(r"[A-Za-z0-9\xc0-ɏ](?:[A-Za-z0-9\xc0-ɏ .,:/%+-]*[A-Za-z0-9\xc0-ɏ%])?", "gu")
_MIRRORED: Final = str.maketrans("()[]{}<>«»", ")(][}{><»«")
# NFKD of each character Node 24 (Unicode 18.0, ICU 79.1) decomposes otherwise than this Python's unicodedata (15.1), as
# `from:to` in hex code points: written from Node's own String.prototype.normalize over every code point.
_NODE_NFKD_DRIFT: Final = (
    "558:567 58b:56b 58c:575 209d:77 209e:79 209f:7a a7f1:53 105c9:105d2+307 105e4:105da+307 107bb:287 107bc:296 "
    "107bd:297 107be:29e 107bf:1df0b 11383:11382+113c9 11385:11384+113bb 1138e:1138b+113c2 11391:11390+113c9 "
    "113c5:113c2+113c2 113c7:113c2+113b8 113c8:113c2+113c9 16121:1611e+1611e 16122:1611e+16129 16123:1611e+1611f "
    "16124:16129+1611f 16125:1611e+16120 16126:1611e+1611e+1611f 16127:1611e+16129+1611f 16128:1611e+1611e+16120 "
    "16d68:16d67+16d67 16d69:16d63+16d67 16d6a:16d63+16d67+16d67 1b123:3053+3068 1b124:30c8+30ad 1b125:30c8+30c6 "
    "1b126:30e8+30ea 1ccd6:41 1ccd7:42 1ccd8:43 1ccd9:44 1ccda:45 1ccdb:46 1ccdc:47 1ccdd:48 1ccde:49 1ccdf:4a "
    "1cce0:4b 1cce1:4c 1cce2:4d 1cce3:4e 1cce4:4f 1cce5:50 1cce6:51 1cce7:52 1cce8:53 1cce9:54 1ccea:55 1cceb:56 "
    "1ccec:57 1cced:58 1ccee:59 1ccef:5a 1ccf0:30 1ccf1:31 1ccf2:32 1ccf3:33 1ccf4:34 1ccf5:35 1ccf6:36 1ccf7:37 "
    "1ccf8:38 1ccf9:39 1d6a6:df 1df95:df 1dfcd:1df57 1dfce:1df58 1dfcf:1df59 1dfd0:263 1dfd1:1d18 1dfd2:180 1dfd3:111 "
    "1dfd4:1e5 1dfd5:142 1dfd6:19a 1dfd7:1df50 1dfd8:1df3e 1dfd9:249 1dfda:1d7f 1dfdb:1df3f 1dfdc:19e 1dfdd:27c "
    "1dfde:238 1dfdf:239 1dfe0:1df2b 1dfe1:1df19 1dfe2:286 1dfe3:1d98 1dfe4:1df2c 1dfe5:1df1c 1dfe6:293 1dfe7:1d9a "
    "1dfe8:1d05 1dfe9:1d00 1dfea:1d07 1dfeb:27f 1dfec:285 1dfed:2ae 1dfee:2af 1dfef:221 1dff0:234 1dff1:235 1dff2:236 "
    "1dff3:3c8 1dff4:3c9 1dff5:1d81 1dff6:a795 1dff7:1d87 1dff8:1d8a 1dff9:1d8e 1dffa:188 1dffb:199 1dffc:1a5 "
    "1dffd:2a0 1dffe:1ad 1dfff:1df09"
)
_NODE_NFKD: Final = {
    chr(int(source, 16)): "".join(chr(int(code, 16)) for code in target.split("+"))
    for source, target in (pair.split(":") for pair in _NODE_NFKD_DRIFT.split())
}
_DRIFTED: Final = re.compile("[" + "".join(re.escape(char) for char in _NODE_NFKD) + "]")


def _nfkc(text: str) -> str:
    """`text.normalize("NFKC")` as Node runs it: its compatibility decomposition, then its own composition."""
    decomposed = unicodedata.normalize("NFKD", _DRIFTED.sub(lambda char: _NODE_NFKD[char[0]], text))
    return nfc(decomposed)


def _reorder_line(line: str) -> str:
    if _PRESENTATION_FORM.search(line) is None:
        return line
    reversed_ = _ORDINARY_ARABIC_RUN.sub(lambda run: run[0][::-1], line)[::-1]
    out: list[str] = []
    last = 0
    for match in _LEFT_TO_RIGHT.finditer(reversed_):
        out.append(reversed_[last : match.start()].translate(_MIRRORED) + match[0][::-1])
        last = match.end()
    out.append(reversed_[last:].translate(_MIRRORED))
    return _nfkc("".join(out))


def arabic_reading_order(text: str) -> str:
    """A PDF page's text with every visual-order Arabic line in reading order and in ordinary letters."""
    if _PRESENTATION_FORM.search(text) is None:
        return text
    return "\n".join(_reorder_line(line) for line in text.split("\n"))


__all__ = ["arabic_reading_order"]
