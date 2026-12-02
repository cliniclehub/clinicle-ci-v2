"""semantic/registry.py `concept_key_of` spells a business name as registry.ts `conceptKeyOf` does for every code point,
also those Unicode added after Python's own tables (concept_key_driver.ts)."""

from __future__ import annotations

import json
import subprocess
import tempfile
import unicodedata
from pathlib import Path
from typing import Final, cast

import pytest

from clinicle_app.agentplatform.semantic.registry import concept_key_of

from ..contract.launcher import node_24

pytestmark = pytest.mark.crosslang

DRIVER: Final = Path(__file__).with_name("concept_key_driver.ts")


def test_every_code_point_makes_the_key_node_makes() -> None:
    node, reason = node_24()
    if node is None:
        pytest.skip(reason)
    with tempfile.TemporaryDirectory(prefix="omb-keys-") as home:
        result = subprocess.run(
            [node, "--experimental-strip-types", "--no-warnings", str(DRIVER)],
            capture_output=True, text=True, timeout=300, check=False,
            env={"HOME": home, "PATH": str(Path(node).parent)}, cwd=DRIVER.parent,
        )  # fmt: skip
    assert result.returncode == 0, result.stderr[-2000:]
    theirs = {int(code): key for code, key in cast(dict[str, str], json.loads(result.stdout)).items()}
    differ = [
        (hex(code), concept_key_of(f"a{chr(code)}b"), theirs.get(code, "a_b"))
        for code in range(0x110000)
        if concept_key_of(f"a{chr(code)}b") != theirs.get(code, "a_b")
    ]
    assert len(theirs) > 1_000 and not differ, (len(differ), differ[:10])
    # Python's own tables are older: an outlined digit (Unicode 16) is a digit only to Node's.
    assert theirs[0x1CCF0] == "a0b" and unicodedata.normalize("NFKD", chr(0x1CCF0)) == chr(0x1CCF0)
