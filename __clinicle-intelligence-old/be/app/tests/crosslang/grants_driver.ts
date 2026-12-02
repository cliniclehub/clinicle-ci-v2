// Runs the Node server's own authorizer, configHash, Access Map and fingerprint over seeded states, with the `grants`
// shadow on, and keeps what grants-shadow.ts shows (Slice 5 step c): each computation with every read it made, and
// its answer. Node's own code is the oracle test_grants_parity.py checks the Python port (clinicle_app/agentplatform)
// against. Each decision and view is also made with no hook, and must come out the same.
//
// States are of two kinds. Synthetic sources (`synthetic`): teams, knowledge spaces, mapping sets, connections, task
// tools and bots drawn from pools of odd names, e-mail addresses in mixed case, deleted people and bots, missing and
// archived references, a host rule and the shared-clinic rule, decided for every principal and bot, pinned or not.
// Real platforms (`platforms`): platform.testkit.ts's in-memory store, written through its own API (teams, spaces,
// SQL connections and approved mapping sets, task tools, published, disabled, archived and republished bots), then
// decided, simulated and mapped, with Access Map changes applied. `canonical` texts of seeded JSON values, `configs`
// hashed and `discoveries` fingerprinted, one of them 20,000 columns, complete the corpus.
import { readFileSync } from "node:fs";

import { defaultCapabilityConfig, type AccessTeam, type BotCapabilityConfig, type BotType, type DiscoveredObject } from "../../../ai/shared/agent-platform.ts";
import { createAccessMap } from "../../../ai/server/agent-platform/access-map.ts";
import { fingerprint } from "../../../ai/server/agent-platform/analytics/discovery.ts";
import { createAuthorizer, type AuthorizationSources } from "../../../ai/server/agent-platform/authorization.ts";
import { platformFixture } from "../../../ai/server/agent-platform/platform.testkit.ts";
import type { Principal } from "../../../ai/server/agent-platform/principal.ts";
import { canonical, configHash } from "../../../ai/server/agent-platform/registry.ts";
import { capabilityConfigSchema } from "../../../ai/server/agent-platform/schemas.ts";
import { setShadowHook, type ShadowHook } from "../../../ai/server/shadow-hook.ts";
import { createHash } from "node:crypto";

interface Request { seed: number; synthetic: number; platforms: number; maps?: number; canonical: number; configs: number; discoveries: number; wide?: number }

const request = JSON.parse(readFileSync(0, "utf8")) as Request;

function random(seed: number) {
  let state = seed >>> 0;
  const next = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const int = (below: number) => Math.floor(next() * below);
  const pick = <T>(items: readonly T[]): T => items[int(items.length)]!;
  const some = <T>(items: readonly T[], most = items.length): T[] => items.filter(() => next() < 0.5).slice(0, most);
  const shuffled = <T>(items: readonly T[]): T[] => { const out = [...items]; for (let i = out.length - 1; i > 0; i -= 1) { const j = int(i + 1); [out[i], out[j]] = [out[j]!, out[i]!]; } return out; };
  return { next, int, pick, some, shuffled, chance: (p: number) => next() < p };
}

const NAMES = [
  "Ärzte", "ärzte", "Arzte", "Zoë", "zoe", "Ångström", "a_x", "a-x", "a0", "A1", "ab", "", " ", "Ⅻ clinic", "😀 bot", "ß", "ss", "SS",
  "İstanbul", "\uFB01le desk", "e\u0301clair", "éclair", "Eclair", "عيادة", "ع", "日本語", "中文", "가나다", "\u1100\u1161", "a\u0000b", "ab",
  "\ud800 lone", "10", "2", "-1", "Front desk", "front desk", "FRONT DESK", "Billing", "billing ", "Ω", "ω", "Ꭰ", "ǅ", "\uFB00", "ⅷ", "Ⓐ",
  "a\u0301\u0328", "a\u0328\u0301", "Chloé", "chloe", "Æsir", "aesir", "ø", "o", "Þ", "th", "Ł", "l", "ı", "i", "ẞ", "ꝃ", "\u{1F600}",
  "\uA7CB desk", "\uA7DC", "\u019B", "\u{10D50}\u{10D51}", "Ab", "a", "abx", "a bx",
];
const EMAILS = [
  "alice@clinic.test", "Alice@clinic.test", "ALICE@CLINIC.TEST", "bob@clinic.test", "carol@clinic.test", "dana@clinic.test",
  "deleted@clinic.test", "left@clinic.test", "zoë@clinic.test", "ünal@clinic.test", "a_x@clinic.test", "a-x@clinic.test",
];
const IDS = ["a_x", "a-x", "a0", "A1", "ab", "10", "2", "bot_1", "bot_2", "Bot-3", "z", "__proto__", "constructor", "x".repeat(40)];
const OBJECTS = [
  "dbo.vw_Daily", "[dbo].[vw_Daily]", "vw_Daily", "DBO.VW_DAILY", " dbo . vw_Daily ", "sales.Orders", "[sales].[Orders]", "Orders",
  "[Ärzte].[Termine]", "ärzte.termine", "dbo.İndex", "dbo.ı", "dbo.Straße", "dbo.STRASSE", "x.y.z", "[a.b]", "dbo.[]", "dbo.😀",
];
const SCOPES = ["user", "team", "organization"] as const;
const BOT_TYPES: BotType[] = ["document", "analytics", "workflow", "hybrid", "orchestrator", "custom"];

const shown: Array<{ input: unknown; output: unknown }> = [];
let skipped = 0;
let recording = true;
const hook: ShadowHook = Object.assign((library: string, input: unknown, output: unknown) => {
  if (library === "grants" && recording) shown.push(JSON.parse(JSON.stringify({ input, output })) as { input: unknown; output: unknown });
}, { wants: (library: string) => library === "grants", room: () => true, skipped: () => { skipped += 1; } });

/** `fn` with the hook and without it: the answer must not change. */
function both<T>(fn: () => T): T {
  setShadowHook(hook);
  const shadowed = fn();
  setShadowHook(null);
  const plain = fn();
  if (JSON.stringify(shadowed) !== JSON.stringify(plain)) throw new Error(`the shadow changed an answer: ${JSON.stringify(shadowed).slice(0, 1500)} vs ${JSON.stringify(plain).slice(0, 1500)}`);
  setShadowHook(hook);
  return shadowed;
}

function audience(rng: ReturnType<typeof random>, teams: readonly string[]) {
  return { everyone: rng.chance(0.15), teams: rng.some([...teams, "team_gone"], 3), people: rng.some([...EMAILS, "owner"], 3) };
}

function config(rng: ReturnType<typeof random>, refs: { spaces: string[]; sets: string[]; connectors: string[]; tools: string[]; bots: string[]; teams: string[] }): BotCapabilityConfig {
  const value = defaultCapabilityConfig(rng.pick(BOT_TYPES));
  const caps = value.capabilities;
  for (const key of Object.keys(caps) as Array<keyof typeof caps>) if (rng.chance(0.3)) caps[key].enabled = !caps[key].enabled;
  caps.conversationMemory.recentMessageLimit = rng.pick([1, 5, 40, 200]);
  caps.conversationMemory.retentionDays = rng.pick([null, 1, 30, 3650]);
  caps.longTermMemory.access = rng.pick(["read", "read_write"]);
  caps.longTermMemory.scopes = rng.some(SCOPES);
  caps.longTermMemory.collections = rng.some(["notes", "Ärzte", "a_x"]);
  caps.rag.knowledgeSpaceIds = rng.some([...refs.spaces, "space_gone"], 4);
  caps.rag.maxResults = rng.pick([1, 5, 12]);
  caps.rag.strategy = rng.pick(["hybrid", "lexical"]);
  caps.sqlKnowledge.mappingSetIds = rng.some([...refs.sets, "ms_gone"], 3);
  caps.sqlExecution.connectorId = rng.chance(0.2) ? null : rng.pick([...refs.connectors, "conn_gone"]);
  caps.sqlExecution.mappingSetIds = rng.some([...refs.sets, "ms_gone"], 3);
  caps.sqlExecution.allowedObjects = rng.some(OBJECTS, 6);
  caps.sqlExecution.maxRows = rng.pick([1, 200, 5000]);
  caps.workflowContext.history = rng.pick(["own", "team"]);
  caps.episodicMemory.access = rng.pick(["read", "read_write"]);
  caps.episodicMemory.scope = rng.pick(["own", "team"]);
  caps.sharedTaskMemory.access = rng.pick(["read", "read_publish"]);
  caps.taskExecution.toolIds = rng.some([...refs.tools, "tool_gone"], 3);
  caps.delegation.agentIds = rng.some([...refs.bots, "bot_gone"], 5);
  const scope = rng.pick(["listed", "accessible", undefined] as const);
  if (scope) caps.delegation.scope = scope; else delete caps.delegation.scope;
  value.access = audience(rng, refs.teams);
  return value;
}

const principalsOf = (ws: string): Principal[] => [
  { workspaceId: ws, kind: "owner", id: "owner", email: null, admin: true },
  { workspaceId: ws, kind: "owner", id: "owner", email: "alice@clinic.test", admin: true, organizationOwner: true },
  { workspaceId: ws, kind: "person", id: "p_admin", email: "dana@clinic.test", admin: true, platformOwner: true },
  ...EMAILS.map((email, index): Principal => ({ workspaceId: ws, kind: "person", id: `p_${index}`, email, admin: index % 3 === 0 })),
  { workspaceId: ws, kind: "person", id: "p_blank", email: "", admin: false },
  { workspaceId: ws, kind: "system", id: "system:routine", email: null, admin: false },
  { workspaceId: ws, kind: "system", id: "system:mail", email: "alice@clinic.test", admin: false },
  { workspaceId: "ws_other", kind: "person", id: "p_0", email: "alice@clinic.test", admin: true },
];

function syntheticState(seed: number) {
  const rng = random(seed);
  const ws = "ws_a";
  const teamIds = rng.shuffled(["team_a", "team_b", "team_c", "team_d", "team_e"]).slice(0, rng.int(5) + 1);
  const teams: AccessTeam[] = teamIds.map((id) => ({ id, name: rng.pick(NAMES), members: rng.some(EMAILS, 6), description: "", color: null }));
  const refs = { spaces: ["space_1", "space_2", "space_3"], sets: ["ms_1", "ms_2"], connectors: ["conn_1", "conn_2"], tools: ["tool_1", "tool_2"],
    bots: rng.shuffled(IDS).slice(0, rng.int(6) + 2), teams: teamIds };
  const spaces = new Map(refs.spaces.filter(() => rng.chance(0.8)).map((id) => [id, { id, name: rng.pick(NAMES), archived: rng.chance(0.2), audience: audience(rng, teamIds) }]));
  const sets = new Map(refs.sets.filter(() => rng.chance(0.8)).map((id) => [id, {
    id, name: rng.pick(NAMES), connectorId: rng.pick(refs.connectors), audience: audience(rng, teamIds), definition: { objects: rng.some(OBJECTS, 5).map((name) => ({ name, columns: [] })) },
  }]));
  const connectors = new Map(refs.connectors.filter(() => rng.chance(0.8)).map((id) => [id, { id, disabled: rng.chance(0.2), hasCredential: rng.chance(0.8), host: "sql.clinic.test" }]));
  const tools = new Map(refs.tools.filter(() => rng.chance(0.8)).map((id) => [id, { id, name: rng.pick(NAMES), disabled: rng.chance(0.2), url: "https://hooks.clinic.test" }]));
  const names = new Map(refs.bots.filter(() => rng.chance(0.85)).map((id) => [id, rng.pick(NAMES)]));
  if (rng.chance(0.3) && refs.bots.length > 1) names.set(refs.bots[1]!, names.get(refs.bots[0]!) ?? "Front desk");
  const versions = new Map<string, { current: number | null; configs: Map<number, BotCapabilityConfig> }>();
  for (const id of refs.bots) {
    const configs = new Map<number, BotCapabilityConfig>();
    const count = rng.int(3) + 1;
    for (let version = 1; version <= count; version += 1) configs.set(version, config(rng, refs));
    versions.set(id, { current: rng.chance(0.75) ? count : null, configs });
  }
  const usableRule = rng.pick(["none", "none", "walls", "loose"] as const);
  const ownRule = rng.pick([undefined, () => false, () => true, () => true]);
  // A host's rules about one item, fixed by what is asked so no answer moves the generator on.
  const ruled = (...asked: string[]) => [...asked.join("|")].reduce((sum, char) => sum + char.charCodeAt(0), seed) % 3 === 0;
  const sources: AuthorizationSources = {
    workspaceId: ws,
    published: (botId) => {
      const found = versions.get(botId);
      return found?.current && names.has(botId) ? { botId, version: found.current, state: "active", config: found.configs.get(found.current)! } : null;
    },
    configuredBots: () => [...versions.keys()],
    pinned: (botId, version) => versions.get(botId)?.configs.get(version) ?? null,
    botName: (botId) => names.get(botId) ?? null,
    teams: () => teams.map((team) => ({ ...team, members: [...team.members] })),
    space: (id) => (spaces.get(id) as never) ?? null,
    approvedMappingSet: (id) => (sets.get(id) as never) ?? null,
    connector: (id) => (connectors.get(id) as never) ?? null,
    tool: (id) => (tools.get(id) as never) ?? null,
    ...(usableRule === "walls" ? { usable: (principal: Principal, botId: string) => (principal.email ?? principal.id).length % 2 === botId.length % 2 } : {}),
    ...(usableRule === "loose" ? { usable: (principal: Principal, botId: string) => (botId.length % 3 ? undefined : principal.kind !== "system") as boolean } : {}),
    ...(ownRule ? { ownOnly: ownRule } : {}),
    ...(seed % 4 > 1 ? { denied: (principal: Principal, kind: string, id: string) => ruled("denied", principal.id, kind, id) } : {}),
    ...(seed % 2 ? { granted: (principal: Principal, kind: string, id: string) => ruled("granted", principal.id, kind, id) } : {}),
  };
  return { sources, bots: refs.bots, versions, ws, rng };
}

function runSynthetic(seed: number) {
  const { sources, bots, versions, ws, rng } = syntheticState(seed);
  const authorizer = createAuthorizer(sources);
  const everyone = principalsOf(ws);
  for (const principal of rng.shuffled(everyone).slice(0, 3 + rng.int(3))) {
    for (const botId of [...bots, "bot_missing"]) {
      both(() => authorizer.evaluate(principal, botId));
      both(() => authorizer.invokable(principal, botId));
      const pinned = versions.get(botId);
      if (pinned && rng.chance(0.3)) { const version = rng.pick([...pinned.configs.keys(), 99]); both(() => authorizer.evaluate(principal, botId, version)); }
    }
  }
}

function runPlatform(seed: number) {
  const rng = random(seed);
  const fixture = platformFixture();
  const { platform, people } = fixture;
  try {
    const setup = fixture.knowledgeSetup();
    const sql = fixture.sqlSetup();
    const teams = [setup.ops, setup.hrTeam];
    for (let index = 0; index < rng.int(3); index += 1) {
      try { teams.push(platform.teams.save({ name: `${rng.pick(NAMES)} ${index}`, members: rng.some(EMAILS.map((email) => email.toLowerCase()), 4) }, people.admin)); } catch { /* a name taken */ }
    }
    const tool = platform.actions.saveTool({ name: rng.pick(NAMES).trim() || "Follow up", description: "", kind: "follow_up" }, people.admin);
    if (rng.chance(0.3)) platform.actions.setToolDisabled(tool.id, true, people.admin);
    const refs = { spaces: [setup.opsSpace.id, setup.hrSpace.id], sets: [sql.mapping.id], connectors: [sql.connector.id], tools: [tool.id], bots: [] as string[], teams: teams.map(({ id }) => id) };
    const botIds = rng.shuffled(IDS.filter((id) => id !== "__proto__" && id !== "constructor")).slice(0, rng.int(5) + 3);
    for (const id of botIds) fixture.addBot(id, rng.pick(NAMES));
    // Letters newer than Python's own Unicode tables lower-case only in Node, which moves them past the Han names.
    if (rng.chance(0.5)) for (const [id, name] of [["newer", "\ua7cb desk"], ["han", "\u4e2d\u6587"], ["older", "\u0264 desk"]]) fixture.addBot(id!, name!);
    refs.bots = botIds;
    for (const id of botIds) {
      for (let attempt = 0; attempt < rng.int(3) + 1; attempt += 1) {
        try {
          const value = config(rng, refs);
          value.access.teams = value.access.teams.filter((team) => refs.teams.includes(team));
          platform.registry.saveDraft(id, value, people.admin);
          if (rng.chance(0.8)) platform.registry.publish(id, people.admin);
        } catch { /* refused: the bot keeps what it had */ }
      }
      const state = rng.pick(["active", "active", "active", "disabled", "archived"] as const);
      if (state !== "active") { try { platform.registry.setState(id, state, people.admin); } catch { /* never published */ } }
    }
    if (rng.chance(0.3)) platform.spaces.archive(setup.hrSpace.id, people.admin);
    if (rng.chance(0.3)) platform.sql.setConnectorDisabled(sql.connector.id, true, people.admin);
    if (rng.chance(0.3)) platform.teams.removeEverywhere("alice@clinic.test", people.admin);
    if (rng.chance(0.3)) fixture.bots.delete(botIds[0]!);
    if (rng.chance(0.3)) platform.teams.archive(teams.at(-1)!.id, people.admin);
    // Two bots whose name and id read alike once joined: only the map's NUL between them orders them.
    if (rng.chance(0.5)) { fixture.addBot("x", "ab"); fixture.addBot("bx", "a"); }
    const principals = [...rng.shuffled(principalsOf(fixture.workspaceId)).slice(0, 4), people.owner, people.admin, people.alice, people.bob, people.carol, people.stranger, people.routine];
    for (const principal of principals) {
      for (const botId of botIds) {
        both(() => platform.authorizer.simulate(principal, botId));
        both(() => platform.authorizer.invokable(principal, botId));
        const versions = platform.registry.versions(botId).map(({ version }) => version);
        if (versions.length) { const version = rng.pick(versions); both(() => platform.authorizer.grantsFor(principal, botId, version)); }
      }
    }
    const directoryPeople = EMAILS.slice(0, rng.int(EMAILS.length) + 1).map((email, index) => ({ email: email.toLowerCase(), name: rng.pick(NAMES), role: (["owner", "admin", "member"] as const)[index % 3]! }));
    const map = platform.accessMap({ bots: () => [...fixture.bots.values()], people: () => directoryPeople });
    const view = both(() => map.view());
    const target = view.bots.find(({ state }) => state === "active");
    try {
      const changes = [
        { kind: "createTeam", teamId: "new:a", name: `${rng.pick(NAMES)} new`, color: null, description: "" },
        { kind: "addMember", teamId: "new:a", email: rng.pick(EMAILS) },
        ...(target ? [{ kind: "grant", botId: target.id, target: { kind: "team", id: "new:a" } }, { kind: "grant", botId: target.id, target: { kind: "person", email: rng.pick(EMAILS) } }] : []),
      ];
      map.apply({ revision: view.revision, changes }, people.admin);
    } catch { /* refused: the map stays */ }
    const ranked = both(() => map.view());
    const orchestrators = ranked.bots.filter(({ botType }) => botType === "orchestrator").map(({ id }) => id);
    if (orchestrators.length) {
      try { map.apply({ revision: ranked.revision, changes: [{ kind: "orderOrchestrators", botIds: [...orchestrators].reverse() }] }, people.admin); } catch { /* refused */ }
      const stale = rng.pick(orchestrators);
      try { platform.registry.setState(stale, rng.pick(["disabled", "archived"] as const), people.admin); } catch { /* never published */ }
      both(() => map.view());
    }
    if (rng.chance(0.3)) {
      for (const id of botIds) { try { platform.registry.rollback(id, 1, people.admin); } catch { /* no such version */ } }
      both(() => map.view());
    }
  } finally {
    platform.close();
  }
}

/** Text whose UTF-16 order is not its code points' order: a character past U+FFFF sorts before U+E000 to U+FFFF. */
const UNITS = ["\uff21", "\ue000", "\ufffd", "\u{1F600}", "\u{10000}", "\u{1D400}", "a", "A", "\u00e9", "10", "2"];

/** An Access Map over sources that answer anything: members, audiences and people sorted by UTF-16 units, stale and
 * unknown orchestrator ranks, integer-like layout keys, bots with no publication, groups gone from audiences. */
function runMap(seed: number) {
  const rng = random(seed);
  const text = () => Array.from({ length: rng.int(3) + 1 }, () => rng.pick(UNITS)).join("");
  const teamIds = Array.from({ length: rng.int(4) + 1 }, (_, index) => `team_${index}${text()}`);
  const teams = teamIds.filter(() => rng.chance(0.8)).map((id) => ({ id, name: rng.pick(NAMES), members: Array.from({ length: rng.int(5) }, () => `${text()}@x.test`), description: "", color: null }));
  const ids = rng.shuffled(IDS).slice(0, rng.int(6) + 2);
  const configs = new Map(ids.filter(() => rng.chance(0.8)).map((id) => {
    const value = defaultCapabilityConfig(rng.pick(BOT_TYPES));
    value.access = { everyone: rng.chance(0.2), teams: rng.some([...teamIds, "team_gone"], 4), people: Array.from({ length: rng.int(4) }, () => `${text()}@x.test`) };
    value.capabilities.delegation = { enabled: rng.chance(0.5), agentIds: rng.some(ids, 3), ...(rng.chance(0.5) ? { scope: rng.pick(["listed", "accessible"] as const) } : {}) };
    return [id, value] as const;
  }));
  const ranked = rng.shuffled([...ids, "gone", "never"]).slice(0, rng.int(ids.length + 2));
  const layout = rng.some(["everyone", "people", "10", "2", "0", `team:${teamIds[0]}`, "person:a@x.test"], 5).map((node_key) => ({ node_key, x: rng.pick([0, 1.5, -2, 1e21, 123456.789]), y: rng.int(100) }));
  const publications = new Map(ids.filter((id) => configs.has(id) || rng.chance(0.2)).map((id) => [id, { version: rng.int(5) + 1, state: rng.pick(["active", "disabled", "archived"]) }]));
  const drafts = new Set(ids.filter(() => rng.chance(0.3)));
  const bots = ids.map((id) => ({ id, name: rng.pick(NAMES), description: rng.pick(NAMES), soul: "never shown" }));
  const people = Array.from({ length: rng.int(5) }, () => ({ email: `${text()}@x.test`, name: rng.pick(NAMES), role: rng.pick(["owner", "admin", "member"]) }));
  const map = createAccessMap({
    platform: { workspaceId: "ws_map", all: (sql: string) => (sql.includes("access_map_orchestrators") ? ranked.map((bot_id) => ({ bot_id })) : layout) } as never,
    audit: {} as never,
    teams: { list: () => teams.map((team) => ({ ...team, members: [...team.members] })) } as never,
    registry: {
      publication: (id: string) => publications.get(id) ?? null,
      published: (id: string) => { const config = configs.get(id); return config ? { botId: id, version: 1, state: "active", config } : null; },
      draft: (id: string) => (drafts.has(id) ? { config: {} } : null),
    } as never,
    directory: { bots: () => bots, people: () => people as never },
  });
  both(() => map.view());
}

const EQUIVALENT_KEYS = ["a\u0328\u0301", "a\u0301\u0328", "A\u0323\u030a", "\u00c5\u0323"];

function value(rng: ReturnType<typeof random>, depth: number): unknown {
  const kind = rng.int(depth > 3 ? 4 : 7);
  if (kind === 0) return rng.pick([true, false, null]);
  if (kind === 1) return rng.pick([0, -0, 1, 5, 2.5, -7.25, 1e21, 1e-7, 123456789012345680000, 0.1 + 0.2, 2 ** 53, 2 ** 53 + 2, -1e300, 4294967295]);
  if (kind === 2 || kind === 3) return rng.pick([...NAMES, ...EMAILS]);
  if (kind === 4) return Array.from({ length: rng.int(4) }, () => value(rng, depth + 1));
  const keys = rng.some([...NAMES, ...IDS, "0", "1", "01", "4294967294", "4294967295", "-1", "1.5", "a_x", "a-x", "a0", "A1", "ab", "10", "2", "B", "b", "\u00e9", "e\u0301"], 8);
  const out: Record<string, unknown> = {};
  // Canonically equivalent keys, not in canonical order, and in the order their raw marks would sort the other way.
  if (rng.chance(0.1)) for (const key of EQUIVALENT_KEYS) out[key] = value(rng, depth + 1);
  for (const key of keys) out[key] = value(rng, depth + 1);
  return out;
}

function discovery(rng: ReturnType<typeof random>, objects: number, columns: () => number): DiscoveredObject[] {
  return Array.from({ length: objects }, (): DiscoveredObject => ({
    name: rng.pick(OBJECTS) + (rng.chance(0.5) ? String(rng.int(50)) : ""), type: rng.pick(["view", "table"]),
    ...(rng.chance(0.3) ? { description: "a description the fingerprint never reads" } : {}),
    columns: Array.from({ length: columns() }, () => {
      const type = rng.pick(["int", "NVARCHAR", "decimal", "Date", "datetime2", "time", "BIT", "ǅtype"]);
      return {
        name: `${rng.pick(NAMES)}${rng.int(30)}`, type,
        ...(rng.chance(0.7) ? { nullable: rng.chance(0.5) } : {}),
        ...(type === "decimal" ? { precision: rng.pick([10, 18, 38]), ...(rng.chance(0.8) ? { scale: rng.pick([0, 2, 4]) } : {}) } : {}),
        ...(type === "time" && rng.chance(0.5) ? { precision: 7 } : {}),
        ...(type === "NVARCHAR" ? { maxLength: rng.pick([null, -1, 50, 4000]) } : {}),
        ...(rng.chance(0.2) ? { description: "never read" } : {}),
      };
    }),
  }));
}

const started = Date.now();
setShadowHook(hook);
for (let index = 0; index < request.synthetic; index += 1) runSynthetic(request.seed * 100_003 + index);
for (let index = 0; index < request.platforms; index += 1) runPlatform(request.seed * 7_919 + index);
for (let index = 0; index < (request.maps ?? 0); index += 1) runMap(request.seed * 104_729 + index);
const canonicalCases: Array<[unknown, string, string]> = [];
{
  const rng = random(request.seed ^ 0x5eed);
  for (let index = 0; index < request.canonical; index += 1) {
    const item = value(rng, 0);
    const text = canonical(item);
    canonicalCases.push([JSON.parse(JSON.stringify(item ?? null)), text, createHash("sha256").update(text).digest("hex")]);
  }
}
{
  const rng = random(request.seed ^ 0xc0f1);
  const refs = { spaces: ["space_1", "a_x"], sets: ["ms_1", "A1"], connectors: ["conn_1"], tools: ["tool_1"], bots: IDS.slice(0, 6), teams: ["team_a", "a-x"] };
  for (let index = 0; index < request.configs; index += 1) {
    const parsed = capabilityConfigSchema.safeParse(config(rng, refs));
    if (parsed.success) both(() => configHash(parsed.data));
  }
}
{
  const rng = random(request.seed ^ 0xd15c);
  for (let index = 0; index < request.discoveries; index += 1) { const objects = discovery(rng, rng.int(6) + 1, () => rng.int(8)); both(() => fingerprint(objects)); }
  if (request.wide) { const objects = discovery(rng, 40, () => request.wide! / 40); both(() => fingerprint(objects)); }
}
setShadowHook(null);
process.stdout.write(JSON.stringify({
  shown, skipped, canonical: canonicalCases, seconds: (Date.now() - started) / 1000,
  versions: { icu: process.versions.icu, unicode: process.versions.unicode, locale: new Intl.Collator().resolvedOptions().locale },
}));
