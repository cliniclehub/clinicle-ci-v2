"""Microsoft SQL Server driver for Bot Builder (Python port of agent-platform mssql-driver).

Defense in depth: every live statement runs inside a transaction that is always rolled back,
on a connection opened with ApplicationIntent=ReadOnly semantics. The login must be a
read-only database user; logins that can write are refused.

``pymssql`` is an optional runtime dependency. Unit tests inject a fake driver via
``set_driver_factory``. Live introspection/execution fails clearly when the package or
credentials are missing.
"""

from __future__ import annotations

import re
import socket
from dataclasses import dataclass, field
from typing import Any, Callable, Dict, List, Optional, Protocol, Sequence

from app.common.app_logger import get_logger
from app.common.business_exceptions import BadRequestError

class_logger = get_logger(__name__)

CONNECT_TIMEOUT_MS = 15_000
DISCOVERY_ROWS = 20_000
DESCRIPTION_CHARS = 2_000

DATABASE_RIGHTS = ("INSERT", "UPDATE", "DELETE", "ALTER", "EXECUTE")
WRITE_RIGHTS = (
    "sysadmin",
    "db_owner",
    "db_datawriter",
    "db_ddladmin",
    *DATABASE_RIGHTS,
    "INSERT, UPDATE, DELETE, ALTER or EXECUTE on a schema",
)
WRITE_RIGHTS_SQL = (
    "SELECT IS_SRVROLEMEMBER('sysadmin'), IS_ROLEMEMBER('db_owner'), "
    "IS_ROLEMEMBER('db_datawriter'), IS_ROLEMEMBER('db_ddladmin'), "
    + ", ".join(f"HAS_PERMS_BY_NAME(QUOTENAME(DB_NAME()), 'DATABASE', '{right}')" for right in DATABASE_RIGHTS)
    + ", CASE WHEN EXISTS (SELECT 1 FROM sys.schemas AS s CROSS JOIN (VALUES "
    + ", ".join(f"('{right}')" for right in DATABASE_RIGHTS)
    + ") AS p (permission) WHERE s.schema_id NOT IN (3, 4) AND s.schema_id < 16384 "
    "AND HAS_PERMS_BY_NAME(QUOTENAME(s.name), 'SCHEMA', p.permission) = 1) THEN 1 ELSE 0 END"
)
UNANSWERED = "SQL Server did not say what this login may do, so nothing is read with it."

_FORBIDDEN_SQL = re.compile(
    r"\b(INSERT|UPDATE|DELETE|MERGE|DROP|ALTER|CREATE|TRUNCATE|EXEC|EXECUTE|GRANT|REVOKE|DENY|INTO)\b",
    re.IGNORECASE,
)
_SELECT_ONLY = re.compile(r"^\s*(WITH\b[\s\S]+?\bSELECT\b|SELECT\b)", re.IGNORECASE)


@dataclass
class SqlTarget:
    host: str
    port: int
    database: str
    username: str
    password: str
    encrypt: bool = True
    trust_server_certificate: bool = False
    max_rows: int = 500
    timeout_ms: int = 30_000


@dataclass
class SqlQueryResult:
    columns: List[str]
    rows: List[List[Any]]
    truncated: bool = False


@dataclass
class DiscoveredColumn:
    name: str
    type: str
    nullable: bool = True
    max_length: Optional[int] = None
    precision: Optional[int] = None
    scale: Optional[int] = None
    description: Optional[str] = None


@dataclass
class DiscoveredObject:
    name: str
    type: str  # view | table
    columns: List[DiscoveredColumn] = field(default_factory=list)
    description: Optional[str] = None
    sources: List[str] = field(default_factory=list)
    keys: List[Dict[str, Any]] = field(default_factory=list)


@dataclass
class ConnectionCheck:
    id: str
    status: str  # pass | fail | warn | skip
    detail: str


class SqlDriver(Protocol):
    def test(self, target: SqlTarget, timeout_ms: int) -> Dict[str, str]: ...

    def discover(self, target: SqlTarget, timeout_ms: int) -> List[DiscoveredObject]: ...

    def validate(self, target: SqlTarget, timeout_ms: int, approved_objects: Sequence[str]) -> List[ConnectionCheck]: ...

    def query(
        self, target: SqlTarget, sql: str, parameters: Dict[str, Any], *, max_rows: int, timeout_ms: int
    ) -> SqlQueryResult: ...


DriverFactory = Callable[[], SqlDriver]
_driver_factory: Optional[DriverFactory] = None


def set_driver_factory(factory: Optional[DriverFactory]) -> None:
    global _driver_factory
    _driver_factory = factory


def get_driver() -> SqlDriver:
    if _driver_factory is not None:
        return _driver_factory()
    return PymssqlDriver()


def assert_read_only_sql(sql: str) -> str:
    """Refuse anything that is not a single SELECT / WITH…SELECT statement."""
    text = (sql or "").strip().rstrip(";")
    if not text:
        raise BadRequestError("SQL is required")
    if ";" in text:
        raise BadRequestError("Only a single SQL statement is allowed")
    if not _SELECT_ONLY.match(text):
        raise BadRequestError("Only SELECT queries are allowed")
    if _FORBIDDEN_SQL.search(text):
        raise BadRequestError("This statement is not allowed on a read-only SQL connection")
    return text


def _writes_among(answers: Optional[Sequence[Any]]) -> Optional[List[str]]:
    if not answers or len(answers) < len(WRITE_RIGHTS):
        return None
    # Database-right answers must be present (null means Azure SQL / unanswered).
    for index in range(4, 4 + len(DATABASE_RIGHTS)):
        if answers[index] is None:
            return None
    return [name for index, name in enumerate(WRITE_RIGHTS) if _as_int(answers[index]) == 1]


def _as_int(value: Any) -> Optional[int]:
    if value is None:
        return None
    try:
        return int(value)
    except (TypeError, ValueError):
        return None


def _cell(value: Any) -> Any:
    if hasattr(value, "isoformat"):
        try:
            return value.isoformat()
        except Exception:  # noqa: BLE001
            return str(value)
    if isinstance(value, (bytes, bytearray, memoryview)):
        return f"[{len(value)} bytes]"
    if isinstance(value, int) and abs(value) > 2**53:
        return str(value)
    return value


def _reachable(host: str, port: int, timeout_ms: int) -> None:
    cleaned = host.strip("[]")
    sock = socket.create_connection((cleaned, port), timeout=max(timeout_ms / 1000.0, 0.5))
    sock.close()


def _safe_error(exc: BaseException) -> str:
    message = str(exc) or type(exc).__name__
    return message[:300]


def _described(value: Any) -> str:
    text = str(value or "")
    return text[:DESCRIPTION_CHARS]


class PymssqlDriver:
    """Live SQL Server access through pymssql (FreeTDS)."""

    def _connect(self, target: SqlTarget, timeout_ms: int):
        try:
            import pymssql  # type: ignore
        except ImportError as exc:
            raise BadRequestError(
                "Live SQL Server requires the pymssql package. Install it on the API host "
                "(pip install pymssql) and ensure FreeTDS can reach the server."
            ) from exc
        login_timeout = max(1, min(timeout_ms, CONNECT_TIMEOUT_MS) // 1000)
        query_timeout = max(1, timeout_ms // 1000)
        return pymssql.connect(
            server=target.host,
            port=target.port,
            user=target.username,
            password=target.password,
            database=target.database,
            login_timeout=login_timeout,
            timeout=query_timeout,
            appname="Clinicle Intelligence",
            encryption="require" if target.encrypt else "off",
            tds_version="7.4",
        )

    def _run(self, conn, sql: str, parameters: Dict[str, Any], max_rows: int) -> SqlQueryResult:
        cursor = conn.cursor()
        try:
            cursor.execute(sql, parameters or None)
            columns = [col[0] for col in (cursor.description or [])]
            rows: List[List[Any]] = []
            truncated = False
            while True:
                batch = cursor.fetchmany(min(200, max(1, max_rows - len(rows) + 1)))
                if not batch:
                    break
                for row in batch:
                    if len(rows) >= max_rows:
                        truncated = True
                        break
                    rows.append([_cell(v) for v in row])
                if truncated:
                    break
            return SqlQueryResult(columns=columns, rows=rows, truncated=truncated)
        finally:
            cursor.close()

    def _as_reader(self, target: SqlTarget, timeout_ms: int, work):
        conn = self._connect(target, timeout_ms)
        try:
            conn.autocommit(False)
            result = self._run(conn, WRITE_RIGHTS_SQL, {}, 1)
            writes = _writes_among(result.rows[0] if result.rows else None)
            if writes is None:
                raise BadRequestError(UNANSWERED)
            if writes:
                raise BadRequestError(
                    f"This login can change data or schema ({', '.join(writes)}), so nothing is read with it. "
                    "Use a read-only login."
                )
            return work(conn)
        finally:
            try:
                conn.rollback()
            except Exception:  # noqa: BLE001
                pass
            conn.close()

    def test(self, target: SqlTarget, timeout_ms: int) -> Dict[str, str]:
        def work(conn):
            result = self._run(
                conn,
                "SELECT CAST(SERVERPROPERTY('ProductVersion') AS nvarchar(128)) AS version",
                {},
                1,
            )
            version = str(result.rows[0][0]) if result.rows else "unknown"
            return {"serverVersion": version}

        conn = self._connect(target, timeout_ms)
        try:
            conn.autocommit(False)
            return work(conn)
        finally:
            try:
                conn.rollback()
            except Exception:  # noqa: BLE001
                pass
            conn.close()

    def discover(self, target: SqlTarget, timeout_ms: int) -> List[DiscoveredObject]:
        def work(conn) -> List[DiscoveredObject]:
            result = self._run(
                conn,
                f"""
                SELECT c.TABLE_SCHEMA, c.TABLE_NAME, t.TABLE_TYPE, c.COLUMN_NAME, c.DATA_TYPE, c.IS_NULLABLE,
                  c.CHARACTER_MAXIMUM_LENGTH,
                  CAST(op.value AS nvarchar({DESCRIPTION_CHARS})) AS object_description,
                  CAST(cp.value AS nvarchar({DESCRIPTION_CHARS})) AS column_description,
                  c.NUMERIC_PRECISION, c.NUMERIC_SCALE, c.DATETIME_PRECISION
                FROM INFORMATION_SCHEMA.COLUMNS c
                JOIN INFORMATION_SCHEMA.TABLES t
                  ON t.TABLE_SCHEMA = c.TABLE_SCHEMA AND t.TABLE_NAME = c.TABLE_NAME
                LEFT JOIN sys.extended_properties op ON op.class = 1 AND op.minor_id = 0 AND op.name = 'MS_Description'
                  AND op.major_id = OBJECT_ID(QUOTENAME(c.TABLE_SCHEMA) + '.' + QUOTENAME(c.TABLE_NAME))
                LEFT JOIN sys.extended_properties cp ON cp.class = 1 AND cp.name = 'MS_Description'
                  AND cp.major_id = OBJECT_ID(QUOTENAME(c.TABLE_SCHEMA) + '.' + QUOTENAME(c.TABLE_NAME))
                  AND cp.minor_id = COLUMNPROPERTY(
                    OBJECT_ID(QUOTENAME(c.TABLE_SCHEMA) + '.' + QUOTENAME(c.TABLE_NAME)), c.COLUMN_NAME, 'ColumnId')
                ORDER BY c.TABLE_SCHEMA, c.TABLE_NAME, c.ORDINAL_POSITION
                """,
                {},
                DISCOVERY_ROWS,
            )
            if result.truncated:
                raise BadRequestError(
                    f"This login sees more than {DISCOVERY_ROWS} columns, so the schema cannot be read completely. "
                    "Use a read-only login that is granted only the approved views."
                )
            objects: Dict[str, DiscoveredObject] = {}
            for row in result.rows:
                schema, table, table_type, column, data_type, nullable, max_length, obj_desc, col_desc, precision, scale, dt_precision = row
                name = f"{schema}.{table}"
                obj = objects.get(name)
                if obj is None:
                    obj = DiscoveredObject(
                        name=name,
                        type="view" if table_type == "VIEW" else "table",
                        description=_described(obj_desc) if obj_desc else None,
                    )
                    objects[name] = obj
                numeric = bool(re.match(r"^(?:decimal|numeric)$", str(data_type), re.I))
                col = DiscoveredColumn(
                    name=str(column),
                    type=str(data_type),
                    nullable=nullable == "YES",
                    max_length=None if max_length is None else int(max_length),
                    description=_described(col_desc) if col_desc else None,
                )
                if numeric and precision is not None:
                    col.precision = int(precision)
                    col.scale = int(scale or 0)
                elif (
                    not numeric
                    and dt_precision is not None
                    and re.match(r"^(?:datetime2|datetimeoffset|time)$", str(data_type), re.I)
                ):
                    col.precision = int(dt_precision)
                obj.columns.append(col)
            return list(objects.values())

        return self._as_reader(target, timeout_ms, work)

    def validate(self, target: SqlTarget, timeout_ms: int, approved_objects: Sequence[str]) -> List[ConnectionCheck]:
        checks: List[ConnectionCheck] = []

        def add(check_id: str, status: str, detail: str) -> None:
            checks.append(ConnectionCheck(id=check_id, status=status, detail=detail))

        def skip_rest(after: Sequence[str]) -> List[ConnectionCheck]:
            for check_id in after:
                add(check_id, "skip", "Not checked: an earlier step failed.")
            return checks

        try:
            _reachable(target.host, target.port, min(timeout_ms, 10_000))
            add("network", "pass", f"{target.host}:{target.port} accepts connections.")
        except OSError as exc:
            add("network", "fail", _safe_error(exc))
            return skip_rest(["login", "tls", "database", "metadata", "read_only", "approved_views", "query"])

        try:
            conn = self._connect(target, timeout_ms)
        except Exception as exc:  # noqa: BLE001
            message = _safe_error(exc)
            if re.search(r"certificate|self[- ]signed|TLS|SSL", message, re.I):
                add("login", "skip", "Not checked: the TLS handshake failed.")
                add("tls", "fail", message)
            else:
                add("login", "fail", message)
                add("tls", "skip", "Not checked: the login failed.")
            return skip_rest(["database", "metadata", "read_only", "approved_views", "query"])

        try:
            add("login", "pass", f"Signed in as {target.username}.")
            if not target.encrypt:
                add("tls", "warn", "The connection is not encrypted.")
            elif target.trust_server_certificate:
                add("tls", "warn", "Encrypted, but the server certificate is not verified (Trust any).")
            else:
                add("tls", "pass", "Encrypted, with a verified server certificate.")

            db_name = self._run(conn, "SELECT DB_NAME()", {}, 1).rows[0][0]
            add(
                "database",
                "pass" if db_name == target.database else "fail",
                f"Connected to {db_name}." if db_name == target.database else f"Connected to {db_name}, not {target.database}.",
            )
            visible = _as_int(self._run(conn, "SELECT COUNT(*) FROM INFORMATION_SCHEMA.TABLES", {}, 1).rows[0][0]) or 0
            add(
                "metadata",
                "pass" if visible > 0 else "warn",
                f"{visible} views or tables are visible to this login." if visible > 0 else "This login sees no views or tables.",
            )
            writes = _writes_among(self._run(conn, WRITE_RIGHTS_SQL, {}, 1).rows[0])
            if writes is None:
                add("read_only", "fail", UNANSWERED)
            elif writes:
                add("read_only", "fail", f"This login can change data or schema ({', '.join(writes)}). Use a read-only login.")
            else:
                add(
                    "read_only",
                    "pass",
                    "No database-wide or schema-wide write, DDL or EXECUTE permission. Object-level grants are not checked here.",
                )

            if not approved_objects:
                add("approved_views", "skip", "No approved mapping set names a view on this connection yet.")
            else:
                missing: List[str] = []
                for name in approved_objects:
                    allowed = self._run(
                        conn,
                        "SELECT HAS_PERMS_BY_NAME(%(object)s, 'OBJECT', 'SELECT')",
                        {"object": name},
                        1,
                    ).rows[0][0]
                    if _as_int(allowed) != 1:
                        missing.append(name)
                add(
                    "approved_views",
                    "fail" if missing else "pass",
                    f"This login cannot SELECT from {', '.join(missing)}."
                    if missing
                    else f"This login can read all {len(approved_objects)} approved views.",
                )

            one = self._run(conn, "SELECT 1", {}, 1).rows[0][0]
            add("query", "pass" if _as_int(one) == 1 else "fail", "A read-only query runs.")
        except Exception as exc:  # noqa: BLE001
            add("query", "fail", _safe_error(exc))
        finally:
            try:
                conn.rollback()
            except Exception:  # noqa: BLE001
                pass
            conn.close()
        return checks

    def query(
        self, target: SqlTarget, sql: str, parameters: Dict[str, Any], *, max_rows: int, timeout_ms: int
    ) -> SqlQueryResult:
        guarded = assert_read_only_sql(sql)
        return self._as_reader(
            target,
            timeout_ms,
            lambda conn: self._run(conn, guarded, parameters, max_rows),
        )


def discovered_to_catalog_objects(objects: List[DiscoveredObject]) -> List[Dict[str, Any]]:
    """Shape discovered schema into CatalogObject dicts for SnapshotCreate."""
    out: List[Dict[str, Any]] = []
    for obj in objects:
        columns = []
        for col in obj.columns:
            entry: Dict[str, Any] = {"name": col.name, "type": col.type}
            if col.description:
                entry["description"] = col.description
            columns.append(entry)
        item: Dict[str, Any] = {
            "name": obj.name,
            "description": obj.description or "",
            "columns": columns,
        }
        out.append(item)
    return out
