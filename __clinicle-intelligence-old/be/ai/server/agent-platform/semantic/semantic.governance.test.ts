// Governance of meaning: who may decide, what a decision records, what happens when two people disagree, when the same
// thing is said twice, when another workspace has its own meaning for the same column, and when the source cannot
// establish what was asked.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import type { BusinessConcept, ColumnMapping } from "../../../shared/semantic.ts";
import { duckDriver, semanticFixture, type SemanticFixture } from "./semantic.testkit.ts";
import { INVOICES_VIEW, invoicesTable, MESSAGES_VIEW, messagesTable } from "./semantic.testkit.data.ts";

const NOW = Date.UTC(2026, 2, 1, 9, 0, 0);
const EVERYONE = { everyone: true, teams: [], people: [] };

/** A workspace with the messages view onboarded (no model), Carol explaining and Bob deciding. */
async function messaging(options: { database?: string; workspaceId?: string; dataDir?: string; fourEyes?: boolean; audience?: typeof EVERYONE; granted?: Parameters<typeof semanticFixture>[0]["granted"] } = {}) {
  const driver = await duckDriver([messagesTable(), invoicesTable()]);
  const fx = semanticFixture({ driver, now: () => NOW, ...(options.database ? { database: options.database } : {}), ...(options.workspaceId ? { workspaceId: options.workspaceId } : {}), ...(options.dataDir ? { dataDir: options.dataDir } : {}),
    ...(options.granted ? { granted: options.granted } : {}) });
  const connector = fx.connect("Messaging");
  fx.semantic.roles.save({ stewards: { everyone: false, teams: [], people: ["carol@clinic.test", "alice@clinic.test"] }, approvers: { everyone: false, teams: [], people: ["bob@clinic.test", "carol@clinic.test"] }, fourEyes: options.fourEyes ?? false }, fx.people.admin);
  const run = await fx.semantic.onboarding.start({ connectorId: connector.id, objects: [MESSAGES_VIEW], useModel: false, audience: options.audience ?? EVERYONE, catalogName: "Messaging" }, fx.people.admin);
  const status = fx.semantic.clarifications.list({ status: "open" }).find(({ ambiguityType }) => ambiguityType === "coded_values")!;
  return { fx, driver, connector, run, status };
}
const approvalsOf = (fx: SemanticFixture, definitionId: string) => fx.semantic.registry.history(definitionId).filter(({ decision }) => decision === "approved");

describe("approval creates versioned knowledge, and only approval does", () => {
  it("keeps an answer as evidence until a data owner approves it, then versions every later correction", async () => {
    const { fx, status } = await messaging();
    const { definitions } = await fx.semantic.answer(status.id, { kind: "definition", text: "1 = Queued, 2 = Sent, 3 = Delivered" }, fx.people.alice);
    expect(definitions.map(({ kind, status: state }) => [kind, state])).toEqual([
      ["concept", "pending_approval"], ["mapping", "pending_approval"], ["concept", "pending_approval"], ["mapping", "pending_approval"], ["concept", "pending_approval"], ["mapping", "pending_approval"]]);
    // Answered is not approved: nothing reached a catalog, and nothing is findable as knowledge.
    expect(fx.platform.sql.listMappingSets()).toEqual([]);
    expect((await fx.semantic.resolve("delivered", fx.people.alice)).hits.filter(({ authoritative }) => authoritative)).toEqual([]);

    await fx.semantic.decideClarification(status.id, true, fx.people.bob, "Per the gateway's status table");
    const delivered = fx.semantic.registry.list({ kind: "mapping", status: "approved" }).find((definition) => (definition.body as ColumnMapping).value?.stored === "3")!;
    expect(delivered).toMatchObject({ version: 1, decidedBy: "bob@clinic.test", signature: { Status: "int null" } });
    const catalog = fx.platform.sql.approvedMappingSet(delivered.mappingSetId!)!;
    expect(catalog.definition.statusMappings).toEqual([{ object: MESSAGES_VIEW, column: "Status", values: { 1: "Queued", 2: "Sent", 3: "Delivered" } }]);
    expect(catalog.definition.values!.find(({ canonical }) => canonical === "3")).toMatchObject({ column: "Status", aliases: ["Delivered", "delivered"] });
    expect(catalog.history[0]).toMatchObject({ action: "approve", actor: "bob@clinic.test" });

    // A correction is a new version beside the approved one, which stays in force until the correction is approved.
    const body = delivered.body as ColumnMapping;
    const corrected = fx.semantic.propose("mapping", { ...body, value: { ...body.value!, label: "Delivered to handset", aliases: ["delivered", "received"] } }, fx.people.alice, { submit: true });
    expect(corrected).toMatchObject({ id: delivered.id, version: 2, status: "pending_approval" });
    expect(fx.semantic.registry.approved(delivered.id)!.version).toBe(1);
    await fx.semantic.decideDefinition(delivered.id, 2, true, fx.people.bob);
    expect(fx.semantic.registry.versions(delivered.id).map(({ version, status: state }) => [version, state])).toEqual([[2, "approved"], [1, "superseded"]]);
    expect(fx.platform.sql.approvedMappingSet(delivered.mappingSetId!)!.definition.statusMappings[0]!.values[3]).toBe("Delivered to handset");
    expect(approvalsOf(fx, delivered.id).map(({ version, actor }) => [version, actor])).toEqual([[2, "bob@clinic.test"], [1, "bob@clinic.test"]]);
  });

  it("refuses someone without the right, with or without confidence behind the proposal, and records the refusal", async () => {
    const { fx, status } = await messaging({ fourEyes: true });
    const { definitions } = await fx.semantic.answer(status.id, { kind: "definition", values: { 3: "Delivered" } }, fx.people.carol);
    const mapping = definitions.find(({ kind }) => kind === "mapping")!;
    // Alice explains but does not decide; the administrator does not decide either once data owners are named.
    for (const person of [fx.people.alice, fx.people.admin, fx.people.owner]) {
      await expect(fx.semantic.decideDefinition(mapping.id, mapping.version, true, person)).rejects.toMatchObject({ status: 403 });
    }
    // Carol may decide, but not what she herself proposed.
    await expect(fx.semantic.decideDefinition(mapping.id, mapping.version, true, fx.people.carol)).rejects.toThrow(/Someone other than the person who proposed this/);
    expect(fx.semantic.registry.get(mapping.id)!.status).toBe("pending_approval");
    expect(fx.platform.audit.list({ targetKind: "semantic_definition", targetId: mapping.id }).filter(({ outcome }) => outcome === "denied").map(({ actor }) => actor).sort())
      .toEqual(["admin@clinic.test", "alice@clinic.test", "carol@clinic.test", "owner"]);
    // A person from another workspace is nobody here, whatever their role there.
    expect(() => fx.semantic.overview(fx.people.stranger)).toThrow(/another workspace/);
    await expect(fx.semantic.decideDefinition(mapping.id, mapping.version, true, fx.people.stranger)).rejects.toMatchObject({ status: 403 });
  });
});

describe("a clinic role's grant of a catalog (SPEC-P34 P4 §4 test 9)", () => {
  it("shows a catalog's meaning to someone its audience leaves out only while a clinic role grants them the catalog", async () => {
    let granted = false;
    const { fx, status } = await messaging({ audience: { everyone: false, teams: [], people: [] }, granted: (principal, kind) => granted && kind === "mapping-set" && principal.email === "dave@clinic.test" });
    await fx.semantic.answer(status.id, { kind: "definition", text: "1 = Queued, 2 = Sent, 3 = Delivered" }, fx.people.alice);
    await fx.semantic.decideClarification(status.id, true, fx.people.bob);
    const dave = { ...fx.people.alice, id: "p_dave@clinic.test", email: "dave@clinic.test" };
    const meaning = async () => (await fx.semantic.resolve("delivered", dave)).hits.filter(({ kind }) => kind !== "concept").length;
    expect(await meaning()).toBe(0);
    granted = true;
    expect(await meaning()).toBeGreaterThan(0);
  });
});

describe("the same thing said twice, and two people who disagree", () => {
  it("records one answer and one set of definitions for a repeated submission, and one approval for a repeated decision", async () => {
    const { fx, status } = await messaging();
    const first = await fx.semantic.answer(status.id, { kind: "definition", values: { 3: "Delivered" }, idempotencyKey: "form-1" }, fx.people.alice);
    const again = await fx.semantic.answer(status.id, { kind: "definition", values: { 3: "Delivered" }, idempotencyKey: "form-1" }, fx.people.alice);
    const reworded = await fx.semantic.answer(status.id, { kind: "definition", values: { 3: "Delivered" } }, fx.people.carol);
    expect([again.duplicate, again.answer.id, reworded.duplicate, reworded.answer.id]).toEqual([true, first.answer.id, true, first.answer.id]);
    expect(fx.semantic.clarifications.get(status.id)!.answers).toHaveLength(1);
    expect(fx.semantic.registry.list({ kind: "mapping" })).toHaveLength(1);

    const once = await fx.semantic.decideClarification(status.id, true, fx.people.bob);
    const twice = await fx.semantic.decideClarification(status.id, true, fx.people.bob);
    const mapping = once.definitions.find(({ kind }) => kind === "mapping")!;
    expect(twice.definitions.map(({ id, version, status: state }) => [id, version, state])).toEqual(once.definitions.map(({ id, version, status: state }) => [id, version, state]));
    expect(approvalsOf(fx, mapping.id)).toHaveLength(1);
    expect(fx.platform.sql.mappingSet(mapping.mappingSetId!)!.version).toBe(1);
    expect(fx.platform.sql.approvedMappingSet(mapping.mappingSetId!)!.definition.values).toHaveLength(1);
    // Proposing what is already approved changes nothing: no new version, no second catalog version.
    expect(fx.semantic.propose("mapping", mapping.body, fx.people.alice)).toMatchObject({ version: 1, status: "approved" });
    expect(fx.platform.sql.mappingSet(mapping.mappingSetId!)!.version).toBe(1);
  });

  it("sends two different answers to review instead of letting the later one win", async () => {
    const { fx, status } = await messaging();
    const alice = await fx.semantic.answer(status.id, { kind: "definition", values: { 3: "Delivered" } }, fx.people.alice);
    const carol = await fx.semantic.answer(status.id, { kind: "definition", values: { 3: "Failed" } }, fx.people.carol);
    expect(carol.answer).toMatchObject({ status: "conflicting", validation: { status: "conflict" } });
    expect(carol.definitions).toEqual([]);
    expect(carol.request.status).toBe("conflict");
    // Nothing can be approved while they disagree, and both answers are kept as given.
    await expect(fx.semantic.decideClarification(status.id, true, fx.people.bob)).rejects.toThrow(/Two answers disagree/);
    expect(fx.semantic.clarifications.get(status.id)!.answers.map(({ actor, input }) => [actor, input.values])).toEqual([["alice@clinic.test", { 3: "Delivered" }], ["carol@clinic.test", { 3: "Failed" }]]);
    await expect(fx.semantic.resolveConflict(status.id, carol.answer.id, fx.people.alice)).rejects.toMatchObject({ status: 403 });

    const settled = await fx.semantic.resolveConflict(status.id, alice.answer.id, fx.people.bob);
    expect(settled.request.status).toBe("pending_approval");
    await fx.semantic.decideClarification(status.id, true, fx.people.bob);
    const approved = fx.semantic.registry.list({ kind: "mapping", status: "approved" });
    expect(approved.map((definition) => (definition.body as ColumnMapping).value)).toEqual([{ stored: "3", label: "Delivered", aliases: ["delivered"] }]);
    expect(fx.semantic.registry.list({ kind: "concept" }).map((definition) => (definition.body as BusinessConcept).name)).not.toContain("Failed");
  });

  it("lets only one of two opposite decisions on the same version stand", async () => {
    const { fx, status } = await messaging();
    const { definitions } = await fx.semantic.answer(status.id, { kind: "definition", values: { 3: "Delivered" } }, fx.people.alice);
    const mapping = definitions.find(({ kind }) => kind === "mapping")!;
    const outcomes = await Promise.allSettled([
      fx.semantic.decideDefinition(mapping.id, mapping.version, true, fx.people.bob, "yes"),
      fx.semantic.decideDefinition(mapping.id, mapping.version, false, fx.people.carol, "no"),
    ]);
    expect(outcomes.map(({ status: state }) => state)).toEqual(["fulfilled", "rejected"]);
    expect((outcomes[1] as PromiseRejectedResult).reason).toMatchObject({ status: 409 });
    expect(fx.semantic.registry.get(mapping.id)!.status).toBe("approved");
    expect(fx.semantic.registry.history(mapping.id).map(({ decision }) => decision)).toEqual(["approved", "submitted"]);
  });
});

describe("two organizations, one column name", () => {
  it("keeps each workspace's meaning, questions, index and checkpoints to itself in one database file", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "semantic-tenants-"));
    const database = join(dataDir, "agent-platform.db");
    const north = await messaging({ database, workspaceId: "ws_north", dataDir });
    const south = await messaging({ database, workspaceId: "ws_south", dataDir: mkdtempSync(join(tmpdir(), "semantic-tenants-")) });
    await north.fx.semantic.answer(north.status.id, { kind: "definition", values: { 3: "Delivered" } }, north.fx.people.alice);
    await north.fx.semantic.decideClarification(north.status.id, true, north.fx.people.bob);
    await south.fx.semantic.answer(south.status.id, { kind: "definition", values: { 3: "Failed" } }, south.fx.people.alice);
    await south.fx.semantic.decideClarification(south.status.id, true, south.fx.people.bob);

    const labels = (fx: SemanticFixture) => fx.semantic.registry.list({ kind: "mapping", status: "approved" }).map((definition) => (definition.body as ColumnMapping).value?.label);
    expect([labels(north.fx), labels(south.fx)]).toEqual([["Delivered"], ["Failed"]]);
    // Neither workspace can find, read or decide the other's knowledge, by search or by id.
    expect((await south.fx.semantic.resolve("delivered", south.fx.people.admin)).hits).toEqual([]);
    expect((await north.fx.semantic.resolve("failed", north.fx.people.admin)).hits).toEqual([]);
    const northId = north.fx.semantic.registry.list({ kind: "mapping" })[0]!.id;
    expect(south.fx.semantic.registry.get(northId)).toBeNull();
    expect(south.fx.semantic.clarifications.get(north.status.id)).toBeNull();
    await expect(south.fx.semantic.answer(north.status.id, { kind: "definition", values: { 3: "Failed" } }, south.fx.people.alice)).rejects.toMatchObject({ status: 404 });
    expect(south.fx.semantic.runs.get(north.run.id)).toBeNull();
    // A waiting run's checkpoint belongs to its workspace: the other one sees no thread with that id.
    expect(await north.fx.semantic.checkpointer.getTuple({ configurable: { thread_id: north.run.id } })).toBeDefined();
    expect(await south.fx.semantic.checkpointer.getTuple({ configurable: { thread_id: north.run.id } })).toBeUndefined();
    const rows = north.fx.platform.db.db.prepare("SELECT workspace_id, COUNT(*) AS n FROM semantic_definitions GROUP BY workspace_id ORDER BY workspace_id").all();
    expect(rows).toEqual([{ workspace_id: "ws_north", n: 2 }, { workspace_id: "ws_south", n: 2 }]);
    north.fx.platform.close();
    south.fx.platform.close();
  });
});

describe("a meaning the source cannot establish", () => {
  /** Invoices with the tax charged on each, a hand-approved "Invoice tax" metric, and a bot everyone may ask. */
  async function invoicing() {
    const driver = await duckDriver([invoicesTable()]);
    const fx = semanticFixture({ driver, now: () => NOW });
    const connector = fx.connect("Finance");
    await fx.platform.discovery.snapshot(connector.id, fx.people.admin);
    const draft = fx.platform.sql.saveMappingSet({ connectorId: connector.id, name: "Invoices", audience: EVERYONE, definition: {
      domain: "Finance", objects: [{ name: INVOICES_VIEW, description: "One row per invoice", time: { column: "InvoiceDate", storedAs: "local", timezone: "Asia/Amman" },
        columns: [{ name: "InvoiceID", description: "", role: "identifier" }, { name: "InvoiceDate", description: "", role: "time" }, { name: "TaxAmount", description: "Tax charged on the invoice", role: "measure" }] }],
      metrics: [{ id: "invoice_tax", name: "Invoice tax", description: "Tax charged on invoices", object: INVOICES_VIEW, aggregation: "sum", column: "TaxAmount", synonyms: ["tax", "tax charged"] }],
    } }, fx.people.admin);
    fx.platform.sql.approveMappingSet(draft.id, fx.people.admin);
    fx.bot("finance", connector.id, [draft.id], [INVOICES_VIEW]);
    return { fx, driver, connector };
  }

  it("answers invoice tax, and refuses to pass it off as tax paid to the government", async () => {
    const { fx, driver } = await invoicing();
    expect(await fx.ask("finance", fx.people.alice, "total invoice tax in 2026")).toMatchObject({ status: "answered", value: 56 });

    // The business says what "tax paid" means, and that nothing here records it.
    const asked = await fx.ask("finance", fx.people.alice, "How much remittances did we make in 2026?", "c2");
    expect(asked.outcome).toBe("needs_clarification");
    const { definitions, answer } = await fx.semantic.answer(asked.clarificationId!, {
      kind: "definition", concept: { name: "Tax paid", description: "Tax actually remitted to the tax authority.", synonyms: ["tax paid", "tax remitted", "remittances", "paid to the government", "government payment"] },
      missingSource: "This view holds the tax charged on invoices. Payments to the tax authority are recorded in the treasury system, which is not connected.",
    }, fx.people.admin);
    expect(answer.validation.status).toBe("valid");
    expect(definitions.map(({ kind, status }) => [kind, status])).toEqual([["concept", "pending_approval"], ["mapping", "blocked"]]);
    await fx.semantic.decideClarification(asked.clarificationId!, true, fx.people.admin);
    expect(fx.semantic.registry.list({ kind: "concept", status: "approved" }).map((definition) => (definition.body as BusinessConcept).name)).toEqual(["Tax paid"]);
    // The definition is approved; the mapping is not, and cannot be: there is no column to approve.
    expect(fx.semantic.registry.list({ kind: "mapping" })[0]).toMatchObject({ status: "blocked", mappingSetId: expect.anything() as unknown, publishedVersion: null });

    const before = driver.calls.length;
    for (const question of ["How much tax did we pay to the government in 2026?", "tax paid in 2026", "What were our remittances last month?"]) {
      const answer_ = await fx.ask("finance", fx.people.bob, question, `q-${question}`);
      expect(answer_, question).toMatchObject({ status: "unsupported", outcome: "blocked" });
      expect(answer_.value, question).toBeUndefined();
      expect(answer_.text, question).toMatch(/The requested metric is understood \(Tax paid: Tax actually remitted to the tax authority\.\), but the available source does not establish it: This view holds the tax charged on invoices/);
    }
    expect(driver.calls.length).toBe(before);
    // Invoice tax is still answered for what it is.
    expect(await fx.ask("finance", fx.people.bob, "invoice tax in January 2026", "c9")).toMatchObject({ status: "answered", value: 24 });
  });

  it("never accepts a definition on a column that does not exist, or on personal data", async () => {
    const { fx, connector } = await invoicing();
    const body = { conceptKey: "tax_paid", connectorId: connector.id, metric: { id: "tax_paid", name: "Tax paid", object: INVOICES_VIEW, aggregation: "sum", column: "RemittedAmount" } };
    expect(() => fx.semantic.propose("metric", body, fx.people.admin)).toThrow(/dbo\.vw_Invoices has no column RemittedAmount\. A definition can only name columns that exist\./);
    expect(() => fx.semantic.propose("mapping", { conceptKey: "tax_paid", connectorId: connector.id, object: "dbo.vw_Remittances", column: "Amount", role: "measure" }, fx.people.admin)).toThrow(/is not a view this connection can read/);
    expect(fx.semantic.registry.list()).toEqual([]);
  });
});
