// Microsoft SQL Server through tedious. Defense in depth beside sql-guard.ts: every statement runs inside a transaction
// that is always rolled back, on a connection opened with ApplicationIntent=ReadOnly. The login must be a read-only
// database user: one with a server or database role, or a database-wide or schema-wide permission, that can write reads
// nothing.
import { connect } from "node:net";

import type { ConnectionCheck, DiscoveredObject } from "../../shared/agent-platform.ts";
import { heldSecretsState, scrubHeldSecrets } from "../../shared/redact.ts";
import type { SqlConnection, SqlDriver, SqlQueryResult } from "./sql-connectors.ts";
import { safeError } from "./sql-connectors.ts";

type Tedious = typeof import("tedious");
type TediousConnection = InstanceType<Tedious["Connection"]>;

const CONNECT_TIMEOUT_MS = 15_000;
const DISCOVERY_ROWS = 20_000;
/** How much of a view's or a column's description is kept. */
const DESCRIPTION_CHARS = 2_000;
/** What makes a login able to change data or schema, in the order `WRITE_RIGHTS_SQL` answers (1: it holds it). */
const DATABASE_RIGHTS = ["INSERT", "UPDATE", "DELETE", "ALTER", "EXECUTE"];
const WRITE_RIGHTS = ["sysadmin", "db_owner", "db_datawriter", "db_ddladmin", ...DATABASE_RIGHTS, "INSERT, UPDATE, DELETE, ALTER or EXECUTE on a schema"];
// The last column leaves out sys and INFORMATION_SCHEMA (3, 4) and the fixed database roles' schemas (16384 up): a member
// owns its role's schema, so a db_datareader member would count as a writer.
const WRITE_RIGHTS_SQL = `SELECT IS_SRVROLEMEMBER('sysadmin'), IS_ROLEMEMBER('db_owner'), IS_ROLEMEMBER('db_datawriter'), IS_ROLEMEMBER('db_ddladmin'),
  ${DATABASE_RIGHTS.map((right) => `HAS_PERMS_BY_NAME(QUOTENAME(DB_NAME()), 'DATABASE', '${right}')`).join(", ")},
  CASE WHEN EXISTS (SELECT 1 FROM sys.schemas AS s CROSS JOIN (VALUES ${DATABASE_RIGHTS.map((right) => `('${right}')`).join(", ")}) AS p (permission)
    WHERE s.schema_id NOT IN (3, 4) AND s.schema_id < 16384 AND HAS_PERMS_BY_NAME(QUOTENAME(s.name), 'SCHEMA', p.permission) = 1) THEN 1 ELSE 0 END`;
/** What of `WRITE_RIGHTS` the login holds, or null where SQL Server gave no answer: no row, or nothing for a database
 * permission. A role it does not know (a server role on Azure SQL) answers null and is not held. */
function writesAmong(answers: unknown[] | undefined): string[] | null {
  if (!answers?.length || DATABASE_RIGHTS.some((right) => answers[WRITE_RIGHTS.indexOf(right)] == null)) return null;
  return WRITE_RIGHTS.filter((_, index) => Number(answers[index]) === 1);
}
const UNANSWERED = "SQL Server did not say what this login may do, so nothing is read with it.";

function cell(value: unknown): unknown {
  if (value instanceof Date) return value.toISOString();
  if (typeof value === "bigint") return value.toString();
  if (Buffer.isBuffer(value)) return `[${value.length} bytes]`;
  return value;
}

async function open(tedious: Tedious, target: SqlConnection, timeoutMs: number): Promise<TediousConnection> {
  const connection = new tedious.Connection({
    server: target.host,
    authentication: { type: "default", options: { userName: target.username, password: target.password } },
    options: {
      port: target.port, database: target.database, encrypt: target.encrypt, trustServerCertificate: target.trustServerCertificate,
      readOnlyIntent: true, connectTimeout: CONNECT_TIMEOUT_MS, requestTimeout: timeoutMs, cancelTimeout: 5_000,
      rowCollectionOnRequestCompletion: false, useColumnNames: false, abortTransactionOnError: true, appName: "Clinicle Intelligence agent platform",
    },
  });
  await new Promise<void>((resolve, reject) => connection.connect((error) => error ? reject(error) : resolve()));
  return connection;
}

function run(tedious: Tedious, connection: TediousConnection, sql: string, parameters: Record<string, string | number | null>, maxRows: number): Promise<SqlQueryResult> {
  return new Promise((resolve, reject) => {
    const columns: string[] = [];
    const wide: boolean[] = [];
    const rows: unknown[][] = [];
    let truncated = false;
    const request = new tedious.Request(sql, (error) => {
      if (error && !(truncated && (error as { code?: string }).code === "ECANCEL")) return reject(error);
      resolve({ columns, rows, truncated });
    });
    for (const [name, value] of Object.entries(parameters)) {
      if (typeof value === "number") request.addParameter(name, Number.isInteger(value) ? tedious.TYPES.BigInt : tedious.TYPES.Float, value);
      else request.addParameter(name, tedious.TYPES.NVarChar, value);
    }
    request.on("columnMetadata", (metadata) => {
      if (!columns.length) {
        for (const column of Array.isArray(metadata) ? metadata : Object.values(metadata)) {
          columns.push(column.colName);
          wide.push(column.type.name === "BigInt" || (column.type.name === "IntN" && column.dataLength === 8));
        }
      }
    });
    request.on("row", (values) => {
      if (rows.length >= maxRows) {
        if (!truncated) { truncated = true; connection.cancel(); }
        return;
      }
      rows.push((Array.isArray(values) ? values : Object.values(values)).map(({ value }, index) =>
        wide[index] && typeof value === "string" && /^-?\d+$/u.test(value) && Number.isSafeInteger(Number(value)) ? Number(value) : cell(value)));
    });
    connection.execSql(request);
  });
}

/** Runs `work` in a read-committed transaction that is always rolled back, then closes the connection. */
async function readOnly<T>(target: SqlConnection, timeoutMs: number, work: (tedious: Tedious, connection: TediousConnection) => Promise<T>): Promise<T> {
  const tedious = await import("tedious");
  const connection = await open(tedious, target, timeoutMs);
  const deadline = setTimeout(() => connection.cancel(), timeoutMs + 1_000);
  try {
    await new Promise<void>((resolve, reject) => connection.beginTransaction((error) => error ? reject(error) : resolve(), "governed_read", tedious.ISOLATION_LEVEL.READ_COMMITTED));
    try {
      return await work(tedious, connection);
    } finally {
      await new Promise<void>((resolve) => connection.rollbackTransaction(() => resolve()));
    }
  } finally {
    clearTimeout(deadline);
    connection.close();
  }
}

/** `readOnly` for a login that cannot write, asked on each connection before its work: a login given more since it was
 * checked, or never checked, is refused too. Grants on single objects are not asked about. */
function asReader<T>(target: SqlConnection, timeoutMs: number, work: (tedious: Tedious, connection: TediousConnection) => Promise<T>): Promise<T> {
  return readOnly(target, timeoutMs, async (tedious, connection) => {
    const writes = writesAmong((await run(tedious, connection, WRITE_RIGHTS_SQL, {}, 1)).rows[0]);
    if (!writes) throw new Error(UNANSWERED);
    if (writes.length) throw new Error(`This login can change data or schema (${writes.join(", ")}), so nothing is read with it. Use a read-only login.`);
    return work(tedious, connection);
  });
}

function reachable(host: string, port: number, timeoutMs: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const socket = connect({ host: host.replace(/^\[|\]$/gu, ""), port });
    const done = (error?: Error) => { socket.destroy(); if (error) reject(error); else resolve(); };
    socket.setTimeout(timeoutMs, () => done(new Error(`No answer from ${host}:${port} within ${timeoutMs} ms.`)));
    socket.once("connect", () => done());
    socket.once("error", (error) => done(error));
  });
}

export const mssqlDriver: SqlDriver = {
  async test(target, timeoutMs) {
    const result = await readOnly(target, timeoutMs, (tedious, connection) =>
      run(tedious, connection, "SELECT CAST(SERVERPROPERTY('ProductVersion') AS nvarchar(128)) AS version", {}, 1));
    return { serverVersion: String(result.rows[0]?.[0] ?? "unknown") };
  },
  async discover(target, timeoutMs) {
    // SQL Server cuts a description before this server sees it. While a value is held, all of it is read (an extended
    // property holds at most 7,500 bytes) so the value is masked before the cut.
    const read = heldSecretsState()?.holds === false ? DESCRIPTION_CHARS : 4_000;
    const described = (value: unknown) => {
      const text = String(value);
      return text.length > DESCRIPTION_CHARS ? scrubHeldSecrets(text).slice(0, DESCRIPTION_CHARS) : text;
    };
    return asReader(target, timeoutMs, async (tedious, connection) => {
      const result = await run(tedious, connection, `
        SELECT c.TABLE_SCHEMA, c.TABLE_NAME, t.TABLE_TYPE, c.COLUMN_NAME, c.DATA_TYPE, c.IS_NULLABLE, c.CHARACTER_MAXIMUM_LENGTH,
          CAST(op.value AS nvarchar(${read})) AS object_description, CAST(cp.value AS nvarchar(${read})) AS column_description,
          c.NUMERIC_PRECISION, c.NUMERIC_SCALE, c.DATETIME_PRECISION
        FROM INFORMATION_SCHEMA.COLUMNS c
        JOIN INFORMATION_SCHEMA.TABLES t ON t.TABLE_SCHEMA = c.TABLE_SCHEMA AND t.TABLE_NAME = c.TABLE_NAME
        LEFT JOIN sys.extended_properties op ON op.class = 1 AND op.minor_id = 0 AND op.name = 'MS_Description'
          AND op.major_id = OBJECT_ID(QUOTENAME(c.TABLE_SCHEMA) + '.' + QUOTENAME(c.TABLE_NAME))
        LEFT JOIN sys.extended_properties cp ON cp.class = 1 AND cp.name = 'MS_Description'
          AND cp.major_id = OBJECT_ID(QUOTENAME(c.TABLE_SCHEMA) + '.' + QUOTENAME(c.TABLE_NAME))
          AND cp.minor_id = COLUMNPROPERTY(OBJECT_ID(QUOTENAME(c.TABLE_SCHEMA) + '.' + QUOTENAME(c.TABLE_NAME)), c.COLUMN_NAME, 'ColumnId')
        ORDER BY c.TABLE_SCHEMA, c.TABLE_NAME, c.ORDINAL_POSITION`, {}, DISCOVERY_ROWS);
      // A cut list would drop whole views and half of the last one, and the next snapshot would report them as removed.
      if (result.truncated) {
        throw new Error(`This login sees more than ${DISCOVERY_ROWS} columns, so the schema cannot be read completely. Use a read-only login that is granted only the approved views.`);
      }
      const objects = new Map<string, DiscoveredObject>();
      for (const [schema, table, type, column, dataType, nullable, maxLength, objectDescription, columnDescription, precision, scale, datetimePrecision] of result.rows as Array<Array<string | number | null>>) {
        const name = `${schema}.${table}`;
        const object = objects.get(name) ?? { name, type: type === "VIEW" ? "view" as const : "table" as const, columns: [],
          ...(objectDescription ? { description: described(objectDescription) } : {}) };
        const numeric = /^(?:decimal|numeric)$/iu.test(String(dataType));
        object.columns.push({ name: String(column), type: String(dataType), nullable: nullable === "YES", maxLength: maxLength === null ? null : Number(maxLength),
          ...(numeric && precision !== null ? { precision: Number(precision), scale: Number(scale ?? 0) } : {}),
          ...(!numeric && datetimePrecision !== null && /^(?:datetime2|datetimeoffset|time)$/iu.test(String(dataType)) ? { precision: Number(datetimePrecision) } : {}),
          ...(columnDescription ? { description: described(columnDescription) } : {}) });
        objects.set(name, object);
      }
      // What a view is built from and which columns are keys, where this login may see it. A view exposes no constraint of
      // its own, and a reader granted only views sees neither list: both are extra evidence, never required.
      const optional = async (sql: string) => { try { return (await run(tedious, connection, sql, {}, DISCOVERY_ROWS)).rows as Array<Array<string | number | null>>; } catch { return []; } };
      for (const [viewSchema, viewName, tableSchema, tableName] of await optional("SELECT VIEW_SCHEMA, VIEW_NAME, TABLE_SCHEMA, TABLE_NAME FROM INFORMATION_SCHEMA.VIEW_TABLE_USAGE ORDER BY 1, 2, 3, 4")) {
        const view = objects.get(`${viewSchema}.${viewName}`);
        if (view) view.sources = [...(view.sources ?? []), `${tableSchema}.${tableName}`].slice(0, 50);
      }
      const keys = new Map<string, { object: string; kind: "primary" | "unique" | "foreign"; columns: string[] }>();
      for (const [schema, table, constraint, kind, column] of await optional(`SELECT k.TABLE_SCHEMA, k.TABLE_NAME, k.CONSTRAINT_NAME, tc.CONSTRAINT_TYPE, k.COLUMN_NAME
        FROM INFORMATION_SCHEMA.KEY_COLUMN_USAGE k JOIN INFORMATION_SCHEMA.TABLE_CONSTRAINTS tc
          ON tc.CONSTRAINT_SCHEMA = k.CONSTRAINT_SCHEMA AND tc.CONSTRAINT_NAME = k.CONSTRAINT_NAME AND tc.TABLE_NAME = k.TABLE_NAME
        WHERE tc.CONSTRAINT_TYPE IN ('PRIMARY KEY', 'UNIQUE', 'FOREIGN KEY') ORDER BY k.TABLE_SCHEMA, k.TABLE_NAME, k.CONSTRAINT_NAME, k.ORDINAL_POSITION`)) {
        const id = `${schema}.${table}|${constraint}`;
        const key = keys.get(id) ?? { object: `${schema}.${table}`, kind: kind === "PRIMARY KEY" ? "primary" as const : kind === "UNIQUE" ? "unique" as const : "foreign" as const, columns: [] };
        key.columns.push(String(column));
        keys.set(id, key);
      }
      for (const { object: name, kind, columns } of keys.values()) {
        const object = objects.get(name);
        if (object) object.keys = [...(object.keys ?? []), { kind, columns }].slice(0, 50);
      }
      return [...objects.values()];
    });
  },
  async validate(target, timeoutMs, approvedObjects) {
    const checks: ConnectionCheck[] = [];
    const add = (id: ConnectionCheck["id"], status: ConnectionCheck["status"], detail: string) => checks.push({ id, status, detail });
    const skipRest = (after: ConnectionCheck["id"][]) => { for (const id of after) add(id, "skip", "Not checked: an earlier step failed."); return checks; };
    try {
      await reachable(target.host, target.port, Math.min(timeoutMs, 10_000));
      add("network", "pass", `${target.host}:${target.port} accepts connections.`);
    } catch (error) {
      add("network", "fail", safeError(error));
      return skipRest(["login", "tls", "database", "metadata", "read_only", "approved_views", "query"]);
    }
    const tedious = await import("tedious");
    let connection: TediousConnection;
    try {
      connection = await open(tedious, target, timeoutMs);
    } catch (error) {
      const message = safeError(error);
      if (/certificate|self[- ]signed|TLS|SSL/iu.test(message)) {
        add("login", "skip", "Not checked: the TLS handshake failed.");
        add("tls", "fail", message);
      } else {
        add("login", "fail", message);
        add("tls", "skip", "Not checked: the login failed.");
      }
      return skipRest(["database", "metadata", "read_only", "approved_views", "query"]);
    }
    try {
      add("login", "pass", `Signed in as ${target.username}.`);
      add("tls", !target.encrypt ? "warn" : target.trustServerCertificate ? "warn" : "pass",
        !target.encrypt ? "The connection is not encrypted." : target.trustServerCertificate ? "Encrypted, but the server certificate is not verified (Trust any)." : "Encrypted, with a verified server certificate.");
      const scalar = async (sql: string, parameters: Record<string, string> = {}) => (await run(tedious, connection, sql, parameters, 1)).rows[0] ?? [];
      const [database] = await scalar("SELECT DB_NAME()");
      add("database", database === target.database ? "pass" : "fail", database === target.database ? `Connected to ${target.database}.` : `Connected to ${String(database)}, not ${target.database}.`);
      const [visible] = await scalar("SELECT COUNT(*) FROM INFORMATION_SCHEMA.TABLES");
      add("metadata", Number(visible) > 0 ? "pass" : "warn", Number(visible) > 0 ? `${Number(visible)} views or tables are visible to this login.` : "This login sees no views or tables.");
      const writes = writesAmong(await scalar(WRITE_RIGHTS_SQL));
      add("read_only", !writes || writes.length ? "fail" : "pass", !writes ? UNANSWERED : writes.length
        ? `This login can change data or schema (${writes.join(", ")}). Use a read-only login.`
        : "No database-wide or schema-wide write, DDL or EXECUTE permission. Object-level grants are not checked here.");
      if (!approvedObjects.length) add("approved_views", "skip", "No approved mapping set names a view on this connection yet.");
      else {
        const missing: string[] = [];
        for (const name of approvedObjects) {
          const [allowed] = await scalar("SELECT HAS_PERMS_BY_NAME(@object, 'OBJECT', 'SELECT')", { object: name });
          if (Number(allowed) !== 1) missing.push(name);
        }
        add("approved_views", missing.length ? "fail" : "pass", missing.length ? `This login cannot SELECT from ${missing.join(", ")}.` : `This login can read all ${approvedObjects.length} approved views.`);
      }
      const [one] = await scalar("SELECT 1");
      add("query", Number(one) === 1 ? "pass" : "fail", "A read-only query runs.");
    } catch (error) {
      add("query", "fail", safeError(error));
    } finally {
      connection.close();
    }
    return checks;
  },
  query(target, sql, parameters, limits) {
    return asReader(target, limits.timeoutMs, (tedious, connection) => run(tedious, connection, sql, parameters, limits.maxRows));
  },
};
