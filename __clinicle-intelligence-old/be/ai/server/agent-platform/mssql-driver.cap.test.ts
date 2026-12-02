// A result cut at the row cap says so, for a set operator too: the guard's limit asks for one row past the cap, which the
// driver drops. tedious is replaced by a fake server that holds `server.held` rows and honours TOP and FETCH NEXT.
import { describe, expect, it, vi } from "vitest";

import { mssqlDriver } from "./mssql-driver.ts";
import { platformFixture } from "./platform.testkit.ts";

const server = vi.hoisted(() => ({ held: 0 }));

vi.mock("tedious", () => {
  class Request {
    readonly listeners = new Map<string, (value: unknown) => void>();
    cancelled = false;
    readonly sql: string;
    readonly done: (error: (Error & { code?: string }) | null) => void;
    constructor(sql: string, done: (error: (Error & { code?: string }) | null) => void) { this.sql = sql; this.done = done; }
    on(event: string, listener: (value: unknown) => void) { this.listeners.set(event, listener); }
    addParameter() {}
    emit(event: string, value: unknown) { this.listeners.get(event)?.(value); }
  }
  class Connection {
    private current: Request | null = null;
    connect(done: (error: null) => void) { done(null); }
    beginTransaction(done: (error: null) => void) { done(null); }
    rollbackTransaction(done: () => void) { done(); }
    cancel() { if (this.current) this.current.cancelled = true; }
    close() {}
    execSql(request: Request) {
      this.current = request;
      if (request.sql.includes("IS_SRVROLEMEMBER")) {
        request.emit("row", Array.from({ length: 10 }, () => ({ value: 0 })));
        return request.done(null);
      }
      const limit = Number(/FETCH NEXT (\d+)|TOP \((\d+)\)/u.exec(request.sql)?.slice(1).find(Boolean) ?? Infinity);
      for (let row = 0; row < Math.min(server.held, limit) && !request.cancelled; row++) request.emit("row", [{ value: row }]);
      request.done(request.cancelled ? Object.assign(new Error("cancelled"), { code: "ECANCEL" }) : null);
    }
  }
  return { Connection, Request, TYPES: {}, ISOLATION_LEVEL: { READ_COMMITTED: 2 } };
});

const SELECT = "SELECT d.Day FROM dbo.vw_DeliveryDaily AS d";

describe("a query's rows at the cap", () => {
  it.each(["UNION", "UNION ALL", "EXCEPT", "INTERSECT"])("says a %s result was cut, and only then", async (operator) => {
    const { platform, people, sqlSetup } = platformFixture({ sqlDriver: mssqlDriver });
    const { connector, mapping } = sqlSetup();
    const policy = { connectorId: connector.id, mappingSetIds: [mapping.id], allowedObjects: ["dbo.vw_DeliveryDaily"], maxRows: 100, timeoutMs: 5_000 };
    const read = async (held: number) => {
      server.held = held;
      const { rows, truncated } = await platform.sql.run(people.alice, "sql-bot", policy, { sql: `${SELECT} ${operator} ${SELECT}` });
      return [rows.length, truncated];
    };
    expect(await read(150)).toEqual([100, true]);
    expect(await read(101)).toEqual([100, true]);
    expect(await read(100)).toEqual([100, false]);
    expect(await read(3)).toEqual([3, false]);
  });
});
