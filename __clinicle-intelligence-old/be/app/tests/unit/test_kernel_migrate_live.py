"""Migrations and role limits against a real, throwaway PostgreSQL made by devops/deploy/postgres/init-roles.sh.

Opt-in: OMB_TEST_DB_PORT (on 127.0.0.1), OMB_TEST_DB_NAME (ending "_test", because its schema is dropped),
OMB_TEST_DB_OWNER_PASSWORD and OMB_TEST_DB_APP_PASSWORD; OMB_TEST_DB_ADMIN_PASSWORD (the superuser) for the tests that
change a role.
"""

from __future__ import annotations

import os
import shutil
from collections.abc import Generator
from pathlib import Path

import pytest

pytest.importorskip("sqlalchemy")
pytest.importorskip("psycopg2")

import sqlalchemy as sa
from sqlalchemy.exc import ProgrammingError

from clinicle_app.kernel import database, migrate

PORT, NAME = os.environ.get("OMB_TEST_DB_PORT", ""), os.environ.get("OMB_TEST_DB_NAME", "")

pytestmark = [
    pytest.mark.live,
    pytest.mark.skipif(not (PORT and NAME.endswith("_test")), reason="set the OMB_TEST_DB_* variables"),
]


def _env(role: str) -> dict[str, str]:
    password = os.environ[f"OMB_TEST_DB_{role.upper()}_PASSWORD"]
    return {
        "OMB_DB_HOST": "127.0.0.1",
        "OMB_DB_PORT": PORT,
        "OMB_DB_NAME": NAME,
        "OMB_DB_USER": f"clinicle_{role}",
        "OMB_DB_PASSWORD": password,
    }


def _engine(role: str) -> sa.Engine:
    settings = database.DatabaseSettings.from_environ(_env(role))
    assert settings is not None
    return database.build_engine(settings, "test")


@pytest.fixture
def owner() -> Generator[sa.Engine]:
    engine = _engine("owner")
    with engine.begin() as connection:
        connection.exec_driver_sql("DROP SCHEMA IF EXISTS clinicle CASCADE")
    yield engine
    engine.dispose()


@pytest.fixture
def app() -> Generator[sa.Engine]:
    engine = _engine("app")
    yield engine
    engine.dispose()


def _files(tmp_path: Path, **more: str) -> Path:
    directory = tmp_path / "migrations"
    shutil.copytree(migrate.MIGRATIONS, directory, dirs_exist_ok=True)
    for name, sql in more.items():
        (directory / f"{name.removeprefix('m')}.sql").write_text(sql)
    return directory


def test_applying_twice_changes_nothing(owner: sa.Engine) -> None:
    names = [migration.name for migration in migrate.discover()]
    assert migrate.status(owner) == names
    assert migrate.apply(owner, "clinicle_app") == names
    assert migrate.apply(owner, "clinicle_app") == []
    assert migrate.status(owner) == []


def test_a_changed_file_is_refused(owner: sa.Engine, tmp_path: Path) -> None:
    directory = _files(tmp_path, m0002_t="CREATE TABLE clinicle.t (n int);")
    migrate.apply(owner, "clinicle_app", directory)
    (directory / "0002_t.sql").write_text("CREATE TABLE clinicle.t (n bigint);")
    with pytest.raises(migrate.MigrationError, match="changed after"):
        migrate.apply(owner, "clinicle_app", directory)


def test_a_failing_file_leaves_nothing_of_the_run(owner: sa.Engine, tmp_path: Path) -> None:
    directory = _files(tmp_path, m0002_t="CREATE TABLE clinicle.t (n int);", m0003_bad="SELECT * FROM clinicle.absent;")
    with pytest.raises(ProgrammingError):
        migrate.apply(owner, "clinicle_app", directory)
    with owner.connect() as connection:
        assert connection.execute(sa.text("SELECT to_regclass('clinicle.t')")).scalar() is None
        assert connection.execute(sa.text("SELECT to_regclass('clinicle.schema_migrations')")).scalar() is None


def test_a_percent_sign_in_a_file_is_sql(owner: sa.Engine, tmp_path: Path) -> None:
    directory = _files(tmp_path, m0002_p="CREATE TABLE clinicle.p (n text CHECK (n LIKE 'a%'));")
    assert "0002_p.sql" in migrate.apply(owner, "clinicle_app", directory)


def test_the_app_role_has_the_rows_and_not_the_tables(owner: sa.Engine, app: sa.Engine, tmp_path: Path) -> None:
    migrate.apply(owner, "clinicle_app", _files(tmp_path, m0002_t="CREATE TABLE clinicle.t (id serial, n int);"))
    with database.Database(app).transaction() as connection:
        connection.exec_driver_sql("INSERT INTO clinicle.t (n) VALUES (1)")
        connection.exec_driver_sql("UPDATE clinicle.t SET n = 2")
        assert connection.execute(sa.text("SELECT n FROM clinicle.t")).scalar() == 2
        connection.exec_driver_sql("DELETE FROM clinicle.t")
    for statement in (
        "CREATE TABLE clinicle.mine (n int)",
        "CREATE TABLE public.mine (n int)",
        "CREATE SCHEMA mine",
        "ALTER TABLE clinicle.t ADD COLUMN m int",
        "DROP TABLE clinicle.t",
        "TRUNCATE clinicle.t",
        "DELETE FROM clinicle.schema_migrations",
    ):
        with pytest.raises(ProgrammingError, match="InsufficientPrivilege"), app.begin() as connection:
            connection.exec_driver_sql(statement)


@pytest.mark.parametrize("role", ["clinicle_owner", "postgres", "nobody_here", 'x"; DROP SCHEMA clinicle; --'])
def test_only_a_limited_role_can_be_the_apps(owner: sa.Engine, role: str) -> None:
    with pytest.raises(migrate.MigrationError):
        migrate.apply(owner, role)


@pytest.mark.parametrize("gift", ["GRANT clinicle_owner TO clinicle_app", "ALTER ROLE clinicle_app CREATEROLE"])
def test_an_app_role_given_a_way_to_the_tables_is_refused(owner: sa.Engine, gift: str) -> None:
    admin = os.environ.get("OMB_TEST_DB_ADMIN_PASSWORD", "")
    if not admin:
        pytest.skip("set OMB_TEST_DB_ADMIN_PASSWORD to change a role")
    superuser = sa.create_engine(owner.url.set(username="postgres", password=admin))
    try:
        with superuser.begin() as connection:
            connection.exec_driver_sql(gift)
        with pytest.raises(migrate.MigrationError, match="must exist"):
            migrate.apply(owner, "clinicle_app")
    finally:
        with superuser.begin() as connection:
            connection.exec_driver_sql("REVOKE clinicle_owner FROM clinicle_app")
            connection.exec_driver_sql("ALTER ROLE clinicle_app NOCREATEROLE")
        superuser.dispose()


def test_the_command_reports_and_applies(owner: sa.Engine, capsys: pytest.CaptureFixture[str]) -> None:
    env = _env("owner")
    assert migrate.main(["status"], env) == 1
    assert migrate.main(["apply"], env) == 0
    assert migrate.main(["status"], env) == 0
    assert migrate.main(["status"], {**env, "OMB_DB_PASSWORD": "wrong-pw-value"}) == 2
    printed = capsys.readouterr()
    assert "wrong-pw-value" not in printed.out + printed.err
    assert env["OMB_DB_PASSWORD"] not in printed.out + printed.err
