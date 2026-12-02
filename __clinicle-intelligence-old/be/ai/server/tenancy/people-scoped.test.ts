// SPEC-P6 T tests 11 to 15 and 20: every people.db statement is scoped to the file's organisation. Rows labelled `ws_other`
// are seeded with raw SQL (a store has no option to name another organisation); the store must not read them, and a write
// that hits one of their file-wide keys must leave it as it was.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { createPeopleHost } from "../host/people-host.ts";
import { createPeopleStore, PEOPLE_FILE, PeopleError, PERSON_SESSION_PREFIX, scopesOf, type PeopleStore, type Person } from "../people-store.ts";
import { PermissionStoreError } from "../permissions/store.ts";
import type { RequestAuth } from "../request-auth.ts";
import { removeTempDir } from "../testing/cleanup.ts";
import { PEOPLE_TABLES } from "./tables.ts";

const OTHER = "ws_other";
const OTHER_ROLE = "r_otherrolexxxxxxx";
const MINE_ROLE = "r_minerolexxxxxxxx";
const TABLES = Object.keys(PEOPLE_TABLES).filter((name) => PEOPLE_TABLES[name] === "tenant");

let dir: string;
let people: PeopleStore;
let db: DatabaseSync;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "omb-people-scoped-"));
  people = createPeopleStore(join(dir, PEOPLE_FILE), { now: () => 1_000 });
  db = new DatabaseSync(join(dir, PEOPLE_FILE));
});
afterEach(async () => {
  db.close();
  people.close();
  await removeTempDir(dir);
});

/** One organisation's rows in every table, byte for byte. */
const rowsOf = (ws: string) => Object.fromEntries(TABLES.map((table) => [table, db.prepare(`SELECT * FROM ${table} WHERE workspace_id = ? ORDER BY rowid`).all(ws)]));

/** Another organisation's rows in every tenant table; its person is `u_other`, its admin `u_otherowner`. */
function seedOther() {
  db.exec(`
    INSERT INTO people (id, email, name, role, status, password_hash, created_at, updated_at, workspace_id) VALUES
      ('u_otherowner', 'owner@other.test', 'Other Owner', 'admin', 'active', 'hash', 1, 1, '${OTHER}'),
      ('u_other', 'staff@other.test', 'Other Staff', 'staff', 'active', 'hash', 2, 2, '${OTHER}'),
      ('u_otherplat', 'support@other.test', 'Other Support', 'platform', 'active', NULL, 3, 3, '${OTHER}');
    INSERT INTO people_meta (key, value, workspace_id) VALUES ('other_key', 'theirs', '${OTHER}');
    INSERT INTO support_notices (id, at, action, actor_email, target_id, target_email, reason, workspace_id)
      VALUES ('sn_other', 5, 'password-reset', 'support@other.test', 'u_other', 'staff@other.test', 'asked', '${OTHER}');
    INSERT INTO support_notice_seen (person_id, seen_at, workspace_id) VALUES ('u_other', 5, '${OTHER}');
    INSERT INTO support_log (at, account_id, account_email, account_name, kind, action, workspace_id)
      VALUES (6, 'u_otherplat', 'support@other.test', 'Other Support', 'sign-in', 'sign-in', '${OTHER}');
    INSERT INTO permission_roles (id, name, created_at, created_by, updated_at, updated_by, workspace_id)
      VALUES ('${OTHER_ROLE}', 'Other nurses', 1, 'u_otherowner', 1, 'u_otherowner', '${OTHER}');
    INSERT INTO permission_role_members (role_id, person_id, added_at, added_by, workspace_id) VALUES ('${OTHER_ROLE}', 'u_other', 1, 'u_otherowner', '${OTHER}');
    INSERT INTO permission_grants (subject_kind, subject_id, permission, scope, effect, created_at, created_by, workspace_id)
      VALUES ('person', 'u_other', 'bots.view', 'all', 'allow', 1, 'u_otherowner', '${OTHER}');
    INSERT INTO department_requests (id, department, person_id, requested_by, requested_at, status, workspace_id)
      VALUES ('dr_other', 'Ops', 'u_other', 'u_otherowner', 1, 'pending', '${OTHER}');
    INSERT INTO routine_authors (routine_id, person_id, created_at, workspace_id) VALUES ('routine_other', 'u_other', 1, '${OTHER}');
    INSERT INTO permission_role_items (role_id, permission, item_kind, item_id, created_at, created_by, workspace_id)
      VALUES ('${OTHER_ROLE}', 'knowledge.use', 'knowledge-space', 'space_other', 1, 'u_otherowner', '${OTHER}');
    INSERT INTO permission_api_tools (id, name, created_at, created_by, workspace_id) VALUES ('mcp:other', 'Other tool', 1, 'u_otherowner', '${OTHER}');
    INSERT INTO permission_role_aliases (name, role_id, created_at, created_by, workspace_id) VALUES ('Other managers', '${OTHER_ROLE}', 1, 'u_otherowner', '${OTHER}');`);
}

const code = (fn: () => unknown) => {
  try {
    fn();
  } catch (error) {
    return error instanceof PermissionStoreError || error instanceof PeopleError ? error.code : `not a store error: ${String(error)}`;
  }
  return "no error";
};

describe("people.db is scoped to the file's organisation", () => {
  it("exposes the organisation id the file carries", () => {
    expect(people.workspaceId).toBe((db.prepare("SELECT value FROM people_meta WHERE key = 'workspace_id'").get() as { value: string }).value);
    expect(people.workspaceId).toMatch(/^ws_/);
  });

  it("11: no read returns another organisation's row", () => {
    const owner = people.create({ email: "olive@clinic.test", role: "owner" });
    people.permissions.write(0, { kind: "role.create", id: MINE_ROLE, name: "Nurses", description: "" }, owner.id);
    seedOther();
    expect(people.list().map((person) => person.id)).toEqual([owner.id]);
    expect(people.get("u_other")).toBeUndefined();
    expect(people.byEmail("staff@other.test")).toBeUndefined();
    expect(people.owner()?.id).toBe(owner.id);
    expect(people.counts()).toEqual({ owner: 1, admin: 0, staff: 0, platform: 0, disabled: 0 });
    expect(people.shared()).toBe(false);
    expect(people.anyPassword()).toBe(false);
    expect(people.passwordHash("u_other")).toBeUndefined();
    expect(people.meta("other_key")).toBeNull();
    expect(people.supportNotices(0, 10)).toEqual([]);
    expect(people.supportSeen("u_other")).toBe(0);
    expect(people.permissions.roles().map((one) => one.id)).toEqual([MINE_ROLE]);
    expect(people.permissions.role(OTHER_ROLE)).toBeUndefined();
    expect([people.permissions.rolesOf("u_other"), people.permissions.membersOf(OTHER_ROLE), people.permissions.grantsOf("person", "u_other"),
      people.permissions.grantsOf("role", OTHER_ROLE), people.permissions.apiTools(), people.permissions.requests({}),
      people.permissions.request("dr_other"), people.permissions.routineAuthor("routine_other"), people.permissions.aliases()]).toEqual([[], [], [], [], [], [], undefined, undefined, []]);
    expect(people.supportLog.list({ from: 0, to: 100, limit: 10 })).toEqual({ rows: [], more: false });
    expect(people.supportLog.accounts()).toEqual([]);
    // A foreign id is a missing id, to the word.
    expect(code(() => people.update("u_other", { name: "x" }))).toBe(code(() => people.update("u_missing", { name: "x" })));
    expect(code(() => people.permissions.closeRequest("dr_other", "denied", owner.id))).toBe("request_not_found");
  });

  it("11: no write changes another organisation's row, also through a file-wide key, and each of its own is labelled", () => {
    const owner = people.create({ email: "olive@clinic.test", role: "owner" });
    seedOther();
    const before = rowsOf(OTHER);
    people.setMeta("other_key", "mine");
    people.markSupportSeen("u_other", 99);
    people.permissions.write(0, { kind: "apiTool.set", id: "mcp:other", name: "Mine" }, owner.id);
    expect(code(() => people.permissions.write(1, { kind: "members", roleId: OTHER_ROLE, add: [], remove: ["u_other"] }, owner.id))).toBe("unknown_role");
    people.permissions.recordRoutineAuthor("routine_other", owner.id);
    people.permissions.forgetRoutineAuthor("routine_other");
    people.permissions.withdrawRequests("Ops");
    people.permissions.renameRequests("Ops", "Ops 2");
    // SPEC-LEFTOVERS L8: replacing every saved alias replaces this organisation's, and another's role is no role here.
    people.permissions.write(people.permissions.generation(), { kind: "role.create", id: MINE_ROLE, name: "Nurses", description: "" }, owner.id);
    people.permissions.write(people.permissions.generation(), { kind: "aliases.set", aliases: [{ name: "Other managers", roleIds: [MINE_ROLE] }] }, owner.id);
    expect(people.permissions.aliases()).toEqual([{ name: "Other managers", roleIds: [MINE_ROLE] }]);
    people.permissions.write(people.permissions.generation(), { kind: "aliases.set", aliases: [] }, owner.id);
    expect(code(() => people.permissions.write(people.permissions.generation(), { kind: "aliases.set", aliases: [{ name: "Theirs", roleIds: [OTHER_ROLE] }] }, owner.id))).toBe("unknown_role");
    expect(code(() => people.update("u_other", { status: "disabled" }))).toBe("not_found");
    expect(code(() => people.setPassword("u_other", "new", { mustChange: false }))).toBe("not_found");
    expect(code(() => people.assignOwner("u_other"))).toBe("not_found");
    people.noteSignIn("u_other", 50);
    expect(rowsOf(OTHER)).toEqual(before);
    // Its own writes carry this organisation's id: nothing is unlabelled, and an own key is writable.
    people.setMeta("mine_key", "mine");
    people.addSupportNotice({ action: "password-reset", actorEmail: "s@clinic.test", targetId: owner.id, targetEmail: owner.email, targetName: "", reason: "r" });
    people.markSupportSeen(owner.id, 3);
    expect(db.prepare("SELECT value FROM people_meta WHERE key = 'mine_key'").get()).toEqual({ value: "mine" });
    for (const table of TABLES) expect(db.prepare(`SELECT count(*) AS n FROM ${table} WHERE workspace_id IS NULL OR workspace_id NOT IN (?, ?)`).get(OTHER, people.workspaceId)).toEqual({ n: 0 });
  });

  it("12: counts and the owner are this organisation's: another's owner is not this one's", () => {
    const adam = people.create({ email: "adam@clinic.test", role: "admin" });
    seedOther();
    db.exec("UPDATE people SET role = 'owner' WHERE id = 'u_otherowner'");
    expect(people.owner()).toBeNull();
    expect(people.counts()).toEqual({ owner: 0, admin: 1, staff: 0, platform: 0, disabled: 0 });
    expect(people.list().map((person) => person.email)).toEqual(["adam@clinic.test"]);
    // What reads them: this clinic's admin holds owner authority, and one person here is not a shared clinic, so the
    // finance second approver (index.ts secondApprover: clinicShared and two active owners or admins) is not asked for.
    const host = createPeopleHost({ people, signInList: () => ({ admins: [], members: [] }), excluded: () => false });
    const auth = (person: Person): RequestAuth => {
      const scopes = scopesOf(person.role);
      return { kind: "session", via: "cookie", scopes, session: { id: `s_${person.id}`, label: "Browser", scopes, createdAt: 0, lastSeenAt: 0,
        expiresAt: Date.now() + 60_000, tokenHash: "x", userId: `${PERSON_SESSION_PREFIX}${person.id}`, email: person.email } } as RequestAuth;
    };
    expect([host.roleOf(auth(adam)), host.ownerAuthority(auth(adam)), host.clinicShared()]).toEqual(["admin", true, false]);
    // A second person of this clinic shares it; the other's three never did.
    const sara = people.create({ email: "sara@clinic.test", role: "staff" });
    expect([host.clinicShared(), host.ownerAuthority(auth(sara))]).toEqual([true, false]);
    expect(people.list().filter((person) => person.status === "active" && (person.role === "owner" || person.role === "admin")).map((person) => person.id)).toEqual([adam.id]);
  });

  it("15: T12: a write that names a person of another organisation, or none, is person_not_found and changes nothing", () => {
    const owner = people.create({ email: "olive@clinic.test", role: "owner" });
    people.permissions.write(0, { kind: "role.create", id: MINE_ROLE, name: "Nurses", description: "" }, owner.id);
    seedOther();
    const generation = people.permissions.generation();
    const rows = () => [rowsOf(OTHER), rowsOf(people.workspaceId)];
    const before = rows();
    for (const id of ["u_other", "u_missing"]) {
      expect(code(() => people.permissions.write(generation, { kind: "members", roleId: MINE_ROLE, add: [id], remove: [] }, owner.id))).toBe("person_not_found");
      expect(code(() => people.permissions.write(generation, { kind: "grants", subject: { kind: "person", id }, set: [{ key: "bots.view", scope: "all", effect: "deny" }] }, owner.id)))
        .toBe("person_not_found");
      expect(code(() => people.permissions.openRequest({ department: "Ops", personId: id, by: owner.id }))).toBe("person_not_found");
    }
    expect(people.permissions.generation()).toBe(generation);
    expect(rows()).toEqual(before);
    // A person of this organisation still works.
    expect(people.permissions.write(generation, { kind: "members", roleId: MINE_ROLE, add: [owner.id], remove: [] }, owner.id)).toBe(generation + 1);
    expect(people.permissions.openRequest({ department: "Ops", personId: owner.id, by: owner.id }).created).toBe(true);
  });

  it("20: a support log row carries this organisation's id, and the list never shows another's", () => {
    const support = people.create({ email: "support@clinicle.test", role: "platform" });
    seedOther();
    people.supportLog.account(support, "platform.add");
    expect(people.supportLog.list({ from: 0, to: 10_000, limit: 10 }).rows.map((row) => row.accountId)).toEqual([support.id]);
    expect(db.prepare("SELECT workspace_id FROM support_log WHERE account_id = ?").get(support.id)).toEqual({ workspace_id: people.workspaceId });
    expect(people.supportLog.accounts().map((account) => account.id)).toEqual([support.id]);
  });
});
