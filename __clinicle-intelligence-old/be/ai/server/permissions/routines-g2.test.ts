// T12, G2 (SPEC S-7, §B-3.7 item 5, §D-3.4 step 5d, decision 11): on a clinic a shared routine is changed, deleted or run
// only by its creator, the editors of its bot or someone holding routines.* at `all`. The creator is recorded on POST
// /api/routines for a clinic person session and dropped on delete; a routine made before that has as its author the
// person whose private chat it lives in, else nobody. Off a clinic, and for every credential that is not a clinic person
// session, nothing changes.
import type { IncomingMessage } from "node:http";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { VisibleSet } from "../bot-visibility.ts";
import { createBotAccessGate } from "../host/bot-access-gate.ts";
import { createPeopleHost, type PeopleHost } from "../host/people-host.ts";
import { personKey } from "../person-key.ts";
import { createPeopleStore, PEOPLE_FILE, PERSON_SESSION_PREFIX, scopesOf, type PeopleStore, type Person, type PersonRole } from "../people-store.ts";
import { resolveRequestAuth, type RequestAuth } from "../request-auth.ts";
import type { Routine, RoutineManager } from "../routines.ts";
import { createRoutineRoutes } from "../routes/routines.ts";
import type { RouteContext } from "../routes/table.ts";
import type { SessionRecord, SessionRegistry } from "../sessions.ts";
import { removeTempDir } from "../testing/cleanup.ts";

const OPS = { owner: "owner@clinic.example", admin: "admin@clinic.example", head: "head@clinic.example", ada: "ada@clinic.example", bob: "bob@clinic.example" };
const HEADS: Record<string, string[]> = { [OPS.head]: ["Ops"] };
const MEMBERS: Record<string, string[]> = { [OPS.head]: ["Ops"], [OPS.ada]: ["Ops"], [OPS.bob]: ["Ops"] };
const rolesFake = {
  departmentsOf: (email: string) => MEMBERS[email]?.slice() ?? [],
  departmentsManagedBy: (email: string) => HEADS[email]?.slice() ?? [],
  isManager: (email: string, department: string) => HEADS[email]?.includes(department) === true,
};
const BOTS: Record<string, { section: string }> = { "ops-bot": { section: "Ops" }, "general-bot": { section: "" } };
const REFUSED = {
  error: "Only the routine's creator, the bot's editors or an admin can change or run this routine.",
  errorKey: "serverError.access.routine", code: "permission_denied",
};

let dir: string;
let people: PeopleStore;
let host: PeopleHost;
const rows = new Map<string, Person>();
/** The routines this server has, and the person key whose private chat each lives in (teamRoutines.home). */
let routines: Map<string, Routine>;
let homes: Map<string, string>;

function hostFor(store: PeopleStore) {
  return createPeopleHost({
    people: store, signInList: () => ({ admins: [], members: [] }), excluded: () => false, tripwire: false, roles: () => rolesFake,
    bot: (id) => BOTS[id], visible: () => true,
    routine: (id) => { const routine = routines.get(id); return routine && { botId: routine.botId, home: homes.get(id) ?? null }; },
  });
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "omb-routines-g2-"));
  people = createPeopleStore(join(dir, PEOPLE_FILE), { now: () => 1_000 });
  rows.clear();
  for (const [name, role] of [["owner", "owner"], ["admin", "admin"], ["head", "staff"], ["ada", "staff"], ["bob", "staff"]] as const) {
    rows.set(name, people.create({ email: OPS[name], role: role as PersonRole }));
  }
  people.setMeta("migrated_at", "1");
  host = hostFor(people);
  routines = new Map();
  homes = new Map();
});
afterEach(async () => {
  people.close();
  await removeTempDir(dir);
});

const sessionOf = (person: Person, more: Partial<SessionRecord> = {}): SessionRecord => ({
  id: `s-${person.id}`, tokenHash: "0".repeat(64), label: person.email, scopes: [...scopesOf(person.role)], createdAt: 0, lastSeenAt: 0,
  expiresAt: Number.MAX_SAFE_INTEGER, email: person.email, userId: `${PERSON_SESSION_PREFIX}${person.id}`, ...more,
});
/** The auth a handler at `method path` sees, through the gate. */
function authOf(session: SessionRecord, method: string, path: string, on: PeopleHost = host): RequestAuth {
  const sessions = { authenticate: () => session, redeemStreamTicket: () => null, renew: () => undefined, leftTeam: () => false } as unknown as SessionRegistry;
  const req = { method, url: path, headers: { host: "127.0.0.1:8799", authorization: "Bearer omb_sess_routines" }, socket: { remoteAddress: "127.0.0.1" } } as unknown as IncomingMessage;
  const { auth } = resolveRequestAuth(req, { sessions, cookieName: "omb_session", streamPath: "/api/events", url: new URL(path, "http://127.0.0.1:8799"),
    access: on.routeAccess, allows: on.allows });
  if (!auth) throw new Error(`the gate refused ${method} ${path}`);
  return auth;
}
const as = (name: string) => sessionOf(rows.get(name)!);

/** A clinic member's VisibleSet: every bot shown, no levels enforced (a clinic is not a Team Cloud). */
const VISIBLE = { member: true, enforcesLevels: false, level: () => "edit" } as unknown as VisibleSet;
function gate(on: PeopleHost = host) {
  return createBotAccessGate({
    botName: (id) => id, roomBots: () => [], threadOwner: () => undefined, run: () => undefined,
    routine: (id) => routines.get(id), routineWriter: on.routineAuthorKey, allows: on.allows,
  });
}
/** What the request gate answers this session on a routine's change, delete and run. */
function changes(session: SessionRecord | RequestAuth, id: string, on: PeopleHost = host) {
  const refusal = gate(on);
  return [["PATCH", `/api/routines/${id}`], ["DELETE", `/api/routines/${id}`], ["POST", `/api/routines/${id}/run`]].map(([method, path]) => {
    const auth = "kind" in session ? session : authOf(session, method!, path!, on);
    return refusal({ headers: {} } as IncomingMessage, auth, method!, path!, VISIBLE);
  });
}

/** POST /api/routines and DELETE /api/routines/:id as index.ts serves them, on a fake routine manager. */
async function routineRoute(session: SessionRecord | RequestAuth, method: "POST" | "DELETE", path: string, body?: unknown, on: PeopleHost = host) {
  let made = 0;
  const manager = {
    listRoutines: () => [...routines.values()],
    create: (input: { botId: string; name: string }) => { const routine = { id: `rt-${++made}-${routines.size}`, ...input } as unknown as Routine; routines.set(routine.id, routine); return routine; },
    remove: (id: string) => routines.delete(id),
  } as unknown as RoutineManager;
  const routes = createRoutineRoutes({
    routines: () => manager, visibleFor: () => VISIBLE, hiddenRoutineTarget: () => null,
    teamRoutines: { bodyRefusal: () => null, justMe: (_auth, input) => input }, routineModelChecks: { check: () => ({ ok: false, status: 400, error: "" }), bot: () => undefined, engineSwitchNeedsAsk: () => false } as never,
    actorKey: (auth) => personKey(auth.session), withRoutineWriter: (_writer, work) => work(), cloudRoutineAuthors: null,
    cloudOwnerSession: () => false, cloudOwnerPerson: () => false, ownerOrAdmin: () => false, phones: { routineAuthors: null, routineEdited: () => {} } as never,
    moveFreeze: { frozen: () => false }, ownerStartedRoutineRuns: new Set(), cloudHome: false, cloudTeam: false, cloudOwnerKey: null, routineAuthors: on,
  });
  const reply = { status: 0, body: undefined as any };
  const auth = "kind" in session ? session : authOf(session, method, path, on);
  await routes({
    req: {} as never, res: {} as never, url: new URL(`http://x${path}`), path, method, auth,
    json: ((_res: unknown, status: number, value: unknown) => { reply.status = status; reply.body = value; }) as never, readBody: (async () => body) as never,
  } as RouteContext);
  return reply;
}
const make = async (name: string, botId = "ops-bot") => {
  const made = await routineRoute(as(name), "POST", "/api/routines", { name: `${name}'s routine`, botId });
  expect(made.status).toBe(201);
  return made.body.routine.id as string;
};

describe("T12: G2, who changes, deletes and runs a shared routine on a clinic", () => {
  it("records a clinic person's routine as theirs when they make it, and forgets it when it is deleted", async () => {
    const id = await make("ada");
    expect(people.permissions.routineAuthor(id)).toBe(rows.get("ada")!.id);
    expect(host.routineAuthorKey(id), "bot-access-gate's routineWriter").toBe(personKey({ id: "", email: OPS.ada }));
    expect((await routineRoute(as("ada"), "DELETE", `/api/routines/${id}`)).status).toBe(200);
    expect(people.permissions.routineAuthor(id)).toBeUndefined();
  });

  it("refuses staff B's change, delete and run of staff A's routine; the author, the bot's head and an admin pass", async () => {
    const id = await make("ada");
    expect(changes(as("bob"), id), "another staff member").toEqual([REFUSED, REFUSED, REFUSED]);
    for (const name of ["ada", "head", "admin", "owner"]) expect(changes(as(name), id), name).toEqual([null, null, null]);
  });

  it("gives a routine made before Phase 0 to the person whose private chat it lives in, else to nobody", async () => {
    routines.set("old-private", { id: "old-private", botId: "ops-bot" } as Routine);
    homes.set("old-private", personKey({ id: "", email: OPS.ada }));
    routines.set("old-shared", { id: "old-shared", botId: "ops-bot" } as Routine);
    expect(changes(as("ada"), "old-private"), "its chat's person").toEqual([null, null, null]);
    expect(changes(as("bob"), "old-private")).toEqual([REFUSED, REFUSED, REFUSED]);
    for (const name of ["ada", "bob"]) expect(changes(as(name), "old-shared"), name).toEqual([REFUSED, REFUSED, REFUSED]);
    for (const name of ["head", "admin"]) expect(changes(as(name), "old-shared"), name).toEqual([null, null, null]);
  });

  it("needs a head for a department bot only: a General bot's routine is its author's and the admins'", async () => {
    const id = await make("ada", "general-bot");
    expect(changes(as("head"), id)).toEqual([REFUSED, REFUSED, REFUSED]);
    expect(changes(as("admin"), id)).toEqual([null, null, null]);
  });

  it("leaves a routine that does not exist to the route's 404", () => {
    expect(changes(as("bob"), "no-such-routine")).toEqual([null, null, null]);
  });

  it("asks nothing of a credential that is not a clinic person session, and records no author for it", async () => {
    const id = await make("ada");
    const paired: RequestAuth = { kind: "session", via: "bearer", scopes: ["client"], session: { ...as("bob"), email: undefined, userId: undefined } };
    const loopback: RequestAuth = { kind: "loopback", scopes: ["admin", "client"] };
    for (const auth of [paired, loopback]) expect(changes(auth, id)).toEqual([null, null, null]);
    const byDevice = await routineRoute(paired, "POST", "/api/routines", { name: "device's", botId: "ops-bot" });
    expect(people.permissions.routineAuthor(byDevice.body.routine.id)).toBeUndefined();
  });

  it("changes nothing off a clinic: anyone who sees the bot changes its routines, and no author is recorded", async () => {
    const single = createPeopleStore(join(dir, `single-${PEOPLE_FILE}`), { now: () => 1_000 });
    try {
      const off = hostFor(single);
      const ada = single.create({ email: OPS.ada, role: "staff" }), bob = single.create({ email: OPS.bob, role: "staff" });
      const made = await routineRoute(sessionOf(ada), "POST", "/api/routines", { name: "Ada's", botId: "ops-bot" }, off);
      expect(single.permissions.routineAuthor(made.body.routine.id)).toBeUndefined();
      expect(changes(sessionOf(bob), made.body.routine.id, off)).toEqual([null, null, null]);
    } finally {
      single.close();
    }
  });
});
