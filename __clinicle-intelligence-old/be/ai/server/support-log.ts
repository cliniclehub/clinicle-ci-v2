// The support log (docs/features/roles-and-access/SPEC-P34.md P3 §3.4): everything Clinicle support did on this server,
// for the owner. One row per sign-in (refused ones too), per request a support session makes (refused ones too) and per
// change the server's command line made to a support account, with the account's name and address as they were. A
// request's row is written before its handler runs: no row, no action (index.ts answers 503). Append-only: no route
// changes or deletes a row; only the server's own timer prunes, by clinic.supportLogRetentionDays. Never a request body's
// values, a query, a response, an address or a user agent. The table lives in people.db (people-store.ts SCHEMA).
import { createHash } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { parsedBodyOf } from "./harness/http.ts";
import { PERSON_SESSION_PREFIX, type Person } from "./people-store.ts";
import { platformRoute } from "./permissions/platform.ts";
import type { RequestAuth } from "./request-auth.ts";
import type { SessionRecord } from "./sessions.ts";
import type { ScopedDb } from "./tenancy/scoped.ts";

export const SUPPORT_LOG_DEFAULT_DAYS = 365;
export const SUPPORT_LOG_MIN_DAYS = 30;
export const SUPPORT_LOG_MAX_DAYS = 3650;
const DAY_MS = 24 * 60 * 60_000;
const PATH_MAX = 300;
const REASON_MAX = 500;
const KEYS_MAX = 20;
const KEY_MAX = 64;
const CHANGED_MAX = 2000;
const BOT_IN_PATH = /^\/api\/platform\/bots\/([\w-]+)\//;
const PERSON_IN_PATH = /\/(u_[\w-]{16})(?:\/|$)/;
const METHODS: ReadonlySet<string> = new Set(["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"]);

/** The owner's setting, a whole number of days within MIN..MAX; anything else is the default. No environment override. */
export function supportLogRetentionDays(configured: unknown): number {
  return typeof configured === "number" && Number.isInteger(configured) && configured >= SUPPORT_LOG_MIN_DAYS && configured <= SUPPORT_LOG_MAX_DAYS
    ? configured : SUPPORT_LOG_DEFAULT_DAYS;
}

export type SupportLogKind = "sign-in" | "sign-in-refused" | "request" | "account";
export type SupportAccountAction = "platform.add" | "platform.remove" | "platform.reset-password";
export interface SupportLogRow {
  seq: number;
  at: number;
  accountId: string;
  accountEmail: string;
  accountName: string;
  /** sha256 of the session's id, hex, its first 16: groups a session's rows without naming the session. */
  sessionRef: string | null;
  kind: SupportLogKind;
  /** A PLATFORM_ROUTES id, `refused`, `sign-in`, `session.first-seen`, a refused sign-in's reason or an account verb. */
  action: string;
  method: string | null;
  path: string | null;
  targetKind: "bot" | "person" | "engine" | null;
  targetId: string | null;
  /** Null while the request runs, or for good when the server stopped first. */
  status: number | null;
  reason: string | null;
  /** The body's top-level key names. */
  changed: string[] | null;
}

export interface SupportLog {
  /** A support session's request reached the routes: its row, written now. False when it could not be written (or the
   * session is no support account's), and the caller answers 503 without running anything. */
  begin(req: IncomingMessage, res: ServerResponse, auth: RequestAuth, method: string, path: string): boolean;
  /** A support session's request the gate refused (host/people-host.ts platformRefusal). Never throws. */
  refused(session: SessionRecord, method: string, path: string): void;
  signIn(person: Pick<Person, "id" | "email" | "name">, session: Pick<SessionRecord, "id">): void;
  /** A refused password sign-in: written only when the address is a support account's. */
  signInRefused(email: string, code: "wrong" | "temporary_expired" | "busy"): void;
  account(person: Pick<Person, "id" | "email" | "name">, action: SupportAccountAction): void;
  /** Newest first. */
  list(query: { from: number; to: number; account?: string; before?: number; limit: number }): { rows: SupportLogRow[]; more: boolean };
  /** Every account the log names, with its latest name and address. */
  accounts(): Array<{ id: string; email: string; name: string }>;
  /** The server's timer only: rows older than `days` (never fewer than MIN); how many went. Never throws. */
  prune(days: number, now?: number): number;
}

type Account = Pick<Person, "id" | "email" | "name">;
type Entry = { account: Account; sessionRef?: string | null; kind: SupportLogKind; action: string; method?: string | null; path?: string | null;
  targetKind?: SupportLogRow["targetKind"]; targetId?: string | null; status?: number | null };

const refOf = (sessionId: string) => createHash("sha256").update(sessionId).digest("hex").slice(0, 16);
const methodOf = (method: string) => (METHODS.has(method.toUpperCase()) ? method.toUpperCase() : null);
/** The body's first KEYS_MAX key names, cut to KEY_MAX, as JSON within the column's CHANGED_MAX (escapes grow a name). */
const changedOf = (body: unknown): string | null => {
  if (body === null || typeof body !== "object" || Array.isArray(body)) return null;
  const keys = Object.keys(body).slice(0, KEYS_MAX).map((key) => key.slice(0, KEY_MAX));
  while (JSON.stringify(keys).length > CHANGED_MAX) keys.pop();
  return JSON.stringify(keys);
};
const warn = (what: string, error: unknown) => console.warn(`support log: could not ${what}: ${error instanceof Error ? error.message : String(error)}`);

export function createSupportLog(sql: ScopedDb, options: { now?: () => number } = {}): SupportLog {
  const now = options.now ?? Date.now;
  // Sessions known to have a sign-in row (S34-7: every support session is logged, whatever signed it in).
  const signedIn = new Set<string>();
  /** The support account a session speaks for: its person id, else its address (host/people-host.ts personOf). */
  const platformAccount = (session: Pick<SessionRecord, "userId" | "email">): Account | undefined => {
    const id = session.userId?.startsWith(PERSON_SESSION_PREFIX) ? session.userId.slice(PERSON_SESSION_PREFIX.length) : null;
    const found = id ? sql.get("SELECT id, email, name FROM people WHERE id = ? AND role = 'platform' AND workspace_id = :ws", id)
      : session.email ? sql.get("SELECT id, email, name FROM people WHERE email = ? AND role = 'platform' AND workspace_id = :ws", session.email.trim().toLowerCase()) : undefined;
    return found as Account | undefined;
  };
  const insert = (entry: Entry): number => Number(sql.run(`INSERT INTO support_log
    (at, account_id, account_email, account_name, session_ref, kind, action, method, path, target_kind, target_id, status, workspace_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, :ws)`,
    now(), entry.account.id, entry.account.email, entry.account.name, entry.sessionRef ?? null, entry.kind, entry.action, entry.method ?? null,
      entry.path?.slice(0, PATH_MAX) ?? null, entry.targetKind ?? null, entry.targetId ?? null, entry.status ?? null).lastInsertRowid);
  /** The first row of a session that has no sign-in row writes one first. */
  const seen = (account: Account, sessionRef: string) => {
    if (signedIn.has(sessionRef)) return;
    if (!sql.get("SELECT 1 FROM support_log WHERE session_ref = ? AND kind = 'sign-in' AND workspace_id = :ws LIMIT 1", sessionRef)) {
      insert({ account, sessionRef, kind: "sign-in", action: "session.first-seen" });
    }
    signedIn.add(sessionRef);
  };
  const quietly = (what: string, write: () => void) => {
    try {
      write();
    } catch (error) {
      warn(what, error);
    }
  };

  return {
    begin(req, res, auth, method, path) {
      const route = platformRoute(method, path);
      if (route?.log === false) return true;
      if (!route || auth.kind !== "session") return false;
      const sessionRef = refOf(auth.session.id);
      const targetKind = route.target ?? null;
      const pathTarget = targetKind === "bot" ? BOT_IN_PATH.exec(path)?.[1] : targetKind === "person" ? PERSON_IN_PATH.exec(path)?.[1] : undefined;
      let seq: number;
      try {
        const account = platformAccount(auth.session);
        if (!account) return false;
        seen(account, sessionRef);
        seq = insert({ account, sessionRef, kind: "request", action: route.id, method: methodOf(method), path, targetKind, targetId: pathTarget ?? null });
      } catch (error) {
        warn(`write ${method} ${path}`, error);
        return false;
      }
      // On close without finish the status stays NULL: the answer never went out.
      res.once("finish", () => quietly(`finish ${method} ${path}`, () => {
        const body = parsedBodyOf(req);
        const fields = body !== null && typeof body === "object" ? body as Record<string, unknown> : {};
        const accepted = res.statusCode < 400;
        const said = route.reason && accepted && typeof fields.reason === "string" ? fields.reason.trim().slice(0, REASON_MAX) : "";
        const bodyTarget = targetKind === "person" && pathTarget === undefined && typeof fields.personId === "string" ? fields.personId.slice(0, 128) : null;
        sql.run("UPDATE support_log SET status = ?, reason = ?, changed = ?, target_id = coalesce(target_id, ?) WHERE seq = ? AND workspace_id = :ws",
          res.statusCode, said || null, changedOf(body), bodyTarget, seq);
      }));
      return true;
    },
    refused(session, method, path) {
      quietly(`write a refused ${method} ${path}`, () => {
        const account = platformAccount(session);
        if (!account) return;
        const sessionRef = refOf(session.id);
        seen(account, sessionRef);
        insert({ account, sessionRef, kind: "request", action: "refused", method: methodOf(method), path, status: 403 });
      });
    },
    signIn(person, session) {
      quietly("write a sign-in", () => {
        const sessionRef = refOf(session.id);
        insert({ account: person, sessionRef, kind: "sign-in", action: "sign-in" });
        signedIn.add(sessionRef);
      });
    },
    signInRefused(email, code) {
      quietly("write a refused sign-in", () => {
        const account = sql.get<Account>("SELECT id, email, name FROM people WHERE email = ? AND role = 'platform' AND workspace_id = :ws", email.trim().toLowerCase());
        if (account) insert({ account, kind: "sign-in-refused", action: code });
      });
    },
    account(person, action) {
      quietly(`write ${action}`, () => void insert({ account: person, kind: "account", action }));
    },
    list(query) {
      const rows = sql.all<Record<string, any>>(`SELECT * FROM support_log WHERE at >= ? AND at <= ?${query.account ? " AND account_id = ?" : ""}${query.before ? " AND seq < ?" : ""} AND workspace_id = :ws
        ORDER BY seq DESC LIMIT ?`, query.from, query.to, ...(query.account ? [query.account] : []), ...(query.before ? [query.before] : []), query.limit + 1);
      return {
        rows: rows.slice(0, query.limit).map((row): SupportLogRow => ({
          seq: row.seq, at: row.at, accountId: row.account_id, accountEmail: row.account_email, accountName: row.account_name, sessionRef: row.session_ref,
          kind: row.kind, action: row.action, method: row.method, path: row.path, targetKind: row.target_kind, targetId: row.target_id, status: row.status,
          reason: row.reason, changed: row.changed === null ? null : JSON.parse(row.changed),
        })),
        more: rows.length > query.limit,
      };
    },
    accounts: () => sql.all<Account>(`SELECT account_id AS id, account_email AS email, account_name AS name FROM support_log
      WHERE workspace_id = :ws AND seq IN (SELECT max(seq) FROM support_log WHERE workspace_id = :ws GROUP BY account_id) ORDER BY seq`).map(({ id, email, name }) => ({ id, email, name })),
    prune(days, at = now()) {
      const kept = Number.isFinite(days) ? Math.max(SUPPORT_LOG_MIN_DAYS, Math.min(SUPPORT_LOG_MAX_DAYS, Math.floor(days))) : SUPPORT_LOG_DEFAULT_DAYS;
      try {
        return Number(sql.run("DELETE FROM support_log WHERE at < ? AND workspace_id = :ws", at - kept * DAY_MS).changes);
      } catch (error) {
        warn("prune", error);
        return 0;
      }
    },
  };
}
