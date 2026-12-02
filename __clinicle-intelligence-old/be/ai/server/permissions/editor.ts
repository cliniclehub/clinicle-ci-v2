// The permission editor's reading and writing, pure (docs/features/roles-and-access/SPEC.md §B-3.11, §C-3.2): the
// catalog on the wire, what each role gives, the boxes of a person or a role with where each one comes from, and a box's
// change as the grants it writes. Who may make it is guard.ts's; routes/access.ts reads and writes the store.
import type { AccessCatalog, AccessItem, Box, BoxChange, BoxState, CatalogArea } from "../../shared/access.ts";
import { ACTIONS, AREAS, permission, type ItemKind, type PermissionDef, type PermissionKey, type Scope } from "./catalog.ts";
import type { GrantChange } from "./guard.ts";
import { itemKey, type GrantSource } from "./resolve.ts";
import { SEED, type SeededRole } from "./seed.ts";
import type { ItemRef, StoredGrant } from "./store.ts";

/** The app roles, in the editor's order; their people come from People and Departments. */
export const APP_ROLES = ["owner", "admin", "head", "staff"] as const;
export type AppRole = (typeof APP_ROLES)[number];
export const APP_ROLE_NAMES: Readonly<Record<AppRole, string>> = { owner: "Owner", admin: "Admin", head: "Head of department", staff: "Staff" };
export const isAppRole = (id: string): id is AppRole => (APP_ROLES as readonly string[]).includes(id);

export function catalogWire(): AccessCatalog {
  return {
    actions: [...ACTIONS],
    areas: AREAS.map((area): CatalogArea => ({
      id: area.id, labelKey: `permissions.area.${area.id}`, group: area.group, actions: [...area.actions], scopes: [...area.scopes],
      ...(area.items ? { items: Object.fromEntries(Object.entries(area.items).map(([action, kinds]) => [action, [...kinds]])) } : {}),
      ...(area.ownerOnly ? { ownerOnly: true as const } : {}),
      ...(area.adminsOnly ? { adminsOnly: area.adminsOnly === true ? true as const : [...area.adminsOnly] } : {}),
    })),
  };
}

/** What a role gives, per key: its scopes and its items (`kind:id`). */
export type Holds = Map<PermissionKey, { scopes: Set<Scope>; items: Set<string> }>;

/** An app role: its seed without the keys it was unticked from, and its stored allows; a clinic role: its stored allows.
 * The Owner gives every key at `all`. `admins`: the holder's app role is admin, else adminsOnly keys are dropped (S-2). */
export function roleHolds(roleId: string, grants: GrantSource, admins: boolean): Holds {
  const holds: Holds = new Map();
  const at = (key: PermissionKey) => holds.get(key) ?? holds.set(key, { scopes: new Set(), items: new Set() }).get(key)!;
  const kept = (key: PermissionKey) => {
    const def = permission(key);
    return def !== null && !def.hidden && (admins || !def.adminsOnly);
  };
  if (roleId === "owner") {
    for (const area of AREAS) for (const action of area.actions) at(`${area.id}.${action}` as PermissionKey).scopes.add("all");
    return holds;
  }
  const rows = grants.grantsOf("role", roleId);
  const unticked = new Set(rows.filter((row) => row.effect === "deny").map((row) => row.key));
  if (roleId === "admin" || roleId === "head" || roleId === "staff") {
    for (const { key, scope } of SEED[roleId as SeededRole]) if (!unticked.has(key) && kept(key)) at(key).scopes.add(scope);
  }
  for (const row of rows) {
    if (row.effect !== "allow" || unticked.has(row.key) || !kept(row.key)) continue;
    if (row.item) at(row.key).items.add(itemKey(row.item));
    else at(row.key).scopes.add(row.scope);
  }
  return holds;
}

/** The audit's words for a row (§B-3.12): `key@scope` or `key@kind:id`; an untick of the whole key is the key alone. */
export const grantLabel = (grant: Pick<StoredGrant, "key" | "scope" | "item" | "effect">) =>
  grant.item ? `${grant.key}@${itemKey(grant.item)}` : grant.effect === "deny" ? grant.key : `${grant.key}@${grant.scope}`;

const sameRow = (row: { key: string; item?: ItemRef }, key: string, item: ItemRef | undefined) =>
  row.key === key && row.item?.kind === item?.kind && row.item?.id === item?.id;

/** A box's key, item and the scope an allow of it takes; null when the catalog has no such box (G6c's bad_change). */
export function boxOf(change: Pick<BoxChange, "area" | "action" | "item" | "scope">): { def: PermissionDef; item?: ItemRef; scope?: Scope } | null {
  const def = permission(`${change.area}.${change.action}`);
  if (!def || def.hidden) return null;
  let item: ItemRef | undefined;
  if (change.item !== undefined) {
    const at = change.item.indexOf(":");
    const kind = change.item.slice(0, at) as ItemKind;
    if (at < 1 || !(def.items ?? []).includes(kind) || change.item.length === at + 1) return null;
    item = { kind, id: change.item.slice(at + 1) };
  }
  if (change.scope !== undefined && !def.scopes.includes(change.scope)) return null;
  // An owner-only key takes no scope: its allow is written as `all`, for guard.ts to refuse (G5).
  const scope = item || def.ownerOnly ? "all" : change.scope ?? (def.scopes.length === 1 ? def.scopes[0] : undefined);
  return { def, ...(item ? { item } : {}), ...(scope ? { scope } : {}) };
}

/** What the subject's roles give of this box (a person's; none for a role). */
export type Given = (key: PermissionKey, item: ItemRef | undefined) => boolean;

/** §B-3.11: a box's change as the grants it writes on a person (allow, deny or clear), an app role (deltas on its seed) or
 * a clinic role (allows only); an empty list changes nothing; null is bad_change. */
export function grantsOfBox(subject: { kind: "person"; rows: readonly StoredGrant[]; given: Given } | { kind: "role"; id: string; rows: readonly StoredGrant[] },
  change: BoxChange): GrantChange[] | null {
  const box = boxOf(change);
  if (!box || !["add", "remove", "clear"].includes(change.set)) return null;
  const { def, item, scope } = box;
  const key = def.key;
  const row = subject.rows.find((one) => sameRow(one, key, item));
  const clear: GrantChange = { key, scope: item ? "all" : def.scopes[0] ?? "all", ...(item ? { item } : {}), effect: "clear" };
  const allow = (at: Scope): GrantChange => ({ key, scope: at, ...(item ? { item } : {}), effect: "allow" });
  const deny: GrantChange = { key, scope: item ? "all" : def.scopes[0] ?? "all", ...(item ? { item } : {}), effect: "deny" };
  if (change.set === "clear") return row ? [clear] : [];
  if (subject.kind === "person") {
    const given = subject.given(key, item);
    if (change.set === "add") {
      if (row?.effect === "deny" && given) return [clear];
      // Their roles give it already, and no scope beyond theirs was asked for. A knowledge space's or mapping set's allow
      // is its audience's (G9): it is written for guard.ts to refuse.
      const audience = item?.kind === "knowledge-space" || item?.kind === "mapping-set";
      if (!row && given && !audience && (item !== undefined || change.scope === undefined || def.scopes.length === 1)) return [];
      if (!scope) return null;
      return row?.effect === "allow" && row.scope === scope ? [] : [allow(scope)];
    }
    if (row?.effect === "allow" && !given) return [clear];
    return row?.effect === "deny" ? [] : [deny];
  }
  const seeded = isAppRole(subject.id) && subject.id !== "owner" ? SEED[subject.id as SeededRole].filter((grant) => grant.key === key) : null;
  if (change.set === "add") {
    if (!scope) return null;
    if (!item && seeded?.some((grant) => grant.scope === scope)) return row?.effect === "deny" ? [clear] : [];
    return row?.effect === "allow" && row.scope === scope ? [] : [allow(scope)];
  }
  // A role's untick is of the whole key (resolve.ts); a clinic role's or an item's is the allow's removal.
  if (seeded && !item && (seeded.length > 0 || row?.effect === "allow")) return row?.effect === "deny" ? [] : seeded.length > 0 ? [deny] : [clear];
  return row?.effect === "allow" ? [clear] : item && seeded ? null : [];
}

export interface BoxContext {
  /** The items the editor sees, per kind. */
  items: Partial<Record<ItemKind, AccessItem[]>>;
  /** The roles whose grants make the subject's boxes: [id, name, what it gives]. */
  roles: ReadonlyArray<{ id: string; name: string; holds: Holds }>;
  /** A person's own rows; none for a role. */
  personal?: readonly StoredGrant[];
  /** A person's: whether their roles give it (resolve without their own rows); a role's is what it holds. */
  given?: Given;
  /** Whether the person holds it after everything (resolve); a role's is what it gives. */
  effective?(key: PermissionKey, item: ItemRef | undefined): boolean;
  /** The owner's page or the Owner role: everything, owner-only included. */
  owner?: boolean;
  /** Whether the editor may change this box, and why not (a §B-3.9 code). */
  mayChange(def: PermissionDef, item: ItemRef | undefined, on: boolean): { may: boolean; code?: string };
}

/** Every box the catalog defines for this subject: each area × action, then each listed item of the kinds it takes. */
export function boxesOf(context: BoxContext): Box[] {
  const boxes: Box[] = [];
  for (const area of AREAS) {
    for (const action of area.actions) {
      const def = permission(`${area.id}.${action}`)!;
      const items: Array<ItemRef | undefined> = [undefined, ...(def.items ?? []).flatMap((kind) => (context.items[kind] ?? []).map((one) => ({ kind, id: one.id })))];
      for (const item of items) {
        const sources = context.roles.flatMap(({ id, name, holds }) => {
          const held = holds.get(def.key);
          if (!held) return [];
          const scopes: Scope[] = item && held.items.has(itemKey(item)) ? ["all"] : [...held.scopes];
          return scopes.map((scope) => ({ kind: "role" as const, roleId: id, name, scope }));
        });
        const mine = context.personal?.find((row) => sameRow(row, def.key, item));
        const fromRoles = context.given ? context.given(def.key, item) : sources.length > 0;
        const state: BoxState = def.ownerOnly ? "owner" : mine?.effect === "deny" ? "personal-remove" : mine ? "personal-add" : fromRoles ? "role" : "none";
        const effective = context.effective ? context.effective(def.key, item) : state === "role" || (context.owner === true && def.ownerOnly === true);
        const { may, code } = context.mayChange(def, item, state === "role" || state === "personal-add");
        boxes.push({ area: area.id, ...(item ? { item: itemKey(item) } : {}), action, state, effective, sources: def.ownerOnly || !fromRoles ? [] : sources,
          ...(state === "personal-add" && !item ? { scope: mine!.scope } : {}), mayChange: may, ...(code ? { code } : {}) });
      }
    }
  }
  return boxes;
}
