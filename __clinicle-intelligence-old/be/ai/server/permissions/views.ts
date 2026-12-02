// What the permission editor shows (docs/features/roles-and-access/SPEC.md §B-3.11, §C-3.2 to §C-3.4): a person's page and
// a role's, the roles with their people, each box with where it comes from and whether this editor may change it (the
// guard rails, guard.ts, asked of the change the box would make), and the audit's key lists of a change (§B-3.12).
// routes/access.ts serves and writes them.
import type { BoxChange, PersonAccess, RoleDetail, RoleSummary } from "../../shared/access.ts";
import type { WirePerson } from "../../shared/clinic.ts";
import type { PeopleHost } from "../host/people-host.ts";
import type { PeopleStore, Person } from "../people-store.ts";
import type { PermissionDef, PermissionKey } from "./catalog.ts";
import { APP_ROLE_NAMES, APP_ROLES, boxesOf, grantLabel, grantsOfBox, isAppRole, roleHolds, type AppRole, type Holds } from "./editor.ts";
import type { PersonFacts } from "./facts.ts";
import { writeRefusal, type GrantChange, type GuardWorld } from "./guard.ts";
import { itemKey, resolve, resolveGrants, type Resolved } from "./resolve.ts";
import { PLATFORM_GRANTS, PLATFORM_ROLE_ID } from "./platform.ts";
import type { ItemRef, StoredGrant, Subject } from "./store.ts";

/** Clinicle support's fixed role, shown after Owner (SPEC-P34 P3 §3.1): its boxes are PLATFORM_GRANTS, never editable. */
const PLATFORM_ROLE_NAME = "Clinicle support";
const PLATFORM_HOLDS: Holds = new Map(PLATFORM_GRANTS.map((key) => [key, { scopes: new Set(["all" as const]), items: new Set<string>() }]));

/** Who is editing: a clinic person, or the machine's owner on loopback (no person, every key). */
export interface Editor { resolved: Resolved; facts: PersonFacts | null }
type Rows = { allow: string[]; deny: string[] };

export function createAccessViews(deps: {
  people: Pick<PeopleStore, "list" | "owner" | "permissions">;
  host: Pick<PeopleHost, "held" | "check" | "itemsOf" | "lockedItem">;
}) {
  const { people, host } = deps;
  const store = people.permissions;
  const generation = () => String(store.generation());
  const clinicPeople = () => people.list().filter((person) => person.role !== "platform");
  /** The clinic now, for the guard rails; `quick` leaves out G8, which only a write weighs (the boxes' offers do not). */
  const worldOf = (editor: Editor, quick = false): GuardWorld => {
    const listed = host.itemsOf(editor.facts);
    return {
      ownerSet: quick || people.owner() !== null, people: people.list().map((person) => host.held(person).facts), grants: store,
      item: (ref) => listed[ref.kind]?.some((one) => one.id === ref.id) === true,
      locked: (ref) => host.lockedItem(ref),
    };
  };
  const roleName = (id: string) => (id === PLATFORM_ROLE_ID ? PLATFORM_ROLE_NAME : isAppRole(id) ? APP_ROLE_NAMES[id] : store.role(id)?.name);
  const holdsRole = (facts: PersonFacts | null, id: string) => facts !== null &&
    (id === "head" ? facts.heads.length > 0 : isAppRole(id) ? facts.appRole === id : facts.clinicRoles.includes(id));
  const roleExists = (id: string) => isAppRole(id) || store.role(id) !== undefined;
  const membersOf = (id: string): Person[] => clinicPeople().filter((person) => person.status === "active" && holdsRole(host.held(person).facts, id));

  const wire = (person: Person, facts: PersonFacts): WirePerson => ({
    id: person.id, email: person.email, name: person.name, role: person.role as WirePerson["role"], status: person.status, departments: [...facts.departments],
    heads: [...facts.heads], lastSignInAt: person.lastSignInAt, createdAt: person.createdAt, mustChangePassword: person.mustChangePassword, ...(person.demo ? { demo: true as const } : {}),
  });
  /** The roles whose grants a person holds: their app role, Head while they head a department, their clinic roles. */
  const rolesOfPerson = (person: Person, facts: PersonFacts) => {
    const admins = person.role === "admin" || person.role === "owner";
    const app: AppRole = person.role === "owner" ? "owner" : person.role === "admin" ? "admin" : "staff";
    return [
      { id: app, name: APP_ROLE_NAMES[app], kind: "app" as const, from: "account" as const },
      ...(facts.heads.length > 0 ? [{ id: "head", name: APP_ROLE_NAMES.head, kind: "app" as const, from: "heads" as const }] : []),
      ...facts.clinicRoles.flatMap((id) => (store.role(id) ? [{ id, name: store.role(id)!.name, kind: "clinic" as const }] : [])),
    ].map((role) => ({ ...role, holds: roleHolds(role.id, store, admins) }));
  };
  /** What the person's roles give, without their own rows. */
  const givenOf = (facts: PersonFacts) => {
    const roles = resolveGrants(facts, { grantsOf: (kind, id) => (kind === "person" ? [] : store.grantsOf(kind, id)) });
    return (key: PermissionKey, item: ItemRef | undefined) => host.check(roles, key, item).allowed;
  };
  const boxChange = (def: PermissionDef, item: ItemRef | undefined, on: boolean): BoxChange => ({
    area: def.area, action: def.action as BoxChange["action"], set: on ? "remove" : "add", ...(item ? { item: itemKey(item) } : {}),
    ...(on || item || def.ownerOnly ? {} : { scope: def.scopes[0] }),
  });

  const personPage = (editor: Editor, person: Person): PersonAccess => {
    const { facts, resolved } = host.held(person);
    const reason = editor.facts?.id === person.id ? "self" : person.role === "owner" ? "owner" : !resolve(editor.resolved, "access.edit").allowed ? "forbidden" : undefined;
    const fixed = { self: "access_self", owner: "access_role_fixed", forbidden: "access_forbidden" } as const;
    const personal = store.grantsOf("person", person.id);
    const given = givenOf(facts);
    const quick = worldOf(editor, true);
    const roles = rolesOfPerson(person, facts);
    const subject: Subject = { kind: "person", id: person.id };
    return {
      person: wire(person, facts), roles: roles.map(({ holds: _holds, ...role }) => role), items: host.itemsOf(editor.facts),
      boxes: boxesOf({
        items: host.itemsOf(editor.facts), roles, personal, given, owner: person.role === "owner",
        effective: (key, item) => resolved !== null && host.check(resolved, key, item).allowed,
        mayChange(def, item, on) {
          if (reason) return { may: false, code: fixed[reason] };
          const set = grantsOfBox({ kind: "person", rows: personal, given }, boxChange(def, item, on));
          const refusal = set ? writeRefusal(editor.resolved, subject, { kind: "grants", set }, quick) : { code: "bad_change" };
          return refusal ? { may: false, code: refusal.code } : { may: true };
        },
      }),
      version: generation(), editable: reason === undefined, ...(reason ? { readOnlyReason: reason } : {}),
      assignable: store.roles().map((role) => {
        const refusal = reason ? { code: fixed[reason] } : writeRefusal(editor.resolved, { kind: "role", id: role.id }, { kind: "members", add: [person.id], remove: [] }, quick);
        return { roleId: role.id, may: !refusal, ...(refusal ? { code: refusal.code } : {}) };
      }),
    };
  };
  const summaries = (): RoleSummary[] => {
    const changed = (list: Person[]) => list.filter((person) => store.grantsOf("person", person.id).length > 0).length;
    return [...APP_ROLES.slice(0, 1), PLATFORM_ROLE_ID, ...APP_ROLES.slice(1), ...store.roles().map((role) => role.id)].map((id): RoleSummary => {
      if (id === PLATFORM_ROLE_ID) {
        return { id, name: PLATFORM_ROLE_NAME, kind: "app", fixed: true, people: people.list().filter((person) => person.role === "platform" && person.status === "active").length, personalChanges: 0 };
      }
      const members = membersOf(id), clinic = store.role(id);
      return {
        id, name: roleName(id)!, ...(clinic?.description ? { description: clinic.description } : {}), kind: clinic ? "clinic" as const : "app" as const,
        ...(id === "owner" ? { fixed: true as const } : {}), people: members.length, personalChanges: changed(members),
      };
    });
  };
  const roleDetail = (editor: Editor, id: string): RoleDetail => {
    const reason = id === PLATFORM_ROLE_ID ? "support" : id === "owner" ? "owner" : holdsRole(editor.facts, id) ? "holds" : !resolve(editor.resolved, "access.edit").allowed ? "forbidden" : undefined;
    const fixed = { owner: "access_role_fixed", support: "access_role_fixed", holds: "access_holds_role", forbidden: "access_forbidden" } as const;
    const rows = id === "owner" || id === PLATFORM_ROLE_ID ? [] : store.grantsOf("role", id);
    const quick = worldOf(editor, true);
    const holds: Holds = id === PLATFORM_ROLE_ID ? PLATFORM_HOLDS : roleHolds(id, store, id === "admin" || id === "owner");
    const items = id === PLATFORM_ROLE_ID ? {} : host.itemsOf(editor.facts);
    return {
      role: summaries().find((role) => role.id === id)!, items, version: generation(), editable: reason === undefined,
      ...(reason ? { readOnlyReason: reason } : {}),
      boxes: boxesOf({
        items, roles: [{ id, name: roleName(id)!, holds }], owner: id === "owner",
        mayChange(def, item, on) {
          if (reason) return { may: false, code: fixed[reason] };
          const set = grantsOfBox({ kind: "role", id, rows }, boxChange(def, item, on));
          const refusal = set ? writeRefusal(editor.resolved, { kind: "role", id }, { kind: "grants", set }, quick) : { code: "bad_change" };
          return refusal ? { may: false, code: refusal.code } : { may: true };
        },
      }),
    };
  };


  return { worldOf, roleName, holdsRole, roleExists, membersOf, givenOf, personPage, roleDetail, summaries };
}

/** The rows a change touched, before and after, as the audit's key lists. */
const touched = (rows: readonly StoredGrant[], set: readonly GrantChange[]) => {
  const same = (row: { key: string; item?: ItemRef }, other: { key: string; item?: ItemRef }) => row.key === other.key && row.item?.kind === other.item?.kind && row.item?.id === other.item?.id;
  const before = rows.filter((row) => set.some((entry) => same(row, entry)));
  const after = set.flatMap((entry) => (entry.effect === "clear" ? [] : [entry as StoredGrant]));
  const labels = (list: readonly StoredGrant[], effect: "allow" | "deny") => list.filter((row) => row.effect === effect).map(grantLabel);
  return { before, after, labels };
};
export const personRows = (rows: readonly StoredGrant[], set: readonly GrantChange[]): { before: Rows; after: Rows } => {
  const { before, after, labels } = touched(rows, set);
  return { before: { allow: labels(before, "allow"), deny: labels(before, "deny") }, after: { allow: labels(after, "allow"), deny: labels(after, "deny") } };
};
export const roleRows = (rows: readonly StoredGrant[], set: readonly GrantChange[]) => {
  const { before, after, labels } = touched(rows, set);
  const kept = labels(after, "allow");
  return {
    before: { added: labels(before, "allow"), removed: [] as string[], denied: labels(before, "deny") },
    after: { added: kept, removed: labels(before, "allow").filter((label) => !kept.includes(label)), denied: labels(after, "deny") },
  };
};
