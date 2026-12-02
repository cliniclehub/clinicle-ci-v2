// SQL Server and Azure SQL as a governed Data source. Connections live in one list, the agent platform's connector
// registry (agent-platform/sql-connectors.ts, `sql_connectors` in agent-platform.db), each with the name agents use
// (`sqlserver://NAME`); the password is in the Vault, never in a file, a chat, a prompt or a model's context.
// A `data_load source: sqlserver://NAME` is allowed only when the asking bot's published configuration grants that
// connection ("Live SQL queries"): it copies only the approved views, only their approved columns, with the mapping
// sets' row filters applied and at most the connection's row limit, into newline-delimited JSON in a private temp folder
// that DuckDB reads and that is removed straight after. The SQL behind it is built by the registry and fenced by the
// same guard as a bot's own query, and runs in a read-only transaction that is always rolled back.
import { randomUUID } from "node:crypto";
import { chmodSync, createWriteStream, existsSync, mkdtempSync, readFileSync, renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";

import type { Principal } from "../agent-platform/principal.ts";
import type { NamedSqlConnector, SqlConnectors, SqlPolicy } from "../agent-platform/sql-connectors.ts";

/** The pre-Vault file of saved connections, plain JSON with passwords. Moved into the registry once, at start. */
export const SQLSERVER_CONNECTIONS_FILE = "sqlserver-connections.json";
export const SQLSERVER_MIGRATED_SUFFIX = ".migrated";
/** A connection name, as it appears in `sqlserver://NAME`. */
export const SQLSERVER_NAME = /^[a-z0-9][a-z0-9_-]{0,47}$/;
/** At most this many tables or views per load. */
export const SQLSERVER_OBJECTS_MAX = 60;
/** V1's connection defaults and bounds (agent-platform/schemas.ts `connectorInput`). */
export const SQLSERVER_DEFAULTS = { port: 1433, maxRows: 500, timeoutMs: 30_000 } as const;
export const SQLSERVER_LIMITS = { maxRows: { min: 1, max: 5000 }, timeoutMs: { min: 1000, max: 120_000 } } as const;

/** The login to sign in with. Azure SQL reads `name@domain` as `name@server`, so a login with an @ in it needs
 * `@<server name>` after it; any other server takes the login as it is. */
export function sqlServerLogin(server: string, user: string): string {
  if (!/\.database\.windows\.net$/i.test(server) || !user.includes("@")) return user;
  const serverName = server.split(".")[0]!;
  return user.toLowerCase().endsWith(`@${serverName.toLowerCase()}`) ? user : `${user}@${serverName}`;
}

/** `sqlserver://NAME[/schema.object]` → the name and an optional object; null when the source is not one. */
export function parseSqlServerSource(source: string): { name: string; object?: string } | null {
  const match = /^(?:sqlserver|mssql):\/\/([^/?#]*)(?:\/([^?#]*))?$/i.exec(source.trim());
  if (!match) return null;
  return { name: decodeURIComponent(match[1]!).toLowerCase(), ...(match[2] ? { object: decodeURIComponent(match[2]) } : {}) };
}

/** Whether a sqlserver:// source tries to carry credentials or a host inline, which is refused. */
export function sqlServerSourceHasCredentials(source: string): boolean {
  return /^(?:sqlserver|mssql):\/\/[^/]*[@:;=]/i.test(source.trim()) || /password|pwd=|user id=/i.test(source);
}

/** DuckDB column type for a SQL Server type; unknown and binary types arrive as text. */
export function duckTypeFor(column: { type: string; precision?: number | null; scale?: number | null }): string {
  const type = column.type.toLowerCase();
  switch (type) {
    case "bit": return "BOOLEAN";
    case "tinyint": return "UTINYINT";
    case "smallint": return "SMALLINT";
    case "int": return "INTEGER";
    case "bigint": return "BIGINT";
    case "real": return "FLOAT";
    case "float": return "DOUBLE";
    case "money": case "smallmoney": return "DECIMAL(19,4)";
    case "decimal": case "numeric": {
      const precision = Math.min(Math.max(column.precision ?? 18, 1), 38);
      const scale = Math.min(Math.max(column.scale ?? 0, 0), precision);
      return `DECIMAL(${precision},${scale})`;
    }
    case "date": return "DATE";
    case "time": return "TIME";
    case "datetime": case "datetime2": case "smalldatetime": return "TIMESTAMP";
    case "datetimeoffset": return "TIMESTAMPTZ";
    case "uniqueidentifier": return "UUID";
    default: return "VARCHAR";
  }
}

export interface SqlServerColumn { name: string; type: string; precision?: number | null; scale?: number | null }
export interface SqlServerObject { schema: string; name: string; kind: "view" | "table" }
export interface SqlServerSnapshot {
  object: SqlServerObject;
  columns: SqlServerColumn[];
  /** Newline-delimited JSON, one object per row, keyed by column name. */
  file: string;
  rowCount: number;
  truncated: boolean;
}

/** What one turn may read from saved connections (tools.ts `DataContext.sqlServer`). */
export interface SqlServerSource {
  /** The approved views this turn's bot may copy from the named connection. */
  objects(name: string, signal?: AbortSignal): Promise<SqlServerObject[]>;
  /** Copies each object into a private temp folder; call cleanup when done. `snapshotMaxRows` (a clinic server's copy)
   * replaces the live-query row limits with its own cap; `tier` is the connection's data tier. */
  snapshot(name: string, objects: SqlServerObject[], options: { signal?: AbortSignal; maxRows?: number; snapshotMaxRows?: number }): Promise<{ tables: SqlServerSnapshot[]; cleanup(): void; tier?: string }>;
}

/** The turn a `data_load` call belongs to: the same identity the platform's own tools are authorized with. */
export interface SqlServerTurn { botId: string; threadId: string; generation: string }

/** The gate's verdict for one turn and one connection: V1's SQL policy and the person it is bound to, or why not. */
export type SqlServerGrant = { ok: true; policy: SqlPolicy; principal: Principal } | { ok: false; reason: string };

/** Decides whether a turn's bot may read a connection. Production: agent-platform/sql-snapshot-gate.ts. */
export interface SqlServerGate {
  authorize(connectorId: string, turn: SqlServerTurn): SqlServerGrant;
}

/** The parts of the connector registry a load uses. */
export type SqlServerRegistry = Pick<SqlConnectors, "connectorBySlug" | "approvedObjects" | "copyApproved">;

/** A load the gate or the registry refused: the bot should say so, not retry or ask for a password. */
export class SqlServerRefusal extends Error {
  override readonly name = "SqlServerRefusal";
}

export interface GovernedSqlServer {
  /** The source one turn's Data tools read through; every call re-asks the gate. */
  forTurn(turn: SqlServerTurn): SqlServerSource;
}

const objectOf = (name: string): SqlServerObject => {
  const parts = name.split(".").map((part) => part.trim().replace(/^\[(.*)\]$/u, "$1"));
  return parts.length === 1 ? { schema: "dbo", name: parts[0]!, kind: "view" } : { schema: parts[0]!, name: parts.slice(1).join("."), kind: "view" };
};
const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

export function createSqlServerSource(deps: { registry: SqlServerRegistry; gate: SqlServerGate; tempRoot?: string }): GovernedSqlServer {
  function authorize(name: string, turn: SqlServerTurn): { connector: NamedSqlConnector; policy: SqlPolicy; principal: Principal } {
    const connector = SQLSERVER_NAME.test(name) ? deps.registry.connectorBySlug(name) : null;
    if (!connector) throw new SqlServerRefusal(`No SQL Server connection named ${name} is saved on this server. An admin adds one in Settings → Databases.`);
    if (connector.disabled) throw new SqlServerRefusal(`The SQL Server connection ${name} is turned off. An admin turns it on in Settings → Databases.`);
    const grant = deps.gate.authorize(connector.id, turn);
    if (!grant.ok) throw new SqlServerRefusal(grant.reason);
    return { connector, policy: grant.policy, principal: grant.principal };
  }
  return {
    forTurn(turn) {
      return {
        async objects(name, signal) {
          signal?.throwIfAborted();
          const { policy } = authorize(name, turn);
          // Every approved object is a view in V1's words ("approved views"); it is copied the same either way.
          return deps.registry.approvedObjects(policy).map(({ name: object }) => objectOf(object))
            .sort((a, b) => `${a.schema}.${a.name}`.localeCompare(`${b.schema}.${b.name}`));
        },
        async snapshot(name, objects, { signal, maxRows, snapshotMaxRows }) {
          signal?.throwIfAborted();
          const granted = authorize(name, turn);
          const policy = maxRows === undefined ? granted.policy : { ...granted.policy, maxRows: Math.max(1, Math.min(granted.policy.maxRows, maxRows)) };
          const dir = mkdtempSync(join(deps.tempRoot ?? tmpdir(), "omb-sqlserver-"));
          chmodSync(dir, 0o700);
          const cleanup = () => rmSync(dir, { recursive: true, force: true });
          const tables: SqlServerSnapshot[] = [];
          try {
            await deps.registry.copyApproved(granted.principal, turn.botId, policy, objects.map((object) => `${object.schema}.${object.name}`), async (copy) => {
              const file = join(dir, `${tables.length}.ndjson`);
              const out = createWriteStream(file, { mode: 0o600 });
              for (const row of copy.rows) out.write(`${JSON.stringify(Object.fromEntries(copy.columns.map((column, index) => [column.name, row[index]])), jsonCell)}\n`);
              await new Promise<void>((resolve, reject) => out.end((error?: Error | null) => (error ? reject(error) : resolve())));
              tables.push({ object: objectOf(copy.object), columns: copy.columns, file, rowCount: copy.rows.length, truncated: copy.truncated });
            }, { ...(signal ? { signal } : {}), ...(snapshotMaxRows === undefined ? {} : { snapshotMaxRows: maxRows === undefined ? snapshotMaxRows : Math.max(1, Math.min(snapshotMaxRows, maxRows)) }) });
            return { tables, cleanup, tier: granted.connector.tier };
          } catch (error) {
            cleanup();
            // A refusal from the registry (an object not approved, a filter with no person) reads like the gate's.
            if (error instanceof Error && "status" in error && (error as { status: number }).status < 500) throw new SqlServerRefusal(message(error));
            throw error;
          }
        },
      };
    },
  };
}

/** Dates as ISO text DuckDB parses; bigints as text. */
function jsonCell(this: unknown, _key: string, value: unknown): unknown {
  if (value instanceof Date) return value.toISOString();
  if (typeof value === "bigint") return value.toString();
  return value;
}

/** Picks objects: `schema.name`, a comma list, or a LIKE pattern with %; by default every view (the curated layer). */
export function chooseSqlServerObjects(all: SqlServerObject[], selector: string | undefined): SqlServerObject[] {
  const key = (object: SqlServerObject) => `${object.schema}.${object.name}`.toLowerCase();
  if (!selector?.trim()) return all.filter((object) => object.kind === "view");
  const wanted = selector.split(",").map((part) => part.trim().toLowerCase()).filter(Boolean);
  const matches = (object: SqlServerObject, pattern: string) => {
    const target = pattern.includes(".") ? key(object) : object.name.toLowerCase();
    if (!pattern.includes("%") && !pattern.includes("_")) return target === pattern;
    const regex = new RegExp(`^${pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/%/g, ".*").replace(/_/g, ".")}$`);
    return regex.test(target) || target === pattern;
  };
  return all.filter((object) => wanted.some((pattern) => matches(object, pattern)));
}

export function quoteSqlServer(identifier: string): string {
  return `[${identifier.replace(/]/g, "]]")}]`;
}

// The pre-Vault file: read once to move its connections into the registry, never written again.
const legacyConnection = z.object({
  name: z.string().regex(SQLSERVER_NAME),
  server: z.string().min(1).max(253),
  port: z.number().int().min(1).max(65_535).default(1433),
  database: z.string().min(1).max(128),
  user: z.string().min(1).max(256),
  password: z.string().min(1).max(1024),
  trustServerCertificate: z.boolean().default(false),
  updatedAt: z.number().int().nonnegative().optional(),
});
const legacyFile = z.object({ version: z.literal(1), connections: z.array(legacyConnection).max(100) });

export interface SqlServerMigration {
  /** Names moved into the registry this time. */
  migrated: string[];
  /** Names already in the registry, left as they are. */
  skipped: string[];
  /** Names that could not move; the old file stays until they do. */
  failed: Array<{ name: string; reason: string }>;
  /** Where the old file went, once everything moved. */
  renamedTo?: string;
}

/**
 * Moves every connection of `<dataDir>/sqlserver-connections.json` into the registry, the password into the Vault
 * through the registry's SecretKeeper, then renames the file to `.migrated` (mode 0600). A connection whose name the
 * registry already has is left alone, so a second run, or one after a crash half way, changes nothing. If any
 * connection fails, the file stays where it is and the next start tries again. Returns null when there is no file.
 */
export function migrateLegacySqlServerConnections(options: {
  dataDir: string;
  registry: Pick<SqlConnectors, "connectorBySlug" | "saveConnector">;
  actor: Principal;
}): SqlServerMigration | null {
  const legacy = legacyConnections(options.dataDir);
  if (!legacy || !("connections" in legacy)) return legacy;
  const { file, connections, result } = legacy;
  for (const saved of connections) {
    if (options.registry.connectorBySlug(saved.name)) { result.skipped.push(saved.name); continue; }
    try {
      options.registry.saveConnector({ ...legacyInput(saved), password: saved.password }, options.actor, undefined, true);
      result.migrated.push(saved.name);
    } catch (error) {
      const issues = (error as { issues?: Array<{ path: string; message: string }> }).issues;
      result.failed.push({ name: saved.name, reason: failedReason(message(error), issues) });
    }
  }
  return movedAside(file, result);
}

/** How the Python app saves a moved connection while it writes the store (python-app/platform-writer.ts): the password
 * kept in this server's Vault first, as a new entry bound to the connection `input` describes under the id this server
 * gives it, only its reference handed over. */
export interface SqlServerConnectorWrites {
  keep(connector: string, input: Record<string, unknown>, password: string): string;
  /** The entry goes, unless a saved connection holds it (a save that landed though its answer was lost). */
  letGo(ref: string): void;
  save(save: { connector: string; input: Record<string, unknown>; credentialRef: string | null; actor: Principal }): Promise<{ status: number; error: string; issues?: Array<{ path: string; message: string }> } | null>;
  /** Resolves once the app can take writes; false when it did not become ready. */
  ready(): Promise<boolean>;
}

/** The same move while the Python app writes the store: each password is kept in this server's Vault as an entry of
 * its own (named as `saveConnector` names one) and let go again when the app does not save its connection. */
export async function migrateLegacySqlServerConnectionsThrough(options: {
  dataDir: string;
  registry: Pick<SqlConnectors, "connectorBySlug">;
  writes: SqlServerConnectorWrites;
  actor: Principal;
}): Promise<SqlServerMigration | null> {
  const legacy = legacyConnections(options.dataDir);
  if (!legacy || !("connections" in legacy)) return legacy;
  const { file, connections, result } = legacy;
  if (!(await options.writes.ready())) {
    result.failed.push(...connections.map(({ name }) => ({ name, reason: "The Python app did not start, so the connection could not be saved." })));
    return result;
  }
  for (const saved of connections) {
    if (options.registry.connectorBySlug(saved.name)) { result.skipped.push(saved.name); continue; }
    try {
      // The id is this server's, so the entry is bound to the connection before the app has it.
      const connector = `sc_${randomUUID().slice(0, 12)}`;
      const input = legacyInput(saved);
      const ref = options.writes.keep(connector, input, saved.password);
      const refused = await options.writes.save({ connector, input, credentialRef: ref, actor: options.actor });
      if (refused) {
        options.writes.letGo(ref);
        result.failed.push({ name: saved.name, reason: failedReason(refused.error, refused.issues) });
      } else {
        result.migrated.push(saved.name);
      }
    } catch (error) {
      result.failed.push({ name: saved.name, reason: message(error) });
    }
  }
  return movedAside(file, result);
}

/** The old file's connections, or what is wrong with it; null when there is none. */
function legacyConnections(dataDir: string): { file: string; connections: z.infer<typeof legacyFile>["connections"]; result: SqlServerMigration } | SqlServerMigration | null {
  const file = join(dataDir, SQLSERVER_CONNECTIONS_FILE);
  if (!existsSync(file)) return null;
  const result: SqlServerMigration = { migrated: [], skipped: [], failed: [] };
  try {
    return { file, connections: legacyFile.parse(JSON.parse(readFileSync(file, "utf8"))).connections, result };
  } catch {
    result.failed.push({ name: SQLSERVER_CONNECTIONS_FILE, reason: "The file is not a valid SQL Server connections file." });
    return result;
  }
}

/** A connection of the old file as `saveConnector` takes it, but for its password. */
function legacyInput(saved: z.infer<typeof legacyConnection>): Record<string, unknown> {
  return {
    name: saved.name, slug: saved.name, host: saved.server, port: saved.port, database: saved.database,
    username: sqlServerLogin(saved.server, saved.user),
    // V2 always encrypted; the defaults are V1's.
    encrypt: true, trustServerCertificate: saved.trustServerCertificate,
    maxRows: SQLSERVER_DEFAULTS.maxRows, timeoutMs: SQLSERVER_DEFAULTS.timeoutMs,
  };
}

function failedReason(text: string, issues: Array<{ path: string; message: string }> | undefined): string {
  return `${text}${issues?.length ? ` (${issues.map(({ path, message: why }) => `${path}: ${why}`).join("; ")})` : ""}`;
}

/** Once every connection moved, the old file is renamed `.migrated` (mode 0600). */
function movedAside(file: string, result: SqlServerMigration): SqlServerMigration {
  if (!result.failed.length) {
    const renamedTo = `${file}${SQLSERVER_MIGRATED_SUFFIX}`;
    renameSync(file, renamedTo);
    if (process.platform !== "win32") chmodSync(renamedTo, 0o600);
    result.renamedTo = renamedTo;
  }
  return result;
}
