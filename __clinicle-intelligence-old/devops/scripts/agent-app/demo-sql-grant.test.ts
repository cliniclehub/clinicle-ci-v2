// The demo seed's SQL grant (demo-sql-grant.ts), run against the real agent platform: the mapping set it builds from a
// discovered schema passes the server's schema and approval, the bot configuration it publishes passes the validator, and
// agent-platform/sql-snapshot-gate.ts then lets `data_load sqlserver://allure` through for exactly that bot's views.
import { describe, expect, it } from "vitest";

import { platformFixture, recordingDriver, turnOf } from "../../../be/ai/server/agent-platform/platform.testkit.ts";
import { configHash } from "../../../be/ai/server/agent-platform/registry.ts";
import { mappingDefinitionSchema } from "../../../be/ai/server/agent-platform/schemas.ts";
import { createSqlSnapshotGate } from "../../../be/ai/server/agent-platform/sql-snapshot-gate.ts";
import type { DiscoveredObject } from "../../../be/ai/shared/agent-platform.ts";
import { coversViews, demoBotSqlConfig, demoMappingDefinition, EVERYONE, MAPPING_SET_NAME } from "./demo-sql-grant.ts";

const col = (name: string, type = "nvarchar") => ({ name, type });
/** What the Allure database's schema read gives back, cut to four views; one of them holds patient identities. */
const DISCOVERED: DiscoveredObject[] = [
  { name: "dbo.ci_stock_on_hand", type: "view", columns: [col("item_code"), col("branch_id"), col("quantity", "int"), col("expiry_date", "date")] },
  { name: "dbo.ci_items", type: "view", columns: [col("item_code"), col("item_name"), col("reorder_level", "int"), col("unit_cost", "decimal")] },
  { name: "dbo.ci_patient_feedback", type: "view", columns: [col("feedback_id"), col("patient_id"), col("channel"), col("score", "int"), col("comment"), col("received_at", "datetime2")] },
  { name: "dbo.ci_patients", type: "view", columns: [col("patient_id"), col("full_name"), col("phone")] },
];
const INVENTORY = ["ci_stock_on_hand", "ci_items"];

describe("the demo's mapping set", () => {
  it("approves only the demo's views, never a column that identifies a patient or holds free text, and reports a view the database lacks", () => {
    const { definition, missing } = demoMappingDefinition(DISCOVERED, [...INVENTORY, "ci_patient_feedback", "ci_purchase_orders"]);
    expect(definition.objects.map(({ name }) => name)).toEqual(["dbo.ci_stock_on_hand", "dbo.ci_items", "dbo.ci_patient_feedback"]);
    expect(missing).toEqual(["dbo.ci_purchase_orders"]);
    const feedback = definition.objects.find(({ name }) => name === "dbo.ci_patient_feedback")!;
    expect(feedback.columns.map(({ name }) => name)).toEqual(["feedback_id", "channel", "score", "received_at"]);
    expect(Object.fromEntries(feedback.columns.map(({ name, role }) => [name, role]))).toEqual({ feedback_id: "identifier", channel: "dimension", score: "measure", received_at: "time" });
    // Only metrics whose view and column were discovered: the feedback score, not revenue.
    expect(definition.metrics?.map(({ id }) => id)).toEqual(["avg_feedback_score"]);
    expect(definition.definitions.map(({ term }) => term)).toContain("BR-02");
    expect(() => mappingDefinitionSchema.parse(definition)).not.toThrow();
    expect(coversViews(definition, INVENTORY)).toBe(true);
    expect(coversViews(definition, ["ci_items", "dbo.ci_purchase_orders"])).toBe(false);
  });

  it("names a view that has only private columns as missing rather than approving an empty view", () => {
    const { definition, missing } = demoMappingDefinition(DISCOVERED, ["ci_patients"]);
    expect(definition.objects).toEqual([]);
    expect(missing).toEqual(["dbo.ci_patients"]);
  });
});

describe("the demo's bot grant on the real platform", () => {
  function granted() {
    const driver = recordingDriver();
    driver.discover = async () => DISCOVERED;
    const fixture = platformFixture({ sqlDriver: driver });
    const { admin } = fixture.people;
    const connector = fixture.platform.sql.saveConnector({ slug: "allure", name: "allure", host: "allure.database.windows.net", database: "AllureClinicalDemo", username: "reader", password: "synthetic-demo-password" }, admin);
    return { fixture, admin, connector };
  }

  it("publishes a configuration the validator accepts, and the gate then grants exactly the bot's own views", async () => {
    const { fixture, admin, connector } = granted();
    const { definition } = demoMappingDefinition(await fixture.platform.sql.discover(connector.id, admin), [...INVENTORY, "ci_patient_feedback"]);
    const draft = fixture.platform.sql.saveMappingSet({ connectorId: connector.id, name: MAPPING_SET_NAME, definition, audience: EVERYONE }, admin);
    const mapping = fixture.platform.sql.approveMappingSet(draft.id, admin);
    expect(mapping.status).toBe("approved");

    fixture.addBot("inventory", "Inventory Manager");
    const desired = demoBotSqlConfig({ connector, mappingSetId: mapping.id, views: INVENTORY });
    fixture.platform.registry.saveDraft("inventory", desired, admin, "Demo: Live SQL queries", null);
    const published = fixture.platform.registry.publish("inventory", admin, null);
    expect(published.issues?.filter(({ level }) => level === "error")).toEqual([]);

    const gate = createSqlSnapshotGate({ registry: fixture.platform.registry, authorizer: fixture.platform.authorizer, audit: fixture.platform.audit, principal: () => fixture.people.owner });
    const grant = gate.authorize(connector.id, turnOf("inventory"));
    expect(grant).toMatchObject({ ok: true, policy: { connectorId: connector.id, mappingSetIds: [mapping.id], allowedObjects: ["dbo.ci_stock_on_hand", "dbo.ci_items"], maxRows: connector.maxRows, timeoutMs: connector.timeoutMs } });
    // The copy a data_load makes reaches the bot's two views and not the approved feedback view.
    expect(fixture.platform.sql.approvedObjects((grant as { policy: Parameters<typeof fixture.platform.sql.approvedObjects>[0] }).policy).map(({ name }) => name)).toEqual(["dbo.ci_stock_on_hand", "dbo.ci_items"]);
    // Everyone on the demo: the owner's turn above, a person's, and an unproven turn on a shared server.
    for (const principal of [fixture.people.alice, fixture.people.routine]) {
      const again = createSqlSnapshotGate({ registry: fixture.platform.registry, authorizer: fixture.platform.authorizer, audit: fixture.platform.audit, principal: () => principal });
      expect(again.authorize(connector.id, turnOf("inventory", `gen-${principal.id}`)).ok).toBe(true);
    }
  });

  it("is idempotent: the published configuration's hash is the hash of the plan, so a second sync publishes nothing", async () => {
    const { fixture, admin, connector } = granted();
    const { definition } = demoMappingDefinition(await fixture.platform.sql.discover(connector.id, admin), INVENTORY);
    const mapping = fixture.platform.sql.approveMappingSet(fixture.platform.sql.saveMappingSet({ connectorId: connector.id, name: MAPPING_SET_NAME, definition, audience: EVERYONE }, admin).id, admin);
    fixture.addBot("inventory", "Inventory Manager");
    fixture.platform.registry.saveDraft("inventory", demoBotSqlConfig({ connector, mappingSetId: mapping.id, views: INVENTORY }), admin, "", null);
    const published = fixture.platform.registry.publish("inventory", admin, null);
    expect(published.configHash).toBe(configHash(demoBotSqlConfig({ connector, mappingSetId: mapping.id, views: [...INVENTORY, "ci_items"] })));
    expect(published.configHash).not.toBe(configHash(demoBotSqlConfig({ connector, mappingSetId: mapping.id, views: ["ci_items"] })));
    expect(coversViews(mapping.definition, INVENTORY)).toBe(true);
  });
});
