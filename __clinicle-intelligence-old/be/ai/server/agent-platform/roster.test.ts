import { describe, expect, it } from "vitest";

import type { AccessMapChange, PersonRoster } from "../../shared/access-map.ts";
import type { Audience, BotCapabilityConfig } from "../../shared/agent-platform.ts";
import { callTool, platformFixture, unscoped, type PlatformFixture } from "./platform.testkit.ts";
import type { Principal } from "./principal.ts";
import { orchestratorPrecedence } from "./roster.ts";

// V2 has no V1 Knowledge Base retrieval (agent-platform/knowledge-spaces.ts returns no passages), so the cases that
// read retrieved passages are skipped. They stay as V1 wrote them, ready for the day V1 retrieval is ported.
const V1_RETRIEVAL = false;

const DANA = "dana@clinic.test";

/** Operations (Alice, Carol) use Dosage; HR (Bob) uses Payroll; everyone may open the orchestrator and Reports, which has
 * no document knowledge. */
function clinic(delegation: Partial<BotCapabilityConfig["capabilities"]["delegation"]> = {}) {
  const fixture = platformFixture();
  const setup = fixture.knowledgeSetup();
  const named = (id: string, name: string) => { fixture.addBot(id, name); return id; };
  fixture.publish(named("dosage", "Dosage"), (config) => {
    config.capabilities.rag.knowledgeSpaceIds = [setup.opsSpace.id];
    config.access.teams = [setup.ops.id];
  }, "document");
  fixture.publish(named("payroll", "Payroll"), (config) => {
    config.capabilities.rag.knowledgeSpaceIds = [setup.hrSpace.id];
    config.access.teams = [setup.hrTeam.id];
  }, "document");
  fixture.publish(named("reports", "Reports"), (config) => { config.access.everyone = true; });
  fixture.publish(named("orchestrator", "Orchestrator"), (config) => {
    Object.assign(config.capabilities.delegation, delegation);
    config.access.everyone = true;
  }, "orchestrator");
  return { fixture, ...setup, roster: fixture.platform.roster };
}

function republishAccess(fixture: PlatformFixture, botId: string, edit: (access: Audience) => Audience) {
  const config = structuredClone(fixture.platform.registry.published(botId)!.config);
  config.access = edit(config.access);
  fixture.platform.registry.saveDraft(botId, config, fixture.people.admin);
  fixture.platform.registry.publish(botId, fixture.people.admin);
}

const person = (fixture: PlatformFixture, email: string): Principal => ({ workspaceId: fixture.workspaceId, kind: "person", id: `p_${email}`, email, admin: false });
const ids = (bots: ReadonlyArray<{ botId: string }>) => bots.map(({ botId }) => botId);

describe("delegation scope at runtime", () => {
  it("routes an accessible orchestrator to every other bot with document knowledge the person may use", async () => {
    const { fixture } = clinic();
    const { alice, bob } = fixture.people;
    expect(fixture.platform.authorizer.grantsFor(alice, "orchestrator")?.delegates).toEqual(["dosage"]);
    expect(fixture.platform.authorizer.grantsFor(bob, "orchestrator")?.delegates).toEqual(["payroll"]);
    expect(fixture.platform.authorizer.simulate(alice, "orchestrator").delegates.map(({ id }) => id)).toEqual(["dosage"]);

    const agents = await callTool(fixture, "orchestrator", alice, "list_agents", {});
    expect((agents.data as unknown as Array<{ id: string }>).map(({ id }) => id)).toEqual(["dosage"]);

    const start = (agent: string) => callTool(fixture, "orchestrator", alice, "start_workflow", {
      goal: "Check", steps: [{ id: "s1", agent_id: agent, kind: "knowledge_search", input: { query: "delivery" } }],
    });
    expect((await start("payroll")).text).toMatch(/may not delegate to payroll/);
    expect((await start("reports")).text).toMatch(/may not delegate to reports/);
    const started = await start("dosage");
    expect(started.error).toBe(false);
    await fixture.platform.engine.settled(started.data.run_id as string);

    expect(fixture.platform.delegationRefusal("orchestrator", "dosage", alice)).toBeNull();
    expect(fixture.platform.delegationRefusal("orchestrator", "payroll", alice)).toMatch(/does not allow/);
    expect(fixture.platform.delegationRefusal("orchestrator", "reports", alice)).toMatch(/does not allow/);
    expect(fixture.platform.delegationRefusal("orchestrator", "orchestrator", alice)).toMatch(/does not allow/);
  });

  it("never routes an accessible orchestrator to another orchestrator, even one with document knowledge", () => {
    const { fixture, roster, opsSpace } = clinic();
    fixture.addBot("front-desk", "Front desk");
    fixture.publish("front-desk", (config) => {
      config.capabilities.rag = { ...config.capabilities.rag, enabled: true, knowledgeSpaceIds: [opsSpace.id] };
      config.access.everyone = true;
    }, "orchestrator");
    const { alice } = fixture.people;
    expect(fixture.platform.authorizer.grantsFor(alice, "orchestrator")?.delegates).toEqual(["dosage"]);
    expect(fixture.platform.authorizer.grantsFor(alice, "front-desk")?.delegates).toEqual(["dosage"]);
    expect(fixture.platform.delegationRefusal("orchestrator", "front-desk", alice)).toMatch(/does not allow/);
    expect(fixture.platform.delegationRefusal("front-desk", "orchestrator", alice)).toMatch(/does not allow/);
    expect(roster.personRoster(alice)).toMatchObject({
      orchestrator: { botId: "front-desk" }, outranked: [{ botId: "orchestrator" }], bots: [{ botId: "dosage" }],
    });
  });

  it("keeps a listed orchestrator to its list, intersected with what the person may use", async () => {
    const { fixture } = clinic({ scope: "listed", agentIds: ["dosage", "payroll", "reports"] });
    const { alice, bob } = fixture.people;
    expect(fixture.platform.authorizer.grantsFor(alice, "orchestrator")?.delegates).toEqual(["dosage", "reports"]);
    expect(fixture.platform.authorizer.grantsFor(bob, "orchestrator")?.delegates).toEqual(["payroll", "reports"]);

    const agents = await callTool(fixture, "orchestrator", alice, "list_agents", {});
    expect((agents.data as unknown as Array<{ id: string }>).map(({ id }) => id)).toEqual(["dosage"]);
    const start = await callTool(fixture, "orchestrator", alice, "start_workflow", {
      goal: "Check", steps: [{ id: "s1", agent_id: "payroll", kind: "knowledge_search", input: { query: "leave" } }],
    });
    expect(start.text).toMatch(/may not delegate to payroll/);

    expect(fixture.platform.delegationRefusal("orchestrator", "reports", alice)).toBeNull();
    expect(fixture.platform.delegationRefusal("orchestrator", "payroll", alice)).toMatch(/does not allow/);
    expect(fixture.platform.delegationRefusal("orchestrator", "payroll", bob)).toBeNull();

    const roster = fixture.platform.roster.personRoster(alice);
    expect(roster.bots).toEqual([
      { botId: "dosage", name: "Dosage", description: "Dosage bot", documents: 1, warnings: [] },
      { botId: "reports", name: "Reports", description: "Reports bot", documents: 0, warnings: ["knowledgeOff"] },
    ]);
    expect(roster.unreachable).toEqual([]);
  });
});

describe("the per-person roster", () => {
  it("gives each person the first orchestrator they may open, stored order first, then by name", () => {
    const { fixture, roster, hrTeam } = clinic();
    fixture.addBot("front-desk", "Front desk");
    fixture.publish("front-desk", (config) => { config.access.everyone = true; }, "orchestrator");
    fixture.addBot("clinical", "Clinical");
    fixture.publish("clinical", (config) => { config.access.teams = [hrTeam.id]; }, "orchestrator");
    const { alice, bob } = fixture.people;

    expect(roster.personRoster(bob)).toMatchObject({
      orchestrator: { botId: "clinical", name: "Clinical" },
      outranked: [{ botId: "front-desk", name: "Front desk" }, { botId: "orchestrator", name: "Orchestrator" }],
    });
    expect(roster.personRoster(alice)).toMatchObject({ orchestrator: { botId: "front-desk" }, outranked: [{ botId: "orchestrator" }] });

    const ws = fixture.workspaceId;
    fixture.platform.db.run("INSERT INTO access_map_orchestrators (workspace_id, bot_id, position) VALUES (?, 'orchestrator', 0), (?, 'dosage', 1), (?, 'clinical', 2)", ws, ws, ws);
    expect(roster.personRoster(bob)).toMatchObject({
      orchestrator: { botId: "orchestrator" }, outranked: [{ botId: "clinical" }, { botId: "front-desk" }],
    });
    expect(roster.resolve(bob).orchestrator).toEqual({ botId: "orchestrator", name: "Orchestrator" });
    expect(roster.myOrchestrator(alice).orchestrator).toEqual({ botId: "orchestrator", name: "Orchestrator" });
    expect(ids(roster.resolve(alice).specialists)).toEqual(["dosage"]);
    expect(roster.resolve(fixture.people.stranger)).toEqual({ orchestrator: null, specialists: [] });
  });

  it("orders orchestrators by the stored order, then by name, and ignores ids that are not orchestrators", () => {
    const orchestrators = [{ botId: "b", name: "Beta" }, { botId: "a", name: "alpha" }, { botId: "c", name: "Gamma" }];
    expect(orchestratorPrecedence([], orchestrators)).toEqual(["a", "b", "c"]);
    expect(orchestratorPrecedence(["c", "gone", "c"], orchestrators)).toEqual(["c", "a", "b"]);
  });

  it.skipIf(!V1_RETRIEVAL)("gives each specialist only the passages in its spaces' page ranges", () => {
    const { fixture, roster } = clinic();
    fixture.addBot("formulary", "Formulary");
    fixture.knowledge.add("formulary", { name: "dosing.pdf", pages: [
      { page: 1, text: "Adult dosing of amoxicillin is 500 mg three times a day." },
      { page: 2, text: "Paediatric dosing of amoxicillin is weight based." },
      { page: 3, text: "Renal adjustment halves the dose." },
    ] } as never); // V1 store input
    fixture.knowledge.add("formulary", { name: "interactions.md", text: "Warfarin interacts with amoxicillin." });
    const pdf = fixture.knowledge.list("formulary").find(({ name }) => name === "dosing.pdf")!;
    const space = fixture.platform.spaces.save({
      name: "Paediatrics", classification: "internal", audience: { everyone: true, teams: [], people: [] },
      sources: [{ libraryBotId: "formulary", documentIds: [pdf.id], pages: [{ documentId: pdf.id, from: 2, to: 2 }] }],
    }, fixture.people.admin);
    fixture.addBot("paeds", "Paediatrics");
    fixture.publish("paeds", (config) => { config.capabilities.rag.knowledgeSpaceIds = [space.id]; config.access.everyone = true; }, "document");

    const paeds = roster.resolve(fixture.people.carol).specialists.find(({ botId }) => botId === "paeds")!;
    expect(paeds.documents.map(({ name }) => name)).toEqual(["dosing.pdf"]);
    const [document] = paeds.documents;
    expect(document!.passages.filter(Boolean).join(" ")).toMatch(/Paediatric dosing/);
    expect(document!.passages.every((text, index) => ((document as { passagePages?: number[] }).passagePages![index] === 2) === (text !== ""))).toBe(true);
    expect(roster.personRoster(fixture.people.carol).bots.find(({ botId }) => botId === "paeds")).toMatchObject({ documents: 1, warnings: [] });
  });

  it.skipIf(!V1_RETRIEVAL)("gives one document for the same file in two libraries, keeping the pages either space grants", () => {
    const { fixture, roster } = clinic();
    const pages = [{ page: 1, text: "Adult dosing of amoxicillin is 500 mg." }, { page: 2, text: "Paediatric dosing of amoxicillin is weight based." }];
    for (const library of ["north", "south"]) {
      fixture.addBot(library, library);
      fixture.knowledge.add(library, { name: "dosing.pdf", pages } as never);
    }
    const id = fixture.knowledge.list("north")[0]!.id;
    expect(fixture.knowledge.list("south")[0]!.id).toBe(id);
    const space = (library: string, page: number) => fixture.platform.spaces.save({
      name: library, classification: "internal", audience: { everyone: true, teams: [], people: [] },
      sources: [{ libraryBotId: library, documentIds: [], pages: [{ documentId: id, from: page, to: page }] }],
    }, fixture.people.admin).id;
    const spaces = [space("north", 1), space("south", 2)];
    fixture.addBot("dosing", "Dosing");
    fixture.publish("dosing", (config) => { config.capabilities.rag.knowledgeSpaceIds = spaces; config.access.everyone = true; }, "document");

    const dosing = roster.resolve(fixture.people.alice).specialists.find(({ botId }) => botId === "dosing")!;
    expect(dosing.documents.map((document) => document.id)).toEqual([id]);
    expect(dosing.documents[0]!.passages.join(" ")).toMatch(/Adult dosing.*Paediatric dosing/);
    expect(roster.personRoster(fixture.people.alice).bots.find(({ botId }) => botId === "dosing")).toMatchObject({ documents: 1 });
  });

  it("gives no orchestrator of their own to a principal without an email, while the admin preview still shows one", () => {
    const { fixture, roster } = clinic();
    for (const principal of [fixture.people.owner, fixture.people.routine, { ...person(fixture, DANA), email: null }]) {
      expect(roster.myOrchestrator(principal), principal.id).toEqual({ orchestrator: null, bots: [] });
    }
    expect(roster.personRoster(fixture.people.owner).orchestrator).toEqual({ botId: "orchestrator", name: "Orchestrator" });
    expect(roster.myOrchestrator(fixture.people.alice).orchestrator).toEqual({ botId: "orchestrator", name: "Orchestrator" });
  });

  it("warns when knowledge is off, no space is granted or no document is visible, and lists what the orchestrator cannot reach", () => {
    const { fixture, roster, policy, hrSpace } = clinic();
    const empty = fixture.platform.spaces.save({
      name: "Archive", classification: "internal", audience: { everyone: true, teams: [], people: [] },
      sources: [{ libraryBotId: "library", documentIds: [policy.id], pages: [{ documentId: policy.id, from: 5, to: 6 }] }],
    }, fixture.people.admin);
    fixture.addBot("shelf", "Shelf");
    fixture.publish("shelf", (config) => { config.capabilities.rag.knowledgeSpaceIds = [empty.id]; config.access.everyone = true; }, "document");
    fixture.addBot("triage", "Triage");
    fixture.publish("triage", (config) => { config.capabilities.rag.knowledgeSpaceIds = [hrSpace.id]; config.access.everyone = true; }, "document");

    const alice = roster.personRoster(fixture.people.alice);
    expect(alice).toEqual({
      person: { email: "alice@clinic.test", name: "alice@clinic.test" },
      groups: [{ id: expect.any(String), name: "Operations" }],
      orchestrator: { botId: "orchestrator", name: "Orchestrator" },
      outranked: [],
      bots: [
        { botId: "dosage", name: "Dosage", description: "Dosage bot", documents: 1, warnings: [] },
        { botId: "shelf", name: "Shelf", description: "Shelf bot", documents: 0, warnings: ["noDocuments"] },
        { botId: "triage", name: "Triage", description: "Triage bot", documents: 0, warnings: ["noSpaces"] },
      ],
      unreachable: [{ botId: "reports", name: "Reports", description: "Reports bot", documents: 0, warnings: ["knowledgeOff"] }],
    } satisfies PersonRoster);
    expect(roster.personRoster(fixture.people.bob).bots.find(({ botId }) => botId === "triage")).toMatchObject({ documents: 1, warnings: [] });
  });

  it("drops a bot at once when the person leaves the group that grants it", () => {
    const { fixture, roster, ops } = clinic();
    const { alice } = fixture.people;
    expect(ids(roster.resolve(alice).specialists)).toEqual(["dosage"]);
    expect(ids(roster.myOrchestrator(alice).bots)).toEqual(["dosage"]);
    fixture.platform.teams.save({ name: "Operations", members: ["carol@clinic.test"] }, fixture.people.admin, ops.id);
    expect(roster.resolve(alice).specialists).toEqual([]);
    expect(roster.myOrchestrator(alice).bots).toEqual([]);
    expect(roster.personRoster(alice).groups).toEqual([]);
  });

  it("never lists a bot the person may not use, whatever the orchestrator lists", () => {
    for (const delegation of [{}, { scope: "listed" as const, agentIds: ["dosage", "payroll", "reports"] }]) {
      const { fixture, roster } = clinic(delegation);
      for (const principal of [...Object.values(fixture.people), person(fixture, DANA)]) {
        for (const { botId } of [...roster.myOrchestrator(principal).bots, ...roster.resolve(principal).specialists]) {
          expect(fixture.platform.authorizer.invokable(principal, botId), `${botId} for ${principal.id}`).toBe(true);
        }
      }
    }
  });
});

describe("the preview of staged map changes", () => {
  function staged(fixture: PlatformFixture) {
    fixture.addBot("front-desk", "Front desk");
    fixture.publish("front-desk", () => undefined, "orchestrator");
    const shared = fixture.platform.spaces.save({
      name: "Shared", classification: "internal", audience: { everyone: true, teams: [], people: [] },
      sources: [{ libraryBotId: "library", documentIds: [] }],
    }, fixture.people.admin);
    fixture.addBot("guide", "Guide");
    fixture.publish("guide", (config) => { config.capabilities.rag.knowledgeSpaceIds = [shared.id]; }, "document");
    const changes: AccessMapChange[] = [
      { kind: "createTeam", teamId: "new:pharmacy", name: "Pharmacy", color: "teal", description: "Dispensary" },
      { kind: "addMember", teamId: "new:pharmacy", email: "Dana@Clinic.test" },
      { kind: "grant", botId: "guide", target: { kind: "team", id: "new:pharmacy" } },
      { kind: "grant", botId: "front-desk", target: { kind: "team", id: "new:pharmacy" } },
      { kind: "grant", botId: "payroll", target: { kind: "person", email: DANA } },
      { kind: "orderOrchestrators", botIds: ["front-desk", "orchestrator"] },
    ];
    return changes;
  }

  it("equals what the person gets once the same changes are published, and writes nothing", () => {
    const { fixture, roster } = clinic();
    const changes = staged(fixture);
    const before = roster.personRoster(DANA);
    const versions = fixture.platform.registry.versions("guide").length;
    const preview = roster.personRoster(DANA, roster.staged(changes));

    expect(preview).toMatchObject({
      groups: [{ id: "new:pharmacy", name: "Pharmacy" }],
      orchestrator: { botId: "front-desk" }, outranked: [{ botId: "orchestrator" }],
    });
    expect(ids(preview.bots)).toEqual(["guide", "payroll"]);
    expect(roster.personRoster(DANA)).toEqual(before);
    expect(before.orchestrator?.botId).toBe("orchestrator");
    expect(fixture.platform.registry.versions("guide")).toHaveLength(versions);
    expect(fixture.platform.teams.list().map(({ name }) => name)).toEqual(["HR", "Operations"]);
    expect(unscoped(fixture.platform.db).all("SELECT * FROM access_map_orchestrators")).toEqual([]);

    const pharmacy = fixture.platform.teams.save({ name: "Pharmacy", members: [DANA] }, fixture.people.admin);
    const addTeam = (access: Audience) => ({ ...access, teams: [...access.teams, pharmacy.id] });
    republishAccess(fixture, "guide", addTeam);
    republishAccess(fixture, "front-desk", addTeam);
    republishAccess(fixture, "payroll", (access) => ({ ...access, people: [...access.people, DANA] }));
    const ws = fixture.workspaceId;
    fixture.platform.db.run("INSERT INTO access_map_orchestrators (workspace_id, bot_id, position) VALUES (?, 'front-desk', 0), (?, 'orchestrator', 1)", ws, ws);

    const published = roster.personRoster(DANA);
    expect({ ...preview, groups: preview.groups.map((group) => ({ ...group, id: pharmacy.id })) }).toEqual(published);
    expect(roster.personRoster(person(fixture, DANA))).toEqual(published);
  });

  it("shows a staged removal from a group in the preview only", () => {
    const { fixture, roster, ops } = clinic();
    const { alice } = fixture.people;
    const preview = roster.personRoster(alice, roster.staged([{ kind: "removeMember", teamId: ops.id, email: "alice@clinic.test" }]));
    expect(preview.bots).toEqual([]);
    expect(preview.groups).toEqual([]);
    expect(ids(roster.personRoster(alice).bots)).toEqual(["dosage"]);
  });
});
