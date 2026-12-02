"""The selected core/jscasetable*.py is what Node itself writes (tests/fixtures/gen-jscase.mjs); core/jscase.py does as
Node's own toLowerCase and toUpperCase do (jscase_driver.ts): every character Node changes alone, a capital sigma
before and after every cased and case-ignorable character, and seeded random texts of letters, sigmas, marks, letters
newer than Python's Unicode tables, characters outside the BMP and lone surrogates."""

from __future__ import annotations

import json
import random
import subprocess
import tempfile
from pathlib import Path
from typing import Final, cast

import pytest

from clinicle_app.core import jscase
from clinicle_app.core.nodetables import jscasetable

from ..contract.launcher import node_24

pytestmark = pytest.mark.crosslang

APP: Final = Path(__file__).resolve().parents[2]
GENERATOR: Final = APP / "tests" / "fixtures" / "gen-jscase.mjs"
TABLES: Final = Path(str(jscasetable.__file__))
DRIVER: Final = Path(__file__).with_name("jscase_driver.ts")
SIGMA: Final = "\u03a3"
RANDOM_TEXTS: Final = 20_000


@pytest.fixture(scope="module")
def node() -> str:
    binary, reason = node_24()
    if binary is None:
        pytest.skip(reason)
    return binary


def test_the_case_tables_are_nodes_own(node: str) -> None:
    result = subprocess.run([node, str(GENERATOR)], capture_output=True, text=True, timeout=300, check=False)
    assert result.returncode == 0, result.stderr[-2000:]
    assert result.stdout == TABLES.read_text("utf-8"), f"regenerate it: node {GENERATOR.relative_to(APP)} --write"


def _codes(table: str) -> list[int]:
    out: list[int] = []
    for entry in table.split():
        first, _, last = entry.partition("-")
        out.extend(range(int(first, 16), int(last or first, 16) + 1))
    return out


def _texts() -> list[str]:
    changed = [chr(int(entry.split(":")[0], 16)) for entry in (jscasetable.LOWER + " " + jscasetable.UPPER).split()]
    neighbours = [
        chr(code) for code in sorted(set(_codes(jscasetable.CASED)) | set(_codes(jscasetable.CASE_IGNORABLE)))
    ]
    texts = changed + [f"A{SIGMA}{char}" for char in neighbours] + [f"{char}{SIGMA}" for char in neighbours]
    rng = random.Random(20261125)
    pool = [
        *"aAzZ19 _.'-", SIGMA, "\u03c3", "\u03c2", "\u0391", "\u0345", "\u0307", "\u00ad", "\u02b0", "\u0130",
        "\u0131", "\u00df", "\ufb01", "\u212a", "\u017f", "\u019b", "\u0264", "\ua7cb", "\ua7dc", "\u1c89",
        "\U00010d50", "\U00010d70", "\U00016ea0", "\U0001d400", "\U0001f600", "\ud83d", "\ude00", "\u0587",
        "\u1e9e", "\u2126",
    ]  # fmt: skip
    for _ in range(RANDOM_TEXTS):
        texts.append("".join(rng.choice(pool) for _ in range(rng.randint(1, 12))))
    return [json.loads(json.dumps(text)) for text in texts]  # as JSON carries them: a pair side by side is one


def test_case_changes_as_node_changes_it(node: str) -> None:
    texts = _texts()
    with tempfile.TemporaryDirectory(prefix="omb-case-") as home:
        result = subprocess.run(
            [node, "--experimental-strip-types", "--no-warnings", str(DRIVER)],
            input=json.dumps(texts, ensure_ascii=True), capture_output=True, text=True, timeout=300, check=False,
            env={"HOME": home, "PATH": str(Path(node).parent)}, cwd=DRIVER.parent,
        )  # fmt: skip
    assert result.returncode == 0, result.stderr[-2000:]
    theirs = cast(list[list[str]], json.loads(result.stdout))
    differ = [
        (text, node_case, [jscase.to_lower(text), jscase.to_upper(text)])
        for text, node_case in zip(texts, theirs, strict=True)
        if node_case != [jscase.to_lower(text), jscase.to_upper(text)]
    ]
    assert len(texts) > 25_000 and not differ, (len(differ), differ[:5])
    # Python's own tables are older: some of these texts change case only in Node, so the check can tell them apart.
    assert any(text.lower() != node_case[0] for text, node_case in zip(texts, theirs, strict=True))
