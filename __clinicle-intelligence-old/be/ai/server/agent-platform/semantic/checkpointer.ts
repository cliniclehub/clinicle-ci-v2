// LangGraph's checkpoints in agent-platform.db, so a workflow that waits for a person survives a restart of the server.
// It is the same file the semantic registry lives in (one backup, one retention rule) and it goes through node:sqlite like
// the rest of the platform, so the upstream SQLite saver and its native driver are not needed. Rows are namespaced by
// workspace: a thread id from another workspace finds nothing. Workflow state holds ids, statuses and counts only (the
// graphs keep query rows and sampled values out of it), so nothing here is customer data.
import type { RunnableConfig } from "@langchain/core/runnables";
import {
  BaseCheckpointSaver, WRITES_IDX_MAP, compareWritesSortKeys, copyCheckpoint, getCheckpointId, writesSortKey,
  type ChannelVersions, type Checkpoint, type CheckpointListOptions, type CheckpointMetadata, type CheckpointPendingWrite, type CheckpointTuple, type PendingWrite,
} from "@langchain/langgraph-checkpoint";

import type { PlatformDb } from "../db.ts";

interface CheckpointRow {
  thread_id: string; checkpoint_ns: string; checkpoint_id: string; parent_checkpoint_id: string | null;
  checkpoint_type: string; checkpoint: Uint8Array; metadata_type: string; metadata: Uint8Array;
}
interface WriteRow { task_id: string; idx: number; channel: string; value_type: string; value: Uint8Array; task_path: string }

/** A special write (an interrupt, a resume, an error) takes its slot over; the upsert leaves another workspace's row alone. */
const REPLACE_WRITE = "DO UPDATE SET channel = excluded.channel, value_type = excluded.value_type, value = excluded.value, task_path = excluded.task_path WHERE graph_writes.workspace_id = :ws";

const threadOf = (config: RunnableConfig): string | undefined => {
  const value = config.configurable?.thread_id as unknown;
  return typeof value === "string" && value ? value : undefined;
};
const namespaceOf = (config: RunnableConfig): string => {
  const value = config.configurable?.checkpoint_ns as unknown;
  return typeof value === "string" ? value : "";
};

export class PlatformCheckpointSaver extends BaseCheckpointSaver {
  private readonly platform: PlatformDb;
  private readonly now: () => number;

  constructor(platform: PlatformDb, now: () => number = Date.now) {
    super();
    this.platform = platform;
    this.now = now;
  }

  private async tupleOf(row: CheckpointRow): Promise<CheckpointTuple> {
    const ws = this.platform.workspaceId;
    const writes = this.platform.all<WriteRow>(`SELECT task_id, idx, channel, value_type, value, task_path FROM graph_writes
      WHERE workspace_id = ? AND thread_id = ? AND checkpoint_ns = ? AND checkpoint_id = ?`, ws, row.thread_id, row.checkpoint_ns, row.checkpoint_id)
      .sort((a, b) => compareWritesSortKeys(writesSortKey(a.task_path, a.task_id, a.idx), writesSortKey(b.task_path, b.task_id, b.idx)));
    const pendingWrites: CheckpointPendingWrite[] = [];
    for (const write of writes) pendingWrites.push([write.task_id, write.channel, await this.serde.loadsTyped(write.value_type, write.value)]);
    const configurable = { thread_id: row.thread_id, checkpoint_ns: row.checkpoint_ns };
    return {
      config: { configurable: { ...configurable, checkpoint_id: row.checkpoint_id } },
      checkpoint: await this.serde.loadsTyped(row.checkpoint_type, row.checkpoint) as Checkpoint,
      metadata: await this.serde.loadsTyped(row.metadata_type, row.metadata) as CheckpointMetadata,
      pendingWrites,
      ...(row.parent_checkpoint_id ? { parentConfig: { configurable: { ...configurable, checkpoint_id: row.parent_checkpoint_id } } } : {}),
    };
  }

  async getTuple(config: RunnableConfig): Promise<CheckpointTuple | undefined> {
    const thread = threadOf(config);
    if (!thread) return undefined;
    const id = getCheckpointId(config);
    const row = id
      ? this.platform.get<CheckpointRow>("SELECT * FROM graph_checkpoints WHERE workspace_id = ? AND thread_id = ? AND checkpoint_ns = ? AND checkpoint_id = ?",
        this.platform.workspaceId, thread, namespaceOf(config), id)
      : this.platform.get<CheckpointRow>("SELECT * FROM graph_checkpoints WHERE workspace_id = ? AND thread_id = ? AND checkpoint_ns = ? ORDER BY checkpoint_id DESC LIMIT 1",
        this.platform.workspaceId, thread, namespaceOf(config));
    return row ? this.tupleOf(row) : undefined;
  }

  async *list(config: RunnableConfig, options?: CheckpointListOptions): AsyncGenerator<CheckpointTuple> {
    const thread = threadOf(config);
    if (!thread) return;
    const where = ["workspace_id = ?", "thread_id = ?"];
    const params: Array<string | number> = [this.platform.workspaceId, thread];
    if (config.configurable?.checkpoint_ns !== undefined) { where.push("checkpoint_ns = ?"); params.push(namespaceOf(config)); }
    const only = getCheckpointId(config);
    if (only) { where.push("checkpoint_id = ?"); params.push(only); }
    const before = options?.before ? getCheckpointId(options.before) : "";
    if (before) { where.push("checkpoint_id < ?"); params.push(before); }
    let left = options?.limit ?? Infinity;
    for (const row of this.platform.all<CheckpointRow>(`SELECT * FROM graph_checkpoints WHERE ${where.join(" AND ")} ORDER BY checkpoint_id DESC`, ...params)) {
      if (left <= 0) return;
      const tuple = await this.tupleOf(row);
      const metadata = (tuple.metadata ?? {}) as Record<string, unknown>;
      if (options?.filter && !Object.entries(options.filter).every(([key, value]) => metadata[key] === value)) continue;
      left--;
      yield tuple;
    }
  }

  async put(config: RunnableConfig, checkpoint: Checkpoint, metadata: CheckpointMetadata, _newVersions: ChannelVersions): Promise<RunnableConfig> {
    const thread = threadOf(config);
    if (!thread) throw new Error("A workflow checkpoint needs a thread id.");
    const namespace = namespaceOf(config);
    const [[checkpointType, serialized], [metadataType, serializedMetadata]] = await Promise.all([this.serde.dumpsTyped(copyCheckpoint(checkpoint)), this.serde.dumpsTyped(metadata)]);
    this.platform.run(`INSERT INTO graph_checkpoints (workspace_id, thread_id, checkpoint_ns, checkpoint_id, parent_checkpoint_id, checkpoint_type, checkpoint, metadata_type, metadata, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(workspace_id, thread_id, checkpoint_ns, checkpoint_id) DO UPDATE SET
      checkpoint_type = excluded.checkpoint_type, checkpoint = excluded.checkpoint, metadata_type = excluded.metadata_type, metadata = excluded.metadata WHERE graph_checkpoints.workspace_id = :ws`,
    this.platform.workspaceId, thread, namespace, checkpoint.id, getCheckpointId(config) || null, checkpointType, serialized, metadataType, serializedMetadata, this.now());
    return { configurable: { thread_id: thread, checkpoint_ns: namespace, checkpoint_id: checkpoint.id } };
  }

  async putWrites(config: RunnableConfig, writes: PendingWrite[], taskId: string, taskPath?: string): Promise<void> {
    const thread = threadOf(config);
    const id = getCheckpointId(config);
    if (!thread || !id) throw new Error("Workflow writes need a thread id and a checkpoint id.");
    const namespace = namespaceOf(config);
    const serialized = await Promise.all(writes.map(async ([channel, value], index) => ({ channel, index: WRITES_IDX_MAP[channel] ?? index, typed: await this.serde.dumpsTyped(value) })));
    this.platform.transaction(() => {
      for (const { channel, index, typed: [type, value] } of serialized) {
        // An ordinary write is kept as first written; a special one (an interrupt, a resume, an error) replaces its slot.
        this.platform.run(`INSERT INTO graph_writes (workspace_id, thread_id, checkpoint_ns, checkpoint_id, task_id, idx, channel, value_type, value, task_path)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(workspace_id, thread_id, checkpoint_ns, checkpoint_id, task_id, idx) ${index >= 0 ? "DO NOTHING" : REPLACE_WRITE}`,
        this.platform.workspaceId, thread, namespace, id, taskId, index, channel, type, value, taskPath ?? "");
      }
    });
  }

  /** Whether anything can be resumed for this thread. */
  has(threadId: string): boolean {
    return Boolean(this.platform.get("SELECT 1 AS found FROM graph_checkpoints WHERE workspace_id = ? AND thread_id = ?", this.platform.workspaceId, threadId));
  }

  async deleteThread(threadId: string): Promise<void> {
    this.platform.transaction(() => {
      // The `_py` tables are the Python app's checkpoints (checkpoint.py): only it makes them.
      for (const table of ["graph_writes", "graph_checkpoints", "graph_writes_py", "graph_checkpoints_py"]) {
        if (this.platform.get("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?", table)) {
          this.platform.run(`DELETE FROM ${table} WHERE workspace_id = ? AND thread_id = ?`, this.platform.workspaceId, threadId);
        }
      }
    });
  }

  /** Keeps a waiting thread's latest checkpoint and drops the steps before it, which nothing resumes from. */
  compact(threadId: string): void {
    const ws = this.platform.workspaceId;
    const latest = this.platform.get<{ checkpoint_id: string }>("SELECT checkpoint_id FROM graph_checkpoints WHERE workspace_id = ? AND thread_id = ? AND checkpoint_ns = '' ORDER BY checkpoint_id DESC LIMIT 1", ws, threadId);
    if (!latest) return;
    this.platform.transaction(() => {
      this.platform.run("DELETE FROM graph_writes WHERE workspace_id = ? AND thread_id = ? AND checkpoint_id < ?", ws, threadId, latest.checkpoint_id);
      this.platform.run("DELETE FROM graph_checkpoints WHERE workspace_id = ? AND thread_id = ? AND checkpoint_id < ?", ws, threadId, latest.checkpoint_id);
    });
  }
}
