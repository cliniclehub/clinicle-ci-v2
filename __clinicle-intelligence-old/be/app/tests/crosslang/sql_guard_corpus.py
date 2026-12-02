"""The SQL statements test_sql_guard_parity.py sends both guards: Node's (sql_guard_driver.ts) and the port's.

Seeded, so every run sends the same cases. Each case is a statement and the index of the policy it is checked under.

- POLICIES: the guard's own test policy (a row filter, two views), with bound parameters, bracketed, bare and
  duplicate names, a Unicode schema (letters cased only since Unicode 16, a Kelvin sign, a capital sigma, a letter
  outside the BMP), no objects, and row limits of 1, 5,000, 0, 2.5, NaN (JSON null) and 1e21.
- EDGES: hand-written statements: the guard's own test file's, every refusal it can give, every reserved word it
  refuses and every extra one, comments (line, block, nested, inside strings), quotes and their escapes, brackets,
  semicolons and batches, TOP in every form, CTEs well and badly formed, set operators, derived tables, window
  functions, date parts and casts, Unicode lookalikes (U+212A, U+017F, U+0130, U+0131, fullwidth, Cyrillic, Greek,
  ligatures), whitespace JavaScript has and Python's `\\s` has (and not the other), lone surrogates and characters
  outside the BMP, and statements at the 20,000-unit limit counted both ways (UTF-16 against code points).
- grammar(): random statements from a small SELECT grammar over the policy's own names, then mutated: case, spacing,
  comments, a forbidden word, lookalike or new letters, punctuation the guard refuses, quotes.
"""

from __future__ import annotations

import json
import math
import random
import re
from pathlib import Path
from typing import Final

SEED: Final = 20261125
RANDOM_CASES: Final = 14_000
SCOPED_CASES: Final = 8_000
REVIEW_CASES: Final = 2_000

# The views of each policy, as (name, columns, row filter column or None).
Object = dict[str, object]


def _object(name: str, columns: list[str], row_filter: tuple[str, str] | None = None) -> Object:
    shown: Object = {"name": name, "columns": columns}
    if row_filter is not None:
        shown["rowFilter"] = {"column": row_filter[0], "parameter": row_filter[1]}
    return shown


DELIVERY: Final = _object("dbo.vw_DeliveryDaily", ["Day", "Delivered", "Failed", "Channel"], ("TenantId", "rf_tenant"))
CHANNELS: Final = _object("reporting.vw_Channels", ["Channel", "Label"])
PATIENTS: Final = _object("[dbo].[vw_Patients]", ["PatientId", "Name", "[Ward]", "Admitted"])
BARE: Final = _object("vw_Bare", ["A", "b", "Day"])
VISITS: Final = _object(" clinic . [vw_Visits] ", ["VisitId", "Email", "Day", "Ward"], ("Email", "rf_clinic_vw_visits"))
UNICODE: Final = _object(
    "dbo.vw_\ua7cbard",
    ["\u019bValue", "\u03a3um\u03a3", "\u212aelvin", "\U00010d50x", "\u0130d", "Stra\u00dfe"],
)
DUPLICATE_A: Final = _object("dbo.vw_DeliveryDaily", ["Day"])
DUPLICATE_B: Final = _object("DBO.VW_DELIVERYDAILY", ["Day", "Failed"], ("TenantId", "rf_dup"))
# The policy a Live SQL run builds (sql-connectors.ts), as sql-guard.test.ts and the review's fuzzers use it.
CI_PATIENTS: Final = _object(
    "dbo.ci_patients", ["patient_id", "gender", "birth_year"], ("clinic_email", "rf_dbo_ci_patients")
)
CI_VISITS: Final = _object(
    "dbo.ci_visits", ["visit_id", "patient_id", "visit_date", "status"], ("clinic_email", "rf_dbo_ci_visits")
)
# Row-filter parameters written in capitals: the guard binds them as written and lists them in lower case.
DELIVERY_CASED: Final = _object(
    "dbo.vw_DeliveryDaily", ["Day", "Delivered", "Failed", "Channel"], ("TenantId", "RF_Tenant")
)
CI_PATIENTS_CASED: Final = _object(
    "dbo.ci_patients", ["patient_id", "gender", "birth_year"], ("clinic_email", "RF_DBO_CI_Patients")
)

POLICIES: Final[list[dict[str, object]]] = [
    {"objects": [DELIVERY, CHANNELS], "maxRows": 100},  # 0: the guard's own test policy
    {"objects": [DELIVERY, CHANNELS], "maxRows": 100, "parameters": ["from", "To", "rf_tenant"]},  # 1
    {"objects": [PATIENTS, BARE, VISITS, CHANNELS], "maxRows": 5000, "parameters": ["rf_clinic_vw_visits", "from"]},
    {"objects": [DELIVERY], "maxRows": 1},  # 3
    {"objects": [DELIVERY, CHANNELS], "maxRows": 0},  # 4
    {"objects": [DELIVERY, CHANNELS], "maxRows": None},  # 5: NaN, as JSON carries it
    {"objects": [DELIVERY, CHANNELS], "maxRows": 2.5},  # 6
    {"objects": [DELIVERY, CHANNELS], "maxRows": 1e21, "parameters": []},  # 7
    {"objects": [UNICODE, CHANNELS], "maxRows": 50, "parameters": ["from"]},  # 8
    {"objects": [DUPLICATE_A, DUPLICATE_B, CHANNELS], "maxRows": 10},  # 9
    {"objects": [], "maxRows": 100},  # 10
    {"objects": [DELIVERY, CHANNELS], "maxRows": 5000, "parameters": ["FROM", "x_1"]},  # 11
    {"objects": [CI_PATIENTS, CI_VISITS], "maxRows": 100, "parameters": ["rf_dbo_ci_patients", "rf_dbo_ci_visits"]},
    {"objects": [DELIVERY_CASED, CHANNELS], "maxRows": 100, "parameters": ["From"]},  # 13
    {"objects": [CI_PATIENTS_CASED, CI_VISITS], "maxRows": 100, "parameters": ["RF_DBO_CI_Patients"]},  # 14
]
CLINIC: Final = 12
CASED: Final = 13
CLINIC_CASED: Final = 14
# The policies a scoped statement is built and checked under: the clinic's most often.
SCOPED_POLICIES: Final = (0, 1, 2, 9, CLINIC, CLINIC, CLINIC, CASED, CLINIC_CASED)
# The policies a random statement is checked under, and the views and columns it is built from.
GRAMMAR_POLICIES: Final = (0, 1, 2, 3, 7, 8, 9, 11, CLINIC, CASED)
# The policies a hand-written statement is checked under.
MAIN_POLICIES: Final = (0, 1, 2, 8, 9, CLINIC, CASED, CLINIC_CASED)

_RESERVED_REFUSED: Final = (
    "add alter authorization backup begin break browse bulk cascade check checkpoint close clustered collate column "
    "commit compute constraint contains containstable continue create current_date current_time current_user cursor "
    "database dbcc deallocate declare default delete deny disk distributed double drop dump errlvl exec execute exit "
    "external fetch file fillfactor for foreign freetext freetexttable function goto grant holdlock identity "
    "identity_insert identitycol if index insert into key kill lineno load merge national nocheck nonclustered of off "
    "offsets open opendatasource openquery openrowset openxml option percent pivot plan precision primary print proc "
    "procedure public raiserror read readtext reconfigure references replication restore restrict return revert revoke "
    "rollback rowcount rowguidcol rule save schema securityaudit semantickeyphrasetable "
    "semanticsimilaritydetailstable semanticsimilaritytable session_user set setuser shutdown statistics system_user "
    "table tablesample textsize to tran transaction trigger truncate tsequal unique unpivot update updatetext use user "
    "values varying view waitfor while within writetext"
)
RESERVED_REFUSED: Final = _RESERVED_REFUSED.split()
_EXTRA: Final = (
    "offset next apply throw go send receive enable disable move nolock readpast tablock xlock updlock rowlock paglock "
    "readuncommitted serializable"
)
EXTRA: Final = _EXTRA.split()

# Whitespace JavaScript's \s takes (and trim removes), and characters one of the runtimes calls whitespace but not
# JavaScript (Python's \s takes U+001C to U+001F and U+0085, not U+FEFF; U+180E and U+200B are whitespace in neither).
JS_SPACES: Final = (
    "\t\n\v\f\r \u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f"
    "\u205f\u3000\ufeff"
)
NOT_JS_SPACES: Final = "\x1c\x1d\x1e\x1f\x85\u180e\u200b\u2060"
# Letters that read like ASCII: the Kelvin sign and long s (which /iu folds to k and s), dotted and dotless i,
# fullwidth, Cyrillic and Greek capitals, a ligature, and letters that gained a case pair after Unicode 15.1.
LOOKALIKES: Final = (
    "\u212a",
    "\u017f",
    "\u0130",
    "\u0131",
    "\uff33\uff25\uff2c\uff25\uff23\uff34",
    "\u0435",
    "\u0430",
    "\u03a3",
    "\u039a",
    "\ufb01",
    "\u00df",
    "\u019b",
    "\u0264",
    "\ua7cb",
    "\ua7dc",
    "\U00010d50",
    "\U00010d70",
    "\U00016ea0",
    "\u1c89",
    "\U0001d400",
)
ODD: Final = (
    "\U0001f600",
    "\ud83d",
    "\ude00",
    "\u0301",
    "\u0660",
    "\u00b2",
    "\u2160",
    "\u00a7",
    "`",
    "?",
    "{",
    "}",
    "\\",
    "$",
    "'",
    '"',
    "[",
    "]",
    "#",
    "@",
    "@@",
    ":",
    "::",
    ";",
    "--",
    "/*",
    "*/",
    "0x1F",
    "0X1f",
    "N'",
    "\x00",
    "\x07",
)


def _edges() -> list[tuple[str, int]]:
    """Hand-written cases, each under the policies it is listed with."""
    own = [  # sql-guard.test.ts
        "SELECT Day, Delivered FROM dbo.vw_DeliveryDaily WHERE Day >= '2026-11-01' ORDER BY Day",
        "SELECT TOP (10) Day FROM dbo.vw_DeliveryDaily",
        "SELECT TOP 1000 Day FROM dbo.vw_DeliveryDaily",
        "SELECT TOP (10) PERCENT Day FROM dbo.vw_DeliveryDaily",
        "SELECT YEAR(d.Day) AS y, SUM(d.Delivered) AS delivered, CAST(SUM(d.Failed) AS DECIMAL(10, 2)) AS failed, CASE WHEN SUM(d.Failed) > 0 THEN 'some' ELSE 'none' END AS flag FROM dbo.vw_DeliveryDaily AS d WHERE d.Day > DATEADD(day, -30, GETDATE()) GROUP BY YEAR(d.Day) ORDER BY y",
        "SELECT COUNT(*) AS n FROM dbo.vw_DeliveryDaily",
        "SELECT d.Day, c.Label FROM dbo.vw_DeliveryDaily d INNER JOIN reporting.vw_Channels c ON c.Channel = d.Channel",
        "WITH recent AS (SELECT d.Day, d.Delivered FROM dbo.vw_DeliveryDaily d WHERE d.Day > '2026-01-01') SELECT r.Day, r.Delivered FROM recent r ORDER BY r.Day",
        "DELETE FROM dbo.vw_DeliveryDaily",
        "UPDATE dbo.vw_DeliveryDaily SET Delivered = 0",
        "INSERT INTO dbo.vw_DeliveryDaily (Day) VALUES ('2026-01-01')",
        "SELECT Day INTO dbo.copy FROM dbo.vw_DeliveryDaily",
        "EXEC xp_cmdshell 'dir'",
        "DROP TABLE dbo.vw_DeliveryDaily",
        "SELECT Day FROM dbo.vw_DeliveryDaily; DROP TABLE x",
        "SELECT Day FROM dbo.vw_DeliveryDaily WAITFOR DELAY '00:01'",
        "SELECT Day FROM dbo.vw_DeliveryDaily CHECKPOINT",
        "SELECT Day FROM OPENROWSET('SQLNCLI', 'x', 'SELECT 1')",
        "SELECT Day FROM dbo.vw_DeliveryDaily SELECT PatientId FROM dbo.Patients",
        "MERGE dbo.vw_DeliveryDaily AS t USING x ON 1 = 1 WHEN MATCHED THEN DELETE",
        "BEGIN TRAN SELECT Day FROM dbo.vw_DeliveryDaily",
        "SET ROWCOUNT 0 SELECT Day FROM dbo.vw_DeliveryDaily",
        "DECLARE @x INT SELECT Day FROM dbo.vw_DeliveryDaily",
        "SELECT Day FROM dbo.vw_DeliveryDaily OPTION (MAXDOP 1)",
        "SELECT Day FROM dbo.vw_DeliveryDaily FOR XML PATH",
        "SELECT Day FROM dbo.vw_DeliveryDaily -- hi",
        "SELECT Day FROM dbo.vw_DeliveryDaily /* x */",
        "SELECT @@VERSION AS v FROM dbo.vw_DeliveryDaily",
        "SELECT Day FROM dbo.vw_DeliveryDaily WHERE Day = @evil",
        "SELECT 0x41 AS a FROM dbo.vw_DeliveryDaily",
        "SELECT Day FROM #temp",
        "SELECT Day FROM dbo.vw_DeliveryDaily WHERE Day >= @from",
        "SELECT PatientId FROM dbo.vw_Patients",
        "SELECT name FROM sys.tables",
        "SELECT Day FROM otherdb.dbo.vw_DeliveryDaily",
        "SELECT TABLE_NAME FROM INFORMATION_SCHEMA.TABLES",
        "SELECT d.Day FROM dbo.vw_DeliveryDaily d JOIN dbo.vw_Patients p ON p.PatientId = d.Day",
        "SELECT TenantId FROM dbo.vw_DeliveryDaily",
        "SELECT * FROM dbo.vw_DeliveryDaily",
        "SELECT d.* FROM dbo.vw_DeliveryDaily d",
        "SELECT d.Secret FROM dbo.vw_DeliveryDaily d",
        "SELECT Day FROM dbo.vw_DeliveryDaily d JOIN reporting.vw_Channels c ON c.Channel = d.Channel",
        "WITH x AS (SELECT d.Day FROM dbo.vw_DeliveryDaily d) SELECT Label FROM reporting.vw_Channels",
        "SELECT OBJECT_ID('x') AS o FROM dbo.vw_DeliveryDaily",
        "SELECT d.Day FROM dbo.vw_DeliveryDaily d, reporting.vw_Channels c",
        "SELECT [Day], [Delivered] FROM [dbo].[vw_DeliveryDaily]",
        "SELECT [TenantId] FROM [dbo].[vw_DeliveryDaily]",
        "SELECT Day FROM dbo.vw_DeliveryDaily WHERE Channel = 'x''; DROP TABLE y --'",
    ]
    more = [
        # Empty, blank, too long, a lone semicolon
        "",
        " ",
        "\t\n",
        "\ufeff",
        "\u00a0\u3000",
        ";",
        " ; ",
        ";;",
        "SELECT;",
        "SELECT Day FROM dbo.vw_DeliveryDaily;",
        "SELECT Day FROM dbo.vw_DeliveryDaily;;",
        "SELECT Day FROM dbo.vw_DeliveryDaily ; ",
        "\x85",
        "\u180e",
        "\u200b",
        # Tokenizer refusals and their order
        "-- only a comment",
        "/* only */",
        "SELECT 1 -- x",
        "SELECT /* x */ 1",
        "SELECT 1 /* /* nested */ */",
        "SELECT '--' AS a FROM dbo.vw_DeliveryDaily",
        "SELECT '/* x */' AS a FROM dbo.vw_DeliveryDaily",
        "SELECT 0x FROM x",
        "SELECT 0X41",
        "SELECT 00x41",
        "SELECT 'it''s' AS a FROM dbo.vw_DeliveryDaily",
        "SELECT N'it''s' AS a FROM dbo.vw_DeliveryDaily",
        "SELECT 'unclosed FROM dbo.vw_DeliveryDaily",
        "SELECT N'unclosed",
        "SELECT 'a''",
        "SELECT ''''",
        "SELECT '' AS e FROM dbo.vw_DeliveryDaily",
        "SELECT n'x'",
        "SELECT [Day FROM dbo.vw_DeliveryDaily",
        "SELECT [] FROM dbo.vw_DeliveryDaily",
        "SELECT [a]]b] FROM x",
        "SELECT [Day]] FROM dbo.vw_DeliveryDaily",
        'SELECT "Day" FROM "dbo"."vw_DeliveryDaily"',
        'SELECT "" FROM x',
        'SELECT "a""b" FROM x',
        'SELECT "Day FROM x',
        "SELECT @@ROWCOUNT",
        "SELECT @ FROM x",
        "SELECT @1 FROM x",
        "SELECT @_x FROM x",
        "SELECT Day FROM dbo.vw_DeliveryDaily WHERE Day > @From",
        "SELECT #x",
        "SELECT ##g",
        "SELECT 1.5e3, .5, 5., 1e, 1e+, 2E-3 FROM dbo.vw_DeliveryDaily",
        "SELECT Day::x FROM dbo.vw_DeliveryDaily",
        "SELECT Day FROM dbo.vw_DeliveryDaily WHERE Day <> 1 AND Day != 2 AND Day !< 3 AND Day !> 4 AND Day >= 5",
        "SELECT ~Day & 1 | 2 ^ 3 % 4 FROM dbo.vw_DeliveryDaily",
        "SELECT `Day` FROM x",
        "SELECT Day? FROM x",
        "SELECT {Day} FROM x",
        "SELECT \\ FROM x",
        "SELECT $Day FROM x",
        "SELECT Day$ FROM dbo.vw_DeliveryDaily",
        "SELECT _ FROM dbo.vw_DeliveryDaily",
        "SELECT \U0001f600 FROM x",
        "SELECT \ud83d FROM x",
        "SELECT \ude00",
        "SELECT \uffff",
        "SELECT \uffff FROM dbo.vw_DeliveryDaily",
        "SELECT \U00010000 FROM x",
        "SELECT e\u0301 FROM x",
        "SELECT \u0660 FROM x",
        "SELECT a\u0660 FROM dbo.vw_DeliveryDaily",
        "SELECT TOP \u0665 Day FROM dbo.vw_DeliveryDaily",
        "SELECT \x00",
        "SELECT\x1cDay FROM dbo.vw_DeliveryDaily",
        "SELECT\x85Day FROM dbo.vw_DeliveryDaily",
        "SELECT\ufeffDay\u2028FROM\u3000dbo.vw_DeliveryDaily",
        # Statement shapes
        "SELECT",
        "SELECT Day",
        "WITH",
        "WITH x",
        "WITH x AS",
        "WITH x AS (",
        "WITH x AS (SELECT 1)",
        "WITH x AS (SELECT 1) DELETE FROM y",
        "WITH x AS SELECT 1",
        "WITH (SELECT 1)",
        "WITH x (a, b AS (SELECT 1)",
        "WITH x (a, 1) AS (SELECT 1) SELECT 1",
        "WITH x (a, b) AS (SELECT d.Day, d.Failed FROM dbo.vw_DeliveryDaily d) SELECT x.a, x.b FROM x",
        "WITH x AS (SELECT d.Day FROM dbo.vw_DeliveryDaily d), y AS (SELECT x.Day FROM x) SELECT y.Day FROM y",
        "WITH x AS (SELECT d.Day FROM dbo.vw_DeliveryDaily d), SELECT 1",
        "WITH x AS ((SELECT 1) SELECT 1",
        "WITH [x y] AS (SELECT d.Day FROM dbo.vw_DeliveryDaily d) SELECT [x y].Day FROM [x y]",
        "WITH select AS (SELECT 1) SELECT 1",
        "SELECT 1 WITH (NOLOCK)",
        "SELECT Day FROM dbo.vw_DeliveryDaily WITH (NOLOCK)",
        "SELECT Day FROM dbo.vw_DeliveryDaily WITH x",
        "(SELECT Day FROM dbo.vw_DeliveryDaily)",
        "VALUES (1)",
        "SELECT Day FROM dbo.vw_DeliveryDaily UNION SELECT Day FROM dbo.vw_DeliveryDaily",
        "SELECT Day FROM dbo.vw_DeliveryDaily UNION ALL SELECT Day FROM dbo.vw_DeliveryDaily",
        "SELECT Day FROM dbo.vw_DeliveryDaily EXCEPT SELECT Day FROM dbo.vw_DeliveryDaily",
        "SELECT Day FROM dbo.vw_DeliveryDaily INTERSECT SELECT Day FROM dbo.vw_DeliveryDaily",
        "SELECT Day FROM dbo.vw_DeliveryDaily ALL SELECT Day FROM dbo.vw_DeliveryDaily",
        "SELECT d.Day FROM dbo.vw_DeliveryDaily d WHERE d.Day IN (SELECT e.Day FROM dbo.vw_DeliveryDaily e)",
        "SELECT d.Day FROM dbo.vw_DeliveryDaily d WHERE EXISTS (SELECT 1 FROM reporting.vw_Channels c WHERE c.Channel = d.Channel)",
        "SELECT t.Day FROM (SELECT d.Day FROM dbo.vw_DeliveryDaily d) AS t",
        "SELECT t.Day FROM (SELECT d.Day FROM dbo.vw_DeliveryDaily d) t",
        "SELECT t.Day FROM (SELECT d.Day FROM dbo.vw_DeliveryDaily d)",
        "SELECT t.Day FROM (SELECT d.Day FROM dbo.vw_DeliveryDaily d) AS",
        "SELECT Day FROM (SELECT Day FROM dbo.vw_DeliveryDaily) AS t",
        "SELECT t.Day FROM (SELECT d.Day FROM dbo.vw_DeliveryDaily d) AS t, reporting.vw_Channels c",
        "SELECT t.x FROM (SELECT d.Day AS x FROM dbo.vw_DeliveryDaily d) AS t ORDER BY t.x",
        "SELECT t.Nope FROM (SELECT d.Day FROM dbo.vw_DeliveryDaily d) AS t",
        "SELECT a.Day FROM dbo.vw_DeliveryDaily AS a LEFT OUTER JOIN reporting.vw_Channels AS b ON b.Channel = a.Channel",
        "SELECT a.Day FROM dbo.vw_DeliveryDaily a CROSS JOIN reporting.vw_Channels b",
        "SELECT a.Day FROM dbo.vw_DeliveryDaily a FULL JOIN reporting.vw_Channels b ON 1 = 1",
        "SELECT a.Day FROM dbo.vw_DeliveryDaily a CROSS APPLY reporting.vw_Channels b",
        "SELECT a.Day FROM dbo.vw_DeliveryDaily a JOIN (SELECT c.Channel FROM reporting.vw_Channels c) AS b ON b.Channel = a.Channel",
        "SELECT Day FROM",
        "SELECT Day FROM 1",
        "SELECT Day FROM dbo.",
        "SELECT Day FROM .vw_DeliveryDaily",
        "SELECT Day FROM a.b.c.d",
        "SELECT Day FROM dbo.vw_DeliveryDaily AS",
        "SELECT Day FROM dbo.vw_DeliveryDaily AS 1",
        "SELECT Day FROM dbo.vw_DeliveryDaily AS [select]",
        "SELECT Day FROM dbo.vw_DeliveryDaily select",
        "SELECT Day FROM vw_DeliveryDaily",
        "SELECT Day FROM DBO.VW_DELIVERYDAILY",
        "SELECT Day FROM [dbo].[VW_DeliveryDaily] x",
        "SELECT Day FROM [ dbo ].[vw_DeliveryDaily]",
        # Bracketed names are trimmed as JavaScript trims: U+FEFF and U+3000 go, U+0085 and U+001F stay.
        "SELECT Day FROM [\ufeffdbo].[vw_DeliveryDaily\u3000]",
        "SELECT Day FROM [\x85dbo].[vw_DeliveryDaily]",
        "SELECT Day FROM [dbo\x1f].[vw_DeliveryDaily]",
        "SELECT x.VisitId FROM [\u00a0clinic].[vw_Visits\u2028] x",
        "SELECT Day FROM [dbo.vw_DeliveryDaily]",
        "SELECT x.Day FROM dbo.vw_DeliveryDaily",
        "SELECT vw_DeliveryDaily.Day FROM dbo.vw_DeliveryDaily",
        "SELECT dbo.vw_DeliveryDaily.Day FROM dbo.vw_DeliveryDaily",
        "SELECT d. FROM dbo.vw_DeliveryDaily d",
        "SELECT d.1 FROM dbo.vw_DeliveryDaily d",
        "SELECT d.[Day] FROM dbo.vw_DeliveryDaily d",
        'SELECT d."Day" FROM dbo.vw_DeliveryDaily d',
        "SELECT d.'Day' FROM dbo.vw_DeliveryDaily d",
        "SELECT d.@from FROM dbo.vw_DeliveryDaily d",
        "SELECT d.Day FROM dbo.vw_DeliveryDaily d WHERE d.",
        "SELECT d.(Day) FROM dbo.vw_DeliveryDaily d",
        "SELECT d.Day.x FROM dbo.vw_DeliveryDaily d",
        "SELECT d.[Day].[x] FROM dbo.vw_DeliveryDaily d",
        "SELECT d.Day FROM dbo.vw_DeliveryDaily d ORDER BY d.Day.",
        "SELECT t.x.y FROM (SELECT d.Day AS x FROM dbo.vw_DeliveryDaily d) t",
        "SELECT Day AS FROM dbo.vw_DeliveryDaily",
        "SELECT Day AS [d] FROM dbo.vw_DeliveryDaily ORDER BY d",
        "SELECT Day d FROM dbo.vw_DeliveryDaily ORDER BY d",
        "SELECT Day AS n FROM dbo.vw_DeliveryDaily WHERE n = 1",
        "SELECT COUNT(*) FROM dbo.vw_DeliveryDaily",
        "SELECT COUNT( * ) FROM dbo.vw_DeliveryDaily",
        "SELECT 2 * 3 FROM dbo.vw_DeliveryDaily",
        "SELECT Day * Failed FROM dbo.vw_DeliveryDaily",
        "SELECT *, Day FROM dbo.vw_DeliveryDaily",
        "SELECT DISTINCT * FROM dbo.vw_DeliveryDaily",
        "SELECT ALL * FROM dbo.vw_DeliveryDaily",
        "SELECT Day, * FROM dbo.vw_DeliveryDaily",
        "SELECT * Day FROM dbo.vw_DeliveryDaily",
        "SELECT CAST(Day AS NVARCHAR(MAX)) AS d FROM dbo.vw_DeliveryDaily",
        "SELECT CAST(Day AS blob) FROM dbo.vw_DeliveryDaily",
        "SELECT TRY_CAST(Day AS DATE) FROM dbo.vw_DeliveryDaily",
        "SELECT CONVERT(VARCHAR(10), Day, 120) FROM dbo.vw_DeliveryDaily",
        "SELECT CONVERT(Day, VARCHAR) FROM dbo.vw_DeliveryDaily",
        "SELECT TRY_CONVERT(datetime2, Day) FROM dbo.vw_DeliveryDaily",
        "SELECT DATEADD(yy, 1, Day), DATEDIFF(dd, Day, GETDATE()), DATEPART(iso_week, Day), DATENAME(dw, Day) FROM dbo.vw_DeliveryDaily",
        "SELECT DATEADD(Failed, 1, Day) FROM dbo.vw_DeliveryDaily",
        "SELECT DATEPART(year FROM Day) FROM dbo.vw_DeliveryDaily",
        "SELECT DATETRUNC(month, Day) FROM dbo.vw_DeliveryDaily",
        "SELECT EXTRACT(year FROM Day) FROM dbo.vw_DeliveryDaily",
        "SELECT MAX(Day), MIN(Day), AVG(Failed), STRING_AGG(Channel, ',') FROM dbo.vw_DeliveryDaily",
        "SELECT LEN(Channel) FROM dbo.vw_DeliveryDaily",
        "SELECT len (Channel) FROM dbo.vw_DeliveryDaily",
        "SELECT Nope(Day) FROM dbo.vw_DeliveryDaily",
        "SELECT ROW_NUMBER() OVER (PARTITION BY Channel ORDER BY Day DESC) AS rn FROM dbo.vw_DeliveryDaily",
        "SELECT SUM(Failed) OVER (ORDER BY Day ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW) FROM dbo.vw_DeliveryDaily",
        "SELECT SUM(Failed) OVER (ORDER BY Day RANGE BETWEEN 1 PRECEDING AND 1 FOLLOWING) FROM dbo.vw_DeliveryDaily",
        "SELECT CASE Channel WHEN 'a' THEN 1 ELSE 0 END FROM dbo.vw_DeliveryDaily",
        "SELECT Day FROM dbo.vw_DeliveryDaily WHERE Channel LIKE 'a%' ESCAPE '!' AND Day IS NOT NULL AND Failed BETWEEN 1 AND 2",
        "SELECT Day FROM dbo.vw_DeliveryDaily WHERE Channel IN ('a', 'b') OR NOT Failed > 0 GROUP BY Day HAVING COUNT(*) > 1",
        "SELECT Day FROM dbo.vw_DeliveryDaily ORDER BY Day OFFSET 10 ROWS FETCH NEXT 5 ROWS ONLY",
        "SELECT Day FROM dbo.vw_DeliveryDaily WHERE Day > ANY (SELECT e.Day FROM dbo.vw_DeliveryDaily e)",
        "SELECT Day FROM dbo.vw_DeliveryDaily WHERE Day = SOME (SELECT e.Day FROM dbo.vw_DeliveryDaily e)",
        "SELECT Day FROM dbo.vw_DeliveryDaily WHERE Day = (SELECT MAX(e.Day) FROM dbo.vw_DeliveryDaily e)",
        "SELECT (SELECT 1) FROM dbo.vw_DeliveryDaily",
        "SELECT 1 FROM dbo.vw_DeliveryDaily SELECT 2",
        "SELECT ((Day)) FROM dbo.vw_DeliveryDaily",
        "SELECT (Day FROM dbo.vw_DeliveryDaily",
        "SELECT Day) FROM dbo.vw_DeliveryDaily",
        "SELECT Day FROM dbo.vw_DeliveryDaily WHERE (Day > 1",
        "SELECT Day FROM dbo.vw_DeliveryDaily WHERE Day > 1)",
        "SELECT CURRENT_TIMESTAMP, CURRENT_DATE FROM dbo.vw_DeliveryDaily",
        "SELECT COALESCE(Day, NULLIF(Failed, 0)) FROM dbo.vw_DeliveryDaily",
        # TOP in every form
        "SELECT TOP 5 Day FROM dbo.vw_DeliveryDaily",
        "SELECT TOP (5) Day FROM dbo.vw_DeliveryDaily",
        "SELECT TOP 0 Day FROM dbo.vw_DeliveryDaily",
        "SELECT TOP 100 Day FROM dbo.vw_DeliveryDaily",
        "SELECT TOP 101 Day FROM dbo.vw_DeliveryDaily",
        "SELECT TOP 007 Day FROM dbo.vw_DeliveryDaily",
        "SELECT TOP 1e2 Day FROM dbo.vw_DeliveryDaily",
        "SELECT TOP 1.5 Day FROM dbo.vw_DeliveryDaily",
        "SELECT TOP (5 Day FROM dbo.vw_DeliveryDaily",
        "SELECT TOP Day FROM dbo.vw_DeliveryDaily",
        "SELECT TOP @from Day FROM dbo.vw_DeliveryDaily",
        "SELECT TOP (@from) Day FROM dbo.vw_DeliveryDaily",
        "SELECT DISTINCT TOP 5 Day FROM dbo.vw_DeliveryDaily",
        "SELECT DISTINCT Day FROM dbo.vw_DeliveryDaily",
        "SELECT ALL Day FROM dbo.vw_DeliveryDaily",
        "SELECT TOP 99999999999999999999 Day FROM dbo.vw_DeliveryDaily",
        "SELECT TOP " + "9" * 400 + " Day FROM dbo.vw_DeliveryDaily",
        "SELECT TOP 5000 Day FROM dbo.vw_DeliveryDaily",
        "SELECT TOP 5001 Day FROM dbo.vw_DeliveryDaily",
        "SELECT TOP 1 Day FROM dbo.vw_DeliveryDaily",
        "SELECT TOP 2 Day FROM dbo.vw_DeliveryDaily",
        "SELECT Day FROM dbo.vw_DeliveryDaily WHERE Day IN (SELECT TOP 5 e.Day FROM dbo.vw_DeliveryDaily e)",
        "SELECT TOP 1000000000000000000000 Day FROM dbo.vw_DeliveryDaily",
        "SELECT TOP 1000000000000000000001 Day FROM dbo.vw_DeliveryDaily",
        # System objects
        "SELECT sp_who FROM x",
        "SELECT xp_cmdshell('dir')",
        "SELECT fn_x(1) FROM dbo.vw_DeliveryDaily",
        "SELECT SP_HELP FROM x",
        "SELECT spx_a FROM dbo.vw_DeliveryDaily",
        "SELECT \u017fp_who FROM x",
        "SELECT x\u212a FROM x",
        "SELECT [sp_who] FROM x",
        "EXECUTE sp_executesql N'SELECT 1'",
        "SELECT Day FROM OPENQUERY(x, 'SELECT 1')",
        "SELECT * INTO #t FROM dbo.vw_DeliveryDaily",
        # Unicode identifiers and lookalikes
        "\u017fELECT Day FROM dbo.vw_DeliveryDaily",
        "\uff33\uff25\uff2c\uff25\uff23\uff34 Day FROM dbo.vw_DeliveryDaily",
        "S\u0435LECT Day FROM dbo.vw_DeliveryDaily",
        "SELECT Day FROM dbo.vw_DeliveryDaily WHERE \u212aEY = 1",
        "SELECT Day FROM dbo.vw_DeliveryDaily WHERE \u212aILL = 1",
        "SELECT Day FROM dbo.vw_DeliveryDaily \u212aILL",
        "SELECT \u0130NSERT FROM x",
        "SELECT \u0131nsert FROM x",
        "SELECT \ufb01le FROM x",
        "SELECT [\u212aILL] FROM dbo.vw_DeliveryDaily",
        "SELECT d.Day AS \u03a3\u0391\u03a3 FROM dbo.vw_DeliveryDaily d ORDER BY \u03c3\u03b1\u03c2",
        "SELECT d.Day AS \u03a3\u0391\u03a3 FROM dbo.vw_DeliveryDaily d ORDER BY \u03a3\u03b1\u03c3",
        "SELECT \u03a3um\u03a3 FROM dbo.vw_\ua7cbard",
        "SELECT \u019bValue FROM dbo.vw_\ua7cbard",
        "SELECT \ua7dcvalue FROM dbo.vw_\ua7cbard",
        "SELECT \u0264ard.\u019bvalue FROM dbo.vw_\u0264ard",
        "SELECT w.\U00010d50X FROM dbo.vw_\ua7cbard AS w",
        "SELECT w.\U00010d70x FROM dbo.vw_\ua7cbard w",
        "SELECT \u212aelvin, kelvin FROM dbo.vw_\ua7cbard",
        "SELECT i\u0307d FROM dbo.vw_\ua7cbard",
        "SELECT \u0130D FROM dbo.vw_\ua7cbard",
        "SELECT STRASSE FROM dbo.vw_\ua7cbard",
        "SELECT stra\u00dfe FROM dbo.vw_\ua7cbard",
        "SELECT \U0001d400 FROM dbo.vw_\ua7cbard",
        "SELECT x FROM dbo.VW_\ua7cbARD x",
        "SELECT \u1c89 FROM x",
        "SELECT \U00016ea0 FROM x",
        "SELECT a FROM [dbo].[\u0130]",
        "SELECT a FROM \u00c9cole.Vue \u00c9",
    ]
    statement_words = [f"{word.upper()} x" for word in RESERVED_REFUSED + EXTRA] + [
        f"SELECT Day FROM dbo.vw_DeliveryDaily WHERE {word} = 1" for word in RESERVED_REFUSED + EXTRA  # noqa: S608
    ] + [f"SELECT [{word}] FROM dbo.vw_DeliveryDaily" for word in RESERVED_REFUSED + EXTRA]  # noqa: S608  # fmt: skip
    long_ascii = "SELECT Day FROM dbo.vw_DeliveryDaily WHERE Channel = '"
    long_cases = []
    for total in (19_999, 20_000, 20_001):
        long_cases.append(long_ascii + "x" * (total - len(long_ascii) - 1) + "'")
    # Astral characters count two units each: 10,000 code points but 20,002 units, and the other way round.
    astral = "\U0001f600"
    for units in (19_998, 20_000, 20_002):
        body = (units - len(long_ascii) - 1) // 2
        long_cases.append(long_ascii + astral * body + "x" * ((units - len(long_ascii) - 1) % 2) + "'")
    long_cases.append("SELECT " + "Day+" * 4_990 + "Day FROM dbo.vw_DeliveryDaily")
    long_cases.append("SELECT " + "(" * 2_000 + "Day" + ")" * 2_000 + " FROM dbo.vw_DeliveryDaily")
    long_cases.append(" " * 25_000)
    long_cases.append("x" * 30_000)
    cases: list[tuple[str, int]] = []
    for text in own + more + long_cases + guard_test_statements() + SCOPES + REVIEW_PROBES:
        cases.extend((text, policy) for policy in MAIN_POLICIES)
    for text in own[:8] + more[-40:]:
        cases.extend((text, policy) for policy in (3, 4, 5, 6, 7, 10, 11))
    cases.extend((text, 0) for text in statement_words)
    return cases


GUARD_TESTS: Final = Path(__file__).resolve().parents[3] / "ai" / "server" / "agent-platform" / "sql-guard.test.ts"
_TEST_LITERAL: Final = re.compile(r'"((?:SELECT|WITH|DELETE|UPDATE|INSERT|EXEC|DROP|MERGE)\b(?:[^"\\]|\\.)*)"')


def guard_test_statements() -> list[str]:
    """Every statement sql-guard.test.ts writes as a string literal (its inputs, and the rewritten statements it
    expects), once each."""
    source = GUARD_TESTS.read_text("utf-8")
    return list(dict.fromkeys(json.loads(f'"{body}"') for body in _TEST_LITERAL.findall(source)))


# Shapes the guard's scopes, CTE order, joins, functions, TOP, CASE words and statement boundaries decide: each written
# for the clinic views and the delivery views, accepted and refused.
SCOPES: Final = [
    # A CTE sees only the CTEs before it; a later one's name is the object it names.
    "WITH x AS (SELECT y.patient_id FROM y), y AS (SELECT p.patient_id FROM dbo.ci_patients AS p) SELECT x.patient_id FROM x",
    "WITH x AS (SELECT p.patient_id FROM dbo.ci_patients AS p), y AS (SELECT z.patient_id FROM z), z AS (SELECT q.patient_id FROM dbo.ci_visits AS q) SELECT y.patient_id FROM y",
    "WITH a AS (SELECT b.k FROM b), b (k) AS (SELECT 1) SELECT a.k FROM a",
    "WITH a AS (SELECT x.Day FROM vw_DeliveryDaily AS x), vw_DeliveryDaily AS (SELECT 1 AS Day) SELECT a.Day FROM a",
    "WITH a AS (SELECT x.Day FROM vw_deliverydaily AS x) SELECT a.Day FROM a",
    "WITH [ci_patients] AS (SELECT 1 AS patient_id) SELECT c.patient_id FROM [ci_patients] AS c",
    "WITH CI_PATIENTS AS (SELECT 1 AS patient_id) SELECT c.patient_id FROM CI_PATIENTS AS c",
    "WITH vw_Channels AS (SELECT 1 AS Label) SELECT c.Label FROM vw_Channels AS c",
    "WITH a AS (SELECT 1 AS k), A AS (SELECT 2 AS k) SELECT a.k FROM a",
    "WITH a AS (SELECT 1 AS k), [a] AS (SELECT 2 AS k) SELECT a.k FROM a",
    "WITH a AS (SELECT a.k FROM a UNION ALL SELECT 1) SELECT a.k FROM a",
    "WITH a (k) AS (SELECT 1 UNION ALL SELECT a.k + 1 FROM a WHERE a.k < 3) SELECT a.k FROM a",
    "WITH a (k) AS (SELECT 1 UNION SELECT a.k + 1 FROM a WHERE a.k < 3) SELECT a.k FROM a",
    "WITH a (k) AS (SELECT 1 UNION ALL SELECT b.k FROM (SELECT a.k + 1 AS k FROM a) AS b WHERE b.k < 3) SELECT a.k FROM a",
    "WITH a (k) AS (SELECT 1 UNION ALL SELECT x.k + 1 FROM a AS x WHERE x.k < 3), b AS (SELECT a.k FROM a) SELECT b.k FROM b",
    "WITH a (k) AS (SELECT (SELECT COUNT(*) FROM a) UNION ALL SELECT 1) SELECT a.k FROM a",
    "WITH a AS (SELECT d.Day FROM dbo.vw_DeliveryDaily d), b AS (SELECT a.Day FROM a), c AS (SELECT b.Day FROM b) SELECT c.Day FROM c",
    "WITH a AS (SELECT d.Day FROM dbo.vw_DeliveryDaily d) SELECT a.Day FROM a JOIN a AS b ON b.Day = a.Day",
    "WITH a AS (SELECT d.Day FROM dbo.vw_DeliveryDaily d) SELECT x.Day FROM (SELECT a.Day FROM a) AS x",
    "WITH a AS (SELECT p.patient_id FROM dbo.ci_patients AS p) SELECT a.patient_id FROM a WHERE a.patient_id IN (SELECT a.patient_id FROM a)",
    # A comma after ON, after CROSS JOIN, after a subquery, and inside ON's parentheses.
    "SELECT p.patient_id FROM dbo.ci_patients AS p JOIN dbo.ci_visits AS v ON v.patient_id = p.patient_id, dbo.ci_patients AS q",
    "SELECT d.Day FROM dbo.vw_DeliveryDaily AS d JOIN reporting.vw_Channels AS c ON c.Channel = d.Channel, reporting.vw_Channels AS e",
    "SELECT d.Day FROM dbo.vw_DeliveryDaily AS d JOIN reporting.vw_Channels AS c ON c.Channel IN ('a', 'b')",
    "SELECT d.Day FROM dbo.vw_DeliveryDaily AS d JOIN reporting.vw_Channels AS c ON COALESCE(c.Channel, 'x') = d.Channel",
    "SELECT d.Day FROM dbo.vw_DeliveryDaily AS d JOIN reporting.vw_Channels AS c ON c.Channel = d.Channel WHERE d.Day IN (1, 2)",
    "SELECT d.Day FROM dbo.vw_DeliveryDaily AS d JOIN reporting.vw_Channels AS c ON c.Channel = d.Channel JOIN dbo.vw_DeliveryDaily AS e ON e.Day = d.Day, reporting.vw_Channels",
    "SELECT d.Day FROM dbo.vw_DeliveryDaily AS d CROSS JOIN reporting.vw_Channels AS c JOIN dbo.vw_DeliveryDaily AS e ON e.Day = d.Day",
    "SELECT d.Day FROM dbo.vw_DeliveryDaily AS d JOIN (SELECT c.Channel FROM reporting.vw_Channels AS c) AS c ON c.Channel = d.Channel, dbo.x",
    "SELECT d.Day FROM dbo.vw_DeliveryDaily AS d JOIN reporting.vw_Channels AS c ON (c.Channel = d.Channel, 1)",
    "SELECT d.Day FROM dbo.vw_DeliveryDaily AS d ON 1 = 1",
    "SELECT d.Day FROM dbo.vw_DeliveryDaily AS d JOIN reporting.vw_Channels AS c ON 1 = 1 ON 2 = 2",
    "SELECT d.Day FROM dbo.vw_DeliveryDaily AS d JOIN reporting.vw_Channels AS c",
    "SELECT d.Day FROM dbo.vw_DeliveryDaily AS d JOIN reporting.vw_Channels AS c WHERE 1 = 1",
    "SELECT d.Day FROM dbo.vw_DeliveryDaily AS d LEFT JOIN reporting.vw_Channels AS c JOIN dbo.vw_DeliveryDaily AS e ON 1 = 1 ON 1 = 1",
    "SELECT d.Day FROM dbo.vw_DeliveryDaily AS d WHERE EXISTS (SELECT 1 FROM reporting.vw_Channels AS c JOIN dbo.vw_DeliveryDaily AS e ON e.Channel = c.Channel)",
    "SELECT d.Day FROM dbo.vw_DeliveryDaily AS d WHERE EXISTS (SELECT 1 FROM reporting.vw_Channels AS c ON 1 = 1)",
    "SELECT d.Day FROM (dbo.vw_DeliveryDaily AS d)",
    "SELECT d.Day FROM ((SELECT e.Day FROM dbo.vw_DeliveryDaily AS e)) AS d",
    "SELECT d.Day FROM dbo.vw_DeliveryDaily AS d JOIN (reporting.vw_Channels AS c) ON 1 = 1",
    # alias.name( and bracketed or quoted function names.
    "SELECT p.UPPER(p.gender) AS g FROM dbo.ci_patients AS p",
    "SELECT d.LEN(d.Channel) AS n FROM dbo.vw_DeliveryDaily AS d",
    "SELECT d.[LEN](d.Channel) AS n FROM dbo.vw_DeliveryDaily AS d",
    'SELECT d."LEN"(d.Channel) AS n FROM dbo.vw_DeliveryDaily AS d',
    'SELECT "LEN"(p.gender) AS g FROM dbo.ci_patients AS p',
    "SELECT [UPPER](p.gender) AS g FROM dbo.ci_patients AS p",
    "SELECT dbo.ci_patients(1) AS g FROM dbo.ci_patients AS p",
    "SELECT x.y.z(1) AS g FROM dbo.ci_patients AS p",
    "SELECT p.gender (1) AS g FROM dbo.ci_patients AS p",
    "SELECT p.[sp_x] AS g FROM dbo.ci_patients AS p",
    'SELECT p."fn_x" AS g FROM dbo.ci_patients AS p',
    "SELECT [xp_cmdshell] FROM dbo.ci_patients",
    'SELECT "SP_WHO" FROM dbo.ci_patients',
    "SELECT [\u017fp_who] FROM dbo.ci_patients",
    "SELECT d.Day FROM dbo.vw_DeliveryDaily AS [fn_d]",
    "WITH [sp_c] AS (SELECT 1 AS k) SELECT 1",
    # Aliases resolve from the innermost SELECT outward, reused at every depth.
    "SELECT a.patient_id FROM dbo.ci_patients AS a WHERE a.patient_id IN (SELECT a.patient_id FROM dbo.ci_visits AS a WHERE EXISTS (SELECT 1 FROM dbo.ci_patients AS a WHERE a.gender = 'F'))",
    "SELECT a.patient_id FROM dbo.ci_patients AS a WHERE a.patient_id IN (SELECT a.patient_id FROM dbo.ci_visits AS a WHERE EXISTS (SELECT 1 FROM dbo.ci_patients AS a WHERE a.status = 'F'))",
    "SELECT a.patient_id FROM dbo.ci_patients AS a WHERE a.patient_id IN (SELECT a.visit_id FROM dbo.ci_visits AS a WHERE a.patient_id = a.patient_id)",
    "SELECT a.patient_id FROM dbo.ci_patients AS a WHERE a.patient_id IN (SELECT b.patient_id FROM dbo.ci_visits AS b WHERE b.patient_id = a.patient_id AND a.gender = 'F')",
    "SELECT a.patient_id FROM dbo.ci_patients AS a WHERE a.patient_id IN (SELECT b.patient_id FROM dbo.ci_visits AS b WHERE a.status = 'x')",
    "SELECT a.status FROM dbo.ci_visits AS a WHERE EXISTS (SELECT 1 FROM dbo.ci_patients AS a WHERE a.gender = 'F') AND a.status = 'done'",
    "SELECT a.gender FROM dbo.ci_visits AS a WHERE EXISTS (SELECT 1 FROM dbo.ci_patients AS a)",
    "SELECT d.x FROM (SELECT a.patient_id AS x FROM dbo.ci_patients AS a) AS d JOIN dbo.ci_patients AS a ON a.patient_id = d.x",
    "SELECT d.x FROM (SELECT a.patient_id AS x FROM dbo.ci_patients AS b) AS d JOIN dbo.ci_patients AS a ON a.patient_id = d.x",
    "SELECT d.x FROM dbo.ci_patients AS a JOIN (SELECT b.patient_id AS x FROM dbo.ci_patients AS b WHERE b.patient_id = a.patient_id) AS d ON 1 = 1",
    "SELECT d.x FROM dbo.ci_patients AS a JOIN (SELECT e.x FROM (SELECT a.patient_id AS x FROM dbo.ci_visits AS c) AS e) AS d ON 1 = 1",
    "SELECT d.x FROM dbo.ci_patients AS a WHERE EXISTS (SELECT 1 FROM (SELECT a.patient_id AS x FROM dbo.ci_visits AS c) AS d)",
    "SELECT p.patient_id FROM dbo.ci_patients AS p JOIN dbo.ci_visits AS v ON v.patient_id = (SELECT MAX(w.patient_id) FROM dbo.ci_visits AS w WHERE w.status = v.status)",
    "SELECT p.patient_id FROM dbo.ci_patients AS p JOIN dbo.ci_visits AS v ON v.patient_id = (SELECT MAX(w.patient_id) FROM dbo.ci_visits AS w WHERE w.status = x.status) JOIN dbo.ci_visits AS x ON 1 = 1",
    "SELECT p.patient_id FROM dbo.ci_patients AS p JOIN dbo.ci_visits AS v ON v.patient_id = p.patient_id JOIN dbo.ci_visits AS w ON w.visit_id = v.visit_id",
    "SELECT p.patient_id FROM dbo.ci_patients AS p JOIN dbo.ci_visits AS v ON w.visit_id = v.visit_id JOIN dbo.ci_visits AS w ON w.visit_id = v.visit_id",
    "SELECT p.patient_id FROM dbo.ci_patients AS p JOIN dbo.ci_visits AS v ON v.patient_id = p.patient_id WHERE w.visit_id = 1",
    "SELECT ci_patients.gender FROM dbo.ci_patients",
    "SELECT ci_patients.gender FROM dbo.ci_patients JOIN dbo.ci_patients AS q ON 1 = 1",
    "SELECT ci_patients.gender FROM dbo.ci_patients JOIN dbo.ci_patients ON 1 = 1",
    "SELECT ci_patients.status FROM dbo.ci_visits AS ci_patients",
    "SELECT p.patient_id FROM dbo.ci_patients AS p JOIN (SELECT 1 AS k) AS P ON 1 = 1",
    "SELECT p.patient_id FROM dbo.ci_patients AS p JOIN (SELECT 1 AS k) AS [p] ON 1 = 1",
    "SELECT a.gender AS g FROM dbo.ci_patients AS a UNION SELECT a.status FROM dbo.ci_visits AS a UNION SELECT a.gender FROM dbo.ci_patients AS a ORDER BY g",
    "SELECT a.gender AS g FROM dbo.ci_patients AS a UNION SELECT a.status AS h FROM dbo.ci_visits AS a ORDER BY h",
    "SELECT a.gender AS g FROM dbo.ci_patients AS a UNION (SELECT a.status FROM dbo.ci_visits AS a) ORDER BY g",
    "SELECT a.gender AS g FROM dbo.ci_patients AS a WHERE a.gender IN (SELECT b.status FROM dbo.ci_visits AS b UNION SELECT a.gender FROM dbo.ci_visits AS c)",
    "SELECT a.gender FROM dbo.ci_patients AS a EXCEPT SELECT a.status FROM dbo.ci_visits AS a INTERSECT SELECT a.gender FROM dbo.ci_patients AS a",
    # ORDER BY a select alias: whole items only, of its own SELECT, never in OVER.
    "SELECT p.patient_id, ROW_NUMBER() OVER (ORDER BY p.birth_year) AS rn FROM dbo.ci_patients AS p ORDER BY rn",
    "SELECT p.patient_id, ROW_NUMBER() OVER (ORDER BY rn) AS rn FROM dbo.ci_patients AS p",
    "SELECT p.patient_id AS i, ROW_NUMBER() OVER (ORDER BY i) AS rn FROM dbo.ci_patients AS p",
    "SELECT p.patient_id AS i, ROW_NUMBER() OVER (PARTITION BY i ORDER BY p.gender) AS rn FROM dbo.ci_patients AS p",
    "SELECT p.patient_id AS i, ROW_NUMBER() OVER (ORDER BY p.gender DESC, i) AS rn FROM dbo.ci_patients AS p JOIN dbo.ci_visits AS v ON 1 = 1",
    "SELECT d.Day, SUM(d.Failed) OVER (ORDER BY d.Day) AS s FROM dbo.vw_DeliveryDaily AS d ORDER BY s DESC",
    "SELECT d.Day, SUM(d.Failed) OVER (ORDER BY Day) AS s FROM dbo.vw_DeliveryDaily AS d",
    "SELECT Day, SUM(Failed) OVER (ORDER BY Day ROWS UNBOUNDED PRECEDING) AS s FROM dbo.vw_DeliveryDaily",
    "SELECT d.Day, SUM(d.Failed) OVER (PARTITION BY d.Channel ORDER BY d.Day RANGE BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW) AS s FROM dbo.vw_DeliveryDaily AS d",
    "SELECT d.Day AS x FROM dbo.vw_DeliveryDaily AS d ORDER BY x, d.Day",
    "SELECT d.Day AS x FROM dbo.vw_DeliveryDaily AS d ORDER BY x + 1",
    "SELECT d.Day AS x FROM dbo.vw_DeliveryDaily AS d ORDER BY (x)",
    "SELECT d.Day AS x FROM dbo.vw_DeliveryDaily AS d ORDER BY LEN(x)",
    "SELECT d.Day AS x FROM dbo.vw_DeliveryDaily AS d ORDER BY x ASC, x DESC",
    "SELECT d.Day AS x FROM dbo.vw_DeliveryDaily AS d WHERE d.Day IN (SELECT e.Day FROM dbo.vw_DeliveryDaily AS e ORDER BY x)",
    "SELECT d.Day AS x FROM dbo.vw_DeliveryDaily AS d WHERE d.Day IN (SELECT TOP 1 e.Day AS y FROM dbo.vw_DeliveryDaily AS e ORDER BY y)",
    "SELECT d.Day AS x FROM dbo.vw_DeliveryDaily AS d JOIN reporting.vw_Channels AS c ON c.Channel = d.Channel ORDER BY x",
    "SELECT d.Day AS x FROM dbo.vw_DeliveryDaily AS d JOIN reporting.vw_Channels AS c ON c.Channel = d.Channel GROUP BY d.Day ORDER BY x",
    "SELECT d.Day x FROM dbo.vw_DeliveryDaily AS d JOIN reporting.vw_Channels AS c ON c.Channel = d.Channel ORDER BY x",
    # TOP: exactly n or (n).
    "SELECT TOP (1 + 1) d.Day FROM dbo.vw_DeliveryDaily AS d",
    "SELECT TOP (5) + 1 d.Day FROM dbo.vw_DeliveryDaily AS d",
    "SELECT TOP (5 d.Day FROM dbo.vw_DeliveryDaily AS d",
    "SELECT TOP (5)) d.Day FROM dbo.vw_DeliveryDaily AS d",
    "SELECT TOP (5) PERCENT d.Day FROM dbo.vw_DeliveryDaily AS d",
    "SELECT TOP 5 PERCENT d.Day FROM dbo.vw_DeliveryDaily AS d",
    "SELECT DISTINCT TOP (5) d.Day FROM dbo.vw_DeliveryDaily AS d",
    "SELECT ALL TOP 5 d.Day FROM dbo.vw_DeliveryDaily AS d",
    "SELECT TOP (5) (SELECT 1) AS k FROM dbo.vw_DeliveryDaily AS d",
    "SELECT TOP 5 (SELECT 1) AS k FROM dbo.vw_DeliveryDaily AS d",
    "SELECT TOP ((5)) (SELECT 1) AS k FROM dbo.vw_DeliveryDaily AS d",
    "SELECT TOP (5) WITH TIES d.Day FROM dbo.vw_DeliveryDaily AS d ORDER BY d.Day",
    "SELECT d.Day FROM dbo.vw_DeliveryDaily AS d WHERE d.Day IN (SELECT TOP (1 + 1) e.Day FROM dbo.vw_DeliveryDaily AS e)",
    "SELECT d.Day FROM dbo.vw_DeliveryDaily AS d WHERE d.Day IN (SELECT TOP 5 (SELECT 1) FROM dbo.vw_DeliveryDaily AS e)",
    # END, WHEN, THEN and ELSE only inside CASE; a parenthesized SELECT only where a subquery can stand.
    "SELECT p.patient_id FROM dbo.ci_patients AS p ORDER BY p.patient_id END CONVERSATION @rf_dbo_ci_patients",
    "SELECT p.patient_id FROM dbo.ci_patients AS p END CONVERSATION @rf_dbo_ci_patients WITH CLEANUP",
    "SELECT p.patient_id FROM dbo.ci_patients AS p WHERE p.patient_id = 1 END",
    "SELECT d.Day FROM dbo.vw_DeliveryDaily AS d END CONVERSATION '6F9619FF-8B86-D011-B42D-00C04FC964FF'",
    "SELECT CASE WHEN d.Failed > 0 THEN 1 END AS f FROM dbo.vw_DeliveryDaily AS d END",
    "SELECT CASE WHEN d.Failed > 0 THEN 1 END END AS f FROM dbo.vw_DeliveryDaily AS d",
    "SELECT CASE WHEN d.Failed > 0 THEN 1 AS f FROM dbo.vw_DeliveryDaily AS d",
    "SELECT (CASE WHEN d.Failed > 0 THEN 1) AS f FROM dbo.vw_DeliveryDaily AS d",
    "SELECT CASE WHEN (d.Failed > 0 THEN 1 END) AS f FROM dbo.vw_DeliveryDaily AS d",
    "SELECT CASE WHEN d.Failed > 0 THEN (SELECT 1) ELSE (SELECT 2) END AS f FROM dbo.vw_DeliveryDaily AS d",
    "SELECT CASE (SELECT 1) WHEN 1 THEN 2 END AS f FROM dbo.vw_DeliveryDaily AS d",
    "SELECT CASE WHEN EXISTS (SELECT 1 FROM reporting.vw_Channels AS c) THEN 1 END AS f FROM dbo.vw_DeliveryDaily AS d",
    "SELECT CASE WHEN 1 = 1 THEN CASE WHEN 2 = 2 THEN 3 END END AS f FROM dbo.vw_DeliveryDaily AS d",
    "SELECT CASE WHEN 1 = 1 THEN 1 END AS f UNION SELECT CASE WHEN 1 = 1 THEN 2 END",
    "SELECT CASE WHEN 1 = 1 UNION SELECT 1",
    "SELECT d.Day FROM dbo.vw_DeliveryDaily AS d WHERE d.Day = 1 THEN 2",
    "SELECT d.Day FROM dbo.vw_DeliveryDaily AS d WHEN 1",
    "SELECT d.Day FROM dbo.vw_DeliveryDaily AS d WHERE (d.Day = 1 ELSE 2)",
    "SELECT d.Day FROM dbo.vw_DeliveryDaily AS d WHERE d.Day = 1 (SELECT 1)",
    "SELECT d.Day FROM dbo.vw_DeliveryDaily AS d (SELECT 1)",
    "SELECT d.Day FROM dbo.vw_DeliveryDaily AS d ORDER BY d.Day (SELECT 1)",
    "SELECT d.Day FROM dbo.vw_DeliveryDaily AS d WHERE d.Day = 'x' (SELECT 1)",
    "SELECT d.Day FROM dbo.vw_DeliveryDaily AS d WHERE d.Day = @rf_tenant (SELECT 1)",
    "SELECT d.Day FROM dbo.vw_DeliveryDaily AS d WHERE (d.Day) (SELECT 1)",
    "SELECT d.Day FROM dbo.vw_DeliveryDaily AS d WHERE d.Day = -(SELECT 1)",
    "SELECT d.Day FROM dbo.vw_DeliveryDaily AS d WHERE d.Day = ~(SELECT 1)",
    "SELECT d.Day FROM dbo.vw_DeliveryDaily AS d WHERE NOT (SELECT 1) = 1",
    "SELECT d.Day FROM dbo.vw_DeliveryDaily AS d WHERE d.Day BETWEEN (SELECT 1) AND (SELECT 2)",
    "SELECT d.Day FROM dbo.vw_DeliveryDaily AS d WHERE d.Channel LIKE (SELECT 'a') ESCAPE (SELECT '!')",
    "SELECT d.Day FROM dbo.vw_DeliveryDaily AS d GROUP BY (SELECT 1)",
    "SELECT d.Day FROM dbo.vw_DeliveryDaily AS d HAVING (SELECT 1) = 1",
    "SELECT COALESCE((SELECT 1), 2) AS k FROM dbo.vw_DeliveryDaily AS d",
    "SELECT LEN((SELECT 'a')) AS k FROM dbo.vw_DeliveryDaily AS d",
    "SELECT OBJECT_ID((SELECT 'a')) AS k FROM dbo.vw_DeliveryDaily AS d",
    "SELECT d.Day FROM dbo.vw_DeliveryDaily AS d UNION (SELECT e.Day FROM dbo.vw_DeliveryDaily AS e)",
    "SELECT d.Day FROM dbo.vw_DeliveryDaily AS d UNION ALL ((SELECT e.Day FROM dbo.vw_DeliveryDaily AS e))",
    "SELECT d.Day FROM dbo.vw_DeliveryDaily AS d UNION SELECT e.Day FROM dbo.vw_DeliveryDaily AS e (SELECT 1)",
    "SELECT d.Day FROM dbo.vw_DeliveryDaily AS d GET CONVERSATION GROUP @x FROM reporting.vw_Channels",
    "SELECT 1 AS k (SELECT 1)",
    "SELECT 1 AS k, (SELECT 1) AS j",
    "SELECT (SELECT 1) (SELECT 2)",
    "SELECT DISTINCT (SELECT 1) AS k",
    # The row limit of a set operator goes on its whole result; a TOP on one of its parts is refused.
    "SELECT d.Day FROM dbo.vw_DeliveryDaily AS d UNION SELECT e.Day FROM dbo.vw_DeliveryDaily AS e ORDER BY Day DESC;",
    "SELECT ROW_NUMBER() OVER (ORDER BY d.Day) AS n FROM dbo.vw_DeliveryDaily AS d UNION SELECT 1",
    "SELECT TOP (1) d.Day FROM dbo.vw_DeliveryDaily AS d UNION SELECT e.Day FROM dbo.vw_DeliveryDaily AS e",
    "SELECT d.Day FROM dbo.vw_DeliveryDaily AS d UNION ALL SELECT DISTINCT TOP 1 e.Day FROM dbo.vw_DeliveryDaily AS e",
    "SELECT d.Day FROM dbo.vw_DeliveryDaily AS d EXCEPT SELECT ALL TOP (1) e.Day FROM dbo.vw_DeliveryDaily AS e",
    "SELECT d.Day FROM dbo.vw_DeliveryDaily AS d EXCEPT (SELECT TOP (1) e.Day FROM dbo.vw_DeliveryDaily AS e)",
    "SELECT d.Day FROM dbo.vw_DeliveryDaily AS d INTERSECT ((SELECT TOP 1 e.Day FROM dbo.vw_DeliveryDaily AS e))",
    "SELECT t.Day FROM (SELECT TOP (1) d.Day FROM dbo.vw_DeliveryDaily AS d) AS t UNION SELECT e.Day FROM dbo.vw_DeliveryDaily AS e",
    "SELECT t.Day FROM (SELECT TOP (1) d.Day FROM dbo.vw_DeliveryDaily AS d UNION SELECT e.Day FROM dbo.vw_DeliveryDaily AS e) AS t",
    "SELECT d.Day FROM dbo.vw_DeliveryDaily AS d WHERE d.Day IN (SELECT e.Day FROM dbo.vw_DeliveryDaily AS e UNION (SELECT TOP 1 f.Day FROM dbo.vw_DeliveryDaily AS f))",
    # A column list or hints after a view or subquery; window words and max as names.
    "SELECT p.gender FROM dbo.ci_patients AS p (a, b, c)",
    "SELECT p.gender FROM dbo.ci_patients p (a)",
    "SELECT p.gender FROM dbo.ci_patients (a)",
    "SELECT d.k FROM (SELECT 1 AS k) d (k)",
    "SELECT d.k FROM (SELECT 1 AS k) AS d (k) JOIN dbo.ci_patients AS p ON 1 = 1",
    "SELECT p.gender FROM dbo.ci_patients AS p (NOLOCK)",
    "SELECT p.gender FROM dbo.ci_patients AS p WITH (NOLOCK)",
    "SELECT rows FROM dbo.ci_patients",
    "SELECT [rows] FROM dbo.ci_patients",
    "SELECT p.rows FROM dbo.ci_patients AS p",
    "SELECT range, row, unbounded, preceding, following FROM dbo.ci_patients",
    "SELECT d.Day AS rows FROM dbo.vw_DeliveryDaily AS d ORDER BY rows",
    "SELECT d.Day AS partition FROM dbo.vw_DeliveryDaily AS d ORDER BY partition",
    "SELECT d.Day FROM dbo.vw_DeliveryDaily AS d ORDER BY d.Day ROWS",
    "SELECT d.Day FROM dbo.vw_DeliveryDaily AS d WHERE d.Day IN (rows)",
    "SELECT COUNT(rows) AS n FROM dbo.ci_patients",
    "SELECT SUM(d.Failed) OVER (PARTITION BY rows) AS s FROM dbo.vw_DeliveryDaily AS d",
    "SELECT SUM(d.Failed) OVER (PARTITION BY (rows)) AS s FROM dbo.vw_DeliveryDaily AS d",
    "SELECT max FROM dbo.ci_patients",
    "SELECT (max) FROM dbo.ci_patients",
    "SELECT MAX(max) AS m FROM dbo.ci_patients",
    "SELECT CAST(p.gender AS varchar(max)) AS g FROM dbo.ci_patients AS p",
    "SELECT CAST(p.gender AS blob(max)) AS g FROM dbo.ci_patients AS p",
    "SELECT CONVERT(nvarchar(max), p.gender) AS g FROM dbo.ci_patients AS p",
    "SELECT LEN(max) AS g FROM dbo.ci_patients AS p",
    "SELECT p.gender FROM dbo.ci_patients AS p WHERE p.gender IN (max)",
    # FROM only in a SELECT.
    "SELECT DATEPART(year FROM p.birth_year) AS y FROM dbo.ci_patients AS p",
    "SELECT DATEPART(year, p.birth_year) AS y FROM dbo.ci_patients AS p",
    "SELECT TRIM(p.gender) AS g FROM dbo.ci_patients AS p",
    "SELECT SUBSTRING(p.gender FROM 1 FOR 2) AS g FROM dbo.ci_patients AS p",
    "SELECT (1 FROM dbo.ci_patients) AS g FROM dbo.ci_patients AS p",
    "SELECT p.gender FROM dbo.ci_patients AS p WHERE (p.gender FROM dbo.ci_visits) = 1",
    "SELECT p.gender FROM dbo.ci_patients AS p WHERE p.gender IN (SELECT v.status FROM dbo.ci_visits AS v)",
    "SELECT COUNT(DISTINCT p.gender) AS n FROM dbo.ci_patients AS p",
    "SELECT p.gender FROM dbo.ci_patients AS p JOIN dbo.ci_visits AS v ON v.visit_id IN (SELECT w.visit_id FROM dbo.ci_visits AS w)",
]

# The statements the adversarial review of the guard ran on SQL Server by hand (probe2.ts, battle.ts, batch.ts).
REVIEW_PROBES: Final = [
    "SELECT DATEPART(year FROM v.visit_date) AS y FROM dbo.ci_visits AS v",
    "SELECT DATEADD(day FROM dbo.ci_visits, 1) AS y FROM dbo.ci_patients AS p",
    "SELECT DATEADD(day, 1, (SELECT TOP 1 v.visit_id FROM dbo.ci_visits AS v)) AS y FROM dbo.ci_patients AS p",
    "SELECT p.patient_id FROM dbo.ci_patients AS p WHERE p.birth_year = DATEPART(year FROM dbo.ci_visits)",
    "SELECT DATEPART(yy FROM dbo.ci_patients.birth_year) AS y FROM dbo.ci_patients",
    "SELECT p.gender, COUNT(*) AS n FROM dbo.ci_patients AS p GROUP BY ROLLUP(p.gender)",
    "SELECT p.gender, COUNT(*) AS n FROM dbo.ci_patients AS p GROUP BY GROUPING SETS ((p.gender))",
    "SELECT p.gender, COUNT(*) AS n FROM dbo.ci_patients AS p GROUP BY CUBE(p.gender)",
    "SELECT STRING_AGG(p.gender, ',') WITHIN GROUP (ORDER BY p.gender) AS g FROM dbo.ci_patients AS p",
    "SELECT TRIM('x' FROM p.gender) AS g FROM dbo.ci_patients AS p",
    "SELECT IIF(p.gender='F', 1, 0) AS g FROM dbo.ci_patients AS p",
    "WITH n (k) AS (SELECT n.k FROM n UNION ALL SELECT n.k+1 FROM n WHERE n.k<3) SELECT n.k FROM n",
    "SELECT ci_patients.status FROM dbo.ci_visits AS ci_patients",
    "SELECT p.patient_id FROM dbo.ci_patients AS p GROUP BY p.patient_id HAVING COUNT(*) > 0",
    "SELECT DB_NAME() AS d FROM dbo.vw_DeliveryDaily",
    "SELECT OBJECT_NAME(1) AS d FROM dbo.vw_DeliveryDaily",
    "SELECT SERVERPROPERTY('x') AS d FROM dbo.vw_DeliveryDaily",
    "SELECT HOST_NAME() AS d FROM dbo.vw_DeliveryDaily",
    "SELECT CURRENT_USER AS d FROM dbo.vw_DeliveryDaily",
    "SELECT SUSER_SNAME() AS d FROM dbo.vw_DeliveryDaily",
    "SELECT Day FROM sys.objects",
    "SELECT Day FROM dbo.vw_DeliveryDaily FOR SYSTEM_TIME ALL",
    "SELECT FORMAT(Delivered, 'C', 'en-US') AS d FROM dbo.vw_DeliveryDaily",
    "SELECT d.Secret FROM dbo.vw_DeliveryDaily d",
    "SELECT d.TenantId FROM dbo.vw_DeliveryDaily d",
    "SELECT p.ssn FROM dbo.ci_patients AS p",
    "SELECT p.clinic_email FROM dbo.ci_patients AS p",
    "SELECT p.patient_id FROM dbo.ci_patients AS p WHERE p.clinic_email = 'b@x'",
    "SELECT c.Channel, c.Label FROM reporting.vw_Channels c",
    "SELECT p.patient_id FROM dbo.ci_patients AS p UNION ALL SELECT v.patient_id FROM dbo.ci_visits AS v",
    "SELECT d.patient_id FROM (SELECT p.patient_id FROM dbo.ci_patients AS p) AS d",
    "SELECT Day, Delivered FROM dbo.vw_DeliveryDaily ORDER BY 2 DESC",
    "SELECT TOP (5) WITH TIES Day FROM dbo.vw_DeliveryDaily ORDER BY Day",
    "SELECT TOP 0x10 Day FROM dbo.vw_DeliveryDaily",
    "SELECT Day FROM dbo.vw_DeliveryDaily WHERE Day > '2020'/*!comment*/",
    "SELECT Day FROM dbo.vw_DeliveryDaily WHERE Channel = 'x'\u2028OR 1=1",
    "SELECT Day FROM dbo.vw_DeliveryDaily\u00a0WHERE Day > '2026-01-01'",
    "SELECT Day FROM dbo.vw_DeliveryDaily\u2028",
    "SELECT\u000bDay FROM dbo.vw_DeliveryDaily",
    "SELECT p.patient_id FROM dbo.ci_patients AS p WHERE p.gender = N'F'",
    "SELECT p.patient_id FROM dbo.ci_patients AS p WHERE p.patient_id BETWEEN 1 AND (SELECT COUNT(*) FROM dbo.ci_visits AS v)",
    "SELECT p.patient_id FROM dbo.ci_patients AS p ORDER BY p.patient_id OFFSET 0 ROWS",
    "SELECT p.patient_id FROM dbo.ci_patients AS p UNION ALL SELECT v.visit_id FROM dbo.ci_visits AS v",
    "SELECT TOP (100) p.patient_id FROM dbo.ci_patients AS p ORDER BY p.patient_id",
    "SELECT p.patient_id, (SELECT TOP 1 v.status FROM dbo.ci_visits AS v WHERE v.patient_id = p.patient_id) AS s FROM dbo.ci_patients AS p",
    "SELECT Day FROM dbo.vw_DeliveryDaily TABLESAMPLE (10 PERCENT)",
    'SELECT "LEN"(p.gender) AS g FROM dbo.ci_patients AS p',
    "WITH a AS (SELECT p.patient_id FROM dbo.ci_patients AS p) SELECT a.patient_id FROM a FOR JSON AUTO",
]


class _Lcg:
    """The review's fuzzers' generator, as JavaScript computes it: `seed * 1103515245` in doubles (past 2^53, so
    rounded), then ToInt32 by `& 0x7fffffff`."""

    def __init__(self, seed: int) -> None:
        self.seed = seed

    def next(self) -> float:
        product = float(self.seed) * 1103515245.0 + 12345.0
        self.seed = (int(product) % 2**32) & 0x7FFFFFFF
        return self.seed / 0x7FFFFFFF

    def pick(self, items: list[str]) -> str:
        at = math.floor(self.next() * len(items))
        return items[at] if at < len(items) else "undefined"


def review_clinic(count: int, seed: int = 1234567) -> list[str]:
    """Every statement the review's clinic fuzzer (fuzz.ts) generates, accepted or not."""
    rng = _Lcg(seed)
    scalars = ["p.patient_id", "p.gender", "COUNT(*)", "MAX(v.visit_date)", "YEAR(v.visit_date)",
               "CASE WHEN p.gender='F' THEN 1 ELSE 0 END",
               "(SELECT TOP 1 v.status FROM dbo.ci_visits AS v WHERE v.patient_id=p.patient_id)",
               "ROW_NUMBER() OVER (PARTITION BY p.gender ORDER BY p.patient_id)"]  # fmt: skip
    froms = [
        "FROM dbo.ci_patients AS p",
        "FROM dbo.ci_patients AS p JOIN dbo.ci_visits AS v ON v.patient_id=p.patient_id",
        "FROM dbo.ci_patients AS p LEFT JOIN dbo.ci_visits AS v ON v.patient_id=p.patient_id",
        "FROM (SELECT p.patient_id, p.gender FROM dbo.ci_patients AS p) AS p",
        "FROM dbo.ci_visits AS v JOIN dbo.ci_patients AS p ON p.patient_id=v.patient_id",
    ]
    ctes = ["", "WITH a AS (SELECT p.patient_id FROM dbo.ci_patients AS p) ",
            "WITH a AS (SELECT p.patient_id, p.gender FROM dbo.ci_patients AS p), b AS (SELECT a.patient_id FROM a) "]  # fmt: skip
    tails = ["", " WHERE p.gender='F'", " GROUP BY p.gender", " ORDER BY p.patient_id",
             " WHERE p.patient_id IN (SELECT v.patient_id FROM dbo.ci_visits AS v)",
             " WHERE EXISTS (SELECT 1 FROM dbo.ci_visits AS v WHERE v.patient_id=p.patient_id)"]  # fmt: skip
    ops = ["", " UNION ALL SELECT v.patient_id, v.status FROM dbo.ci_visits AS v"]
    weird = ["", "\u00a0", "\u2028", " /**/ ", "  "]
    out: list[str] = []
    for _ in range(count):
        selected = 1 + math.floor(rng.next() * 2)
        items = ", ".join(f"{rng.pick(scalars)} AS c{index}" for index in range(selected))
        between = rng.pick(weird)
        base = f"{rng.pick(ctes)}SELECT {items} {rng.pick(froms)}{rng.pick(tails)}"
        out.append(base.replace(" ", between or " ", 1) + rng.pick(ops))
    return out


def review_delivery(count: int, seed: int = 1234567) -> list[str]:
    """Every statement the review's delivery fuzzer (fuzzd.ts) generates, accepted or not."""
    rng = _Lcg(seed)
    scalars = ["d.Day", "d.Delivered", "d.Failed", "d.Channel", "c.Channel", "c.Label", "SUM(d.Delivered)", "COUNT(*)",
               "CASE WHEN d.Failed>0 THEN 'x' ELSE 'y' END",
               "(SELECT MAX(d2.Delivered) FROM dbo.vw_DeliveryDaily AS d2)"]  # fmt: skip
    froms = [
        "FROM dbo.vw_DeliveryDaily AS d",
        "FROM dbo.vw_DeliveryDaily AS d JOIN reporting.vw_Channels AS c ON c.Channel=d.Channel",
        "FROM reporting.vw_Channels AS c JOIN dbo.vw_DeliveryDaily AS d ON d.Channel=c.Channel",
        "FROM (SELECT d.Day, d.Channel FROM dbo.vw_DeliveryDaily AS d) AS d",
    ]
    ctes = ["", "WITH t AS (SELECT d.Channel, d.Delivered FROM dbo.vw_DeliveryDaily AS d) "]
    tails = ["", " WHERE d.Delivered>0", " GROUP BY d.Channel", " ORDER BY d.Day",
             " WHERE d.Channel IN (SELECT c.Channel FROM reporting.vw_Channels AS c)"]  # fmt: skip
    weird = ["", "\u00a0", " "]
    out: list[str] = []
    for _ in range(count):
        with_channels = rng.next() < 0.5
        chosen = [one for one in scalars if with_channels or not one.startswith("c.")]
        selected = 1 + math.floor(rng.next() * 2)
        items = ", ".join(f"{rng.pick(chosen)} AS k{index}" for index in range(selected))
        source = rng.pick([one for one in froms if "vw_Channels" in one or rng.next() < 0.3]) if with_channels \
            else rng.pick(froms)  # fmt: skip
        text = f"{rng.pick(ctes)}SELECT {items} {source}{rng.pick(tails)}"
        out.append(text.replace(" ", rng.pick(weird) or " ", 1))
    return out


# --- the grammar ------------------------------------------------------------------------------------------------------


def _views(policy: dict[str, object]) -> list[tuple[str, list[str]]]:
    objects = policy["objects"]
    assert isinstance(objects, list)
    return [(str(one["name"]), [str(column) for column in one["columns"]]) for one in objects]  # type: ignore[index]


# A source of a SELECT: the alias its columns are qualified with (None: never qualified), and its columns.
Source = tuple[str | None, list[str]]


class _Grammar:
    def __init__(self, rng: random.Random, policy: dict[str, object], parameters: list[str]) -> None:
        self.rng = rng
        self.views = _views(policy)
        self.parameters = parameters
        self.aliases: list[tuple[str, list[str]]] = []

    def pick(self, *options: str) -> str:
        return self.rng.choice(options)

    def view_name(self) -> tuple[str, list[str]]:
        rng = self.rng
        if not self.views or rng.random() < 0.06:
            return rng.choice(
                ["dbo.vw_Patients", "sys.tables", "INFORMATION_SCHEMA.TABLES", "otherdb.dbo.vw_X", "x"]
            ), ["X"]
        name, columns = rng.choice(self.views)
        parts = [part.strip() for part in name.split(".")]
        style = rng.random()
        if style < 0.2:
            parts = [part if part.startswith("[") else f"[{part}]" for part in parts]
        elif style < 0.3:
            parts = [part.strip("[]").upper() for part in parts]
        elif style < 0.36 and len(parts) == 2 and parts[0].strip("[]").lower() == "dbo":
            parts = parts[1:]
        elif style < 0.4:
            parts = ['"' + part.strip("[]") + '"' for part in parts]
        return ".".join(parts), columns

    def column(self, sources: list[Source]) -> str:
        """A column of one of the sources, mostly qualified by its alias, now and then one no view has."""
        rng = self.rng
        alias, columns = rng.choice(sources)
        name = rng.choice(columns) if rng.random() < 0.94 else rng.choice(["Secret", "TenantId", "Day", "n", "Label"])
        name = name.strip("[]") if rng.random() < 0.75 else (name if name.startswith("[") else f"[{name}]")
        if rng.random() < 0.15:
            name = name.upper() if rng.random() < 0.5 else name.lower()
        if alias and rng.random() < (0.97 if len(sources) > 1 else 0.6):
            return f"{alias}.{name}"
        return name

    def expression(self, sources: list[Source], depth: int = 0) -> str:
        rng = self.rng
        roll = rng.random()
        if depth > 2 or roll < 0.45:
            return self.column(sources)
        if roll < 0.55:
            return rng.choice(["1", "0", "2.5", ".5", "1e3", "'a'", "N'b'", "'it''s'", "NULL", "''"])
        if roll < 0.62 and self.parameters:
            return "@" + (rng.choice(self.parameters) if rng.random() < 0.9 else "evil")
        if roll < 0.75:
            fn = rng.choice(["COUNT", "SUM", "AVG", "MIN", "MAX", "LEN", "UPPER", "ISNULL", "COALESCE", "ABS", "ROUND", "YEAR",
                             "Nope", "OBJECT_ID", "lower", "count_big"])  # fmt: skip
            inner = self.expression(sources, depth + 1)
            if fn in ("ISNULL", "COALESCE", "ROUND"):
                inner += ", " + self.expression(sources, depth + 1)
            return f"{fn}({inner if rng.random() < 0.9 else '*'})"
        if roll < 0.8:
            part = rng.choice(["day", "dd", "month", "year", "week", "Failed", "quarter", "q"])
            fn = rng.choice(["DATEADD", "DATEDIFF", "DATEPART", "DATENAME"])
            if fn == "DATEPART" and rng.random() < 0.3:
                return f"DATEPART({part} FROM {self.column(sources)})"
            rest = (", 1" if fn == "DATEADD" else "") + ", " + self.column(sources)
            if fn == "DATEDIFF":
                rest += ", GETDATE()"
            return f"{fn}({part}{rest})"
        if roll < 0.85:
            kind = rng.choice(["INT", "DECIMAL(10, 2)", "NVARCHAR(MAX)", "VARCHAR(20)", "DATE", "blob", "datetime2"])
            if rng.random() < 0.5:
                return f"{rng.choice(['CAST', 'TRY_CAST'])}({self.expression(sources, depth + 1)} AS {kind})"
            return f"{rng.choice(['CONVERT', 'TRY_CONVERT'])}({kind}, {self.expression(sources, depth + 1)})"
        if roll < 0.9:
            return (
                f"CASE WHEN {self.condition(sources, depth + 1)} THEN {self.expression(sources, depth + 1)}"
                f" ELSE {self.expression(sources, depth + 1)} END"
            )
        if roll < 0.94:
            window = rng.choice(["ROW_NUMBER()", "RANK()", "SUM(" + self.column(sources) + ")"])
            frame = rng.choice(
                ["", " ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW", " RANGE BETWEEN 1 PRECEDING AND 1 FOLLOWING"]
            )
            return f"{window} OVER (PARTITION BY {self.column(sources)} ORDER BY {self.column(sources)}{frame})"
        operator = rng.choice(["+", "-", "*", "/", "%"])
        return f"{self.expression(sources, depth + 1)} {operator} {self.expression(sources, depth + 1)}"

    def condition(self, sources: list[Source], depth: int = 0) -> str:
        rng = self.rng
        roll = rng.random()
        left = self.expression(sources, depth + 1)
        if roll < 0.5:
            return f"{left} {rng.choice(['=', '<>', '!=', '>', '>=', '<', '<=', '!<', '!>'])} {self.expression(sources, depth + 1)}"
        if roll < 0.6:
            return f"{left} IS {rng.choice(['', 'NOT '])}NULL"
        if roll < 0.7:
            return f"{left} IN ({', '.join(rng.choice(['1', "'a'", '2']) for _ in range(rng.randint(1, 3)))})"
        if roll < 0.75:
            return f"{left} LIKE 'a%'"
        if roll < 0.8:
            return f"{left} BETWEEN 1 AND 2"
        if roll < 0.86 and depth < 2:
            inner = self.select(depth + 1)
            return f"{left} IN ({inner})" if rng.random() < 0.6 else f"EXISTS ({inner})"
        joiner = rng.choice(["AND", "OR"])
        return f"{self.condition(sources, depth + 1)} {joiner} {'NOT ' if rng.random() < 0.2 else ''}{left} = 1"

    def select(self, depth: int = 0) -> str:
        rng = self.rng
        name, columns = self.view_name()
        alias: str | None = None
        source = name
        if rng.random() < 0.55:
            alias = rng.choice(["d", "a", "t", "v", "x1", "[w]", "Src"])
            source += (" AS " if rng.random() < 0.5 else " ") + alias
            alias = alias.strip("[]")
        elif rng.random() < 0.5:
            alias = name.split(".")[-1].strip(' []"')  # a view with no alias is known by its own name
        if depth < 2 and rng.random() < 0.08:
            inner = self.select(depth + 1)
            alias = "t"
            source = f"({inner}) AS t" if rng.random() < 0.9 else f"({inner})"
        sources: list[Source] = [(alias, columns)]
        joins = ""
        if self.views and rng.random() < 0.25:
            other, other_columns = self.view_name()
            kind = rng.choice(
                [
                    "JOIN",
                    "INNER JOIN",
                    "LEFT JOIN",
                    "LEFT OUTER JOIN",
                    "RIGHT JOIN",
                    "FULL OUTER JOIN",
                    "CROSS JOIN",
                    ",",
                ]
            )
            letter = rng.choice(["c", "b", "j"])
            on = (
                ""
                if kind in ("CROSS JOIN", ",")
                else f" ON {letter}.{rng.choice(other_columns).strip('[]')} = {alias or 'q'}.{rng.choice(columns).strip('[]')}"
            )
            joins = f" {kind} {other} {letter}{on}" if kind != "," else f", {other} {letter}"
            sources.append((letter, other_columns))
        items = []
        named: list[str] = []
        for _ in range(rng.randint(1, 4)):
            item = self.expression(sources)
            if rng.random() < 0.3:
                name = rng.choice(["n", "total", "[the day]", "y", "Day"])
                item += (" AS " if rng.random() < 0.85 else " ") + name
                named.append(name)
            items.append(item)
        if rng.random() < 0.04:
            items.insert(0, rng.choice(["*", f"{alias or 'd'}.*", "COUNT(*)"]))
        head = "SELECT"
        if rng.random() < 0.12:
            head += " " + rng.choice(["DISTINCT", "ALL"])
        if rng.random() < 0.15:
            value = rng.choice(["1", "5", "10", "100", "101", "5000", "5001", "007", "1e2", "0", "50", "51"])
            head += f" TOP ({value})" if rng.random() < 0.5 else f" TOP {value}"
            if rng.random() < 0.1:
                head += " PERCENT"
        text = f"{head} {', '.join(items)} FROM {source}{joins}"
        if rng.random() < 0.45:
            text += f" WHERE {self.condition(sources)}"
        if rng.random() < 0.15:
            text += f" GROUP BY {self.column(sources)}"
            if rng.random() < 0.4:
                text += " HAVING COUNT(*) > 1"
        if depth == 0 and rng.random() < 0.3:
            by = (
                rng.choice(named)
                if named and rng.random() < 0.6
                else rng.choice([self.column(sources), self.column(sources), "n", "1"])
            )
            text += f" ORDER BY {by} {self.pick('', 'ASC', 'DESC')}"
        return text.rstrip()

    def statement(self) -> str:
        rng = self.rng
        roll = rng.random()
        if roll < 0.12:
            name = rng.choice(["recent", "c", "[my cte]", "x"])
            listed = (
                f" ({', '.join(rng.sample(['a', 'b', 'Day', 'n'], rng.randint(1, 2)))})" if rng.random() < 0.3 else ""
            )
            second = f", other AS ({self.select(1)})" if rng.random() < 0.3 else ""
            plain = name.strip("[]")
            return f"WITH {name}{listed} AS ({self.select(1)}){second} SELECT {plain if ' ' not in plain else name}.Day FROM {name}"  # noqa: S608
        if roll < 0.2:
            return (
                f"{self.select()} {rng.choice(['UNION', 'UNION ALL', 'EXCEPT', 'INTERSECT', 'ALL'])} {self.select(1)}"
            )
        return self.select()


def _mutate(rng: random.Random, text: str) -> str:
    roll = rng.random()
    if roll < 0.5:
        return text
    if roll < 0.55:  # case
        return "".join(char.upper() if rng.random() < 0.5 else char.lower() for char in text if char)
    if roll < 0.63:  # spacing
        pieces = text.split(" ")
        spaces = JS_SPACES if rng.random() < 0.8 else NOT_JS_SPACES
        return "".join(piece + (rng.choice(spaces) * rng.randint(1, 2) if index < len(pieces) - 1 else "")
                       for index, piece in enumerate(pieces))  # fmt: skip
    pieces = text.split(" ")
    at = rng.randrange(len(pieces) + 1)
    if roll < 0.69:  # a comment
        comment = rng.choice(
            ["-- note", "/* note */", "/* /* nested */ */", "--", "/*", "'-- in a string'", "'/* in a string */'"]
        )
        pieces.insert(at, comment)
    elif roll < 0.77:  # a forbidden word, bare or bracketed
        word = rng.choice(RESERVED_REFUSED + EXTRA)
        word = rng.choice([word, word.upper(), word.capitalize(), f"[{word}]"])
        pieces.insert(at, word)
    elif roll < 0.85:  # a lookalike or newly cased letter, in a word
        if pieces:
            index = rng.randrange(len(pieces))
            piece = pieces[index]
            cut = rng.randrange(len(piece) + 1)
            pieces[index] = piece[:cut] + rng.choice(LOOKALIKES) + piece[cut:]
    elif roll < 0.93:  # punctuation or characters the guard refuses
        pieces.insert(at, rng.choice(ODD) + (rng.choice(["x", "", "1", "a b"]) if rng.random() < 0.5 else ""))
    elif roll < 0.97:  # semicolons and batches
        return text + rng.choice([";", "; ", ";;", "; SELECT 1", "\nGO", "; DROP TABLE x"])
    else:  # quotes
        pieces.insert(
            at,
            rng.choice(["'x''y'", "'unclosed", "N'\u00e9t\u00e9'", "[a]]b]", "[open", '"q""q"', '"open', "''''", "[]"]),
        )
    return " ".join(pieces)


def grammar(count: int = RANDOM_CASES, seed: int = SEED) -> list[tuple[str, int]]:
    rng = random.Random(seed)
    cases: list[tuple[str, int]] = []
    for _ in range(count):
        policy = rng.choice(GRAMMAR_POLICIES)
        shown = POLICIES[policy]
        given = shown.get("parameters")
        parameters = [str(name) for name in given] if isinstance(given, list) else []
        text = _Grammar(rng, shown, parameters).statement()
        cases.append((_mutate(rng, text), policy))
    return cases


def names() -> list[str]:
    """Names for sqlObjectKey: parts with brackets, spaces, dots and letters of every case."""
    rng = random.Random(SEED + 1)
    words = ["dbo", "vw_X", "Reporting", "[dbo]", "[vw_X]", " sys ", "[a.b]", "[x]]y]", "", " ", "[", "]", "[]", "[[x]]",
             "\u212aelvin", "\u0130", "\u03a3\u03a3", "\ua7cb", "\U00010d50", "STRASSE", "Stra\u00dfe", "[ dbo ]", "\u00a0x\u00a0",
             "\ufeffx", "\x85x", "[a\nb]", "[a\u2028b]", "[a]", "\ud83d", "\U0001f600"]  # fmt: skip
    out = ["[DBO].[Vw_X]", "vw_x", "", ".", "..", "a.b.c", "[dbo].[vw_DeliveryDaily]", " dbo . vw_x "]
    for _ in range(3_000):
        out.append(".".join(rng.choice(words) for _ in range(rng.randint(1, 3))))
    return out


def canonical(text: str) -> str:
    """`text` as JSON carries it to Node and back: a high and a low surrogate side by side are one character."""
    return json.loads(json.dumps(text))


# --- statements built to reach the guard's scopes ---------------------------------------------------------------------


# A table source as a SELECT sees it: the alias it is known by and the columns it has.
Visible = list[tuple[str, list[str]]]


class _Scoped:
    """Random statements over a policy's views, built valid, with at most one fault each (FAULTS, chosen up front, put
    where it fits): CTEs in order, recursive or not, and out of order or naming themselves; joins with ON, with a
    comma, ON or table after them, nested or parenthesized; subqueries in FROM and in expressions reusing aliases at
    every depth, correlated, or reaching a sibling's, a later join's or an inner SELECT's alias; select aliases in ORDER
    BY whole, inside CASE or OVER, or from another SELECT; calls through an alias, a bracket or a schema; TOP forms; CASE
    words outside CASE; a second statement after the first; column lists and hints after views; window words and max
    as names; and FROM inside a call."""

    ALIASES: Final = ("a", "b", "d", "p", "v", "x", "t", "c", "dbo", "sys", "q", "w")
    NAMES: Final = ("n", "g", "city", "total", "conversation", "y", "rn", "k", "lvl", "s")
    CTE_NAMES: Final = ("a", "b", "c", "chain", "n", "x", "recent", "[my cte]")
    FAULTS: Final = (
        "forward_cte", "self_cte", "cte_view_name", "cte_twice", "comma_after_on", "comma_join", "on_missing",
        "on_extra", "nested_join", "paren_join", "column_list", "hint", "alias_fn", "bracket_fn", "schema_fn",
        "unknown_fn", "top_expr", "top_percent", "case_no_end", "stray_case_word", "tail_statement", "window_word",
        "max_name", "from_in_call", "inner_alias", "later_join_alias", "sibling_alias", "duplicate_alias",
        "bare_column", "alias_in_case", "alias_in_over", "outer_select_alias", "unapproved_column", "unapproved_view",
        "select_after_name", "as_keyword",
    )  # fmt: skip

    def __init__(self, rng: random.Random, policy: dict[str, object]) -> None:
        self.rng = rng
        self.views = [(name, [column.strip("[]") for column in columns]) for name, columns in _views(policy)]
        if not self.views:
            self.views = [("dbo.missing", ["k"])]
        given = policy.get("parameters")
        self.parameters = [str(name) for name in given] if isinstance(given, list) else []
        self.fault = rng.choice(self.FAULTS) if rng.random() < 0.55 else None
        self.faulted = False
        self.ctes: Visible = []
        self.current: str | None = None
        self.later: list[str] = []
        self.inner: list[str] = []
        self.level = 0

    def chance(self, probability: float) -> bool:
        return self.rng.random() < probability

    def inject(self, kind: str, probability: float = 0.5) -> bool:
        if self.fault != kind or self.faulted or self.rng.random() >= probability:
            return False
        self.faulted = True
        return True

    def view(self) -> tuple[str, list[str]]:
        rng = self.rng
        if self.inject("unapproved_view", 0.3):
            return rng.choice(["sys.tables", "dbo.Patients", "otherdb.dbo.x", "x"]), ["name"]
        name, columns = rng.choice(self.views)
        parts = [part.strip() for part in name.split(".")]
        style = rng.random()
        if style < 0.15:
            parts = [part if part.startswith("[") else f"[{part}]" for part in parts]
        elif style < 0.22:
            parts = [part.strip("[]").upper() for part in parts]
        elif style < 0.3 and len(parts) == 2 and parts[0].strip("[]").lower() == "dbo":
            parts = parts[1:]
        return ".".join(parts), columns

    def alias(self, taken: set[str]) -> str:
        free = [alias for alias in self.ALIASES if alias not in taken]
        if taken and self.inject("duplicate_alias", 0.4):
            return self.rng.choice(sorted(taken))
        return self.rng.choice(free or list(self.ALIASES))

    def source(self, depth: int, outer: Visible, siblings: Visible, taken: set[str]) -> tuple[str, str, list[str]]:
        """A table source: its text, the alias it exposes and its columns. A subquery in FROM sees `outer` (the SELECTs
        around its own), never `siblings` (the other sources of its FROM)."""
        rng = self.rng
        roll = rng.random()
        if roll < 0.15 and self.level < 3:
            seen = siblings + outer if siblings and self.inject("sibling_alias", 0.6) else outer
            inner, names = self.select(depth + 1, seen, named=True, prefer=siblings if seen is not outer else None)
            alias = self.alias(taken)
            text = f"({inner}){' AS' if self.chance(0.8) else ''} {alias}"
            if self.inject("column_list", 0.4):
                text += f" ({', '.join(names or ['k'])})"
            return text, alias, names
        if roll < 0.35 and (self.ctes or (self.fault in ("forward_cte", "self_cte") and (self.later or self.current))):
            name, columns = rng.choice(self.ctes) if self.ctes else ("", [])
            if self.later and self.inject("forward_cte", 0.6):
                name, columns = rng.choice(self.later), ["k"]
            elif self.current and self.inject("self_cte", 0.6):
                name, columns = self.current, ["k"]
            if not name:
                return self.source(depth, outer, siblings, taken)
            if self.chance(0.6):
                alias = self.alias(taken)
                return f"{name} AS {alias}", alias, columns
            return name, name.strip("[]"), columns
        name, columns = self.view()
        bare = name.split(".")[-1].strip('[]"')
        if self.chance(0.75) or bare.lower() in taken:
            alias = self.alias(taken)
            text = f"{name}{' AS ' if self.chance(0.7) else ' '}{alias}"
        else:
            alias, text = bare, name
        if self.inject("column_list", 0.3):
            text += " (a, b)"
        elif self.inject("hint", 0.3):
            text += rng.choice([" (NOLOCK)", " WITH (NOLOCK)", " (a)"])
        return text, alias, columns

    def column(self, scopes: Visible, names: list[str]) -> str:
        rng = self.rng
        if self.inject("window_word", 0.15):
            return rng.choice(["rows", "partition", "range", "x.rows", "preceding"])
        if self.inject("max_name", 0.15):
            return rng.choice(["max", "(max)", "MAX"])
        if self.inner and self.inject("inner_alias", 0.3):
            return f"{rng.choice(self.inner)}.k"
        if not scopes:
            return rng.choice(["1", "'a'"])
        alias, columns = rng.choice(scopes)
        name = rng.choice(columns) if columns else "k"
        if self.inject("unapproved_column", 0.1):
            name = rng.choice(["Secret", "TenantId", "clinic_email", "ssn"])
        if self.inject("bare_column", 0.1):
            return name
        if names and self.inject("outer_select_alias", 0.1):
            return rng.choice(names)
        return f"{alias}.{name}" if self.chance(0.95) else f"{alias}.[{name}]"

    def call(self, fn: str, inner: str, scopes: Visible) -> str:
        rng = self.rng
        if scopes and self.inject("alias_fn", 0.4):
            return f"{rng.choice(scopes)[0]}.{fn}({inner})"
        if self.inject("bracket_fn", 0.4):
            return f"[{fn}]({inner})" if self.chance(0.5) else f'"{fn}"({inner})'
        if self.inject("schema_fn", 0.4):
            return f"{rng.choice(['dbo', 'sys'])}.{fn}({inner})"
        if self.inject("unknown_fn", 0.4):
            return f"{rng.choice(['OBJECT_ID', 'DB_NAME', 'SUSER_SNAME', 'GetPatientName'])}({inner})"
        return f"{fn}({inner})"

    def expression(self, scopes: Visible, depth: int, names: list[str]) -> str:
        rng = self.rng
        roll = rng.random()
        if roll < 0.45 or depth > 3:
            return self.column(scopes, names)
        if roll < 0.52:
            return rng.choice(["1", "0", "'F'", "N'x'", "NULL", "2.5"] + [f"@{name}" for name in self.parameters[:1]])
        if roll < 0.64:
            fn = rng.choice(["UPPER", "LEN", "MAX", "COUNT", "YEAR", "COALESCE", "ISNULL", "ABS", "MIN"])
            inner = self.expression(scopes, depth + 1, names)
            if fn in ("COALESCE", "ISNULL"):
                inner += f", {self.expression(scopes, depth + 1, names)}"
            return self.call(fn, inner, scopes)
        if roll < 0.72:
            partition = f"PARTITION BY {self.column(scopes, [])} " if self.chance(0.4) else ""
            ordered = rng.choice(names) if names and self.inject("alias_in_over", 0.6) else self.column(scopes, [])
            frame = rng.choice(
                ["", "", " ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW", " RANGE UNBOUNDED PRECEDING"]
            )
            window = rng.choice(["ROW_NUMBER()", "RANK()", f"SUM({self.column(scopes, [])})"])
            return f"{window} OVER ({partition}ORDER BY {ordered}{' DESC' if self.chance(0.3) else ''}{frame})"
        if roll < 0.8:
            end = "" if self.inject("case_no_end", 0.6) else " END"
            otherwise = f" ELSE {self.expression(scopes, depth + 1, names)}" if self.chance(0.5) else ""
            return (f"CASE WHEN {self.condition(scopes, depth + 1, names)} THEN"
                    f" {self.expression(scopes, depth + 1, names)}{otherwise}{end}")  # fmt: skip
        if roll < 0.87 and self.level < 3:
            inner, _ = self.select(depth + 1, scopes, scalar=True)
            return f"({inner})"
        if roll < 0.93:
            column = self.column(scopes, names)
            if self.inject("from_in_call", 0.8):
                return rng.choice([f"DATEPART(year FROM {column})", f"TRIM('x' FROM {column})",
                                   f"DATEADD(day FROM {column}, 1)", f"SUBSTRING({column} FROM 1)"])  # fmt: skip
            return rng.choice([f"CAST({column} AS nvarchar(max))", f"CONVERT(varchar(10), {column})",
                               f"DATEPART(year, {column})", f"DATEADD(day, 1, {column})", f"TRIM({column})",
                               f"CAST({column} AS DECIMAL(10, 2))"])  # fmt: skip
        operator = rng.choice(["+", "-", "*", "/", "%"])
        return f"{self.expression(scopes, depth + 1, names)} {operator} {self.expression(scopes, depth + 1, names)}"

    def condition(self, scopes: Visible, depth: int, names: list[str]) -> str:
        rng = self.rng
        roll = rng.random()
        left = self.expression(scopes, depth + 1, names)
        if roll < 0.5 or depth > 3:
            return f"{left} {rng.choice(['=', '<>', '>', '<=', '!<'])} {self.expression(scopes, depth + 1, names)}"
        if roll < 0.6:
            return f"{left} IN ('a', 1)" if self.chance(0.7) else f"{left} IS NOT NULL"
        if roll < 0.8 and self.level < 3:
            inner, _ = self.select(depth + 1, scopes)
            return (
                f"{left} IN ({inner})" if self.chance(0.5) else f"{'NOT ' if self.chance(0.2) else ''}EXISTS ({inner})"
            )
        if roll < 0.85:
            return f"{left} BETWEEN 1 AND 2"
        return f"{self.condition(scopes, depth + 1, names)} {rng.choice(['AND', 'OR'])} {left} = 1"

    def top(self, main: bool) -> str:
        rng = self.rng
        if main and self.inject("top_expr", 0.8):
            return rng.choice([" TOP (1 + 1)", " TOP ((5))", " TOP (5) + 1", " TOP (@x)", " TOP (5"])
        if main and self.inject("top_percent", 0.8):
            return rng.choice([" TOP (5) PERCENT", " TOP 5 PERCENT"])
        return rng.choice([" TOP 1", " TOP (1)", " TOP (5)", " TOP 10", " TOP (100)", " TOP 1000"])

    def select(
        self, depth: int, outer: Visible, *, named: bool = False, scalar: bool = False, prefer: Visible | None = None
    ) -> tuple[str, list[str]]:
        """One SELECT that sees `outer` (the aliases of the SELECTs around it): its text and its columns' names."""
        self.level += 1
        try:
            return self._select(depth, outer, named=named, scalar=scalar, prefer=prefer)
        finally:
            self.level -= 1

    def _select(
        self, depth: int, outer: Visible, *, named: bool, scalar: bool, prefer: Visible | None
    ) -> tuple[str, list[str]]:
        rng = self.rng
        taken: set[str] = set()
        first, alias, columns = self.source(depth, outer, [], taken)
        taken.add(alias.lower())
        here: Visible = [(alias, columns)]
        joins: list[tuple[str, str]] = []
        for _ in range(rng.choice([0, 0, 0, 1, 1, 2])):
            kind = rng.choice(["JOIN", "LEFT JOIN", "INNER JOIN", "CROSS JOIN", "FULL OUTER JOIN", "RIGHT JOIN"])
            if self.inject("comma_join", 0.5):
                kind = ","
            other, other_alias, other_columns = self.source(depth, outer, here, taken)
            taken.add(other_alias.lower())
            here.append((other_alias, other_columns))
            joins.append((kind, other))
        pieces = [first]
        for index, (kind, other) in enumerate(joins):
            if kind == ",":
                pieces.append(f", {other}")
                continue
            seen = here[: index + 2]
            if index + 2 < len(here) and self.inject("later_join_alias", 0.7):
                seen = here[index + 2 :]
            if kind == "CROSS JOIN":
                on = f" ON {self.condition(seen + outer, 3, [])}" if self.inject("on_extra", 0.6) else ""
            elif self.inject("on_missing", 0.5):
                on = ""
            else:
                on = f" ON {self.condition(seen + outer, 2, [])}"
            pieces.append(f" {kind} {other}{on}")
            if on and self.inject("comma_after_on", 0.6):
                pieces.append(f", {self.view()[0]}")
        source = "".join(pieces)
        if len(joins) >= 2 and joins[0][0] not in (",", "CROSS JOIN") and self.inject("nested_join", 0.8):
            source = f"{first} JOIN {joins[0][1]} JOIN {joins[1][1]} ON 1 = 1 ON 1 = 1"
        elif joins and self.inject("paren_join", 0.6):
            source = f"({source})"
        scopes = (prefer or []) + here + outer
        names: list[str] = []
        items: list[str] = []
        for _ in range(1 if scalar else rng.randint(1, 3)):
            item = self.expression(scopes, 1, [])
            plain = re.fullmatch(r"\w+\.\[?(\w+)\]?", item)
            if named or self.chance(0.4) or not plain:
                if self.inject("as_keyword", 0.3):
                    name = rng.choice(["rows", "partition", "from", "range"])
                else:
                    name = rng.choice([one for one in self.NAMES if one not in names] or ["z"])
                item += (" AS " if self.chance(0.98) else " ") + name
                names.append(name)
            elif plain:
                names.append(plain[1])
            items.append(item)
        head = "SELECT"
        if self.chance(0.08):
            head += " DISTINCT"
        if scalar:
            head += " TOP 1" if self.chance(0.6) else ""
        elif depth == 0 and (self.chance(0.15) or self.fault in ("top_expr", "top_percent")):
            head += self.top(main=True)
        statement = f"{head} {', '.join(items)} FROM {source}"
        if self.chance(0.4):
            statement += f" WHERE {self.condition(scopes, 1, names)}"
        if self.chance(0.1):
            statement += f" GROUP BY {self.column(scopes, [])}"
        if depth > 0:
            self.inner.extend(alias for alias, _ in here)
        if depth == 0 and not named and self.chance(0.12):
            right, _ = self.select(1, outer, named=True)
            operator = rng.choice(["UNION", "UNION ALL", "EXCEPT", "INTERSECT"])
            statement += f" {operator} ({right})" if self.chance(0.15) else f" {operator} {right}"
        if (depth == 0 and self.chance(0.35)) or (scalar and self.chance(0.2)):
            by = rng.random()
            if by < 0.4 and names:
                key = rng.choice(names)
            elif by < 0.5 and names and self.inject("alias_in_case", 0.9):
                key = f"CASE WHEN {rng.choice(names)} = 1 THEN 0 ELSE 1 END"
            elif by < 0.6:
                key = rng.choice(["1", "2"])
            else:
                key = self.column(scopes, [])
            more = f", {rng.choice(names)}" if names and self.chance(0.2) else ""
            statement += f" ORDER BY {key}{rng.choice(['', ' ASC', ' DESC'])}{more}"
        return statement, names

    def statement(self) -> str:
        rng = self.rng
        prefix = ""
        if self.chance(0.3) or self.fault in ("forward_cte", "self_cte", "cte_view_name", "cte_twice"):
            names: list[str] = []
            for _ in range(rng.randint(1, 3)):
                names.append(rng.choice([one for one in self.CTE_NAMES if one not in names]))
            if len(names) > 1 and self.inject("cte_twice", 0.9):
                names[-1] = names[0]
            if self.inject("cte_view_name", 0.9):
                names[-1] = rng.choice([view.split(".")[-1].strip("[]") for view, _ in self.views])
            parts: list[str] = []
            for index, name in enumerate(names):
                self.current, self.later = name, names[index + 1 :]
                if self.chance(0.2):
                    anchor, _ = self.select(1, [], named=True)
                    anchor = rng.choice(["SELECT 1 AS k", "SELECT 0 AS k"]) if self.chance(0.5) else anchor
                    step = f"SELECT r.k + 1 FROM {name} AS r WHERE r.k < 3"  # noqa: S608
                    body = f"{anchor} UNION ALL {step}" if self.chance(0.9) else f"{step} UNION ALL {anchor}"
                    listed = ["k"]
                else:
                    body, listed = self.select(1, [], named=True)
                column_list = f" ({', '.join(listed)})" if listed and self.chance(0.3) else ""
                parts.append(f"{name}{column_list} AS ({body})")
                self.ctes.append((name, listed or ["k"]))
            self.current, self.later = None, []
            prefix = f"WITH {', '.join(parts)} "
        self.inner = []
        text, names = self.select(0, [])
        if self.inject("stray_case_word", 1.0):
            text += rng.choice([" END", " ELSE 1", " WHEN 1 THEN 2", " THEN 1"])
        elif self.inject("tail_statement", 1.0):
            text += rng.choice([
                " END CONVERSATION @rf_dbo_ci_patients", " END CONVERSATION '6F9619FF-8B86-D011-B42D-00C04FC964FF'",
                " GET CONVERSATION GROUP @x FROM dbo.ci_visits", " SELECT 1", " FOR JSON AUTO", " OPTION (RECOMPILE)",
            ])  # fmt: skip
        elif self.inject("select_after_name", 1.0):
            text += rng.choice([" (SELECT 1 AS a)", " ((SELECT 1))", f" ({self.select(1, [])[0]})"])
        if names and self.inject("outer_select_alias", 1.0):
            text = text.replace(" FROM ", f" FROM (SELECT 1 AS k ORDER BY {names[0]}) AS zz JOIN ", 1)
        return prefix + text


def scoped(count: int, seed: int = SEED + 2) -> list[tuple[str, int]]:
    rng = random.Random(seed)
    cases: list[tuple[str, int]] = []
    for _ in range(count):
        policy = rng.choice(SCOPED_POLICIES)
        text = _Scoped(rng, POLICIES[policy]).statement()
        cases.append((_mutate(rng, text) if rng.random() < 0.1 else text, policy))
    return cases


def review(count: int, seed: int = 1234567) -> list[tuple[str, int]]:
    """The review's two fuzzers, `count` statements each: the clinic one under the clinic policy, the delivery one
    under the guard's own."""
    return [(text, CLINIC) for text in review_clinic(count, seed)] + [
        (text, 0) for text in review_delivery(count, seed)
    ]


def generated(count: int, seed: int) -> list[tuple[str, int]]:
    """`count` random statements for a run at volume beside the corpus: 60% scoped, 30% from the grammar and 10% from
    the review's fuzzers (whose fragments repeat soonest)."""
    share = count // 20
    return grammar(6 * share, seed) + scoped(count - 8 * share, seed + 1) + review(share, seed + 2)


def request(extra: list[tuple[str, int]] | None = None) -> dict[str, object]:
    cases = _edges() + grammar() + scoped(SCOPED_CASES) + review(REVIEW_CASES) + (extra or [])
    return {
        "policies": POLICIES,
        "cases": [(canonical(text), policy) for text, policy in cases],
        "names": [canonical(name) for name in names()],
    }
