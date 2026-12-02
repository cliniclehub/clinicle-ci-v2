"""Applies the SQL files in migrations/: `python -m clinicle_app.kernel.migrate status|apply`.

`apply` runs as the role that owns the database. The app's own role (OMB_DB_APP_USER, "clinicle_app") gets the rows and
never the tables. Everything pending runs in one transaction, so a file holds no BEGIN or COMMIT.
"""

from __future__ import annotations

import argparse
import hashlib
import os
import re
import sys
from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from pathlib import Path

import sqlalchemy as sa
from sqlalchemy.exc import SQLAlchemyError

from .database import SCHEMA, DatabaseSettings, DatabaseSettingsError, build_engine

MIGRATIONS = Path(__file__).with_name("migrations")
_FILE_NAME = re.compile(r"[0-9]{4}_[a-z0-9_]+\.sql")
_ROLE_NAME = re.compile(r"[a-z_][a-z0-9_]{0,62}")
_LOCK_KEY = 0x636C696E
_TABLE = f"{SCHEMA}.schema_migrations"


class MigrationError(RuntimeError):
    pass


@dataclass(frozen=True)
class Migration:
    name: str
    sql: str

    @property
    def checksum(self) -> str:
        return hashlib.sha256(self.sql.encode()).hexdigest()


def discover(directory: Path = MIGRATIONS) -> list[Migration]:
    paths = sorted(directory.glob("*.sql"))
    if any(not _FILE_NAME.fullmatch(path.name) for path in paths):
        raise MigrationError("a migration is named NNNN_words.sql")
    if len({path.name[:4] for path in paths}) != len(paths):
        raise MigrationError("two migrations have the same number")
    # read_text turns CRLF into LF, so a Windows checkout has the same checksums.
    return [Migration(path.name, path.read_text(encoding="utf-8")) for path in paths]


def pending(applied: Mapping[str, str], migrations: Sequence[Migration]) -> list[Migration]:
    """What to run. Refuses a database that these files did not build."""
    unknown = sorted(set(applied) - {migration.name for migration in migrations})
    if unknown:
        raise MigrationError(f"the database is newer than this version: {', '.join(unknown)}")
    changed = [m.name for m in migrations if m.name in applied and applied[m.name] != m.checksum]
    if changed:
        raise MigrationError(f"changed after it was applied: {', '.join(changed)}")
    waiting = [m for m in migrations if m.name not in applied]
    if applied and waiting and waiting[0].name < max(applied):
        raise MigrationError(f"numbered before a migration already applied: {waiting[0].name}")
    return waiting


def _applied(connection: sa.Connection) -> dict[str, str]:
    if connection.execute(sa.text("SELECT to_regclass(:table)"), {"table": _TABLE}).scalar() is None:
        return {}
    rows = connection.execute(sa.text(f"SELECT name, checksum FROM {_TABLE}"))  # noqa: S608
    return {str(name): str(checksum) for name, checksum in rows}


def _prepare(connection: sa.Connection, app_user: str) -> None:
    if not _ROLE_NAME.fullmatch(app_user):
        raise MigrationError("OMB_DB_APP_USER is not a role name")
    role = connection.execute(
        sa.text(
            "SELECT rolsuper OR rolcreaterole OR pg_has_role(rolname, current_user, 'MEMBER') "
            "FROM pg_roles WHERE rolname = :name"
        ),
        {"name": app_user},
    ).first()
    # A superuser, a role maker, or the owner or its member as the app's role could change or drop every table.
    if role is None or role[0]:
        raise MigrationError(
            f"the app's role {app_user} must exist, and be no superuser, role maker, migrating role or member of it"
        )
    for statement in (
        f"CREATE SCHEMA IF NOT EXISTS {SCHEMA}",
        f"CREATE TABLE IF NOT EXISTS {_TABLE} (name text PRIMARY KEY, checksum text NOT NULL, "
        "applied_at timestamptz NOT NULL DEFAULT now())",
        f'GRANT USAGE ON SCHEMA {SCHEMA} TO "{app_user}"',
        f'GRANT SELECT ON {_TABLE} TO "{app_user}"',
        f'ALTER DEFAULT PRIVILEGES IN SCHEMA {SCHEMA} GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO "{app_user}"',
        f'ALTER DEFAULT PRIVILEGES IN SCHEMA {SCHEMA} GRANT USAGE, SELECT ON SEQUENCES TO "{app_user}"',
    ):
        connection.exec_driver_sql(statement)


def apply(engine: sa.Engine, app_user: str, directory: Path = MIGRATIONS) -> list[str]:
    migrations = discover(directory)
    with engine.begin() as connection:
        connection.exec_driver_sql("SET LOCAL statement_timeout = 0")
        # Two runners at once: the second waits, then finds nothing to do.
        connection.execute(sa.text("SELECT pg_advisory_xact_lock(:key)"), {"key": _LOCK_KEY})
        _prepare(connection, app_user)
        waiting = pending(_applied(connection), migrations)
        for migration in waiting:
            # no_parameters: a % in the file is SQL, not a placeholder.
            connection.exec_driver_sql(migration.sql, execution_options={"no_parameters": True})
            connection.execute(
                sa.text(f"INSERT INTO {_TABLE} (name, checksum) VALUES (:name, :checksum)"),  # noqa: S608
                {"name": migration.name, "checksum": migration.checksum},
            )
    return [migration.name for migration in waiting]


def status(engine: sa.Engine, directory: Path = MIGRATIONS) -> list[str]:
    """The migrations not yet applied. Changes nothing."""
    with engine.connect() as connection:
        return [migration.name for migration in pending(_applied(connection), discover(directory))]


def main(argv: Sequence[str] | None = None, environ: Mapping[str, str] | None = None) -> int:
    """Exit 0 when up to date, 1 when `status` finds work to do, 2 on a refusal or an error."""
    env = os.environ if environ is None else environ
    parser = argparse.ArgumentParser(prog="clinicle_app.kernel.migrate")
    parser.add_argument("command", choices=("status", "apply"))
    command: str = parser.parse_args(argv).command
    try:
        settings = DatabaseSettings.from_environ(env)
        if settings is None:
            raise DatabaseSettingsError("OMB_DB_HOST is not set")
        engine = build_engine(settings, "clinicle-migrate")
        try:
            if command == "apply":
                names = apply(engine, env.get("OMB_DB_APP_USER", "").strip() or "clinicle_app")
                print(f"applied: {', '.join(names) or 'nothing to do'}")
                return 0
            names = status(engine)
            print(f"pending: {', '.join(names) or 'none'}")
            return 1 if names else 0
        finally:
            engine.dispose()
    except (DatabaseSettingsError, MigrationError, SQLAlchemyError) as error:
        print(f"migrate: {error}", file=sys.stderr)
        return 2


if __name__ == "__main__":
    sys.exit(main())
