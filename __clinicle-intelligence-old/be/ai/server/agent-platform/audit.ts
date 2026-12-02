import type { AuditRow } from "../../shared/agent-platform.ts";
import { readCut, scrubHeldSecrets } from "../../shared/redact.ts";
import { writesHere, type PlatformDb } from "./db.ts";
import { principalLabel, type Principal } from "./principal.ts";

export interface AuditEvent {
  actor: Principal | string;
  action: string;
  targetKind: string;
  targetId: string;
  outcome: AuditRow["outcome"];
  /** Ids, counts, hashes and reasons only: never document text, query results or memory content. */
  detail?: Record<string, unknown>;
}

export type Audit = ReturnType<typeof createAudit>;

/** The row of a document added to the glossary keeps its version cut to this (semantic/retrieval.ts addDocument). */
export const DOCUMENT_VERSION_CUT = 40;

/** `value` as JSON text, no held value in it: its texts, numbers and keys are masked before they are written, where an
 * escape would hide one from the masking. They are looked at together first, so a value holding none costs one masking
 * and is written as it was (`masked` false). Two keys that mask to the same text leave the last of them. */
export function writtenMasked(value: unknown, indent?: number): { json: string; masked: boolean } {
  const parts: string[] = [];
  const json = JSON.stringify(value, (key, item: unknown) => {
    parts.push(key);
    if (typeof item === "string" || typeof item === "number") parts.push(String(item));
    return item;
  }, indent);
  const all = parts.join("\u0000");
  if (scrubHeldSecrets(all) === all) return { json, masked: false };
  return { masked: true, json: JSON.stringify(value, (_key, item: unknown) => {
    if (typeof item === "string") return scrubHeldSecrets(item);
    if (typeof item === "number") return scrubHeldSecrets(String(item)) === String(item) ? item : scrubHeldSecrets(String(item));
    if (!item || typeof item !== "object" || Array.isArray(item) || Object.keys(item).every((key) => scrubHeldSecrets(key) === key)) return item;
    return Object.fromEntries(Object.entries(item).map(([key, inner]) => [scrubHeldSecrets(key), inner]));
  }, indent) };
}

/** One row as `record` writes it, for the store's writer when that is the Python app (python-app/platform-writer.ts). */
export interface AuditRowWrite {
  at: number;
  actor: string;
  action: string;
  targetKind: string;
  targetId: string;
  outcome: AuditRow["outcome"];
  detail: Record<string, unknown>;
}

/** `forward`: in "app" mode, where each row goes instead (it is written there, so `record` knows no id and answers 0);
 * without it, a row recorded in "app" mode throws PlatformStoreNotWriter as every other write does. */
export function createAudit(platform: PlatformDb, now: () => number = Date.now, forward?: (row: AuditRowWrite) => void) {
  return {
    record(event: AuditEvent): number {
      const actor = typeof event.actor === "string" ? event.actor : principalLabel(event.actor);
      // Security invariant: a row's target id and its detail are masked here, where each row passes, whether it is
      // written to the store or forwarded to the Python app. A caller that cuts a text masks it first. The same detail
      // object when nothing in it is held.
      const targetId = scrubHeldSecrets(event.targetId);
      const given = event.detail ?? {};
      const { json, masked } = writtenMasked(given);
      const detail = masked ? JSON.parse(json) as Record<string, unknown> : given;
      if (!writesHere(platform) && forward) {
        forward({ at: now(), actor, action: event.action, targetKind: event.targetKind, targetId, outcome: event.outcome, detail });
        return 0;
      }
      const result = platform.run(
        "INSERT INTO audit_events (workspace_id, at, actor, action, target_kind, target_id, outcome, detail_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        platform.workspaceId, now(), actor, event.action, event.targetKind, targetId, event.outcome, json,
      );
      return Number(result.lastInsertRowid);
    },
    /** Added in V2 (V1 kept every row): drops events older than the retention window, which the server sets to the
     * decision log's (decisions.retentionDays, default 180 days). Returns how many went. */
    prune(retentionDays: number, at = now()): number {
      if (!Number.isFinite(retentionDays) || retentionDays < 1) return 0;
      return Number(platform.run("DELETE FROM audit_events WHERE workspace_id = ? AND at < ?", platform.workspaceId, at - retentionDays * 86_400_000).changes);
    },
    list(filter: { targetKind?: string; targetId?: string; action?: string; limit?: number; before?: number } = {}): AuditRow[] {
      const where = ["workspace_id = ?"];
      const params: (string | number)[] = [platform.workspaceId];
      if (filter.targetKind) { where.push("target_kind = ?"); params.push(filter.targetKind); }
      if (filter.targetId) { where.push("target_id = ?"); params.push(filter.targetId); }
      if (filter.action) { where.push("action = ?"); params.push(filter.action); }
      if (filter.before) { where.push("id < ?"); params.push(filter.before); }
      const limit = Math.min(Math.max(filter.limit ?? 100, 1), 500);
      return platform.all<{ id: number; at: number; actor: string; action: string; target_kind: string; target_id: string; outcome: AuditRow["outcome"]; detail_json: string }>(
        `SELECT * FROM audit_events WHERE ${where.join(" AND ")} ORDER BY id DESC LIMIT ${limit}`, ...params,
      ).map((row) => {
        const detail = JSON.parse(row.detail_json) as Record<string, unknown>;
        // A value held since the row was written may have left its first part at the version's cut: hidden as the row
        // is read, and the row stays as written (DECISIONS 108).
        if (row.action === "semantic.document") detail.version = readCut(detail.version, DOCUMENT_VERSION_CUT);
        return { id: row.id, at: row.at, actor: row.actor, action: row.action, targetKind: row.target_kind, targetId: row.target_id, outcome: row.outcome, detail };
      });
    },
  };
}
