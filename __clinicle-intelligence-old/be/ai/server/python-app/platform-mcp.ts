// A turn's governed tool call (the internal MCP route, routes/agent-platform-internal.ts), run in the Python app while
// it writes agent-platform.db. This server has already decided everything about the call: the turn from its verified
// capability, the principal proved for it, that the turn is still live and the department rule. The app is only told.
//
// Security invariants:
// - On the app's own socket, under this server's own principal (`s1.`), bound to POST and PLATFORM_MCP_PATH. A
//   forwarded request's principal never opens `/internal`.
// - Who the call is for is in the signed claims (`ctx`: the turn, its principal, a workflow run's id), apart from the
//   body, which holds only what the model sent: nothing in a body can name another turn or person.
// - No credential crosses: not the turn's capability, a session, a password or a Vault value. A call whose parameters
//   hold a secret this server keeps is refused here as a tool error and not sent; tools/list sends no parameters.
// - No request is held in flight: the app may ask the host socket nothing about a call.
// - The body is capped before it is sent and the reply as it is read; only a 200 holding an MCP result of the call's
//   method, over this platform's tools, is passed on.
import type { Principal } from "../agent-platform/principal.ts";
import { PLATFORM_TOOL_NAMES, type TurnIdentity } from "../agent-platform/runtime-tools.ts";
import { PYTHON_APP_BAD_REPLY } from "./forward.ts";
import { holdsHeldSecret } from "./held-body.ts";
import { callApp } from "./internal-call.ts";
import type { PythonSidecar } from "./sidecar.ts";

export { holdsHeldSecret };

export const PLATFORM_MCP_PATH = "/internal/platform-mcp";
/** The longest body sent (be/app agentplatform/mcp_route.py BODY_MAX): the route reads at most 1 MB from the turn
 * (harness/http.ts readBody), which its JSON written again does not double. */
export const PLATFORM_MCP_BODY_MAX = 2 * 1024 * 1024;
/** The longest reply read, as a forwarded route's (forward.ts). */
export const PLATFORM_MCP_REPLY_MAX = 32 * 1024 * 1024;
/** The longest call: a query (its connection's timeout, at most 120 s) or a wait on a workflow (60 s). */
export const PLATFORM_MCP_TIMEOUT_MS = 150_000;
export const PLATFORM_MCP_TOO_LARGE = "body too large";
export const PLATFORM_MCP_HELD_SECRET = "This call holds a saved password or key, so it was not run. Send it without the secret.";

export interface PlatformToolCall {
  turn: TurnIdentity;
  /** Who this server proved the turn is for. */
  principal: Principal;
  method: "tools/list" | "tools/call";
  /** The call's parameters as the turn sent them. */
  params?: unknown;
  /** For `start_workflow`: the id this server recorded the run under, which the app must give it. */
  run?: string;
}

/** The app's MCP result, or this server's own answer when there is none. `unstarted`: the app ran nothing of the call;
 * without it, it may have. */
export type PlatformToolAnswer = { result: unknown } | { failed: 413 | 502 | 503 | 504; error: string; unstarted?: true };

export interface PlatformMcpClient {
  call(call: PlatformToolCall): Promise<PlatformToolAnswer>;
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const only = (value: Record<string, unknown>, ...keys: string[]) => Object.keys(value).every((key) => keys.includes(key));

/** A tools/list result over this platform's tools, or a tools/call result of text, as runtime-tools.ts makes them. */
export function platformToolResult(method: PlatformToolCall["method"], result: unknown): boolean {
  if (!isObject(result)) return false;
  if (method === "tools/list") {
    return only(result, "tools") && Array.isArray(result.tools) && result.tools.every((tool: unknown) => isObject(tool) && only(tool, "name", "description", "inputSchema") &&
      typeof tool.name === "string" && PLATFORM_TOOL_NAMES.has(tool.name) && typeof tool.description === "string" && isObject(tool.inputSchema));
  }
  return only(result, "content", "isError") && (result.isError === undefined || result.isError === true) && Array.isArray(result.content) &&
    result.content.every((part: unknown) => isObject(part) && only(part, "type", "text") && part.type === "text" && typeof part.text === "string");
}

export function createPlatformMcpClient(options: {
  sidecar: Pick<PythonSidecar, "status" | "socketPath" | "signInternal">;
  timeoutMs?: number;
  now?: () => number;
  held?: (text: string) => boolean;
}): PlatformMcpClient {
  const unreadable: PlatformToolAnswer = { failed: 502, error: PYTHON_APP_BAD_REPLY };
  return {
    async call({ turn, principal, method, params, run }) {
      const sent = method === "tools/call" ? params : undefined;
      // A scrubber that fails is the caller's error: nothing is sent.
      if (holdsHeldSecret(sent, options.held)) return { result: { content: [{ type: "text", text: PLATFORM_MCP_HELD_SECRET }], isError: true } };
      let body: Buffer;
      try {
        body = Buffer.from(JSON.stringify({ method, params: sent }), "utf8");
      } catch {
        // Nested deeper than JSON.stringify writes.
        return { failed: 413, error: PLATFORM_MCP_TOO_LARGE, unstarted: true };
      }
      if (body.length > PLATFORM_MCP_BODY_MAX) return { failed: 413, error: PLATFORM_MCP_TOO_LARGE, unstarted: true };
      // Field by field: nothing a caller's object also carries is signed or sent.
      const { botId, threadId, generation } = turn;
      const { workspaceId, kind, id, email, admin, platformOwner, organizationOwner } = principal;
      const ctx = {
        turn: { botId, threadId, generation },
        principal: { workspaceId, kind, id, email, admin, ...(platformOwner ? { platformOwner } : {}), ...(organizationOwner ? { organizationOwner } : {}) },
        ...(run ? { run } : {}),
      };
      const reply = await callApp(options.sidecar, null, { path: PLATFORM_MCP_PATH, body, ctx, timeoutMs: options.timeoutMs ?? PLATFORM_MCP_TIMEOUT_MS,
        replyMax: PLATFORM_MCP_REPLY_MAX }, options.now);
      // 503 is callApp's own for an app it never reached.
      if ("failed" in reply) return reply.failed === 503 ? { ...reply, unstarted: true } : reply;
      // A refusal (4xx), or the app saying it does not do this (501), comes before it runs anything.
      if (reply.status !== 200) return (reply.status >= 400 && reply.status < 500) || reply.status === 501 ? { ...unreadable, unstarted: true } : unreadable;
      const answer = reply.json;
      return isObject(answer) && only(answer, "result") && platformToolResult(method, answer.result) ? { result: answer.result } : unreadable;
    },
  };
}
