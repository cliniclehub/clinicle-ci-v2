"""knowledgebase/arabic_pdf.py against the Node server's knowledge-base/arabic-pdf.ts (kb_arabic_pdf_driver.ts), byte
for byte: the edges, and 20,000 seeded texts of presentation forms, ordinary Arabic, Latin, digits, brackets, marks,
astral characters, lone surrogates and any code point at all, on one line or many; and every code point."""

from __future__ import annotations

import json
import random
import subprocess
import tempfile
from pathlib import Path
from typing import cast

import pytest

from clinicle_app.core.jscompat import js_json_dumps
from clinicle_app.knowledgebase.arabic_pdf import arabic_reading_order

from ..contract.launcher import node_24

pytestmark = pytest.mark.crosslang

DRIVER = Path(__file__).with_name("kb_arabic_pdf_driver.ts")
SEEDED = 20_000
SHOWN = 5

EDGES = [
    "", "\n", "\n\n", " ", "plain English text\nline two", "ساعات العمل", "لﻣﻌﻟا تﺎﻋﺎﺳ", "روعﻔﻟا", "ﺔﺣﺻﻟا ةرازو",
    "(ﺔﺣﺻﻟا) 2024 [ﺔﻟوﺎط]", "ﺔﺣﺻﻟا Clinic 24/7 ةرازو", "ﺔﺣﺻﻟا 50% ةرازو", "ﻻ", "ﷲ", "ﷺ", "ﺔﺣﺻﻟا\nplain\nﺔﺣﺻﻟا",  # noqa: RUF001
    "«ﺔﺣﺻﻟا»", "ﺔﺣﺻﻟا <a> {b}", "ﺔﺣﺻﻟا ، ًﺎﺑﺣرﻣ", "ﺔﺣﺻﻟا A-B, C.D: 1/2 +3 -", "ﺔﺣﺻﻟا Ṳbër ÀÉ ɏ ×÷", "ﺔﺣﺻﻟا 😀 ok",  # noqa: RUF001
    "ﺔﺣﺻﻟا \r\n line", "ﭐ", "﷿", "ﹰ", "﻿", "ﭏ﹯", "ﺔﺣﺻﻟا ٠١ ١٢", "ﺔﺣﺻﻟا ݐݑ ۝ ؀؁",  # noqa: RUF001
]  # fmt: skip

_PARTS = {
    "forms": [*range(0xFB50, 0xFE00), *range(0xFE70, 0xFF00)],
    "arabic": [*range(0x0600, 0x0700), *range(0x0750, 0x0780)],
    "latin": [*map(ord, "ABCXYZabcxyz0123456789"), *range(0xC0, 0x250)],
    "joiners": [*map(ord, " .,:/%+-"), 0x20, 0x20],
    "brackets": [*map(ord, "()[]{}<>«»")],
    "other": [*map(ord, "\n\n\t!?\"'#&*=_|~،؛؟"), 0x200F, 0x200E, 0x064B, 0x0670, 0x2028],
    "astral": [0x1F600, 0x1D400, 0x10450, 0x1EE00, 0x20000],
}
_WEIGHTS = {"forms": 8, "arabic": 5, "latin": 4, "joiners": 4, "brackets": 2, "other": 2, "astral": 1}


def _seeded(rng: random.Random) -> str:
    kinds = list(_WEIGHTS)
    weights = [_WEIGHTS[kind] for kind in kinds]
    chars: list[str] = []
    for _ in range(rng.randint(0, 60)):
        roll = rng.random()
        if roll < 0.01:
            chars.append(chr(rng.choice([0xD800, 0xDBFF, 0xDC00, 0xDFFF])))
        elif roll < 0.04:
            chars.append(chr(rng.randrange(0x20, 0x30000)))
        else:
            chars.append(chr(rng.choice(_PARTS[rng.choices(kinds, weights)[0]])))
    return "".join(chars)


def _sweep() -> list[str]:
    """Every code point once, 64 a line, behind a presentation form, so each is normalised as Node does."""
    points = [point for point in range(0x110000) if not 0xD800 <= point <= 0xDFFF]
    return ["ﭐ " + "".join(map(chr, points[at : at + 64])) for at in range(0, len(points), 64)]


def _corpus() -> list[str]:
    """As JSON carries them: a high surrogate next to a low one is one astral character on either side."""
    rng = random.Random(20261201)
    texts = EDGES + [_seeded(rng) for _ in range(SEEDED)] + _sweep()
    return [cast(str, json.loads(json.dumps(text))) for text in texts]


@pytest.fixture(scope="module")
def answers() -> tuple[list[str], list[str], list[str]]:
    node, reason = node_24()
    if node is None:
        pytest.skip(reason)
    texts = _corpus()
    with tempfile.TemporaryDirectory(prefix="omb-kb-arabic-home-") as home:
        folder = Path(home)
        (folder / "request.json").write_text(json.dumps(texts, ensure_ascii=True), "ascii")
        with (folder / "request.json").open("rb") as stdin:
            done = subprocess.run(
                [node, "--experimental-strip-types", "--no-warnings", str(DRIVER)],
                stdin=stdin, capture_output=True, env={"HOME": home, "PATH": str(Path(node).parent)},
                cwd=DRIVER.parent, timeout=300, check=False,
            )  # fmt: skip
    assert done.returncode == 0, done.stderr.decode("utf-8", "replace")[-3000:]
    node_answers = cast(list[str], json.loads(done.stdout.decode("utf-8")))
    python_answers = [cast(str, js_json_dumps(arabic_reading_order(text))) for text in texts]
    return texts, node_answers, python_answers


def test_every_text_is_put_in_the_same_order(answers: tuple[list[str], list[str], list[str]]) -> None:
    texts, node, python = answers
    assert len(node) == len(python) == len(texts)
    wrong = [index for index, (left, right) in enumerate(zip(node, python, strict=True)) if left != right]
    shown = [f"- {texts[index]!r}\n  node:   {node[index]}\n  python: {python[index]}" for index in wrong[:SHOWN]]
    assert not wrong, f"{len(wrong)} of {len(texts)} differ\n" + "\n".join(shown)


def test_the_corpus_reaches_every_path(answers: tuple[list[str], list[str], list[str]]) -> None:
    texts, node, _ = answers
    changed = sum(json.dumps(text) != json.dumps(json.loads(answer)) for text, answer in zip(texts, node, strict=True))
    assert changed > SEEDED
    assert sum("\n" in text for text in texts) > 1_000
    assert sum(any(0xD800 <= ord(char) <= 0xDFFF for char in text) for text in texts) > 500
    assert json.loads(node[EDGES.index("لﻣﻌﻟا تﺎﻋﺎﺳ")]) == "ساعات العمل"
