// SPEC-P6 T tests 1 and 2: every table of both stores is classified, a tenant table holds `workspace_id`, a table added after the
// 12 old ones is born scoped, and only the listed modules hold a raw query on a tenant or child table.
import { mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { afterAll, describe, expect, it } from "vitest";

import { platformDbPath } from "../agent-platform/db.ts";
import { platformFixture } from "../agent-platform/platform.testkit.ts";
import { createPeopleStore, PEOPLE_FILE } from "../people-store.ts";
import { removeTempDir } from "../testing/cleanup.ts";
import { PEOPLE_TABLES, PLATFORM_TABLES } from "./tables.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const CHECKPOINT_PY = join(ROOT, "../../app/src/clinicle_app/agentplatform/semantic/checkpoint.py");
/** The 12 tables of the phase-34 base, and permission_role_aliases (SPEC-LEFTOVERS L8), which a roles/phase34 install can
 * already hold without the column: their column is nullable and their unique keys stay file-wide (SPEC-P6 R-T2, R-T3). */
const OLD_PEOPLE = new Set(["people", "people_meta", "support_notices", "support_notice_seen", "support_log", "permission_roles",
  "permission_role_members", "permission_grants", "department_requests", "routine_authors", "permission_role_items", "permission_api_tools",
  "permission_role_aliases"]);
/** Modules that may hold a raw query or DDL on a tenant or child table, with the reason (SPEC-P6 T §5 test 2 and T-0 item 8). */
const ALLOWED: Readonly<Record<string, string>> = {
  "tenancy/people-org.ts": "adoption: the one writer that labels rows with the raw handle, before any store exists",
  "tenancy/workspace-id.ts": "reads people_meta.workspace_id and platform_meta read-only before any store exists",
  "people-import/cli.ts": "reads a people.db no new server has opened, which has no workspace id and holds one clinic",
  "workspace-backup.ts": "acts on a staged copy that holds one workspace",
  "workspace-backup-team-private.ts": "acts on a staged copy that holds one workspace",
};
/** Modules whose raw handle may only run DDL with `.exec(` (and nothing on a tenant or child table with `.prepare(`). */
const DDL_ONLY: Readonly<Record<string, string>> = {
  "agent-platform/group-managers.ts": "DDL-only exec",
  "agent-platform/analytics/value-index.ts": "DDL-only exec",
  "people-store.ts": "DDL-only exec",
  "agent-platform/db.ts": "DDL-only exec, and the handle that the scoped statements wrap",
};
const ALLOWED_DIRS = ["testing/"];

const dirs: string[] = [];
afterAll(async () => { for (const dir of dirs.splice(0)) await removeTempDir(dir); });

const names = (db: { prepare(sql: string): { all(): unknown[] } }) =>
  (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all() as Array<{ name: string }>).map(({ name }) => name);
const columns = (db: { prepare(sql: string): { all(): unknown[] } }, table: string) =>
  db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string; notnull: number; pk: number }>;

/** What keeps a table added after the 12 old ones from being born scoped: a nullable `workspace_id`, or a unique index
 * (a UNIQUE constraint, a primary key or one created) that does not start with it. Only a one-column primary key named `id`
 * is exempt: one id file-wide. An INTEGER PRIMARY KEY is the rowid and has no index, so its column is read from table_info. */
function bornScoped(db: DatabaseSync, table: string) {
  const problems: Array<Record<string, unknown>> = [];
  const info = columns(db, table);
  const notnull = info.find(({ name }) => name === "workspace_id")?.notnull;
  if (notnull !== 1) problems.push({ table, notnull: notnull ?? "no column" });
  const indexes = db.prepare(`PRAGMA index_list(${table})`).all() as Array<{ name: string; unique: number; origin: string }>;
  for (const index of indexes.filter(({ unique }) => unique)) {
    const keys = db.prepare(`PRAGMA index_info(${index.name})`).all() as Array<{ seqno: number; name: string }>;
    if (index.origin === "pk" && keys.length === 1 && keys[0]!.name === "id") continue;
    const first = keys.find(({ seqno }) => seqno === 0);
    if (first?.name !== "workspace_id") problems.push({ table, index: index.name, first: first?.name });
  }
  const rowid = indexes.some(({ origin }) => origin === "pk") ? undefined : info.find(({ pk }) => pk > 0)?.name;
  if (rowid !== undefined && rowid !== "id") problems.push({ table, primaryKey: rowid });
  return problems;
}

const DDL = /^\s*(?:CREATE|ALTER|DROP|PRAGMA|BEGIN|COMMIT|ROLLBACK|SAVEPOINT|RELEASE)\b/i;
const CALL = /\.(prepare|exec)(?:<[^()]*?>)?\(\s*/g;

/** The `"…"`, `'…'` or `…` literal at `at`, `${…}` parts dropped; undefined when none starts there. */
function literal(text: string, at: number): string | undefined {
  const quote = text[at];
  if (quote !== '"' && quote !== "'" && quote !== "`") return undefined;
  let value = "";
  for (let i = at + 1; i < text.length; i++) {
    const char = text[i];
    if (char === "\\") value += text[++i];
    else if (char === quote) return value;
    else if (quote === "`" && char === "$" && text[i + 1] === "{") {
      for (let depth = 0, j = i + 1; j < text.length; j++) {
        if (text[j] === "{") depth++;
        else if (text[j] === "}" && --depth === 0) {
          i = j;
          break;
        }
      }
    } else value += char;
  }
  return undefined;
}

/** Each raw `.prepare(` or `.exec(` of a module whose SQL names a tenant or child table: the SQL passed as a literal, or as
 * a constant of the same module. `ddlOnly`: its `.exec(` of DDL is allowed. */
function rawQueries(text: string, named: RegExp, ddlOnly: boolean): string[] {
  const found: string[] = [];
  for (const match of text.matchAll(CALL)) {
    const at = match.index + match[0].length;
    const constant = /^[A-Za-z_$][\w$]*(?=\s*[),])/.exec(text.slice(at))?.[0];
    const declared = constant === undefined ? undefined : new RegExp(`\\b(?:const|let|var)\\s+${constant.replace(/\$/g, "\\$")}\\s*(?::[^=]+)?=\\s*`).exec(text);
    const sql = declared ? literal(text, declared.index + declared[0].length) : literal(text, at);
    if (sql === undefined || !named.test(sql)) continue;
    if (ddlOnly && match[1] === "exec" && DDL.test(sql)) continue;
    found.push(`${match[0].trim()}${sql.replace(/\s+/g, " ").trim().slice(0, 60)}`);
  }
  return found;
}

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === "node_modules" ? [] : sources(path);
    return entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts") ? [path] : [];
  });
}

/** The tables Python's checkpoint.py creates, read as text: only the Python app makes them, so a Node-only file lacks them. */
const pythonTables = () => [...readFileSync(CHECKPOINT_PY, "utf8").matchAll(/CREATE TABLE IF NOT EXISTS (\w+)/g)].map(([, name]) => name!);

describe("classification (test 1)", () => {
  const dir = mkdtempSync(join(tmpdir(), "omb-guard-"));
  dirs.push(dir);
  createPeopleStore(join(dir, PEOPLE_FILE), { now: () => 1_000 }).close();
  const people = { db: new DatabaseSync(join(dir, PEOPLE_FILE)) };
  platformFixture({ database: platformDbPath(dir), dataDir: dir }).platform.close();
  const platform = { db: new DatabaseSync(platformDbPath(dir)) };
  afterAll(() => { people.db.close(); platform.db.close(); });

  const stores = [
    { label: "people.db", db: people.db, map: PEOPLE_TABLES },
    { label: "agent-platform.db", db: platform.db, map: PLATFORM_TABLES },
  ];

  it("lists every table of both files, and every entry names a table that exists", () => {
    for (const { label, db, map } of stores) {
      const real = names(db);
      const classified = Object.keys(map).filter((name) => !name.startsWith("sqlite_") && !pythonTables().includes(name));
      expect({ label, missing: real.filter((name) => !(name in map)) }).toEqual({ label, missing: [] });
      expect({ label, unknown: classified.filter((name) => !real.includes(name)) }).toEqual({ label, unknown: [] });
    }
  });

  it("lists the tables Python's checkpoint.py creates, read as text", () => {
    const python = pythonTables();
    expect(python.length).toBeGreaterThan(0);
    expect(python.filter((name) => !(name in PLATFORM_TABLES))).toEqual([]);
  });

  it("gives every tenant table a workspace_id column", () => {
    for (const { label, db, map } of stores) {
      for (const [table, kind] of Object.entries(map)) {
        if (kind === "tenant" && names(db).includes(table)) expect({ label, table, has: columns(db, table).some(({ name }) => name === "workspace_id") }).toEqual({ label, table, has: true });
      }
    }
  });

  it("gives every people.db table added after the 12 old ones a NOT NULL column and indexes that start with it", () => {
    expect(names(people.db).filter((name) => !OLD_PEOPLE.has(name)).flatMap((table) => bornScoped(people.db, table))).toEqual([]);
  });

  it("holds the spec's born-scoped tables, whose `id TEXT PRIMARY KEY` is one id file-wide, and refuses a unique key without the column first", () => {
    const db = new DatabaseSync(":memory:");
    try {
      db.exec(`CREATE TABLE sites (workspace_id TEXT NOT NULL CHECK (length(workspace_id) BETWEEN 1 AND 64), id TEXT PRIMARY KEY, name TEXT NOT NULL,
          created_at INTEGER NOT NULL, created_by TEXT NOT NULL);
        CREATE INDEX sites_workspace ON sites(workspace_id);
        CREATE TABLE permission_delegations (id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, permission TEXT NOT NULL, delegator_id TEXT NOT NULL,
          delegate_id TEXT NOT NULL, ends_at INTEGER NOT NULL, revoked_at INTEGER);
        CREATE INDEX permission_delegations_delegate ON permission_delegations(workspace_id, delegate_id, permission, ends_at) WHERE revoked_at IS NULL;
        CREATE TABLE wide (workspace_id TEXT, name TEXT, UNIQUE (name));
        CREATE TABLE wider (workspace_id TEXT NOT NULL, code TEXT);
        CREATE UNIQUE INDEX wider_code ON wider(code, workspace_id);`);
      expect(["sites", "permission_delegations", "wide", "wider"].flatMap((table) => bornScoped(db, table))).toEqual([
        { table: "wide", notnull: 0 }, { table: "wide", index: "sqlite_autoindex_wide_1", first: "name" }, { table: "wider", index: "wider_code", first: "code" },
      ]);
    } finally {
      db.close();
    }
  });

  it("refuses a primary key other than one `id` column when it does not start with workspace_id", () => {
    const db = new DatabaseSync(":memory:");
    try {
      db.exec(`CREATE TABLE x (workspace_id TEXT NOT NULL, key TEXT PRIMARY KEY, value TEXT);
        CREATE TABLE pair (workspace_id TEXT NOT NULL, a TEXT, b TEXT, PRIMARY KEY (a, b));
        CREATE TABLE scoped_pair (workspace_id TEXT NOT NULL, a TEXT, PRIMARY KEY (workspace_id, a));`);
      expect(["x", "pair", "scoped_pair"].flatMap((table) => bornScoped(db, table))).toEqual([
        { table: "x", index: "sqlite_autoindex_x_1", first: "key" }, { table: "pair", index: "sqlite_autoindex_pair_1", first: "a" },
      ]);
    } finally {
      db.close();
    }
  });

  it("refuses an INTEGER PRIMARY KEY other than `id`, a rowid alias that PRAGMA index_list does not show", () => {
    const db = new DatabaseSync(":memory:");
    try {
      db.exec(`CREATE TABLE n (n INTEGER PRIMARY KEY, workspace_id TEXT NOT NULL);
        CREATE TABLE log (seq INTEGER PRIMARY KEY AUTOINCREMENT, workspace_id TEXT NOT NULL);
        CREATE TABLE numbered (id INTEGER PRIMARY KEY, workspace_id TEXT NOT NULL);`);
      expect(["n", "log", "numbered"].flatMap((table) => bornScoped(db, table))).toEqual([{ table: "n", primaryKey: "n" }, { table: "log", primaryKey: "seq" }]);
    } finally {
      db.close();
    }
  });
});

describe("static scan (test 2)", () => {
  const TABLES = Object.entries({ ...PEOPLE_TABLES, ...PLATFORM_TABLES }).filter(([, kind]) => kind !== "platform").map(([name]) => name);
  const NAMED = new RegExp(`\\b(${TABLES.join("|")})\\b`);

  it("finds a raw prepare or exec on a tenant or child table only in the listed modules, and only DDL exec in the DDL-only ones", () => {
    const found: string[] = [];
    for (const file of sources(ROOT)) {
      const where = relative(ROOT, file);
      if (Object.hasOwn(ALLOWED, where) || ALLOWED_DIRS.some((prefix) => where.startsWith(prefix))) continue;
      for (const raw of rawQueries(readFileSync(file, "utf8"), NAMED, Object.hasOwn(DDL_ONLY, where))) found.push(`${where}: ${raw}`);
    }
    expect(found.sort()).toEqual([]);
  });

  it("catches SQL in a constant, a parenthesis before the table and a raw filtered statement, and DDL only where it is allowed", () => {
    const probe = `const ALL_PEOPLE = "SELECT id, role FROM people";
      export const leak = (db) => db.prepare(ALL_PEOPLE).all();
      export const count = (db, ws) => db.prepare("SELECT count(*) AS n FROM people WHERE workspace_id = :ws").get({ ws });
      export const schema = (db) => db.exec(\`CREATE TABLE IF NOT EXISTS people (id TEXT)\`);
      export const other = (db) => db.prepare(\`SELECT * FROM \${table}\`).all();`;
    expect(rawQueries(probe, NAMED, false)).toEqual([
      ".prepare(SELECT id, role FROM people", ".prepare(SELECT count(*) AS n FROM people WHERE workspace_id = :ws", ".exec(CREATE TABLE IF NOT EXISTS people (id TEXT)",
    ]);
    expect(rawQueries(probe, NAMED, true)).toEqual([".prepare(SELECT id, role FROM people", ".prepare(SELECT count(*) AS n FROM people WHERE workspace_id = :ws"]);
  });

  it("lists only modules that exist", () => {
    const real = new Set(sources(ROOT).map((file) => relative(ROOT, file)));
    expect([...Object.keys(ALLOWED), ...Object.keys(DDL_ONLY)].filter((where) => !real.has(where))).toEqual([]);
  });
});
