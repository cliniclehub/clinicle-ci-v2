// The tool scope a bot's turn runs with (docs/features/roles-and-access/SPEC-P34.md P4, K13): thread turns, room turns
// and the pre-claim re-check all take it from here. And the API tools checked by role (P4 §3.2, F2): a registered task tool,
// custom MCP server or MCP tool is used only by those who hold clinic-data.use on it, so a turn's scope denies each
// registered MCP id its asker does not hold, and the engine never mounts it (shared/tool-scope.ts, every MCP builder).
import { MAX_SELECTORS, parseToolScope, type ToolScope } from "../../shared/tool-scope.ts";
import type { BotRecord, Store } from "../store.ts";
import { resolve, type Resolved } from "./resolve.ts";

/** An API tool's item id: a task tool, a whole custom MCP server, or one of its tools. ≤128 characters. */
// eslint-disable-next-line no-control-regex
export const API_TOOL_ID = /^(?:tool_[\w-]{1,40}|mcp:[a-z][a-z0-9_-]{0,31}(?::[^\s:*\x00-\x1f\x7f]{1,90})?)$/u;
export type ApiToolRef = { kind: "task"; id: string } | { kind: "mcp-server"; server: string } | { kind: "mcp-tool"; server: string; tool: string };

export function parseApiToolId(id: string): ApiToolRef | null {
  if (!API_TOOL_ID.test(id)) return null;
  if (id.startsWith("tool_")) return { kind: "task", id };
  const [, server, tool] = id.split(":") as [string, string, string | undefined];
  return tool === undefined ? { kind: "mcp-server", server } : { kind: "mcp-tool", server, tool };
}

/** Held: clinic-data.use on the tool's id; an MCP tool is also held through its server's id, unless the person was
 * unticked from the tool itself. */
export function holdsApiTool(resolved: Resolved, id: string): boolean {
  const own = resolve(resolved, "clinic-data.use", { kind: "api-tool", id });
  const ref = parseApiToolId(id);
  return own.allowed || (own.reason !== "removed" && ref?.kind === "mcp-tool" && resolve(resolved, "clinic-data.use", { kind: "api-tool", id: `mcp:${ref.server}` }).allowed);
}

/** The turn's scope with a deny selector for each registered MCP id the asker does not hold: `mcp:<s>:*` for a server
 * (a server not held is denied whole, its held tools too), `mcp:<s>:<t>` for one tool. Nothing denied: the scope as it
 * was. Over 256 selectors, one server's tool denies are folded into its `mcp:<s>:*`, the most first (narrower, never
 * wider). Still over: { refused: true }. */
export function narrowToolScope(scope: ToolScope | undefined, registered: readonly string[], holds: (id: string) => boolean):
  { scope: ToolScope | undefined } | { refused: true } {
  const servers = new Set<string>();
  const tools = new Map<string, string[]>();
  for (const id of registered) {
    const ref = parseApiToolId(id);
    if (ref?.kind === "mcp-server" && !holds(id)) servers.add(ref.server);
    else if (ref?.kind === "mcp-tool" && !holds(id)) tools.set(ref.server, [...(tools.get(ref.server) ?? []), ref.tool]);
  }
  if (servers.size === 0 && tools.size === 0) return { scope };
  const denied = () => [...new Set([...(scope?.deny ?? []), ...[...servers].map((server) => `mcp:${server}:*`),
    ...[...tools].filter(([server]) => !servers.has(server)).flatMap(([server, names]) => names.map((name) => `mcp:${server}:${name}`))])];
  let deny = denied();
  for (const [server] of [...tools].sort((a, b) => b[1].length - a[1].length)) {
    if (deny.length <= MAX_SELECTORS) break;
    servers.add(server);
    deny = denied();
  }
  return deny.length > MAX_SELECTORS ? { refused: true } : { scope: { ...scope, deny } };
}

export interface ApiToolsDeps {
  store: Pick<Store, "bot">;
  /** The access host's turnToolScope: the bot's scope narrowed for the person key the turn acts for (null: nobody proven),
   * over the registered ids of `servers` only when given. */
  narrow?(scope: ToolScope | undefined, asker: string | null, servers?: readonly string[]): { scope: ToolScope | undefined } | { refused: true };
  /** The custom MCP servers set for the bot (Settings → MCP servers), started or not, lent ones too: a superset of what its
   * turns mount. */
  mounted?(bot: BotRecord): readonly string[];
}

export function createApiTools({ store, narrow, mounted }: ApiToolsDeps) {
  /** `asker`: the person key the turn provably acts for; none (a room's turn, the pre-claim re-check) is nobody's (S-5). */
  function toolScopeForTurn(botId: string, asker: string | null = null) {
    const bot = store.bot(botId);
    if (!bot) throw Object.assign(new Error("no such bot"), { status: 404 });
    const parsed = parseToolScope(bot.toolScope);
    if (!parsed.ok) throw Object.assign(new Error("This bot's tool selection is invalid. Open Access settings and save a valid selection before starting a turn."), { status: 409, code: "tool_scope" });
    // A bot with no tool selection is given one only for a registered server it mounts: any selection switches every engine
    // to its scoped mode for the whole turn (F2: unregistered tools keep today's rules).
    const servers = parsed.scope === undefined && mounted ? mounted(bot) : undefined;
    const narrowed = narrow ? narrow(parsed.scope, asker, servers) : { scope: parsed.scope };
    if ("refused" in narrowed) throw Object.assign(new Error("This conversation's tools can't be limited to your permissions: too many API tools are checked. An admin can remove some in Roles → APIs checked by role."), { status: 409, code: "tool_scope" });
    return narrowed.scope;
  }
  return { toolScopeForTurn };
}
