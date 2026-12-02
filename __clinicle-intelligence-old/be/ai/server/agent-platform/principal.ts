import type { AccessTeam, Audience, Classification } from "../../shared/agent-platform.ts";

/** Who an operation acts for. Built only by the server, from a verified session or a turn's proven requester. */
export interface Principal {
  workspaceId: string;
  kind: "owner" | "person" | "system";
  /** `owner`, a person key, or `system:<label>`. */
  id: string;
  email: string | null;
  admin: boolean;
  platformOwner?: true;
  organizationOwner?: true;
  /** A turn in a room (SPEC-P34 S34-1), set only by host/agent-platform-host.ts turnPrincipal: what Phase 4 adds (a clinic
   * role's grant of an item) treats it as nobody, since every room reader sees the answer. */
  room?: true;
}

export class PlatformError extends Error {
  readonly status: number;
  readonly issues?: unknown;
  constructor(status: number, message: string, issues?: unknown) {
    super(message);
    this.status = status;
    this.issues = issues;
  }
}

export const principalLabel = (principal: Principal) => principal.email ?? principal.id;

export const OWNER_ENTRY = "owner";

/** Live membership: the principal's teams as they are now, never as they were when something was granted. */
export function teamsOf(principal: Principal, teams: readonly AccessTeam[]): string[] {
  if (!principal.email) return [];
  return teams.filter(({ members }) => members.includes(principal.email!)).map(({ id }) => id);
}

export function audienceIncludes(audience: Audience, principal: Principal, teams: readonly AccessTeam[]): boolean {
  if (audience.everyone) return true;
  if (principal.kind === "system") return false;
  if (principal.kind === "owner" && audience.people.includes(OWNER_ENTRY)) return true;
  if (principal.email && audience.people.includes(principal.email)) return true;
  const mine = new Set(teamsOf(principal, teams));
  return audience.teams.some((team) => mine.has(team));
}

const RANK: Record<Classification, number> = { internal: 0, confidential: 1, restricted: 2 };
export const higherClassification = (a: Classification, b: Classification): Classification => RANK[a] >= RANK[b] ? a : b;
export const classificationRank = (value: Classification) => RANK[value];
