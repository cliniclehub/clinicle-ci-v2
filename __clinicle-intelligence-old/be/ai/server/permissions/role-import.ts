// The role import's plan, pure (docs/features/roles-and-access/SPEC-P34.md P4 §3.3 row P4-1, R1): a mapping file's roles
// matched by name against the clinic's own, the grants each approved area's items give, and the writes that make them.
// A match only gains what it lacks: no rename, no new description, nothing removed. Every write is weighed by the guard
// rails as the editor (guard.ts), so a refused role is in the plan with its code and the route writes nothing at all. A file
// that carries aliases (version 2, SPEC-LEFTOVERS L8) replaces the saved ones in the same batch.
import { aliasKey, APP_ROLE_NAMES, heldAreaIds, type ImportPlan, type ImportPlanRole, type RoleMapping } from "../../shared/role-mapping.ts";
import type { UserErrorKey } from "../user-errors.ts";
import { grantLabel } from "./editor.ts";
import { lastEditorRefusal, writeRefusal, type GrantChange, type GuardCode, type GuardRefusal, type GuardWorld } from "./guard.ts";
import type { Resolved } from "./resolve.ts";
import type { PermissionRole, PermissionWrite, RoleAlias } from "./store.ts";

export { HELD_AREAS } from "../../shared/role-mapping.ts";
const fold = (name: string) => name.trim().toLowerCase();

/** A phi area, or one the owner holds (`held`), that a role approves or that has items: R5 at the data layer (S34-6). */
export function holdsMedicalRecords(mapping: RoleMapping, held: readonly string[]): boolean {
  const closed = new Set(heldAreaIds(mapping, held));
  return mapping.areas.some((area) => closed.has(area.id) && (area.items.length > 0 || mapping.roles.some((role) => role.areas.some((one) => one.id === area.id && one.status === "approved"))));
}

export interface ImportWorld extends GuardWorld {
  /** The live clinic roles. */
  roles: readonly PermissionRole[];
  /** A new clinic role's id (`r_` + 16). */
  newId(): string;
  /** The saved role aliases. */
  aliases?: readonly RoleAlias[];
}
/** A role the import makes or adds to, for the audit rows. */
export interface ImportChange { roleId: string; name: string; description: string; created: boolean; set: GrantChange[] }
/** Why nothing is written: the first refused role's, or G8's over the whole batch. */
export interface ImportRefusal { status: number; code: string; errorKey: UserErrorKey; errorParams?: Record<string, string> }

export function planImport(mapping: RoleMapping, editor: Resolved, world: ImportWorld, words: Record<GuardCode, UserErrorKey>): {
  plan: ImportPlan; changes: ImportChange[]; writes: PermissionWrite[]; refusal: ImportRefusal | null;
} {
  const said = (refusal: GuardRefusal): ImportRefusal => ({ status: refusal.status, code: refusal.code, errorKey: refusal.errorKey ?? words[refusal.code] });
  const areas = new Map(mapping.areas.map((area) => [area.id, area]));
  const roles: ImportPlanRole[] = [];
  const changes: ImportChange[] = [];
  let first: ImportRefusal | null = null;
  for (const entry of mapping.roles) {
    const name = entry.name.trim();
    if (APP_ROLE_NAMES.includes(fold(name))) {
      const refused: ImportRefusal = { status: 409, code: "role_name_taken", errorKey: "serverError.access.roleNameTaken", errorParams: { name } };
      roles.push({ name, action: "refused", add: [], code: refused.code, errorKey: refused.errorKey, errorParams: { name } });
      first ??= refused;
      continue;
    }
    const match = world.roles.find((role) => fold(role.name) === fold(name));
    const roleId = match?.id ?? world.newId();
    const held = match ? world.grants.grantsOf("role", roleId).filter((grant) => grant.effect === "allow").map(grantLabel) : [];
    const set: Array<GrantChange & { effect: "allow" }> = [];
    for (const one of entry.areas) {
      if (one.status !== "approved") continue;
      for (const item of areas.get(one.id)?.items ?? []) {
        const grant = { key: item.kind === "knowledge-space" ? "knowledge.use" : "clinic-data.use", scope: "all", item: { kind: item.kind, id: item.id }, effect: "allow" } as const;
        const label = grantLabel(grant);
        if (!held.includes(label) && !set.some((other) => grantLabel(other) === label)) set.push(grant);
      }
    }
    const subject = { kind: "role" as const, id: roleId };
    const refusal = (match ? null : writeRefusal(editor, null, { kind: "role.create" }, world)) ??
      (set.length > 0 ? writeRefusal(editor, subject, { kind: "grants", set }, world) : null);
    if (refusal) {
      const refused = said(refusal);
      roles.push({ name, ...(match ? { roleId } : {}), action: "refused", add: [], code: refused.code, errorKey: refused.errorKey });
      first ??= refused;
      continue;
    }
    roles.push({ name, roleId, action: match ? (set.length > 0 ? "update" : "same") : "create", add: set.map(grantLabel) });
    if (!match || set.length > 0) changes.push({ roleId, name, description: entry.description, created: !match, set });
  }
  // The file's aliases, by the ids its roles have or get. One named like a clinic role the file does not hold is refused as
  // that role would be (the file itself refuses a name of its own roles or of an app role).
  let aliases: ImportPlan["aliases"];
  let saved: PermissionWrite | null = null;
  if (mapping.aliases !== undefined) {
    const ids = new Map(roles.flatMap(({ name, roleId }) => (roleId ? [[fold(name), roleId] as const] : [])));
    const next = Object.entries(mapping.aliases).map(([name, names]) => ({ name: name.trim(), roleIds: names.flatMap((one) => ids.get(fold(one)) ?? []) }));
    for (const { name } of next) {
      if (!world.roles.some((role) => aliasKey(role.name) === aliasKey(name))) continue;
      const refused: ImportRefusal = { status: 409, code: "role_name_taken", errorKey: "serverError.access.roleNameTaken", errorParams: { name } };
      roles.push({ name, action: "refused", add: [], code: refused.code, errorKey: refused.errorKey, errorParams: { name } });
      first ??= refused;
    }
    const key = (list: readonly RoleAlias[]) => JSON.stringify(list.map(({ name, roleIds }) => [name, [...roleIds].sort()]).sort());
    aliases = { count: next.length, replace: key(next) !== key(world.aliases ?? []) };
    if (aliases.replace && first === null) saved = { kind: "aliases.set", aliases: next };
  }
  const writes = changes.flatMap(({ roleId, name, description, created, set }): PermissionWrite[] => [
    ...(created ? [{ kind: "role.create" as const, id: roleId, name, description }] : []),
    ...(set.length > 0 ? [{ kind: "grants" as const, subject: { kind: "role" as const, id: roleId }, set }] : []),
  ]).concat(saved ?? []);
  const named = new Set([...mapping.roles.flatMap((role) => role.areas.map((one) => one.id)), ...(mapping.screens ?? []).flatMap((screen) => (screen.area === null ? [] : [screen.area]))]);
  const count = (action: ImportPlanRole["action"]) => roles.filter((role) => role.action === action).length;
  const last = first === null && writes.length > 0 ? lastEditorRefusal(world, writes) : null;
  return {
    plan: {
      roles, totals: { create: count("create"), update: count("update"), same: count("same"), refused: count("refused"), grants: roles.reduce((sum, role) => sum + role.add.length, 0) },
      unknownAreas: [...named].filter((id) => !areas.has(id)),
      ...(aliases ? { aliases } : {}),
    },
    changes, writes, refusal: first ?? (last && said(last)),
  };
}
