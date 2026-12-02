// Merge decisions E2, R6 and the data defaults on main's governed SQL registry: a connector's tier, one connection per
// locked bot, publish refused where finance or restricted data may not sit, second-admin approval, restricted memory
// taint, schema-only profiling on restricted connections and the clinic snapshot cap.
import { describe, expect, it } from "vitest";

import { callTool, platformFixture, unscoped, type PlatformFixture } from "./platform.testkit.ts";
import { principalLabel } from "./principal.ts";
import type { SqlDataRules } from "./sql-connectors.ts";

const CONNECTOR = { host: "sql.clinic.test", database: "Weller", username: "reader", password: "s3cret-pass" };
const OBJECTS = [{ name: "dbo.ci_payments", description: "Payments", columns: [{ name: "Amount", description: "" }, { name: "PatientName", description: "" }] }];

function setup(rules: SqlDataRules = {}) {
  const fixture = platformFixture({ dataRules: rules });
  const { platform, people } = fixture;
  const connector = (name: string, tier?: "general" | "finance" | "restricted") => platform.sql.saveConnector({ name, ...CONNECTOR, ...(tier ? { tier } : {}) }, people.admin);
  const mapping = (connectorId: string, by = people.admin) => platform.sql.saveMappingSet({ connectorId, name: `Set ${connectorId}`, audience: { everyone: true, teams: [], people: [] },
    definition: { domain: "Clinic", objects: OBJECTS, definitions: [], templates: [] } }, by);
  return { ...fixture, connector, mapping };
}

/** The error-level validation messages a refused publish carried. */
function refusedIssues(publish: () => unknown): string[] {
  try { publish(); } catch (error) {
    return ((error as { issues?: Array<{ level: string; message: string }> }).issues ?? []).filter(({ level }) => level === "error").map(({ message }) => message);
  }
  return [];
}

function sqlBot(fixture: PlatformFixture, botId: string, connectorId: string, mappingSetIds: string[], knowledge: string[] = [], options: { everyone?: boolean; memory?: boolean } = {}) {
  return fixture.publish(botId, (config) => {
    config.access.everyone = options.everyone ?? true;
    config.capabilities.sqlKnowledge = { enabled: true, mappingSetIds: knowledge.length ? knowledge : mappingSetIds };
    Object.assign(config.capabilities.sqlExecution, { enabled: true, connectorId, mappingSetIds, allowedObjects: ["dbo.ci_payments"] });
    if (options.memory) config.capabilities.longTermMemory = { ...config.capabilities.longTermMemory, enabled: true, access: "read_write", scopes: ["user", "team"] };
  }, "analytics");
}

describe("connector tier (E2)", () => {
  it("is general by default, set on save, kept when an edit leaves it out, and audited", () => {
    const { platform, people, connector } = setup();
    const plain = connector("Weller");
    expect(plain.tier).toBe("general");
    const finance = connector("Ledger", "finance");
    expect(platform.sql.connector(finance.id)?.tier).toBe("finance");
    platform.sql.saveConnector({ name: "Ledger", ...CONNECTOR, password: undefined }, people.admin, finance.id);
    expect(platform.sql.connector(finance.id)?.tier, "an edit without a tier keeps it").toBe("finance");
    platform.sql.saveConnector({ name: "Weller", ...CONNECTOR, tier: "restricted" }, people.admin, plain.id);
    expect(platform.sql.listConnectors().map(({ name, tier }) => [name, tier])).toEqual([["Ledger", "finance"], ["Weller", "restricted"]]);
    const saves = platform.audit.list({ targetId: plain.id }).filter(({ action }) => action === "sql.connector.save");
    expect(saves.map(({ detail }) => detail)).toEqual(expect.arrayContaining([expect.objectContaining({ tier: "restricted", tierFrom: "general" })]));
    expect(() => platform.sql.saveConnector({ name: "Bad", ...CONNECTOR, tier: "secret" }, people.admin)).toThrow(/host, port/);
  });

  it("locks a bot whose published grant reaches a finance or restricted connector, schema knowledge included, read live", () => {
    const fixture = setup();
    const { platform, people, connector, mapping } = fixture;
    const general = connector("Weller");
    const set = platform.sql.approveMappingSet(mapping(general.id).id, people.admin);
    sqlBot(fixture, "desk", general.id, [set.id]);
    const config = () => platform.registry.published("desk")!.config;
    expect(platform.sql.lockedTiersOf(config())).toEqual([]);
    platform.sql.saveConnector({ name: "Weller", ...CONNECTOR, tier: "restricted" }, people.admin, general.id);
    expect(platform.sql.lockedTiersOf(config()), "a tier change applies to bots already published").toEqual(["restricted"]);
  });

  it("refuses a tier that would lock a bot published outside a department (General, a Chief, someone's own)", () => {
    const misplaced = new Set(["front"]);
    const fixture = setup({ misplaced: (botId) => misplaced.has(botId) });
    const { platform, people, connector, mapping } = fixture;
    const weller = connector("Weller");
    const set = platform.sql.approveMappingSet(mapping(weller.id).id, people.admin);
    sqlBot(fixture, "front", weller.id, [set.id]);
    expect(() => platform.sql.saveConnector({ name: "Weller", ...CONNECTOR, tier: "finance" }, people.admin, weller.id)).toThrow(/only to a bot in a department/);
    expect(platform.sql.connector(weller.id)?.tier).toBe("general");
    misplaced.clear();
    expect(platform.sql.saveConnector({ name: "Weller", ...CONNECTOR, tier: "finance" }, people.admin, weller.id).tier).toBe("finance");
  });

  it("refuses to publish a locked bot outside a department, or one reaching a second connection", () => {
    const misplaced = new Set<string>();
    const fixture = setup({ misplaced: (botId) => misplaced.has(botId) });
    const { platform, people, connector, mapping } = fixture;
    const ledger = connector("Ledger", "finance");
    const weller = connector("Weller");
    const ledgerSet = platform.sql.approveMappingSet(mapping(ledger.id).id, people.admin);
    const wellerSet = platform.sql.approveMappingSet(mapping(weller.id).id, people.admin);
    expect(refusedIssues(() => sqlBot(fixture, "finance", ledger.id, [ledgerSet.id], [wellerSet.id]))).toEqual([expect.stringContaining("Ledger holds finance data, so this bot may use that connection only")]);
    // A general bot may still read two general connections' schema.
    const other = connector("Stock");
    const otherSet = platform.sql.approveMappingSet(mapping(other.id).id, people.admin);
    expect(() => sqlBot(fixture, "desk", weller.id, [wellerSet.id], [otherSet.id])).not.toThrow();
    misplaced.add("general-bot");
    expect(refusedIssues(() => sqlBot(fixture, "general-bot", ledger.id, [ledgerSet.id]))).toEqual([expect.stringContaining("only to a bot in a department")]);
    misplaced.clear();
    expect(sqlBot(fixture, "general-bot", ledger.id, [ledgerSet.id]).status).toBe("published");
  });
});

describe("second-admin approval (R6)", () => {
  it("needs an approver other than the proposer on a finance or restricted connection while there are two admins", () => {
    const state = { admins: 2 };
    const fixture = setup({ secondApprover: () => state.admins >= 2 });
    const { platform, people, connector, mapping } = fixture;
    const eve = { ...people.admin, id: "p_eve@clinic.test", email: "eve@clinic.test" };
    const ledger = connector("Ledger", "restricted");
    const draft = mapping(ledger.id);
    expect(() => platform.sql.approveMappingSet(draft.id, people.admin)).toThrow(/another admin must approve/);
    expect(platform.sql.approvedMappingSet(draft.id)).toBeNull();
    expect(platform.audit.list({ targetId: draft.id }).find(({ action, outcome }) => action === "sql.mapping.approve" && outcome === "denied")?.detail).toMatchObject({ reason: "proposer", tier: "restricted" });
    // Whoever saved the draft is a proposer, so an edit by Eve makes her one too.
    platform.sql.saveMappingSet({ connectorId: ledger.id, name: "Edited", audience: { everyone: true, teams: [], people: [] }, definition: { domain: "Clinic", objects: OBJECTS, definitions: [], templates: [] } }, eve, draft.id);
    expect(() => platform.sql.approveMappingSet(draft.id, eve)).toThrow(/another admin/);
    const third = { ...people.admin, id: "p_ola@clinic.test", email: "ola@clinic.test" };
    expect(platform.sql.approveMappingSet(draft.id, third).status).toBe("approved");
    expect(platform.audit.list({ targetId: draft.id }).find(({ action, outcome }) => action === "sql.mapping.approve" && outcome === "allowed")?.detail).toMatchObject({ tier: "restricted", approval: "second_admin" });
  });

  it("lets one admin approve alone when the clinic has one, audited as a single approval; a general connection is main's rule", () => {
    const state = { admins: 1 };
    const fixture = setup({ secondApprover: () => state.admins >= 2 });
    const { platform, people, connector, mapping } = fixture;
    const ledger = connector("Ledger", "finance");
    const set = platform.sql.approveMappingSet(mapping(ledger.id).id, people.admin);
    expect(platform.audit.list({ targetId: set.id }).find(({ action }) => action === "sql.mapping.approve")?.detail).toMatchObject({ tier: "finance", approval: "single_admin" });
    state.admins = 3;
    const general = connector("Weller");
    expect(platform.sql.approveMappingSet(mapping(general.id).id, people.admin).status).toBe("approved");
    // Server-made versions name their proposer: the semantic registry passes the definition's author.
    const draft = mapping(ledger.id);
    expect(() => platform.sql.approveMappingSet(draft.id, people.alice, "", { proposers: [principalLabel(people.alice)] })).toThrow(/another admin/);
    expect(platform.sql.approveMappingSet(draft.id, people.alice, "", { proposers: [principalLabel(people.bob)] }).status).toBe("approved");
  });
});

describe("restricted results and values (data defaults)", () => {
  it("taints a finance connection's SQL results as restricted: they never reach team memory", async () => {
    const fixture = setup();
    const { platform, people, connector, mapping } = fixture;
    const ops = platform.teams.save({ name: "Operations", members: ["alice@clinic.test"] }, people.admin);
    const ledger = connector("Ledger", "finance");
    const set = platform.sql.approveMappingSet(mapping(ledger.id).id, people.admin);
    sqlBot(fixture, "ledger", ledger.id, [set.id], [], { memory: true });
    expect((await callTool(fixture, "ledger", people.alice, "sql_query", { sql: "SELECT TOP (5) Amount FROM dbo.ci_payments" })).error).toBe(false);
    const team = await callTool(fixture, "ledger", people.alice, "memory_save", { content: "Payments were 97 this week.", scope: "team", team: ops.id });
    expect([team.error, team.text]).toEqual([true, expect.stringContaining("Restricted information can only be kept as your own memory")]);
    const own = await callTool(fixture, "ledger", people.alice, "memory_save", { content: "Payments were 97 this week." });
    expect(own.data.classification).toBe("restricted");
  });

  it("keeps main's confidential taint on a general connection", async () => {
    const fixture = setup();
    const { platform, people, connector, mapping } = fixture;
    const weller = connector("Weller");
    const set = platform.sql.approveMappingSet(mapping(weller.id).id, people.admin);
    sqlBot(fixture, "desk", weller.id, [set.id], [], { memory: true });
    await callTool(fixture, "desk", people.alice, "sql_query", { sql: "SELECT TOP (5) Amount FROM dbo.ci_payments" });
    expect((await callTool(fixture, "desk", people.alice, "memory_save", { content: "Payments were 97 this week." })).data.classification).toBe("confidential");
  });

  it("profiles a restricted connection for structure only: no value query reaches SQL Server", async () => {
    const fixture = setup();
    const { platform, people, connector, driver } = fixture;
    const restricted = connector("Weller", "restricted");
    const { snapshot } = await platform.discovery.snapshot(restricted.id, people.admin);
    driver.calls.length = 0;
    const profiles = await platform.profiler.profile(snapshot.id, "dbo.vw_DeliveryDaily", { sampleRows: 1000, topValues: 10, timeoutMs: 5000, rowFilter: { column: "TenantId", source: "workspace" } }, people.admin);
    expect(profiles.map(({ strategy }) => strategy)).toEqual(["schema_only", "schema_only", "schema_only"]);
    expect(profiles.some((profile) => profile.topValues?.length)).toBe(false);
    expect(driver.calls.filter(({ sql }) => /\[(?:Day|Delivered)\]/u.test(sql)).map(({ sql }) => sql)).toEqual([]);
  });

  it("caps a clinic copy at its own snapshot limit instead of the live-query limit, and audits the cap", async () => {
    const fixture = setup();
    const { platform, people, connector, mapping, driver } = fixture;
    const weller = connector("Weller");
    const set = platform.sql.approveMappingSet(mapping(weller.id).id, people.admin);
    sqlBot(fixture, "desk", weller.id, [set.id]);
    const policy = platform.authorizer.grantsFor(people.alice, "desk")!.sql!;
    const copied = await platform.sql.copyApproved(people.alice, "desk", policy, ["dbo.ci_payments"], () => {}, { snapshotMaxRows: 200_000 });
    expect(copied.maxRows).toBe(200_000);
    expect(driver.calls.at(-1)!.sql).toMatch(/^SELECT TOP \(200001\)/u);
    expect(platform.audit.list({ targetId: "desk" }).find(({ action, outcome }) => action === "sql.snapshot" && outcome === "allowed")?.detail).toMatchObject({ cap: 200_000 });
    expect((await platform.sql.copyApproved(people.alice, "desk", policy, ["dbo.ci_payments"], () => {})).maxRows, "main's limit elsewhere").toBe(policy.maxRows);
  });
});

describe("merge review fixes", () => {
  it("1: memory from a locked bot or a marked conversation is restricted for good: no team or organization scope, a later turn included", async () => {
    const marked = new Set<string>();
    // As index.ts wires it: the bot reaches a locked connector (any version still pinned), or the conversation carries a mark.
    const fixture: ReturnType<typeof setup> = setup({ restrictedMemory: (botId, threadId) => fixture.platform.sql.botLockedTiers(botId, Date.now() - 86_400_000).length > 0 || marked.has(`${botId}/${threadId}`) });
    const { platform, people, connector, mapping } = fixture;
    const ops = platform.teams.save({ name: "Operations", members: ["alice@clinic.test", "admin@clinic.test"] }, people.admin);
    const ledger = connector("Ledger", "finance");
    const weller = connector("Weller");
    const ledgerSet = platform.sql.approveMappingSet(mapping(ledger.id).id, people.admin);
    const wellerSet = platform.sql.approveMappingSet(mapping(weller.id).id, people.admin);
    const memoryScopes = (config: Parameters<Parameters<typeof fixture.publish>[1]>[0]) => {
      config.capabilities.longTermMemory = { ...config.capabilities.longTermMemory, enabled: true, access: "read_write", scopes: ["user", "team", "organization"] };
    };
    fixture.publish("ledger", (config) => { config.access.everyone = true; config.capabilities.sqlKnowledge = { enabled: true, mappingSetIds: [ledgerSet.id] };
      Object.assign(config.capabilities.sqlExecution, { enabled: true, connectorId: ledger.id, mappingSetIds: [ledgerSet.id], allowedObjects: ["dbo.ci_payments"] }); memoryScopes(config); }, "analytics");
    fixture.publish("desk", (config) => { config.access.everyone = true; config.capabilities.sqlKnowledge = { enabled: true, mappingSetIds: [wellerSet.id] };
      Object.assign(config.capabilities.sqlExecution, { enabled: true, connectorId: weller.id, mappingSetIds: [wellerSet.id], allowedObjects: ["dbo.ci_payments"] }); memoryScopes(config); }, "analytics");
    const save = (botId: string, generation: string, scope: "team" | "organization" | "user") => callTool(fixture, botId, people.admin, "memory_save",
      { content: `A fact from ${generation}.`, scope, ...(scope === "team" ? { team: ops.id } : {}) }, generation);
    // A later turn of the locked bot that ran no SQL tool: still restricted.
    await callTool(fixture, "ledger", people.admin, "sql_query", { sql: "SELECT TOP (5) Amount FROM dbo.ci_payments" }, "g-1");
    for (const scope of ["team", "organization"] as const) {
      expect((await save("ledger", "g-2", scope)).text, scope).toContain("Restricted information can only be kept as your own memory");
    }
    expect((await save("ledger", "g-2", "user")).data.classification).toBe("restricted");
    // A general bot whose conversation took a sqlserver:// copy of finance data (the mark): restricted too.
    marked.add("desk/thread-desk");
    expect((await save("desk", "g-3", "organization")).text).toContain("Restricted information");
    // A general bot elsewhere: main's rule, unchanged.
    marked.clear();
    expect((await save("desk", "g-4", "organization")).error).toBe(false);
    expect((await save("desk", "g-5", "team")).data.classification).toBe("internal");
  });

  it("2: a tier raise is refused while a mapping set on the connection was approved by its own proposer (two admins)", () => {
    const state = { admins: 2 };
    const fixture = setup({ secondApprover: () => state.admins >= 2 });
    const { platform, people, connector, mapping } = fixture;
    const eve = { ...people.admin, id: "p_eve@clinic.test", email: "eve@clinic.test" };
    const weller = connector("Weller");
    // A, while the connection is general: proposes and approves alone (allowed), then tries to raise it.
    const set = platform.sql.approveMappingSet(mapping(weller.id).id, people.admin);
    const raise = () => platform.sql.saveConnector({ name: "Weller", ...CONNECTOR, tier: "restricted" }, people.admin, weller.id);
    expect(raise).toThrow(/approved by the admin who proposed it/);
    expect(platform.sql.connector(weller.id)?.tier).toBe("general");
    expect(platform.audit.list({ targetId: weller.id }).find(({ outcome }) => outcome === "denied")?.detail).toMatchObject({ reason: "self_approved_mapping_sets", mappingSets: [set.id] });
    // A new version that Eve approves: the raise goes through.
    platform.sql.saveMappingSet({ connectorId: weller.id, name: "Set again", audience: { everyone: true, teams: [], people: [] }, definition: { domain: "Clinic", objects: OBJECTS, definitions: [], templates: [] } }, people.admin, set.id);
    platform.sql.approveMappingSet(set.id, eve);
    expect(raise().tier).toBe("restricted");
    // With one admin there is no second approver to ask for.
    state.admins = 1;
    const solo = connector("Solo");
    platform.sql.approveMappingSet(mapping(solo.id).id, people.admin);
    expect(platform.sql.saveConnector({ name: "Solo", ...CONNECTOR, tier: "finance" }, people.admin, solo.id).tier).toBe("finance");
  });

  it("3: a connection made restricted keeps no sampled value: stored profiles and proposals are stripped, and reads strip whatever is stored", async () => {
    const fixture = setup();
    const { platform, people, connector } = fixture;
    const weller = connector("Weller");
    const { snapshot } = await platform.discovery.snapshot(weller.id, people.admin);
    const profile = { column: "Day", type: "nvarchar", strategy: "categorical", reason: "a short text code", sampled: 3, topValues: [{ value: "Ada Lovelace", count: 2 }], min: "Ada", max: "Zed", nullFraction: 0 };
    const store = (column: string) => unscoped(platform.db).run(`INSERT OR REPLACE INTO column_profiles (snapshot_id, object_name, column_name, workspace_id, strategy, profile_json, sample_method, profiled_by, profiled_at)
      VALUES (?, ?, ?, ?, 'categorical', ?, 'top', 'admin', 1)`, snapshot.id, "dbo.vw_DeliveryDaily", column, fixture.workspaceId, JSON.stringify({ ...profile, column }));
    store("Day");
    platform.db.run(`INSERT INTO catalog_proposals (id, workspace_id, snapshot_id, connector_id, object_name, status, payload_json, provenance_json, created_at)
      VALUES ('cp_1', ?, ?, ?, 'dbo.vw_DeliveryDaily', 'pending', ?, '{}', 1)`, fixture.workspaceId, snapshot.id, weller.id, JSON.stringify({ columns: [{ name: "Day", observedValues: ["Ada Lovelace"] }] }));
    expect(platform.profiler.get(snapshot.id, "dbo.vw_DeliveryDaily")[0]!.topValues, "a general connection keeps its profile").toHaveLength(1);
    platform.sql.saveConnector({ name: "Weller", ...CONNECTOR, tier: "restricted" }, people.admin, weller.id);
    const stored = JSON.stringify(unscoped(platform.db).all("SELECT profile_json FROM column_profiles")) + JSON.stringify(unscoped(platform.db).all("SELECT payload_json FROM catalog_proposals"));
    expect(stored).not.toMatch(/Ada|Zed/);
    // A value stored some other way after the change still never comes out.
    store("Delivered");
    const read = platform.profiler.get(snapshot.id, "dbo.vw_DeliveryDaily");
    expect(read.map(({ column }) => column)).toEqual(["Day", "Delivered"]);
    expect(JSON.stringify(read)).not.toMatch(/Ada|Zed/);
    expect(read[1]).toMatchObject({ nullFraction: 0, sampled: 3, note: "Values are not kept for a restricted connection." });
  });

  it("4: a republish mid-turn never unlocks it: versions superseded within the pin window still count", () => {
    const fixture = setup();
    const { platform, people, connector, mapping } = fixture;
    const ledger = connector("Ledger", "finance");
    const weller = connector("Weller");
    const ledgerSet = platform.sql.approveMappingSet(mapping(ledger.id).id, people.admin);
    const wellerSet = platform.sql.approveMappingSet(mapping(weller.id).id, people.admin);
    sqlBot(fixture, "bot", ledger.id, [ledgerSet.id]);
    const before = Date.now() - 1;
    sqlBot(fixture, "bot", weller.id, [wellerSet.id]);
    expect(platform.sql.lockedTiersOf(platform.registry.published("bot")!.config), "the new version alone").toEqual([]);
    expect(platform.sql.botLockedTiers("bot", before), "a turn that pinned v1 may still be running").toEqual(["finance"]);
    expect(platform.sql.botLockedTiers("bot", Date.now() + 1_000), "once no pin can hold it").toEqual([]);
    expect(platform.sql.botLockedTiers("bot"), "no window: the published version").toEqual([]);
  });
});
