"""Slice 9a, T3 and T4: Node's SQLite against Python's over messages.db, before there is a Python owner.

Node writes a seeded corpus through its own message-db.ts; every writing statement it ran is then run on Python's
SQLite with the same values, as an owner would run them. The two files must hold the same schema text and the same rows,
byte for byte (T4: `json_set`, `json_insert`/`json_each` on `read_by`, `json_group_array`). Every search statement then
gives the same rows in the same order from both runtimes over both files, and Node's searchMessages, recallMessages and
recallMemory the same hits (T3).

An owner in Python has to bind and encode as node:sqlite does, which the replay here does and the last test pins:
every number is a REAL, and a lone surrogate is stored as U+FFFD.

OMB_STORE_PARITY_SEEDS=20 runs more corpora.
"""

from __future__ import annotations

import json
import os
import re
import sqlite3
import subprocess
import tempfile
from collections.abc import Iterator
from dataclasses import dataclass
from pathlib import Path
from typing import Any, cast

import pytest

from clinicle_app.core.jscase import to_lower

from ..contract.launcher import node_24
from .store_corpus import corpus

pytestmark = pytest.mark.crosslang

DRIVER = Path(__file__).with_name("store_driver.ts")
SEEDS = range(1, int(os.environ.get("OMB_STORE_PARITY_SEEDS", "2")) + 1)
SURROGATE = re.compile("[\ud800-\udfff]")


@pytest.fixture(scope="module")
def node() -> str:
    binary, reason = node_24()
    if binary is None:
        pytest.skip(reason)
    return binary


def _drive(node: str, data_dir: str, request: dict[str, Any]) -> dict[str, Any]:
    env = {"HOME": data_dir, "OMB_DATA_DIR": data_dir, "PATH": str(Path(node).parent), "TZ": "UTC"}
    result = subprocess.run(
        [node, "--experimental-strip-types", "--no-warnings", str(DRIVER)],
        input=json.dumps(request, ensure_ascii=True),
        capture_output=True, text=True, env=env, cwd=DRIVER.parent, timeout=300, check=False,
    )  # fmt: skip
    assert result.returncode == 0, result.stderr[-3000:]
    return cast(dict[str, Any], json.loads(result.stdout))


def _bound(value: object) -> object:
    """A value as node:sqlite binds it."""
    if isinstance(value, str):
        return SURROGATE.sub("�", value)
    if isinstance(value, (int, float)):
        return float(value)
    return value


def _connect(path: Path, *, read_only: bool = False) -> sqlite3.Connection:
    uri = f"file:{path}{'?mode=ro' if read_only else ''}"
    connection = sqlite3.connect(uri, uri=True, isolation_level=None)
    connection.row_factory = sqlite3.Row
    connection.create_function(
        "omb_search_lower", 1, lambda value: to_lower(value) if isinstance(value, str) else None, deterministic=True
    )
    return connection


def _replay(path: Path, writes: list[dict[str, Any]]) -> None:
    connection = _connect(path)
    try:
        for statement in writes:
            sql = statement["sql"]
            params = [_bound(value) for value in statement["params"]]
            if statement["how"] == "run":
                connection.execute(sql, params)
                continue
            try:
                connection.execute(sql)
            except sqlite3.ProgrammingError:  # several statements: only the schema's, outside any transaction
                assert not connection.in_transaction, sql
                connection.executescript(sql)
        assert not connection.in_transaction
    finally:
        connection.close()


def _python_rows(connection: sqlite3.Connection, read: dict[str, Any]) -> list[dict[str, Any]]:
    cursor = connection.execute(read["sql"], [_bound(value) for value in read["params"]])
    return [dict(row) for row in cursor.fetchall()]


@dataclass
class Case:
    seed: int
    ops: list[dict[str, Any]]
    queries: list[dict[str, Any]]
    node_built: dict[str, Any]
    node_over_python: dict[str, Any]
    node_file: Path
    python_file: Path


@pytest.fixture(scope="module", params=list(SEEDS), ids=lambda seed: f"seed{seed}")
def case(request: pytest.FixtureRequest, node: str) -> Iterator[Case]:
    seed = cast(int, request.param)
    asked = corpus(seed)
    with tempfile.TemporaryDirectory() as built, tempfile.TemporaryDirectory() as replayed:
        node_built = _drive(node, built, {"mode": "build", **asked})
        python_file = Path(replayed) / "messages.db"
        _replay(python_file, node_built["writes"])
        node_over_python = _drive(node, replayed, {"mode": "query", "ops": [], "queries": asked["queries"]})
        yield Case(
            seed, asked["ops"], asked["queries"], node_built, node_over_python, Path(built) / "messages.db", python_file
        )


def test_python_sqlite_writes_the_same_schema_and_rows(case: Case) -> None:
    versions = (case.node_built["sqlite"], sqlite3.sqlite_version)
    ran = " ".join(statement["sql"] for statement in case.node_built["writes"])
    # The statements this compares really ran: without them it would compare nothing.
    for used in (
        "json_set(",
        "json_insert(",
        "json_each(",
        "json_group_array(",
        "DELETE FROM messages",
        "memory_files",
    ):
        assert used in ran, used
    tables = case.node_built["tables"]
    assert len(tables["messages"]) > 100 and any(row["readBy"] for row in tables["notifications"]), "a thin corpus"
    for name, rows in tables.items():
        assert case.node_over_python["tables"][name] == rows, (name, versions)
    for path in (case.node_file, case.python_file):
        connection = _connect(path)
        try:
            for index in ("messages_fts", "memory_fts"):
                connection.execute(f"INSERT INTO {index}({index}, rank) VALUES ('integrity-check', 1)")  # noqa: S608
        finally:
            connection.close()


def test_both_sqlites_give_the_same_rows_over_both_files(case: Case) -> None:
    node_file = _connect(case.node_file, read_only=True)
    python_file = _connect(case.python_file, read_only=True)
    try:
        compared = 0
        for query, built, over in zip(
            case.queries, case.node_built["answers"], case.node_over_python["answers"], strict=True
        ):
            about = (case.seed, query)
            # Node's functions over the file Python wrote: the same hits in the same order, or the same refusal.
            assert over.get("hits") == built.get("hits"), about
            assert over.get("error") == built.get("error"), about
            assert over["reads"] == built["reads"], about
            for read in built["reads"]:
                for connection in (node_file, python_file):
                    assert _python_rows(connection, read) == read["rows"], about
                    compared += 1
        assert compared > 400
    finally:
        node_file.close()
        python_file.close()


def test_the_queries_find_something_in_every_script(case: Case) -> None:
    """A corpus whose queries hit nothing would agree on nothing."""
    found = {"search": 0, "recall": 0, "memory": 0}
    scripts = {"latin": "ward", "arabic": "؀-ۿ", "han": "一-鿿"}
    matched: set[str] = set()
    for query, answer in zip(case.queries, case.node_built["answers"], strict=True):
        if not answer.get("hits"):
            continue
        found[query["fn"]] += 1
        for name, pattern in scripts.items():
            if re.search(pattern if name == "latin" else f"[{pattern}]", query["q"], re.IGNORECASE):
                matched.add(name)
    assert all(count >= 20 for count in found.values()), found
    assert matched == set(scripts), matched


def test_how_node_binds_what_an_owner_will_be_sent(node: str, tmp_path: Path) -> None:
    """A lone surrogate reaches SQLite as U+FFFD, and a number as a REAL: Python's sqlite3 refuses the one and binds the
    other as an INTEGER, so an owner has to convert both to write the same bytes."""
    row = {"id": "m1", "at": 5, "role": "user", "kind": "text", "text": "a\ud800b", "parentId": None}
    ops = [
        {"op": "append", "thread": "t1", "message": row},
        {"op": "notify", "id": "n1", "at": 7, "thread": "t1", "body": "x\udfff"},
        {"op": "read", "ids": ["n1"], "reader": "r\ud800"},
    ]
    built = _drive(node, str(tmp_path), {"mode": "build", "ops": ops, "queries": []})
    message = built["tables"]["messages"][0]
    assert bytes.fromhex(message["text"]).decode() == "a�b"
    # JSON.stringify had already escaped it in the row's JSON, which keeps it.
    assert '"text":"a\\ud800b"' in bytes.fromhex(message["json"]).decode()
    notification = built["tables"]["notifications"][0]
    assert bytes.fromhex(notification["body"]).decode() == "x�"
    assert bytes.fromhex(notification["readBy"]).decode() == '["r�"]'
    connection = sqlite3.connect(":memory:")
    try:
        with pytest.raises(UnicodeEncodeError):
            connection.execute("SELECT ?", ("a\ud800b",))
        # The relink's value: a number bound as Node binds it is written into the JSON as 5.0, not 5.
        assert connection.execute("SELECT json_set('{}', '$.a', ?)", (_bound(5),)).fetchone()[0] == '{"a":5.0}'
    finally:
        connection.close()
