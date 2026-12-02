// A login that could change data or schema reads nothing: the driver asks on each connection, before the statement it
// was given. tedious is replaced by a fake that answers the role question and records every statement.
import { afterEach, describe, expect, it, vi } from "vitest";

import { mssqlDriver } from "./mssql-driver.ts";

const server = vi.hoisted(() => ({ statements: [] as string[], questions: [] as string[], roles: [] as Array<number | null> | null, rollbacks: 0, checks: 0 }));

vi.mock("tedious", () => {
  class Request {
    readonly sql: string;
    readonly done: (error: Error | null) => void;
    private readonly listeners = new Map<string, (value: unknown) => void>();
    constructor(sql: string, done: (error: Error | null) => void) { this.sql = sql; this.done = done; }
    on(event: string, listener: (value: unknown) => void) { this.listeners.set(event, listener); }
    addParameter() {}
    emit(event: string, value: unknown) { this.listeners.get(event)?.(value); }
  }
  class Connection {
    connect(done: (error: null) => void) { done(null); }
    beginTransaction(done: (error: null) => void) { done(null); }
    rollbackTransaction(done: () => void) { server.rollbacks++; done(); }
    cancel() {}
    close() {}
    execSql(request: Request) {
      if (request.sql.includes("IS_SRVROLEMEMBER")) {
        server.checks++;
        server.questions.push(request.sql);
        if (server.roles) request.emit("row", server.roles.map((value) => ({ value })));
      } else {
        server.statements.push(request.sql);
        request.emit("row", [{ value: "16.0" }]);
      }
      request.done(null);
    }
  }
  return { Connection, Request, TYPES: {}, ISOLATION_LEVEL: { READ_COMMITTED: 2 } };
});

const target = { host: "h", port: 1433, database: "d", username: "u", password: "p", encrypt: true, trustServerCertificate: false };
const limits = { maxRows: 5, timeoutMs: 5_000 };
const query = () => mssqlDriver.query(target, "SELECT Day FROM dbo.vw_Days", {}, limits);
const reader = [0, 0, 0, 0, 0, 0, 0, 0, 0];
afterEach(() => { server.statements.length = 0; server.questions.length = 0; server.rollbacks = 0; server.checks = 0; server.roles = []; });

describe("a SQL Server login that can write", () => {
  it.each([
    ["sysadmin", 0], ["db_owner", 1], ["db_datawriter", 2], ["db_ddladmin", 3], ["INSERT", 4], ["UPDATE", 5], ["DELETE", 6], ["ALTER", 7], ["EXECUTE", 8],
  ])("is refused a query and the schema when it holds %s, and nothing of theirs is sent", async (right, index) => {
    server.roles = reader.map((value, position) => position === index ? 1 : value);
    const refusal = `This login can change data or schema (${right}), so nothing is read with it. Use a read-only login.`;
    await expect(query()).rejects.toThrow(refusal);
    await expect(mssqlDriver.discover(target, 5_000)).rejects.toThrow(refusal);
    expect(server.statements).toEqual([]);
    expect(server.rollbacks).toBe(2);
  });

  it("is asked on every connection, and a reader's statement is sent inside the rolled-back transaction", async () => {
    // Azure SQL answers null for a server role it does not know.
    server.roles = [null, 0, 0, 0, 0, 0, 0, 0, 0];
    await expect(query()).resolves.toMatchObject({ rows: [["16.0"]] });
    server.roles = [...reader.slice(0, 2), 1, ...reader.slice(3)];
    await expect(query()).rejects.toThrow("db_datawriter");
    expect(server.checks).toBe(2);
    expect(server.statements).toEqual(["SELECT Day FROM dbo.vw_Days"]);
    expect(server.rollbacks).toBe(2);
  });

  it("is refused when it may write through a whole schema, which no role or database-wide permission shows", async () => {
    server.roles = [...reader, 1];
    await expect(query()).rejects.toThrow("This login can change data or schema (INSERT, UPDATE, DELETE, ALTER or EXECUTE on a schema)");
    expect(server.statements).toEqual([]);
    const [asked] = server.questions;
    // Quoted, so a database or schema name with a dot or a bracket is still the one asked about.
    expect(asked).toContain("HAS_PERMS_BY_NAME(QUOTENAME(DB_NAME()), 'DATABASE', 'INSERT')");
    expect(asked).toContain("HAS_PERMS_BY_NAME(QUOTENAME(s.name), 'SCHEMA', p.permission)");
    // The schemas of the fixed database roles are owned by those roles: a db_datareader member owns one, and still only reads.
    expect(asked).toContain("s.schema_id < 16384");
  });

  it.each([4, 5, 6, 7, 8])("reads nothing when a database permission question is answered with nothing (answer %i)", async (index) => {
    server.roles = reader.map((value, position) => position === index ? null : value);
    await expect(query()).rejects.toThrow("did not say what this login may do");
    expect(server.statements).toEqual([]);
  });

  it("reads nothing when SQL Server does not say what the login may do", async () => {
    server.roles = null;
    await expect(query()).rejects.toThrow("did not say what this login may do");
    expect(server.statements).toEqual([]);
  });
});
