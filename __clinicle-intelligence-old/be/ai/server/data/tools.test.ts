import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { DATA_LIMITS, DATA_TOOL_NAMES, type DataColumn } from "../../shared/data-surface.ts";
import { FakeDataDatabase } from "../testing/fake-data-database.ts";
import { execFileSync } from "node:child_process";
import { conversationAttachment, uploadPathsIn } from "./paths.ts";
import { DataSheetStore } from "./sheet.ts";
import {
  DATA_TOOLS,
  boundColumns,
  boundRows,
  classifySql,
  dataToolCallProblem,
  exportData,
  loadData,
  planLoad,
  resolveExportPath,
  runDataTool,
  runSql,
  showCard,
  stripCredentials,
  subquery,
  tableNameFrom,
  toDataError,
  type DataClinicLoad,
  type DataContext,
} from "./tools.ts";
import { DataFailure } from "./types.ts";
import type { SqlServerSource } from "./sqlserver.ts";

const dirs: string[] = [];
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}
function freshDir(): string {
  // Real path: on macOS the temp folder is a link (/var → /private/var), and loads report the resolved path.
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "omb-data-tools-")));
  dirs.push(dir);
  return dir;
}
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

function context(overrides: Partial<DataContext> = {}) {
  const dir = freshDir();
  const database = new FakeDataDatabase();
  const sheet = new DataSheetStore({ botId: "bot-1", dir: join(dir, "sheet"), dropResult: (name) => database.dropResult(name) });
  const rendered: string[] = [];
  const ctx: DataContext = {
    database,
    sheet,
    compileChart: (spec, columns, from) => ({
      sql: `SELECT ${spec.x}, count(*) AS n FROM ${from} GROUP BY ALL`,
      vegaLite: { mark: spec.type, encoding: { x: { field: spec.x }, y: { field: "n" } }, columns: columns.map((column) => column.name) },
      reduction: { method: "group" },
    }),
    validateVegaLite: async (spec) => {
      if (!spec || typeof spec !== "object" || !("mark" in spec)) throw new DataFailure({ code: "spec_invalid", message: "A Vega-Lite spec needs a mark." });
      return { ...(spec as Record<string, unknown>), validated: true };
    },
    renderer: {
      svg: async (_spec, rows) => { rendered.push("svg"); return `<svg>${rows.length}</svg>`; },
      png: async (_spec, rows) => { rendered.push("png"); return Buffer.from(`png:${rows.length}`); },
    },
    exportRoots: () => [join(dir, "work"), join(dir, "Downloads")],
    signal: new AbortController().signal,
    connection: "bot",
    by: "bot",
    ...overrides,
  };
  mkdirSync(join(dir, "work"), { recursive: true });
  mkdirSync(join(dir, "Downloads"), { recursive: true });
  return { ctx, database, sheet, dir, rendered };
}

const failure = async (promise: Promise<unknown>) => {
  try { await promise; } catch (error) { if (error instanceof DataFailure) return error.error; throw error; }
  throw new Error("expected a DataFailure");
};

describe("the catalog", () => {
  it("lists the five tools in the shared order, each with a schema Ajv compiles", () => {
    expect(DATA_TOOLS.map((tool) => tool.name)).toEqual([...DATA_TOOL_NAMES]);
    expect(dataToolCallProblem("data_sql", { sql: "SELECT 1" })).toBeNull();
    expect(dataToolCallProblem("data_sql", { sql: "SELECT 1", limit: 5000 })).toContain("limit");
    expect(dataToolCallProblem("data_show", { kind: "chart", sql: "SELECT 1", chart: { type: "bar" } })).toContain("x");
    expect(dataToolCallProblem("data_show", { kind: "table", sql: "SELECT 1", extra: 1 })).toContain("extra");
    expect(dataToolCallProblem("data_drop", {})).toContain("Unknown Data tool");
    expect(dataToolCallProblem("data_load", { source: "a.csv", options: { delimiter: "" } })).toContain("delimiter");
    expect(dataToolCallProblem("data_describe", {})).toBeNull();
    expect(dataToolCallProblem("data_describe", { id: "c_1" })).toBeNull();
    expect(dataToolCallProblem("data_show", { id: "c_1", sql: "SELECT 2" })).toBeNull();
  });
});

describe("the statement gate", () => {
  it.each([
    ["SELECT 1", { kind: "read", materialisable: true }],
    ["  select * from t;  ", { kind: "read", materialisable: true }],
    ["WITH a AS (SELECT 1) SELECT * FROM a", { kind: "read", materialisable: true }],
    ["WITH RECURSIVE t(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM t WHERE n < 3) SELECT * FROM t", { kind: "read", materialisable: true }],
    ["WITH a AS MATERIALIZED (SELECT 1), b AS (SELECT 2) FROM b", { kind: "read", materialisable: true }],
    ["FROM t", { kind: "read", materialisable: true }],
    ["PIVOT t ON x USING sum(y)", { kind: "read", materialisable: true }],
    ["VALUES (1), (2)", { kind: "read", materialisable: true }],
    ["DESCRIBE t", { kind: "read", materialisable: false }],
    ["SUMMARIZE t", { kind: "read", materialisable: false }],
    ["SHOW TABLES", { kind: "read", materialisable: false }],
    ["EXPLAIN SELECT 1", { kind: "read", materialisable: false }],
    ["EXPLAIN ANALYZE SELECT 1", { kind: "read", materialisable: false }],
    ["EXPLAIN ANALYZE WITH a AS (SELECT 1) SELECT * FROM a", { kind: "read", materialisable: false }],
    ["SELECT comment, load, \"set\", copy AS attach FROM t", { kind: "read", materialisable: true }],
    ["SELECT ';' AS semi, 'DROP TABLE t' AS s FROM t -- ; DELETE", { kind: "read", materialisable: true }],
    ["SELECT \"a;b\" FROM t /* ; INSERT */", { kind: "read", materialisable: true }],
    ["SELECT $$x;y$$", { kind: "read", materialisable: true }],
    ["SELECT $tag$x;y$tag$, $a$ $$ $b$ $a$", { kind: "read", materialisable: true }],
    ["SELECT E'it\\'s; DROP' AS s, 'a\\' AS plain", { kind: "read", materialisable: true }],
    ["SELECT 1 /* a /* ; b */ DELETE */ AS x", { kind: "read", materialisable: true }],
    ["SELECT 1; -- end\r", { kind: "read", materialisable: true }],
    ["SELECT 1 AS α$a$, 'é' AS e", { kind: "read", materialisable: true }],
    ["SELECT E'\\''\n'\\'', 'a' -- c\r\n  'b'", { kind: "read", materialisable: true }],
    ["CREATE TABLE x AS SELECT 1", { kind: "create", target: "x" }],
    ["CREATE OR REPLACE TABLE s.x AS SELECT 1", { kind: "create", target: "s.x" }],
    ["create or replace view \"My View\" as select 1", { kind: "create", target: "\"My View\"" }],
    ["CREATE TEMP TABLE IF NOT EXISTS t2(a, b) AS SELECT 1, 2", { kind: "create", target: "t2" }],
    ["CREATE TABLE s.\"T\" AS FROM t", { kind: "create", target: "s.\"T\"" }],
  ])("classifies %s", (sql, expected) => {
    expect(classifySql(sql)).toEqual(expected);
  });

  it.each([
    "INSERT INTO t VALUES (1)", "UPDATE t SET a = 1", "DELETE FROM t", "DROP TABLE t", "ALTER TABLE t ADD COLUMN x INT",
    "SET threads = 1", "PRAGMA memory_limit = '1GB'", "ATTACH 'x.db' AS x", "COPY t TO 'out.csv'", "CALL something()",
    "INSTALL httpfs", "LOAD httpfs", "CREATE TABLE t (a INT)", "CREATE SCHEMA s", "CREATE INDEX i ON t(a)",
    "WITH a AS (SELECT 1) DELETE FROM t", "WITH a(x) AS (SELECT 1) INSERT INTO t SELECT * FROM a", "EXPLAIN ANALYZE DELETE FROM t",
    "EXPLAIN ANALYZE WITH x AS (SELECT 1) DELETE FROM victim", "EXPLAIN WITH x AS (SELECT 1) INSERT INTO t SELECT * FROM x",
    "EXPLAIN /* plan */ ANALYZE -- run\nWITH x AS (SELECT 1) UPDATE t SET a = 1", "EXPLAIN EXPLAIN ANALYZE DELETE FROM t",
    "EXPLAIN ANALYZE (DELETE FROM t)", "EXPLAIN ANALYZE CREATE TABLE x AS SELECT 1", "EXPLAIN ANALYZE",
    "EXPLAIN ANALYZE /* outer /* inner */ SELECT */ DELETE FROM t",
    "EXPLAIN ANALYZE WITH x AS (SELECT E'\\') SELECT 1 --') DELETE FROM t",
    "EXPLAIN ANALYZE WITH x AS (SELECT $a$ ) SELECT 1 -- $a$) DELETE FROM t",
    "EXPLAIN ANALYZE WITH x AS (SELECT 1 AS α$a$ ) DELETE FROM t -- $a$) SELECT 1",
    "EXPLAIN ANALYZE WITH x AS (SELECT E'\\''\n'\\') SELECT 1 --') DELETE FROM t",
    "BEGIN", "EXPORT DATABASE 'd'", "TRUNCATE t",
  ])("refuses %s", (sql) => {
    expect(classifySql(sql).kind).toBe("refused");
  });

  it("refuses two statements and unterminated quotes as invalid input", async () => {
    expect(await failure(Promise.resolve().then(() => classifySql("SELECT 1; SELECT 2")))).toMatchObject({ code: "invalid_input", message: "One statement per call." });
    expect(classifySql("SELECT 1;; ")).toEqual({ kind: "read", materialisable: true });
    expect(await failure(Promise.resolve().then(() => classifySql("SELECT 'oops")))).toMatchObject({ code: "invalid_input" });
    expect(await failure(Promise.resolve().then(() => classifySql("   ")))).toMatchObject({ code: "invalid_input" });
    expect(classifySql("SELECT 1;")).toEqual({ kind: "read", materialisable: true });
    for (const sql of ["SHOW TABLES; --x\rDELETE FROM t", "SHOW TABLES /* ; */; /* /* */ */ DELETE FROM t", "SELECT (1; DELETE FROM t)"]) {
      expect(await failure(Promise.resolve().then(() => classifySql(sql)))).toMatchObject({ code: "invalid_input", message: "One statement per call." });
    }
    expect(await failure(Promise.resolve().then(() => classifySql("SELECT 1 /* a /* b */")))).toMatchObject({ code: "invalid_input", message: "Unterminated comment." });
    expect(await failure(Promise.resolve().then(() => classifySql("SELECT $a$ x $b$")))).toMatchObject({ code: "invalid_input", message: "Unterminated dollar-quoted string." });
    expect(await failure(Promise.resolve().then(() => classifySql("SELECT 1E'\\' --'")))).toMatchObject({ code: "invalid_input", message: "Put a space before E'…' so the string reads one way." });
    expect(classifySql("SELECT 1E'a'")).toEqual({ kind: "read", materialisable: true });
    for (const space of ["\u00a0", "\u200b", "\u3000", "\ufeff"]) {
      expect(await failure(Promise.resolve().then(() => classifySql(`EXPLAIN ANALYZE WITH x AS (SELECT 1 AS ${space}$a$ ) SELECT 1 1 -- $a$) DELETE FROM t`))))
        .toMatchObject({ code: "invalid_input", message: "Replace non-ASCII spaces with plain spaces." });
    }
  });

  it("wraps one statement as a subquery without its trailing semicolon or an open line comment", () => {
    expect(subquery("SELECT * FROM t")).toBe("(SELECT * FROM t)");
    expect(subquery("SELECT * FROM t;  ")).toBe("(SELECT * FROM t)");
    expect(subquery("SELECT * FROM t;; -- done")).toBe("(SELECT * FROM t)");
    expect(subquery("SELECT * FROM t -- every row")).toBe("(SELECT * FROM t -- every row\n)");
    expect(subquery("-- visits\nSELECT ';' AS s FROM t /* ; */")).toBe("(-- visits\nSELECT ';' AS s FROM t /* ; */)");
  });
});

describe("bounds", () => {
  it("cuts rows to the limit, then to the byte budget, and marks the result truncated", () => {
    const rows = Array.from({ length: 10 }, (_, i) => [i, "x".repeat(100)]);
    expect(boundRows(rows, 10, 1_000_000)).toEqual({ rows, truncated: false });
    expect(boundRows(rows, 4, 1_000_000).rows).toHaveLength(4);
    expect(boundRows(rows, 4, 1_000_000).truncated).toBe(true);
    const byBytes = boundRows(rows, 10, 500);
    expect(byBytes.truncated).toBe(true);
    expect(byBytes.rows.length).toBeGreaterThan(0);
    expect(JSON.stringify(byBytes.rows).length).toBeLessThanOrEqual(500);
    const wide = boundRows([[ "y".repeat(5000) ]], 10, 1_000_000);
    expect((wide.rows[0]![0] as string).length).toBe(2001);
  });

  it("keeps types only past the column cap and sheds statistics to fit the byte budget", () => {
    const many: DataColumn[] = Array.from({ length: DATA_LIMITS.describeColumnsMax + 1 }, (_, i) => ({ name: `c${i}`, type: "INTEGER", nullPct: 0, sample: ["1"] }));
    const typesOnly = boundColumns(many, 1_000_000);
    expect(typesOnly.truncated).toBe(true);
    expect(typesOnly.columns[0]).toEqual({ name: "c0", type: "INTEGER" });
    const few: DataColumn[] = [{ name: "a", type: "VARCHAR", min: "a", max: "z", sample: ["1", "2", "3", "4", "x".repeat(60)] }];
    const trimmed = boundColumns(few, 1_000_000);
    expect(trimmed.columns[0]!.sample).toEqual(["1", "2", "3"]);
    expect(boundColumns([{ name: "a", type: "VARCHAR", min: "a", max: "z", sample: ["1234567890"] }], 60).columns[0]).toEqual({ name: "a", type: "VARCHAR", min: "a", max: "z" });
  });
});

describe("sources", () => {
  it("strips credentials from connection strings and signed URLs", () => {
    expect(stripCredentials("postgres://alice:s3cret@db.example.com:5432/shop")).toBe("postgres://alice@db.example.com:5432/shop");
    expect(stripCredentials("host=db user=alice password=s3cret dbname=shop")).toBe("host=db user=alice password=*** dbname=shop");
    expect(stripCredentials("https://example.com/data.csv?token=abc&x=1")).toBe("https://example.com/data.csv?token=***&x=1");
    expect(stripCredentials("s3://bucket/key.parquet?X-Amz-Signature=deadbeef")).toContain("X-Amz-Signature=***");
    expect(stripCredentials("/Users/me/orders.csv")).toBe("/Users/me/orders.csv");
  });

  it("derives table names that DuckDB accepts", () => {
    expect(tableNameFrom("Sales Report 2024")).toBe("sales_report_2024");
    expect(tableNameFrom("2024-sales")).toBe("t_2024_sales");
    expect(tableNameFrom("")).toBe("data");
    expect(tableNameFrom("x".repeat(100))).toHaveLength(63);
  });

  it("plans readers with quoted literals for files, globs, folders, workbooks and sheets", () => {
    const dir = freshDir();
    writeFileSync(join(dir, "it's.csv"), "a,b\n1,2\n");
    writeFileSync(join(dir, "data.tsv"), "a\tb\n1\t2\n");
    writeFileSync(join(dir, "book.xlsx"), "");
    writeFileSync(join(dir, "events.ndjson.gz"), "");
    const csv = planLoad({ source: join(dir, "it's.csv"), options: { delimiter: "'" } });
    expect(csv).toHaveLength(1);
    expect(csv[0]).toMatchObject({ kind: "csv", stem: "it's" });
    expect(csv[0]!.reader).toBe(`read_csv('${join(dir, "it''s.csv")}', delim='''')`);
    expect(planLoad({ source: join(dir, "data.tsv") })[0]!.reader).toBe(`read_csv('${join(dir, "data.tsv")}', delim='\t')`);
    expect(planLoad({ source: join(dir, "events.ndjson.gz") })[0]).toMatchObject({ kind: "json", stem: "events", reader: `read_json_auto('${join(dir, "events.ndjson.gz")}')` });
    const book = planLoad({ source: join(dir, "book.xlsx"), sheet: "Q1" })[0]!;
    expect(book).toMatchObject({ kind: "xlsx", stem: "book_Q1", reader: `read_xlsx('${join(dir, "book.xlsx")}', sheet='Q1')`, warnings: [] });
    expect(planLoad({ source: join(dir, "book.xlsx") })[0]!.warnings[0]).toContain("first sheet");
    const glob = planLoad({ source: join(dir, "*.parquet") })[0]!;
    expect(glob).toMatchObject({ kind: "folder" });
    expect(glob.reader).toBe(`read_parquet('${join(dir, "*.parquet")}', union_by_name=true, filename=true)`);
    mkdirSync(join(dir, "nested"));
    writeFileSync(join(dir, "nested", "more.parquet"), "");
    writeFileSync(join(dir, "nested", "legacy.txt"), "a,b\n");
    const folder = planLoad({ source: dir, name: "stuff" });
    expect(folder.map((plan) => plan.stem).sort()).toEqual(["stuff_csv", "stuff_json", "stuff_parquet", "stuff_tsv"]);
    const csvFamily = folder.find((plan) => plan.stem === "stuff_csv")!.reader;
    const forward = dir.replace(/\\/g, "/");
    expect(csvFamily).toBe(`read_csv(['${forward}/**/*.[cC][sS][vV]', '${forward}/**/*.[tT][xX][tT]'], union_by_name=true, filename=true)`);
    expect(folder.find((plan) => plan.stem === "stuff_parquet")!.reader).toBe(`read_parquet('${forward}/**/*.[pP][aA][rR][qQ][uU][eE][tT]', union_by_name=true, filename=true)`);
    expect(folder.find((plan) => plan.stem === "stuff_tsv")!.reader).toContain("delim='\t'");
  });

  it("plans URLs, Google Sheets, databases, and refuses what it cannot read", () => {
    expect(planLoad({ source: "https://example.com/files/Sales.csv?token=abc" })[0]).toMatchObject({ kind: "url", stem: "Sales", source: "https://example.com/files/Sales.csv?token=***", reader: "read_csv('https://example.com/files/Sales.csv?token=abc')" });
    expect(planLoad({ source: "s3://bucket/part-*.parquet" })[0]!.reader).toBe("read_parquet('s3://bucket/part-*.parquet')");
    const sheet = planLoad({ source: "https://docs.google.com/spreadsheets/d/1AbC_d-e/edit#gid=42" })[0]!;
    expect(sheet).toMatchObject({ kind: "gsheet", reader: "read_csv('https://docs.google.com/spreadsheets/d/1AbC_d-e/export?format=csv&gid=42')" });
    expect(sheet.warnings[0]).toContain("CSV export");
    const pg = planLoad({ source: "postgresql://bob:hunter2@db:5432/shop", sheet: "public.orders" })[0]!;
    expect(pg).toMatchObject({ kind: "postgres", source: "postgresql://bob@db:5432/shop", attach: { type: "postgres", connection: "postgresql://bob:hunter2@db:5432/shop", table: "public.orders" } });
    expect(planLoad({ source: "mysql://u:p@h/db" })[0]).toMatchObject({ kind: "mysql", source: "mysql://u@h/db" });
    expect(() => planLoad({ source: "https://example.com/report" })).toThrow(DataFailure);
    expect(() => planLoad({ source: join(freshDir(), "missing.csv") })).toThrow(expect.objectContaining({ error: expect.objectContaining({ code: "source_not_found" }) }));
    const dir = freshDir();
    writeFileSync(join(dir, "notes.foo"), "");
    expect(() => planLoad({ source: join(dir, "notes.foo") })).toThrow(expect.objectContaining({ error: expect.objectContaining({ code: "source_unsupported" }) }));
    expect(planLoad({ source: join(dir, "notes.foo"), kind: "csv" })[0]!.kind).toBe("csv");
  });

  it("names the remote filesystem and workbook extensions the reader needs", () => {
    expect(planLoad({ source: "https://example.com/data.csv" })[0]!.extensions).toEqual(["httpfs"]);
    expect(planLoad({ source: "s3://bucket/data.parquet" })[0]!.extensions).toEqual(["httpfs"]);
    expect(planLoad({ source: "az://container/data.parquet" })[0]!.extensions).toEqual(["azure"]);
    expect(planLoad({ source: "https://example.com/book.xlsx" })[0]!.extensions).toEqual(["httpfs", "excel"]);
    expect(planLoad({ source: "https://docs.google.com/spreadsheets/d/book/edit" })[0]!.extensions).toEqual(["httpfs"]);
    const path = join(freshDir(), "book.xlsx");
    writeFileSync(path, "");
    expect(planLoad({ source: path })[0]!.extensions).toEqual(["excel"]);
  });
});

describe("data_load", () => {
  it("passes required extensions to the engine for load, attachment, and export", async () => {
    const { ctx, database } = context();
    const requirements: unknown[] = [];
    database.onRun = (_sql, options) => { if (options.extensions?.length) requirements.push(options.extensions); return undefined; };
    await loadData(ctx, { source: "https://example.com/data.csv" });
    await loadData(ctx, { source: "https://example.com/book.xlsx" });
    await loadData(ctx, { source: "postgres://db/shop", sheet: "orders" });
    await exportData(ctx, { sql: "SELECT 1", format: "xlsx" });
    expect(requirements).toEqual([["httpfs"], ["httpfs", "excel"], ["postgres"], ["excel"]]);
  });

  it("creates the table, describes it and records the source", async () => {
    const { ctx, database, sheet } = context();
    const dir = freshDir();
    writeFileSync(join(dir, "Orders 2024.csv"), "id,name\n1,one\n");
    const out = await loadData(ctx, { source: join(dir, "Orders 2024.csv") });
    expect(database.calls.filter((call) => call.method === "run").map((call) => call.sql)).toEqual([
      `CREATE OR REPLACE TABLE "orders_2024" AS SELECT * FROM read_csv('${join(dir, "Orders 2024.csv")}')`,
    ]);
    expect(out.tables).toHaveLength(1);
    expect(out.tables[0]).toMatchObject({ name: "orders_2024", rowCount: 3, source: join(dir, "Orders 2024.csv") });
    expect(out.tables[0]!.columns[0]!.sample).toEqual(["1", "2", "3"]);
    expect(sheet.sheet().sources[0]).toMatchObject({ name: "orders_2024", kind: "csv", rowCount: 3 });
    const again = await loadData(ctx, { source: join(dir, "Orders 2024.csv"), replace: false });
    expect(again.tables[0]!.name).toBe("orders_2024_2");
    expect(database.calls.at(-2)!.sql).toMatch(/^CREATE TABLE "orders_2024_2"/);
  });

  it("shortens a 63-character name to fit the suffix that keeps it unique", async () => {
    const { ctx } = context();
    const dir = freshDir();
    writeFileSync(join(dir, "data.csv"), "id\n1\n");
    const long = "t".repeat(63);
    await loadData(ctx, { source: join(dir, "data.csv"), name: long });
    const second = await loadData(ctx, { source: join(dir, "data.csv"), name: long, replace: false });
    const third = await loadData(ctx, { source: join(dir, "data.csv"), name: long, replace: false });
    expect(second.tables[0]!.name).toBe(`${"t".repeat(61)}_2`);
    expect(third.tables[0]!.name).toBe(`${"t".repeat(61)}_3`);
  });

  it("snapshots a database read-only, detaches it even on failure, and never records the password", async () => {
    const { ctx, database, sheet } = context();
    const out = await loadData(ctx, { source: "postgres://bob:hunter2@db/shop" });
    const sqls = database.calls.filter((call) => call.method === "run").map((call) => call.sql!);
    expect(sqls[0]).toMatch(/^ATTACH 'postgres:\/\/bob:hunter2@db\/shop' AS "omb_src_\w+" \(TYPE postgres, READ_ONLY\)$/);
    expect(sqls[1]).toContain("duckdb_tables()");
    expect(sqls[2]).toMatch(/^CREATE OR REPLACE TABLE "orders" AS SELECT \* FROM "omb_src_\w+"\."public"\."orders"$/);
    expect(sqls[3]).toMatch(/^CREATE OR REPLACE TABLE "people" AS/);
    expect(sqls[4]).toMatch(/^DETACH "omb_src_\w+"$/);
    expect(out.tables.map((table) => table.name)).toEqual(["orders", "people"]);
    expect(JSON.stringify(sheet.sheet().sources)).not.toContain("hunter2");
    expect(sheet.sheet().sources[0]).toMatchObject({ kind: "postgres", source: "postgres://bob@db/shop", options: { table: "public.orders" } });

    database.calls.length = 0;
    database.onRun = (sql) => { if (sql.startsWith("CREATE")) throw new DataFailure({ code: "sql_error", message: "Catalog Error: Table with name nope does not exist!" }); return undefined; };
    const refused = await failure(loadData(ctx, { source: "postgres://bob:hunter2@db/shop", sheet: "public.nope", name: "n" }));
    expect(refused.code).toBe("sql_error");
    const after = database.calls.filter((call) => call.method === "run").map((call) => call.sql!);
    expect(after.map((sql) => sql.split(" ")[0])).toEqual(["ATTACH", "CREATE", "DETACH"]);
    expect(after[1]).toMatch(/^CREATE OR REPLACE TABLE "n" AS SELECT \* FROM "omb_src_\w+"\."public"\."nope"$/);
  });
});

describe("data_load confinement", () => {
  function walled() {
    const setup = context();
    const dir = freshDir();
    const work = join(dir, "bot");
    const data = join(dir, "data");
    mkdirSync(work, { recursive: true });
    mkdirSync(data, { recursive: true });
    for (const name of ["messages.db", "people.db", "config.json", "secret.csv"]) writeFileSync(join(data, name), "x");
    setup.database.readRoots = [work];
    return { ...setup, work, data, root: dir };
  }

  it("refuses the data folder's databases and files, home, links and globs out, before touching the database", async () => {
    const { ctx, database, work, data, root } = walled();
    symlinkSync(join(data, "messages.db"), join(work, "inbox.db"));
    symlinkSync(data, join(work, "data-link"));
    mkdirSync(join(homedir(), "Downloads"), { recursive: true });
    writeFileSync(join(homedir(), "Downloads", "export.csv"), "a\n1\n");
    for (const input of [
      { source: join(data, "messages.db"), kind: "sqlite" as const },
      { source: join(data, "people.db") },
      { source: join(data, "config.json") },
      { source: join(data, "secret.csv") },
      { source: join(work, "inbox.db"), kind: "sqlite" as const },
      { source: join(work, "data-link", "secret.csv") },
      { source: join(work, "..", "data", "secret.csv") },
      { source: join(root, "**", "*.csv") },
      { source: join(work, "data-link", "*.csv") },
      { source: data, kind: "folder" as const },
      { source: "~/Downloads/export.csv" },
    ]) {
      expect(await failure(loadData(ctx, input)), input.source).toMatchObject({ code: "invalid_input", message: expect.stringContaining("outside the folders") });
    }
    expect(database.calls.filter((call) => call.method === "run" || call.method === "stage")).toEqual([]);
  });

  it("treats kind url without a real scheme as a local path, through the same check", async () => {
    const { ctx, database, work, data, root } = walled();
    writeFileSync(join(work, "sales.csv"), "id\n1\n");
    for (const source of [join(data, "config.json"), join(data, "*.json"), join(root, "**", "*.json"), "file:///etc/passwd", "~/x.csv"]) {
      expect(await failure(loadData(ctx, { source, kind: "url" })), source).toMatchObject({ code: "invalid_input" });
    }
    expect(database.calls.filter((call) => call.method === "run" || call.method === "stage")).toEqual([]);
    await loadData(ctx, { source: join(work, "sales.csv"), kind: "url" });
    expect(database.calls.map((call) => call.method)).not.toContain("stage");
    expect(planLoad({ source: "HTTPS://example.com/a.csv", kind: "url" })[0]!.kind).toBe("url");
  });

  it("refuses a link/.. that leaves the folders, and hands the plan the real path", async () => {
    const { ctx, database, work, data } = walled();
    mkdirSync(join(data, "bots"));
    symlinkSync(join(data, "bots"), join(work, "l"));
    // Raw strings, as a bot sends them: join() would fold the `..` on paper, which is the bug.
    for (const input of [{ source: `${work}/l/../messages.db`, kind: "sqlite" as const }, { source: `${work}/l/../*.csv`, kind: "csv" as const }, { source: `${work}/l/../messages.db` }]) {
      expect(await failure(loadData(ctx, input)), input.source).toMatchObject({ code: "invalid_input" });
    }
    expect(database.calls.filter((call) => call.method === "run" || call.method === "stage")).toEqual([]);
    symlinkSync(work, join(work, "self"));
    writeFileSync(join(work, "sales.csv"), "id\n1\n");
    await loadData(ctx, { source: join(work, "self", "sales.csv") });
    expect(database.calls.find((call) => call.method === "run")!.sql).toContain(`read_csv('${realpathSync(join(work, "sales.csv"))}')`);
  });

  it("still loads the bot's own CSV directly, and its own sqlite file and URLs through the stage", async () => {
    const { ctx, database, work } = walled();
    writeFileSync(join(work, "sales.csv"), "id\n1\n");
    writeFileSync(join(work, "shop.sqlite"), "x");
    await loadData(ctx, { source: join(work, "sales.csv") });
    expect(database.calls.map((call) => call.method)).not.toContain("stage");
    database.calls.length = 0;
    const own = await loadData(ctx, { source: join(work, "shop.sqlite") });
    expect(own.tables.map((table) => table.name)).toEqual(["orders", "people"]);
    expect(database.calls[1]).toEqual({ method: "stage", target: join(work, "shop.sqlite") });
    // sqlite opens files itself, so the stage reads it from a checked copy.
    expect(database.staged.at(-1)).toEqual({ path: join(work, "shop.sqlite"), extensions: ["sqlite"], copy: true });
    const staged = database.calls.filter((call) => call.method === "run").map((call) => call.sql!);
    expect(staged[0]!.startsWith(`ATTACH '${join(work, "shop.sqlite")}' AS "omb_src_`)).toBe(true);
    expect(staged[0]).toMatch(/\(TYPE sqlite, READ_ONLY\)$/);
    expect(staged.at(-1)).toMatch(/^DETACH /);
    database.calls.length = 0;
    await loadData(ctx, { source: "https://example.com/data.csv" });
    expect(database.calls.map((call) => call.method)).toContain("stage");
    expect(database.calls.find((call) => call.method === "run")!.sql).toBe(`CREATE OR REPLACE TABLE "data" AS SELECT * FROM read_csv('https://example.com/data.csv')`);
  });
});

describe("data_load of a conversation's attachments", () => {
  function attached() {
    const setup = context();
    const dir = freshDir();
    const work = join(dir, "bot");
    const data = join(dir, "data");
    const uploads = join(data, "attachments");
    mkdirSync(work, { recursive: true });
    mkdirSync(uploads, { recursive: true });
    writeFileSync(join(data, "messages.db"), "x");
    for (const name of ["mine.csv", "theirs.csv", "book.xlsx"]) writeFileSync(join(uploads, name), "a\n1\n");
    symlinkSync(join(data, "messages.db"), join(uploads, "link.csv"));
    setup.database.readRoots = [work];
    // This conversation's messages carry mine.csv, book.xlsx and (planted) link.csv; theirs.csv belongs to another bot's chat.
    const carried = [join(uploads, "mine.csv"), join(uploads, "book.xlsx"), join(uploads, "link.csv"), join(data, "messages.db")];
    setup.ctx.attachment = (path) => conversationAttachment(path, { attachmentsDir: uploads, named: carried });
    return { ...setup, uploads, data, work };
  }

  it("loads this conversation's own attachment through the stage, locked to that one file", async () => {
    const { ctx, database, uploads } = attached();
    const out = await loadData(ctx, { source: join(uploads, "mine.csv"), name: "mine" });
    expect(out.tables.map((table) => table.name)).toEqual(["mine"]);
    expect(database.calls.find((call) => call.method === "stage")).toEqual({ method: "stage", target: join(uploads, "mine.csv") });
    expect(database.staged.at(-1)).toEqual({ path: join(uploads, "mine.csv"), extensions: [], file: true });
    expect(database.calls.find((call) => call.method === "run")!.sql).toBe(`CREATE OR REPLACE TABLE "mine" AS SELECT * FROM read_csv('${join(uploads, "mine.csv")}')`);
    await loadData(ctx, { source: join(uploads, "book.xlsx") });
    expect(database.staged.at(-1)).toEqual({ path: join(uploads, "book.xlsx"), extensions: ["excel"], file: true });
  });

  it("refuses another conversation's attachment, the folder, globs, links and paths that walk out", async () => {
    const { ctx, database, uploads, data } = attached();
    for (const input of [
      { source: join(uploads, "theirs.csv") },
      { source: join(uploads, "link.csv") },
      { source: join(uploads, "..", "messages.db"), kind: "sqlite" as const },
      { source: join(data, "messages.db"), kind: "sqlite" as const },
      { source: join(uploads, "mine.csv", "..", "theirs.csv") },
      { source: join(uploads, "*.csv") },
      { source: uploads, kind: "folder" as const },
      { source: "attachments/mine.csv" },
    ]) {
      expect(await failure(loadData(ctx, input)), input.source).toMatchObject({ code: "invalid_input", message: expect.stringContaining("outside the folders") });
    }
    expect(database.calls.filter((call) => call.method === "run" || call.method === "stage")).toEqual([]);
    expect(conversationAttachment(join(uploads, "mine.csv"), { attachmentsDir: uploads, named: [join(data, "mine.csv")] })).toBe(false);
    expect(conversationAttachment("mine.csv", { attachmentsDir: uploads, named: ["mine.csv"] })).toBe(false);
  });
});

describe("data_load of a person's chat upload", () => {
  // As index.ts wires it: the thread's own messages, and the thread's own box-uploads folder.
  function uploads(options: { boxed: boolean }) {
    const setup = context();
    const dir = freshDir();
    const work = join(dir, "bot");
    const data = join(dir, "data");
    const store = join(data, "attachments");
    const ownBox = join(data, "box-uploads", "bot-1", "thread-1");
    const otherBox = join(data, "box-uploads", "bot-1", "thread-2");
    for (const folder of [work, store, ownBox, otherBox]) mkdirSync(folder, { recursive: true });
    for (const name of ["upload.csv", "other-thread.csv"]) writeFileSync(join(store, name), "a\n1\n");
    writeFileSync(join(data, "outside.csv"), "a\n1\n");
    writeFileSync(join(ownBox, "upload.csv"), "a\n1\n");
    writeFileSync(join(otherBox, "other-thread.csv"), "a\n1\n");
    const messages = [
      { role: "user" as const, text: `Load this <attached-file path="${join(store, "upload.csv")}" name="upload.csv" /> please` },
      { role: "user" as const, text: `<attached-file path="${join(data, "outside.csv")}" name="outside.csv" />` },
      // A bot's own words cannot open an upload.
      { role: "bot" as const, text: `<attached-file path="${join(store, "other-thread.csv")}" name="x" />` },
    ];
    setup.database.readRoots = [work];
    setup.ctx.attachment = (path) => conversationAttachment(path, { attachmentsDir: store, named: uploadPathsIn(messages), ...(options.boxed ? { ownFolder: ownBox } : {}) });
    return { ...setup, store, data, ownBox, otherBox };
  }

  it("loads the upload a person's message names, with the box off and on", async () => {
    const off = uploads({ boxed: false });
    expect((await loadData(off.ctx, { source: join(off.store, "upload.csv"), name: "up" })).tables[0]!.name).toBe("up");
    expect(off.database.staged.at(-1)).toMatchObject({ path: join(off.store, "upload.csv"), file: true });
    const on = uploads({ boxed: true });
    expect((await loadData(on.ctx, { source: join(on.ownBox, "upload.csv"), name: "up" })).tables[0]!.name).toBe("up");
    expect(on.database.staged.at(-1)).toMatchObject({ path: join(on.ownBox, "upload.csv"), file: true });
  });

  it("refuses another thread's upload or box folder, a tag naming a path outside attachments, and a bot's own tag", async () => {
    const { ctx, database, store, data, otherBox, ownBox } = uploads({ boxed: true });
    for (const source of [join(store, "other-thread.csv"), join(otherBox, "other-thread.csv"), join(data, "outside.csv"), `${ownBox}/../thread-2/other-thread.csv`, join(ownBox, "*.csv"), ownBox]) {
      expect(await failure(loadData(ctx, { source })), source).toMatchObject({ code: "invalid_input" });
    }
    expect(database.calls.filter((call) => call.method === "run" || call.method === "stage")).toEqual([]);
    expect(uploadPathsIn([{ role: "user", text: '<attached-file path="/a/x&quot;y.csv" name="n" /> <attached-image path="/a/p.png" />' }])).toEqual(["/a/x\"y.csv", "/a/p.png"]);
  });

  it.skipIf(process.platform === "win32")("refuses a FIFO as a source without blocking", async () => {
    const { ctx, database } = context();
    const dir = freshDir();
    database.readRoots = [dir];
    execFileSync("mkfifo", [join(dir, "pipe.db")]);
    execFileSync("mkfifo", [join(dir, "pipe.csv")]);
    const settled = (promise: Promise<unknown>) => Promise.race([failure(promise), new Promise((resolve) => setTimeout(() => resolve("blocked"), 2_000))]);
    expect(await settled(loadData(ctx, { source: join(dir, "pipe.db"), kind: "sqlite" }))).toMatchObject({ code: "source_unsupported" });
    expect(await settled(loadData(ctx, { source: join(dir, "pipe.csv") }))).toMatchObject({ code: "source_unsupported" });
  });
});

describe("data_describe saved results", () => {
  it.each(['"Revenue ""USD"""', ' main . "分析" ', "café"])("routes identifier %j to catalog resolution", async (target) => {
    const { ctx, database } = context();
    database.resolveTable = async (name) => {
      database.calls.push({ method: "resolveTable", target: name });
      return "main.resolved";
    };
    const result = await runDataTool(ctx, "data_describe", { target });
    expect(result.isError).toBeUndefined();
    expect(database.calls.map((call) => call.method)).toEqual(["resolveTable", "describe"]);
    expect(result.structuredContent).toHaveProperty("name");
    expect(result.structuredContent).not.toHaveProperty("sql");
  });

  it("reads the latest saved SQL after a person edits it, without rerunning queries", async () => {
    const { ctx, database, sheet } = context();
    await showCard(ctx, { kind: "table", sql: "SELECT 1", title: "First" });
    await showCard(ctx, { kind: "table", sql: "SELECT 2", title: "Second" });
    sheet.card("c_2")!.updatedAt = "2020-01-01T00:00:00.000Z";
    await showCard({ ...ctx, by: "person", connection: "panel" }, { id: "c_1", sql: "SELECT 3 AS edited", live: true });
    database.tables.set("Order Details", { columns: [], rows: [[1], [2], [3]] });
    database.calls.length = 0;
    const read = await runDataTool(ctx, "data_describe", {});
    expect(read.structuredContent).toMatchObject({
      card: { id: "c_1", title: "First", kind: "table", sql: "SELECT 3 AS edited", by: "person", status: "ready" },
      cards: [{ id: "c_1" }, { id: "c_2" }], tables: [{ name: "Order Details", sqlName: '"Order Details"', rowCount: 3 }],
      truncated: false, omitted: [],
    });
    expect(database.calls).toEqual([{ method: "listTables" }]);
    const explicit = await runDataTool(ctx, "data_describe", { id: "c_2" });
    expect(explicit.structuredContent).toMatchObject({ card: { id: "c_2", sql: "SELECT 2" } });
  });

  it("reads the original chart or raw Vega-Lite spec needed for an edit", async () => {
    const { ctx } = context();
    const chart = { type: "bar" as const, x: "region" };
    await showCard(ctx, { kind: "chart", sql: "SELECT region FROM orders", chart });
    const simple = (await runDataTool(ctx, "data_describe", { id: "c_1" })).structuredContent!.card;
    expect(simple).toMatchObject({ kind: "chart", sql: "SELECT region FROM orders", chart });
    expect(simple).not.toHaveProperty("vegaLite");
    await showCard(ctx, { kind: "chart", sql: "SELECT 2", vegaLite: { mark: "line" } });
    const raw = (await runDataTool(ctx, "data_describe", { id: "c_2" })).structuredContent!.card;
    expect(raw).toMatchObject({ kind: "chart", vegaLite: { mark: "line", validated: true } });
    expect(raw).not.toHaveProperty("chart");
  });

  it("keeps saved-state output byte bounded and never returns partial SQL or source credentials", async () => {
    const { ctx, sheet, database } = context();
    const sql = `SELECT '${"private-long-value".repeat(3000)}'`;
    await sheet.addCard({ kind: "chart", title: "Large", sql, vegaLite: { description: "x".repeat(20_000) }, by: "person" });
    for (let index = 0; index < 100; index++) sheet.recordSource({ name: `table_${index}_${"x".repeat(180)}`, kind: "postgres", source: "postgres://user:source-secret@host/db", rowCount: 1, columns: [], loadedAt: "2026-01-01" });
    const result = await runDataTool(ctx, "data_describe", { id: "c_1" });
    expect(result.isError).toBeUndefined();
    expect(result.structuredContent).toMatchObject({ truncated: true, omitted: ["sql", "vegaLite"] });
    expect(result.structuredContent!.card).not.toHaveProperty("sql");
    expect(Buffer.byteLength(result.content[0]!.text)).toBeLessThanOrEqual(DATA_LIMITS.describeBytesMax);
    expect(result.content[0]!.text).not.toContain("source-secret");
    expect(database.calls).toEqual([{ method: "listTables" }]);
  });

  it("lists each of the database's tables once, even after a quoted CREATE OR REPLACE of a loaded one", async () => {
    const { ctx, database, sheet } = context();
    database.tables.set("orders", { columns: [{ name: "id", type: "INTEGER" }], rows: [[1], [2], [3]] });
    await runSql(ctx, { sql: 'CREATE OR REPLACE TABLE "orders" AS SELECT 1 AS id' });
    await runSql(ctx, { sql: 'CREATE TABLE "Order Details" AS SELECT 1 AS id' });
    const read = await runDataTool(ctx, "data_describe", {});
    expect(read.structuredContent!.tables).toEqual([{ name: "orders", rowCount: 3 }, { name: "Order Details", sqlName: '"Order Details"', rowCount: 3 }]);
    expect(sheet.sheet()).not.toHaveProperty("tables");
  });

  it("handles empty state and refuses unknown or conflicting targets without leaking input", async () => {
    const { ctx, database } = context();
    expect((await runDataTool(ctx, "data_describe", {})).structuredContent).toMatchObject({ card: null, cards: [], tables: [] });
    expect((await runDataTool(ctx, "data_describe", { id: "c_999" })).structuredContent).toMatchObject({ code: "card_not_found" });
    const conflicting = await runDataTool(ctx, "data_describe", { id: "c_1", target: "SELECT 'secret-target'" });
    expect(conflicting.structuredContent).toMatchObject({ code: "invalid_input" });
    expect(conflicting.content[0]!.text).not.toContain("secret-target");
    expect(database.calls).toEqual([{ method: "listTables" }]);
  });
});

describe("data_sql", () => {
  it("materialises a SELECT into omb_results.q_<n> and returns bounded rows", async () => {
    const { ctx, database } = context();
    database.next = { rows: [[1, "a"], [2, "b"], [3, "c"], [4, "d"], [5, "e"]], rowCount: 5 };
    const out = await runSql(ctx, { sql: "SELECT * FROM t", limit: 2 });
    expect(database.calls.find((call) => call.method === "materialise")).toMatchObject({ sql: "SELECT * FROM t", name: "q_1", connection: "bot" });
    expect(database.calls.at(-1)).toMatchObject({ method: "run", sql: "SELECT * FROM omb_results.q_1 LIMIT 3", maxRows: 3 });
    expect(out).toMatchObject({ table: "omb_results.q_1", rowCount: 5, rows: [[1, "a"], [2, "b"]], truncated: true });
    const named = await runSql(ctx, { sql: "SELECT 1", name: "My Totals" });
    expect(named.table).toBe("omb_results.my_totals");
  });

  it("bounds by bytes as well as rows", async () => {
    const { ctx, database } = context();
    const rows = Array.from({ length: 50 }, (_, i) => [i, "z".repeat(1500)]);
    database.next = { rows, rowCount: 50 };
    const out = await runSql(ctx, { sql: "SELECT * FROM wide", limit: 50 });
    expect(out.truncated).toBe(true);
    expect(out.rows.length).toBeLessThan(50);
    expect(JSON.stringify(out.rows).length).toBeLessThanOrEqual(DATA_LIMITS.sqlBytesMax);
  });

  it("runs CREATE … AS and metadata statements directly", async () => {
    const { ctx, database } = context();
    const created = await runSql(ctx, { sql: "CREATE OR REPLACE TABLE paid AS SELECT * FROM orders WHERE paid" });
    expect(database.calls.map((call) => call.method)).toEqual(["run", "describe"]);
    expect(database.calls[1]!.target).toBe("paid");
    expect(created).toMatchObject({ table: "paid", rows: [], truncated: false, rowCount: 3 });
    database.calls.length = 0;
    const described = await runSql(ctx, { sql: "DESCRIBE orders" });
    expect(database.calls.map((call) => call.method)).toEqual(["run"]);
    expect(described.table).toBeNull();
    expect(described.rows).toHaveLength(3);
  });

  it("refuses writes and passes DuckDB's own text through with the line and a hint", async () => {
    const { ctx, database } = context();
    const refused = await runDataTool(ctx, "data_sql", { sql: "DELETE FROM orders" });
    expect(refused.isError).toBe(true);
    expect(refused.structuredContent).toMatchObject({ code: "write_refused", message: "DELETE is not allowed here.", sql: "DELETE FROM orders" });
    expect(refused.content[0]!.text).toContain("write_refused");
    expect(database.calls).toEqual([]);

    database.failNext = new Error('Binder Error: Referenced column "amount" not found in FROM clause!\nLINE 1: SELECT amount FROM orders\n               ^');
    const bound = await runDataTool(ctx, "data_sql", { sql: "SELECT amount FROM orders" });
    expect(bound.structuredContent).toMatchObject({ code: "sql_error", line: 1, sql: "SELECT amount FROM orders" });
    expect((bound.structuredContent as { hint: string }).hint).toMatch(/Check column names with data_describe\.|^Use only these columns\. orders: /u);
    expect((bound.structuredContent as { message: string }).message).toMatch(/^Binder Error: Referenced column/);

    const two = await runDataTool(ctx, "data_sql", { sql: "SELECT 1; DROP TABLE orders" });
    expect(two.structuredContent).toMatchObject({ code: "invalid_input" });
  });

  it("names the real columns and tables when a statement guesses, and DuckDB's date functions for SQLite ones", async () => {
    const { ctx, database } = context();
    database.tables.set("ci_patient_feedback", { columns: [{ name: "score", type: "INTEGER" }, { name: "channel", type: "VARCHAR" }], rows: [[8, "SMS"]] });
    database.failNext = new Error('Binder Error: Referenced column "feedback_score" not found in FROM clause!');
    const column = await runDataTool(ctx, "data_sql", { sql: "SELECT avg(feedback_score) FROM ci_patient_feedback" });
    expect(column.structuredContent).toMatchObject({ code: "sql_error", hint: "Use only these columns. ci_patient_feedback: score, channel" });

    database.failNext = new Error("Catalog Error: Table with name ci_feedback does not exist!");
    const table = await runDataTool(ctx, "data_sql", { sql: "SELECT * FROM ci_feedback" });
    expect((table.structuredContent as { hint: string }).hint).toBe("Loaded tables: ci_patient_feedback. data_load adds another.");

    database.failNext = new Error("Catalog Error: Scalar Function with name julianday does not exist!");
    const sqlite = await runDataTool(ctx, "data_sql", { sql: "SELECT avg(julianday(a) - julianday(b)) FROM ci_patient_feedback" });
    expect((sqlite.structuredContent as { hint: string }).hint).toContain("date_diff('minute'");
  });

  it("reports a cancelled statement as cancelled", async () => {
    const abort = new AbortController();
    const { ctx, database } = context({ signal: abort.signal });
    database.delayMs = 50;
    const pending = runDataTool(ctx, "data_sql", { sql: "SELECT * FROM slow" });
    abort.abort();
    expect((await pending).structuredContent).toMatchObject({ code: "cancelled" });
    expect(toDataError(new Error("INTERRUPT Error: Interrupted!"), "SELECT 1")).toMatchObject({ code: "cancelled", sql: "SELECT 1" });
    expect(toDataError(new Error("Query timed out after 60s"))).toMatchObject({ code: "timeout", retryable: true });
  });
});

describe("data_show", () => {
  it("adds a table card that runs, then is ready with its result table", async () => {
    const { ctx, database, sheet } = context();
    database.next = { rowCount: 12 };
    const out = await showCard(ctx, { kind: "table", sql: "SELECT * FROM orders", title: "Orders" });
    expect(out).toMatchObject({ id: "c_1", rowCount: 12, sheet: [{ id: "c_1", title: "Orders", kind: "table" }], warnings: [] });
    const card = sheet.card("c_1")!;
    expect(card).toMatchObject({ status: "ready", result: "c_1", rowCount: 12, truncated: false, by: "bot", sql: "SELECT * FROM orders" });
    expect(card.columns).toHaveLength(2);
    expect(database.calls.find((call) => call.method === "materialise")).toMatchObject({ sql: `SELECT * FROM (SELECT * FROM orders) LIMIT ${DATA_LIMITS.showTableRowsMax}`, name: "c_1" });
  });

  it("shows a query typed with a trailing semicolon or line comment", async () => {
    const { ctx, database } = context();
    await showCard(ctx, { kind: "table", sql: "SELECT * FROM orders; -- all", title: "Orders" });
    expect(database.calls.find((call) => call.method === "materialise")!.sql).toBe(`SELECT * FROM (SELECT * FROM orders) LIMIT ${DATA_LIMITS.showTableRowsMax}`);
    await showCard(ctx, { kind: "table", sql: "SELECT * FROM orders -- all", title: "Orders" });
    expect(database.calls.filter((call) => call.method === "materialise").at(-1)!.sql).toBe(`SELECT * FROM (SELECT * FROM orders -- all\n) LIMIT ${DATA_LIMITS.showTableRowsMax}`);
  });

  it("points a card at a loaded table through resolveTable", async () => {
    const { ctx, database, sheet } = context();
    database.tables.set("Orders", { columns: [{ name: "id", type: "INTEGER" }], rows: [[1]] });
    await showCard(ctx, { kind: "table", table: "orders" });
    expect(sheet.card("c_1")).toMatchObject({ title: "orders", sql: 'SELECT * FROM "Orders"' });
    expect(await failure(showCard(ctx, { kind: "table", table: "nothing" }))).toMatchObject({ code: "table_not_found", candidates: ["Orders"] });
  });

  it("updates an existing card in place and keeps the last good result when the new query fails", async () => {
    const { ctx, database, sheet } = context();
    await showCard(ctx, { kind: "table", sql: "SELECT 1", title: "First" });
    await showCard(ctx, { kind: "table", sql: "SELECT 2", title: "Second" });
    database.next = { rowCount: 7 };
    const out = await showCard(ctx, { id: "c_1", kind: "table", sql: "SELECT 1 WHERE true" });
    expect(out.id).toBe("c_1");
    expect(sheet.cards().map((card) => card.id)).toEqual(["c_1", "c_2"]);
    expect(sheet.card("c_1")).toMatchObject({ title: "First", sql: "SELECT 1 WHERE true", rowCount: 7, status: "ready" });
    const goodResult = sheet.card("c_1")!.result;

    database.failNext = new Error("Parser Error: syntax error at or near \"FORM\"");
    const failed = await failure(showCard(ctx, { id: "c_1", kind: "table", sql: "SELECT 1 FORM t" }));
    expect(failed).toMatchObject({ code: "sql_error", sql: "SELECT 1 FORM t" });
    expect(sheet.card("c_1")).toMatchObject({ status: "ready", result: goodResult, rowCount: 7, sql: "SELECT 1 WHERE true" });
    expect(sheet.card("c_1")?.error).toBeUndefined();
    expect(await failure(showCard(ctx, { id: "c_9", kind: "table", sql: "SELECT 1" }))).toMatchObject({ code: "card_not_found" });
  });

  it("drops a replaced or abandoned result on the caller's connection, never behind the bot's", async () => {
    const { ctx, database } = context({ by: "person", connection: "panel" });
    await showCard(ctx, { kind: "table", sql: "SELECT 1" });
    await showCard(ctx, { id: "c_1", kind: "table", sql: "SELECT 2", live: true });
    database.failNext = new Error("Parser Error: syntax error at or near \"FORM\"");
    await failure(showCard(ctx, { id: "c_1", kind: "table", sql: "SELECT 3 FORM t", live: true }));
    const drops = database.calls.filter((call) => call.method === "dropResult");
    expect(drops.map((call) => call.connection)).toEqual(["panel", "panel"]);
    expect(drops[0]!.name).toBe("c_1");
    expect(drops[1]!.name).toMatch(/^c_1_/);
  });

  it("publishes only the latest live edit even when older materialisation ignores cancellation", async () => {
    const { ctx, database, sheet } = context({ by: "person", connection: "panel" });
    await showCard(ctx, { kind: "table", sql: "SELECT 1" });
    const original = database.materialise.bind(database);
    const started = deferred();
    const release = deferred();
    let oldSignal: AbortSignal | undefined;
    database.materialise = async (sql, name, options) => {
      if (sql.includes("SELECT 2")) {
        oldSignal = options.signal;
        started.resolve();
        await release.promise;
        database.next = { rows: [[2]] };
        return original(sql, name, { ...options, signal: undefined });
      }
      database.next = { rows: [[3]] };
      return original(sql, name, options);
    };
    const stale = failure(showCard(ctx, { id: "c_1", kind: "table", sql: "SELECT 2", live: true }));
    await started.promise;
    expect(sheet.card("c_1")).toMatchObject({ sql: "SELECT 1", result: "c_1", status: "ready" });
    await showCard(ctx, { id: "c_1", kind: "table", sql: "SELECT 3", live: true });
    const latest = sheet.card("c_1")!;
    expect(oldSignal?.aborted).toBe(true);
    expect(latest).toMatchObject({ sql: "SELECT 3", status: "ready" });
    release.resolve();
    expect(await stale).toMatchObject({ code: "cancelled" });
    expect(sheet.card("c_1")).toBe(latest);
    expect([...database.results.keys()]).toEqual([latest.result]);
    expect(database.results.get(latest.result!)!.rows).toEqual([[3]]);
  });

  it("an empty live edit cancels the prior query without changing the last good card", async () => {
    const { ctx, database, sheet } = context({ by: "person", connection: "panel" });
    await showCard(ctx, { kind: "table", sql: "SELECT 1" });
    const good = sheet.card("c_1");
    database.delayMs = 30;
    const previous = failure(showCard(ctx, { id: "c_1", kind: "table", sql: "SELECT 2", live: true }));
    expect(await failure(showCard(ctx, { id: "c_1", kind: "table", sql: "", live: true }))).toMatchObject({ code: "invalid_input" });
    expect(await previous).toMatchObject({ code: "cancelled" });
    expect(sheet.card("c_1")).toBe(good);
    expect([...database.results.keys()]).toEqual(["c_1"]);
  });

  it("restores the last good status when a live draft supersedes a non-live rerun", async () => {
    const { ctx, database, sheet } = context({ by: "person", connection: "panel" });
    await showCard(ctx, { kind: "table", sql: "SELECT 1" });
    const good = sheet.card("c_1")!;
    database.delayMs = 30;
    const previous = failure(showCard(ctx, { id: "c_1", kind: "table", sql: "SELECT 2" }));
    expect(sheet.card("c_1")?.status).toBe("running");
    expect(await failure(showCard({ ...ctx, by: "person" }, { id: "c_1", kind: "table", sql: "", live: true }))).toMatchObject({ code: "invalid_input" });
    expect(await previous).toMatchObject({ code: "cancelled" });
    expect(sheet.card("c_1")).toMatchObject({ status: "ready", sql: good.sql, result: good.result, by: good.by });
    expect(sheet.card("c_1")?.error).toBeUndefined();
    expect([...database.results.keys()]).toEqual([good.result]);
  });

  it("keeps the last good chart when validation fails after a replacement table was built", async () => {
    const { ctx, database, sheet } = context({ by: "person", connection: "panel" });
    const chart = { type: "scatter" as const, x: "id", y: "name" };
    await showCard(ctx, { kind: "chart", sql: "SELECT * FROM orders", chart });
    const good = sheet.card("c_1")!;
    const rows = database.results.get(good.result!)!.rows;
    database.next = { rowCount: DATA_LIMITS.chartMaxMarks + 1, rows: [["oversized"]] };
    const failed = await failure(showCard(ctx, { id: "c_1", kind: "chart", sql: "SELECT * FROM too_many", chart, live: true }));
    expect(failed).toMatchObject({ code: "output_too_large" });
    expect(sheet.card("c_1")).toBe(good);
    expect(database.results.get(good.result!)!.rows).toBe(rows);
    expect([...database.results.keys()]).toEqual([good.result]);
  });

  it("compiles a chart spec, materialises the reduction and records it on the card", async () => {
    const { ctx, database, sheet } = context();
    database.next = { columns: [{ name: "region", type: "VARCHAR" }, { name: "n", type: "BIGINT" }], rows: [["eu", 3], ["us", 5]], rowCount: 2 };
    const out = await showCard(ctx, { kind: "chart", sql: "SELECT * FROM orders", chart: { type: "bar", x: "region" } });
    expect(out.reduction).toEqual({ method: "group", inputRows: 1234, outputRows: 2 });
    const card = sheet.card("c_1")!;
    expect(card).toMatchObject({ kind: "chart", title: "bar of count by region", status: "ready", result: "c_1", chart: { type: "bar", x: "region" }, vegaLite: { mark: "bar", columns: ["region", "n"] } });
    const materialised = database.calls.find((call) => call.method === "materialise")!;
    expect(materialised.sql).toBe("SELECT region, count(*) AS n FROM (SELECT * FROM orders) GROUP BY ALL");
    expect(database.calls.some((call) => call.sql === "SELECT * FROM (SELECT * FROM orders) LIMIT 0")).toBe(true);
    database.onRun = (sql) => (sql.startsWith("SELECT count(*)") ? { columns: [{ name: "n", type: "BIGINT" }], rows: [[3]], rowCount: 1, truncated: false, elapsedMs: 1 } : undefined);
    const whole = await showCard(ctx, { kind: "chart", sql: "SELECT * FROM small", chart: { type: "scatter", x: "a", y: "b" } });
    expect(whole.reduction).toEqual({ method: "none", inputRows: 3, outputRows: 3 });
  });

  it("updates existing SQL while inheriting chart settings, or switches kind explicitly", async () => {
    const { ctx, sheet } = context();
    const chart = { type: "bar" as const, x: "region" };
    await showCard(ctx, { kind: "chart", sql: "SELECT region FROM orders", chart, title: "Regions" });
    const updated = await runDataTool(ctx, "data_show", { id: "c_1", sql: "SELECT region FROM orders WHERE paid" });
    expect(updated.isError).toBeUndefined();
    expect(sheet.card("c_1")).toMatchObject({ kind: "chart", title: "Regions", sql: "SELECT region FROM orders WHERE paid", chart, status: "ready" });
    expect(sheet.cards()).toHaveLength(1);
    await runDataTool(ctx, "data_show", { id: "c_1", kind: "table", sql: "SELECT 1" });
    expect(sheet.card("c_1")).toMatchObject({ kind: "table", sql: "SELECT 1", status: "ready" });
    expect(sheet.card("c_1")?.chart).toBeUndefined();
    expect(sheet.card("c_1")?.vegaLite).toBeUndefined();
    await runDataTool(ctx, "data_show", { id: "c_1", kind: "chart", sql: "SELECT region FROM orders", chart });
    expect(sheet.card("c_1")).toMatchObject({ kind: "chart", chart });
  });

  it("inherits raw Vega-Lite and preserves the ready chart when a bot edit fails", async () => {
    const { ctx, database, sheet } = context();
    await showCard(ctx, { kind: "chart", sql: "SELECT 1", vegaLite: { mark: "line" } });
    await runDataTool(ctx, "data_show", { id: "c_1", sql: "SELECT 2" });
    const good = sheet.card("c_1");
    expect(good).toMatchObject({ kind: "chart", sql: "SELECT 2", vegaLite: { mark: "line" }, status: "ready" });
    database.failNext = new Error("Parser Error: invalid edited SQL");
    expect((await runDataTool(ctx, "data_show", { id: "c_1", sql: "SELECT broken" })).isError).toBe(true);
    expect(sheet.card("c_1")).toBe(good);
    expect((await runDataTool(ctx, "data_show", { id: "c_1", sql: "SELECT 3", chart: { type: "bar", x: "region" }, vegaLite: { mark: "line" } })).isError).toBe(true);
    expect(sheet.card("c_1")).toBe(good);
  });

  it("refuses a chart over the mark cap with the aggregate hint, and leaves the card failed", async () => {
    const { ctx, database, sheet } = context();
    database.next = { rowCount: DATA_LIMITS.chartMaxMarks + 1 };
    const error = await failure(showCard(ctx, { kind: "chart", sql: "SELECT * FROM big", chart: { type: "scatter", x: "a", y: "b" } }));
    expect(error).toMatchObject({ code: "output_too_large" });
    expect(error.hint).toContain("Aggregate or filter in SQL");
    expect(sheet.card("c_1")).toMatchObject({ status: "failed", error: { code: "output_too_large" } });
  });

  it("validates a raw Vega-Lite spec and binds bounded rows", async () => {
    const { ctx, database, sheet } = context();
    const out = await showCard(ctx, { kind: "chart", sql: "SELECT a, b FROM t", vegaLite: { mark: "line" }, limit: 100 });
    expect(out.reduction).toEqual({ method: "none", inputRows: 1234, outputRows: 3 });
    expect(sheet.card("c_1")!.vegaLite).toEqual({ mark: "line", validated: true });
    expect(database.calls.find((call) => call.method === "materialise")!.sql).toBe("SELECT * FROM (SELECT a, b FROM t) LIMIT 101");
    expect(await failure(showCard(ctx, { kind: "chart", sql: "SELECT 1", vegaLite: { nope: true } }))).toMatchObject({ code: "spec_invalid" });
  });

  it("refuses contradictory inputs before touching the database", async () => {
    const { ctx, database } = context();
    expect(await failure(showCard(ctx, { sql: "SELECT 1" }))).toMatchObject({ code: "invalid_input" });
    expect(await failure(showCard(ctx, { kind: "table", sql: "SELECT 1", table: "t" }))).toMatchObject({ code: "invalid_input" });
    expect(await failure(showCard(ctx, { kind: "chart", sql: "SELECT 1" }))).toMatchObject({ code: "invalid_input" });
    expect(await failure(showCard(ctx, { kind: "chart", sql: "SELECT 1", chart: { type: "bar", x: "a" }, vegaLite: { mark: "bar" } }))).toMatchObject({ code: "invalid_input" });
    expect(await failure(showCard(ctx, { kind: "table", sql: "DROP TABLE t" }))).toMatchObject({ code: "write_refused" });
    expect(await failure(showCard(ctx, { kind: "table", sql: "DROP TABLE t" }))).toMatchObject({ message: "DROP is not allowed here." });
    expect(await failure(showCard(ctx, { kind: "table", sql: "SELEC clinic FROM t" }))).toMatchObject({ code: "write_refused", message: expect.stringMatching(/^SELEC is not a statement Data can run\. Check the spelling/) });
    expect(await failure(showCard(ctx, { kind: "table", sql: "CREATE TABLE x AS SELECT 1" }))).toMatchObject({ code: "write_refused" });
    expect(database.calls).toEqual([]);
  });
});

describe("data_export", () => {
  it.each(["png", "svg"] as const)("keeps both concurrent %s exports instead of overwriting one", async (format) => {
    const { ctx } = context();
    await showCard(ctx, { kind: "chart", sql: "SELECT a FROM t", chart: { type: "pie", x: "a" }, title: "Share" });
    const entered = deferred();
    const finish = deferred();
    let count = 0;
    const render = async () => {
      const n = ++count;
      if (n === 2) entered.resolve();
      await finish.promise;
      return `image ${n}`;
    };
    ctx.renderer = { svg: render, png: async () => Buffer.from(await render()) };
    const first = exportData(ctx, { id: "c_1", format });
    const second = exportData(ctx, { id: "c_1", format });
    await entered.promise;
    finish.resolve();
    const [a, b] = await Promise.all([first, second]);
    expect(readFileSync(a.path, "utf8")).toBe("image 1");
    expect(readFileSync(b.path, "utf8")).toBe("image 2");
    expect(a.path).not.toBe(b.path);
  });

  it("reserves distinct CSV destinations before either database copy finishes", async () => {
    const { ctx, database } = context();
    const original = database.run.bind(database);
    const entered = deferred();
    const finish = deferred();
    let count = 0;
    database.run = async (sql, options) => {
      if (sql.startsWith("COPY ")) {
        if (++count === 2) entered.resolve();
        await finish.promise;
      }
      return original(sql, options);
    };
    const first = exportData(ctx, { sql: "SELECT 1", format: "csv" });
    const second = exportData(ctx, { sql: "SELECT 2", format: "csv" });
    await entered.promise;
    finish.resolve();
    const [a, b] = await Promise.all([first, second]);
    expect(a.path).not.toBe(b.path);
    expect(existsSync(a.path)).toBe(true);
    expect(existsSync(b.path)).toBe(true);
  });

  it("recognizes a pending export through another allowed directory alias", async () => {
    const { ctx, dir } = context();
    await showCard(ctx, { kind: "chart", sql: "SELECT a FROM t", chart: { type: "pie", x: "a" } });
    symlinkSync(join(dir, "work"), join(dir, "work-alias"), "junction");
    ctx.exportRoots = () => [join(dir, "work"), join(dir, "work-alias")];
    const entered = deferred();
    const finish = deferred();
    let count = 0;
    ctx.renderer.svg = async () => {
      const n = ++count;
      if (n === 2) entered.resolve();
      await finish.promise;
      return `image ${n}`;
    };
    const first = exportData(ctx, { id: "c_1", format: "svg", path: join(dir, "work", "same.svg") });
    const second = exportData(ctx, { id: "c_1", format: "svg", path: join(dir, "work-alias", "same.svg") });
    await entered.promise;
    finish.resolve();
    const [a, b] = await Promise.all([first, second]);
    expect(readFileSync(a.path, "utf8")).toBe("image 1");
    expect(readFileSync(b.path, "utf8")).toBe("image 2");
  });

  it("releases a destination when rendering fails before creating its file", async () => {
    const { ctx, dir } = context();
    await showCard(ctx, { kind: "chart", sql: "SELECT a FROM t", chart: { type: "pie", x: "a" }, title: "Share" });
    const render = ctx.renderer.png;
    ctx.renderer.png = async () => { throw new Error("renderer failed"); };
    await expect(exportData(ctx, { id: "c_1", format: "png" })).rejects.toThrow("renderer failed");
    ctx.renderer.png = render;
    const next = await exportData(ctx, { id: "c_1", format: "png" });
    expect(next.path).toBe(join(dir, "work", "share.png"));
  });

  it("writes csv with COPY TO under the first allowed folder and numbers a repeat", async () => {
    const { ctx, database, dir } = context();
    await showCard(ctx, { kind: "table", sql: "SELECT * FROM orders", title: "Paid orders" });
    const out = await exportData(ctx, { id: "c_1", format: "csv" });
    expect(out.path).toBe(join(dir, "work", "paid_orders.csv"));
    expect(out).toMatchObject({ bytes: readFileSync(out.path).length, rowCount: 2 });
    expect(database.calls.at(-1)!.sql).toBe(`COPY (SELECT * FROM omb_results."c_1") TO '${out.path}' (FORMAT csv, HEADER true)`);
    const again = await exportData(ctx, { id: "c_1", format: "csv" });
    expect(again.path).toBe(join(dir, "work", "paid_orders-2.csv"));
    const parquet = await exportData(ctx, { sql: "SELECT 1 AS one", format: "parquet", path: "out/one" });
    expect(parquet.path).toBe(join(dir, "work", "out", "one.parquet"));
    expect(database.calls.at(-1)!.sql).toBe(`COPY (SELECT * FROM (SELECT 1 AS one)) TO '${parquet.path}' (FORMAT parquet)`);
    const xlsx = await exportData(ctx, { sql: "SELECT 1", format: "xlsx", path: join(dir, "Downloads") });
    expect(xlsx.path).toBe(join(dir, "Downloads", "query.xlsx"));
    expect(database.calls.at(-1)!.sql).toContain("(FORMAT xlsx, HEADER true)");
  });

  it("confines paths to the allowed folders, following symlinks", async () => {
    const { ctx, dir } = context();
    const outside = join(dir, "elsewhere");
    mkdirSync(outside);
    expect(await failure(exportData(ctx, { sql: "SELECT 1", format: "csv", path: join(outside, "x.csv") }))).toMatchObject({ code: "invalid_input", hint: expect.stringContaining(join(dir, "work")) });
    expect(await failure(exportData(ctx, { sql: "SELECT 1", format: "csv", path: "../elsewhere/x.csv" }))).toMatchObject({ code: "invalid_input" });
    symlinkSync(outside, join(dir, "work", "link"));
    expect(await failure(exportData(ctx, { sql: "SELECT 1", format: "csv", path: "link/x.csv" }))).toMatchObject({ code: "invalid_input" });
    expect(existsSync(join(outside, "x.csv"))).toBe(false);
    expect(() => resolveExportPath([], undefined, "q", "csv")).toThrow(DataFailure);
    expect(() => resolveExportPath(["relative/root"], undefined, "q", "csv")).toThrow(DataFailure);
  });

  it("renders png and svg for a chart card only", async () => {
    const { ctx, dir, rendered } = context();
    await showCard(ctx, { kind: "table", sql: "SELECT 1", title: "T" });
    await showCard(ctx, { kind: "chart", sql: "SELECT a FROM t", chart: { type: "pie", x: "a" }, title: "Share" });
    expect(await failure(exportData(ctx, { id: "c_1", format: "png" }))).toMatchObject({ code: "invalid_input" });
    expect(await failure(exportData(ctx, { table: "t", format: "svg" }))).toMatchObject({ code: "invalid_input" });
    const png = await exportData(ctx, { id: "c_2", format: "png" });
    expect(png.path).toBe(join(dir, "work", "share.png"));
    expect(readFileSync(png.path, "utf8")).toBe("png:3");
    const svg = await exportData(ctx, { id: "c_2", format: "svg", path: "~/../../../../etc/x.svg" }).catch((error: DataFailure) => error.error);
    expect(svg).toMatchObject({ code: "invalid_input" });
    expect(rendered).toEqual(["png"]);
    expect(await failure(exportData(ctx, { id: "c_7", format: "csv" }))).toMatchObject({ code: "card_not_found" });
    expect(await failure(exportData(ctx, { format: "csv" }))).toMatchObject({ code: "invalid_input" });
  });
});

describe("runDataTool", () => {
  it("answers bad arguments and unknown tools as invalid_input results, and good calls with structured content", async () => {
    const { ctx } = context();
    const unknown = await runDataTool(ctx, "data_nope", {});
    expect(unknown).toMatchObject({ isError: true, structuredContent: { code: "invalid_input" } });
    const bad = await runDataTool(ctx, "data_sql", { sql: 5 });
    expect((bad.structuredContent as { message: string }).message).toContain("sql");
    const good = await runDataTool(ctx, "data_describe", { target: "SELECT 1 AS x" });
    expect(good.isError).toBeUndefined();
    expect(good.structuredContent).toMatchObject({ sql: "SELECT 1 AS x", rowCount: 3 });
    expect(JSON.parse(good.content[0]!.text)).toEqual(good.structuredContent);
    const described = await runDataTool(ctx, "data_describe", { target: "DROP TABLE t" });
    expect(described.structuredContent).toMatchObject({ code: "write_refused" });
  });
});

describe("a clinic server's database loads (E§2.4, merge E1, Q5)", () => {
  const objects = [{ schema: "dbo", name: "ci_patients", kind: "view" as const }, { schema: "dbo", name: "ci_visits", kind: "view" as const }];
  const governed = (tier: string) => {
    const asked: Array<{ snapshotMaxRows?: number; maxRows?: number }> = [];
    const source: SqlServerSource = {
      objects: async () => objects,
      snapshot: async (_name, chosen, options) => {
        asked.push({ ...(options.snapshotMaxRows === undefined ? {} : { snapshotMaxRows: options.snapshotMaxRows }), ...(options.maxRows === undefined ? {} : { maxRows: options.maxRows }) });
        return { tier, cleanup: () => {}, tables: chosen.map((object, index) => ({ object, file: `/tmp/snap/${index}.ndjson`, rowCount: 5, truncated: false, columns: [{ name: "id", type: "int" }] })) };
      },
    };
    return { source, asked };
  };
  function clinicContext(tier = "general", on = true) {
    const loads: unknown[] = [];
    const clinic: DataClinicLoad = { on, loaded: (load) => { loads.push(load); } };
    const sql = governed(tier);
    const setup = context({ clinic, sqlServer: sql.source });
    const stored = () => JSON.parse(readFileSync(join(setup.dir, "sheet", "sheet.json"), "utf8"));
    return { ...setup, loads, stored, asked: sql.asked };
  }

  it("E21: refuses a typed DSN, a kind override and a sqlite file in main's words; a governed sqlserver:// goes through; elsewhere they load as before", async () => {
    const { ctx, database } = clinicContext();
    const sqlite = join(freshDir(), "shop.sqlite");
    writeFileSync(sqlite, "x");
    for (const input of [{ source: "mysql://u:p@db/shop" }, { source: "postgres://u:p@db/shop" }, { source: "host=db user=u", kind: "postgres" as const }, { source: sqlite }]) {
      const refused = await failure(loadData(ctx, input));
      expect([refused.code, refused.message], input.source).toEqual(["not_granted", "On this clinic server, database data comes only from SQL Server connections an admin saved on this server and granted this bot: use data_load with source sqlserver://NAME."]);
    }
    expect(database.calls.filter((call) => call.method === "run" || call.method === "stage")).toEqual([]);
    // Replaces S0's interim assertion that sqlserver:// was refused too: the governed path now loads.
    const out = await loadData(ctx, { source: "sqlserver://erp" });
    expect(out.tables.map((table) => table.name)).toEqual(["ci_patients", "ci_visits"]);
    const noSource = clinicContext();
    expect(await failure(loadData({ ...noSource.ctx, sqlServer: undefined }, { source: "sqlserver://erp" }))).toMatchObject({ code: "source_unsupported", message: "This server offers no SQL Server connections." });
    expect((await failure(loadData(ctx, { source: "clinic:erp-drops/ci_gl_journals" }))).code, "the clinic: source is gone").toBe("invalid_input");
    const plain = clinicContext("general", false);
    const raw = await loadData(plain.ctx, { source: "postgres://bob:hunter2@db/shop" });
    expect(raw.tables.map((table) => table.name)).toEqual(["orders", "people"]);
  });

  it("Q5: a clinic copy asks for the 200,000-row snapshot cap, starts the 7-day clock and is audited per object", async () => {
    const { ctx, loads, stored, asked } = clinicContext("finance");
    await loadData(ctx, { source: "sqlserver://erp" });
    expect(asked).toEqual([{ snapshotMaxRows: 200_000 }]);
    expect(stored().clinicLoadedAt).toEqual(expect.any(String));
    expect(stored()).not.toHaveProperty("restrictedSince");
    expect(loads).toEqual([
      { connection: "erp", view: "dbo.ci_patients", tier: "finance", rows: 3 },
      { connection: "erp", view: "dbo.ci_visits", tier: "finance", rows: 3 },
    ]);
  });

  it("marks a restricted copy for the 7-day sweep", async () => {
    const { ctx, stored } = clinicContext("restricted");
    await loadData(ctx, { source: "sqlserver://weller/dbo.ci_patients" });
    expect(stored().restrictedSince).toEqual(expect.any(String));
  });

  it("off a clinic server a copy keeps main's limits: no snapshot cap, no markers, no audit", async () => {
    const { ctx, loads, sheet, asked } = clinicContext("restricted", false);
    await loadData(ctx, { source: "sqlserver://weller" });
    expect(asked).toEqual([{}]);
    expect(loads).toEqual([]);
    expect(sheet.sheet()).not.toHaveProperty("clinicLoadedAt");
  });

  it("data_load names no clinic: source any more (merge E1)", () => {
    const load = DATA_TOOLS.find((entry) => entry.name === "data_load")!;
    expect(load.description).not.toContain("clinic:");
    expect(load.description).toContain("sqlserver://NAME");
  });
});

describe("sqlserver:// loads", () => {
  const objects = [
    { schema: "dbo", name: "ci_patients", kind: "view" as const },
    { schema: "dbo", name: "ci_visits", kind: "view" as const },
    { schema: "dbo", name: "stg_ci_visits", kind: "table" as const },
  ];
  const fakeSource = () => {
    const calls: { snapshot?: string[]; cleaned: boolean } = { cleaned: false };
    const source: SqlServerSource = {
      objects: async () => objects,
      snapshot: async (_name, chosen) => {
        calls.snapshot = chosen.map((object) => object.name);
        return {
          tables: chosen.map((object, index) => ({
            object, file: `/tmp/snap/${index}.ndjson`, rowCount: 5, truncated: object.name === "ci_visits",
            columns: [{ name: "id", type: "nvarchar" }, { name: "amount", type: "decimal", precision: 18, scale: 2 }],
          })),
          cleanup: () => { calls.cleaned = true; },
        };
      },
    };
    return { source, calls };
  };

  it("refuses a host or password inline and points at the saved-connection command", async () => {
    const error = await failure(loadData(context().ctx, { source: "sqlserver://reader:secret@demo.database.windows.net/Demo" }));
    expect(error.code).toBe("invalid_input");
    expect(error.hint).toContain("openmausbot sqlserver add");
    expect(JSON.stringify(error)).not.toContain("secret");
  });

  it("loads every view by default, typed, and removes the snapshot", async () => {
    const { source, calls } = fakeSource();
    const { ctx, database, sheet } = context({ sqlServer: source });
    const out = await loadData(ctx, { source: "sqlserver://demo" });
    expect(calls.snapshot).toEqual(["ci_patients", "ci_visits"]);
    expect(calls.cleaned).toBe(true);
    expect(database.calls.filter((call) => call.method === "run").map((call) => call.sql)).toEqual([
      `CREATE OR REPLACE TABLE "ci_patients" AS SELECT * FROM read_json('/tmp/snap/0.ndjson', format='newline_delimited', columns={'id': 'VARCHAR', 'amount': 'DECIMAL(18,2)'})`,
      `CREATE OR REPLACE TABLE "ci_visits" AS SELECT * FROM read_json('/tmp/snap/1.ndjson', format='newline_delimited', columns={'id': 'VARCHAR', 'amount': 'DECIMAL(18,2)'})`,
    ]);
    expect(out.tables.map((table) => table.name)).toEqual(["ci_patients", "ci_visits"]);
    expect(out.warnings).toEqual(["dbo.ci_visits was cut at 5 rows."]);
    expect(out.alsoAvailable).toEqual(["dbo.stg_ci_visits"]);
    expect(sheet.sheet().sources[0]).toMatchObject({ kind: "sqlserver", source: "sqlserver://demo" });
  });

  it("loads the tables or views named in sheet or in the source path", async () => {
    const { source, calls } = fakeSource();
    const { ctx } = context({ sqlServer: source });
    await loadData(ctx, { source: "sqlserver://demo", sheet: "dbo.stg_%" });
    expect(calls.snapshot).toEqual(["stg_ci_visits"]);
    const out = await loadData(ctx, { source: "sqlserver://demo/dbo.ci_patients", name: "patients" });
    expect(out.tables.map((table) => table.name)).toEqual(["patients"]);
    expect(out.alsoAvailable, "the views it did not load, so a model can find the one it needs").toEqual(["dbo.ci_visits", "dbo.stg_ci_visits"]);
  });

  it("says so when this server offers no SQL Server connections", async () => {
    const error = await failure(loadData(context().ctx, { source: "sqlserver://demo" }));
    expect(error.code).toBe("source_unsupported");
  });
});
