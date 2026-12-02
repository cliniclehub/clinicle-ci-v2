// The index of semantic workflow runs: one row per onboarding run or question, with where it stands, what it waits for,
// how long each step took and what the model cost. The workflow's own state lives in the checkpoints; this is what a
// person and the API read. A waiting run is never listed as completed.
import { randomUUID } from "node:crypto";

import type { SemanticRun } from "../../../shared/semantic.ts";
import type { PlatformDb } from "../db.ts";
import { principalLabel, type Principal } from "../principal.ts";

interface Row {
  id: string; kind: SemanticRun["kind"]; status: SemanticRun["status"]; requested_by: string; actor_json: string; connector_id: string | null; objects_json: string;
  mapping_set_id: string | null; step: string; summary_json: string; error_json: string | null; metrics_json: string; idempotency_key: string | null;
  created_at: number; updated_at: number; expires_at: number | null;
}

/** A question that waits for the data team is kept this long for its asker to resume. */
export const ANALYTICS_WAIT_DAYS = 7;
/** An onboarding run that waits for people is kept this long. */
export const ONBOARDING_WAIT_DAYS = 90;
/** Finished runs are listed this long; the audit log keeps what happened. */
export const RUN_RETENTION_DAYS = 180;

export type RunStore = ReturnType<typeof createRunStore>;

export function createRunStore(platform: PlatformDb, now: () => number = Date.now) {
  const ws = platform.workspaceId;
  const emptyMetrics = (): SemanticRun["metrics"] => ({ nodes: {}, modelCalls: 0, promptTokens: 0, outputTokens: 0 });
  const view = (row: Row): SemanticRun => ({
    id: row.id, kind: row.kind, status: row.status, requestedBy: row.requested_by, connectorId: row.connector_id, objects: JSON.parse(row.objects_json) as string[],
    mappingSetId: row.mapping_set_id, step: row.step, summary: JSON.parse(row.summary_json) as SemanticRun["summary"],
    error: row.error_json ? JSON.parse(row.error_json) as SemanticRun["error"] : null, metrics: { ...emptyMetrics(), ...(JSON.parse(row.metrics_json) as Partial<SemanticRun["metrics"]>) },
    createdAt: row.created_at, updatedAt: row.updated_at, expiresAt: row.expires_at,
  });
  const rowOf = (id: string) => platform.get<Row>("SELECT * FROM semantic_runs WHERE workspace_id = ? AND id = ?", ws, id);

  return {
    get: (id: string) => { const row = rowOf(id); return row ? view(row) : null; },
    actorOf: (id: string) => { const row = rowOf(id); return row ? JSON.parse(row.actor_json) as Principal : null; },
    list(filter: { kind?: SemanticRun["kind"]; requestedBy?: string; limit?: number } = {}): SemanticRun[] {
      return platform.all<Row>(`SELECT * FROM semantic_runs WHERE workspace_id = ?${filter.kind ? " AND kind = ?" : ""}${filter.requestedBy ? " AND requested_by = ?" : ""} ORDER BY created_at DESC, rowid DESC LIMIT ?`,
        ws, ...(filter.kind ? [filter.kind] : []), ...(filter.requestedBy ? [filter.requestedBy] : []), Math.min(filter.limit ?? 50, 200)).map(view);
    },
    /** A new run, or the one already started under the same idempotency key. */
    create(input: { kind: SemanticRun["kind"]; actor: Principal; connectorId?: string | null; objects?: string[]; mappingSetId?: string | null; idempotencyKey?: string }): { run: SemanticRun; created: boolean } {
      if (input.idempotencyKey) {
        const existing = platform.get<Row>("SELECT * FROM semantic_runs WHERE workspace_id = ? AND idempotency_key = ?", ws, input.idempotencyKey);
        if (existing) return { run: view(existing), created: false };
      }
      const id = `${input.kind === "onboarding" ? "onb" : "ask"}_${randomUUID()}`;
      platform.run(`INSERT INTO semantic_runs (id, workspace_id, kind, status, requested_by, actor_json, connector_id, objects_json, mapping_set_id, idempotency_key, created_at, updated_at)
        VALUES (?, ?, ?, 'running', ?, ?, ?, ?, ?, ?, ?, ?)`, id, ws, input.kind, principalLabel(input.actor), JSON.stringify(input.actor), input.connectorId ?? null,
      JSON.stringify(input.objects ?? []), input.mappingSetId ?? null, input.idempotencyKey ?? null, now(), now());
      return { run: view(rowOf(id)!), created: true };
    },
    update(id: string, fields: { status?: SemanticRun["status"]; step?: string; summary?: SemanticRun["summary"]; error?: SemanticRun["error"]; expiresAt?: number | null; mappingSetId?: string | null }) {
      const row = rowOf(id);
      if (!row) return;
      platform.run("UPDATE semantic_runs SET status = ?, step = ?, summary_json = ?, error_json = ?, expires_at = ?, mapping_set_id = ?, updated_at = ? WHERE workspace_id = ? AND id = ?",
        fields.status ?? row.status, fields.step ?? row.step, fields.summary ? JSON.stringify({ ...(JSON.parse(row.summary_json) as object), ...fields.summary }) : row.summary_json,
        fields.error === undefined ? row.error_json : fields.error ? JSON.stringify(fields.error) : null, fields.expiresAt === undefined ? row.expires_at : fields.expiresAt,
        fields.mappingSetId === undefined ? row.mapping_set_id : fields.mappingSetId, now(), ws, id);
    },
    /** Adds what one node took, and what the model cost inside it. */
    measure(id: string, node: string, ms: number, model?: { calls: number; promptTokens: number; outputTokens: number }) {
      const row = rowOf(id);
      if (!row) return;
      const metrics = { ...emptyMetrics(), ...(JSON.parse(row.metrics_json) as Partial<SemanticRun["metrics"]>) };
      metrics.nodes[node] = (metrics.nodes[node] ?? 0) + Math.max(Math.round(ms), 0);
      if (model) { metrics.modelCalls += model.calls; metrics.promptTokens += model.promptTokens; metrics.outputTokens += model.outputTokens; }
      platform.run("UPDATE semantic_runs SET metrics_json = ?, step = ? WHERE workspace_id = ? AND id = ?", JSON.stringify(metrics), node, ws, id);
    },
    /** Runs that waited past their date, and finished runs past retention. Returns the threads whose checkpoints can go. */
    sweep(): { expired: string[]; removed: string[] } {
      const expired = platform.all<{ id: string }>("SELECT id FROM semantic_runs WHERE workspace_id = ? AND status IN ('needs_clarification', 'pending_approval', 'running') AND expires_at IS NOT NULL AND expires_at < ?", ws, now()).map(({ id }) => id);
      for (const id of expired) platform.run("UPDATE semantic_runs SET status = 'expired', updated_at = ? WHERE workspace_id = ? AND id = ?", now(), ws, id);
      const cutoff = now() - RUN_RETENTION_DAYS * 86_400_000;
      const removed = platform.all<{ id: string }>("SELECT id FROM semantic_runs WHERE workspace_id = ? AND status IN ('completed', 'failed', 'cancelled', 'expired', 'blocked') AND updated_at < ?", ws, cutoff).map(({ id }) => id);
      for (const id of removed) platform.run("DELETE FROM semantic_runs WHERE workspace_id = ? AND id = ?", ws, id);
      return { expired, removed };
    },
  };
}
