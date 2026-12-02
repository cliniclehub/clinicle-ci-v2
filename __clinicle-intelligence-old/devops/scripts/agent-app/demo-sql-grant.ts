// The governed SQL grant the Allure demo gives its data bots (demo-workspace.ts), as plans over what the server reports:
// one approved mapping set over the demo's dbo.ci_ views, built from the connection's discovered schema, and each data
// bot's capability configuration with Live SQL queries on that connection and its own views. The seed sends both through
// the API Settings → Bot Builder uses (be/ai/server/routes/agent-platform.ts), which is the only thing that lets
// `data_load source: sqlserver://allure` through agent-platform/sql-snapshot-gate.ts. Pure functions, so the test can
// run them against the real validator and gate.
import { defaultCapabilityConfig, type BotCapabilityConfig, type ColumnRole, type DiscoveredObject, type SqlMappingDefinition } from "../../../be/ai/shared/agent-platform.ts";

export const MAPPING_SET_NAME = "Allure clinic views (no patient identities)";
export const EVERYONE = { everyone: true, teams: [], people: [] } as const;

/** A column that names or identifies a person, or holds free text: never approved, whichever view it is in. */
const PRIVATE_COLUMN = /patient_id|patient_name|first_name|last_name|full_name|phone|mobile|e-?mail|national_id|iqama|passport|date_of_birth|birth_date|^dob$|comment|notes?$|customer_vat_no|address/iu;
const NUMERIC = /^(?:int|bigint|smallint|tinyint|decimal|numeric|money|smallmoney|float|real)\b/iu;
const TEMPORAL = /^(?:date|datetime|datetime2|smalldatetime|datetimeoffset|time)\b/iu;

/** `ci_items` → `dbo.ci_items`; a name that already has a schema is kept. */
export const viewName = (view: string) => view.includes(".") ? view : `dbo.${view}`;
const viewKey = (name: string) => viewName(name).toLowerCase();

function role(column: { name: string; type: string }): ColumnRole {
  if (/_(?:id|code|no)$/iu.test(column.name)) return "identifier";
  if (TEMPORAL.test(column.type)) return "time";
  if (NUMERIC.test(column.type)) return "measure";
  return "dimension";
}

/** Metrics the Data catalog answers deterministically (data_ask); each is kept only when its view and column exist. */
const METRICS: NonNullable<SqlMappingDefinition["metrics"]> = [
  { id: "net_revenue", name: "Net revenue", description: "Net billed amount in SAR", object: "dbo.ci_patient_billing", aggregation: "sum", column: "net_amount", synonyms: ["revenue", "sales", "income"] },
  { id: "vat_billed", name: "VAT billed", description: "VAT billed in SAR", object: "dbo.ci_patient_billing", aggregation: "sum", column: "vat_amount", synonyms: ["vat", "tax"] },
  { id: "appointments", name: "Appointments", description: "Number of appointments", object: "dbo.ci_appointments", aggregation: "count", synonyms: ["bookings", "appointment count"] },
  { id: "avg_feedback_score", name: "Average feedback score", description: "Average patient score out of 10", object: "dbo.ci_patient_feedback", aggregation: "avg", column: "score", synonyms: ["feedback", "satisfaction", "nps"] },
  { id: "visits", name: "Visits", description: "Number of patient visits", object: "dbo.ci_visits", aggregation: "count", synonyms: ["visit count"] },
  { id: "leads", name: "Leads", description: "Number of marketing leads", object: "dbo.ci_leads", aggregation: "count", synonyms: ["lead count", "enquiries"] },
];

export const BRANCHES: Record<string, string> = { "BR-01": "Riyadh", "BR-02": "Jeddah", "BR-03": "Dammam", "BR-04": "Khobar", "BR-05": "Makkah" };

/**
 * The mapping set over `views`, from the connection's discovered schema: each view with its non-private columns, the
 * branch glossary and the metrics whose columns exist. A view the database does not have is reported, not invented.
 */
export function demoMappingDefinition(discovered: readonly DiscoveredObject[], views: readonly string[]): { definition: SqlMappingDefinition; missing: string[] } {
  const byKey = new Map(discovered.map((object) => [object.name.toLowerCase(), object]));
  const missing: string[] = [];
  const objects: SqlMappingDefinition["objects"] = [];
  for (const view of new Set(views.map(viewKey))) {
    const object = byKey.get(view);
    const columns = (object?.columns ?? []).filter(({ name }) => !PRIVATE_COLUMN.test(name));
    if (!object || !columns.length) { missing.push(view); continue; }
    objects.push({
      name: object.name,
      description: `Allure ${object.name.replace(/^dbo\.ci_/iu, "").replace(/_/gu, " ")} (synthetic demo data)`,
      columns: columns.map((column) => ({ name: column.name, description: "", type: column.type, role: role(column) })),
    });
  }
  const has = (objectName: string, column?: string) => {
    const object = objects.find(({ name }) => name.toLowerCase() === objectName.toLowerCase());
    return Boolean(object && (!column || object.columns.some(({ name }) => name.toLowerCase() === column.toLowerCase())));
  };
  const definition: SqlMappingDefinition = {
    domain: "Allure aesthetic clinics (five branches, synthetic data)",
    objects,
    entities: [], relationships: [], statusMappings: [], templates: [],
    definitions: [
      ...Object.entries(BRANCHES).map(([term, city]) => ({ term, meaning: `${city} branch (branch_id)` })),
      { term: "no-show", meaning: "an appointment whose status is No-show" },
      { term: "below reorder level", meaning: "a stock item whose quantity in ci_stock_on_hand is under its reorder_level in ci_items" },
    ],
    metrics: METRICS.filter((metric) => has(metric.object, metric.column)),
  };
  return { definition, missing };
}

/** Whether an approved definition already names every one of `views`. */
export function coversViews(definition: Pick<SqlMappingDefinition, "objects">, views: readonly string[]): boolean {
  const approved = new Set(definition.objects.map(({ name }) => viewKey(name)));
  return views.every((view) => approved.has(viewKey(view)));
}

/**
 * A data bot's configuration: the SQL Agent template (an analytics bot without the platform's conversation memory, as
 * the server's own template makes it), Live SQL queries on the demo connection with this bot's views, the connection's
 * own row and time limits, for everyone on the demo. The seed publishes it only when the published one differs.
 */
export function demoBotSqlConfig(input: { connector: { id: string; maxRows: number; timeoutMs: number }; mappingSetId: string; views: readonly string[] }): BotCapabilityConfig {
  const config = defaultCapabilityConfig("analytics");
  config.capabilities.conversationMemory.enabled = false;
  config.capabilities.sqlKnowledge = { enabled: true, mappingSetIds: [input.mappingSetId] };
  config.capabilities.sqlExecution = {
    enabled: true, connectorId: input.connector.id, mappingSetIds: [input.mappingSetId], allowedObjects: [...new Set(input.views.map(viewName))],
    access: "read_only", maxRows: input.connector.maxRows, timeoutMs: input.connector.timeoutMs,
  };
  config.access = { ...EVERYONE, teams: [], people: [] };
  return config;
}
