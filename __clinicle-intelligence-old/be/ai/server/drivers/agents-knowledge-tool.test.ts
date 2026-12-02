import { describe, expect, it, vi } from "vitest";

import { isReadOnlyAgentTool } from "../agent-tool-policy.ts";
import { agentsServerEnv } from "../agents-turn.ts";
import { BRIDGE_HOT_TOOL_NAMES } from "./agents-bridge.ts";
import { callTool, type ToolCallContext } from "./agents-call.ts";
import { availableTools } from "./agents-catalog.ts";
import { catalogProfileFromEnv } from "./agents-catalog-profile.ts";
import { AGENTS_MCP_ENV } from "./agents-mcp-env.ts";
import { KNOWLEDGE_BASE_PATH, KNOWLEDGE_BASE_TOOL, KNOWLEDGE_SEARCH_TOOL } from "./agents-knowledge-tool.ts";

const names = (env: NodeJS.ProcessEnv) => availableTools(catalogProfileFromEnv({ OMB_BOT_ID: "bot", ...env })).map((tool) => tool.name);

describe("the knowledge_search tool", () => {
  it("is listed only when the harness sets OMB_KNOWLEDGE=1, and is a read, kept in the bridged hot list", () => {
    expect(names({})).not.toContain(KNOWLEDGE_SEARCH_TOOL);
    expect(names({ OMB_KNOWLEDGE: "1" })).toContain(KNOWLEDGE_SEARCH_TOOL);
    expect(isReadOnlyAgentTool(KNOWLEDGE_SEARCH_TOOL)).toBe(true);
    expect(BRIDGE_HOT_TOOL_NAMES.has(KNOWLEDGE_SEARCH_TOOL)).toBe(true);
    expect(AGENTS_MCP_ENV).toContain("OMB_KNOWLEDGE");
  });

  it("is switched on for a turn only by the host", () => {
    const env = (knowledge: boolean) => agentsServerEnv({ threadId: "t", bot: { id: "b" }, room: false, teamComputer: false, botDriven: false,
      host: { skillAuthoring: false, sharedComputers: false, cloudHome: false, team: false, voiceNotes: false, x: false, research: false, imageGeneration: false, knowledge } },
    { generation: "g", depth: 0, skillAuthoring: false }, () => "token", "http://127.0.0.1:1").OMB_KNOWLEDGE;
    expect([env(true), env(false)]).toEqual(["1", "0"]);
  });

  it("posts the search to the route, hands back its text, and turns a refusal into an error", async () => {
    const apiResponse = vi.fn(async () => ({ ok: true, body: { text: "[1] Policy.pdf" } }));
    const context = { client: { apiResponse } } as unknown as ToolCallContext;
    await expect(callTool(KNOWLEDGE_SEARCH_TOOL, { query: "notice", limit: 3 }, context)).resolves.toEqual({ text: "[1] Policy.pdf" });
    expect(apiResponse).toHaveBeenCalledWith("/api/internal/knowledge/search", { method: "POST", body: JSON.stringify({ query: "notice", limit: 3 }) });
    apiResponse.mockResolvedValueOnce({ ok: false, body: { error: "No." } } as never);
    await expect(callTool(KNOWLEDGE_SEARCH_TOOL, { query: "x" }, context)).resolves.toEqual({ text: "No.", isError: true });
  });
});

describe("the knowledge_base tool", () => {
  it("is listed only when the harness sets OMB_KNOWLEDGE_BASE=1, apart from the Data Room's tool, and is a read kept in the bridged hot list", () => {
    expect(names({})).not.toContain(KNOWLEDGE_BASE_TOOL);
    expect(names({ OMB_KNOWLEDGE: "1" })).not.toContain(KNOWLEDGE_BASE_TOOL);
    expect(names({ OMB_KNOWLEDGE_BASE: "1" })).toContain(KNOWLEDGE_BASE_TOOL);
    expect(names({ OMB_KNOWLEDGE_BASE: "1" })).not.toContain(KNOWLEDGE_SEARCH_TOOL);
    expect(isReadOnlyAgentTool(KNOWLEDGE_BASE_TOOL)).toBe(true);
    expect(BRIDGE_HOT_TOOL_NAMES.has(KNOWLEDGE_BASE_TOOL)).toBe(true);
    expect(AGENTS_MCP_ENV).toContain("OMB_KNOWLEDGE_BASE");
  });

  it("is switched on for a turn only by the host", () => {
    const env = (knowledgeBase: boolean) => agentsServerEnv({ threadId: "t", bot: { id: "b" }, room: false, teamComputer: false, botDriven: false,
      host: { skillAuthoring: false, sharedComputers: false, cloudHome: false, team: false, voiceNotes: false, x: false, research: false, imageGeneration: false, knowledgeBase } },
    { generation: "g", depth: 1, skillAuthoring: false }, () => "token", "http://127.0.0.1:1").OMB_KNOWLEDGE_BASE;
    expect([env(true), env(false)]).toEqual(["1", "0"]);
  });

  it("posts the question to the route, hands back its text, and turns a refusal into an error", async () => {
    const apiResponse = vi.fn(async () => ({ ok: true, body: { text: "[1] Vials\n\"Discard within 28 days.\" (guide.pdf, page 33)" } }));
    const context = { client: { apiResponse } } as unknown as ToolCallContext;
    await expect(callTool(KNOWLEDGE_BASE_TOOL, { question: "Vials?" }, context)).resolves.toEqual({ text: "[1] Vials\n\"Discard within 28 days.\" (guide.pdf, page 33)" });
    expect(apiResponse).toHaveBeenCalledWith(KNOWLEDGE_BASE_PATH, { method: "POST", body: JSON.stringify({ question: "Vials?" }) });
    apiResponse.mockResolvedValueOnce({ ok: false, body: { error: "Switched off." } } as never);
    await expect(callTool(KNOWLEDGE_BASE_TOOL, { question: "x" }, context)).resolves.toEqual({ text: "Switched off.", isError: true });
  });
});
