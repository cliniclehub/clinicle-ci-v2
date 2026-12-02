// Test support for the semantic layer: a SQL driver that really executes what the platform sends, on synthetic tables in
// an in-memory DuckDB, and a fixture that builds the layer on the platform fixture. The driver rewrites the small T-SQL
// subset the profiler and the compiler emit (brackets, TOP, COUNT_BIG, @parameters, a few date functions) into DuckDB's
// spelling, mechanically: the statement's structure, its LAG windows, its filters and its parameters run as written, so
// a count asserted in a test is a count the compiled SQL produced.
import { DuckDBInstance } from "@duckdb/node-api";

import type { DiscoveredObject } from "../../../shared/agent-platform.ts";
import type { JsonModel } from "../analytics/ollama.ts";
import { memorySecrets, platformFixture } from "../platform.testkit.ts";
import type { SqlDriver, SqlQueryResult } from "../sql-connectors.ts";
import type { VectorStore } from "../vector-store.ts";
import { createSemanticLayer, type SemanticLayer } from "./service.ts";

export interface TableSpec {
  /** `schema.name`, as the connection would report the view. */
  name: string;
  columns: Array<{ name: string; type: string; maxLength?: number; nullable?: boolean; description?: string }>;
  rows: unknown[][];
}

const DUCK_TYPE: Record<string, string> = {
  int: "INTEGER", bigint: "BIGINT", smallint: "SMALLINT", tinyint: "SMALLINT", bit: "BOOLEAN", decimal: "DECIMAL(18,4)", numeric: "DECIMAL(18,4)", money: "DECIMAL(18,4)",
  float: "DOUBLE", real: "DOUBLE", date: "DATE", datetime: "TIMESTAMP", datetime2: "TIMESTAMP", smalldatetime: "TIMESTAMP", char: "VARCHAR", varchar: "VARCHAR", nchar: "VARCHAR", nvarchar: "VARCHAR",
  uniqueidentifier: "VARCHAR",
};
const quoted = (name: string) => name.split(".").map((part) => `"${part.replace(/"/gu, "\"\"")}"`).join(".");

/** The platform's T-SQL as DuckDB reads it. Only spellings change. */
export function toDuck(sql: string): string {
  let text = sql
    .replace(/\[((?:[^\]]|\]\])+)\]/gu, (_all, name: string) => `"${name.replace(/\]\]/gu, "]")}"`)
    .replace(/DATEADD\s*\(\s*day\s*,\s*-\s*\(\s*DATEDIFF\s*\(\s*day\s*,\s*0\s*,\s*([^()]+?)\)\s*%\s*7\s*\)\s*,\s*CAST\s*\(\s*\1\s+AS\s+DATE\s*\)\s*\)/giu, "CAST(date_trunc('week', $1) AS DATE)")
    .replace(/DATEFROMPARTS\s*\(\s*YEAR\s*\(([^()]+?)\)\s*,\s*MONTH\s*\(\1\)\s*,\s*1\s*\)/giu, "make_date(year($1), month($1), 1)")
    .replace(/DATEDIFF\s*\(\s*(\w+)\s*,/giu, "date_diff('$1',")
    .replace(/CONVERT\s*\(\s*nvarchar\s*\(\s*33\s*\)\s*,\s*((?:MIN|MAX)\s*\([^()]*\))\s*,\s*126\s*\)/giu, "CAST($1 AS VARCHAR)")
    .replace(/COUNT_BIG\s*\(/giu, "COUNT(").replace(/\bLEN\s*\(([^()]+)\)/giu, "length(CAST($1 AS VARCHAR))").replace(/AS\s+FLOAT\b/giu, "AS DOUBLE")
    .replace(/@([A-Za-z_][A-Za-z0-9_]*)/gu, "$$$1");
  // TOP (n) becomes LIMIT n at the end of the SELECT it belongs to.
  for (;;) {
    const match = /\bTOP\s*\(\s*([$\w]+)\s*\)\s*/iu.exec(text);
    if (!match) break;
    let depth = 0;
    let end = text.length;
    for (let at = match.index; at < text.length; at++) {
      if (text[at] === "(") depth++;
      else if (text[at] === ")") { depth--; if (depth < 0) { end = at; break; } }
    }
    // The TOP's own parentheses were counted from its start, so they balance out before the scope's end is looked for.
    text = `${text.slice(0, match.index)}${text.slice(match.index + match[0].length, end)} LIMIT ${match[1]}${text.slice(end)}`;
  }
  return text;
}

/** An in-memory database holding `tables`, behind the platform's SQL driver interface. */
export async function duckDriver(tables: TableSpec[]) {
  const instance = await DuckDBInstance.create(":memory:");
  const connection = await instance.connect();
  const specs = new Map<string, TableSpec>();
  async function load(table: TableSpec) {
    const [schema] = table.name.split(".");
    await connection.run(`CREATE SCHEMA IF NOT EXISTS "${schema}"`);
    await connection.run(`DROP TABLE IF EXISTS ${quoted(table.name)}`);
    await connection.run(`CREATE TABLE ${quoted(table.name)} (${table.columns.map(({ name, type }) => `"${name}" ${DUCK_TYPE[type.toLowerCase()] ?? "VARCHAR"}`).join(", ")})`);
    for (const row of table.rows) {
      await connection.run(`INSERT INTO ${quoted(table.name)} VALUES (${row.map((_, index) => `$v${index}`).join(", ")})`,
        Object.fromEntries(row.map((value, index) => [`v${index}`, value as string | number | boolean | null])));
    }
    specs.set(table.name, table);
  }
  for (const table of tables) await load(table);
  const calls: Array<{ sql: string; parameters: Record<string, string | number | null> }> = [];
  const driver: SqlDriver & { calls: typeof calls; fail?: Error | null; failures: number; setTable(table: TableSpec): Promise<void>; dropTable(name: string): Promise<void> } = {
    calls, failures: 0,
    async test() { return { serverVersion: "16.0 (DuckDB stand-in)" }; },
    async discover(): Promise<DiscoveredObject[]> {
      if (driver.fail && driver.failures > 0) { driver.failures--; throw driver.fail; }
      return [...specs.values()].map(({ name, columns }) => ({ name, type: "view" as const, columns: columns.map((column) => ({ ...column, nullable: column.nullable ?? true })) }));
    },
    async query(_connection, sql, parameters, limits): Promise<SqlQueryResult> {
      calls.push({ sql, parameters });
      if (driver.fail && driver.failures > 0) { driver.failures--; throw driver.fail; }
      const text = toDuck(sql);
      const used = Object.fromEntries(Object.entries(parameters).filter(([name]) => new RegExp(`\\$${name}\\b`, "u").test(text)));
      const reader = await connection.runAndReadAll(text, used);
      const rows = reader.getRowsJson() as unknown[][];
      return { columns: reader.columnNames(), rows: rows.slice(0, limits.maxRows), truncated: rows.length > limits.maxRows };
    },
    setTable: load,
    async dropTable(name: string) { await connection.run(`DROP TABLE IF EXISTS ${quoted(name)}`); specs.delete(name); },
  };
  return driver;
}

export type DuckDriver = Awaited<ReturnType<typeof duckDriver>>;

/** The platform fixture with the semantic layer on top, over real (in-memory) data. */
export function semanticFixture(options: {
  driver: SqlDriver; database?: string; workspaceId?: string; now?: () => number; jsonModel?: JsonModel; dataDir?: string; secrets?: ReturnType<typeof memorySecrets>;
  /** A planner to stand in for the engine's, for failures the real one cannot be made to produce. */
  plan?: NonNullable<Parameters<typeof createSemanticLayer>[0]["plan"]>;
  /** An embedding model to stand in for the local one. */
  embed?: NonNullable<Parameters<typeof createSemanticLayer>[0]["embed"]>;
  /** The vector database; absent, one in memory. */
  vectorStore?: VectorStore;
  vectorCollectionPrefix?: string;
  /** HTTP for the platform's own model clients (the embedding endpoint), so their real request code runs against a fake server. */
  fetch?: typeof fetch;
  /** platform.ts AgentPlatformDeps.granted: a clinic role's grant of an item (SPEC-P34 P4). */
  granted?: NonNullable<Parameters<typeof platformFixture>[0]>["granted"];
}) {
  const fixture = platformFixture({
    ...(options.secrets ? { secrets: options.secrets } : {}),
    sqlDriver: options.driver, ...(options.database ? { database: options.database } : {}), ...(options.workspaceId ? { workspaceId: options.workspaceId } : {}),
    ...(options.now ? { now: options.now } : {}), ...(options.jsonModel ? { jsonModel: options.jsonModel } : {}), ...(options.dataDir ? { dataDir: options.dataDir } : {}),
    ...(options.vectorStore ? { vectorStore: options.vectorStore } : {}), ...(options.vectorCollectionPrefix ? { vectorCollectionPrefix: options.vectorCollectionPrefix } : {}),
    ...(options.fetch ? { fetch: options.fetch } : {}), ...(options.granted ? { granted: options.granted } : {}),
  });
  const { platform } = fixture;
  const wired = options.plan || options.embed ? undefined : (platform as unknown as { semantic?: SemanticLayer }).semantic;
  const semantic: SemanticLayer = wired ?? createSemanticLayer({
    ...(options.plan ? { plan: options.plan } : {}), ...(options.embed ? { embed: options.embed, vectors: fixture.vectors } : {}),
    ...(options.vectorCollectionPrefix ? { collectionPrefix: `${options.vectorCollectionPrefix}_glossary` } : {}),
    platform: platform.db, audit: platform.audit, sql: platform.sql, discovery: platform.discovery, profiler: platform.profiler, metadataAgent: platform.metadataAgent,
    analytics: platform.analytics, settings: () => platform.analyticsSettings.get(), teams: () => platform.teams.list(),
    model: () => options.jsonModel ?? null, retry: { maxAttempts: 2, initialInterval: 1 }, ...(options.now ? { now: options.now } : {}),
  });
  /** A connection, a published bot that may query `objects` through `mappingSetId`, and a way to ask as a person. */
  function connect(name = "Plant") {
    return platform.sql.saveConnector({ name, host: "sql.plant.test", database: "Plant", username: "reader", password: "not-a-real-password" }, fixture.people.admin);
  }
  function bot(botId: string, connectorId: string, mappingSetIds: string[], objects: string[]) {
    return fixture.publish(botId, (config) => {
      config.access = { everyone: true, teams: [], people: [] };
      config.capabilities.sqlKnowledge = { enabled: true, mappingSetIds };
      config.capabilities.sqlExecution = { enabled: true, connectorId, mappingSetIds, allowedObjects: objects, access: "read_only", maxRows: 200, timeoutMs: 15_000 };
    }, "analytics");
  }
  const ask = (botId: string, principal: (typeof fixture.people)[keyof typeof fixture.people], question: string, conversationKey = "c1") => {
    const grants = platform.authorizer.grantsFor(principal, botId);
    if (!grants) throw new Error(`${principal.id} may not use ${botId}`);
    return semantic.ask({ principal, botId, grants, question, conversationKey });
  };
  return { ...fixture, semantic, connect, bot, ask };
}

export type SemanticFixture = ReturnType<typeof semanticFixture>;

/** A history of latch states: each row is one reading of one latch. A completed lift is a 0 → 1 change of State for a LatchID. */
export const LATCH_VIEW = "dbo.vw_LatchHistory";
export const latchTable = (rows: unknown[][] = LATCH_ROWS): TableSpec => ({
  name: LATCH_VIEW,
  columns: [{ name: "EventID", type: "bigint" }, { name: "LatchID", type: "int" }, { name: "EventTime", type: "datetime2" }, { name: "State", type: "int" }, { name: "Site", type: "nvarchar", maxLength: 20 }],
  rows,
});
/**
 * Latch 1 lifts at 09:00 and 11:00 on 1 January (the 11:00 reading is recorded twice) and again at midnight starting
 * 2 January. Latch 2 was down at 23:59 on 31 December and lifts at midnight starting 1 January. Latch 3 has no history
 * before 15:00 on 1 January, when it is already up, and lifts at 17:00. Latch 4 was last seen down on 1 October, more
 * than thirty days before it is seen up at 18:00 on 1 January.
 *
 * Lifts on 1 January: latch 1 twice, latch 2 once, latch 3 once = 4, with 2 arrivals whose earlier state is out of reach
 * (latch 3 at 15:00, latch 4 at 18:00). Lifts on 2 January: 1. Lifts ever: 6, with 1 arrival with no earlier state at all.
 */
export const LATCH_ROWS: unknown[][] = [
  [1, 1, "2026-01-01 08:00:00", 0, "A"], [2, 1, "2026-01-01 09:00:00", 1, "A"], [3, 1, "2026-01-01 10:00:00", 0, "A"], [4, 1, "2026-01-01 11:00:00", 1, "A"],
  [5, 1, "2026-01-01 11:00:00", 1, "A"], [6, 1, "2026-01-01 23:30:00", 0, "A"], [7, 1, "2026-01-02 00:00:00", 1, "A"],
  [8, 2, "2025-12-31 23:59:00", 0, "A"], [9, 2, "2026-01-01 00:00:00", 1, "A"], [10, 2, "2026-01-01 12:00:00", 1, "A"], [11, 2, "2026-01-01 13:00:00", 0, "A"],
  [12, 3, "2026-01-01 15:00:00", 1, "B"], [13, 3, "2026-01-01 16:00:00", 0, "B"], [14, 3, "2026-01-01 17:00:00", 1, "B"],
  [15, 4, "2025-10-01 08:00:00", 0, "B"], [16, 4, "2026-01-01 18:00:00", 1, "B"],
];
