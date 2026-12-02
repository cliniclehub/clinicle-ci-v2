// GET /api/support-log (docs/features/roles-and-access/SPEC-P34.md P3 §3.3 item 5): the owner's read of everything
// Clinicle support did here (support-log.ts): the owner's, and an admin's while no owner is set (the owner-only catalog
// area owner-support-log). No route changes, deletes or prunes a row: every other method answers 405. Support never reaches it (not in PLATFORM_ROUTES). How long rows are kept is the owner's
// clinic.supportLogRetentionDays, changed through PATCH /api/config.
import type { PeopleHost } from "../host/people-host.ts";
import { refuse } from "../people-rules.ts";
import type { PeopleStore } from "../people-store.ts";
import type { SupportLogRow } from "../support-log.ts";
import { parseUsageRange } from "../usage-ledger.ts";
import { userError } from "../user-errors.ts";
import { PASS, type RouteHandler } from "./table.ts";

const DAY_MS = 24 * 60 * 60_000;
const LIMIT_DEFAULT = 200;
const LIMIT_MAX = 500;
const BAD_QUERY = "from and to must be dates (YYYY-MM-DD), from no later than to, at most a year apart; account a person's id; before a row number; limit 1 to 500";

export interface SupportLogEntry {
  seq: number;
  at: number;
  sessionRef: string | null;
  kind: SupportLogRow["kind"];
  action: string;
  method: string | null;
  path: string | null;
  /** Named at read time: a bot's current name, else its id; a person's address, else their id. */
  target: { kind: NonNullable<SupportLogRow["targetKind"]>; id: string; name: string } | null;
  status: number | null;
  reason: string | null;
  changed: string[] | null;
  account: { id: string; email: string; name: string };
}

export interface SupportLogRouteDeps {
  people: Pick<PeopleStore, "get" | "supportLog">;
  host: Pick<PeopleHost, "allows" | "ownerAuthority">;
  /** clinic.supportLogRetentionDays, bounded (support-log.ts supportLogRetentionDays). */
  retentionDays(): number;
  botName(id: string): string | undefined;
  now?(): number;
}

export function createSupportLogRoutes(deps: SupportLogRouteDeps): RouteHandler {
  const now = deps.now ?? Date.now;
  const nameOf = (kind: NonNullable<SupportLogRow["targetKind"]>, id: string) =>
    (kind === "bot" ? deps.botName(id) : kind === "person" ? deps.people.get(id)?.email : undefined) ?? id;
  const entryOf = (row: SupportLogRow): SupportLogEntry => ({
    seq: row.seq, at: row.at, sessionRef: row.sessionRef, kind: row.kind, action: row.action, method: row.method, path: row.path,
    target: row.targetKind && row.targetId ? { kind: row.targetKind, id: row.targetId, name: nameOf(row.targetKind, row.targetId) } : null,
    status: row.status, reason: row.reason, changed: row.changed, account: { id: row.accountId, email: row.accountEmail, name: row.accountName },
  });

  return async ({ res, url, path, method, auth, json }) => {
    if (path !== "/api/support-log") return PASS;
    if (method !== "GET") return json(res, 405, { error: "method not allowed" });
    if (!deps.host.allows(auth, "owner-support-log.view", undefined, () => deps.host.ownerAuthority(auth))) {
      const { status, ...body } = refuse(403, "owner_only");
      return json(res, status, body);
    }
    res.setHeader("cache-control", "no-store");
    const query = url.searchParams;
    const at = new Date(now());
    const range = parseUsageRange(query.get("from") || new Date(at.getTime() - 29 * DAY_MS).toISOString().slice(0, 10), query.get("to"), at);
    const account = query.get("account");
    const before = query.has("before") ? Number(query.get("before")) : undefined;
    const limit = query.has("limit") ? Number(query.get("limit")) : LIMIT_DEFAULT;
    if (!range || (account !== null && !/^u_[\w-]{16}$/.test(account)) || (before !== undefined && !(Number.isSafeInteger(before) && before > 0)) ||
      !(Number.isInteger(limit) && limit >= 1 && limit <= LIMIT_MAX)) {
      return json(res, 400, { error: BAD_QUERY, code: "bad_query" });
    }
    let page: ReturnType<typeof deps.people.supportLog.list>;
    let accounts: ReturnType<typeof deps.people.supportLog.accounts>;
    try {
      page = deps.people.supportLog.list({ from: range.from.getTime(), to: range.to.getTime(), ...(account ? { account } : {}), ...(before ? { before } : {}), limit });
      accounts = deps.people.supportLog.accounts();
    } catch {
      return json(res, 503, { ...userError("serverError.access.unavailable"), code: "access_unavailable" });
    }
    return json(res, 200, {
      entries: page.rows.map(entryOf), more: page.more, retentionDays: deps.retentionDays(),
      accounts: accounts.map((one) => ({ ...one, present: deps.people.get(one.id)?.role === "platform" })),
    });
  };
}
