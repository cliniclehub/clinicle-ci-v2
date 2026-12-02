import { describe, expect, it } from "vitest";

import { guardSqlQuery, sqlObjectKey, type SqlGuardPolicy } from "./sql-guard.ts";

const policy: SqlGuardPolicy = {
  maxRows: 100,
  objects: [
    { name: "dbo.vw_DeliveryDaily", columns: ["Day", "Delivered", "Failed", "Channel"], rowFilter: { column: "TenantId", parameter: "rf_tenant" } },
    { name: "reporting.vw_Channels", columns: ["Channel", "Label"] },
  ],
};

const ok = (sql: string, extra: Partial<SqlGuardPolicy> = {}) => {
  const result = guardSqlQuery(sql, { ...policy, ...extra });
  if (!result.ok) throw new Error(`expected ok, got: ${result.reason}`);
  return result;
};
const refused = (sql: string, extra: Partial<SqlGuardPolicy> = {}) => {
  const result = guardSqlQuery(sql, { ...policy, ...extra });
  if (result.ok) throw new Error(`expected refusal, got: ${result.sql}`);
  return result.reason;
};

describe("guardSqlQuery", () => {
  it("accepts a plain SELECT, injects the row filter and a TOP", () => {
    const result = ok("SELECT Day, Delivered FROM dbo.vw_DeliveryDaily WHERE Day >= '2026-11-01' ORDER BY Day");
    expect(result.sql).toBe("SELECT TOP (100) Day, Delivered FROM (SELECT * FROM [dbo].[vw_DeliveryDaily] WHERE [TenantId] = @rf_tenant) AS [vw_deliverydaily] WHERE Day >= '2026-11-01' ORDER BY Day");
    expect(result.objects).toEqual(["dbo.vw_DeliveryDaily"]);
    expect(result.parameters).toEqual(["rf_tenant"]);
  });

  it("keeps an explicit TOP within the limit and refuses one above it or a PERCENT", () => {
    expect(ok("SELECT TOP (10) Day FROM dbo.vw_DeliveryDaily").sql).toContain("TOP (10)");
    expect(refused("SELECT TOP 1000 Day FROM dbo.vw_DeliveryDaily")).toMatch(/at most 100/);
    expect(refused("SELECT TOP (10) PERCENT Day FROM dbo.vw_DeliveryDaily")).toMatch(/PERCENT/);
  });

  it("accepts aggregates, functions, CASE, CAST and date parts", () => {
    ok("SELECT YEAR(d.Day) AS y, SUM(d.Delivered) AS delivered, CAST(SUM(d.Failed) AS DECIMAL(10, 2)) AS failed, CASE WHEN SUM(d.Failed) > 0 THEN 'some' ELSE 'none' END AS flag FROM dbo.vw_DeliveryDaily AS d WHERE d.Day > DATEADD(day, -30, GETDATE()) GROUP BY YEAR(d.Day) ORDER BY y");
    ok("SELECT COUNT(*) AS n FROM dbo.vw_DeliveryDaily");
  });

  it("accepts a join of approved views with qualified columns and a CTE", () => {
    ok("SELECT d.Day, c.Label FROM dbo.vw_DeliveryDaily d INNER JOIN reporting.vw_Channels c ON c.Channel = d.Channel");
    ok("WITH recent AS (SELECT d.Day, d.Delivered FROM dbo.vw_DeliveryDaily d WHERE d.Day > '2026-01-01') SELECT r.Day, r.Delivered FROM recent r ORDER BY r.Day");
  });

  it("refuses statements that write, execute or change state", () => {
    for (const sql of [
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
    ]) expect(() => refused(sql), sql).not.toThrow();
  });

  it("refuses comments, variables, system variables, hex literals and temp tables", () => {
    expect(refused("SELECT Day FROM dbo.vw_DeliveryDaily -- hi")).toMatch(/Comments/);
    expect(refused("SELECT Day FROM dbo.vw_DeliveryDaily /* x */")).toMatch(/Comments/);
    expect(refused("SELECT @@VERSION AS v FROM dbo.vw_DeliveryDaily")).toMatch(/System variables/);
    expect(refused("SELECT Day FROM dbo.vw_DeliveryDaily WHERE Day = @evil")).toMatch(/not a parameter/);
    expect(refused("SELECT 0x41 AS a FROM dbo.vw_DeliveryDaily")).toMatch(/Binary/);
    expect(refused("SELECT Day FROM #temp")).toMatch(/Temporary/);
  });

  it("accepts a server-bound template parameter", () => {
    ok("SELECT Day FROM dbo.vw_DeliveryDaily WHERE Day >= @from", { parameters: ["from"] });
  });

  it("refuses objects outside the approved set, cross-database names and system views", () => {
    expect(refused("SELECT PatientId FROM dbo.vw_Patients")).toMatch(/not an approved view/);
    expect(refused("SELECT name FROM sys.tables")).toMatch(/not an approved view/);
    expect(refused("SELECT Day FROM otherdb.dbo.vw_DeliveryDaily")).toMatch(/database and server/);
    expect(refused("SELECT TABLE_NAME FROM INFORMATION_SCHEMA.TABLES")).toMatch(/not an approved view/);
    expect(refused("SELECT d.Day FROM dbo.vw_DeliveryDaily d JOIN dbo.vw_Patients p ON p.PatientId = d.Day")).toMatch(/not an approved view/);
  });

  it("refuses columns that are not approved, star selects and unqualified columns across sources", () => {
    expect(refused("SELECT TenantId FROM dbo.vw_DeliveryDaily")).toMatch(/not an approved column/);
    expect(refused("SELECT * FROM dbo.vw_DeliveryDaily")).toMatch(/\*/);
    expect(refused("SELECT d.* FROM dbo.vw_DeliveryDaily d")).toMatch(/\*/);
    expect(refused("SELECT d.Secret FROM dbo.vw_DeliveryDaily d")).toMatch(/not an approved column/);
    expect(refused("SELECT Day FROM dbo.vw_DeliveryDaily d JOIN reporting.vw_Channels c ON c.Channel = d.Channel")).toMatch(/qualified/);
    expect(refused("WITH x AS (SELECT d.Day FROM dbo.vw_DeliveryDaily d) SELECT Label FROM reporting.vw_Channels")).toMatch(/qualified/);
  });

  it("refuses functions that are not listed and comma joins", () => {
    expect(refused("SELECT OBJECT_ID('x') AS o FROM dbo.vw_DeliveryDaily")).toMatch(/not an allowed function/);
    expect(refused("SELECT d.Day FROM dbo.vw_DeliveryDaily d, reporting.vw_Channels c")).toMatch(/JOIN/);
  });

  it("treats bracketed names as identifiers, never as keywords", () => {
    const result = ok("SELECT [Day], [Delivered] FROM [dbo].[vw_DeliveryDaily]");
    expect(result.columns).toEqual(["day", "delivered"]);
    expect(refused("SELECT [TenantId] FROM [dbo].[vw_DeliveryDaily]")).toMatch(/not an approved column/);
  });

  it("does not let a string literal hide a statement", () => {
    const result = ok("SELECT Day FROM dbo.vw_DeliveryDaily WHERE Channel = 'x''; DROP TABLE y --'");
    expect(result.sql).toContain("'x''; DROP TABLE y --'");
  });

  it("normalizes object keys", () => {
    expect(sqlObjectKey("[DBO].[Vw_X]")).toBe("dbo.vw_x");
    expect(sqlObjectKey("vw_x")).toBe("dbo.vw_x");
  });
});

// The policy a Live SQL run builds (sql-connectors.ts): each view filtered by the person asking, bound as @rf_<view>.
const clinic: SqlGuardPolicy = {
  maxRows: 100,
  parameters: ["rf_dbo_ci_patients", "rf_dbo_ci_visits"],
  objects: [
    { name: "dbo.ci_patients", columns: ["patient_id", "gender", "birth_year"], rowFilter: { column: "clinic_email", parameter: "rf_dbo_ci_patients" } },
    { name: "dbo.ci_visits", columns: ["visit_id", "patient_id", "visit_date", "status"], rowFilter: { column: "clinic_email", parameter: "rf_dbo_ci_visits" } },
  ],
};
const PATIENTS_FILTERED = "(SELECT * FROM [dbo].[ci_patients] WHERE [clinic_email] = @rf_dbo_ci_patients)";
const VISITS_FILTERED = "(SELECT * FROM [dbo].[ci_visits] WHERE [clinic_email] = @rf_dbo_ci_visits)";
const QUALIFY = "Qualify each column with its view alias, for example d.DeliveredCount, when a query reads more than one view or subquery.";
const ONE_STATEMENT = "Send exactly one statement: put a subquery in parentheses after an operator, a comma, IN, EXISTS, FROM or JOIN.";
const clinicOk = (sql: string) => ok(sql, clinic);
const clinicRefused = (sql: string) => refused(sql, clinic);

describe("guardSqlQuery: CTE names resolve as SQL Server resolves them", () => {
  it("does not let a CTE see a later one: the name is the object it names, checked and filtered", () => {
    expect(clinicRefused("WITH a (patient_id) AS (SELECT x.patient_id FROM ci_patients AS x), ci_patients (patient_id) AS (SELECT p.patient_id FROM dbo.ci_patients AS p) SELECT a.patient_id FROM a"))
      .toBe("ci_patients is the name of the approved view dbo.ci_patients: give the common table expression another name.");
    expect(clinicRefused("WITH a (ssn, full_name) AS (SELECT x.ssn, x.full_name FROM patients AS x), patients (ssn, full_name) AS (SELECT 1, 2) SELECT a.ssn, a.full_name FROM a"))
      .toBe("patients is not an approved view for this agent. Approved: dbo.ci_patients, dbo.ci_visits.");
    expect(clinicRefused("WITH a (name, password) AS (SELECT x.name, x.password FROM sysusers AS x), sysusers (name, password) AS (SELECT 1, 2) SELECT a.name, a.password FROM a"))
      .toBe("sysusers is not an approved view for this agent. Approved: dbo.ci_patients, dbo.ci_visits.");
    const early = clinicOk("WITH a AS (SELECT x.patient_id FROM ci_patients AS x) SELECT a.patient_id FROM a");
    expect(early.sql).toBe(`WITH a AS (SELECT x.patient_id FROM ${PATIENTS_FILTERED} AS [x]) SELECT TOP (100) a.patient_id FROM a`);
    expect(early.objects).toEqual(["dbo.ci_patients"]);
  });

  it("lets a CTE name itself only in its recursive part, and refuses a name used twice or named like a view", () => {
    expect(clinicRefused("WITH n (k) AS (SELECT n.k FROM n) SELECT n.k FROM n"))
      .toBe("A common table expression can name itself only in its recursive part, after UNION ALL.");
    expect(clinicRefused("WITH a AS (SELECT p.patient_id FROM dbo.ci_patients AS p), a AS (SELECT 1 AS patient_id) SELECT a.patient_id FROM a"))
      .toBe("Give each common table expression its own name: a is used twice.");
    expect(clinicRefused("WITH ci_visits AS (SELECT v.visit_id FROM dbo.ci_visits AS v) SELECT c.visit_id FROM ci_visits AS c"))
      .toBe("ci_visits is the name of the approved view dbo.ci_visits: give the common table expression another name.");
  });

  it("accepts CTEs in order and a recursive CTE", () => {
    const ordered = clinicOk("WITH a AS (SELECT p.patient_id FROM dbo.ci_patients AS p), b AS (SELECT a.patient_id FROM a) SELECT b.patient_id FROM b");
    expect(ordered.sql).toBe(`WITH a AS (SELECT p.patient_id FROM ${PATIENTS_FILTERED} AS [p]), b AS (SELECT a.patient_id FROM a) SELECT TOP (100) b.patient_id FROM b`);
    const recursive = clinicOk("WITH chain (patient_id, lvl) AS (SELECT p.patient_id, 0 FROM dbo.ci_patients AS p UNION ALL SELECT c.patient_id, c.lvl + 1 FROM chain AS c WHERE c.lvl < 3) SELECT c.patient_id, c.lvl FROM chain AS c");
    expect(recursive.sql).toContain(`FROM ${PATIENTS_FILTERED} AS [p] UNION ALL SELECT c.patient_id, c.lvl + 1 FROM chain AS c`);
    clinicOk("WITH n (k) AS (SELECT 1 AS k UNION ALL SELECT n.k + 1 FROM n WHERE n.k < 5) SELECT n.k FROM n");
  });
});

describe("guardSqlQuery: every table source is a checked view or subquery", () => {
  it("refuses a comma after ON, as after a view, so nothing joins outside JOIN ... ON", () => {
    for (const sql of [
      "SELECT ci_visits.status, ci_visits.patient_id FROM dbo.ci_patients AS p JOIN (SELECT 1 AS ci_visits) AS dbo ON 1 = 1, dbo.ci_visits WHERE EXISTS (SELECT 1 FROM (SELECT 1 AS status, 1 AS patient_id) AS ci_visits)",
      "SELECT patients.full_name FROM dbo.ci_visits AS v JOIN (SELECT 1 AS patients) AS dbo ON 1 = 1, dbo.patients WHERE EXISTS (SELECT 1 FROM (SELECT 1 AS full_name) AS patients)",
      "SELECT p.patient_id, v.visit_id FROM dbo.ci_patients AS p JOIN dbo.ci_visits AS v ON v.patient_id = p.patient_id, dbo.ci_visits",
      "SELECT p.patient_id FROM dbo.ci_patients AS p JOIN dbo.ci_visits AS v ON (v.patient_id = p.patient_id), dbo.ci_visits",
      "SELECT p.patient_id FROM dbo.ci_patients AS p CROSS JOIN dbo.ci_visits AS v, dbo.ci_visits",
      "SELECT d.patient_id FROM (SELECT p.patient_id FROM dbo.ci_patients AS p) AS d, dbo.ci_visits",
    ]) expect(clinicRefused(sql), sql).toBe("Join views with JOIN ... ON, not commas.");
  });

  it("refuses a column list after a view, which would rename the filtered view's columns", () => {
    for (const sql of [
      "SELECT ci_patients.gender FROM dbo.ci_patients (patient_id, gender, birth_year, rows, range)",
      "SELECT x.gender FROM dbo.ci_patients AS x (patient_id, gender, birth_year, rows)",
      "SELECT d.rows FROM (SELECT p.patient_id FROM dbo.ci_patients AS p) AS d (rows)",
    ]) expect(clinicRefused(sql), sql).toBe("Name columns in the select list with AS: a column list or table hints after a view or subquery are not allowed.");
  });

  it("refuses a parenthesized join and nested join syntax, whose ON sees fewer views than it seems to", () => {
    expect(clinicRefused("SELECT p.patient_id FROM (dbo.ci_patients AS p JOIN dbo.ci_visits AS v ON 1 = 1)"))
      .toBe("Write a subquery after FROM as (SELECT ...) AS alias; parenthesized joins are not allowed.");
    expect(clinicRefused("SELECT p.patient_id FROM dbo.ci_patients AS p JOIN dbo.ci_visits AS v JOIN dbo.ci_patients AS w ON w.patient_id = v.patient_id ON p.patient_id = w.patient_id"))
      .toBe("Write each JOIN with its own ON right after it.");
    expect(clinicRefused("SELECT p.patient_id FROM dbo.ci_patients AS p CROSS JOIN dbo.ci_visits AS v ON 1 = 1"))
      .toBe("Put ON right after the JOIN it belongs to.");
  });
});

describe("guardSqlQuery: aliases resolve from the innermost SELECT outward", () => {
  it("checks a column against the view its alias names where it is used, not where the alias was last defined", () => {
    expect(clinicRefused("SELECT a.city, a.insurance_provider FROM dbo.ci_patients AS a WHERE a.patient_id IN (SELECT a.patient_id FROM (SELECT 1 AS city, 1 AS insurance_provider, 1 AS patient_id) AS a)"))
      .toBe("city is not an approved column of dbo.ci_patients.");
    expect(clinicRefused("SELECT a.status AS z FROM dbo.ci_patients AS a UNION SELECT a.status FROM dbo.ci_visits AS a"))
      .toBe("status is not an approved column of dbo.ci_patients.");
  });

  it("refuses an alias a subquery in FROM cannot see, an ON before its view is joined and an alias of another SELECT", () => {
    expect(clinicRefused("SELECT a.patient_id FROM dbo.ci_patients AS a JOIN (SELECT a.patient_id FROM dbo.ci_visits AS b) AS d ON d.patient_id = a.patient_id"))
      .toBe("a is not visible here: a subquery in FROM cannot use the other views or subqueries of that FROM.");
    expect(clinicRefused("SELECT p.patient_id FROM dbo.ci_patients AS p JOIN dbo.ci_visits AS v ON v.status = d.city JOIN (SELECT 1 AS city) AS d ON 1 = 1"))
      .toBe("d is joined after this ON: an ON can use only the views joined before it.");
    expect(clinicRefused("SELECT v.status FROM dbo.ci_patients AS p WHERE EXISTS (SELECT 1 FROM dbo.ci_visits AS v)"))
      .toBe(`v is not a table alias in this SELECT or one around it. ${QUALIFY}`);
    expect(clinicRefused("SELECT p.patient_id FROM dbo.ci_patients AS p JOIN dbo.ci_visits AS p ON 1 = 1"))
      .toBe("p names two views or subqueries in one FROM: give each its own alias.");
  });

  it("reads a bare ORDER BY name as a select alias only as a whole item of its own SELECT, never in OVER", () => {
    expect(clinicRefused("SELECT TOP (1) p.patient_id FROM dbo.ci_patients AS p JOIN dbo.ci_visits AS v ON v.patient_id = p.patient_id WHERE EXISTS (SELECT 1 AS city) ORDER BY CASE WHEN city LIKE 'A%' THEN 0 ELSE 1 END"))
      .toBe(`city must be qualified. ${QUALIFY}`);
    expect(clinicRefused("SELECT p.patient_id, ROW_NUMBER() OVER (ORDER BY insurance_provider) AS insurance_provider FROM dbo.ci_patients AS p"))
      .toBe("insurance_provider is not an approved column of dbo.ci_patients. Use AS before a column alias.");
    expect(clinicRefused("SELECT p.patient_id AS city FROM dbo.ci_patients AS p ORDER BY CASE WHEN city LIKE 'A%' THEN 0 ELSE 1 END"))
      .toBe("city is not an approved column of dbo.ci_patients. Use AS before a column alias.");
    expect(clinicRefused("SELECT p.patient_id AS x FROM dbo.ci_patients AS p WHERE EXISTS (SELECT TOP 1 1 AS z FROM dbo.ci_visits AS v ORDER BY x)"))
      .toBe(`x must be qualified. ${QUALIFY}`);
    expect(clinicRefused("SELECT p.gender AS g, ROW_NUMBER() OVER (ORDER BY g) AS n FROM dbo.ci_patients AS p JOIN dbo.ci_visits AS v ON v.patient_id = p.patient_id"))
      .toBe(`g must be qualified. ${QUALIFY}`);
  });

  it("accepts an alias reused correctly in a nested scope, correlated subqueries and ORDER BY a select alias", () => {
    const nested = clinicOk("SELECT a.patient_id FROM dbo.ci_patients AS a WHERE a.patient_id IN (SELECT a.patient_id FROM dbo.ci_visits AS a WHERE a.status = 'done')");
    expect(nested.sql).toBe(`SELECT TOP (100) a.patient_id FROM ${PATIENTS_FILTERED} AS [a] WHERE a.patient_id IN (SELECT a.patient_id FROM ${VISITS_FILTERED} AS [a] WHERE a.status = 'done')`);
    clinicOk("SELECT a.gender FROM dbo.ci_patients AS a UNION SELECT a.status FROM dbo.ci_visits AS a");
    clinicOk("SELECT p.patient_id, (SELECT MAX(v.visit_date) FROM dbo.ci_visits AS v WHERE v.patient_id = p.patient_id) AS last_visit FROM dbo.ci_patients AS p");
    clinicOk("SELECT p.patient_id FROM dbo.ci_patients AS p WHERE EXISTS (SELECT 1 FROM (SELECT v.patient_id FROM dbo.ci_visits AS v WHERE v.patient_id = p.patient_id) AS d)");
    const ordered = clinicOk("SELECT p.gender AS g, COUNT(*) AS n FROM dbo.ci_patients AS p JOIN dbo.ci_visits AS v ON v.patient_id = p.patient_id GROUP BY p.gender ORDER BY n DESC, g");
    expect(ordered.sql).toContain("GROUP BY p.gender ORDER BY n DESC, g");
    clinicOk("SELECT p.gender AS g FROM dbo.ci_patients AS p UNION SELECT v.status FROM dbo.ci_visits AS v ORDER BY g");
    clinicOk("SELECT p.patient_id, ROW_NUMBER() OVER (PARTITION BY p.gender ORDER BY p.birth_year DESC) AS rn FROM dbo.ci_patients AS p ORDER BY rn");
  });
});

describe("guardSqlQuery: functions, TOP and one statement", () => {
  it("refuses a schema-qualified call through an alias and a bracketed function name", () => {
    expect(clinicRefused("SELECT dbo.GetPatientName(p.patient_id) AS GetPatientName FROM dbo.ci_patients AS p JOIN (SELECT 1 AS x) AS dbo ON 1 = 1"))
      .toBe("dbo.GetPatientName is not an allowed function.");
    expect(clinicRefused("SELECT p.[gender](1) AS g FROM dbo.ci_patients AS p")).toBe("p.gender is not an allowed function.");
    expect(clinicRefused("SELECT [LEN](p.gender) AS g FROM dbo.ci_patients AS p")).toBe("LEN is not an allowed function.");
    for (const sql of [
      "SELECT sys.[fn_varbintohexstr](p.patient_id) AS [fn_varbintohexstr] FROM dbo.ci_patients AS p JOIN (SELECT 1 AS x) AS sys ON 1 = 1",
      "SELECT sys.[fn_varbintohexstr](p.patient_id) AS fn_varbintohexstr FROM dbo.ci_patients AS p JOIN (SELECT 1 AS x) AS sys ON 1 = 1",
      "SELECT p.patient_id AS [xp_x] FROM dbo.ci_patients AS p",
    ]) expect(clinicRefused(sql), sql).toBe("System procedures and functions are not allowed.");
  });

  it("refuses FROM inside a function call, so a view is read only from a SELECT", () => {
    for (const sql of [
      "SELECT DATEPART(year FROM v.visit_date) AS y FROM dbo.ci_visits AS v",
      "SELECT DATEADD(day FROM dbo.ci_visits, 1) AS d FROM dbo.ci_patients AS p",
      "SELECT TRIM('x' FROM p.gender) AS g FROM dbo.ci_patients AS p",
    ]) expect(clinicRefused(sql), sql).toBe("FROM is allowed only in a SELECT.");
  });

  it("accepts calls of listed functions on columns and a comma in the select list", () => {
    const calls = clinicOk("SELECT UPPER(p.gender) AS g, YEAR(v.visit_date) AS y, COALESCE(v.status, 'none') AS s, CAST(p.birth_year AS nvarchar(max)) AS b FROM dbo.ci_patients AS p JOIN dbo.ci_visits AS v ON v.patient_id = p.patient_id");
    expect(calls.columns).toEqual(["gender", "visit_date", "status", "birth_year", "patient_id"]);
  });

  it("takes TOP only as exactly n or (n)", () => {
    expect(clinicRefused("SELECT TOP (1 + 999999999) p.patient_id FROM dbo.ci_patients AS p")).toBe("Use TOP (n) with n of at most 100.");
    expect(clinicRefused("SELECT TOP ((5)) p.patient_id FROM dbo.ci_patients AS p")).toBe("Use TOP (n) with n of at most 100.");
    expect(clinicOk("SELECT TOP (10) p.patient_id FROM dbo.ci_patients AS p").sql).toBe(`SELECT TOP (10) p.patient_id FROM ${PATIENTS_FILTERED} AS [p]`);
    expect(clinicOk("SELECT TOP 10 p.patient_id FROM dbo.ci_patients AS p").sql).toBe(`SELECT TOP 10 p.patient_id FROM ${PATIENTS_FILTERED} AS [p]`);
    clinicOk("SELECT TOP (5) (SELECT MAX(v.visit_date) FROM dbo.ci_visits AS v) AS last_visit, p.patient_id FROM dbo.ci_patients AS p");
    // A TOP on one part of a UNION would change what EXCEPT and INTERSECT return: the whole result is limited instead.
    expect(clinicOk("SELECT p.patient_id FROM dbo.ci_patients AS p UNION ALL SELECT v.patient_id FROM dbo.ci_visits AS v").sql).not.toContain("TOP");
  });

  it("limits the rows of a UNION, EXCEPT or INTERSECT as a whole", () => {
    for (const operator of ["UNION", "UNION ALL", "EXCEPT", "INTERSECT"]) {
      expect(clinicOk(`SELECT p.patient_id FROM dbo.ci_patients AS p ${operator} SELECT v.patient_id FROM dbo.ci_visits AS v;`).sql)
        .toBe(`SELECT p.patient_id FROM ${PATIENTS_FILTERED} AS [p] ${operator} SELECT v.patient_id FROM ${VISITS_FILTERED} AS [v] ORDER BY 1 OFFSET 0 ROWS FETCH NEXT 101 ROWS ONLY`);
    }
    // The statement's own order stays, and the limit follows it.
    expect(clinicOk("SELECT p.gender AS g FROM dbo.ci_patients AS p UNION SELECT v.status FROM dbo.ci_visits AS v ORDER BY g DESC").sql)
      .toBe(`SELECT p.gender AS g FROM ${PATIENTS_FILTERED} AS [p] UNION SELECT v.status FROM ${VISITS_FILTERED} AS [v] ORDER BY g DESC OFFSET 0 ROWS FETCH NEXT 101 ROWS ONLY`);
    // An ORDER BY inside OVER is not the statement's.
    expect(clinicOk("SELECT ROW_NUMBER() OVER (ORDER BY p.patient_id) AS n FROM dbo.ci_patients AS p UNION SELECT v.patient_id FROM dbo.ci_visits AS v").sql)
      .toMatch(/ ORDER BY 1 OFFSET 0 ROWS FETCH NEXT 101 ROWS ONLY$/u);
    expect(clinicOk("WITH a AS (SELECT p.patient_id FROM dbo.ci_patients AS p) SELECT a.patient_id FROM a UNION SELECT v.patient_id FROM dbo.ci_visits AS v").sql)
      .toMatch(/^WITH a AS .* ORDER BY 1 OFFSET 0 ROWS FETCH NEXT 101 ROWS ONLY$/u);
    // A set operator inside a subquery or a CTE leaves the statement's own TOP as the limit.
    const inner = clinicOk("SELECT t.patient_id FROM (SELECT TOP (3) p.patient_id FROM dbo.ci_patients AS p UNION SELECT v.patient_id FROM dbo.ci_visits AS v) AS t");
    expect(inner.sql).toMatch(/^SELECT TOP \(100\) t\.patient_id /u);
    expect(inner.sql).not.toContain("FETCH");
    const nested = clinicOk("SELECT t.patient_id FROM (SELECT TOP (3) p.patient_id FROM dbo.ci_patients AS p) AS t UNION SELECT v.patient_id FROM dbo.ci_visits AS v");
    expect(nested.sql).toMatch(/ FETCH NEXT 101 ROWS ONLY$/u);
  });

  it("refuses a TOP on a part of a UNION, EXCEPT or INTERSECT", () => {
    const refusal = "Remove TOP: a query with UNION, EXCEPT or INTERSECT is limited to 100 rows as a whole. A TOP of its own goes in a subquery in FROM.";
    for (const sql of [
      "SELECT TOP (5) p.patient_id FROM dbo.ci_patients AS p UNION SELECT v.patient_id FROM dbo.ci_visits AS v",
      "SELECT p.patient_id FROM dbo.ci_patients AS p UNION ALL SELECT DISTINCT TOP 5 v.patient_id FROM dbo.ci_visits AS v",
      "SELECT p.patient_id FROM dbo.ci_patients AS p EXCEPT (SELECT TOP (5) v.patient_id FROM dbo.ci_visits AS v)",
      "SELECT p.patient_id FROM dbo.ci_patients AS p INTERSECT ((SELECT TOP (5) v.patient_id FROM dbo.ci_visits AS v))",
    ]) expect(clinicRefused(sql), sql).toBe(refusal);
  });

  it("refuses a second statement that starts with END, GET or a parenthesized SELECT", () => {
    expect(clinicRefused("SELECT p.patient_id AS conversation FROM dbo.ci_patients AS p ORDER BY p.patient_id END CONVERSATION @rf_dbo_ci_patients"))
      .toBe("END is allowed only to close a CASE expression.");
    expect(clinicRefused("SELECT CASE WHEN p.gender = 'F' THEN 1 END AS f FROM dbo.ci_patients AS p ORDER BY f END CONVERSATION '6F9619FF-8B86-D011-B42D-00C04FC964FF'"))
      .toBe("END is allowed only to close a CASE expression.");
    expect(clinicRefused("SELECT p.patient_id AS conversation FROM dbo.ci_patients AS p ORDER BY conversation GET CONVERSATION GROUP @rf_dbo_ci_patients FROM dbo.ci_visits"))
      .toBe(`conversation must be qualified. ${QUALIFY}`);
    for (const sql of [
      "SELECT p.patient_id FROM dbo.ci_patients AS p WHERE p.patient_id = 1 (SELECT v.status FROM dbo.ci_visits AS v)",
      "SELECT p.patient_id FROM dbo.ci_patients AS p ((SELECT 1 AS a))",
    ]) expect(clinicRefused(sql), sql).toBe(ONE_STATEMENT);
    expect(clinicRefused("SELECT p.patient_id FROM dbo.ci_patients AS p WHERE p.gender = 'F' ELSE 1")).toBe("ELSE is allowed only inside a CASE expression.");
  });

  it("reads ROWS, RANGE, PARTITION and the frame words as keywords only inside OVER, and max only as a type length", () => {
    expect(clinicRefused("SELECT rows, partition FROM dbo.ci_patients")).toBe("rows is not an approved column of dbo.ci_patients. Use AS before a column alias.");
    expect(clinicRefused("SELECT (max) AS m FROM dbo.ci_patients")).toBe("max is not an approved column of dbo.ci_patients. Use AS before a column alias.");
    clinicOk("SELECT p.patient_id, SUM(p.birth_year) OVER (PARTITION BY p.gender ORDER BY p.patient_id ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW) AS s FROM dbo.ci_patients AS p");
  });
});

// SPEC-P34 P4 §3.2 R3: a filter by department or clinic role binds a fixed number of parameters per view, the person's
// values first and the rest NULL, which never matches (§4 test 18).
describe("guardSqlQuery: a row filter of several parameters", () => {
  const byDepartment: SqlGuardPolicy = {
    maxRows: 100,
    objects: [
      { name: "dbo.ci_patients", columns: ["patient_id", "gender", "birth_year"], rowFilter: { column: "clinic_id", parameters: ["rf_dbo_ci_patients_0", "rf_dbo_ci_patients_1"] } },
      { name: "dbo.ci_visits", columns: ["visit_id", "patient_id", "visit_date", "status"], rowFilter: { column: "clinic_email", parameter: "rf_dbo_ci_visits" } },
    ],
  };
  const PATIENTS_IN = "(SELECT * FROM [dbo].[ci_patients] WHERE [clinic_id] IN (@rf_dbo_ci_patients_0, @rf_dbo_ci_patients_1))";
  const inOk = (sql: string) => ok(sql, byDepartment);

  it("puts IN (...) around every reference: alone, in a join, a CTE and a subquery, beside an = filter", () => {
    const alone = inOk("SELECT p.patient_id FROM dbo.ci_patients AS p");
    expect(alone.sql).toBe(`SELECT TOP (100) p.patient_id FROM ${PATIENTS_IN} AS [p]`);
    expect(alone.parameters).toEqual(["rf_dbo_ci_patients_0", "rf_dbo_ci_patients_1"]);
    expect(inOk("SELECT p.patient_id FROM dbo.ci_patients AS p JOIN dbo.ci_visits AS v ON v.patient_id = p.patient_id").sql)
      .toBe(`SELECT TOP (100) p.patient_id FROM ${PATIENTS_IN} AS [p] JOIN ${VISITS_FILTERED} AS [v] ON v.patient_id = p.patient_id`);
    expect(inOk("WITH a AS (SELECT x.patient_id FROM dbo.ci_patients AS x) SELECT a.patient_id FROM a").sql)
      .toBe(`WITH a AS (SELECT x.patient_id FROM ${PATIENTS_IN} AS [x]) SELECT TOP (100) a.patient_id FROM a`);
    expect(inOk("SELECT v.visit_id FROM dbo.ci_visits AS v WHERE v.patient_id IN (SELECT p.patient_id FROM dbo.ci_patients AS p)").sql)
      .toBe(`SELECT TOP (100) v.visit_id FROM ${VISITS_FILTERED} AS [v] WHERE v.patient_id IN (SELECT p.patient_id FROM ${PATIENTS_IN} AS [p])`);
    expect(refused("SELECT p.clinic_id FROM dbo.ci_patients AS p", byDepartment)).toBe("clinic_id is not an approved column of dbo.ci_patients.");
  });
});
