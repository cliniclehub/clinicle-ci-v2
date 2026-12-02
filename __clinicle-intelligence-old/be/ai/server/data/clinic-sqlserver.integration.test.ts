// data.md tests 1, 3, 6 (merge E1, E2, Q5) with the real DuckDB engine, main's registry, gate and governed source, and
// our per-conversation Data and department rule wired as index.ts wires them. A finance connection with a per-person row
// filter: Ada's copy is hers alone, Cy (outside the department) reaches nothing, and the copy is gone after 7 days.
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";

import { platformFixture } from "../agent-platform/platform.testkit.ts";
import type { Principal } from "../agent-platform/principal.ts";
import { createSqlSnapshotGate } from "../agent-platform/sql-snapshot-gate.ts";
import type { AdminActionRow } from "../admin-activity.ts";
import { createConversationData, type LockedDataMark } from "../host/conversation-data.ts";
import { createDataEngine } from "./engine.ts";
import { dataRpc } from "./rpc.ts";
import { DataSheetRegistry } from "./sheet.ts";
import { createSqlServerSource } from "./sqlserver.ts";
import { DataFailure } from "./types.ts";

const root = mkdtempSync(join(tmpdir(), "omb-clinic-sqlserver-"));
afterAll(() => { rmSync(root, { recursive: true, force: true }); });

const PAYMENTS = [["ada@clinic.test", 120.5], ["ada@clinic.test", 80], ["bob@clinic.test", 999]] as const;
const DAY = 24 * 60 * 60_000;

function clinic() {
  const fixture = platformFixture({
    answer: ({ sql, parameters }) => {
      if (sql.includes("sys.columns")) return { columns: ["s", "t", "c", "type", "p", "sc"], rows: [["dbo", "ci_payments", "Email", "nvarchar", null, null], ["dbo", "ci_payments", "Amount", "decimal", 18, 2]], truncated: false };
      const person = Object.values(parameters)[0];
      return { columns: ["Email", "Amount"], rows: PAYMENTS.filter(([email]) => email === person).map((row) => [...row]), truncated: false };
    },
  });
  const { platform, people } = fixture;
  const ledger = platform.sql.saveConnector({ name: "Ledger", slug: "ledger", host: "sql.clinic.test", database: "Erp", username: "reader", password: "x", tier: "finance" }, people.admin);
  const set = platform.sql.approveMappingSet(platform.sql.saveMappingSet({ connectorId: ledger.id, name: "Payments", audience: { everyone: true, teams: [], people: [] }, definition: {
    domain: "Finance", definitions: [], templates: [],
    objects: [{ name: "dbo.ci_payments", description: "", columns: [{ name: "Email", description: "" }, { name: "Amount", description: "" }], rowFilter: { column: "Email", source: "person_email" } }],
  } }, people.admin).id, people.admin);
  fixture.publish("doctors", (config) => {
    config.access.everyone = true;
    config.capabilities.sqlKnowledge.mappingSetIds = [set.id];
    Object.assign(config.capabilities.sqlExecution, { connectorId: ledger.id, mappingSetIds: [set.id], allowedObjects: ["dbo.ci_payments"] });
  }, "analytics");

  const person = (email: string): Principal => ({ workspaceId: fixture.workspaceId, kind: "person", id: email, email, admin: false });
  const starters: Record<string, string> = { "t-ada": "ada@clinic.test", "t-bob": "bob@clinic.test", "t-cy": "cy@clinic.test" };
  const departments: Record<string, string[]> = { "ada@clinic.test": ["Doctors"], "bob@clinic.test": ["Doctors"], "cy@clinic.test": ["Front Desk"] };
  const clock = { now: Date.now() };
  const botsDir = join(root, `bots-${Math.random().toString(36).slice(2)}`);
  const engine = createDataEngine({ botFolder: (botId) => join(botsDir, botId), dataDir: join(botsDir, "..", "data") });
  const sheets = new DataSheetRegistry({ broadcast: () => {}, dropResult: async () => {}, dir: (botId) => join(botsDir, botId) });
  const rows: Array<Omit<AdminActionRow, "at">> = [];
  const marks = new Map<string, LockedDataMark[]>();
  const conversations = createConversationData({
    on: () => true, taskWorkspacesDir: join(botsDir, "..", "task-workspaces"), workspaceDir: (botId) => join(botsDir, "..", "workspaces", botId), engine, sheets, botsDir,
    botName: () => "Doctors bot", conversationOf: () => true, shown: () => true, starterEmail: (threadId) => starters[threadId], actorFor: () => ({ kind: "loopback" }),
    record: (row) => { rows.push(row); },
    // index.ts: the bot's published grant reaches a finance connector, read live.
    lock: (botId) => { const tiers = platform.sql.lockedTiersOf(platform.registry.published(botId)!.config); return tiers.length ? { department: "Doctors", tiers } : null; },
    section: () => "Doctors", peopleBehind: (threadId) => [starters[threadId]!], departmentsOf: (key) => departments[key] ?? null,
    marks: { get: (botId, threadId) => marks.get(`${botId}/${threadId}`), set: (botId, threadId, next) => { marks.set(`${botId}/${threadId}`, next); } },
  });
  const governed = createSqlServerSource({
    registry: platform.sql, tempRoot: root,
    gate: createSqlSnapshotGate({ registry: platform.registry, authorizer: platform.authorizer, audit: platform.audit, principal: (turn) => person(starters[turn.threadId]!) }),
  });
  const turn = (threadId: string) => async (name: string, args: Record<string, unknown>) => {
    const database = await engine.forBot("doctors", { threadId });
    const sheet = sheets.acquire("doctors", threadId);
    try {
      const result = await dataRpc({ method: "tools/call", params: { name, arguments: args } }, {
        database, sheet, signal: new AbortController().signal, assertActive: () => {}, exportRoots: () => [],
        compileChart: () => { throw new DataFailure({ code: "spec_invalid", message: "not here" }); }, validateVegaLite: async () => ({}), renderer: { svg: async () => "", png: async () => Buffer.alloc(0) },
        sqlServer: governed.forTurn({ botId: "doctors", threadId, generation: `g-${threadId}` }),
        clinic: conversations.tools.load("doctors", threadId),
        refusal: () => conversations.tools.refusal("doctors", threadId),
        onSuccess: (call) => conversations.tools.succeeded("doctors", threadId, call),
      }) as { isError?: boolean; structuredContent: Record<string, any> };
      return { isError: result.isError === true, data: result.structuredContent };
    } finally { sheets.release(sheet); }
  };
  return { fixture, engine, rows, marks, clock, conversations, botsDir, turn };
}

describe("governed sqlserver:// copies on a clinic server", () => {
  it("tests 1, 3: a person-filtered copy stays in its conversation; someone outside the department reaches nothing", async () => {
    const { fixture, rows, marks, turn } = clinic();
    const ada = turn("t-ada"), bob = turn("t-bob"), cy = turn("t-cy");
    const loaded = await ada("data_load", { source: "sqlserver://ledger" });
    expect(loaded.isError, JSON.stringify(loaded.data)).toBe(false);
    expect((await ada("data_sql", { sql: "SELECT Email, Amount FROM ci_payments ORDER BY Amount" })).data.rows).toEqual([["ada@clinic.test", "80.00"], ["ada@clinic.test", "120.50"]]);
    expect((await bob("data_sql", { sql: "SHOW TABLES" })).data.rows, "Bob's conversation of the same bot has none of Ada's copy").toEqual([]);
    expect((await bob("data_load", { source: "sqlserver://ledger" })).isError).toBe(false);
    expect((await bob("data_sql", { sql: "SELECT DISTINCT Email FROM ci_payments" })).data.rows).toEqual([["bob@clinic.test"]]);
    expect(String((await ada("data_sql", { sql: "SELECT count(*) FROM ci_payments" })).data.rows[0][0])).toBe("2");

    const queried = fixture.driver.calls.length;
    const refused = await cy("data_load", { source: "sqlserver://ledger" });
    expect([refused.isError, refused.data.code]).toEqual([true, "not_in_department"]);
    expect(fixture.driver.calls, "nothing reached SQL Server for Cy").toHaveLength(queried);
    expect(marks.get("doctors/t-ada")).toEqual([{ department: "Doctors", botId: "doctors" }]);
    expect(marks.get("doctors/t-cy")).toBeUndefined();
    expect(rows.filter(({ action }) => action === "data.load").map(({ after }) => after)).toEqual([
      { connection: "ledger", view: "dbo.ci_payments", tier: "finance", rows: 2, threadId: "t-ada" },
      { connection: "ledger", view: "dbo.ci_payments", tier: "finance", rows: 1, threadId: "t-bob" },
    ]);
    expect(rows.find(({ action }) => action === "data.refused")?.after).toEqual({ reason: "not_in_department", department: "Doctors", threadId: "t-cy" });
    expect(JSON.stringify(rows)).not.toMatch(/120\.5|999|SELECT/);
    // The copy itself went through main's audit with the clinic cap, never rows.
    expect(fixture.platform.audit.list({ targetId: "doctors" }).filter(({ action, outcome }) => action === "sql.snapshot" && outcome === "allowed").map(({ detail }) => detail))
      .toEqual(expect.arrayContaining([expect.objectContaining({ rows: 2, cap: 200_000 })]));
  }, 60_000);

  it("test 6: a copy starts the 7-day clock, and the sweep then removes the conversation's database and says so", async () => {
    const { conversations, clock, botsDir, turn, engine } = clinic();
    const ada = turn("t-ada");
    expect((await ada("data_load", { source: "sqlserver://ledger" })).isError).toBe(false);
    const folder = join(botsDir, "doctors", "conversations", "t-ada");
    expect(existsSync(join(folder, "data.duckdb"))).toBe(true);
    expect(await conversations.sweep(clock.now + 6 * DAY), "not before 7 days").toBe(0);
    expect(JSON.parse(readFileSync(join(folder, "sheet.json"), "utf8"))).toMatchObject({ clinicLoadedAt: expect.any(String), sources: [expect.objectContaining({ source: "sqlserver://ledger" })] });
    // Idle now (the turn is over): the sweep may take it.
    await (await engine.forBot("doctors", { threadId: "t-ada" })).close();
    expect(await conversations.sweep(clock.now + 7 * DAY + 60_000)).toBe(1);
    expect(existsSync(join(folder, "data.duckdb"))).toBe(false);
    const after = JSON.parse(readFileSync(join(folder, "sheet.json"), "utf8"));
    expect(after.sources).toEqual([]);
    expect(after).not.toHaveProperty("clinicLoadedAt");
  }, 60_000);
});
