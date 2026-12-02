"""`features/storage.py`: one private SQLite database per feature under `<data folder>/features/`."""

from __future__ import annotations

import os
import sqlite3
import stat
import subprocess
import sys
import threading
import time
from collections.abc import Iterator
from pathlib import Path

import pytest

from clinicle_app.features.storage import FeatureStorageError, open_feature_db

pytestmark = pytest.mark.skipif(os.name != "posix", reason="the app runs on macOS and Linux only")

MIGRATIONS = ("CREATE TABLE a (x INTEGER); INSERT INTO a VALUES (1); -- seeded once",)


@pytest.fixture(autouse=True)
def open_umask() -> Iterator[None]:
    """No umask to hide behind: a mode the module does not set itself shows as 0777 or 0666."""
    before = os.umask(0)
    yield
    os.umask(before)


def mode(path: Path) -> int:
    return stat.S_IMODE(os.lstat(path).st_mode)


def one(db: sqlite3.Connection, sql: str) -> object:
    return db.execute(sql).fetchone()[0]


def test_a_new_database_is_private_and_every_file_of_it_too(tmp_path: Path) -> None:
    with open_feature_db(tmp_path, "notes", MIGRATIONS) as db:
        folder = tmp_path / "features"
        assert mode(folder) == 0o700
        assert sorted(path.name for path in folder.iterdir()) == ["notes.db", "notes.db-shm", "notes.db-wal"]
        assert {path.name: mode(path) for path in folder.iterdir()} == dict.fromkeys(
            ("notes.db", "notes.db-shm", "notes.db-wal"), 0o600
        )
        assert one(db, "SELECT x FROM a") == 1


def test_it_opens_in_wal_with_full_sync_secure_delete_foreign_keys_and_a_five_second_wait(tmp_path: Path) -> None:
    with open_feature_db(tmp_path, "notes", MIGRATIONS) as db:
        pragmas = ("journal_mode", "synchronous", "secure_delete", "foreign_keys", "busy_timeout")
        assert [one(db, f"PRAGMA {name}") for name in pragmas] == ["wal", 2, 1, 1, 5000]
        # Autocommit, as asked: a statement outside `BEGIN` opens no transaction of its own.
        db.execute("INSERT INTO a VALUES (2)")
        assert not db.in_transaction


def test_the_connection_is_closed_afterwards_even_after_a_failure(tmp_path: Path) -> None:
    with pytest.raises(RuntimeError), open_feature_db(tmp_path, "notes", MIGRATIONS) as db:
        raise RuntimeError("the caller's own")
    with pytest.raises(sqlite3.ProgrammingError):
        db.execute("SELECT 1")


def test_looser_modes_are_tightened(tmp_path: Path) -> None:
    # As a restore or a copy by hand may leave them.
    (tmp_path / "features").mkdir(mode=0o755)
    (tmp_path / "features" / "notes.db").touch(mode=0o644)
    with open_feature_db(tmp_path, "notes", MIGRATIONS):
        assert (mode(tmp_path / "features"), mode(tmp_path / "features" / "notes.db")) == (0o700, 0o600)


def test_a_symlinked_folder_is_refused_and_nothing_is_made_behind_it(tmp_path: Path) -> None:
    elsewhere = tmp_path / "elsewhere"
    elsewhere.mkdir(mode=0o755)
    data = tmp_path / "data"
    data.mkdir()
    (data / "features").symlink_to(elsewhere)
    with pytest.raises(FeatureStorageError), open_feature_db(data, "notes", MIGRATIONS):
        pass
    assert list(elsewhere.iterdir()) == [] and mode(elsewhere) == 0o755


@pytest.mark.parametrize("target_exists", [True, False])
def test_a_symlinked_database_is_refused_and_its_target_untouched(tmp_path: Path, target_exists: bool) -> None:
    target = tmp_path / "target.db"
    if target_exists:
        target.write_bytes(b"")
        target.chmod(0o644)
    (tmp_path / "features").mkdir()
    (tmp_path / "features" / "notes.db").symlink_to(target)
    with pytest.raises(FeatureStorageError), open_feature_db(tmp_path, "notes", MIGRATIONS):
        pass
    assert target.exists() is target_exists
    if target_exists:
        assert target.read_bytes() == b"" and mode(target) == 0o644


@pytest.mark.parametrize("suffix", ["-wal", "-shm", "-journal"])
def test_a_symlinked_side_file_is_refused(tmp_path: Path, suffix: str) -> None:
    target = tmp_path / "target"
    target.write_bytes(b"kept")
    (tmp_path / "features").mkdir()
    (tmp_path / "features" / f"notes.db{suffix}").symlink_to(target)
    with pytest.raises(FeatureStorageError), open_feature_db(tmp_path, "notes", MIGRATIONS):
        pass
    assert target.read_bytes() == b"kept"


def test_anything_but_a_plain_file_is_refused(tmp_path: Path) -> None:
    (tmp_path / "features" / "notes.db").mkdir(parents=True)
    with pytest.raises(FeatureStorageError), open_feature_db(tmp_path, "notes", MIGRATIONS):
        pass


@pytest.mark.parametrize(
    "name", ["", "Notes", "1notes", "-notes", "a_b", "a/b", "../notes", "a.b", "notes\n", "a" * 41, "caf\u00e9"]
)
def test_a_bad_name_is_refused_before_anything_is_made(tmp_path: Path, name: str) -> None:
    with pytest.raises(FeatureStorageError), open_feature_db(tmp_path, name, MIGRATIONS):
        pass
    assert list(tmp_path.iterdir()) == []


@pytest.mark.parametrize("name", ["a", "a" * 40, "on-call-2"])
def test_a_good_name_is_the_files_name(tmp_path: Path, name: str) -> None:
    with open_feature_db(tmp_path, name, MIGRATIONS):
        assert (tmp_path / "features" / f"{name}.db").is_file()


def test_each_migration_runs_once_in_order(tmp_path: Path) -> None:
    for _ in range(2):
        with open_feature_db(tmp_path, "notes", MIGRATIONS) as db:
            assert (one(db, "PRAGMA user_version"), one(db, "SELECT count(*) FROM a")) == (1, 1)
    later = (*MIGRATIONS, "ALTER TABLE a ADD COLUMN y TEXT DEFAULT 'a;b'; UPDATE a SET x = x + 1")
    for _ in range(2):
        with open_feature_db(tmp_path, "notes", later) as db:
            assert db.execute("SELECT x, y FROM a").fetchall() == [(2, "a;b")]
            assert one(db, "PRAGMA user_version") == 2
            # Still the connection asked for, after the migrations ran: `BEGIN` is the caller's to say.
            assert db.isolation_level is None
            with db:
                db.execute("BEGIN IMMEDIATE")
                assert db.in_transaction
            assert not db.in_transaction


def test_a_migration_that_fails_leaves_nothing_of_any_pending_one(tmp_path: Path) -> None:
    broken = ("CREATE TABLE a (x)", "CREATE TABLE b (x); NOT SQL")
    with pytest.raises(sqlite3.OperationalError), open_feature_db(tmp_path, "notes", broken):
        pass
    with open_feature_db(tmp_path, "notes", ()) as db:
        assert (one(db, "PRAGMA user_version"), one(db, "SELECT count(*) FROM sqlite_master")) == (0, 0)


def test_a_database_a_newer_app_wrote_is_refused_and_left_as_it_is(tmp_path: Path) -> None:
    two = (*MIGRATIONS, "CREATE TABLE b (x)")
    with open_feature_db(tmp_path, "notes", two):
        pass
    with pytest.raises(FeatureStorageError), open_feature_db(tmp_path, "notes", MIGRATIONS):
        pass
    with open_feature_db(tmp_path, "notes", two) as db:
        assert one(db, "PRAGMA user_version") == 2


def test_a_migration_another_open_ran_while_this_one_waited_is_not_run_again(tmp_path: Path) -> None:
    with open_feature_db(tmp_path, "notes", ()):
        pass
    other = sqlite3.connect(tmp_path / "features" / "notes.db", isolation_level=None)
    other.execute("BEGIN IMMEDIATE")
    failures: list[BaseException] = []

    def open_it() -> None:
        try:
            with open_feature_db(tmp_path, "notes", MIGRATIONS):
                pass
        except BaseException as error:
            failures.append(error)

    waiting = threading.Thread(target=open_it)
    waiting.start()
    time.sleep(0.5)  # it has read version 0 and waits for the write lock
    assert waiting.is_alive()
    other.execute("CREATE TABLE a (x INTEGER)")
    other.execute("PRAGMA user_version = 1")
    other.execute("COMMIT")
    other.close()
    waiting.join(10)
    assert not waiting.is_alive() and failures == []


def test_many_first_requests_at_once_all_open_it(tmp_path: Path) -> None:
    """Switching a new file to WAL answers "database is locked" at once, whatever the timeout, when opens overlap."""
    failures: list[str] = []
    for round_ in range(150):
        data = tmp_path / str(round_)
        data.mkdir()
        together = threading.Barrier(12)

        def open_it(data: Path = data, together: threading.Barrier = together) -> None:
            together.wait()
            try:
                with open_feature_db(data, "notes", MIGRATIONS) as db:
                    assert one(db, "SELECT count(*) FROM a") == 1
            except Exception as error:
                failures.append(f"{type(error).__name__}: {error}")

        threads = [threading.Thread(target=open_it) for _ in range(12)]
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join()
        if failures:
            break
    assert failures == []


# Run by another process: it gets the database to itself only if no other process holds a lock on the file.
TAKE_ALONE = """
import sqlite3, sys
db = sqlite3.connect(sys.argv[1], timeout=0, isolation_level=None)
db.execute("PRAGMA locking_mode=EXCLUSIVE")
try:
    db.execute("BEGIN IMMEDIATE")
except sqlite3.OperationalError as error:
    print(error)
else:
    print("alone")
"""


def test_opening_it_again_keeps_the_locks_of_the_connections_already_open(tmp_path: Path) -> None:
    """Closing any descriptor of a file drops this process's POSIX locks on it, SQLite's among them: another process
    (a backup) would then believe nobody is on the database, and may remove its WAL under an open connection."""
    path = tmp_path / "features" / "notes.db"
    with open_feature_db(tmp_path, "notes", MIGRATIONS) as held:
        with open_feature_db(tmp_path, "notes", MIGRATIONS):
            pass
        asked = subprocess.run(
            [sys.executable, "-c", TAKE_ALONE, str(path)], capture_output=True, text=True, timeout=60, check=True
        )
        assert asked.stdout.strip() == "database is locked"
        assert one(held, "SELECT count(*) FROM a") == 1
