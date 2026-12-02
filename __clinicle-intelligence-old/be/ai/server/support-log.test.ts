// The support log (docs/features/roles-and-access/SPEC-P34.md P3 §3.4, §4 tests 14 to 18, 20, 21 and 29): one row per
// thing Clinicle support did here, written before it runs, in people.db; never a body value, a query or a response.
// Made-up people only.
import { EventEmitter } from "node:events";
import { mkdtempSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Readable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { clinicPatchSchema } from "./clinic-config.ts";
import { DATA_FORMAT } from "./data-format.ts";
import { readBody } from "./harness/http.ts";
import { createPeopleHost, type PeopleHost } from "./host/people-host.ts";
import { createPeopleStore, PEOPLE_FILE, PERSON_SESSION_PREFIX, scopesOf, type PeopleStore, type Person } from "./people-store.ts";
import type { RequestAuth } from "./request-auth.ts";
import type { SessionRecord } from "./sessions.ts";
import { SUPPORT_LOG_DEFAULT_DAYS, SUPPORT_LOG_MAX_DAYS, SUPPORT_LOG_MIN_DAYS, supportLogRetentionDays } from "./support-log.ts";
import { removeTempDir } from "./testing/cleanup.ts";

const DAY = 24 * 60 * 60_000;
let dir: string;
let clock: number;
let people: PeopleStore;
let host: PeopleHost;
const who: Record<"owner" | "admin" | "nurse" | "support", Person> = {} as never;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "omb-support-log-"));
  clock = 100 * DAY;
  people = createPeopleStore(join(dir, PEOPLE_FILE), { now: () => clock });
  who.owner = people.create({ email: "owner@clinic.example", name: "Olive", role: "owner" });
  who.admin = people.create({ email: "admin@clinic.example", name: "Adam", role: "admin" });
  who.nurse = people.create({ email: "nurse@clinic.example", name: "Nia", role: "staff" });
  who.support = people.create({ email: "sara@clinicle.example", name: "Sara", role: "platform" });
  people.setMeta("migrated_at", "1");
  host = createPeopleHost({ people, signInList: () => ({ admins: [], members: [] }), excluded: () => false, tripwire: false });
});
afterEach(async () => {
  people.close();
  await removeTempDir(dir);
});

const session = (more: Partial<SessionRecord> = {}): SessionRecord => ({
  id: "s-support", tokenHash: "0".repeat(64), label: "Browser", scopes: scopesOf("platform"), createdAt: 0, lastSeenAt: 0,
  expiresAt: Number.MAX_SAFE_INTEGER, userId: `${PERSON_SESSION_PREFIX}${who.support.id}`, ...more,
});
const authOf = (one = session()): RequestAuth => ({ kind: "session", session: one, via: "bearer", scopes: one.scopes });
/** A request as index.ts hands it on, its body read by the handler (readBody) when it has one. */
const request = async (method: string, url: string, body?: unknown) => {
  const req = Object.assign(Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]), { method, url, headers: {} }) as unknown as IncomingMessage;
  if (body !== undefined) await readBody(req);
  const res = Object.assign(new EventEmitter(), { statusCode: 200 }) as unknown as ServerResponse;
  return { req, res, path: new URL(url, "http://x").pathname };
};
const finish = (res: ServerResponse, status: number) => {
  res.statusCode = status;
  res.emit("finish");
};
const rows = () => people.supportLog.list({ from: 0, to: Number.MAX_SAFE_INTEGER, limit: 500 }).rows;

describe("the support log's table", () => {
  it("is additive in people.db with its own meta row, the schema meta staying 1", () => {
    const db = new DatabaseSync(join(dir, PEOPLE_FILE));
    try {
      expect(db.prepare("SELECT key, value FROM people_meta WHERE key IN ('schema', 'support_log') ORDER BY key").all().map((row) => ({ ...row })))
        .toEqual([{ key: "schema", value: "1" }, { key: "support_log", value: "1" }]);
      expect(db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'support_log' ORDER BY name").all().map((row) => row.name))
        .toEqual(["support_log_account", "support_log_at"]);
    } finally {
      db.close();
    }
  });

  it("T21: an older server's people queries read a file holding support rows as before, and the data format stays 1", () => {
    const db = new DatabaseSync(join(dir, PEOPLE_FILE));
    const base = () => [db.prepare("SELECT id, email, name, role, status FROM people ORDER BY created_at, rowid").all(),
      db.prepare("SELECT role, status, count(*) AS n FROM people GROUP BY role, status").all()];
    try {
      const before = base();
      people.supportLog.signIn(who.support, session());
      people.supportLog.account(who.support, "platform.reset-password");
      expect(rows()).toHaveLength(2);
      expect(base()).toEqual(before);
      expect(DATA_FORMAT).toEqual({ writes: 1, reads: 1 });
    } finally {
      db.close();
    }
  });
});

describe("a support request (tests 14, 15, 18)", () => {
  it("writes its row before the handler, its status on finish; a closed connection leaves none", async () => {
    const first = await request("GET", "/api/platform/overview");
    expect(people.supportLog.begin(first.req, first.res, authOf(), "GET", first.path)).toBe(true);
    // The session's first request, with no sign-in row before it (S34-7, test 29), then the request itself, still running.
    expect(rows().map(({ kind, action, status }) => [kind, action, status]).reverse()).toEqual([["sign-in", "session.first-seen", null], ["request", "overview.view", null]]);
    finish(first.res, 200);
    const thrown = await request("GET", "/api/platform/audit");
    people.supportLog.begin(thrown.req, thrown.res, authOf(), "GET", thrown.path);
    finish(thrown.res, 500);
    const closed = await request("POST", "/api/updates/server", {});
    people.supportLog.begin(closed.req, closed.res, authOf(), "POST", closed.path);
    closed.res.emit("close");
    expect(rows().filter((row) => row.kind === "request").map(({ action, status, method, path }) => [action, status, method, path])).toEqual([
      ["updates.run", null, "POST", "/api/updates/server"], ["audit.view", 500, "GET", "/api/platform/audit"], ["overview.view", 200, "GET", "/api/platform/overview"],
    ]);
    expect(rows().filter((row) => row.action === "session.first-seen")).toHaveLength(1);
    expect(rows()[0]).toMatchObject({ accountId: who.support.id, accountEmail: "sara@clinicle.example", accountName: "Sara", at: clock });
    expect(rows()[0]!.sessionRef).toMatch(/^[0-9a-f]{16}$/);
  });

  it("writes nothing for the routes that are not logged (session, health, edition, brand)", async () => {
    for (const path of ["/api/auth/session", "/api/health", "/api/edition", "/api/brand"]) {
      const one = await request("GET", path);
      expect(people.supportLog.begin(one.req, one.res, authOf(), "GET", path)).toBe(true);
      finish(one.res, 200);
    }
    expect(rows()).toEqual([]);
  });

  it("answers false when the row cannot be written, so the caller answers 503 and nothing runs", async () => {
    const one = await request("POST", "/api/updates/server", {});
    // No platform account row behind the session: no row, so no action either.
    const nurse = session({ userId: `${PERSON_SESSION_PREFIX}${who.nurse.id}`, id: "s-nurse" });
    expect(people.supportLog.begin(one.req, one.res, authOf(nurse), "POST", one.path)).toBe(false);
    const db = new DatabaseSync(join(dir, PEOPLE_FILE));
    db.exec("CREATE TRIGGER support_log_read_only BEFORE INSERT ON support_log BEGIN SELECT RAISE(FAIL, 'read-only'); END");
    db.close();
    expect(people.supportLog.begin(one.req, one.res, authOf(), "POST", one.path)).toBe(false);
    expect(rows()).toEqual([]);
  });

  it("keeps an accepted reason, the body's key names and the target; never a value, a query or a refused reason", async () => {
    const assign = await request("POST", "/api/platform/owner?note=CANARY-query", { personId: who.admin.id, reason: "  The owner left the clinic, CANARY-reason  " });
    people.supportLog.begin(assign.req, assign.res, authOf(), "POST", assign.path);
    finish(assign.res, 200);
    const short = await request("POST", `/api/platform/people/${who.admin.id}/password-reset`, { reason: "short" });
    people.supportLog.begin(short.req, short.res, authOf(), "POST", short.path);
    finish(short.res, 400);
    const model = await request("PATCH", "/api/platform/bots/b-desk/model", { instanceId: "talk", model: "CANARY-model", reason: "not a reason route" });
    people.supportLog.begin(model.req, model.res, authOf(), "PATCH", model.path);
    finish(model.res, 200);
    const person = await request("GET", `/api/access/people/${who.nurse.id}`);
    people.supportLog.begin(person.req, person.res, authOf(), "GET", person.path);
    finish(person.res, 200);
    const requests = rows().filter((row) => row.kind === "request").reverse();
    expect(requests.map(({ action, path, targetKind, targetId, reason, changed }) => ({ action, path, targetKind, targetId, reason, changed }))).toEqual([
      { action: "owner.assign", path: "/api/platform/owner", targetKind: "person", targetId: who.admin.id, reason: "The owner left the clinic, CANARY-reason", changed: ["personId", "reason"] },
      { action: "password.reset", path: `/api/platform/people/${who.admin.id}/password-reset`, targetKind: "person", targetId: who.admin.id, reason: null, changed: ["reason"] },
      { action: "bots.model", path: "/api/platform/bots/b-desk/model", targetKind: "bot", targetId: "b-desk", reason: null, changed: ["instanceId", "model", "reason"] },
      { action: "access.person", path: `/api/access/people/${who.nurse.id}`, targetKind: "person", targetId: who.nurse.id, reason: null, changed: null },
    ]);
    // Only the reason support wrote and that was accepted holds their words; nothing else does.
    expect(JSON.stringify(rows().filter((row) => row.action !== "owner.assign"))).not.toMatch(/CANARY-/);
    expect(JSON.stringify(rows())).not.toMatch(/CANARY-(?:query|model)/);
  });

  it("keeps at most 20 body keys of 64 characters, and a path of 300", async () => {
    const body = Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`${"k".repeat(70)}${i}`, i]));
    const many = await request("PATCH", "/api/platform/bots/b-desk/model", body);
    people.supportLog.begin(many.req, many.res, authOf(), "PATCH", many.path);
    finish(many.res, 400);
    const long = await request("GET", `/api/usage/traces/${"t".repeat(590)}`);
    people.supportLog.begin(long.req, long.res, authOf(), "GET", long.path);
    finish(long.res, 404);
    const [trace, model] = rows().filter((row) => row.kind === "request");
    expect(model!.changed).toHaveLength(20);
    expect(model!.changed!.every((key) => key.length === 64)).toBe(true);
    expect([trace!.action, trace!.path!.length]).toEqual(["traces.detail", 300]);
  });
});

describe("a body whose key names JSON escapes", () => {
  it("still gets its status, and as many key names as the column holds", async () => {
    const body = Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`${"\u0001".repeat(63)}${String.fromCharCode(1 + i)}`, i]));
    const odd = await request("POST", "/api/platform/owner", body);
    people.supportLog.begin(odd.req, odd.res, authOf(), "POST", odd.path);
    finish(odd.res, 400);
    const [row] = rows().filter((one) => one.kind === "request");
    expect(row!.status).toBe(400);
    expect(row!.changed!.length).toBeGreaterThan(0);
    expect(JSON.stringify(row!.changed).length).toBeLessThanOrEqual(2000);
    expect(row!.changed).toEqual(Object.keys(body).slice(0, row!.changed!.length));
  });
});

describe("a refused support request (test 16)", () => {
  it("is written by the gate's platformRefusal as refused, 403; a clinic session's refusal writes nothing", () => {
    expect(host.platformRefusal(session(), "GET", "/api/threads/t1/messages")).not.toBeNull();
    expect(host.platformRefusal(session(), "PROPFIND", "/api/events")).not.toBeNull();
    expect(host.platformRefusal(session(), "GET", "/api/platform/overview")).toBeNull();
    expect(host.platformRefusal(session({ userId: `${PERSON_SESSION_PREFIX}${who.nurse.id}`, id: "s-nurse" }), "GET", "/api/threads/t1/messages")).toBeNull();
    expect(rows().filter((row) => row.kind === "request").map(({ action, method, path, status }) => [action, method, path, status])).toEqual([
      ["refused", null, "/api/events", 403], ["refused", "GET", "/api/threads/t1/messages", 403],
    ]);
    expect(rows().filter((row) => row.action === "session.first-seen")).toHaveLength(1);
  });
});

describe("sign-ins and the command line (tests 13, 17, 29)", () => {
  it("writes a sign-in with its session's reference, after which the session's requests write no first-seen row", async () => {
    people.supportLog.signIn(who.support, session());
    const one = await request("GET", "/api/platform/overview");
    people.supportLog.begin(one.req, one.res, authOf(), "GET", one.path);
    expect(rows().map(({ kind, action }) => [kind, action]).reverse()).toEqual([["sign-in", "sign-in"], ["request", "overview.view"]]);
    expect(rows()[0]!.sessionRef).toBe(rows()[1]!.sessionRef);
  });

  it("writes a refused sign-in for a support address only", () => {
    people.supportLog.signInRefused("Sara@Clinicle.example", "wrong");
    people.supportLog.signInRefused("sara@clinicle.example", "busy");
    people.supportLog.signInRefused("nurse@clinic.example", "wrong");
    people.supportLog.signInRefused("nobody@clinic.example", "wrong");
    expect(rows().map(({ kind, action, accountId, sessionRef }) => [kind, action, accountId, sessionRef])).toEqual([
      ["sign-in-refused", "busy", who.support.id, null], ["sign-in-refused", "wrong", who.support.id, null],
    ]);
  });

  it("gives no session to an email or Google sign-in for a support address, and no reach to such a session", () => {
    expect(host.scopesForEmail("sara@clinicle.example")).toBeNull();
    for (const userId of ["email:sara@clinicle.example", "google:1234"]) {
      const other = session({ id: `s-${userId}`, userId, email: "sara@clinicle.example" });
      expect([userId, host.platformRefusal(other, "GET", "/api/platform/overview")]).toEqual([userId, expect.any(String)]);
      expect([userId, host.routeAccess(other, "GET", "/api/platform/overview", {}).kind]).toEqual([userId, "legacy"]);
    }
  });

  it("writes the command line's account changes with the account's snapshot, kept once the row is removed", () => {
    people.supportLog.account(who.support, "platform.add");
    people.removePlatform(who.support.id);
    people.supportLog.account(who.support, "platform.remove");
    expect(rows().map(({ kind, action, accountId, accountEmail, accountName }) => [kind, action, accountId, accountEmail, accountName])).toEqual([
      ["account", "platform.remove", who.support.id, "sara@clinicle.example", "Sara"], ["account", "platform.add", who.support.id, "sara@clinicle.example", "Sara"],
    ]);
    expect(people.supportLog.accounts()).toEqual([{ id: who.support.id, email: "sara@clinicle.example", name: "Sara" }]);
  });
});

describe("reading and keeping the log (tests 19, 20)", () => {
  it("pages newest first by seq, by account and by time", () => {
    for (let i = 0; i < 5; i += 1) {
      clock += 1_000;
      people.supportLog.account(who.support, "platform.reset-password");
    }
    const all = rows();
    const page = people.supportLog.list({ from: 0, to: Number.MAX_SAFE_INTEGER, limit: 2 });
    expect([page.rows.map((row) => row.seq), page.more]).toEqual([[all[0]!.seq, all[1]!.seq], true]);
    const next = people.supportLog.list({ from: 0, to: Number.MAX_SAFE_INTEGER, limit: 2, before: all[1]!.seq });
    expect(next.rows.map((row) => row.seq)).toEqual([all[2]!.seq, all[3]!.seq]);
    expect(people.supportLog.list({ from: 0, to: Number.MAX_SAFE_INTEGER, limit: 10, account: who.nurse.id }).rows).toEqual([]);
    expect(people.supportLog.list({ from: clock - 1_500, to: clock, limit: 10 }).rows).toHaveLength(2);
  });

  it("prunes only rows older than the setting, never below 30 days", () => {
    clock = 50 * DAY;
    people.supportLog.account(who.support, "platform.add");
    clock = 80 * DAY;
    people.supportLog.account(who.support, "platform.reset-password");
    clock = 100 * DAY;
    expect(people.supportLog.prune(60)).toBe(0);
    expect(people.supportLog.prune(1)).toBe(1);
    expect(rows().map((row) => row.action)).toEqual(["platform.reset-password"]);
  });

  it("keeps clinic.supportLogRetentionDays 30 to 3650 days, 365 unset, and only the owner changes it", () => {
    expect([SUPPORT_LOG_DEFAULT_DAYS, supportLogRetentionDays(undefined), supportLogRetentionDays(90), supportLogRetentionDays(29), supportLogRetentionDays(3651), supportLogRetentionDays(90.5), supportLogRetentionDays("90")])
      .toEqual([365, 365, 90, 365, 365, 365, 365]);
    for (const days of [SUPPORT_LOG_MIN_DAYS, 90, SUPPORT_LOG_MAX_DAYS]) expect(clinicPatchSchema.parse({ supportLogRetentionDays: days })).toEqual({ supportLogRetentionDays: days });
    expect(clinicPatchSchema.parse({ supportLogRetentionDays: null })).toEqual({ supportLogRetentionDays: null });
    for (const wrong of [29, 3651, 90.5, "90"]) expect(clinicPatchSchema.safeParse({ supportLogRetentionDays: wrong }).success, String(wrong)).toBe(false);
    const as = (person: Person) => authOf(session({ id: `s-${person.id}`, userId: `${PERSON_SESSION_PREFIX}${person.id}`, email: person.email, scopes: scopesOf(person.role) }));
    const patch = { clinic: { supportLogRetentionDays: 90 } };
    expect(host.configRefusal(as(who.owner), patch, {})).toBeNull();
    expect(host.configRefusal(as(who.admin), patch, {})).toMatchObject({ status: 403, code: "owner_only" });
  });
});
