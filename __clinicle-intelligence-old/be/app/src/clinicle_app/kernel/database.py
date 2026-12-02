"""The app's own PostgreSQL database, for server installs. Off unless OMB_DB_HOST is set.

This is not the customer's database: those stay external and read-only.
"""

from __future__ import annotations

import time
from collections.abc import Callable, Generator, Mapping
from contextlib import contextmanager
from dataclasses import dataclass
from pathlib import Path

import sqlalchemy as sa
from sqlalchemy.exc import OperationalError

SCHEMA = "clinicle"
_RETRY_WAITS_S = (1.0, 2.0)


class DatabaseSettingsError(ValueError):
    pass


class DatabaseUnavailable(RuntimeError):
    pass


@dataclass(frozen=True)
class DatabaseSettings:
    url: sa.URL
    """Its repr and str hide the password."""

    @classmethod
    def from_environ(cls, environ: Mapping[str, str]) -> DatabaseSettings | None:
        """OMB_DB_HOST, OMB_DB_PORT (5432), OMB_DB_NAME, OMB_DB_USER, and OMB_DB_PASSWORD_FILE or OMB_DB_PASSWORD."""
        host = environ.get("OMB_DB_HOST", "").strip()
        if not host:
            return None
        port = environ.get("OMB_DB_PORT", "").strip() or "5432"
        if not (port.isascii() and port.isdigit() and 0 < int(port) < 65536):
            raise DatabaseSettingsError("OMB_DB_PORT must be a port number")
        return cls(
            sa.URL.create(
                "postgresql+psycopg2",
                username=_required(environ, "OMB_DB_USER"),
                password=_password(environ),
                host=host,
                port=int(port),
                database=_required(environ, "OMB_DB_NAME"),
            )
        )


def _required(environ: Mapping[str, str], name: str) -> str:
    value = environ.get(name, "").strip()
    if not value:
        raise DatabaseSettingsError(f"{name} is not set")
    return value


def _password(environ: Mapping[str, str]) -> str:
    file, value = environ.get("OMB_DB_PASSWORD_FILE", "").strip(), environ.get("OMB_DB_PASSWORD", "")
    if file and value:
        raise DatabaseSettingsError("set OMB_DB_PASSWORD_FILE or OMB_DB_PASSWORD, not both")
    if file:
        try:
            value = Path(file).read_text(encoding="utf-8").rstrip("\r\n")
        except (OSError, UnicodeError):
            raise DatabaseSettingsError("OMB_DB_PASSWORD_FILE cannot be read") from None
    if not value:
        raise DatabaseSettingsError("the database password is empty")
    return value


def build_engine(settings: DatabaseSettings, application_name: str) -> sa.Engine:
    return sa.create_engine(
        settings.url,
        pool_pre_ping=True,
        pool_size=5,
        max_overflow=5,
        pool_timeout=10,
        pool_recycle=1800,
        # Bound values may be personal data: they stay out of error messages and logs.
        hide_parameters=True,
        connect_args={
            "connect_timeout": 5,
            "application_name": application_name,
            "options": "-c statement_timeout=30000 -c timezone=UTC",
        },
    )


class Database:
    def __init__(self, engine: sa.Engine, sleep: Callable[[float], None] = time.sleep) -> None:
        self.engine = engine
        self._sleep = sleep

    @contextmanager
    def transaction(self) -> Generator[sa.Connection]:
        """Committed when the block ends, rolled back when it raises. Only connecting is retried, never the block."""
        with self._connect() as connection, connection.begin():
            yield connection

    def _connect(self) -> sa.Connection:
        for wait in _RETRY_WAITS_S:
            try:
                return self.engine.connect()
            except OperationalError:
                self._sleep(wait)
        try:
            return self.engine.connect()
        except OperationalError as error:
            raise DatabaseUnavailable("the database cannot be reached") from error
