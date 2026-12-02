import type { AccessTeam } from "./agent-platform.ts";

export const MANAGED_GROUPS_PATH = "/api/agent-platform/me/managed-groups";
export const GROUP_MANAGERS_PATH = "/api/agent-platform/group-managers";
export const managedGroupMembersPath = (teamId: string) => `${MANAGED_GROUPS_PATH}/${encodeURIComponent(teamId)}/members`;
export const groupManagersPath = (teamId: string) => `${GROUP_MANAGERS_PATH}/${encodeURIComponent(teamId)}`;

export interface ManagedGroupRoster extends Pick<AccessTeam, "id" | "name" | "members"> {
  managers: string[];
}

export interface ManagedGroupsView {
  rosters: ManagedGroupRoster[];
}

export interface GroupManagersView {
  managers: string[];
  eligibleMembers: string[];
}

export interface SetGroupManagerInput {
  email: string;
  manager: boolean;
}

export interface SetManagedGroupMemberInput {
  email: string;
  member: boolean;
}
