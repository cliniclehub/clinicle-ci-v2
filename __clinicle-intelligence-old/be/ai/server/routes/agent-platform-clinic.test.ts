// The agent platform routes on a clinic server: an administrator reads only their own platform work in full (R2), and a
// SQL agent is listed and answers only for someone our visibility lets use the bot as well as its audience (R3).
import type { IncomingMessage, ServerResponse } from "node:http";
import { describe, expect, it, vi } from "vitest";

import { callTool, platformFixture, unscoped } from "../agent-platform/platform.testkit.ts";
import type { Principal } from "../agent-platform/principal.ts";
import type { RequestAuth } from "../request-auth.ts";
import { createAccessMapRoutes } from "./access-map.ts";
import { createAgentPlatformRoutes } from "./agent-platform.ts";
import { createSqlServerConnectionRoutes } from "./sqlserver-connections.ts";
import type { RouteHandler } from "./table.ts";

const session = (scopes: Array<"admin" | "client">, email: string): RequestAuth => ({
  kind: "session", via: "cookie", scopes,
  session: { id: `s-${email}`, tokenHash: "x".repeat(64), label: email, scopes, createdAt: 0, lastSeenAt: 0, expiresAt: Date.now() + 60_000, email },
});

function harness(options: { ownOnly?: () => boolean; usable?: (principal: Principal, botId: string) => boolean } = {}) {
  const fixture = platformFixture({ ...(options.usable ? { usable: options.usable } : {}), ...(options.ownOnly ? { ownOnly: options.ownOnly } : {}) });
  const principalOf = (auth: RequestAuth): Principal => auth.kind === "session"
    ? { workspaceId: fixture.workspaceId, kind: "person", id: `p_${auth.session.email}`, email: auth.session.email ?? null, admin: auth.scopes.includes("admin") }
    : { ...fixture.people.owner, platformOwner: true };
  const routes = createAgentPlatformRoutes({
    platform: fixture.platform, principalOf,
    bots: () => [...fixture.bots.values()], people: () => [], libraries: () => [], currentAudience: () => ({ everyone: true, people: [] }),
    ...(options.ownOnly ? { ownOnly: options.ownOnly } : {}),
  });
  async function request(auth: RequestAuth, method: string, path: string, body?: unknown) {
    let status = 0;
    let answer: unknown;
    await routes({
      req: {} as IncomingMessage, res: { setHeader() {} } as unknown as ServerResponse, url: new URL(`http://127.0.0.1${path}`), path, method, auth,
      json: ((_res: ServerResponse, code: number, value: unknown) => { status = code; answer = value; }) as never,
      readBody: (async () => body) as never,
    });
    return { status, answer: answer as Record<string, unknown> };
  }
  return { fixture, request };
}

const admin = session(["admin", "client"], "admin@clinic.test");
const alice = session(["client"], "alice@clinic.test");

describe("R2: an administrator of a shared clinic reads only their own workflow runs, action requests and asked questions", () => {
  async function work(own: () => boolean) {
    const { fixture, request } = harness({ ownOnly: own });
    const { opsSpace, ops } = fixture.knowledgeSetup();
    fixture.platform.teams.save({ name: "Operations", members: ["alice@clinic.test", "admin@clinic.test"] }, fixture.people.admin, ops.id);
    const followUp = fixture.platform.actions.saveTool({ name: "Follow-up list", kind: "follow_up" }, fixture.people.admin);
    fixture.publish("doc-bot", (config) => { config.access.everyone = true; config.capabilities.rag.knowledgeSpaceIds = [opsSpace.id]; }, "document");
    fixture.publish("chief", (config) => { config.access.everyone = true; config.capabilities.delegation.agentIds = ["doc-bot"]; config.capabilities.delegation.scope = "listed"; }, "orchestrator");
    fixture.publish("task-bot", (config) => { config.access.everyone = true; config.capabilities.taskExecution.toolIds = [followUp.id]; }, "workflow");
    const step = [{ id: "a", agent_id: "doc-bot", kind: "knowledge_search", input: { query: "delivery" } }];
    const hers = fixture.platform.engine.start(fixture.people.alice, "chief", { goal: "Alice's private goal about Mr. Saleh", steps: step });
    const mine = fixture.platform.engine.start(fixture.people.admin, "chief", { goal: "The admin's own goal", steps: step });
    await fixture.platform.engine.settled(hers.id);
    await fixture.platform.engine.settled(mine.id);
    await callTool(fixture, "task-bot", fixture.people.alice, "request_action", { tool_id: followUp.id, title: "Alice's private request", detail: "Call Mr. Saleh" }, "g-alice");
    await callTool(fixture, "task-bot", fixture.people.admin, "request_action", { tool_id: followUp.id, title: "The admin's own request" }, "g-admin");
    fixture.platform.semantic.clarifications.open({ subject: "lift", ambiguityType: "unknown_term", question: "What does lift mean?", why: "It decides the answer.",
      askedQuestion: "What was the lift for Mr. Saleh's visits?" }, fixture.people.alice);
    return { fixture, request, hers, mine };
  }

  it.each([[true, undefined], [false, "title"]])("says why an action was not sent to its asker, and to an administrator elsewhere (shared clinic: %s)", async (own, toAdmin) => {
    const { fixture, request } = harness({ ownOnly: () => own });
    const tool = fixture.platform.actions.saveTool({ name: "Hook", kind: "webhook", url: "http://127.0.0.1:9/hook" }, fixture.people.admin);
    const { id } = fixture.platform.actions.request(fixture.people.alice, "b", tool.id, { title: "Send", detail: "" });
    unscoped(fixture.platform.db).run("UPDATE action_receipts SET status = 'failed', result_json = ? WHERE id = ?", JSON.stringify({ error: "Not sent.", heldField: "title" }), id);
    const read = async (auth: RequestAuth, path: string) => ((await request(auth, "GET", path)).answer.actions as Array<{ heldField?: string }>)[0]!;
    expect((await read(alice, "/api/agent-platform/me/actions")).heldField).toBe("title");
    expect((await read(admin, "/api/agent-platform/actions")).heldField).toBe(toAdmin);
  });

  it("shows someone else's run, action and question only as existing, with their status", async () => {
    const { request, hers, mine } = await work(() => true);
    const runs = (await request(admin, "GET", "/api/agent-platform/runs")).answer.runs as Array<{ id: string; goal: string; requestedBy: string; status: string }>;
    const other = runs.find(({ id }) => id === hers.id)!;
    expect(other).toMatchObject({ goal: "", requestedBy: "", status: expect.any(String) });
    expect(runs.find(({ id }) => id === mine.id)).toMatchObject({ goal: "The admin's own goal", requestedBy: "admin@clinic.test" });
    const detail = (await request(admin, "GET", `/api/agent-platform/runs/${hers.id}`)).answer;
    expect(detail.checkpoints).toEqual([]);
    expect(JSON.stringify(detail)).not.toMatch(/Saleh|alice/i);
    expect(((await request(admin, "GET", `/api/agent-platform/runs/${mine.id}`)).answer.checkpoints as unknown[]).length).toBeGreaterThan(0);
    const actions = JSON.stringify((await request(admin, "GET", "/api/agent-platform/actions")).answer);
    expect(actions).not.toMatch(/Alice's private request|alice@clinic\.test|Saleh/);
    expect(actions).toMatch(/The admin's own request/);
    expect(((await request(admin, "GET", "/api/agent-platform/actions")).answer.actions as unknown[])).toHaveLength(2);
    for (const path of ["/api/agent-platform/semantic/clarifications", "/api/agent-platform/semantic/overview"]) {
      const answer = await request(admin, "GET", path);
      expect(answer.status).toBe(200);
      expect(JSON.stringify(answer.answer)).toMatch(/What does lift mean/);
      expect(JSON.stringify(answer.answer)).not.toMatch(/askedQuestions|Saleh/);
    }
    // The person's own pages are theirs in full.
    expect(JSON.stringify((await request(alice, "GET", "/api/agent-platform/me/runs")).answer)).toMatch(/Alice's private goal/);
  });

  it("shows someone else's run, as cancelled or finished, only with its status", async () => {
    const { request, hers, mine } = await work(() => true);
    const cancelled = JSON.stringify((await request(admin, "POST", `/api/agent-platform/runs/${hers.id}/cancel`)).answer);
    expect(cancelled).toMatch(new RegExp(hers.id));
    expect(cancelled).not.toMatch(/Saleh|alice/i);
    expect(JSON.stringify((await request(admin, "POST", `/api/agent-platform/runs/${mine.id}/cancel`)).answer)).toMatch(/The admin's own goal/);
  });

  it("lets an administrator reject someone else's action but never approve it; the asker approves their own", async () => {
    const { fixture, request } = await work(() => true);
    const theirs = () => fixture.platform.actions.list().filter(({ requestedBy }) => requestedBy === "alice@clinic.test");
    const [first] = theirs();
    const approve = await request(admin, "POST", `/api/agent-platform/actions/${first!.id}/approve`);
    expect(approve.status).toBe(403);
    expect(approve.answer).toMatchObject({ errorKey: "serverError.platform.notYourAction" });
    expect(fixture.platform.actions.get(first!.id)!.status).toBe("awaiting_approval");
    const rejected = await request(admin, "POST", `/api/agent-platform/actions/${first!.id}/reject`);
    expect(rejected.status).toBe(200);
    expect(rejected.answer.action).toMatchObject({ id: first!.id, status: "rejected", summary: "", requestedBy: "" });
    await callTool(fixture, "task-bot", fixture.people.alice, "request_action", { tool_id: fixture.platform.actions.listTools()[0]!.id, title: "Alice's second request" }, "g-alice-2");
    const second = theirs().find(({ status }) => status === "awaiting_approval")!;
    const own = await request(alice, "POST", `/api/agent-platform/actions/${second.id}/approve`);
    expect(own.status).toBe(200);
    expect(own.answer.action).toMatchObject({ id: second.id, summary: "Alice's second request" });
    // Follow-ups an action leaves are their asker's too: an administrator lists their own only.
    expect(JSON.stringify((await request(admin, "GET", "/api/agent-platform/me/follow-ups")).answer)).not.toMatch(/Alice's second request/);
    expect(JSON.stringify((await request(alice, "GET", "/api/agent-platform/me/follow-ups")).answer)).toMatch(/Alice's second request/);
  });

  it("is main's view elsewhere", async () => {
    const { fixture, request, hers } = await work(() => false);
    const runs = (await request(admin, "GET", "/api/agent-platform/runs")).answer.runs as Array<{ id: string; goal: string }>;
    expect(runs.find(({ id }) => id === hers.id)!.goal).toMatch(/Alice's private goal/);
    expect(JSON.stringify((await request(admin, "GET", "/api/agent-platform/semantic/clarifications")).answer)).toMatch(/Mr. Saleh's visits/);
    const alices = fixture.platform.actions.list().find(({ requestedBy }) => requestedBy === "alice@clinic.test")!;
    expect((await request(admin, "POST", `/api/agent-platform/actions/${alices.id}/approve`)).answer.action).toMatchObject({ status: expect.stringMatching(/approved|done/), summary: "Alice's private request" });
  });
});

describe("R3: a SQL agent is for someone our visibility lets use the bot, as well as its audience", () => {
  it("leaves a bot the walls hide out of the sidebar list and refuses its questions, audited", async () => {
    const { fixture, request } = harness({ usable: (principal, botId) => !(principal.email === "bob@clinic.test" && botId === "reporter") });
    const { connector, mapping } = fixture.sqlSetup();
    fixture.publish("reporter", (config) => {
      config.access.everyone = true;
      config.capabilities.sqlKnowledge.mappingSetIds = [mapping.id];
      Object.assign(config.capabilities.sqlExecution, { connectorId: connector.id, mappingSetIds: [mapping.id], allowedObjects: ["dbo.vw_DeliveryDaily"] });
    }, "analytics");
    const bob = session(["client"], "bob@clinic.test");
    expect((await request(alice, "GET", "/api/agent-platform/me/sql-agents")).answer).toEqual({ agents: [{ id: "reporter", name: "reporter", description: "reporter bot" }] });
    expect((await request(bob, "GET", "/api/agent-platform/me/sql-agents")).answer).toEqual({ agents: [] });
    const ask = vi.spyOn(fixture.platform.analytics, "ask");
    const refused = await request(bob, "POST", "/api/agent-platform/analytics/ask", { botId: "reporter", question: "How many?", conversationId: "c1" });
    expect(refused.status).toBe(403);
    expect(ask).not.toHaveBeenCalled();
    expect(fixture.platform.audit.list({ targetId: "reporter" }).some(({ action, outcome }) => action === "analytics.ask" && outcome === "denied")).toBe(true);
    expect((await request(bob, "GET", "/api/agent-platform/me/access/reporter")).answer).toMatchObject({ invoke: { allowed: false } });
  });
});

describe("a session the host no longer counts as an administrator", () => {
  it("is refused the Access Map and Settings → Databases, whatever its scopes say", async () => {
    const fixture = platformFixture();
    // A clinic's disabled admin, until their session ends: admin scopes, a principal that is nobody.
    const principalOf = (): Principal => ({ workspaceId: fixture.workspaceId, kind: "system", id: "system:inactive", email: null, admin: false });
    const call = async (routes: RouteHandler, method: string, path: string) => {
      let status = 0;
      await routes({
        req: {} as IncomingMessage, res: { setHeader() {} } as unknown as ServerResponse, url: new URL(`http://127.0.0.1${path}`), path, method, auth: admin,
        json: ((_res: ServerResponse, code: number) => { status = code; }) as never, readBody: (async () => undefined) as never,
      });
      return status;
    };
    const map = createAccessMapRoutes({ platform: fixture.platform, principalOf, bots: () => [], people: () => [] });
    const databases = createSqlServerConnectionRoutes({ registry: fixture.platform.sql, principalOf });
    expect(await call(map, "GET", "/api/agent-platform/access-map")).toBe(403);
    expect(await call(databases, "GET", "/api/sqlserver-connections")).toBe(403);
    // A live administrator passes both.
    const live = (): Principal => fixture.people.admin;
    expect(await call(createAccessMapRoutes({ platform: fixture.platform, principalOf: live, bots: () => [], people: () => [] }), "GET", "/api/agent-platform/access-map")).toBe(200);
    expect(await call(createSqlServerConnectionRoutes({ registry: fixture.platform.sql, principalOf: live }), "GET", "/api/sqlserver-connections")).toBe(200);
  });
});
