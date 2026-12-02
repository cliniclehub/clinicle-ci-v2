// The rules of handing an approval to a colleague for a time window (SPEC-P6 D §3.1, §3.2): what can be handed over, how
// a time arrives, who may create or end a hand-over, and what a list shows of one. Pure: no I/O, no clock. The rows are
// the store's (delegation-store.ts); access-host.ts asks them at the two decision points (D §3.3). A hand-over never
// enters `Resolved`, so `me` here is always the person's own permissions (D3).
import type { Person, PersonRole } from "../people-store.ts";
import type { DelegationRow } from "./delegation-store.ts";
import { holdsAll, resolve, type Resolved } from "./resolve.ts";

/** D §3.1: heads' department requests only (§R-D1). A later key is one entry here plus its decision point and log line. */
export const DELEGABLE_KEYS = ["departments.approve"] as const;
export type DelegableKey = (typeof DELEGABLE_KEYS)[number];
/** Every other approve key, with why it is not delegable (D §3.1); a test checks the catalog is covered. */
export const NOT_DELEGABLE: Readonly<Record<string, "admins_only" | "no_single_decision_point">> = {
  "bots.approve": "no_single_decision_point",
  "bot-tools.approve": "admins_only",
  "data-sources.approve": "admins_only",
  "settings-builder.approve": "admins_only",
};
/** A browser clock a little behind may start a hand-over this far in the past: a tolerance, not a limit (D9). */
export const CLOCK_SKEW_MS = 60_000;
export const DAY_MS = 86_400_000;

const INSTANT = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})$/;
/** ISO 8601 with Z or ±hh:mm → epoch ms; naive, unparsable or out of range → null (D9: the server reads no local time). */
export function parseInstant(value: unknown): number | null {
  const parts = typeof value === "string" ? INSTANT.exec(value) : null;
  const at = parts ? Date.parse(value as string) : NaN;
  if (!parts || !Number.isSafeInteger(at)) return null;
  // Date.parse rolls 30 February over to March and reads 24:00 as the next day.
  const [year, month, day, hour] = parts.slice(1).map(Number) as [number, number, number, number];
  return hour < 24 && new Date(Date.UTC(year, month - 1, day)).getUTCDate() === day ? at : null;
}

export type DelegationCode = "delegation_key" | "delegation_self" | "delegation_chain" | "delegation_not_held" |
  "person_not_found" | "delegate_inactive" | "delegate_removed" | "delegation_time" | "delegation_too_long" | "delegation_not_found" |
  "delegation_ended" | "delegation_owner" | "access_forbidden";
export interface DelegationRefusal { status: 400 | 403 | 404 | 409; code: DelegationCode; params?: Record<string, string> }

/** D3, D6, D9 in this order: key, self, own hold (chain), delegate, window, length. `heldByDelegation`: the creator holds
 * the key now only through a hand-over to them. */
export function createRefusal(input: {
  me: Resolved; heldByDelegation: boolean; key: string;
  delegate: Pick<Person, "id" | "role" | "status"> | undefined;
  /** The delegate's own row unticks the key (resolve's `removed`): a hand-over would undo that untick, the owner's on an admin. */
  delegateRemoved?: boolean;
  startsAt: number | null; endsAt: number | null; now: number; maxDays: number;
}): DelegationRefusal | null {
  const { me, delegate, startsAt, endsAt, now } = input;
  if (!(DELEGABLE_KEYS as readonly string[]).includes(input.key)) return { status: 400, code: "delegation_key" };
  if (delegate?.id === me.facts.id) return { status: 400, code: "delegation_self" };
  if (!resolve(me, input.key).allowed) return { status: 403, code: input.heldByDelegation ? "delegation_chain" : "delegation_not_held" };
  if (!delegate || delegate.role === "platform") return { status: 404, code: "person_not_found" };
  if (delegate.status !== "active") return { status: 409, code: "delegate_inactive" };
  if (input.delegateRemoved) return { status: 409, code: "delegate_removed" };
  if (startsAt === null || endsAt === null || startsAt < now - CLOCK_SKEW_MS || endsAt <= startsAt || endsAt <= now) return { status: 400, code: "delegation_time" };
  if (endsAt - startsAt > input.maxDays * DAY_MS) return { status: 400, code: "delegation_too_long", params: { max: String(input.maxDays) } };
  return null;
}

/** D8: the delegator, the delegate (handing it back), or whoever holds access.edit at `all` by their own permissions;
 * one the owner made, only the owner or its delegate. `by` names the revoker's standing, for the audit row. */
export function revokeRefusal(input: { row: DelegationRow; me: Resolved; delegatorRole: PersonRole | undefined; now: number }):
  { refused: DelegationRefusal } | { by: "delegator" | "delegate" | "admin" } {
  const { row, me } = input;
  const by = row.delegatorId === me.facts.id ? "delegator" : row.delegateId === me.facts.id ? "delegate" : holdsAll(me, "access.edit") ? "admin" : null;
  if (by === null) return { refused: { status: 403, code: "access_forbidden" } };
  if (by === "admin" && input.delegatorRole === "owner") return { refused: { status: 403, code: "delegation_owner" } };
  if (row.revokedAt !== null || row.endsAt <= input.now) return { refused: { status: 409, code: "delegation_ended" } };
  return { by };
}

/** An open row as a list shows it: `paused` while its delegator does not hold the key by their own permissions (D2,
 * §R-D3: it counts again if they regain it before the end). */
export function stateOf(row: DelegationRow, now: number, delegatorHolds: boolean): "upcoming" | "active" | "paused" {
  if (!delegatorHolds) return "paused";
  return now < row.startsAt ? "upcoming" : "active";
}
