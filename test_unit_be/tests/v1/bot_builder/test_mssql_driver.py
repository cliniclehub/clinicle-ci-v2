"""SQL guard + injectable fake driver for Bot Builder live SQL paths."""

from __future__ import annotations

from types import SimpleNamespace
from unittest.mock import MagicMock
from uuid import uuid4

import pytest

from app.common.business_exceptions import BadRequestError
from app.v1.bot_builder.mssql_driver import (
    ConnectionCheck,
    DiscoveredColumn,
    DiscoveredObject,
    SqlQueryResult,
    SqlTarget,
    assert_read_only_sql,
    discovered_to_catalog_objects,
    set_driver_factory,
)
from app.v1.bot_builder.sql_services import ConnectorService


@pytest.mark.parametrize(
    "sql",
    [
        "SELECT 1",
        "  select id from dbo.Visits",
        "WITH x AS (SELECT 1 AS n) SELECT * FROM x",
    ],
)
def test_assert_read_only_allows_select(sql):
    assert assert_read_only_sql(sql)


@pytest.mark.parametrize(
    "sql",
    [
        "INSERT INTO t VALUES (1)",
        "UPDATE t SET a=1",
        "DELETE FROM t",
        "DROP TABLE t",
        "SELECT 1; SELECT 2",
        "EXEC sp_who",
        "",
    ],
)
def test_assert_read_only_rejects_writes(sql):
    with pytest.raises(BadRequestError):
        assert_read_only_sql(sql)


def test_discovered_to_catalog_objects():
    objects = [
        DiscoveredObject(
            name="dbo.Visits",
            type="view",
            columns=[DiscoveredColumn(name="VisitId", type="int", nullable=False)],
            description="visits",
        )
    ]
    catalog = discovered_to_catalog_objects(objects)
    assert catalog[0]["name"] == "dbo.Visits"
    assert catalog[0]["columns"][0]["name"] == "VisitId"


class FakeDriver:
    def test(self, target, timeout_ms):
        return {"serverVersion": "15.0"}

    def discover(self, target, timeout_ms):
        return [
            DiscoveredObject(
                name="dbo.Visits",
                type="view",
                columns=[DiscoveredColumn(name="VisitId", type="int")],
            )
        ]

    def validate(self, target, timeout_ms, approved_objects):
        return [ConnectionCheck(id="network", status="pass", detail="ok")]

    def query(self, target, sql, parameters, *, max_rows, timeout_ms):
        return SqlQueryResult(columns=["n"], rows=[[1]], truncated=False)


@pytest.fixture(autouse=True)
def _fake_sql_driver():
    set_driver_factory(FakeDriver)
    yield
    set_driver_factory(None)


def test_resolve_target_requires_credential():
    connector = SimpleNamespace(
        status="active",
        credential_ref=None,
        host="db.example",
        port=1433,
        database_name="Clinic",
        username="reader",
        encrypt=True,
        trust_server_certificate=False,
        max_rows=100,
        timeout_ms=5000,
    )
    with pytest.raises(BadRequestError, match="credential"):
        ConnectorService.resolve_target(MagicMock(), uuid4(), connector)


def test_execute_query_uses_injected_driver(monkeypatch):
    org = uuid4()
    connector_id = uuid4()
    actor = uuid4()
    connector = SimpleNamespace(
        id=connector_id,
        status="active",
        credential_ref="vault:sql",
        host="db.example",
        port=1433,
        database_name="Clinic",
        username="reader",
        encrypt=True,
        trust_server_certificate=False,
        max_rows=100,
        timeout_ms=5000,
    )
    db = MagicMock()
    monkeypatch.setattr(ConnectorService, "get_row", staticmethod(lambda *a, **k: connector))
    monkeypatch.setattr(
        "app.v1.bot_builder.sql_services._settings_sections",
        lambda db, org_id: {"vault": {"secrets": [{"ref": "vault:sql", "source": "env", "locator": "SQL_PASS"}]}},
    )
    monkeypatch.setenv("SQL_PASS", "s3cret")
    monkeypatch.setattr("app.v1.bot_builder.sql_services.BuilderAuditService.record", staticmethod(lambda *a, **k: None))
    monkeypatch.setattr("app.v1.bot_builder.sql_services.BuilderRunService.record", staticmethod(lambda *a, **k: None))

    from app.v1.bot_builder.engine_schema import ConnectorQueryRequest

    result = ConnectorService.execute_query(
        db, org, actor, connector_id, ConnectorQueryRequest(sql="SELECT 1")
    )
    assert result.row_count == 1
    assert result.columns == ["n"]
