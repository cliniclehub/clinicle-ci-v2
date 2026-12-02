// Wire contract of the governed agent platform: bot capability configurations, their lifecycle, knowledge spaces, SQL
// connectors and mapping sets, task tools, teams, workflow runs and audit rows. A configuration is a request for
// capabilities, never a grant: the server validates every reference and intersects it with the person's own access.

import type { DataTier } from "./clinic-data.ts";

export const BOT_TYPES = ["document", "analytics", "workflow", "hybrid", "orchestrator", "custom"] as const;
export type BotType = (typeof BOT_TYPES)[number];

export const LONG_TERM_SCOPES = ["user", "team", "organization"] as const;
export type LongTermScope = (typeof LONG_TERM_SCOPES)[number];

export const CLASSIFICATIONS = ["internal", "confidential", "restricted"] as const;

/** `listed`: only the bots in `agentIds`. `accessible`: every published bot with document knowledge that the person
 * being served may use, decided per person on every request. Absent means `listed`. */
export const DELEGATION_SCOPES = ["listed", "accessible"] as const;
export type DelegationScope = (typeof DELEGATION_SCOPES)[number];

/** Group tints; each names a `--identity-*` colour that every skin defines. */
export const GROUP_COLORS = ["blue", "teal", "green", "cyan", "purple", "pink", "orange", "coral", "yellow"] as const;
export type GroupColor = (typeof GROUP_COLORS)[number];
export type Classification = (typeof CLASSIFICATIONS)[number];

/** Who may use something: everyone who can use the workspace, members of the listed teams, or the listed people
 * (lowercase email addresses; `owner` is the single owner of a personal install). */
export interface Audience {
  everyone: boolean;
  teams: string[];
  people: string[];
}

export interface BotCapabilities {
  conversationMemory: { enabled: boolean; recentMessageLimit: number; summaryStrategy: "rolling" | "none"; retentionDays: number | null };
  longTermMemory: { enabled: boolean; access: "read" | "read_write"; scopes: LongTermScope[]; collections: string[]; retentionDays: number | null };
  rag: { enabled: boolean; knowledgeSpaceIds: string[]; maxResults: number; strategy: "hybrid" | "lexical"; citations: "required" | "optional" };
  sqlKnowledge: { enabled: boolean; mappingSetIds: string[] };
  /** Always read-only; `access` is fixed so the contract says so. */
  sqlExecution: {
    enabled: boolean; connectorId: string | null; mappingSetIds: string[]; allowedObjects: string[];
    access: "read_only"; maxRows: number; timeoutMs: number;
  };
  /** Durable execution is always on; this only lets the bot read run history. */
  workflowContext: { enabled: boolean; history: "own" | "team" };
  episodicMemory: { enabled: boolean; access: "read" | "read_write"; scope: "own" | "team"; retentionDays: number | null };
  sharedTaskMemory: { enabled: boolean; access: "read" | "read_publish" };
  taskExecution: { enabled: boolean; toolIds: string[] };
  delegation: { enabled: boolean; agentIds: string[]; scope?: DelegationScope };
}

export type CapabilityKey = keyof BotCapabilities;

export const BUILDER_CAPABILITY_MODES = ["publish", "review", "hidden"] as const;
export type BuilderCapabilityMode = (typeof BUILDER_CAPABILITY_MODES)[number];
export interface BuilderPolicy {
  revision: number;
  modes: Partial<Record<CapabilityKey, BuilderCapabilityMode>>;
  sqlAgentTemplate?: boolean;
}

export interface BuilderPolicyView extends BuilderPolicy {
  canManage: boolean;
  canManageTemplates?: boolean;
}

export const builderCapabilityMode = (policy: BuilderPolicyView | undefined, key: CapabilityKey): BuilderCapabilityMode =>
  policy?.canManage ? "publish" : policy?.modes[key] ?? "publish";

export const sqlAgentTemplateAvailable = (policy: BuilderPolicyView | undefined): boolean =>
  policy?.sqlAgentTemplate === true && builderCapabilityMode(policy, "sqlKnowledge") !== "hidden" &&
  builderCapabilityMode(policy, "sqlExecution") !== "hidden";

export interface BotCapabilityConfig {
  schemaVersion: 1;
  botType: BotType;
  /** The orchestrator bot that manages this bot, or null. */
  orchestratorId: string | null;
  capabilities: BotCapabilities;
  /** Who may invoke the bot. */
  access: Audience;
}

export const CONFIG_LIMITS = {
  recentMessageLimit: { min: 1, max: 200 },
  retentionDays: { min: 1, max: 3650 },
  ragMaxResults: { min: 1, max: 12 },
  sqlMaxRows: { min: 1, max: 5000 },
  sqlTimeoutMs: { min: 1000, max: 120_000 },
  references: 32,
} as const;

const off = <T extends object>(value: T) => ({ enabled: false, ...value });

export function emptyAudience(): Audience {
  return { everyone: false, teams: [], people: [] };
}

/** The starting point the Bot Builder offers for each bot type. */
export function defaultCapabilityConfig(botType: BotType = "custom"): BotCapabilityConfig {
  const capabilities: BotCapabilities = {
    conversationMemory: { enabled: true, recentMessageLimit: 40, summaryStrategy: "rolling", retentionDays: null },
    longTermMemory: off({ access: "read" as const, scopes: ["user"] as LongTermScope[], collections: [], retentionDays: 365 }),
    rag: off({ knowledgeSpaceIds: [], maxResults: 5, strategy: "hybrid" as const, citations: "required" as const }),
    sqlKnowledge: off({ mappingSetIds: [] }),
    sqlExecution: off({ connectorId: null, mappingSetIds: [], allowedObjects: [], access: "read_only" as const, maxRows: 200, timeoutMs: 15_000 }),
    workflowContext: off({ history: "own" as const }),
    episodicMemory: off({ access: "read" as const, scope: "own" as const, retentionDays: 180 }),
    sharedTaskMemory: off({ access: "read" as const }),
    taskExecution: off({ toolIds: [] }),
    delegation: off({ agentIds: [] }),
  };
  if (botType === "document" || botType === "hybrid") {
    capabilities.rag.enabled = true;
    capabilities.longTermMemory.enabled = true;
  }
  if (botType === "analytics" || botType === "hybrid") {
    capabilities.sqlKnowledge.enabled = true;
    capabilities.sqlExecution.enabled = true;
  }
  if (botType === "workflow" || botType === "hybrid") {
    capabilities.workflowContext.enabled = true;
    capabilities.episodicMemory.enabled = true;
    capabilities.taskExecution.enabled = true;
  }
  if (botType === "hybrid" || botType === "orchestrator") {
    capabilities.sharedTaskMemory.enabled = true;
    capabilities.sharedTaskMemory.access = "read_publish";
    capabilities.delegation.enabled = true;
  }
  if (botType === "orchestrator") {
    capabilities.workflowContext.enabled = true;
    capabilities.delegation.scope = "accessible";
  }
  return { schemaVersion: 1, botType, orchestratorId: null, capabilities, access: emptyAudience() };
}

export const CAPABILITY_TYPES: ReadonlyArray<{ key: CapabilityKey; memoryType: string; title: string; description: string }> = [
  { key: "conversationMemory", memoryType: "A", title: "Conversation memory", description: "Recent messages and rolling summaries of this conversation." },
  { key: "longTermMemory", memoryType: "B", title: "Long-term memory", description: "Approved facts and preferences kept across conversations." },
  { key: "rag", memoryType: "C", title: "Document knowledge (RAG)", description: "Search of approved knowledge spaces, with citations." },
  { key: "sqlKnowledge", memoryType: "D", title: "SQL schema knowledge", description: "Approved views, columns, mappings and definitions." },
  { key: "sqlExecution", memoryType: "D", title: "Live SQL queries", description: "Read-only queries over approved views on a SQL Server connection." },
  { key: "workflowContext", memoryType: "E", title: "Workflow context", description: "Read access to the history of workflow runs." },
  { key: "episodicMemory", memoryType: "F", title: "Task history", description: "Approved outcomes of earlier tasks." },
  { key: "sharedTaskMemory", memoryType: "G", title: "Shared task memory", description: "Findings shared between agents in one authorized workflow." },
  { key: "taskExecution", memoryType: "-", title: "External task execution", description: "Approved actions through authorized task tools." },
  { key: "delegation", memoryType: "-", title: "Delegation", description: "Hand tasks to other published agents (orchestrators)." },
];

export function builderDefaults(type: BotType, policy?: BuilderPolicyView): BotCapabilityConfig {
  const draft = defaultCapabilityConfig(type);
  for (const { key } of CAPABILITY_TYPES) {
    if (builderCapabilityMode(policy, key) !== "publish") draft.capabilities[key].enabled = false;
  }
  return draft;
}

export type ConfigStatus = "draft" | "published" | "superseded" | "archived";
export type PublicationState = "active" | "disabled" | "archived";

export interface ValidationIssue {
  level: "error" | "warning";
  path: string;
  message: string;
}

export interface ConfigVersion {
  botId: string;
  version: number;
  status: ConfigStatus;
  config: BotCapabilityConfig;
  configHash: string;
  issues: ValidationIssue[] | null;
  validatedAt: number | null;
  createdBy: string;
  createdAt: number;
  publishedBy: string | null;
  publishedAt: number | null;
  note: string;
}

export interface PlatformBotSummary {
  id: string;
  name: string;
  description: string;
  botType: BotType | null;
  /** Null for a bot without a published configuration (legacy behaviour). */
  publishedVersion: number | null;
  state: PublicationState | null;
  draftVersion: number | null;
  orchestratorId: string | null;
}

export interface PlatformBotDetail extends PlatformBotSummary {
  draft: ConfigVersion | null;
  published: ConfigVersion | null;
}

export interface KnowledgeSpaceSource {
  /** The bot whose Knowledge Base library holds the documents. */
  libraryBotId: string;
  /** Empty: every document of the library. */
  documentIds: string[];
  /** A logical document inside one file: only passages on these pages. */
  pages?: { documentId: string; from: number; to: number }[];
}

export interface KnowledgeSpace {
  id: string;
  name: string;
  description: string;
  classification: Classification;
  sources: KnowledgeSpaceSource[];
  audience: Audience;
  archived: boolean;
  /** Counts only: the builder never shows document text. */
  documentCount: number;
  passageCount: number;
}

export interface SqlConnector {
  id: string;
  name: string;
  host: string;
  port: number;
  database: string;
  username: string;
  hasCredential: boolean;
  encrypt: boolean;
  trustServerCertificate: boolean;
  maxRows: number;
  timeoutMs: number;
  disabled: boolean;
  /** Clinic data tier (merge decision E2), set by an owner or admin; general when never set. A finance or restricted
   * connector locks every bot whose published configuration uses it to its department. */
  tier: DataTier;
}

export const COLUMN_ROLES = ["dimension", "measure", "time", "identifier", "text"] as const;
export type ColumnRole = (typeof COLUMN_ROLES)[number];

export interface SqlMappedColumn {
  name: string;
  description: string;
  type?: string;
  /** What the column is for; identifiers and free text are never profiled for values. */
  role?: ColumnRole;
  /** Absent means internal. Confidential and restricted columns are profiled for structure only. */
  classification?: Classification;
  synonyms?: string[];
}

/** A column the server always filters an object on: by this installation, by the asking person's email, or (SPEC-P34 P4
 * §3.2 R3) by their departments or clinic roles, each mapped to the database values its people may see. */
export type SqlRowFilter =
  | { column: string; source: "workspace" | "person_email" }
  | {
    column: string; source: "department" | "clinic_role";
    /** A department's name, or a clinic role's id (r_…) → the database values its people may see. */
    values: Record<string, string[]>;
    /** The departments or roles whose people see every row. */
    allRows: string[];
  };

export interface SqlMappedObject {
  name: string;
  description: string;
  columns: SqlMappedColumn[];
  rowFilter?: SqlRowFilter;
  /** What one row stands for, for example "one message". */
  grain?: string;
  /** The column that places a row in time, and how it is stored. */
  time?: { column: string; storedAs: "utc" | "local"; timezone: string };
}

export const METRIC_AGGREGATIONS = ["count", "count_distinct", "sum", "avg", "min", "max", "ratio", "transition_count"] as const;
export type MetricAggregation = (typeof METRIC_AGGREGATIONS)[number];

export const FILTER_OPS = ["eq", "neq", "in", "gt", "gte", "lt", "lte", "is_null", "not_null"] as const;
export type FilterOp = (typeof FILTER_OPS)[number];

/** One condition on a row. `gt`, `gte`, `lt` and `lte` compare numbers; `is_null` and `not_null` take no value. */
export interface MetricFilter {
  column: string;
  op: FilterOp;
  values: string[];
}

/** A business event that is no column: an entity's state moving from one value to another, read from a history of rows.
 * "A completed lift is a 0 → 1 transition for a LatchID" is `{ entity: "LatchID", state: "State", from: ["0"], to: ["1"] }`.
 * It compiles to one SELECT with LAG over each entity's rows; the rule itself is what is stored and approved. */
export interface TransitionRule {
  /** The column that names the thing whose state changes. */
  entity: string;
  /** The column that holds the state. */
  state: string;
  from: string[];
  to: string[];
  /** The column that orders an entity's rows; it must be the object's approved time column. */
  orderBy: string;
  /** More columns that order rows sharing one `orderBy` value. Without them, such rows are ordered by state. */
  tieBreakers?: string[];
  /** Every transition, or each entity once however often it moved. */
  count: "transitions" | "entities";
  /** Rows equal in entity, order and state are one event (`collapse`) or separate events (`keep`). */
  duplicates: "collapse" | "keep";
  /** An entity's first row in reach has no earlier state: left out (`exclude`), or counted as a transition into `to`. */
  missingPrevious: "exclude" | "count";
  /** How far before a period the earlier state is read from. Rows older than this are not read. */
  lookbackDays: number;
  /** Only transitions whose earlier row is at most this many seconds before. */
  withinSeconds?: number;
}

/** An approved business metric. A ratio names approved count, distinct-count or sum metrics of the same object as
 * numerator and denominator; a transition count names a rule instead of a column. */
export interface SemanticMetric {
  id: string;
  name: string;
  description: string;
  object: string;
  aggregation: MetricAggregation;
  column?: string;
  filters?: MetricFilter[];
  numerator?: string;
  denominator?: string;
  synonyms?: string[];
  transition?: TransitionRule;
  /** What the number counts or its currency, for the answer: "lifts", "JOD". */
  unit?: string;
  /** A sum or average over a column with empty values: left out (the default) or read as zero. */
  nullHandling?: "ignore" | "zero";
  /** The semantic registry definition this metric was published from; absent for a metric written into the catalog by hand. */
  governed?: { definitionId: string; version: number };
}

/** A value as stored in the database, with the words people use for it. Only approved aliases resolve. */
export interface CanonicalValue {
  id: string;
  object: string;
  column: string;
  canonical: string;
  aliases: string[];
}

export interface SqlMappingDefinition {
  domain: string;
  objects: SqlMappedObject[];
  entities: { name: string; object: string; key: string; description: string }[];
  relationships: { from: string; to: string; on: string; description: string }[];
  definitions: { term: string; meaning: string }[];
  statusMappings: { object: string; column: string; values: Record<string, string> }[];
  templates: { id: string; title: string; sql: string; parameters: string[] }[];
  metrics?: SemanticMetric[];
  values?: CanonicalValue[];
}

export const TIME_PRESETS = ["today", "yesterday", "this_week", "last_week", "this_month", "last_month", "last_7_days", "last_30_days", "all_time"] as const;
export type TimePreset = (typeof TIME_PRESETS)[number];

/** A question as catalog ids. The server validates every id against the published catalog before compiling. */
export interface AnalyticsPlan {
  mappingSetId: string;
  metric: string;
  filters: Array<{ valueId: string } | { column: string; values: string[] }>;
  time: { preset: TimePreset } | { from: string; to: string };
  groupBy?: string;
  series?: "day" | "week" | "month";
  limit?: number;
  /** A ranking ("which clinic has the most visits"): rows ordered by the measure, highest or lowest first. */
  order?: "asc" | "desc";
}

export interface AnalyticsAnswer {
  status: "answered" | "clarify" | "unsupported" | "refused";
  /** What the question came to. `completed` only for an answer: a question that waits for a person, or that the approved
   * knowledge cannot answer, is never reported as completed. */
  outcome?: "completed" | "needs_clarification" | "pending_approval" | "blocked" | "failed";
  /** The workflow run this question belongs to, to resume it once a person has answered. */
  runId?: string;
  /** The question asked of the data team, when the answer waits for one. */
  clarificationId?: string;
  /** What the number does not include or could not see. */
  caveats?: string[];
  text: string;
  plan?: AnalyticsPlan;
  value?: number | null;
  numerator?: number;
  denominator?: number;
  columns?: string[];
  rows?: unknown[][];
  clarify?: { question: string; options: string[] };
  /** Words of the question the answer did not use because the catalog does not define them. */
  ignored?: string[];
  /** Words the catalog has no alias for that the catalog search index matched to an approved value, and what each was read as. */
  interpreted?: Array<{ said: string; as: string; column: string; score: number }>;
  /** The statement as it ran, after the server added row filters. */
  sql?: string;
  sourceName?: string;
  sourceRange?: { from: string; to: string; timezone: string } | null;
  provenance?: {
    queryId: string; mappingSetId: string; semanticVersion: number; botVersion: number | null; planner: string;
    timeRange: { from: string; to: string; timezone: string } | null; executedAt: number; rows: number; durationMs: number;
    /** The local model and planner prompt version, when the model wrote the plan. */
    model?: string | null; promptVersion?: string | null;
  };
}

export interface SqlAgentSummary {
  id: string;
  name: string;
  description: string;
}

/** A view or table as the database describes it. */
export interface DiscoveredObject {
  name: string;
  type: "view" | "table";
  description?: string;
  /** `precision` and `scale` for decimal and numeric columns; `precision` alone is the fractional seconds of a time type. */
  columns: { name: string; type: string; nullable?: boolean; maxLength?: number | null; precision?: number; scale?: number; description?: string }[];
  /** A view's underlying tables and a table's key columns, where the connection's login may see them: evidence only. */
  sources?: string[];
  keys?: { kind: "primary" | "unique" | "foreign"; columns: string[] }[];
}

export interface ConnectionCheck {
  id: "network" | "login" | "tls" | "database" | "metadata" | "read_only" | "approved_views" | "query";
  status: "pass" | "warn" | "fail" | "skip";
  detail: string;
}

export interface SchemaSnapshot {
  id: string;
  connectorId: string;
  fingerprint: string;
  objects: DiscoveredObject[];
  takenBy: string;
  takenAt: number;
}

export interface SnapshotSummary {
  id: string;
  fingerprint: string;
  objectCount: number;
  takenBy: string;
  takenAt: number;
}

/** A snapshot just taken: the same structure as the latest one is that snapshot again. */
export interface SnapshotTaken {
  snapshot: SchemaSnapshot;
  previous: { id: string; fingerprint: string } | null;
  unchanged: boolean;
  diff: SchemaDiff;
  impact: DriftImpact[];
}

export interface SchemaDiff {
  addedObjects: string[];
  removedObjects: string[];
  changedColumns: Array<{ object: string; column: string; change: "added" | "removed" | "type" | "nullability" | "size"; from?: string; to?: string }>;
}

/** An approved mapping set that names objects or columns the latest snapshot no longer has. */
export interface DriftImpact {
  mappingSetId: string;
  name: string;
  version: number;
  missing: string[];
}

export type ProfileStrategy = "schema_only" | "identifier" | "free_text" | "categorical" | "numeric" | "temporal";

/** Aggregates only: no row is ever copied. `topValues` exists for categorical columns alone. */
export interface ColumnProfile {
  column: string;
  type: string;
  strategy: ProfileStrategy;
  reason: string;
  sampled: number;
  nullFraction?: number;
  distinctInSample?: number;
  min?: string | number | null;
  max?: string | number | null;
  average?: number | null;
  averageLength?: number | null;
  topValues?: Array<{ value: string; count: number }>;
  /** Text columns: the shortest and longest value in the sample, as lengths. */
  minLength?: number | null;
  maxLength?: number | null;
  /** Identifiers: sampled rows whose value another sampled row also has. */
  duplicates?: number;
  /** An integer column with few distinct values: a code whose values are counted, and whose meanings a person must give. */
  coded?: boolean;
  /** Something a reader must know about this profile, for example that its values were skipped. */
  note?: string;
}

/** What the local model suggested for one object, after the server dropped anything the evidence does not support. */
export interface MetadataProposal {
  objectDescription: string;
  grain: string;
  columns: Array<{ name: string; description: string; role: ColumnRole; synonyms: string[]; observedValues: string[]; unresolvedQuestions: string[] }>;
  candidateMetrics: Array<{
    name: string; description: string; aggregation: "count" | "count_distinct" | "sum" | "avg" | "min" | "max";
    column: string | null; filterColumn: string | null; filterValues: string[];
    /** Why the evidence does not support this metric. Such a metric is a question for a person, never a draft metric. */
    needsClarification?: string;
  }>;
  warnings: string[];
  /** What was dropped and why. */
  rejected: string[];
}

export interface ProposalView {
  id: string;
  snapshotId: string;
  connectorId: string;
  object: string;
  status: "pending" | "accepted" | "rejected";
  proposal: MetadataProposal;
  provenance: {
    model: string; promptVersion: string; fingerprint: string; attempts: number; evidence: string[];
    /** The evidence and prompt this proposal answers: the same hash is the same proposal, and no model is asked again. */
    evidenceHash?: string;
    calls?: number; promptTokens?: number; outputTokens?: number; ms?: number;
  };
  createdAt: number;
  reviewedBy: string | null;
  mappingSetId: string | null;
}

export interface AnalyticsSettings {
  /** A loopback Ollama server; never a remote host. */
  ollamaUrl: string;
  /** Empty: no model, so proposals are off and planning is deterministic only. */
  model: string;
  planner: "deterministic" | "auto" | "ollama";
  timeoutMs: number;
  /** IANA zone for "today" when a catalog object names none; the server's own zone when absent. */
  timezone?: string;
  /** The context window each model call is given; 8,192 tokens when absent. */
  contextTokens?: number;
  /** A model per task (semantic interpretation, clarification, planning, repair); a task without one uses `model`. */
  models?: { semantic?: string; clarification?: string; planning?: string; repair?: string };
  /** An Ollama embedding model for finding related glossary entries; absent, retrieval matches words only. */
  embeddingModel?: string;
}

/** One data question as recorded: never the question text or the rows. */
export interface AnalyticsQueryRecord {
  id: string;
  botId: string;
  status: AnalyticsAnswer["status"] | "failed";
  /** What the question came to in the trusted pipeline, and its workflow run. */
  outcome?: string;
  runId?: string;
  planner: string;
  mappingSetId: string | null;
  semanticVersion: number | null;
  botVersion: number | null;
  rows: number | null;
  durationMs: number | null;
  detail: string;
  createdAt: number;
  /** The local model and planner prompt version, when the model wrote the plan. */
  model?: string | null;
  promptVersion?: string | null;
}

export interface SqlMappingSet {
  id: string;
  version: number;
  connectorId: string;
  name: string;
  status: "draft" | "approved" | "retired";
  definition: SqlMappingDefinition;
  schemaHash: string;
  audience: Audience;
  approvedBy: string | null;
  approvedAt: number | null;
  history: { action: string; actor: string; note: string; at: number; version: number }[];
}

export interface TaskTool {
  id: string;
  name: string;
  description: string;
  kind: "follow_up" | "webhook";
  /** Webhooks only. */
  url?: string;
  hasSigningSecret: boolean;
  disabled: boolean;
}

export interface AccessTeam {
  id: string;
  name: string;
  members: string[];
  description: string;
  color: GroupColor | null;
}

export interface PlatformPerson {
  key: string;
  email: string | null;
  name: string;
  admin: boolean;
}

export type EffectiveDecision = { allowed: true; detail?: string } | { allowed: false; reason: string };

export interface EffectiveAccess {
  botId: string;
  version: number | null;
  person: string;
  invoke: EffectiveDecision;
  capabilities: Record<CapabilityKey, EffectiveDecision>;
  knowledgeSpaces: { id: string; name: string; decision: EffectiveDecision }[];
  mappingSets: { id: string; name: string; decision: EffectiveDecision }[];
  sqlObjects: string[];
  tools: { id: string; name: string; decision: EffectiveDecision }[];
  delegates: { id: string; name: string; decision: EffectiveDecision }[];
  memoryScopes: LongTermScope[];
  runtimeTools: string[];
}

export type RunStatus = "running" | "waiting_approval" | "completed" | "failed" | "cancelled";
export type StepStatus = "pending" | "running" | "waiting_approval" | "completed" | "failed" | "skipped";
export const STEP_KINDS = ["knowledge_search", "sql_query", "memory_recall", "task_history", "prepare_action"] as const;
export type StepKind = (typeof STEP_KINDS)[number];

export interface WorkflowStepView {
  id: string;
  agentId: string;
  kind: StepKind;
  dependsOn: string[];
  status: StepStatus;
  attempts: number;
  error: string | null;
  findingId: string | null;
  actionId: string | null;
}

export interface WorkflowRunView {
  id: string;
  orchestratorId: string;
  requestedBy: string;
  goal: string;
  status: RunStatus;
  pinned: Record<string, number>;
  createdAt: number;
  updatedAt: number;
  steps: WorkflowStepView[];
  error: string | null;
}

/** The parts of a task tool's webhook call a saved secret can be refused in (actions.ts). */
export const ACTION_HELD_FIELDS = ["title", "detail", "data", "tool", "requester", "id", "request"] as const;
export type ActionHeldField = (typeof ACTION_HELD_FIELDS)[number];

export interface ActionView {
  id: string;
  runId: string | null;
  stepId: string | null;
  toolId: string;
  toolName: string;
  status: "awaiting_approval" | "approved" | "executing" | "done" | "failed" | "rejected";
  summary: string;
  requestedBy: string;
  decidedBy: string | null;
  createdAt: number;
  /** Only on a failed action not sent because this part of it held a saved secret. */
  heldField?: ActionHeldField;
}

export interface AuditRow {
  id: number;
  at: number;
  actor: string;
  action: string;
  targetKind: string;
  targetId: string;
  outcome: "allowed" | "denied" | "error";
  detail: Record<string, unknown>;
}
