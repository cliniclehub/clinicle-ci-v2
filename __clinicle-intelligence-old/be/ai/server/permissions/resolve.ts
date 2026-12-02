// The one check, pure (docs/features/roles-and-access/SPEC.md §B-3.3): what a person holds, built once from their facts
// and the stored grants (resolveGrants, cached by cache.ts), and the answer for one key and, optionally, one item
// (resolve). Nothing here reads a file or the clock. Every no carries its reason (B K3). Conversation privacy is never
// asked here (S-1).
import { DEFAULT_ROUTE_PERMISSION, permission, type PermissionKey, type Scope } from "./catalog.ts";
import type { ItemFacts, PersonFacts } from "./facts.ts";
import { SEED, type SeededRole } from "./seed.ts";
import type { ItemRef as GrantItem, StoredGrant } from "./store.ts";

/** The stored grants: people.permissions, or a test's rows. */
export interface GrantSource { grantsOf(kind: "role" | "person", id: string): StoredGrant[] }
export const NO_GRANTS: GrantSource = { grantsOf: () => [] };

/** What a check may name: a grantable item, or one of the internal refs the item checks read. */
export type ItemRef =
  | GrantItem
  | { kind: "routine" | "room" | "department"; id: string }
  /** `departments`: every department the person is in, or is being added to. */
  | { kind: "person"; id: string; departments?: readonly string[] };

export type ReasonCode = "unknown_permission" | "nobody" | "owner_only" | "removed" | "not_granted" | "not_in_your_departments" | "not_yours" | "not_shared";
export interface Decision { allowed: boolean; reason?: ReasonCode }

/** What one person holds after every source is read. */
export interface Resolved {
  facts: PersonFacts;
  /** `owner`: ownerAuthority, every key (fixed). `nobody`: disabled or the platform account, no key. */
  fixed: "owner" | "nobody" | null;
  /** Per key, the scopes held, after role unticks and without adminsOnly keys a non-admin cannot hold (S-2). */
  scopes: ReadonlyMap<PermissionKey, ReadonlySet<Scope>>;
  /** Per key, the items granted, as `kind:id`. */
  items: ReadonlyMap<PermissionKey, ReadonlySet<string>>;
  /** Per key, the person's own unticks: `kind:id`, or AREA for the whole key. */
  denied: ReadonlyMap<PermissionKey, ReadonlySet<string>>;
}

const AREA = "";
export const itemKey = (item: { kind: string; id: string }) => `${item.kind}:${item.id}`;

/** S-5: work no person is proven behind is the Staff template with no departments, heads, clinic roles or personal edits. */
const UNPROVEN: PersonFacts = { id: "", email: "", status: "active", appRole: "staff", ownerAuthority: false, heads: [], departments: [], clinicRoles: [] };

/** B §3.3 steps 2, 3 and 7. A key the catalog does not have, an owner-only or the hidden key is never read from a row. */
export function resolveGrants(person: PersonFacts | null, grants: GrantSource): Resolved {
  const facts = person ?? UNPROVEN;
  const scopes = new Map<PermissionKey, Set<Scope>>();
  const items = new Map<PermissionKey, Set<string>>();
  const denied = new Map<PermissionKey, Set<string>>();
  const fixed = facts.status !== "active" || facts.appRole === "platform" ? "nobody" : facts.ownerAuthority ? "owner" : null;
  if (fixed) return { facts, fixed, scopes, items, denied };
  const add = <V>(into: Map<PermissionKey, Set<V>>, key: PermissionKey, value: V) => into.set(key, (into.get(key) ?? new Set<V>()).add(value));
  // S-2, defence in depth: no row gives a non-admin an adminsOnly key (no seed does, and no guard rail writes one).
  const stored = (kind: "role" | "person", id: string) => grants.grantsOf(kind, id).filter((grant) => {
    const def = permission(grant.key);
    return def !== null && !def.ownerOnly && !def.hidden && (!def.adminsOnly || facts.appRole === "admin" || grant.effect === "deny");
  });
  const take = (grant: StoredGrant) => (grant.item ? add(items, grant.key, itemKey(grant.item)) : add(scopes, grant.key, grant.scope));

  const appRoles: SeededRole[] = [facts.appRole === "admin" ? "admin" : "staff", ...(facts.heads.length > 0 ? ["head" as const] : [])];
  for (const role of appRoles) {
    const rows = stored("role", role);
    // A role's untick is of the whole key; one stored for an item (no guard rail writes it) takes the whole key too (S-8).
    const unticked = new Set(rows.filter((row) => row.effect === "deny").map((row) => row.key));
    for (const { key, scope } of SEED[role]) if (!unticked.has(key)) add(scopes, key, scope);
    for (const row of rows) if (row.effect === "allow" && !unticked.has(row.key)) take(row);
  }
  for (const role of facts.clinicRoles) for (const row of stored("role", role)) if (row.effect === "allow") take(row);
  if (person) {
    for (const row of stored("person", facts.id)) {
      if (row.effect === "allow") take(row);
      else add(denied, row.key, row.item ? itemKey(row.item) : AREA);
    }
  }
  return { facts, fixed, scopes, items, denied };
}

const removed = (resolved: Resolved, key: PermissionKey, item?: ItemRef) => {
  const unticks = resolved.denied.get(key);
  return unticks !== undefined && (unticks.has(AREA) || (item !== undefined && unticks.has(itemKey(item))));
};
const held = (resolved: Resolved, key: PermissionKey, scope: Scope) => resolved.scopes.get(key)?.has(scope) === true;

/** Scope `all` held (the gate's elevation test, and "at least as widely" in the guard rails). */
export function holdsAll(resolved: Resolved, key: string): boolean {
  const def = permission(key);
  if (!def || resolved.fixed === "nobody") return false;
  if (resolved.fixed === "owner") return true;
  if (def.ownerOnly) return false;
  return !removed(resolved, def.key) && held(resolved, def.key, "all");
}

/** This very item granted, and not unticked: what the guard rails let an editor pass on without holding the key at `all`. */
export function holdsItem(resolved: Resolved, key: PermissionKey, item: GrantItem): boolean {
  if (resolved.fixed !== null) return resolved.fixed === "owner";
  return !removed(resolved, key, item) && resolved.items.get(key)?.has(itemKey(item)) === true;
}

const yes: Decision = { allowed: true };
const no = (reason: ReasonCode): Decision => ({ allowed: false, reason });

/** B §3.3's order. `items` answers what the item checks read; an item it does not know fails closed. */
export function resolve(resolved: Resolved, key: string, item?: ItemRef, items: ItemFacts = {}): Decision {
  const def = permission(key);
  if (!def) return no("unknown_permission");
  if (resolved.fixed === "nobody") return no("nobody");
  if (resolved.fixed === "owner") return yes;
  if (def.ownerOnly) return no("owner_only");
  const { facts } = resolved;
  if (def.key === DEFAULT_ROUTE_PERMISSION) return facts.appRole === "admin" ? yes : no("not_granted");
  if (removed(resolved, def.key, item)) return no("removed");
  if ((resolved.scopes.get(def.key)?.size ?? 0) === 0 && (resolved.items.get(def.key)?.size ?? 0) === 0) return no("not_granted");
  if (!item) return yes;
  // An item allow holds that item only: another item of the key needs a scope of it.
  const scopedOrThis = (resolved.scopes.get(def.key)?.size ?? 0) > 0 || resolved.items.get(def.key)?.has(itemKey(item)) === true;
  const all = held(resolved, def.key, "all");
  const inside = (department: string) => department === "" || facts.departments.includes(department);
  const headed = (bot: { department: string; chiefOrOwn: boolean }) => facts.heads.includes(bot.department) && !bot.chiefOrOwn;
  const scoped = (allowed: boolean, otherwise: ReasonCode) => (allowed ? yes : no(otherwise));
  switch (item.kind) {
    case "bot": {
      const bot = items.bot?.(item.id, facts);
      if (def.key === "bots.view" || def.key === "bots.use") return scopedOrThis ? scoped(bot?.visible === true, "not_shared") : no("not_granted");
      return scoped(all || resolved.items.get(def.key)?.has(itemKey(item)) === true ||
        (bot !== undefined && ((held(resolved, def.key, "headed") && headed(bot)) || (held(resolved, def.key, "in") && inside(bot.department)))), "not_in_your_departments");
    }
    case "room": {
      // S-6: the department walls without item allows, and the person's bot unticks.
      const room = items.room?.(item.id);
      return scoped(all || (room !== undefined && held(resolved, def.key, "in") && room.bots.every((id) => {
        const bot = items.bot?.(id, facts);
        return bot !== undefined && inside(bot.department) && !removed(resolved, "bots.view", { kind: "bot", id });
      })), "not_in_your_departments");
    }
    case "routine": {
      const routine = items.routine?.(item.id);
      const bot = routine && items.bot?.(routine.bot, facts);
      return scoped(all || (routine !== undefined && (
        (held(resolved, def.key, "own") && facts.id !== "" && routine.author === facts.id) ||
        (bot !== undefined && held(resolved, def.key, "headed") && headed(bot)) ||
        (def.key === "routines.view" && held(resolved, def.key, "in") && bot?.visible === true) ||
        resolve(resolved, "bots.edit", { kind: "bot", id: routine.bot }, items).allowed)), "not_yours");
    }
    case "api-tool": return scoped(all || resolved.items.get(def.key)?.has(itemKey(item)) === true, "not_granted");
    // Their audience is asked by the authorizer, after this.
    case "knowledge-space": case "mapping-set": return scoped(scopedOrThis, "not_granted");
    case "department": return scoped(all || (held(resolved, def.key, "headed") && facts.heads.includes(item.id)), "not_in_your_departments");
    case "person": {
      const departments = item.departments ?? [];
      return scoped(all || (held(resolved, def.key, "headed") && departments.length > 0 && departments.every((one) => facts.heads.includes(one))),
        "not_in_your_departments");
    }
    default: return no("not_granted");
  }
}
