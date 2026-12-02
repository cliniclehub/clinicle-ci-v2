// Wire contract of the Access Map, where the Super admin and Admins decide who may use each published bot and which
// orchestrator each person gets, and of the per-person orchestrator. A bot's published `access` stays the only
// grant; the map edits it, the groups (platform teams) and the order of orchestrators.
import type { AccessTeam, Audience, BotType, DelegationScope, GroupColor, PublicationState } from "./agent-platform.ts";

export const ACCESS_MAP_PATH = "/api/agent-platform/access-map";
export const ACCESS_MAP_APPLY_PATH = `${ACCESS_MAP_PATH}/apply`;
export const ACCESS_MAP_LAYOUT_PATH = `${ACCESS_MAP_PATH}/layout`;
export const ACCESS_MAP_PREVIEW_PATH = `${ACCESS_MAP_PATH}/preview`;
export const MY_ORCHESTRATOR_PATH = "/api/agent-platform/me/orchestrator";
/** Followed by `/<orchestrator bot id>/chat`, `/ask` or `/source-page`. */
export const ORCHESTRATORS_PATH = "/api/orchestrators";

export const MAX_MAP_CHANGES = 200;
/** A group created in the same batch is named by this prefix plus a client id until the server assigns its id. */
export const NEW_TEAM_PREFIX = "new:";

export type MapTarget = { kind: "everyone" } | { kind: "team"; id: string } | { kind: "person"; email: string };

export interface AccessMapBot {
  id: string;
  name: string;
  description: string;
  /** Null while the bot has no published configuration; such a bot cannot be placed. */
  botType: BotType | null;
  state: PublicationState | null;
  version: number | null;
  access: Audience | null;
  /** Document knowledge (RAG) is on in the published configuration. */
  knowledge: boolean;
  /** Set for a bot that delegates. */
  delegation: { scope: DelegationScope; agentIds: string[] } | null;
  hasDraft: boolean;
}

export interface AccessMapPerson {
  email: string;
  name: string;
  role: "owner" | "admin" | "member";
}

export interface MapPoint {
  x: number;
  y: number;
}

/** `everyone`, `people`, `team:<id>`, `person:<email>` or `orchestrator:<bot id>`. */
export type AccessMapNodeKey = string;

export interface AccessMapView {
  /** Opaque; changes whenever anything the map shows changes. */
  revision: string;
  bots: AccessMapBot[];
  teams: AccessTeam[];
  people: AccessMapPerson[];
  /** Orchestrator bot ids, highest precedence first. A person gets the first one they may open. */
  orchestratorOrder: string[];
  layout: Record<AccessMapNodeKey, MapPoint>;
}

export type AccessMapChange =
  | { kind: "grant"; botId: string; target: MapTarget }
  | { kind: "revoke"; botId: string; target: MapTarget }
  | { kind: "createTeam"; teamId: string; name: string; color: GroupColor | null; description: string }
  | { kind: "updateTeam"; teamId: string; name?: string; color?: GroupColor | null; description?: string }
  | { kind: "archiveTeam"; teamId: string }
  | { kind: "addMember"; teamId: string; email: string }
  | { kind: "removeMember"; teamId: string; email: string }
  | { kind: "orderOrchestrators"; botIds: string[] };

/** Applied in one transaction: every change succeeds or none does. A stale `revision` is refused with 409 and the
 * current view. */
export interface AccessMapApplyInput {
  revision: string;
  changes: AccessMapChange[];
}

export interface AccessMapApplyResult {
  view: AccessMapView;
  published: { botId: string; version: number }[];
  /** Server ids of the groups created in this batch, by their `new:` id. */
  createdTeams: Record<string, string>;
}

export interface AccessMapLayoutInput {
  nodes: Record<AccessMapNodeKey, MapPoint>;
}

/** What one person gets, with `changes` applied as if published. */
export interface AccessMapPreviewInput {
  person: string;
  changes?: AccessMapChange[];
}

export type RosterWarning = "knowledgeOff" | "noSpaces" | "noDocuments";

export interface RosterBot {
  botId: string;
  name: string;
  description: string;
  /** Documents this person may search on this bot. */
  documents: number;
  warnings: RosterWarning[];
}

export interface PersonRoster {
  person: { email: string; name: string };
  groups: { id: string; name: string }[];
  orchestrator: { botId: string; name: string } | null;
  /** Orchestrators this person may also open but that rank lower in the map; never used for them. */
  outranked: { botId: string; name: string }[];
  /** The bots their orchestrator routes to. */
  bots: RosterBot[];
  /** Bots granted to them that their orchestrator cannot route to, with the reason. */
  unreachable: RosterBot[];
}

/** The signed-in person's own orchestrator, without administrative detail. */
export interface MyOrchestrator {
  orchestrator: { botId: string; name: string } | null;
  bots: { botId: string; name: string; description: string }[];
}

const nodeKeyOf = (target: MapTarget) =>
  target.kind === "everyone" ? "everyone" : target.kind === "team" ? `team:${target.id}` : `person:${target.email}`;

function withAccess(access: Audience, target: MapTarget, granted: boolean): Audience {
  const toggle = (list: string[], value: string) =>
    granted ? (list.includes(value) ? list : [...list, value]) : list.filter((entry) => entry !== value);
  if (target.kind === "everyone") return { ...access, everyone: granted };
  if (target.kind === "team") return { ...access, teams: toggle(access.teams, target.id) };
  return { ...access, people: toggle(access.people, target.email.trim().toLowerCase()) };
}

/** The view as it would be after `changes`, for showing staged edits. Changes that do not apply are skipped; the
 * server is the judge of what is valid. */
export function applyMapChanges(view: AccessMapView, changes: readonly AccessMapChange[]): AccessMapView {
  let { bots, teams, orchestratorOrder } = view;
  const editTeam = (teamId: string, edit: (team: AccessTeam) => AccessTeam) => {
    teams = teams.map((team) => team.id === teamId ? edit(team) : team);
  };
  for (const change of changes) {
    switch (change.kind) {
      case "grant":
      case "revoke":
        if (change.target.kind === "team" && !teams.some(({ id }) => id === (change.target as { id: string }).id)) break;
        bots = bots.map((bot) => bot.id === change.botId && bot.access
          ? { ...bot, access: withAccess(bot.access, change.target, change.kind === "grant") }
          : bot);
        break;
      case "createTeam":
        if (teams.some(({ id }) => id === change.teamId)) break;
        teams = [...teams, { id: change.teamId, name: change.name, members: [], description: change.description, color: change.color }];
        break;
      case "updateTeam":
        editTeam(change.teamId, (team) => ({
          ...team,
          ...(change.name !== undefined ? { name: change.name } : {}),
          ...(change.color !== undefined ? { color: change.color } : {}),
          ...(change.description !== undefined ? { description: change.description } : {}),
        }));
        break;
      case "archiveTeam":
        teams = teams.filter(({ id }) => id !== change.teamId);
        bots = bots.map((bot) => bot.access?.teams.includes(change.teamId)
          ? { ...bot, access: { ...bot.access, teams: bot.access.teams.filter((id) => id !== change.teamId) } }
          : bot);
        break;
      case "addMember":
      case "removeMember": {
        const email = change.email.trim().toLowerCase();
        editTeam(change.teamId, (team) => ({
          ...team,
          members: change.kind === "addMember"
            ? (team.members.includes(email) ? team.members : [...team.members, email])
            : team.members.filter((member) => member !== email),
        }));
        break;
      }
      case "orderOrchestrators":
        orchestratorOrder = [...new Set(change.botIds)];
        break;
    }
  }
  return { ...view, bots, teams, orchestratorOrder };
}

const targetsOf = (access: Audience | null): MapTarget[] => access ? [
  ...(access.everyone ? [{ kind: "everyone" } as const] : []),
  ...access.teams.map((id) => ({ kind: "team", id }) as const),
  ...access.people.map((email) => ({ kind: "person", email }) as const),
] : [];

/** The smallest list of changes that turns `base` into `edited`, in an order the server can apply. */
export function diffMapViews(base: AccessMapView, edited: AccessMapView): AccessMapChange[] {
  const changes: AccessMapChange[] = [];
  const baseTeams = new Map(base.teams.map((team) => [team.id, team]));
  const editedTeams = new Map(edited.teams.map((team) => [team.id, team]));

  for (const team of edited.teams) {
    const before = baseTeams.get(team.id);
    if (!before) {
      changes.push({ kind: "createTeam", teamId: team.id, name: team.name, color: team.color, description: team.description });
      for (const email of team.members) changes.push({ kind: "addMember", teamId: team.id, email });
      continue;
    }
    const update: Extract<AccessMapChange, { kind: "updateTeam" }> = { kind: "updateTeam", teamId: team.id };
    if (team.name !== before.name) update.name = team.name;
    if (team.color !== before.color) update.color = team.color;
    if (team.description !== before.description) update.description = team.description;
    if (Object.keys(update).length > 2) changes.push(update);
    for (const email of team.members) if (!before.members.includes(email)) changes.push({ kind: "addMember", teamId: team.id, email });
    for (const email of before.members) if (!team.members.includes(email)) changes.push({ kind: "removeMember", teamId: team.id, email });
  }

  const baseBots = new Map(base.bots.map((bot) => [bot.id, bot]));
  for (const bot of edited.bots) {
    const before = baseBots.get(bot.id);
    if (!before?.access || !bot.access) continue;
    const had = new Set(targetsOf(before.access).map(nodeKeyOf));
    const has = new Set(targetsOf(bot.access).map(nodeKeyOf));
    for (const target of targetsOf(bot.access)) if (!had.has(nodeKeyOf(target))) changes.push({ kind: "grant", botId: bot.id, target });
    for (const target of targetsOf(before.access)) {
      if (has.has(nodeKeyOf(target))) continue;
      if (target.kind === "team" && !editedTeams.has(target.id)) continue;
      changes.push({ kind: "revoke", botId: bot.id, target });
    }
  }

  for (const team of base.teams) if (!editedTeams.has(team.id)) changes.push({ kind: "archiveTeam", teamId: team.id });

  const sameOrder = base.orchestratorOrder.length === edited.orchestratorOrder.length &&
    base.orchestratorOrder.every((id, index) => edited.orchestratorOrder[index] === id);
  if (!sameOrder) changes.push({ kind: "orderOrchestrators", botIds: edited.orchestratorOrder });
  return changes;
}
