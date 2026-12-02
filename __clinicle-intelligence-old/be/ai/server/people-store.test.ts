import { mkdtempSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createPeopleStore, PEOPLE_FILE, PEOPLE_MAX, PeopleError, scopesOf, type PeopleStore } from "./people-store.ts";
import { removeTempDir } from "./testing/cleanup.ts";

let dir: string;
let clock: number;
let people: PeopleStore;
const open: PeopleStore[] = [];
const store = (options: { pollMs?: number } = {}) => {
  const made = createPeopleStore(join(dir, PEOPLE_FILE), { now: () => clock, ...options });
  open.push(made);
  return made;
};
const code = (fn: () => unknown) => {
  try {
    fn();
  } catch (error) {
    return error instanceof PeopleError ? error.code : `not a PeopleError: ${String(error)}`;
  }
  return "no error";
};

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "omb-people-store-"));
  clock = 1_000;
  people = store();
});
afterEach(async () => {
  for (const one of open.splice(0)) one.close();
  await removeTempDir(dir);
});

describe("the people store", () => {
  it("lists people in the order they were added, also when several are added in the same millisecond", () => {
    // The clock stands still here, as it does for accounts made within one millisecond: ids are random, so the order
    // must not come from them.
    const emails = Array.from({ length: 12 }, (_, index) => `person${index}@clinic.example`);
    for (const email of emails) people.create({ email, role: "staff" });
    expect(people.list().map((person) => person.email)).toEqual(emails);
  });

  it("keeps one owner-only file and an email lowercased, trimmed and unique whatever its case", () => {
    if (process.platform !== "win32") expect(statSync(join(dir, PEOPLE_FILE)).mode & 0o777).toBe(0o600);
    const ada = people.create({ email: "  Ada@Clinic.Example ", name: "Ada", role: "admin", createdBy: "cli" });
    expect(ada).toMatchObject({ email: "ada@clinic.example", name: "Ada", role: "admin", status: "active", hasPassword: false, createdBy: "cli", createdAt: 1_000 });
    expect(ada.id).toMatch(/^u_[\w-]{16}$/);
    expect(people.byEmail("ADA@clinic.example")?.id).toBe(ada.id);
    expect(code(() => people.create({ email: "ada@CLINIC.example", role: "staff" }))).toBe("person_exists");
    expect(code(() => people.create({ email: "not an address", role: "staff" }))).toBe("invalid_email");
    expect(code(() => people.create({ email: "@clinic.example", role: "staff" }))).toBe("invalid_email");
    expect(code(() => people.create({ email: "bo@clinic.example", name: "x".repeat(121), role: "staff" }))).toBe("invalid_name");
    expect(code(() => people.create({ email: "bo@clinic.example", role: "boss" as never }))).toBe("invalid_role");
    expect(people.list().map((person) => person.email)).toEqual(["ada@clinic.example"]);
  });

  it("holds at most one owner, and the owner is always active", () => {
    const owner = people.create({ email: "owner@clinic.example", role: "owner" });
    expect(people.owner()?.id).toBe(owner.id);
    expect(code(() => people.create({ email: "second@clinic.example", role: "owner" }))).toBe("owner_exists");
    const db = new DatabaseSync(join(dir, PEOPLE_FILE));
    try {
      expect(() => db.prepare("INSERT INTO people (id, email, role, created_at, updated_at) VALUES ('u_x', 'x@clinic.example', 'owner', 1, 1)").run()).toThrow(/UNIQUE/);
      expect(() => db.prepare("UPDATE people SET status = 'disabled' WHERE id = ?").run(owner.id)).toThrow(/CHECK/);
    } finally {
      db.close();
    }
    expect(code(() => people.update(owner.id, { status: "disabled" }))).toBe("owner_protected");
  });

  it("hands ownership over in one transaction, leaving exactly one owner even when the second write fails", () => {
    const owner = people.create({ email: "owner@clinic.example", role: "owner" });
    const admin = people.create({ email: "admin@clinic.example", role: "admin" });
    const staff = people.create({ email: "staff@clinic.example", role: "staff" });
    expect(code(() => people.transferOwner(staff.id))).toBe("invalid_role");

    const db = new DatabaseSync(join(dir, PEOPLE_FILE));
    db.exec("CREATE TRIGGER refuse_owner BEFORE UPDATE OF role ON people WHEN NEW.role = 'owner' BEGIN SELECT RAISE(ABORT, 'refused'); END");
    expect(() => people.transferOwner(admin.id)).toThrow(/refused/);
    expect(people.list().filter((person) => person.role === "owner").map((person) => person.id)).toEqual([owner.id]);
    expect(people.get(admin.id)?.role).toBe("admin");
    db.exec("DROP TRIGGER refuse_owner");
    db.close();

    people.transferOwner(admin.id);
    expect(people.owner()?.id).toBe(admin.id);
    expect(people.get(owner.id)?.role).toBe("admin");
    people.assignOwner(staff.id);
    expect(people.owner()?.id).toBe(staff.id);
    expect(people.get(admin.id)?.role).toBe("admin");
  });

  it("ends a person's sessions on a new password, a disable or a staff-admin change, and not on a name or an owner hand-over", () => {
    const owner = people.create({ email: "owner@clinic.example", role: "owner" });
    const ada = people.create({ email: "ada@clinic.example", role: "staff" });
    const valid = (id: string) => people.get(id)!.sessionsValidAfter;
    expect(valid(ada.id)).toBe(0);

    clock = 2_000;
    people.setPassword(ada.id, "scrypt$hash", { mustChange: true, tempExpiresAt: 9_000 });
    expect(people.get(ada.id)).toMatchObject({ sessionsValidAfter: 2_000, hasPassword: true, mustChangePassword: true, tempPasswordExpiresAt: 9_000 });
    expect(people.passwordHash(ada.id)).toBe("scrypt$hash");
    clock = 3_000;
    people.update(ada.id, { name: "Ada L." });
    expect(valid(ada.id)).toBe(2_000);
    people.update(ada.id, { role: "admin" });
    expect(valid(ada.id)).toBe(3_000);
    clock = 4_000;
    people.transferOwner(ada.id);
    expect([valid(ada.id), valid(owner.id)]).toEqual([3_000, 0]);
    people.update(owner.id, { role: "staff" });
    expect(valid(owner.id)).toBe(4_000);
    clock = 5_000;
    people.update(owner.id, { status: "disabled" });
    expect(people.get(owner.id)).toMatchObject({ status: "disabled", sessionsValidAfter: 5_000 });
    clock = 6_000;
    people.update(owner.id, { status: "active" });
    expect(valid(owner.id)).toBe(5_000);
    people.setPassword(ada.id, "scrypt$own", { mustChange: false, tempExpiresAt: 7_000 });
    expect(people.get(ada.id)).toMatchObject({ mustChangePassword: false, tempPasswordExpiresAt: null, sessionsValidAfter: 6_000 });
  });

  it("is shared from the second person on, a disabled one included, and never counts a platform admin", () => {
    expect(people.shared()).toBe(false);
    people.create({ email: "support@clinicle.example", role: "platform" });
    expect(people.shared()).toBe(false);
    const ada = people.create({ email: "ada@clinic.example", role: "admin" });
    expect(people.shared()).toBe(false);
    const bo = people.create({ email: "bo@clinic.example", role: "staff" });
    people.update(bo.id, { status: "disabled" });
    expect(people.shared()).toBe(true);
    expect(people.counts()).toEqual({ owner: 0, admin: 1, staff: 0, platform: 1, disabled: 1 });
    expect(ada.role).toBe("admin");
  });

  it("tells a running server about a write another process (the CLI) made, within one poll", async () => {
    const server = store({ pollMs: 20 });
    const changed = vi.fn();
    server.onChange(changed);
    store().create({ email: "ada@clinic.example", role: "staff" });
    await vi.waitFor(() => expect(changed).toHaveBeenCalled(), { timeout: 1_000, interval: 10 });
    expect(server.byEmail("ada@clinic.example")?.role).toBe("staff");
  });

  it("tells its own listeners at once about its own writes", () => {
    const changed = vi.fn();
    const stop = people.onChange(changed);
    const ada = people.create({ email: "ada@clinic.example", role: "staff" });
    people.setPassword(ada.id, "scrypt$x", { mustChange: false });
    expect(changed).toHaveBeenCalledTimes(2);
    stop();
    people.update(ada.id, { name: "Ada" });
    expect(changed).toHaveBeenCalledTimes(2);
  });

  it(`refuses the ${PEOPLE_MAX + 1}th person, and never sets or leaves owner or platform through update`, () => {
    const db = new DatabaseSync(join(dir, PEOPLE_FILE));
    const insert = db.prepare("INSERT INTO people (id, email, role, created_at, updated_at, workspace_id) VALUES (?, ?, 'staff', 1, 1, ?)");
    db.exec("BEGIN");
    for (let i = 0; i < PEOPLE_MAX - 2; i += 1) insert.run(`u_${String(i).padStart(16, "0")}`, `p${i}@clinic.example`, people.workspaceId);
    db.exec("COMMIT");
    db.close();
    const owner = people.create({ email: "owner@clinic.example", role: "owner" });
    const support = people.create({ email: "support@clinicle.example", role: "platform" });
    expect(code(() => people.create({ email: "one-more@clinic.example", role: "staff" }))).toBe("people_full");

    const staff = people.byEmail("p0@clinic.example")!;
    expect(code(() => people.update(staff.id, { role: "owner" as never }))).toBe("invalid_role");
    expect(code(() => people.update(staff.id, { role: "platform" as never }))).toBe("invalid_role");
    expect(code(() => people.update(owner.id, { role: "admin" }))).toBe("owner_protected");
    expect(code(() => people.update(support.id, { role: "staff" }))).toBe("invalid_role");
    expect(code(() => people.update("u_missing", { name: "x" }))).toBe("not_found");
    expect(people.get(owner.id)?.role).toBe("owner");
  });

  it("removes only a platform row", () => {
    const support = people.create({ email: "support@clinicle.example", role: "platform" });
    const ada = people.create({ email: "ada@clinic.example", role: "staff" });
    expect(code(() => people.removePlatform(ada.id))).toBe("not_found");
    people.removePlatform(support.id);
    expect(people.get(support.id)).toBeUndefined();
    expect(people.get(ada.id)).toBeDefined();
  });

  it("notes a sign-in and keeps meta values", () => {
    const ada = people.create({ email: "ada@clinic.example", role: "staff" });
    people.noteSignIn(ada.id, 4_242);
    expect(people.get(ada.id)?.lastSignInAt).toBe(4_242);
    expect(people.meta("shared_since")).toBeNull();
    people.setMeta("shared_since", "5");
    expect(store().meta("shared_since")).toBe("5");
  });

  it("gives owners and admins the admin scope, and staff and the platform admin client only", () => {
    expect([scopesOf("owner"), scopesOf("admin"), scopesOf("staff"), scopesOf("platform")]).toEqual([["admin", "client"], ["admin", "client"], ["client"], ["client"]]);
  });
});

describe("support notices", () => {
  const input = (n: number, reason = "a reason") => ({ action: "password-reset" as const, actorEmail: "sara@clinicle.example", targetId: "u_x", targetEmail: "adam@clinic.example", targetName: "Adam", reason: `${reason} ${n}` });

  it("keeps notices newest first, with ids sn_ + 16 characters, and tells listeners once a notice is written", () => {
    const heard = vi.fn();
    people.onChange(heard);
    clock = 5_000;
    const first = people.addSupportNotice(input(1));
    clock = 6_000;
    people.addSupportNotice(input(2));
    expect(first.id).toMatch(/^sn_[\w-]{16}$/);
    expect(heard).toHaveBeenCalledTimes(2);
    expect(people.supportNotices(0, 10).map((notice) => [notice.at, notice.reason])).toEqual([[6_000, "a reason 2"], [5_000, "a reason 1"]]);
    expect(people.supportNotices(5_000, 10).map((notice) => notice.at)).toEqual([6_000]);
    expect(people.supportNotices(0, 1)).toHaveLength(1);
  });

  it("remembers the newest a person has seen (never going back), per person", () => {
    expect(people.supportSeen("u_a")).toBe(0);
    people.markSupportSeen("u_a", 9_000);
    people.markSupportSeen("u_a", 4_000);
    expect(people.supportSeen("u_a")).toBe(9_000);
    expect(people.supportSeen("u_b")).toBe(0);
  });

  it("keeps only the newest 200", () => {
    for (let n = 1; n <= 205; n++) {
      clock = n;
      people.addSupportNotice(input(n));
    }
    const kept = people.supportNotices(0, 1_000);
    expect(kept).toHaveLength(200);
    expect(kept.at(-1)!.at).toBe(6);
  });

  it("is rolled back with the transaction around it", () => {
    expect(() => people.transaction(() => { people.addSupportNotice(input(1)); throw new Error("the change failed"); })).toThrow("the change failed");
    expect(people.supportNotices(0, 10)).toEqual([]);
  });
});
