"""What holds of the semantic port without Node: it is not served, and its store writes as db.ts's does. Its answers
are held to Node's by tests/crosslang/test_semantic_parity.py."""

from __future__ import annotations

import ast
import asyncio
import sqlite3
from pathlib import Path

import pytest

import clinicle_app
from clinicle_app.agentplatform.semantic.retrieval import KnowledgeIndex
from clinicle_app.agentplatform.semantic.store import PlatformStore

SOURCE = Path(clinicle_app.__file__).parent
SEMANTIC = "clinicle_app.agentplatform.semantic"


def _imports(path: Path) -> set[str]:
    package = ["clinicle_app", *path.relative_to(SOURCE).parent.parts]
    found: set[str] = set()
    for node in ast.walk(ast.parse(path.read_text("utf-8"))):
        if isinstance(node, ast.Import):
            found.update(alias.name for alias in node.names)
        elif isinstance(node, ast.ImportFrom):
            base = package[: len(package) - node.level + 1] if node.level else []
            module = ".".join([*base, *(node.module.split(".") if node.module else [])])
            found.update([module, *(f"{module}.{alias.name}" for alias in node.names)])
    return found


def test_nothing_in_the_app_imports_the_semantic_layer() -> None:
    """Slice 5f is not served: until 5g, no code that runs in the app may reach a module that writes the store."""
    outside = [path for path in SOURCE.rglob("*.py") if "semantic" not in path.relative_to(SOURCE).parts]
    assert len(outside) > 50
    users = [str(path) for path in outside if any(name.startswith(SEMANTIC) for name in _imports(path))]
    assert users == []
    # The check sees such an import: the package's own modules import each other.
    assert f"{SEMANTIC}.store" in _imports(SOURCE / "agentplatform" / "semantic" / "runs.py")


@pytest.fixture
def database(tmp_path: Path) -> Path:
    path = tmp_path / "agent-platform.db"
    connection = sqlite3.connect(path)
    connection.executescript(
        "CREATE TABLE platform_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);"
        "INSERT INTO platform_meta VALUES ('workspace_id', 'ws_1');"
        "CREATE TABLE notes (text TEXT NOT NULL);"
    )
    connection.close()
    return path


def _notes(store: PlatformStore) -> list[str]:
    return [row["text"] for row in store.all("SELECT text FROM notes ORDER BY rowid")]


def test_the_store_never_creates_a_database(tmp_path: Path) -> None:
    with pytest.raises(sqlite3.OperationalError):
        PlatformStore(tmp_path / "agent-platform.db")
    assert list(tmp_path.iterdir()) == []


def test_a_nested_transaction_is_part_of_the_outer_one(database: Path) -> None:
    store = PlatformStore(database)
    other = sqlite3.connect(database)

    def fail_after_an_inner_block() -> None:
        with store.transaction():
            store.run("INSERT INTO notes VALUES (?)", "outer")
            with store.transaction():
                store.run("INSERT INTO notes VALUES (?)", "inner")
            # The inner block's end committed nothing: another connection sees no row yet.
            assert other.execute("SELECT COUNT(*) FROM notes").fetchone() == (0,)
            raise RuntimeError("no")

    with pytest.raises(RuntimeError):
        fail_after_an_inner_block()
    assert _notes(store) == []
    with store.transaction():
        store.run("INSERT INTO notes VALUES (?)", "kept")
    assert _notes(store) == ["kept"]
    assert other.execute("SELECT text FROM notes").fetchall() == [("kept",)]
    other.close()
    store.close()


def test_a_search_hit_masks_a_held_value_in_its_stored_body_before_the_cut(database: Path) -> None:
    """retrieval.ts: readCut(scrubHeldSecrets(row.body).slice(0, 400), 400). A body stored before its value was held
    still holds it; the hit masks the whole body, then cuts, so no part of the value across the cut shows."""
    store = PlatformStore(database)
    store.run(
        "CREATE TABLE semantic_index (doc_id TEXT NOT NULL, workspace_id TEXT NOT NULL, kind TEXT NOT NULL, "
        "ref_json TEXT NOT NULL, title TEXT NOT NULL, body TEXT NOT NULL, phrases_json TEXT NOT NULL DEFAULT '[]', "
        "tokens TEXT NOT NULL, embedding BLOB, embedding_model TEXT, active INTEGER NOT NULL DEFAULT 1, "
        "updated_at INTEGER NOT NULL, PRIMARY KEY (workspace_id, doc_id))"
    )
    body = "a" * 392 + "4111-HELD-7777 tail"
    store.run(
        "INSERT INTO semantic_index (doc_id, workspace_id, kind, ref_json, title, body, tokens, updated_at) "
        "VALUES ('d1', 'ws_1', 'document', '{}', 'Plant notes', ?, 'turbine', 0)",
        body,
    )
    index = KnowledgeIndex(
        store, None, None, lambda: None, lambda *_: False,  # type: ignore[arg-type]
        lambda text: text.replace("4111-HELD-7777", "[held]"),
    )  # fmt: skip
    hits = asyncio.run(index.search("turbine"))
    assert [hit["text"] for hit in hits] == [("a" * 392 + "[held] tail")[:400]]
    store.close()
