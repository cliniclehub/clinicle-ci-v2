import type {
  DataColumn,
  DataColumnStats,
  DataError,
  DataHistogram,
  DataPage,
  DataReduction,
  DataSource,
  OmbChartSpec,
} from "../../shared/data-surface.ts";

export type { DataColumn, DataColumnStats, DataError, DataHistogram, DataPage, DataReduction, DataSource, OmbChartSpec };

export class DataFailure extends Error {
  readonly error: DataError;
  constructor(error: DataError) {
    super(error.message);
    this.name = "DataFailure";
    this.error = error;
  }
}

export type DataConnection = "bot" | "panel";
export type DataExtension = "httpfs" | "excel" | "azure" | "postgres" | "mysql" | "sqlite";

export interface RunOptions {
  connection: DataConnection;
  timeoutMs?: number;
  signal?: AbortSignal;
  maxRows?: number;
  extensions?: DataExtension[];
}

export interface RunResult {
  columns: DataColumn[];
  /** JSON cells: bigints and decimals as strings, dates and timestamps as text. */
  rows: Array<Array<string | number | boolean | null>>;
  rowCount: number;
  truncated: boolean;
  elapsedMs: number;
}

export interface MaterialiseResult {
  /** Fully qualified: `omb_results.<name>`. */
  table: string;
  columns: DataColumn[];
  rowCount: number;
  elapsedMs: number;
}

export interface DescribeResult {
  rowCount: number;
  columns: DataColumn[];
}

export type DataFileFormat = "csv" | "parquet" | "xlsx";
export type StageRun = (sql: string, options: RunOptions) => Promise<RunResult>;

/** A local file a staged load reads. */
export interface StageLocal {
  path: string;
  /** Loaded before the helper locks itself to the bot's folders (and `path`, when `file`): none can load after. */
  extensions: DataExtension[];
  /** One exact file outside the bot's folders that the caller has cleared: a conversation's attachment. */
  file?: boolean;
  /** Read from a copy taken through a checked descriptor (sqlite, whose reader opens files itself). */
  copy?: boolean;
}

/** The one COPY an export runs; the engine may aim it at a staging file first. */
export function copyStatement(relation: string, path: string, format: DataFileFormat): string {
  const options = format === "csv" ? "FORMAT csv, HEADER true" : format === "xlsx" ? "FORMAT xlsx, HEADER true" : "FORMAT parquet";
  return `COPY (SELECT * FROM ${relation}) TO '${path.replaceAll("'", "''")}' (${options})`;
}

export interface BotDatabase {
  readonly botId: string;
  /** Statements run on the bot's own database, which reaches only `roots()`: no other file, no URL, no extension. */
  run(sql: string, options: RunOptions): Promise<RunResult>;
  /** The folders, symlinks resolved, that this database's SQL may read and write. */
  roots(): string[];
  /**
   * Runs the server's own load statements (extensions, URLs, database snapshots) on a short-lived DuckDB outside the bot's lock,
   * then copies the tables they created into the bot's database. Never hand it the bot's SQL.
   */
  stage(work: (run: StageRun, source?: string) => Promise<void>, options: RunOptions & { replace: boolean; local?: StageLocal }): Promise<void>;
  /** `copyStatement(relation, path, format)`, written to `path` even when it is outside `roots()`. */
  copyTo(relation: string, path: string, format: DataFileFormat, options: RunOptions): Promise<RunResult>;
  materialise(sql: string, name: string, options: RunOptions): Promise<MaterialiseResult>;
  /** A missing table is not an error. */
  dropResult(name: string, connection?: DataConnection): Promise<void>;
  page(target: string, options: { offset: number; limit: number; sort?: { column: string; direction: "asc" | "desc" }; filter?: string; filterColumn?: string; signal?: AbortSignal }): Promise<DataPage>;
  describe(target: string, options: RunOptions): Promise<DescribeResult>;
  stats(table: string, options?: { signal?: AbortSignal }): Promise<DataColumnStats>;
  histogram(table: string, column: string, options?: { bins?: number; signal?: AbortSignal }): Promise<DataHistogram>;
  listTables(): Promise<Array<{ name: string; sqlName?: string; rowCount: number; columns: DataColumn[] }>>;
  interrupt(connection: DataConnection): void;
  /** Resolves a bare or qualified identifier; `table_not_found` with candidates otherwise. */
  resolveTable(name: string): Promise<string>;
  close(): Promise<void>;
}

export interface DataEngine {
  unavailable(): string | null;
  /**
   * `scope.cwd` is the bot's working folder; omitted, the database keeps the one it has. `scope.threadId` (a clinic
   * server) names a conversation's own database in conversations/<threadId>, which never reaches the working folder.
   */
  forBot(botId: string, scope?: { cwd?: string; threadId?: string }): Promise<BotDatabase>;
  /** Whether a conversation's database file exists (nothing is created). */
  conversationExists(botId: string, threadId: string): boolean;
  /** Removes a conversation's database; with `ifIdle`, only when it is not open (false then). Opens meanwhile wait.
   * With `forget` (the conversation was deleted) it is never opened again. */
  deleteConversation(botId: string, threadId: string, options?: { ifIdle?: boolean; forget?: boolean }): Promise<boolean>;
  /** Removes the bot's database and every conversation's. */
  deleteBot(botId: string): Promise<void>;
  /** Removes only the bot's own database (never a conversation's); with `ifIdle`, only when it is not open (false then). */
  deleteBotDatabase(botId: string, options?: { ifIdle?: boolean }): Promise<boolean>;
  closeAll(): Promise<void>;
}

/** Compiling throws DataFailure(spec_invalid) for a spec that names missing columns or mixes incompatible encodings. */
export interface CompiledChart {
  /** Selects the reduced rows; the panel binds them as dataset "table". */
  sql: string;
  vegaLite: Record<string, unknown>;
  reduction: Omit<DataReduction, "inputRows" | "outputRows">;
}

export type ChartCompiler = (spec: OmbChartSpec, columns: DataColumn[], from: string) => CompiledChart;

/** The JSON schema, no inline data, then one headless render; throws DataFailure(spec_invalid) with the validator's message. */
export type VegaLiteValidator = (spec: unknown) => Promise<Record<string, unknown>>;

export interface ChartRenderer {
  svg(vegaLite: Record<string, unknown>, rows: RunResult["rows"], columns: DataColumn[], options: { theme: "light" | "dark"; width?: number }): Promise<string>;
  png(vegaLite: Record<string, unknown>, rows: RunResult["rows"], columns: DataColumn[], options: { theme: "light" | "dark"; width?: number; scale?: number }): Promise<Buffer>;
}
