// A column's or a view's description SQL Server cuts at 2,000 characters: while a value is held, more of it is read and
// the value masked before the cut. tedious is replaced by a fake that cuts as the statement's CAST says.
import { afterEach, describe, expect, it, vi } from "vitest";

import { addHeldSecretScrubber, HELD_SECRET_MASK } from "../../shared/redact.ts";
import { mssqlDriver } from "./mssql-driver.ts";

const server = vi.hoisted(() => ({ statements: [] as string[], description: "" }));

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
    rollbackTransaction(done: () => void) { done(); }
    cancel() {}
    close() {}
    execSql(request: Request) {
      server.statements.push(request.sql);
      // The login holds no right to write: nine zeros for the driver's own question.
      if (request.sql.includes("IS_SRVROLEMEMBER")) request.emit("row", Array.from({ length: 9 }, () => ({ value: 0 })));
      if (request.sql.includes("MS_Description")) {
        const cut = (name: string) => server.description.slice(0, Number(new RegExp(`CAST\\(${name}\\.value AS nvarchar\\((\\d+)\\)\\)`).exec(request.sql)![1]));
        request.emit("row", ["dbo", "vw_Staff", "VIEW", "Note", "nvarchar", "YES", 10, cut("op"), cut("cp"), null, null, null].map((value) => ({ value })));
      }
      request.done(null);
    }
  }
  return { Connection, Request, TYPES: {}, ISOLATION_LEVEL: { READ_COMMITTED: 2 } };
});

const WORD = "Zq7HeldPassw0rd";
const target = { host: "h", port: 1433, database: "d", username: "u", password: "p", encrypt: true, trustServerCertificate: false };
const removals: Array<() => void> = [];
afterEach(() => { while (removals.length) removals.pop()!(); server.statements.length = 0; });
const hold = (value: string) => { removals.push(addHeldSecretScrubber((text) => text.split(value).join(HELD_SECRET_MASK), () => ({ generation: 1, holds: true, forms: [value] }))); };
const described = async () => (await mssqlDriver.discover(target, 5_000))[0]!;

describe("descriptions longer than SQL Server's read and held values", () => {
  it("masks a value that crosses the 2,000th character before cutting the description", async () => {
    server.description = `${"d".repeat(1_992)}${WORD} and what follows.`;
    hold(WORD);
    const view = await described();
    for (const text of [view.description!, view.columns[0]!.description!]) {
      expect(text.length).toBeLessThanOrEqual(2_000);
      expect(text).toContain("ddd");
      expect(text).not.toMatch(/Zq7H/u);
    }
  });

  it("reads and cuts exactly as before when nothing is held", async () => {
    server.description = `${"d".repeat(1_992)}${WORD} and what follows.`;
    const bare = await described();
    const statements = [...server.statements];
    server.statements.length = 0;
    removals.push(addHeldSecretScrubber((text) => text, () => ({ generation: 1, holds: false, forms: [] })));
    expect(await described()).toEqual(bare);
    expect(server.statements).toEqual(statements);
    expect(statements.join()).toContain("CAST(cp.value AS nvarchar(2000))");
    expect(bare.columns[0]!.description).toBe(server.description.slice(0, 2_000));
  });

  it("keeps a description that holds no held value as it is", async () => {
    server.description = `${"d".repeat(1_992)}Zq7HeldOther and what follows.`;
    hold(WORD);
    expect((await described()).columns[0]!.description).toBe(server.description.slice(0, 2_000));
    server.description = "A short note.";
    expect((await described()).description).toBe("A short note.");
  });
});
