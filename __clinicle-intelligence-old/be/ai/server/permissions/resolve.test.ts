// The one check, pure (SPEC §B-3.3, §B-4 tests 9 to 17 and 18b, test 40): the order of resolve(), the item checks, the
// unproven-work template (S-5), the adminsOnly drop (S-2) and the cache. Every case is also written to
// goldens/access-cases.json, the decisions Slice 8's port must match. Made-up people only.
import { describe, expect, it } from "vitest";

import { createResolvedCache } from "./cache.ts";
import { PERMISSIONS, type PermissionKey, type Scope } from "./catalog.ts";
import { personFacts, type ItemFacts, type PersonFacts } from "./facts.ts";
import { holdsAll, NO_GRANTS, resolve, resolveGrants, type GrantSource, type ItemRef, type ReasonCode } from "./resolve.ts";
import type { StoredGrant } from "./store.ts";

const EXPORTERS = "r_exportersxxxxxxx";

type SubjectSpec = { person: Pick<PersonFacts, "id" | "email" | "appRole" | "status">; ownerSet?: boolean; heads?: string[]; departments?: string[]; clinicRoles?: string[] };
const staff = (id: string, departments: string[], more: Partial<SubjectSpec> = {}): SubjectSpec =>
  ({ person: { id, email: `${id.slice(2)}@clinic.example`, appRole: "staff", status: "active" }, departments, ...more });
const admin = (id: string, ownerSet = true): SubjectSpec => ({ person: { id, email: `${id.slice(2)}@clinic.example`, appRole: "admin", status: "active" }, ownerSet });

/** The subjects of the cases; `unproven` is work no person is proven behind (S-5). */
const SUBJECTS: Record<string, SubjectSpec | null> = {
  owner: { person: { id: "u_owner", email: "owner@clinic.example", appRole: "owner", status: "active" } },
  admin: admin("u_admin"),
  admin2: admin("u_admin2"),
  ownerlessAdmin: admin("u_admin", false),
  head: staff("u_head", ["Ops"], { heads: ["Ops"] }),
  nurse: staff("u_nurse", ["Ops"]),
  clerk: staff("u_clerk", ["Finance"]),
  reception: staff("u_reception", ["Reception"], { clinicRoles: [EXPORTERS] }),
  unticked: staff("u_unticked", ["Ops"]),
  toolUser: staff("u_tooluser", ["Ops"]),
  sneaky: staff("u_sneaky", ["Ops"]),
  support: { person: { id: "u_support", email: "support@clinicle.example", appRole: "platform", status: "active" } },
  leaver: staff("u_leaver", ["Ops"], { person: { id: "u_leaver", email: "leaver@clinic.example", appRole: "staff", status: "disabled" } }),
  unproven: null,
};

const allow = (key: PermissionKey, scope: Scope = "all", item?: StoredGrant["item"]): StoredGrant => ({ key, scope, ...(item ? { item } : {}), effect: "allow" });
const deny = (key: PermissionKey, item?: StoredGrant["item"]): StoredGrant => ({ key, scope: "all", ...(item ? { item } : {}), effect: "deny" });

/** The stored edits: an Admin and a Staff template delta, a clinic role, personal ticks and unticks, and hand-written rows
 * no guard rail lets through (an owner-only allow, an adminsOnly allow to staff). */
const GRANTS: Record<string, readonly StoredGrant[]> = {
  "role:admin": [deny("activity.export"), deny("settings-ai.edit")],
  // Staff hold clinic-data.export by seed; this clinic unticked it, so a clinic role is what gives it (test 13).
  "role:staff": [deny("webhooks.view"), deny("clinic-data.export")],
  [`role:${EXPORTERS}`]: [allow("clinic-data.export"), allow("bots.use", "all", { kind: "bot", id: "finance-bot" })],
  "person:u_admin2": [allow("activity.export"), allow("settings-ai.edit"), allow("owner-backups.view")],
  "person:u_unticked": [deny("documents.create"), deny("bots.use", { kind: "bot", id: "ops-bot" }), deny("clinic-data.use", { kind: "mapping-set", id: "ms-1" })],
  "person:u_tooluser": [allow("clinic-data.use", "all", { kind: "api-tool", id: "t_lookup" }), allow("webhooks.view", "in")],
  "person:u_sneaky": [allow("settings-ai.edit")],
};
const source = (grants: Record<string, readonly StoredGrant[]>): GrantSource => ({ grantsOf: (kind, id) => [...(grants[`${kind}:${id}`] ?? [])] });

const KIND_ALL = ["owner", "admin", "admin2", "ownerlessAdmin"];
const OPS = [...KIND_ALL, "head", "nurse", "unticked", "toolUser", "sneaky"];
/** The items: each bot's department, whether it is a Chief or someone's own, and whose VisibleSet shows it. */
const ITEMS = {
  bots: {
    "ops-bot": { department: "Ops", chiefOrOwn: false, visibleTo: OPS },
    "ops-chief": { department: "Ops", chiefOrOwn: true, visibleTo: OPS },
    "ops-own": { department: "Ops", chiefOrOwn: true, visibleTo: ["head"] },
    "general-bot": { department: "", chiefOrOwn: false, visibleTo: [...OPS, "clerk", "reception", "unproven"] },
    "finance-bot": { department: "Finance", chiefOrOwn: false, visibleTo: [...KIND_ALL, "clerk", "reception"] },
  },
  routines: {
    "rt-nurse": { author: "u_nurse", bot: "ops-bot" },
    "rt-old": { author: undefined, bot: "general-bot" },
    "rt-finance": { author: "u_clerk", bot: "finance-bot" },
  },
  rooms: {
    "room-ops": { bots: ["ops-bot", "general-bot"] },
    "room-finance": { bots: ["finance-bot", "general-bot"] },
  },
} as const;

const factsOf = (spec: SubjectSpec): PersonFacts => personFacts({ ...spec.person, role: spec.person.appRole }, {
  ownerSet: spec.ownerSet ?? true, heads: spec.heads ?? [], departments: spec.departments ?? [], clinicRoles: spec.clinicRoles ?? [],
});
const itemsFor = (subject: string): ItemFacts => ({
  bot: (id) => {
    const bot = ITEMS.bots[id as keyof typeof ITEMS.bots];
    return bot && { department: bot.department, chiefOrOwn: bot.chiefOrOwn, visible: (bot.visibleTo as readonly string[]).includes(subject) };
  },
  routine: (id) => ITEMS.routines[id as keyof typeof ITEMS.routines],
  room: (id) => ITEMS.rooms[id as keyof typeof ITEMS.rooms],
});
const resolvedOf = (subject: string, grants: GrantSource = source(GRANTS)) => {
  const spec = SUBJECTS[subject];
  if (spec === undefined) throw new Error(`no subject ${subject}`);
  return resolveGrants(spec && factsOf(spec), grants);
};

type Case = readonly [subject: string, key: string, item: ItemRef | null, allowed: boolean, reason?: ReasonCode];
const bot = (id: string): ItemRef => ({ kind: "bot", id });
const routine = (id: string): ItemRef => ({ kind: "routine", id });
const room = (id: string): ItemRef => ({ kind: "room", id });
const newPerson = (...departments: string[]): ItemRef => ({ kind: "person", id: "u_new", departments });

const CASES: readonly Case[] = [
  // Unknown keys, nobody, the fixed owner set, owner-only and the hidden key (steps 1 to 5).
  ["nurse", "no.such", null, false, "unknown_permission"],
  ["support", "no.such", null, false, "unknown_permission"],
  ["support", "bots.view", null, false, "nobody"],
  ["leaver", "bots.view", null, false, "nobody"],
  ["owner", "owner-backups.view", null, true],
  ["owner", "access.edit", null, true],
  ["owner", "bots.view", bot("ops-own"), true],
  ["ownerlessAdmin", "owner-ownership.edit", null, true],
  ["ownerlessAdmin", "activity.export", null, true],
  ["admin", "owner-backups.view", null, false, "owner_only"],
  ["admin2", "owner-backups.view", null, false, "owner_only"],
  ["admin", "system.unlisted", null, true],
  ["head", "system.unlisted", null, false, "not_granted"],
  ["nurse", "system.unlisted", null, false, "not_granted"],
  // Seeds, deltas, clinic roles, personal edits (steps 6 to 8).
  ["admin", "bots.view", null, true],
  ["nurse", "bots.view", null, true],
  ["nurse", "access.view", null, false, "not_granted"],
  ["admin", "activity.export", null, false, "not_granted"],
  ["admin2", "activity.export", null, true],
  ["admin", "settings-ai.edit", null, false, "not_granted"],
  ["admin2", "settings-ai.edit", null, true],
  ["sneaky", "settings-ai.edit", null, false, "not_granted"],
  ["nurse", "webhooks.view", null, false, "not_granted"],
  ["head", "webhooks.view", null, false, "not_granted"],
  ["toolUser", "webhooks.view", null, true],
  ["head", "departments.edit", null, true],
  ["head", "departments.approve", null, false, "not_granted"],
  ["nurse", "departments.edit", null, false, "not_granted"],
  ["reception", "clinic-data.export", null, true],
  ["nurse", "clinic-data.export", null, false, "not_granted"],
  ["nurse", "documents.create", null, true],
  ["unticked", "documents.create", null, false, "removed"],
  ["unproven", "documents.create", null, true],
  ["unproven", "clinic-data.view", null, true],
  ["unproven", "routines.create", null, true],
  ["unproven", "people.view", null, false, "not_granted"],
  ["unproven", "webhooks.view", null, false, "not_granted"],
  // Bots: bots.view and bots.use follow the person's VisibleSet; every other key the bot's department.
  ["nurse", "bots.view", bot("ops-bot"), true],
  ["nurse", "bots.view", bot("finance-bot"), false, "not_shared"],
  ["clerk", "bots.use", bot("finance-bot"), true],
  ["reception", "bots.use", bot("finance-bot"), true],
  ["reception", "bots.use", bot("ops-bot"), false, "not_shared"],
  ["unticked", "bots.view", bot("ops-bot"), true],
  ["unticked", "bots.use", bot("ops-bot"), false, "removed"],
  ["unticked", "bots.use", bot("general-bot"), true],
  ["unproven", "bots.use", bot("general-bot"), true],
  ["unproven", "bots.use", bot("ops-bot"), false, "not_shared"],
  ["head", "bots.edit", bot("ops-bot"), true],
  ["head", "bots.edit", bot("general-bot"), false, "not_in_your_departments"],
  ["head", "bots.edit", bot("ops-chief"), false, "not_in_your_departments"],
  ["head", "bots.edit", bot("ops-own"), false, "not_in_your_departments"],
  ["head", "bots.edit", bot("finance-bot"), false, "not_in_your_departments"],
  ["nurse", "bots.edit", bot("ops-bot"), false, "not_granted"],
  ["admin", "bots.edit", bot("finance-bot"), true],
  ["head", "knowledge.use", bot("ops-bot"), true],
  // Rooms: the department walls without item allows (S-6).
  ["nurse", "rooms.view", room("room-ops"), true],
  ["nurse", "rooms.view", room("room-finance"), false, "not_in_your_departments"],
  ["reception", "rooms.view", room("room-finance"), false, "not_in_your_departments"],
  ["clerk", "rooms.view", room("room-finance"), true],
  ["admin", "rooms.view", room("room-finance"), true],
  ["unproven", "rooms.view", room("room-ops"), false, "not_in_your_departments"],
  // Routines (G2, S-7): the author, the bot's head or editors, an admin; seeing follows the bots you see.
  ["nurse", "routines.edit", routine("rt-nurse"), true],
  ["clerk", "routines.edit", routine("rt-nurse"), false, "not_yours"],
  ["head", "routines.edit", routine("rt-nurse"), true],
  ["admin", "routines.delete", routine("rt-finance"), true],
  ["nurse", "routines.view", routine("rt-finance"), false, "not_yours"],
  ["nurse", "routines.view", routine("rt-old"), true],
  ["nurse", "routines.edit", routine("rt-old"), false, "not_yours"],
  ["head", "routines.use", routine("rt-finance"), false, "not_yours"],
  // Tools, knowledge spaces and mapping sets (their audience is the authorizer's).
  ["toolUser", "clinic-data.use", { kind: "api-tool", id: "t_lookup" }, true],
  ["nurse", "clinic-data.use", { kind: "api-tool", id: "t_lookup" }, false, "not_granted"],
  ["admin", "clinic-data.use", { kind: "api-tool", id: "t_lookup" }, true],
  ["nurse", "clinic-data.use", { kind: "mapping-set", id: "ms-1" }, true],
  ["unticked", "clinic-data.use", { kind: "mapping-set", id: "ms-1" }, false, "removed"],
  ["nurse", "knowledge.use", { kind: "knowledge-space", id: "ks-1" }, false, "not_granted"],
  ["head", "knowledge.use", { kind: "knowledge-space", id: "ks-1" }, true],
  // Departments and people.
  ["head", "departments.edit", { kind: "department", id: "Ops" }, true],
  ["head", "departments.edit", { kind: "department", id: "Finance" }, false, "not_in_your_departments"],
  ["admin", "departments.edit", { kind: "department", id: "Finance" }, true],
  ["head", "people.create", newPerson("Ops"), true],
  ["head", "people.create", newPerson("Ops", "Finance"), false, "not_in_your_departments"],
  ["head", "people.create", newPerson(), false, "not_in_your_departments"],
  ["admin", "people.create", newPerson("Finance"), true],
];

const decided = ([subject, key, item]: Case) => resolve(resolvedOf(subject), key, item ?? undefined, itemsFor(subject));

describe("resolve()", () => {
  it.each(CASES.map((one) => [`${one[0]} ${one[1]}${one[2] ? ` ${one[2].kind}:${one[2].id}` : ""}`, one] as const))("%s", (_, one) => {
    expect(decided(one)).toEqual({ allowed: one[3], ...(one[4] ? { reason: one[4] } : {}) });
  });

  it("writes every case to goldens/access-cases.json (test 40)", async () => {
    expect(CASES.length).toBeGreaterThanOrEqual(60);
    const subjects = Object.fromEntries(Object.entries(SUBJECTS).map(([name, spec]) => [name, spec && factsOf(spec)]));
    const cases = CASES.map((one) => ({ subject: one[0], key: one[1], item: one[2], expected: decided(one) }));
    await expect(`${JSON.stringify({ version: 1, subjects, grants: GRANTS, items: ITEMS, cases }, null, 2)}\n`).toMatchFileSnapshot("./goldens/access-cases.json");
  });

  it("gives the owner, and an admin while no owner is set, every key whatever is stored against them (test 9)", () => {
    const against = source(Object.fromEntries(["u_owner", "u_admin"].map((id) => [`person:${id}`, [...PERMISSIONS.keys()].map((key) => deny(key))])));
    for (const subject of ["owner", "ownerlessAdmin"]) {
      for (const key of PERMISSIONS.keys()) expect(resolve(resolvedOf(subject, against), key).allowed, `${subject} ${key}`).toBe(true);
      expect(resolveGrants(factsOf(SUBJECTS[subject]!), NO_GRANTS).fixed).toBe("owner");
    }
    expect(resolve(resolvedOf("admin", against), "bots.view")).toEqual({ allowed: false, reason: "removed" });
  });

  it("lets a personal deny beat the app role, a clinic role and a personal allow, for the area and an item (test 12)", () => {
    const grants = source({ ...GRANTS, "person:u_reception": [deny("clinic-data.export"), deny("bots.use", { kind: "bot", id: "finance-bot" }), deny("bots.view")] });
    expect(resolve(resolvedOf("reception", grants), "clinic-data.export")).toEqual({ allowed: false, reason: "removed" });
    expect(resolve(resolvedOf("reception", grants), "bots.use", bot("finance-bot"), itemsFor("reception"))).toEqual({ allowed: false, reason: "removed" });
    expect(resolve(resolvedOf("reception", grants), "bots.view", bot("general-bot"), itemsFor("reception"))).toEqual({ allowed: false, reason: "removed" });
    expect(resolve(resolvedOf("reception", grants), "bots.use", bot("general-bot"), itemsFor("reception"))).toEqual({ allowed: true });
  });

  it("reads clinic roles live: removed from the role, the key goes (test 13)", () => {
    const left = resolveGrants(factsOf({ ...SUBJECTS.reception!, clinicRoles: [] }), source(GRANTS));
    expect(resolve(left, "clinic-data.export")).toEqual({ allowed: false, reason: "not_granted" });
  });

  it("keeps a personal allow through a role's untick, and the role's key comes back when the untick goes (test 14)", () => {
    expect(resolve(resolvedOf("toolUser"), "webhooks.view").allowed).toBe(true);
    expect(resolve(resolvedOf("nurse"), "webhooks.view").allowed).toBe(false);
    const back = source({ ...GRANTS, "role:staff": [] });
    expect(resolve(resolvedOf("nurse", back), "webhooks.view").allowed).toBe(true);
  });

  it("keeps an item allow to its own item once the role's untick takes the area away", () => {
    const grants = source({ ...GRANTS, "role:staff": [deny("bots.use"), deny("clinic-data.use")],
      "person:u_nurse": [allow("bots.use", "all", { kind: "bot", id: "ops-bot" }), allow("clinic-data.use", "all", { kind: "api-tool", id: "t_lookup" })] });
    const nurse = resolvedOf("nurse", grants);
    expect(resolve(nurse, "bots.use", bot("ops-bot"), itemsFor("nurse"))).toEqual({ allowed: true });
    expect(resolve(nurse, "bots.use", bot("general-bot"), itemsFor("nurse"))).toEqual({ allowed: false, reason: "not_granted" });
    expect(resolve(nurse, "bots.view", bot("general-bot"), itemsFor("nurse"))).toEqual({ allowed: true });
    expect(resolve(nurse, "clinic-data.use", { kind: "api-tool", id: "t_lookup" })).toEqual({ allowed: true });
    expect(resolve(nurse, "clinic-data.use", { kind: "mapping-set", id: "ms-2" })).toEqual({ allowed: false, reason: "not_granted" });
  });

  it("takes a whole key away for an item untick stored on an app role, which no item check could apply (S-8)", () => {
    const grants = source({ ...GRANTS, "role:head": [deny("bots.edit", { kind: "bot", id: "ops-bot" })] });
    expect(resolve(resolvedOf("head", grants), "bots.edit", bot("ops-bot"), itemsFor("head"))).toEqual({ allowed: false, reason: "not_granted" });
    expect(resolve(resolvedOf("head"), "bots.edit", bot("ops-bot"), itemsFor("head"))).toEqual({ allowed: true });
  });

  it("reads no stored allow of the hidden key or an owner-only key, whoever it names", () => {
    const grants = source({ "person:u_nurse": [allow("system.unlisted"), allow("owner-backups.view")], "role:staff": [allow("system.unlisted")] });
    const nurse = resolvedOf("nurse", grants);
    expect(resolve(nurse, "system.unlisted")).toEqual({ allowed: false, reason: "not_granted" });
    expect(holdsAll(nurse, "system.unlisted")).toBe(false);
    expect(resolve(nurse, "owner-backups.view")).toEqual({ allowed: false, reason: "owner_only" });
    expect(nurse.scopes.has("system.unlisted")).toBe(false);
  });

  it("gives unproven work the Staff template with no departments, heads, clinic roles or personal edits (test 17, S-5)", () => {
    const unproven = resolveGrants(null, source({ ...GRANTS, "role:head": [allow("access.view")], "person:": [allow("access.view")] }));
    expect(unproven.facts).toMatchObject({ appRole: "staff", heads: [], departments: [], clinicRoles: [] });
    expect(resolve(unproven, "access.view").allowed).toBe(false);
    expect(resolve(unproven, "routines.edit", routine("rt-old"), { routine: () => ({ author: "", bot: "general-bot" }) }).allowed).toBe(false);
  });

  it("asks scope all apart: holdsAll (the gate's elevation test)", () => {
    expect(holdsAll(resolvedOf("admin"), "activity.view")).toBe(true);
    expect(holdsAll(resolvedOf("admin"), "activity.export")).toBe(false);
    expect(holdsAll(resolvedOf("head"), "bots.edit")).toBe(false);
    expect(holdsAll(resolvedOf("nurse"), "bots.view")).toBe(false);
    expect(holdsAll(resolvedOf("toolUser"), "clinic-data.use")).toBe(false);
    expect(holdsAll(resolvedOf("unticked"), "documents.create")).toBe(false);
    expect(holdsAll(resolvedOf("sneaky"), "settings-ai.edit")).toBe(false);
    expect(holdsAll(resolvedOf("admin"), "system.unlisted")).toBe(true);
    expect(holdsAll(resolvedOf("admin2"), "owner-backups.view")).toBe(false);
    expect(holdsAll(resolvedOf("owner"), "owner-backups.view")).toBe(true);
    expect(holdsAll(resolvedOf("support"), "bots.view")).toBe(false);
    const given = source({ "person:u_nurse": [allow("activity.view")] });
    expect(holdsAll(resolvedOf("nurse", given), "activity.view")).toBe(true);
  });
});

describe("the cache", () => {
  it("builds each person's set once and again after it is emptied", () => {
    const cache = createResolvedCache();
    let built = 0;
    const build = () => {
      built += 1;
      return resolvedOf("nurse");
    };
    const first = cache.of("u_nurse", build);
    expect(cache.of("u_nurse", build)).toBe(first);
    const unproven = cache.unproven(() => resolvedOf("unproven"));
    expect(cache.unproven(build)).toBe(unproven);
    expect(built).toBe(1);
    cache.clear();
    expect(cache.of("u_nurse", build)).not.toBe(first);
    expect(cache.unproven(build)).not.toBe(unproven);
    expect(built).toBe(3);
  });
});
