// The Data Context Engine end to end on the clinic demo database (demo/sql-agent/sqlserver-seed.sql), read-only: it signs
// in with the reader login only and never writes. V1's suite seeded a disposable messaging database with an admin login;
// this one asks the clinic golden questions in English and Arabic and checks every answer against SQL written by hand.
//
//   OMB_TEST_CLINIC_MSSQL='{"host":"127.0.0.1","port":51433,"database":"ClinicDemo","readerUser":"clinic_reader","readerPassword":"…"}'
//   OMB_TEST_OLLAMA='{"url":"http://127.0.0.1:11434","model":"qwen2.5:7b-instruct"}'   (optional: a fixed fake model stands in)
import { writeFileSync } from "node:fs";

import { beforeAll, describe, expect, it } from "vitest";

import type { AnalyticsAnswer, SqlMappingDefinition } from "../../../shared/agent-platform.ts";
import { mssqlDriver } from "../mssql-driver.ts";
import { platformFixture } from "../platform.testkit.ts";
import type { SqlConnection } from "../sql-connectors.ts";
import { clinicDefinition, VISITS } from "./clinic.testkit.ts";
import { READ_ONLY_REFUSAL_AR } from "./language.ts";
import type { JsonModel } from "./ollama.ts";
import { PLANNER_PROMPT_VERSION, READ_ONLY_REFUSAL } from "./planner.ts";

interface Target { host: string; port: number; database: string; readerUser: string; readerPassword: string }
const target = process.env.OMB_TEST_CLINIC_MSSQL ? JSON.parse(process.env.OMB_TEST_CLINIC_MSSQL) as Target : null;
const ollama = process.env.OMB_TEST_OLLAMA ? JSON.parse(process.env.OMB_TEST_OLLAMA) as { url: string; model: string } : null;
// Wednesday 2026-11-18, 09:00 in Amman. The demo's visits run from 2025-12-01 to 2026-11-15.
const NOW = Date.UTC(2026, 10, 18, 6, 0, 0);
// The workspace is one clinic, so a row filter on `clinic` fences a catalog to that clinic's rows.
const WORKSPACE = "Amman Central Clinic";

const connection = (): SqlConnection => ({
  host: target!.host, port: target!.port, database: target!.database, username: target!.readerUser, password: target!.readerPassword, encrypt: true, trustServerCertificate: true,
});
const direct = async (sql: string) => (await mssqlDriver.query(connection(), sql, {}, { maxRows: 500, timeoutMs: 30_000 })).rows;

const fakeModel: JsonModel = async <T>(call: Parameters<JsonModel>[0]) => ({ value: call.parse({
  objectDescription: "One row per scheduled clinic visit", grain: "one visit", warnings: [],
  columns: [
    { name: "clinic", description: "Clinic of the visit", role: "dimension", synonyms: ["clinic", "العيادة"], observedValues: ["Amman Central Clinic", "Dr. Invented"], unresolvedQuestions: [] },
    { name: "status", description: "Visit outcome", role: "dimension", synonyms: ["status"], observedValues: ["completed", "no_show", "cancelled"], unresolvedQuestions: [] },
    { name: "doctor", description: "Doctor", role: "dimension", synonyms: [], observedValues: [], unresolvedQuestions: [] },
    { name: "paid", description: "Invoice paid", role: "identifier", synonyms: [], observedValues: ["true"], unresolvedQuestions: [] },
  ],
  candidateMetrics: [
    { name: "Visits", description: "All visits", aggregation: "count", column: null, filterColumn: null, filterValues: [] },
    { name: "No-shows", description: "", aggregation: "count", column: null, filterColumn: "status", filterValues: ["no_show"] },
  ],
}) as T, model: "fake", attempts: 1 });

type Expectation = { kind: "value"; sql: string } | { kind: "ratio"; sql: string } | { kind: "rows"; sql: string };
const results: Array<{ question: string; expected: string; actual: string; ok: boolean }> = [];

describe.skipIf(!target)("the Data Context Engine on the clinic demo database", () => {
  const fixture = platformFixture({ sqlDriver: mssqlDriver, now: () => NOW, workspaceId: WORKSPACE, ...(ollama ? {} : { jsonModel: fakeModel }) });
  const { platform, people } = fixture;
  let connectorId = "";
  let snapshotId = "";
  let ask: (question: string, conversationKey?: string, botId?: string) => Promise<AnalyticsAnswer>;

  beforeAll(() => {
    if (ollama) platform.analyticsSettings.save({ ollamaUrl: ollama.url, model: ollama.model, planner: "deterministic", timeoutMs: 300_000, timezone: "Asia/Amman" }, people.admin);
    connectorId = platform.sql.saveConnector({
      name: "Clinic demo", host: target!.host, port: target!.port, database: target!.database, username: target!.readerUser, password: target!.readerPassword,
      encrypt: true, trustServerCertificate: true, maxRows: 500, timeoutMs: 30_000,
    }, people.admin).id;
  });

  it("checks the read-only login and reads the views' structure", async () => {
    const checks = Object.fromEntries((await platform.sql.checkConnection(connectorId, people.admin)).map(({ id, status }) => [id, status]));
    expect(checks).toEqual({ network: "pass", login: "pass", tls: "warn", database: "pass", metadata: "pass", read_only: "pass", approved_views: "skip", query: "pass" });
    const { snapshot } = await platform.discovery.snapshot(connectorId, people.admin);
    snapshotId = snapshot.id;
    expect(snapshot.objects.map(({ name }) => name)).toEqual(expect.arrayContaining(["dbo.ci_clinics", "dbo.ci_doctors", "dbo.ci_patients", VISITS]));
  }, 120_000);

  it("profiles clinic names, departments and flags, and never a doctor's name or a patient code", async () => {
    const policy = { sampleRows: 10_000, topValues: 20, timeoutMs: 30_000 };
    const visits = Object.fromEntries((await platform.profiler.profile(snapshotId, VISITS, policy, people.admin)).map((profile) => [profile.column, profile]));
    expect(visits.clinic!.topValues!.map(({ value }) => value).sort()).toEqual(["Amman Central Clinic", "Aqaba Coastal Clinic", "Irbid North Clinic", "Zarqa Family Clinic"]);
    expect(visits.department!.topValues).toHaveLength(6);
    expect(visits.paid).toMatchObject({ strategy: "categorical", reason: "a yes/no flag" });
    expect(visits.paid!.topValues!.map(({ value }) => value).sort()).toEqual(["(null)", "false", "true"]);
    expect(visits.doctor).toMatchObject({ strategy: "schema_only", sampled: 0 });
    expect(visits.patient_id).toMatchObject({ strategy: "schema_only", sampled: 0 });
    expect(visits.visit_id).toMatchObject({ strategy: "identifier", sampled: 6000, distinctInSample: 6000 });
    const patients = Object.fromEntries((await platform.profiler.profile(snapshotId, "dbo.ci_patients", policy, people.admin)).map((profile) => [profile.column, profile]));
    expect(patients).toMatchObject({ patient_code: { strategy: "schema_only" }, birth_year: { strategy: "schema_only" }, insurance_provider: { strategy: "categorical" }, gender: { strategy: "categorical" } });
    const doctors = await platform.profiler.profile(snapshotId, "dbo.ci_doctors", policy, people.admin);
    expect(JSON.stringify([visits, patients, doctors])).not.toMatch(/Dr\. |"P\d{5}"/u);
  }, 120_000);

  it("proposes, accepts into a draft without personal columns, publishes, and answers the golden questions", async () => {
    const proposal = await platform.metadataAgent.propose(snapshotId, VISITS, people.admin);
    expect(proposal.status).toBe("pending");
    const profiled = new Set(platform.profiler.get(snapshotId, VISITS).flatMap(({ topValues }) => topValues?.map(({ value }) => value) ?? []));
    expect(proposal.proposal.columns.every(({ observedValues }) => observedValues.every((value) => profiled.has(value)))).toBe(true);
    if (ollama) expect(proposal.provenance.model).toBe(ollama.model);
    const draft = platform.metadataAgent.accept(proposal.id, people.admin, {
      name: "Clinic visits", time: { column: "visit_date", storedAs: "local", timezone: "Asia/Amman" }, includeSynonyms: true, audience: { everyone: true, teams: [], people: [] },
    });
    expect(draft.status).toBe("draft");
    const approvedColumns = draft.definition.objects[0]!.columns.map(({ name }) => name);
    expect(approvedColumns).toEqual(expect.arrayContaining(["clinic", "department", "paid", "status", "visit_date", "amount_jod"]));
    expect(approvedColumns).not.toEqual(expect.arrayContaining(["doctor"]));
    expect(approvedColumns).not.toContain("patient_id");

    // The reviewer's catalog: metrics, values and their English and Arabic words (the JSON a person edits before approving).
    platform.sql.saveMappingSet({ connectorId, name: "Clinic visits", definition: clinicDefinition, audience: { everyone: true, teams: [], people: [] } }, people.admin, draft.id);
    const published = platform.sql.approveMappingSet(draft.id, people.admin, "Reviewed with the clinic manager");
    expect(Object.fromEntries((await platform.sql.checkConnection(connectorId, people.admin)).map(({ id, status }) => [id, status])).approved_views).toBe("pass");
    fixture.publish("clinic-bot", (config) => {
      config.access.everyone = true;
      config.capabilities.sqlKnowledge.enabled = false;
      Object.assign(config.capabilities.sqlExecution, { enabled: true, connectorId, mappingSetIds: [published.id], allowedObjects: [VISITS] });
    }, "analytics");
    ask = (question, conversationKey = `c-${results.length}`, botId = "clinic-bot") =>
      platform.analytics.ask({ principal: people.alice, botId, grants: platform.authorizer.grantsFor(people.alice, botId)!, question, conversationKey });

    const perClinic = "SELECT clinic, COUNT_BIG(*) FROM dbo.ci_visits GROUP BY clinic";
    const topPaid = "SELECT TOP (1) department, SUM(amount_jod) AS s FROM dbo.ci_visits WHERE paid = 1 GROUP BY department ORDER BY s DESC";
    const noShows = "SELECT SUM(CASE WHEN status = 'no_show' THEN 1 ELSE 0 END), COUNT_BIG(*) FROM dbo.ci_visits";
    const between = (from: string, to: string) => `SELECT COUNT_BIG(*) FROM dbo.ci_visits WHERE visit_date >= '${from}' AND visit_date < '${to}'`;
    const waitByDepartment = "SELECT department, AVG(CAST(wait_minutes AS FLOAT)) FROM dbo.ci_visits GROUP BY department";
    const irbidCancelled = "SELECT COUNT_BIG(*) FROM dbo.ci_visits WHERE status = 'cancelled' AND clinic = N'Irbid North Clinic' AND visit_date >= '2026-10-01' AND visit_date < '2026-11-01'";
    // Every clinic tied at the lowest rate is named.
    const lowestNoShow = `WITH r AS (SELECT clinic, SUM(CASE WHEN status = 'no_show' THEN 1 ELSE 0 END) AS ns, COUNT_BIG(*) AS n FROM dbo.ci_visits GROUP BY clinic)
      SELECT clinic, ns, n FROM r WHERE CAST(ns AS FLOAT) / n = (SELECT MIN(CAST(ns AS FLOAT) / n) FROM r)`;
    const golden: Array<[string[], Expectation]> = [
      [["How many visits per clinic?", "كم عدد الزيارات لكل عيادة؟"], { kind: "rows", sql: perClinic }],
      [["Which department has the highest paid revenue?", "Top department by paid revenue", "ما هو القسم الأعلى في الإيرادات المدفوعة؟"], { kind: "rows", sql: topPaid }],
      [["What is the no-show rate?", "ما نسبة عدم الحضور؟"], { kind: "ratio", sql: noShows }],
      [["How many visits this month?", "كم عدد الزيارات هذا الشهر؟"], { kind: "value", sql: between("2026-11-01", "2026-12-01") }],
      [["How many visits this year?", "كم عدد الزيارات هذه السنة؟"], { kind: "value", sql: between("2026-01-01", "2027-01-01") }],
      [["How many visits in 2025?", "كم عدد الزيارات في 2025؟"], { kind: "value", sql: between("2025-01-01", "2026-01-01") }],
      [["How many visits since 2026-11-01?", "كم عدد الزيارات منذ 2026-11-01؟"], { kind: "value", sql: between("2026-11-01", "2026-11-19") }],
      [["How many visits in the last 30 days?", "كم عدد الزيارات في آخر 30 يوماً؟"], { kind: "value", sql: between("2026-10-20", "2026-11-19") }],
      [["What is the average wait time by department?", "ما متوسط وقت الانتظار حسب القسم؟"], { kind: "rows", sql: waitByDepartment }],
      [["How many cancelled visits in Irbid last month?", "كم عدد الزيارات الملغاة في إربد الشهر الماضي؟"], { kind: "value", sql: irbidCancelled }],
      [["Which clinic has the lowest no-show rate?", "أي عيادة لديها أقل نسبة غياب؟"], { kind: "rows", sql: lowestNoShow }],
    ];
    for (const [questions, expectation] of golden) {
      const truth = await direct(expectation.sql);
      for (const question of questions) {
        const answer = await ask(question);
        expect(answer.status, `${question}: ${answer.text}`).toBe("answered");
        let expected: string;
        let actual: string;
        if (expectation.kind === "value") {
          expected = String(truth[0]![0]);
          actual = String(answer.value);
        } else if (expectation.kind === "ratio") {
          expected = `${truth[0]![0]}/${truth[0]![1]}`;
          actual = `${answer.numerator}/${answer.denominator}`;
        } else {
          const round = (value: unknown) => typeof value === "number" && !Number.isInteger(value) ? value.toFixed(2) : String(value);
          const shown = (rows: unknown[][]) => rows.map((row) => `${row[0]} ${row.slice(1).map(round).join("/")}`).sort().join("; ");
          expected = shown(truth);
          actual = shown(answer.rows!);
        }
        results.push({ question, expected, actual, ok: expected === actual });
        expect(actual, `${question}: ${answer.text}`).toBe(expected);
      }
    }
    // The numbers the demo is known for.
    const perClinicAnswer = await ask("How many visits per clinic?");
    expect(Object.fromEntries(perClinicAnswer.rows!)).toEqual({ "Amman Central Clinic": 1899, "Irbid North Clinic": 1519, "Zarqa Family Clinic": 1497, "Aqaba Coastal Clinic": 1085 });
    expect(perClinicAnswer.text).toBe("Visits by clinic: Amman Central Clinic 1,899, Irbid North Clinic 1,519, Zarqa Family Clinic 1,497, Aqaba Coastal Clinic 1,085.");
    expect((await ask("ما هو القسم الأعلى في الإيرادات المدفوعة؟")).text).toBe("الإيرادات المدفوعة حسب القسم، الأعلى أولاً: Dentistry 32,441.29.");
    expect((await ask("Which department has the highest paid revenue?")).text).toBe("Paid revenue by department, highest first: Dentistry 32,441.29.");
    expect((await ask("كم عدد الزيارات لكل عيادة؟")).text).toMatch(/^عدد الزيارات حسب العيادة: Amman Central Clinic 1,899، /u);
  }, 900_000);

  it("follows up, refuses changes, reads update requests, and asks about periods it cannot read", async () => {
    expect(await ask("How many no-shows this month?", "f1")).toMatchObject({ status: "answered", plan: { metric: "no_shows", time: { preset: "this_month" } } });
    const followUp = await ask("What about last month?", "f1");
    expect(followUp).toMatchObject({ status: "answered", provenance: { planner: "follow-up" }, plan: { metric: "no_shows", time: { preset: "last_month" } } });
    expect(followUp.value).toBe(Number((await direct("SELECT COUNT_BIG(*) FROM dbo.ci_visits WHERE status = 'no_show' AND visit_date >= '2026-10-01' AND visit_date < '2026-11-01'"))[0]![0]));
    const arabicFollowUp = await ask("وماذا عن الشهر الماضي؟", "f1");
    expect(arabicFollowUp).toMatchObject({ status: "answered", value: followUp.value, text: expect.stringMatching(/^الغياب: /u) });
    expect(await ask("Delete all no-show visits")).toMatchObject({ status: "unsupported", text: READ_ONLY_REFUSAL });
    expect(await ask("احذف زيارات عدم الحضور")).toMatchObject({ status: "unsupported", text: READ_ONLY_REFUSAL_AR });
    expect(await ask("Update me on visits this week")).toMatchObject({ status: "answered", value: 0, text: "Visits: 0, from 2026-11-16 to 2026-11-22 (Asia/Amman)." });
    expect(await ask("visits in the fiscal year")).toMatchObject({ status: "clarify" });
    expect(await ask("What is our revenue per patient name?")).toMatchObject({ status: "answered", ignored: expect.arrayContaining(["patient", "name"]) });
  }, 120_000);

  it("buckets weeks from Monday whatever the server's DATEFIRST", async () => {
    const answer = await ask("visits per week last month");
    expect(answer.status).toBe("answered");
    const monday = await direct("SET DATEFIRST 1; SELECT DATETRUNC(week, visit_date), COUNT_BIG(*) FROM dbo.ci_visits WHERE visit_date >= '2026-10-01' AND visit_date < '2026-11-01' GROUP BY DATETRUNC(week, visit_date) ORDER BY 1");
    expect(answer.rows).toEqual(monday);
    expect(answer.rows!.every(([period]) => new Date(String(period)).getUTCDay() === 1)).toBe(true);
    results.push({ question: "visits per week last month", expected: monday.map(([period, count]) => `${String(period).slice(0, 10)} ${count}`).join("; "),
      actual: answer.rows!.map(([period, count]) => `${String(period).slice(0, 10)} ${count}`).join("; "), ok: true });
  }, 120_000);

  it("fences a catalog and its profile to the workspace's own rows", async () => {
    const object = clinicDefinition.objects[0]!;
    const fenced: SqlMappingDefinition = {
      ...clinicDefinition,
      objects: [{ ...object, columns: object.columns.filter(({ name }) => name !== "clinic"), rowFilter: { column: "clinic", source: "workspace" } }],
      values: clinicDefinition.values!.filter(({ column }) => column !== "clinic"),
    };
    const draft = platform.sql.saveMappingSet({ connectorId, name: "One clinic", definition: fenced, audience: { everyone: true, teams: [], people: [] } }, people.admin);
    const published = platform.sql.approveMappingSet(draft.id, people.admin);
    fixture.publish("clinic-manager", (config) => {
      config.access.everyone = true;
      config.capabilities.sqlKnowledge.enabled = false;
      Object.assign(config.capabilities.sqlExecution, { enabled: true, connectorId, mappingSetIds: [published.id], allowedObjects: [VISITS] });
    }, "analytics");
    const total = await ask("How many visits?", "t1", "clinic-manager");
    expect(total).toMatchObject({ status: "answered", value: 1899 });
    expect(total.sql).toContain("[clinic] = @rf_");
    const byDepartment = await ask("كم عدد الزيارات حسب القسم؟", "t2", "clinic-manager");
    expect(byDepartment.rows!.reduce((sum, row) => sum + Number(row[1]), 0)).toBe(1899);
    results.push({ question: "How many visits? (fenced to Amman Central Clinic)", expected: "1899", actual: String(total.value), ok: total.value === 1899 });
    // V1 profiled across every tenant; now the published row filter fences the profile too.
    const profiles = Object.fromEntries((await platform.profiler.profile(snapshotId, VISITS, { sampleRows: 10_000, topValues: 20, timeoutMs: 30_000 }, people.admin)).map((profile) => [profile.column, profile]));
    expect(profiles.clinic).toMatchObject({ strategy: "schema_only", reason: "the row filter column: never sampled", sampled: 0 });
    expect(profiles.department!.sampled).toBe(1899);
  }, 120_000);

  it.skipIf(!ollama)("plans with the local model and records the model and prompt version", async () => {
    platform.analyticsSettings.save({ ollamaUrl: ollama!.url, model: ollama!.model, planner: "ollama", timeoutMs: 300_000, timezone: "Asia/Amman" }, people.admin);
    const answer = await ask("How many visits were cancelled in Irbid last month?", "m1");
    const truth = Number((await direct("SELECT COUNT_BIG(*) FROM dbo.ci_visits WHERE status = 'cancelled' AND clinic = N'Irbid North Clinic' AND visit_date >= '2026-10-01' AND visit_date < '2026-11-01'"))[0]![0]);
    expect(truth).toBeGreaterThan(0);
    results.push({ question: "[ollama] How many visits were cancelled in Irbid last month?", expected: String(truth), actual: `${answer.status} ${answer.value} ${JSON.stringify(answer.plan)}`, ok: answer.value === truth });
    expect(answer).toMatchObject({ status: "answered", value: truth, provenance: { planner: "ollama", model: expect.stringContaining("qwen2.5"), promptVersion: PLANNER_PROMPT_VERSION } });
    platform.analyticsSettings.save({ ollamaUrl: ollama!.url, model: ollama!.model, planner: "deterministic", timeoutMs: 300_000, timezone: "Asia/Amman" }, people.admin);
  }, 600_000);

  it("reports every golden answer", () => {
    if (process.env.OMB_TEST_REPORT) writeFileSync(process.env.OMB_TEST_REPORT, results.map(({ question, expected, actual, ok }) => `${ok ? "PASS" : "FAIL"} | ${question} | expected ${expected} | actual ${actual}`).join("\n"));
    console.log(results.map(({ question, expected, actual, ok }) => `${ok ? "PASS" : "FAIL"} | ${question} | expected ${expected} | actual ${actual}`).join("\n"));
    expect(results.every(({ ok }) => ok)).toBe(true);
  });
});
