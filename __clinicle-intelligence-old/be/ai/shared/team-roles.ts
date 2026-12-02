// A department's people (docs/agent-app/teams.md): the wire between the server and the app. A department is a Team Map
// department, named as the store names it; General is "". People are named by their lowercased address.
import type { GrantedLevel } from "./bot-access.ts";

/** GET: every department's people for an admin; for a manager, only the departments they manage. */
export const TEAM_ROLES_PATH = "/api/teams/people";

/** General's own segment in PUT and PATCH /api/teams/<segment>/people. A named department's segment is its name through
 * encodeURIComponent, which always escapes "@", so no department's name can ever arrive as this segment. */
export const GENERAL_SEGMENT = "@general";

/** What a department's people may do with its bots, once team access is folded into bot access. */
export type TeamAccess = GrantedLevel;
export const DEFAULT_TEAM_ACCESS: TeamAccess = "chat";

export const MAX_TEAM_MEMBERS = 500;
export const MAX_TEAM_MANAGERS = 50;

/** One department's people. Every manager is a member too. */
export interface TeamRolesEntry {
  members: string[];
  managers: string[];
  access: TeamAccess;
}

export interface WireTeamRoles extends TeamRolesEntry {
  department: string;
}

/** Someone the pickers offer: an address the server knows, with a name to show when it has one. */
export interface TeamRolesPerson {
  email: string;
  name?: string;
}

export interface TeamRolesListing {
  /** True for an admin, who may change everything; false for a manager, who may change their departments' members. */
  admin: boolean;
  teams: WireTeamRoles[];
  people: TeamRolesPerson[];
}

/** PUT body: an admin sends any of the three; a manager only `members`. A field left out stays as it is. */
export interface TeamRolesUpdate {
  members?: string[];
  managers?: string[];
  access?: TeamAccess;
}

/** PATCH body: who comes into a department and who leaves it, applied to its people as they are when it is saved, so two
 * edits at once both land. An admin sends any of the four lists; a head only `members`. Every head is a member, so a
 * head added is a member too, a member taken out is no longer a head, and a head taken out of `managers` stays a member. */
export interface TeamPeopleChange {
  add?: { members?: string[]; managers?: string[] };
  remove?: { members?: string[]; managers?: string[] };
}

/** A department's people change somewhere: the app reads its departments again. */
export interface TeamRolesFrame {
  kind: "team.roles";
}

export function teamPeoplePath(department: string): string {
  return `/api/teams/${department ? encodeURIComponent(department) : GENERAL_SEGMENT}/people`;
}

/** The department a path segment names; null for a segment that decodes to nothing valid. */
export function departmentOfSegment(segment: string): string | null {
  if (segment === GENERAL_SEGMENT) return "";
  try {
    const name = decodeURIComponent(segment);
    return name.trim() ? name : null;
  } catch {
    return null;
  }
}
