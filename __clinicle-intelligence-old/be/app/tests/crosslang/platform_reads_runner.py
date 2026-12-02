"""Answers every request of a platform-reads corpus with the Python port, as the app's endpoint does, and compares it
with the Node server's own answer. test_platform_reads_parity.py imports it; with a deliberate bug in the package it
runs it as a script against a copy (`python platform_reads_runner.py <corpus.json>`, PYTHONPATH naming the copy),
which stops at the first difference.
"""

from __future__ import annotations

import collections
import json
import sqlite3
import sys
from pathlib import Path
from typing import Any, cast

from clinicle_app.agentplatform import read_routes
from clinicle_app.agentplatform.reads import Facts, reader_from
from clinicle_app.agentplatform.stored import Defer
from clinicle_app.core import jscollate
from clinicle_app.core.jscompat import js_json_loads


def group_of(path: str) -> str:
    """groups.ts: the group that forwards this path."""
    if path == read_routes.ACCESS_MAP_PATH:
        return "access-map-read"
    return "sqlserver-read" if path == read_routes.CONNECTIONS_PATH else "platform-read"


def port_answer(data_dir: Path, request: dict[str, Any], answer: dict[str, Any]) -> bytes | str:
    """The port's 200 body, or why it hands the request back (read_routes.py `PlatformReadEndpoint`)."""
    found = read_routes.match(request["path"])
    assert found is not None, request["path"]
    route, segments = found
    try:
        reader = reader_from(answer["context"])
        if route.admin and not reader.is_admin:
            raise Defer("not-admin")
        given = cast(dict[str, Any], answer["facts"])
        facts = given.get("facts") if route.facts else {}
        if facts is None:
            return f"facts refused: {given.get('refused')}"
        query = request["query"].removeprefix("?").encode("utf-8")
        return read_routes.render(data_dir, route, segments, query, reader, Facts(facts))
    except Defer as defer:
        return str(defer)
    except Exception as error:
        return f"error:{type(error).__name__}:{error}"


def _held_open(path: Path) -> sqlite3.Connection | None:
    """As the running server holds its database open: without it, every read-only open would rebuild the log's index
    on disk."""
    if not path.exists():
        return None
    holder = sqlite3.connect(path)
    holder.execute("SELECT COUNT(*) FROM platform_meta").fetchall()
    return holder


def compare(corpus: dict[str, Any], *, stop_at_first: bool = False) -> dict[str, Any]:
    """What differs, what was answered and what handed back; with `stop_at_first`, up to the first difference."""
    differences: list[str] = []
    answered: collections.Counter[str] = collections.Counter()
    deferred: collections.Counter[str] = collections.Counter()
    # Handed back although Node answered 200, by reason; and the requests Node did not answer 200.
    kept: collections.Counter[str] = collections.Counter()
    refused: collections.Counter[int] = collections.Counter()
    for case in corpus["cases"]:
        holder = _held_open(Path(case["dataDir"]) / "agent-platform.db")
        for request, answer in zip(case["requests"], case["answers"], strict=True):
            if stop_at_first and differences:
                break
            found = read_routes.match(request["path"])
            assert found is not None
            name = found[0].name
            ours = port_answer(Path(case["dataDir"]), request, answer)
            where = f"seed {case['seed']} {request['reader']} {request['path']}{request['query']}"
            if answer["status"] != 200:
                refused[answer["status"]] += 1
            if isinstance(ours, str):
                deferred[f"{name} {ours}"] += 1
                if answer["status"] == 200:
                    kept[ours] += 1
                if ours.startswith(("facts refused", "error:")):
                    differences.append(f"{where}: {ours}")
                continue
            answered[name] += 1
            if answer["status"] != 200:
                differences.append(f"{where}: Node answered {answer['status']} {answer['text'][:200]}, the port 200")
            elif ours != answer["text"].encode("utf-8"):
                theirs, mine = answer["text"], ours.decode("utf-8")
                pairs = enumerate(zip(theirs, mine, strict=False))
                at = next((i for i, (a, b) in pairs if a != b), min(len(theirs), len(mine)))
                near = slice(max(0, at - 80), at + 80)
                differences.append(f"{where}: at {at}: Node {theirs[near]!r} port {mine[near]!r}")
        if holder is not None:
            holder.close()
    return {
        "differences": differences, "answered": dict(answered), "deferred": dict(deferred), "kept": dict(kept),
        "refused": {str(status): count for status, count in refused.items()},
    }  # fmt: skip


def main() -> None:
    corpus = cast(dict[str, Any], js_json_loads(Path(sys.argv[1]).read_text("utf-8")))
    jscollate.use(jscollate.open_collation(corpus["icu"], corpus["locale"]))
    result = compare(corpus, stop_at_first=True)
    print(json.dumps({"differences": len(result["differences"]), "first": result["differences"][:3]}))


if __name__ == "__main__":
    main()
