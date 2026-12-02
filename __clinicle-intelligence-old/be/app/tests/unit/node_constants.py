"""The Node server's python-app constants, read from its sources, so a test holds a limit shared across the runtimes."""

from __future__ import annotations

import re
from pathlib import Path

PYTHON_APP_TS = Path(__file__).resolve().parents[3] / "ai" / "server" / "python-app"


def ts_constant(file: str, name: str) -> int:
    """A numeric constant as its source writes it (`2_000`, `32 * 1024 * 1024`)."""
    text = (PYTHON_APP_TS / file).read_text("utf-8")
    found = re.search(rf"^(?:export )?const {name} = ([\d_]+(?: \* [\d_]+)*);$", text, re.MULTILINE)
    assert found, f"{file} has no {name}"
    value = 1
    for factor in found[1].split(" * "):
        value *= int(factor.replace("_", ""))
    return value
