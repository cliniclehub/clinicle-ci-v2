import type { ChartCompiler, ChartRenderer, DataEngine, VegaLiteValidator } from "./types.ts";
import { dataEngine as engine } from "./engine.ts";
import { compileChart as compile } from "./chart-compiler.ts";
import type { AgentPlatform } from "../agent-platform/platform.ts";
import type { Principal } from "../agent-platform/principal.ts";
import { createSqlSnapshotGate } from "../agent-platform/sql-snapshot-gate.ts";
import {
  createSqlServerSource, migrateLegacySqlServerConnections, migrateLegacySqlServerConnectionsThrough, type GovernedSqlServer, type SqlServerConnectorWrites,
  type SqlServerMigration, type SqlServerTurn,
} from "./sqlserver.ts";

export const dataEngine: DataEngine = engine;
export const compileChart: ChartCompiler = compile;
// Vega, Vega-Lite and its JSON schema load at the first chart, not with the server.
export const validateVegaLite: VegaLiteValidator = async (spec) => (await import("./vega-lite-validator.ts")).validateVegaLite(spec);
export const chartRenderer: ChartRenderer = {
  svg: async (...args) => (await import("./render.ts")).chartRenderer.svg(...args),
  png: async (...args) => (await import("./render.ts")).chartRenderer.png(...args),
};

export interface SqlServerData extends GovernedSqlServer {
  /** What the one-time move of the old connections file did at start; null when there was none. */
  migration: SqlServerMigration | null;
}

export interface SqlServerDataOptions {
  dataDir: string;
  platform: Pick<AgentPlatform, "sql" | "registry" | "authorizer" | "audit" | "workspaceId"> & Partial<Pick<AgentPlatform, "writer">>;
  /** The person a turn acts for: host/agent-platform-host.ts `turnPrincipal`. */
  turnPrincipal: (turn: SqlServerTurn) => Principal;
  /** sql-snapshot-gate.ts `roleData` (SPEC-P34 S34-1). */
  roleData?: Parameters<typeof createSqlSnapshotGate>[0]["roleData"];
  log?: (line: string) => void;
  /** While the Python app writes the store: how the old file's connections are saved (the move then finishes once the
   * app is ready, and `migration` says what it did from then on). */
  writes?: SqlServerConnectorWrites | null;
}

/**
 * SQL Server for Data: the agent platform's connector registry, behind the platform's authorizer. At start it moves any
 * pre-Vault `sqlserver-connections.json` into the registry (passwords into the Vault) and renames it `.migrated`.
 * The driver (tedious) loads at the first query, not with the server.
 */
export function sqlServerSourceFor(options: SqlServerDataOptions): SqlServerData {
  const { platform } = options;
  const actor: Principal = { workspaceId: platform.workspaceId, kind: "system", id: "system:sqlserver-migration", email: null, admin: true };
  const told = (migration: SqlServerMigration | null) => {
    if (!migration || !options.log) return;
    if (migration.migrated.length) options.log(`SQL Server: moved ${migration.migrated.join(", ")} into Settings → Databases; passwords are in the Vault now.`);
    if (migration.renamedTo) options.log(`SQL Server: the old connections file is ${migration.renamedTo}. It still holds the old passwords: delete it once the connections work.`);
    for (const { name, reason } of migration.failed) options.log(`SQL Server: could not move ${name} from the old connections file: ${reason}`);
  };
  const here = (platform.writer ?? "here") === "here";
  const moved = here ? migrateLegacySqlServerConnections({ dataDir: options.dataDir, registry: platform.sql, actor }) : null;
  told(moved);
  const gate = createSqlSnapshotGate({ registry: platform.registry, authorizer: platform.authorizer, audit: platform.audit, principal: options.turnPrincipal,
    ...(options.roleData ? { roleData: options.roleData } : {}) });
  const source = createSqlServerSource({ registry: platform.sql, gate });
  if (here) return { migration: moved, ...source };
  const data: SqlServerData = { migration: null, ...source };
  if (options.writes) {
    void migrateLegacySqlServerConnectionsThrough({ dataDir: options.dataDir, registry: platform.sql, writes: options.writes, actor })
      .then((migration) => { data.migration = migration; told(migration); })
      .catch((error: unknown) => options.log?.(`SQL Server: the old connections file was not moved (${error instanceof Error ? error.message : String(error)})`));
  }
  return data;
}
