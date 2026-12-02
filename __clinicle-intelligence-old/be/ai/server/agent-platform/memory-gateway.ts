import { createHash, randomUUID } from "node:crypto";

import type { AccessTeam, Classification, LongTermScope } from "../../shared/agent-platform.ts";
import { terms } from "./memory-terms.ts";
import { scrubHeldSecrets } from "../../shared/redact.ts";
import { redactSecretsInText } from "../redact.ts";
import type { Audit } from "./audit.ts";
import type { PlatformDb } from "./db.ts";
import { classificationRank, PlatformError, teamsOf, type Principal } from "./principal.ts";

export type MemoryType = "long_term" | "episodic";

/** What the caller's bot configuration lets it do with one memory type, already intersected with the principal. */
export interface MemoryPolicy {
  type: MemoryType;
  read: boolean;
  write: boolean;
  scopes: readonly LongTermScope[];
  /** Empty: any collection. */
  collections: readonly string[];
  retentionDays: number | null;
}

/** The trusted runtime identity of a memory operation: never built from a request body. */
export interface MemoryActor {
  principal: Principal;
  botId: string;
  policy: MemoryPolicy;
}

export interface MemoryRecordView {
  id: string;
  type: MemoryType;
  scope: LongTermScope;
  collection: string;
  content: string;
  classification: Classification;
  confidence: number;
  createdAt: number;
  updatedAt: number;
  expiresAt: number | null;
  botId: string;
  provenance: Record<string, unknown>;
}

interface Row {
  id: string; memory_type: MemoryType; scope: LongTermScope; owner_ref: string; bot_id: string; collection: string; content: string;
  content_hash: string; classification: Classification; source_spaces_json: string; provenance_json: string; confidence: number;
  status: string; created_at: number; updated_at: number; expires_at: number | null; created_by: string;
}

type Writer = Record<string, unknown> & { botId: string };
type Provenance = Record<string, unknown> & { alsoBy?: Writer[] };

const MAX_CONTENT = 2_000;
const normalize = (text: string) => text.normalize("NFKC").replace(/\s+/gu, " ").trim();
const hashOf = (text: string) => createHash("sha256").update(normalize(text).toLowerCase()).digest("hex");

export type MemoryGateway = ReturnType<typeof createMemoryGateway>;

export function createMemoryGateway(deps: {
  platform: PlatformDb;
  audit: Audit;
  teams: () => readonly AccessTeam[];
  /** Live: a memory derived from a knowledge space is readable only while the reader may still read that space. */
  spaceReadable: (spaceId: string, principal: Principal) => boolean;
  /** A clinic server (merge E2): a write from a conversation that used finance or restricted data, or by a bot that
   * reaches such a connection, is restricted whatever the turn's taint says, so only the person's own memory keeps it. */
  restrictedWrite?: (botId: string, threadId: string | undefined) => boolean;
  now?: () => number;
}) {
  const { platform, audit } = deps;
  const now = deps.now ?? Date.now;
  const ws = platform.workspaceId;

  function ownerRef(actor: MemoryActor, scope: LongTermScope, team?: string): string {
    if (actor.principal.kind === "system") throw new PlatformError(403, "Memory needs a person; this request acts for nobody.");
    if (scope === "user") return actor.principal.id;
    if (scope === "organization") return "organization";
    const mine = teamsOf(actor.principal, deps.teams());
    const chosen = team ?? (mine.length === 1 ? mine[0] : undefined);
    if (!chosen || !mine.includes(chosen)) throw new PlatformError(403, mine.length ? `Name one of your teams: ${mine.join(", ")}.` : "You are not in a team, so team memory is not available.");
    return chosen;
  }

  function readable(row: Row, actor: MemoryActor): boolean {
    const { principal, policy } = actor;
    if (row.status !== "active" || row.memory_type !== policy.type || !policy.read || !policy.scopes.includes(row.scope)) return false;
    if (row.expires_at !== null && row.expires_at <= now()) return false;
    if (policy.collections.length && !policy.collections.includes(row.collection)) return false;
    if (principal.kind === "system") return false;
    if (row.scope === "user" && row.owner_ref !== principal.id) return false;
    if (row.scope === "team" && !teamsOf(principal, deps.teams()).includes(row.owner_ref)) return false;
    return (JSON.parse(row.source_spaces_json) as string[]).every((space) => deps.spaceReadable(space, principal));
  }

  /** `alsoBy` is the other agents told the same text, for `forgetBot`: kept with the provenance, never shown. */
  const toView = (row: Row): MemoryRecordView => {
    const provenance = JSON.parse(row.provenance_json) as Provenance;
    delete provenance?.alsoBy;
    return {
      id: row.id, type: row.memory_type, scope: row.scope, collection: row.collection, content: row.content, classification: row.classification,
      confidence: row.confidence, createdAt: row.created_at, updatedAt: row.updated_at, expiresAt: row.expires_at, botId: row.bot_id, provenance,
    };
  };

  function candidates(actor: MemoryActor): Row[] {
    const owners = ["organization", ...(actor.principal.kind === "system" ? [] : [actor.principal.id]), ...teamsOf(actor.principal, deps.teams())];
    return platform.all<Row>(`SELECT * FROM memory_records WHERE workspace_id = ? AND memory_type = ? AND status = 'active' AND owner_ref IN (${owners.map(() => "?").join(",")})
      ORDER BY updated_at DESC LIMIT 2000`, ws, actor.policy.type, ...owners);
  }

  return {
    write(actor: MemoryActor, input: {
      scope: LongTermScope; team?: string; collection?: string; content: string; classification: Classification;
      sourceSpaces?: readonly string[]; provenance: Record<string, unknown>; confidence?: number; supersedes?: string;
    }): { record: MemoryRecordView; deduplicated: boolean } {
      const { principal, policy, botId } = actor;
      const refuse = (reason: string): never => {
        audit.record({ actor: principal, action: `memory.${policy.type}.write`, targetKind: "bot", targetId: botId, outcome: "denied", detail: { scope: input.scope, reason } });
        throw new PlatformError(403, reason);
      };
      if (!policy.write) refuse("This bot may not write this kind of memory.");
      if (!policy.scopes.includes(input.scope)) refuse(`This bot may not write ${input.scope} memory.`);
      const threadId = typeof input.provenance.threadId === "string" ? input.provenance.threadId : undefined;
      if (deps.restrictedWrite?.(botId, threadId) && classificationRank(input.classification) < classificationRank("restricted")) input = { ...input, classification: "restricted" };
      if (input.scope === "organization" && !principal.admin) refuse("Only a workspace administrator's conversation can add organization memory.");
      if (input.scope !== "user" && classificationRank(input.classification) >= classificationRank("restricted")) refuse("Restricted information can only be kept as your own memory.");
      const collection = (input.collection ?? "").trim();
      if (policy.collections.length && !policy.collections.includes(collection)) refuse(`Choose one of this bot's memory collections: ${policy.collections.join(", ")}.`);
      for (const space of input.sourceSpaces ?? []) if (!deps.spaceReadable(space, principal)) refuse("A source this memory comes from is no longer available to you.");
      // A held value is masked before the text is tidied, after which it is no longer found.
      const content = redactSecretsInText(normalize(scrubHeldSecrets(input.content))).slice(0, MAX_CONTENT);
      if (!content) throw new PlatformError(400, "Say what to remember.");
      const owner = ownerRef(actor, input.scope, input.team);
      const hash = hashOf(content);
      const at = now();
      const expires = policy.retentionDays ? at + policy.retentionDays * 86_400_000 : null;
      const duplicate = platform.get<Row>(`SELECT * FROM memory_records WHERE workspace_id = ? AND memory_type = ? AND scope = ? AND owner_ref = ? AND collection = ?
        AND content_hash = ? AND status = 'active'`, ws, policy.type, input.scope, owner, collection, hash);
      const writer: Writer = { ...input.provenance, botId, writtenFor: principal.id };
      if (duplicate && readable(duplicate, actor)) {
        const kept = JSON.parse(duplicate.provenance_json) as Provenance;
        const known = duplicate.bot_id === botId || kept.alsoBy?.some((other) => other.botId === botId);
        const provenance = known ? duplicate.provenance_json : JSON.stringify({ ...kept, alsoBy: [...kept.alsoBy ?? [], writer] });
        platform.run("UPDATE memory_records SET updated_at = ?, expires_at = ?, provenance_json = ? WHERE workspace_id = :ws AND id = ?", at, expires, provenance, duplicate.id);
        audit.record({ actor: principal, action: `memory.${policy.type}.write`, targetKind: "memory", targetId: duplicate.id, outcome: "allowed", detail: { scope: input.scope, deduplicated: true } });
        return { record: toView({ ...duplicate, updated_at: at, expires_at: expires }), deduplicated: true };
      }
      const id = `mem_${randomUUID()}`;
      platform.transaction(() => {
        if (input.supersedes) {
          const previous = platform.get<Row>("SELECT * FROM memory_records WHERE workspace_id = ? AND id = ?", ws, input.supersedes);
          if (!previous || !readable(previous, actor) || previous.scope !== input.scope) refuse("The memory to replace is not one you can change.");
          platform.run("UPDATE memory_records SET status = 'superseded', updated_at = ? WHERE workspace_id = :ws AND id = ?", at, input.supersedes!);
        }
        platform.run(`INSERT INTO memory_records (id, workspace_id, memory_type, scope, owner_ref, bot_id, collection, content, content_hash, classification,
          source_spaces_json, provenance_json, confidence, status, supersedes_id, created_by, created_at, updated_at, expires_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, ?, ?)`,
        id, ws, policy.type, input.scope, owner, botId, collection, content, hash, input.classification, JSON.stringify([...new Set(input.sourceSpaces ?? [])]),
        JSON.stringify(writer), Math.min(Math.max(input.confidence ?? 1, 0), 1),
        input.supersedes ?? null, principal.email ?? principal.id, at, at, expires);
      });
      audit.record({ actor: principal, action: `memory.${policy.type}.write`, targetKind: "memory", targetId: id, outcome: "allowed",
        detail: { scope: input.scope, classification: input.classification, sources: input.sourceSpaces?.length ?? 0, supersedes: input.supersedes ?? null } });
      return { record: toView(platform.get<Row>("SELECT * FROM memory_records WHERE workspace_id = :ws AND id = ?", id)!), deduplicated: false };
    },
    get(actor: MemoryActor, id: string): MemoryRecordView | null {
      const row = platform.get<Row>("SELECT * FROM memory_records WHERE workspace_id = ? AND id = ?", ws, id);
      const allowed = Boolean(row && readable(row, actor));
      audit.record({ actor: actor.principal, action: `memory.${actor.policy.type}.get`, targetKind: "memory", targetId: id, outcome: allowed ? "allowed" : "denied" });
      return allowed ? toView(row!) : null;
    },
    search(actor: MemoryActor, filters: { query?: string; scope?: LongTermScope; collection?: string; limit?: number }): MemoryRecordView[] {
      const { principal, policy } = actor;
      if (!policy.read) {
        audit.record({ actor: principal, action: `memory.${policy.type}.search`, targetKind: "bot", targetId: actor.botId, outcome: "denied" });
        throw new PlatformError(403, "This bot may not read this kind of memory.");
      }
      const wanted = new Set(terms(filters.query ?? ""));
      const rows = candidates(actor).filter((row) => readable(row, actor) && (!filters.scope || row.scope === filters.scope) &&
        (filters.collection === undefined || row.collection === filters.collection));
      const scored = rows.map((row) => {
        const words = terms(row.content);
        const score = wanted.size ? words.filter((word) => wanted.has(word)).length / Math.sqrt(words.length + 1) : 1;
        return { row, score };
      }).filter(({ score }) => score > 0).sort((a, b) => b.score - a.score || b.row.updated_at - a.row.updated_at);
      const limit = Math.min(Math.max(filters.limit ?? 8, 1), 25);
      const results = scored.slice(0, limit).map(({ row }) => toView(row));
      audit.record({ actor: principal, action: `memory.${policy.type}.search`, targetKind: "bot", targetId: actor.botId, outcome: "allowed", detail: { results: results.length } });
      return results;
    },
    /** The record's owner, a team member for team memory, or an administrator for organization memory. The text is
     * erased; the row stays as an audit tombstone. */
    delete(actor: MemoryActor, id: string): boolean {
      const row = platform.get<Row>("SELECT * FROM memory_records WHERE workspace_id = ? AND id = ?", ws, id);
      const mayDelete = Boolean(row && row.status === "active" && (
        (row.scope === "user" && row.owner_ref === actor.principal.id) ||
        (row.scope === "team" && teamsOf(actor.principal, deps.teams()).includes(row.owner_ref)) ||
        (row.scope === "organization" && actor.principal.admin)));
      audit.record({ actor: actor.principal, action: "memory.delete", targetKind: "memory", targetId: id, outcome: mayDelete ? "allowed" : "denied" });
      if (!mayDelete) return false;
      platform.run("UPDATE memory_records SET status = 'deleted', content = '', content_hash = '', provenance_json = '{}', updated_at = ? WHERE workspace_id = :ws AND id = ?", now(), id);
      return true;
    },
    /** What was written through a deleted bot, in every scope: erased as `delete` erases it, unless another agent was
     * told the same text, whose record it then is. */
    forgetBot(botId: string) {
      platform.transaction(() => {
        const rows = platform.all<Row>(`SELECT * FROM memory_records WHERE workspace_id = ? AND status != 'deleted'
          AND (bot_id = ? OR json_type(provenance_json, '$.alsoBy') IS NOT NULL)`, ws, botId);
        for (const row of rows) {
          const { alsoBy = [], ...own } = JSON.parse(row.provenance_json) as Provenance;
          const others = alsoBy.filter((other) => other.botId !== botId);
          const [owner, ...rest] = row.bot_id === botId ? others : [own, ...others];
          if (!owner) {
            platform.run("UPDATE memory_records SET status = 'deleted', content = '', content_hash = '', provenance_json = '{}', updated_at = ? WHERE workspace_id = :ws AND id = ?", now(), row.id);
          } else if (row.bot_id === botId || others.length !== alsoBy.length) {
            platform.run("UPDATE memory_records SET bot_id = ?, provenance_json = ? WHERE workspace_id = :ws AND id = ?",
              row.bot_id === botId ? (owner as Writer).botId : row.bot_id, JSON.stringify(rest.length ? { ...owner, alsoBy: rest } : owner), row.id);
          }
        }
      });
    },
    /** A person's own records across bots, for the person's memory page. */
    mine(principal: Principal): MemoryRecordView[] {
      if (principal.kind === "system") return [];
      return platform.all<Row>("SELECT * FROM memory_records WHERE workspace_id = ? AND scope = 'user' AND owner_ref = ? AND status = 'active' ORDER BY updated_at DESC LIMIT 500", ws, principal.id)
        .map(toView);
    },
    /** Expired records lose their text; called on a timer. */
    sweep(): number {
      const changed = platform.run("UPDATE memory_records SET status = 'deleted', content = '', content_hash = '', updated_at = ? WHERE workspace_id = ? AND status = 'active' AND expires_at IS NOT NULL AND expires_at <= ?", now(), ws, now());
      return Number(changed.changes);
    },
  };
}
