// SPEC-P34.md P5 §4 tests 24 to 29, 28 as the task words it: the staff-list check as a route, through the gate with S-8's
// tripwire on so the ROUTE_ACCESS rows are proven. Made-up people only; the plan holds no name, mobile or date.
import type { IncomingMessage } from "node:http";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { ImportPlan } from "../../shared/people-import.ts";
import { createPeopleHost, type PeopleHost } from "../host/people-host.ts";
import { createPeopleStore, PEOPLE_FILE, PERSON_SESSION_PREFIX, scopesOf, type PeopleStore, type Person, type PersonRole } from "../people-store.ts";
import { resolveRequestAuth, type RequestAuth } from "../request-auth.ts";
import type { SessionRecord, SessionRegistry } from "../sessions.ts";
import { removeTempDir } from "../testing/cleanup.ts";
import { STAFF_LIST_NAMES, STAFF_LIST_PRIVATE, staffListFixture } from "../testing/xlsx-fixture.ts";
import { createPeopleImportRoutes } from "./people-import.ts";
import { PASS, type RouteContext } from "./table.ts";

const DRY_RUN = "/api/people/import/dry-run";
const NO_CONTENT = "Clinicle support looks after how this clinic's system runs, never its conversations, files, Knowledge Bases or patient data.";
let dir: string;
let people: PeopleStore;
let host: PeopleHost;
let departments: string[];
let reads: number;
const rows = new Map<string, Person>();

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "omb-people-import-route-"));
  people = createPeopleStore(join(dir, PEOPLE_FILE), { now: () => 1_000 });
  rows.clear();
  for (const [name, role] of [["owner", "owner"], ["admin", "admin"], ["head", "staff"], ["ada", "staff"], ["support", "platform"]] as Array<[string, PersonRole]>) {
    rows.set(name, people.create({ email: `${name}@clinic.example`, name, role }));
  }
  people.setMeta("migrated_at", "1");
  host = createPeopleHost({ people, signInList: () => ({ admins: [], members: [] }), excluded: () => false, tripwire: true });
  // A head: people.create at the department only, which the gate's `all` rule does not reach.
  people.permissions.write(people.permissions.generation(), { kind: "grants", subject: { kind: "person", id: rows.get("head")!.id },
    set: [{ key: "people.create", scope: "headed", effect: "allow" }] }, "cli");
  departments = ["Reception"];
  reads = 0;
});
afterEach(async () => {
  vi.restoreAllMocks();
  people.close();
  await removeTempDir(dir);
});

const sessionOf = (person: Person): SessionRecord => ({
  id: `s-${person.id}`, tokenHash: "0".repeat(64), label: person.email, scopes: [...scopesOf(person.role)], createdAt: 0, lastSeenAt: 0,
  expiresAt: Number.MAX_SAFE_INTEGER, userId: `${PERSON_SESSION_PREFIX}${person.id}`,
  ...(person.role === "platform" ? {} : { email: person.email }),
});
/** resolveRequestAuth as index.ts wires it: platformRefusal, then the gate and its allows. */
function authOf(name: string, method: string, path: string) {
  const session = sessionOf(rows.get(name)!);
  const sessions = { authenticate: () => session, redeemStreamTicket: () => null, renew: () => undefined, leftTeam: () => false } as unknown as SessionRegistry;
  const req = { method, url: path, headers: { host: "127.0.0.1:8799", authorization: "Bearer omb_sess_import" }, socket: { remoteAddress: "127.0.0.1" } } as unknown as IncomingMessage;
  return resolveRequestAuth(req, { sessions, cookieName: "omb_session", streamPath: "/api/events", url: new URL(path, "http://127.0.0.1:8799"),
    restricted: (one, m, p) => host.platformRefusal(one, m, p), access: host.routeAccess, allows: host.allows });
}
const routes = (active = host.active) => createPeopleImportRoutes({ active, people, departments: () => departments, host });
const base64 = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64");
const FILE = () => base64(staffListFixture());

async function run(auth: RequestAuth, method: string, path: string, body?: unknown, active = host.active) {
  const reply = { status: 0, body: undefined as any };
  const url = new URL(`http://x${path}`);
  const out = await routes(active)({
    req: { headers: {} } as never, res: { setHeader: () => {}, writeHead: (status: number) => ({ end: () => { reply.status = status; } }) } as never, url, path: url.pathname, method, auth,
    json: ((_res: unknown, status: number, value: unknown) => { reply.status = status; reply.body = value; }) as never,
    readBody: (async () => { reads += 1; if (body instanceof Error) throw body; return body; }) as never,
  } as RouteContext);
  if (out === PASS) throw new Error(`${method} ${path} passed`);
  return reply;
}
async function call(name: string, method: string, path: string, body?: unknown) {
  const { auth, ...refused } = authOf(name, method, path);
  return auth ? run(auth, method, path, body) : { status: refused.status, body: refused as any };
}
const refusal = (reply: { status: number; body: any }) => [reply.status, reply.body?.code];
/** The gate's refusal of a session without the admin scope: no code, only its sentence. */
const gated = (reply: { status: number; body: any }) => [reply.status, reply.body?.error];
const NO_ADMIN = "forbidden: this session lacks the admin scope";
const OPTIONS = { pilotDepartments: ["RECEPTION", "FINANCE"], adminRoles: ["Super Admin", "SysAdmin"], ownerRow: 3 };

describe("POST /api/people/import/dry-run", () => {
  it("24: answers an admin the plan, refuses staff and a head at the gate and a service caller in the handler, and lets the machine's owner in", async () => {
    const plan = await call("admin", "POST", DRY_RUN, { file: FILE(), ...OPTIONS });
    expect(plan.status).toBe(200);
    expect((plan.body.plan as ImportPlan)).toMatchObject({ people: { kept: 11 }, accounts: { existing: 4, wouldCreate: 11, active: 8, held: 3 }, blocking: 0,
      apply: { available: false, code: "import_needs_usernames" } });
    expect(plan.body.plan.departments.find(({ sheetName }: { sheetName: string }) => sheetName === "RECEPTION")).toMatchObject({ match: "existing", existingName: "Reception", pilot: true });
    expect(gated(await call("ada", "POST", DRY_RUN, { file: FILE() }))).toEqual([403, NO_ADMIN]);
    expect(gated(await call("head", "POST", DRY_RUN, { file: FILE() })), "people.create at the department does not reach a scope-all row").toEqual([403, NO_ADMIN]);
    const loopback = (trust?: "service") => ({ kind: "loopback", scopes: ["admin", "client"], ...(trust ? { trust } : {}) }) as RequestAuth;
    expect(refusal(await run(loopback("service"), "POST", DRY_RUN, { file: FILE() }))).toEqual([403, "import_forbidden"]);
    expect((await run(loopback(), "POST", DRY_RUN, { file: FILE() })).status).toBe(200);
  });

  it("24: a support session is refused with today's sentence and one refused support log row holding the path only", async () => {
    const { auth, status, error } = authOf("support", "POST", DRY_RUN);
    expect([auth, status, error]).toEqual([null, 403, NO_CONTENT]);
    const log = people.supportLog.list({ from: 0, to: Number.MAX_SAFE_INTEGER, limit: 50 }).rows.filter(({ action }) => action === "refused");
    expect(log.map(({ kind, method, path, targetId }) => [kind, method, path, targetId])).toEqual([["request", "POST", DRY_RUN, null]]);
  });

  it("25: answers 404 no_people off a clinic", async () => {
    const { auth } = authOf("admin", "POST", DRY_RUN);
    expect(refusal(await run(auth!, "POST", DRY_RUN, { file: FILE() }, () => false))).toEqual([404, "no_people"]);
  });

  it("26: refuses bad base64, an extra field, 21 admin roles and an unusable owner row as import_bad_request, and a body or file over its limit as 413", async () => {
    const bad = async (body: unknown) => refusal(await call("admin", "POST", DRY_RUN, body));
    expect(await bad({ file: "not base64!" })).toEqual([400, "import_bad_request"]);
    expect(await bad({ file: FILE(), extra: 1 })).toEqual([400, "import_bad_request"]);
    expect(await bad({ file: FILE(), adminRoles: Array.from({ length: 21 }, (_, i) => `Role ${i}`) })).toEqual([400, "import_bad_request"]);
    expect(await bad({ file: FILE(), ownerRow: 0 })).toEqual([400, "import_bad_request"]);
    expect(await bad({ file: FILE(), pilotDepartments: [""] })).toEqual([400, "import_bad_request"]);
    expect(await bad(null)).toEqual([400, "import_bad_request"]);
    expect(await bad(Object.assign(new Error("too big"), { status: 413 }))).toEqual([413, "import_too_large"]);
    expect(await bad({ file: base64(new Uint8Array(2 * 1024 * 1024 + 1)) })).toEqual([413, "import_too_large"]);
  });

  it("answers the sheet's own problems with the spec's codes, and an unknown pilot department with its name", async () => {
    const answer = async (file: string, more: object = {}) => call("admin", "POST", DRY_RUN, { file, ...more });
    expect(refusal(await answer(base64(new TextEncoder().encode("not a workbook"))))).toEqual([400, "import_unreadable"]);
    const unknown = await answer(FILE(), { pilotDepartments: ["Nowhere"] });
    expect([unknown.status, unknown.body.code, unknown.body.errorKey, unknown.body.errorParams]).toEqual([400, "import_unknown_department", "serverError.import.unknownDepartment", { department: "Nowhere" }]);
  });

  it("27: writes no admin-activity row, changes no people.db row and emits no live frame", async () => {
    const generation = people.permissions.generation();
    const count = people.list().length;
    people.permissions.frames();
    const frames = vi.fn();
    people.onChange(frames);
    expect((await call("admin", "POST", DRY_RUN, { file: FILE(), ...OPTIONS })).status).toBe(200);
    expect([people.permissions.generation(), people.list().length, people.permissions.frames(), frames.mock.calls.length]).toEqual([generation, count, [], 0]);
  });

  it("29: prints nothing, for an unreadable file and for the fixture, and the reply holds no fixture name, mobile or date", async () => {
    const logged = (["log", "warn", "error", "info", "debug"] as const).map((method) => vi.spyOn(console, method).mockImplementation(() => {}));
    const unreadable = await call("admin", "POST", DRY_RUN, { file: base64(new TextEncoder().encode("junk")) });
    const checked = await call("admin", "POST", DRY_RUN, { file: FILE(), ...OPTIONS });
    expect(logged.flatMap((spy) => spy.mock.calls)).toEqual([]);
    for (const said of [JSON.stringify(unreadable.body), JSON.stringify(checked.body)]) {
      for (const value of [...STAFF_LIST_NAMES, ...STAFF_LIST_PRIVATE, "05000000"]) expect(said).not.toContain(value);
    }
  });
});

describe("POST /api/people/import/dry-run with the saved role aliases (SPEC-LEFTOVERS L8)", () => {
  const INVENTORY = "r_0000000000000011";
  const PHARMACY = "r_0000000000000012";
  beforeEach(() => {
    people.permissions.write(people.permissions.generation(), { kind: "batch", writes: [
      { kind: "role.create", id: INVENTORY, name: "Store Manager Inventory", description: "" }, { kind: "role.create", id: PHARMACY, name: "Store Manager Pharmacy", description: "" },
      { kind: "role.create", id: "r_0000000000000013", name: "Secretary", description: "" },
      { kind: "aliases.set", aliases: [{ name: "Store Manager", roleIds: [INVENTORY, PHARMACY] }] },
    ] }, "cli");
  });

  it("reads them as it reads the saved roles, and a role deleted later makes the alias a blocking problem", async () => {
    const checked = await call("admin", "POST", DRY_RUN, { file: FILE(), ...OPTIONS });
    expect([checked.status, checked.body.plan.roles.aliases, checked.body.plan.blocking]).toEqual([200, [{ name: "Store Manager", people: 1 }], 0]);
    expect(checked.body.plan.roles.known).toEqual(expect.arrayContaining([{ name: "Store Manager Inventory", roleId: INVENTORY, people: 1 }, { name: "Store Manager Pharmacy", roleId: PHARMACY, people: 1 }]));
    people.permissions.write(people.permissions.generation(), { kind: "role.delete", id: INVENTORY }, "cli");
    const later = await call("admin", "POST", DRY_RUN, { file: FILE(), ...OPTIONS });
    expect([later.body.plan.roles.aliases, later.body.plan.blocking]).toEqual([[{ name: "Store Manager", people: 1, broken: true }], 1]);
    expect(later.body.plan.roles.known.map(({ name }: { name: string }) => name)).not.toContain("Store Manager Pharmacy");
  });

  it("SPEC-P6 T §3.3: never reads another organisation's aliases", async () => {
    const db = new DatabaseSync(join(dir, PEOPLE_FILE));
    db.exec("UPDATE permission_role_aliases SET workspace_id = 'ws_other'");
    db.close();
    const checked = await call("admin", "POST", DRY_RUN, { file: FILE(), ...OPTIONS });
    expect([checked.status, checked.body.plan.roles.aliases]).toEqual([200, undefined]);
    expect(checked.body.plan.roles.unsplit.map(({ text }: { text: string }) => text)).toContain("Store ManagerSecretary");
  });

  it("refuses an alias that is, or names, an admin role name with its name", async () => {
    for (const adminRoles of [["Store Manager"], ["store manager pharmacy"]]) {
      const reply = await call("admin", "POST", DRY_RUN, { file: FILE(), adminRoles });
      expect([reply.status, reply.body.code, reply.body.errorKey, reply.body.errorParams]).toEqual([400, "import_alias_admin_role", "serverError.import.aliasAdminRole", { alias: "Store Manager" }]);
    }
  });
});

describe("POST /api/people/import", () => {
  it("28: answers 409 import_needs_usernames without reading the body, to an admin; staff stay at the gate", async () => {
    const reply = await call("admin", "POST", "/api/people/import", { file: FILE() });
    expect([reply.status, reply.body.code, reply.body.errorKey]).toEqual([409, "import_needs_usernames", "serverError.import.needsUsernames"]);
    expect(reads).toBe(0);
    expect(gated(await call("ada", "POST", "/api/people/import", {}))).toEqual([403, NO_ADMIN]);
    expect(gated(await call("head", "POST", "/api/people/import", {}))).toEqual([403, NO_ADMIN]);
  });

  it("passes every other method and path to the next route", async () => {
    const { auth } = authOf("admin", "POST", DRY_RUN);
    for (const [method, path] of [["GET", "/api/people/import"], ["GET", DRY_RUN], ["POST", "/api/people/import/activate"], ["POST", "/api/people"]]) {
      await expect(run(auth!, method!, path!)).rejects.toThrow("passed");
    }
  });
});
