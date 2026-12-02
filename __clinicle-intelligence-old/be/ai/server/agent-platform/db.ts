import { randomUUID } from "node:crypto";
import { chmodSync, closeSync, mkdirSync, openSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync, type SQLInputValue, type StatementSync } from "node:sqlite";

import { type Params, scopedArgs } from "../tenancy/scoped.ts";
import { PLATFORM_TABLES } from "../tenancy/tables.ts";
import { peopleWorkspaceId } from "../tenancy/workspace-id.ts";
import { SEMANTIC_COLUMNS, SEMANTIC_SCHEMA } from "./semantic/schema.ts";

export const PLATFORM_DB_FILE = "agent-platform.db";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS platform_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);

CREATE TABLE IF NOT EXISTS bot_config_versions (
  workspace_id TEXT NOT NULL,
  bot_id TEXT NOT NULL,
  version INTEGER NOT NULL CHECK (version > 0),
  status TEXT NOT NULL CHECK (status IN ('draft', 'published', 'superseded', 'archived')),
  config_json TEXT NOT NULL,
  config_hash TEXT NOT NULL,
  validation_json TEXT,
  validated_at INTEGER,
  note TEXT NOT NULL DEFAULT '',
  created_by TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  published_by TEXT,
  published_at INTEGER,
  PRIMARY KEY (bot_id, version)
);
CREATE INDEX IF NOT EXISTS bot_config_versions_status ON bot_config_versions(workspace_id, bot_id, status);

CREATE TABLE IF NOT EXISTS bot_publications (
  bot_id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  version INTEGER NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('active', 'disabled', 'archived')),
  updated_by TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  FOREIGN KEY (bot_id, version) REFERENCES bot_config_versions(bot_id, version)
);

CREATE TABLE IF NOT EXISTS access_teams (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  name TEXT NOT NULL,
  members_json TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  archived_at INTEGER
);

CREATE TABLE IF NOT EXISTS access_map_layout (
  workspace_id TEXT NOT NULL,
  node_key TEXT NOT NULL,
  x REAL NOT NULL,
  y REAL NOT NULL,
  updated_by TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (workspace_id, node_key)
);

CREATE TABLE IF NOT EXISTS access_map_orchestrators (
  workspace_id TEXT NOT NULL,
  bot_id TEXT NOT NULL,
  position INTEGER NOT NULL CHECK (position >= 0),
  PRIMARY KEY (workspace_id, bot_id)
);

CREATE TABLE IF NOT EXISTS knowledge_spaces (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  classification TEXT NOT NULL CHECK (classification IN ('internal', 'confidential', 'restricted')),
  sources_json TEXT NOT NULL,
  audience_json TEXT NOT NULL,
  created_by TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  archived_at INTEGER
);

CREATE TABLE IF NOT EXISTS sql_connectors (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  name TEXT NOT NULL,
  host TEXT NOT NULL,
  port INTEGER NOT NULL CHECK (port BETWEEN 1 AND 65535),
  database_name TEXT NOT NULL,
  username TEXT NOT NULL,
  credential_ref TEXT,
  encrypt INTEGER NOT NULL DEFAULT 1,
  trust_server_certificate INTEGER NOT NULL DEFAULT 0,
  max_rows INTEGER NOT NULL,
  timeout_ms INTEGER NOT NULL,
  created_by TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  disabled_at INTEGER
);

CREATE TABLE IF NOT EXISTS sql_mapping_sets (
  id TEXT NOT NULL,
  version INTEGER NOT NULL CHECK (version > 0),
  workspace_id TEXT NOT NULL,
  connector_id TEXT NOT NULL REFERENCES sql_connectors(id),
  name TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('draft', 'approved', 'retired')),
  definition_json TEXT NOT NULL,
  schema_hash TEXT NOT NULL,
  audience_json TEXT NOT NULL,
  created_by TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  approved_by TEXT,
  approved_at INTEGER,
  PRIMARY KEY (id, version)
);
CREATE INDEX IF NOT EXISTS sql_mapping_sets_status ON sql_mapping_sets(workspace_id, id, status);

CREATE TABLE IF NOT EXISTS sql_mapping_approvals (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  workspace_id TEXT NOT NULL,
  mapping_set_id TEXT NOT NULL,
  version INTEGER NOT NULL,
  action TEXT NOT NULL,
  actor TEXT NOT NULL,
  note TEXT NOT NULL DEFAULT '',
  at INTEGER NOT NULL,
  FOREIGN KEY (mapping_set_id, version) REFERENCES sql_mapping_sets(id, version)
);
CREATE INDEX IF NOT EXISTS sql_mapping_approvals_set ON sql_mapping_approvals(mapping_set_id, seq);

CREATE TABLE IF NOT EXISTS memory_records (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  memory_type TEXT NOT NULL CHECK (memory_type IN ('long_term', 'episodic')),
  scope TEXT NOT NULL CHECK (scope IN ('user', 'team', 'organization')),
  owner_ref TEXT NOT NULL,
  bot_id TEXT NOT NULL,
  collection TEXT NOT NULL DEFAULT '',
  content TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  classification TEXT NOT NULL CHECK (classification IN ('internal', 'confidential', 'restricted')),
  source_spaces_json TEXT NOT NULL DEFAULT '[]',
  provenance_json TEXT NOT NULL,
  confidence REAL NOT NULL DEFAULT 1,
  status TEXT NOT NULL CHECK (status IN ('active', 'superseded', 'revoked', 'deleted')),
  supersedes_id TEXT,
  created_by TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  expires_at INTEGER
);
CREATE INDEX IF NOT EXISTS memory_records_owner ON memory_records(workspace_id, memory_type, scope, owner_ref, status);
CREATE INDEX IF NOT EXISTS memory_records_hash ON memory_records(workspace_id, memory_type, scope, owner_ref, content_hash);

CREATE TABLE IF NOT EXISTS workflow_runs (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  orchestrator_bot_id TEXT NOT NULL,
  requested_by TEXT NOT NULL,
  principal_json TEXT NOT NULL,
  goal TEXT NOT NULL,
  pinned_json TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('running', 'waiting_approval', 'completed', 'failed', 'cancelled')),
  error TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS workflow_runs_status ON workflow_runs(workspace_id, status);
CREATE INDEX IF NOT EXISTS workflow_runs_requester ON workflow_runs(workspace_id, requested_by, created_at);

CREATE TABLE IF NOT EXISTS workflow_steps (
  run_id TEXT NOT NULL REFERENCES workflow_runs(id),
  step_id TEXT NOT NULL,
  position INTEGER NOT NULL,
  agent_bot_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  input_json TEXT NOT NULL,
  depends_json TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending', 'running', 'waiting_approval', 'completed', 'failed', 'skipped')),
  attempts INTEGER NOT NULL DEFAULT 0,
  lease_until INTEGER,
  finding_id TEXT,
  action_id TEXT,
  error TEXT,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (run_id, step_id)
);

CREATE TABLE IF NOT EXISTS workflow_checkpoints (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id TEXT NOT NULL REFERENCES workflow_runs(id),
  step_id TEXT,
  state TEXT NOT NULL,
  detail TEXT NOT NULL DEFAULT '',
  at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS workflow_checkpoints_run ON workflow_checkpoints(run_id, seq);

CREATE TABLE IF NOT EXISTS task_findings (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  run_id TEXT NOT NULL REFERENCES workflow_runs(id),
  step_id TEXT NOT NULL,
  producer_bot_id TEXT NOT NULL,
  finding_type TEXT NOT NULL,
  result_json TEXT NOT NULL,
  evidence_json TEXT NOT NULL,
  classification TEXT NOT NULL CHECK (classification IN ('internal', 'confidential', 'restricted')),
  source_spaces_json TEXT NOT NULL DEFAULT '[]',
  consumers_json TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS task_findings_run ON task_findings(workspace_id, run_id);

CREATE TABLE IF NOT EXISTS task_tools (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  kind TEXT NOT NULL CHECK (kind IN ('follow_up', 'webhook')),
  config_json TEXT NOT NULL,
  created_by TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  disabled_at INTEGER
);

CREATE TABLE IF NOT EXISTS action_receipts (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  run_id TEXT,
  step_id TEXT,
  bot_id TEXT NOT NULL,
  tool_id TEXT NOT NULL REFERENCES task_tools(id),
  status TEXT NOT NULL CHECK (status IN ('awaiting_approval', 'approved', 'executing', 'done', 'failed', 'rejected')),
  summary TEXT NOT NULL,
  request_json TEXT NOT NULL,
  result_json TEXT,
  requested_by TEXT NOT NULL,
  principal_json TEXT NOT NULL,
  decided_by TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS action_receipts_status ON action_receipts(workspace_id, status);
CREATE UNIQUE INDEX IF NOT EXISTS action_receipts_step ON action_receipts(run_id, step_id) WHERE run_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS follow_ups (
  id TEXT PRIMARY KEY REFERENCES action_receipts(id),
  workspace_id TEXT NOT NULL,
  title TEXT NOT NULL,
  detail TEXT NOT NULL,
  created_for TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open',
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS schema_snapshots (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  connector_id TEXT NOT NULL REFERENCES sql_connectors(id),
  fingerprint TEXT NOT NULL,
  objects_json TEXT NOT NULL,
  object_count INTEGER NOT NULL,
  taken_by TEXT NOT NULL,
  taken_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS schema_snapshots_connector ON schema_snapshots(workspace_id, connector_id, taken_at);

CREATE TABLE IF NOT EXISTS column_profiles (
  snapshot_id TEXT NOT NULL REFERENCES schema_snapshots(id),
  object_name TEXT NOT NULL,
  column_name TEXT NOT NULL,
  workspace_id TEXT NOT NULL,
  strategy TEXT NOT NULL,
  profile_json TEXT NOT NULL,
  sample_method TEXT NOT NULL,
  profiled_by TEXT NOT NULL,
  profiled_at INTEGER NOT NULL,
  PRIMARY KEY (snapshot_id, object_name, column_name)
);

CREATE TABLE IF NOT EXISTS catalog_proposals (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  snapshot_id TEXT NOT NULL REFERENCES schema_snapshots(id),
  connector_id TEXT NOT NULL,
  object_name TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending', 'accepted', 'rejected')),
  payload_json TEXT NOT NULL,
  provenance_json TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  reviewed_by TEXT,
  reviewed_at INTEGER,
  mapping_set_id TEXT
);
CREATE INDEX IF NOT EXISTS catalog_proposals_snapshot ON catalog_proposals(workspace_id, snapshot_id, status);

CREATE TABLE IF NOT EXISTS analytics_queries (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  bot_id TEXT NOT NULL,
  conversation_key TEXT NOT NULL,
  principal_id TEXT NOT NULL,
  question_hash TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('answered', 'clarify', 'unsupported', 'refused', 'failed')),
  planner TEXT NOT NULL,
  plan_json TEXT,
  mapping_set_id TEXT,
  semantic_version INTEGER,
  bot_version INTEGER,
  sql_hash TEXT,
  row_count INTEGER,
  duration_ms INTEGER,
  detail TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS analytics_queries_conversation ON analytics_queries(workspace_id, bot_id, conversation_key, principal_id, created_at);

CREATE TABLE IF NOT EXISTS platform_settings (
  workspace_id TEXT NOT NULL,
  key TEXT NOT NULL,
  value_json TEXT NOT NULL,
  updated_by TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (workspace_id, key)
);

CREATE TABLE IF NOT EXISTS audit_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  workspace_id TEXT NOT NULL,
  at INTEGER NOT NULL,
  actor TEXT NOT NULL,
  action TEXT NOT NULL,
  target_kind TEXT NOT NULL,
  target_id TEXT NOT NULL,
  outcome TEXT NOT NULL CHECK (outcome IN ('allowed', 'denied', 'error')),
  detail_json TEXT NOT NULL DEFAULT '{}'
);
CREATE INDEX IF NOT EXISTS audit_events_at ON audit_events(workspace_id, at);
CREATE INDEX IF NOT EXISTS audit_events_target ON audit_events(workspace_id, target_kind, target_id);
`;

/** Who writes the store, fixed for the life of the process: this server ("here"), or the Python app ("app", only while
 * it serves the platform's writes and reads). In "app" mode the file is opened read-only and query-only, nothing
 * creates, alters or mints anything in it, and every write throws PlatformStoreNotWriter. */
export type PlatformWriter = "here" | "app";

/** A write reached this server's store while the Python app writes it: a missed path, failing loudly rather than
 * becoming a second writer. */
export class PlatformStoreNotWriter extends Error {}

/** In "app" mode: a store its writer has not made yet (no file, no tables, or no workspace id). */
export class PlatformStoreNotReady extends Error {}

export interface PlatformDb {
  readonly db: DatabaseSync;
  readonly workspaceId: string;
  /** Absent: "here". */
  readonly writer?: PlatformWriter;
  transaction<T>(fn: () => T): T;
  all<T>(sql: string, ...params: SQLInputValue[]): T[];
  get<T>(sql: string, ...params: SQLInputValue[]): T | undefined;
  run(sql: string, ...params: SQLInputValue[]): { changes: number | bigint; lastInsertRowid: number | bigint };
  close(): void;
}

export const writesHere = (platform: Pick<PlatformDb, "writer">) => (platform.writer ?? "here") === "here";

function addMissingColumns(db: DatabaseSync, table: string, columns: Record<string, string>) {
  const present = new Set((db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map(({ name }) => name));
  for (const [name, type] of Object.entries(columns)) if (!present.has(name)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${type}`);
}

/** `all`, `get` and `run` of a store: every statement is checked (tenancy/scoped.ts) before it is prepared, and `:ws` is bound
 * from the store's workspace id (SPEC-P6 S6-4). */
export function scopedStatements(db: DatabaseSync, workspaceId: string): Pick<PlatformDb, "all" | "get" | "run"> {
  const scoped = <R>(sql: string, params: SQLInputValue[], call: (statement: StatementSync, args: SQLInputValue[]) => R): R => {
    const { named, positional } = scopedArgs(sql, workspaceId, PLATFORM_TABLES, "named-or-positional", params as Params);
    return call(db.prepare(sql), named ? [named as unknown as SQLInputValue, ...positional] : positional);
  };
  return {
    all: <T>(sql: string, ...params: SQLInputValue[]) => scoped(sql, params, (statement, args) => statement.all(...args) as T[]),
    get: <T>(sql: string, ...params: SQLInputValue[]) => scoped(sql, params, (statement, args) => statement.get(...args) as T | undefined),
    run: (sql: string, ...params: SQLInputValue[]) => scoped(sql, params, (statement, args) => statement.run(...args)),
  };
}

function notWriter(): never {
  throw new PlatformStoreNotWriter("The Python app writes the agent platform's store; this server does not");
}

/** The store as its writer, the Python app, left it: never created, altered, chmodded or minted here. */
function openForReading(location: string, workspaceId: string | undefined): PlatformDb {
  if (location === ":memory:") throw new PlatformStoreNotReady("An in-memory store has no other writer");
  let db: DatabaseSync;
  try {
    db = new DatabaseSync(location, { readOnly: true });
  } catch (error) {
    throw new PlatformStoreNotReady("The agent platform's store is not there yet", { cause: error });
  }
  let stored: { value: string } | undefined;
  try {
    db.exec("PRAGMA query_only = ON");
    db.exec("PRAGMA busy_timeout = 5000");
    stored = db.prepare("SELECT value FROM platform_meta WHERE key = 'workspace_id'").get() as { value: string } | undefined;
  } catch (error) {
    db.close();
    throw new PlatformStoreNotReady("The agent platform's store has no tables yet", { cause: error });
  }
  const id = workspaceId ?? stored?.value;
  if (!id) {
    db.close();
    throw new PlatformStoreNotReady("The agent platform's store has no workspace id yet");
  }
  return {
    db,
    workspaceId: id,
    writer: "app",
    transaction: notWriter,
    ...scopedStatements(db, id),
    run: notWriter,
    close: () => db.close(),
  };
}

/** `:memory:` for tests. `workspaceId` overrides the stored one, which tests use to model a second workspace. A new store
 * takes the organisation id of the people.db beside it (SPEC-P6 T §3.2), else mints one. */
export function openPlatformDb(location: string, options: { workspaceId?: string; writer?: PlatformWriter } = {}): PlatformDb {
  if (options.writer === "app") return openForReading(location, options.workspaceId);
  if (location !== ":memory:") {
    mkdirSync(dirname(location), { recursive: true, mode: 0o700 });
    closeSync(openSync(location, "a", 0o600));
    chmodSync(location, 0o600);
  }
  const db = new DatabaseSync(location);
  try {
    if (location !== ":memory:") {
      db.exec("PRAGMA journal_mode = WAL");
      db.exec("PRAGMA synchronous = FULL");
    }
    db.exec("PRAGMA foreign_keys = ON");
    db.exec("PRAGMA busy_timeout = 5000");
    db.exec(SCHEMA);
    addMissingColumns(db, "access_teams", { description: "TEXT NOT NULL DEFAULT ''", color: "TEXT" });
    db.exec(SEMANTIC_SCHEMA);
    for (const [table, columns] of Object.entries(SEMANTIC_COLUMNS)) addMissingColumns(db, table, columns);
  } catch (error) {
    db.close();
    throw error;
  }
  const stored = db.prepare("SELECT value FROM platform_meta WHERE key = 'workspace_id'").get() as { value: string } | undefined;
  const workspaceId = options.workspaceId ?? stored?.value ?? peopleWorkspaceId(location) ?? `ws_${randomUUID()}`;
  if (!stored && !options.workspaceId) db.prepare("INSERT INTO platform_meta (key, value) VALUES ('workspace_id', ?)").run(workspaceId);
  let depth = 0;
  return {
    db,
    workspaceId,
    writer: "here",
    transaction<T>(fn: () => T): T {
      if (depth > 0) return fn();
      depth++;
      db.exec("BEGIN IMMEDIATE");
      try {
        const result = fn();
        db.exec("COMMIT");
        return result;
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      } finally {
        depth--;
      }
    },
    ...scopedStatements(db, workspaceId),
    close: () => db.close(),
  };
}

export const platformDbPath = (dataDir: string) => join(dataDir, PLATFORM_DB_FILE);

export const parseJson = <T>(text: string | null | undefined, fallback: T): T => {
  if (text === null || text === undefined) return fallback;
  try { return JSON.parse(text) as T; } catch { return fallback; }
};
