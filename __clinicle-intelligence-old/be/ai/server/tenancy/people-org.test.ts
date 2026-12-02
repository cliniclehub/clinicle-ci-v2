// Organisation ids in people.db (roles-and-access SPEC-P6 T §3.1, §3.2 and §5 tests 5 to 10, with §S6-2 test 8b): the
// first open of a file written before them adds the column and labels every row in one transaction; the id follows
// agent-platform.db's, people.db mints one when neither file has it and agent-platform.db then takes it; a restored
// agent-platform.db is adopted. Files are built by the roles/phase6-base schema in a temp folder. Made-up people only.
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { openPlatformDb, platformDbPath } from "../agent-platform/db.ts";
import { DATA_FORMAT } from "../data-format.ts";
import { createPeopleStore, PEOPLE_FILE, type PeopleStore } from "../people-store.ts";
import { removeTempDir } from "../testing/cleanup.ts";
import { baseCounts, baseList, baseOwner } from "../testing/permissions-legacy/people-base.ts";
import {
  P6_BASE_INSERT_PERSON, P6_BASE_MARK_SEEN, P6_BASE_PEOPLE_SCHEMA, P6_BASE_PERMISSIONS_SCHEMA, P6_BASE_REMOVED_PLATFORM, P6_BASE_ROUTINE_AUTHOR,
} from "../testing/people-p6-base.ts";
import { P34_ALIASES_CLEAR, P34_ALIASES_INSERT, P34_ALIASES_READ, P34_ALIASES_SCHEMA } from "../testing/people-p34-aliases.ts";
import { PEOPLE_TABLES } from "./tables.ts";
import { peopleWorkspaceId, platformWorkspaceId } from "./workspace-id.ts";

const TENANT = Object.keys(PEOPLE_TABLES).filter((name) => PEOPLE_TABLES[name] === "tenant");
const ROLE = "r_aaaaaaaaaaaaaaaa";
const WS = /^ws_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

let dir: string;
let file: string;
const open: Array<PeopleStore | DatabaseSync> = [];
const store = () => {
  const made = createPeopleStore(file, { now: () => 1_000 });
  open.push(made);
  return made;
};
/** Opens and closes the store, as a server start and stop would. */
const start = () => createPeopleStore(file, { now: () => 1_000 }).close();
const raw = (path = file) => {
  const db = new DatabaseSync(path);
  open.push(db);
  return db;
};
/** A people.db as the roles/phase6-base server left it: a row in each of its 12 tables. */
const baseFile = () => {
  const db = raw();
  db.exec(P6_BASE_PEOPLE_SCHEMA);
  db.exec(P6_BASE_PERMISSIONS_SCHEMA);
  db.exec(`INSERT INTO people (id, email, name, role, status, password_hash, created_at, updated_at) VALUES
    ('u_owner', 'owner@clinic.example', 'Owner', 'owner', 'active', 'hash-1', 1, 1),
    ('u_admin', 'admin@clinic.example', 'Admin', 'admin', 'active', NULL, 2, 2),
    ('u_staff', 'staff@clinic.example', 'Staff', 'staff', 'disabled', 'hash-3', 3, 3)`);
  db.exec("INSERT INTO people_meta (key, value) VALUES ('platform_removed:old@clinicle.example', '4')");
  db.exec(`INSERT INTO support_notices (id, at, action, actor_email, target_id, target_email, reason)
    VALUES ('sn_1', 5, 'password-reset', 'support@clinicle.example', 'u_staff', 'staff@clinic.example', 'asked by phone')`);
  db.exec("INSERT INTO support_notice_seen (person_id, seen_at) VALUES ('u_admin', 5)");
  db.exec("INSERT INTO support_log (at, account_id, account_email, kind, action) VALUES (6, 'u_support', 'support@clinicle.example', 'sign-in', 'sign-in')");
  db.exec(`INSERT INTO permission_roles (id, name, created_at, created_by, updated_at, updated_by) VALUES ('${ROLE}', 'Front desk', 7, 'u_owner', 7, 'u_owner')`);
  db.exec(`INSERT INTO permission_role_members (role_id, person_id, added_at, added_by) VALUES ('${ROLE}', 'u_staff', 7, 'u_owner')`);
  db.exec(`INSERT INTO permission_grants (subject_kind, subject_id, permission, effect, created_at, created_by) VALUES ('role', '${ROLE}', 'activity.view', 'allow', 7, 'u_owner')`);
  db.exec("INSERT INTO department_requests (id, department, person_id, requested_by, requested_at, status) VALUES ('dr_1', 'Ops', 'u_staff', 'u_admin', 8, 'pending')");
  db.exec("INSERT INTO routine_authors (routine_id, person_id, created_at) VALUES ('rt_1', 'u_staff', 9)");
  db.exec(`INSERT INTO permission_role_items (role_id, permission, item_kind, item_id, created_at, created_by) VALUES ('${ROLE}', 'knowledge.use', 'knowledge-space', 'ks_1', 9, 'u_owner')`);
  db.exec("INSERT INTO permission_api_tools (id, name, created_at, created_by) VALUES ('mcp:files', 'Files', 9, 'u_owner')");
  return db;
};
/** A people.db as the roles/phase34 server left it: the roles/phase6-base file, and a saved role alias (SPEC-LEFTOVERS L8). */
const phase34File = () => {
  const db = baseFile();
  db.exec(P34_ALIASES_SCHEMA);
  db.prepare(P34_ALIASES_INSERT).run("Store Manager", ROLE, 9, "u_owner");
  return db;
};
/** An agent-platform.db holding only its workspace id, as a restored or another install's file would. */
const platformFile = (workspaceId: string) => {
  const db = raw(platformDbPath(dir));
  db.exec("CREATE TABLE IF NOT EXISTS platform_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
  db.prepare("INSERT INTO platform_meta (key, value) VALUES ('workspace_id', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(workspaceId);
};
const tables = (db: DatabaseSync) => (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as Array<{ name: string }>).map(({ name }) => name);
const master = (db: DatabaseSync) => db.prepare("SELECT type, name, tbl_name, sql FROM sqlite_master ORDER BY name").all();
const columns = (db: DatabaseSync, table: string) => (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map(({ name }) => name);
/** Each table's rows by their workspace id. */
const labels = (db: DatabaseSync, names: string[]) => Object.fromEntries(names.map((name) => [name,
  Object.fromEntries((db.prepare(`SELECT ifnull(workspace_id, 'NULL') AS ws, count(*) AS n FROM ${name} GROUP BY 1`).all() as Array<{ ws: string; n: number }>).map(({ ws, n }) => [ws, n]))]));
const meta = (db: DatabaseSync, key: string) => db.prepare("SELECT value, workspace_id FROM people_meta WHERE key = ?").get(key);
const rows = (db: DatabaseSync, names: string[]) => Object.fromEntries(names.map((name) => [name, db.prepare(`SELECT * FROM ${name} ORDER BY rowid`).all()]));

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "omb-people-org-"));
  file = join(dir, PEOPLE_FILE);
});
afterEach(async () => {
  vi.restoreAllMocks();
  for (const one of open.splice(0)) one.close();
  await removeTempDir(dir);
});

describe("migration", () => {
  it("5: one open adds the column to all 12 tables and labels every row with agent-platform.db's id; a second open changes nothing", () => {
    const old = tables(baseFile());
    expect(old).toHaveLength(12);
    const platform = openPlatformDb(platformDbPath(dir));
    const P = platform.workspaceId;
    platform.close();

    start();
    const db = raw();
    for (const table of old) expect(columns(db, table)).toContain("workspace_id");
    const labelled = labels(db, TENANT);
    for (const table of old) expect(labelled[table]![P], table).toBeGreaterThan(0);
    for (const table of TENANT) expect(Object.keys(labelled[table]!).filter((ws) => ws !== P), table).toEqual([]);
    expect([meta(db, "workspace_id"), meta(db, "tenancy"), meta(db, "workspace_previous")]).toEqual([{ value: P, workspace_id: P }, { value: "1", workspace_id: P }, undefined]);

    const version = () => (db.prepare("PRAGMA data_version").get() as { data_version: number }).data_version;
    const before = [version(), master(db), rows(db, TENANT)];
    start();
    expect([version(), master(db), rows(db, TENANT)]).toEqual(before);
  });

  it("6: a failure after the 6th ALTER leaves the file as it was, and the next open completes", () => {
    // A roles/phase34 file: the new tables (sites, permission_delegations) and their meta rows are made in adoption's
    // transaction (SPEC-P6 §2.1), so they too are undone.
    const db = phase34File();
    const before = [master(db), rows(db, tables(db))];
    const exec = DatabaseSync.prototype.exec;
    let alters = 0;
    vi.spyOn(DatabaseSync.prototype, "exec").mockImplementation(function (this: DatabaseSync, sql: string) {
      if (sql.startsWith("ALTER TABLE") && ++alters > 6) throw new Error("disk I/O error");
      return exec.call(this, sql);
    });
    expect(() => store()).toThrow("people: could not add organisation ids to people.db (disk I/O error). Nothing was changed; the server did not start.");
    expect(alters).toBe(7);
    expect([master(db), rows(db, tables(db))]).toEqual(before);
    expect(tables(db)).not.toContain("sites");
    expect(tables(db)).not.toContain("permission_delegations");
    for (const table of tables(db)) expect(columns(db, table)).not.toContain("workspace_id");

    vi.restoreAllMocks();
    const people = store();
    expect(meta(db, "workspace_id")).toEqual({ value: expect.stringMatching(WS), workspace_id: expect.stringMatching(WS) });
    expect(people.list().map((person) => person.email)).toEqual(["owner@clinic.example", "admin@clinic.example", "staff@clinic.example"]);
  });

  it("7: with no agent-platform.db people.db mints the id and agent-platform.db then stores it; with one, people.db takes its id", async () => {
    start();
    const Q = peopleWorkspaceId(platformDbPath(dir));
    expect(Q).toMatch(WS);
    expect(existsSync(platformDbPath(dir))).toBe(false);
    const platform = openPlatformDb(platformDbPath(dir));
    expect(platform.workspaceId).toBe(Q);
    platform.close();
    expect(platformWorkspaceId(dir)).toBe(Q);

    const other = mkdtempSync(join(tmpdir(), "omb-people-org-"));
    try {
      const first = openPlatformDb(platformDbPath(other));
      first.close();
      createPeopleStore(join(other, PEOPLE_FILE)).close();
      expect(first.workspaceId).not.toBe(Q);
      expect(peopleWorkspaceId(platformDbPath(other))).toBe(first.workspaceId);
    } finally {
      await removeTempDir(other);
    }
  });

  it("labels what this server writes, so the next start finds no older server's rows and leaves the file as it was", () => {
    const people = createPeopleStore(file, { now: () => 1_000 });
    const owner = people.create({ email: "owner@clinic.example", role: "owner" });
    people.permissions.write(people.permissions.generation(), { kind: "role.create", id: ROLE, name: "Front desk", description: "" }, owner.id);
    people.setMeta("platform_removed:old@clinicle.example", "4");
    people.markSupportSeen(owner.id, 5);
    people.close();
    const db = raw();
    const before = [master(db), rows(db, TENANT)];
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    start();
    expect(log).not.toHaveBeenCalled();
    expect([master(db), rows(db, TENANT)]).toEqual(before);
    for (const [table, counts] of Object.entries(labels(db, TENANT))) expect(Object.keys(counts).filter((ws) => ws === "NULL"), table).toEqual([]);
  });

  it("reads either file's id read-only and never throws: a missing file, table or row is null, and nothing is created", () => {
    expect([platformWorkspaceId(dir), peopleWorkspaceId(platformDbPath(dir)), peopleWorkspaceId(":memory:")]).toEqual([null, null, null]);
    expect([existsSync(platformDbPath(dir)), existsSync(file)]).toEqual([false, false]);
    raw(platformDbPath(dir)).exec("CREATE TABLE other (x)");
    raw().exec("CREATE TABLE people_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
    expect([platformWorkspaceId(dir), peopleWorkspaceId(platformDbPath(dir))]).toEqual([null, null]);
  });

  it("reads a closed WAL file without leaving a -wal or -shm beside it", () => {
    openPlatformDb(platformDbPath(dir)).close();
    start();
    const beside = () => [platformDbPath(dir), file].flatMap((path) => [`${path}-wal`, `${path}-shm`]).filter((path) => existsSync(path));
    expect(beside()).toEqual([]);
    const P = platformWorkspaceId(dir);
    expect(P).toMatch(WS);
    expect(peopleWorkspaceId(platformDbPath(dir))).toBe(P);
    expect(beside()).toEqual([]);
  });

  it("reads an open file's id through its -wal", () => {
    const people = store();
    expect(existsSync(`${file}-wal`)).toBe(true);
    expect(peopleWorkspaceId(platformDbPath(dir))).toBe(people.workspaceId);
  });

  it("6: an error SQLite rolled back by itself is the one the start names, not the ROLLBACK after it", () => {
    baseFile();
    const exec = DatabaseSync.prototype.exec;
    vi.spyOn(DatabaseSync.prototype, "exec").mockImplementation(function (this: DatabaseSync, sql: string) {
      if (!sql.startsWith("ALTER TABLE")) return exec.call(this, sql);
      exec.call(this, "ROLLBACK");
      throw new Error("database or disk is full");
    });
    expect(() => store()).toThrow("people: could not add organisation ids to people.db (database or disk is full). Nothing was changed; the server did not start.");
  });
});

describe("adoption", () => {
  it("8, 8b: a restored agent-platform.db's id is adopted on every tenant table and the schema strings' meta rows; a third id stays as it was", () => {
    baseFile();
    platformFile("ws_A");
    start();
    raw().exec("INSERT INTO routine_authors (routine_id, person_id, created_at, workspace_id) VALUES ('rt_other', 'u_other', 1, 'ws_C')");
    // A hand-over of this clinic (SPEC-P6 D-0 item 2): adoption relabels it with the rest, so it stays in effect.
    raw().exec(`INSERT INTO permission_delegations (id, workspace_id, permission, delegator_id, delegate_id, starts_at, ends_at, created_at)
      VALUES ('dl_aaaaaaaaaaaaaaaa', 'ws_A', 'departments.approve', 'u_admin', 'u_owner', 1, 2, 1)`);
    platformFile("ws_B");
    const log = vi.spyOn(console, "log").mockImplementation(() => {});

    start();
    expect(log.mock.calls).toEqual([["people: people.db now belongs to workspace ws_B (agent-platform.db); it belonged to ws_A."]]);
    const db = raw();
    const labelled = labels(db, TENANT);
    for (const table of TENANT) expect(labelled[table]!.ws_A, table).toBeUndefined();
    expect(labelled.routine_authors).toEqual({ ws_B: 1, ws_C: 1 });
    expect(labelled.people).toEqual({ ws_B: 3 });
    expect([labelled.permission_delegations, labelled.sites]).toEqual([{ ws_B: 1 }, { ws_B: 1 }]);
    expect([meta(db, "workspace_id"), meta(db, "workspace_previous")]).toEqual([{ value: "ws_B", workspace_id: "ws_B" }, { value: "ws_A", workspace_id: "ws_B" }]);
    // SPEC-LEFTOVERS L8's permissions_role_aliases is a schema string's meta row too, so adoption relabels it.
    for (const key of ["schema", "support_log", "permissions_schema", "permissions_generation", "permissions_role_items", "permissions_api_tools", "permissions_role_aliases",
      "permissions_delegations", "sites", "tenancy"]) {
      expect(meta(db, key), key).toEqual({ value: expect.any(String), workspace_id: "ws_B" });
    }

    log.mockClear();
    start();
    expect(log).not.toHaveBeenCalled();
    expect(meta(db, "workspace_previous")).toEqual({ value: "ws_A", workspace_id: "ws_B" });
  });
});

describe("rolling back", () => {
  it("9: the phase-base statements read a migrated file as before, their writes leave the id NULL, and the next open labels them", () => {
    // A roles/phase34 file, so each tenant table holds a row to label.
    const old = phase34File();
    const reads = (db: DatabaseSync) => [baseList(db), baseOwner(db), baseCounts(db)];
    const before = JSON.parse(JSON.stringify(reads(old)));
    platformFile("ws_A");
    start();
    const db = raw();
    const strip = (value: unknown) => JSON.parse(JSON.stringify(value, (key, field) => (key === "workspace_id" ? undefined : field)));
    expect(strip(reads(db))).toEqual(before);

    db.prepare(P6_BASE_INSERT_PERSON).run("u_new", "new@clinic.example", "New", "staff", null, 0, null, 10, "u_owner", 10, 0);
    db.prepare(P6_BASE_REMOVED_PLATFORM).run("platform_removed:old@clinicle.example", "11");
    db.prepare(P6_BASE_MARK_SEEN).run("u_new", 12);
    db.prepare(P6_BASE_MARK_SEEN).run("u_admin", 12);
    db.prepare(P6_BASE_ROUTINE_AUTHOR).run("rt_2", "u_new", 13);
    expect(labels(db, ["people", "people_meta", "support_notice_seen", "routine_authors"])).toMatchObject({
      people: { ws_A: 3, NULL: 1 }, people_meta: { NULL: 1 }, support_notice_seen: { ws_A: 1, NULL: 1 }, routine_authors: { ws_A: 1, NULL: 1 },
    });
    const log = vi.spyOn(console, "log").mockImplementation(() => {});

    const people = store();
    expect(log.mock.calls).toEqual([["people: labelled 4 rows an older server wrote."]]);
    // permission_delegations is born scoped and this file has no hand-over, so it holds no row to label.
    for (const [table, counts] of Object.entries(labels(db, TENANT.filter((name) => name !== "permission_delegations")))) expect(Object.keys(counts), table).toEqual(["ws_A"]);
    expect(people.byEmail("new@clinic.example")?.id).toBe("u_new");
    expect([people.supportSeen("u_admin"), people.removedPlatforms(), people.permissions.routineAuthor("rt_2")]).toEqual([12, ["old@clinicle.example"], "u_new"]);
  });

  it("5, 9 (L8): a roles/phase34 file with saved role aliases gains the column and its rows are labelled; that server still reads and replaces them, and the next open labels its rows", () => {
    const old = phase34File();
    old.prepare(P34_ALIASES_INSERT).run("Store Manager", "r_bbbbbbbbbbbbbbbb", 9, "u_owner");
    const before = master(old);
    const aliases = (db: DatabaseSync) => db.prepare(P34_ALIASES_READ).all();
    const saved = JSON.parse(JSON.stringify(aliases(old)));
    platformFile("ws_A");

    const people = createPeopleStore(file, { now: () => 1_000 });
    const db = raw();
    expect(columns(db, "permission_role_aliases")).toContain("workspace_id");
    // The column is the table's only change: no rebuild, the primary key and the CREATE statement otherwise as they were.
    const ofTable = (entries: unknown[]) => (entries as Array<{ tbl_name: string; sql: string | null }>).filter(({ tbl_name }) => tbl_name === "permission_role_aliases")
      .map((entry) => ({ ...entry, sql: entry.sql?.replace(", workspace_id TEXT", "") ?? null }));
    expect(ofTable(master(db))).toEqual(ofTable(before));
    expect((master(db) as typeof before).find(({ name }) => name === "permission_role_aliases")!.sql).toContain(", workspace_id TEXT");
    expect(labels(db, ["permission_role_aliases"])).toEqual({ permission_role_aliases: { ws_A: 2 } });
    expect(meta(db, "permissions_role_aliases")).toEqual({ value: "1", workspace_id: "ws_A" });
    expect(people.permissions.aliases()).toEqual([{ name: "Store Manager", roleIds: [ROLE, "r_bbbbbbbbbbbbbbbb"] }]);
    people.close();

    // The roles/phase34 server on the migrated file: its open (the schema string) changes nothing, it reads the rows as
    // before, and its replacement leaves the id NULL.
    db.exec(P34_ALIASES_SCHEMA);
    expect(aliases(db)).toEqual(saved);
    db.prepare(P34_ALIASES_CLEAR).run();
    db.prepare(P34_ALIASES_INSERT).run("Warehouse Manager", ROLE, 10, "u_owner");
    expect(labels(db, ["permission_role_aliases"])).toEqual({ permission_role_aliases: { NULL: 1 } });

    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const again = store();
    expect(log.mock.calls).toEqual([["people: labelled 1 rows an older server wrote."]]);
    expect(labels(db, ["permission_role_aliases"])).toEqual({ permission_role_aliases: { ws_A: 1 } });
    expect(again.permissions.aliases()).toEqual([{ name: "Warehouse Manager", roleIds: [ROLE] }]);
  });

  it("10: the 12 tables' CREATE statements change only by the added column, the indexes not at all, and the data format stays 1", () => {
    const db = baseFile();
    const before = master(db) as Array<{ name: string; sql: string | null }>;
    start();
    const after = (master(db) as Array<{ name: string; sql: string | null }>).filter((entry) => before.some((kept) => kept.name === entry.name));
    for (const entry of after.filter(({ name }) => TENANT.includes(name))) expect(entry.sql, entry.name).toContain(", workspace_id TEXT");
    expect(after.map((entry) => (TENANT.includes(entry.name) ? { ...entry, sql: entry.sql!.replace(", workspace_id TEXT", "") } : entry))).toEqual(before);
    expect(DATA_FORMAT).toEqual({ writes: 1, reads: 1 });
  });
});
