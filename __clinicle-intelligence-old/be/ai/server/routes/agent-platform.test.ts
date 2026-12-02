import type { IncomingMessage, ServerResponse } from "node:http";
import { describe, expect, it, vi } from "vitest";

import { defaultCapabilityConfig } from "../../shared/agent-platform.ts";
import { platformFixture } from "../agent-platform/platform.testkit.ts";
import type { Principal } from "../agent-platform/principal.ts";
import type { RequestAuth } from "../request-auth.ts";
import { createAgentPlatformRoutes } from "./agent-platform.ts";
import { PASS } from "./table.ts";

const session = (scopes: Array<"admin" | "client">, email: string): RequestAuth => ({
  kind: "session", via: "cookie", scopes,
  session: { id: `s-${email}`, tokenHash: "x".repeat(64), label: email, scopes, createdAt: 0, lastSeenAt: 0, expiresAt: Date.now() + 60_000, email },
});

function harness() {
  const fixture = platformFixture();
  const principalOf = (auth: RequestAuth): Principal => auth.kind === "session"
    ? { workspaceId: fixture.workspaceId, kind: "person", id: `p_${auth.session.email}`, email: auth.session.email ?? null, admin: auth.scopes.includes("admin") }
    : { ...fixture.people.owner, platformOwner: true };
  const routes = createAgentPlatformRoutes({
    platform: fixture.platform, principalOf,
    bots: () => [...fixture.bots.values()], people: () => [], libraries: () => [], currentAudience: () => ({ everyone: true, people: [] }),
  });
  async function request(auth: RequestAuth, method: string, path: string, body?: unknown) {
    let status = 0;
    let answer: unknown;
    const res = { setHeader() {}, headersSent: false, writableEnded: false } as unknown as ServerResponse;
    const out = await routes({
      req: {} as IncomingMessage, res, url: new URL(`http://127.0.0.1${path}`), path, method, auth,
      json: ((_res: ServerResponse, code: number, value: unknown) => { status = code; answer = value; }) as never,
      readBody: (async () => body) as never,
    });
    return { status, answer: answer as Record<string, unknown>, passed: out === PASS };
  }
  return { fixture, request };
}

describe("the agent platform routes", () => {
  it("lists granted SQL agents and withholds diagnostics and results after revocation", async () => {
    const { fixture, request } = harness();
    const { platform, people } = fixture;
    const { connector, mapping } = fixture.sqlSetup();
    const team = platform.teams.save({ name: "Readers", members: ["bob@clinic.test", "admin@clinic.test"] }, people.admin);
    fixture.publish("reporter", (config) => {
      config.access.teams = [team.id];
      config.capabilities.sqlKnowledge.mappingSetIds = [mapping.id];
      Object.assign(config.capabilities.sqlExecution, { connectorId: connector.id, mappingSetIds: [mapping.id], allowedObjects: ["dbo.vw_DeliveryDaily"] });
    }, "analytics");
    const reader = session(["client"], "bob@clinic.test");
    const outsider = session(["client"], "alice@clinic.test");
    const admin = session(["client", "admin"], "admin@clinic.test");
    const path = "/api/agent-platform";
    const list = `${path}/me/sql-agents`;
    expect((await request(reader, "GET", list)).answer).toEqual({ agents: [{ id: "reporter", name: "reporter", description: "reporter bot" }] });
    expect((await request(outsider, "GET", list)).answer).toEqual({ agents: [] });

    const ask = vi.spyOn(platform.analytics, "ask");
    const outcome = {
      status: "answered" as const, value: 4, text: "Messages: 4", sql: "SELECT 4",
      provenance: { queryId: "q", mappingSetId: mapping.id, semanticVersion: mapping.version, botVersion: 1,
        planner: "deterministic", timeRange: null, executedAt: 0, rows: 1, durationMs: 1 },
    };
    ask.mockResolvedValue(outcome);
    const body = { botId: "reporter", question: "How many messages?", conversationId: "demo" };
    const askPath = `${path}/analytics/ask`;
    const reply = (await request(reader, "POST", askPath, body)).answer;
    expect(reply).toMatchObject({ status: "answered", value: 4, sourceName: "Delivery" });
    expect(reply).not.toHaveProperty("sql");
    expect(reply).not.toHaveProperty("provenance");
    expect((await request(admin, "POST", askPath, body)).answer).toMatchObject({ sql: "SELECT 4" });
    ask.mockImplementationOnce(async () => {
      platform.teams.save({ name: team.name, members: ["admin@clinic.test"] }, people.admin, team.id);
      return outcome;
    });
    expect((await request(reader, "POST", askPath, body)).status).toBe(403);
    expect((await request(reader, "GET", list)).answer).toEqual({ agents: [] });
  });

  it("lists a hybrid bot with live SQL as a SQL agent too, and not a bot without SQL (V2)", async () => {
    const { fixture, request } = harness();
    const { platform, people } = fixture;
    const { connector, mapping } = fixture.sqlSetup();
    const team = platform.teams.save({ name: "Readers", members: ["bob@clinic.test"] }, people.admin);
    fixture.publish("mixed", (config) => {
      config.access.teams = [team.id];
      config.capabilities.rag.enabled = false;
      config.capabilities.taskExecution.enabled = false;
      config.capabilities.delegation.enabled = false;
      config.capabilities.sqlKnowledge.mappingSetIds = [mapping.id];
      Object.assign(config.capabilities.sqlExecution, { enabled: true, connectorId: connector.id, mappingSetIds: [mapping.id], allowedObjects: ["dbo.vw_DeliveryDaily"] });
    }, "hybrid");
    fixture.publish("plain", (config) => { config.access.teams = [team.id]; }, "custom");
    const reader = session(["client"], "bob@clinic.test");
    expect((await request(reader, "GET", "/api/agent-platform/me/sql-agents")).answer).toEqual({ agents: [{ id: "mixed", name: "mixed", description: "mixed bot" }] });
  });

  it("lets only the platform owner set publishing policy and enforces it against stale drafts and rollback", async () => {
    const { fixture, request } = harness();
    fixture.addBot("clinic");
    const owner: RequestAuth = { kind: "loopback", scopes: ["admin", "client"] };
    const admin = session(["admin", "client"], "admin@clinic.test");
    const member = session(["client"], "member@clinic.test");
    const path = "/api/agent-platform";
    const bot = `${path}/bots/clinic`;
    const config = defaultCapabilityConfig("custom");
    expect((await request(admin, "PUT", `${bot}/draft`, { config })).status).toBe(200);
    expect((await request(admin, "POST", `${bot}/publish`, {})).status).toBe(200);
    expect((await request(admin, "PUT", `${bot}/draft`, { config })).status).toBe(200);

    const settings = { revision: 0, modes: { conversationMemory: "review", sqlExecution: "hidden" } };
    expect((await request(member, "GET", `${path}/builder-policy`)).status).toBe(403);
    expect((await request(admin, "PUT", `${path}/builder-policy`, settings)).status).toBe(403);
    expect(await request(owner, "PUT", `${path}/builder-policy`, settings))
      .toMatchObject({ status: 200, answer: { revision: 1, modes: settings.modes, canManage: true } });
    expect((await request(owner, "PUT", `${path}/builder-policy`, settings)).status).toBe(409);
    expect((await request(admin, "GET", `${path}/builder-policy`)).answer).toMatchObject({ canManage: false, revision: 1 });
    const types = (await request(admin, "GET", `${path}/capability-types`)).answer;
    expect(types.defaults).toMatchObject({ custom: { capabilities: { conversationMemory: { enabled: false } } } });
    expect(types.types).not.toEqual(expect.arrayContaining([expect.objectContaining({ key: "sqlExecution" })]));
    expect(types.types).toEqual(expect.arrayContaining([expect.objectContaining({ key: "conversationMemory" })]));
    expect((await request(admin, "POST", `${bot}/validate`, {})).answer.draft)
      .toMatchObject({ issues: expect.arrayContaining([expect.objectContaining({ path: "capabilities.conversationMemory" })]) });
    expect((await request(admin, "POST", `${bot}/publish`, {})).status).toBe(422);
    expect(fixture.platform.registry.published("clinic")?.version).toBe(1);
    expect((await request(admin, "DELETE", `${bot}/draft`)).status).toBe(200);
    expect((await request(admin, "POST", `${bot}/rollback`, { version: 1 })).status).toBe(422);
    expect(fixture.platform.registry.draft("clinic")).toBeNull();
    expect((await request(admin, "POST", `${bot}/state`, { state: "disabled" })).status).toBe(200);
    expect((await request(admin, "POST", `${bot}/state`, { state: "active" })).status).toBe(422);
    expect((await request(owner, "POST", `${bot}/state`, { state: "active" })).status).toBe(200);
  });

  it("refuses a member session that tries to change, publish or simulate a bot, and changes nothing", async () => {
    const { fixture, request } = harness();
    fixture.addBot("doc-bot");
    const member = session(["client"], "bob@clinic.test");
    const config = defaultCapabilityConfig("document");
    for (const [method, path, body] of [
      ["PUT", "/api/agent-platform/bots/doc-bot/draft", { config }],
      ["POST", "/api/agent-platform/bots/doc-bot/publish", {}],
      ["POST", "/api/agent-platform/bots/doc-bot/state", { state: "disabled" }],
      ["POST", "/api/agent-platform/knowledge-spaces", {}],
      ["POST", "/api/agent-platform/sql/connectors", {}],
      ["GET", "/api/agent-platform/overview", undefined],
      ["GET", "/api/agent-platform/audit", undefined],
    ] as const) {
      const answer = await request(member, method, path, body);
      expect(answer.status, `${method} ${path}`).toBe(403);
    }
    expect(fixture.platform.registry.draft("doc-bot")).toBeNull();
    expect(fixture.platform.audit.list({ action: "api.refused" }).length).toBe(7);
  });

  it("lets an administrator save, validate and publish, and returns validation issues on refusal", async () => {
    const { fixture, request } = harness();
    fixture.addBot("doc-bot");
    const admin = session(["admin", "client"], "admin@clinic.test");
    const config = defaultCapabilityConfig("document");
    expect((await request(admin, "PUT", "/api/agent-platform/bots/doc-bot/draft", { config })).status).toBe(200);
    const refused = await request(admin, "POST", "/api/agent-platform/bots/doc-bot/publish", {});
    expect(refused.status).toBe(422);
    expect(refused.answer.issues).toEqual(expect.arrayContaining([expect.objectContaining({ path: "capabilities.rag.knowledgeSpaceIds", level: "error" })]));
    const tampered = await request(admin, "PUT", "/api/agent-platform/bots/doc-bot/draft", { config: { ...config, capabilities: { ...config.capabilities, sqlExecution: { ...config.capabilities.sqlExecution, access: "read_write" } } } });
    expect(tampered.status).toBe(400);
  });

  it("refuses an editor's save or publish based on a version the Access Map has since replaced", async () => {
    const { fixture, request } = harness();
    const published = fixture.publish("dosage", (config) => { config.access.people = ["bob@clinic.test"]; });
    const admin = session(["admin", "client"], "admin@clinic.test");
    const opened = (await request(admin, "GET", "/api/agent-platform/bots/dosage")).answer as { publishedVersion: number };
    expect(opened.publishedVersion).toBe(1);
    fixture.platform.registry.publishAccess("dosage", { everyone: false, teams: [], people: [] }, fixture.people.admin);
    const stale = { config: published.config, baseVersion: opened.publishedVersion };
    expect(await request(admin, "PUT", "/api/agent-platform/bots/dosage/draft", stale)).toMatchObject({ status: 409, answer: { error: expect.stringContaining("changed since you opened it") } });
    expect((await request(admin, "POST", "/api/agent-platform/bots/dosage/publish", { baseVersion: opened.publishedVersion })).status).toBe(409);
    expect(fixture.platform.registry.draft("dosage")).toBeNull();
    expect(fixture.platform.registry.published("dosage")?.config.access.people).toEqual([]);
    expect((await request(admin, "PUT", "/api/agent-platform/bots/dosage/draft", { config: published.config, baseVersion: 2 })).status).toBe(200);
    expect((await request(admin, "POST", "/api/agent-platform/bots/dosage/publish", { baseVersion: 1 })).status).toBe(409);
    fixture.addBot("fresh");
    expect((await request(admin, "PUT", "/api/agent-platform/bots/fresh/draft", { config: published.config, baseVersion: null })).status).toBe(200);
    expect((await request(admin, "PUT", "/api/agent-platform/bots/dosage/draft", { config: published.config })).status).toBe(200);
  });

  it("removes a group archived from the Teams tab from every bot that names it", async () => {
    const { fixture, request } = harness();
    const admin = session(["admin", "client"], "admin@clinic.test");
    const team = fixture.platform.teams.save({ name: "Night shift", members: ["bob@clinic.test"] }, fixture.people.admin);
    fixture.publish("dosage", (config) => { config.access.teams = [team.id]; });
    fixture.platform.registry.saveDraft("dosage", { ...fixture.platform.registry.published("dosage")!.config }, fixture.people.admin);
    expect((await request(admin, "DELETE", `/api/agent-platform/teams/${team.id}`)).status).toBe(200);
    expect(fixture.platform.teams.get(team.id)).toBeNull();
    expect(fixture.platform.registry.published("dosage")?.config.access.teams).toEqual([]);
    expect(fixture.platform.registry.draft("dosage")?.config.access.teams).toEqual([]);
  });

  it("answers a member's own memory and access, and leaves other paths alone", async () => {
    const { fixture, request } = harness();
    fixture.publish("doc-bot", (config) => { config.access.people = ["bob@clinic.test"]; });
    const member = session(["client"], "bob@clinic.test");
    expect((await request(member, "GET", "/api/agent-platform/me/memory")).answer).toEqual({ records: [] });
    expect((await request(member, "GET", "/api/agent-platform/me/access/doc-bot")).answer).toMatchObject({ invoke: { allowed: true } });
    expect((await request(member, "GET", "/api/bots")).passed).toBe(true);
  });
});
