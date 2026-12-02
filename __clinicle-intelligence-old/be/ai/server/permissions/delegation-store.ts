// The approvals handed to a colleague for a time window (SPEC-P6 D §3.4, §3.5): the rows of permission_delegations in
// people.db. Made by createPermissionStore on its own handle and transaction, reached as `people.permissions.delegations`.
// It checks shape, overlap and the open-row limit only; who may hand over what is the rules' (delegations.ts) and the
// routes'. A row is never deleted: ended and revoked rows stay. Nothing here bumps `permissions_generation`, because a
// hand-over changes no grant and a bump would fail a concurrent role edit with `access_stale`.
import { randomBytes } from "node:crypto";

import type { ScopedDb } from "../tenancy/scoped.ts";
import type { DelegableKey } from "./delegations.ts";
import { PermissionStoreError } from "./store.ts";

/** A guard against runaway writes, like PEOPLE_MAX, not a policy (SPEC-P6 S6-8). */
export const DELEGATIONS_OPEN_MAX = 500;

export interface DelegationRow {
  id: string; key: DelegableKey; delegatorId: string; delegateId: string; startsAt: number; endsAt: number; createdAt: number;
  revokedAt: number | null; revokedBy: string | null;
}
export interface DelegationStore {
  /** One transaction: both people are of this clinic, no overlap (D10), the open-row limit, then the insert. Throws
   * PermissionStoreError person_not_found | delegation_overlap | limit_reached | bad_change. */
  create(input: { key: DelegableKey; delegatorId: string; delegateId: string; startsAt: number; endsAt: number }): DelegationRow;
  /** Throws delegation_not_found | delegation_ended (revoked, or ends_at <= now). */
  revoke(id: string, by: string): DelegationRow;
  get(id: string): DelegationRow | undefined;
  /** Not revoked and ends_at > now, by starts_at then rowid; optionally one person's as delegator or delegate. */
  open(now: number, who?: { delegatorId?: string; delegateId?: string }): DelegationRow[];
  /** D2's window part: rows in effect for this delegate and key at now, oldest first. */
  inEffect(delegateId: string, key: DelegableKey, now: number): DelegationRow[];
  /** The next starts_at or ends_at after now among open rows; null when none. */
  nextEdge(now: number): number | null;
  /** A window edge passed: frames() yields `access` once, and people's listeners hear it. */
  edgePassed(): void;
}

interface Row {
  id: string; permission: string; delegator_id: string; delegate_id: string; starts_at: number; ends_at: number; created_at: number;
  revoked_at: number | null; revoked_by: string | null;
}
const rowOf = (row: Row): DelegationRow => ({
  id: row.id, key: row.permission as DelegableKey, delegatorId: row.delegator_id, delegateId: row.delegate_id, startsAt: row.starts_at,
  endsAt: row.ends_at, createdAt: row.created_at, revokedAt: row.revoked_at, revokedBy: row.revoked_by,
});
const refuse = (code: ConstructorParameters<typeof PermissionStoreError>[0], message: string, max?: number) => new PermissionStoreError(code, message, max);

export function createDelegationStore(sql: ScopedDb, deps: {
  now: () => number;
  /** people's: nested calls join the outer transaction. */
  transaction: <T>(write: () => T) => T;
  /** Throws person_not_found unless the id is a person of this clinic (T12). */
  person: (id: string) => void;
  /** Something changed: the store's next frames() yields `access`, and people's listeners are told. */
  moved: () => void;
  /** Only the limit's test sets it. */
  openMax?: number;
}): DelegationStore {
  const { now, transaction } = deps;
  const openMax = deps.openMax ?? DELEGATIONS_OPEN_MAX;
  const row = (id: string) => sql.get<Row>("SELECT * FROM permission_delegations WHERE id = ? AND workspace_id = :ws", id);
  return {
    create({ key, delegatorId, delegateId, startsAt, endsAt }) {
      const made = transaction(() => {
        if (!Number.isSafeInteger(startsAt) || !Number.isSafeInteger(endsAt) || endsAt <= startsAt) throw refuse("bad_change", "a window ends after it starts");
        deps.person(delegatorId);
        deps.person(delegateId);
        if (sql.get(`SELECT 1 FROM permission_delegations WHERE permission = ? AND delegator_id = ? AND delegate_id = ? AND revoked_at IS NULL
          AND starts_at < ? AND ends_at > ? AND workspace_id = :ws`, key, delegatorId, delegateId, endsAt, startsAt)) {
          throw refuse("delegation_overlap", "this hand-over overlaps another to the same person");
        }
        const at = now();
        if (sql.get<{ n: number }>("SELECT count(*) AS n FROM permission_delegations WHERE revoked_at IS NULL AND ends_at > ? AND workspace_id = :ws", at)!.n >= openMax) {
          throw refuse("limit_reached", `at most ${openMax} open hand-overs`, openMax);
        }
        const id = `dl_${randomBytes(12).toString("base64url")}`;
        sql.run("INSERT INTO permission_delegations (id, workspace_id, permission, delegator_id, delegate_id, starts_at, ends_at, created_at) VALUES (?, :ws, ?, ?, ?, ?, ?, ?)",
          id, key, delegatorId, delegateId, startsAt, endsAt, at);
        return rowOf(row(id)!);
      });
      deps.moved();
      return made;
    },
    revoke(id, by) {
      const ended = transaction(() => {
        const current = row(id);
        if (!current) throw refuse("delegation_not_found", "no such hand-over");
        const at = now();
        if (current.revoked_at !== null || current.ends_at <= at) throw refuse("delegation_ended", "this hand-over has ended");
        sql.run("UPDATE permission_delegations SET revoked_at = ?, revoked_by = ? WHERE id = ? AND workspace_id = :ws", at, by, id);
        return rowOf(row(id)!);
      });
      deps.moved();
      return ended;
    },
    get: (id) => {
      const found = row(id);
      return found ? rowOf(found) : undefined;
    },
    open: (at, who) => sql.all<Row>(`SELECT * FROM permission_delegations WHERE revoked_at IS NULL AND ends_at > :at AND (:delegator IS NULL OR delegator_id = :delegator)
      AND (:delegate IS NULL OR delegate_id = :delegate) AND workspace_id = :ws ORDER BY starts_at, rowid`,
    { at, delegator: who?.delegatorId ?? null, delegate: who?.delegateId ?? null }).map(rowOf),
    inEffect: (delegateId, key, at) => sql.all<Row>(`SELECT * FROM permission_delegations WHERE permission = ? AND delegate_id = ? AND revoked_at IS NULL
      AND starts_at <= ? AND ? < ends_at AND workspace_id = :ws ORDER BY starts_at, rowid`, key, delegateId, at, at).map(rowOf),
    nextEdge: (at) => sql.get<{ edge: number | null }>(`SELECT min(CASE WHEN starts_at > :at THEN starts_at ELSE ends_at END) AS edge FROM permission_delegations
      WHERE revoked_at IS NULL AND ends_at > :at AND workspace_id = :ws`, { at })?.edge ?? null,
    edgePassed: deps.moved,
  };
}
