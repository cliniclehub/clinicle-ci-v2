// T5, people and caps (SPEC §B-3.7 items 2 to 4, §D-3.3 layer 2, §D-3.4 step 5b): who is a head to the people rules, the
// people list, headsBot and approvalCap now ask the person's permissions. On the seeds, each answers every actor of the
// grid exactly as the oracle does; a credential that is not a clinic person session, and every session off a clinic, gets
// the legacy answer (S-8, S-9). An edit is what changes an answer.
import type { IncomingMessage } from "node:http";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { ApprovalMode } from "../../shared/approval-mode.ts";
import { createPeopleHost, type PeopleHost } from "../host/people-host.ts";
import * as rules from "../people-rules.ts";
import { createPeopleStore, PEOPLE_FILE, PERSON_SESSION_PREFIX, type PeopleStore, type Person, type PersonRole } from "../people-store.ts";
import { resolveRequestAuth, type RequestAuth } from "../request-auth.ts";
import { createPeopleRoutes, type PeopleRouteDeps } from "../routes/people.ts";
import { PASS, type RouteContext } from "../routes/table.ts";
import type { SessionRecord, SessionRegistry } from "../sessions.ts";
import { removeTempDir } from "../testing/cleanup.ts";
import { ACTORS, GRID_BOTS, type GridActor } from "../testing/permissions-legacy/actors.ts";
import * as oracleCaps from "../testing/permissions-legacy/caps.ts";
import * as oracleRules from "../testing/permissions-legacy/people-rules.ts";
import type { PermissionKey, Scope } from "./catalog.ts";

const CEILINGS: readonly ApprovalMode[] = ["ask", "edits", "auto", "full"];
const BOTS = [...Object.keys(GRID_BOTS), "no-such-bot"];
const PERSONS = ACTORS.flatMap((actor) => (actor.person ? [actor.person] : []));

let dir: string;
let stores: PeopleStore[];
let ceiling: ApprovalMode;
const ownedHost = { current: null as unknown as PeopleHost };
const ownerlessHost = { current: null as unknown as PeopleHost };
const rows = new Map<string, Person>();

const rolesFake = {
  departmentsOf: (email: string) => PERSONS.find((one) => one.email === email)?.departments.slice() ?? [],
  departmentsManagedBy: (email: string) => PERSONS.find((one) => one.email === email)?.heads.slice() ?? [],
  isManager: (email: string, department: string) => PERSONS.some((one) => one.email === email && one.heads.includes(department)),
};

function hostWith(people: PeopleStore, excluded = false) {
  return createPeopleHost({
    people, signInList: () => ({ admins: [], members: [] }), excluded: () => excluded, tripwire: false, roles: () => rolesFake,
    bot: (id) => GRID_BOTS[id], approval: () => ({ approvalDefault: "ask", approvalCeiling: ceiling }),
  });
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "omb-people-caps-"));
  ceiling = "full";
  const owned = createPeopleStore(join(dir, `owned-${PEOPLE_FILE}`), { now: () => 1_000 });
  const ownerless = createPeopleStore(join(dir, `ownerless-${PEOPLE_FILE}`), { now: () => 1_000 });
  stores = [owned, ownerless];
  rows.clear();
  for (const actor of ACTORS) {
    if (actor.credential !== "person" || !actor.person) continue;
    const people = actor.ownerSet ? owned : ownerless;
    if (!people.byEmail(actor.person.email)) people.create({ email: actor.person.email, role: actor.person.appRole });
    rows.set(actor.name, people.byEmail(actor.person.email)!);
  }
  // The ownerless clinic is shared too: a second person.
  ownerless.create({ email: "colleague@clinic.example", role: "staff" });
  for (const people of stores) people.setMeta("migrated_at", "1");
  ownedHost.current = hostWith(owned);
  ownerlessHost.current = hostWith(ownerless);
});
afterEach(async () => {
  for (const people of stores) people.close();
  await removeTempDir(dir);
});

const hostOf = (actor: GridActor) => (actor.ownerSet ? ownedHost.current : ownerlessHost.current);
const named = (name: string) => ACTORS.find((actor) => actor.name === name)!;

const sessionOf = (actor: GridActor, more: Partial<SessionRecord> = {}): SessionRecord => {
  const row = rows.get(actor.name);
  const email = row?.email ?? (actor.credential === "person" ? "gone@clinic.example" : undefined);
  return {
    id: `s-${actor.name.replaceAll(" ", "-")}`, tokenHash: "0".repeat(64), label: actor.name, scopes: [...actor.scopes], createdAt: 0, lastSeenAt: 0,
    expiresAt: Number.MAX_SAFE_INTEGER, ...(email ? { email, userId: `${PERSON_SESSION_PREFIX}${row?.id ?? "u_gone000000000000"}` } : {}), ...more,
  };
};

/** The actor's auth as a handler at `method path` sees it, through the gate; null when the gate refuses (T3 covers that). */
function authAt(host: PeopleHost, actor: GridActor, method = "PATCH", path = "/api/bots/ops-bot"): RequestAuth | null {
  if (actor.credential === "loopback" || actor.credential === "cli") return { kind: "loopback", scopes: ["admin", "client"] };
  if (actor.credential === "service") return { kind: "loopback", scopes: ["client"], trust: "service" };
  const nurse = named("staff in Ops");
  const session = actor.credential === "paired" ? { ...sessionOf(actor), email: undefined, userId: undefined }
    : actor.credential === "script" ? sessionOf(nurse, { token: true, scopes: [...actor.scopes] })
    : actor.credential === "move-in" ? sessionOf(nurse, { moveIn: "x0", scopes: [...actor.scopes] })
    : sessionOf(actor);
  const sessions = { authenticate: () => session, redeemStreamTicket: () => null, renew: () => undefined, leftTeam: () => false } as unknown as SessionRegistry;
  const req = { method, url: path, headers: { host: "127.0.0.1:8799", authorization: "Bearer omb_sess_people_caps" }, socket: { remoteAddress: "127.0.0.1" } } as unknown as IncomingMessage;
  return resolveRequestAuth(req, {
    sessions, cookieName: "omb_session", streamPath: "/api/events", url: new URL(path, "http://127.0.0.1:8799"),
    access: host.routeAccess, allows: host.allows,
  }).auth;
}

/** The oracle's headsBot facts: a session's email (none for loopback or a paired device) and the departments it heads. */
const oracleHeads = (actor: GridActor, botId: string | null) => Boolean(botId) && oracleCaps.headsBot(
  { email: ["loopback", "service", "cli", "paired"].includes(actor.credential) ? null : "set", heads: actor.person?.heads ?? [] }, botId ? GRID_BOTS[botId] : null);

/** The grid's actor with its ids as the store has them (the grid names people by email); a script token and a move-in
 * session here are the Ops nurse's own sessions (authAt), so they carry her id. */
function oracleActor(actor: GridActor): oracleRules.Actor {
  const id = rows.get(actor.credential === "script" || actor.credential === "move-in" ? "staff in Ops" : actor.name)?.id ?? null;
  const known = actor.actor;
  if (known.kind === "owner") return { ...known, id: id! };
  return "id" in known ? { ...known, id } : known;
}

const deny = (key: PermissionKey) => ({ key, scope: "all" as Scope, effect: "deny" as const });
function grant(actor: GridActor, set: Array<{ key: PermissionKey; scope: Scope; item?: { kind: "bot"; id: string }; effect: "allow" | "deny" }>) {
  const people = actor.ownerSet ? stores[0]! : stores[1]!;
  people.permissions.write(people.permissions.generation(), { kind: "grants", subject: { kind: "person", id: rows.get(actor.name)!.id }, set }, "u_editor");
}

describe("T5: heads and the approval cap", () => {
  it("headsBot answers every actor of the grid, for every bot, as the oracle does on the seeds", () => {
    const differ: string[] = [];
    for (const actor of ACTORS) {
      const auth = authAt(hostOf(actor), actor);
      if (!auth) continue;
      for (const bot of [...BOTS, null]) {
        const now = hostOf(actor).headsBot(auth, bot);
        if (now !== oracleHeads(actor, bot)) differ.push(`${actor.name} ${bot}: today ${oracleHeads(actor, bot)}, now ${now}`);
      }
    }
    expect(differ).toEqual([]);
  });

  it("approvalCap answers every actor × bot × ceiling as the oracle does, on a shared clinic and off one", () => {
    const offClinic = hostWith(stores[0]!, true);
    expect([ownedHost.current.clinicShared(), ownerlessHost.current.clinicShared(), offClinic.clinicShared()]).toEqual([true, true, false]);
    const differ: string[] = [];
    let asked = 0;
    for (const value of CEILINGS) {
      ceiling = value;
      for (const actor of ACTORS) {
        for (const host of [hostOf(actor), offClinic]) {
          const auth = authAt(host, actor);
          if (!auth) continue;
          for (const bot of [...BOTS, null]) {
            asked += 1;
            const want = oracleCaps.approvalCap({ clinicShared: host.clinicShared(), role: actor.role, headsBot: oracleHeads(actor, bot) }, value);
            const now = host.approvalCap(auth, bot);
            if (now !== want) differ.push(`${value} ${actor.name} ${bot} shared=${host.clinicShared()}: today ${want}, now ${now}`);
          }
        }
      }
    }
    expect(differ).toEqual([]);
    expect(asked).toBeGreaterThan(CEILINGS.length * ACTORS.length * BOTS.length);
  });

  it("follows the person's permissions: an untick of bots.edit ends a head's bots, an item grant makes one, bot-tools.edit is an admin's ceiling", () => {
    const head = named("head of Ops");
    const nurse = named("staff in Ops");
    const admin = named("admin");
    grant(head, [deny("bots.edit")]);
    grant(nurse, [{ key: "bots.edit", scope: "all", item: { kind: "bot", id: "general-bot" }, effect: "allow" }]);
    grant(admin, [deny("bot-tools.edit")]);
    const host = ownedHost.current;
    const [headAuth, nurseAuth, adminAuth] = [head, nurse, admin].map((actor) => authAt(host, actor)!);
    expect([host.headsBot(headAuth!, "ops-bot"), host.approvalCap(headAuth!, "ops-bot")]).toEqual([false, null]);
    expect(BOTS.map((bot) => host.headsBot(nurseAuth!, bot))).toEqual(BOTS.map((bot) => bot === "general-bot"));
    expect([host.approvalCap(nurseAuth!, "general-bot"), host.approvalCap(nurseAuth!, "ops-bot")]).toEqual(["auto", null]);
    // Without bot-tools.edit an admin gives a bot at most what bots.edit at `all` does: Auto. headsBot is never the admin path.
    expect([host.approvalCap(adminAuth!, "ops-bot"), host.headsBot(adminAuth!, "ops-bot")]).toEqual(["auto", false]);
  });
});

describe("T5: the people rules", () => {
  const targets = (): Array<{ id: string; role: PersonRole; status: Person["status"] }> => [
    ...stores[0]!.list(), { id: "u_disabled", role: "staff", status: "disabled" }, { id: "u_admin2", role: "admin", status: "active" },
  ];
  const changes = [{}, { name: "N" }, { role: "admin" as const }, { role: "staff" as const }, { status: "disabled" as const }, { status: "active" as const }];

  it("builds every actor of the grid (but the command line, which is no request) as the oracle's actor, on the seeds", () => {
    for (const actor of ACTORS.filter((one) => one.credential !== "cli")) {
      const auth = authAt(hostOf(actor), actor, "GET", "/api/people");
      if (!auth) continue;
      expect([actor.name, hostOf(actor).actorFor(auth)]).toEqual([actor.name, oracleActor(actor)]);
    }
  });

  it("so every rule answers every actor × target × change as the oracle does", () => {
    const differ: string[] = [];
    for (const actor of ACTORS.filter((one) => one.credential !== "cli")) {
      const auth = authAt(hostOf(actor), actor, "GET", "/api/people");
      if (!auth) continue;
      const now = hostOf(actor).actorFor(auth);
      const then = oracleActor(actor);
      const pairs: Array<[string, unknown, unknown]> = [];
      for (const role of ["owner", "admin", "staff", "platform"] as const) {
        for (const departments of [[], ["Ops"], ["Finance"], ["Ops", "Finance"]]) {
          pairs.push([`create ${role} ${departments}`, rules.createRefusal(now, role, departments)?.code, oracleRules.createRefusal(then, role, departments)?.code]);
        }
      }
      for (const target of targets()) {
        for (const ownerSet of [true, false]) {
          for (const change of changes) {
            const context = { ownerSet, activeAdmins: 1 };
            pairs.push([`change ${target.id} ${JSON.stringify(change)} ${ownerSet}`, rules.changeRefusal(now, target, change, context)?.code, oracleRules.changeRefusal(then, target, change, context)?.code]);
          }
          pairs.push([`transfer ${target.id} ${ownerSet}`, rules.transferRefusal(now, target, { ownerSet })?.code, oracleRules.transferRefusal(then, target, { ownerSet })?.code]);
        }
        pairs.push([`reset ${target.id}`, rules.resetRefusal(now, target)?.code, oracleRules.resetRefusal(then, target)?.code]);
        pairs.push([`assign ${target.id}`, rules.assignRefusal(now, target)?.code, oracleRules.assignRefusal(then, target)?.code]);
      }
      for (const [what, got, want] of pairs) if (got !== want) differ.push(`${actor.name} ${what}: today ${want}, now ${got}`);
    }
    expect(differ).toEqual([]);
  });

  it("makes a head of whoever holds people.create for the departments they head: unticked, a head is staff to the rules", () => {
    const head = named("head of Ops");
    grant(head, [deny("people.create")]);
    const auth = authAt(ownedHost.current, head, "GET", "/api/people")!;
    expect(ownedHost.current.actorFor(auth)).toEqual({ kind: "staff", id: rows.get(head.name)!.id });
  });

  it("refuses a head unticked from people.create, whom today lets add staff to Ops, as permission_denied (S-11)", async () => {
    const head = named("head of Ops");
    grant(head, [deny("people.create")]);
    const auth = authAt(ownedHost.current, head, "POST", "/api/people");
    const reply = { status: 0, body: undefined as any };
    if (auth) {
      const routes = createPeopleRoutes({ people: stores[0]!, roles: () => rolesFake, departments: () => ["Ops"], host: ownedHost.current, record: () => {} } as unknown as PeopleRouteDeps);
      await routes({
        req: { headers: {} } as never, res: { setHeader: () => {} } as never, url: new URL("http://x/api/people"), path: "/api/people", method: "POST", auth,
        json: ((_res: unknown, status: number, value: unknown) => { reply.status = status; reply.body = value; }) as never,
        readBody: (async () => ({ email: "new@clinic.example", role: "staff", departments: ["Ops"] })) as never,
      } as RouteContext);
    }
    expect([auth === null ? "gate" : "route", reply.status, reply.body?.code]).toEqual(["route", 403, "permission_denied"]);
  });
});

describe("T5: the people list follows people.view", () => {
  async function list(host: PeopleHost, auth: RequestAuth, people: PeopleStore) {
    const reply = { status: 0, body: undefined as any };
    const routes = createPeopleRoutes({ people, roles: () => rolesFake, departments: () => [], host, record: () => {} } as unknown as PeopleRouteDeps);
    const answered = await routes({
      req: { headers: {} } as never, res: { setHeader: () => {} } as never, url: new URL("http://x/api/people"), path: "/api/people", method: "GET", auth,
      json: ((_res: unknown, status: number, value: unknown) => { reply.status = status; reply.body = value; }) as never, readBody: (async () => undefined) as never,
    } as RouteContext);
    expect(answered).not.toBe(PASS);
    return reply;
  }
  /** Today: the owner, an admin and the machine's owner list everyone; a head, the people of the departments they head. */
  function today(actor: GridActor, people: PeopleStore): { status: number; emails?: string[] } {
    const everyone = ["owner", "admin", "local"].includes(oracleActor(actor).kind);
    const heads = oracleActor(actor).kind === "head" ? actor.person!.heads : [];
    if (!everyone && heads.length === 0) return { status: 403 };
    return { status: 200, emails: people.list().filter((person) => person.role !== "platform")
      .filter((person) => everyone || rolesFake.departmentsOf(person.email).some((department) => heads.includes(department))).map((person) => person.email) };
  }

  it("answers every actor of the grid as today, on the seeds", async () => {
    for (const actor of ACTORS.filter((one) => one.credential !== "cli")) {
      const people = actor.ownerSet ? stores[0]! : stores[1]!;
      const auth = authAt(hostOf(actor), actor, "GET", "/api/people");
      if (!auth) continue;
      const got = await list(hostOf(actor), auth, people);
      const want = today(actor, people);
      expect([actor.name, got.status, want.emails ? got.body.people.map((one: { email: string }) => one.email) : got.body.code])
        .toEqual([actor.name, want.status, want.emails ?? "admin_only"]);
    }
  });

  it("refuses a head unticked from people.view (permission_denied) and lists everyone to a staff member given it at `all`", async () => {
    const head = named("head of Ops");
    const locked = named("staff in a locked department");
    grant(head, [deny("people.view")]);
    grant(locked, [{ key: "people.view", scope: "all", effect: "allow" }]);
    const refused = await list(ownedHost.current, authAt(ownedHost.current, head, "GET", "/api/people")!, stores[0]!);
    expect([refused.status, refused.body.code]).toEqual([403, "permission_denied"]);
    grant(head, [deny("people.view"), deny("people.create")]);
    const both = await list(ownedHost.current, authAt(ownedHost.current, head, "GET", "/api/people")!, stores[0]!);
    expect([both.status, both.body.code]).toEqual([403, "permission_denied"]);
    const listed = await list(ownedHost.current, authAt(ownedHost.current, locked, "GET", "/api/people")!, stores[0]!);
    expect([listed.status, listed.body.people.length]).toEqual([200, stores[0]!.list().filter((person) => person.role !== "platform").length]);
  });
});
