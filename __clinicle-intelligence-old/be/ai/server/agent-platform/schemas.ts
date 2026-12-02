import { z } from "zod";

import { BOT_TYPES, CLASSIFICATIONS, COLUMN_ROLES, DELEGATION_SCOPES, FILTER_OPS, GROUP_COLORS, LONG_TERM_SCOPES, METRIC_AGGREGATIONS, STEP_KINDS, TIME_PRESETS, type BotCapabilityConfig } from "../../shared/agent-platform.ts";
import { DATA_TIERS } from "../../shared/clinic-data.ts";
import { OWNER_ENTRY } from "./principal.ts";

export const botIdSchema = z.string().regex(/^[\w-]{1,128}$/u);
const refId = z.string().regex(/^[\w-]{1,80}$/u);
const refs = z.array(refId).max(32).transform((ids) => [...new Set(ids)]);
const days = z.number().int().nullable();
const personEntry = z.string().trim().toLowerCase().max(254)
  .refine((value) => value === OWNER_ENTRY || z.string().email().safeParse(value).success, "Use an email address.");

export const audienceSchema = z.object({
  everyone: z.boolean(),
  teams: refs,
  people: z.array(personEntry).max(500).transform((people) => [...new Set(people)]),
}).strict();

const collectionName = z.string().trim().regex(/^[\p{L}\p{N} _-]{1,40}$/u);

export const capabilityConfigSchema: z.ZodType<BotCapabilityConfig> = z.object({
  schemaVersion: z.literal(1),
  botType: z.enum(BOT_TYPES),
  orchestratorId: botIdSchema.nullable(),
  capabilities: z.object({
    conversationMemory: z.object({
      enabled: z.boolean(), recentMessageLimit: z.number().int(), summaryStrategy: z.enum(["rolling", "none"]), retentionDays: days,
    }).strict(),
    longTermMemory: z.object({
      enabled: z.boolean(), access: z.enum(["read", "read_write"]), scopes: z.array(z.enum(LONG_TERM_SCOPES)).max(3).transform((s) => [...new Set(s)]),
      collections: z.array(collectionName).max(16).transform((c) => [...new Set(c)]), retentionDays: days,
    }).strict(),
    rag: z.object({
      enabled: z.boolean(), knowledgeSpaceIds: refs, maxResults: z.number().int(), strategy: z.enum(["hybrid", "lexical"]),
      citations: z.enum(["required", "optional"]),
    }).strict(),
    sqlKnowledge: z.object({ enabled: z.boolean(), mappingSetIds: refs }).strict(),
    sqlExecution: z.object({
      enabled: z.boolean(), connectorId: refId.nullable(), mappingSetIds: refs,
      allowedObjects: z.array(z.string().trim().min(1).max(256)).max(200).transform((o) => [...new Set(o)]),
      access: z.literal("read_only"), maxRows: z.number().int(), timeoutMs: z.number().int(),
    }).strict(),
    workflowContext: z.object({ enabled: z.boolean(), history: z.enum(["own", "team"]) }).strict(),
    episodicMemory: z.object({
      enabled: z.boolean(), access: z.enum(["read", "read_write"]), scope: z.enum(["own", "team"]), retentionDays: days,
    }).strict(),
    sharedTaskMemory: z.object({ enabled: z.boolean(), access: z.enum(["read", "read_publish"]) }).strict(),
    taskExecution: z.object({ enabled: z.boolean(), toolIds: refs }).strict(),
    delegation: z.object({
      enabled: z.boolean(), agentIds: z.array(botIdSchema).max(32).transform((ids) => [...new Set(ids)]), scope: z.enum(DELEGATION_SCOPES).optional(),
    }).strict(),
  }).strict(),
  access: audienceSchema,
}).strict();

export const knowledgeSpaceInput = z.object({
  name: z.string().trim().min(1).max(100),
  description: z.string().trim().max(1000).default(""),
  classification: z.enum(CLASSIFICATIONS),
  sources: z.array(z.object({
    libraryBotId: botIdSchema,
    documentIds: z.array(z.string().regex(/^[a-f\d]{64}$/u)).max(32),
    pages: z.array(z.object({
      documentId: z.string().regex(/^[a-f\d]{64}$/u), from: z.number().int().min(1).max(200), to: z.number().int().min(1).max(200),
    }).strict().refine(({ from, to }) => from <= to, "A page range starts before it ends.")).max(64).optional(),
  }).strict()).min(1).max(16),
  audience: audienceSchema,
}).strict();

const hostName = z.string().trim().min(1).max(253).regex(/^[A-Za-z0-9.-]+$|^\[[0-9a-fA-F:]+\]$/u, "Use a host name or IP address.");
export const connectorInput = z.object({
  name: z.string().trim().min(1).max(100),
  host: hostName,
  port: z.number().int().min(1).max(65535).default(1433),
  database: z.string().trim().min(1).max(128).regex(/^[^\0;]+$/u),
  username: z.string().trim().min(1).max(128).regex(/^[^\0;]+$/u),
  /** Write-only: stored in the vault, never returned. Omit to keep the stored one. */
  password: z.string().min(1).max(512).optional(),
  encrypt: z.boolean().default(true),
  trustServerCertificate: z.boolean().default(false),
  maxRows: z.number().int().min(1).max(5000).default(500),
  timeoutMs: z.number().int().min(1000).max(120_000).default(30_000),
  /** Clinic data tier (merge E2). Omit to keep the stored one; a new connector is general. */
  tier: z.enum(DATA_TIERS).optional(),
}).strict();

const sqlName = z.string().trim().min(1).max(256);
/** Distinct database values one row filter by department or clinic role binds (SPEC-P34 P4 §3.2 R3): the guard binds as
 * many parameters per object. A definition constant, never a setting, so a definition reads the same on every install. */
const ROW_FILTER_VALUES_MAX = 50;
const filterKey = z.string().trim().min(1).max(80);
const semanticId = z.string().regex(/^[a-z][a-z0-9_]{0,63}$/u, "Use lowercase letters, digits and underscores.");
const words = z.array(z.string().trim().min(1).max(100)).max(30).default([]);
const timeZone = z.string().max(64).refine((zone) => { try { new Intl.DateTimeFormat("en", { timeZone: zone }); return true; } catch { return false; } }, "Use an IANA time zone, for example Asia/Amman.");
const NO_VALUE = new Set(["is_null", "not_null"]);
const COMPARES = new Set(["gt", "gte", "lt", "lte"]);
export const metricFilterSchema = z.object({ column: sqlName, op: z.enum(FILTER_OPS), values: z.array(z.string().max(200)).max(50).default([]) }).strict()
  .superRefine((filter, context) => {
    if (NO_VALUE.has(filter.op) ? filter.values.length > 0 : filter.values.length < 1) context.addIssue({ code: "custom", path: ["values"], message: NO_VALUE.has(filter.op) ? "This condition takes no value." : "Give at least one value." });
    if (COMPARES.has(filter.op) && (filter.values.length !== 1 || !/^-?\d+(?:\.\d+)?$/u.test(filter.values[0] ?? ""))) context.addIssue({ code: "custom", path: ["values"], message: "A comparison takes one number." });
  });
const stateValues = z.array(z.string().min(1).max(200)).min(1).max(20).transform((values) => [...new Set(values)]);
export const transitionRuleSchema = z.object({
  entity: sqlName, state: sqlName, from: stateValues, to: stateValues, orderBy: sqlName,
  tieBreakers: z.array(sqlName).max(4).optional(),
  count: z.enum(["transitions", "entities"]).default("transitions"),
  duplicates: z.enum(["collapse", "keep"]).default("collapse"),
  missingPrevious: z.enum(["exclude", "count"]).default("exclude"),
  lookbackDays: z.number().int().min(0).max(3660).default(30),
  withinSeconds: z.number().int().min(1).max(366 * 86_400).optional(),
}).strict().refine(({ from, to }) => !from.some((value) => to.includes(value)), "A state cannot be both before and after the transition.");
export const semanticMetricSchema = z.object({
  id: semanticId, name: z.string().trim().min(1).max(100), description: z.string().trim().max(1000).default(""), object: sqlName,
  aggregation: z.enum(METRIC_AGGREGATIONS), column: sqlName.optional(),
  filters: z.array(metricFilterSchema).max(10).optional(),
  numerator: semanticId.optional(), denominator: semanticId.optional(), synonyms: words.optional(),
  transition: transitionRuleSchema.optional(), unit: z.string().trim().max(40).optional(), nullHandling: z.enum(["ignore", "zero"]).optional(),
  governed: z.object({ definitionId: z.string().regex(/^[\w-]{1,80}$/u), version: z.number().int().positive() }).strict().optional(),
}).strict();

export const mappingDefinitionSchema = z.object({
  domain: z.string().trim().max(100).default(""),
  objects: z.array(z.object({
    name: sqlName.refine((name) => name.split(".").length <= 2, "Use schema.object names."),
    description: z.string().trim().max(1000).default(""),
    columns: z.array(z.object({
      name: sqlName, description: z.string().trim().max(500).default(""), type: z.string().max(64).optional(),
      role: z.enum(COLUMN_ROLES).optional(), classification: z.enum(CLASSIFICATIONS).optional(), synonyms: words.optional(),
    }).strict()).min(1).max(300),
    rowFilter: z.union([
      z.object({ column: sqlName, source: z.enum(["workspace", "person_email"]) }).strict(),
      z.object({
        column: sqlName,
        source: z.enum(["department", "clinic_role"]),
        /** A department's name, or a clinic role's id (r_…) → the database values its people may see. */
        values: z.record(filterKey, z.array(z.string().min(1).max(200)).min(1).max(ROW_FILTER_VALUES_MAX)),
        /** The departments or roles whose people see every row. */
        allRows: z.array(filterKey).max(200).default([]),
      }).strict().refine(({ values }) => Object.keys(values).length <= 200 && new Set(Object.values(values).flat()).size <= ROW_FILTER_VALUES_MAX,
        `At most 200 keys and ${ROW_FILTER_VALUES_MAX} distinct values per row filter.`),
    ]).optional(),
    grain: z.string().trim().max(200).optional(),
    time: z.object({ column: sqlName, storedAs: z.enum(["utc", "local"]), timezone: timeZone }).strict().optional(),
  }).strict()).min(1).max(100),
  entities: z.array(z.object({ name: z.string().trim().min(1).max(100), object: sqlName, key: sqlName, description: z.string().trim().max(500).default("") }).strict()).max(100).default([]),
  relationships: z.array(z.object({ from: sqlName, to: sqlName, on: z.string().trim().min(1).max(500), description: z.string().trim().max(500).default("") }).strict()).max(100).default([]),
  definitions: z.array(z.object({ term: z.string().trim().min(1).max(100), meaning: z.string().trim().min(1).max(1000) }).strict()).max(200).default([]),
  statusMappings: z.array(z.object({ object: sqlName, column: sqlName, values: z.record(z.string().max(100), z.string().max(200)) }).strict()).max(100).default([]),
  templates: z.array(z.object({
    id: z.string().regex(/^[\w-]{1,60}$/u), title: z.string().trim().min(1).max(200), sql: z.string().min(1).max(10_000),
    parameters: z.array(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,40}$/u)).max(20).default([]),
  }).strict()).max(50).default([]),
  metrics: z.array(semanticMetricSchema).max(200).optional(),
  values: z.array(z.object({
    id: semanticId, object: sqlName, column: sqlName, canonical: z.string().max(200), aliases: words,
  }).strict()).max(2000).optional(),
}).strict();

export const analyticsPlanSchema = z.object({
  mappingSetId: z.string().regex(/^[\w-]{1,80}$/u),
  metric: semanticId,
  filters: z.array(z.union([
    z.object({ valueId: semanticId }).strict(),
    z.object({ column: sqlName, values: z.array(z.string().max(200)).min(1).max(20) }).strict(),
  ])).max(10).default([]),
  time: z.union([
    z.object({ preset: z.enum(TIME_PRESETS) }).strict(),
    z.object({ from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/u), to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/u) }).strict(),
  ]).default({ preset: "all_time" }),
  groupBy: sqlName.optional(),
  series: z.enum(["day", "week", "month"]).optional(),
  limit: z.number().int().min(1).max(100).optional(),
  order: z.enum(["asc", "desc"]).optional(),
}).strict();

export const mappingSetInput = z.object({
  connectorId: refId,
  name: z.string().trim().min(1).max(100),
  definition: mappingDefinitionSchema,
  audience: audienceSchema,
}).strict();

export const taskToolInput = z.object({
  name: z.string().trim().min(1).max(100),
  description: z.string().trim().max(1000).default(""),
  kind: z.enum(["follow_up", "webhook"]),
  url: z.string().url().max(2000).optional(),
  /** Write-only, kept in the vault. */
  signingSecret: z.string().min(16).max(512).optional(),
}).strict().superRefine((tool, context) => {
  if (tool.kind === "webhook" && !tool.url) context.addIssue({ code: "custom", path: ["url"], message: "A webhook needs a URL." });
});

export const MAX_TEAM_MEMBERS = 500;
export const teamMemberEmail = z.string().trim().toLowerCase().email().max(254);

export const teamInput = z.object({
  name: z.string().trim().min(1).max(100),
  members: z.array(teamMemberEmail).max(MAX_TEAM_MEMBERS).transform((m) => [...new Set(m)]),
  description: z.string().trim().max(500).optional(),
  color: z.enum(GROUP_COLORS).nullable().optional(),
}).strict();

export const workflowStepInput = z.object({
  id: z.string().regex(/^[\w-]{1,40}$/u),
  agent_id: botIdSchema,
  kind: z.enum(STEP_KINDS),
  input: z.record(z.string(), z.unknown()).default({}),
  depends_on: z.array(z.string().regex(/^[\w-]{1,40}$/u)).max(12).default([]),
}).strict();

export const workflowInput = z.object({
  goal: z.string().trim().min(1).max(2000),
  steps: z.array(workflowStepInput).min(1).max(12),
}).strict();
