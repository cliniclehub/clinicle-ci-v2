// `openmausbot sqlserver add|list|test|off|on|remove`: the same SQL Server and Azure SQL connections as Settings →
// Databases (the agent platform's registry in agent-platform.db), which bots load by name (`data_load source:
// sqlserver://NAME`) once an admin grants them. The password goes into the Vault; it is asked for with the input hidden,
// or read from the first line of stdin, and never taken as an argument, so it stays out of shell history and process
// lists. A running server holds this data folder, so changes and tests are then made in Settings → Databases instead:
// only `list` runs then, and it reads the store and the Vault without writing either.
import { homedir } from "node:os";
import { join, resolve } from "node:path";

import { defaultPasswordIo, type PasswordIo } from "./cli-password.ts";
import { createAudit } from "./agent-platform/audit.ts";
import { openPlatformDb, platformDbPath, PlatformStoreNotReady, type PlatformDb } from "./agent-platform/db.ts";
import { mssqlDriver } from "./agent-platform/mssql-driver.ts";
import { PlatformError, type Principal } from "./agent-platform/principal.ts";
import { createSqlConnectors, vaultSecrets, type SqlConnectors, type SqlDriver } from "./agent-platform/sql-connectors.ts";
import { acquireDataDirLease, DataDirLeaseError } from "./data-dir-lease.ts";
import { migrateLegacySqlServerConnections, SQLSERVER_DEFAULTS, SQLSERVER_LIMITS, SQLSERVER_NAME, sqlServerLogin } from "./data/sqlserver.ts";
import { VaultStore } from "./vault-store.ts";
import { looksLikeOrdinaryWord } from "../shared/vault.ts";

const USAGE = [
  "openmausbot sqlserver add NAME --server HOST --database DB --user LOGIN [--port 1433] [--display-name TEXT]",
  "                              [--max-rows 500] [--timeout 30] [--no-encrypt] [--trust-server-certificate]",
  "openmausbot sqlserver list",
  "openmausbot sqlserver test NAME      runs the connection checks and reads the schema",
  "openmausbot sqlserver off NAME       no bot can use it until it is turned on again",
  "openmausbot sqlserver on NAME",
  "openmausbot sqlserver remove NAME    only a connection nothing uses; otherwise turn it off",
  "",
  "Bots granted the connection in Settings → Bot Builder load it with data_load source sqlserver://NAME.",
  "The password is asked for (or read from stdin) and kept in the Vault.",
].join("\n");
const BOOLEAN_FLAGS = new Set(["--trust-server-certificate", "--no-encrypt"]);
const SERVER_RUNNING = "the server is running with this data folder: change connections in Settings → Databases, or stop the server first";
const SERVER_RUNNING_TEST = "the server is running with this data folder: test the connection in Settings → Databases, or stop the server first";
const SERVER_RUNNING_EMPTY = "the server is running with this data folder and has no connection store to read yet: see Settings → Databases";

export interface SqlServerCliOptions {
  dataDir?: string;
  io?: PasswordIo;
  driver?: SqlDriver;
  /** Tests stand in for a running server here. */
  lease?: (dataDir: string) => { release(): unknown };
}

export async function runSqlServerCli(argv: string[], options: SqlServerCliOptions = {}): Promise<number> {
  const io = options.io ?? defaultPasswordIo();
  const flags = new Map<string, string | true>();
  const positional: string[] = [];
  let dataDir = options.dataDir ?? process.env.OMB_DATA_DIR ?? join(homedir(), ".openmausbot");
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (BOOLEAN_FLAGS.has(arg)) flags.set(arg, true);
    else if (arg === "--data-dir") dataDir = resolve(argv[++i] ?? "");
    else if (arg.startsWith("--")) {
      if (arg === "--password") { io.error("the password is never an argument: it is asked for, or read from stdin"); return 2; }
      const value = argv[i + 1];
      if (value === undefined || value.startsWith("--")) { io.error(`${arg} needs a value\n\n${USAGE}`); return 2; }
      flags.set(arg, value);
      i++;
    } else positional.push(arg);
  }
  const [action, rawName] = positional;
  const name = rawName?.toLowerCase();
  const needName = () => {
    if (name && SQLSERVER_NAME.test(name)) return true;
    io.error(`name the connection: 1-48 lowercase letters, digits, - or _\n\n${USAGE}`);
    return false;
  };
  const writes = action === "add" || action === "remove" || action === "off" || action === "on";
  if (!["list", "test", "add", "remove", "off", "on"].includes(action ?? "")) {
    io.error(USAGE);
    return action === undefined || action === "help" ? 0 : 2;
  }
  if (action !== "list" && !needName()) return 2;

  // Holding the data folder's lease means no server is running: only then may this process write the Vault or the
  // store. `test` writes too: its audit row.
  let lease: { release(): unknown } | null = null;
  try {
    lease = (options.lease ?? acquireDataDirLease)(dataDir);
  } catch (error) {
    if (!(error instanceof DataDirLeaseError)) throw error;
    if (action !== "list") { io.error(writes ? SERVER_RUNNING : SERVER_RUNNING_TEST); return 1; }
  }
  let platform: PlatformDb;
  try {
    // Without the lease the store is opened read-only: no table, column or connection name is made.
    platform = openPlatformDb(platformDbPath(dataDir), lease ? {} : { writer: "app" });
  } catch (error) {
    lease?.release();
    if (!(error instanceof PlatformStoreNotReady)) throw error;
    io.error(SERVER_RUNNING_EMPTY);
    return 1;
  }
  try {
    const owner: Principal = { workspaceId: platform.workspaceId, kind: "owner", id: "owner", email: null, admin: true };
    const registry = createSqlConnectors({
      platform, audit: createAudit(platform), secrets: vaultSecrets(new VaultStore({ dataDir, readOnly: !lease })), driver: options.driver ?? mssqlDriver, teams: () => [],
    });
    if (lease) {
      const moved = migrateLegacySqlServerConnections({ dataDir, registry, actor: { ...owner, kind: "system", id: "system:sqlserver-migration" } });
      if (moved?.migrated.length) io.log(`moved ${moved.migrated.join(", ")} from the old connections file; passwords are in the Vault now`);
      for (const { name: failed, reason } of moved?.failed ?? []) io.error(`could not move ${failed} from the old connections file: ${reason}`);
    }
    return await command(registry, owner);
  } catch (error) {
    if (error instanceof PlatformError) { io.error(error.message); return 1; }
    throw error;
  } finally {
    platform.close();
    lease?.release();
  }

  async function command(registry: SqlConnectors, owner: Principal): Promise<number> {
    if (action === "list") {
      const saved = registry.listConnectors().sort((a, b) => a.slug.localeCompare(b.slug));
      if (!saved.length) io.log("no SQL Server connection is saved on this server; add one with: openmausbot sqlserver add NAME ...");
      for (const c of saved) {
        const notes = [c.disabled ? "off" : "", c.hasCredential ? "" : "no password", c.encrypt ? "" : "not encrypted"].filter(Boolean);
        io.log(`${c.slug.padEnd(24)} ${c.username} @ ${c.host}:${c.port} / ${c.database}  ${c.maxRows} rows, ${c.timeoutMs / 1000} s${notes.length ? `  (${notes.join(", ")})` : ""}`);
      }
      return 0;
    }
    const existing = registry.connectorBySlug(name!);
    if (action !== "add" && !existing) { io.error(`no connection named ${name}`); return 1; }
    if (action === "remove") {
      registry.removeConnector(existing!.id, owner);
      io.log(`removed ${name}; bots can no longer load sqlserver://${name}`);
      return 0;
    }
    if (action === "off" || action === "on") {
      registry.setConnectorDisabled(existing!.id, action === "off", owner);
      io.log(action === "off" ? `turned ${name} off; no bot can use it until: openmausbot sqlserver on ${name}` : `turned ${name} on`);
      return 0;
    }
    if (action === "test") {
      if (existing!.disabled) { io.error(`${name} is turned off; turn it on first: openmausbot sqlserver on ${name}`); return 1; }
      const checks = await registry.checkConnection(existing!.id, owner);
      for (const check of checks) io.log(`  ${check.status.padEnd(4)}  ${check.id.padEnd(14)} ${check.detail}`);
      if (checks.some(({ status }) => status === "fail")) { io.error(`${name} did not pass every check`); return 1; }
      const objects = await registry.discover(existing!.id, owner);
      io.log(`connected to ${name}: ${objects.length} readable tables and views, ${objects.filter(({ type }) => type === "view").length} views`);
      for (const object of objects.slice(0, 80)) io.log(`  ${object.type.padEnd(5)} ${object.name} (${object.columns.length} columns)`);
      if (objects.length > 80) io.log(`  … and ${objects.length - 80} more`);
      return 0;
    }
    // add: a new connection, or new settings for a saved one.
    const server = flags.get("--server"), database = flags.get("--database"), user = flags.get("--user");
    if (typeof server !== "string" || typeof database !== "string" || typeof user !== "string") {
      io.error(`add needs --server, --database and --user\n\n${USAGE}`);
      return 2;
    }
    const number = (flag: string, fallback: number, min: number, max: number) => {
      const raw = flags.get(flag);
      const value = typeof raw === "string" ? Number(raw) : fallback;
      return Number.isInteger(value) && value >= min && value <= max ? value : null;
    };
    const port = number("--port", existing?.port ?? SQLSERVER_DEFAULTS.port, 1, 65_535);
    const maxRows = number("--max-rows", existing?.maxRows ?? SQLSERVER_DEFAULTS.maxRows, SQLSERVER_LIMITS.maxRows.min, SQLSERVER_LIMITS.maxRows.max);
    const timeout = number("--timeout", (existing?.timeoutMs ?? SQLSERVER_DEFAULTS.timeoutMs) / 1000, SQLSERVER_LIMITS.timeoutMs.min / 1000, SQLSERVER_LIMITS.timeoutMs.max / 1000);
    if (port === null) { io.error("--port is a number from 1 to 65535"); return 2; }
    if (maxRows === null) { io.error(`--max-rows is a number from ${SQLSERVER_LIMITS.maxRows.min} to ${SQLSERVER_LIMITS.maxRows.max}`); return 2; }
    if (timeout === null) { io.error(`--timeout is ${SQLSERVER_LIMITS.timeoutMs.min / 1000} to ${SQLSERVER_LIMITS.timeoutMs.max / 1000} seconds`); return 2; }
    const login = sqlServerLogin(server, user);
    const password = io.interactive ? await io.secret(existing ? `Password for ${user} (empty keeps the saved one): ` : `Password for ${user}: `) : await io.piped();
    if (!password && !existing) { io.error("connection not saved: the password is empty"); return 2; }
    const displayName = flags.get("--display-name");
    registry.saveConnector({
      slug: name, name: typeof displayName === "string" ? displayName : existing?.name ?? name, host: server, port, database, username: login,
      ...(password ? { password } : {}),
      encrypt: flags.get("--no-encrypt") !== true, trustServerCertificate: flags.get("--trust-server-certificate") === true,
      maxRows, timeoutMs: timeout * 1000,
    }, owner, existing?.id);
    io.log(`saved ${name} (${user} @ ${server} / ${database}); test it with: openmausbot sqlserver test ${name}`);
    if (looksLikeOrdinaryWord(password)) io.log("warning: that password looks like an ordinary word. It is saved; a longer, less common one is safer.");
    if (login !== user) io.log(`signing in as ${login}: Azure SQL needs @${server.split(".")[0]} after a login that has an @ in it`);
    if (!existing) io.log(`bots can load sqlserver://${name} once an admin grants it to them in Settings → Bot Builder (Live SQL queries)`);
    return 0;
  }
}
