// V2's fixes to V1's Data Context Engine, each in English and Arabic where language matters. V1's own tests stay in
// analytics.test.ts; devops/docs/agent-app/data-context-engine.md lists every difference.
import { describe, expect, it } from "vitest";

import type { AnalyticsPlan, DiscoveredObject } from "../../../shared/agent-platform.ts";
import { platformFixture } from "../platform.testkit.ts";
import type { Principal } from "../principal.ts";
import type { SqlDriver, SqlQueryResult } from "../sql-connectors.ts";
import { guardSqlQuery } from "../sql-guard.ts";
import { clinicCatalog, clinicColumns, clinicDefinition, CLINIC_VIEWS, VISITS } from "./clinic.testkit.ts";
import { compilePlan } from "./compiler.ts";
import { languageOf, READ_ONLY_REFUSAL_AR } from "./language.ts";
import { checkProposal } from "./metadata-agent.ts";
import { DEFAULT_SETTINGS, type JsonModel } from "./ollama.ts";
import { isChangeRequest, planQuestion, PLANNER_PROMPT_VERSION, READ_ONLY_REFUSAL, timeOf } from "./planner.ts";
import { strategyFor } from "./profiling.ts";
import { normalize, parseTime, resolve, stem, type Catalog } from "./resolver.ts";
import { serverTimeZone } from "./time.ts";

// Wednesday 2026-11-18, 09:00 in Amman (UTC+3).
const NOW = Date.UTC(2026, 10, 18, 6, 0, 0);
const plan = (question: string, options: { previous?: AnalyticsPlan | null; now?: number; catalogs?: Catalog[]; timezone?: string } = {}) =>
  planQuestion({ question, catalogs: options.catalogs ?? [clinicCatalog], previous: options.previous ?? null, now: options.now ?? NOW, mode: "deterministic", model: null,
    ...(options.timezone ? { timezone: options.timezone } : {}) });
const timeOfQuestion = async (question: string, now = NOW) => {
  const outcome = await plan(question, { now });
  if (outcome.status !== "planned") throw new Error(`${question}: ${JSON.stringify(outcome)}`);
  return outcome.plan.time;
};

describe("time: periods V1 silently read as all time or as one day", () => {
  it("reads this year, last year, a bare year and a year range as calendar years", async () => {
    expect(await timeOfQuestion("How many visits this year?")).toEqual({ from: "2026-01-01", to: "2026-12-31" });
    expect(await timeOfQuestion("How many visits last year?")).toEqual({ from: "2025-01-01", to: "2025-12-31" });
    expect(await timeOfQuestion("How many visits in 2025?")).toEqual({ from: "2025-01-01", to: "2025-12-31" });
    expect(await timeOfQuestion("visits between 2024 and 2025")).toEqual({ from: "2024-01-01", to: "2025-12-31" });
    expect(await timeOfQuestion("كم عدد الزيارات هذه السنة؟")).toEqual({ from: "2026-01-01", to: "2026-12-31" });
    expect(await timeOfQuestion("كم عدد الزيارات في العام الماضي؟")).toEqual({ from: "2025-01-01", to: "2025-12-31" });
    expect(await timeOfQuestion("كم عدد الزيارات في ٢٠٢٥؟")).toEqual({ from: "2025-01-01", to: "2025-12-31" });
  });

  it("reads since a date as that date to today, not that single day; a lone date is still one day", async () => {
    expect(await timeOfQuestion("How many visits since 2026-11-01?")).toEqual({ from: "2026-11-01", to: "2026-11-18" });
    expect(await timeOfQuestion("visits from 2026-11-01")).toEqual({ from: "2026-11-01", to: "2026-11-18" });
    expect(await timeOfQuestion("visits after 2026-11-01")).toEqual({ from: "2026-11-02", to: "2026-11-18" });
    expect(await timeOfQuestion("visits since 2025")).toEqual({ from: "2025-01-01", to: "2026-11-18" });
    expect(await timeOfQuestion("كم عدد الزيارات منذ 2026-11-01؟")).toEqual({ from: "2026-11-01", to: "2026-11-18" });
    expect(await timeOfQuestion("visits on 2026-11-01")).toEqual({ from: "2026-11-01", to: "2026-11-01" });
    expect(await timeOfQuestion("visits between 2026-11-01 and 2026-11-05")).toEqual({ from: "2026-11-01", to: "2026-11-05" });
    expect(await timeOfQuestion("الزيارات بين 2026-11-01 و2026-11-05")).toEqual({ from: "2026-11-01", to: "2026-11-05" });
  });

  it("reads quarters, named months and rolling weeks, months and years", async () => {
    expect(await timeOfQuestion("visits this quarter")).toEqual({ from: "2026-10-01", to: "2026-12-31" });
    expect(await timeOfQuestion("visits last quarter")).toEqual({ from: "2026-07-01", to: "2026-09-30" });
    expect(await timeOfQuestion("visits in October")).toEqual({ from: "2026-10-01", to: "2026-10-31" });
    expect(await timeOfQuestion("visits in December")).toEqual({ from: "2025-12-01", to: "2025-12-31" });
    expect(await timeOfQuestion("visits in February 2026")).toEqual({ from: "2026-02-01", to: "2026-02-28" });
    expect(await timeOfQuestion("visits in the last 3 months")).toEqual({ from: "2026-08-19", to: "2026-11-18" });
    expect(await timeOfQuestion("visits in the past 2 weeks")).toEqual({ from: "2026-11-05", to: "2026-11-18" });
    expect(await timeOfQuestion("كم عدد الزيارات في شهر تشرين الأول؟")).toEqual({ from: "2026-10-01", to: "2026-10-31" });
    expect(await timeOfQuestion("كم عدد الزيارات في أكتوبر؟")).toEqual({ from: "2026-10-01", to: "2026-10-31" });
    expect(await timeOfQuestion("كم عدد الزيارات في آخر أسبوعين؟")).toEqual({ from: "2026-11-05", to: "2026-11-18" });
    expect(await timeOfQuestion("كم عدد الزيارات في آخر 3 أشهر؟")).toEqual({ from: "2026-08-19", to: "2026-11-18" });
  });

  it("keeps V1's presets, in English and Arabic", async () => {
    for (const [english, arabic, preset] of [
      ["visits today", "الزيارات اليوم", "today"], ["visits yesterday", "الزيارات بالأمس", "yesterday"], ["visits this week", "الزيارات هذا الأسبوع", "this_week"],
      ["visits last week", "الزيارات الأسبوع الماضي", "last_week"], ["visits this month", "الزيارات هذا الشهر", "this_month"],
      ["visits last month", "الزيارات الشهر الماضي", "last_month"], ["visits in the last 7 days", "الزيارات في آخر 7 أيام", "last_7_days"],
      ["visits in the last 30 days", "الزيارات خلال آخر ٣٠ يوماً", "last_30_days"],
    ] as const) {
      expect(await timeOfQuestion(english), english).toEqual({ preset });
      expect(await timeOfQuestion(arabic), arabic).toEqual({ preset });
    }
    expect(parseTime("messages last 3 days")).toEqual({ lastDays: 3 });
  });

  it("asks instead of answering for all time when a period word is not understood, or two periods are named", async () => {
    expect(await plan("visits in the fiscal year")).toMatchObject({ status: "clarify", question: expect.stringMatching(/which period/) });
    expect(await plan("كم عدد الزيارات في السنة المالية؟")).toMatchObject({ status: "clarify", question: expect.stringMatching(/فترة/u) });
    expect(await plan("How many visits until 2026-11-01?")).toMatchObject({ status: "clarify", question: expect.stringMatching(/^From when\?/) });
    expect(await plan("visits today compared with yesterday")).toMatchObject({ status: "clarify", question: expect.stringMatching(/more than one period/) });
    expect(await plan("visits overall this month")).toMatchObject({ status: "planned", plan: { time: { preset: "this_month" } } });
  });

  it("counts today in the catalog's time zone, and gives the model that today instead of the UTC date", async () => {
    const lateEvening = Date.UTC(2026, 10, 17, 22, 30); // 01:30 on 18 November in Amman, still the 17th in UTC
    expect(await timeOfQuestion("visits since 2026-11-01", lateEvening)).toEqual({ from: "2026-11-01", to: "2026-11-18" });
    expect(timeOf({ since: "2026-11-01" }, "UTC", lateEvening)).toEqual({ from: "2026-11-01", to: "2026-11-17" });
    let sent: { today: string; timezone: string } | null = null;
    const model: JsonModel = async <T>(call: Parameters<JsonModel>[0]) => {
      sent = JSON.parse(call.user) as { today: string; timezone: string };
      return { value: call.parse({ metric: "0/visits", valueIds: [], timePreset: "today", from: "", to: "", groupBy: "", series: "none", rank: "none", clarification: "" }) as T, model: "fake", attempts: 1 };
    };
    await planQuestion({ question: "how busy were we", catalogs: [clinicCatalog], previous: null, now: lateEvening, mode: "ollama", model });
    expect(sent).toMatchObject({ today: "2026-11-18", timezone: "Asia/Amman" });
    const berlin: Catalog = { ...clinicCatalog, mappingSetId: "ms_berlin", definition: { ...clinicDefinition, objects: [{ ...clinicDefinition.objects[0]!, time: { column: "visit_date", storedAs: "utc", timezone: "Europe/Berlin" } }] } };
    await planQuestion({ question: "how busy were we", catalogs: [clinicCatalog, berlin], previous: null, now: lateEvening, mode: "ollama", model, timezone: "America/New_York" });
    expect(sent).toMatchObject({ today: "2026-11-17", timezone: "America/New_York" });
    expect(DEFAULT_SETTINGS.timezone).toBe(serverTimeZone());
  });

  it("buckets weeks from Monday, like the presets, whatever the server's DATEFIRST, and months without DATETRUNC", () => {
    const week = compilePlan({ mappingSetId: "ms_clinic", metric: "visits", filters: [], time: { preset: "last_month" }, series: "week" }, clinicCatalog, NOW);
    expect(week.sql).toContain("DATEADD(day, -(DATEDIFF(day, 0, t.[visit_date]) % 7), CAST(t.[visit_date] AS DATE)) AS period");
    const month = compilePlan({ mappingSetId: "ms_clinic", metric: "visits", filters: [], time: { preset: "all_time" }, series: "month" }, clinicCatalog, NOW);
    expect(month.sql).toContain("DATEFROMPARTS(YEAR(t.[visit_date]), MONTH(t.[visit_date]), 1) AS period");
    const objects = [{ name: VISITS, columns: clinicDefinition.objects[0]!.columns.map(({ name }) => name) }];
    for (const compiled of [week, month]) {
      expect(compiled.sql).not.toContain("DATETRUNC");
      expect(guardSqlQuery(compiled.sql, { maxRows: 200, objects, parameters: Object.keys(compiled.parameters) }), compiled.sql).toMatchObject({ ok: true });
    }
  });
});

describe("Arabic questions", () => {
  it("normalizes letter forms, diacritics, tatweel and digits, and stems the article, plurals and the feminine ending", () => {
    expect(normalize("أَحمد إربد آب")).toBe(normalize("احمد اربد اب"));
    expect(normalize("عيادة مستشفى")).toBe("عياده مستشفي");
    expect(normalize("الزيـــارات ٢٠٢٦")).toBe("الزيارات 2026");
    expect(stem(normalize("العيادات"))).toBe(stem(normalize("عيادة")));
    expect(stem(normalize("الزيارات"))).toBe(stem(normalize("زيارة")));
    expect(stem(normalize("المدفوعة"))).toBe(stem(normalize("مدفوع")));
    expect(stem(normalize("للعيادة"))).toBe(stem(normalize("عيادة")));
    expect(languageOf("كم زيارة في Amman Central Clinic؟")).toBe("ar");
    expect(languageOf("How many visits in عيادة عمان?")).toBe("en");
  });

  it("plans the same questions in Arabic as in English", async () => {
    const pairs: Array<[string, string]> = [
      ["How many visits per clinic?", "كم عدد الزيارات لكل عيادة؟"],
      ["Which department has the highest paid revenue?", "ما هو القسم الأعلى في الإيرادات المدفوعة؟"],
      ["What is the no-show rate?", "ما نسبة عدم الحضور؟"],
      ["How many visits this month?", "كم عدد الزيارات هذا الشهر؟"],
      ["How many cancelled visits in Aqaba last week?", "كم عدد الزيارات الملغاة في العقبة الأسبوع الماضي؟"],
      ["What is the average wait time by department?", "ما متوسط وقت الانتظار حسب القسم؟"],
      ["monthly visits this year", "الزيارات شهرياً هذه السنة"],
      ["Which clinic has the lowest no-show rate?", "أي عيادة لديها أقل نسبة غياب؟"],
      ["Which month had the most visits?", "أي شهر كان فيه أكثر زيارات؟"],
      ["Top 3 clinics by visits last month", "أعلى 3 عيادات من حيث الزيارات الشهر الماضي"],
    ];
    for (const [english, arabic] of pairs) {
      const [en, ar] = [await plan(english), await plan(arabic)];
      expect(en, english).toMatchObject({ status: "planned" });
      expect(ar, arabic).toEqual(en);
    }
    expect(await plan("كم عدد الزيارات لكل عيادة؟")).toMatchObject({ plan: { metric: "visits", groupBy: "clinic" } });
    expect(await plan("ما هو القسم الأعلى في الإيرادات المدفوعة؟")).toMatchObject({ plan: { metric: "paid_revenue", groupBy: "department", order: "desc", limit: 1, filters: [] } });
  });

  it("asks and refuses in Arabic, and follows up on an Arabic question", async () => {
    expect(await plan("كم عدد المرضى الجدد؟", { catalogs: [clinicCatalog] })).toMatchObject({ status: "unsupported", reason: expect.stringMatching(/^لا يوجد مقياس معتمد/u) });
    const first = await plan("كم عدد الزيارات الملغاة هذا الشهر؟");
    if (first.status !== "planned") throw new Error("expected a plan");
    expect(await plan("وماذا عن الشهر الماضي؟", { previous: first.plan })).toEqual({ status: "planned", planner: "follow-up", plan: { ...first.plan, time: { preset: "last_month" } } });
  });
});

describe("ranking: highest, top, most and their Arabic words", () => {
  it("ranks the column the question names, not a column the metric's own words name", async () => {
    expect(await plan("Top department by paid revenue")).toMatchObject({ plan: { metric: "paid_revenue", groupBy: "department", order: "desc", limit: 1 } });
    expect(await plan("Top 3 clinics by visits last month")).toMatchObject({ plan: { metric: "visits", groupBy: "clinic", order: "desc", limit: 3, time: { preset: "last_month" } } });
    expect(await plan("Which clinic has the lowest no-show rate?")).toMatchObject({ plan: { groupBy: "clinic", order: "asc", limit: 1 } });
    expect(await plan("Which month had the most visits?")).toMatchObject({ plan: { series: "month", order: "desc", limit: 1 } });
    expect(await plan("How many visits per clinic?")).toEqual({ status: "planned", planner: "deterministic",
      plan: { mappingSetId: "ms_clinic", metric: "visits", filters: [], time: { preset: "all_time" }, groupBy: "clinic" } });
  });

  it("orders a ranked rate by the rate itself, and the guard accepts it", () => {
    const compiled = compilePlan({ mappingSetId: "ms_clinic", metric: "no_show_rate", filters: [], time: { preset: "all_time" }, groupBy: "clinic", order: "asc", limit: 1 }, clinicCatalog, NOW);
    expect(compiled.sql).toMatch(/^SELECT TOP \(11\) t\.\[clinic\] AS group_value, .* ORDER BY CAST\(SUM\(CASE WHEN t\.\[status\] = @p1 THEN 1 ELSE 0 END\) AS FLOAT\) \/ NULLIF\(COUNT_BIG\(\*\), 0\) ASC, t\.\[clinic\]$/u);
    expect(compiled.ranked).toEqual({ limit: 1 });
    const objects = [{ name: VISITS, columns: clinicDefinition.objects[0]!.columns.map(({ name }) => name) }];
    expect(guardSqlQuery(compiled.sql, { maxRows: 200, objects, parameters: Object.keys(compiled.parameters) })).toMatchObject({ ok: true });
  });

  it("reports an aggregation word the chosen metric does not use instead of ignoring it silently", async () => {
    expect(await plan("average visits per clinic")).toMatchObject({ status: "planned", ignored: ["average"] });
    expect(resolve("What is the average wait time?", [clinicCatalog]).unexplained).toEqual([]);
  });
});

describe("breakdowns and overlapping values, found by the live demo", () => {
  // A catalog with the city Amman as a value too, and clinic_city listed before clinic, as a reviewer's catalog may be.
  const withCity: Catalog = { ...clinicCatalog, definition: {
    ...clinicDefinition,
    objects: [{ ...clinicDefinition.objects[0]!, columns: [...clinicDefinition.objects[0]!.columns].sort((a, b) => (b.name === "clinic_city" ? 1 : 0) - (a.name === "clinic_city" ? 1 : 0)) }],
    values: [...clinicDefinition.values!, { id: "clinic_city_amman", object: VISITS, column: "clinic_city", canonical: "Amman", aliases: ["عمان"] }],
  } };

  it("breaks down by the column after a bare each, in English and Arabic, and keeps each month a series", async () => {
    expect(await plan("How many completed visits did each clinic have last month?")).toMatchObject({ status: "planned",
      plan: { metric: "visits", filters: [{ valueId: "status_completed" }], time: { preset: "last_month" }, groupBy: "clinic" } });
    expect(await plan("كم زيارة مكتملة في كل عيادة الشهر الماضي؟")).toMatchObject({ status: "planned",
      plan: { metric: "visits", filters: [{ valueId: "status_completed" }], time: { preset: "last_month" }, groupBy: "clinic" } });
    const monthly = await plan("How many visits each month this year?");
    expect(monthly).toMatchObject({ status: "planned", plan: { series: "month" } });
    expect(monthly.status === "planned" && monthly.plan.groupBy).toBeFalsy();
  });

  it("groups by the column the phrase names before a longer column whose name merely contains it", async () => {
    expect(await plan("visits for each clinic", { catalogs: [withCity] })).toMatchObject({ plan: { groupBy: "clinic" } });
    expect(await plan("visits by city", { catalogs: [withCity] })).toMatchObject({ plan: { groupBy: "clinic_city" } });
    expect(await plan("visits by type")).toMatchObject({ plan: { groupBy: "visit_type" } });
    // An identifier is never a breakdown: "per visit" names the row, not a column to group by.
    expect(resolve("average wait per visit", [clinicCatalog]).groupBy.map(({ column }) => column)).not.toContain("visit_id");
  });

  it("weighs only the words that say what is counted, so number of visits does not tie with completed visits", async () => {
    const completed: Catalog = { ...clinicCatalog, definition: { ...clinicDefinition, metrics: [...clinicDefinition.metrics!,
      { id: "completed_visits", name: "Completed visits", description: "", object: VISITS, aggregation: "count", filters: [{ column: "status", op: "eq", values: ["completed"] }],
        synonyms: ["الزيارات المكتملة"] }] } };
    expect(await plan("كم عدد الزيارات المكتملة لكل عيادة الشهر الماضي؟", { catalogs: [completed] })).toMatchObject({ status: "planned",
      plan: { metric: "completed_visits", groupBy: "clinic", time: { preset: "last_month" } } });
    expect(await plan("What is the number of completed visits per clinic?", { catalogs: [completed] })).toMatchObject({ status: "planned",
      plan: { metric: "completed_visits", groupBy: "clinic" } });
    expect(await plan("كم عدد الزيارات؟", { catalogs: [completed] })).toMatchObject({ status: "planned", plan: { metric: "visits" } });
  });

  it("filters by the longest value a phrase names, not also by a shorter value inside it", async () => {
    expect(await plan("How much paid revenue did Amman Central Clinic collect this year?", { catalogs: [withCity] })).toMatchObject({
      status: "planned", plan: { metric: "paid_revenue", filters: [{ valueId: "clinic_amman_central_clinic" }] } });
    expect(await plan("كم عدد الزيارات في عيادة عمان المركزية؟", { catalogs: [withCity] })).toMatchObject({
      status: "planned", plan: { metric: "visits", filters: [{ valueId: "clinic_amman_central_clinic" }] } });
    expect(await plan("How many visits in Amman?", { catalogs: [withCity] })).toMatchObject({
      status: "planned", plan: { metric: "visits", filters: [{ valueId: "clinic_city_amman" }] } });
  });
});

describe("refusing requests to change data", () => {
  it("refuses changes in English and Arabic but answers reads that start with the same verbs", async () => {
    for (const question of ["Delete all no-show visits", "please remove cancelled visits", "Can you update the visits to completed?", "drop the visits table"]) {
      expect(await plan(question), question).toEqual({ status: "unsupported", reason: READ_ONLY_REFUSAL });
    }
    for (const question of ["احذف زيارات عدم الحضور", "امسح الزيارات الملغاة", "عدّل حالة الزيارات إلى مكتملة", "حدّث بيانات الزيارات", "من فضلك أضف زيارة جديدة", "هل يمكنك حذف الزيارات الملغاة؟"]) {
      expect(await plan(question), question).toEqual({ status: "unsupported", reason: READ_ONLY_REFUSAL_AR });
    }
    for (const question of ["Update me on visits this week", "update on visits this week", "Drop in visits last month?", "حدّثني عن الزيارات هذا الأسبوع", "أريد تحديثاً عن الزيارات هذا الشهر"]) {
      expect(isChangeRequest(question), question).toBe(false);
      expect(await plan(question), question).toMatchObject({ status: "planned", plan: { metric: "visits" } });
    }
    expect(await plan("Update me on visits this week")).toEqual({ status: "planned", planner: "deterministic",
      plan: { mappingSetId: "ms_clinic", metric: "visits", filters: [], time: { preset: "this_week" } } });
  });
});

describe("profiling privacy on the clinic views", () => {
  const strategies = (view: keyof typeof CLINIC_VIEWS) => Object.fromEntries(clinicColumns(view).map((column) => [column.name, strategyFor(column, undefined, view).strategy]));

  it("samples organisational names and flags, never person names, personal identifiers or clinical details", () => {
    expect(strategies("dbo.ci_visits")).toEqual({
      visit_id: "identifier", patient_id: "schema_only", scheduled_at: "temporal", visit_date: "temporal", visit_type: "categorical", status: "categorical",
      wait_minutes: "numeric", clinic: "categorical", clinic_city: "categorical", doctor: "schema_only", department: "categorical", amount_jod: "numeric", paid: "categorical",
    });
    expect(strategies("dbo.ci_patients")).toEqual({
      patient_id: "schema_only", patient_code: "schema_only", gender: "categorical", birth_year: "schema_only", city: "categorical",
      insurance_provider: "categorical", registered_on: "temporal",
    });
    expect(strategies("dbo.ci_doctors")).toEqual({ doctor_id: "schema_only", doctor: "schema_only", department: "categorical", clinic: "categorical" });
    expect(strategies("dbo.ci_clinics")).toEqual({ clinic_id: "identifier", clinic: "categorical", city: "categorical", opened_on: "temporal" });
    expect(strategies("dbo.vw_ClinicVisitsDaily")).toMatchObject({ ClinicName: "categorical", City: "categorical", DepartmentName: "categorical", VisitDate: "temporal", RevenueJod: "numeric" });
    expect(strategyFor({ name: "paid", type: "bit" })).toEqual({ strategy: "categorical", reason: "a yes/no flag" });
  });

  it("classifies the names V1 got wrong", () => {
    const cases: Array<[string, string, string]> = [
      ["ClinicName", "nvarchar", "categorical"], ["DepartmentName", "nvarchar", "categorical"], ["Is_Paid", "bit", "categorical"], ["Valid", "nvarchar", "categorical"],
      ["DoctorName", "nvarchar", "schema_only"], ["physician", "nvarchar", "schema_only"], ["provider", "nvarchar", "schema_only"], ["staff", "nvarchar", "schema_only"],
      ["MRN", "varchar", "schema_only"], ["PatientMRN", "varchar", "schema_only"], ["national_id", "varchar", "schema_only"], ["phone", "varchar", "schema_only"],
      ["Email", "nvarchar", "schema_only"], ["Diagnosis", "nvarchar", "schema_only"], ["diagnosis_code", "varchar", "schema_only"], ["notes", "nvarchar", "free_text"],
      ["specialty", "nvarchar", "categorical"], ["branch", "nvarchar", "categorical"], ["FullName", "nvarchar", "schema_only"], ["patient_gender", "char", "categorical"],
    ];
    for (const [name, type, strategy] of cases) expect(strategyFor({ name, type, maxLength: 60 }).strategy, name).toBe(strategy);
    expect(strategyFor({ name: "name", type: "nvarchar", maxLength: 80 }, undefined, "dbo.clinics").strategy).toBe("categorical");
    expect(strategyFor({ name: "name", type: "nvarchar", maxLength: 80 }, undefined, "dbo.patients").strategy).toBe("schema_only");
    expect(strategyFor({ name: "doctor", type: "nvarchar", maxLength: 80 }, "internal").strategy).toBe("categorical");
  });
});

/** A driver over the clinic views that answers profiling and questions with rows the test chose. */
function clinicDriver(objects: DiscoveredObject[], answer: (sql: string, parameters: Record<string, string | number | null>) => SqlQueryResult) {
  const calls: Array<{ sql: string; parameters: Record<string, string | number | null> }> = [];
  const driver: SqlDriver & { calls: typeof calls } = {
    calls,
    async test() { return { serverVersion: "16.0 (fake)" }; },
    async discover() { return objects; },
    async query(_connection, sql, parameters) { calls.push({ sql, parameters }); return answer(sql, parameters); },
  };
  return driver;
}

const visitsObject: DiscoveredObject = { name: VISITS, type: "view", columns: clinicColumns("dbo.ci_visits").map((column) => ({ ...column, nullable: true })) };
const tenantObject: DiscoveredObject = { name: "dbo.vw_Visits", type: "view", columns: [{ name: "TenantId", type: "nvarchar", maxLength: 64 }, { name: "status", type: "varchar", maxLength: 10 }] };
const profileAnswer = (sql: string): SqlQueryResult => sql.includes("AS value, COUNT_BIG(*) AS n")
  ? { columns: ["value", "n"], rows: [["completed", 3], ["no_show", 1], ["cancelled", 1]], truncated: false }
  : { columns: ["total"], rows: [[4]], truncated: false };

describe("profiling within a tenant's rows", () => {
  const setup = (person?: Principal) => {
    const driver = clinicDriver([tenantObject], profileAnswer);
    const fixture = platformFixture({ sqlDriver: driver });
    const connector = fixture.platform.sql.saveConnector({ name: "R", host: "sql.test", database: "R", username: "reader", password: "x" }, fixture.people.admin);
    return { fixture, driver, connector, actor: person ?? fixture.people.admin };
  };
  const policy = { sampleRows: 100, topValues: 5, timeoutMs: 5_000 };

  it("refuses to read an object with a tenant column across tenants, and applies the row filter it is given", async () => {
    const { fixture, driver, connector, actor } = setup();
    const { snapshot } = await fixture.platform.discovery.snapshot(connector.id, actor);
    await expect(fixture.platform.profiler.profile(snapshot.id, "dbo.vw_Visits", policy, actor)).rejects.toThrow(/looks like a tenant column/);
    expect(driver.calls).toEqual([]);
    const profiles = await fixture.platform.profiler.profile(snapshot.id, "dbo.vw_Visits", { ...policy, rowFilter: { column: "TenantId", source: "workspace" } }, actor);
    expect(driver.calls.every(({ sql, parameters }) => sql.includes("FROM [dbo].[vw_Visits] WHERE [TenantId] = @rf0) AS s") && parameters.rf0 === fixture.workspaceId)).toBe(true);
    expect(profiles.find(({ column }) => column === "TenantId")).toMatchObject({ strategy: "schema_only", sampled: 0 });
    expect(driver.calls.some(({ sql }) => sql.includes("s.[TenantId]"))).toBe(false);
  });

  it("applies the row filter of any mapping set on the connection that names the object", async () => {
    const { fixture, driver, connector, actor } = setup();
    const { snapshot } = await fixture.platform.discovery.snapshot(connector.id, actor);
    fixture.platform.sql.saveMappingSet({ connectorId: connector.id, name: "Visits", audience: { everyone: true, teams: [], people: [] }, definition: {
      domain: "", objects: [{ name: "dbo.vw_Visits", description: "", columns: [{ name: "status", description: "" }], rowFilter: { column: "TenantId", source: "person_email" } }],
    } }, actor);
    await fixture.platform.profiler.profile(snapshot.id, "dbo.vw_Visits", policy, actor);
    expect(driver.calls[0]).toMatchObject({ sql: expect.stringContaining("WHERE [TenantId] = @rf0"), parameters: { rf0: "admin@clinic.test" } });
    await expect(fixture.platform.profiler.profile(snapshot.id, "dbo.vw_Visits", policy, fixture.people.owner)).rejects.toThrow(/no person e-mail/);
  });

  it("lets a person say a tenant-looking column is not a tenant fence", async () => {
    const { fixture, connector, actor } = setup();
    const { snapshot } = await fixture.platform.discovery.snapshot(connector.id, actor);
    await expect(fixture.platform.profiler.profile(snapshot.id, "dbo.vw_Visits", { ...policy, classifications: { TenantId: "internal" } }, actor)).resolves.toHaveLength(2);
  });
});

describe("accepting proposals", () => {
  const proposal = (overrides: Record<string, unknown> = {}) => ({
    objectDescription: "Visits", grain: "one visit", warnings: [],
    columns: [
      { name: "status", description: "Visit status", role: "dimension", synonyms: ["state", "الحالة"], observedValues: ["completed", "no_show"], unresolvedQuestions: [] },
      { name: "doctor", description: "Doctor", role: "dimension", synonyms: [], observedValues: [], unresolvedQuestions: [] },
      { name: "paid", description: "Paid flag", role: "identifier", synonyms: [], observedValues: [], unresolvedQuestions: [] },
    ],
    candidateMetrics: [{ name: "Visits", description: "All visits", aggregation: "count", column: null, filterColumn: null, filterValues: [] }],
    ...overrides,
  });
  const setup = (reply: () => Record<string, unknown>) => {
    const driver = clinicDriver([visitsObject], profileAnswer);
    const fixture = platformFixture({ sqlDriver: driver, jsonModel: async <T>(call: Parameters<JsonModel>[0]) => ({ value: call.parse(reply()) as T, model: "fake-model", attempts: 1 }) });
    const connector = fixture.platform.sql.saveConnector({ name: "R", host: "sql.test", database: "R", username: "reader", password: "x" }, fixture.people.admin);
    return { fixture, connector, admin: fixture.people.admin };
  };

  it("keeps personal columns out even when the object was never profiled", async () => {
    const { fixture, connector, admin } = setup(() => proposal());
    const { snapshot } = await fixture.platform.discovery.snapshot(connector.id, admin);
    const proposed = await fixture.platform.metadataAgent.propose(snapshot.id, VISITS, admin);
    const draft = fixture.platform.metadataAgent.accept(proposed.id, admin, { name: "Clinic" });
    const approved = draft.definition.objects[0]!.columns.map(({ name }) => name);
    expect(approved).not.toEqual(expect.arrayContaining(["doctor"]));
    expect(approved).not.toContain("patient_id");
    expect(approved).toEqual(expect.arrayContaining(["clinic", "department", "paid", "status", "visit_date"]));
  });

  it("adds to a reviewed draft on a second accept instead of wiping its values, aliases and metrics", async () => {
    let reply = proposal();
    const { fixture, connector, admin } = setup(() => reply);
    const { snapshot } = await fixture.platform.discovery.snapshot(connector.id, admin);
    await fixture.platform.profiler.profile(snapshot.id, VISITS, { sampleRows: 100, topValues: 5, timeoutMs: 5_000 }, admin);
    const first = fixture.platform.metadataAgent.accept((await fixture.platform.metadataAgent.propose(snapshot.id, VISITS, admin)).id, admin, { name: "Clinic" });
    const object = first.definition.objects[0]!;
    const reviewed = {
      ...first.definition,
      objects: [{ ...object, time: { column: "visit_date", storedAs: "local" as const, timezone: "Asia/Amman" },
        columns: object.columns.map((column) => column.name === "status" ? { ...column, description: "Hand-written", synonyms: ["visit status"] } : column) }],
      values: first.definition.values!.map((value) => value.canonical === "no_show" ? { ...value, aliases: ["no show", "عدم الحضور"] } : value),
      metrics: [...first.definition.metrics!,
        { id: "no_shows", name: "No-shows", description: "", object: VISITS, aggregation: "count" as const, filters: [{ column: "status", op: "eq" as const, values: ["no_show"] }] },
        { id: "no_show_rate", name: "No-show rate", description: "", object: VISITS, aggregation: "ratio" as const, numerator: "no_shows", denominator: "visits" }],
    };
    fixture.platform.sql.saveMappingSet({ connectorId: connector.id, name: "Clinic", definition: reviewed, audience: first.audience }, admin, first.id);
    reply = proposal({
      columns: [{ name: "status", description: "Model wording", role: "dimension", synonyms: ["state"], observedValues: ["completed", "no_show", "cancelled"], unresolvedQuestions: [] }],
      candidateMetrics: [{ name: "Cancelled visits", description: "", aggregation: "count", column: null, filterColumn: "status", filterValues: ["cancelled"] }],
    });
    const again = fixture.platform.metadataAgent.accept((await fixture.platform.metadataAgent.propose(snapshot.id, VISITS, admin)).id, admin, { mappingSetId: first.id, includeSynonyms: true });
    const status = again.definition.objects[0]!.columns.find(({ name }) => name === "status")!;
    expect(status).toMatchObject({ description: "Hand-written", synonyms: ["visit status"] });
    expect(again.definition.objects[0]!.time).toEqual({ column: "visit_date", storedAs: "local", timezone: "Asia/Amman" });
    expect(again.definition.values!.find(({ canonical }) => canonical === "no_show")!.aliases).toEqual(["no show", "عدم الحضور"]);
    expect(again.definition.values!.filter(({ column }) => column === "status").map(({ canonical }) => canonical)).toEqual(["completed", "no_show", "cancelled"]);
    expect(again.definition.metrics!.map(({ id }) => id)).toEqual(["visits", "no_shows", "no_show_rate", "cancelled_visits"]);
  });

  it("describes a bit column as a flag whatever role the model gave it", () => {
    const checked = checkProposal(proposal() as Parameters<typeof checkProposal>[0], { columns: [{ name: "paid", type: "bit" }, { name: "status", type: "varchar" }, { name: "doctor", type: "nvarchar" }] }, []);
    expect(checked.columns.find(({ name }) => name === "paid")!.role).toBe("dimension");
  });
});

describe("answers", () => {
  const ask = async (question: string, rows: unknown[][], columns: string[], options: { model?: JsonModel; planner?: "deterministic" | "ollama" } = {}) => {
    const fixture = platformFixture({ now: () => NOW, answer: () => ({ columns, rows, truncated: false }), ...(options.model ? { jsonModel: options.model } : {}) });
    const connector = fixture.platform.sql.saveConnector({ name: "Clinic", host: "sql.clinic.test", database: "ClinicDemo", username: "reader", password: "x" }, fixture.people.admin);
    const draft = fixture.platform.sql.saveMappingSet({ connectorId: connector.id, name: "Clinic visits", definition: clinicDefinition, audience: { everyone: true, teams: [], people: [] } }, fixture.people.admin);
    fixture.platform.sql.approveMappingSet(draft.id, fixture.people.admin);
    if (options.planner) fixture.platform.analyticsSettings.save({ ollamaUrl: "http://127.0.0.1:11434", model: "fake-model", planner: options.planner, timeoutMs: 10_000 }, fixture.people.admin);
    fixture.publish("clinic-bot", (config) => {
      config.access.everyone = true;
      Object.assign(config.capabilities.sqlExecution, { enabled: true, connectorId: connector.id, mappingSetIds: [draft.id], allowedObjects: [VISITS] });
      config.capabilities.sqlKnowledge.enabled = false;
    }, "analytics");
    const grants = fixture.platform.authorizer.grantsFor(fixture.people.alice, "clinic-bot")!;
    const answer = await fixture.platform.analytics.ask({ principal: fixture.people.alice, botId: "clinic-bot", grants, question, conversationKey: "c1" });
    return { answer, fixture };
  };

  it("answers an Arabic question in Arabic, with the catalog's Arabic names", async () => {
    const perClinic = [["Amman Central Clinic", 1873], ["Zarqa Family Clinic", 1502], ["Irbid North Clinic", 1499], ["Aqaba Coastal Clinic", 1126]];
    expect((await ask("كم عدد الزيارات لكل عيادة؟", perClinic, ["group_value", "value"])).answer.text)
      .toBe("عدد الزيارات حسب العيادة: Amman Central Clinic 1,873، Zarqa Family Clinic 1,502، Irbid North Clinic 1,499، Aqaba Coastal Clinic 1,126.");
    expect((await ask("How many visits per clinic?", perClinic, ["group_value", "value"])).answer.text)
      .toBe("Visits by clinic: Amman Central Clinic 1,873, Zarqa Family Clinic 1,502, Irbid North Clinic 1,499, Aqaba Coastal Clinic 1,126.");
    expect((await ask("ما هو القسم الأعلى في الإيرادات المدفوعة؟", [["Cardiology", 55996.06]], ["group_value", "value"])).answer.text)
      .toBe("الإيرادات المدفوعة حسب القسم، الأعلى أولاً: Cardiology 55,996.06.");
    expect((await ask("Which department has the highest paid revenue?", [["Cardiology", 55996.06]], ["group_value", "value"])).answer.text)
      .toBe("Paid revenue by department, highest first: Cardiology 55,996.06.");
    expect((await ask("ما نسبة عدم الحضور هذا الشهر؟", [[658, 6000]], ["numerator", "denominator"])).answer.text)
      .toBe("نسبة عدم الحضور: 11% (الغياب: 658 من أصل عدد الزيارات: 6,000)، من 2026-11-01 إلى 2026-11-30 (Asia/Amman).");
    expect((await ask("كم عدد الزيارات الملغاة أمس؟", [[12]], ["value"])).answer.text).toBe("عدد الزيارات: 12، حيث الحالة: cancelled، في 2026-11-17 (Asia/Amman).");
    expect((await ask("حدّثني عن الزيارات هذا الأسبوع", [[0]], ["value"])).answer).toMatchObject({ status: "answered", value: 0 });
    expect((await ask("احذف زيارات عدم الحضور", [], [])).answer).toMatchObject({ status: "unsupported", text: READ_ONLY_REFUSAL_AR });
  });

  it("keeps every row tied with the last one a ranking keeps", async () => {
    const rows = [["Aqaba Coastal Clinic", 0, 1126], ["Zarqa Family Clinic", 0, 1502], ["Amman Central Clinic", 312, 1873]];
    const { answer } = await ask("Which clinic has the lowest no-show rate?", rows, ["group_value", "numerator", "denominator"]);
    expect(answer.rows).toEqual(rows.slice(0, 2));
    expect(answer.text).toBe("No-show rate by clinic, lowest first: Aqaba Coastal Clinic 0%, Zarqa Family Clinic 0%.");
    expect((await ask("Top 2 clinics by visits", [["A", 9], ["B", 7], ["C", 7], ["D", 1]], ["group_value", "value"])).answer.rows).toEqual([["A", 9], ["B", 7], ["C", 7]]);
  });

  it("labels series periods as dates and states the ranking", async () => {
    const { answer } = await ask("Which month had the most visits?", [["2026-03-01T00:00:00.000Z", 571]], ["period", "value"]);
    expect(answer.text).toBe("Visits by month, highest first: 2026-03-01 571.");
  });

  it("records which model and planner prompt wrote a plan", async () => {
    const model: JsonModel = async <T>(call: Parameters<JsonModel>[0]) => ({ value: call.parse({
      metric: "0/visits", valueIds: [], timePreset: "this_month", from: "", to: "", groupBy: "", series: "none", rank: "none", clarification: "",
    }) as T, model: "qwen2.5:7b-instruct", attempts: 1 });
    const { answer, fixture } = await ask("how busy were we this month", [[259]], ["value"], { model, planner: "ollama" });
    expect(answer.provenance).toMatchObject({ planner: "ollama", model: "qwen2.5:7b-instruct", promptVersion: PLANNER_PROMPT_VERSION });
    expect(fixture.platform.analytics.history("clinic-bot")[0]).toMatchObject({ planner: "ollama", model: "qwen2.5:7b-instruct", promptVersion: PLANNER_PROMPT_VERSION });
    const audit = fixture.platform.audit.list({ action: "analytics.ask" })[0]!;
    expect(JSON.stringify(audit)).toContain(PLANNER_PROMPT_VERSION);
  });
});
