// Each department's people (docs/agent-app/teams.md), as GET /api/teams/people answers this person: every department for
// an admin, the ones they manage for a manager, and null for anyone else or where nobody but the owner signs in. Read
// only while something on screen wants it, and again when the server says a department's people or departments changed.
import { useEffect, useSyncExternalStore } from "react";
import type { DepartmentRequest } from "../../../../be/ai/shared/access";
import {
  TEAM_ROLES_PATH, teamPeoplePath, type TeamAccess, type TeamPeopleChange, type TeamRolesListing, type TeamRolesUpdate,
  type WireTeamRoles,
} from "../../../../be/ai/shared/team-roles";
import { listenLiveFrames } from "@/lib/live-events";
import { api, ApiError } from "./api";

export type TeamRolesState = TeamRolesListing;

let snapshot: TeamRolesState | null = null;
const listeners = new Set<() => void>();
export function setTeamRoles(next: TeamRolesState | null): void {
  snapshot = next;
  for (const listener of listeners) listener();
}
export function currentTeamRoles(): TeamRolesState | null {
  return snapshot;
}

/** Where departments can have people: a Team Cloud, or a server people sign in to (in a browser, or as a clinic account in any window). Never this computer's
 * own app or a personal Cloud, which one person uses (the server answers 404 there anyway). */
export function teamRolesWanted(config: unknown, place: { desktop: boolean; client?: boolean; person?: boolean }): boolean {
  const value = config && typeof config === "object" ? config as { team?: unknown; cloudHome?: unknown } : {};
  if (place.client) return false;
  // A clinic account has departments in any window, the desktop app's own included.
  return Boolean(value.team) || ((!place.desktop || place.person === true) && value.cloudHome !== true);
}

const listing = (answer: unknown): answer is TeamRolesListing => {
  const value = answer as Partial<TeamRolesListing> | null;
  return Boolean(value) && typeof value!.admin === "boolean" && Array.isArray(value!.teams) && Array.isArray(value!.people);
};

let generation = 0;
async function load(): Promise<void> {
  const mine = ++generation;
  try {
    const answer = await api<unknown>(TEAM_ROLES_PATH, { background: true });
    if (mine === generation) setTeamRoles(listing(answer) ? answer : null);
  } catch (cause) {
    // Not an admin or a manager here, or nobody but the owner signs in: nothing to show. Anything else keeps what is shown.
    if (mine === generation && cause instanceof ApiError && (cause.status === 403 || cause.status === 404)) setTeamRoles(null);
  }
}

let reloadTimer: ReturnType<typeof setTimeout> | null = null;
function reloadSoon(): void {
  if (reloadTimer) return;
  reloadTimer = setTimeout(() => { reloadTimer = null; void load(); }, 400);
}

let users = 0;
let unlisten: (() => void) | null = null;
function retain(): () => void {
  if (users++ === 0) {
    void load();
    unlisten = listenLiveFrames({
      // Departments come, go and change names, and people join and leave: each may change what is shown.
      onFrame: (frame) => { if (frame.kind === "team.roles" || frame.kind === "sections" || frame.kind === "team.people") reloadSoon(); },
      onMissedFrames: reloadSoon,
    });
  }
  return () => {
    if (--users > 0) return;
    unlisten?.();
    unlisten = null;
  };
}

/** The departments' people this person may see; null when `wanted` is false or there are none for them. */
export function useTeamRoles(wanted: boolean): TeamRolesState | null {
  useEffect(() => (wanted ? retain() : undefined), [wanted]);
  const value = useSyncExternalStore((listener) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  }, () => snapshot, () => snapshot);
  return wanted ? value : null;
}

const showSaved = (department: string, team: WireTeamRoles): WireTeamRoles => {
  if (snapshot) setTeamRoles({ ...snapshot, teams: snapshot.teams.map((one) => (one.department === department ? team : one)) });
  return team;
};

/** Saves one department's access level and shows the server's answer at once; throws the server's refusal. */
export async function saveTeamAccess(department: string, access: TeamAccess): Promise<WireTeamRoles> {
  const update: TeamRolesUpdate = { access };
  const answer = await api<{ team: WireTeamRoles }>(teamPeoplePath(department), { method: "PUT", body: JSON.stringify(update) });
  return showSaved(department, answer.team);
}

/** Adds people to one department or takes them out (PATCH, applied to its people as they are when saved, so two edits at
 * once can't undo each other) and shows the server's answer at once; throws the server's refusal. A head's addition waits for
 * an admin: the answer is then the request (202), and the department is as it was. */
export async function changeTeamPeople(department: string, change: TeamPeopleChange): Promise<WireTeamRoles | { request: DepartmentRequest }> {
  const answer = await api<{ team: WireTeamRoles } | { request: DepartmentRequest }>(teamPeoplePath(department), { method: "PATCH", body: JSON.stringify(change) });
  return "team" in answer ? showSaved(department, answer.team) : answer;
}
