"""core/nodetables.py: the app takes the Unicode tables of the Node beside it (CLINICLE_NODE_UNICODE, which
be/ai/server/python-app/sidecar.ts sets), chosen once at import. Each choice here is a new Python process."""

from __future__ import annotations

import json
import os
import re
import subprocess
import sys
from pathlib import Path
from typing import Final

import pytest

from clinicle_app.core import nodetables

from .node_constants import PYTHON_APP_TS

APP_SRC: Final = Path(__file__).resolve().parents[2] / "src"


def run(unicode: str | None, script: str) -> subprocess.CompletedProcess[str]:
    """A new process with CLINICLE_NODE_UNICODE at `unicode`, or with none of it."""
    env = {**os.environ, "PYTHONPATH": str(APP_SRC), "PYTHONDONTWRITEBYTECODE": "1"}
    env.pop("CLINICLE_NODE_UNICODE", None)
    if unicode is not None:
        env["CLINICLE_NODE_UNICODE"] = unicode
    return subprocess.run(
        [sys.executable, "-c", script], env=env, capture_output=True, text=True, timeout=120, check=False
    )


def said(unicode: str | None, script: str) -> object:
    result = run(unicode, script)
    assert result.returncode == 0, result.stderr[-3000:]
    return json.loads(result.stdout.splitlines()[-1])


# U+A7DD is a capital letter of Unicode 18.0 alone: it lowers to U+0277 there, and is unassigned in 17.0.
@pytest.mark.parametrize(("unicode", "lowered"), [("17.0", 0xA7DD), ("18.0", 0x0277)])
def test_case_changes_by_the_named_unicodes_tables(unicode: str, lowered: int) -> None:
    script = """
import json
from clinicle_app.core.jscase import to_lower
from clinicle_app.core.jscompat import js_lower
print(json.dumps([ord(to_lower(chr(0xA7DD))), ord(js_lower(chr(0xA7DD)))]))
"""
    assert said(unicode, script) == [lowered, lowered]


# U+1DF95 case-folds to the sharp s since Unicode 18.0.
@pytest.mark.parametrize(("unicode", "matches"), [("17.0", False), ("18.0", True)])
def test_patterns_match_by_the_named_unicodes_classes(unicode: str, matches: bool) -> None:
    script = """
import json
from clinicle_app.core.jsregex import js_regex
print(json.dumps(js_regex("^" + chr(0xDF) + "$", "iu").search(chr(0x1DF95)) is not None))
"""
    assert said(unicode, script) is matches


def test_a_unicode_without_tables_stops_the_import() -> None:
    result = run("19.0", "from clinicle_app.core.jscase import to_lower")
    assert result.returncode != 0
    assert "ImportError: CLINICLE_NODE_UNICODE is '19.0'" in result.stderr, result.stderr[-3000:]


def test_the_server_and_the_app_name_the_same_tables() -> None:
    text = (PYTHON_APP_TS / "sidecar.ts").read_text("utf-8")
    block = re.search(r"^export const NODE_TABLES\b[^=]*= \{([^}]*)\};$", text, re.MULTILINE)
    assert block, "sidecar.ts has no NODE_TABLES"
    pairs = re.findall(r'"([\d.]+)": "([\d.]+)"', block[1])
    assert len(pairs) == block[1].count(":") and dict(pairs) == nodetables.SUPPORTED


@pytest.mark.parametrize(
    ("unicode", "chosen", "icu"), [(None, "18.0", "79.1"), ("17.0", "17.0", "78.3"), ("18.0", "18.0", "79.1")]
)
def test_the_zone_rules_are_the_chosen_tables_icus_and_unset_means_18(
    unicode: str | None, chosen: str, icu: str
) -> None:
    script = """
import json
from clinicle_app.core import jstime, nodetables
print(json.dumps([nodetables.UNICODE, nodetables.ICU, jstime.ICU_VERSION]))
"""
    assert said(unicode, script) == [chosen, icu, icu]


@pytest.mark.parametrize(("unicode", "suffix"), [("17.0", "17"), ("18.0", "")])
def test_every_table_is_the_named_unicodes_and_no_other_is_loaded(unicode: str, suffix: str) -> None:
    script = """
import json, re, sys
from clinicle_app.core import nodetables
tables = (nodetables.jsunicode, nodetables.jscasetable, nodetables.jsnormaltable)
import clinicle_app.sidecar
table_module = re.compile(r"clinicle_app\\.core\\.(jsunicode|jscasetable|jsnormaltable)\\d*")
loaded = sorted(name for name in sys.modules if table_module.fullmatch(name))
print(json.dumps([nodetables.UNICODE, nodetables.ICU, [table.UNICODE_VERSION for table in tables], loaded]))
"""
    names = [f"clinicle_app.core.{name}{suffix}" for name in ("jscasetable", "jsnormaltable", "jsunicode")]
    assert said(unicode, script) == [unicode, nodetables.SUPPORTED[unicode], [unicode] * 3, names]
