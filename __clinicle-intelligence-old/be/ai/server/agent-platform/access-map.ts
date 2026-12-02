import { createHash } from "node:crypto";
import { z } from "zod";

import {
  MAX_MAP_CHANGES, NEW_TEAM_PREFIX,
  type AccessMapApplyResult, type AccessMapBot, type AccessMapChange, type AccessMapPerson, type AccessMapView, type MapTarget,
} from "../../shared/access-map.ts";
import { GROUP_COLORS, type AccessTeam, type Audience, type BotCapabilityConfig, type PublicationState } from "../../shared/agent-platform.ts";
import type { Audit } from "./audit.ts";
import type { PlatformDb } from "./db.ts";
import { heldIn, showing, shownReads, whenHeld, type Asked, type SourceCall } from "./grants-shadow.ts";
import { PlatformError, principalLabel, type Principal } from "./principal.ts";
import { canonical, type Registry } from "./registry.ts";
import { audienceSchema, botIdSchema, teamInput } from "./schemas.ts";
import type { Teams } from "./teams.ts";

export const MAX_LAYOUT_NODES = 2_000;
const MAX_COORDINATE = 1_000_000;

export interface AccessMapDirectory {
  /** The bots the map shows; the caller leaves out hidden bots and people's own default bots. */
  bots(): ReadonlyArray<{ id: string; name: string; description: string }>;
  people(): AccessMapPerson[];
}

/** `index` names the change that was refused; `view` is the current map when the request's revision was stale. */
export class AccessMapRefusal extends PlatformError {
  readonly index: number | undefined;
  readonly view: AccessMapView | undefined;
  constructor(status: number, message: string, detail: { index?: number; view?: AccessMapView; issues?: unknown } = {}) {
    super(status, message, detail.issues);
    this.index = detail.index;
    this.view = detail.view;
  }
}

const realTeamId = /^[\w-]{1,80}$/u;
const isNewTeamId = (id: string) => id.startsWith(NEW_TEAM_PREFIX) && realTeamId.test(id.slice(NEW_TEAM_PREFIX.length));
const teamRef = z.string().max(100).refine((id) => realTeamId.test(id) || isNewTeamId(id), "Use a group id.");
const address = z.string().max(320);
const targetSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("everyone") }).strict(),
  z.object({ kind: z.literal("team"), id: teamRef }).strict(),
  z.object({ kind: z.literal("person"), email: address }).strict(),
]);
const teamName = z.string().trim().min(1).max(100);
const groupColor = z.enum(GROUP_COLORS).nullable();
const groupDescription = z.string().trim().max(500);
const changeSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("grant"), botId: botIdSchema, target: targetSchema }).strict(),
  z.object({ kind: z.literal("revoke"), botId: botIdSchema, target: targetSchema }).strict(),
  z.object({
    kind: z.literal("createTeam"), teamId: z.string().max(100).refine(isNewTeamId, `Name a new group ${NEW_TEAM_PREFIX}<id>.`),
    name: teamName, color: groupColor, description: groupDescription,
  }).strict(),
  z.object({ kind: z.literal("updateTeam"), teamId: teamRef, name: teamName.optional(), color: groupColor.optional(), description: groupDescription.optional() }).strict(),
  z.object({ kind: z.literal("archiveTeam"), teamId: teamRef }).strict(),
  z.object({ kind: z.literal("addMember"), teamId: teamRef, email: address }).strict(),
  z.object({ kind: z.literal("removeMember"), teamId: teamRef, email: address }).strict(),
  z.object({ kind: z.literal("orderOrchestrators"), botIds: z.array(botIdSchema).max(200) }).strict(),
]);
const applySchema = z.object({ revision: z.string().max(128), changes: z.array(z.unknown()).max(MAX_MAP_CHANGES) }).strict();

const coordinate = z.number().min(-MAX_COORDINATE).max(MAX_COORDINATE);
const nodeKey = /^(?:everyone|people|team:[\w-]{1,80}|person:\S{1,254}|orchestrator:[\w-]{1,128})$/u;
const layoutSchema = z.object({
  nodes: z.record(z.string().regex(nodeKey), z.object({ x: coordinate, y: coordinate }).strict())
    .refine((nodes) => Object.keys(nodes).length <= MAX_LAYOUT_NODES, `Save at most ${MAX_LAYOUT_NODES} positions.`),
}).strict();

const issuesOf = (error: z.ZodError) => error.issues.slice(0, 10).map(({ path, message }) => ({ path: path.join("."), message }));

function personEntry(email: string): string | null {
  const parsed = audienceSchema.safeParse({ everyone: false, teams: [], people: [email] });
  return parsed.success ? parsed.data.people[0] ?? null : null;
}

function memberEmail(email: string): string | null {
  const parsed = teamInput.safeParse({ name: "group", members: [email] });
  return parsed.success ? parsed.data.members[0] ?? null : null;
}

const set = (values: readonly string[]) => [...values].sort();
const byKey = <T>(key: (item: T) => string) => (a: T, b: T) => (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0);
const sameAudience = (a: Audience, b: Audience) => canonical({ ...a, teams: set(a.teams), people: set(a.people) }) === canonical({ ...b, teams: set(b.teams), people: set(b.people) });

function withTarget(access: Audience, target: MapTarget, granted: boolean): Audience {
  const toggle = (list: string[], value: string) => granted ? (list.includes(value) ? list : [...list, value]) : list.filter((entry) => entry !== value);
  if (target.kind === "everyone") return { ...access, everyone: granted };
  if (target.kind === "team") return { ...access, teams: toggle(access.teams, target.id) };
  return { ...access, people: toggle(access.people, target.email) };
}

function revisionText(parts: Pick<AccessMapView, "bots" | "teams" | "people" | "orchestratorOrder">): string {
  const audience = (access: Audience | null) => access && { everyone: access.everyone, teams: set(access.teams), people: set(access.people) };
  return canonical({
    bots: [...parts.bots].sort(byKey(({ id }) => id)).map((bot) => ({ ...bot, access: audience(bot.access) })),
    teams: [...parts.teams].sort(byKey(({ id }) => id)).map((team) => ({ ...team, members: set(team.members) })),
    people: [...parts.people].sort(byKey(({ email }) => email)),
    orchestratorOrder: parts.orchestratorOrder,
  });
}

const revisionOf = (parts: Pick<AccessMapView, "bots" | "teams" | "people" | "orchestratorOrder">) =>
  createHash("sha256").update(revisionText(parts)).digest("hex").slice(0, 32);

/** What the map's view reads. */
interface MapReads {
  teams(): AccessTeam[];
  bots(): ReadonlyArray<{ id: string; name: string; description: string }>;
  people(): AccessMapPerson[];
  publication(botId: string): { version: number; state: PublicationState } | null;
  config(botId: string): BotCapabilityConfig | null;
  hasDraft(botId: string): boolean;
  /** Orchestrator ids in their stored order. */
  ranked(): string[];
  layout(): Array<{ node_key: string; x: number; y: number }>;
}

const withoutMissingTeams = (access: Audience, live: ReadonlySet<string>): Audience => ({ ...access, teams: access.teams.filter((id) => live.has(id)) });

function mapBot(reads: MapReads, bot: { id: string; name: string; description: string }, live: ReadonlySet<string>): AccessMapBot {
  const publication = reads.publication(bot.id);
  const config = reads.config(bot.id);
  const delegation = config?.capabilities.delegation;
  return {
    id: bot.id, name: bot.name, description: bot.description,
    botType: config?.botType ?? null, state: publication?.state ?? null, version: publication?.version ?? null,
    access: config ? withoutMissingTeams(config.access, live) : null,
    knowledge: config?.capabilities.rag.enabled ?? false,
    delegation: delegation?.enabled ? { scope: delegation.scope ?? "listed", agentIds: delegation.agentIds } : null,
    hasDraft: reads.hasDraft(bot.id),
  };
}

function orchestratorOrder(reads: MapReads, bots: readonly AccessMapBot[]): string[] {
  const orchestrators = bots.filter(({ botType }) => botType === "orchestrator").map(({ id }) => id);
  const known = new Set(orchestrators);
  const ranked = reads.ranked().filter((id) => known.has(id));
  return [...ranked, ...orchestrators.filter((id) => !ranked.includes(id))];
}

const sortKey = ({ name, id }: AccessMapBot) => `${name.toLowerCase()}\u0000${id}`;

function viewOf(reads: MapReads): AccessMapView {
  const listed = reads.teams();
  const live = new Set(listed.map(({ id }) => id));
  const bots = reads.bots().map((bot) => mapBot(reads, bot, live)).sort(byKey(sortKey));
  const parts = { bots, teams: listed, people: reads.people(), orchestratorOrder: orchestratorOrder(reads, bots) };
  return { revision: revisionOf(parts), ...parts, layout: Object.fromEntries(reads.layout().map(({ node_key, x, y }) => [node_key, { x, y }])) };
}

/** `reads`, each kept by `asked`: a bot as the directory lists it, its configuration as the map reads it. */
const recordedReads = (reads: MapReads, asked: Asked): MapReads => ({
  teams: () => asked("teams", [], reads.teams()),
  bots: () => asked("bots", [], reads.bots(), (bots) => bots.map(({ id, name, description }) => ({ id, name, description }))),
  people: () => asked("people", [], reads.people()),
  publication: (botId) => asked("publication", [botId], reads.publication(botId), (found) => found && { version: found.version, state: found.state }),
  config: (botId) => asked("config", [botId], reads.config(botId), (config) => config && {
    botType: config.botType, access: config.access, capabilities: { rag: { enabled: config.capabilities.rag.enabled }, delegation: config.capabilities.delegation },
  }),
  hasDraft: (botId) => asked("hasDraft", [botId], reads.hasDraft(botId)),
  ranked: () => asked("ranked", [], reads.ranked()),
  layout: () => asked("layout", [], reads.layout(), (rows) => rows.map(({ node_key, x, y }) => ({ node_key, x, y }))),
});

/** The reads a shown view made, answered again from what was shown. */
function replayedReads(calls: readonly SourceCall[]): MapReads {
  const answers = new Map(calls.map(({ source, args, answer }) => [JSON.stringify([source, args]), answer]));
  const read = <T>(source: string, args: unknown[]): T => {
    const key = JSON.stringify([source, args]);
    if (!answers.has(key)) throw new Error(`the view did not read ${source}`);
    return answers.get(key) as T;
  };
  return {
    teams: () => read("teams", []), bots: () => read("bots", []), people: () => read("people", []),
    publication: (botId) => read("publication", [botId]), config: (botId) => read("config", [botId]), hasDraft: (botId) => read("hasDraft", [botId]),
    ranked: () => read("ranked", []), layout: () => read("layout", []),
  };
}

/** The port's folds and joins: each bot's name lower-cased and joined to its id as the bots are sorted, and the
 * revision's canonical text. */
const mapHeld = whenHeld((input) => {
  const view = viewOf(replayedReads(input.calls as SourceCall[]));
  return view.bots.some((bot) => heldIn(bot.name.toLowerCase()) || heldIn(sortKey(bot))) || heldIn(revisionText(view));
});

export function archiveTeamEverywhere(deps: { platform: PlatformDb; teams: Teams; registry: Registry }, teamId: string, actor: Principal) {
  return deps.platform.transaction(() => {
    deps.teams.archive(teamId, actor);
    return deps.registry.dropTeam(teamId, actor);
  });
}

function reorderInTheirOwnSlots(stored: ReadonlyArray<{ botId: string; position: number }>, botIds: readonly string[]): Array<{ botId: string; position: number }> {
  const moving = new Set(botIds);
  const slots = stored.filter(({ botId }) => moving.has(botId)).map(({ position }) => position);
  let next = Math.max(-1, ...stored.map(({ position }) => position)) + 1;
  return botIds.map((botId, index) => ({ botId, position: slots[index] ?? next++ }));
}

export type AccessMap = ReturnType<typeof createAccessMap>;

export function createAccessMap(deps: { platform: PlatformDb; audit: Audit; teams: Teams; registry: Registry; directory: AccessMapDirectory; now?: () => number }) {
  const { platform, audit, teams, registry, directory } = deps;
  const now = deps.now ?? Date.now;
  const ws = platform.workspaceId;
  const liveTeamIds = () => new Set(teams.list().map(({ id }) => id));

  const liveReads: MapReads = {
    teams: () => teams.list(),
    bots: () => directory.bots(),
    people: () => directory.people(),
    publication: (botId) => registry.publication(botId),
    config: (botId) => registry.published(botId)?.config ?? null,
    hasDraft: (botId) => registry.draft(botId) !== null,
    ranked: () => platform.all<{ bot_id: string }>("SELECT bot_id FROM access_map_orchestrators WHERE workspace_id = ? ORDER BY position, bot_id", ws).map(({ bot_id }) => bot_id),
    layout: () => platform.all<{ node_key: string; x: number; y: number }>("SELECT node_key, x, y FROM access_map_layout WHERE workspace_id = ? ORDER BY node_key", ws),
  };

  function view(): AccessMapView {
    return showing() ? shownReads({ kind: "accessMap" }, (asked) => recordedReads(liveReads, asked), viewOf, mapHeld) : viewOf(liveReads);
  }

  function parseApply(input: unknown): { revision: string; changes: AccessMapChange[] } {
    const request = applySchema.safeParse(input);
    if (!request.success) {
      const at = request.error.issues.find(({ path }) => path[0] === "changes" && typeof path[1] === "number")?.path[1];
      throw new AccessMapRefusal(400, `Send at most ${MAX_MAP_CHANGES} changes with the map's revision.`, { ...(typeof at === "number" ? { index: at } : {}), issues: issuesOf(request.error) });
    }
    const changes = request.data.changes.map((change, index) => {
      const parsed = changeSchema.safeParse(change);
      if (!parsed.success) throw new AccessMapRefusal(400, "This change is not in the expected shape.", { index, issues: issuesOf(parsed.error) });
      return parsed.data as AccessMapChange;
    });
    return { revision: request.data.revision, changes };
  }

  function applyChanges(revision: string, changes: readonly AccessMapChange[], actor: Principal): Omit<AccessMapApplyResult, "view"> {
    const current = view();
    if (revision !== current.revision) throw new AccessMapRefusal(409, "The map changed since you loaded it. Review the current map and publish again.", { view: current });
    const onMap = new Set(current.bots.map(({ id }) => id));
    const orchestrators = new Set(current.bots.filter(({ botType }) => botType === "orchestrator").map(({ id }) => id));
    const created = new Map<string, string>();
    const archived = new Map<string, number>();
    const touched = new Map<string, { access: Audience; original: Audience; version: number; index: number }>();
    const ranking: { order: string[] | null } = { order: null };

    const teamId = (id: string) => {
      const real = id.startsWith(NEW_TEAM_PREFIX) ? created.get(id) : id;
      if (!real || archived.has(real) || !teams.get(real)) throw new PlatformError(400, `Group ${id} does not exist.`);
      return real;
    };
    const working = (botId: string, index: number) => {
      let entry = touched.get(botId);
      if (!entry) {
        const published = registry.published(botId);
        if (!published) throw new PlatformError(400, "Publish this bot in the Bot Builder before giving people access on the map.");
        const original = published.config.access;
        const live = liveTeamIds();
        for (const id of archived.keys()) live.delete(id);
        entry = { access: withoutMissingTeams(original, live), original, version: published.version, index };
        touched.set(botId, entry);
      }
      return entry;
    };
    const resolve = (target: MapTarget): MapTarget => {
      if (target.kind === "team") return { kind: "team", id: teamId(target.id) };
      if (target.kind === "everyone") return target;
      const email = personEntry(target.email);
      if (!email) throw new PlatformError(400, "Use an email address.");
      return { kind: "person", email };
    };

    function applyOne(change: AccessMapChange, index: number) {
      switch (change.kind) {
        case "grant":
        case "revoke": {
          if (!onMap.has(change.botId)) throw new PlatformError(400, "This bot is not on the map.");
          const entry = working(change.botId, index);
          entry.access = withTarget(entry.access, resolve(change.target), change.kind === "grant");
          return;
        }
        case "createTeam": {
          if (created.has(change.teamId)) throw new PlatformError(400, `Group ${change.teamId} is created twice.`);
          const team = teams.save({ name: change.name, members: [] }, actor);
          if (change.color !== null || change.description) teams.describe(team.id, { color: change.color, description: change.description }, actor);
          created.set(change.teamId, team.id);
          return;
        }
        case "updateTeam": {
          const id = teamId(change.teamId);
          const team = teams.get(id)!;
          if (change.name !== undefined && change.name !== team.name) teams.save({ name: change.name, members: team.members }, actor, id);
          if (change.color !== undefined || change.description !== undefined) {
            teams.describe(id, { color: change.color === undefined ? team.color : change.color, description: change.description ?? team.description }, actor);
          }
          return;
        }
        case "archiveTeam": {
          const id = teamId(change.teamId);
          archived.set(id, index);
          for (const entry of touched.values()) entry.access = { ...entry.access, teams: entry.access.teams.filter((team) => team !== id) };
          return;
        }
        case "addMember":
        case "removeMember": {
          const id = teamId(change.teamId);
          const email = memberEmail(change.email);
          if (!email) throw new PlatformError(400, "Use an email address.");
          const team = teams.get(id)!;
          const members = change.kind === "addMember" ? [...new Set([...team.members, email])] : team.members.filter((member) => member !== email);
          if (members.length !== team.members.length) teams.save({ name: team.name, members }, actor, id);
          return;
        }
        case "orderOrchestrators": {
          const stranger = change.botIds.find((id) => !orchestrators.has(id));
          if (stranger) throw new PlatformError(400, `${stranger} is not a published orchestrator on the map.`);
          ranking.order = [...new Set(change.botIds)];
          return;
        }
      }
    }

    const refusedAt = (error: unknown, index: number) =>
      error instanceof PlatformError ? new AccessMapRefusal(400, error.message, { index, ...(error.issues ? { issues: error.issues } : {}) }) : error;
    changes.forEach((change, index) => {
      try { applyOne(change, index); } catch (error) { throw refusedAt(error, index); }
    });

    const versions = new Map<string, number>();
    for (const [botId, entry] of touched) {
      if (sameAudience(entry.access, entry.original)) continue;
      try {
        versions.set(botId, registry.publishAccess(botId, entry.access, actor, entry.version).version);
      } catch (error) { throw refusedAt(error, entry.index); }
    }
    for (const [id, index] of archived) {
      try {
        for (const { botId, version } of archiveTeamEverywhere({ platform, teams, registry }, id, actor)) versions.set(botId, version);
      } catch (error) { throw refusedAt(error, index); }
    }
    const published = [...versions].map(([botId, version]) => ({ botId, version }));
    if (ranking.order) {
      const stored = platform.all<{ bot_id: string; position: number }>("SELECT bot_id, position FROM access_map_orchestrators WHERE workspace_id = ? ORDER BY position, bot_id", ws)
        .map(({ bot_id, position }) => ({ botId: bot_id, position }));
      for (const { botId, position } of reorderInTheirOwnSlots(stored, ranking.order)) {
        platform.run(`INSERT INTO access_map_orchestrators (workspace_id, bot_id, position) VALUES (?, ?, ?)
          ON CONFLICT(workspace_id, bot_id) DO UPDATE SET position = excluded.position WHERE access_map_orchestrators.workspace_id = :ws`, ws, botId, position);
      }
    }
    const createdTeams = Object.fromEntries(created);
    audit.record({ actor, action: "access_map.apply", targetKind: "access_map", targetId: ws, outcome: "allowed", detail: {
      changes: changes.length, published: published.map(({ botId, version }) => `${botId}@${version}`), createdTeams: Object.values(createdTeams), ordered: ranking.order !== null,
    } });
    return { published, createdTeams };
  }

  return {
    view,
    apply(input: unknown, actor: Principal): AccessMapApplyResult {
      let count = 0;
      try {
        const { revision, changes } = parseApply(input);
        count = changes.length;
        const outcome = platform.transaction(() => applyChanges(revision, changes, actor));
        return { view: view(), ...outcome };
      } catch (error) {
        if (error instanceof PlatformError) {
          audit.record({ actor, action: "access_map.apply", targetKind: "access_map", targetId: ws, outcome: "denied", detail: {
            changes: count, status: error.status, ...(error instanceof AccessMapRefusal && error.index !== undefined ? { index: error.index } : {}),
          } });
        }
        throw error;
      }
    },
    saveLayout(input: unknown, actor: Principal): AccessMapView {
      const parsed = layoutSchema.safeParse(input);
      if (!parsed.success) throw new PlatformError(400, `Send at most ${MAX_LAYOUT_NODES} positions with finite coordinates.`, issuesOf(parsed.error));
      const nodes = Object.entries(parsed.data.nodes);
      const at = now();
      platform.transaction(() => {
        platform.run("DELETE FROM access_map_layout WHERE workspace_id = ?", ws);
        for (const [key, { x, y }] of nodes) {
          platform.run("INSERT INTO access_map_layout (workspace_id, node_key, x, y, updated_by, updated_at) VALUES (?, ?, ?, ?, ?, ?)", ws, key, x, y, principalLabel(actor), at);
        }
        audit.record({ actor, action: "access_map.layout", targetKind: "access_map", targetId: ws, outcome: "allowed", detail: { nodes: nodes.length } });
      });
      return view();
    },
  };
}
