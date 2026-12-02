import { applyMapChanges, type AccessMapBot, type AccessMapChange, type AccessMapView, type MyOrchestrator, type PersonRoster, type RosterBot, type RosterWarning } from "../../shared/access-map.ts";
import type { AccessTeam, Audience, BotCapabilityConfig } from "../../shared/agent-platform.ts";
import type { LibraryDocument as KnowledgeStoreDocument } from "./knowledge-spaces.ts";
import { personKey } from "../person-key.ts";
import { createAuthorizer, type AuthorizationSources, type Grants } from "./authorization.ts";
import type { PlatformDb } from "./db.ts";
import type { KnowledgeSpaces, SpaceDocument } from "./knowledge-spaces.ts";
import type { Principal } from "./principal.ts";
import type { Publication } from "./registry.ts";
import type { ResolvedRoster, ResolvedSpecialist, RosterResolver } from "./roster-contract.ts";

export interface RosterSnapshot {
  accessOverrides: ReadonlyMap<string, Audience>;
  teams: readonly AccessTeam[];
  orchestratorOrder: readonly string[];
}

export interface RosterDeps {
  platform: Pick<PlatformDb, "all" | "workspaceId">;
  sources: AuthorizationSources;
  spaces: Pick<KnowledgeSpaces, "documentsFor">;
  bots: { get(id: string): { id: string; name: string; description: string } | null };
}

type Named = { botId: string; name: string };
const byName = (a: Named, b: Named) => a.name.localeCompare(b.name) || a.botId.localeCompare(b.botId);

export function orchestratorPrecedence(order: readonly string[], orchestrators: readonly Named[]): string[] {
  const known = new Set(orchestrators.map(({ botId }) => botId));
  const ranked = [...new Set(order)].filter((id) => known.has(id));
  const placed = new Set(ranked);
  return [...ranked, ...orchestrators.filter(({ botId }) => !placed.has(botId)).slice().sort(byName).map(({ botId }) => botId)];
}

function warningsOf(config: BotCapabilityConfig, grants: Grants | null, documents: number): RosterWarning[] {
  if (!config.capabilities.rag.enabled) return ["knowledgeOff"];
  if (!grants?.spaces.length) return ["noSpaces"];
  return documents ? [] : ["noDocuments"];
}

function mergedDocuments(found: readonly SpaceDocument[]): KnowledgeStoreDocument[] {
  const merged = new Map<string, KnowledgeStoreDocument>();
  for (const { document } of found) {
    const seen = merged.get(document.id);
    merged.set(document.id, seen ? { ...seen, passages: seen.passages.map((text, index) => text || document.passages[index] || "") } : document);
  }
  return [...merged.values()];
}

export type Roster = ReturnType<typeof createRoster>;

export function createRoster(deps: RosterDeps) {
  const ws = deps.platform.workspaceId;
  const botInfo = (botId: string) => {
    const bot = deps.bots.get(botId);
    return { name: bot?.name ?? botId, description: bot?.description ?? "" };
  };

  const storedOrder = () => deps.platform.all<{ bot_id: string }>(
    "SELECT bot_id FROM access_map_orchestrators WHERE workspace_id = ? ORDER BY position, bot_id", ws).map(({ bot_id: botId }) => botId);

  function sourcesOf(snapshot: RosterSnapshot): AuthorizationSources {
    return {
      ...deps.sources,
      published(botId: string): Publication | null {
        const publication = deps.sources.published(botId);
        const access = snapshot.accessOverrides.get(botId);
        return publication && access ? { ...publication, config: { ...publication.config, access } } : publication;
      },
      teams: () => snapshot.teams,
    };
  }

  function live(): RosterSnapshot {
    return { accessOverrides: new Map(), teams: deps.sources.teams(), orchestratorOrder: storedOrder() };
  }

  const publications = (sources: AuthorizationSources): Publication[] => sources.configuredBots().flatMap((botId) => {
    const publication = sources.published(botId);
    return publication ? [publication] : [];
  });

  function mapView(snapshot: RosterSnapshot): AccessMapView {
    const bots = publications(sourcesOf(snapshot)).map(({ botId, version, state, config }): AccessMapBot => {
      const delegation = config.capabilities.delegation;
      return {
        id: botId, ...botInfo(botId), botType: config.botType, state, version, access: config.access, knowledge: config.capabilities.rag.enabled,
        delegation: delegation.enabled ? { scope: delegation.scope ?? "listed", agentIds: delegation.agentIds } : null, hasDraft: false,
      };
    });
    return { revision: "", bots, teams: [...snapshot.teams], people: [], orchestratorOrder: [...snapshot.orchestratorOrder], layout: {} };
  }

  /** `changes` applied over the published state in memory only; nothing is written. */
  function staged(changes: readonly AccessMapChange[], base: RosterSnapshot = live()): RosterSnapshot {
    const view = applyMapChanges(mapView(base), changes);
    return {
      accessOverrides: new Map(view.bots.flatMap(({ id, access }) => access ? [[id, access] as const] : [])),
      teams: view.teams, orchestratorOrder: view.orchestratorOrder,
    };
  }

  function evaluate(principal: Principal, snapshot: RosterSnapshot) {
    const sources = sourcesOf(snapshot);
    const authorizer = createAuthorizer(sources);
    const published = publications(sources);
    const named = (botId: string): Named => ({ botId, name: botInfo(botId).name });
    const [orchestratorId, ...outranked] = orchestratorPrecedence(snapshot.orchestratorOrder, published.filter(({ config }) => config.botType === "orchestrator")
      .map(({ botId }) => named(botId))).filter((botId) => authorizer.invokable(principal, botId));
    const delegates = orchestratorId ? authorizer.grantsFor(principal, orchestratorId)?.delegates ?? [] : [];

    function specialist(botId: string) {
      const grants = authorizer.grantsFor(principal, botId);
      const documents = grants ? mergedDocuments(deps.spaces.documentsFor(principal, grants.spaces, snapshot.teams).found) : [];
      return { botId, ...botInfo(botId), documents, grants };
    }

    function rosterBot({ botId, config }: Publication): RosterBot {
      const { name, description, documents, grants } = specialist(botId);
      return { botId, name, description, documents: documents.length, warnings: warningsOf(config, grants, documents.length) };
    }

    return {
      orchestrator: orchestratorId ? named(orchestratorId) : null,
      outranked: outranked.map(named),
      delegates,
      specialist,
      routed: () => delegates.flatMap((botId) => published.find((publication) => publication.botId === botId) ?? []).map(rosterBot),
      unreachable: () => published
        .filter(({ botId, config }) => config.botType !== "orchestrator" && !delegates.includes(botId) && authorizer.invokable(principal, botId))
        .map(rosterBot).sort(byName),
    };
  }

  function personPrincipal(email: string): Principal {
    const address = email.trim().toLowerCase();
    return { workspaceId: ws, kind: "person", id: personKey({ id: "", email: address }), email: address, admin: false };
  }

  const resolver: RosterResolver = {
    resolve(principal: Principal): ResolvedRoster {
      const roster = evaluate(principal, live());
      return {
        orchestrator: roster.orchestrator,
        specialists: roster.delegates.map((botId): ResolvedSpecialist => {
          const { name, description, documents } = roster.specialist(botId);
          return { botId, name, description, documents };
        }),
      };
    },
  };

  return {
    ...resolver,
    live,
    staged,
    personRoster(person: Principal | string, snapshot: RosterSnapshot = live()): PersonRoster {
      const principal = typeof person === "string" ? personPrincipal(person) : person;
      const roster = evaluate(principal, snapshot);
      const email = principal.email ?? principal.id;
      return {
        person: { email, name: email },
        groups: snapshot.teams.filter(({ members }) => principal.email !== null && members.includes(principal.email)).map(({ id, name }) => ({ id, name })),
        orchestrator: roster.orchestrator,
        outranked: roster.outranked,
        bots: roster.routed(),
        unreachable: roster.unreachable(),
      };
    },
    myOrchestrator(principal: Principal): MyOrchestrator {
      if (!principal.email) return { orchestrator: null, bots: [] };
      const roster = evaluate(principal, live());
      return { orchestrator: roster.orchestrator, bots: roster.delegates.map((botId) => ({ botId, ...botInfo(botId) })) };
    },
  };
}
