// The authorizer's host hooks (a clinic's, host/clinic-principal.ts): `usable` narrows who may use a bot on top of its
// published audience (R3), `ownOnly` keeps people's platform work their own on a shared clinic (R4), and `denied` takes
// one person off one item whatever its audience (roles-and-access §B-3.7 item 6).
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { createPeopleHost } from "../host/people-host.ts";
import { createPeopleStore, PEOPLE_FILE } from "../people-store.ts";
import { removeTempDir } from "../testing/cleanup.ts";
import { callTool, platformFixture, toolNames, type PlatformFixture } from "./platform.testkit.ts";
import type { Principal } from "./principal.ts";

function sqlBot(fixture: PlatformFixture, botId = "reporter") {
  const { connector, mapping } = fixture.sqlSetup();
  fixture.publish(botId, (config) => {
    config.access.everyone = true;
    config.capabilities.sqlKnowledge.mappingSetIds = [mapping.id];
    Object.assign(config.capabilities.sqlExecution, { connectorId: connector.id, mappingSetIds: [mapping.id], allowedObjects: ["dbo.vw_DeliveryDaily"] });
  }, "analytics");
}

describe("usable: a bot's governed tools need the host's rule as well as the audience (R3)", () => {
  const walls = (principal: Principal, botId: string) => !(principal.email === "bob@clinic.test" && botId === "reporter");

  it("gives a person the host keeps from the bot no grants, no tools, no SQL and no delegation, even with an Everyone audience", async () => {
    const fixture = platformFixture({ usable: walls });
    sqlBot(fixture);
    const { alice, bob } = fixture.people;
    expect(fixture.platform.authorizer.grantsFor(bob, "reporter")).toBeNull();
    expect(fixture.platform.authorizer.invokable(bob, "reporter")).toBe(false);
    expect(fixture.platform.authorizer.simulate(bob, "reporter").invoke.allowed).toBe(false);
    expect(await toolNames(fixture, "reporter", bob)).toEqual([]);
    expect((await callTool(fixture, "reporter", bob, "sql_query", { sql: "SELECT Day FROM dbo.vw_DeliveryDaily" })).error).toBe(true);
    expect(fixture.driver.calls).toHaveLength(0);
    expect(fixture.platform.delegationRefusal("legacy", "reporter", bob)).toMatch(/may not use that agent/);
    // Alice, whom the host lets through, keeps exactly what the audience gives.
    expect(fixture.platform.authorizer.grantsFor(alice, "reporter")?.sql).not.toBeNull();
    expect(await toolNames(fixture, "reporter", alice)).toEqual(["conversation_context", "data_ask", "sql_query", "sql_schema"]);
    expect(fixture.platform.delegationRefusal("legacy", "reporter", alice)).toBeNull();
  });

  it("keeps an orchestrator's 'accessible' delegates to the bots the host lets the person use", () => {
    const fixture = platformFixture({ usable: (principal, botId) => !(principal.email === "bob@clinic.test" && botId === "doc-a") });
    const { opsSpace } = fixture.knowledgeSetup();
    for (const id of ["doc-a", "doc-b"]) {
      fixture.publish(id, (config) => { config.access.everyone = true; config.capabilities.rag.knowledgeSpaceIds = [opsSpace.id]; }, "document");
    }
    fixture.publish("chief", (config) => { config.access.everyone = true; }, "orchestrator");
    expect(fixture.platform.authorizer.grantsFor(fixture.people.alice, "chief")?.delegates).toEqual(["doc-a", "doc-b"]);
    expect(fixture.platform.authorizer.grantsFor(fixture.people.bob, "chief")?.delegates).toEqual(["doc-b"]);
  });

  it("changes nothing without the hook (main's behaviour)", async () => {
    const fixture = platformFixture();
    sqlBot(fixture);
    expect(await toolNames(fixture, "reporter", fixture.people.bob)).toEqual(["conversation_context", "data_ask", "sql_query", "sql_schema"]);
  });
});

describe("ownOnly: no team memory, no team workflow history and no platform workflows on a shared clinic (R4)", () => {
  function teamBots(fixture: PlatformFixture) {
    const { opsSpace, ops } = fixture.knowledgeSetup();
    fixture.publish("doc-bot", (config) => { config.access.everyone = true; config.capabilities.rag.knowledgeSpaceIds = [opsSpace.id]; }, "document");
    fixture.publish("teamwork", (config) => {
      config.access.everyone = true;
      config.capabilities.rag = { ...config.capabilities.rag, enabled: true, knowledgeSpaceIds: [opsSpace.id] };
      config.capabilities.delegation = { ...config.capabilities.delegation, enabled: true };
      config.capabilities.longTermMemory = { ...config.capabilities.longTermMemory, enabled: true, access: "read_write", scopes: ["user", "team"] };
      config.capabilities.workflowContext = { enabled: true, history: "team" };
      config.capabilities.episodicMemory = { ...config.capabilities.episodicMemory, enabled: true, access: "read_write", scope: "team" };
      config.capabilities.delegation.agentIds = ["doc-bot"];
      config.capabilities.sqlKnowledge.enabled = false;
      config.capabilities.sqlExecution.enabled = false;
      config.capabilities.taskExecution.enabled = false;
    }, "hybrid");
    return { ops };
  }

  it("narrows every team scope to the person's own and drops start_workflow, keeping delegation for hand-offs", async () => {
    let own = true;
    const fixture = platformFixture({ ownOnly: () => own });
    const { ops } = teamBots(fixture);
    const { alice, carol } = fixture.people;
    const grants = fixture.platform.authorizer.grantsFor(alice, "teamwork")!;
    expect(grants.workflowHistory).toBe("own");
    expect(grants.longTerm.scopes).toEqual(["user"]);
    expect(grants.episodic.scopes).toEqual(["user"]);
    // Our own hand-offs (coordinate_bots) still pass the published delegation rule.
    expect(grants.delegates).toEqual(["doc-bot"]);
    expect(fixture.platform.delegationRefusal("teamwork", "doc-bot", alice)).toBeNull();
    const names = await toolNames(fixture, "teamwork", alice);
    for (const gone of ["list_agents", "start_workflow", "workflow_status"]) expect(names).not.toContain(gone);
    expect(names).toContain("workflow_history");
    expect((await callTool(fixture, "teamwork", alice, "start_workflow", { goal: "x", steps: [] })).text).toMatch(/not enabled/);
    expect((await callTool(fixture, "teamwork", alice, "memory_save", { content: "Ops meets on Tuesdays.", scope: "team", team: ops.id })).error).toBe(true);

    // A run of a teammate's stays out of Alice's workflow history.
    const run = fixture.platform.engine.start(carol, "teamwork", { goal: "Carol's private goal", steps: [{ id: "a", agent_id: "doc-bot", kind: "knowledge_search", input: { query: "delivery" } }] });
    await fixture.platform.engine.settled(run.id);
    const history = await callTool(fixture, "teamwork", alice, "workflow_history", {}, "gen-history");
    expect(JSON.stringify(history.data)).not.toMatch(/Carol's private goal/);

    // Off a shared clinic, main's behaviour: team scopes and platform workflows as configured.
    own = false;
    const open = fixture.platform.authorizer.grantsFor(alice, "teamwork")!;
    expect([open.workflowHistory, open.longTerm.scopes, open.episodic.scopes]).toEqual(["team", ["user", "team"], ["user", "team"]]);
    expect(await toolNames(fixture, "teamwork", alice, "gen-open")).toEqual(expect.arrayContaining(["list_agents", "start_workflow", "workflow_status"]));
    expect(JSON.stringify((await callTool(fixture, "teamwork", alice, "workflow_history", {}, "gen-open")).data)).toMatch(/Carol's private goal/);
  });
});

describe("denied: a person's untick from one item holds whatever its audience (roles-and-access §B-3.7 item 6)", () => {
  it("takes a mapping set off that person alone, says why in the simulator, and changes nothing without the hook", async () => {
    const fixture = platformFixture({ denied: (principal, kind) => principal.email === "bob@clinic.test" && kind === "mapping-set" });
    sqlBot(fixture);
    const { alice, bob } = fixture.people;
    const view = fixture.platform.authorizer.simulate(bob, "reporter");
    expect(view.mappingSets.map(({ decision }) => decision)).toEqual([{ allowed: false, reason: "Removed for this person." }]);
    expect(fixture.platform.authorizer.grantsFor(bob, "reporter")?.sql).toBeNull();
    expect(await toolNames(fixture, "reporter", bob)).toEqual(["conversation_context"]);
    expect(await toolNames(fixture, "reporter", alice)).toEqual(["conversation_context", "data_ask", "sql_query", "sql_schema"]);
    const open = platformFixture();
    sqlBot(open);
    expect(await toolNames(open, "reporter", open.people.bob)).toEqual(["conversation_context", "data_ask", "sql_query", "sql_schema"]);
  });
});

describe("granted: a clinic role's grant of an item adds to its audience (SPEC-P34 P4 §3.2, §4 tests 8 and 9)", () => {
  const roleGrants = (principal: Principal) => principal.email === "bob@clinic.test";
  let opsId = "";

  it("8: a mapping set Bob's audience leaves out is his through his role, his own untick still wins, and Alice keeps her audience's", async () => {
    let unticked = false;
    const fixture = platformFixture({ granted: (principal, kind) => roleGrants(principal) && kind === "mapping-set", denied: (principal, kind) => unticked && roleGrants(principal) && kind === "mapping-set" });
    fixture.knowledgeSetup();
    sqlBot(fixture);
    const { alice, bob, carol } = fixture.people;
    expect(fixture.platform.authorizer.simulate(bob, "reporter").mappingSets.map(({ decision }) => decision)).toEqual([{ allowed: true }]);
    expect(await toolNames(fixture, "reporter", bob)).toEqual(["conversation_context", "data_ask", "sql_query", "sql_schema"]);
    expect(await toolNames(fixture, "reporter", alice)).toEqual(["conversation_context", "data_ask", "sql_query", "sql_schema"]);
    expect(fixture.platform.authorizer.simulate(fixture.people.admin, "reporter").mappingSets.map(({ decision }) => decision))
      .toEqual([{ allowed: false, reason: "This person is not granted this mapping set." }]);
    unticked = true;
    expect(fixture.platform.authorizer.simulate(bob, "reporter").mappingSets.map(({ decision }) => decision)).toEqual([{ allowed: false, reason: "Removed for this person." }]);
    expect(fixture.platform.authorizer.grantsFor(carol, "reporter")?.sql).not.toBeNull();
  });

  it("9: knowledge spaces' documentsFor and readable follow the same or, and so does the authorizer", () => {
    const fixture = platformFixture({ granted: (principal, kind, id) => roleGrants(principal) && kind === "knowledge-space" && id === opsId });
    const { opsSpace, hrSpace } = fixture.knowledgeSetup();
    opsId = opsSpace.id;
    fixture.publish("doc-bot", (config) => { config.access.everyone = true; config.capabilities.rag.knowledgeSpaceIds = [opsSpace.id, hrSpace.id]; }, "document");
    const { alice, bob } = fixture.people;
    const { spaces } = fixture.platform;
    expect([spaces.readable(opsSpace.id, bob), spaces.readable(hrSpace.id, bob), spaces.readable(hrSpace.id, alice)]).toEqual([true, true, false]);
    const found = spaces.documentsFor(bob, [opsSpace.id, hrSpace.id]);
    expect([[...new Set(found.found.map(({ spaceId }) => spaceId))].sort(), found.denied]).toEqual([[opsSpace.id, hrSpace.id].sort(), []]);
    expect(spaces.documentsFor(alice, [opsSpace.id, hrSpace.id]).denied).toEqual([hrSpace.id]);
    expect(fixture.platform.authorizer.grantsFor(bob, "doc-bot")?.spaces).toEqual([opsSpace.id, hrSpace.id]);
    expect(fixture.platform.authorizer.grantsFor(alice, "doc-bot")?.spaces).toEqual([opsSpace.id]);
  });
});

describe("denied: a registered task tool is used only by those who hold it (SPEC-P34 P4 §3.2, §4 test 13)", () => {
  it("removes it for staff without a grant and for a routine, gives it with a role's grant, and leaves an unregistered tool as today", async () => {
    const dir = mkdtempSync(join(tmpdir(), "omb-registered-tool-"));
    const people = createPeopleStore(join(dir, PEOPLE_FILE), { now: () => 1_000 });
    try {
      const owner = people.create({ email: "owner@clinic.test", role: "owner" });
      const bob = people.create({ email: "bob@clinic.test", role: "staff" });
      people.create({ email: "alice@clinic.test", role: "staff" });
      people.setMeta("migrated_at", "1");
      const host = createPeopleHost({ people, signInList: () => ({ admins: [], members: [] }), excluded: () => false });
      const fixture = platformFixture({ denied: (principal, kind, id) => host.itemDenied(principal, { kind, id }) });
      const tool = fixture.platform.actions.saveTool({ name: "Ticketing", kind: "follow_up" }, fixture.people.admin);
      fixture.publish("task-bot", (config) => { config.access.everyone = true; config.capabilities.taskExecution.toolIds = [tool.id]; }, "workflow");
      const { alice, routine } = fixture.people;
      const decision = (principal: Principal) => fixture.platform.authorizer.simulate(principal, "task-bot").tools.map((one) => one.decision);
      expect(decision(alice)).toEqual([{ allowed: true, detail: "Each action needs approval" }]);
      expect(fixture.platform.authorizer.grantsFor(routine, "task-bot")?.tools).toEqual([tool.id]);

      let version = people.permissions.write(0, { kind: "apiTool.set", id: tool.id, name: "Ticketing" }, owner.id);
      expect(decision(alice)).toEqual([{ allowed: false, reason: "Removed for this person." }]);
      expect((await callTool(fixture, "task-bot", alice, "request_action", { tool_id: tool.id, title: "Open a ticket" })).error).toBe(true);
      expect(fixture.platform.authorizer.grantsFor(routine, "task-bot")?.tools).toEqual([]);

      version = people.permissions.write(version, { kind: "batch", writes: [
        { kind: "role.create", id: "r_ticketsxxxxxxxxx", name: "Tickets", description: "" },
        { kind: "grants", subject: { kind: "role", id: "r_ticketsxxxxxxxxx" }, set: [{ key: "clinic-data.use", scope: "all", item: { kind: "api-tool", id: tool.id }, effect: "allow" }] },
        { kind: "members", roleId: "r_ticketsxxxxxxxxx", add: [bob.id], remove: [] },
      ] }, owner.id);
      expect([decision(fixture.people.bob), decision(alice)]).toEqual([[{ allowed: true, detail: "Each action needs approval" }], [{ allowed: false, reason: "Removed for this person." }]]);
      expect((await callTool(fixture, "task-bot", fixture.people.bob, "request_action", { tool_id: tool.id, title: "Open a ticket" })).error).toBe(false);

      people.permissions.write(version, { kind: "apiTool.delete", id: tool.id }, owner.id);
      expect(decision(alice)).toEqual([{ allowed: true, detail: "Each action needs approval" }]);
    } finally {
      people.close();
      await removeTempDir(dir);
    }
  });
});

describe("toolCreated: a task tool made through the platform reaches the host once (SPEC-P34 S34-2)", () => {
  it("tells the host of a new tool, never of an edit", () => {
    const created: unknown[] = [];
    const fixture = platformFixture({ toolCreated: (tool) => { created.push(tool); } });
    const tool = fixture.platform.actions.saveTool({ name: "Ticketing", kind: "follow_up" }, fixture.people.admin);
    fixture.platform.actions.saveTool({ name: "Tickets", kind: "follow_up" }, fixture.people.admin, tool.id);
    expect(created).toEqual([{ id: tool.id, name: "Ticketing" }]);
  });
});
