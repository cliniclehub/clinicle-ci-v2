// R5 on main's two SQL paths that never touch DuckDB: the platform's SQL tools (sql_query, data_ask, sql_schema) through
// the internal MCP route, and the SQL Agent panel (analytics/ask and a resumed question). A locked bot answers only when
// the department rule passes; nothing reaches SQL Server otherwise.
import type { IncomingMessage, ServerResponse } from "node:http";
import { describe, expect, it, vi } from "vitest";

import { platformFixture } from "../agent-platform/platform.testkit.ts";
import type { Principal } from "../agent-platform/principal.ts";
import type { TurnIdentity } from "../agent-platform/runtime-tools.ts";
import { PLATFORM_SQL_TOOLS } from "../host/conversation-data.ts";
import type { RequestAuth } from "../request-auth.ts";
import { createAgentPlatformRoutes } from "./agent-platform.ts";
import { createPlatformInternalRoute, PLATFORM_INTERNAL_MCP_PATH } from "./agent-platform-internal.ts";

const session = (scopes: Array<"admin" | "client">, email: string): RequestAuth => ({
  kind: "session", via: "cookie", scopes,
  session: { id: `s-${email}`, tokenHash: "x".repeat(64), label: email, scopes, createdAt: 0, lastSeenAt: 0, expiresAt: Date.now() + 60_000, email },
});

function lockedSqlBot() {
  const fixture = platformFixture();
  const { connector, mapping } = fixture.sqlSetup();
  fixture.publish("ledger", (config) => {
    config.access.everyone = true;
    config.capabilities.sqlKnowledge.mappingSetIds = [mapping.id];
    Object.assign(config.capabilities.sqlExecution, { connectorId: connector.id, mappingSetIds: [mapping.id], allowedObjects: ["dbo.vw_DeliveryDaily"] });
  }, "analytics");
  return { fixture, mapping };
}

describe("the department rule on the SQL Agent panel (R5)", () => {
  it("answers 409 data_department to an admin outside the department, before anything is asked; a member's question runs", async () => {
    const { fixture, mapping } = lockedSqlBot();
    const members = new Set(["bob@clinic.test"]);
    const principalOf = (auth: RequestAuth): Principal => auth.kind === "session"
      ? { workspaceId: fixture.workspaceId, kind: "person", id: `p_${auth.session.email}`, email: auth.session.email ?? null, admin: auth.scopes.includes("admin") }
      : fixture.people.owner;
    const refusals: string[] = [];
    const routes = createAgentPlatformRoutes({
      platform: fixture.platform, principalOf, bots: () => [...fixture.bots.values()], people: () => [], libraries: () => [], currentAudience: () => ({ everyone: true, people: [] }),
      dataRefusal: (auth, botId) => {
        const email = auth.kind === "session" ? auth.session.email ?? "" : "";
        if (members.has(email)) return null;
        refusals.push(`${email || "nobody"} ${botId}`);
        return { bot: "Ledger", department: "Finance" };
      },
    });
    const request = async (auth: RequestAuth, path: string, body: unknown) => {
      let status = 0;
      let answer: unknown;
      await routes({
        req: {} as IncomingMessage, res: { setHeader() {} } as unknown as ServerResponse, url: new URL(`http://127.0.0.1${path}`), path, method: "POST", auth,
        json: ((_res: ServerResponse, code: number, value: unknown) => { status = code; answer = value; }) as never, readBody: (async () => body) as never,
      });
      return { status, answer };
    };
    const ask = vi.spyOn(fixture.platform.analytics, "ask").mockResolvedValue({ status: "answered", value: 4, text: "4", provenance: { queryId: "q", mappingSetId: mapping.id, semanticVersion: mapping.version,
      botVersion: 1, planner: "deterministic", timeRange: null, executedAt: 0, rows: 1, durationMs: 1 } } as never);
    const body = { botId: "ledger", question: "Payments this week?", conversationId: "panel" };
    const refused = await request(session(["client", "admin"], "admin@clinic.test"), "/api/agent-platform/analytics/ask", body);
    expect(refused).toEqual({ status: 409, answer: { code: "data_department", errorKey: "serverError.data.department", errorParams: { bot: "Ledger", department: "Finance" },
      error: "Ledger answers from finance or restricted data that stays in Finance. Only people in Finance can ask it." } });
    expect(ask).not.toHaveBeenCalled();
    expect((await request(session(["client"], "bob@clinic.test"), "/api/agent-platform/analytics/ask", body)).status).toBe(200);
    expect(ask).toHaveBeenCalledTimes(1);
    // A question that waited and is resumed runs on its bot again: the rule answers before its grants are read.
    const grantsSeen: unknown[] = [];
    vi.spyOn(fixture.platform.semantic, "resumeAsk").mockImplementation(async (_runId, _principal, grantsFor) => {
      grantsSeen.push(grantsFor("ledger"));
      return { status: "answered", text: "4" } as never;
    });
    expect((await request(session(["client"], "carol@clinic.test"), "/api/agent-platform/semantic/runs/run_1/resume", {})).answer).toMatchObject({ code: "data_department" });
    expect(grantsSeen).toEqual([]);
    expect((await request(session(["client"], "bob@clinic.test"), "/api/agent-platform/semantic/runs/run_1/resume", {})).status).toBe(200);
    expect(grantsSeen).toHaveLength(1);
    expect(refusals).toEqual(["admin@clinic.test ledger", "carol@clinic.test ledger"]);
  });
});

describe("the department rule on the platform's SQL tools (R5)", () => {
  function route(refuse: boolean) {
    const { fixture } = lockedSqlBot();
    const marks: string[] = [];
    const handler = createPlatformInternalRoute({
      runtime: fixture.platform.runtime, principal: () => fixture.people.alice,
      dataRule: () => ({ tools: PLATFORM_SQL_TOOLS, refusal: () => (refuse ? "This bot's clinic data stays in the Finance department." : null), succeeded: (turn, tool) => { marks.push(`${turn.threadId} ${tool}`); } }),
    });
    const turn: TurnIdentity = { botId: "ledger", threadId: "t-1", generation: "g-1" };
    const call = async (name: string, args: Record<string, unknown>) => {
      let result: { isError?: boolean; content: Array<{ text: string }> } | undefined;
      await handler({ method: "POST", path: PLATFORM_INTERNAL_MCP_PATH, res: {} as ServerResponse, requireActive: () => {}, turn,
        json: ((_res: ServerResponse, _code: number, value: { result: typeof result }) => { result = value.result; }) as never,
        readBody: async () => ({ method: "tools/call", params: { name, arguments: args } }) });
      return result!;
    };
    return { fixture, marks, call };
  }

  it("refuses sql_query, data_ask and sql_schema before they run; nothing reaches SQL Server and nothing is marked", async () => {
    const { fixture, marks, call } = route(true);
    for (const [name, args] of [["sql_query", { sql: "SELECT TOP (5) Day FROM dbo.vw_DeliveryDaily" }], ["data_ask", { question: "How many?" }], ["sql_schema", {}]] as const) {
      const result = await call(name, args);
      expect([result.isError, result.content[0]!.text], name).toEqual([true, "This bot's clinic data stays in the Finance department."]);
    }
    expect(fixture.driver.calls).toEqual([]);
    expect(marks).toEqual([]);
    expect((await call("conversation_context", {})).isError, "other governed tools are not the rule's").toBeFalsy();
  });

  it("asks the rule about request_action with its tool id before it runs (SPEC-P34 S34-1 item 3); no other tool's call asks", async () => {
    const { fixture } = lockedSqlBot();
    const tool = fixture.platform.actions.saveTool({ name: "Pay", kind: "follow_up" }, fixture.people.admin);
    fixture.publish("task-bot", (config) => { config.access.everyone = true; config.capabilities.taskExecution.toolIds = [tool.id]; }, "workflow");
    const asked: string[] = [];
    let refuse = true;
    const handler = createPlatformInternalRoute({
      runtime: fixture.platform.runtime, principal: () => fixture.people.alice,
      dataRule: () => ({ tools: PLATFORM_SQL_TOOLS, refusal: () => null, succeeded: () => {},
        action: (turn, toolId) => { asked.push(`${turn.threadId} ${toolId}`); return refuse ? "This conversation holds data that not everyone who can read it may see." : null; } }),
    });
    const call = async (name: string, args: Record<string, unknown>) => {
      let result: { isError?: boolean; content: Array<{ text: string }> } | undefined;
      await handler({ method: "POST", path: PLATFORM_INTERNAL_MCP_PATH, res: {} as ServerResponse, requireActive: () => {}, turn: { botId: "task-bot", threadId: "t-1", generation: "g-1" },
        json: ((_res: ServerResponse, _code: number, value: { result: typeof result }) => { result = value.result; }) as never,
        readBody: async () => ({ method: "tools/call", params: { name, arguments: args } }) });
      return result!;
    };
    const refused = await call("request_action", { tool_id: tool.id, title: "Pay the supplier" });
    expect([refused.isError, refused.content[0]!.text]).toEqual([true, "This conversation holds data that not everyone who can read it may see."]);
    expect(fixture.platform.actions.list()).toEqual([]);
    refuse = false;
    expect((await call("request_action", { tool_id: tool.id, title: "Pay the supplier" })).isError).toBeFalsy();
    expect((await call("conversation_context", {})).isError).toBeFalsy();
    expect(asked).toEqual([`t-1 ${tool.id}`, `t-1 ${tool.id}`]);
  });

  it("lets a member's call run and marks the conversation after it succeeds", async () => {
    const { fixture, marks, call } = route(false);
    expect((await call("sql_query", { sql: "SELECT TOP (5) Day FROM dbo.vw_DeliveryDaily" })).isError).toBeFalsy();
    expect(fixture.driver.calls).toHaveLength(1);
    expect((await call("sql_query", { sql: "DELETE FROM dbo.vw_DeliveryDaily" })).isError).toBe(true);
    expect(marks, "a failed call adds nothing").toEqual(["t-1 sql_query"]);
  });
});
