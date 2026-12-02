import type { ServerResponse } from "node:http";

import type { Principal } from "../agent-platform/principal.ts";
import type { RuntimeTools, TurnIdentity } from "../agent-platform/runtime-tools.ts";
import type { json } from "../harness/http.ts";
import { PASS } from "./table.ts";

export const PLATFORM_INTERNAL_MCP_PATH = "/api/internal/platform/mcp";

/** A clinic server's department rule on the platform's SQL tools (merge R5), asked before a call and told after a success. */
export interface PlatformDataRule {
  /** The tools it gates (sql_query, data_ask, sql_schema). */
  tools: ReadonlySet<string>;
  /** Null lets the call run; otherwise the text the model reads. A call that may run marks the conversation first. */
  refusal(turn: TurnIdentity): string | null;
  succeeded(turn: TurnIdentity, tool: string): void;
  /** SPEC-P34 S34-1: asked before request_action with its task tool's id; null lets it run, otherwise the text the model reads. */
  action?(turn: TurnIdentity, toolId: string): string | null;
}

/** A call run somewhere else than this server's runtime: its MCP result, or this server's answer when there is none. */
export type PlatformToolForward = (turn: TurnIdentity, principal: Principal, method: "tools/list" | "tools/call", params: unknown) =>
  Promise<{ result: unknown } | { failed: number; error: string }>;

/** The governed tools of one turn; the turn identity and its principal come from the verified internal capability.
 * `forward` is given while the Python app writes the platform's store (host/agent-platform-host.ts): the call then runs
 * there, after the same checks here, and this server's runtime, which writes the store, is not asked. */
export function createPlatformInternalRoute(deps: { runtime: RuntimeTools; principal: (turn: TurnIdentity) => Principal; dataRule?: () => PlatformDataRule | undefined;
  forward?: PlatformToolForward }) {
  return async (context: {
    method: string; path: string; res: ServerResponse; json: typeof json; readBody: () => Promise<unknown>;
    turn: TurnIdentity; requireActive: () => void;
  }): Promise<typeof PASS | void> => {
    if (context.path !== PLATFORM_INTERNAL_MCP_PATH) return PASS;
    if (context.method !== "POST") return context.json(context.res, 405, { error: "POST a JSON-RPC tools/list or tools/call." });
    const body = await context.readBody() as { method?: unknown; params?: unknown } | null;
    const method = typeof body?.method === "string" ? body.method : "";
    if (method !== "tools/list" && method !== "tools/call") return context.json(context.res, 400, { error: "Only tools/list and tools/call are supported." });
    context.requireActive();
    const params = body?.params && typeof body.params === "object" ? body.params as { name?: unknown } : {};
    const rule = method === "tools/call" && typeof params.name === "string" ? deps.dataRule?.() : undefined;
    const gated = rule && rule.tools.has(params.name as string) ? rule : undefined;
    const args = (params as { arguments?: { tool_id?: unknown } }).arguments;
    const refused = gated?.refusal(context.turn) ??
      (rule && params.name === "request_action" && typeof args?.tool_id === "string" ? rule.action?.(context.turn, args.tool_id) : null);
    if (refused) return context.json(context.res, 200, { result: { content: [{ type: "text", text: refused }], isError: true } });
    let result: unknown;
    if (deps.forward) {
      const answered = await deps.forward(context.turn, deps.principal(context.turn), method, body?.params);
      if ("failed" in answered) return context.json(context.res, answered.failed, { error: answered.error });
      result = answered.result;
    } else {
      result = await deps.runtime.handle(context.turn, deps.principal(context.turn), method, body?.params);
    }
    if (gated && !(result as { isError?: boolean } | null)?.isError) gated.succeeded(context.turn, params.name as string);
    return context.json(context.res, 200, { result });
  };
}
