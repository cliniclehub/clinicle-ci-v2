// Who a person is to the permission check (docs/features/roles-and-access/SPEC.md §B-3.3): the facts resolve.ts reads,
// taken from the live sources (people.role, team-roles.json, permission_role_members) whenever the cache is empty, and
// what an item check reads about the item. Membership is read live, never frozen into a grant (B K1).
import type { Person, PersonRole } from "../people-store.ts";

export interface PersonFacts {
  id: string;
  email: string;
  status: "active" | "disabled";
  appRole: PersonRole;
  /** The owner, or an admin while no owner is set (host/people-host.ts ownerAuthority: the role, never the scopes). */
  ownerAuthority: boolean;
  /** Departments they manage (team-roles departmentsManagedBy). */
  heads: readonly string[];
  /** Departments they are in (team-roles departmentsOf). */
  departments: readonly string[];
  /** Live clinic role ids (permission_role_members). */
  clinicRoles: readonly string[];
}

export function personFacts(person: Pick<Person, "id" | "email" | "role" | "status">, live: {
  ownerSet: boolean;
  heads: readonly string[];
  departments: readonly string[];
  clinicRoles: readonly string[];
}): PersonFacts {
  const active = person.status === "active";
  return {
    id: person.id, email: person.email, status: person.status, appRole: person.role,
    ownerAuthority: active && (person.role === "owner" || (person.role === "admin" && !live.ownerSet)),
    heads: live.heads, departments: live.departments, clinicRoles: live.clinicRoles,
  };
}

/** What an item check reads about the item, asked only when an item is given. Absent or unknown fails closed. */
export interface ItemFacts {
  /** A bot's department ('' is General), whether it is a Chief or someone's own bot (head-bots.ts), and whether this
   * person's VisibleSet shows it (walls with their allows and denies, visibility, audience: S-3). */
  bot?(id: string, person: PersonFacts): { department: string; chiefOrOwn: boolean; visible: boolean } | undefined;
  /** The routine's author (routine_authors, else the person whose private chat it lives in: S-7) and its bot. */
  routine?(id: string): { author: string | undefined; bot: string } | undefined;
  /** A room's member bots. */
  room?(id: string): { bots: readonly string[] } | undefined;
}
