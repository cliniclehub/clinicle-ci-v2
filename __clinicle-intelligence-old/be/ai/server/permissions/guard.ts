// The guard rails on a permission write, pure (docs/features/roles-and-access/SPEC.md §B-3.9): checked after the body
// is read and again inside the store's transaction against the fresh generation (B K14); bulk edit asks once per
// person, and G8 once more over the whole write (lastEditorRefusal). "Held by the editor" is always the editor's effective set: after their own unticks, without the adminsOnly
// keys they cannot hold. No rule here reaches another person's private conversation (G7, S-1): that is not a key.
import { permission, type PermissionKey } from "./catalog.ts";
import type { PersonFacts } from "./facts.ts";
import { holdsAll, holdsItem, NO_GRANTS, resolve, resolveGrants, type GrantSource, type Resolved } from "./resolve.ts";
import type { ItemRef, PermissionWrite, StoredGrant, Subject } from "./store.ts";

export type GuardCode =
  | "access_forbidden" | "access_self" | "access_holds_role" | "access_role_fixed" | "access_owner_only" | "access_above_own"
  | "access_admins_only" | "bad_change" | "unknown_item" | "last_role_editor" | "audience_item" | "person_not_found" | "access_owner_tier";
export interface GuardRefusal {
  status: 400 | 403 | 404 | 409;
  code: GuardCode;
  /** Where the words are not the code's own: S-10's "an admin holds this role". */
  errorKey?: "serverError.access.adminHolds";
}

export type GrantChange = Extract<PermissionWrite, { kind: "grants" }>["set"][number];
export type GuardChange =
  | { kind: "read" }
  | { kind: "grants"; set: readonly GrantChange[] }
  | { kind: "members"; add: readonly string[]; remove: readonly string[] }
  | { kind: "role.create"; copyOf?: string }
  | { kind: "role.update" }
  | { kind: "role.delete" };

/** The clinic as it is now, for the rules that weigh more than the editor and the target. */
export interface GuardWorld {
  ownerSet: boolean;
  /** Every person row, the platform account included. */
  people: readonly PersonFacts[];
  grants: GrantSource;
  /** G6d: the item exists and the editor can see it (a bot: the editor's VisibleSet). */
  item(ref: ItemRef): boolean;
  /** S34-3: a mapping set whose connection's tier is finance or restricted (LOCKED_TIERS). Absent: none is. */
  locked?(ref: ItemRef): boolean;
}

/** Local loopback with ownerAuthority (the command line's equal): every key, no person, no role. */
export const LOCAL_EDITOR: Resolved = resolveGrants(
  { id: "", email: "", status: "active", appRole: "owner", ownerAuthority: true, heads: [], departments: [], clinicRoles: [] }, NO_GRANTS);

const APP_ROLES: readonly string[] = ["owner", "admin", "head", "staff"];
const AUDIENCE_KINDS: readonly string[] = ["knowledge-space", "mapping-set"];

const refuse = (status: GuardRefusal["status"], code: GuardCode): GuardRefusal => ({ status, code });
const holdsRole = (facts: PersonFacts, role: string) =>
  role === "head" ? facts.heads.length > 0 : role === "admin" || role === "staff" ? facts.appRole === role : facts.clinicRoles.includes(role);
const activeAdmin = (facts: PersonFacts) => facts.status === "active" && facts.appRole === "admin";

/** People who may manage permissions: G8 counts them before and after the change. */
const editors = (people: readonly PersonFacts[], grants: GrantSource) =>
  people.filter((facts) => resolve(resolveGrants(facts, grants), "access.edit").allowed).length;

/** `target` is the person or role changed; null for role.create. */
export function writeRefusal(editor: Resolved, target: Subject | null, change: GuardChange, world: GuardWorld): GuardRefusal | null {
  const me = editor.facts;
  const authority = editor.fixed === "owner";
  const find = (id: string) => world.people.find((facts) => facts.id === id);
  // G1
  const need: PermissionKey = change.kind === "read" ? "access.view" : change.kind === "role.create" ? "access.create" : change.kind === "role.delete" ? "access.delete" : "access.edit";
  if (!resolve(editor, need).allowed) return refuse(403, "access_forbidden");
  if (change.kind === "read") return null;

  const person = target?.kind === "person" ? find(target.id) : undefined;
  const role = target?.kind === "role" ? target.id : null;
  const members = change.kind === "members" ? [...change.add, ...change.remove] : [];
  // G2
  if (me.id !== "" && ((target?.kind === "person" && target.id === me.id) || members.includes(me.id))) return refuse(403, "access_self");
  // G3: the app roles' members come from People and Departments, and they are never renamed or deleted.
  if (role === "owner" || (role !== null && APP_ROLES.includes(role) && change.kind !== "grants")) return refuse(403, "access_role_fixed");
  if (role !== null && holdsRole(me, role)) return refuse(403, "access_holds_role");
  // G4: an admin is the owner's to change, through their own permissions, a clinic role's members or the role's end.
  if (person?.appRole === "owner" || members.some((id) => find(id)?.appRole === "owner")) return refuse(403, "access_role_fixed");
  const changesAdmin = person?.appRole === "admin" || role === "admin" || members.some((id) => find(id)?.appRole === "admin") ||
    (change.kind === "role.delete" && world.people.some((facts) => facts.appRole === "admin" && facts.clinicRoles.includes(role!)));
  if (changesAdmin && !authority) return refuse(403, "access_owner_only");
  // G5
  const set = change.kind === "grants" ? change.set : [];
  for (const entry of set) {
    const def = permission(entry.key);
    if (!def) return refuse(400, "bad_change");
    if (def.ownerOnly || def.hidden) return refuse(403, "access_owner_only");
  }
  // G6: what the change gives, and to whom.
  const roleAllows = (id: string | undefined | null) => (id ? world.grants.grantsOf("role", id) : []).filter((grant) => grant.effect === "allow");
  const given: ReadonlyArray<Pick<StoredGrant, "key" | "item">> = change.kind === "grants" ? set.filter((entry) => entry.effect === "allow")
    : change.kind === "members" && change.add.length > 0 ? roleAllows(role)
    : change.kind === "role.create" ? roleAllows(change.copyOf) : [];
  if (given.some((grant) => !holdsAll(editor, grant.key) && !(grant.item && holdsItem(editor, grant.key, grant.item)))) return refuse(403, "access_above_own");
  // G6a (S-2)
  const toAdmins = change.kind === "members" ? change.add.every((id) => find(id)?.appRole === "admin") : person ? person.appRole === "admin" : role === "admin";
  if (!toAdmins && given.some((grant) => permission(grant.key)!.adminsOnly)) return refuse(403, "access_admins_only");
  // G6b (S-10)
  if (change.kind === "grants" && role !== null && role !== "staff" && given.length > 0 && !authority &&
    world.people.some((facts) => activeAdmin(facts) && holdsRole(facts, role))) {
    return { status: 403, code: "access_owner_only", errorKey: "serverError.access.adminHolds" };
  }
  for (const entry of set) {
    const def = permission(entry.key)!;
    // G6c: a clinic role is stored whole, allows only.
    if ((entry.effect !== "clear" && !def.scopes.includes(entry.scope)) || (entry.effect === "deny" && role !== null && !APP_ROLES.includes(role)) ||
      (entry.item && (!(def.items ?? []).includes(entry.item.kind) || entry.scope !== "all"))) return refuse(400, "bad_change");
    // G6d: the refusal never names the item.
    if (entry.item && entry.effect !== "clear" && !world.item(entry.item)) return refuse(404, "unknown_item");
  }
  // G9: allows on these live in the item's audience (Access Map), and a clinic role's beside it (SPEC-P34 P4 §3.1); only a
  // person's untick lives here.
  const clinicRole = role !== null && !APP_ROLES.includes(role);
  if (set.some((entry) => entry.item && AUDIENCE_KINDS.includes(entry.item.kind) && entry.effect !== "clear" && (entry.effect === "allow" || role !== null) &&
    !(clinicRole && entry.effect === "allow"))) {
    return refuse(409, "audience_item");
  }
  // S34-3: a role grant skips the second approver an audience change needs (R6), so only ownerAuthority opens a finance or
  // restricted mapping set to a clinic role, by a grant or a copy.
  if (((change.kind === "grants" && clinicRole) || change.kind === "role.create") && !authority &&
    given.some((grant) => grant.item?.kind === "mapping-set" && world.locked?.(grant.item) === true)) return refuse(403, "access_owner_tier");
  // G6c: an app role's untick is of the whole key (resolve reads no item untick on a role).
  if (role !== null && set.some((entry) => entry.item && entry.effect === "deny")) return refuse(400, "bad_change");
  // G10
  if ((target?.kind === "person" && (!person || person.appRole === "platform")) ||
    members.some((id) => find(id)?.appRole === "platform" || !find(id))) return refuse(404, "person_not_found");
  // G8, last: it weighs the clinic after the change.
  if (!world.ownerSet && (change.kind === "grants" || change.kind === "members" || change.kind === "role.delete")) {
    const after = change.kind === "grants" && target ? overlay(world.grants, target, set) : world.grants;
    const people = world.people.map((facts) => {
      if (change.kind === "members" && change.add.includes(facts.id)) return { ...facts, clinicRoles: [...facts.clinicRoles, role!] };
      if ((change.kind === "members" && change.remove.includes(facts.id)) || change.kind === "role.delete") {
        return { ...facts, clinicRoles: facts.clinicRoles.filter((id) => id !== role) };
      }
      return facts;
    });
    if (editors(world.people, world.grants) > 0 && editors(people, after) === 0) return refuse(409, "last_role_editor");
  }
  return null;
}

/** G8 over a whole write (a bulk apply, or one person's several changes), each part of which writeRefusal passed alone:
 * the clinic after every part of it. */
export function lastEditorRefusal(world: GuardWorld, writes: readonly PermissionWrite[]): GuardRefusal | null {
  if (world.ownerSet) return null;
  let grants = world.grants;
  let people = world.people;
  for (const write of writes) {
    if (write.kind === "grants") grants = overlay(grants, write.subject, write.set);
    if (write.kind === "members") {
      people = people.map((facts) => write.add.includes(facts.id) ? { ...facts, clinicRoles: [...facts.clinicRoles, write.roleId] }
        : write.remove.includes(facts.id) ? { ...facts, clinicRoles: facts.clinicRoles.filter((id) => id !== write.roleId) } : facts);
    }
  }
  return editors(world.people, world.grants) > 0 && editors(people, grants) === 0 ? refuse(409, "last_role_editor") : null;
}

/** The stored grants with this change applied to its subject: one row per key and item (the table's unique index). */
function overlay(grants: GrantSource, subject: Subject, set: readonly GrantChange[]): GrantSource {
  const same = (left: { key: string; item?: ItemRef }, right: { key: string; item?: ItemRef }) =>
    left.key === right.key && left.item?.kind === right.item?.kind && left.item?.id === right.item?.id;
  return {
    grantsOf(kind, id) {
      const rows = grants.grantsOf(kind, id);
      if (kind !== subject.kind || id !== subject.id) return rows;
      const kept = rows.filter((row) => !set.some((entry) => same(row, entry)));
      return [...kept, ...set.flatMap((entry) => (entry.effect === "clear" ? [] : [{ key: entry.key, scope: entry.scope, ...(entry.item ? { item: entry.item } : {}), effect: entry.effect }]))];
    },
  };
}
