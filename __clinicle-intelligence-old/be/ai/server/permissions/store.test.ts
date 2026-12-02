// The permission tables in people.db (SPEC §B-3.2, §B-4 tests 1 to 5, 7 and 8, §D-4 T9 and T10): an additive schema
// an older server reads unchanged, the store's writes (one generation, all or nothing, the clinic.access.* limits) and
// its fail-closed reading of rows it cannot parse (S-8).
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { DATA_FORMAT } from "../data-format.ts";
import { createPeopleStore, PEOPLE_FILE, PEOPLE_MAX, type PeopleStore } from "../people-store.ts";
import { removeTempDir } from "../testing/cleanup.ts";
import { BASE_SCHEMA, baseCounts, baseList, baseOwner } from "../testing/permissions-legacy/people-base.ts";
import { ACCESS_LIMITS, PermissionStoreError, type AccessLimits, type PermissionWrite } from "./store.ts";

const TABLES = ["permission_roles", "permission_role_members", "permission_grants", "department_requests", "routine_authors"];
const ROLE_A = "r_aaaaaaaaaaaaaaaa";
const ROLE_B = "r_bbbbbbbbbbbbbbbb";

let dir: string;
let file: string;
let limits: Partial<AccessLimits>;
const open: Array<PeopleStore | DatabaseSync> = [];
const store = () => {
  const made = createPeopleStore(file, { now: () => 1_000, accessLimits: () => limits });
  open.push(made);
  return made;
};
const raw = () => {
  const db = new DatabaseSync(file);
  open.push(db);
  return db;
};
const code = (fn: () => unknown) => {
  try {
    fn();
  } catch (error) {
    return error instanceof PermissionStoreError ? [error.code, error.max] : `not a PermissionStoreError: ${String(error)}`;
  }
  return "no error";
};
/** SPEC-P6 T12: a write that names a person names one of this clinic, so the made-up people these tests name are rows of it. */
const persons = (people: PeopleStore, ...ids: string[]) => {
  const db = raw();
  const insert = db.prepare("INSERT INTO people (id, email, role, created_at, updated_at, workspace_id) VALUES (?, ?, 'staff', 1, 1, ?)");
  // One transaction: a commit each would take seconds for the 5,001 of the PEOPLE_MAX test.
  db.exec("BEGIN");
  for (const id of ids) insert.run(id, `${id}@clinic.example`, people.workspaceId);
  db.exec("COMMIT");
};
const refused = (db: DatabaseSync, sql: string) => {
  try {
    db.exec(sql);
  } catch (error) {
    return String(error).includes("CHECK constraint failed") || String(error).includes("UNIQUE constraint failed");
  }
  return false;
};
/** Everything a file holds: its schema and every row of every table. */
const snapshot = (db: DatabaseSync) => {
  const master = db.prepare("SELECT type, name, tbl_name, sql FROM sqlite_master ORDER BY name").all() as Array<{ type: string; name: string }>;
  const tables = master.filter((entry) => entry.type === "table").map((entry) => entry.name);
  return { master, rows: Object.fromEntries(tables.map((name) => [name, db.prepare(`SELECT * FROM "${name}" ORDER BY rowid`).all()])) };
};
const role = (id: string, name: string): PermissionWrite => ({ kind: "role.create", id, name, description: "" });

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "omb-permission-store-"));
  file = join(dir, PEOPLE_FILE);
  limits = {};
});
afterEach(async () => {
  for (const one of open.splice(0)) one.close();
  await removeTempDir(dir);
});

describe("the schema", () => {
  it("gives a fresh people.db the five tables, both meta rows and no rows", () => {
    const people = store();
    const db = raw();
    const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>).map((entry) => entry.name);
    expect(tables).toEqual(expect.arrayContaining(TABLES));
    for (const table of TABLES) expect(db.prepare(`SELECT count(*) AS n FROM ${table}`).get()).toEqual({ n: 0 });
    expect([people.meta("schema"), people.meta("permissions_schema"), people.meta("permissions_generation")]).toEqual(["1", "1", "0"]);
    expect(people.permissions.generation()).toBe(0);
    expect(people.permissions.roles()).toEqual([]);
  });

  it("T9: adds to a phase-base people.db and changes nothing that was there, and a second open changes nothing", () => {
    const base = raw();
    base.exec(BASE_SCHEMA);
    base.exec(`INSERT INTO people (id, email, name, role, status, password_hash, created_at, updated_at) VALUES
      ('u_owner', 'owner@clinic.example', 'Owner', 'owner', 'active', 'hash-1', 1, 1),
      ('u_admin', 'admin@clinic.example', 'Admin', 'admin', 'active', NULL, 2, 2),
      ('u_staff', 'staff@clinic.example', 'Staff', 'staff', 'disabled', 'hash-3', 3, 3)`);
    base.exec(`INSERT INTO support_notices (id, at, action, actor_email, target_id, target_email, reason)
      VALUES ('sn_1', 5, 'password-reset', 'support@clinicle.example', 'u_staff', 'staff@clinic.example', 'asked by phone')`);
    base.exec("INSERT INTO support_notice_seen (person_id, seen_at) VALUES ('u_admin', 5)");
    const before = snapshot(base);

    store();
    const after = snapshot(raw());
    // SPEC-P6 T §3.2: and the organisation id, minted here (no agent-platform.db): a nullable column added after each
    // table's last column (its only change), labelling every row, and its two meta rows after the rest.
    const ws = (raw().prepare("SELECT value FROM people_meta WHERE key = 'workspace_id'").get() as { value: string }).value;
    expect(ws).toMatch(/^ws_[0-9a-f-]{36}$/);
    const labelled = (entry: object) => ({ ...entry, workspace_id: ws });
    const unaltered = (entry: { type: string; sql?: string }) => (entry.type === "table" ? { ...entry, sql: entry.sql!.replace(", workspace_id TEXT", "") } : entry);
    expect(after.master.filter((entry) => before.master.some((kept) => kept.name === entry.name)).map(unaltered)).toEqual(before.master);
    for (const table of ["people", "support_notices", "support_notice_seen"]) expect(after.rows[table]).toEqual(before.rows[table]!.map(labelled));
    // SPEC-P34 P3 §3.4: the support log's own meta row (S34-9), written by people-store.ts SCHEMA before PERMISSIONS_SCHEMA.
    // SPEC-P34 P4 §3.1: and permission_role_items' and permission_api_tools' own (S34-9), after Phase 0's two.
    // SPEC-LEFTOVERS L8: and permission_role_aliases' own. SPEC-P6 S: and permission_delegations' own (SPEC-P6 D), and sites' own (S-7), after it and before adoption's two.
    expect(after.rows.people_meta).toEqual([...before.rows.people_meta!, { key: "support_log", value: "1" }, { key: "permissions_schema", value: "1" }, { key: "permissions_generation", value: "0" },
      { key: "permissions_role_items", value: "1" }, { key: "permissions_api_tools", value: "1" }, { key: "permissions_role_aliases", value: "1" },
      { key: "permissions_delegations", value: "1" }, { key: "sites", value: "1" }, { key: "workspace_id", value: ws }, { key: "tenancy", value: "1" }].map(labelled));

    store();
    expect(snapshot(raw())).toEqual(after);
  });

  it("refuses each bad row and keeps an app role's deny", () => {
    store();
    const db = raw();
    const grant = (values: string) => `INSERT INTO permission_grants (subject_kind, subject_id, permission, scope, item_kind, item_id, effect, created_at, created_by) VALUES (${values}, 1, 'cli')`;
    expect(refused(db, grant("'person', 'u_1', 'bots.use', 'all', 'bot', NULL, 'allow'"))).toBe(true);
    expect(refused(db, grant("'person', 'u_1', 'bots.use', 'all', NULL, 'b1', 'allow'"))).toBe(true);
    expect(refused(db, grant("'person', 'u_1', 'bots.use', 'in', 'bot', 'b1', 'allow'"))).toBe(true);
    expect(refused(db, grant(`'role', '${ROLE_A}', 'bots.use', 'all', NULL, NULL, 'deny'`))).toBe(true);
    expect(refused(db, grant("'person', 'u_1', 'clinic-data.use', 'all', 'mapping-set', 'm1', 'allow'"))).toBe(true);
    expect(refused(db, grant("'role', 'staff', 'knowledge.use', 'all', 'knowledge-space', 'k1', 'deny'"))).toBe(true);
    expect(refused(db, grant("'person', 'u_1', 'bots.use', 'everywhere', NULL, NULL, 'allow'"))).toBe(true);
    expect(refused(db, grant("'role', 'staff', 'bots.use', 'all', NULL, NULL, 'deny'"))).toBe(false);
    expect(refused(db, grant("'person', 'u_1', 'knowledge.use', 'all', 'knowledge-space', 'k1', 'deny'"))).toBe(false);
    const request = (id: string) => `INSERT INTO department_requests (id, department, person_id, requested_by, requested_at, status) VALUES ('${id}', 'Ops', 'u_1', 'u_2', 1, 'pending')`;
    expect(refused(db, request("dr_1"))).toBe(false);
    expect(refused(db, request("dr_2"))).toBe(true);
  });
});

describe("writes", () => {
  it("refuses a stale generation and changes nothing; a write bumps it by one and tells the listeners once, after COMMIT", () => {
    const people = store();
    const seen: string[] = [];
    people.onChange(() => seen.push((raw().prepare("SELECT value FROM people_meta WHERE key = 'permissions_generation'").get() as { value: string }).value));
    expect(people.permissions.write(0, role(ROLE_A, "Front desk"), "u_admin")).toBe(1);
    expect(seen).toEqual(["1"]);
    expect(code(() => people.permissions.write(0, role(ROLE_B, "Billing"), "u_admin"))).toEqual(["access_stale", undefined]);
    expect(people.permissions.roles().map((entry) => entry.id)).toEqual([ROLE_A]);
    expect([people.permissions.generation(), seen]).toEqual([1, ["1"]]);
    expect(people.permissions.role(ROLE_A)).toEqual({ id: ROLE_A, name: "Front desk", description: "", createdAt: 1_000, createdBy: "u_admin", updatedAt: 1_000, updatedBy: "u_admin" });
  });

  it("stores grants, members and role changes, and reads back only live roles", () => {
    const people = store();
    const { permissions } = people;
    persons(people, "u_1", "u_2");
    let version = permissions.write(0, { kind: "batch", writes: [role(ROLE_A, "Front desk"), role(ROLE_B, "Billing")] }, "u_admin");
    version = permissions.write(version, { kind: "grants", subject: { kind: "role", id: ROLE_A }, set: [
      { key: "clinic-data.export", scope: "in", effect: "allow" },
      { key: "bots.use", scope: "all", item: { kind: "bot", id: "finance-bot" }, effect: "allow" },
    ] }, "u_admin");
    version = permissions.write(version, { kind: "grants", subject: { kind: "role", id: "staff" }, set: [{ key: "bots.use", scope: "in", effect: "deny" }] }, "u_admin");
    version = permissions.write(version, { kind: "grants", subject: { kind: "person", id: "u_1" }, set: [
      { key: "bots.use", scope: "in", effect: "allow" },
      { key: "knowledge.use", scope: "all", item: { kind: "knowledge-space", id: "k1" }, effect: "deny" },
    ] }, "u_admin");
    version = permissions.write(version, { kind: "members", roleId: ROLE_A, add: ["u_1", "u_2"], remove: [] }, "u_admin");
    version = permissions.write(version, { kind: "members", roleId: ROLE_B, add: ["u_1"], remove: [] }, "u_admin");
    version = permissions.write(version, { kind: "role.update", id: ROLE_B, name: "Billing desk" }, "u_owner");
    expect(version).toBe(7);
    expect(permissions.grantsOf("role", ROLE_A)).toEqual([
      { key: "clinic-data.export", scope: "in", effect: "allow" },
      { key: "bots.use", scope: "all", item: { kind: "bot", id: "finance-bot" }, effect: "allow" },
    ]);
    expect(permissions.grantsOf("role", "staff")).toEqual([{ key: "bots.use", scope: "in", effect: "deny" }]);
    expect(permissions.rolesOf("u_1")).toEqual([ROLE_A, ROLE_B]);
    expect(permissions.membersOf(ROLE_A)).toEqual(["u_1", "u_2"]);
    expect(permissions.role(ROLE_B)).toMatchObject({ name: "Billing desk", updatedBy: "u_owner" });

    version = permissions.write(version, { kind: "grants", subject: { kind: "person", id: "u_1" }, set: [{ key: "bots.use", scope: "all", effect: "clear" }] }, "u_admin");
    expect(permissions.grantsOf("person", "u_1")).toEqual([{ key: "knowledge.use", scope: "all", item: { kind: "knowledge-space", id: "k1" }, effect: "deny" }]);
    version = permissions.write(version, { kind: "members", roleId: ROLE_A, add: [], remove: ["u_2"] }, "u_admin");
    expect(permissions.membersOf(ROLE_A)).toEqual(["u_1"]);
  });

  it("refuses changes of the wrong shape, an unknown role and a bad or taken name", () => {
    const people = store();
    const { permissions } = people;
    persons(people, "u_1");
    permissions.write(0, role(ROLE_A, "Front desk"), "u_admin");
    const grants = (subject: { kind: "role" | "person"; id: string }, entry: Record<string, unknown>) =>
      code(() => permissions.write(1, { kind: "grants", subject, set: [entry as never] }, "u_admin"));
    expect(grants({ kind: "role", id: ROLE_A }, { key: "bots.use", scope: "all", effect: "deny" })).toEqual(["bad_change", undefined]);
    expect(grants({ kind: "person", id: "u_1" }, { key: "access.edit", scope: "in", effect: "allow" })).toEqual(["bad_change", undefined]);
    expect(grants({ kind: "person", id: "u_1" }, { key: "rooms.use", scope: "all", item: { kind: "bot", id: "b1" }, effect: "allow" })).toEqual(["bad_change", undefined]);
    expect(grants({ kind: "person", id: "u_1" }, { key: "bots.use", scope: "in", item: { kind: "bot", id: "b1" }, effect: "allow" })).toEqual(["bad_change", undefined]);
    expect(grants({ kind: "person", id: "u_1" }, { key: "clinic-data.use", scope: "all", item: { kind: "mapping-set", id: "m1" }, effect: "allow" })).toEqual(["bad_change", undefined]);
    expect(grants({ kind: "person", id: "u_1" }, { key: "owner-backups.view", scope: "all", effect: "allow" })).toEqual(["bad_change", undefined]);
    expect(grants({ kind: "person", id: "u_1" }, { key: "system.unlisted", scope: "all", effect: "allow" })).toEqual(["bad_change", undefined]);
    expect(grants({ kind: "person", id: "u_1" }, { key: "gone.view", scope: "all", effect: "allow" })).toEqual(["bad_change", undefined]);
    expect(grants({ kind: "role", id: ROLE_B }, { key: "bots.use", scope: "all", effect: "allow" })).toEqual(["unknown_role", undefined]);
    expect(code(() => permissions.write(1, { kind: "members", roleId: ROLE_B, add: ["u_1"], remove: [] }, "u_admin"))).toEqual(["unknown_role", undefined]);
    expect(code(() => permissions.write(1, role(ROLE_B, "  "), "u_admin"))).toEqual(["role_name_invalid", undefined]);
    expect(code(() => permissions.write(1, role(ROLE_B, "x".repeat(61)), "u_admin"))).toEqual(["role_name_invalid", undefined]);
    expect(code(() => permissions.write(1, role(ROLE_B, " FRONT desk "), "u_admin"))).toEqual(["role_name_taken", undefined]);
    expect(code(() => permissions.write(1, role("r_short", "Billing"), "u_admin"))).toEqual(["bad_change", undefined]);
    expect(permissions.generation()).toBe(1);
  });

  it("commits none of a batch with one invalid write", () => {
    const people = store();
    const { permissions } = people;
    persons(people, "u_1");
    expect(code(() => permissions.write(0, { kind: "batch", writes: [
      role(ROLE_A, "Front desk"),
      { kind: "grants", subject: { kind: "person", id: "u_1" }, set: [{ key: "bots.use", scope: "in", effect: "allow" }] },
      { kind: "members", roleId: ROLE_B, add: ["u_1"], remove: [] },
    ] }, "u_admin"))).toEqual(["unknown_role", undefined]);
    expect([permissions.generation(), permissions.roles(), permissions.grantsOf("person", "u_1")]).toEqual([0, [], []]);
  });

  it("deletes a role with its members and grants; its name comes free, its id never", () => {
    const people = store();
    const { permissions } = people;
    persons(people, "u_1");
    let version = permissions.write(0, role(ROLE_A, "Front desk"), "u_admin");
    version = permissions.write(version, { kind: "batch", writes: [
      { kind: "grants", subject: { kind: "role", id: ROLE_A }, set: [{ key: "rooms.create", scope: "all", effect: "allow" }] },
      { kind: "members", roleId: ROLE_A, add: ["u_1"], remove: [] },
    ] }, "u_admin");
    version = permissions.write(version, { kind: "role.delete", id: ROLE_A }, "u_admin");
    expect([permissions.roles(), permissions.role(ROLE_A), permissions.rolesOf("u_1"), permissions.membersOf(ROLE_A), permissions.grantsOf("role", ROLE_A)]).toEqual([[], undefined, [], [], []]);
    expect((raw().prepare("SELECT deleted_at FROM permission_roles WHERE id = ?").get(ROLE_A) as { deleted_at: number }).deleted_at).toBe(1_000);
    expect(code(() => permissions.write(version, role(ROLE_A, "Again"), "u_admin"))).toEqual(["bad_change", undefined]);
    expect(code(() => permissions.write(version, { kind: "role.delete", id: ROLE_A }, "u_admin"))).toEqual(["unknown_role", undefined]);
    expect(permissions.write(version, role(ROLE_B, "Front desk"), "u_admin")).toBe(version + 1);
  });

  it("copies a clinic role's allows into a new one", () => {
    const { permissions } = store();
    let version = permissions.write(0, role(ROLE_A, "Front desk"), "u_admin");
    version = permissions.write(version, { kind: "grants", subject: { kind: "role", id: ROLE_A }, set: [{ key: "activity.view", scope: "all", effect: "allow" }] }, "u_admin");
    permissions.write(version, { kind: "role.create", id: ROLE_B, name: "Copy of Front desk", description: "", copyOf: ROLE_A }, "u_admin");
    expect(permissions.grantsOf("role", ROLE_B)).toEqual(permissions.grantsOf("role", ROLE_A));
    expect(code(() => permissions.write(version + 1, { kind: "role.create", id: "r_cccccccccccccccc", name: "Copy", description: "", copyOf: "r_dddddddddddddddd" }, "u_admin"))).toEqual(["unknown_role", undefined]);
  });
});

describe("the limits", () => {
  it("refuses one over each clinic.access.* setting with its max, and a changed setting applies at the next write", () => {
    expect(ACCESS_LIMITS).toEqual({ rolesMax: 500, grantsPerSubjectMax: 2000, pendingRequestsMax: 1000, apiToolsMax: 100 });
    const people = store();
    const { permissions } = people;
    persons(people, "u_1", "u_2");
    limits = { rolesMax: 1, grantsPerSubjectMax: 1, pendingRequestsMax: 1 };
    let version = permissions.write(0, role(ROLE_A, "Front desk"), "u_admin");
    expect(code(() => permissions.write(version, role(ROLE_B, "Billing"), "u_admin"))).toEqual(["limit_reached", 1]);
    const person = (key: "bots.use" | "rooms.create", effect: "allow" | "clear"): PermissionWrite =>
      ({ kind: "grants", subject: { kind: "person", id: "u_1" }, set: [{ key, scope: "all", effect }] });
    version = permissions.write(version, person("bots.use", "allow"), "u_admin");
    expect(code(() => permissions.write(version, person("rooms.create", "allow"), "u_admin"))).toEqual(["limit_reached", 1]);
    permissions.openRequest({ department: "Ops", personId: "u_1", by: "u_head" });
    expect(code(() => permissions.openRequest({ department: "Ops", personId: "u_2", by: "u_head" }))).toEqual(["limit_reached", 1]);

    limits = { rolesMax: 2, grantsPerSubjectMax: 2, pendingRequestsMax: 2 };
    version = permissions.write(version, role(ROLE_B, "Billing"), "u_admin");
    version = permissions.write(version, person("rooms.create", "allow"), "u_admin");
    expect(permissions.openRequest({ department: "Ops", personId: "u_2", by: "u_head" }).created).toBe(true);
    // Lowered below what is stored: removing still works.
    limits = { grantsPerSubjectMax: 1 };
    expect(permissions.write(version, person("rooms.create", "clear"), "u_admin")).toBe(version + 1);
  });

  it("keeps a copied role within grantsPerSubjectMax", () => {
    const { permissions } = store();
    let version = permissions.write(0, role(ROLE_A, "Front desk"), "u_admin");
    version = permissions.write(version, { kind: "grants", subject: { kind: "role", id: ROLE_A }, set: [
      { key: "activity.view", scope: "all", effect: "allow" }, { key: "rooms.create", scope: "all", effect: "allow" },
    ] }, "u_admin");
    limits = { grantsPerSubjectMax: 1 };
    expect(code(() => permissions.write(version, { kind: "role.create", id: ROLE_B, name: "Copy", description: "", copyOf: ROLE_A }, "u_admin"))).toEqual(["limit_reached", 1]);
    expect(permissions.role(ROLE_B)).toBeUndefined();
    limits = { grantsPerSubjectMax: 2 };
    expect(permissions.write(version, { kind: "role.create", id: ROLE_B, name: "Copy", description: "", copyOf: ROLE_A }, "u_admin")).toBe(version + 1);
  });

  it("keeps a role's members within PEOPLE_MAX", () => {
    const people = store();
    const { permissions } = people;
    permissions.write(0, role(ROLE_A, "Front desk"), "u_admin");
    const many = Array.from({ length: PEOPLE_MAX + 1 }, (_, index) => `u_${index}`);
    persons(people, ...many);
    expect(code(() => permissions.write(1, { kind: "members", roleId: ROLE_A, add: many, remove: [] }, "u_admin"))).toEqual(["limit_reached", PEOPLE_MAX]);
    expect(permissions.membersOf(ROLE_A)).toEqual([]);
  });
});

describe("reading what it cannot parse (S-8)", () => {
  it("ignores such an allow and applies such a deny to the whole key", () => {
    const people = store();
    const { permissions } = people;
    const db = raw();
    db.exec("PRAGMA ignore_check_constraints = ON");
    const row = (permission: string, scope: string, kind: string | null, effect: string) =>
      db.prepare("INSERT INTO permission_grants (subject_kind, subject_id, permission, scope, item_kind, item_id, effect, created_at, created_by, workspace_id) VALUES ('person', 'u_1', ?, ?, ?, ?, ?, 1, 'cli', ?)")
        .run(permission, scope, kind, kind === null ? null : "x1", effect, people.workspaceId);
    row("bots.view", "own", null, "allow");
    row("bots.edit", "everywhere", null, "allow");
    row("rooms.view", "all", "bot", "allow");
    row("gone.view", "all", null, "allow");
    row("gone.edit", "all", null, "deny");
    row("bots.use", "own", null, "deny");
    row("rooms.use", "all", "bot", "deny");
    row("bots.create", "all", "gadget", "deny");
    row("bots.delete", "all", null, "maybe");
    row("activity.view", "all", null, "allow");
    expect(permissions.grantsOf("person", "u_1")).toEqual([
      { key: "bots.use", scope: "all", effect: "deny" },
      { key: "rooms.use", scope: "all", effect: "deny" },
      { key: "bots.create", scope: "all", effect: "deny" },
      { key: "bots.delete", scope: "all", effect: "deny" },
      { key: "activity.view", scope: "all", effect: "allow" },
    ]);
  });

  it("drops members of a deleted role and reads a role's rows only while it lives", () => {
    const people = store();
    const { permissions } = people;
    permissions.write(0, role(ROLE_A, "Front desk"), "u_admin");
    raw().exec(`UPDATE permission_roles SET deleted_at = 5; INSERT INTO permission_role_members (role_id, person_id, added_at, added_by, workspace_id)
      VALUES ('${ROLE_A}', 'u_1', 1, 'cli', '${people.workspaceId}'), ('r_zzzzzzzzzzzzzzzz', 'u_1', 1, 'cli', '${people.workspaceId}')`);
    expect([permissions.rolesOf("u_1"), permissions.membersOf(ROLE_A)]).toEqual([[], []]);
  });
});

describe("a clinic role's knowledge spaces and mapping sets (SPEC-P34 P4 §3.1, §4 tests 1 to 3)", () => {
  const SET = { kind: "mapping-set" as const, id: "ms_a" };
  const SPACE = { kind: "knowledge-space" as const, id: "k_a" };
  const items = () => raw().prepare("SELECT role_id, permission, item_kind, item_id, created_at, created_by FROM permission_role_items ORDER BY rowid").all();

  it("1: a fresh people.db has permission_role_items, empty, and its own meta row; permissions_schema stays 1", () => {
    const people = store();
    expect(items()).toEqual([]);
    expect([people.meta("permissions_role_items"), people.meta("permissions_schema")]).toEqual(["1", "1"]);
    const db = raw();
    expect(refused(db, `INSERT INTO permission_role_items (role_id, permission, item_kind, item_id, created_at, created_by) VALUES ('staff', 'clinic-data.use', 'mapping-set', 'ms_a', 1, 'cli')`)).toBe(true);
    expect(refused(db, `INSERT INTO permission_role_items (role_id, permission, item_kind, item_id, created_at, created_by) VALUES ('${ROLE_A}', 'knowledge.use', 'mapping-set', 'ms_a', 1, 'cli')`)).toBe(true);
    expect(refused(db, `INSERT INTO permission_role_items (role_id, permission, item_kind, item_id, created_at, created_by) VALUES ('${ROLE_A}', 'clinic-data.use', 'api-tool', 't_a', 1, 'cli')`)).toBe(true);
    expect(refused(db, `INSERT INTO permission_role_items (role_id, permission, item_kind, item_id, created_at, created_by) VALUES ('${ROLE_A}', 'clinic-data.use', 'mapping-set', 'ms_a', 1, 'cli')`)).toBe(false);
  });

  it("2: a clinic role's allow lands in permission_role_items and reads back with its grants; a person's, Staff's or a deny is refused", () => {
    const people = store();
    const { permissions } = people;
    persons(people, "u_1");
    let version = permissions.write(0, role(ROLE_A, "Finance"), "u_admin");
    version = permissions.write(version, { kind: "grants", subject: { kind: "role", id: ROLE_A }, set: [
      { key: "activity.view", scope: "all", effect: "allow" },
      { key: "clinic-data.use", scope: "all", item: SET, effect: "allow" },
      { key: "knowledge.use", scope: "all", item: SPACE, effect: "allow" },
    ] }, "u_admin");
    expect(items()).toEqual([
      { role_id: ROLE_A, permission: "clinic-data.use", item_kind: "mapping-set", item_id: "ms_a", created_at: 1_000, created_by: "u_admin" },
      { role_id: ROLE_A, permission: "knowledge.use", item_kind: "knowledge-space", item_id: "k_a", created_at: 1_000, created_by: "u_admin" },
    ]);
    expect(raw().prepare("SELECT count(*) AS n FROM permission_grants").get()).toEqual({ n: 1 });
    expect(permissions.grantsOf("role", ROLE_A)).toEqual([
      { key: "activity.view", scope: "all", effect: "allow" },
      { key: "clinic-data.use", scope: "all", item: SET, effect: "allow" },
      { key: "knowledge.use", scope: "all", item: SPACE, effect: "allow" },
    ]);
    const grant = (subject: { kind: "role" | "person"; id: string }, effect: "allow" | "deny") =>
      code(() => permissions.write(version, { kind: "grants", subject, set: [{ key: "clinic-data.use", scope: "all", item: SET, effect }] }, "u_admin"));
    expect(grant({ kind: "person", id: "u_1" }, "allow")).toEqual(["bad_change", undefined]);
    expect(grant({ kind: "role", id: "staff" }, "allow")).toEqual(["bad_change", undefined]);
    expect(grant({ kind: "role", id: ROLE_A }, "deny")).toEqual(["bad_change", undefined]);
    expect(permissions.generation()).toBe(version);
  });

  it("3: clear deletes the row, the role's end takes its rows, a copy keeps them, and they count toward grantsPerSubjectMax", () => {
    const { permissions } = store();
    let version = permissions.write(0, role(ROLE_A, "Finance"), "u_admin");
    const set = (effect: "allow" | "clear", item: { kind: "mapping-set" | "knowledge-space"; id: string } = SET): PermissionWrite =>
      ({ kind: "grants", subject: { kind: "role", id: ROLE_A }, set: [{ key: item.kind === "mapping-set" ? "clinic-data.use" : "knowledge.use", scope: "all", item, effect }] });
    version = permissions.write(version, set("allow"), "u_admin");
    version = permissions.write(version, set("allow"), "u_admin");
    expect(items()).toHaveLength(1);
    version = permissions.write(version, set("clear"), "u_admin");
    expect([items(), permissions.grantsOf("role", ROLE_A)]).toEqual([[], []]);

    limits = { grantsPerSubjectMax: 1 };
    version = permissions.write(version, set("allow"), "u_admin");
    expect(code(() => permissions.write(version, set("allow", SPACE), "u_admin"))).toEqual(["limit_reached", 1]);
    expect(code(() => permissions.write(version, { kind: "grants", subject: { kind: "role", id: ROLE_A }, set: [{ key: "activity.view", scope: "all", effect: "allow" }] }, "u_admin")))
      .toEqual(["limit_reached", 1]);
    limits = {};
    version = permissions.write(version, { kind: "role.create", id: ROLE_B, name: "Copy of Finance", description: "", copyOf: ROLE_A }, "u_admin");
    expect(permissions.grantsOf("role", ROLE_B)).toEqual([{ key: "clinic-data.use", scope: "all", item: SET, effect: "allow" }]);
    permissions.write(version, { kind: "role.delete", id: ROLE_A }, "u_admin");
    expect([permissions.grantsOf("role", ROLE_A), items().map((row) => (row as { role_id: string }).role_id)]).toEqual([[], [ROLE_B]]);
  });
});

describe("the API tools checked by role (SPEC-P34 P4 §3.1, §4 tests 1 and 4)", () => {
  const rows = () => raw().prepare("SELECT id, name, created_at, created_by FROM permission_api_tools ORDER BY rowid").all();

  it("1: a fresh people.db has permission_api_tools, empty, and its own meta row; an id is a task tool's or an MCP one", () => {
    const people = store();
    expect([rows(), people.meta("permissions_api_tools"), people.meta("permissions_schema")]).toEqual([[], "1", "1"]);
    const db = raw();
    const insert = (id: string, name = "Lookup") => `INSERT INTO permission_api_tools (id, name, created_at, created_by) VALUES ('${id}', '${name}', 1, 'cli')`;
    expect([refused(db, insert("t_a")), refused(db, insert("mcp:")), refused(db, insert("tool_a", " ")), refused(db, insert("tool_a")), refused(db, insert("mcp:srv"))])
      .toEqual([true, true, true, false, false]);
  });

  it("4: apiTool.set and apiTool.delete bump the generation and tell the listeners; apiToolsMax and an unknown id are refused", () => {
    const people = store();
    const { permissions } = people;
    let told = 0;
    people.onChange(() => { told += 1; });
    let version = permissions.write(0, { kind: "apiTool.set", id: "mcp:clinic_api", name: "Clinic API" }, "u_admin");
    version = permissions.write(version, { kind: "apiTool.set", id: "mcp:clinic_api", name: "The clinic's API" }, "u_owner");
    expect([version, told, permissions.frames()]).toEqual([2, 2, ["access"]]);
    expect(permissions.apiTools()).toEqual([{ id: "mcp:clinic_api", name: "The clinic's API", createdAt: 1_000, createdBy: "u_admin" }]);
    expect(code(() => permissions.write(version, { kind: "apiTool.set", id: "mcp:Bad Name", name: "x" }, "u_admin"))).toEqual(["bad_change", undefined]);
    expect(code(() => permissions.write(version, { kind: "apiTool.set", id: "tool_lookup", name: "  " }, "u_admin"))).toEqual(["bad_change", undefined]);
    limits = { apiToolsMax: 1 };
    expect(code(() => permissions.write(version, { kind: "apiTool.set", id: "tool_lookup", name: "Lookup" }, "u_admin"))).toEqual(["limit_reached", 1]);
    // S34-2: the system's registration of a new connection is never lost to the limit (it would leave the connection open).
    version = permissions.write(version, { kind: "apiTool.set", id: "tool_auto", name: "Auto" }, "system");
    version = permissions.write(version, { kind: "apiTool.delete", id: "tool_auto" }, "u_admin");
    limits = {};
    version = permissions.write(version, { kind: "batch", writes: [
      { kind: "apiTool.set", id: "tool_lookup", name: "Lookup" }, { kind: "apiTool.set", id: "mcp:clinic_api:patients_search", name: "Patients search" },
    ] }, "u_admin");
    expect(permissions.apiTools().map(({ id }) => id)).toEqual(["mcp:clinic_api", "tool_lookup", "mcp:clinic_api:patients_search"]);
    version = permissions.write(version, { kind: "apiTool.delete", id: "tool_lookup" }, "u_admin");
    expect(code(() => permissions.write(version, { kind: "apiTool.delete", id: "tool_lookup" }, "u_admin"))).toEqual(["api_tool_unknown", undefined]);
    expect([permissions.generation(), permissions.apiTools().map(({ id }) => id)]).toEqual([version, ["mcp:clinic_api", "mcp:clinic_api:patients_search"]]);
  });
});

describe("the role mapping file's aliases (SPEC-LEFTOVERS L8)", () => {
  const rows = () => raw().prepare("SELECT name, role_id, created_at, created_by FROM permission_role_aliases ORDER BY rowid").all();

  it("a fresh people.db has permission_role_aliases, empty, and its own meta row; permissions_schema stays 1", () => {
    const people = store();
    expect([rows(), people.permissions.aliases(), people.meta("permissions_role_aliases"), people.meta("permissions_schema")]).toEqual([[], [], "1", "1"]);
    const db = raw();
    const insert = (name: string, roleId: string) => `INSERT INTO permission_role_aliases (name, role_id, created_at, created_by) VALUES ('${name}', '${roleId}', 1, 'cli')`;
    expect([refused(db, insert(" ", ROLE_A)), refused(db, insert("x".repeat(61), ROLE_A)), refused(db, insert("Store Manager", "r_short")),
      refused(db, insert("Store Manager", ROLE_A)), refused(db, insert("Store Manager", ROLE_A))]).toEqual([true, true, true, false, true]);
  });

  it("aliases.set replaces every saved alias in one write, read back in order; a deleted role's rows stay", () => {
    const people = store();
    const { permissions } = people;
    let told = 0;
    people.onChange(() => { told += 1; });
    let version = permissions.write(0, { kind: "batch", writes: [role(ROLE_A, "Store Manager Inventory"), role(ROLE_B, "Store Manager Pharmacy")] }, "u_admin");
    version = permissions.write(version, { kind: "aliases.set", aliases: [{ name: " Store Manager ", roleIds: [ROLE_A, ROLE_B] }, { name: "Inventory", roleIds: [ROLE_A] }] }, "u_admin");
    expect([version, told, permissions.frames()]).toEqual([2, 2, ["access"]]);
    expect(permissions.aliases()).toEqual([{ name: "Store Manager", roleIds: [ROLE_A, ROLE_B] }, { name: "Inventory", roleIds: [ROLE_A] }]);
    expect(rows()).toEqual([{ name: "Store Manager", role_id: ROLE_A, created_at: 1_000, created_by: "u_admin" }, { name: "Store Manager", role_id: ROLE_B, created_at: 1_000, created_by: "u_admin" },
      { name: "Inventory", role_id: ROLE_A, created_at: 1_000, created_by: "u_admin" }]);
    version = permissions.write(version, { kind: "aliases.set", aliases: [{ name: "Warehouse Manager", roleIds: [ROLE_B] }] }, "u_owner");
    expect(permissions.aliases()).toEqual([{ name: "Warehouse Manager", roleIds: [ROLE_B] }]);
    version = permissions.write(version, { kind: "role.delete", id: ROLE_B }, "u_admin");
    expect(permissions.aliases(), "the staff-list check reports it instead of giving nothing silently").toEqual([{ name: "Warehouse Manager", roleIds: [ROLE_B] }]);
    version = permissions.write(version, { kind: "aliases.set", aliases: [] }, "u_admin");
    expect([permissions.aliases(), rows()]).toEqual([[], []]);
  });

  it("refuses an alias of the wrong shape or of a role that is not live, and keeps what was saved", () => {
    const { permissions } = store();
    let version = permissions.write(0, { kind: "batch", writes: [role(ROLE_A, "Store Manager Inventory"), role(ROLE_B, "Gone")] }, "u_admin");
    version = permissions.write(version, { kind: "role.delete", id: ROLE_B }, "u_admin");
    version = permissions.write(version, { kind: "aliases.set", aliases: [{ name: "Store Manager", roleIds: [ROLE_A] }] }, "u_admin");
    const set = (aliases: unknown) => code(() => permissions.write(version, { kind: "aliases.set", aliases } as PermissionWrite, "u_admin"));
    expect(set([{ name: "Store Manager", roleIds: [ROLE_B] }]), "a deleted role").toEqual(["unknown_role", undefined]);
    expect(set([{ name: "Store Manager", roleIds: ["r_cccccccccccccccc"] }]), "no such role").toEqual(["unknown_role", undefined]);
    expect(set([{ name: "  ", roleIds: [ROLE_A] }])).toEqual(["bad_change", undefined]);
    expect(set([{ name: "x".repeat(61), roleIds: [ROLE_A] }])).toEqual(["bad_change", undefined]);
    expect(set([{ name: "Store Manager", roleIds: [] }])).toEqual(["bad_change", undefined]);
    expect(set([{ name: "Store Manager", roleIds: [ROLE_A, ROLE_A] }])).toEqual(["bad_change", undefined]);
    expect(set([{ name: "Store Manager", roleIds: [ROLE_A] }, { name: " store MANAGER", roleIds: [ROLE_A] }])).toEqual(["bad_change", undefined]);
    expect(set(null)).toEqual(["bad_change", undefined]);
    expect([permissions.generation(), permissions.aliases()]).toEqual([version, [{ name: "Store Manager", roleIds: [ROLE_A] }]]);
  });
});

describe("department requests and routine authors", () => {
  it("opens one pending request per person and department, closes it, and leaves the generation alone", () => {
    const people = store();
    const { permissions } = people;
    persons(people, "u_1");
    let heard = 0;
    people.onChange(() => heard++);
    const first = permissions.openRequest({ department: "Ops", personId: "u_1", by: "u_head" });
    expect(first.created).toBe(true);
    expect(first.request).toEqual({ id: first.request.id, department: "Ops", personId: "u_1", requestedBy: "u_head", requestedAt: 1_000, status: "pending", decidedBy: null, decidedAt: null });
    expect(first.request.id).toMatch(/^dr_/);
    expect(permissions.openRequest({ department: "Ops", personId: "u_1", by: "u_head2" })).toEqual({ request: first.request, created: false });
    expect(permissions.requests({ status: "pending", requestedBy: "u_head" })).toEqual([first.request]);
    expect(permissions.closeRequest(first.request.id, "approved", "u_admin")).toMatchObject({ status: "approved", decidedBy: "u_admin", decidedAt: 1_000 });
    expect(code(() => permissions.closeRequest(first.request.id, "denied", "u_admin"))).toEqual(["request_closed", undefined]);
    expect(code(() => permissions.closeRequest("dr_none", "denied", "u_admin"))).toEqual(["request_not_found", undefined]);
    expect(permissions.openRequest({ department: "Ops", personId: "u_1", by: "u_head" }).created).toBe(true);
    expect([permissions.requests({}).length, permissions.request(first.request.id)?.status, permissions.generation(), heard]).toEqual([2, "approved", 0, 3]);
  });

  it("records a routine's creator once and forgets it", () => {
    const { permissions } = store();
    permissions.recordRoutineAuthor("rt_1", "u_1");
    permissions.recordRoutineAuthor("rt_1", "u_2");
    expect([permissions.routineAuthor("rt_1"), permissions.routineAuthor("rt_2"), permissions.generation()]).toEqual(["u_1", undefined, 0]);
    permissions.forgetRoutineAuthor("rt_1");
    expect(permissions.routineAuthor("rt_1")).toBeUndefined();
  });
});

describe("T10: rolling back", () => {
  it("an older server's people queries read a file holding role edits as they did before, and the data format stays 1", () => {
    const people = store();
    const owner = people.create({ email: "owner@clinic.example", role: "owner" });
    const admin = people.create({ email: "admin@clinic.example", role: "admin" });
    const staff = people.create({ email: "staff@clinic.example", role: "staff" });
    people.update(staff.id, { status: "disabled" });
    const old = raw();
    const before = [baseList(old), baseOwner(old), baseCounts(old)];

    const { permissions } = people;
    let version = permissions.write(0, role(ROLE_A, "Front desk"), owner.id);
    version = permissions.write(version, { kind: "batch", writes: [
      { kind: "members", roleId: ROLE_A, add: [admin.id, staff.id], remove: [] },
      { kind: "grants", subject: { kind: "role", id: ROLE_A }, set: [{ key: "activity.view", scope: "all", effect: "allow" }] },
      { kind: "grants", subject: { kind: "role", id: "staff" }, set: [{ key: "bots.use", scope: "in", effect: "deny" }] },
      { kind: "grants", subject: { kind: "person", id: admin.id }, set: [{ key: "people.create", scope: "all", effect: "deny" }] },
    ] }, owner.id);
    permissions.openRequest({ department: "Ops", personId: staff.id, by: admin.id });
    permissions.recordRoutineAuthor("rt_1", staff.id);

    expect([baseList(old), baseOwner(old), baseCounts(old)]).toEqual(before);
    expect(before[2]).toEqual(people.counts());
    expect(DATA_FORMAT).toEqual({ writes: 1, reads: 1 });
  });
});
