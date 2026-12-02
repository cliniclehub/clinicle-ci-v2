"""The selected core/jsunicode*.py is what Node itself writes (tests/fixtures/gen-jsunicode.mjs): its regular
expressions' character classes, from its own Unicode tables. A Node with other tables fails this until it has a set."""

from __future__ import annotations

import json
import subprocess
from pathlib import Path

import pytest

from clinicle_app.core import nodetables

from ..contract.launcher import node_24

pytestmark = pytest.mark.crosslang

APP = Path(__file__).resolve().parents[2]
GENERATOR = APP / "tests" / "fixtures" / "gen-jsunicode.mjs"
TABLES = Path(str(nodetables.jsunicode.__file__))  # the selected set (core/nodetables.py)


def test_the_character_classes_are_nodes_own() -> None:
    node, reason = node_24()
    if node is None:
        pytest.skip(reason)
    result = subprocess.run([node, str(GENERATOR)], capture_output=True, text=True, timeout=300, check=False)
    assert result.returncode == 0, result.stderr[-2000:]
    assert result.stdout == TABLES.read_text("utf-8"), f"regenerate it: node {GENERATOR.relative_to(APP)} --write"


def test_the_node_under_test_is_one_the_app_follows() -> None:
    """Its Unicode and ICU are the selected tables', and it is the engine they were checked with: Node 24, ada 4."""
    node, reason = node_24()
    if node is None:
        pytest.skip(reason)
    script = "const v = process.versions; JSON.stringify([v.node, v.unicode, v.icu, v.ada])"
    result = subprocess.run([node, "-p", script], capture_output=True, text=True, timeout=60, check=False)
    assert result.returncode == 0, result.stderr[-2000:]
    version, unicode, icu, ada = json.loads(result.stdout)
    assert (unicode, icu) == (nodetables.UNICODE, nodetables.ICU)
    assert (version.split(".")[0], ada.split(".")[0]) == ("24", "4")
