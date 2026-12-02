// SPEC-P6 D §4 tests 1 to 9: the hand-over table in people.db (born scoped, SPEC-P6 D §3.4), and the store's window,
// overlap, limit, revoke, edge and frame rules. The rules about who may hand over what are P6-8's.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { createPeopleStore, PEOPLE_FILE, type PeopleStore } from "../people-store.ts";
import { removeTempDir } from "../testing/cleanup.ts";
import { scopedDb } from "../tenancy/scoped.ts";
import { PEOPLE_TABLES } from "../tenancy/tables.ts";
import { createDelegationStore, type DelegationStore } from "./delegation-store.ts";
import { PermissionStoreError } from "./store.ts";

const KEY = "departments.approve";
const ROW = "INSERT INTO permission_delegations (id, workspace_id, permission, delegator_id, delegate_id, starts_at, ends_at, created_at, revoked_at, revoked_by)";

let dir: string;
let file: string;
let at: number;
const open: Array<PeopleStore | DatabaseSync> = [];
const store = () => {
  const made = createPeopleStore(file, { now: () => at });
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
/** The made-up people a hand-over names are rows of this clinic (SPEC-P6 T12). */
const persons = (people: PeopleStore, ...ids: string[]) => {
  const insert = raw().prepare("INSERT INTO people (id, email, role, created_at, updated_at, workspace_id) VALUES (?, ?, 'staff', 1, 1, ?)");
  for (const id of ids) insert.run(id, `${id}@clinic.example`, people.workspaceId);
};
const refused = (db: DatabaseSync, sql: string) => {
  try {
    db.exec(sql);
  } catch (error) {
    return String(error).includes("CHECK constraint failed") || String(error).includes("NOT NULL constraint failed");
  }
  return false;
};
const give = (people: PeopleStore, startsAt: number, endsAt: number, to = "u_b", from = "u_a") =>
  people.permissions.delegations.create({ key: KEY, delegatorId: from, delegateId: to, startsAt, endsAt });
const ID = "dl_aaaaaaaaaaaaaaaa";

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "omb-delegation-store-"));
  file = join(dir, PEOPLE_FILE);
  at = 1_000;
});
afterEach(async () => {
  for (const one of open.splice(0)) one.close();
  await removeTempDir(dir);
});

describe("the table", () => {
  it("D-1: a fresh people.db has it, both indexes and its meta row, and a second open changes nothing", () => {
    const people = store();
    const db = raw();
    const snapshot = () => db.prepare("SELECT type, name, sql FROM sqlite_master WHERE tbl_name = 'permission_delegations' AND name NOT LIKE 'sqlite_%' ORDER BY name").all();
    expect(snapshot().map((entry) => (entry as { name: string }).name)).toEqual(["permission_delegations", "permission_delegations_delegate", "permission_delegations_delegator"]);
    expect(people.meta("permissions_delegations")).toBe("1");
    const before = snapshot();
    store();
    expect(snapshot()).toEqual(before);
    expect(db.prepare("SELECT count(*) AS n FROM permission_delegations").get()).toEqual({ n: 0 });
  });

  it("D-2: refuses a bad id, a self hand-over, an empty window, a half-revoked row and no organisation", () => {
    const people = store();
    const db = raw();
    const row = (id: string, delegate: string, ends: number, revoked: string, ws = `'${people.workspaceId}'`) =>
      `${ROW} VALUES ('${id}', ${ws}, '${KEY}', 'u_a', '${delegate}', 1000, ${ends}, 1000, ${revoked})`;
    expect(refused(db, row(ID, "u_b", 2000, "NULL, NULL"))).toBe(false);
    expect(refused(db, row("x", "u_b", 2000, "NULL, NULL"))).toBe(true);
    expect(refused(db, row("dl_aaaaaaaaaaaaaaaaa", "u_b", 2000, "NULL, NULL"))).toBe(true);
    expect(refused(db, row("dl_bbbbbbbbbbbbbbbb", "u_a", 2000, "NULL, NULL"))).toBe(true);
    expect(refused(db, row("dl_bbbbbbbbbbbbbbbb", "u_b", 1000, "NULL, NULL"))).toBe(true);
    expect(refused(db, row("dl_bbbbbbbbbbbbbbbb", "u_b", 2000, "1500, NULL"))).toBe(true);
    expect(refused(db, row("dl_bbbbbbbbbbbbbbbb", "u_b", 2000, "NULL, NULL", "NULL"))).toBe(true);
  });

  it("D-3: born scoped: another organisation's row is never read, and its id cannot be ended", () => {
    const people = store();
    persons(people, "u_a", "u_b");
    const mine = give(people, 1000, 5000);
    // Its window ends first, so nextEdge would answer 3000 if it read the row.
    raw().exec(`${ROW} VALUES ('${ID}', 'ws_other', '${KEY}', 'u_a', 'u_b', 1000, 3000, 1000, NULL, NULL)`);
    const { delegations } = people.permissions;
    expect(delegations.get(ID)).toBeUndefined();
    expect(delegations.open(1000).map((row) => row.id)).toEqual([mine.id]);
    expect(delegations.inEffect("u_b", KEY, 1000).map((row) => row.id)).toEqual([mine.id]);
    expect(delegations.nextEdge(1000)).toBe(5000);
    expect(code(() => delegations.revoke(ID, "u_a"))).toEqual(["delegation_not_found", undefined]);
  });

  it("T12: a hand-over names two people of this clinic", () => {
    const people = store();
    persons(people, "u_a");
    expect(code(() => give(people, 1000, 5000))).toEqual(["person_not_found", undefined]);
    expect(code(() => give(people, 1000, 5000, "u_a", "u_x"))).toEqual(["person_not_found", undefined]);
  });
});

describe("the store", () => {
  let people: PeopleStore;
  let delegations: DelegationStore;
  beforeEach(() => {
    people = store();
    persons(people, "u_a", "u_b", "u_c");
    ({ delegations } = people.permissions);
  });

  it("D-4: a window is half-open", () => {
    const row = give(people, 1000, 2000);
    expect([999, 1000, 1999, 2000].map((now) => delegations.inEffect("u_b", KEY, now).map((one) => one.id))).toEqual([[], [row.id], [row.id], []]);
  });

  it("D-5: overlapping the same pair is refused; touching windows, another delegate and a revoked row pass", () => {
    const first = give(people, 1000, 2000);
    expect(code(() => give(people, 1500, 2500))).toEqual(["delegation_overlap", undefined]);
    expect(code(() => give(people, 2000, 3000))).toBe("no error");
    expect(code(() => give(people, 1500, 2500, "u_c"))).toBe("no error");
    delegations.revoke(first.id, "u_a");
    expect(code(() => give(people, 1000, 2000))).toBe("no error");
  });

  it("D-6: the open-row limit refuses the next one, and an ended or revoked row does not count", () => {
    const db = raw();
    const limited = createDelegationStore(scopedDb(db, people.workspaceId, PEOPLE_TABLES), {
      now: () => at, transaction: (write) => write(), person: () => undefined, moved: () => undefined, openMax: 10,
    });
    const make = (n: number) => limited.create({ key: KEY, delegatorId: "u_a", delegateId: `u_${n}`, startsAt: 1000, endsAt: 5000 });
    const first = Array.from({ length: 10 }, (_, n) => make(n));
    expect(code(() => make(10))).toEqual(["limit_reached", 10]);
    limited.revoke(first[0]!.id, "u_a");
    expect(code(() => make(10))).toBe("no error");
    at = 5000;
    expect(code(() => make(11))).toBe("no error");
  });

  it("D-7: revoke records who, a second revoke and a revoke after the end are delegation_ended", () => {
    const row = give(people, 1000, 5000);
    at = 2000;
    expect(delegations.revoke(row.id, "u_b")).toEqual({ ...row, revokedAt: 2000, revokedBy: "u_b" });
    expect(code(() => delegations.revoke(row.id, "u_a"))).toEqual(["delegation_ended", undefined]);
    const late = give(people, 2000, 3000, "u_c");
    at = 3000;
    expect(code(() => delegations.revoke(late.id, "u_a"))).toEqual(["delegation_ended", undefined]);
    expect(delegations.open(at).map((one) => one.id)).toEqual([]);
  });

  it("D-8: nextEdge is an upcoming row's start, an active one's end, and null with none", () => {
    expect(delegations.nextEdge(1000)).toBeNull();
    give(people, 3000, 4000);
    expect(delegations.nextEdge(1000)).toBe(3000);
    give(people, 1000, 2000, "u_c");
    expect(delegations.nextEdge(1000)).toBe(2000);
    expect(delegations.nextEdge(4000)).toBeNull();
  });

  it("D-9: create, revoke and edgePassed each give one access frame and never move the generation", () => {
    const generation = people.permissions.generation();
    people.permissions.frames();
    const row = give(people, 1000, 5000);
    expect(people.permissions.frames()).toEqual(["access"]);
    expect(people.permissions.frames()).toEqual([]);
    delegations.revoke(row.id, "u_a");
    expect(people.permissions.frames()).toEqual(["access"]);
    delegations.edgePassed();
    expect(people.permissions.frames()).toEqual(["access"]);
    expect(people.permissions.generation()).toBe(generation);
    expect(code(() => people.permissions.write(generation, { kind: "role.create", id: "r_aaaaaaaaaaaaaaaa", name: "Desk", description: "" }, "u_a"))).toBe("no error");
  });

  it("S6-8: the longest hand-over is 30 days until the owner sets it, 1 to 365 days, and it gives one access frame", () => {
    expect(people.permissions.maxDays()).toBe(30);
    people.permissions.frames();
    people.permissions.setMaxDays(7);
    expect([people.permissions.maxDays(), people.meta("delegation_max_days")]).toEqual([7, "7"]);
    expect(people.permissions.frames()).toEqual(["access"]);
    for (const days of [0, 366, 1.5, "7" as unknown as number]) expect(code(() => people.permissions.setMaxDays(days))).toEqual(["bad_change", undefined]);
    expect(people.permissions.maxDays()).toBe(7);
  });
});
