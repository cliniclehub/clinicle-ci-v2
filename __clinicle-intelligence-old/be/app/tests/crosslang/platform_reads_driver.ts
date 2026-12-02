// Runs the Node server's own agent platform GET handlers (Slice 5 step d) over seeded databases: the host's
// platform routes, the Access Map's and the SQL Server connections', wired as index.ts wires them, and beside each
// answer what the Python app is given for the same request: the signed context and the facts platform-read.ts
// answers. test_platform_reads_parity.py checks the Python port (clinicle_app/agentplatform) against these answers.
//
// Input (stdin): {paths: [path]} names the read group that forwards each path's GET, if any (groups.ts).
// {create: [dataDir]} makes each folder's agent-platform.db with the server's own schema.
// {cases: [{dataDir, world, requests: [{reader, path, query, group, want}]}]} answers each request.
import { mkdirSync, readFileSync } from "node:fs";

import { PLATFORM_READ_GROUPS, PYTHON_ROUTE_GROUPS } from "../../../ai/server/python-app/groups.ts";
import { createAgentPlatformHost } from "../../../ai/server/host/agent-platform-host.ts";
import type { ClinicPrincipals } from "../../../ai/server/host/clinic-principal.ts";
import type { RequestAuth } from "../../../ai/server/request-auth.ts";
import { createAccessMapRoutes } from "../../../ai/server/routes/access-map.ts";
import { createSqlServerConnectionRoutes } from "../../../ai/server/routes/sqlserver-connections.ts";
import { PASS, type RouteContext, type RouteHandler } from "../../../ai/server/routes/table.ts";
import { builderDefaults, CAPABILITY_TYPES, BOT_TYPES } from "../../../ai/shared/agent-platform.ts";

interface World {
  bots: Array<{ id: string; name: string; description: string; hidden?: boolean; defaultBot?: unknown }>;
  secrets: Record<string, string>;
  documents: Record<string, Array<{ id: string; name: string; passages: string[] }>>;
  unusable: Record<string, string[]>;
  ownOnly: boolean;
  signIn: { admins: string[]; members: string[] };
  teamPeople: Array<{ email: string; role: "owner" | "admin" | "member" }> | null;
  platformOwnerEmail?: string;
  /** A clinic's principals by session id (a demoted admin among them), and its directory. */
  clinic: { principals: Record<string, { email: string; admin: boolean }>; directory: Array<{ email: string; name: string; role: "owner" | "admin" | "member" }> } | null;
  failed: string[];
}
interface Ask { reader: RequestAuth; path: string; query: string; group: string; want: string[] }
interface Input { paths?: string[]; create?: string[]; cases?: Array<{ dataDir: string; world: World; requests: Ask[] }> }

const input = JSON.parse(readFileSync(0, "utf8")) as Input;

function hostFor(dataDir: string, world: World) {
  const clinic: ClinicPrincipals | undefined = world.clinic ? {
    active: () => true,
    guarded: () => true,
    principalOf: (auth, workspaceId) => {
      if (auth.kind === "loopback") return null;
      const found = world.clinic!.principals[auth.session.id];
      return found ? { workspaceId, kind: "person", id: `p_${auth.session.id}`, email: found.email, admin: found.admin } : null;
    },
    personFor: (key, workspaceId) => ({ workspaceId, kind: "person", id: key, email: null, admin: false }),
    directory: () => world.clinic!.directory,
  } : undefined;
  return createAgentPlatformHost({
    dataDir,
    bots: () => world.bots,
    bot: (id) => world.bots.find((bot) => bot.id === id),
    knowledge: { list: (botId: string) => (Object.hasOwn(world.documents, botId) ? world.documents[botId]! : []) } as never,
    vault: { saveSecret: () => { throw new Error("a read saves nothing"); }, secret: (id: string) => (Object.hasOwn(world.secrets, id) ? { value: world.secrets[id] } : undefined) as never, removeSecret: () => { throw new Error("a read removes nothing"); } },
    teamPeople: () => world.teamPeople,
    sessions: () => [],
    sessionLive: () => true,
    signIn: () => world.signIn,
    ...(world.platformOwnerEmail ? { platformOwnerEmail: world.platformOwnerEmail } : {}),
    ...(clinic ? { clinic } : {}),
    shared: () => true,
    provenPerson: () => null,
    messagesFor: () => [],
    usable: (principal, botId) => !(Object.hasOwn(world.unusable, principal.id) && world.unusable[principal.id]!.includes(botId)),
    ownOnly: () => world.ownOnly,
    // A clinic's rules about one item, fixed by what is asked.
    ...(world.clinic ? { denied: (principal, kind, id) => ruled("denied", principal.id, kind, id), granted: (principal, kind, id) => ruled("granted", principal.id, kind, id) } : {}),
  });
}

function ruled(...asked: string[]): boolean {
  return [...asked.join("|")].reduce((sum, char) => sum + char.charCodeAt(0), 0) % 3 === 0;
}

async function answer(routes: RouteHandler[], auth: RequestAuth, path: string, query: string) {
  let seen: { status: number; text: string } | null = null;
  const url = new URL(`http://server${path}${query}`);
  const ctx = {
    req: {}, res: { setHeader: () => {}, headersSent: false, writableEnded: false }, url, path: url.pathname, method: "GET", auth,
    json: (_res: unknown, status: number, body: unknown) => { seen = { status, text: JSON.stringify(body) }; },
    readBody: async () => { throw new Error("a read reads no body"); },
  } as unknown as RouteContext;
  try {
    for (const route of routes) if (await route(ctx) !== PASS) break;
  } catch (error) {
    // index.ts answers a thrown error itself.
    seen = { status: 500, text: JSON.stringify({ error: error instanceof Error ? error.message : String(error) }) };
  }
  return seen ?? { status: 404, text: "" };
}

// The routes log what they cannot complete; the answers are compared, not the log.
console.error = () => {};

if (input.paths) {
  const groups = PYTHON_ROUTE_GROUPS.filter((group) => PLATFORM_READ_GROUPS.has(group.name));
  process.stdout.write(JSON.stringify({ groups: input.paths.map((path) => groups.find((group) => group.matches("GET", path))?.name ?? null) }));
} else if (input.create) {
  for (const dataDir of input.create) {
    mkdirSync(dataDir, { recursive: true });
    const host = hostFor(dataDir, { bots: [], secrets: {}, documents: {}, unusable: {}, ownOnly: false, signIn: { admins: [], members: [] }, teamPeople: null, clinic: null, failed: [] });
    host.platform.close();
  }
  process.stdout.write(JSON.stringify({
    defaults: Object.fromEntries(BOT_TYPES.map((type) => [type, builderDefaults(type)])),
    capabilityTypes: CAPABILITY_TYPES,
    icu: process.versions.icu,
    locale: new Intl.Collator().resolvedOptions().locale,
  }));
} else {
  const cases = [];
  for (const { dataDir, world, requests } of input.cases ?? []) {
    const host = hostFor(dataDir, world);
    // A refusal writes an audit row (contract-tested): here every answer is compared over the same rows, so none is.
    host.platform.audit.record = () => 0;
    const migration = () => (world.failed.length ? { failed: world.failed.map((name) => ({ name, reason: "unreadable" })) } as never : null);
    const reads = host.pythonReads(migration);
    const routes: RouteHandler[] = [
      createAccessMapRoutes({ platform: host.platform, principalOf: host.principalOf, bots: () => world.bots, people: host.mapPeople }),
      host.groupManagerRoutes, host.routes,
      createSqlServerConnectionRoutes({ registry: host.platform.sql, principalOf: host.principalOf, migration }),
    ];
    const answers = [];
    for (const { reader, path, query, group, want } of requests) {
      const context = reads.context(reader);
      let facts: unknown;
      try { facts = reads.facts(reader, group, want); } catch (error) { facts = { refused: `threw ${error instanceof Error ? error.message : String(error)}` }; }
      answers.push({ context, facts, ...await answer(routes, reader, path, query) });
    }
    host.platform.close();
    cases.push({ answers });
  }
  process.stdout.write(JSON.stringify({ cases }));
}
