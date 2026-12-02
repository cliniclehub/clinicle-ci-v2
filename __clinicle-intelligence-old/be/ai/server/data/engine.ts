// The binding loads on first use through a dynamic require so esbuild never bundles it (the packaged app ships no
// node_modules). DuckDB's interrupt() is per connection, so each connection runs one statement at a time.
import { randomUUID } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, renameSync, rmdirSync } from "node:fs";
import { rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { cpus, totalmem } from "node:os";
import { extname, join, sep } from "node:path";
import type * as DuckDB from "@duckdb/node-api";

import { DATA_LIMITS, DATA_RESULTS_SCHEMA } from "../../shared/data-surface.ts";
import { botFolder as defaultBotFolder } from "../bot-folder.ts";
import { DATA_DIR } from "../config.ts";
import { tableIdentifierParts } from "./identifiers.ts";
import { CONVERSATION_ID, CONVERSATIONS_DIR, DATA_STAGE_DIR, DATA_TMP_DIR, botDataRoots, conversationDataRoots, copyConfined, realIntent } from "./paths.ts";
import {
  DataFailure,
  copyStatement,
  type BotDatabase,
  type DataColumn,
  type DataColumnStats,
  type DataConnection,
  type DataEngine,
  type DataExtension,
  type DataFileFormat,
  type DataHistogram,
  type DataPage,
  type DescribeResult,
  type MaterialiseResult,
  type RunOptions,
  type RunResult,
  type StageLocal,
  type StageRun,
} from "./types.ts";

type Binding = typeof DuckDB;
type Cell = string | number | boolean | null;

export const DATA_DB_FILE = "data.duckdb";
export { DATA_STAGE_DIR, DATA_TMP_DIR };
const IDLE_CLOSE_MS = 10 * 60_000;
/** A clinic server keeps at most this many conversation databases open; each gets this share of the memory budget. */
export const CONVERSATIONS_OPEN_MAX = 6;
/** A conversation's database closes sooner than a bot's: there are many more of them. */
export const CONVERSATION_IDLE_MS = 2 * 60_000;
const FORGOTTEN_MAX = 10_000;
export const EXTENSION_INSTALL_TIMEOUT_MS = 5 * 60_000;
const HISTOGRAM_BINS = 20;
const SAMPLE_SCAN_ROWS = 1_000;
/** Up to this many rows the distinct count is exact: HyperLogLog miscounts even tiny sets (4 clinics read as 3). */
const EXACT_DISTINCT_ROWS = 1_000_000;
const STATS_CACHE_MAX = 64;
const PAGE_LIMIT_MAX = 10 * DATA_LIMITS.pageSize;
const INTERRUPT_DELIVERY_MS = 10;
const RESULT_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const PLAIN_IDENTIFIER = /^[a-z_][a-z0-9_]*$/;

export interface DataEngineOptions {
  botFolder?: (botId: string) => string;
  dataDir?: string;
  env?: NodeJS.ProcessEnv;
  idleMs?: number;
  /** Conversation databases (clinic servers): how many stay open at once, and how soon an idle one closes. */
  conversationsOpenMax?: number;
  conversationIdleMs?: number;
  binding?: Binding;
}

/** Null means the server's own node_modules. */
export function duckdbDirectory(env: NodeJS.ProcessEnv = process.env): string | null {
  if (env.OMB_DUCKDB_DIR) return env.OMB_DUCKDB_DIR;
  if (env.OMB_RESOURCES_PATH) {
    const staged = join(env.OMB_RESOURCES_PATH, "duckdb");
    if (existsSync(staged)) return staged;
  }
  return null;
}

/** createRequire resolves upwards from the anchor, so one inside <dir>/node_modules finds the staged @duckdb and @resvg first. */
export function nativeRequire(directory: string | null = duckdbDirectory()): NodeJS.Require {
  return createRequire(directory ? join(directory, "node_modules", "openmausbot-duckdb-anchor.js") : import.meta.url);
}

function loadBinding(directory: string | null): Binding {
  return nativeRequire(directory)("@duckdb/node-api") as Binding;
}

/**
 * DuckDB's defaults assume it owns the machine (80 % of RAM, every core), and a native OOM takes the server down.
 * `share`: how many databases split the memory budget (a clinic server keeps up to CONVERSATIONS_OPEN_MAX open).
 */
export function instanceSettings(folder: string, dataDir: string, duckdbVersion: string, env: NodeJS.ProcessEnv = process.env, share = 1): Record<string, string> {
  const quarterOfRam = Math.floor(totalmem() / 4);
  const memoryMiB = Math.max(256, Math.floor(Math.min(2 * 1024 ** 3, quarterOfRam) / 1024 ** 2));
  return {
    memory_limit: env.OMB_DUCKDB_MEMORY_LIMIT || `${Math.floor(memoryMiB / Math.max(1, share))}MiB`,
    temp_directory: join(folder, DATA_TMP_DIR),
    max_temp_directory_size: env.OMB_DUCKDB_MAX_TEMP_SIZE || "20GB",
    threads: String(Math.max(1, Math.min(4, cpus().length || 1))),
    // Extensions are tied to the exact DuckDB version.
    extension_directory: join(dataDir, "duckdb-extensions", duckdbVersion),
    autoinstall_known_extensions: "false",
    autoload_known_extensions: "true",
    // Persistent secrets sit unencrypted on disk; OMB's broker issues temporary ones.
    allow_persistent_secrets: "false",
    preserve_insertion_order: "false",
  };
}

/**
 * After this the instance reaches only `roots` (DuckDB resolves symlinks): no other file, no URL, no extension load,
 * and the lock refuses every later SET, so a bot's SQL cannot undo it. allowed_directories is a list, which DuckDB
 * does not take at create, and it cannot change once external access is off: hence three statements, in this order.
 */
export async function lockDown(connection: Pick<DuckDB.DuckDBConnection, "run">, roots: readonly string[], files: readonly string[] = []): Promise<void> {
  const directories = roots.map((root) => quoteLiteral(root.endsWith(sep) ? root : `${root}${sep}`));
  await connection.run(`SET allowed_directories = [${directories.join(", ")}]`);
  if (files.length) await connection.run(`SET allowed_paths = [${files.map(quoteLiteral).join(", ")}]`);
  await connection.run("SET enable_external_access = false");
  await connection.run("SET lock_configuration = true");
}

function moveFile(from: string, to: string): void {
  try {
    renameSync(from, to);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EXDEV") throw error;
    copyFileSync(from, to);
  }
}

export function quoteIdentifier(name: string): string {
  return `"${name.replaceAll('"', '""')}"`;
}

function quoteLiteral(text: string): string {
  return `'${text.replaceAll("'", "''")}'`;
}

/** INSTALL is a local no-op once cached; extension names come only from our tools. */
export async function loadExtensions(connection: Pick<DuckDB.DuckDBConnection, "run">, extensions: DataExtension[]): Promise<void> {
  for (const extension of extensions) {
    try {
      // The core repository bootstraps without httpfs; HTTPS repositories need it first.
      await connection.run(`INSTALL ${extension} FROM core`);
      await connection.run(`LOAD ${extension}`);
    } catch (error) {
      throw new DataFailure({
        code: "sql_error",
        message: error instanceof Error ? error.message : String(error),
        retryable: true,
        hint: `DuckDB needs the ${extension} extension. Connect to the internet and retry; allow access to http://extensions.duckdb.org. Once installed, the extension is cached for offline use.`,
      });
    }
  }
}

export function likePattern(filter: string): string {
  return `%${filter.replace(/[\\%_]/g, (char) => `\\${char}`)}%`;
}

export function levenshtein(a: string, b: string): number {
  if (a === b) return 0;
  if (!a.length || !b.length) return Math.max(a.length, b.length);
  let previous = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const current = [i];
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      current[j] = Math.min(previous[j] + 1, current[j - 1] + 1, previous[j - 1] + cost);
    }
    previous = current;
  }
  return previous[b.length];
}

export function closeNames(wanted: string, names: readonly string[], max = 5): string[] {
  const target = wanted.toLowerCase();
  const budget = Math.max(2, Math.floor(target.length / 3));
  return names
    .map((name) => {
      const folded = name.toLowerCase();
      const distance = levenshtein(target, folded);
      const prefix = folded.startsWith(target) || target.startsWith(folded);
      const related = prefix || folded.includes(target);
      return { name, distance, prefix, related };
    })
    .filter((entry) => entry.related || entry.distance <= budget)
    .sort((x, y) => Number(y.prefix) - Number(x.prefix) || x.distance - y.distance || x.name.localeCompare(y.name))
    .slice(0, max)
    .map((entry) => entry.name);
}

const COMPARABLE_TYPE = /^(?!STRUCT|MAP|UNION|JSON|GEOMETRY|VARIANT)[^[\]]*$/;
const NUMERIC_TYPE = /^(?:U?TINYINT|U?SMALLINT|U?INTEGER|U?BIGINT|U?HUGEINT|FLOAT|DOUBLE|REAL|DECIMAL\(|BIGNUM)/;
const TEMPORAL_TYPE = /^(?:DATE|TIMESTAMP)/;

function parseLine(message: string): number | undefined {
  const match = /\bLINE (\d+):/.exec(message);
  return match ? Number(match[1]) : undefined;
}

function missingTableName(message: string): string | null {
  const match = /Table with name "?([^"\n]+?)"? does not exist/.exec(message);
  return match ? match[1] : null;
}

type InterruptCause = "timeout" | "cancelled";

type RunState = { interrupted: InterruptCause | null; deadline: number; retry?: NodeJS.Timeout };

function failureFrom(error: unknown, sql: string, interrupted: InterruptCause | null, timeoutMs: number): DataFailure {
  if (error instanceof DataFailure) return error;
  const message = error instanceof Error ? error.message : String(error);
  if (interrupted === "timeout") {
    return new DataFailure({ code: "timeout", message, sql, retryable: true, hint: `Stopped after ${timeoutMs} ms. Narrow the query or aggregate first.` });
  }
  if (interrupted === "cancelled") return new DataFailure({ code: "cancelled", message, sql });
  const line = parseLine(message);
  if (missingTableName(message)) return new DataFailure({ code: "table_not_found", message, sql, line });
  return new DataFailure({ code: "sql_error", message, sql, line });
}

export class Lane {
  private queue: Promise<unknown> = Promise.resolve();
  private running: RunState | null = null;

  readonly connection: DuckDB.DuckDBConnection;
  constructor(connection: DuckDB.DuckDBConnection) { this.connection = connection; }

  run<T>(sql: string, options: { timeoutMs?: number; signal?: AbortSignal }, work: (connection: DuckDB.DuckDBConnection) => Promise<T>): Promise<T> {
    const turn = this.queue.then(() => this.execute(sql, options, work));
    this.queue = turn.catch(() => undefined);
    return turn;
  }

  private async execute<T>(sql: string, options: { timeoutMs?: number; signal?: AbortSignal }, work: (connection: DuckDB.DuckDBConnection) => Promise<T>): Promise<T> {
    const timeoutMs = options.timeoutMs ?? DATA_LIMITS.sqlTimeoutMs;
    if (options.signal?.aborted) throw new DataFailure({ code: "cancelled", message: "Cancelled before it ran.", sql });
    const state: RunState = { interrupted: null, deadline: Date.now() + timeoutMs };
    this.running = state;
    const timer = setTimeout(() => this.stop(state, "timeout"), timeoutMs);
    const onAbort = () => this.stop(state, "cancelled");
    options.signal?.addEventListener("abort", onAbort, { once: true });
    try {
      return await work(this.connection);
    } catch (error) {
      throw failureFrom(error, sql, state.interrupted, timeoutMs);
    } finally {
      clearTimeout(timer);
      if (state.retry) clearInterval(state.retry);
      options.signal?.removeEventListener("abort", onAbort);
      this.running = null;
    }
  }

  interrupt(): void {
    if (this.running) this.stop(this.running, "cancelled");
  }

  // DuckDB honours an interrupt only once its statement is dispatched, so a cause keeps re-delivering
  // until the statement settles: one that lands first is not lost, and no cause blocks the next.
  private stop(state: RunState, cause: InterruptCause): void {
    state.interrupted ??= cause;
    this.connection.interrupt();
    if (state.retry || Date.now() >= state.deadline) return;
    const retry = setInterval(() => {
      if (Date.now() >= state.deadline) {
        clearInterval(retry);
        state.retry = undefined;
        return;
      }
      this.connection.interrupt();
    }, INTERRUPT_DELIVERY_MS);
    state.retry = retry;
  }
}

interface Open {
  binding: Binding;
  instance: DuckDB.DuckDBInstance;
  lanes: Record<DataConnection, Lane>;
  reserved: Set<string>;
}

export const CLOSE_DRAIN_MS = 10_000;

/** A statement DuckDB did not stop (seen on Windows) would otherwise hold a close, and shutdown, forever. */
export async function drainLanes(lanes: Array<{ run<T>(sql: string, options: object, work: () => Promise<T>): Promise<T> }>, ms: number): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  const drained = Promise.all(lanes.map((lane) => lane.run("", {}, async () => undefined).catch(() => undefined))).then(() => true);
  const expired = new Promise<boolean>((resolve) => { timer = setTimeout(() => resolve(false), ms); timer.unref(); });
  try { return await Promise.race([drained, expired]); } finally { clearTimeout(timer); }
}

interface CatalogEntry {
  schema: string;
  name: string;
  type: string;
}

function toCount(cell: Cell): number {
  return typeof cell === "string" ? Number(cell) : typeof cell === "number" ? cell : 0;
}

function formatNumber(value: number): string {
  return Number.isInteger(value) ? String(value) : String(Number(value.toPrecision(6)));
}

function formatEpoch(seconds: number, dateOnly: boolean): string {
  const iso = new Date(seconds * 1000).toISOString();
  return dateOnly ? iso.slice(0, 10) : iso.slice(0, 16).replace("T", " ");
}

class BotDb implements BotDatabase {
  private state: Promise<Open> | null = null;
  private closing: Promise<void> | null = null;
  private idleTimer: NodeJS.Timeout | null = null;
  private inFlight = 0;
  private readonly statsCache = new Map<string, DataColumnStats>();
  private statsRevision = 0;
  private cwd: string | undefined;
  /** The working folder changed under a running statement: close once the lanes drain, so the next open locks to the new one. */
  private reopen = false;

  readonly botId: string;
  /** Set on a conversation's own database (clinic servers): it lives in conversations/<threadId> under the bot folder. */
  readonly threadId: string | undefined;
  /** The engine's cache key: the bot id, or `<botId>/<threadId>`. */
  readonly key: string;
  /** Deleted with its conversation or bot: it never opens again, so a holder cannot bring the file back. */
  gone = false;
  /** When it last ran anything, for the engine's least-recently-used close. */
  usedAt = 0;
  private readonly engine: Engine;
  constructor(botId: string, engine: Engine, threadId?: string) {
    this.botId = botId;
    this.engine = engine;
    this.threadId = threadId;
    this.key = threadId === undefined ? botId : `${botId}/${threadId}`;
  }

  /** The folder holding this database's file, its spill folder and its staging folder. */
  get folder(): string {
    const bot = this.engine.folder(this.botId);
    return this.threadId === undefined ? bot : join(bot, CONVERSATIONS_DIR, this.threadId);
  }

  private goneFailure(): DataFailure {
    return new DataFailure({ code: "source_not_found", message: `This ${this.threadId === undefined ? "bot" : "conversation"}'s data was removed.` });
  }

  private get share(): number {
    return this.threadId === undefined ? 1 : this.engine.conversationsOpenMax;
  }

  private open(): Promise<Open> {
    if (this.gone) return Promise.reject(this.goneFailure());
    this.usedAt = this.engine.tick();
    if (!this.state) {
      // The file admits one instance per process: a reopen waits for a close that may still be draining.
      const previous = this.closing ?? Promise.resolve();
      const opening = previous.then(() => this.openNow());
      this.state = opening;
      opening.catch(() => {
        if (this.state !== opening) return;
        this.state = null;
        this.engine.closed(this);
      });
      this.engine.opened(this);
    }
    this.touch();
    return this.state;
  }

  private async openNow(): Promise<Open> {
    const binding = this.engine.binding();
    const folder = this.folder;
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    const settings = instanceSettings(folder, this.engine.dataDir, binding.version(), this.engine.env, this.share);
    const instance = await binding.DuckDBInstance.create(join(folder, DATA_DB_FILE), settings);
    let bot: DuckDB.DuckDBConnection | undefined;
    let panel: DuckDB.DuckDBConnection | undefined;
    try {
      bot = await instance.connect();
      await lockDown(bot, this.roots());
      panel = await instance.connect();
      // A real schema: temp tables would be invisible to the panel's connection.
      await bot.run(`CREATE SCHEMA IF NOT EXISTS ${DATA_RESULTS_SCHEMA}`);
      const keywords = await bot.runAndReadAll("SELECT keyword_name FROM duckdb_keywords() WHERE keyword_category = 'reserved'");
      const reserved = new Set(keywords.getRowsJson().map((row) => String(row[0]).toLowerCase()));
      return { binding, instance, lanes: { bot: new Lane(bot), panel: new Lane(panel) }, reserved };
    } catch (error) {
      bot?.closeSync();
      panel?.closeSync();
      instance.closeSync();
      throw error;
    }
  }

  roots(): string[] {
    if (this.threadId !== undefined) return conversationDataRoots(this.botId, this.threadId, this.folder, this.engine.dataDir);
    return botDataRoots(this.botId, this.folder, this.engine.dataDir, this.cwd);
  }

  /** A new working folder takes effect at the next open: now when idle, else after the idle close. A conversation's
   * database never reaches the working folder, which every conversation of the bot shares. */
  async setWorkingFolder(cwd: string | undefined): Promise<void> {
    if (this.threadId !== undefined || cwd === this.cwd) return;
    this.cwd = cwd;
    if (!this.state) return;
    if (this.inFlight === 0) await this.close();
    else this.reopen = true;
  }

  /** An unlocked DuckDB for the server's own statements only; closed when `work` settles. */
  private async helper<T>(binding: Binding, path: string, scratch: string, work: (lane: Lane) => Promise<T>): Promise<T> {
    mkdirSync(scratch, { recursive: true, mode: 0o700 });
    const instance = await binding.DuckDBInstance.create(path, instanceSettings(scratch, this.engine.dataDir, binding.version(), this.engine.env, this.share));
    let connection: DuckDB.DuckDBConnection | undefined;
    try {
      connection = await instance.connect();
      return await work(new Lane(connection));
    } finally {
      connection?.closeSync();
      instance.closeSync();
    }
  }

  private async helperLoad(lane: Lane, wanted: readonly DataExtension[], loaded: Set<DataExtension>, signal?: AbortSignal): Promise<void> {
    const extensions = wanted.filter((extension) => !loaded.has(extension));
    if (!extensions.length) return;
    const label = extensions.map((extension) => `INSTALL ${extension} FROM core`).join("; ");
    await lane.run(label, { timeoutMs: EXTENSION_INSTALL_TIMEOUT_MS, signal }, (conn) => loadExtensions(conn, extensions));
    for (const extension of extensions) loaded.add(extension);
  }

  private async helperRun(binding: Binding, lane: Lane, sql: string, options: RunOptions, loaded = new Set<DataExtension>()): Promise<RunResult> {
    await this.helperLoad(lane, options.extensions ?? [], loaded, options.signal);
    return lane.run(sql, options, (conn) => this.read({ binding }, conn, sql, options.maxRows === undefined ? Infinity : Math.max(0, options.maxRows)));
  }

  private stagePaths(): { dir: string; id: string } {
    // A removed conversation's folder is never made again.
    if (this.gone) throw this.goneFailure();
    const dir = join(this.folder, DATA_STAGE_DIR);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    return { dir, id: randomUUID().replaceAll("-", "") };
  }

  async stage(work: (run: StageRun, source?: string) => Promise<void>, options: RunOptions & { replace: boolean; local?: StageLocal }): Promise<void> {
    const binding = this.engine.binding();
    const { dir, id } = this.stagePaths();
    const file = join(dir, `${id}.duckdb`);
    const scratch = join(dir, id);
    const local = options.local;
    const copied = local?.copy ? join(dir, `${id}-source${extname(local.path)}`) : undefined;
    try {
      if (local && copied) {
        const files = local.file ? [local.path, `${local.path}-wal`] : [];
        // A WAL-mode database keeps its last commits in <file>-wal: copied beside the copy, through the same checks.
        const confined = await copyConfined(local.path, this.roots(), files, copied)
          && (!existsSync(`${local.path}-wal`) || await copyConfined(`${local.path}-wal`, this.roots(), files, `${copied}-wal`));
        if (!confined) throw new DataFailure({ code: "invalid_input", message: `${local.path} is not a regular file inside the folders this bot's data may read.` });
      }
      await this.helper(binding, file, scratch, async (lane) => {
        const loaded = new Set<DataExtension>();
        // A sqlite copy is not locked: the sqlite scanner may refuse ATTACH once external access is off (unverified, the
        // extension cannot be fetched here), and it opens files itself, past DuckDB's checks. The helper attaches only the
        // server-made copy in data-stage, by a statement the server builds, so the descriptor-checked copy is the confinement.
        if (local && !copied) {
          // Any other local read runs under the bot's own lock (plus the one cleared file), so a link swapped after the
          // caller's check, or a `link/..`, still meets DuckDB's: the extensions load first, since none can once it is locked.
          await this.helperLoad(lane, local.extensions, loaded, options.signal);
          const files = local.file ? [realIntent(local.path)] : [];
          await lane.run("SET allowed_directories", { signal: options.signal }, (conn) => lockDown(conn, this.roots(), files));
        }
        await work((sql, runOptions) => this.helperRun(binding, lane, sql, runOptions, loaded), copied ?? local?.path);
      });
      // The helper has closed the file, so the locked instance may attach it: it sits inside the bot folder.
      const name = `omb_stage_${id}`;
      const attach = `ATTACH ${quoteLiteral(file)} AS ${quoteIdentifier(name)} (READ_ONLY)`;
      await this.statement(options.connection, attach, options, async (open, conn) => {
        await this.read(open, conn, attach);
        try {
          const listed = await this.read(open, conn, `SELECT table_name FROM duckdb_tables() WHERE database_name = ${quoteLiteral(name)} AND schema_name = 'main' ORDER BY table_name`);
          for (const [table] of listed.rows) {
            const quoted = quoteIdentifier(String(table));
            await this.read(open, conn, `CREATE ${options.replace ? "OR REPLACE " : ""}TABLE main.${quoted} AS SELECT * FROM ${quoteIdentifier(name)}.main.${quoted}`);
          }
        } finally {
          await conn.run(`DETACH ${quoteIdentifier(name)}`).catch(() => undefined);
        }
      });
    } finally {
      for (const path of [file, `${file}.wal`, scratch, ...(copied ? [copied, `${copied}-wal`, `${copied}-shm`] : [])]) await rm(path, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
    }
  }

  async copyTo(relation: string, path: string, format: DataFileFormat, options: RunOptions): Promise<RunResult> {
    const { dir, id } = this.stagePaths();
    // xlsx needs the excel extension, which the locked instance cannot load: it goes out as parquet and a helper converts it.
    const stagedFormat = format === "xlsx" ? "parquet" : format;
    const staged = join(dir, `${id}.${stagedFormat}`);
    const scratch = join(dir, id);
    try {
      const copied = await this.run(copyStatement(relation, staged, stagedFormat), { ...options, extensions: [] });
      if (format !== "xlsx") {
        moveFile(staged, path);
        return copied;
      }
      const binding = this.engine.binding();
      return await this.helper(binding, ":memory:", scratch, (lane) =>
        this.helperRun(binding, lane, copyStatement(`read_parquet(${quoteLiteral(staged)})`, path, "xlsx"), { ...options, extensions: ["excel"] }));
    } finally {
      for (const leftover of [staged, scratch]) await rm(leftover, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
    }
  }

  private touch(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      if (this.inFlight > 0) this.touch();
      else void this.close();
    }, this.threadId === undefined ? this.engine.idleMs : this.engine.conversationIdleMs);
    this.idleTimer.unref();
  }

  private async statement<T>(connection: DataConnection, sql: string, options: { timeoutMs?: number; signal?: AbortSignal }, work: (open: Open, conn: DuckDB.DuckDBConnection) => Promise<T>): Promise<T> {
    this.inFlight++;
    try {
      const open = await this.open();
      return await open.lanes[connection].run(sql, options, (conn) => work(open, conn));
    } catch (error) {
      if (error instanceof DataFailure && error.error.code === "table_not_found" && !error.error.candidates) {
        const wanted = missingTableName(error.error.message);
        if (wanted) error.error.candidates = await this.candidates(wanted).catch(() => []);
      }
      throw error;
    } finally {
      this.inFlight--;
      this.touch();
      if (this.reopen && this.inFlight === 0) void this.close();
    }
  }

  private cells(binding: Binding, chunk: DuckDB.DuckDBDataChunk): Cell[][] {
    const json = binding.JsonDuckDBValueConverter;
    return chunk.convertRows<Cell>((value, type) => {
      if (value === null) return null;
      if (type.typeId === binding.DuckDBTypeId.BLOB) return `<blob ${(value as DuckDB.DuckDBBlobValue).bytes.length} bytes>`;
      const converted = json(value, type, json);
      return converted !== null && typeof converted === "object" ? JSON.stringify(converted) : converted;
    }) as Cell[][];
  }

  private resultColumns(result: DuckDB.DuckDBResult): DataColumn[] {
    return Array.from({ length: result.columnCount }, (_, i) => ({ name: result.columnName(i), type: result.columnType(i).toString() }));
  }

  private async read(open: Pick<Open, "binding">, conn: DuckDB.DuckDBConnection, sql: string, maxRows = Infinity): Promise<RunResult> {
    const started = performance.now();
    const result = await conn.run(sql);
    if (result.statementType !== open.binding.StatementType.SELECT && result.statementType !== open.binding.StatementType.EXPLAIN) {
      this.statsCache.clear();
      this.statsRevision++;
    }
    const rows: Cell[][] = [];
    for (let i = 0; i < result.chunkCount && rows.length < maxRows; i++) {
      for (const row of this.cells(open.binding, result.getChunk(i))) {
        if (rows.length >= maxRows) break;
        rows.push(row);
      }
    }
    return { columns: this.resultColumns(result), rows, rowCount: result.rowCount, truncated: rows.length < result.rowCount, elapsedMs: Math.round(performance.now() - started) };
  }

  async run(sql: string, options: RunOptions): Promise<RunResult> {
    const maxRows = options.maxRows === undefined ? Infinity : Math.max(0, options.maxRows);
    await this.loadExtensions(options);
    return this.statement(options.connection, sql, options, (open, conn) => this.read(open, conn, sql, maxRows));
  }

  /** A first-time INSTALL is a download, so extensions load as their own step, off the statement's timeout. */
  private async loadExtensions(options: RunOptions): Promise<void> {
    const extensions = options.extensions ?? [];
    if (!extensions.length) return;
    const label = extensions.map((extension) => `INSTALL ${extension} FROM core`).join("; ");
    await this.statement(options.connection, label, { timeoutMs: EXTENSION_INSTALL_TIMEOUT_MS, signal: options.signal }, (_open, conn) => loadExtensions(conn, extensions));
  }

  async materialise(sql: string, name: string, options: RunOptions): Promise<MaterialiseResult> {
    if (!RESULT_NAME.test(name)) throw new DataFailure({ code: "invalid_input", message: `Result name "${name}" must be a plain identifier (letters, digits, underscore).` });
    const table = `${DATA_RESULTS_SCHEMA}.${name}`;
    const body = sql.trim().replace(/;+\s*$/, "");
    const create = `CREATE OR REPLACE TABLE ${table} AS ${body}`;
    return this.statement(options.connection, sql, options, async (open, conn) => {
      const started = performance.now();
      const created = await this.read(open, conn, create);
      const described = await this.read(open, conn, `DESCRIBE ${table}`);
      return {
        table,
        columns: described.rows.map((row) => ({ name: String(row[0]), type: String(row[1]) })),
        rowCount: toCount(created.rows[0]?.[0] ?? 0),
        elapsedMs: Math.round(performance.now() - started),
      };
    });
  }

  async dropResult(name: string, connection: DataConnection = "bot"): Promise<void> {
    if (!RESULT_NAME.test(name)) throw new DataFailure({ code: "invalid_input", message: `Result name "${name}" must be a plain identifier (letters, digits, underscore).` });
    const sql = `DROP TABLE IF EXISTS ${DATA_RESULTS_SCHEMA}.${name}`;
    // No database, no result: dropping one never makes the file (a prune after its conversation's removal, EK-C9).
    if (!this.state && !existsSync(join(this.folder, DATA_DB_FILE))) return;
    await this.statement(connection, sql, {}, (open, conn) => this.read(open, conn, sql));
  }

  private async catalog(connection: DataConnection = "panel"): Promise<CatalogEntry[]> {
    const sql = "SELECT table_schema, table_name, table_type FROM information_schema.tables WHERE table_catalog = current_database() AND table_schema NOT IN ('information_schema', 'pg_catalog') ORDER BY table_schema, table_name";
    const result = await this.statement(connection, sql, {}, (open, conn) => this.read(open, conn, sql));
    return result.rows.map((row) => ({ schema: String(row[0]), name: String(row[1]), type: String(row[2]) }));
  }

  private displayName(entry: CatalogEntry): string {
    return entry.schema === "main" ? entry.name : `${entry.schema}.${entry.name}`;
  }

  private qualified(entry: CatalogEntry, reserved: Set<string>): string {
    const part = (name: string) => (PLAIN_IDENTIFIER.test(name) && !reserved.has(name) ? name : quoteIdentifier(name));
    return `${part(entry.schema)}.${part(entry.name)}`;
  }

  private splitIdentifier(text: string): string[] {
    const parts: string[] = [];
    let current = "";
    let quoted = false;
    for (let i = 0; i < text.length; i++) {
      const char = text[i];
      if (char === '"') {
        if (quoted && text[i + 1] === '"') { current += '"'; i++; }
        else quoted = !quoted;
      } else if (char === "." && !quoted) {
        parts.push(current);
        current = "";
      } else current += char;
    }
    parts.push(current);
    return parts.map((part) => part.trim());
  }

  private async lookup(name: string): Promise<CatalogEntry> {
    const parts = (tableIdentifierParts(name) ?? this.splitIdentifier(name.trim())).slice(-2);
    const table = parts[parts.length - 1];
    const schema = parts.length === 2 ? parts[0] : null;
    if (!table) throw new DataFailure({ code: "invalid_input", message: "A table name is required." });
    const entries = await this.catalog();
    const inSchema = schema ? entries.filter((entry) => entry.schema === schema || entry.schema.toLowerCase() === schema.toLowerCase()) : entries;
    const rank = (entry: CatalogEntry) => (entry.schema === "main" ? 0 : entry.schema === DATA_RESULTS_SCHEMA ? 1 : 2);
    const exact = inSchema.filter((entry) => entry.name === table).sort((x, y) => rank(x) - rank(y));
    const folded = inSchema.filter((entry) => entry.name.toLowerCase() === table.toLowerCase()).sort((x, y) => rank(x) - rank(y));
    const found = exact[0] ?? folded[0];
    if (found) return found;
    throw new DataFailure({
      code: "table_not_found",
      message: `Table ${name.trim()} does not exist.`,
      candidates: closeNames(table, entries.map((entry) => this.displayName(entry))),
    });
  }

  private async candidates(wanted: string): Promise<string[]> {
    const entries = await this.catalog();
    const table = this.splitIdentifier(wanted).pop() ?? wanted;
    return closeNames(table, entries.map((entry) => this.displayName(entry)));
  }

  async resolveTable(name: string): Promise<string> {
    const entry = await this.lookup(name);
    const open = await this.open();
    return this.qualified(entry, open.reserved);
  }

  private async columnsOf(connection: DataConnection, from: string, options: { timeoutMs?: number; signal?: AbortSignal }): Promise<DataColumn[]> {
    // DESCRIBE takes a table name or a query, not a parenthesised subquery.
    const sql = from.startsWith("(") ? `DESCRIBE SELECT * FROM ${from}` : `DESCRIBE ${from}`;
    const result = await this.statement(connection, sql, options, (open, conn) => this.read(open, conn, sql));
    return result.rows.map((row) => ({ name: String(row[0]), type: String(row[1]) }));
  }

  /** Two passes rather than SUMMARIZE, which is 10-25x slower. */
  private async aggregate(connection: DataConnection, from: string, columns: DataColumn[], options: { timeoutMs?: number; signal?: AbortSignal }): Promise<{ rowCount: number; columns: DataColumn[] }> {
    const countSql = `SELECT count(*) FROM ${from}`;
    const count = await this.statement(connection, countSql, options, (open, conn) => this.read(open, conn, countSql));
    const rowCount = toCount(count.rows[0]?.[0] ?? 0);
    const enriched: DataColumn[] = columns.map((column) => ({ ...column }));
    if (!columns.length) return { rowCount, columns: enriched };

    const distinct = (column: DataColumn) => rowCount <= EXACT_DISTINCT_ROWS && COMPARABLE_TYPE.test(column.type) ? "count(DISTINCT " : "approx_count_distinct(";
    const nullsSql = `SELECT ${columns.map((column) => `count(${quoteIdentifier(column.name)}), ${distinct(column)}${quoteIdentifier(column.name)})`).join(", ")} FROM ${from}`;
    const nulls = await this.statement(connection, nullsSql, options, (open, conn) => this.read(open, conn, nullsSql));
    const nullRow = nulls.rows[0] ?? [];
    enriched.forEach((column, i) => {
      const nonNull = toCount(nullRow[i * 2] ?? 0);
      column.nullPct = rowCount ? Math.round(((rowCount - nonNull) / rowCount) * 1000) / 10 : 0;
      column.approxUnique = toCount(nullRow[i * 2 + 1] ?? 0);
    });

    const comparable = enriched.filter((column) => COMPARABLE_TYPE.test(column.type));
    if (comparable.length) {
      const rangeSql = `SELECT ${comparable.map((column) => `CAST(min(${quoteIdentifier(column.name)}) AS VARCHAR), CAST(max(${quoteIdentifier(column.name)}) AS VARCHAR)`).join(", ")} FROM ${from}`;
      const range = await this.statement(connection, rangeSql, options, (open, conn) => this.read(open, conn, rangeSql));
      const rangeRow = range.rows[0] ?? [];
      comparable.forEach((column, i) => {
        column.min = rangeRow[i * 2] === undefined ? null : (rangeRow[i * 2] as string | null);
        column.max = rangeRow[i * 2 + 1] === undefined ? null : (rangeRow[i * 2 + 1] as string | null);
      });
    }
    return { rowCount, columns: enriched };
  }

  private async source(target: string): Promise<string> {
    const text = target.trim().replace(/;+\s*$/, "");
    // Keep accepting the display names callers could pass before quoted SQL
    // identifiers were recognized here (for example, Order Items).
    const displayName = /^[\w."$ -]+$/.test(text) && !/\s(?:from|select|with|values)\s/i.test(text) && !/^(?:select|with|from|values|pivot|unpivot|show|describe)\b/i.test(text);
    if (tableIdentifierParts(text) || displayName) return this.resolveTable(text);
    return `(${text}) AS omb_described`;
  }

  async describe(target: string, options: RunOptions): Promise<DescribeResult> {
    const from = await this.source(target);
    const all = await this.columnsOf(options.connection, from, options);
    const profiled = all.slice(0, DATA_LIMITS.describeColumnsMax);
    const { rowCount, columns } = await this.aggregate(options.connection, from, profiled, options);
    if (profiled.length) {
      const samplesSql = `SELECT ${profiled.map((column) => `list(DISTINCT CAST(${quoteIdentifier(column.name)} AS VARCHAR)) FILTER (WHERE ${quoteIdentifier(column.name)} IS NOT NULL)[1:${DATA_LIMITS.sampleValues}]`).join(", ")} FROM (SELECT * FROM ${from} LIMIT ${SAMPLE_SCAN_ROWS})`;
      const samples = await this.statement(options.connection, samplesSql, options, (open, conn) => this.read(open, conn, samplesSql));
      const sampleRow = samples.rows[0] ?? [];
      columns.forEach((column, i) => {
        const cell = sampleRow[i];
        let values: unknown;
        try { values = typeof cell === "string" ? JSON.parse(cell) : cell; } catch { values = []; }
        column.sample = Array.isArray(values) ? values.map((value) => String(value).slice(0, DATA_LIMITS.sampleChars)) : [];
      });
    }
    return { rowCount, columns: [...columns, ...all.slice(DATA_LIMITS.describeColumnsMax)] };
  }

  async stats(table: string, options: { signal?: AbortSignal } = {}): Promise<DataColumnStats> {
    const revision = this.statsRevision;
    const entry = await this.lookup(table);
    const open = await this.open();
    const from = this.qualified(entry, open.reserved);
    const countSql = `SELECT count(*) FROM ${from}`;
    const count = await this.statement("panel", countSql, options, (o, conn) => this.read(o, conn, countSql));
    const rowCount = toCount(count.rows[0]?.[0] ?? 0);
    const key = `${from}\u0000${rowCount}`;
    const cached = this.statsCache.get(key);
    if (cached) return cached;
    const columns = await this.columnsOf("panel", from, options);
    const aggregated = await this.aggregate("panel", from, columns, options);
    const stats: DataColumnStats = { table: this.displayName(entry), rowCount: aggregated.rowCount, columns: aggregated.columns };
    if (this.statsCache.size >= STATS_CACHE_MAX) this.statsCache.clear();
    if (revision === this.statsRevision) this.statsCache.set(key, stats);
    return stats;
  }

  async histogram(table: string, column: string, options: { bins?: number; signal?: AbortSignal } = {}): Promise<DataHistogram> {
    const entry = await this.lookup(table);
    const open = await this.open();
    const from = this.qualified(entry, open.reserved);
    const columns = await this.columnsOf("panel", from, options);
    const found = columns.find((c) => c.name === column) ?? columns.find((c) => c.name.toLowerCase() === column.toLowerCase());
    if (!found) throw new DataFailure({ code: "invalid_input", message: `Column "${column}" is not in ${this.displayName(entry)}.`, candidates: closeNames(column, columns.map((c) => c.name)) });
    const bins = Math.max(1, Math.min(200, Math.floor(options.bins ?? HISTOGRAM_BINS)));
    const id = quoteIdentifier(found.name);
    const numeric = NUMERIC_TYPE.test(found.type);
    const temporal = !numeric && TEMPORAL_TYPE.test(found.type);
    const result: DataHistogram = { table: this.displayName(entry), column: found.name, bins: [] };

    if (numeric || temporal) {
      const value = numeric ? `CAST(${id} AS DOUBLE)` : `epoch(CAST(${id} AS TIMESTAMP))`;
      const sql = `WITH omb_range AS (SELECT min(${value}) AS lo, max(${value}) AS hi FROM ${from} WHERE ${id} IS NOT NULL)
SELECT coalesce(LEAST(floor((${value} - omb_range.lo) / nullif(omb_range.hi - omb_range.lo, 0) * ${bins}), ${bins - 1}), 0)::INTEGER AS bin, count(*) AS n, min(omb_range.lo), min(omb_range.hi)
FROM ${from}, omb_range WHERE ${id} IS NOT NULL GROUP BY bin ORDER BY bin`;
      const rows = (await this.statement("panel", sql, options, (o, conn) => this.read(o, conn, sql))).rows;
      if (!rows.length) return result;
      const lo = Number(rows[0][2]);
      const hi = Number(rows[0][3]);
      const width = (hi - lo) / bins;
      const counts = new Map(rows.map((row) => [toCount(row[0]), toCount(row[1])]));
      const label = (i: number) => {
        const start = lo + i * width;
        if (temporal) return formatEpoch(start, found.type.startsWith("DATE"));
        return width ? `${formatNumber(start)} – ${formatNumber(start + width)}` : formatNumber(lo);
      };
      const shown = width ? bins : 1;
      result.bins = Array.from({ length: shown }, (_, i) => ({ label: label(i), count: counts.get(i) ?? 0 }));
      return result;
    }

    const sql = `SELECT CAST(${id} AS VARCHAR) AS v, count(*) AS n FROM ${from} WHERE ${id} IS NOT NULL GROUP BY v ORDER BY n DESC, v LIMIT ${bins}`;
    const rows = (await this.statement("panel", sql, options, (o, conn) => this.read(o, conn, sql))).rows;
    result.bins = rows.map((row) => ({ label: String(row[0]).slice(0, 2 * DATA_LIMITS.sampleChars), count: toCount(row[1]) }));
    return result;
  }

  async page(target: string, options: { offset: number; limit: number; sort?: { column: string; direction: "asc" | "desc" }; filter?: string; filterColumn?: string; signal?: AbortSignal }): Promise<DataPage> {
    const entry = await this.lookup(target);
    const open = await this.open();
    const from = this.qualified(entry, open.reserved);
    const columns = await this.columnsOf("panel", from, options);
    const offset = Math.max(0, Math.floor(options.offset) || 0);
    const limit = Math.max(1, Math.min(PAGE_LIMIT_MAX, Math.floor(options.limit) || DATA_LIMITS.pageSize));

    const filterColumns = options.filterColumn === undefined ? columns : columns.filter((column) => column.name === options.filterColumn);
    if (options.filterColumn !== undefined && !filterColumns.length) throw new DataFailure({ code: "invalid_input", message: `Cannot filter by "${options.filterColumn}": not a column of ${this.displayName(entry)}.`, candidates: closeNames(options.filterColumn, columns.map((column) => column.name)) });
    const filter = options.filter?.trim();
    const where = filter
      ? ` WHERE ${filterColumns.map((column) => `CAST(${quoteIdentifier(column.name)} AS VARCHAR) ILIKE ${quoteLiteral(likePattern(filter))} ESCAPE '\\'`).join(" OR ")}`
      : "";

    // With preserve_insertion_order off a scan's order is not fixed: rowid keeps a table's pages stable. Views have no rowid.
    const tiebreak = entry.type === "VIEW" ? [] : ["rowid"];
    const order: string[] = [];
    if (options.sort) {
      const sortColumn = columns.find((c) => c.name === options.sort!.column) ?? columns.find((c) => c.name.toLowerCase() === options.sort!.column.toLowerCase());
      if (!sortColumn) throw new DataFailure({ code: "invalid_input", message: `Cannot sort by "${options.sort.column}": not a column of ${this.displayName(entry)}.`, candidates: closeNames(options.sort.column, columns.map((c) => c.name)) });
      order.push(`${quoteIdentifier(sortColumn.name)} ${options.sort.direction === "desc" ? "DESC" : "ASC"} NULLS LAST`);
    }
    order.push(...tiebreak);
    const orderBy = order.length ? ` ORDER BY ${order.join(", ")}` : "";

    const countSql = `SELECT count(*) FROM ${from}${where}`;
    const pageSql = `SELECT * FROM ${from}${where}${orderBy} LIMIT ${limit} OFFSET ${offset}`;
    const sql = `${countSql};\n${pageSql}`;
    return this.statement("panel", sql, options, async (o, conn) => {
      const count = await this.read(o, conn, countSql);
      const rows = await this.read(o, conn, pageSql);
      return { columns, rows: rows.rows, rowCount: toCount(count.rows[0]?.[0] ?? 0), offset };
    });
  }

  async listTables(): Promise<Array<{ name: string; sqlName?: string; rowCount: number; columns: DataColumn[] }>> {
    const entries = (await this.catalog()).filter((entry) => entry.schema !== DATA_RESULTS_SCHEMA);
    if (!entries.length) return [];
    const open = await this.open();
    const columnsSql = "SELECT table_schema, table_name, column_name, data_type FROM information_schema.columns WHERE table_catalog = current_database() ORDER BY table_schema, table_name, ordinal_position";
    const columnRows = await this.statement("panel", columnsSql, {}, (o, conn) => this.read(o, conn, columnsSql));
    const columnsByTable = new Map<string, DataColumn[]>();
    for (const row of columnRows.rows) {
      const key = `${row[0]}\u0000${row[1]}`;
      const list = columnsByTable.get(key) ?? [];
      list.push({ name: String(row[2]), type: String(row[3]) });
      columnsByTable.set(key, list);
    }
    const countSql = `SELECT ${entries.map((entry) => `(SELECT count(*) FROM ${this.qualified(entry, open.reserved)})`).join(", ")}`;
    const counts = await this.statement("panel", countSql, {}, (o, conn) => this.read(o, conn, countSql));
    const countRow = counts.rows[0] ?? [];
    return entries.map((entry, i) => {
      const qualified = this.qualified(entry, open.reserved);
      return {
        name: this.displayName(entry),
        sqlName: entry.schema === "main" ? qualified.slice("main.".length) : qualified,
        rowCount: toCount(countRow[i] ?? 0),
        columns: columnsByTable.get(`${entry.schema}\u0000${entry.name}`) ?? [],
      };
    });
  }

  interrupt(connection: DataConnection): void {
    if (!this.state) return;
    void this.state.then((open) => open.lanes[connection].interrupt(), () => undefined);
  }

  async close(): Promise<void> {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    this.reopen = false;
    const pending = this.state;
    if (!pending) return this.closing ?? undefined;
    this.state = null;
    this.statsCache.clear();
    this.engine.closed(this);
    const closing = (async () => {
      let open: Open;
      try { open = await pending; } catch { return; }
      // Closing a connection with a statement in flight is undefined: interrupt first, then let the lanes drain.
      for (const lane of Object.values(open.lanes)) lane.interrupt();
      if (!await drainLanes(Object.values(open.lanes), CLOSE_DRAIN_MS)) {
        console.warn(`data: ${this.key}'s database still had a statement running after ${CLOSE_DRAIN_MS} ms; its handles are left to the process`);
        return;
      }
      for (const lane of Object.values(open.lanes)) lane.connection.closeSync();
      open.instance.closeSync();
    })();
    this.closing = closing;
    try { await closing; } finally { if (this.closing === closing) this.closing = null; }
  }

  get isOpen(): boolean {
    return this.state !== null;
  }

  get busy(): boolean {
    return this.inFlight > 0;
  }
}

function validBotId(botId: string): boolean {
  return Boolean(botId) && !/[\\/]|^\.\.?$/.test(botId);
}

class Engine implements DataEngine {
  /** Every bot's own database, and the conversation databases that are open (or opening). */
  private readonly databases = new Map<string, BotDb>();
  /** Closed conversation databases someone may still hold: reused while alive, so one file never has two owners. */
  private readonly parked = new Map<string, WeakRef<BotDb>>();
  private readonly parkedGone = new FinalizationRegistry<string>((key) => {
    if (this.parked.get(key)?.deref() === undefined) this.parked.delete(key);
  });
  /** A removal in progress, by cache key: an open of that key waits for it, then finds the files gone. */
  private readonly removing = new Map<string, Promise<unknown>>();
  /** Conversations deleted for good (not just their data expired): their databases are never opened again. */
  private readonly forgotten = new Set<string>();
  private clock = 0;
  private loaded: { binding: Binding } | { reason: string } | null = null;
  readonly env: NodeJS.ProcessEnv;
  readonly dataDir: string;
  readonly idleMs: number;
  readonly conversationsOpenMax: number;
  readonly conversationIdleMs: number;
  readonly folder: (botId: string) => string;

  constructor(options: DataEngineOptions) {
    this.env = options.env ?? process.env;
    this.dataDir = options.dataDir ?? DATA_DIR;
    this.idleMs = options.idleMs ?? IDLE_CLOSE_MS;
    this.conversationsOpenMax = Math.max(1, options.conversationsOpenMax ?? CONVERSATIONS_OPEN_MAX);
    this.conversationIdleMs = options.conversationIdleMs ?? CONVERSATION_IDLE_MS;
    this.folder = options.botFolder ?? defaultBotFolder;
    if (options.binding) this.loaded = { binding: options.binding };
  }

  private load(): { binding: Binding } | { reason: string } {
    if (this.loaded) return this.loaded;
    const directory = duckdbDirectory(this.env);
    try {
      this.loaded = { binding: loadBinding(directory) };
    } catch (error) {
      const detail = (error instanceof Error ? error.message : String(error)).split("\n")[0].trim();
      const where = directory ? `from ${directory}` : "from the server's node_modules";
      const action = directory
        ? "Reinstall Clinicle Intelligence, or point OMB_DUCKDB_DIR at a folder holding node_modules/@duckdb."
        : "Run pnpm install, or set OMB_DUCKDB_DIR to a folder holding node_modules/@duckdb.";
      this.loaded = { reason: `DuckDB did not load ${where}: ${detail}. ${action}` };
    }
    return this.loaded;
  }

  binding(): Binding {
    const loaded = this.load();
    if ("binding" in loaded) return loaded.binding;
    throw new DataFailure({ code: "engine_unavailable", message: loaded.reason });
  }

  unavailable(): string | null {
    const loaded = this.load();
    return "reason" in loaded ? loaded.reason : null;
  }

  tick(): number {
    return ++this.clock;
  }

  /** A conversation database started opening: past the cap, the least recently used idle ones close. */
  opened(db: BotDb): void {
    if (db.threadId === undefined) return;
    this.parked.delete(db.key);
    this.databases.set(db.key, db);
    const open = [...this.databases.values()].filter((other) => other.threadId !== undefined && other.isOpen);
    if (open.length <= this.conversationsOpenMax) return;
    const idle = open.filter((other) => other !== db && !other.busy).sort((a, b) => a.usedAt - b.usedAt);
    for (const other of idle.slice(0, open.length - this.conversationsOpenMax)) void other.close();
  }

  /** A conversation database closed: it leaves the map, and a holder reopening it brings it back through `opened`. */
  closed(db: BotDb): void {
    if (db.threadId === undefined || this.databases.get(db.key) !== db) return;
    this.databases.delete(db.key);
    if (db.gone) return;
    this.parked.set(db.key, new WeakRef(db));
    this.parkedGone.register(db, db.key);
  }

  private cached(key: string): BotDb | undefined {
    return this.databases.get(key) ?? this.parked.get(key)?.deref();
  }

  async forBot(botId: string, scope?: { cwd?: string; threadId?: string }): Promise<BotDatabase> {
    if (!validBotId(botId)) throw new DataFailure({ code: "invalid_input", message: `Not a bot id: "${botId}".` });
    const threadId = scope?.threadId;
    if (threadId !== undefined && !CONVERSATION_ID.test(threadId)) throw new DataFailure({ code: "invalid_input", message: `Not a conversation id: "${threadId}".` });
    this.binding();
    const key = threadId === undefined ? botId : `${botId}/${threadId}`;
    await this.removing.get(botId);
    if (threadId !== undefined) await this.removing.get(key);
    if (this.forgotten.has(key)) throw new DataFailure({ code: "source_not_found", message: "This conversation was deleted." });
    let db = this.cached(key);
    if (!db) {
      db = new BotDb(botId, this, threadId);
      // A conversation's database joins the map when it opens and leaves it when it closes.
      if (threadId === undefined) this.databases.set(key, db);
      else {
        this.parked.set(key, new WeakRef(db));
        this.parkedGone.register(db, key);
      }
    }
    if (scope && threadId === undefined) await db.setWorkingFolder(scope.cwd);
    return db;
  }

  /** True when the conversation has a database file: looking at an empty Data tab creates none. */
  conversationExists(botId: string, threadId: string): boolean {
    if (!validBotId(botId) || !CONVERSATION_ID.test(threadId)) return false;
    return existsSync(join(this.folder(botId), CONVERSATIONS_DIR, threadId, DATA_DB_FILE));
  }

  /** Closes `dbs` for good and removes `paths`; an open of `key` waits until the files are gone. */
  private remove(key: string, dbs: BotDb[], paths: string[]): Promise<void> {
    for (const db of dbs) {
      db.gone = true;
      this.databases.delete(db.key);
      this.parked.delete(db.key);
    }
    const removal = (async () => {
      await Promise.all(dbs.map((db) => db.close()));
      // Windows keeps a just-closed file busy for a moment; rm retries EBUSY/EPERM.
      for (const path of paths) await rm(path, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
    })();
    const settled = removal.catch(() => undefined);
    this.removing.set(key, settled);
    void settled.then(() => { if (this.removing.get(key) === settled) this.removing.delete(key); });
    return removal;
  }

  /**
   * Removes one conversation's database: its file, WAL, spill and staging folders, and the folder once empty. With
   * `ifIdle`, nothing is removed and false comes back while it is open (a turn or the Data tab is using it). With
   * `forget` (the conversation itself was deleted) its database is never opened again.
   */
  async deleteConversation(botId: string, threadId: string, options: { ifIdle?: boolean; forget?: boolean } = {}): Promise<boolean> {
    if (!validBotId(botId) || !CONVERSATION_ID.test(threadId)) throw new DataFailure({ code: "invalid_input", message: `Not a conversation id: "${threadId}".` });
    const key = `${botId}/${threadId}`;
    const db = this.cached(key);
    if (options.ifIdle && (db?.isOpen || db?.busy || this.removing.has(key))) return false;
    if (options.forget) {
      this.forgotten.add(key);
      // Thread ids are never reused; the oldest entries go first past the cap, keeping this small.
      if (this.forgotten.size > FORGOTTEN_MAX) this.forgotten.delete(this.forgotten.values().next().value!);
    }
    const folder = join(this.folder(botId), CONVERSATIONS_DIR, threadId);
    await this.remove(key, db ? [db] : [], [DATA_DB_FILE, `${DATA_DB_FILE}.wal`, DATA_TMP_DIR, DATA_STAGE_DIR].map((name) => join(folder, name)));
    // Not empty while its sheet is still there: the sheet registry removes that, and the folder with it.
    try { rmdirSync(folder); } catch { /* not empty, or already gone */ }
    return true;
  }

  /** The bot's own (not a conversation's) database, its WAL and folders, kept to the bot's sheet; with `ifIdle`, only when
   * it is not open (false then). For the retention sweep on a server without per-conversation Data (EK-C14). */
  async deleteBotDatabase(botId: string, options: { ifIdle?: boolean } = {}): Promise<boolean> {
    if (!validBotId(botId)) throw new DataFailure({ code: "invalid_input", message: `Not a bot id: "${botId}".` });
    const db = this.cached(botId);
    if (options.ifIdle && (db?.isOpen || db?.busy || this.removing.has(botId))) return false;
    const folder = this.folder(botId);
    await this.remove(botId, db ? [db] : [], [DATA_DB_FILE, `${DATA_DB_FILE}.wal`, DATA_TMP_DIR, DATA_STAGE_DIR].map((name) => join(folder, name)));
    return true;
  }

  async deleteBot(botId: string): Promise<void> {
    const prefix = `${botId}/`;
    const held = [...this.databases.values(), ...[...this.parked.values()].map((ref) => ref.deref())];
    const dbs = [...new Set(held)].filter((db): db is BotDb => db !== undefined && (db.key === botId || db.key.startsWith(prefix)));
    const folder = this.folder(botId);
    await this.remove(botId, dbs, [DATA_DB_FILE, `${DATA_DB_FILE}.wal`, DATA_TMP_DIR, CONVERSATIONS_DIR].map((name) => join(folder, name)));
  }

  async closeAll(): Promise<void> {
    const open = [...this.databases.values()];
    this.databases.clear();
    await Promise.all(open.map((db) => db.close()));
  }
}

export function createDataEngine(options: DataEngineOptions = {}): DataEngine {
  return new Engine(options);
}

export const dataEngine: DataEngine = createDataEngine();
