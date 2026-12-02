// GET /api/support-log (docs/features/roles-and-access/SPEC-P34.md P3 §3.3 item 5, §4 tests 19 and 20): the owner's
// read of what Clinicle support did, and nobody else's; no route changes or deletes a row. Made-up people only.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { createPeopleHost, type PeopleHost } from "../host/people-host.ts";
import { createPeopleStore, PEOPLE_FILE, PERSON_SESSION_PREFIX, scopesOf, type PeopleStore, type Person, type PersonRole } from "../people-store.ts";
import { platformRoute } from "../permissions/platform.ts";
import { routeAccess } from "../permissions/routes.ts";
import type { RequestAuth } from "../request-auth.ts";
import type { SessionRecord } from "../sessions.ts";
import { removeTempDir } from "../testing/cleanup.ts";
import { createSupportLogRoutes } from "./support-log.ts";
import { PASS, type RouteContext } from "./table.ts";

const DAY = 24 * 60 * 60_000;
const NOW = Date.UTC(2026, 10, 30, 12);
let dir: string;
let people: PeopleStore;
let host: PeopleHost;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "omb-support-log-route-"));
  people = createPeopleStore(join(dir, PEOPLE_FILE), { now: () => NOW });
  people.setMeta("migrated_at", "1");
  host = createPeopleHost({ people, signInList: () => ({ admins: [], members: [] }), excluded: () => false, tripwire: false });
});
afterEach(async () => {
  people.close();
  await removeTempDir(dir);
});

interface Reply { status: number; body: any; headers: Record<string, string> }
async function call(auth: RequestAuth, path: string, method = "GET"): Promise<Reply | "pass"> {
  const reply: Reply = { status: 0, body: undefined, headers: {} };
  const routes = createSupportLogRoutes({ people, host, retentionDays: () => 90, botName: (id) => (id === "b-desk" ? "Desk" : undefined), now: () => NOW });
  const url = new URL(`http://x${path}`);
  const answered = await routes({
    req: { headers: {} } as never, res: { setHeader: (name: string, value: string) => { reply.headers[name.toLowerCase()] = String(value); } } as never,
    url, path: url.pathname, method, auth, json: ((_res: unknown, status: number, value: unknown) => { reply.status = status; reply.body = value; }) as never,
    readBody: (async () => ({})) as never,
  } as RouteContext);
  return answered === PASS ? "pass" : reply;
}
const reply = async (...args: Parameters<typeof call>) => {
  const answer = await call(...args);
  if (answer === "pass") throw new Error("the support log route passed on this request");
  return answer;
};
const sessionOf = (person: Person): SessionRecord => ({
  id: `s_${person.id}`, label: "Browser", scopes: scopesOf(person.role), createdAt: 1, lastSeenAt: 1, expiresAt: Number.MAX_SAFE_INTEGER, tokenHash: "x",
  userId: `${PERSON_SESSION_PREFIX}${person.id}`, ...(person.role === "platform" ? {} : { email: person.email }),
});
const signedIn = (person: Person): RequestAuth => ({ kind: "session", via: "cookie", scopes: scopesOf(person.role), session: sessionOf(person) });
const add = (email: string, role: PersonRole, name = "") => people.create({ email, role, name });

describe("GET /api/support-log (test 19)", () => {
  it("answers the owner, and an admin while no owner is set; never an admin under an owner, staff or support", async () => {
    const admin = add("admin@clinic.example", "admin", "Adam");
    const staff = add("staff@clinic.example", "staff");
    const support = add("sara@clinicle.example", "platform", "Sara");
    people.supportLog.account(support, "platform.add");
    const ownerless = await reply(signedIn(admin), "/api/support-log");
    expect([ownerless.status, ownerless.headers["cache-control"], ownerless.body.entries.length, ownerless.body.retentionDays]).toEqual([200, "no-store", 1, 90]);
    const owner = add("owner@clinic.example", "owner", "Olive");
    expect((await reply(signedIn(owner), "/api/support-log")).status).toBe(200);
    for (const person of [admin, staff, support]) {
      const refused = await reply(signedIn(person), "/api/support-log");
      expect([person.role, refused.status, refused.body.code]).toEqual([person.role, 403, "owner_only"]);
    }
    // The gate already: the owner-only area keeps staff out, and support's session reaches only PLATFORM_ROUTES.
    expect(host.routeAccess(sessionOf(staff), "GET", "/api/support-log", {})).toMatchObject({ kind: "refuse", status: 403 });
    expect(routeAccess("GET", "/api/support-log", {})?.need).toBe("owner-support-log.view");
    expect(platformRoute("GET", "/api/support-log")).toBeNull();
    expect(host.platformRefusal(sessionOf(support), "GET", "/api/support-log")).not.toBeNull();
  });

  it("refuses a bad from, to, account, before or limit", async () => {
    const owner = signedIn(add("owner@clinic.example", "owner"));
    for (const query of ["from=2026-02-31", "from=2026-11-30&to=2026-11-01", "to=yesterday", "limit=0", "limit=501", "limit=2.5", "before=0", "before=x", "account=nobody"]) {
      const refused = await reply(owner, `/api/support-log?${query}`);
      expect([query, refused.status, refused.body.code]).toEqual([query, 400, "bad_query"]);
    }
  });

  it("pages by before, names targets at read time, and keeps a removed account's snapshot", async () => {
    const owner = add("owner@clinic.example", "owner", "Olive");
    const support = add("sara@clinicle.example", "platform", "Sara");
    for (let i = 0; i < 3; i += 1) people.supportLog.account(support, "platform.reset-password");
    const first = await reply(signedIn(owner), "/api/support-log?limit=2");
    expect([first.body.entries.length, first.body.more]).toEqual([2, true]);
    const rest = await reply(signedIn(owner), `/api/support-log?limit=2&before=${first.body.entries[1].seq}`);
    expect([rest.body.entries.length, rest.body.more, rest.body.entries[0].seq < first.body.entries[1].seq]).toEqual([1, false, true]);
    expect(first.body.entries[0]).toMatchObject({ kind: "account", action: "platform.reset-password", account: { id: support.id, email: "sara@clinicle.example", name: "Sara" } });
    expect(first.body.accounts).toEqual([{ id: support.id, email: "sara@clinicle.example", name: "Sara", present: true }]);
    people.removePlatform(support.id);
    const after = await reply(signedIn(owner), `/api/support-log?account=${support.id}`);
    expect([after.body.entries.length, after.body.accounts]).toEqual([3, [{ id: support.id, email: "sara@clinicle.example", name: "Sara", present: false }]]);
    // Older than the range: not listed (the range defaults to the last 30 days).
    expect((await reply(signedIn(owner), "/api/support-log?from=2026-01-01&to=2026-01-31")).body.entries).toEqual([]);
  });

  it("names a bot by its current name, else its id, and a person by their address", async () => {
    const owner = add("owner@clinic.example", "owner", "Olive");
    const support = add("sara@clinicle.example", "platform", "Sara");
    const auth = signedIn(support);
    const begin = (method: string, path: string) => {
      const res = { once: () => res, on: () => res } as never;
      expect(people.supportLog.begin({ headers: {} } as never, res, auth, method, path)).toBe(true);
    };
    begin("PATCH", "/api/platform/bots/b-desk/model");
    begin("PATCH", "/api/platform/bots/b-gone/model");
    begin("GET", `/api/access/people/${owner.id}`);
    const { entries } = (await reply(signedIn(owner), "/api/support-log")).body;
    expect(entries.filter((entry: { kind: string }) => entry.kind === "request").map((entry: { target: unknown }) => entry.target)).toEqual([
      { kind: "person", id: owner.id, name: "owner@clinic.example" }, { kind: "bot", id: "b-gone", name: "b-gone" }, { kind: "bot", id: "b-desk", name: "Desk" },
    ]);
  });
});

describe("no route changes the log (test 20)", () => {
  it("answers 405 to every other method, and passes on other paths", async () => {
    const owner = signedIn(add("owner@clinic.example", "owner"));
    for (const method of ["POST", "PUT", "PATCH", "DELETE"]) expect([method, (await reply(owner, "/api/support-log", method)).status]).toEqual([method, 405]);
    expect(await call(owner, "/api/support-log/1", "DELETE")).toBe("pass");
    expect(await call(owner, "/api/support-logs")).toBe("pass");
    expect(routeAccess("DELETE", "/api/support-log", {})?.need).toBe("owner-support-log.view");
    expect(people.supportLog.list({ from: 0, to: NOW + DAY, limit: 10 }).rows).toEqual([]);
  });
});
