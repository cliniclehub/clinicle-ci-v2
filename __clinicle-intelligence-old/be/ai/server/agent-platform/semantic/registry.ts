// The semantic registry: the organization's approved business knowledge, and the only place a meaning becomes
// authoritative. A definition is versioned and never edited once decided: a correction is a new version, and the approved
// one stays in force until the new one is approved. Approval is a separate, recorded act by a person allowed to give it;
// the model's confidence, a retrieved document and an answered question approve nothing. An approved metric or stored-code
// meaning is published into the connection's catalog (a mapping set), which is what the planner, compiler and SQL guard
// read: the registry governs, the catalog executes.
import { createHash } from "node:crypto";
import { z } from "zod";

import type { Audience, CanonicalValue, DiscoveredObject, SchemaSnapshot, SemanticMetric, SqlMappedObject, SqlMappingDefinition } from "../../../shared/agent-platform.ts";
import {
  DEFINITION_KINDS, type ApprovalRecord, type BusinessConcept, type ColumnMapping, type DefinitionBody, type DefinitionKind, type DefinitionStatus,
  type EvidenceRef, type MetricDefinition, type RelationshipDefinition, type SemanticDefinition,
} from "../../../shared/semantic.ts";
import type { Audit } from "../audit.ts";
import type { PlatformDb } from "../db.ts";
import { PlatformError, principalLabel, type Principal } from "../principal.ts";
import { audienceSchema, semanticMetricSchema } from "../schemas.ts";
import type { SqlConnectors } from "../sql-connectors.ts";
import { sqlObjectKey } from "../sql-guard.ts";
import { validateSemantics } from "../analytics/catalog.ts";
import { columnSignature, type Discovery } from "../analytics/discovery.ts";
import { readCut } from "../../../shared/redact.ts";
import { looksLikeTenant, strategyFor } from "../analytics/profiling.ts";
import type { SemanticRoleStore } from "./roles.ts";

interface Row {
  id: string; version: number; kind: DefinitionKind; identity_key: string; concept_key: string | null; connector_id: string | null; object_name: string | null;
  status: DefinitionStatus; body_json: string; body_hash: string; signature_json: string; evidence_json: string; stale_reason: string | null;
  mapping_set_id: string | null; published_version: number | null; source_ref: string | null; created_by: string; created_at: number;
  decided_by: string | null; decided_at: number | null;
}

const lower = (text: string) => text.toLowerCase();
const words = z.array(z.string().trim().min(1).max(100)).max(30).default([]).transform((list) => [...new Set(list)]);
const key = z.string().regex(/^[a-z][a-z0-9_]{0,63}$/u, "Use lowercase letters, digits and underscores.");
const ref = z.string().regex(/^[\w-]{1,80}$/u);
const sqlName = z.string().trim().min(1).max(256);
const timeBasis = z.object({ column: sqlName, storedAs: z.enum(["utc", "local"]), timezone: z.string().min(1).max(64) }).strict();

const conceptSchema = z.object({
  key, name: z.string().trim().min(1).max(100), description: z.string().trim().max(1000).default(""), synonyms: words,
  nature: z.enum(["metric", "value", "dimension", "entity", "term"]).default("term"),
}).strict();
const mappingSchema = z.object({
  conceptKey: key, connectorId: ref, object: sqlName, column: sqlName.optional(),
  value: z.object({ stored: z.string().min(1).max(200), label: z.string().trim().min(1).max(200), aliases: words }).strict().optional(),
  role: z.enum(["measure", "dimension", "time", "entity_key", "state", "code_value"]), missing: z.string().trim().min(1).max(500).optional(),
  time: z.object({ storedAs: z.enum(["utc", "local"]), timezone: z.string().min(1).max(64) }).strict().optional(),
}).strict().refine((mapping) => !mapping.time || mapping.role === "time", "Only the time column says how time is stored.").refine((mapping) => Boolean(mapping.column) !== Boolean(mapping.missing), "Name the column, or say why no source holds this.")
  .refine((mapping) => !mapping.value || mapping.role === "code_value", "Only a stored code has a value and a label.");
const metricSchema = z.object({
  conceptKey: key, connectorId: ref, metric: semanticMetricSchema, time: timeBasis.optional(), currency: z.string().trim().max(8).optional(),
  grain: z.string().trim().max(200).optional(), notes: z.string().trim().max(1000).optional(),
}).strict();
const side = z.object({ object: sqlName, columns: z.array(sqlName).min(1).max(4) }).strict();
const relationshipSchema = z.object({
  connectorId: ref, from: side, to: side, cardinality: z.enum(["one_to_one", "many_to_one", "one_to_many", "many_to_many"]), description: z.string().trim().max(500).default(""),
}).strict().refine(({ from, to }) => from.columns.length === to.columns.length, "Both sides of a relationship name the same number of columns.");

const asId = (text: string) => { const slug = lower(text).normalize("NFKD").replace(/[^a-z0-9]+/gu, "_").replace(/^_+|_+$/gu, "").slice(0, 60) || "item"; return /^[a-z]/u.test(slug) ? slug : `v_${slug}`.slice(0, 64); };
/** A business name as a concept key: `Completed lift` → `completed_lift`. */
export const conceptKeyOf = asId;

/** A body as it is read: a description or missing source the interpreter cut (to 1,000 and 500 characters, the
 * longest saved) shows no held value's first part where it was cut (DECISIONS 108). Nothing to mask: the body itself. */
function readBody(body: DefinitionBody): DefinitionBody {
  const { description, missing, metric } = body as { description?: unknown; missing?: unknown; metric?: { description?: unknown } };
  // The schema trims what the interpreter cut.
  const shown = { description: readCut(description, 1000, { trimmed: true }), missing: readCut(missing, 500, { trimmed: true }), metric: readCut(metric?.description, 1000, { trimmed: true }) };
  if (shown.description === description && shown.missing === missing && shown.metric === metric?.description) return body;
  return { ...body, ...(shown.description !== description ? { description: shown.description } : {}), ...(shown.missing !== missing ? { missing: shown.missing } : {}),
    ...(shown.metric !== metric?.description ? { metric: { ...metric, description: shown.metric } } : {}) } as DefinitionBody;
}

/** Evidence as it is read: a data-team question clarifications.ts cut to 200 characters as a note shows no held value's
 * first part there (DECISIONS 108). */
const readEvidence = (evidence: EvidenceRef[]): EvidenceRef[] => evidence.map((ref) => {
  const note = ref.kind === "clarification" ? readCut(ref.note, 200) : ref.note;
  return note === ref.note ? ref : { ...ref, note };
});

export type SemanticRegistry = ReturnType<typeof createSemanticRegistry>;
export type RegistryEvent = "proposed" | "approved" | "rejected" | "deprecated" | "stale" | "revalidated" | "superseded";

export function createSemanticRegistry(deps: {
  platform: PlatformDb; audit: Audit; sql: SqlConnectors; discovery: Discovery; roles: SemanticRoleStore; now?: () => number;
  /** Called after a definition changes state, so the retrieval index follows the registry. */
  changed?: (definition: SemanticDefinition, event: RegistryEvent) => void;
}) {
  const { platform, audit, sql, discovery, roles } = deps;
  const now = deps.now ?? Date.now;
  const ws = platform.workspaceId;

  const view = (row: Row): SemanticDefinition => ({
    id: row.id, version: row.version, kind: row.kind, conceptKey: row.concept_key, connectorId: row.connector_id, object: row.object_name, status: row.status,
    body: readBody(JSON.parse(row.body_json) as DefinitionBody), signature: JSON.parse(row.signature_json) as Record<string, string>,
    evidence: readEvidence(JSON.parse(row.evidence_json) as EvidenceRef[]), staleReason: row.stale_reason, mappingSetId: row.mapping_set_id,
    publishedVersion: row.published_version, createdBy: row.created_by, createdAt: row.created_at, decidedBy: row.decided_by, decidedAt: row.decided_at,
  });
  const latestRow = (id: string) => platform.get<Row>("SELECT * FROM semantic_definitions WHERE workspace_id = ? AND id = ? ORDER BY version DESC LIMIT 1", ws, id);
  const approvedRow = (id: string) => platform.get<Row>("SELECT * FROM semantic_definitions WHERE workspace_id = ? AND id = ? AND status = 'approved'", ws, id);
  const logDecision = (row: Pick<Row, "id" | "version" | "kind">, decision: ApprovalRecord["decision"], actor: Principal | string, role: string, comment: string, evidence: EvidenceRef[] = []) =>
    platform.run("INSERT INTO semantic_approvals (workspace_id, definition_id, version, kind, decision, actor, role, comment, evidence_json, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      ws, row.id, row.version, row.kind, decision, typeof actor === "string" ? actor : principalLabel(actor), role, comment.slice(0, 1000), JSON.stringify(evidence.slice(0, 20)), now());
  const notify = (id: string, event: RegistryEvent) => { const row = latestRow(id); if (row) deps.changed?.(view(row), event); };

  function snapshotObject(connectorId: string, objectName: string): { snapshot: SchemaSnapshot; object: DiscoveredObject } {
    if (!sql.connector(connectorId)) throw new PlatformError(404, "No such SQL connection.");
    const snapshot = discovery.latest(connectorId);
    if (!snapshot) throw new PlatformError(409, "Read this connection's schema first: a definition is checked against the views as they are.");
    const object = snapshot.objects.find((entry) => sqlObjectKey(entry.name) === sqlObjectKey(objectName));
    if (!object) throw new PlatformError(422, `${objectName} is not a view this connection can read, so nothing can be defined on it.`);
    return { snapshot, object };
  }
  const columnIn = (object: DiscoveredObject, name: string) => object.columns.find((column) => lower(column.name) === lower(name));
  function signatureOf(object: DiscoveredObject, names: readonly string[]): Record<string, string> {
    const signature: Record<string, string> = {};
    for (const name of new Set(names)) {
      const column = columnIn(object, name);
      if (!column) throw new PlatformError(422, `${object.name} has no column ${name}. A definition can only name columns that exist.`);
      signature[column.name] = columnSignature(column);
    }
    return signature;
  }

  /** The mapping set a definition on this object is published into: the one named, else the only one on the connection
   * that already has the object. As stored, not as read out: publishing saves it back (DECISIONS 108). */
  function targetFor(connectorId: string, objectName: string, preferred?: string | null) {
    if (preferred) {
      const set = sql.mappingSet(preferred, { raw: true });
      if (!set || set.connectorId !== connectorId) throw new PlatformError(409, "That catalog belongs to another SQL connection.");
      return set;
    }
    const holding = sql.listMappingSets({ raw: true }).filter((set) => set.connectorId === connectorId && set.definition.objects.some(({ name }) => sqlObjectKey(name) === sqlObjectKey(objectName)));
    return holding.length === 1 ? holding[0]! : null;
  }

  const catalogDefaults = (connectorId: string): { audience: Audience; name?: string } | null => {
    const row = platform.get<{ value_json: string }>("SELECT value_json FROM platform_settings WHERE workspace_id = ? AND key = ?", ws, `semantic_catalog:${connectorId}`);
    return row ? JSON.parse(row.value_json) as { audience: Audience; name?: string } : null;
  };

  /** Columns a metric reads, in the object's own spelling. */
  function metricColumns(metric: SemanticMetric, time: MetricDefinition["time"]): string[] {
    const rule = metric.transition;
    return [
      ...(metric.column ? [metric.column] : []), ...(metric.filters ?? []).map(({ column }) => column), ...(time ? [time.column] : []),
      ...(rule ? [rule.entity, rule.state, rule.orderBy, ...(rule.tieBreakers ?? [])] : []),
    ];
  }

  /** The object as the catalog would hold it once this metric is published: what it has now, plus the metric's columns. */
  function mappedWith(base: SqlMappingDefinition | null, object: DiscoveredObject, columns: readonly string[], time: MetricDefinition["time"], roleOf: (name: string) => SqlMappedObject["columns"][number]["role"]): SqlMappedObject {
    const current = base?.objects.find(({ name }) => sqlObjectKey(name) === sqlObjectKey(object.name));
    const have = new Set((current?.columns ?? []).map(({ name }) => lower(name)));
    const added = [...new Set(columns.map((name) => columnIn(object, name)!.name))].filter((name) => !have.has(lower(name)))
      .map((name) => ({ name, description: columnIn(object, name)!.description ?? "", type: columnIn(object, name)!.type, role: roleOf(name) }));
    if (current?.time && time && (lower(current.time.column) !== lower(time.column) || current.time.storedAs !== time.storedAs || current.time.timezone !== time.timezone)) {
      throw new PlatformError(409, `${object.name} already places its rows in time by ${current.time.column} (${current.time.timezone}); this definition says ${time.column} (${time.timezone}). One catalog cannot hold both: review the catalog's time column first.`);
    }
    return {
      name: current?.name ?? object.name, description: current?.description ?? object.description ?? "", columns: [...(current?.columns ?? []), ...added],
      ...(current?.rowFilter ? { rowFilter: current.rowFilter } : {}), ...(current?.grain ? { grain: current.grain } : {}),
      ...(current?.time ?? time ? { time: current?.time ?? time! } : {}),
    };
  }

  /** A column may enter an approved catalog only if profiling would read it at all: personal data, secrets and clinical
   * details never become approved columns through a definition, as they never do through a proposal. */
  function refusePersonal(object: DiscoveredObject, names: readonly string[], base: SqlMappingDefinition | null) {
    const mapped = base?.objects.find(({ name }) => sqlObjectKey(name) === sqlObjectKey(object.name));
    for (const name of names) {
      const column = columnIn(object, name)!;
      const known = mapped?.columns.find((entry) => lower(entry.name) === lower(name));
      if (known) continue;
      const { strategy, reason } = strategyFor(column, undefined, object.name);
      if (strategy === "schema_only") throw new PlatformError(422, `${column.name} cannot be used in a definition (${reason}). An administrator can classify it as internal in the catalog if it is not personal.`);
    }
  }

  function prepare(kind: DefinitionKind, input: unknown, preferredSet?: string | null): {
    body: DefinitionBody; identity: string; conceptKey: string | null; connectorId: string | null; object: string | null; signature: Record<string, string>;
    status: DefinitionStatus; mappingSetId: string | null;
  } {
    const invalid = (error: z.ZodError): never => { throw new PlatformError(400, "This definition is not complete.", error.issues.slice(0, 10).map(({ path, message }) => ({ path: path.join("."), message }))); };
    if (kind === "concept") {
      const parsed = conceptSchema.safeParse(input);
      if (!parsed.success) return invalid(parsed.error);
      const body: BusinessConcept = parsed.data;
      return { body, identity: body.key, conceptKey: body.key, connectorId: null, object: null, signature: {}, status: "proposed", mappingSetId: null };
    }
    if (kind === "mapping") {
      const parsed = mappingSchema.safeParse(input);
      if (!parsed.success) return invalid(parsed.error);
      const body = parsed.data as ColumnMapping;
      const { object } = snapshotObject(body.connectorId, body.object);
      const target = targetFor(body.connectorId, object.name, preferredSet);
      if (body.column) refusePersonal(object, [body.column], target?.definition ?? null);
      const signature = body.column ? signatureOf(object, [body.column]) : {};
      const column = body.column ? Object.keys(signature)[0]! : undefined;
      return {
        body: { ...body, object: object.name, ...(column ? { column } : {}) },
        identity: [body.conceptKey, body.connectorId, sqlObjectKey(object.name), lower(column ?? ""), body.value?.stored ?? ""].join("|"),
        conceptKey: body.conceptKey, connectorId: body.connectorId, object: object.name, signature,
        // A concept with no source is settled as far as it can be: it is recorded as blocked, and can never drive a query.
        status: body.missing ? "blocked" : "proposed", mappingSetId: target?.id ?? null,
      };
    }
    if (kind === "metric") {
      const parsed = metricSchema.safeParse(input);
      if (!parsed.success) return invalid(parsed.error);
      const body = parsed.data as MetricDefinition;
      const { object } = snapshotObject(body.connectorId, body.metric.object);
      const target = targetFor(body.connectorId, object.name, preferredSet);
      const base = target?.definition ?? null;
      const mapped = base?.objects.find(({ name }) => sqlObjectKey(name) === sqlObjectKey(object.name));
      const time = body.time ?? mapped?.time;
      const columns = metricColumns(body.metric, body.time);
      const signature = signatureOf(object, columns);
      refusePersonal(object, columns, base);
      const rule = body.metric.transition;
      const roleOf = (name: string) => rule && lower(name) === lower(rule.state) ? "dimension" as const
        : rule && (lower(name) === lower(rule.entity) || rule.tieBreakers?.some((tie) => lower(tie) === lower(name))) ? "identifier" as const
        : time && lower(name) === lower(time.column) ? "time" as const : body.metric.column && lower(name) === lower(body.metric.column) ? "measure" as const : "dimension" as const;
      const object_ = mappedWith(base, object, columns, time, roleOf);
      const metric: SemanticMetric = { ...body.metric, object: object_.name };
      // Checked exactly as the catalog will check it, with the numerator and denominator it names already in the catalog.
      const others = (base?.metrics ?? []).filter(({ id }) => id !== metric.id);
      const issues = validateSemantics({ domain: "", objects: [object_], entities: [], relationships: [], definitions: [], statusMappings: [], templates: [], metrics: [...others.filter((other) => sqlObjectKey(other.object) === sqlObjectKey(object_.name)), metric] })
        .filter(({ level }) => level === "error");
      if (issues.length) throw new PlatformError(422, issues.map(({ message }) => message).join(" "), issues);
      return {
        body: { ...body, metric, ...(time ? { time } : {}) }, identity: [body.connectorId, sqlObjectKey(object.name), metric.id].join("|"),
        conceptKey: body.conceptKey, connectorId: body.connectorId, object: object.name, signature, status: "proposed", mappingSetId: target?.id ?? null,
      };
    }
    const parsed = relationshipSchema.safeParse(input);
    if (!parsed.success) return invalid(parsed.error);
    const body = parsed.data as RelationshipDefinition;
    const from = snapshotObject(body.connectorId, body.from.object).object;
    const to = snapshotObject(body.connectorId, body.to.object).object;
    const signature = { ...Object.fromEntries(Object.entries(signatureOf(from, body.from.columns)).map(([name, value]) => [`${from.name}.${name}`, value])),
      ...Object.fromEntries(Object.entries(signatureOf(to, body.to.columns)).map(([name, value]) => [`${to.name}.${name}`, value])) };
    return {
      body: { ...body, from: { ...body.from, object: from.name }, to: { ...body.to, object: to.name } },
      identity: [body.connectorId, sqlObjectKey(from.name), body.from.columns.map(lower).join(","), sqlObjectKey(to.name), body.to.columns.map(lower).join(",")].join("|"),
      conceptKey: null, connectorId: body.connectorId, object: from.name, signature, status: "proposed", mappingSetId: null,
    };
  }

  /** Writes an approved metric or stored-code meaning into its catalog as a new version. A catalog whose latest version is
   * approved gets a new approved version (each change in it was approved by someone allowed to); a catalog someone is
   * still drafting gets the change in that draft, and approving the draft stays that person's separate step. */
  function publish(row: Row, actor: Principal): { mappingSetId: string; version: number; active: boolean } | null {
    const published = row.kind === "metric" || (row.kind === "mapping" && Boolean((JSON.parse(row.body_json) as ColumnMapping).value ?? (JSON.parse(row.body_json) as ColumnMapping).time));
    if (!published) return null;
    const connectorId = row.connector_id!;
    const { object } = snapshotObject(connectorId, row.object_name!);
    const target = targetFor(connectorId, object.name, row.mapping_set_id);
    const base: SqlMappingDefinition = target?.definition ?? { domain: "", objects: [], entities: [], relationships: [], definitions: [], statusMappings: [], templates: [], metrics: [], values: [] };
    if (!base.objects.some(({ name }) => sqlObjectKey(name) === sqlObjectKey(object.name))) {
      const tenant = object.columns.find(({ name }) => looksLikeTenant(name));
      if (tenant) throw new PlatformError(409, `${object.name} has a column ${tenant.name} that looks like a tenant column. Add the view to a catalog with its row filter first, so a published definition cannot read across tenants.`);
    }
    let definition: SqlMappingDefinition;
    if (row.kind === "metric") {
      const body = JSON.parse(row.body_json) as MetricDefinition;
      const rule = body.metric.transition;
      const roleOf = (name: string) => rule && lower(name) === lower(rule.state) ? "dimension" as const
        : rule && (lower(name) === lower(rule.entity) || rule.tieBreakers?.some((tie) => lower(tie) === lower(name))) ? "identifier" as const
        : body.time && lower(name) === lower(body.time.column) ? "time" as const : body.metric.column && lower(name) === lower(body.metric.column) ? "measure" as const : "dimension" as const;
      const mapped = mappedWith(base, object, metricColumns(body.metric, body.time), body.time, roleOf);
      const metric: SemanticMetric = { ...body.metric, object: mapped.name, governed: { definitionId: row.id, version: row.version } };
      definition = {
        ...base, objects: base.objects.some(({ name }) => sqlObjectKey(name) === sqlObjectKey(mapped.name)) ? base.objects.map((entry) => sqlObjectKey(entry.name) === sqlObjectKey(mapped.name) ? mapped : entry) : [...base.objects, mapped],
        metrics: [...(base.metrics ?? []).filter(({ id }) => id !== metric.id), metric],
      };
    } else if ((JSON.parse(row.body_json) as ColumnMapping).time) {
      // The column that places a row in time, with how it is stored: every period a question names is cut by it.
      const body = JSON.parse(row.body_json) as ColumnMapping;
      const current = base.objects.find(({ name }) => sqlObjectKey(name) === sqlObjectKey(object.name));
      const time = { column: columnIn(object, body.column!)!.name, ...body.time! };
      const mapped = mappedWith(current ? { ...base, objects: base.objects.map((entry) => entry === current ? (({ time: _replaced, ...rest }) => rest)(current) : entry) } : base, object, [body.column!], time, () => "time");
      definition = { ...base, objects: current ? base.objects.map((entry) => entry === current ? mapped : entry) : [...base.objects, mapped] };
    } else {
      const body = JSON.parse(row.body_json) as ColumnMapping;
      const mapped = mappedWith(base, object, [body.column!], undefined, () => "dimension");
      const column = columnIn(object, body.column!)!.name;
      const value: CanonicalValue = { id: asId(`${column}_${body.value!.stored}`), object: mapped.name, column, canonical: body.value!.stored,
        aliases: [...new Set([body.value!.label, ...body.value!.aliases].map((alias) => alias.trim()).filter(Boolean))].slice(0, 30) };
      const statuses = base.statusMappings.filter((entry) => !(sqlObjectKey(entry.object) === sqlObjectKey(mapped.name) && lower(entry.column) === lower(column)));
      const known = base.statusMappings.find((entry) => sqlObjectKey(entry.object) === sqlObjectKey(mapped.name) && lower(entry.column) === lower(column));
      definition = {
        ...base, objects: base.objects.some(({ name }) => sqlObjectKey(name) === sqlObjectKey(mapped.name)) ? base.objects.map((entry) => sqlObjectKey(entry.name) === sqlObjectKey(mapped.name) ? mapped : entry) : [...base.objects, mapped],
        values: [...(base.values ?? []).filter((entry) => !(entry.id === value.id || (sqlObjectKey(entry.object) === sqlObjectKey(mapped.name) && lower(entry.column) === lower(column) && entry.canonical === value.canonical))), value],
        statusMappings: [...statuses, { object: mapped.name, column, values: { ...known?.values, [body.value!.stored]: body.value!.label } }],
      };
    }
    const drafting = target?.status === "draft";
    // A catalog created here is granted to whoever the administrator named for this connection's new catalogs, and to
    // nobody when no one was named: publishing a definition never widens who may read data.
    const defaults = catalogDefaults(connectorId);
    const saved = sql.saveMappingSet({
      connectorId, name: target?.name ?? defaults?.name ?? `${sql.connector(connectorId)?.name ?? "SQL"}: ${object.name}`.slice(0, 100),
      audience: target?.audience ?? defaults?.audience ?? { everyone: false, teams: [], people: [] }, definition,
    }, actor, target?.id);
    const active = !drafting;
    // R6: the definition's author proposed it; whoever decided it approves the catalog version it makes.
    const version = active ? sql.approveMappingSet(saved.id, actor, `Published from the semantic registry: ${row.kind} ${row.id} v${row.version}`, { proposers: [row.created_by] }).version : saved.version;
    platform.run("UPDATE semantic_definitions SET mapping_set_id = ?, published_version = ? WHERE workspace_id = ? AND id = ? AND version = ?", saved.id, version, ws, row.id, row.version);
    return { mappingSetId: saved.id, version, active };
  }

  /** Takes a deprecated metric out of its catalog, so a question no longer resolves to it. */
  function unpublish(row: Row, actor: Principal) {
    if (row.kind !== "metric" || !row.mapping_set_id) return;
    const set = sql.mappingSet(row.mapping_set_id, { raw: true });
    const metricId = (JSON.parse(row.body_json) as MetricDefinition).metric.id;
    const carried = set?.definition.metrics?.find(({ id, governed }) => id === metricId && governed?.definitionId === row.id);
    if (!set || !carried) return;
    const depends = (set.definition.metrics ?? []).filter(({ numerator, denominator }) => numerator === metricId || denominator === metricId);
    if (depends.length) throw new PlatformError(409, `${depends.map(({ name }) => name).join(", ")} is calculated from this metric. Deprecate that first.`);
    const drafting = set.status === "draft";
    const saved = sql.saveMappingSet({ connectorId: set.connectorId, name: set.name, audience: set.audience,
      definition: { ...set.definition, metrics: (set.definition.metrics ?? []).filter(({ id }) => id !== metricId) } }, actor, set.id);
    // Taking a metric out only narrows what the catalog answers, so it needs no second approver (R6).
    if (!drafting) sql.approveMappingSet(saved.id, actor, `Removed a deprecated metric: ${row.id}`, { proposers: [] });
  }

  const filtered = (filter: { kind?: DefinitionKind; status?: DefinitionStatus | readonly DefinitionStatus[]; connectorId?: string; object?: string; conceptKey?: string; latest?: boolean } = {}) => {
    const where = ["d.workspace_id = ?"];
    const params: Array<string | number> = [ws];
    if (filter.kind) { where.push("d.kind = ?"); params.push(filter.kind); }
    if (filter.connectorId) { where.push("d.connector_id = ?"); params.push(filter.connectorId); }
    if (filter.conceptKey) { where.push("d.concept_key = ?"); params.push(filter.conceptKey); }
    const statuses = filter.status === undefined ? [] : Array.isArray(filter.status) ? filter.status as DefinitionStatus[] : [filter.status as DefinitionStatus];
    if (statuses.length) { where.push(`d.status IN (${statuses.map(() => "?").join(", ")})`); params.push(...statuses); }
    if (filter.latest !== false) where.push("d.version = (SELECT MAX(version) FROM semantic_definitions m WHERE m.workspace_id = :ws AND m.id = d.id)");
    return platform.all<Row>(`SELECT d.* FROM semantic_definitions d WHERE ${where.join(" AND ")} ORDER BY d.created_at DESC, d.id LIMIT 1000`, ...params)
      .filter((row) => !filter.object || (row.object_name !== null && sqlObjectKey(row.object_name) === sqlObjectKey(filter.object)));
  };

  return {
    get: (id: string, version?: number) => {
      const row = version === undefined ? latestRow(id) : platform.get<Row>("SELECT * FROM semantic_definitions WHERE workspace_id = ? AND id = ? AND version = ?", ws, id, version);
      return row ? view(row) : null;
    },
    /** The version in force, or null: the latest version may be a correction nobody has approved yet. */
    approved: (id: string) => { const row = approvedRow(id); return row ? view(row) : null; },
    /** The latest version of each definition, newest first. */
    list: (filter: Parameters<typeof filtered>[0] = {}) => filtered(filter).map(view),
    /** Every approved definition, whatever was proposed after it: what retrieval and resolution may treat as true. */
    approvedList: (filter: { kind?: DefinitionKind; connectorId?: string; conceptKey?: string } = {}) => filtered({ ...filter, status: "approved", latest: false }).map(view),
    versions: (id: string) => platform.all<Row>("SELECT * FROM semantic_definitions WHERE workspace_id = ? AND id = ? ORDER BY version DESC", ws, id).map(view),
    history(id: string): ApprovalRecord[] {
      return platform.all<{ seq: number; definition_id: string; version: number; kind: DefinitionKind; decision: ApprovalRecord["decision"]; actor: string; role: string; comment: string; evidence_json: string; at: number }>(
        "SELECT * FROM semantic_approvals WHERE workspace_id = ? AND definition_id = ? ORDER BY seq DESC LIMIT 200", ws, id)
        .map((row) => ({ id: row.seq, definitionId: row.definition_id, version: row.version, kind: row.kind, decision: row.decision, actor: row.actor, role: row.role,
          comment: row.comment, evidence: readEvidence(JSON.parse(row.evidence_json) as EvidenceRef[]), at: row.at }));
    },
    /** The approved concept a word names, by its key, its name or an approved synonym. */
    conceptFor(term: string): SemanticDefinition<BusinessConcept> | null {
      const wanted = lower(term.trim());
      const found = filtered({ kind: "concept", status: "approved", latest: false }).map(view).find((definition) => {
        const body = definition.body as BusinessConcept;
        return body.key === asId(wanted) || lower(body.name) === wanted || body.synonyms.some((synonym) => lower(synonym) === wanted);
      });
      return (found as SemanticDefinition<BusinessConcept> | undefined) ?? null;
    },
    /**
     * Records what someone or something proposes a word, a column or a calculation means. It is checked against the
     * connection's views as they are now (a column that does not exist is refused, never invented) and stored as a
     * proposal. The same content again is the same proposal; different content is a new version beside whatever is
     * approved, which stays in force. `submit` asks an approver to decide.
     */
    propose(kind: DefinitionKind, input: unknown, actor: Principal | string, options: { evidence?: EvidenceRef[]; sourceRef?: string; mappingSetId?: string | null; submit?: boolean } = {}): SemanticDefinition {
      if (!DEFINITION_KINDS.includes(kind)) throw new PlatformError(400, "Unknown kind of definition.");
      const prepared = prepare(kind, input, options.mappingSetId);
      const id = `${kind.slice(0, 3)}_${createHash("sha256").update(`${ws}|${kind}|${prepared.identity}`).digest("hex").slice(0, 20)}`;
      const hash = createHash("sha256").update(JSON.stringify(prepared.body)).digest("hex");
      const label = typeof actor === "string" ? actor : principalLabel(actor);
      const status: DefinitionStatus = prepared.status === "blocked" ? "blocked" : options.submit ? "pending_approval" : "proposed";
      const evidence = (options.evidence ?? []).slice(0, 30);
      const saved = platform.transaction(() => {
        const latest = latestRow(id);
        const live = latest && ["proposed", "pending_approval", "approved", "blocked"].includes(latest.status);
        if (latest && live && latest.body_hash === hash) {
          // Nothing new: a retry, a resumed workflow or a second person saying the same thing.
          if (latest.status === "proposed" && status === "pending_approval") {
            platform.run("UPDATE semantic_definitions SET status = 'pending_approval' WHERE workspace_id = ? AND id = ? AND version = ?", ws, id, latest.version);
            logDecision(latest, "submitted", actor, typeof actor === "string" ? "system" : roles.roleFor(actor, "answer") ?? "member", "");
          }
          return { row: latestRow(id)!, created: false };
        }
        const undecided = latest && (latest.status === "proposed" || latest.status === "pending_approval" || latest.status === "blocked");
        const version = undecided ? latest.version : (latest?.version ?? 0) + 1;
        if (undecided) {
          platform.run(`UPDATE semantic_definitions SET status = ?, body_json = ?, body_hash = ?, signature_json = ?, evidence_json = ?, mapping_set_id = ?, source_ref = ?, created_by = ?, created_at = ?,
            concept_key = ?, connector_id = ?, object_name = ? WHERE workspace_id = ? AND id = ? AND version = ?`, status, JSON.stringify(prepared.body), hash, JSON.stringify(prepared.signature),
          JSON.stringify(evidence), prepared.mappingSetId, options.sourceRef ?? null, label, now(), prepared.conceptKey, prepared.connectorId, prepared.object, ws, id, version);
        } else {
          platform.run(`INSERT INTO semantic_definitions (id, version, workspace_id, kind, identity_key, concept_key, connector_id, object_name, status, body_json, body_hash, signature_json, evidence_json,
            mapping_set_id, source_ref, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, id, version, ws, kind, prepared.identity, prepared.conceptKey, prepared.connectorId,
          prepared.object, status, JSON.stringify(prepared.body), hash, JSON.stringify(prepared.signature), JSON.stringify(evidence), prepared.mappingSetId, options.sourceRef ?? null, label, now());
        }
        const row = latestRow(id)!;
        if (status === "pending_approval") logDecision(row, "submitted", actor, typeof actor === "string" ? "system" : roles.roleFor(actor, "answer") ?? "member", "");
        return { row, created: true };
      });
      if (saved.created) {
        audit.record({ actor, action: "semantic.propose", targetKind: "semantic_definition", targetId: id, outcome: "allowed", detail: { kind, version: saved.row.version, status: saved.row.status, concept: prepared.conceptKey } });
        notify(id, "proposed");
      }
      return view(saved.row);
    },
    /** A steward hands a proposal to the approvers. */
    submit(id: string, actor: Principal): SemanticDefinition {
      const role = roles.require(actor, "answer", { kind: "semantic_definition", id });
      const row = latestRow(id);
      if (!row) throw new PlatformError(404, "No such definition.");
      if (row.status === "pending_approval") return view(row);
      if (row.status !== "proposed") throw new PlatformError(409, "Only a proposal can be sent for approval.");
      platform.transaction(() => {
        platform.run("UPDATE semantic_definitions SET status = 'pending_approval' WHERE workspace_id = ? AND id = ? AND version = ? AND status = 'proposed'", ws, id, row.version);
        logDecision(row, "submitted", actor, role, "");
      });
      audit.record({ actor, action: "semantic.submit", targetKind: "semantic_definition", targetId: id, outcome: "allowed", detail: { version: row.version } });
      return view(latestRow(id)!);
    },
    /**
     * An approver's decision on one version. Approving the version that is already approved, or rejecting the one already
     * rejected, changes nothing and records nothing; deciding a version someone else decided the other way is refused. On
     * approval the earlier approved version is superseded and a metric or stored-code meaning is published into its
     * catalog in the same transaction, so a definition is never approved and unpublished.
     */
    decide(id: string, version: number, approve: boolean, actor: Principal, comment = ""): SemanticDefinition & { publication?: { mappingSetId: string; version: number; active: boolean } | null } {
      const role = roles.require(actor, "approve", { kind: "semantic_definition", id });
      const row = platform.get<Row>("SELECT * FROM semantic_definitions WHERE workspace_id = ? AND id = ? AND version = ?", ws, id, version);
      if (!row) throw new PlatformError(404, "No such definition version.");
      const wanted: DefinitionStatus = approve ? "approved" : "rejected";
      if (row.status === wanted) return view(row);
      if (row.status !== "proposed" && row.status !== "pending_approval") {
        audit.record({ actor, action: approve ? "semantic.approve" : "semantic.reject", targetKind: "semantic_definition", targetId: id, outcome: "denied", detail: { version, status: row.status } });
        throw new PlatformError(409, `This version is already ${row.status.replace("_", " ")}. Decide the latest version instead.`);
      }
      if (latestRow(id)!.version !== version) throw new PlatformError(409, "A newer version of this definition exists. Decide that one.");
      if (approve && roles.get().fourEyes && row.created_by === principalLabel(actor)) {
        audit.record({ actor, action: "semantic.approve", targetKind: "semantic_definition", targetId: id, outcome: "denied", detail: { version, reason: "four eyes" } });
        throw new PlatformError(403, "Someone other than the person who proposed this must approve it.");
      }
      let publication: ReturnType<typeof publish> = null;
      let superseded: number | null = null;
      platform.transaction(() => {
        if (approve) {
          const previous = approvedRow(id);
          if (previous) {
            platform.run("UPDATE semantic_definitions SET status = 'superseded' WHERE workspace_id = ? AND id = ? AND version = ?", ws, id, previous.version);
            superseded = previous.version;
          }
        }
        const changed = platform.run("UPDATE semantic_definitions SET status = ?, decided_by = ?, decided_at = ?, stale_reason = NULL WHERE workspace_id = ? AND id = ? AND version = ? AND status IN ('proposed', 'pending_approval')",
          wanted, principalLabel(actor), now(), ws, id, version);
        if (!Number(changed.changes)) throw new PlatformError(409, "Someone else decided this version a moment ago.");
        logDecision(row, approve ? "approved" : "rejected", actor, role, comment, JSON.parse(row.evidence_json) as EvidenceRef[]);
        if (approve) publication = publish({ ...row, status: "approved" }, actor);
      });
      audit.record({ actor, action: approve ? "semantic.approve" : "semantic.reject", targetKind: "semantic_definition", targetId: id, outcome: "allowed",
        detail: { kind: row.kind, version, role, ...(superseded ? { superseded } : {}), ...(publication ? { publication } : {}) } });
      notify(id, approve ? "approved" : "rejected");
      return { ...view(latestRow(id)!), publication };
    },
    /** Withdraws an approved definition. Its history stays; a metric leaves its catalog. */
    deprecate(id: string, actor: Principal, comment = ""): SemanticDefinition {
      const role = roles.require(actor, "approve", { kind: "semantic_definition", id });
      const row = approvedRow(id) ?? latestRow(id);
      if (!row) throw new PlatformError(404, "No such definition.");
      if (row.status === "deprecated") return view(row);
      if (!["approved", "stale", "blocked"].includes(row.status)) throw new PlatformError(409, "Only a definition in force can be deprecated. Reject a proposal instead.");
      platform.transaction(() => {
        unpublish(row, actor);
        platform.run("UPDATE semantic_definitions SET status = 'deprecated', decided_by = ?, decided_at = ? WHERE workspace_id = ? AND id = ? AND version = ?", principalLabel(actor), now(), ws, id, row.version);
        logDecision(row, "deprecated", actor, role, comment);
      });
      audit.record({ actor, action: "semantic.deprecate", targetKind: "semantic_definition", targetId: id, outcome: "allowed", detail: { version: row.version } });
      notify(id, "deprecated");
      return view(latestRow(id)!);
    },
    /**
     * After the connection's structure changed: every definition in force whose columns are gone or are no longer what
     * they were when it was approved becomes stale, with the reason. Only definitions that name a changed column are
     * touched. A stale definition cannot drive a query until an approver confirms it against the new structure.
     */
    markStale(connectorId: string, snapshot: SchemaSnapshot, actor: Principal | string): Array<{ id: string; reason: string }> {
      const objects = new Map(snapshot.objects.map((object) => [sqlObjectKey(object.name), object]));
      const stale: Array<{ id: string; reason: string }> = [];
      for (const row of filtered({ connectorId, status: ["approved", "pending_approval", "proposed"], latest: false })) {
        if (row.kind === "concept") continue;
        const signature = JSON.parse(row.signature_json) as Record<string, string>;
        const problems: string[] = [];
        for (const [name, was] of Object.entries(signature)) {
          const dotted = row.kind === "relationship";
          const objectName = dotted ? name.slice(0, name.lastIndexOf(".")) : row.object_name!;
          const columnName = dotted ? name.slice(name.lastIndexOf(".") + 1) : name;
          const object = objects.get(sqlObjectKey(objectName));
          if (!object) { problems.push(`${objectName} can no longer be read`); break; }
          const column = columnIn(object, columnName);
          if (!column) problems.push(`${objectName}.${columnName} no longer exists`);
          else if (columnSignature(column) !== was) problems.push(`${objectName}.${columnName} was ${was} and is now ${columnSignature(column)}`);
        }
        if (!problems.length) continue;
        const reason = problems.join("; ").slice(0, 500);
        platform.run("UPDATE semantic_definitions SET status = 'stale', stale_reason = ? WHERE workspace_id = ? AND id = ? AND version = ?", reason, ws, row.id, row.version);
        audit.record({ actor, action: "semantic.stale", targetKind: "semantic_definition", targetId: row.id, outcome: "allowed", detail: { version: row.version, snapshot: snapshot.id, reason } });
        stale.push({ id: row.id, reason });
        notify(row.id, "stale");
      }
      return stale;
    },
    /** An approver confirms a stale definition still holds on the structure as it is now. Columns that are gone keep it stale. */
    revalidate(id: string, actor: Principal, comment = ""): SemanticDefinition {
      const role = roles.require(actor, "approve", { kind: "semantic_definition", id });
      const row = platform.get<Row>("SELECT * FROM semantic_definitions WHERE workspace_id = ? AND id = ? AND status = 'stale' ORDER BY version DESC LIMIT 1", ws, id);
      if (!row) throw new PlatformError(409, "This definition is not stale.");
      if (approvedRow(id)) throw new PlatformError(409, "A newer approved version already replaced this one.");
      const prepared = prepare(row.kind, JSON.parse(row.body_json), row.mapping_set_id);
      platform.transaction(() => {
        platform.run("UPDATE semantic_definitions SET status = 'approved', stale_reason = NULL, signature_json = ?, decided_by = ?, decided_at = ? WHERE workspace_id = ? AND id = ? AND version = ?",
          JSON.stringify(prepared.signature), principalLabel(actor), now(), ws, id, row.version);
        logDecision(row, "revalidated", actor, role, comment);
        publish({ ...row, status: "approved" }, actor);
      });
      audit.record({ actor, action: "semantic.revalidate", targetKind: "semantic_definition", targetId: id, outcome: "allowed", detail: { version: row.version } });
      notify(id, "revalidated");
      return view(latestRow(id)!);
    },
    /** Who a catalog that publishing creates on this connection is granted to, and what it is called. An administrator's to set. */
    setCatalogDefaults(connectorId: string, input: { audience: Audience; name?: string }, actor: Principal) {
      roles.require(actor, "manage", { kind: "sql_connector", id: connectorId });
      if (!sql.connector(connectorId)) throw new PlatformError(404, "No such SQL connection.");
      const parsed = audienceSchema.safeParse(input.audience);
      if (!parsed.success) throw new PlatformError(400, "Check who the new catalog is granted to.");
      platform.run(`INSERT INTO platform_settings (workspace_id, key, value_json, updated_by, updated_at) VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(workspace_id, key) DO UPDATE SET value_json = excluded.value_json, updated_by = excluded.updated_by, updated_at = excluded.updated_at WHERE platform_settings.workspace_id = :ws`,
      ws, `semantic_catalog:${connectorId}`, JSON.stringify({ audience: parsed.data, ...(input.name ? { name: input.name.slice(0, 100) } : {}) }), principalLabel(actor), now());
      audit.record({ actor, action: "semantic.catalog_defaults", targetKind: "sql_connector", targetId: connectorId, outcome: "allowed", detail: { everyone: parsed.data.everyone, teams: parsed.data.teams.length, people: parsed.data.people.length } });
    },
    /** The catalog a definition on this object would be published into, when that is already decided. */
    targetFor: (connectorId: string, object: string, preferred?: string | null) => targetFor(connectorId, object, preferred)?.id ?? null,
    counts() {
      // What is in force, or was until its data changed, counts whatever was proposed after it; a proposal counts once.
      const standing = (status: DefinitionStatus) => Number(platform.get<{ n: number }>(`SELECT COUNT(DISTINCT d.id) AS n FROM semantic_definitions d WHERE d.workspace_id = ? AND d.status = ?
        AND (d.status = 'approved' OR NOT EXISTS (SELECT 1 FROM semantic_definitions a WHERE a.workspace_id = :ws AND a.id = d.id AND a.status = 'approved'))`, ws, status)?.n ?? 0);
      const rows = platform.all<{ status: DefinitionStatus; n: number }>(`SELECT d.status AS status, COUNT(*) AS n FROM semantic_definitions d WHERE d.workspace_id = ?
        AND d.version = (SELECT MAX(version) FROM semantic_definitions m WHERE m.workspace_id = :ws AND m.id = d.id) GROUP BY d.status`, ws);
      const of = (status: DefinitionStatus) => status === "approved" || status === "stale" ? standing(status) : Number(rows.find((row) => row.status === status)?.n ?? 0);
      return { approved: of("approved"), proposed: of("proposed"), pendingApproval: of("pending_approval"), blocked: of("blocked"), stale: of("stale") };
    },
  };
}
