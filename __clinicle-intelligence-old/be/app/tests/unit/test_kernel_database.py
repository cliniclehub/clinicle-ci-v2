"""The PostgreSQL settings, retry and migration rules that need no server."""

from __future__ import annotations

import re
from pathlib import Path
from typing import cast

import pytest

pytest.importorskip("sqlalchemy")
pytest.importorskip("psycopg2")

import sqlalchemy as sa
from sqlalchemy.exc import OperationalError

from clinicle_app.kernel import database, migrate

ENV = {"OMB_DB_HOST": "db", "OMB_DB_NAME": "clinicle", "OMB_DB_USER": "clinicle_app", "OMB_DB_PASSWORD": "s3cret@/:"}


def test_no_host_means_no_database() -> None:
    assert database.DatabaseSettings.from_environ({"OMB_DB_PASSWORD": "x"}) is None


def test_the_password_comes_from_a_file_and_is_never_shown(tmp_path: Path) -> None:
    file = tmp_path / "password"
    file.write_text("from-file-pw\n")
    env = {**ENV, "OMB_DB_PASSWORD": "", "OMB_DB_PASSWORD_FILE": str(file)}
    settings = database.DatabaseSettings.from_environ(env)
    assert settings is not None
    assert (settings.url.password, settings.url.port) == ("from-file-pw", 5432)
    for shown in (repr(settings), str(settings.url), repr(database.build_engine(settings, "test"))):
        assert "from-file-pw" not in shown


@pytest.mark.parametrize(
    "change",
    [
        {"OMB_DB_NAME": ""},
        {"OMB_DB_USER": ""},
        {"OMB_DB_PASSWORD": ""},
        {"OMB_DB_PORT": "abc"},
        {"OMB_DB_PORT": "70000"},
        {"OMB_DB_PASSWORD_FILE": "/nonexistent"},
        {"OMB_DB_PASSWORD": "", "OMB_DB_PASSWORD_FILE": "/nonexistent"},
    ],
)
def test_a_half_set_database_is_refused_without_naming_the_password(change: dict[str, str]) -> None:
    with pytest.raises(database.DatabaseSettingsError) as refused:
        database.DatabaseSettings.from_environ({**ENV, **change})
    assert "s3cret" not in str(refused.value)


class _Down:
    def __init__(self) -> None:
        self.tries = 0

    def connect(self) -> None:
        self.tries += 1
        raise OperationalError("SELECT 1", {}, OSError("refused"))


def test_an_unreachable_database_is_tried_three_times_then_unavailable() -> None:
    engine, waits = _Down(), list[float]()
    db = database.Database(cast("sa.Engine", engine), sleep=waits.append)
    with pytest.raises(database.DatabaseUnavailable), db.transaction():
        pytest.fail("no connection, no block")
    assert (engine.tries, waits) == (3, [1.0, 2.0])


def _migrations(*names: str) -> list[migrate.Migration]:
    return [migrate.Migration(name, f"SELECT '{name}';") for name in names]


def test_only_what_is_missing_is_pending() -> None:
    first, second = _migrations("0001_a.sql", "0002_b.sql")
    assert migrate.pending({}, [first, second]) == [first, second]
    assert migrate.pending({first.name: first.checksum}, [first, second]) == [second]


@pytest.mark.parametrize(
    ("applied", "message"),
    [
        ({"0002_b.sql": "other"}, "changed after"),
        ({"0009_z.sql": "x"}, "newer than this version"),
        ({"0002_b.sql": _migrations("0002_b.sql")[0].checksum}, "numbered before"),
    ],
)
def test_a_database_these_files_did_not_build_is_refused(applied: dict[str, str], message: str) -> None:
    with pytest.raises(migrate.MigrationError, match=message):
        migrate.pending(applied, _migrations("0001_a.sql", "0002_b.sql"))


def test_the_shipped_migrations_leave_the_transaction_to_the_runner() -> None:
    shipped = migrate.discover()
    assert shipped
    for migration in shipped:
        assert not re.search(r"(?im)^\s*(begin|commit|rollback)\s*(transaction|work)?\s*;", migration.sql), (
            migration.name
        )
