// API tools checked by role (SPEC-P34 P4 §3.2, §4 tests 7, 14 and 15): an id's three shapes, who holds one, and the deny
// selectors a turn's scope gains for the registered MCP servers and tools its asker does not hold, which every engine's MCP
// builder applies (shared/tool-scope.ts, drivers/pi-mcp-servers.ts). Made-up people only.
import { describe, expect, it } from "vitest";

import { canUseMcpServer, type ToolScope } from "../../shared/tool-scope.ts";
import { buildMcpServers } from "../drivers/pi-mcp-servers.ts";
import { createApiTools, holdsApiTool, narrowToolScope, parseApiToolId } from "./api-tools.ts";
import type { PersonFacts } from "./facts.ts";
import { resolveGrants } from "./resolve.ts";
import type { StoredGrant } from "./store.ts";

const ROLE = "r_receptionxxxxxxx";
const facts = (id: string, appRole: PersonFacts["appRole"], clinicRoles: string[] = []): PersonFacts =>
  ({ id, email: `${id.slice(2)}@clinic.example`, status: "active", appRole, ownerAuthority: false, heads: [], departments: ["Ops"], clinicRoles });
const tool = (id: string, effect: "allow" | "deny" = "allow"): StoredGrant => ({ key: "clinic-data.use", scope: "all", item: { kind: "api-tool", id }, effect });
const held = (person: PersonFacts, grants: Record<string, StoredGrant[]> = {}) => resolveGrants(person, { grantsOf: (kind, id) => grants[`${kind}:${id}`] ?? [] });

describe("an API tool's id", () => {
  it("is a task tool's, a whole custom MCP server's or one of its tools'; anything else is no id", () => {
    expect(["tool_3f2a-9c1d0e7b", "mcp:clinic_api", "mcp:clinic_api:patients.search"].map(parseApiToolId)).toEqual([
      { kind: "task", id: "tool_3f2a-9c1d0e7b" }, { kind: "mcp-server", server: "clinic_api" }, { kind: "mcp-tool", server: "clinic_api", tool: "patients.search" },
    ]);
    for (const bad of ["t_lookup", "tool_", "mcp:", "mcp:Clinic", "mcp:clinic_api:*", "mcp:clinic_api:a:b", "mcp:clinic_api:a b", `mcp:${"a".repeat(33)}`]) {
      expect([bad, parseApiToolId(bad)]).toEqual([bad, null]);
    }
  });
});

describe("holdsApiTool (§4 test 7)", () => {
  it("holds an MCP tool through its server, not Staff at `in` without an item, an admin at `all`, and a person's untick wins", () => {
    const nurse = facts("u_nurse", "staff", [ROLE]);
    expect(holdsApiTool(held(nurse, { [`role:${ROLE}`]: [tool("mcp:clinic_api")] }), "mcp:clinic_api:patients_search")).toBe(true);
    expect(holdsApiTool(held(nurse), "mcp:clinic_api")).toBe(false);
    expect(holdsApiTool(held(facts("u_admin", "admin")), "mcp:clinic_api:patients_search")).toBe(true);
    const unticked = { [`role:${ROLE}`]: [tool("mcp:clinic_api")], "person:u_nurse": [tool("mcp:clinic_api:patients_search", "deny")] };
    expect([holdsApiTool(held(nurse, unticked), "mcp:clinic_api:patients_search"), holdsApiTool(held(nurse, unticked), "mcp:clinic_api")]).toEqual([false, true]);
    expect(holdsApiTool(held(nurse, { [`role:${ROLE}`]: [tool("tool_lookup")] }), "tool_lookup")).toBe(true);
  });
});

describe("narrowToolScope (§4 test 14)", () => {
  const none = () => false;

  it("denies a server not held whole, one tool not held alone, keeps the bot's own lists and leaves the scope as it was when nothing is denied", () => {
    const server = narrowToolScope(undefined, ["mcp:srv", "tool_lookup"], none);
    expect(server).toEqual({ scope: { deny: ["mcp:srv:*"] } });
    expect(canUseMcpServer("scope" in server ? server.scope : null, "srv")).toBe(false);
    const one = narrowToolScope(undefined, ["mcp:srv:send"], none);
    expect(one).toEqual({ scope: { deny: ["mcp:srv:send"] } });
    expect(canUseMcpServer("scope" in one ? one.scope : null, "srv")).toBe(true);
    const bot: ToolScope = { allow: ["native:*", "mcp:srv:*"], deny: ["mcp:srv:delete"] };
    expect(narrowToolScope(bot, ["mcp:srv:send", "mcp:other"], none)).toEqual({ scope: { allow: ["native:*", "mcp:srv:*"], deny: ["mcp:srv:delete", "mcp:other:*", "mcp:srv:send"] } });
    // A server denied whole needs none of its tools denied too.
    expect(narrowToolScope(undefined, ["mcp:srv", "mcp:srv:send"], none)).toEqual({ scope: { deny: ["mcp:srv:*"] } });
    const kept = narrowToolScope(bot, ["mcp:srv", "tool_lookup"], () => true);
    expect("scope" in kept && kept.scope).toBe(bot);
    expect(narrowToolScope(undefined, [], none)).toEqual({ scope: undefined });
  });

  it("over 256 selectors folds one server's tool denies into its whole server, the widest first, and refuses what still does not fit", () => {
    const many = (server: string, count: number) => Array.from({ length: count }, (_, i) => `mcp:${server}:t${i}`);
    expect(narrowToolScope(undefined, [...many("big", 200), ...many("small", 100)], none)).toEqual({ scope: { deny: ["mcp:big:*", ...many("small", 100)] } });
    expect(narrowToolScope(undefined, [...many("big", 200), ...many("small", 100)], (id) => id.startsWith("mcp:big:"))).toEqual({ scope: { deny: many("small", 100) } });
    const full: ToolScope = { deny: many("own", 256) };
    expect(narrowToolScope(full, ["mcp:srv"], none)).toEqual({ refused: true });
  });
});

describe("toolScopeForTurn (§4 test 15)", () => {
  const custom = { srv: { command: "node", args: ["srv.js"], env: {} }, other: { command: "node", args: ["other.js"], env: {} } };

  it("gives the turn its asker's narrowed scope, which drops the server from the MCP config, and refuses a scope too wide to narrow", () => {
    let toolScope: unknown;
    const asked: Array<string | null> = [];
    const { toolScopeForTurn } = createApiTools({
      store: { bot: (id) => (id === "b1" ? { toolScope } as never : null) },
      narrow: (scope, asker) => { asked.push(asker); return asker === "refused" ? { refused: true } : narrowToolScope(scope, ["mcp:srv"], () => asker === "p_admin"); },
    });
    const staffScope = toolScopeForTurn("b1", "p_nurse");
    expect(Object.keys(buildMcpServers({ threadId: "t", text: "hi", toolScope: staffScope, integrations: { custom } }) ?? {})).toEqual(["other"]);
    expect(Object.keys(buildMcpServers({ threadId: "t", text: "hi", toolScope: toolScopeForTurn("b1", "p_admin"), integrations: { custom } }) ?? {})).toEqual(["srv", "other"]);
    expect(toolScopeForTurn("b1")).toEqual({ deny: ["mcp:srv:*"] });
    expect(asked).toEqual(["p_nurse", "p_admin", null]);
    expect(() => toolScopeForTurn("b1", "refused")).toThrow(expect.objectContaining({ status: 409, code: "tool_scope", message: expect.stringMatching(/too many API tools are checked/) }));
    toolScope = { allow: "nope" };
    expect(() => toolScopeForTurn("b1", "p_admin")).toThrow(expect.objectContaining({ status: 409, code: "tool_scope" }));
    expect(() => toolScopeForTurn("gone", "p_admin")).toThrow(expect.objectContaining({ status: 404 }));
  });

  it("leaves a bot with no tool selection without one when it mounts none of the registered servers it is narrowed for (F2: unregistered tools keep today's rules)", () => {
    let toolScope: unknown;
    let mounts: string[] = [];
    const asked: unknown[] = [];
    const { toolScopeForTurn } = createApiTools({
      store: { bot: (id) => (id === "b1" ? { toolScope } as never : null) },
      mounted: () => mounts,
      narrow: (scope, _asker, servers) => { asked.push(servers); return narrowToolScope(scope, ["mcp:srv", "mcp:other:send"].filter((id) => !servers || servers.includes(id.split(":")[1]!)), () => false); },
    });
    expect(toolScopeForTurn("b1", "p_nurse")).toBeUndefined();
    mounts = ["srv"];
    expect(toolScopeForTurn("b1", "p_nurse")).toEqual({ deny: ["mcp:srv:*"] });
    toolScope = { allow: ["native:*"] };
    expect(toolScopeForTurn("b1", "p_nurse"), "a bot's own selection is narrowed for every registered server").toEqual({ allow: ["native:*"], deny: ["mcp:srv:*", "mcp:other:send"] });
    expect(asked).toEqual([[], ["srv"], undefined]);
  });
});
