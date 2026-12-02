// The seeded roles (SPEC §A-3.2, §A-4 test 6, §D-4 T7) and, on the seeds alone, the decisions of the frozen oracle
// (§D-3.4 step 1: T3 at the decision level): who passes today's admin gate, the owner-only checks, the approval cap and
// the people rules is exactly who the seeds give the matching permission.
import { describe, expect, it } from "vitest";

import { APPROVAL_MODES, levelWithin, type ApprovalMode } from "../../shared/approval-mode.ts";
import { ACTORS, CONTEXTS, type GridActor } from "../testing/permissions-legacy/actors.ts";
import { approvalCap } from "../testing/permissions-legacy/caps.ts";
import { OWNER_SITES } from "../testing/permissions-legacy/owner-sites.ts";
import { changeRefusal, createRefusal, resetRefusal } from "../testing/permissions-legacy/people-rules.ts";
import { routeSamples } from "../testing/permissions-legacy/route-samples.ts";
import { legacyGate, platformAllowed, requiredScope } from "../testing/permissions-legacy/scope.ts";
import { DEFAULT_ROUTE_PERMISSION, PERMISSIONS, SCOPES, permission, type PermissionKey, type Scope } from "./catalog.ts";
import { SEED } from "./seed.ts";

/** §A-3.2's table, role by role: `scope: keys`. */
const TABLE: Record<keyof typeof SEED, ReadonlyArray<readonly [Scope, string]>> = {
  staff: [
    ["in", "bots.view bots.use"],
    ["own", "conversations.edit conversations.delete conversations.export"],
    ["in", "rooms.view rooms.edit rooms.use"],
    ["in", "documents.view documents.create documents.export"], ["own", "documents.delete"],
    // Staff's bots export clinic data today (data_export); an admin can untick it for a role or a person (PLAN, step 6).
    ["in", "clinic-data.view clinic-data.export clinic-data.use"],
    ["in", "routines.view"], ["own", "routines.create routines.edit routines.delete routines.use"],
    ["in", "webhooks.view"],
  ],
  head: [
    ["headed", "bots.create bots.edit bots.approve"],
    ["headed", "knowledge.view knowledge.create knowledge.edit knowledge.delete knowledge.use"],
    ["headed", "routines.edit routines.delete routines.use"],
    ["headed", "people.view people.create"],
    ["headed", "departments.view departments.edit"],
  ],
  admin: [
    ["all", "bots.view bots.create bots.edit bots.delete bots.approve bots.use"],
    ["all", "bot-tools.view bot-tools.edit bot-tools.approve"],
    ["own", "conversations.edit conversations.delete conversations.export"],
    ["all", "rooms.view rooms.create rooms.edit rooms.delete rooms.use"],
    ["all", "knowledge.view knowledge.create knowledge.edit knowledge.delete knowledge.use"],
    ["all", "documents.view documents.create documents.delete documents.export"],
    ["all", "clinic-data.view clinic-data.edit clinic-data.export clinic-data.use"],
    ["all", "data-sources.view data-sources.create data-sources.edit data-sources.delete data-sources.approve"],
    ["all", "routines.view routines.create routines.edit routines.delete routines.use"],
    ["all", "webhooks.view webhooks.create webhooks.edit webhooks.delete"],
    ["all", "people.view people.create people.edit"],
    ["all", "departments.view departments.create departments.edit departments.delete departments.approve"],
    ["all", "access.view access.create access.edit access.delete"],
    ["all", "access-map.view access-map.edit"],
    ["all", "activity.view activity.export"],
    ["all", "settings-ai.view settings-ai.edit settings-bots.view settings-bots.edit settings-desktops.view settings-desktops.edit"],
    ["all", "settings-connections.view settings-connections.edit settings-devices.view settings-devices.create settings-devices.delete"],
    ["all", "settings-server.view settings-server.edit settings-data.view settings-data.edit"],
    ["all", "settings-builder.view settings-builder.edit settings-builder.approve"],
    ["all", "system.unlisted"],
  ],
};

/** What goldens/seeded-roles.json holds: per app role, each key it holds by seed and at which scope. The owner holds
 * every key, owner-only included, whatever the scope ("fixed"). */
function golden(): string {
  const roles = {
    owner: Object.fromEntries([...PERMISSIONS.keys()].map((key) => [key, "fixed"])),
    admin: Object.fromEntries(SEED.admin.map(({ key, scope }) => [key, scope])),
    head: Object.fromEntries(SEED.head.map(({ key, scope }) => [key, scope])),
    staff: Object.fromEntries(SEED.staff.map(({ key, scope }) => [key, scope])),
  };
  return `${JSON.stringify({ version: 1, roles }, null, 2)}\n`;
}

describe("the seeds", () => {
  it("are §A-3.2's table, in order", () => {
    for (const role of ["staff", "head", "admin"] as const) {
      expect(SEED[role], role).toEqual(TABLE[role].flatMap(([scope, keys]) => keys.split(" ").map((key) => ({ key, scope }))));
    }
  });

  it("match goldens/seeded-roles.json (T7)", async () => {
    await expect(golden()).toMatchFileSnapshot("./goldens/seeded-roles.json");
  });

  it("name catalog keys once each, at a scope the key lists", () => {
    for (const [role, grants] of Object.entries(SEED)) {
      expect(new Set(grants.map(({ key }) => key)).size, role).toBe(grants.length);
      for (const { key, scope } of grants) expect(permission(key)?.scopes, `${role} ${key}`).toContain(scope);
    }
  });

  it("give owner-only keys to nobody, the hidden key and adminsOnly keys to Admin only", () => {
    const held = (role: keyof typeof SEED) => SEED[role].map(({ key }) => permission(key)!);
    expect(held("admin").filter((def) => def.ownerOnly)).toEqual([]);
    for (const role of ["head", "staff"] as const) expect(held(role).filter((def) => def.ownerOnly || def.hidden || def.adminsOnly), role).toEqual([]);
    expect(held("head").filter((def) => def.key === "departments.approve")).toEqual([]);
  });

  it("give Admin every key that is not owner-only", () => {
    expect([...PERMISSIONS.values()].filter((def) => !def.ownerOnly && !SEED.admin.some(({ key }) => key === def.key)).map((def) => def.key)).toEqual([]);
  });
});

// T3 on the seeds alone: each person of the grid holds their app role's seed, Head's while they manage a department, and
// everything while they have ownerAuthority (K6). The platform account and a person whose row is gone are not subjects
// (S-9): they keep the legacy path.
type Held = ReadonlyMap<PermissionKey, ReadonlySet<Scope>>;

const subjects = ACTORS.filter((actor) => actor.credential === "person" && actor.person && actor.person.appRole !== "platform");

function seeded(actor: GridActor): Held {
  const held = new Map<PermissionKey, Set<Scope>>();
  if (actor.ownerAuthority) {
    for (const key of PERMISSIONS.keys()) held.set(key, new Set(SCOPES));
    return held;
  }
  const grants = [...(actor.person!.appRole === "admin" ? SEED.admin : SEED.staff), ...(actor.person!.heads.length > 0 ? SEED.head : [])];
  for (const { key, scope } of grants) held.set(key, (held.get(key) ?? new Set<Scope>()).add(scope));
  return held;
}

const holds = (held: Held, key: PermissionKey, scope?: Scope) => scope === undefined ? (held.get(key)?.size ?? 0) > 0 : held.get(key)?.has(scope) === true;

describe("the seeds against the oracle", () => {
  const samples = routeSamples();

  it("let through today's admin routes exactly the people holding the default route key", () => {
    const differ: string[] = [];
    for (const actor of subjects) {
      const held = holds(seeded(actor), DEFAULT_ROUTE_PERMISSION);
      for (const context of CONTEXTS) {
        for (const { method, path } of samples) {
          if (requiredScope(method, path, context.features) !== "admin" || platformAllowed(method, path)) continue;
          if (legacyGate(actor, method, path, context).allow !== held) differ.push(`${actor.name} ${method} ${path} ${JSON.stringify(context)}`);
        }
      }
    }
    expect(differ).toEqual([]);
    expect(subjects.filter((actor) => holds(seeded(actor), DEFAULT_ROUTE_PERMISSION)).map((actor) => actor.name)).toEqual(["owner", "admin", "ownerless admin"]);
  });

  // Not a decision-level check of the seeds: T3 (equivalence.test.ts) compares the gate on the seeds, with each route's
  // declared key (routes.ts), with the oracle route by route.
  it("hold the Staff template for everyone, and today's client routes admit everyone", () => {
    const refused: string[] = [];
    for (const actor of subjects) {
      for (const context of CONTEXTS) {
        for (const { method, path } of samples) {
          if (requiredScope(method, path, context.features) === "client" && !legacyGate(actor, method, path, context).allow) refused.push(`${actor.name} ${method} ${path}`);
        }
      }
      const held = seeded(actor);
      for (const { key, scope } of SEED.staff) expect(holds(held, key, scope) || holds(held, key, "all"), `${actor.name} ${key}@${scope}`).toBe(true);
    }
    expect(refused).toEqual([]);
  });

  it("give the owner-only keys exactly to whom ownerAuthority answers yes", () => {
    const sites: Record<string, PermissionKey> = {
      "DELETE /api/auth/sessions/x0": "owner-ownership.edit",
      "PATCH /api/config": "owner-clinic-rules.edit",
      "POST /api/workspace-backup/export": "owner-backups.export",
      "GET /api/workspace-backup/status": "owner-backups.view",
      "POST /api/auth/pairing": "owner-ownership.edit",
    };
    const owned = OWNER_SITES.filter((site) => site.check === "ownerAuthority");
    expect(owned.map((site) => `${site.route!.method} ${site.route!.path}`).sort()).toEqual(Object.keys(sites).sort());
    for (const actor of subjects) {
      for (const key of Object.values(sites)) expect(holds(seeded(actor), key), `${actor.name} ${key}`).toBe(actor.ownerAuthority);
      for (const def of PERMISSIONS.values()) if (def.ownerOnly) expect(holds(seeded(actor), def.key), `${actor.name} ${def.key}`).toBe(actor.ownerAuthority);
    }
  });

  it("give today's approval cap on a shared clinic: the ceiling with bot-tools.edit everywhere, Auto with bots.edit on a headed bot", () => {
    for (const actor of subjects) {
      const held = seeded(actor);
      for (const headsBot of [false, ...(actor.person!.heads.length > 0 ? [true] : [])]) {
        for (const ceiling of APPROVAL_MODES) {
          const cap: ApprovalMode | null = holds(held, "bot-tools.edit", "all") ? ceiling
            : headsBot && holds(held, "bots.edit", "headed") ? (levelWithin("auto", ceiling) ? "auto" : ceiling) : null;
          expect(cap, `${actor.name} headsBot=${headsBot} ${ceiling}`).toBe(approvalCap({ clinicShared: true, role: actor.role, headsBot }, ceiling));
        }
      }
    }
  });

  it("leave the approval cap off a shared clinic to the ceiling for everyone, whatever the seeds hold (step 5b keeps it)", () => {
    for (const actor of subjects) {
      for (const headsBot of [false, true]) {
        for (const ceiling of APPROVAL_MODES) {
          expect(approvalCap({ clinicShared: false, role: actor.role, headsBot }, ceiling), `${actor.name} headsBot=${headsBot} ${ceiling}`).toBe(ceiling);
        }
      }
    }
    // Staff holds neither key the shared-clinic cap reads, so the seeds alone would give them null here.
    expect(holds(seeded(subjects.find((actor) => actor.name === "staff in Ops")!), "bot-tools.edit", "all")).toBe(false);
  });

  it("give today's people rules: making staff with people.create, admins with owner powers, changes with people.edit", () => {
    const staff = { id: "u_targetstaff00000", role: "staff" as const, status: "active" as const };
    const admin = { id: "u_targetadmin00000", role: "admin" as const, status: "active" as const };
    for (const actor of subjects) {
      const held = seeded(actor);
      const heads = actor.person!.heads;
      for (const departments of [[], ["Ops"], ["Finance"], ["Ops", "Finance"]]) {
        const seedMakesStaff = holds(held, "people.create", "all") ||
          (holds(held, "people.create", "headed") && departments.length > 0 && departments.every((department) => heads.includes(department)));
        expect(createRefusal(actor.actor, "staff", departments) === null, `${actor.name} staff in ${departments}`).toBe(seedMakesStaff);
        expect(createRefusal(actor.actor, "admin", departments) === null, `${actor.name} admin in ${departments}`).toBe(holds(held, "owner-ownership.edit"));
      }
      const context = { ownerSet: actor.ownerSet, activeAdmins: 2 };
      expect(changeRefusal(actor.actor, staff, { name: "New name" }, context) === null, `${actor.name} renames staff`).toBe(holds(held, "people.edit", "all"));
      expect(resetRefusal(actor.actor, staff) === null, `${actor.name} resets staff`).toBe(holds(held, "people.edit", "all"));
      expect(changeRefusal(actor.actor, admin, { name: "New name" }, context) === null, `${actor.name} renames an admin`).toBe(holds(held, "owner-ownership.edit"));
      expect(resetRefusal(actor.actor, admin) === null, `${actor.name} resets an admin`).toBe(holds(held, "owner-ownership.edit"));
    }
  });
});
