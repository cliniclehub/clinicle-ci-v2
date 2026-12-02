// A clinic catalog over the demo database's dbo.ci_visits view (demo/sql-agent/sqlserver-seed.sql), with the English and
// Arabic words a reviewer would approve. Shared by the unit tests and the live SQL Server suite.
import type { SqlMappingDefinition } from "../../../shared/agent-platform.ts";
import type { Catalog } from "./resolver.ts";

export const VISITS = "dbo.ci_visits";

/** The demo views' real columns, as discovery reads them. */
export const CLINIC_VIEWS = {
  "dbo.ci_clinics": [["clinic_id", "int"], ["clinic", "nvarchar", 80], ["city", "nvarchar", 40], ["opened_on", "date"]],
  "dbo.ci_doctors": [["doctor_id", "int"], ["doctor", "nvarchar", 80], ["department", "nvarchar", 40], ["clinic", "nvarchar", 80]],
  "dbo.ci_patients": [["patient_id", "int"], ["patient_code", "char", 6], ["gender", "char", 1], ["birth_year", "int"], ["city", "nvarchar", 40],
    ["insurance_provider", "nvarchar", 40], ["registered_on", "date"]],
  "dbo.ci_visits": [["visit_id", "int"], ["patient_id", "int"], ["scheduled_at", "datetime2"], ["visit_date", "date"], ["visit_type", "varchar", 12],
    ["status", "varchar", 10], ["wait_minutes", "int"], ["clinic", "nvarchar", 80], ["clinic_city", "nvarchar", 40], ["doctor", "nvarchar", 80],
    ["department", "nvarchar", 40], ["amount_jod", "decimal"], ["paid", "bit"]],
  // demo/v1-sqlserver/seed.sql
  "dbo.vw_ClinicVisitsDaily": [["ClinicName", "nvarchar", 80], ["City", "nvarchar", 40], ["DepartmentName", "nvarchar", 60], ["VisitDate", "date"],
    ["Appointments", "int"], ["Completed", "int"], ["NoShows", "int"], ["Cancelled", "int"], ["AvgWaitMinutes", "decimal"], ["RevenueJod", "decimal"]],
} as const satisfies Record<string, ReadonlyArray<readonly [string, string, number?]>>;

export const clinicColumns = (view: keyof typeof CLINIC_VIEWS) => CLINIC_VIEWS[view].map(([name, type, maxLength]) => ({ name, type, ...(maxLength ? { maxLength } : {}) }));

const value = (column: string, canonical: string, aliases: string[]) => ({
  id: `${column}_${canonical}`.toLowerCase().replace(/[^a-z0-9]+/gu, "_").replace(/_+$/u, ""), object: VISITS, column, canonical, aliases,
});

export const clinicDefinition: SqlMappingDefinition = {
  domain: "Clinics",
  objects: [{
    name: VISITS, description: "One row per scheduled visit", grain: "one visit",
    time: { column: "visit_date", storedAs: "local", timezone: "Asia/Amman" },
    columns: [
      { name: "visit_id", description: "", role: "identifier" },
      { name: "visit_date", description: "Day of the visit", role: "time", synonyms: ["date", "التاريخ"] },
      { name: "visit_type", description: "", role: "dimension", synonyms: ["visit type", "type of visit", "نوع الزيارة"] },
      { name: "status", description: "", role: "dimension", synonyms: ["visit status", "الحالة"] },
      { name: "wait_minutes", description: "", role: "measure", synonyms: ["wait", "وقت الانتظار"] },
      { name: "clinic", description: "", role: "dimension", synonyms: ["clinics", "العيادة", "عيادة", "العيادات"] },
      { name: "clinic_city", description: "", role: "dimension", synonyms: ["city", "المدينة"] },
      { name: "department", description: "", role: "dimension", synonyms: ["departments", "القسم", "قسم", "الأقسام"] },
      { name: "amount_jod", description: "", role: "measure", synonyms: ["amount", "المبلغ"] },
      { name: "paid", description: "Whether the invoice is paid", role: "dimension" },
    ],
  }],
  entities: [], relationships: [], definitions: [], statusMappings: [], templates: [],
  metrics: [
    { id: "visits", name: "Visits", description: "Every scheduled visit", object: VISITS, aggregation: "count",
      synonyms: ["visit", "appointments", "عدد الزيارات", "الزيارات", "زيارة", "المواعيد"] },
    { id: "no_shows", name: "No-shows", description: "", object: VISITS, aggregation: "count", filters: [{ column: "status", op: "eq", values: ["no_show"] }],
      synonyms: ["no shows", "missed visits", "الغياب"] },
    { id: "no_show_rate", name: "No-show rate", description: "", object: VISITS, aggregation: "ratio", numerator: "no_shows", denominator: "visits",
      synonyms: ["no show rate", "نسبة عدم الحضور", "نسبة الغياب"] },
    { id: "revenue", name: "Revenue", description: "", object: VISITS, aggregation: "sum", column: "amount_jod", synonyms: ["income", "الإيرادات"] },
    { id: "paid_revenue", name: "Paid revenue", description: "", object: VISITS, aggregation: "sum", column: "amount_jod",
      filters: [{ column: "paid", op: "eq", values: ["true"] }], synonyms: ["collected revenue", "الإيرادات المدفوعة"] },
    { id: "average_wait", name: "Average wait", description: "", object: VISITS, aggregation: "avg", column: "wait_minutes",
      synonyms: ["average wait time", "waiting time", "متوسط وقت الانتظار", "متوسط الانتظار"] },
  ],
  values: [
    value("status", "completed", ["completed", "attended", "المكتملة", "مكتملة"]),
    value("status", "no_show", ["no show", "no-show", "missed", "عدم الحضور"]),
    value("status", "cancelled", ["cancelled", "canceled", "الملغاة", "ملغاة"]),
    value("clinic", "Amman Central Clinic", ["amman central", "عيادة عمان المركزية"]),
    value("clinic", "Irbid North Clinic", ["irbid", "إربد", "عيادة إربد"]),
    value("clinic", "Zarqa Family Clinic", ["zarqa", "الزرقاء"]),
    value("clinic", "Aqaba Coastal Clinic", ["aqaba", "العقبة"]),
    value("department", "Cardiology", ["cardiology", "القلب"]),
    value("department", "Pediatrics", ["pediatrics", "الأطفال"]),
    value("visit_type", "telehealth", ["telehealth", "عن بعد"]),
    value("paid", "true", ["paid", "مدفوعة"]),
  ],
};

export const clinicCatalog: Catalog = { mappingSetId: "ms_clinic", version: 1, name: "Clinic visits", definition: clinicDefinition };
