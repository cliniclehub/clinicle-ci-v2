// T11, the guard rails on a permission write, pure (SPEC §B-3.9, §B-4 tests 31 to 33 and 35, §D-4 T11): who may edit
// whom, never above oneself, adminsOnly keys to admins only (S-2), an admin's role only by the owner (S-10), and never
// leaving an ownerless clinic with nobody who manages permissions. Made-up people only.
import { describe, expect, it } from "vitest";

import type { PermissionKey, Scope } from "./catalog.ts";
import { personFacts, type PersonFacts } from "./facts.ts";
import { LOCAL_EDITOR, writeRefusal, type GuardChange, type GuardWorld } from "./guard.ts";
import { resolveGrants, type GrantSource } from "./resolve.ts";
import type { ItemRef, StoredGrant, Subject } from "./store.ts";

const R_NURSES = "r_nursesxxxxxxxxxx";
const R_LEADS = "r_leadsxxxxxxxxxxx";
const R_EMPTY = "r_emptyxxxxxxxxxxx";

const person = (id: string, role: PersonFacts["appRole"], more: Partial<PersonFacts> = {}, ownerSet = true): PersonFacts => ({
  ...personFacts({ id, email: `${id.slice(2)}@clinic.example`, role, status: "active" }, { ownerSet, heads: [], departments: ["Ops"], clinicRoles: [] }),
  ...more,
});
const allow = (key: PermissionKey, scope: Scope = "all", item?: ItemRef): StoredGrant => ({ key, scope, ...(item ? { item } : {}), effect: "allow" });

const OWNER = person("u_owner", "owner");
const ADMIN = person("u_admin", "admin");
const ADMIN_B = person("u_adminb", "admin", { clinicRoles: [R_LEADS] });
const HEAD = person("u_head", "staff", { heads: ["Ops"] });
/** Staff who manage permissions: access.* given personally, and one bot. */
const MANAGER = person("u_manager", "staff", { clinicRoles: [R_NURSES] });
const NURSE = person("u_nurse", "staff", { clinicRoles: [R_NURSES] });
const CLERK = person("u_clerk", "staff", { departments: ["Finance"] });
const SUPPORT = person("u_support", "platform");

const GRANTS: Record<string, readonly StoredGrant[]> = {
  "person:u_manager": [allow("access.view"), allow("access.edit"), allow("access.create"), allow("access.delete"), allow("bots.use", "all", { kind: "bot", id: "finance-bot" })],
  [`role:${R_NURSES}`]: [allow("documents.export")],
  [`role:${R_LEADS}`]: [allow("clinic-data.export")],
};
const source = (grants: Record<string, readonly StoredGrant[]>): GrantSource => ({ grantsOf: (kind, id) => [...(grants[`${kind}:${id}`] ?? [])] });
const world = (more: Partial<GuardWorld> = {}): GuardWorld => ({
  ownerSet: true,
  people: [OWNER, ADMIN, ADMIN_B, HEAD, MANAGER, NURSE, CLERK, SUPPORT],
  grants: source(GRANTS),
  item: (ref) => ref.id !== "hidden-bot",
  ...more,
});
const editor = (who: PersonFacts, on: GuardWorld = world()) => resolveGrants(who, on.grants);
const refusal = (who: PersonFacts | typeof LOCAL_EDITOR, target: Subject | null, change: GuardChange, on: GuardWorld = world()) =>
  writeRefusal("facts" in who ? who : editor(who, on), target, change, on);
const grants = (...set: Extract<GuardChange, { kind: "grants" }>["set"]): GuardChange => ({ kind: "grants", set });
const tick = (key: PermissionKey, scope: Scope = "all", item?: ItemRef) => ({ key, scope, ...(item ? { item } : {}), effect: "allow" as const });
const untick = (key: PermissionKey, item?: ItemRef) => ({ key, scope: "all" as const, ...(item ? { item } : {}), effect: "deny" as const });
const personOf = (who: PersonFacts): Subject => ({ kind: "person", id: who.id });
const role = (id: string): Subject => ({ kind: "role", id });
const code = (result: ReturnType<typeof writeRefusal>) => result && [result.status, result.code, ...(result.errorKey ? [result.errorKey] : [])];

describe("writeRefusal (T11)", () => {
  it("G1: needs the route's access key, and refuses the platform account", () => {
    expect(code(refusal(NURSE, personOf(CLERK), { kind: "read" }))).toEqual([403, "access_forbidden"]);
    expect(code(refusal(NURSE, personOf(CLERK), grants(untick("bots.use"))))).toEqual([403, "access_forbidden"]);
    expect(code(refusal(SUPPORT, personOf(CLERK), { kind: "read" }))).toEqual([403, "access_forbidden"]);
    expect(refusal(MANAGER, personOf(CLERK), { kind: "read" })).toBeNull();
    expect(refusal(MANAGER, null, { kind: "role.create" })).toBeNull();
    expect(refusal(MANAGER, role(R_EMPTY), { kind: "role.delete" })).toBeNull();
  });

  it("G2: refuses raising or lowering one's own permissions or roles (test 31)", () => {
    expect(code(refusal(ADMIN, personOf(ADMIN), grants(tick("bots.view"))))).toEqual([403, "access_self"]);
    expect(code(refusal(MANAGER, personOf(MANAGER), grants(untick("bots.view"))))).toEqual([403, "access_self"]);
    expect(code(refusal(MANAGER, role(R_LEADS), { kind: "members", add: [MANAGER.id], remove: [] }))).toEqual([403, "access_self"]);
  });

  it("G3, G4: a held role, a fixed role, the owner and another admin (test 31)", () => {
    expect(code(refusal(ADMIN, role("admin"), grants(untick("bots.view"))))).toEqual([403, "access_holds_role"]);
    expect(code(refusal(MANAGER, role("staff"), grants(untick("bots.view"))))).toEqual([403, "access_holds_role"]);
    expect(code(refusal(MANAGER, role(R_NURSES), grants(tick("documents.export"))))).toEqual([403, "access_holds_role"]);
    expect(code(refusal(OWNER, role("owner"), grants(untick("bots.view"))))).toEqual([403, "access_role_fixed"]);
    expect(code(refusal(OWNER, role("staff"), { kind: "members", add: [CLERK.id], remove: [] }))).toEqual([403, "access_role_fixed"]);
    expect(code(refusal(OWNER, role("head"), { kind: "role.delete" }))).toEqual([403, "access_role_fixed"]);
    expect(code(refusal(ADMIN, personOf(OWNER), grants(untick("bots.view"))))).toEqual([403, "access_role_fixed"]);
    expect(code(refusal(ADMIN, personOf(ADMIN_B), grants(untick("bots.view"))))).toEqual([403, "access_owner_only"]);
    expect(code(refusal(ADMIN, role(R_NURSES), { kind: "members", add: [ADMIN_B.id], remove: [] }))).toEqual([403, "access_owner_only"]);
    expect(code(refusal(MANAGER, role("admin"), grants(untick("bots.view"))))).toEqual([403, "access_owner_only"]);
    expect(code(refusal(MANAGER, role(R_LEADS), { kind: "role.delete" }))).toEqual([403, "access_owner_only"]);
    expect(refusal(OWNER, personOf(ADMIN_B), grants(untick("bots.view")))).toBeNull();
    expect(refusal(OWNER, role("admin"), grants(untick("people.edit")))).toBeNull();
    expect(refusal(ADMIN, personOf(ADMIN), { kind: "read" })).toBeNull();
  });

  it("G5: writes no owner-only or hidden key to anyone, the owner's tick included (test 33)", () => {
    expect(code(refusal(OWNER, personOf(ADMIN), grants(tick("owner-backups.view"))))).toEqual([403, "access_owner_only"]);
    expect(code(refusal(OWNER, role("admin"), grants(untick("system.unlisted"))))).toEqual([403, "access_owner_only"]);
    expect(code(refusal(OWNER, role(R_NURSES), grants({ key: "owner-ownership.edit", scope: "all", effect: "clear" })))).toEqual([403, "access_owner_only"]);
  });

  it("G6: gives only what the editor holds at all or as the same item; unticks need only G1 (test 32)", () => {
    expect(code(refusal(MANAGER, personOf(CLERK), grants(tick("activity.view"))))).toEqual([403, "access_above_own"]);
    expect(code(refusal(MANAGER, personOf(CLERK), grants(tick("bots.use", "in"))))).toEqual([403, "access_above_own"]);
    expect(code(refusal(MANAGER, personOf(CLERK), grants(tick("bots.use", "all", { kind: "bot", id: "ops-bot" }))))).toEqual([403, "access_above_own"]);
    expect(refusal(MANAGER, personOf(CLERK), grants(tick("bots.use", "all", { kind: "bot", id: "finance-bot" })))).toBeNull();
    expect(code(refusal(MANAGER, role(R_LEADS), { kind: "members", add: [CLERK.id], remove: [] }))).toEqual([403, "access_above_own"]);
    expect(code(refusal(MANAGER, null, { kind: "role.create", copyOf: R_LEADS }))).toEqual([403, "access_above_own"]);
    expect(refusal(MANAGER, personOf(CLERK), grants(untick("activity.view"), untick("bots.use")))).toBeNull();
    expect(refusal(MANAGER, role(R_LEADS), { kind: "members", add: [], remove: [CLERK.id] })).toBeNull();
    expect(refusal(ADMIN, personOf(CLERK), grants(tick("activity.view"), tick("bots.use", "in")))).toBeNull();
  });

  it("G6a: adminsOnly keys only to admins and the Admin template (test 32b, S-2)", () => {
    for (const target of [personOf(CLERK), personOf(HEAD), role("staff"), role("head"), role(R_NURSES)]) {
      expect(code(refusal(OWNER, target, grants(tick("settings-ai.edit")))), target.id).toEqual([403, "access_admins_only"]);
      expect(code(refusal(OWNER, target, grants(tick("people.edit")))), target.id).toEqual([403, "access_admins_only"]);
      expect(code(refusal(OWNER, target, grants(tick("settings-devices.create")))), target.id).toEqual([403, "access_admins_only"]);
      expect(code(refusal(OWNER, target, grants(tick("settings-devices.delete")))), target.id).toEqual([403, "access_admins_only"]);
    }
    expect(refusal(OWNER, role("admin"), grants(tick("settings-ai.edit")))).toBeNull();
    expect(refusal(OWNER, personOf(ADMIN_B), grants(tick("people.edit")))).toBeNull();
    expect(refusal(OWNER, personOf(CLERK), grants(untick("people.edit")))).toBeNull();
  });

  it("G6b: an allow to a role an active admin holds needs ownerAuthority; removing does not (test 32c, S-10)", () => {
    expect(code(refusal(ADMIN, role(R_LEADS), grants(tick("activity.view"))))).toEqual([403, "access_owner_only", "serverError.access.adminHolds"]);
    const headAdmin = world({ people: [...world().people.filter((one) => one.id !== ADMIN_B.id), { ...ADMIN_B, heads: ["Finance"] }] });
    expect(code(refusal(ADMIN, role("head"), grants(tick("activity.view")), headAdmin))).toEqual([403, "access_owner_only", "serverError.access.adminHolds"]);
    expect(refusal(ADMIN, role("head"), grants(tick("activity.view")))).toBeNull();
    expect(refusal(OWNER, role(R_LEADS), grants(tick("activity.view")))).toBeNull();
    expect(refusal(ADMIN, role(R_LEADS), grants({ key: "clinic-data.export", scope: "all", effect: "clear" }))).toBeNull();
    const ownerless = world({ ownerSet: false, people: world().people.filter((one) => one.appRole !== "owner").map((one) => (one.appRole === "admin" ? { ...one, ownerAuthority: true } : one)) });
    expect(refusal({ ...ADMIN, ownerAuthority: true }, role(R_LEADS), grants(tick("activity.view")), ownerless)).toBeNull();
  });

  it("G6c, G6d: a scope or item kind the key does not take, a clinic role's deny, an item the editor cannot see (test 32d)", () => {
    expect(code(refusal(ADMIN, personOf(CLERK), grants(tick("bots.use", "own"))))).toEqual([400, "bad_change"]);
    expect(code(refusal(ADMIN, personOf(CLERK), grants(tick("bots.use", "all", { kind: "api-tool", id: "t_1" }))))).toEqual([400, "bad_change"]);
    expect(code(refusal(ADMIN, personOf(CLERK), grants(tick("bots.use", "in", { kind: "bot", id: "ops-bot" }))))).toEqual([400, "bad_change"]);
    expect(code(refusal(ADMIN, personOf(CLERK), grants(tick("no.such" as PermissionKey))))).toEqual([400, "bad_change"]);
    expect(code(refusal(ADMIN, role(R_NURSES), grants(untick("bots.use"))))).toEqual([400, "bad_change"]);
    const hidden = refusal(ADMIN, personOf(CLERK), grants(tick("bots.use", "all", { kind: "bot", id: "hidden-bot" })));
    expect(code(hidden)).toEqual([404, "unknown_item"]);
    expect(JSON.stringify(hidden)).not.toContain("hidden-bot");
    expect(code(refusal(ADMIN, personOf(CLERK), grants(untick("bots.use", { kind: "bot", id: "hidden-bot" }))))).toEqual([404, "unknown_item"]);
    expect(refusal(ADMIN, personOf(CLERK), grants({ key: "bots.use", scope: "all", item: { kind: "bot", id: "hidden-bot" }, effect: "clear" }))).toBeNull();
  });

  it("G6c: an app role's untick is of the whole key, never one item", () => {
    expect(code(refusal(OWNER, role("head"), grants(untick("bots.edit", { kind: "bot", id: "ops-bot" }))))).toEqual([400, "bad_change"]);
    expect(code(refusal(ADMIN, role("staff"), grants(untick("bots.use", { kind: "bot", id: "ops-bot" }))))).toEqual([400, "bad_change"]);
    expect(refusal(ADMIN, role("staff"), grants({ key: "bots.use", scope: "all", item: { kind: "bot", id: "ops-bot" }, effect: "clear" }))).toBeNull();
    expect(refusal(ADMIN, personOf(CLERK), grants(untick("bots.use", { kind: "bot", id: "ops-bot" })))).toBeNull();
  });

  it("G9: knowledge spaces and mapping sets are given on their audience; a person's untick of one is kept here", () => {
    const space = { kind: "knowledge-space" as const, id: "ks-1" };
    expect(code(refusal(ADMIN, personOf(CLERK), grants(tick("knowledge.use", "all", space))))).toEqual([409, "audience_item"]);
    expect(code(refusal(ADMIN, role("staff"), grants(untick("clinic-data.use", { kind: "mapping-set", id: "ms-1" }))))).toEqual([409, "audience_item"]);
    expect(refusal(ADMIN, personOf(CLERK), grants(untick("knowledge.use", space)))).toBeNull();
  });

  it("G9 (SPEC-P34 P4 §4 test 5): a clinic role may be given a mapping set or knowledge space; a person or Staff still may not", () => {
    const set = { kind: "mapping-set" as const, id: "ms-1" };
    const space = { kind: "knowledge-space" as const, id: "ks-1" };
    expect(refusal(ADMIN, role(R_EMPTY), grants(tick("clinic-data.use", "all", set), tick("knowledge.use", "all", space)))).toBeNull();
    expect(refusal(ADMIN, role(R_EMPTY), grants({ key: "clinic-data.use", scope: "all", item: set, effect: "clear" }))).toBeNull();
    expect(code(refusal(ADMIN, personOf(CLERK), grants(tick("clinic-data.use", "all", set))))).toEqual([409, "audience_item"]);
    expect(code(refusal(ADMIN, role("staff"), grants(tick("clinic-data.use", "all", set))))).toEqual([409, "audience_item"]);
    expect(code(refusal(ADMIN, role(R_EMPTY), grants(untick("clinic-data.use", set))))).toEqual([400, "bad_change"]);
    expect(code(refusal(MANAGER, role(R_EMPTY), grants(tick("clinic-data.use", "all", set)))), "without clinic-data.use at all").toEqual([403, "access_above_own"]);
  });

  it("S34-3 (SPEC-P34 P4 §4 test 43): only ownerAuthority opens a finance or restricted mapping set to a clinic role", () => {
    const finance = { kind: "mapping-set" as const, id: "ms-fin" };
    const locked = world({ locked: (ref) => ref.id === "ms-fin", grants: source({ ...GRANTS, [`role:${R_LEADS}`]: [allow("clinic-data.use", "all", finance)] }) });
    expect(code(refusal(ADMIN, role(R_EMPTY), grants(tick("clinic-data.use", "all", finance)), locked))).toEqual([403, "access_owner_tier"]);
    expect(refusal(ADMIN, role(R_EMPTY), grants(tick("clinic-data.use", "all", { kind: "mapping-set", id: "ms-1" })), locked)).toBeNull();
    expect(refusal(ADMIN, role(R_EMPTY), grants({ key: "clinic-data.use", scope: "all", item: finance, effect: "clear" }), locked), "closing it is anyone's").toBeNull();
    expect(code(refusal(ADMIN, null, { kind: "role.create", copyOf: R_LEADS }, locked)), "nor through a copy").toEqual([403, "access_owner_tier"]);
    expect(refusal(OWNER, role(R_EMPTY), grants(tick("clinic-data.use", "all", finance)), locked)).toBeNull();
    expect(refusal(OWNER, null, { kind: "role.create", copyOf: R_LEADS }, locked)).toBeNull();
    const ownerless = person("u_admin", "admin", {}, false);
    expect(ownerless.ownerAuthority).toBe(true);
    expect(refusal(ownerless, role(R_EMPTY), grants(tick("clinic-data.use", "all", finance)), world({ ...locked, ownerSet: false }))).toBeNull();
  });

  it("G10: the platform account and a person who is gone are nobody's subject or member", () => {
    expect(code(refusal(OWNER, personOf(SUPPORT), grants(untick("bots.view"))))).toEqual([404, "person_not_found"]);
    expect(code(refusal(OWNER, { kind: "person", id: "u_gone" }, grants(untick("bots.view"))))).toEqual([404, "person_not_found"]);
    expect(code(refusal(OWNER, role(R_NURSES), { kind: "members", add: [SUPPORT.id], remove: [] }))).toEqual([404, "person_not_found"]);
    expect(code(refusal(OWNER, role(R_NURSES), { kind: "members", add: [], remove: ["u_gone"] }))).toEqual([404, "person_not_found"]);
  });

  it("G8: never leaves an ownerless clinic with no active holder of access.edit (test 35)", () => {
    const lone = person("u_lone", "staff");
    const ownerless = world({
      ownerSet: false, people: [lone, NURSE, CLERK, SUPPORT],
      grants: source({ "person:u_lone": [allow("access.edit")], [`role:${R_NURSES}`]: [allow("access.edit")] }),
    });
    const leaves = refusal(LOCAL_EDITOR, personOf(lone), grants(untick("access.edit")), ownerless);
    expect(code(leaves)).toBeNull();
    const last = world({ ...ownerless, grants: source({ "person:u_lone": [allow("access.edit")] }) });
    expect(code(refusal(LOCAL_EDITOR, personOf(lone), grants(untick("access.edit")), last))).toEqual([409, "last_role_editor"]);
    expect(code(refusal(LOCAL_EDITOR, personOf(lone), grants({ key: "access.edit", scope: "all", effect: "clear" }), last))).toEqual([409, "last_role_editor"]);
    const byRole = world({ ...ownerless, grants: source({ [`role:${R_NURSES}`]: [allow("access.edit")] }) });
    expect(code(refusal(LOCAL_EDITOR, role(R_NURSES), { kind: "role.delete" }, byRole))).toEqual([409, "last_role_editor"]);
    expect(code(refusal(LOCAL_EDITOR, role(R_NURSES), { kind: "members", add: [], remove: [NURSE.id] }, byRole))).toEqual([409, "last_role_editor"]);
    expect(refusal(LOCAL_EDITOR, role(R_NURSES), { kind: "members", add: [CLERK.id], remove: [NURSE.id] }, byRole)).toBeNull();
    expect(refusal(LOCAL_EDITOR, personOf(lone), grants(untick("access.edit")), world({ ...last, ownerSet: true }))).toBeNull();
  });
});
