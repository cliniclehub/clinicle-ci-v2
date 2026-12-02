import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { defaultCapabilityConfig, type AccessTeam, type BotCapabilityConfig } from "../../shared/agent-platform.ts";
import { addHeldSecretScrubber } from "../../shared/redact.ts";
import { createShadow } from "../python-app/shadow.ts";
import { setShadowHook, shadowed, type HeldCheck, type ShadowHook } from "../shadow-hook.ts";
import { createAccessMap } from "./access-map.ts";
import { fingerprint } from "./analytics/discovery.ts";
import { createAuthorizer, type AuthorizationSources } from "./authorization.ts";
import { HELD_CHECK_MS, HELD_CHECK_WINDOW_MS, whenHeld, type SourceCall } from "./grants-shadow.ts";
import { platformFixture } from "./platform.testkit.ts";
import type { Principal } from "./principal.ts";
import { configHash } from "./registry.ts";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  setShadowHook(null);
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

interface Shown { input: Record<string, unknown> & { calls?: SourceCall[] }; output: unknown; held: ReturnType<HeldCheck> | null }

/** A hook that keeps what it is shown, as JSON carries it, and asks the library's held check of that copy. */
function recording(options: { room?: boolean; throws?: boolean } = {}) {
  const shown: Shown[] = [];
  const skipped: string[] = [];
  const hook: ShadowHook = Object.assign((_library: string, input: unknown, output: unknown, held?: HeldCheck) => {
    if (options.throws) throw new Error("the shadow broke");
    const sent = JSON.parse(JSON.stringify({ input, output })) as Shown;
    shown.push({ ...sent, held: held ? held(sent.input) : null });
  }, { wants: (library: string) => library === "grants", room: () => options.room ?? true, skipped: (_library: string, reason = "held") => { skipped.push(reason); } });
  setShadowHook(hook);
  return { shown, skipped };
}

/** Holds `value` as a secret for the rest of the test. */
const holding = (value: string) => cleanups.push(addHeldSecretScrubber((text) => text.replaceAll(value, "[held]"), () => ({ generation: 1, holds: true, forms: [value] })));

const answerOf = (shown: Shown, source: string, ...args: unknown[]) =>
  shown.input.calls!.find((call) => call.source === source && JSON.stringify(call.args) === JSON.stringify(args))!.answer;

const ws = "ws_test";
const alice: Principal = { workspaceId: ws, kind: "person", id: "p_alice", email: "alice@clinic.test", admin: true, platformOwner: true, organizationOwner: true };
const EVERYONE = { everyone: true, teams: [], people: [] };
/** Text no computation reads: none of it may cross. */
const UNREAD = ["never-read", "sql.clinic.test", "reader", "with the data owner", "admin@clinic.test", "Private notes", "Operations", "Messaging", "hooks.clinic.test"];

function sources(overrides: Partial<AuthorizationSources> = {}) {
  const asked: string[] = [];
  const config = defaultCapabilityConfig("analytics");
  config.access = { everyone: false, teams: ["team_ops"], people: [] };
  config.capabilities.sqlExecution = { ...config.capabilities.sqlExecution, enabled: true, connectorId: "conn_1", mappingSetIds: ["ms_1"], allowedObjects: ["[DBO].[SecretView]", "dbo.Daily"] };
  config.capabilities.delegation = { enabled: true, agentIds: [], scope: "accessible" };
  config.capabilities.rag = { ...config.capabilities.rag, enabled: true, knowledgeSpaceIds: ["ks_1"] };
  config.capabilities.taskExecution = { enabled: true, toolIds: ["tool_1"] };
  const other = defaultCapabilityConfig("document");
  other.access.everyone = true;
  other.capabilities.sqlExecution = { ...other.capabilities.sqlExecution, connectorId: "conn_never-read", allowedObjects: ["dbo.never-read"] };
  other.capabilities.longTermMemory.collections = ["never-read"];
  const configs = new Map<string, BotCapabilityConfig>([["bot_1", config], ["bot_2", other], ["bot_3", other]]);
  const teams: AccessTeam[] = [
    { id: "team_ops", name: "Operations", members: ["never-read@clinic.test", "alice@clinic.test"], description: "Private notes", color: null },
    { id: "team_hr", name: "HR", members: ["never-read@clinic.test"], description: "", color: null },
  ];
  const source: AuthorizationSources = {
    workspaceId: ws,
    published: (botId) => { asked.push(`published ${botId}`); const found = configs.get(botId); return found ? { botId, version: 1, state: "active", config: found } : null; },
    configuredBots: () => { asked.push("configuredBots"); return [...configs.keys()]; },
    pinned: (botId) => configs.get(botId) ?? null,
    botName: (botId) => { asked.push(`botName ${botId}`); return { bot_1: "Reports", bot_2: "a-x", bot_3: "a_x" }[botId] ?? null; },
    teams: () => { asked.push("teams"); return teams.map((team) => ({ ...team })); },
    space: (id) => ({ id, name: "Policies", description: "never-read", classification: "internal", archived: false, audience: EVERYONE,
      sources: [{ libraryBotId: "never-read", documentIds: ["never-read"] }], documentCount: 1, passageCount: 2 }) as never,
    approvedMappingSet: (id) => ({
      id, version: 3, connectorId: "conn_1", name: "Delivery", status: "approved", schemaHash: "h", approvedBy: "admin@clinic.test", approvedAt: 1,
      audience: EVERYONE, history: [{ action: "approve", actor: "admin@clinic.test", note: "with the data owner", at: 1, version: 3 }],
      definition: { domain: "Messaging", objects: [{ name: "dbo.secretview", description: "never-read", columns: [{ name: "never-read", description: "" }] }], definitions: [], templates: [] },
    }) as never,
    connector: (id) => ({ id, name: "Reporting", host: "sql.clinic.test", port: 1433, database: "Reporting", username: "reader", hasCredential: true, encrypt: true,
      trustServerCertificate: false, maxRows: 200, timeoutMs: 15_000, disabled: false, tier: "general" }) as never,
    tool: (id) => ({ id, name: "Follow up", description: "never-read", kind: "webhook", url: "https://hooks.clinic.test/never-read", hasSigningSecret: true, disabled: false }) as never,
    ...overrides,
  };
  return { source, asked, config, other };
}

describe("the grants shadow", () => {
  it("decides as without the shadow, and shows each read once, in order", () => {
    const plain = createAuthorizer(sources().source).evaluate(alice, "bot_1");
    const { shown, skipped } = recording();
    const { source, asked } = sources();
    const decided = createAuthorizer(source).evaluate(alice, "bot_1");
    expect(decided).toEqual(plain);
    expect(skipped).toEqual([]);
    expect(shown).toHaveLength(1);
    const { input, output } = shown[0]!;
    expect(output).toEqual(JSON.parse(JSON.stringify(plain)));
    expect(input).toMatchObject({ kind: "evaluate", botId: "bot_1", workspaceId: ws, usable: false, ownOnly: false });
    expect(input.calls!.map(({ source: name, args }) => `${name} ${args.join(",")}`.trim())).toEqual([
      "published bot_1", "teams", "space ks_1", "approvedMappingSet ms_1", "connector conn_1", "tool tool_1", "configuredBots", "published bot_2",
      "published bot_3", "botName bot_3", "botName bot_2",
    ]);
    expect(asked.filter((read) => read === "teams").length).toBeGreaterThan(1);
    expect((output as { view: { delegates: Array<{ name: string }> } }).view.delegates.map(({ name }) => name)).toEqual(["a_x", "a-x"]);
  });

  it("shows of each read only what the authorizer reads", () => {
    const { shown } = recording();
    const { source, config } = sources();
    createAuthorizer(source).evaluate(alice, "bot_1");
    const [decision] = shown;
    expect(decision!.input.principal).toEqual({ workspaceId: ws, kind: "person", id: "p_alice", email: "alice@clinic.test" });
    expect(answerOf(decision!, "published", "bot_1")).toEqual({ version: 1, config: JSON.parse(JSON.stringify(config)) });
    const brief = { version: 1, config: { botType: "document", access: EVERYONE, capabilities: { rag: { enabled: true } } } };
    expect(answerOf(decision!, "published", "bot_2")).toEqual(brief);
    expect(answerOf(decision!, "published", "bot_3")).toEqual(brief);
    expect(answerOf(decision!, "teams")).toEqual([{ id: "team_ops", members: ["alice@clinic.test"] }, { id: "team_hr", members: [] }]);
    expect(answerOf(decision!, "space", "ks_1")).toEqual({ name: "Policies", archived: false, audience: EVERYONE });
    expect(answerOf(decision!, "approvedMappingSet", "ms_1")).toEqual({ name: "Delivery", connectorId: "conn_1", audience: EVERYONE, definition: { objects: [{ name: "dbo.secretview" }] } });
    expect(answerOf(decision!, "connector", "conn_1")).toEqual({ disabled: false, hasCredential: true });
    expect(answerOf(decision!, "tool", "tool_1")).toEqual({ name: "Follow up", disabled: false });
    expect(answerOf(decision!, "configuredBots")).toEqual(["bot_1", "bot_2", "bot_3"]);
    expect(answerOf(decision!, "botName", "bot_2")).toBe("a-x");
    for (const text of UNREAD) expect(JSON.stringify(decision!.input)).not.toContain(text);
  });

  it("shows a pinned decision's and invokable's publications without their configuration's settings", () => {
    const { shown } = recording();
    const { source, config, other } = sources();
    const authorizer = createAuthorizer(source);
    authorizer.evaluate(alice, "bot_2", 1);
    expect(authorizer.invokable(alice, "bot_2")).toBe(true);
    const brief = { version: 1, config: { botType: "document", access: EVERYONE, capabilities: { rag: { enabled: true } } } };
    expect(answerOf(shown[0]!, "pinned", "bot_2", 1)).toEqual(JSON.parse(JSON.stringify(other)));
    expect(answerOf(shown[0]!, "published", "bot_2")).toEqual(brief);
    expect(shown[1]!.input).toMatchObject({ kind: "invokable", botId: "bot_2" });
    expect(answerOf(shown[1]!, "published", "bot_2")).toEqual(brief);
    authorizer.invokable(alice, "bot_1");
    expect(JSON.stringify(shown[2]!.input)).not.toContain(config.capabilities.sqlExecution.allowedObjects[0]!);
  });

  it("shows invokable, the host rule and the shared-clinic rule as they answered", () => {
    const { shown } = recording();
    const { source } = sources({ usable: (_principal, botId) => botId !== "bot_2", ownOnly: () => true });
    const authorizer = createAuthorizer(source);
    expect(authorizer.invokable(alice, "bot_2")).toBe(false);
    authorizer.evaluate(alice, "bot_1");
    expect(shown[0]!.input).toMatchObject({ kind: "invokable", usable: true, ownOnly: true });
    expect(shown[0]!.input.calls!.map(({ source: name, args, answer }) => [name, args, name === "usable" ? answer : undefined]))
      .toEqual([["published", ["bot_2"], undefined], ["teams", [], undefined], ["usable", ["bot_2"], false]]);
    expect(shown[1]!.input.calls!.some(({ source: name, answer }) => name === "ownOnly" && answer === true)).toBe(true);
  });

  it("shows a clinic role's grant as it answered, asked only where the audience leaves the person out (SPEC-P34 P4 §4 test 10)", () => {
    const { shown } = recording();
    const { source } = sources({ granted: (_principal, kind, id) => kind === "knowledge-space" && id === "ks_1" });
    const space = source.space;
    source.space = (id) => ({ ...space(id)!, audience: { everyone: false, teams: [], people: [] } });
    const decided = createAuthorizer(source).evaluate(alice, "bot_1");
    expect(decided.view.knowledgeSpaces.map(({ decision }) => decision)).toEqual([{ allowed: true }]);
    expect(shown[0]!.input).toMatchObject({ granted: true, denied: false });
    expect(shown[0]!.input.calls!.filter(({ source: name }) => name === "granted").map(({ args, answer }) => [args, answer])).toEqual([[["knowledge-space", "ks_1"], true]]);
  });

  it("changes no answer when the hook throws, and reads as without the shadow when there is no room", () => {
    const plain = sources();
    const answer = createAuthorizer(plain.source).evaluate(alice, "bot_1");
    recording({ throws: true });
    expect(createAuthorizer(sources().source).evaluate(alice, "bot_1")).toEqual(answer);
    const { shown } = recording({ room: false });
    const roomless = sources();
    expect(createAuthorizer(roomless.source).evaluate(alice, "bot_1")).toEqual(answer);
    expect(roomless.asked).toEqual(plain.asked);
    expect(shown).toEqual([]);
  });

  it("does not show a source that answered one question two ways, a failing source, or a pinned version JSON cannot carry", () => {
    const { shown, skipped } = recording();
    const failing = sources({ connector: () => { throw new Error("the store is closed"); } }).source;
    expect(() => createAuthorizer(failing).evaluate(alice, "bot_1")).toThrow("the store is closed");
    let flip = false;
    const fickle = sources({ botName: (botId) => { flip = !flip; return flip ? `${botId} one` : `${botId} two`; } }).source;
    expect(createAuthorizer(fickle).evaluate(alice, "bot_1").view.delegates.length).toBe(2);
    let first = true;
    const appearing = sources({ space: (id) => { const answer = first ? null : { id, name: "Late", archived: false, audience: EVERYONE } as never; first = false; return answer; } });
    const config = appearing.config;
    config.capabilities.rag.knowledgeSpaceIds = ["ks_1", "ks_1"];
    createAuthorizer(appearing.source).evaluate(alice, "bot_1");
    expect(skipped).toEqual(["call-failed", "held", "held"]);
    expect(shown).toEqual([]);
    for (const pinned of [Number.NaN, Number.POSITIVE_INFINITY]) {
      setShadowHook(null);
      const expected = createAuthorizer(sources().source).evaluate(alice, "bot_1", pinned);
      const shadowed = recording();
      expect(createAuthorizer(sources().source).evaluate(alice, "bot_1", pinned)).toEqual(expected);
      expect([shadowed.skipped, shadowed.shown]).toEqual([["held"], []]);
    }
  });

  it("refuses a decision the port could fold into a held secret, each fold alone, and checks nothing while none is held", () => {
    const { shown } = recording();
    createAuthorizer(sources().source).evaluate(alice, "bot_1");
    expect(shown.at(-1)!.held).toBe(false);
    const mappingObjectOnly = sources({ approvedMappingSet: (id) => ({ id, name: "Set", connectorId: "conn_1", audience: EVERYONE, definition: { objects: [{ name: " HR . Grievances " }] } }) as never });
    holding("hr.grievances");
    createAuthorizer(mappingObjectOnly.source).evaluate(alice, "bot_1");
    expect(shown.at(-1)!.held).toBe(true);
    expect(JSON.stringify(shown.at(-1)!.input)).not.toContain("hr.grievances");
    cleanups.pop()!();
    holding("sales.orders");
    const pinnedOnly = sources({ approvedMappingSet: () => null });
    pinnedOnly.config.capabilities.sqlExecution.allowedObjects = ["[Sales].[Orders]"];
    pinnedOnly.source.published = (botId) => (botId === "bot_1" ? { botId, version: 2, state: "active", config: defaultCapabilityConfig("document") } : null);
    createAuthorizer(pinnedOnly.source).evaluate(alice, "bot_1", 1);
    expect(shown.at(-1)!.held).toBe(true);
    cleanups.pop()!();
    holding("user, organization");
    const scoped = sources();
    scoped.config.capabilities.longTermMemory = { ...scoped.config.capabilities.longTermMemory, enabled: true, scopes: ["user", "team", "organization"] };
    createAuthorizer(scoped.source).evaluate(alice, "bot_1");
    expect(shown.at(-1)!.held).toBe(true);
    cleanups.pop()!();
    holding("nothing shown folds to this");
    createAuthorizer(sources().source).evaluate(alice, "bot_1");
    expect(shown.at(-1)!.held).toBe(false);
  });

  it("shows configHash, fingerprint and the Access Map's view, and refuses each fold and hashed text alone when held", () => {
    const fixture = platformFixture();
    cleanups.push(() => fixture.platform.close());
    fixture.addBot("desk", "SECRET Desk");
    fixture.publish("desk", (value) => { value.access.everyone = true; });
    const map = fixture.platform.accessMap({ bots: () => [...fixture.bots.values()], people: () => [{ email: "alice@clinic.test", name: "Alice", role: "member" }] });
    const config = defaultCapabilityConfig("document");
    const objects = [{ name: "dbo.Visits", type: "view" as const, description: "never shown", columns: [{ name: "VisitDay", type: "DECIMAL", precision: 10, scale: 2, nullable: false, description: "never shown" }, { name: "Y", type: "int" }] }];
    const plain = { hash: configHash(config), print: fingerprint(objects), view: map.view() };
    const clean = recording();
    expect({ hash: configHash(config), print: fingerprint(objects), view: map.view() }).toEqual(plain);
    expect(clean.shown.map(({ input }) => input.kind)).toEqual(["configHash", "fingerprint", "accessMap"]);
    expect(clean.shown.map(({ held }) => held)).toEqual([false, false, false]);
    expect(clean.shown.map(({ output }) => output)).toEqual([plain.hash, plain.print, JSON.parse(JSON.stringify(plain.view))]);
    expect(JSON.stringify(clean.shown[1]!.input)).not.toContain("never shown");
    expect(clean.shown[2]!.input.calls!.map(({ source }) => source)).toEqual(["teams", "bots", "publication", "config", "hasDraft", "people", "ranked", "layout"]);
    const cases: Array<[string, () => unknown]> = [
      ['"connectorId":null,"enabled":false', () => configHash(config)],
      ["visitday", () => fingerprint(objects)],
      ["decimal(10,2) not null", () => fingerprint(objects)],
      ['not null"],["y"', () => fingerprint(objects)],
      ["secret desk", () => map.view()],
      ["desk\u0000desk", () => map.view()],
      ['"knowledge":', () => map.view()],
    ];
    for (const [value, run] of cases) {
      holding(value);
      const held = recording();
      run();
      expect([value, held.shown.map(({ held: refused }) => refused)]).toEqual([value, [true]]);
      cleanups.pop()!();
    }
  });

  it("refuses a fingerprint whose fold is held though JSON escapes it in the structure", () => {
    const cases: Array<[string, Parameters<typeof fingerprint>[0]]> = [
      ['sales.o"brien', [{ name: 'SALES.O"Brien', type: "view", columns: [] }]],
      ['visit"day', [{ name: "dbo.V", type: "view", columns: [{ name: 'Visit"Day', type: "int" }] }]],
      ['date\\time', [{ name: "dbo.V", type: "view", columns: [{ name: "x", type: "Date\\Time" }] }]],
    ];
    for (const [value, objects] of cases) {
      holding(value);
      const { shown } = recording();
      fingerprint(objects);
      expect([value, shown.map(({ held }) => held)]).toEqual([value, [true]]);
      cleanups.pop()!();
    }
  });

  it("shows of the Access Map's reads only what the view reads", () => {
    const { shown } = recording();
    const config = defaultCapabilityConfig("orchestrator");
    config.capabilities.sqlExecution.allowedObjects = ["dbo.never-read"];
    config.capabilities.delegation = { enabled: true, agentIds: ["b2"], scope: "listed" };
    const rows = (sql: string) => sql.includes("access_map_orchestrators") ? [{ bot_id: "gone" }, { bot_id: "b1" }] : [{ node_key: "everyone", x: 1.5, y: -2, updated_by: "never-read" }];
    const map = createAccessMap({
      platform: { workspaceId: ws, all: rows } as never, audit: {} as never,
      teams: { list: () => [{ id: "team_a", name: "A", members: ["a@x.test"], description: "", color: null }] } as never,
      registry: { publication: () => ({ version: 3, state: "active" }), published: () => ({ botId: "b1", version: 3, state: "active", config }), draft: () => ({ config }) } as never,
      directory: {
        bots: () => [{ id: "b1", name: "Front", description: "Desk", soul: "never-read", approvals: ["never-read"], cursor: "never-read" }],
        people: () => [{ email: "a@x.test", name: "A", role: "member" }],
      },
    });
    map.view();
    const view = shown[0]!;
    expect(answerOf(view, "bots")).toEqual([{ id: "b1", name: "Front", description: "Desk" }]);
    expect(answerOf(view, "publication", "b1")).toEqual({ version: 3, state: "active" });
    expect(answerOf(view, "config", "b1")).toEqual({ botType: "orchestrator", access: config.access, capabilities: { rag: { enabled: false }, delegation: config.capabilities.delegation } });
    expect(answerOf(view, "hasDraft", "b1")).toBe(true);
    expect(answerOf(view, "ranked")).toEqual(["gone", "b1"]);
    expect(answerOf(view, "layout")).toEqual([{ node_key: "everyone", x: 1.5, y: -2 }]);
    expect(JSON.stringify(view.input)).not.toContain("never-read");
    expect((view.output as { orchestratorOrder: string[] }).orchestratorOrder).toEqual(["b1"]);
  });

  it("checks nothing while nothing is held, and refuses unchecked once the checks have spent their share of the loop", async () => {
    let checked = 0;
    expect(whenHeld(() => { checked += 1; return true; })({})).toBe(false);
    expect(checked).toBe(0);
    holding("nothing shown folds to this");
    const slow = whenHeld(() => {
      checked += 1;
      const until = performance.now() + HELD_CHECK_MS + 5;
      while (performance.now() < until) { /* a check as costly as the whole budget */ }
      return false;
    });
    expect(slow({})).toBe(false);
    expect(slow({})).toBe("budget");
    expect(checked).toBe(1);
    await new Promise((resolve) => setTimeout(resolve, HELD_CHECK_WINDOW_MS));
    expect(slow({})).toBe(false);
    expect(checked).toBe(2);
    await new Promise((resolve) => setTimeout(resolve, HELD_CHECK_WINDOW_MS));
  });

  it("gives a refusal for want of time its own reason, apart from a held secret, and the app client's log says so", async () => {
    holding("nothing shown folds to this");
    const found = whenHeld(() => true);
    const costly = whenHeld(() => {
      const until = performance.now() + HELD_CHECK_MS + 5;
      while (performance.now() < until) { /* a check as costly as the whole budget */ }
      return false;
    });
    const reasons: unknown[] = [];
    const seen: unknown[] = [];
    setShadowHook(Object.assign((_library: string, input: unknown) => { seen.push(input); }, { skipped: (_library: string, reason?: string) => { reasons.push(reason); } }));
    shadowed("grants", { call: 1 }, 1, found);
    shadowed("grants", { call: 2 }, 2, costly);
    shadowed("grants", { call: 3 }, 3, costly);
    expect(reasons).toEqual(["held", "budget"]);
    expect(seen).toEqual([{ call: 2 }]);

    const lines: string[] = [];
    const shadow = createShadow({
      sidecar: { status: () => "ready", socketPath: () => "/nowhere", signInternal: () => "s1.x.y", whenReady: async () => true },
      libraries: ["grants"], log: (line) => lines.push(line),
    });
    setShadowHook(shadow.hook);
    shadowed("grants", { call: 4 }, 4, costly);
    shadow.hook.skipped?.("grants", "budget");
    await shadow.settled();
    expect(shadow.counts().grants).toEqual({ compared: 0, differed: 0, dropped: 0, failed: 0, skipped: 2 });
    expect(lines).toEqual(["python-app: shadow grants not compared, unchecked as the held check's time was spent (skipped 1, dropped 0, failed 0 so far)"]);
    await new Promise((resolve) => setTimeout(resolve, HELD_CHECK_WINDOW_MS));
  });

  it("goes through the app client's gate: a held fold is counted skipped and never sent", async () => {
    const dir = mkdtempSync("/tmp/omb-grants-");
    const socketPath = join(dir, "app.sock");
    const bodies: string[] = [];
    const server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => { bodies.push(Buffer.concat(chunks).toString("utf8")); res.writeHead(200, { "content-type": "application/json" }); res.end('{"match":true,"differs":[]}'); });
    });
    await new Promise<void>((resolve) => server.listen(socketPath, () => resolve()));
    cleanups.push(() => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => { rmSync(dir, { recursive: true, force: true }); resolve(); }); }));
    const shadow = createShadow({
      sidecar: { status: () => "ready", socketPath: () => socketPath, signInternal: () => "s1.x.y", whenReady: async () => true },
      libraries: ["grants"], log: () => {},
    });
    setShadowHook(shadow.hook);
    createAuthorizer(sources().source).evaluate(alice, "bot_1");
    await shadow.settled();
    holding("dbo.secretview");
    createAuthorizer(sources({ approvedMappingSet: () => null }).source).evaluate(alice, "bot_1");
    await shadow.settled();
    expect(shadow.counts().grants).toEqual({ compared: 1, differed: 0, dropped: 0, failed: 0, skipped: 1 });
    expect(bodies).toHaveLength(1);
    for (const text of UNREAD) expect(bodies[0]).not.toContain(text);
  });
});
