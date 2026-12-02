// Made-up catalog, boxes and roles for the Roles screens' tests (no real names).
import type { AccessAction, AccessCatalog, AccessItem, Box, CatalogArea, PersonAccess, RoleDetail, RoleSummary } from "../../../../../be/ai/shared/access";

export const ACTIONS: AccessAction[] = ["view", "create", "edit", "delete", "export", "print", "approve", "use"];
const area = (id: string, group: string, actions: AccessAction[], over: Partial<CatalogArea> = {}): CatalogArea =>
  ({ id, labelKey: `permissions.area.${id}`, group, actions, scopes: ["all"], ...over });

export const CATALOG: AccessCatalog = {
  actions: ACTIONS,
  areas: [
    area("bots", "bots", ["view", "create", "edit", "delete", "use"], { scopes: ["all", "in"], items: { view: ["bot"], use: ["bot"] } }),
    area("knowledge", "knowledge", ["view", "export"], { items: { view: ["knowledge-space"] } }),
    area("settings-ai", "settings", ["view", "edit"], { adminsOnly: true }),
    area("owner-backups", "owner", ["export"], { ownerOnly: true, scopes: [] }),
  ],
};

export const BOTS: AccessItem[] = ["Ana", "Ben", "Cy", "Dee", "Eli"].map((name) => ({ id: `b_${name.toLowerCase()}`, name: `Bot ${name}`, department: name === "Eli" ? "" : "Ops" }));
export const SPACES: AccessItem[] = [{ id: "k_front", name: "Front desk guide", department: "Ops" }];
export const ITEMS: RoleDetail["items"] = { bot: BOTS, "knowledge-space": SPACES };

const none = (areaId: string, action: AccessAction, item?: string): Box => ({ area: areaId, ...(item ? { item } : {}), action, state: "none", effective: false, sources: [], mayChange: true });
const ROLE = { kind: "role" as const, roleId: "r_nurse", name: "Nurse", scope: "all" as const };

/** Every box the catalog defines, with a few set: bots.view and bots.use@Ana in the role, an admins-only key, a locked key and an audience item. */
export function boxes(over: Record<string, Partial<Box>> = {}): Box[] {
  const out: Box[] = [];
  for (const one of CATALOG.areas) {
    for (const action of one.actions) {
      out.push(none(one.id, action));
      for (const kind of one.items?.[action] ?? []) for (const item of ITEMS[kind] ?? []) out.push(none(one.id, action, `${kind}:${item.id}`));
    }
  }
  const set = (key: string, change: Partial<Box>) => { const at = out.findIndex((box) => `${box.area}.${box.action}${box.item ? `@${box.item}` : ""}` === key); out[at] = { ...out[at]!, ...change }; };
  set("bots.view", { state: "role", effective: true, sources: [ROLE] });
  set("bots.use@bot:b_ana", { state: "role", effective: true, sources: [ROLE] });
  set("settings-ai.view", { mayChange: false, code: "access_admins_only" });
  set("settings-ai.edit", { mayChange: false, code: "access_admins_only" });
  set("owner-backups.export", { state: "owner", mayChange: false, code: "access_owner_only" });
  set("knowledge.view@knowledge-space:k_front", { state: "role", effective: true, mayChange: false, code: "audience_item", sources: [{ kind: "audience", name: "Front desk" }] });
  for (const [key, change] of Object.entries(over)) set(key, change);
  return out;
}

export const ROLES: RoleSummary[] = [
  { id: "owner", name: "Owner", kind: "app", fixed: true, people: 1, personalChanges: 0 },
  { id: "admin", name: "Admin", kind: "app", people: 2, personalChanges: 0 },
  { id: "head", name: "Head of department", kind: "app", people: 3, personalChanges: 0 },
  { id: "staff", name: "Staff", kind: "app", people: 40, personalChanges: 1 },
  { id: "r_nurse", name: "Nurse", description: "Ward nurses", kind: "clinic", people: 4, personalChanges: 2 },
  { id: "r_desk", name: "Reception", kind: "clinic", people: 1, personalChanges: 0 },
];

const REASON = { owner: "access_role_fixed", support: "access_role_fixed", holds: "access_holds_role", forbidden: "access_forbidden" } as const;
/** A role as the server sends it: a read-only one has no box the viewer may change, and says why. */
export const detail = (id: string, over: Partial<RoleDetail> = {}): RoleDetail => {
  const made: RoleDetail = { role: ROLES.find((role) => role.id === id)!, items: ITEMS, boxes: boxes(), version: "7", editable: true, ...over };
  if (made.readOnlyReason) made.boxes = made.boxes.map((one) => (one.state === "owner" ? one : { ...one, mayChange: false, code: REASON[made.readOnlyReason!] }));
  return made;
};

const PERSON_ROLES = [{ id: "staff", name: "Staff", kind: "app" as const, from: "account" as const }, { id: "r_nurse", name: "Nurse", kind: "clinic" as const }];
/** A person's page as the server sends it: Dana, staff in Ops with the Nurse role; r_lab is a role the editor may not give. */
export const personAccess = (over: Partial<PersonAccess> = {}): PersonAccess => ({
  person: { id: "u_dana", email: "dana@clinic.test", name: "Dana", role: "staff", status: "active", departments: ["Ops"], heads: [], lastSignInAt: null, createdAt: 1, mustChangePassword: false },
  roles: PERSON_ROLES, items: ITEMS, boxes: boxes(), version: "7", editable: true,
  assignable: [{ roleId: "r_nurse", may: true }, { roleId: "r_desk", may: true }, { roleId: "r_lab", may: false, code: "access_above_own" }], ...over,
});
