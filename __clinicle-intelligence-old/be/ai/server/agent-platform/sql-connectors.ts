import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";

import type { AccessTeam, Audience, BotCapabilityConfig, ColumnProfile, ConnectionCheck, DiscoveredObject, SqlConnector, SqlMappingDefinition, SqlMappingSet } from "../../shared/agent-platform.ts";
import { dataTierOf, LOCKED_TIERS, type DataTier } from "../../shared/clinic-data.ts";
import { readCut, scrubHeldSecrets } from "../../shared/redact.ts";
import { SQLSERVER_NAME, sqlServerLogin } from "../data/sqlserver.ts";
import { onlySpacesAndQuotes } from "../../shared/vault.ts";
import { userError } from "../user-errors.ts";
import type { VaultStore } from "../vault-store.ts";
import type { Audit } from "./audit.ts";
import { writesHere, type PlatformDb } from "./db.ts";
import { PlatformError, principalLabel, type Principal } from "./principal.ts";
import { connectorInput, mappingDefinitionSchema, mappingSetInput } from "./schemas.ts";
import { sqlSecretOwner, type SecretOwner } from "./secret-owner.ts";
import { guardSqlQuery, sqlObjectKey, type ApprovedSqlObject } from "./sql-guard.ts";
import { liveAudience } from "./teams.ts";
import { validateSemantics } from "./analytics/catalog.ts";

export interface SqlConnection {
  host: string;
  port: number;
  database: string;
  username: string;
  password: string;
  encrypt: boolean;
  trustServerCertificate: boolean;
}

export interface SqlQueryResult {
  columns: string[];
  rows: unknown[][];
  truncated: boolean;
}

/** The SQL Server wire. The production driver is tedious; tests use an in-memory driver. */
export interface SqlDriver {
  test(connection: SqlConnection, timeoutMs: number): Promise<{ serverVersion: string }>;
  discover(connection: SqlConnection, timeoutMs: number): Promise<DiscoveredObject[]>;
  /** Diagnoses a connection step by step; a failed step skips the ones that depend on it. */
  validate?(connection: SqlConnection, timeoutMs: number, approvedObjects: readonly string[]): Promise<ConnectionCheck[]>;
  /** Must run `sql` read-only inside a transaction that is rolled back, stop reading after `maxRows` rows and give up after `timeoutMs`. */
  query(connection: SqlConnection, sql: string, parameters: Record<string, string | number | null>, limits: { maxRows: number; timeoutMs: number }): Promise<SqlQueryResult>;
}

export interface SecretKeeper {
  /** `moved`: a value this server already had saved elsewhere, taken as it is. */
  save(name: string, value: string, moved?: true): string;
  /** `owner`: the row the reference is read for (secret-owner.ts), which a keeper may hold it to. */
  read(id: string, owner?: SecretOwner): string | null;
  remove(id: string): void;
}

/** The Vault binding V1's host uses: reference-only and granted to no bot, so no bot can ever read the password. */
export function vaultSecrets(vault: Pick<VaultStore, "saveSecret" | "secret" | "removeSecret">): SecretKeeper {
  return {
    save: (name, value, moved) => vault.saveSecret({ name, value, source: "settings", bots: [], refOnly: true, ...(moved ? { moved } : {}) }).id,
    read: (id) => vault.secret(id)?.value ?? null,
    remove: (id) => { vault.removeSecret(id); },
  };
}

/** A connector with the name agents load it by (`sqlserver://<slug>`); `name` stays the display name. */
export interface NamedSqlConnector extends SqlConnector {
  slug: string;
}

/** What refers to a connector: while anything does, it can be turned off but not removed. */
export interface SqlConnectorUsage {
  mappingSets: number;
  snapshots: number;
  /** Bots whose draft or published configuration names this connection. */
  bots: string[];
}

export interface ApprovedColumn { name: string; type: string; precision: number | null; scale: number | null }

/** One approved object copied for a sqlserver:// load: approved columns only, row filter applied, capped. */
export interface ApprovedCopy {
  /** The object as the approved mapping set names it. */
  object: string;
  columns: ApprovedColumn[];
  rows: unknown[][];
  truncated: boolean;
}

/** Column types of the copied objects: metadata only, read once per load. */
const METADATA_ROWS = 20_000;

/** `connectorInput` plus the name agents use. Additive: V1's Bot Builder omits it and keeps (or is given) one. */
export const connectorSaveInput = connectorInput.extend({
  slug: z.string().trim().toLowerCase().regex(SQLSERVER_NAME, "Use 1-48 lowercase letters, digits, - or _, starting with a letter or digit.").optional(),
});

/** A name agents can use, from a display name: `Clinic Reporting` → `clinic-reporting`. */
export function connectorSlug(name: string): string {
  const slug = name.normalize("NFKD").toLowerCase().replace(/[^a-z0-9_-]+/gu, "-").replace(/^[-_]+/u, "").slice(0, 48).replace(/-+$/u, "");
  return SQLSERVER_NAME.test(slug) ? slug : "sql";
}

export interface SqlPolicy {
  connectorId: string;
  mappingSetIds: readonly string[];
  allowedObjects: readonly string[];
  maxRows: number;
  timeoutMs: number;
}

export interface SqlRunRequest {
  sql?: string; templateId?: string; parameters?: Record<string, unknown>;
  /** A plan the server compiled: its parameters are bound values, and the guard checks the statement like any other. */
  compiled?: { sql: string; parameters: Record<string, string | number> };
  /** The run this query belongs to, written on its audit record so one question can be followed from asking to rows. */
  trace?: string;
}

interface PreparedQuery {
  target: SqlConnection;
  sql: string;
  values: Record<string, string | number | null>;
  objects: string[];
  connectorId: string;
  sqlHash: string;
  traced: { run?: string };
  limits: { maxRows: number; timeoutMs: number };
}

/** `checkOnly`'s answer: what `test`, `discover` or `checkConnection` returns or throws, and the audit row it writes
 * (none for a connection that is off or has no credential, which they refuse before any row). */
export type ConnectorCheck =
  | { ok: true; value: unknown; audit: { action: string; outcome: "allowed" | "error"; detail: Record<string, unknown> } }
  | { ok: false; status: number; error: string; audit?: { action: string; outcome: "error"; detail: Record<string, unknown> } };

/** `execute`'s answer: what `run` returns or throws, with the outcome and detail of the audit row it writes. */
export type SqlExecution =
  | { outcome: "allowed"; result: SqlQueryResult; sql: string; objects: string[]; executedAt: number; detail: Record<string, unknown> }
  | { outcome: "denied" | "error"; status: number; reason: string; detail: Record<string, unknown> };

interface ConnectorRow {
  id: string; name: string; host: string; port: number; database_name: string; username: string; credential_ref: string | null;
  encrypt: number; trust_server_certificate: number; max_rows: number; timeout_ms: number; disabled_at: number | null;
  slug: string | null;
  tier: string | null;
}

/** The slug column, added in place: `sqlserver://<slug>` names a connector, and V1's rows get one from their name. */
function ensureSlugs(platform: PlatformDb) {
  if (!platform.all<{ name: string }>("PRAGMA table_info(sql_connectors)").some(({ name }) => name === "slug")) {
    try {
      platform.run("ALTER TABLE sql_connectors ADD COLUMN slug TEXT");
    } catch (error) {
      if (!/duplicate column/iu.test(String(error))) throw error;
    }
  }
  platform.run("CREATE UNIQUE INDEX IF NOT EXISTS sql_connectors_slug ON sql_connectors(workspace_id, slug)");
}

/** The tier column (merge E2), added in place: every existing connector is general until an owner or admin says otherwise. */
function ensureTiers(platform: PlatformDb) {
  if (platform.all<{ name: string }>("PRAGMA table_info(sql_connectors)").some(({ name }) => name === "tier")) return;
  try {
    platform.run("ALTER TABLE sql_connectors ADD COLUMN tier TEXT NOT NULL DEFAULT 'general'");
  } catch (error) {
    if (!/duplicate column/iu.test(String(error))) throw error;
  }
}

/** Every connector a configuration reaches: its live SQL connection and the connections of the mapping sets it reads
 * (schema knowledge included). `setConnector` gives a mapping set's connection, or null for one with no approved version. */
export function configConnectorIds(config: BotCapabilityConfig, setConnector: (mappingSetId: string) => string | null): string[] {
  const { sqlExecution, sqlKnowledge } = config.capabilities;
  const ids = new Set<string>();
  if (sqlExecution.enabled) {
    if (sqlExecution.connectorId) ids.add(sqlExecution.connectorId);
    for (const id of sqlExecution.mappingSetIds) { const connector = setConnector(id); if (connector) ids.add(connector); }
  }
  if (sqlKnowledge.enabled) for (const id of sqlKnowledge.mappingSetIds) { const connector = setConnector(id); if (connector) ids.add(connector); }
  return [...ids];
}

/** A profile as a restricted connection may keep it (merge E2): structure and counts, never a sampled value. */
export function profileWithoutValues(profile: ColumnProfile, note = "Values are not kept for a restricted connection."): ColumnProfile {
  const { topValues: _topValues, min: _min, max: _max, ...rest } = profile;
  return profile.topValues || profile.min !== undefined || profile.max !== undefined ? { ...rest, note } : profile;
}

/** A clinic server's rules over the registry (merge E2, R6). Absent: main's behaviour. */
export interface SqlDataRules {
  /** The clinic has two or more active admins (the owner counts): a finance or restricted mapping set then needs an
   * approver other than whoever proposed it. */
  secondApprover?(): boolean;
  /** The bot sits where finance or restricted data may not (General, a Chief of Staff, someone's own bot). */
  misplaced?(botId: string): boolean;
  /** Memory written by this bot in this conversation is restricted (see memory-gateway.ts `restrictedWrite`). */
  restrictedMemory?(botId: string, threadId: string | undefined): boolean;
  /** SPEC-P34 P4 §3.2 R3: what a row filter by department or clinic role reads of the principal (access-host.ts rowScopeOf):
   * `owner` (ownerAuthority) sees every row; null for nobody, which such a filter refuses. Never asked for a room's turn. */
  rowScope?(principal: Principal): RowScope | null;
}

/** A person as a row filter by department or clinic role sees them. */
export interface RowScope { owner: boolean; departments: readonly string[]; roles: readonly string[] }

interface MappingRow {
  id: string; version: number; connector_id: string; name: string; status: SqlMappingSet["status"]; definition_json: string; schema_hash: string;
  audience_json: string; approved_by: string | null; approved_at: number | null;
}

/** A catalog as it is read out: a description as long as the catalog keeps (a view's and a metric's 1,000 characters, a
 * column's 500: the metadata agent and the interpreter cut theirs so, and the metadata agent a metric's to 500 too), a
 * view's grain (200) and a metric's name (100), the metadata agent's cuts, show no held value's first part where they
 * were cut (DECISIONS 108). Nothing to mask: the catalog itself. */
function readDefinition(definition: SqlMappingDefinition): SqlMappingDefinition {
  let changed = false;
  const shown = <Item extends { description?: string; grain?: string; name?: string }>(item: Item, field: "description" | "grain" | "name", ...cuts: number[]): Item => {
    // Saving trims these after the metadata agent or the interpreter cut them.
    const text = cuts.reduce((read, max) => readCut(read, max, { trimmed: true }), item[field]);
    if (text === item[field]) return item;
    changed = true;
    return { ...item, [field]: text };
  };
  const objects = definition.objects.map((object) => ({ ...shown(shown(object, "description", 1000), "grain", 200), columns: object.columns.map((column) => shown(column, "description", 500)) }));
  const metrics = definition.metrics?.map((metric) => shown(shown(metric, "description", 1000, 500), "name", 100));
  return changed ? { ...definition, objects, ...(metrics ? { metrics } : {}) } : definition;
}

type Raw = { raw?: boolean };

const hashDefinition = (definition: SqlMappingDefinition) => createHash("sha256").update(JSON.stringify(definition)).digest("hex");

export type SqlConnectors = ReturnType<typeof createSqlConnectors>;

export function createSqlConnectors(deps: { platform: PlatformDb; audit: Audit; secrets: SecretKeeper; driver: SqlDriver; teams: () => readonly AccessTeam[]; now?: () => number;
  rules?: SqlDataRules }) {
  const { platform, audit } = deps;
  const now = deps.now ?? Date.now;
  const ws = platform.workspaceId;
  const writer = writesHere(platform);
  if (writer) {
    ensureSlugs(platform);
    ensureTiers(platform);
  }

  const connectorRow = (id: string) => platform.get<ConnectorRow>("SELECT * FROM sql_connectors WHERE workspace_id = ? AND id = ?", ws, id);
  const slugRow = (slug: string) => platform.get<ConnectorRow>("SELECT * FROM sql_connectors WHERE workspace_id = ? AND slug = ?", ws, slug);
  /** `base`, or `base-2`, `base-3`… when another connector has it. */
  const freeSlug = (base: string, exceptId?: string) => {
    for (let n = 1; ; n++) {
      const suffix = n === 1 ? "" : `-${n}`;
      const candidate = `${base.slice(0, 48 - suffix.length)}${suffix}`;
      const holder = slugRow(candidate);
      if (!holder || holder.id === exceptId) return candidate;
    }
  };
  if (writer) for (const row of platform.all<{ id: string; name: string }>("SELECT id, name FROM sql_connectors WHERE workspace_id = ? AND slug IS NULL ORDER BY created_at, id", ws)) {
    platform.run("UPDATE sql_connectors SET slug = ? WHERE workspace_id = ? AND id = ?", freeSlug(connectorSlug(row.name)), ws, row.id);
  }
  /** What a connection's stored password is for: this connection, signing in where it says now. */
  const ownerOf = (row: ConnectorRow) => sqlSecretOwner({ id: row.id, host: row.host, port: row.port, database: row.database_name, username: row.username,
    encrypt: Boolean(row.encrypt), trustServerCertificate: Boolean(row.trust_server_certificate) });
  const connectorView = (row: ConnectorRow): NamedSqlConnector => ({
    id: row.id, name: row.name, host: row.host, port: row.port, database: row.database_name, username: row.username,
    hasCredential: Boolean(row.credential_ref && deps.secrets.read(row.credential_ref, ownerOf(row))), encrypt: Boolean(row.encrypt),
    trustServerCertificate: Boolean(row.trust_server_certificate), maxRows: row.max_rows, timeoutMs: row.timeout_ms, disabled: row.disabled_at !== null,
    slug: row.slug ?? freeSlug(connectorSlug(row.name), row.id), tier: dataTierOf(row.tier),
  });

  function connection(id: string): { row: ConnectorRow; connection: SqlConnection } {
    const row = connectorRow(id);
    if (!row || row.disabled_at !== null) throw new PlatformError(403, "This SQL connection is not available.");
    const password = row.credential_ref ? deps.secrets.read(row.credential_ref, ownerOf(row)) : null;
    if (!password) throw new PlatformError(409, "This SQL connection has no stored credential.");
    return {
      row,
      connection: {
        // Azure SQL reads `name@domain` as `name@server`; a connection saved without the suffix still signs in.
        host: row.host, port: row.port, database: row.database_name, username: sqlServerLogin(row.host, row.username), password,
        encrypt: Boolean(row.encrypt), trustServerCertificate: Boolean(row.trust_server_certificate),
      },
    };
  }

  function usage(id: string): SqlConnectorUsage {
    const count = (sql: string) => Number(platform.get<{ n: number }>(sql, ws, id)?.n ?? 0);
    return {
      mappingSets: count("SELECT COUNT(DISTINCT id) AS n FROM sql_mapping_sets WHERE workspace_id = ? AND connector_id = ?"),
      snapshots: count("SELECT COUNT(*) AS n FROM schema_snapshots WHERE workspace_id = ? AND connector_id = ?"),
      bots: platform.all<{ bot_id: string }>(`SELECT DISTINCT bot_id FROM bot_config_versions WHERE workspace_id = ? AND status IN ('draft', 'published')
        AND json_extract(config_json, '$.capabilities.sqlExecution.connectorId') = ? ORDER BY bot_id`, ws, id).map(({ bot_id }) => bot_id),
    };
  }

  // `raw`: the catalog as stored, for the server's own code that saves it back or matches stored search data, so a
  // mask never replaces the text it hides (DECISIONS 107, 108). Everything read out takes the masked view.
  const storedDefinition = (row: MappingRow) => mappingDefinitionSchema.parse(JSON.parse(row.definition_json));
  const mappingView = (row: MappingRow, { raw = false }: Raw = {}): SqlMappingSet => ({
    id: row.id, version: row.version, connectorId: row.connector_id, name: row.name, status: row.status,
    definition: raw ? storedDefinition(row) : readDefinition(storedDefinition(row)), schemaHash: row.schema_hash,
    audience: JSON.parse(row.audience_json) as Audience, approvedBy: row.approved_by, approvedAt: row.approved_at,
    history: platform.all<{ action: string; actor: string; note: string; at: number; version: number }>(
      "SELECT action, actor, note, at, version FROM sql_mapping_approvals WHERE workspace_id = ? AND mapping_set_id = ? ORDER BY seq DESC LIMIT 50", ws, row.id),
  });
  const latestMapping = (id: string) => platform.get<MappingRow>("SELECT * FROM sql_mapping_sets WHERE workspace_id = ? AND id = ? ORDER BY version DESC LIMIT 1", ws, id);
  const approvedMapping = (id: string) => platform.get<MappingRow>("SELECT * FROM sql_mapping_sets WHERE workspace_id = ? AND id = ? AND status = 'approved' ORDER BY version DESC LIMIT 1", ws, id);
  const approvedConnector = (id: string) => approvedMapping(id)?.connector_id ?? null;
  /** Bots whose published configuration reaches this connector, by any SQL capability. */
  const publishedHolders = (connectorId: string) => platform.all<{ bot_id: string; config_json: string }>(
    "SELECT bot_id, config_json FROM bot_config_versions WHERE workspace_id = ? AND status = 'published'", ws)
    .filter(({ config_json }) => configConnectorIds(JSON.parse(config_json) as BotCapabilityConfig, approvedConnector).includes(connectorId)).map(({ bot_id }) => bot_id);
  /** Whoever saved this version as a draft. */
  const proposersOf = (id: string, version: number) => platform.all<{ actor: string }>("SELECT DISTINCT actor FROM sql_mapping_approvals WHERE workspace_id = ? AND mapping_set_id = ? AND version = ? AND action = 'draft'",
    ws, id, version).map(({ actor: proposer }) => proposer);
  function stripSampledValues(connectorId: string) {
    const snapshots = "SELECT id FROM schema_snapshots WHERE workspace_id = ? AND connector_id = ?";
    for (const row of platform.all<{ snapshot_id: string; object_name: string; column_name: string; profile_json: string }>(
      `SELECT snapshot_id, object_name, column_name, profile_json FROM column_profiles WHERE workspace_id = ? AND snapshot_id IN (${snapshots})`, ws, ws, connectorId)) {
      const stripped = JSON.stringify(profileWithoutValues(JSON.parse(row.profile_json) as ColumnProfile));
      if (stripped !== row.profile_json) platform.run("UPDATE column_profiles SET profile_json = ? WHERE workspace_id = ? AND snapshot_id = ? AND object_name = ? AND column_name = ?", stripped, ws, row.snapshot_id, row.object_name, row.column_name);
    }
    for (const row of platform.all<{ id: string; payload_json: string }>("SELECT id, payload_json FROM catalog_proposals WHERE workspace_id = ? AND connector_id = ?", ws, connectorId)) {
      const payload = JSON.parse(row.payload_json) as { columns?: Array<{ observedValues?: string[] }> };
      if (!payload.columns?.some(({ observedValues }) => observedValues?.length)) continue;
      platform.run("UPDATE catalog_proposals SET payload_json = ? WHERE workspace_id = ? AND id = ?", JSON.stringify({ ...payload, columns: payload.columns.map((column) => ({ ...column, observedValues: [] })) }), ws, row.id);
    }
  }
  const logApproval = (id: string, version: number, action: string, actor: Principal, note: string) =>
    platform.run("INSERT INTO sql_mapping_approvals (workspace_id, mapping_set_id, version, action, actor, note, at) VALUES (?, ?, ?, ?, ?, ?, ?)",
      ws, id, version, action, principalLabel(actor), note.slice(0, 500), now());

  /** The approved objects a policy reaches, with row filters bound to this principal. */
  function approvedObjects(policy: Pick<SqlPolicy, "connectorId" | "mappingSetIds" | "allowedObjects">) {
    const allowed = new Set(policy.allowedObjects.map(sqlObjectKey));
    const objects = new Map<string, SqlMappingDefinition["objects"][number]>();
    for (const id of policy.mappingSetIds) {
      const row = approvedMapping(id);
      if (!row || row.connector_id !== policy.connectorId) continue;
      for (const object of mappingDefinitionSchema.parse(JSON.parse(row.definition_json)).objects) {
        if (allowed.has(sqlObjectKey(object.name))) objects.set(sqlObjectKey(object.name), object);
      }
    }
    return [...objects.values()];
  }

  /** The objects every approved mapping set on this connection names: what its checks look for. */
  const approvedNamesOn = (id: string) => [...new Set(platform.all<{ id: string }>("SELECT DISTINCT id FROM sql_mapping_sets WHERE workspace_id = ? AND connector_id = ?", ws, id)
    .flatMap(({ id: setId }) => {
      const mapping = approvedMapping(setId);
      return mapping ? mappingDefinitionSchema.parse(JSON.parse(mapping.definition_json)).objects.map(({ name }) => name) : [];
    }))];
  const checkDetail = (checks: readonly ConnectionCheck[]) => ({ checks: Object.fromEntries(checks.map(({ id: check, status }) => [check, status])) });

  /**
   * What each object's row filter binds for `principal`, or the denial the model reads. A filter by department or clinic
   * role (SPEC-P34 P4 §3.2 R3, S34-5) binds the person's values first and NULL for the rest; ownerAuthority and a key in
   * `allRows` are `exempt` (no fence); nobody, a room's turn and a person none of whose keys is mapped are refused, in words
   * that hold no value and no other department's name.
   */
  function rowFilterBindings(objects: readonly MappedObject[], principal: Principal): { values: Record<string, string | null>; exempt: Set<string> } | { denied: string } {
    const shared = sharedParameter(objects);
    if (shared) return { denied: shared };
    const values: Record<string, string | null> = {};
    const exempt = new Set<string>();
    for (const object of objects) {
      const filter = object.rowFilter;
      if (!filter) continue;
      if (filter.source !== "department" && filter.source !== "clinic_role") {
        if (filter.source === "person_email" && !principal.email) return { denied: `${object.name} is filtered by the person asking, and this request has no person.` };
        values[filterParameter(object.name)] = filter.source === "person_email" ? principal.email! : principal.workspaceId;
        continue;
      }
      const by = filter.source === "department" ? "department" : "clinic role";
      const scope = principal.room ? null : deps.rules?.rowScope?.(principal) ?? null;
      if (!scope) return { denied: `${object.name} shows rows by ${by}, and no person is behind this request.` };
      const keys = filter.source === "department" ? scope.departments : scope.roles;
      if (scope.owner || keys.some((key) => filter.allRows.includes(key))) {
        exempt.add(sqlObjectKey(object.name));
        continue;
      }
      const theirs = [...new Set(keys.flatMap((key) => (Object.hasOwn(filter.values, key) ? filter.values[key]! : [])))];
      if (!theirs.length) {
        return { denied: `${object.name} shows rows by ${by}, and none of this person's ${by === "department" ? "departments" : "clinic roles"} is given rows here. An admin can change it in the mapping set.` };
      }
      for (const [index, parameter] of fenceParameters(object).entries()) values[parameter] = theirs[index] ?? null;
    }
    return { values, exempt };
  }

  /** `run`'s checks before anything reaches SQL Server: the statement it sends and its parameters, or its denial. */
  function prepareQuery(principal: Principal, policy: SqlPolicy, request: SqlRunRequest):
    { query: PreparedQuery } | { denied: { reason: string; status: number }; detail: Record<string, unknown> } {
    const traced = request.trace ? { run: request.trace.slice(0, 80) } : {};
    const deny = (reason: string, status = 403) => ({ denied: { reason, status }, detail: { connector: policy.connectorId, reason, ...traced } });
    let opened: ReturnType<typeof connection>;
    try { opened = connection(policy.connectorId); } catch (error) { return deny(error instanceof Error ? error.message : "This SQL connection is not available."); }
    const { row, connection: target } = opened;
    const objects = approvedObjects(policy);
    if (!objects.length) return deny("No approved view is available to this agent on this connection.");
    let sql = request.sql;
    let templateParameters: string[] = [];
    const values: Record<string, string | number | null> = {};
    if (request.templateId) {
      const template = policy.mappingSetIds.flatMap((id) => {
        const mapping = approvedMapping(id);
        return mapping && mapping.connector_id === policy.connectorId
          ? mappingDefinitionSchema.parse(JSON.parse(mapping.definition_json)).templates : [];
      }).find(({ id }) => id === request.templateId);
      if (!template) return deny(`No approved query template ${request.templateId}.`, 404);
      sql = template.sql;
      templateParameters = template.parameters;
      for (const name of templateParameters) {
        const value = request.parameters?.[name];
        if (typeof value !== "string" && typeof value !== "number") return deny(`Give the template parameter ${name} as a string or a number.`, 400);
        values[name] = typeof value === "string" ? value.slice(0, 1000) : value;
      }
    }
    if (request.compiled) {
      sql = request.compiled.sql;
      templateParameters = Object.keys(request.compiled.parameters);
      Object.assign(values, request.compiled.parameters);
    }
    if (!sql) return deny("Send a SELECT statement or a template id.", 400);
    const bindings = rowFilterBindings(objects, principal);
    const exempt = "denied" in bindings ? new Set<string>() : bindings.exempt;
    const guarded = guardSqlQuery(sql, {
      objects: objects.map((object) => toApproved(object, exempt)),
      maxRows: Math.min(policy.maxRows, row.max_rows),
      parameters: [...templateParameters, ...rowFilterParameters(objects, exempt)],
    });
    if (!guarded.ok) return deny(guarded.reason, 400);
    if ("denied" in bindings) return deny(bindings.denied);
    Object.assign(values, bindings.values);
    return { query: {
      target, sql: guarded.sql, values, objects: guarded.objects, connectorId: policy.connectorId, traced,
      sqlHash: createHash("sha256").update(guarded.sql).digest("hex").slice(0, 16),
      limits: { maxRows: Math.min(policy.maxRows, row.max_rows), timeoutMs: Math.min(policy.timeoutMs, row.timeout_ms) },
    } };
  }
  const allowedDetail = (query: PreparedQuery, result: SqlQueryResult, ms: number) => ({
    connector: query.connectorId, objects: query.objects, sqlHash: query.sqlHash, rows: result.rows.length, truncated: result.truncated, ms, ...query.traced,
  });
  const failedDetail = (query: PreparedQuery, error: unknown) => ({ connector: query.connectorId, sqlHash: query.sqlHash, error: safeError(error), ...query.traced });

  return {
    listConnectors: () => platform.all<ConnectorRow>("SELECT * FROM sql_connectors WHERE workspace_id = ? ORDER BY name", ws).map(connectorView),
    connector: (id: string) => { const row = connectorRow(id); return row ? connectorView(row) : null; },
    /** The connector `sqlserver://<slug>` names, or null. */
    connectorBySlug: (slug: string) => { const row = slugRow(slug.toLowerCase()); return row ? connectorView(row) : null; },
    connectorUsage: (id: string): SqlConnectorUsage => usage(id),
    /** The Vault reference a connection holds now: never its password. */
    credentialRefOf: (id: string): string | null => connectorRow(id)?.credential_ref ?? null,
    /** Whether any connection holds this Vault reference now. */
    credentialHeld: (ref: string): boolean => Boolean(platform.get("SELECT 1 AS held FROM sql_connectors WHERE workspace_id = ? AND credential_ref = ?", ws, ref)),
    /**
     * The finance and restricted tiers a bot reaches (E2): its published configuration's, and those of every version
     * superseded after `sinceMs`, which a running turn or workflow may still have pinned (merge review 4). Read live.
     */
    botLockedTiers(botId: string, sinceMs?: number): DataTier[] {
      const rows = platform.all<{ status: string; config_json: string; published_at: number | null }>(
        "SELECT status, config_json, published_at FROM bot_config_versions WHERE workspace_id = ? AND bot_id = ? AND status IN ('published', 'superseded') ORDER BY version", ws, botId);
      const reached = rows.filter((row, index) => row.status === "published" || (sinceMs !== undefined && (rows[index + 1]?.published_at ?? Infinity) > sinceMs));
      const tiers = new Set(reached.flatMap(({ config_json }) => configConnectorIds(JSON.parse(config_json) as BotCapabilityConfig, approvedConnector))
        .map((id) => dataTierOf(connectorRow(id)?.tier)).filter((tier) => LOCKED_TIERS.has(tier)));
      return (["finance", "restricted"] as const).filter((tier) => tiers.has(tier));
    },
    /** The finance and restricted tiers a configuration reaches (E2), read live from each connector. */
    lockedTiersOf(config: BotCapabilityConfig): DataTier[] {
      const tiers = new Set(configConnectorIds(config, approvedConnector).map((id) => dataTierOf(connectorRow(id)?.tier)).filter((tier) => LOCKED_TIERS.has(tier)));
      return (["finance", "restricted"] as const).filter((tier) => tiers.has(tier));
    },
    /** `input` is V1's connector input, plus an optional `slug`: given, it must be free; omitted, a new connector gets one
     * from its name and an existing one keeps its own. `moved`: its password is the old connections file's, saved
     * already. */
    saveConnector(input: unknown, actor: Principal, id?: string, moved?: true): NamedSqlConnector {
      const parsed = connectorSaveInput.safeParse(input);
      if (!parsed.success) throw new PlatformError(400, "Check the host, port, database and user name.", parsed.error.issues.slice(0, 10).map(({ path, message }) => ({ path: path.join("."), message })));
      const value = parsed.data;
      if (!moved && value.password && onlySpacesAndQuotes(value.password)) {
        const { error, errorKey } = userError("serverError.vault.onlySpacesAndQuotes");
        throw Object.assign(new PlatformError(400, error, [{ path: "password", message: error }]), { errorKey });
      }
      const at = now();
      const existing = id ? connectorRow(id) : undefined;
      if (id && !existing) throw new PlatformError(404, "No such SQL connection.");
      const connectorId = id ?? `sc_${randomUUID().slice(0, 12)}`;
      const holder = value.slug ? slugRow(value.slug) : undefined;
      if (holder && holder.id !== connectorId) throw new PlatformError(409, `Another connection is already named ${value.slug}.`, [{ path: "slug", message: "taken" }]);
      const tier: DataTier = value.tier ?? dataTierOf(existing?.tier);
      // A tier that locks: every bot already published with this connection must sit in a department (E2).
      if (existing && LOCKED_TIERS.has(tier) && !LOCKED_TIERS.has(dataTierOf(existing.tier)) && publishedHolders(connectorId).some((botId) => deps.rules?.misplaced?.(botId))) {
        throw new PlatformError(409, "Finance and restricted data can be given only to a bot in a department, never to a clinic-wide bot or a Chief of Staff.", [{ path: "tier", message: "data_grant_department" }]);
      }
      // R6 holds across a tier change: raising a connection to finance or restricted is refused while one of its approved
      // mapping sets was approved by someone who proposed it (as it could have been while the connection was general).
      if (existing && LOCKED_TIERS.has(tier) && !LOCKED_TIERS.has(dataTierOf(existing.tier)) && deps.rules?.secondApprover?.() === true) {
        const selfApproved = platform.all<MappingRow>("SELECT * FROM sql_mapping_sets WHERE workspace_id = ? AND connector_id = ? AND status = 'approved'", ws, connectorId)
          .filter((row) => row.approved_by !== null && proposersOf(row.id, row.version).includes(row.approved_by));
        if (selfApproved.length) {
          audit.record({ actor, action: "sql.connector.save", targetKind: "sql_connector", targetId: connectorId, outcome: "denied", detail: { tier, reason: "self_approved_mapping_sets", mappingSets: selfApproved.map(({ id }) => id) } });
          throw new PlatformError(409, `${selfApproved.map(({ name }) => name).join(", ")} ${selfApproved.length === 1 ? "was" : "were"} approved by the admin who proposed ${selfApproved.length === 1 ? "it" : "them"}. Finance and restricted data needs a second admin's approval: have another admin approve a new version first, then change the tier.`,
            [{ path: "tier", message: "data_second_approver" }]);
        }
      }
      const slug = value.slug ?? existing?.slug ?? freeSlug(connectorSlug(value.name), connectorId);
      let credential = existing?.credential_ref ?? null;
      if (value.password) {
        const previous = credential;
        credential = deps.secrets.save(`SQL Server: ${value.name} (${connectorId})`, value.password, moved);
        if (previous && previous !== credential) deps.secrets.remove(previous);
      }
      if (existing) {
        platform.run(`UPDATE sql_connectors SET name = ?, host = ?, port = ?, database_name = ?, username = ?, credential_ref = ?, encrypt = ?,
          trust_server_certificate = ?, max_rows = ?, timeout_ms = ?, slug = ?, tier = ?, updated_at = ? WHERE workspace_id = ? AND id = ?`,
        value.name, value.host, value.port, value.database, value.username, credential, Number(value.encrypt), Number(value.trustServerCertificate),
        value.maxRows, value.timeoutMs, slug, tier, at, ws, connectorId);
      } else {
        platform.run(`INSERT INTO sql_connectors (id, workspace_id, name, host, port, database_name, username, credential_ref, encrypt, trust_server_certificate,
          max_rows, timeout_ms, created_by, created_at, updated_at, slug, tier) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        connectorId, ws, value.name, value.host, value.port, value.database, value.username, credential, Number(value.encrypt),
        Number(value.trustServerCertificate), value.maxRows, value.timeoutMs, principalLabel(actor), at, at, slug, tier);
      }
      // A connection now restricted keeps no value its earlier profiles or catalog proposals sampled (E-D3).
      if (tier === "restricted" && dataTierOf(existing?.tier) !== "restricted") stripSampledValues(connectorId);
      audit.record({ actor, action: "sql.connector.save", targetKind: "sql_connector", targetId: connectorId, outcome: "allowed",
        detail: { host: value.host, database: value.database, credentialChanged: Boolean(value.password), tier, ...(existing && dataTierOf(existing.tier) !== tier ? { tierFrom: dataTierOf(existing.tier) } : {}) } });
      return connectorView(connectorRow(connectorId)!);
    },
    /** Only a connection nothing refers to: mapping sets and schema snapshots hold it by key, and a bot's configuration by
     * id. Anything else is turned off instead, which every bot and agent sees at once. The Vault secret goes with it. */
    removeConnector(id: string, actor: Principal): void {
      const row = connectorRow(id);
      if (!row) throw new PlatformError(404, "No such SQL connection.");
      const used = usage(id);
      if (used.mappingSets || used.snapshots || used.bots.length) {
        const parts = [
          used.mappingSets ? `${used.mappingSets} mapping set${used.mappingSets === 1 ? "" : "s"}` : "",
          used.snapshots ? `${used.snapshots} schema snapshot${used.snapshots === 1 ? "" : "s"}` : "",
          used.bots.length ? `${used.bots.length} bot${used.bots.length === 1 ? "" : "s"}` : "",
        ].filter(Boolean);
        throw new PlatformError(409, `This connection is used by ${parts.join(", ")}, so it can't be removed. Turn it off instead: no agent can use it then.`, used);
      }
      platform.run("DELETE FROM sql_connectors WHERE workspace_id = ? AND id = ?", ws, id);
      if (row.credential_ref) deps.secrets.remove(row.credential_ref);
      audit.record({ actor, action: "sql.connector.remove", targetKind: "sql_connector", targetId: id, outcome: "allowed", detail: { host: row.host, database: row.database_name } });
    },
    setConnectorDisabled(id: string, disabled: boolean, actor: Principal) {
      const changed = platform.run("UPDATE sql_connectors SET disabled_at = ?, updated_at = ? WHERE workspace_id = ? AND id = ?", disabled ? now() : null, now(), ws, id);
      if (!Number(changed.changes)) throw new PlatformError(404, "No such SQL connection.");
      audit.record({ actor, action: disabled ? "sql.connector.disable" : "sql.connector.enable", targetKind: "sql_connector", targetId: id, outcome: "allowed" });
    },
    async test(id: string, actor: Principal) {
      const { row, connection: target } = connection(id);
      try {
        const result = await deps.driver.test(target, row.timeout_ms);
        audit.record({ actor, action: "sql.connector.test", targetKind: "sql_connector", targetId: id, outcome: "allowed" });
        return result;
      } catch (error) {
        audit.record({ actor, action: "sql.connector.test", targetKind: "sql_connector", targetId: id, outcome: "error", detail: { error: safeError(error) } });
        throw new PlatformError(502, `The connection test failed: ${safeError(error)}`);
      }
    },
    /** Metadata only: object and column names and types, never rows. */
    async discover(id: string, actor: Principal) {
      const { row, connection: target } = connection(id);
      try {
        const objects = await deps.driver.discover(target, row.timeout_ms);
        audit.record({ actor, action: "sql.connector.discover", targetKind: "sql_connector", targetId: id, outcome: "allowed", detail: { objects: objects.length } });
        return objects;
      } catch (error) {
        audit.record({ actor, action: "sql.connector.discover", targetKind: "sql_connector", targetId: id, outcome: "error", detail: { error: safeError(error) } });
        throw new PlatformError(502, `Schema discovery failed: ${safeError(error)}`);
      }
    },

    listMappingSets(options?: Raw): SqlMappingSet[] {
      return platform.all<{ id: string }>("SELECT DISTINCT id FROM sql_mapping_sets WHERE workspace_id = ? ORDER BY id", ws)
        .map(({ id }) => mappingView(latestMapping(id)!, options));
    },
    mappingSet: (id: string, options?: Raw) => { const row = latestMapping(id); return row ? mappingView(row, options) : null; },
    approvedMappingSet: (id: string, options?: Raw) => { const row = approvedMapping(id); return row ? mappingView(row, options) : null; },
    /** S34-1: whether any of these approved mapping sets shows a view's rows by department or clinic role. */
    showsRowsByPerson: (ids: readonly string[]) => ids.some((id) => {
      const row = approvedMapping(id);
      return row !== undefined && mappingDefinitionSchema.parse(JSON.parse(row.definition_json)).objects
        .some(({ rowFilter }) => rowFilter?.source === "department" || rowFilter?.source === "clinic_role");
    }),
    /** A change to an approved set opens a new draft version; approval is a separate, recorded step. */
    saveMappingSet(input: unknown, actor: Principal, id?: string): SqlMappingSet {
      const parsed = mappingSetInput.safeParse(input);
      if (!parsed.success) throw new PlatformError(400, "Check the mapping set: each object needs a schema.object name and at least one column.", parsed.error.issues.slice(0, 10).map(({ path, message }) => ({ path: path.join("."), message })));
      if (!connectorRow(parsed.data.connectorId)) throw new PlatformError(400, "Choose an existing SQL connection.");
      const definition = parsed.data.definition;
      const semantic = validateSemantics(definition).filter(({ level }) => level === "error");
      if (semantic.length) throw new PlatformError(400, "The catalog has errors: fix them before saving.", semantic);
      const shared = sharedParameter(definition.objects);
      if (shared) throw new PlatformError(400, shared);
      for (const template of definition.templates) {
        const check = guardSqlQuery(template.sql, { objects: definition.objects.map((object) => toApproved(object)), maxRows: 5000, parameters: [...template.parameters, ...rowFilterParameters(definition.objects)] });
        if (!check.ok) throw new PlatformError(400, `Template ${template.id}: ${check.reason}`);
      }
      const at = now();
      const latest = id ? latestMapping(id) : undefined;
      if (id && !latest) throw new PlatformError(404, "No such mapping set.");
      const audience = liveAudience(parsed.data.audience, latest ? JSON.parse(latest.audience_json) as Audience : null, deps.teams());
      const setId = id ?? `ms_${randomUUID().slice(0, 12)}`;
      const hash = hashDefinition(definition);
      if (latest?.status === "draft") {
        platform.run("UPDATE sql_mapping_sets SET connector_id = ?, name = ?, definition_json = ?, schema_hash = ?, audience_json = ? WHERE workspace_id = :ws AND id = ? AND version = ?",
          parsed.data.connectorId, parsed.data.name, JSON.stringify(definition), hash, JSON.stringify(audience), setId, latest.version);
      } else {
        const version = (latest?.version ?? 0) + 1;
        platform.run(`INSERT INTO sql_mapping_sets (id, version, workspace_id, connector_id, name, status, definition_json, schema_hash, audience_json, created_by, created_at)
          VALUES (?, ?, ?, ?, ?, 'draft', ?, ?, ?, ?, ?)`, setId, version, ws, parsed.data.connectorId, parsed.data.name, JSON.stringify(definition), hash,
        JSON.stringify(audience), principalLabel(actor), at);
      }
      const saved = latestMapping(setId)!;
      logApproval(setId, saved.version, "draft", actor, "");
      audit.record({ actor, action: "sql.mapping.save", targetKind: "sql_mapping_set", targetId: setId, outcome: "allowed", detail: { version: saved.version, objects: definition.objects.length } });
      return mappingView(saved);
    },
    /**
     * R6: a mapping set over a finance or restricted connection is approved by someone other than whoever proposed this
     * version (each person who saved it as a draft, or `proposers` when the server publishes on someone's behalf) while
     * the clinic has two or more active admins; with one admin, the single approval is audited as such.
     */
    approveMappingSet(id: string, actor: Principal, note = "", options: { proposers?: readonly string[] } = {}): SqlMappingSet {
      const latest = latestMapping(id);
      if (!latest || latest.status !== "draft") throw new PlatformError(409, "Only a draft mapping set can be approved.");
      const tier = dataTierOf(connectorRow(latest.connector_id)?.tier);
      const guarded = LOCKED_TIERS.has(tier);
      const secondApprover = guarded && deps.rules?.secondApprover?.() === true;
      if (secondApprover) {
        const proposers = options.proposers ?? proposersOf(id, latest.version);
        if (proposers.includes(principalLabel(actor))) {
          audit.record({ actor, action: "sql.mapping.approve", targetKind: "sql_mapping_set", targetId: id, outcome: "denied", detail: { version: latest.version, tier, reason: "proposer" } });
          throw new PlatformError(409, "This mapping set reads finance or restricted data, so another admin must approve it: you proposed this version.", [{ path: "approver", message: "data_second_approver" }]);
        }
      }
      platform.transaction(() => {
        platform.run("UPDATE sql_mapping_sets SET status = 'retired' WHERE workspace_id = ? AND id = ? AND status = 'approved'", ws, id);
        platform.run("UPDATE sql_mapping_sets SET status = 'approved', approved_by = ?, approved_at = ? WHERE workspace_id = :ws AND id = ? AND version = ?", principalLabel(actor), now(), id, latest.version);
        logApproval(id, latest.version, "approve", actor, note);
      });
      audit.record({ actor, action: "sql.mapping.approve", targetKind: "sql_mapping_set", targetId: id, outcome: "allowed", detail: { version: latest.version, hash: latest.schema_hash,
        ...(guarded ? { tier, approval: secondApprover ? "second_admin" : "single_admin" } : {}) } });
      return mappingView(latestMapping(id)!);
    },
    retireMappingSet(id: string, actor: Principal, note = "") {
      const approved = approvedMapping(id);
      if (!approved) throw new PlatformError(409, "This mapping set has no approved version.");
      platform.transaction(() => {
        platform.run("UPDATE sql_mapping_sets SET status = 'retired' WHERE workspace_id = :ws AND id = ? AND version = ?", id, approved.version);
        logApproval(id, approved.version, "retire", actor, note);
      });
      audit.record({ actor, action: "sql.mapping.retire", targetKind: "sql_mapping_set", targetId: id, outcome: "allowed", detail: { version: approved.version } });
    },
    approvedObjects,
    /** Approved schema knowledge for a bot: no rows, no credentials. */
    schemaFor(mappingSetIds: readonly string[]) {
      return mappingSetIds.flatMap((id) => {
        const row = approvedMapping(id);
        if (!row) return [];
        const definition = readDefinition(mappingDefinitionSchema.parse(JSON.parse(row.definition_json)));
        return [{ id, name: row.name, version: row.version, connectorId: row.connector_id, ...definition }];
      });
    },
    /** Every check of a connection, including access to each view its approved mapping sets name. */
    async checkConnection(id: string, actor: Principal) {
      const { row, connection: target } = connection(id);
      if (!deps.driver.validate) throw new PlatformError(501, "This SQL driver cannot run connection checks.");
      const checks = await deps.driver.validate(target, row.timeout_ms, approvedNamesOn(id));
      audit.record({ actor, action: "sql.connector.check", targetKind: "sql_connector", targetId: id, outcome: checks.some(({ status }) => status === "fail") ? "error" : "allowed",
        detail: checkDetail(checks) });
      return checks;
    },
    /** `test`, `discover` or `checkConnection` writing nothing: the driver's answer or the route's error, and the audit
     * row's action, outcome and detail each writes. The connection is read again here, its password never shown. */
    async checkOnly(id: string, op: "test" | "discover" | "validate"): Promise<ConnectorCheck> {
      let opened: ReturnType<typeof connection>;
      try { opened = connection(id); } catch (error) { if (error instanceof PlatformError) return { ok: false, status: error.status, error: error.message }; throw error; }
      const { row, connection: target } = opened;
      if (op === "validate") {
        if (!deps.driver.validate) return { ok: false, status: 501, error: "This SQL driver cannot run connection checks." };
        const checks = await deps.driver.validate(target, row.timeout_ms, approvedNamesOn(id));
        return { ok: true, value: checks, audit: { action: "sql.connector.check", outcome: checks.some(({ status }) => status === "fail") ? "error" : "allowed", detail: checkDetail(checks) } };
      }
      const action = op === "test" ? "sql.connector.test" : "sql.connector.discover";
      try {
        if (op === "test") return { ok: true, value: await deps.driver.test(target, row.timeout_ms), audit: { action, outcome: "allowed", detail: {} } };
        const objects = await deps.driver.discover(target, row.timeout_ms);
        return { ok: true, value: objects, audit: { action, outcome: "allowed", detail: { objects: objects.length } } };
      } catch (error) {
        return { ok: false, status: 502, error: `${op === "test" ? "The connection test failed" : "Schema discovery failed"}: ${safeError(error)}`, audit: { action, outcome: "error", detail: { error: safeError(error) } } };
      }
    },
    /** Trusted, server-generated SQL (profiling) on the connection's read-only login: never model or request text. */
    async readTrusted(id: string, sql: string, parameters: Record<string, string | number>, limits: { maxRows: number; timeoutMs: number }) {
      const { row, connection: target } = connection(id);
      return deps.driver.query(target, sql, parameters, { maxRows: Math.min(limits.maxRows, row.max_rows), timeoutMs: Math.min(limits.timeoutMs, row.timeout_ms) });
    },
    /**
     * A governed copy for a `sqlserver://` load: each named object must be approved for `policy` (re-read live), only its
     * approved columns are selected, its row filter is bound to `principal`, and at most min(policy, connection) rows
     * are kept. Each statement is built here and fenced by the guard like a model's query, then read in the driver's
     * rolled-back read-only transaction. Audited as `sql.snapshot`, with counts and a hash, never rows.
     */
    async copyApproved(principal: Principal, botId: string, policy: SqlPolicy, objectNames: readonly string[],
      write: (copy: ApprovedCopy) => Promise<void> | void, options: { signal?: AbortSignal; snapshotMaxRows?: number } = {}): Promise<{ maxRows: number }> {
      const started = now();
      const record = (outcome: "allowed" | "denied" | "error", detail: Record<string, unknown>) =>
        audit.record({ actor: principal, action: "sql.snapshot", targetKind: "bot", targetId: botId, outcome, detail: { connector: policy.connectorId, ...detail } });
      const deny = (reason: string, status = 403): never => { record("denied", { reason }); throw new PlatformError(status, reason); };
      const { row, connection: target } = (() => {
        try { return connection(policy.connectorId); } catch (error) { return deny(error instanceof Error ? error.message : "This SQL connection is not available."); }
      })();
      const approved = new Map(approvedObjects(policy).map((object) => [sqlObjectKey(object.name), object]));
      if (!approved.size) deny("No approved view is available to this agent on this connection.");
      const chosen = [...new Map(objectNames.map((name) => {
        const object = approved.get(sqlObjectKey(name)) ?? deny(`${name} is not an approved view for this agent.`);
        return [sqlObjectKey(object.name), object] as const;
      })).values()];
      // A clinic server's copy has its own cap (SNAPSHOT_MAX_ROWS), audited per object; live queries keep the connection's.
      const maxRows = options.snapshotMaxRows !== undefined ? Math.max(1, Math.floor(options.snapshotMaxRows)) : Math.min(policy.maxRows, row.max_rows);
      const timeoutMs = Math.min(policy.timeoutMs, row.timeout_ms);
      const bindings = rowFilterBindings(chosen, principal);
      const { values, exempt } = "denied" in bindings ? deny(bindings.denied) : bindings;
      const types = new Map<string, ApprovedColumn>();
      if (chosen.length) {
        try {
          const metadata = await deps.driver.query(target, `SELECT OBJECT_SCHEMA_NAME(c.object_id), OBJECT_NAME(c.object_id), c.name, TYPE_NAME(c.system_type_id), c.precision, c.scale
            FROM sys.columns c WHERE c.object_id IN (${chosen.map((_, index) => `OBJECT_ID(@o${index})`).join(", ")}) ORDER BY c.object_id, c.column_id`,
          Object.fromEntries(chosen.map((object, index) => [`o${index}`, quotedObject(object.name)])), { maxRows: METADATA_ROWS, timeoutMs });
          for (const [schema, table, name, type, precision, scale] of metadata.rows as Array<Array<string | number | null>>) {
            types.set(`${String(schema)}.${String(table)}|${String(name)}`.toLowerCase(), {
              name: String(name), type: String(type ?? "nvarchar"), precision: precision === null ? null : Number(precision), scale: scale === null ? null : Number(scale),
            });
          }
        } catch (error) {
          record("error", { error: safeError(error) });
          throw new PlatformError(502, `Reading the columns failed: ${safeError(error)}`);
        }
      }
      for (const object of chosen) {
        options.signal?.throwIfAborted();
        const key = sqlObjectKey(object.name);
        const columns = [...new Map(object.columns.map(({ name }) => [unbracket(name).toLowerCase(), unbracket(name)])).values()];
        const parameters = rowFilterParameters([object], exempt);
        // TOP one past the cap, so a cut table says so; the driver keeps only `maxRows`.
        const guarded = guardSqlQuery(`SELECT TOP (${maxRows + 1}) ${columns.map(bracket).join(", ")} FROM ${quotedObject(object.name)}`,
          { objects: [toApproved(object, exempt)], maxRows: maxRows + 1, parameters });
        if (!guarded.ok) return deny(`${object.name}: ${guarded.reason}`, 400);
        const sqlHash = createHash("sha256").update(guarded.sql).digest("hex").slice(0, 16);
        const begun = now();
        let result: SqlQueryResult;
        try {
          result = await deps.driver.query(target, guarded.sql, Object.fromEntries(parameters.map((name) => [name, values[name] ?? null])), { maxRows, timeoutMs });
        } catch (error) {
          record("error", { object: key, sqlHash, error: safeError(error) });
          throw new PlatformError(502, `Reading ${object.name} failed: ${safeError(error)}`);
        }
        record("allowed", { object: key, sqlHash, rows: result.rows.length, truncated: result.truncated, ms: now() - begun, ...(options.snapshotMaxRows !== undefined ? { cap: maxRows } : {}) });
        const declared = new Map(object.columns.map((column) => [unbracket(column.name).toLowerCase(), column.type]));
        await write({
          object: object.name, rows: result.rows, truncated: result.truncated,
          columns: result.columns.map((name) => ({ ...(types.get(`${key}|${name.toLowerCase()}`) ?? { type: declared.get(name.toLowerCase()) ?? "nvarchar", precision: null, scale: null }), name })),
        });
      }
      if (!chosen.length) record("allowed", { objects: 0, ms: now() - started });
      return { maxRows };
    },
    /** Whether a compiled statement would pass the guard for this policy, without running it: the same check `run` makes
     * again before anything reaches SQL Server. */
    checkCompiled(policy: SqlPolicy, compiled: { sql: string; parameters: Record<string, string | number> }): { ok: true; objects: string[]; columns: string[] } | { ok: false; reason: string } {
      const row = connectorRow(policy.connectorId);
      if (!row || row.disabled_at !== null) return { ok: false, reason: "This SQL connection is not available." };
      const objects = approvedObjects(policy);
      if (!objects.length) return { ok: false, reason: "No approved view is available to this agent on this connection." };
      const guarded = guardSqlQuery(compiled.sql, { objects: objects.map((object) => toApproved(object)), maxRows: Math.min(policy.maxRows, row.max_rows), parameters: [...Object.keys(compiled.parameters), ...rowFilterParameters(objects)] });
      return guarded.ok ? { ok: true, objects: guarded.objects, columns: guarded.columns } : { ok: false, reason: guarded.reason };
    },
    async run(principal: Principal, botId: string, policy: SqlPolicy, request: SqlRunRequest) {
      const started = now();
      const prepared = prepareQuery(principal, policy, request);
      const record = (outcome: "allowed" | "denied" | "error", detail: Record<string, unknown>) =>
        audit.record({ actor: principal, action: "sql.query", targetKind: "bot", targetId: botId, outcome, detail });
      if ("denied" in prepared) {
        record("denied", prepared.detail);
        throw new PlatformError(prepared.denied.status, prepared.denied.reason);
      }
      const { query } = prepared;
      try {
        const result = await deps.driver.query(query.target, query.sql, query.values, query.limits);
        const auditId = record("allowed", allowedDetail(query, result, now() - started));
        return { ...result, sql: query.sql, objects: query.objects, auditId, executedAt: started };
      } catch (error) {
        record("error", failedDetail(query, error));
        throw new PlatformError(502, `The query failed: ${safeError(error)}`);
      }
    },
    /** What `run` does, writing nothing: the same checks, the same statement sent, and the outcome and detail of the
     * `sql.query` audit row `run` would write, for the store's writer to write. */
    async execute(principal: Principal, policy: SqlPolicy, request: SqlRunRequest): Promise<SqlExecution> {
      const started = now();
      const prepared = prepareQuery(principal, policy, request);
      if ("denied" in prepared) return { outcome: "denied", status: prepared.denied.status, reason: prepared.denied.reason, detail: prepared.detail };
      const { query } = prepared;
      try {
        const result = await deps.driver.query(query.target, query.sql, query.values, query.limits);
        return { outcome: "allowed", result, sql: query.sql, objects: query.objects, executedAt: started, detail: allowedDetail(query, result, now() - started) };
      } catch (error) {
        return { outcome: "error", status: 502, reason: `The query failed: ${safeError(error)}`, detail: failedDetail(query, error) };
      }
    },
  };
}

const filterParameter = (name: string) => `rf_${sqlObjectKey(name).replace(/[^a-z0-9]/gu, "_")}`.slice(0, 60);

const unbracket = (part: string) => part.trim().replace(/^\[(.*)\]$/u, "$1").replace(/\]\]/gu, "]");
const bracket = (part: string) => `[${part.replace(/\]/gu, "]]")}]`;
/** `schema.object` (a bare name is in dbo, as the guard reads it) as `[schema].[object]`, its case kept. */
function quotedObject(name: string): string {
  const parts = name.split(".").map(unbracket);
  return (parts.length === 1 ? ["dbo", parts[0]!] : parts).map(bracket).join(".");
}

type MappedObject = SqlMappingDefinition["objects"][number];

/** An object's row-filter parameters: one, or for a filter by department or clinic role one per distinct value it maps
 * (SPEC-P34 P4 §3.2 R3), whatever the person asking holds, so a statement's shape never says what they hold. */
function fenceParameters({ name, rowFilter }: MappedObject): string[] {
  if (!rowFilter) return [];
  if (rowFilter.source !== "department" && rowFilter.source !== "clinic_role") return [filterParameter(name)];
  const count = new Set(Object.values(rowFilter.values).flat()).size;
  return Array.from({ length: count }, (_, index) => `${filterParameter(name).slice(0, 56)}_${index}`);
}

/** Two objects whose fences take the same parameter name (filterParameter folds and cuts names), in words, or null: one
 * would be bound with the other's values. */
function sharedParameter(objects: readonly MappedObject[]): string | null {
  const owner = new Map<string, string>();
  for (const object of objects) {
    for (const parameter of fenceParameters(object)) {
      const other = owner.get(parameter);
      if (other !== undefined && sqlObjectKey(other) !== sqlObjectKey(object.name)) return `${other} and ${object.name} would share the row filter parameter ${parameter}, so they cannot be fenced together.`;
      owner.set(parameter, object.name);
    }
  }
  return null;
}

/** The row-filter parameters of these objects, an exempt one's left out (`exempt`: sqlObjectKey names). */
function rowFilterParameters(objects: readonly MappedObject[], exempt: ReadonlySet<string> = new Set()) {
  return objects.flatMap((object) => exempt.has(sqlObjectKey(object.name)) ? [] : fenceParameters(object));
}

function toApproved(object: MappedObject, exempt: ReadonlySet<string> = new Set()): ApprovedSqlObject {
  const filter = exempt.has(sqlObjectKey(object.name)) ? undefined : object.rowFilter;
  const parameters = fenceParameters(object);
  return {
    name: object.name, columns: object.columns.map(({ name }) => name),
    ...(filter ? { rowFilter: filter.source === "workspace" || filter.source === "person_email" ? { column: filter.column, parameter: parameters[0]! } : { column: filter.column, parameters } } : {}),
  };
}

/** Driver errors name the server's reason; never the password, the connection string or row values. */
export function safeError(error: unknown): string {
  // Masked before it is cut: it is written to the audit log and read by a bot's model.
  const text = scrubHeldSecrets(error instanceof Error ? error.message : String(error));
  return text.replace(/password\s*=\s*[^;\s]+/giu, "password=***").slice(0, 300);
}
