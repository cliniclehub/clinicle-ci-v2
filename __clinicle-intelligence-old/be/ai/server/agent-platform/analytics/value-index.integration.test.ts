// The catalog search index measured on a real local embedding model. Opt-in, read-only, loopback only:
//
//   OMB_TEST_OLLAMA_EMBED='{"url":"http://127.0.0.1:11434","model":"qwen3-embedding:0.6b"}'
//
// It asks the same kind of question with a word the catalog has no alias for, and checks the three outcomes the product
// promises: a spelling relative the vectors single out is read as its value; a word close only in meaning is offered,
// never assumed; a word that names nothing in the data changes nothing. The thresholds in value-index.ts (PROFILES)
// were set from this run; a new embedding model needs its own run before it may do more than suggest.
import { writeFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import type { SqlMappingDefinition } from "../../../shared/agent-platform.ts";
import { mssqlDriver } from "../mssql-driver.ts";
import { platformFixture } from "../platform.testkit.ts";
import { clinicDefinition, VISITS } from "./clinic.testkit.ts";
import type { Catalog } from "./resolver.ts";
import { planWithSimilarity } from "./similarity.ts";

const target = process.env.OMB_TEST_OLLAMA_EMBED ? JSON.parse(process.env.OMB_TEST_OLLAMA_EMBED) as { url: string; model: string } : null;
// With the clinic demo database as well (demo/sql-agent/setup-sqlserver.sh), the whole path runs on live rows:
//   OMB_TEST_CLINIC_MSSQL='{"host":"127.0.0.1","port":51433,"database":"ClinicDemo","readerUser":"clinic_reader","readerPassword":"…"}'
const sqlTarget = process.env.OMB_TEST_CLINIC_MSSQL ? JSON.parse(process.env.OMB_TEST_CLINIC_MSSQL) as { host: string; port: number; database: string; readerUser: string; readerPassword: string } : null;
const VIEW = "dbo.vw_Visits";
const NOW = Date.UTC(2026, 10, 18, 6, 0, 0);

const stored: Record<string, string[]> = {
  staff_role: ["Administrator", "Nurse", "Receptionist", "Doctor", "Accountant", "Pharmacist"],
  status: ["completed", "no_show", "cancelled"],
  department: ["Cardiology", "Pediatrics", "Orthopedics", "Dermatology", "Ophthalmology", "Obstetrics and Gynecology"],
  clinic: ["Amman Central Clinic", "Irbid North Clinic", "Zarqa Family Clinic", "Aqaba Coastal Clinic"],
  visit_type: ["telehealth", "follow_up", "new"],
  insurance_provider: ["Jordan Insurance Co", "MedNet", "Self-pay"],
};
const id = (column: string, value: string) => `${column}_${value}`.toLowerCase().replace(/[^a-z0-9]+/gu, "_").replace(/_+$/u, "");
// No aliases at all: every match below is the index's own.
const definition: SqlMappingDefinition = {
  domain: "Clinic", entities: [], relationships: [], definitions: [], statusMappings: [], templates: [],
  objects: [{ name: VIEW, description: "One row per visit", columns: [{ name: "visit_id", description: "", role: "identifier" }, ...Object.keys(stored).map((name) => ({ name, description: "", role: "dimension" as const }))] }],
  metrics: [{ id: "visits", name: "Visits", description: "Every scheduled visit", object: VIEW, aggregation: "count", synonyms: ["visit"] }],
  values: Object.entries(stored).flatMap(([column, values]) => values.map((canonical) => ({ id: id(column, canonical), object: VIEW, column, canonical, aliases: [] }))),
};
const catalog: Catalog = { mappingSetId: "ms_eval", version: 1, name: "Visits", definition };

type Expect = { read: string } | { offered: string } | "nothing" | "not-read";
const GOLDEN: Array<[question: string, expected: Expect]> = [
  ["How many admin visits?", { read: "Administrator" }],
  ["How many admins visits?", { read: "Administrator" }],
  ["How many cardio visits?", { read: "Cardiology" }],
  ["How many heart visits?", { offered: "Cardiology" }],
  ["How many kids visits?", { offered: "Pediatrics" }],
  ["How many children visits?", { offered: "Pediatrics" }],
  ["How many eye visits?", { offered: "Ophthalmology" }],
  ["How many skin visits?", { offered: "Dermatology" }],
  ["How many bones visits?", { offered: "Orthopedics" }],
  ["How many video call visits?", { offered: "telehealth" }],
  ["How many visits did not come?", { offered: "no_show" }],
  ["كم عدد visits قلب؟", { offered: "Cardiology" }],
  ["How many banana visits?", "nothing"],
  ["How many revenue visits?", "nothing"],
  ["How many teacher visits?", "not-read"],
  ["How many manager visits?", "not-read"],
];

describe.skipIf(!target)("the catalog search index on a real embedding model", () => {
  it("reads spelling relatives, offers words close in meaning, and leaves the rest alone", async () => {
    const fixture = platformFixture({ now: () => NOW });
    const { platform, people } = fixture;
    platform.analyticsSettings.save({ ollamaUrl: target!.url, model: "", planner: "deterministic", timeoutMs: 60_000, embeddingModel: target!.model }, people.admin);
    const report: Array<{ question: string; expected: string; got: string; ok: boolean; ms: number }> = [];
    for (const [question, expected] of GOLDEN) {
      const started = Date.now();
      const outcome = await planWithSimilarity({ question, catalogs: [catalog], previous: null, now: NOW, mode: "deterministic", model: null, index: platform.valueIndex });
      const read = outcome.status === "planned" ? outcome.interpreted?.map(({ as }) => as) ?? [] : [];
      const offered = outcome.status === "clarify" ? outcome.options : [];
      const got = read.length ? `read ${read.join(", ")}` : offered.length ? `offered ${offered.join(" | ")}` : "nothing";
      const ok = expected === "nothing" ? !read.length && !offered.length : expected === "not-read" ? !read.length
        : "read" in expected ? read.includes(expected.read) : offered.includes(expected.offered) && !read.length;
      report.push({ question, expected: typeof expected === "string" ? expected : JSON.stringify(expected), got, ok, ms: Date.now() - started });
    }
    if (process.env.OMB_TEST_REPORT) writeFileSync(process.env.OMB_TEST_REPORT, JSON.stringify(report, null, 1));
    expect(report.filter(({ ok }) => !ok)).toEqual([]);
    // Nothing was ever read as a value on meaning alone.
    expect(report.filter(({ got, question }) => got.startsWith("read") && !/admin|cardio/u.test(question))).toEqual([]);
    expect(platform.valueIndex.status()).toMatchObject({ model: target!.model, available: true });
  }, 180_000);
});

describe.skipIf(!target || !sqlTarget)("a word with no alias, answered from live SQL Server rows", () => {
  it("counts Cardiology visits for cardio, and the number equals SQL written by hand", async () => {
    const fixture = platformFixture({ sqlDriver: mssqlDriver, now: () => NOW });
    const { platform, people } = fixture;
    platform.analyticsSettings.save({ ollamaUrl: target!.url, model: "", planner: "deterministic", timeoutMs: 60_000, timezone: "Asia/Amman", embeddingModel: target!.model }, people.admin);
    const connector = platform.sql.saveConnector({ name: "Clinic demo", host: sqlTarget!.host, port: sqlTarget!.port, database: sqlTarget!.database, username: sqlTarget!.readerUser,
      password: sqlTarget!.readerPassword, encrypt: true, trustServerCertificate: true, maxRows: 500, timeoutMs: 30_000 }, people.admin);
    // The reviewed clinic catalog with every alias taken out, so nothing but the index can explain the word.
    const bare = { ...clinicDefinition, values: clinicDefinition.values!.map((value) => ({ ...value, aliases: [] })) };
    const draft = platform.sql.saveMappingSet({ connectorId: connector.id, name: "Clinic visits", definition: bare, audience: { everyone: true, teams: [], people: [] } }, people.admin);
    platform.sql.approveMappingSet(draft.id, people.admin);
    expect(await platform.valueIndex.build(draft.id, people.admin)).toMatchObject({ model: target!.model });
    fixture.publish("clinic-bot", (config) => {
      config.access.everyone = true;
      Object.assign(config.capabilities.sqlExecution, { enabled: true, connectorId: connector.id, mappingSetIds: [draft.id], allowedObjects: [VISITS] });
      config.capabilities.sqlKnowledge.enabled = false;
    }, "analytics");
    const grants = platform.authorizer.grantsFor(people.alice, "clinic-bot")!;
    const answer = await platform.analytics.ask({ principal: people.alice, botId: "clinic-bot", grants, question: "How many cardio visits?", conversationKey: "live" });
    const connection = { host: sqlTarget!.host, port: sqlTarget!.port, database: sqlTarget!.database, username: sqlTarget!.readerUser, password: sqlTarget!.readerPassword, encrypt: true, trustServerCertificate: true };
    const byHand = Number((await mssqlDriver.query(connection, "SELECT COUNT_BIG(*) FROM dbo.ci_visits WHERE department = N'Cardiology'", {}, { maxRows: 1, timeoutMs: 30_000 })).rows[0]![0]);
    expect(byHand).toBeGreaterThan(0);
    expect(answer).toMatchObject({ status: "answered", value: byHand, interpreted: [{ said: "cardio", as: "Cardiology", column: "department" }] });
    expect(answer.text).toContain("Read \"cardio\" as Cardiology (department).");
    if (process.env.OMB_TEST_REPORT) writeFileSync(`${process.env.OMB_TEST_REPORT}.live.json`, JSON.stringify({ text: answer.text, value: answer.value, byHand, sql: answer.sql }, null, 1));
  }, 120_000);
});
