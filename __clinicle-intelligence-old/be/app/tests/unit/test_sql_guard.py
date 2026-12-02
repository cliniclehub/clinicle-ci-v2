"""The SQL guard port (agentplatform/sqlguard.py) on the guard's own test cases (be/ai/server/agent-platform/
sql-guard.test.ts), Node's case mapping (core/jscase.py), and the `sql` shadow comparison. The parity test
(tests/crosslang/test_sql_guard_parity.py) holds the port to Node itself; these pin what it answers."""

from __future__ import annotations

import asyncio
import json
import re
import threading
import time
from typing import Any

import pytest

from clinicle_app import shadow as shadow_module
from clinicle_app.agentplatform import sqlguard
from clinicle_app.agentplatform.sqlguard import ApprovedSqlObject, RowFilter, SqlGuardPolicy, guard_sql_query
from clinicle_app.core.jscase import to_lower, to_upper
from clinicle_app.shadow import SQL_AT_ONCE, SQL_WAIT_S, SQL_WAITING, MalformedShadow, ShadowEndpoint, compare_sql

from .test_shadow import _ask, _call  # pyright: ignore[reportPrivateUsage]

POLICY = SqlGuardPolicy(
    [
        ApprovedSqlObject(
            "dbo.vw_DeliveryDaily", ["Day", "Delivered", "Failed", "Channel"], RowFilter("TenantId", "rf_tenant")
        ),
        ApprovedSqlObject("reporting.vw_Channels", ["Channel", "Label"]),
    ],
    100,
)
SHOWN_POLICY: dict[str, Any] = {
    "objects": [
        {"name": "dbo.vw_DeliveryDaily", "columns": ["Day", "Delivered", "Failed", "Channel"],
         "rowFilter": {"column": "TenantId", "parameter": "rf_tenant"}},
        {"name": "reporting.vw_Channels", "columns": ["Channel", "Label"]},
    ],
    "maxRows": 100,
}  # fmt: skip


def ok(sql: str, **changes: Any) -> dict[str, object]:
    policy = SqlGuardPolicy(**{"objects": POLICY.objects, "max_rows": POLICY.max_rows, **changes})
    result = guard_sql_query(sql, policy)
    assert result["ok"] is True, result
    return result


def refused(sql: str, **changes: Any) -> str:
    policy = SqlGuardPolicy(**{"objects": POLICY.objects, "max_rows": POLICY.max_rows, **changes})
    result = guard_sql_query(sql, policy)
    assert result["ok"] is False, result
    return str(result["reason"])


def test_a_plain_select_gets_its_row_filter_and_a_top() -> None:
    result = ok("SELECT Day, Delivered FROM dbo.vw_DeliveryDaily WHERE Day >= '2026-11-01' ORDER BY Day")
    assert result == {
        "ok": True,
        "sql": "SELECT TOP (100) Day, Delivered FROM (SELECT * FROM [dbo].[vw_DeliveryDaily] WHERE [TenantId] ="
        " @rf_tenant) AS [vw_deliverydaily] WHERE Day >= '2026-11-01' ORDER BY Day",
        "objects": ["dbo.vw_DeliveryDaily"],
        "columns": ["day", "delivered"],
        "parameters": ["rf_tenant"],
    }
    assert list(result) == ["ok", "sql", "objects", "columns", "parameters"], "JSON.stringify's key order"


def test_top_within_the_limit_is_kept_and_above_it_or_a_percent_refused() -> None:
    assert "TOP (10)" in str(ok("SELECT TOP (10) Day FROM dbo.vw_DeliveryDaily")["sql"])
    assert re.search("at most 100", refused("SELECT TOP 1000 Day FROM dbo.vw_DeliveryDaily"))
    assert "PERCENT" in refused("SELECT TOP (10) PERCENT Day FROM dbo.vw_DeliveryDaily")
    assert str(ok("SELECT TOP 5 Day FROM dbo.vw_DeliveryDaily", max_rows=1e21)["sql"]).startswith("SELECT TOP 5 Day")
    assert str(ok("SELECT Day FROM dbo.vw_DeliveryDaily", max_rows=1e21)["sql"]).startswith("SELECT TOP (1e+21) Day")
    assert (
        refused("SELECT TOP 1e2 Day FROM dbo.vw_DeliveryDaily", max_rows=1e21) == "Use TOP (n) with n of at most 1e+21."
    )


def test_aggregates_functions_case_cast_date_parts_joins_and_ctes_are_accepted() -> None:
    ok("SELECT YEAR(d.Day) AS y, SUM(d.Delivered) AS delivered, CAST(SUM(d.Failed) AS DECIMAL(10, 2)) AS failed, CASE"
       " WHEN SUM(d.Failed) > 0 THEN 'some' ELSE 'none' END AS flag FROM dbo.vw_DeliveryDaily AS d WHERE d.Day >"
       " DATEADD(day, -30, GETDATE()) GROUP BY YEAR(d.Day) ORDER BY y")  # fmt: skip
    ok("SELECT COUNT(*) AS n FROM dbo.vw_DeliveryDaily")
    ok("SELECT d.Day, c.Label FROM dbo.vw_DeliveryDaily d INNER JOIN reporting.vw_Channels c ON c.Channel = d.Channel")
    ok("WITH recent AS (SELECT d.Day, d.Delivered FROM dbo.vw_DeliveryDaily d WHERE d.Day > '2026-01-01') SELECT"
       " r.Day, r.Delivered FROM recent r ORDER BY r.Day")  # fmt: skip


@pytest.mark.parametrize(
    "sql",
    [
        "DELETE FROM dbo.vw_DeliveryDaily",
        "UPDATE dbo.vw_DeliveryDaily SET Delivered = 0",
        "INSERT INTO dbo.vw_DeliveryDaily (Day) VALUES ('2026-01-01')",
        "SELECT Day INTO dbo.copy FROM dbo.vw_DeliveryDaily",
        "EXEC xp_cmdshell 'dir'",
        "DROP TABLE dbo.vw_DeliveryDaily",
        "SELECT Day FROM dbo.vw_DeliveryDaily; DROP TABLE x",
        "SELECT Day FROM dbo.vw_DeliveryDaily WAITFOR DELAY '00:01'",
        "SELECT Day FROM OPENROWSET('SQLNCLI', 'x', 'SELECT 1')",
        "SELECT Day FROM dbo.vw_DeliveryDaily SELECT PatientId FROM dbo.Patients",
        "MERGE dbo.vw_DeliveryDaily AS t USING x ON 1 = 1 WHEN MATCHED THEN DELETE",
        "SELECT Day FROM dbo.vw_DeliveryDaily WITH (NOLOCK)",
    ],
)
def test_statements_that_write_execute_or_change_state_are_refused(sql: str) -> None:
    refused(sql)


def test_comments_variables_hex_and_temp_tables_are_refused_with_the_guards_words() -> None:
    assert refused("SELECT Day FROM dbo.vw_DeliveryDaily -- hi").startswith("Comments are not allowed.")
    assert refused("SELECT Day FROM dbo.vw_DeliveryDaily /* x */").startswith("Comments are not allowed.")
    assert refused("SELECT @@VERSION AS v FROM dbo.vw_DeliveryDaily") == "System variables are not allowed."
    assert (
        refused("SELECT Day FROM dbo.vw_DeliveryDaily WHERE Day = @evil") == "@evil is not a parameter of this query."
    )
    assert refused("SELECT 0x41 AS a FROM dbo.vw_DeliveryDaily") == "Binary literals are not allowed."
    assert refused("SELECT Day FROM #temp") == "Temporary tables are not allowed."
    ok("SELECT Day FROM dbo.vw_DeliveryDaily WHERE Day >= @from", parameters=["from"])


def test_the_character_named_is_the_first_utf16_unit_as_json_writes_it() -> None:
    assert refused("SELECT \U0001f600") == 'Unexpected character "\\ud83d".'
    assert refused("SELECT \x01") == 'Unexpected character "\\u0001".'
    assert refused('SELECT "') == "A quoted identifier is not closed."
    assert refused("SELECT \x85x") == 'Unexpected character "\x85".', "U+0085 is no JavaScript whitespace"


def test_objects_columns_and_unicode_lookalikes() -> None:
    assert "not an approved view" in refused("SELECT name FROM sys.tables")
    assert "database and server" in refused("SELECT Day FROM otherdb.dbo.vw_DeliveryDaily")
    assert "not an approved column" in refused("SELECT TenantId FROM dbo.vw_DeliveryDaily")
    assert "*" in refused("SELECT d.* FROM dbo.vw_DeliveryDaily d")
    assert "qualified" in refused(
        "SELECT Day FROM dbo.vw_DeliveryDaily d JOIN reporting.vw_Channels c ON c.Channel = d.Channel"
    )
    assert ok("SELECT [Day], [Delivered] FROM [dbo].[vw_DeliveryDaily]")["columns"] == ["day", "delivered"]
    assert "'x''; DROP TABLE y --'" in str(
        ok("SELECT Day FROM dbo.vw_DeliveryDaily WHERE Channel = 'x''; DROP TABLE y --'")["sql"]
    )
    # The Kelvin sign lowercases to k (a reserved word), and /iu folds the long s into s (a system procedure).
    assert refused("SELECT Day FROM dbo.vw_DeliveryDaily \u212aILL").startswith("\u212aILL is not allowed:")
    assert refused("SELECT \u017fp_who FROM x") == "System procedures and functions are not allowed."
    assert sqlguard.sql_object_key("[DBO].[Vw_X]") == "dbo.vw_x"
    assert sqlguard.sql_object_key("vw_x") == "dbo.vw_x"
    assert sqlguard.sql_object_key("dbo.vw_\ua7cbard") == "dbo.vw_\u0264ard", "a letter Python 3.13 cannot lowercase"


# The policy a Live SQL run builds (sql-connectors.ts): each view filtered by the person asking, bound as @rf_<view>.
CLINIC = SqlGuardPolicy(
    [
        ApprovedSqlObject(
            "dbo.ci_patients",
            ["patient_id", "gender", "birth_year"],
            RowFilter("clinic_email", "rf_dbo_ci_patients"),
        ),
        ApprovedSqlObject(
            "dbo.ci_visits",
            ["visit_id", "patient_id", "visit_date", "status"],
            RowFilter("clinic_email", "rf_dbo_ci_visits"),
        ),
    ],
    100,
    ["rf_dbo_ci_patients", "rf_dbo_ci_visits"],
)
PATIENTS_FILTERED = "(SELECT * FROM [dbo].[ci_patients] WHERE [clinic_email] = @rf_dbo_ci_patients)"
VISITS_FILTERED = "(SELECT * FROM [dbo].[ci_visits] WHERE [clinic_email] = @rf_dbo_ci_visits)"
ONE_STATEMENT = (
    "Send exactly one statement: put a subquery in parentheses after an operator, a comma, IN, EXISTS, FROM or JOIN."
)


def clinic_ok(sql: str) -> dict[str, object]:
    result = guard_sql_query(sql, CLINIC)
    assert result["ok"] is True, result
    return result


def clinic_refused(sql: str) -> str:
    result = guard_sql_query(sql, CLINIC)
    assert result["ok"] is False, result
    return str(result["reason"])


def test_a_cte_sees_only_the_ctes_before_it_and_names_itself_only_in_its_recursive_part() -> None:
    assert (
        clinic_refused(
            "WITH a (patient_id) AS (SELECT x.patient_id FROM ci_patients AS x), ci_patients (patient_id) AS"
            " (SELECT p.patient_id FROM dbo.ci_patients AS p) SELECT a.patient_id FROM a"
        )
        == "ci_patients is the name of the approved view dbo.ci_patients: give the common table expression another"
        " name."
    )
    assert (
        clinic_refused(
            "WITH a (ssn, full_name) AS (SELECT x.ssn, x.full_name FROM patients AS x), patients (ssn, full_name) AS"
            " (SELECT 1, 2) SELECT a.ssn, a.full_name FROM a"
        )
        == "patients is not an approved view for this agent. Approved: dbo.ci_patients, dbo.ci_visits."
    )
    early = clinic_ok("WITH a AS (SELECT x.patient_id FROM ci_patients AS x) SELECT a.patient_id FROM a")
    assert (
        early["sql"]
        == f"WITH a AS (SELECT x.patient_id FROM {PATIENTS_FILTERED} AS [x]) SELECT TOP (100) a.patient_id FROM a"  # noqa: S608 - the guard's expected rewrite
    )
    assert early["objects"] == ["dbo.ci_patients"]
    assert (
        clinic_refused("WITH n (k) AS (SELECT n.k FROM n) SELECT n.k FROM n")
        == "A common table expression can name itself only in its recursive part, after UNION ALL."
    )
    assert (
        clinic_refused(
            "WITH a AS (SELECT p.patient_id FROM dbo.ci_patients AS p), a AS (SELECT 1 AS patient_id) SELECT"
            " a.patient_id FROM a"
        )
        == "Give each common table expression its own name: a is used twice."
    )
    ordered = clinic_ok(
        "WITH a AS (SELECT p.patient_id FROM dbo.ci_patients AS p), b AS (SELECT a.patient_id FROM a) SELECT"
        " b.patient_id FROM b"
    )
    assert ordered["sql"] == (
        f"WITH a AS (SELECT p.patient_id FROM {PATIENTS_FILTERED} AS [p]), b AS (SELECT a.patient_id FROM a) SELECT"  # noqa: S608 - the guard's expected rewrite
        " TOP (100) b.patient_id FROM b"
    )
    recursive = clinic_ok(
        "WITH chain (patient_id, lvl) AS (SELECT p.patient_id, 0 FROM dbo.ci_patients AS p UNION ALL SELECT"
        " c.patient_id, c.lvl + 1 FROM chain AS c WHERE c.lvl < 3) SELECT c.patient_id, c.lvl FROM chain AS c"
    )
    assert f"FROM {PATIENTS_FILTERED} AS [p] UNION ALL SELECT c.patient_id, c.lvl + 1 FROM chain AS c" in str(  # noqa: S608 - the guard's expected rewrite
        recursive["sql"]
    )
    clinic_ok("WITH n (k) AS (SELECT 1 AS k UNION ALL SELECT n.k + 1 FROM n WHERE n.k < 5) SELECT n.k FROM n")


@pytest.mark.parametrize(
    "sql",
    [
        "SELECT ci_visits.status, ci_visits.patient_id FROM dbo.ci_patients AS p JOIN (SELECT 1 AS ci_visits) AS dbo"
        " ON 1 = 1, dbo.ci_visits WHERE EXISTS (SELECT 1 FROM (SELECT 1 AS status, 1 AS patient_id) AS ci_visits)",
        "SELECT p.patient_id, v.visit_id FROM dbo.ci_patients AS p JOIN dbo.ci_visits AS v ON v.patient_id ="
        " p.patient_id, dbo.ci_visits",
        "SELECT p.patient_id FROM dbo.ci_patients AS p JOIN dbo.ci_visits AS v ON (v.patient_id = p.patient_id),"
        " dbo.ci_visits",
        "SELECT p.patient_id FROM dbo.ci_patients AS p CROSS JOIN dbo.ci_visits AS v, dbo.ci_visits",
        "SELECT d.patient_id FROM (SELECT p.patient_id FROM dbo.ci_patients AS p) AS d, dbo.ci_visits",
    ],
)
def test_a_comma_after_on_or_a_view_is_refused(sql: str) -> None:
    assert clinic_refused(sql) == "Join views with JOIN ... ON, not commas."


def test_column_lists_parenthesized_and_nested_joins_are_refused() -> None:
    for sql in (
        "SELECT ci_patients.gender FROM dbo.ci_patients (patient_id, gender, birth_year, rows, range)",
        "SELECT x.gender FROM dbo.ci_patients AS x (patient_id, gender, birth_year, rows)",
        "SELECT d.rows FROM (SELECT p.patient_id FROM dbo.ci_patients AS p) AS d (rows)",
    ):
        assert clinic_refused(sql) == sqlguard.COLUMN_LIST, sql
    assert (
        clinic_refused("SELECT p.patient_id FROM (dbo.ci_patients AS p JOIN dbo.ci_visits AS v ON 1 = 1)")
        == "Write a subquery after FROM as (SELECT ...) AS alias; parenthesized joins are not allowed."
    )
    assert (
        clinic_refused(
            "SELECT p.patient_id FROM dbo.ci_patients AS p JOIN dbo.ci_visits AS v JOIN dbo.ci_patients AS w ON"
            " w.patient_id = v.patient_id ON p.patient_id = w.patient_id"
        )
        == "Write each JOIN with its own ON right after it."
    )
    assert (
        clinic_refused("SELECT p.patient_id FROM dbo.ci_patients AS p CROSS JOIN dbo.ci_visits AS v ON 1 = 1")
        == "Put ON right after the JOIN it belongs to."
    )


def test_aliases_resolve_from_the_innermost_select_outward() -> None:
    assert (
        clinic_refused(
            "SELECT a.city, a.insurance_provider FROM dbo.ci_patients AS a WHERE a.patient_id IN (SELECT a.patient_id"
            " FROM (SELECT 1 AS city, 1 AS insurance_provider, 1 AS patient_id) AS a)"
        )
        == "city is not an approved column of dbo.ci_patients."
    )
    assert (
        clinic_refused("SELECT a.status AS z FROM dbo.ci_patients AS a UNION SELECT a.status FROM dbo.ci_visits AS a")
        == "status is not an approved column of dbo.ci_patients."
    )
    assert (
        clinic_refused(
            "SELECT a.patient_id FROM dbo.ci_patients AS a JOIN (SELECT a.patient_id FROM dbo.ci_visits AS b) AS d ON"
            " d.patient_id = a.patient_id"
        )
        == "a is not visible here: a subquery in FROM cannot use the other views or subqueries of that FROM."
    )
    assert (
        clinic_refused(
            "SELECT p.patient_id FROM dbo.ci_patients AS p JOIN dbo.ci_visits AS v ON v.status = d.city JOIN (SELECT 1"
            " AS city) AS d ON 1 = 1"
        )
        == "d is joined after this ON: an ON can use only the views joined before it."
    )
    assert (
        clinic_refused("SELECT v.status FROM dbo.ci_patients AS p WHERE EXISTS (SELECT 1 FROM dbo.ci_visits AS v)")
        == f"v is not a table alias in this SELECT or one around it. {sqlguard.QUALIFY}"
    )
    assert (
        clinic_refused("SELECT p.patient_id FROM dbo.ci_patients AS p JOIN dbo.ci_visits AS p ON 1 = 1")
        == "p names two views or subqueries in one FROM: give each its own alias."
    )
    nested = clinic_ok(
        "SELECT a.patient_id FROM dbo.ci_patients AS a WHERE a.patient_id IN (SELECT a.patient_id FROM dbo.ci_visits"
        " AS a WHERE a.status = 'done')"
    )
    assert nested["sql"] == (
        f"SELECT TOP (100) a.patient_id FROM {PATIENTS_FILTERED} AS [a] WHERE a.patient_id IN (SELECT a.patient_id"  # noqa: S608 - the guard's expected rewrite
        f" FROM {VISITS_FILTERED} AS [a] WHERE a.status = 'done')"
    )
    clinic_ok("SELECT a.gender FROM dbo.ci_patients AS a UNION SELECT a.status FROM dbo.ci_visits AS a")
    clinic_ok(
        "SELECT p.patient_id FROM dbo.ci_patients AS p WHERE EXISTS (SELECT 1 FROM (SELECT v.patient_id FROM"
        " dbo.ci_visits AS v WHERE v.patient_id = p.patient_id) AS d)"
    )


def test_a_bare_order_by_name_is_a_select_alias_only_as_a_whole_item_of_its_own_select() -> None:
    qualify = sqlguard.QUALIFY
    assert (
        clinic_refused(
            "SELECT TOP (1) p.patient_id FROM dbo.ci_patients AS p JOIN dbo.ci_visits AS v ON v.patient_id ="
            " p.patient_id WHERE EXISTS (SELECT 1 AS city) ORDER BY CASE WHEN city LIKE 'A%' THEN 0 ELSE 1 END"
        )
        == f"city must be qualified. {qualify}"
    )
    assert (
        clinic_refused(
            "SELECT p.patient_id, ROW_NUMBER() OVER (ORDER BY insurance_provider) AS insurance_provider FROM"
            " dbo.ci_patients AS p"
        )
        == "insurance_provider is not an approved column of dbo.ci_patients. Use AS before a column alias."
    )
    assert (
        clinic_refused(
            "SELECT p.patient_id AS city FROM dbo.ci_patients AS p ORDER BY CASE WHEN city LIKE 'A%' THEN 0 ELSE 1 END"
        )
        == "city is not an approved column of dbo.ci_patients. Use AS before a column alias."
    )
    assert (
        clinic_refused(
            "SELECT p.patient_id AS x FROM dbo.ci_patients AS p WHERE EXISTS (SELECT TOP 1 1 AS z FROM dbo.ci_visits"
            " AS v ORDER BY x)"
        )
        == f"x must be qualified. {qualify}"
    )
    assert (
        clinic_refused(
            "SELECT p.gender AS g, ROW_NUMBER() OVER (ORDER BY g) AS n FROM dbo.ci_patients AS p JOIN dbo.ci_visits AS"
            " v ON v.patient_id = p.patient_id"
        )
        == f"g must be qualified. {qualify}"
    )
    ordered = clinic_ok(
        "SELECT p.gender AS g, COUNT(*) AS n FROM dbo.ci_patients AS p JOIN dbo.ci_visits AS v ON v.patient_id ="
        " p.patient_id GROUP BY p.gender ORDER BY n DESC, g"
    )
    assert "GROUP BY p.gender ORDER BY n DESC, g" in str(ordered["sql"])
    clinic_ok("SELECT p.gender AS g FROM dbo.ci_patients AS p UNION SELECT v.status FROM dbo.ci_visits AS v ORDER BY g")
    clinic_ok(
        "SELECT p.patient_id, ROW_NUMBER() OVER (PARTITION BY p.gender ORDER BY p.birth_year DESC) AS rn FROM"
        " dbo.ci_patients AS p ORDER BY rn"
    )


def test_functions_through_an_alias_or_a_bracket_and_from_inside_a_call_are_refused() -> None:
    assert (
        clinic_refused(
            "SELECT dbo.GetPatientName(p.patient_id) AS GetPatientName FROM dbo.ci_patients AS p JOIN (SELECT 1 AS x)"
            " AS dbo ON 1 = 1"
        )
        == "dbo.GetPatientName is not an allowed function."
    )
    assert (
        clinic_refused("SELECT p.[gender](1) AS g FROM dbo.ci_patients AS p") == "p.gender is not an allowed function."
    )
    assert clinic_refused("SELECT [LEN](p.gender) AS g FROM dbo.ci_patients AS p") == "LEN is not an allowed function."
    assert (
        clinic_refused("SELECT p.patient_id AS [xp_x] FROM dbo.ci_patients AS p")
        == "System procedures and functions are not allowed."
    )
    for sql in (
        "SELECT DATEPART(year FROM v.visit_date) AS y FROM dbo.ci_visits AS v",
        "SELECT DATEADD(day FROM dbo.ci_visits, 1) AS d FROM dbo.ci_patients AS p",
        "SELECT TRIM('x' FROM p.gender) AS g FROM dbo.ci_patients AS p",
    ):
        assert clinic_refused(sql) == "FROM is allowed only in a SELECT.", sql
    calls = clinic_ok(
        "SELECT UPPER(p.gender) AS g, YEAR(v.visit_date) AS y, COALESCE(v.status, 'none') AS s, CAST(p.birth_year AS"
        " nvarchar(max)) AS b FROM dbo.ci_patients AS p JOIN dbo.ci_visits AS v ON v.patient_id = p.patient_id"
    )
    assert calls["columns"] == ["gender", "visit_date", "status", "birth_year", "patient_id"]


@pytest.mark.parametrize("operator", ["UNION", "UNION ALL", "EXCEPT", "INTERSECT"])
def test_the_rows_of_a_set_operator_are_limited_as_a_whole(operator: str) -> None:
    sql = f"SELECT p.patient_id FROM dbo.ci_patients AS p {operator} SELECT v.patient_id FROM dbo.ci_visits AS v;"  # noqa: S608 - a statement for the guard
    assert clinic_ok(sql)["sql"] == (
        f"SELECT p.patient_id FROM {PATIENTS_FILTERED} AS [p] {operator}"  # noqa: S608 - the guard's expected rewrite
        f" SELECT v.patient_id FROM {VISITS_FILTERED} AS [v] ORDER BY 1 OFFSET 0 ROWS FETCH NEXT 101 ROWS ONLY"
    )


def test_a_set_operator_keeps_its_order_and_takes_no_top_on_a_part() -> None:
    ordered = clinic_ok(
        "SELECT p.gender AS g FROM dbo.ci_patients AS p UNION SELECT v.status FROM dbo.ci_visits AS v ORDER BY g DESC"
    )
    assert str(ordered["sql"]).endswith(" AS [v] ORDER BY g DESC OFFSET 0 ROWS FETCH NEXT 101 ROWS ONLY")
    inner = clinic_ok(
        "SELECT t.patient_id FROM (SELECT TOP (3) p.patient_id FROM dbo.ci_patients AS p UNION SELECT v.patient_id"
        " FROM dbo.ci_visits AS v) AS t"
    )
    assert str(inner["sql"]).startswith("SELECT TOP (100) t.patient_id ")
    assert "FETCH" not in str(inner["sql"])
    refusal = (
        "Remove TOP: a query with UNION, EXCEPT or INTERSECT is limited to 100 rows as a whole. A TOP of its own goes"
        " in a subquery in FROM."
    )
    for sql in (
        "SELECT TOP (5) p.patient_id FROM dbo.ci_patients AS p UNION SELECT v.patient_id FROM dbo.ci_visits AS v",
        "SELECT p.patient_id FROM dbo.ci_patients AS p UNION ALL SELECT DISTINCT TOP 5 v.patient_id FROM"
        " dbo.ci_visits AS v",
        "SELECT p.patient_id FROM dbo.ci_patients AS p EXCEPT (SELECT TOP (5) v.patient_id FROM dbo.ci_visits AS v)",
        "SELECT p.patient_id FROM dbo.ci_patients AS p INTERSECT ((SELECT TOP (5) v.patient_id FROM dbo.ci_visits"
        " AS v))",
    ):
        assert clinic_refused(sql) == refusal, sql


def test_top_case_words_and_a_second_statement() -> None:
    assert (
        clinic_refused("SELECT TOP (1 + 999999999) p.patient_id FROM dbo.ci_patients AS p")
        == "Use TOP (n) with n of at most 100."
    )
    assert (
        clinic_refused("SELECT TOP ((5)) p.patient_id FROM dbo.ci_patients AS p")
        == "Use TOP (n) with n of at most 100."
    )
    assert clinic_ok("SELECT TOP 10 p.patient_id FROM dbo.ci_patients AS p")["sql"] == (
        f"SELECT TOP 10 p.patient_id FROM {PATIENTS_FILTERED} AS [p]"  # noqa: S608 - the guard's expected rewrite
    )
    clinic_ok(
        "SELECT TOP (5) (SELECT MAX(v.visit_date) FROM dbo.ci_visits AS v) AS last_visit, p.patient_id FROM"
        " dbo.ci_patients AS p"
    )
    assert "TOP" not in str(
        clinic_ok(
            "SELECT p.patient_id FROM dbo.ci_patients AS p UNION ALL SELECT v.patient_id FROM dbo.ci_visits AS v"
        )["sql"]
    )
    assert (
        clinic_refused(
            "SELECT p.patient_id AS conversation FROM dbo.ci_patients AS p ORDER BY p.patient_id END CONVERSATION"
            " @rf_dbo_ci_patients"
        )
        == "END is allowed only to close a CASE expression."
    )
    for sql in (
        "SELECT p.patient_id FROM dbo.ci_patients AS p WHERE p.patient_id = 1 (SELECT v.status FROM dbo.ci_visits"
        " AS v)",
        "SELECT p.patient_id FROM dbo.ci_patients AS p ((SELECT 1 AS a))",
    ):
        assert clinic_refused(sql) == ONE_STATEMENT, sql
    assert (
        clinic_refused("SELECT p.patient_id FROM dbo.ci_patients AS p WHERE p.gender = 'F' ELSE 1")
        == "ELSE is allowed only inside a CASE expression."
    )
    assert (
        clinic_refused("SELECT (CASE WHEN p.gender = 'F' THEN 1) AS f FROM dbo.ci_patients AS p")
        == "Close each CASE with END."
    )


def test_window_words_and_max_are_keywords_only_where_t_sql_reads_them_so() -> None:
    assert (
        clinic_refused("SELECT rows, partition FROM dbo.ci_patients")
        == "rows is not an approved column of dbo.ci_patients. Use AS before a column alias."
    )
    assert (
        clinic_refused("SELECT (max) AS m FROM dbo.ci_patients")
        == "max is not an approved column of dbo.ci_patients. Use AS before a column alias."
    )
    clinic_ok(
        "SELECT p.patient_id, SUM(p.birth_year) OVER (PARTITION BY p.gender ORDER BY p.patient_id ROWS BETWEEN"
        " UNBOUNDED PRECEDING AND CURRENT ROW) AS s FROM dbo.ci_patients AS p"
    )


def test_case_is_changed_as_node_changes_it() -> None:
    assert to_lower("\u212aILL") == "kill" and to_upper("\u212aill") == "\u212aILL"
    assert to_lower("\u03a3\u0391\u03a3") == "\u03c3\u03b1\u03c2" and to_lower("\u03a3") == "\u03c3"
    assert to_lower("A\u03a3\u0345") == "a\u03c2\u0345", "a character both cased and case-ignorable is skipped"
    assert to_lower("\ua7cb") == "\u0264" != "\ua7cb".lower()
    assert to_upper("\u019b") == "\ua7dc" != "\u019b".upper()
    assert to_upper("stra\u00dfe") == "STRASSE" and to_lower("\u0130") == "i\u0307"
    assert to_lower("\ud83d") == "\ud83d" and to_upper("\U00010d70") == "\U00010d50"


def _shown(text: str, output: object | None = None, policy: dict[str, Any] | None = None) -> dict[str, Any]:
    shown_policy = SHOWN_POLICY if policy is None else policy
    ours = sqlguard.guard_answer({"text": text, "policy": shown_policy})
    return {"input": {"text": text, "policy": shown_policy}, "output": ours if output is None else output}


def test_an_answer_the_port_agrees_with_matches_and_a_changed_one_names_its_part() -> None:
    accepted = _shown(
        "SELECT d.Day, c.Label FROM dbo.vw_DeliveryDaily d JOIN reporting.vw_Channels c ON c.Channel = d.Channel"
    )
    assert compare_sql(accepted) == []
    answer: dict[str, Any] = dict(accepted["output"])
    assert compare_sql({**accepted, "output": {"ok": False, "reason": "x"}}) == ["decision"]
    assert compare_sql({**accepted, "output": {**answer, "sql": answer["sql"] + " "}}) == ["sql"]
    assert compare_sql({**accepted, "output": {**answer, "objects": [], "columns": ["day"]}}) == ["objects", "columns"]
    assert compare_sql({**accepted, "output": {**answer, "parameters": []}}) == ["parameters"]
    reordered = {key: answer[key] for key in ("ok", "objects", "sql", "columns", "parameters")}
    assert compare_sql({**accepted, "output": reordered}) == ["answer"], "the same parts in another key order"
    refusal = _shown("DELETE FROM dbo.vw_DeliveryDaily")
    assert compare_sql(refusal) == []
    assert compare_sql({**refusal, "output": {"ok": False, "reason": "DELETE is not allowed."}}) == ["reason"]
    with pytest.raises(MalformedShadow):
        compare_sql({**refusal, "output": "not an answer"})
    nan = _shown("SELECT Day FROM dbo.vw_DeliveryDaily", policy={**SHOWN_POLICY, "maxRows": None})
    assert nan["output"] == {"ok": False, "reason": "This agent has no row limit configured."}


@pytest.mark.parametrize(
    "broken",
    [
        {"input": {"policy": SHOWN_POLICY}, "output": {}},
        {"input": {"text": 5, "policy": SHOWN_POLICY}, "output": {}},
        {"input": {"text": "SELECT 1", "policy": None}, "output": {}},
        {"input": {"text": "SELECT 1", "policy": {"objects": {}}}, "output": {}},
        {"input": {"text": "SELECT 1", "policy": {"objects": [{"name": 1, "columns": []}]}}, "output": {}},
        {"input": {"text": "SELECT 1", "policy": {"objects": [{"name": "a", "columns": [1]}]}}, "output": {}},
        {
            "input": {"text": "SELECT 1", "policy": {"objects": [{"name": "a", "columns": [], "rowFilter": {}}]}},
            "output": {},
        },
        {"input": {"text": "SELECT 1", "policy": {"objects": [], "maxRows": "100"}}, "output": {}},
        {"input": {"text": "SELECT 1", "policy": {"objects": [], "parameters": "x"}}, "output": {}},
        {"input": "SELECT 1", "output": {}},
    ],
)
def test_an_input_the_server_would_not_send_is_refused(broken: dict[str, Any]) -> None:
    with pytest.raises(MalformedShadow):
        compare_sql(broken)


def test_the_endpoint_compares_sql_off_the_event_loop_and_counts_a_fault_as_a_difference(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    endpoint = ShadowEndpoint()
    body = json.dumps(_shown("SELECT Day FROM dbo.vw_DeliveryDaily")).encode()
    assert _call(endpoint, "sql", body) == (200, {"match": True, "differs": []})
    changed = json.dumps(_shown("SELECT Day FROM dbo.vw_DeliveryDaily", {"ok": False, "reason": "no"})).encode()
    assert _call(endpoint, "sql", changed) == (200, {"match": False, "differs": ["decision"]})
    assert _call(endpoint, "sql", json.dumps({"input": {"text": 1}, "output": {}}).encode())[0] == 400
    assert _call(endpoint, "sql", b"[")[0] == 400
    assert _call(endpoint, "sql", body, gone=True) == (503, {"error": "the server stopped waiting"})
    assert SQL_AT_ONCE == 2, "two at once: each holds the interpreter lock, and the event loop waits for them"
    monkeypatch.setattr(shadow_module, "SQL_WAIT_S", 0.05)
    taken = [endpoint._sql.acquire(blocking=False) for _ in range(SQL_AT_ONCE)]  # pyright: ignore[reportPrivateUsage]
    try:
        assert all(taken) and _call(endpoint, "sql", body) == (503, {"error": "busy"})
    finally:
        for _ in taken:
            endpoint._sql.release()  # pyright: ignore[reportPrivateUsage]

    def broken(*_: object) -> object:
        raise RuntimeError("a fault in the port")

    monkeypatch.setattr(shadow_module.sqlguard, "guard_sql_query", broken)
    assert _call(endpoint, "sql", body) == (200, {"match": False, "differs": ["raised"]})
    assert endpoint.counts["sql"] == {"compared": 3, "differed": 2}


def test_a_burst_of_sql_waits_for_the_two_slots_and_only_past_eight_waiting_or_its_wait_is_refused(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    assert (SQL_WAITING, SQL_WAIT_S) == (8, 2.0), "the server's in-flight budget, each within 2 s"
    endpoint = ShadowEndpoint()
    body = json.dumps(_shown("SELECT Day FROM dbo.vw_DeliveryDaily")).encode()
    running: list[int] = []
    most = 0
    compare = shadow_module.compare_sql

    def counted(fields: Any) -> list[str]:
        nonlocal most
        running.append(1)
        most = max(most, len(running))
        try:
            time.sleep(0.02)
            return compare(fields)
        finally:
            running.pop()

    monkeypatch.setattr(shadow_module, "compare_sql", counted)

    async def burst(size: int) -> list[tuple[int, Any]]:
        return await asyncio.gather(*(_ask(endpoint, "sql", body, "POST") for _ in range(size)))

    answers = asyncio.run(burst(SQL_AT_ONCE + SQL_WAITING))
    assert answers == [(200, {"match": True, "differs": []})] * (SQL_AT_ONCE + SQL_WAITING)
    assert most == SQL_AT_ONCE, "never more than two compared at once"
    answers = asyncio.run(burst(SQL_AT_ONCE + SQL_WAITING + 3))
    assert sorted(status for status, _ in answers) == [200] * (SQL_AT_ONCE + SQL_WAITING) + [503] * 3
    assert endpoint.counts["sql"] == {"compared": 2 * (SQL_AT_ONCE + SQL_WAITING), "differed": 0}
    chunking = [endpoint._chunking.acquire(blocking=False) for _ in range(2)]  # pyright: ignore[reportPrivateUsage]
    started = time.monotonic()
    assert all(chunking) and _call(endpoint, "chunk", b"{}") == (503, {"error": "busy"})
    assert time.monotonic() - started < 0.5, "only sql waits: another library is refused at once"

    monkeypatch.setattr(shadow_module, "SQL_WAIT_S", 0.1)
    taken = [endpoint._sql.acquire(blocking=False) for _ in range(SQL_AT_ONCE)]  # pyright: ignore[reportPrivateUsage]
    assert all(taken)
    freed = threading.Timer(0.03, endpoint._sql.release)  # pyright: ignore[reportPrivateUsage]
    freed.start()
    try:
        started = time.monotonic()
        assert _call(endpoint, "sql", body) == (200, {"match": True, "differs": []}), "a slot freed within the wait"
        assert endpoint._sql.acquire(blocking=False)  # pyright: ignore[reportPrivateUsage]
        assert _call(endpoint, "sql", body) == (503, {"error": "busy"}), "none freed within the wait"
        assert time.monotonic() - started < 1.0
    finally:
        freed.join()
        for _ in range(SQL_AT_ONCE):
            endpoint._sql.release()  # pyright: ignore[reportPrivateUsage]
    assert endpoint._sql_waiting == 0  # pyright: ignore[reportPrivateUsage]
    assert endpoint._sql.acquire(blocking=False) and endpoint._sql.acquire(blocking=False)  # pyright: ignore[reportPrivateUsage]
