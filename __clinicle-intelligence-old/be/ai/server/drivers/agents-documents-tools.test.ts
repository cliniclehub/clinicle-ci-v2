import { describe, expect, it, vi } from "vitest";

import { agentsServerEnv, type AgentsConversation } from "../agents-turn.ts";
import { BOX_ENV_OMB_NAMES } from "../bot-box/env.ts";
import { BRIDGE_HOT_TOOL_NAMES } from "./agents-bridge.ts";
import { callTool, type ToolCallContext } from "./agents-call.ts";
import { availableTools } from "./agents-catalog.ts";
import { catalogProfileFromEnv } from "./agents-catalog-profile.ts";
import { DOCUMENT_TOOL_NAMES, SANDBOX_TOOL_NAMES } from "./agents-documents-tools.ts";
import { AGENTS_MCP_ENV } from "./agents-mcp-env.ts";

const FOUR = ["create_file", "plan_presentation", "design_presentation", "get_file_spec", "run_python"];
const ON = { OMB_DOCUMENTS: "1", OMB_DOCUMENTS_SANDBOX: "1" };
const tools = (env: NodeJS.ProcessEnv) => availableTools(catalogProfileFromEnv({ OMB_BOT_ID: "bot", ...env }));
const listed = (env: NodeJS.ProcessEnv) => tools(env).map((tool) => tool.name).filter((name) => FOUR.includes(name));

describe("the documents tools", () => {
  it("lists create_file, the two presentation tools and get_file_spec with OMB_DOCUMENTS=1, and run_python only with the sandbox's switch too", () => {
    expect([...DOCUMENT_TOOL_NAMES, ...SANDBOX_TOOL_NAMES]).toEqual(FOUR);
    expect(listed({})).toEqual([]);
    expect(listed({ OMB_DOCUMENTS_SANDBOX: "1" })).toEqual([]);
    expect(listed({ OMB_DOCUMENTS: "1" })).toEqual(FOUR.slice(0, 4));
    expect(listed(ON)).toEqual(FOUR);
  });

  it("takes a tool's description from OMB_DOCUMENTS_TOOL_TEXT and nothing else; bad JSON, a non-string or another tool's name changes nothing", () => {
    const defaults = tools(ON);
    const changed = tools({ ...ON, OMB_DOCUMENTS_TOOL_TEXT: JSON.stringify({ create_file: "Make a file.", list_bots: "Hijacked." }) });
    expect(changed.find((tool) => tool.name === "create_file")).toEqual({ ...defaults.find((tool) => tool.name === "create_file"), description: "Make a file." });
    expect(changed.filter((tool) => tool.name !== "create_file")).toEqual(defaults.filter((tool) => tool.name !== "create_file"));
    for (const text of ["{", "[]", '"create_file"', JSON.stringify({ create_file: 5 }), JSON.stringify({ create_file: "" })]) {
      expect(tools({ ...ON, OMB_DOCUMENTS_TOOL_TEXT: text }), text).toEqual(defaults);
    }
  });

  it("keeps create_file and the two presentation tools in the bridged hot list, so a deck can be planned and made by name", () => {
    for (const name of FOUR) expect(BRIDGE_HOT_TOOL_NAMES.has(name), name).toBe(name !== "run_python" && name !== "get_file_spec");
  });

  it("reaches the proxy over HTTP and in a box by the three switches, never by the service sockets or the speech token", () => {
    for (const name of ["OMB_DOCUMENTS", "OMB_DOCUMENTS_SANDBOX", "OMB_DOCUMENTS_TOOL_TEXT"]) {
      expect(AGENTS_MCP_ENV, name).toContain(name);
      expect(BOX_ENV_OMB_NAMES.has(name), name).toBe(true);
    }
    for (const name of ["OMB_DOCUMENTS_SOCKET", "OMB_DOCUMENTS_SANDBOX_SOCKET", "OMB_SPEECH_TOKEN"]) {
      expect(AGENTS_MCP_ENV as readonly string[], name).not.toContain(name);
      expect(BOX_ENV_OMB_NAMES.has(name), name).toBe(false);
    }
  });

  it("is switched on for a turn only by the host, and carries the tool wording only when there is some", () => {
    const host: AgentsConversation["host"] = { skillAuthoring: false, sharedComputers: false, cloudHome: false, team: false, voiceNotes: false, x: false, research: false, imageGeneration: false };
    const env = (more: Partial<AgentsConversation["host"]>) => {
      const all = agentsServerEnv({ threadId: "t", bot: { id: "b" }, room: false, teamComputer: false, host: { ...host, ...more } },
        { generation: "g", depth: 0, skillAuthoring: false }, () => "token", "http://127.0.0.1:1");
      return Object.fromEntries(Object.entries(all).filter(([key]) => key.startsWith("OMB_DOCUMENTS")));
    };
    expect(env({})).toEqual({ OMB_DOCUMENTS: "0", OMB_DOCUMENTS_SANDBOX: "0" });
    expect(env({ documents: true, documentsToolText: undefined })).toEqual({ OMB_DOCUMENTS: "1", OMB_DOCUMENTS_SANDBOX: "0" });
    expect(env({ documents: true, documentsSandbox: true, documentsToolText: '{"run_python":"Run it."}' }))
      .toEqual({ OMB_DOCUMENTS: "1", OMB_DOCUMENTS_SANDBOX: "1", OMB_DOCUMENTS_TOOL_TEXT: '{"run_python":"Run it."}' });
  });

  it("posts each call to its route, and hands back the route's text, its content as is, or its refusal as an error", async () => {
    const apiResponse = vi.fn(async (..._args: unknown[]) => ({ ok: true, status: 200, body: { text: "Made report.docx." } as Record<string, unknown> }));
    const context = { client: { apiResponse } } as unknown as ToolCallContext;
    const routes = { create_file: "create-file", plan_presentation: "plan", design_presentation: "design", get_file_spec: "spec", run_python: "run" };
    const args = {
      create_file: { kind: "document", spec: { title: "Report" } },
      plan_presentation: { title: "Deck", slides: [{ title: "One", points: ["a"] }] },
      design_presentation: { title: "Deck", slides: [{ html: "<div class='slide'></div>" }] },
      get_file_spec: { name: "report.docx" },
      run_python: { code: "print(1)", purpose: "A test." },
    };
    for (const [name, path] of Object.entries(routes)) {
      await expect(callTool(name, args[name as keyof typeof args], context), name).resolves.toEqual({ text: "Made report.docx." });
      expect(apiResponse).toHaveBeenLastCalledWith(`/api/internal/documents/${path}`, { method: "POST", body: JSON.stringify(args[name as keyof typeof args]) });
    }
    const content = [{ type: "text", text: "Slide 1 looks crowded." }, { type: "image", data: "iVBORw0KGgo=", mimeType: "image/png" }];
    apiResponse.mockResolvedValueOnce({ ok: true, status: 200, body: { content } });
    await expect(callTool("design_presentation", args.design_presentation, context)).resolves.toEqual({ text: "", passthrough: { content, isError: false } });
    apiResponse.mockResolvedValueOnce({ ok: false, status: 429, body: { error: "This reply has made its 10 files.", code: "cap" } });
    await expect(callTool("create_file", args.create_file, context)).resolves.toEqual({ text: "This reply has made its 10 files.", isError: true });
  });
});
