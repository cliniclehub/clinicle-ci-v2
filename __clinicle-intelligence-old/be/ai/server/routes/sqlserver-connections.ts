import { z } from "zod";

import type { ConnectionCheck, DiscoveredObject } from "../../shared/agent-platform.ts";
import { DATA_TIERS, type DataTier } from "../../shared/clinic-data.ts";
import { PlatformError, type Principal } from "../agent-platform/principal.ts";
import type { NamedSqlConnector, SqlConnectors } from "../agent-platform/sql-connectors.ts";
import { SQLSERVER_DEFAULTS, SQLSERVER_LIMITS, SQLSERVER_NAME, sqlServerLogin, type SqlServerMigration } from "../data/sqlserver.ts";
import { allows, ownerOrAdmin, type RequestAuth } from "../request-auth.ts";
import { userError, userErrorFields } from "../user-errors.ts";
import { PASS, type RouteHandler } from "./table.ts";

const BASE = "/api/sqlserver-connections";
const ONE = /^\/api\/sqlserver-connections\/([^/]+)(?:\/(checks|schema|disable|enable))?$/;
/** Objects "Read the schema" returns to the screen; the count says how many more there are. */
export const SCHEMA_OBJECTS_SHOWN = 200;

/** One saved connection as Settings → Databases shows it: V1's connector, by the name agents use. Never a password. */
export interface DatabaseConnectionView {
  id: string;
  /** The name agents load: `sqlserver://<name>`. */
  name: string;
  /** V1's free-text name, shown in Settings → Bot Builder. */
  displayName: string;
  server: string;
  port: number;
  database: string;
  user: string;
  hasPassword: boolean;
  encrypt: boolean;
  trustServerCertificate: boolean;
  maxRows: number;
  timeoutSeconds: number;
  disabled: boolean;
  /** Clinic data tier (merge E2): finance and restricted lock every bot using this connection to its department. */
  tier: DataTier;
  /** Mapping sets, schema snapshots and bots that refer to it: then it can be turned off, not removed. */
  usedBy: { mappingSets: number; snapshots: number; bots: number };
}

const base = {
  displayName: z.string().trim().max(100).optional(),
  server: z.string().trim().min(1).max(253),
  port: z.number().int().min(1).max(65_535).optional(),
  database: z.string().trim().min(1).max(128),
  user: z.string().trim().min(1).max(128),
  /** Omitted, or empty, when editing: the saved password stays. Required for a new connection. */
  password: z.string().max(512).optional(),
  encrypt: z.boolean().optional(),
  trustServerCertificate: z.boolean().optional(),
  maxRows: z.number().int().min(SQLSERVER_LIMITS.maxRows.min).max(SQLSERVER_LIMITS.maxRows.max).optional(),
  timeoutSeconds: z.number().int().min(SQLSERVER_LIMITS.timeoutMs.min / 1000).max(SQLSERVER_LIMITS.timeoutMs.max / 1000).optional(),
  /** Omitted when editing: the saved tier stays. A new connection is general. */
  tier: z.enum(DATA_TIERS).optional(),
};
const createSchema = z.object({ name: z.string().trim().toLowerCase().regex(SQLSERVER_NAME), ...base }).strict();
const updateSchema = z.object({ name: z.string().trim().toLowerCase().regex(SQLSERVER_NAME).optional(), ...base }).strict();

const FIELD_ERRORS: Record<string, string> = {
  name: "Name it with 1-48 lowercase letters, digits, - or _.",
  server: "Use a host name or IP address, without a login or a port.",
  host: "Use a host name or IP address, without a login or a port.",
  maxRows: `The row limit is a number from ${SQLSERVER_LIMITS.maxRows.min} to ${SQLSERVER_LIMITS.maxRows.max}.`,
  tier: "Choose general, finance or restricted.",
  timeoutSeconds: `The timeout is ${SQLSERVER_LIMITS.timeoutMs.min / 1000} to ${SQLSERVER_LIMITS.timeoutMs.max / 1000} seconds.`,
};
/** V1's field names back to this screen's. */
const FIELD_OF: Record<string, string> = { host: "server", username: "user", timeoutMs: "timeoutSeconds", name: "displayName", slug: "name" };

function view(connector: NamedSqlConnector, used: { mappingSets: number; snapshots: number; bots: string[] }): DatabaseConnectionView {
  return {
    id: connector.id, name: connector.slug, displayName: connector.name, server: connector.host, port: connector.port, database: connector.database,
    user: connector.username, hasPassword: connector.hasCredential, encrypt: connector.encrypt, trustServerCertificate: connector.trustServerCertificate,
    maxRows: connector.maxRows, timeoutSeconds: Math.round(connector.timeoutMs / 1000), disabled: connector.disabled, tier: connector.tier,
    usedBy: { mappingSets: used.mappingSets, snapshots: used.snapshots, bots: used.bots.length },
  };
}

/**
 * Settings → Databases: the one list of SQL Server and Azure SQL connections, kept in the agent platform's connector
 * registry so Settings → Bot Builder and `sqlserver://NAME` loads use the same rows. The owner or an admin only. A
 * password goes in once, into the Vault, and never comes back out: every answer is the connection without it.
 */
export interface SqlServerConnectionRouteDeps {
  registry: Pick<SqlConnectors, "listConnectors" | "connector" | "connectorBySlug" | "connectorUsage" | "saveConnector" | "setConnectorDisabled" | "removeConnector" | "checkConnection" | "discover">;
  principalOf: (auth: RequestAuth) => Principal;
  /** The one-time move of the old connections file, for a note when some of it could not move. */
  migration?: () => SqlServerMigration | null;
}

export function createSqlServerConnectionRoutes(deps: SqlServerConnectionRouteDeps): RouteHandler {
  const { registry } = deps;
  const answer = (connector: NamedSqlConnector) => view(connector, registry.connectorUsage(connector.id));
  return async ({ req, res, path, method, auth, json, readBody }) => {
    const one = ONE.exec(path);
    if (path !== BASE && !one) return PASS;
    if (typeof res.setHeader === "function") res.setHeader("cache-control", "private, no-store");
    if (!allows(auth, "data-sources.view", undefined, () => ownerOrAdmin(auth))) return json(res, 403, { error: "Only an admin can see or change database connections." });
    const actor = deps.principalOf(auth);
    if (auth.kind === "session" && !actor.admin) return json(res, 403, { error: "Only an admin can see or change database connections." });
    const refused = (error: unknown) => {
      if (!(error instanceof PlatformError)) throw error;
      const issues = Array.isArray(error.issues) ? error.issues as Array<{ path?: string; message?: string }> : [];
      // A tier that would lock a bot outside a department: the app's own words (E2).
      if (issues[0]?.message === "data_grant_department") return json(res, error.status, { ...userError("serverError.data.grantNeedsDepartment"), code: "data_grant_department", field: "tier" });
      if (issues[0]?.message === "data_second_approver") return json(res, error.status, { error: error.message, code: "data_second_approver", field: "tier" });
      const field = issues[0]?.path ? FIELD_OF[issues[0].path] ?? issues[0].path : undefined;
      return json(res, error.status, { error: field && FIELD_ERRORS[field] ? FIELD_ERRORS[field] : error.message, ...userErrorFields(error), ...(field ? { field } : {}) });
    };
    const badInput = (issues: ReadonlyArray<{ path: PropertyKey[] }>) => {
      const field = String(issues[0]?.path[0] ?? "connection");
      return json(res, 400, { error: FIELD_ERRORS[field] ?? `Check the ${field} field.`, field });
    };

    if (path === BASE) {
      if (method === "GET") {
        const failed = deps.migration?.()?.failed ?? [];
        return json(res, 200, {
          connections: registry.listConnectors().map(answer).sort((a, b) => a.name.localeCompare(b.name)),
          ...(failed.length ? { notMigrated: failed.map(({ name }) => name) } : {}),
        });
      }
      if (method !== "POST") return json(res, 405, { error: "Use GET or POST." });
      const input = createSchema.safeParse(await readBody(req) ?? {});
      if (!input.success) return badInput(input.error.issues);
      if (registry.connectorBySlug(input.data.name)) return json(res, 409, { error: `A connection named ${input.data.name} already exists. Edit it instead.`, field: "name" });
      if (!input.data.password) return json(res, 400, { error: "Enter the password for this login.", field: "password" });
      try {
        return json(res, 201, { connection: answer(registry.saveConnector(toConnectorInput(input.data, null), actor)) });
      } catch (error) {
        return refused(error);
      }
    }

    let name: string;
    // A % that begins no escape throws: such a name is one nothing has.
    try { name = decodeURIComponent(one![1]!).toLowerCase(); } catch { return json(res, 404, { error: "No connection named that." }); }
    const verb = one![2];
    const connector = SQLSERVER_NAME.test(name) ? registry.connectorBySlug(name) : null;
    if (!connector) return json(res, 404, { error: `No connection named ${name}.` });
    try {
      if (!verb) {
        if (method === "PUT") {
          const input = updateSchema.safeParse(await readBody(req) ?? {});
          if (!input.success) return badInput(input.error.issues);
          return json(res, 200, { connection: answer(registry.saveConnector(toConnectorInput(input.data, connector), actor, connector.id)) });
        }
        if (method === "DELETE") {
          registry.removeConnector(connector.id, actor);
          return json(res, 200, { removed: name });
        }
        return json(res, 405, { error: "Use PUT or DELETE." });
      }
      if (method !== "POST") return json(res, 405, { error: "Use POST." });
      if (verb === "disable" || verb === "enable") {
        registry.setConnectorDisabled(connector.id, verb === "disable", actor);
        return json(res, 200, { connection: answer(registry.connector(connector.id)!) });
      }
      if (connector.disabled) return json(res, 409, { error: "This connection is turned off. Turn it on to test it or read its schema." });
      if (verb === "checks") {
        // V1's eight checks, each in a read-only session; a failed one is an answer, not an error.
        const checks: ConnectionCheck[] = await registry.checkConnection(connector.id, actor);
        return json(res, 200, { ok: !checks.some(({ status }) => status === "fail"), checks });
      }
      let objects: DiscoveredObject[];
      try {
        objects = await registry.discover(connector.id, actor);
      } catch (error) {
        // The server's own words (login failed, firewall, timeout); a saved password is never in them.
        if (error instanceof PlatformError && error.status === 502) return json(res, 200, { ok: false, error: error.message });
        throw error;
      }
      return json(res, 200, {
        ok: true, total: objects.length, views: objects.filter(({ type }) => type === "view").length,
        objects: objects.slice(0, SCHEMA_OBJECTS_SHOWN).map(({ name: object, type, columns }) => ({ name: object, type, columns: columns.map(({ name: column, type: kind }) => ({ name: column, type: kind })) })),
      });
    } catch (error) {
      return refused(error);
    }
  };
}

/** A body of this screen as V1's connector input, read as POST (`existing` null) or PUT reads it; null when it would
 * refuse it. What a password kept for the Python app is bound to (host/agent-platform-host.ts). */
export function databaseConnectorInput(body: unknown, existing: NamedSqlConnector | null): ReturnType<typeof toConnectorInput> | null {
  const input = (existing ? updateSchema : createSchema).safeParse(body ?? {});
  return input.success ? toConnectorInput(input.data, existing) : null;
}

/** This screen's fields as V1's connector input; an edit keeps whatever it leaves out. */
function toConnectorInput(input: z.infer<typeof updateSchema>, existing: NamedSqlConnector | null) {
  const slug = input.name ?? existing!.slug;
  return {
    slug,
    name: input.displayName || (existing && existing.name !== existing.slug ? existing.name : slug),
    host: input.server, port: input.port ?? existing?.port ?? SQLSERVER_DEFAULTS.port, database: input.database,
    username: sqlServerLogin(input.server, input.user),
    ...(input.password ? { password: input.password } : {}),
    encrypt: input.encrypt ?? existing?.encrypt ?? true,
    trustServerCertificate: input.trustServerCertificate ?? existing?.trustServerCertificate ?? false,
    maxRows: input.maxRows ?? existing?.maxRows ?? SQLSERVER_DEFAULTS.maxRows,
    timeoutMs: input.timeoutSeconds !== undefined ? input.timeoutSeconds * 1000 : existing?.timeoutMs ?? SQLSERVER_DEFAULTS.timeoutMs,
    tier: input.tier ?? existing?.tier ?? "general",
  };
}
