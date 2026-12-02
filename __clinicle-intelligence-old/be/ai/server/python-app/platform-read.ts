// Slice 5d: what only this server knows, for the agent platform's reads the Python app answers (be/app
// agentplatform/read_routes.py, groups `platform-read`, `access-map-read` and `sqlserver-read`). The app reads
// agent-platform.db itself, read only (DECISIONS 31); the rest it asks here, answered by the same code the TypeScript
// routes run.
//
// Security invariants:
// - The reader is this server's: who they are, whether the route counts them an administrator and whether people's work
//   stays their own go to the app signed (`context`), and the facts asked later are worked out from the request's own
//   auth, never from anything the app sends.
// - Each group may ask only its own routes' facts, and a fact only an administrator's routes read is answered for an
//   administrator only.
// - A stored credential never leaves: of a connection's password and a task tool's signing secret the app learns only
//   whether one is stored, by the connection's or tool's id. It names no Vault entry and is told none.
// - Nothing here writes. The app writes nothing either: a request it will not answer, a refusal among them, it hands
//   back, and the TypeScript handler answers it and writes its audit row.
import type { AccessMapPerson } from "../../shared/access-map.ts";
import type { PlatformPerson } from "../../shared/agent-platform.ts";
import { DEFAULT_SETTINGS } from "../agent-platform/analytics/ollama.ts";
import type { AuthorizationSources } from "../agent-platform/authorization.ts";
import type { AgentPlatform } from "../agent-platform/platform.ts";
import type { Principal } from "../agent-platform/principal.ts";
import type { SqlServerMigration } from "../data/sqlserver.ts";
import type { RequestAuth } from "../request-auth.ts";
import { isPlatformAdmin } from "../routes/agent-platform.ts";
import { ACCESS_MAP_READ_GROUP, PLATFORM_READ_GROUP, SQLSERVER_READ_GROUP } from "./groups.ts";

export interface PlatformReadDeps {
  platform: AgentPlatform;
  principalOf(auth: RequestAuth): Principal;
  /** Every bot of the server, in the store's order (routes read all of it, its default bots left out or not). */
  bots(): ReadonlyArray<{ id: string; name: string; description: string; hidden?: boolean; defaultBot?: unknown }>;
  people(): PlatformPerson[];
  mapPeople(): AccessMapPerson[];
  libraries(): Array<{ botId: string; name: string; documents: number }>;
  usable?(principal: Principal, botId: string): boolean;
  ownOnly?(): boolean;
  denied?: AuthorizationSources["denied"];
  granted?: AuthorizationSources["granted"];
  /** The one-time move of the old connections file (routes/sqlserver-connections.ts `migration`). */
  migration?(): SqlServerMigration | null;
}

export type PlatformFact = "bots" | "usable" | "denied" | "granted" | "credentials" | "spaceCounts" | "people" | "libraries" | "mapPeople" | "notMigrated" | "analyticsDefaults";

/** The facts each group's routes read, and no other. */
export const PLATFORM_GROUP_FACTS: ReadonlyMap<string, ReadonlySet<PlatformFact>> = new Map([
  [PLATFORM_READ_GROUP, new Set<PlatformFact>(["bots", "usable", "denied", "granted", "credentials", "spaceCounts", "people", "libraries", "analyticsDefaults"])],
  [ACCESS_MAP_READ_GROUP, new Set<PlatformFact>(["bots", "mapPeople"])],
  [SQLSERVER_READ_GROUP, new Set<PlatformFact>(["credentials", "notMigrated"])],
]);
/** What a member's own reads need (`me/sql-agents`, `me/access/<bot>`, which count each knowledge space the authorizer
 * reads, as the TypeScript routes do); every other fact is an administrator's. */
const MEMBER_FACTS: ReadonlySet<PlatformFact> = new Set(["bots", "usable", "denied", "granted", "credentials", "spaceCounts"]);

export interface PlatformReadSources {
  /** What the signed principal of a forwarded read carries (routes/agent-platform.ts: its actor, `isAdmin`, `ownOnly`). */
  context(auth: RequestAuth): Record<string, unknown>;
  /** The asked facts for this request's reader, or the reason they are refused. */
  facts(auth: RequestAuth, group: string, want: readonly string[]): { facts: Record<string, unknown> } | { refused: string };
}

export function createPlatformReads(deps: PlatformReadDeps): PlatformReadSources {
  const { platform } = deps;
  const flags = <T extends { id: string }>(rows: readonly T[], has: (row: T) => boolean) => Object.fromEntries(rows.map((row) => [row.id, has(row)]));

  const items: Record<"knowledge-space" | "mapping-set" | "api-tool", () => ReadonlyArray<{ id: string }>> = {
    "knowledge-space": () => platform.spaces.list(true),
    "mapping-set": () => platform.sql.listMappingSets(),
    "api-tool": () => platform.actions.listTools(),
  };
  /** A host rule's answer for this reader about every item of these kinds, or null when the host has no such rule. */
  function ofItems<K extends keyof typeof items>(rule: ((principal: Principal, kind: K, id: string) => boolean) | undefined, auth: RequestAuth, kinds: readonly K[]) {
    if (!rule) return null;
    const actor = deps.principalOf(auth);
    return Object.fromEntries(kinds.map((kind) => [kind, flags(items[kind](), ({ id }) => rule(actor, kind, id))]));
  }

  function fact(name: PlatformFact, auth: RequestAuth): unknown {
    switch (name) {
      case "bots":
        return deps.bots().map(({ id, name: botName, description, hidden, defaultBot }) => ({ id, name: botName, description, ...(hidden ? { hidden } : {}), ...(defaultBot ? { isDefault: true } : {}) }));
      case "usable": {
        // The host's rule for this reader alone (platform.ts `usable`); without one, nothing narrows the audience.
        const actor = deps.principalOf(auth);
        return Object.fromEntries(deps.bots().map(({ id }) => [id, deps.usable ? deps.usable(actor, id) : true]));
      }
      case "denied": return ofItems(deps.denied, auth, ["knowledge-space", "mapping-set", "api-tool"]);
      case "granted": return ofItems(deps.granted, auth, ["knowledge-space", "mapping-set"]);
      case "credentials":
        return {
          connectors: flags(platform.sql.listConnectors(), (connector) => connector.hasCredential),
          tools: flags(platform.actions.listTools(), (tool) => tool.hasSigningSecret),
        };
      case "spaceCounts":
        return Object.fromEntries(platform.spaces.list(true).map(({ id, documentCount, passageCount }) => [id, { documentCount, passageCount }]));
      case "people": return deps.people();
      case "libraries": return deps.libraries();
      case "mapPeople": return deps.mapPeople();
      case "notMigrated": return (deps.migration?.()?.failed ?? []).map(({ name: failed }) => failed);
      case "analyticsDefaults": return DEFAULT_SETTINGS;
    }
  }

  return {
    context(auth) {
      const principal = deps.principalOf(auth);
      return { workspaceId: platform.workspaceId, principal, isAdmin: isPlatformAdmin(auth, principal), ownOnly: deps.ownOnly?.() === true };
    },
    facts(auth, group, want) {
      const allowed = PLATFORM_GROUP_FACTS.get(group);
      if (!allowed || !want.every((name) => allowed.has(name as PlatformFact))) return { refused: "not a fact this request's route reads" };
      const asked = want as readonly PlatformFact[];
      if (!isPlatformAdmin(auth, deps.principalOf(auth)) && !asked.every((name) => group === PLATFORM_READ_GROUP && MEMBER_FACTS.has(name))) {
        return { refused: "only an administrator's routes read this" };
      }
      return { facts: Object.fromEntries(asked.map((name) => [name, fact(name, auth)])) };
    },
  };
}
