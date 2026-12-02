"""One SQLite database for each feature: `<data folder>/features/<name>.db`.

A feature stores here and nowhere else, so the server's backup and restore can carry every feature's database with no
code per feature (never under `python-app/`, which a backup leaves out).
"""

from __future__ import annotations

import contextlib
import json
import os
import re
import sqlite3
import stat
import sys
import threading
from collections.abc import Callable, Generator, Sequence
from pathlib import Path
from typing import Final

BUSY_TIMEOUT_S: float = 5.0
# How long the checkpoint after a delete waits for a reader: it holds the write lock meanwhile, and so every write.
CHECKPOINT_BUSY_MS: Final = 100
_NAME: Final = re.compile(r"[a-z][a-z0-9-]{0,39}")
# One open at a time. Opens that overlap on a new file fail at once with "database is locked" as it is switched to WAL,
# and `_own_files` closes a descriptor, which must not happen once any connection holds the file.
_OPENING: Final = threading.Lock()


class FeatureStorageError(Exception):
    """A feature's database is not opened. The message holds nothing a row holds."""


def _own(path: Path, is_kind: Callable[[int], bool], mode: int) -> None:
    """Refuses a link, or anything but the kind meant, and sets the mode. By path, never through a descriptor: closing
    any descriptor of a database drops the locks SQLite holds on it in this process."""
    found = os.lstat(path).st_mode
    if not is_kind(found):
        raise FeatureStorageError(f"{path.name} is a link, or not the file or folder it should be")
    if stat.S_IMODE(found) != mode:
        os.chmod(path, mode)


def _own_files(folder: Path, path: Path) -> None:
    folder.mkdir(mode=0o700, exist_ok=True)
    _own(folder, stat.S_ISDIR, 0o700)
    # Made here so it is never wider than 0600; SQLite gives its -wal and -shm the same mode.
    with contextlib.suppress(FileExistsError):
        os.close(os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600))
    _own(path, stat.S_ISREG, 0o600)
    for suffix in ("-wal", "-shm", "-journal"):
        if path.with_name(path.name + suffix).is_symlink():
            raise FeatureStorageError(f"{path.name}{suffix} is a link")


def _version(db: sqlite3.Connection) -> int:
    return int(db.execute("PRAGMA user_version").fetchone()[0])


def _migrate(db: sqlite3.Connection, migrations: Sequence[str]) -> None:
    """Runs the scripts the database has not had, all in one transaction; `user_version` counts them."""
    if _version(db) == len(migrations):
        return
    db.autocommit = True  # otherwise executescript commits the open transaction before it runs
    db.execute("BEGIN IMMEDIATE")
    done = _version(db)  # again, under the write lock
    if done > len(migrations):
        raise FeatureStorageError("a newer version of the app wrote this database")
    for script in migrations[done:]:
        db.executescript(script)
    db.execute(f"PRAGMA user_version = {len(migrations)}")
    db.execute("COMMIT")
    db.autocommit = sqlite3.LEGACY_TRANSACTION_CONTROL


@contextlib.contextmanager
def open_feature_db(data_dir: Path, name: str, migrations: Sequence[str]) -> Generator[sqlite3.Connection]:
    """The feature's database, migrated, for one piece of work in the calling thread; closed afterwards.

    `migrations` only ever grows at its end. A script holds no BEGIN or COMMIT. The connection is in autocommit: write
    inside `with db:` after `db.execute("BEGIN IMMEDIATE")`, so a write is one whole transaction or nothing.
    """
    if not _NAME.fullmatch(name):
        raise FeatureStorageError("a feature's database name is a-z, then up to 39 of a-z, 0-9 and -")
    folder = data_dir / "features"
    path = folder / f"{name}.db"
    with _OPENING:
        _own_files(folder, path)
        uri = path.absolute().as_uri() + "?mode=rw"
        db = sqlite3.connect(uri, uri=True, timeout=BUSY_TIMEOUT_S, isolation_level=None)
        try:
            if db.execute("PRAGMA journal_mode=WAL").fetchone()[0] != "wal":
                raise FeatureStorageError("the database cannot use WAL")
            for pragma in ("synchronous=FULL", "secure_delete=ON", "foreign_keys=ON"):
                db.execute(f"PRAGMA {pragma}")
            _migrate(db, migrations)
        except BaseException:
            db.close()  # rolls back what a failed migration left open
            raise
    try:
        yield db
    finally:
        db.close()


def empty_wal(db: sqlite3.Connection, name: str) -> None:
    """Call after a delete has committed. `secure_delete` zeroes what is deleted in the newest pages only: the database
    file and earlier frames of its WAL keep the old ones until the WAL is moved in and emptied. Never fails the delete:
    while a reader or writer is in the way (or on any SQLite error) the old pages stay for now, and it is logged. It
    waits for them only CHECKPOINT_BUSY_MS, as it holds other writes back meanwhile."""
    try:
        db.execute(f"PRAGMA busy_timeout = {CHECKPOINT_BUSY_MS}")
        try:
            busy = bool(db.execute("PRAGMA wal_checkpoint(TRUNCATE)").fetchone()[0])
        finally:
            db.execute(f"PRAGMA busy_timeout = {int(BUSY_TIMEOUT_S * 1000)}")
    except sqlite3.Error:
        busy = True
    if busy:
        line = {"service": "clinicle-app", "event": "feature-wal-not-emptied", "database": name}
        print(json.dumps(line), file=sys.stderr, flush=True)
