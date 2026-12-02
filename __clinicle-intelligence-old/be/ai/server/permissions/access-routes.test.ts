// The editor's routes (SPEC §B-3.11 A1 to A12, §B-3.9 at write time, §B-3.12, §B-3.13, §D-4 T11, T14, T15): the
// catalog, a person's permissions and one's own, roles and their people, personal ticks and unticks, bulk edit (a server
// preview, then all or nothing), the guard rails on every write, one admin-activity row per write and none for a refusal,
// and the live frames without ids. Through the gate, as a request reaches them. Made-up people only.
import type { IncomingMessage } from "node:http";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { Box, PersonAccess } from "../../shared/access.ts";
import type { AdminActionRow } from "../admin-activity.ts";
import { createPeopleHost, type PeopleHost } from "../host/people-host.ts";
import { createPeopleStore, PEOPLE_FILE, PERSON_SESSION_PREFIX, scopesOf, type PeopleStore, type Person, type PersonRole } from "../people-store.ts";
import { resolveRequestAuth, type RequestAuth } from "../request-auth.ts";
import { createAccessRoutes } from "../routes/access.ts";
import { PASS, type RouteContext } from "../routes/table.ts";
import type { SessionRecord, SessionRegistry } from "../sessions.ts";
import { createTeamRoles, type TeamRoles } from "../team-roles.ts";
import { removeTempDir } from "../testing/cleanup.ts";
import { ACTIONS, AREAS, PERMISSIONS } from "./catalog.ts";
import { PLATFORM_GRANTS } from "./platform.ts";

const EMAIL = { owner: "owner@clinic.example", admin: "admin@clinic.example", admin2: "admin2@clinic.example", head: "head@clinic.example",
  ada: "ada@clinic.example", bob: "bob@clinic.example" };
const BOTS = [
  { id: "ops-bot", name: "Ops helper", section: "Ops" },
  { id: "general-bot", name: "Front desk", section: "" },
  { id: "finance-bot", name: "Ledger", section: "Finance" },
];
const LOOPBACK: RequestAuth = { kind: "loopback", scopes: ["admin", "client"] };

let dir: string;
let people: PeopleStore;
let roles: TeamRoles;
let host: PeopleHost;
let records: Array<Omit<AdminActionRow, "at" | "actor">>;
/** What every layer reads as now; fixed at 1_000 unless a test moves it. */
let clock = 1_000;
const rows = new Map<string, Person>();

function setUp(names: ReadonlyArray<readonly [string, PersonRole]>) {
  dir = mkdtempSync(join(tmpdir(), "omb-access-routes-"));
  people = createPeopleStore(join(dir, PEOPLE_FILE), { now: () => clock });
  roles = createTeamRoles(dir);
  rows.clear();
  for (const [name, role] of names) rows.set(name, people.create({ email: `${name}@clinic.example`, name, role }));
  people.setMeta("migrated_at", "1");
  roles.set("Ops", { members: [EMAIL.ada, EMAIL.bob], managers: [EMAIL.head], access: "chat" });
  host = createPeopleHost({
    people, signInList: () => ({ admins: [], members: [] }), excluded: () => false, tripwire: false, roles: () => roles, now: () => clock,
    bot: (id) => BOTS.find((bot) => bot.id === id), bots: () => BOTS, platformItems: () => ({ "mapping-set": [{ id: "ms-2", name: "Visits", department: "" }] }),
    visible: (viewer, id) => {
      const section = BOTS.find((bot) => bot.id === id)?.section;
      return section !== undefined && (viewer.kind === "all" || section === "" || roles.departmentsOf(viewer.email ?? "").includes(section));
    },
  });
  records = [];
  clock = 1_000;
}
beforeEach(() => setUp([["owner", "owner"], ["admin", "admin"], ["admin2", "admin"], ["head", "staff"], ["ada", "staff"], ["bob", "staff"]]));
afterEach(async () => {
  people.close();
  await removeTempDir(dir);
});

const sessionOf = (person: Person): SessionRecord => ({
  id: `s-${person.id}`, tokenHash: "0".repeat(64), label: person.email, scopes: [...scopesOf(person.role)], createdAt: 0, lastSeenAt: 0,
  expiresAt: Number.MAX_SAFE_INTEGER, email: person.email, userId: `${PERSON_SESSION_PREFIX}${person.id}`,
});
/** The auth a handler at `method path` sees, through the gate, or the gate's refusal. */
function authOf(name: string, method: string, path: string, headers: Record<string, string> = {}) {
  const session = sessionOf(rows.get(name)!);
  const sessions = { authenticate: () => session, redeemStreamTicket: () => null, renew: () => undefined, leftTeam: () => false } as unknown as SessionRegistry;
  const req = { method, url: path, headers: { host: "127.0.0.1:8799", authorization: "Bearer omb_sess_access", ...headers }, socket: { remoteAddress: "127.0.0.1" } } as unknown as IncomingMessage;
  return resolveRequestAuth(req, { sessions, cookieName: "omb_session", streamPath: "/api/events", url: new URL(path, "http://127.0.0.1:8799"),
    access: host.routeAccess, allows: host.allows });
}

const record = (_auth: RequestAuth, row: Omit<AdminActionRow, "at" | "actor">) => { records.push(row); };
const history = () => records.map((row, index) => ({ ...row, at: new Date(1_000 + index).toISOString(), actor: { kind: "cli" as const } }));
const routes = () => createAccessRoutes({ requests: host.requests, active: host.active, record, people, host, activity: history, now: () => clock });

/** `during`: what happens while the body is still arriving. */
async function call(name: string | RequestAuth, method: string, path: string, body?: unknown, during?: () => void, headers: Record<string, string> = {}) {
  let auth: RequestAuth;
  if (typeof name === "string") {
    const { auth: through, ...refused } = authOf(name, method, path, headers);
    if (!through) return { status: refused.status, body: refused as any };
    auth = through;
  } else auth = name;
  const reply = { status: 0, body: undefined as any };
  const url = new URL(`http://x${path}`);
  const out = await routes()({
    req: { headers } as never, res: { setHeader: () => {}, writeHead: (status: number) => ({ end: () => { reply.status = status; } }) } as never, url, path: url.pathname, method, auth,
    json: ((_res: unknown, status: number, value: unknown) => { reply.status = status; reply.body = value; }) as never, readBody: (async () => { during?.(); return body; }) as never,
  } as RouteContext);
  if (out === PASS) throw new Error(`${method} ${path} passed`);
  return reply;
}
const id = (name: string) => rows.get(name)!.id;
const keyIndex = (key: string) => [...PERMISSIONS.keys()].indexOf(key as never);
const refusal = (reply: { status: number; body: any }) => [reply.status, reply.body?.code];
const box = (access: { boxes: Box[] }, key: string, item?: string) => {
  const [area, action] = key.split(".");
  return access.boxes.find((one) => one.area === area && one.action === action && one.item === item);
};
const personOf = async (editor: string | RequestAuth, name: string) => (await call(editor, "GET", `/api/access/people/${id(name)}`)).body as PersonAccess;
const edit = async (editor: string | RequestAuth, name: string, change: Record<string, unknown>, version?: string) =>
  call(editor, "PATCH", `/api/access/people/${id(name)}`, { version: version ?? String(people.permissions.generation()), ...change });
const editPerson = (editor: string | RequestAuth, person: string, change: Record<string, unknown>, during?: () => void) =>
  call(editor, "PATCH", `/api/access/people/${person}`, { version: String(people.permissions.generation()), ...change }, during);
const tick = (key: string, more: Record<string, unknown> = {}) => ({ area: key.split(".")[0], action: key.split(".")[1], set: "add", ...more });
const untick = (key: string, more: Record<string, unknown> = {}) => ({ area: key.split(".")[0], action: key.split(".")[1], set: "remove", ...more });
const reaches = (name: string, method: string, path: string) => authOf(name, method, path).auth !== null;
const newRole = async (name: string, more: Record<string, unknown> = {}) => {
  const made = await call("admin", "POST", "/api/access/roles", { name, ...more });
  expect(made.status, JSON.stringify(made.body)).toBe(201);
  return made.body.role.id as string;
};
const editRole = (editor: string, role: string, change: Record<string, unknown>) =>
  call(editor, "PATCH", `/api/access/roles/${role}`, { version: String(people.permissions.generation()), ...change });
/** Gives a staff member the editor's keys, as the owner would. */
const EDITOR_KEYS = ["access.view", "access.edit", "access.create", "access.delete"] as const;
const manager = (name: string) => people.permissions.write(people.permissions.generation(), { kind: "grants", subject: { kind: "person", id: id(name) },
  set: (["access.view", "access.edit", "access.create", "access.delete"] as const).map((key) => ({ key, scope: "all" as const, effect: "allow" as const })) }, "cli");

describe("A1, A2: the catalog and one's own permissions", () => {
  it("serves every area of the catalog, in order, to anyone signed in, without the hidden key", async () => {
    const catalog = await call("ada", "GET", "/api/access/catalog");
    expect(catalog.status).toBe(200);
    expect(catalog.body.actions).toEqual([...ACTIONS]);
    expect(catalog.body.areas.map((area: { id: string }) => area.id)).toEqual(AREAS.map((area) => area.id));
    expect(catalog.body.areas[0]).toEqual({ id: "bots", labelKey: "permissions.area.bots", group: "bots", actions: ["view", "create", "edit", "delete", "approve", "use"],
      scopes: ["all", "in", "headed"], items: { view: ["bot"], edit: ["bot"], approve: ["bot"], use: ["bot"] } });
    expect(catalog.body.areas.find((area: { id: string }) => area.id === "people")).toMatchObject({ adminsOnly: ["edit"] });
    expect(catalog.body.areas.find((area: { id: string }) => area.id === "owner-backups")).toMatchObject({ ownerOnly: true });
  });

  it("gives the caller their own permissions read-only, with where each one comes from", async () => {
    const mine = await call("ada", "GET", "/api/access/me");
    expect(mine.status).toBe(200);
    const access = mine.body as PersonAccess;
    expect([access.person.email, access.editable, access.readOnlyReason, access.roles]).toEqual([EMAIL.ada, false, "self", [{ id: "staff", name: "Staff", kind: "app", from: "account" }]]);
    expect(box(access, "bots.use")).toEqual({ area: "bots", action: "use", state: "role", effective: true, sources: [{ kind: "role", roleId: "staff", name: "Staff", scope: "in" }], mayChange: false, code: "access_self" });
    expect(box(access, "clinic-data.export"), "Staff export as they do today").toMatchObject({ state: "role", effective: true });
    expect(box(access, "activity.view")).toMatchObject({ state: "none", effective: false, sources: [] });
    expect(box(access, "owner-backups.view")).toMatchObject({ state: "owner", effective: false });
    expect(access.items.bot?.map((bot) => bot.id), "the bots they see").toEqual(["ops-bot", "general-bot"]);
    expect(box(access, "bots.use", "bot:ops-bot")).toMatchObject({ state: "role", effective: true });
    expect(access.boxes.some((one) => one.area === "system")).toBe(false);
    const head = (await call("head", "GET", "/api/access/me")).body as PersonAccess;
    expect(head.roles).toEqual([{ id: "staff", name: "Staff", kind: "app", from: "account" }, { id: "head", name: "Head of department", kind: "app", from: "heads" }]);
    expect(box(head, "bots.edit")).toMatchObject({ state: "role", sources: [{ kind: "role", roleId: "head", name: "Head of department", scope: "headed" }] });
  });

  it("answers no person behind the request 404, and off a clinic every route 404 no_people", async () => {
    expect(refusal(await call(LOOPBACK, "GET", "/api/access/me"))).toEqual([404, "person_not_found"]);
    host = createPeopleHost({ people, signInList: () => ({ admins: [], members: [] }), excluded: () => true, tripwire: false });
    expect(refusal(await call(LOOPBACK, "GET", "/api/access/catalog"))).toEqual([404, "no_people"]);
  });
});

describe("A3, A4: a person's permissions, and the guard rails at write time (T11)", () => {
  it("lets only holders of access.view read someone's page, and marks what the editor may not change", async () => {
    expect(refusal(await call("ada", "GET", `/api/access/people/${id("bob")}`)), "the gate: staff hold no access.view").toEqual([403, "permission_denied"]);
    const ada = await personOf("admin", "ada");
    expect([ada.editable, ada.readOnlyReason]).toEqual([true, undefined]);
    expect(box(ada, "bots.use")).toMatchObject({ state: "role", mayChange: true });
    expect(box(ada, "settings-ai.view")).toMatchObject({ state: "none", mayChange: false, code: "access_admins_only" });
    expect(box(ada, "owner-backups.view")).toMatchObject({ state: "owner", mayChange: false, code: "access_owner_only" });
    expect((await personOf("admin", "owner")).readOnlyReason).toBe("owner");
    expect((await personOf("admin", "admin")).readOnlyReason).toBe("self");
    expect((await personOf("admin", "admin2")).boxes.every((one) => !one.mayChange), "an admin is the owner's to change").toBe(true);
    expect(refusal(await call("admin", "GET", `/api/access/people/u_${"z".repeat(16)}`))).toEqual([404, "person_not_found"]);
  });

  it("refuses one's own page, the owner, another admin, adminsOnly and owner-only keys, and a stale version; writes nothing", async () => {
    const before = people.permissions.generation();
    expect(refusal(await edit("admin", "admin", { boxes: [untick("bots.use")] }))).toEqual([403, "access_self"]);
    expect(refusal(await edit("admin", "owner", { boxes: [untick("bots.use")] }))).toEqual([403, "access_role_fixed"]);
    expect(refusal(await edit("admin", "admin2", { boxes: [untick("bots.use")] }))).toEqual([403, "access_owner_only"]);
    expect(refusal(await edit("admin", "ada", { boxes: [tick("settings-ai.view")] }))).toEqual([403, "access_admins_only"]);
    expect(refusal(await edit("owner", "ada", { boxes: [tick("owner-backups.view")] }))).toEqual([403, "access_owner_only"]);
    expect(refusal(await edit("admin", "ada", { boxes: [tick("bots.create")] })), "a scope the area lists is needed").toEqual([400, "bad_change"]);
    expect(refusal(await edit("admin", "ada", { boxes: [tick("bots.create", { scope: "own" })] }))).toEqual([400, "bad_change"]);
    expect(refusal(await edit("admin", "ada", { boxes: [{ area: "bots", action: "print", set: "add" }] }))).toEqual([400, "bad_change"]);
    const stale = await edit("admin", "ada", { boxes: [untick("bots.use")] }, String(before - 1));
    expect(refusal(stale)).toEqual([409, "access_stale"]);
    expect(stale.body.access.version, "the fresh page comes with the refusal").toBe(String(before));
    expect([people.permissions.generation(), records]).toEqual([before, []]);
    expect((await edit("owner", "admin2", { boxes: [untick("bots.delete")] })).status, "the owner changes an admin").toBe(200);
  });

  it("lets an editor give only what they hold at scope all, untick anything, and never name an item they cannot see", async () => {
    manager("ada");
    expect(refusal(await edit("ada", "bob", { boxes: [tick("activity.view")] }))).toEqual([403, "access_above_own"]);
    const unticked = await edit("ada", "bob", { boxes: [untick("documents.create")] });
    expect(unticked.status, JSON.stringify(unticked.body)).toBe(200);
    expect(box(unticked.body as PersonAccess, "documents.create")).toMatchObject({ state: "personal-remove", effective: false });
    const hidden = await edit("ada", "bob", { boxes: [untick("bots.use", { item: "bot:finance-bot" })] });
    expect(refusal(hidden)).toEqual([404, "unknown_item"]);
    expect(JSON.stringify(hidden.body)).not.toContain("finance-bot");
    expect(refusal(await edit("admin", "bob", { boxes: [tick("clinic-data.use", { item: "mapping-set:ms-1" })] }))).toEqual([404, "unknown_item"]);
    const given = await edit("admin", "bob", { boxes: [tick("bots.use", { item: "bot:finance-bot" })] });
    expect(box(given.body as PersonAccess, "bots.use", "bot:finance-bot")).toMatchObject({ state: "personal-add" });
    expect(box(given.body as PersonAccess, "bots.use", "bot:finance-bot")?.scope).toBeUndefined();
    // A personal allow names the scope it was given at: the viewer's own list holds it there, not everywhere.
    const headed = await edit("admin", "bob", { boxes: [tick("bots.create", { scope: "headed" })] });
    expect(headed.status, JSON.stringify(headed.body)).toBe(200);
    expect(box(headed.body as PersonAccess, "bots.create")).toMatchObject({ state: "personal-add", scope: "headed", sources: [] });
    expect(refusal(await edit("admin", "ada", { roles: { add: ["admin"] } })), "an app role comes from People").toEqual([403, "access_role_fixed"]);
    expect(refusal(await edit("admin", "ada", { roles: { add: [`r_${"z".repeat(16)}`] } }))).toEqual([404, "unknown_role"]);
  });

  it("refuses leaving a clinic with no owner without anyone who manages permissions (409 last_role_editor)", async () => {
    people.close();
    await removeTempDir(dir);
    setUp([["lone", "staff"], ["bob", "staff"]]);
    manager("lone");
    const last = await edit(LOOPBACK, "lone", { boxes: [untick("access.edit")] });
    expect(refusal(last)).toEqual([409, "last_role_editor"]);
    expect(records).toEqual([]);
  });

  it("weighs G8 over the whole write: removing several roles that each give access.edit is refused", async () => {
    people.close();
    await removeTempDir(dir);
    setUp([["lone", "staff"], ["bob", "staff"]]);
    const editing = EDITOR_KEYS.map((key) => ({ key, scope: "all" as const, effect: "allow" as const }));
    for (const role of ["r_editorsaaaaaaaaa", "r_editorsbbbbbbbbb"]) {
      people.permissions.write(people.permissions.generation(), { kind: "batch", writes: [{ kind: "role.create", id: role, name: `Editors ${role.at(-1)}`, description: "" },
        { kind: "grants", subject: { kind: "role", id: role }, set: editing }, { kind: "members", roleId: role, add: [id("lone")], remove: [] }] }, "cli");
    }
    const before = people.permissions.generation();
    expect(refusal(await edit(LOOPBACK, "lone", { roles: { remove: ["r_editorsaaaaaaaaa", "r_editorsbbbbbbbbb"] } }))).toEqual([409, "last_role_editor"]);
    expect([people.permissions.generation(), records]).toEqual([before, []]);
  });

  it("keeps the owner out of every clinic role: an admin adds or removes them nowhere, alone or in bulk (G4)", async () => {
    const leads = await newRole("Leads");
    expect(refusal(await edit("admin", "owner", { roles: { add: [leads] } }))).toEqual([403, "access_role_fixed"]);
    expect(refusal(await edit("admin", "owner", { roles: { remove: [leads] } }))).toEqual([403, "access_role_fixed"]);
    const bulk = await call("admin", "POST", "/api/access/people/bulk", { people: [id("ada"), id("owner")], change: { kind: "addRole", roleId: leads } });
    expect(bulk.body).toEqual({ applied: false, results: [{ personId: id("ada"), outcome: "changes" },
      { personId: id("owner"), outcome: "refused", errorKey: "serverError.access.roleFixed" }] });
    expect(people.permissions.rolesOf(id("owner"))).toEqual([]);
    expect(refusal(await editRole("owner", leads, { boxes: [tick("activity.view")] })), "the owner still edits it").toEqual([200, undefined]);
  });

  it("weighs the editor's permissions as they are once the body is in, not when it began (§B-3.9)", async () => {
    manager("ada");
    const revoke = () => people.permissions.write(people.permissions.generation(), { kind: "grants", subject: { kind: "person", id: id("ada") },
      set: EDITOR_KEYS.map((key) => ({ key, scope: "all" as const, effect: "clear" as const })) }, "cli");
    const made = await call("ada", "POST", "/api/access/roles", { name: "Sneaky" }, revoke);
    expect(refusal(made)).toEqual([403, "access_forbidden"]);
    expect(people.permissions.roles().map((role) => role.name)).toEqual([]);
    manager("ada");
    let version = "";
    const edited = await editPerson("ada", id("bob"), { boxes: [untick("bots.use")] }, () => { revoke(); version = String(people.permissions.generation()); });
    expect(refusal(edited)).toEqual([403, "access_forbidden"]);
    expect(version).not.toBe("");
    expect(people.permissions.grantsOf("person", id("bob"))).toEqual([]);
  });

  it("stores a person's untick of a listed mapping set, and refuses its allow as the audience's (G6d, G9)", async () => {
    const unticked = await edit("admin", "bob", { boxes: [untick("clinic-data.use", { item: "mapping-set:ms-2" })] });
    expect(unticked.status, JSON.stringify(unticked.body)).toBe(200);
    expect(box(unticked.body as PersonAccess, "clinic-data.use", "mapping-set:ms-2")).toMatchObject({ state: "personal-remove" });
    expect(refusal(await edit("admin", "ada", { boxes: [tick("clinic-data.use", { item: "mapping-set:ms-2" })] }))).toEqual([409, "audience_item"]);
  });
});

describe("SPEC-P34 P3 test 10: Clinicle support reads the roles and a person's access, and changes nothing", () => {
  it("reads through its fixed role; every write is refused at the gate and, past it, by the guard", async () => {
    const support = people.create({ email: "support@clinicle.example", role: "platform" });
    // A support sign-in's session has no email (routes/password-sign-in.ts).
    const session: SessionRecord = { ...sessionOf(support), email: undefined };
    const sessions = { authenticate: () => session, redeemStreamTicket: () => null, renew: () => undefined, leftTeam: () => false } as unknown as SessionRegistry;
    const through = (method: string, path: string) => resolveRequestAuth(
      { method, url: path, headers: { host: "127.0.0.1:8799", authorization: "Bearer omb_sess_access" }, socket: { remoteAddress: "127.0.0.1" } } as unknown as IncomingMessage,
      { sessions, cookieName: "omb_session", streamPath: "/api/events", url: new URL(path, "http://127.0.0.1:8799"),
        restricted: (one, m, p) => host.platformRefusal(one, m, p), access: host.routeAccess, allows: host.allows });
    const page = `/api/access/people/${id("ada")}`;
    const read = await personOf(through("GET", page).auth!, "ada");
    expect([read.editable, read.boxes.some((one) => one.mayChange)]).toEqual([false, false]);
    expect((await call(through("GET", "/api/access/roles").auth!, "GET", "/api/access/roles")).status).toBe(200);
    expect((await call(through("GET", "/api/access/roles/staff").auth!, "GET", "/api/access/roles/staff")).status).toBe(200);
    for (const [method, path] of [["PATCH", page], ["POST", "/api/access/people/bulk"], ["POST", "/api/access/roles"], ["PATCH", "/api/access/roles/staff"],
      ["DELETE", "/api/access/roles/staff"], ["GET", "/api/access/roles/staff/people"], ["GET", "/api/access/roles/staff/history"]] as const) {
      expect([method, path, through(method, path).status]).toEqual([method, path, 403]);
    }
    // Were a write to get past the gate, support's editor holds no access.edit.
    const version = String(people.permissions.generation());
    expect(refusal(await call(through("GET", page).auth!, "PATCH", page, { version, boxes: [tick("bots.use")] }))).toEqual([403, "access_forbidden"]);
    expect(records).toEqual([]);
  });
});

describe("T14: an edit applies at the next request, and a personal untick wins", () => {
  it("gives a role's holders its permission at their next request; their untick wins; a role edit keeps it", async () => {
    expect(reaches("bob", "GET", "/api/admin-activity")).toBe(false);
    const exporters = await newRole("Auditors");
    expect((await editRole("admin", exporters, { boxes: [tick("activity.view")] })).status).toBe(200);
    expect((await edit("admin", "bob", { roles: { add: [exporters] } })).status).toBe(200);
    expect(reaches("bob", "GET", "/api/admin-activity"), "no restart, no new sign-in").toBe(true);
    expect((await edit("admin", "bob", { boxes: [untick("activity.view")] })).status).toBe(200);
    expect(reaches("bob", "GET", "/api/admin-activity")).toBe(false);
    expect((await editRole("admin", exporters, { boxes: [untick("activity.view")] })).status).toBe(200);
    expect((await editRole("admin", exporters, { boxes: [tick("activity.view")] })).status).toBe(200);
    expect(reaches("bob", "GET", "/api/admin-activity"), "the personal untick stays through the role's edits").toBe(false);
    const bob = await personOf("admin", "bob");
    expect(box(bob, "activity.view")).toMatchObject({ state: "personal-remove", sources: [{ kind: "role", roleId: exporters, name: "Auditors", scope: "all" }] });
    expect(bob.roles).toContainEqual({ id: exporters, name: "Auditors", kind: "clinic" });
  });

  it("changes the Staff template for every staff member, and a removed export reaches the tool check", async () => {
    expect((await editRole("admin", "staff", { boxes: [untick("clinic-data.export")] })).status).toBe(200);
    expect(box(await personOf("admin", "ada"), "clinic-data.export")).toMatchObject({ state: "none", effective: false });
    expect(host.toolRefusal(null, "clinic-data.export"), "unproven work is the Staff template").not.toBeNull();
    expect((await editRole("admin", "staff", { boxes: [tick("clinic-data.export", { scope: "in" })] })).status).toBe(200);
    expect(box(await personOf("admin", "ada"), "clinic-data.export")).toMatchObject({ state: "role", effective: true });
  });
});

describe("A6 to A12: roles", () => {
  it("lists the app roles first, then the clinic's, with their people", async () => {
    const auditors = await newRole("Auditors", { description: "Read the activity" });
    await edit("admin", "bob", { roles: { add: [auditors] } });
    const listed = await call("admin", "GET", "/api/access/roles");
    expect(listed.body.roles).toEqual([
      { id: "owner", name: "Owner", kind: "app", fixed: true, people: 1, personalChanges: 0 },
      { id: "platform", name: "Clinicle support", kind: "app", fixed: true, people: 0, personalChanges: 0 },
      { id: "admin", name: "Admin", kind: "app", people: 2, personalChanges: 0 },
      { id: "head", name: "Head of department", kind: "app", people: 1, personalChanges: 0 },
      { id: "staff", name: "Staff", kind: "app", people: 3, personalChanges: 0 },
      { id: auditors, name: "Auditors", description: "Read the activity", kind: "clinic", people: 1, personalChanges: 0 },
    ]);
    expect(refusal(await call("ada", "GET", "/api/access/roles"))).toEqual([403, "permission_denied"]);
    expect((await call("admin", "GET", `/api/access/roles/${auditors}/people`)).body).toEqual({ people: [{ id: id("bob"), name: "bob", email: EMAIL.bob, departments: ["Ops"], personalChanges: 0 }] });
    expect(refusal(await call("admin", "GET", `/api/access/roles/r_${"z".repeat(16)}`))).toEqual([404, "unknown_role"]);
  });

  it("keeps the app roles' names and people, the Owner role and a held role out of reach", async () => {
    const owner = (await call("admin", "GET", "/api/access/roles/owner")).body;
    expect([owner.editable, owner.readOnlyReason, box(owner, "owner-backups.view")?.state]).toEqual([false, "owner", "owner"]);
    expect(refusal(await editRole("admin", "admin", { boxes: [untick("bots.delete")] }))).toEqual([403, "access_holds_role"]);
    expect(refusal(await editRole("admin", "staff", { name: "Everyone" }))).toEqual([403, "access_role_fixed"]);
    expect(refusal(await call("admin", "DELETE", "/api/access/roles/staff"))).toEqual([403, "access_role_fixed"]);
    const staff = (await call("admin", "GET", "/api/access/roles/staff")).body;
    expect([staff.editable, box(staff, "bots.use")]).toEqual([true, expect.objectContaining({ state: "role", mayChange: true, sources: [{ kind: "role", roleId: "staff", name: "Staff", scope: "in" }] })]);
    expect(box(staff, "settings-ai.view")).toMatchObject({ state: "none", mayChange: false, code: "access_admins_only" });
    expect((await call("admin", "GET", "/api/access/roles/admin")).body.readOnlyReason).toBe("holds");
  });

  it("shows Clinicle support's fixed role read-only: its keys, never its accounts as people, never editable or copied (P3 test 9)", async () => {
    people.create({ email: "support@clinicle.example", role: "platform" });
    expect((await call("admin", "GET", "/api/access/roles")).body.roles[1]).toEqual({ id: "platform", name: "Clinicle support", kind: "app", fixed: true, people: 1, personalChanges: 0 });
    const detail = (await call("admin", "GET", "/api/access/roles/platform")).body;
    expect([detail.editable, detail.readOnlyReason, detail.role.id]).toEqual([false, "support", "platform"]);
    expect(detail.boxes.filter((one: Box) => one.effective && !one.item).map((one: Box) => `${one.area}.${one.action}`)).toEqual(PLATFORM_GRANTS.slice().sort((a, b) => keyIndex(a) - keyIndex(b)));
    expect(detail.boxes.some((one: Box) => one.mayChange || one.state === "personal-add")).toBe(false);
    expect(box(detail, "conversations.edit")?.effective).toBe(false);
    expect(box(detail, "owner-support-log.view")).toMatchObject({ state: "owner", effective: false });
    expect(refusal(await editRole("admin", "platform", { name: "Mine" }))).toEqual([403, "access_role_fixed"]);
    expect(refusal(await editRole("admin", "platform", { boxes: [tick("bots.use")] }))).toEqual([403, "access_role_fixed"]);
    expect(refusal(await call("admin", "DELETE", "/api/access/roles/platform"))).toEqual([403, "access_role_fixed"]);
    expect(refusal(await call("admin", "GET", "/api/access/roles/platform/people"))).toEqual([404, "unknown_role"]);
    expect(refusal(await call("admin", "POST", "/api/access/roles", { name: "Copy", copyOf: "platform" }))).toEqual([404, "unknown_role"]);
    expect(refusal(await call("admin", "PATCH", `/api/access/people/${id("ada")}`, { version: String(people.permissions.generation()), roles: { add: ["platform"] } }))).toEqual([404, "unknown_role"]);
    expect(records).toEqual([]);
  });

  it("renames, duplicates and deletes a clinic role, refusing a name in use and a copy above the editor", async () => {
    const auditors = await newRole("Auditors");
    await editRole("admin", auditors, { boxes: [tick("activity.view")] });
    expect(refusal(await call("admin", "POST", "/api/access/roles", { name: " auditors " }))).toEqual([409, "role_name_taken"]);
    expect(refusal(await call("admin", "POST", "/api/access/roles", { name: "" }))).toEqual([400, "role_name_invalid"]);
    const copy = await call("admin", "POST", "/api/access/roles", { name: "Copy of Auditors", copyOf: auditors });
    expect([copy.status, box(copy.body, "activity.view")?.state]).toEqual([201, "role"]);
    // An admin holds conversations.* for their own only, so a copy of Staff is the owner's to make (G6).
    expect(refusal(await call("admin", "POST", "/api/access/roles", { name: "Copy of Staff", copyOf: "staff" }))).toEqual([403, "access_above_own"]);
    const staffCopy = await call("owner", "POST", "/api/access/roles", { name: "Copy of Staff", copyOf: "staff" });
    expect([staffCopy.status, box(staffCopy.body, "bots.use")?.sources]).toEqual([201, [{ kind: "role", roleId: staffCopy.body.role.id, name: "Copy of Staff", scope: "in" }]]);
    expect(refusal(await call("owner", "POST", "/api/access/roles", { name: "Copy of Admin", copyOf: "admin" })), "a clinic role holds no adminsOnly key").toEqual([403, "access_admins_only"]);
    manager("ada");
    expect(refusal(await call("ada", "POST", "/api/access/roles", { name: "Mine", copyOf: auditors }))).toEqual([403, "access_above_own"]);
    expect((await editRole("admin", auditors, { name: "Activity readers", description: "Read it" })).body.role).toMatchObject({ name: "Activity readers", description: "Read it" });
    await edit("admin", "bob", { roles: { add: [auditors] } });
    expect((await call("admin", "DELETE", `/api/access/roles/${auditors}`)).status).toBe(204);
    expect(people.permissions.rolesOf(id("bob"))).toEqual([]);
    expect(refusal(await call("admin", "DELETE", `/api/access/roles/${auditors}`))).toEqual([404, "unknown_role"]);
  });

  it("refuses an admin adding to a clinic role another admin holds: the owner's (S-10)", async () => {
    const leads = await newRole("Leads");
    expect((await call("owner", "PATCH", `/api/access/people/${id("admin2")}`, { version: String(people.permissions.generation()), roles: { add: [leads] } })).status).toBe(200);
    const added = await editRole("admin", leads, { boxes: [tick("activity.view")] });
    expect([added.status, added.body.code, added.body.errorKey]).toEqual([403, "access_owner_only", "serverError.access.adminHolds"]);
    expect((await editRole("owner", leads, { boxes: [tick("activity.view")] })).status).toBe(200);
    expect((await editRole("admin", leads, { boxes: [untick("activity.view")] })).status, "removing is allowed").toBe(200);
  });

  it("pages a role's history, newest first", async () => {
    const auditors = await newRole("Auditors");
    await editRole("admin", auditors, { boxes: [tick("activity.view")] });
    await edit("admin", "bob", { boxes: [untick("bots.use")] });
    const page = await call("admin", "GET", `/api/access/roles/${auditors}/history`);
    expect(page.body.more).toBe(false);
    expect(page.body.entries.map((entry: { action: string }) => entry.action)).toEqual(["role.update", "role.create"]);
    const older = await call("admin", "GET", `/api/access/roles/${auditors}/history?before=${encodeURIComponent(page.body.entries[0].at)}`);
    expect(older.body.entries.map((entry: { action: string }) => entry.action)).toEqual(["role.create"]);
  });
});

describe("A5: bulk edit, a server preview, then all or nothing", () => {
  it("previews without writing, applies only when nobody is refused, and only to the preview it was shown", async () => {
    const body = (more: Record<string, unknown>) => ({ people: [id("ada"), id("bob"), id("head")], change: { kind: "box", ...untick("documents.export") }, ...more });
    await edit("admin", "bob", { boxes: [untick("documents.export")] });
    records = [];
    const before = people.permissions.generation();
    const preview = await call("admin", "POST", "/api/access/people/bulk", body({ dryRun: true }));
    expect(preview.body).toEqual({ applied: false, results: [
      { personId: id("ada"), outcome: "changes" }, { personId: id("bob"), outcome: "same" }, { personId: id("head"), outcome: "changes" },
    ] });
    expect(people.permissions.generation()).toBe(before);
    const withSelf = await call("admin", "POST", "/api/access/people/bulk", { people: [id("ada"), id("admin")], change: { kind: "box", ...untick("documents.export") } });
    expect(withSelf.body).toEqual({ applied: false, results: [{ personId: id("ada"), outcome: "changes" },
      { personId: id("admin"), outcome: "refused", errorKey: "serverError.access.self" }] });
    expect(people.permissions.generation()).toBe(before);
    const moved = await call("admin", "POST", "/api/access/people/bulk", body({ expect: [id("ada")] }));
    expect(refusal(moved)).toEqual([409, "access_stale"]);
    expect(moved.body.results).toEqual(preview.body.results);
    const applied = await call("admin", "POST", "/api/access/people/bulk", body({ expect: [id("ada"), id("head")] }));
    expect([applied.status, applied.body.applied]).toEqual([200, true]);
    expect(people.permissions.generation()).toBe(before + 1);
    expect(box(await personOf("admin", "head"), "documents.export")).toMatchObject({ state: "personal-remove" });
    expect(records.map((row) => [row.action, row.target?.id])).toEqual([["person.permissions.bulk", id("ada")], ["person.permissions.bulk", id("head")]]);
    expect(records[0]!.after).toEqual({ allow: [], deny: ["documents.export"], bulk: expect.stringMatching(/^b_/) });
    const roled = await newRole("Auditors");
    const added = await call("admin", "POST", "/api/access/people/bulk", { people: [id("ada"), id("bob")], change: { kind: "addRole", roleId: roled } });
    expect([added.body.applied, people.permissions.membersOf(roled)]).toEqual([true, [id("ada"), id("bob")]]);
  });

  it("writes and records a person listed twice once", async () => {
    const applied = await call("admin", "POST", "/api/access/people/bulk", { people: [id("ada"), id("ada")], change: { kind: "box", ...untick("documents.export") } });
    expect(applied.body).toEqual({ applied: true, results: [{ personId: id("ada"), outcome: "changes" }] });
    expect(records.map((row) => [row.action, row.target?.id])).toEqual([["person.permissions.bulk", id("ada")]]);
  });

  it("weighs G8 over the whole batch: unticking every editor at once is refused (409 last_role_editor)", async () => {
    people.close();
    await removeTempDir(dir);
    setUp([["lone", "staff"], ["bob", "staff"]]);
    manager("lone");
    manager("bob");
    const before = people.permissions.generation();
    const all = await call(LOOPBACK, "POST", "/api/access/people/bulk", { people: [id("lone"), id("bob")], change: { kind: "box", ...untick("access.edit") } });
    expect([refusal(all), all.body.applied]).toEqual([[409, "last_role_editor"], undefined]);
    expect([people.permissions.generation(), records]).toEqual([before, []]);
    const one = await call(LOOPBACK, "POST", "/api/access/people/bulk", { people: [id("lone")], change: { kind: "box", ...untick("access.edit") } });
    expect([one.status, one.body.applied]).toEqual([200, true]);
  });
});

describe("T15: one admin-activity row per write, none for a refusal, no secret", () => {
  it("writes the §B-3.12 rows", async () => {
    const auditors = await newRole("Auditors");
    await editRole("admin", auditors, { boxes: [tick("activity.view")] });
    await editRole("admin", "staff", { boxes: [untick("webhooks.view")] });
    await edit("admin", "bob", { roles: { add: [auditors] }, boxes: [untick("bots.use"), tick("bots.use", { item: "bot:finance-bot" })] });
    await edit("admin", "bob", { boxes: [tick("bots.use", { item: "bot:finance-bot" })] });
    await edit("admin", "admin", { boxes: [untick("bots.use")] });
    await editRole("admin", auditors, { name: "Readers" });
    await call("admin", "DELETE", `/api/access/roles/${auditors}`);
    expect(records).toEqual([
      { category: "people", action: "role.create", target: { kind: "role", id: auditors, name: "Auditors" }, after: { name: "Auditors" } },
      { category: "people", action: "role.update", target: { kind: "role", id: auditors, name: "Auditors" }, changed: ["permissions"],
        before: { added: [], removed: [], denied: [] }, after: { added: ["activity.view@all"], removed: [], denied: [] } },
      { category: "people", action: "role.update", target: { kind: "role", id: "staff", name: "Staff" }, changed: ["permissions"],
        before: { added: [], removed: [], denied: [] }, after: { added: [], removed: [], denied: ["webhooks.view"] } },
      { category: "people", action: "person.roles.update", target: { kind: "person", id: id("bob"), name: EMAIL.bob }, after: { added: [auditors], removed: [] } },
      { category: "people", action: "person.permissions.update", target: { kind: "person", id: id("bob"), name: EMAIL.bob },
        before: { allow: [], deny: [] }, after: { allow: ["bots.use@bot:finance-bot"], deny: ["bots.use"] } },
      { category: "people", action: "role.update", target: { kind: "role", id: auditors, name: "Readers" }, changed: ["name"], before: { name: "Auditors" }, after: { name: "Readers" } },
      { category: "people", action: "role.delete", target: { kind: "role", id: auditors, name: "Readers" }, before: { name: "Readers", people: 1 } },
    ]);
    expect(JSON.stringify(records)).not.toMatch(/password|omb_sess|token/i);
  });
});

describe("§B-3.13: live frames, no ids", () => {
  it("tells of a permission write and of a request's step once each", async () => {
    people.permissions.frames();
    expect(people.permissions.frames()).toEqual([]);
    await edit("admin", "bob", { boxes: [untick("bots.use")] });
    expect(people.permissions.frames()).toEqual(["access"]);
    people.permissions.openRequest({ department: "Ops", personId: id("ada"), by: id("head") });
    expect(people.permissions.frames()).toEqual(["access.requests"]);
    expect(people.permissions.frames()).toEqual([]);
  });
});

describe("SPEC-P6 T test 14: another organisation's ids answer as missing ones", () => {
  const OTHER = { person: "u_otherpersonxxxxx", role: "r_otherrolexxxxxxx", request: "dr_otherrequest" };
  const MISSING = { person: "u_missingpersonxxx", role: "r_missingrolexxxxx", request: "dr_missingrequest" };
  /** Rows of another organisation in this file, written as another server sharing it would. */
  const seedOther = () => {
    const db = new DatabaseSync(join(dir, PEOPLE_FILE));
    try {
      db.exec(`INSERT INTO people (id, email, name, role, status, password_hash, created_at, updated_at, workspace_id)
          VALUES ('${OTHER.person}', 'staff@other.test', 'Other Staff', 'staff', 'active', 'hash', 1, 1, 'ws_other');
        INSERT INTO permission_roles (id, name, created_at, created_by, updated_at, updated_by, workspace_id)
          VALUES ('${OTHER.role}', 'Other nurses', 1, 'u_x', 1, 'u_x', 'ws_other');
        INSERT INTO permission_role_members (role_id, person_id, added_at, added_by, workspace_id) VALUES ('${OTHER.role}', '${OTHER.person}', 1, 'u_x', 'ws_other');
        INSERT INTO department_requests (id, department, person_id, requested_by, requested_at, status, workspace_id)
          VALUES ('${OTHER.request}', 'Ops', '${OTHER.person}', 'u_x', 1, 'pending', 'ws_other');`);
    } finally {
      db.close();
    }
  };
  /** The owner's whole answer, with the id it names written the same way. */
  const answer = async (method: string, path: (ids: typeof OTHER) => string, body?: (ids: typeof OTHER) => unknown) => {
    const of = async (ids: typeof OTHER) => {
      const reply = await call("owner", method, path(ids), body?.(ids));
      return Object.values(ids).reduce((text, value) => text.replaceAll(value, "<id>"), JSON.stringify(reply));
    };
    const foreign = await of(OTHER);
    return { foreign, missing: await of(MISSING) };
  };

  it("on a person's page, a role and its lists, a department request, and a role or person named in a change", async () => {
    seedOther();
    const mine = await newRole("Auditors");
    const version = () => String(people.permissions.generation());
    const before = people.permissions.generation();
    const routes: Array<[string, (ids: typeof OTHER) => string, ((ids: typeof OTHER) => unknown)?]> = [
      ["GET", (ids) => `/api/access/people/${ids.person}`],
      ["PATCH", (ids) => `/api/access/people/${ids.person}`, () => ({ version: version(), roles: { add: [mine] } })],
      ["GET", (ids) => `/api/access/roles/${ids.role}`],
      ["PATCH", (ids) => `/api/access/roles/${ids.role}`, () => ({ version: version(), name: "Renamed" })],
      ["DELETE", (ids) => `/api/access/roles/${ids.role}`],
      ["GET", (ids) => `/api/access/roles/${ids.role}/people`],
      ["GET", (ids) => `/api/access/roles/${ids.role}/history`],
      ["POST", (ids) => `/api/access/requests/${ids.request}/approve`],
      ["POST", (ids) => `/api/access/requests/${ids.request}/deny`],
      ["DELETE", (ids) => `/api/access/requests/${ids.request}`],
      ["PATCH", () => `/api/access/people/${id("ada")}`, (ids) => ({ version: version(), roles: { add: [ids.role] } })],
      ["POST", () => "/api/access/people/bulk", (ids) => ({ people: [ids.person], change: { kind: "addRole", roleId: mine } })],
    ];
    for (const [method, path, body] of routes) {
      const { foreign, missing } = await answer(method, path, body);
      expect({ route: `${method} ${path(OTHER)}`, answer: foreign }).toEqual({ route: `${method} ${path(OTHER)}`, answer: missing });
      expect(foreign, `${method} ${path(OTHER)}`).toMatch(/"status":(400|404|409)|"applied":false/);
    }
    expect(people.permissions.generation()).toBe(before);
  });

  it("13: a workspace id in the query, the body or a header changes nothing GET /api/access/roles answers", async () => {
    seedOther();
    await newRole("Auditors");
    const plain = await call("owner", "GET", "/api/access/roles");
    const forged = await call("owner", "GET", "/api/access/roles?workspaceId=ws_other&workspace_id=ws_other", { workspaceId: "ws_other", workspace_id: "ws_other" }, undefined,
      { "x-organization-id": "ws_other", "x-workspace-id": "ws_other", "x-organization-domain": "other.test" });
    expect(forged).toEqual(plain);
    expect(plain.status).toBe(200);
    expect(JSON.stringify(plain)).not.toContain("Other nurses");
  });
});

describe("SPEC-P6 R-S1: the branch name (GET /api/sites, PUT /api/sites/default)", () => {
  const site = () => people.sites.list()[0]!;

  it("shows the default site to an admin and renames it, trimmed, with one admin-activity row of the old and new names", async () => {
    const first = site();
    expect(await call("admin", "GET", "/api/sites")).toEqual({ status: 200, body: { id: first.id, name: "Main branch" } });
    const renamed = await call("admin", "PUT", "/api/sites/default", { name: "  North clinic " });
    expect([renamed.status, renamed.body]).toEqual([200, { id: first.id, name: "North clinic" }]);
    expect(people.sites.list()).toEqual([{ ...first, name: "North clinic" }]);
    expect(records).toEqual([{ category: "people", action: "site.rename", target: { kind: "site", id: first.id, name: "North clinic" }, changed: ["name"],
      before: { name: "Main branch" }, after: { name: "North clinic" } }]);
    expect((await call("owner", "GET", "/api/sites")).body.name).toBe("North clinic");
  });

  it("is refused to staff and heads at the gate (403, nothing changes), and to Clinicle support", async () => {
    for (const name of ["ada", "head"]) {
      expect([name, (await call(name, "GET", "/api/sites")).status, (await call(name, "PUT", "/api/sites/default", { name: "Mine" })).status]).toEqual([name, 403, 403]);
    }
    const support = people.create({ email: "support@clinicle.example", role: "platform" });
    const session: SessionRecord = { ...sessionOf(support), email: undefined };
    const sessions = { authenticate: () => session, redeemStreamTicket: () => null, renew: () => undefined, leftTeam: () => false } as unknown as SessionRegistry;
    const through = (method: string, path: string) => resolveRequestAuth(
      { method, url: path, headers: { host: "127.0.0.1:8799", authorization: "Bearer omb_sess_access" }, socket: { remoteAddress: "127.0.0.1" } } as unknown as IncomingMessage,
      { sessions, cookieName: "omb_session", streamPath: "/api/events", url: new URL(path, "http://127.0.0.1:8799"),
        restricted: (one, m, p) => host.platformRefusal(one, m, p), access: host.routeAccess, allows: host.allows });
    expect([through("GET", "/api/sites").status, through("PUT", "/api/sites/default").status]).toEqual([403, 403]);
    expect(site().name).toBe("Main branch");
    expect(records).toEqual([]);
  });

  it("refuses a blank, a too long and a missing or extra field with a code, and changes nothing", async () => {
    for (const body of [{ name: "" }, { name: "   " }, { name: "n".repeat(61) }, { name: 5 }, {}, { name: "A", extra: 1 }, null]) {
      const reply = await call("admin", "PUT", "/api/sites/default", body);
      expect([JSON.stringify(body), reply.status, reply.body.code]).toEqual([JSON.stringify(body), 400, "site_name_invalid"]);
    }
    expect((await call("admin", "PUT", "/api/sites/default", { name: "n".repeat(60) })).status).toBe(200);
    expect(records.length).toBe(1);
  });

  it("counts characters as the table CHECK does, so an emoji counts once", async () => {
    expect((await call("admin", "PUT", "/api/sites/default", { name: "🏥".repeat(61) })).body.code).toBe("site_name_invalid");
    const reply = await call("admin", "PUT", "/api/sites/default", { name: "🏥".repeat(60) });
    expect([reply.status, site().name]).toEqual([200, "🏥".repeat(60)]);
  });

  it("does not record a rename to the same name", async () => {
    expect((await call("admin", "PUT", "/api/sites/default", { name: "Main branch" })).status).toBe(200);
    expect(records).toEqual([]);
  });

  it("compares with the name saved after the body is read, so a rename back over another admin's is saved and recorded", async () => {
    const first = site();
    const reply = await call("admin", "PUT", "/api/sites/default", { name: "Main branch" }, () => people.sites.renameDefault("North"));
    expect([reply.status, reply.body]).toEqual([200, { id: first.id, name: "Main branch" }]);
    expect(site().name).toBe("Main branch");
    expect(records).toEqual([{ category: "people", action: "site.rename", target: { kind: "site", id: first.id, name: "Main branch" }, changed: ["name"],
      before: { name: "North" }, after: { name: "Main branch" } }]);
  });
});

describe("SPEC-P6 D routes: /api/access/delegations", () => {
  const KEY = "departments.approve";
  const DAY = 86_400_000;
  const NOON = Date.parse("2026-12-01T08:00:00Z");
  const LIST = "/api/access/delegations";
  const REVOKE = (delegation: string) => `${LIST}/${delegation}/revoke`;
  const iso = (offset: number) => new Date(clock + offset).toISOString();
  const hand = (from: string, to: string, window: { startsAt?: number; endsAt?: number } = {}) => people.permissions.delegations.create({
    key: KEY, delegatorId: id(from), delegateId: id(to), startsAt: window.startsAt ?? clock, endsAt: window.endsAt ?? clock + DAY });
  const scriptToken = (name: string): RequestAuth => {
    const { auth } = authOf(name, "GET", "/api/access/me");
    return { ...auth, session: { ...(auth as { session: SessionRecord }).session, token: true } } as RequestAuth;
  };
  const OTHER_PERSON = "u_otherpersonxxxxx";
  /** A person and a hand-over of another organisation in this file. */
  const seedOther = () => {
    const db = new DatabaseSync(join(dir, PEOPLE_FILE));
    try {
      db.exec(`INSERT INTO people (id, email, name, role, status, password_hash, created_at, updated_at, workspace_id)
          VALUES ('${OTHER_PERSON}', 'staff@other.test', 'Other Staff', 'staff', 'active', 'hash', 1, 1, 'ws_other');
        INSERT INTO permission_delegations (id, workspace_id, permission, delegator_id, delegate_id, starts_at, ends_at, created_at)
          VALUES ('dl_otherdelegation1', 'ws_other', '${KEY}', '${OTHER_PERSON}', 'u_x', 1, ${NOON + DAY}, 1);`);
    } finally {
      db.close();
    }
  };
  beforeEach(() => { clock = NOON; });

  it("27: off a clinic every route answers 404 no_people; anyone but a clinic person is refused, a script token too", async () => {
    const all: Array<[string, string, unknown]> = [["GET", LIST, undefined], ["POST", LIST, {}], ["POST", REVOKE("dl_xxxxxxxxxxxxxxxx"), undefined], ["PUT", `${LIST}/limit`, { maxDays: 7 }]];
    // The owner's own script token and a local loopback, which hold owner authority, set no limit either.
    for (const who of [LOOPBACK, scriptToken("admin"), scriptToken("owner")]) {
      for (const [method, path, body] of all) expect([String(method), refusal(await call(who, method, path, body))]).toEqual([method, [403, "access_forbidden"]]);
    }
    expect(people.permissions.maxDays()).toBe(30);
    expect(records).toEqual([]);
    host = createPeopleHost({ people, signInList: () => ({ admins: [], members: [] }), excluded: () => true, tripwire: false });
    for (const [method, path, body] of all) expect([method, refusal(await call(LOOPBACK, method, path, body))]).toEqual([method, [404, "no_people"]]);
  });

  it("28: a hand-over starts now or later, is logged with both names, and tells the apps", async () => {
    people.permissions.frames();
    const made = await call("admin", "POST", LIST, { key: KEY, to: EMAIL.ada, endsAt: iso(DAY) });
    expect([made.status, made.body.delegation]).toEqual([201, { id: expect.stringMatching(/^dl_[\w-]{16}$/), key: KEY, from: { id: id("admin"), name: "admin" },
      to: { id: id("ada"), name: "ada" }, startsAt: NOON, endsAt: NOON + DAY, state: "active", mayEnd: true }]);
    expect(people.permissions.frames()).toEqual(["access"]);
    expect(records).toEqual([{ category: "people", action: "delegation.create", target: { kind: "person", id: id("ada"), name: EMAIL.ada },
      after: { delegation: made.body.delegation.id, key: KEY, from: { email: EMAIL.admin, name: "admin" }, to: { email: EMAIL.ada, name: "ada" }, startsAt: iso(0), endsAt: iso(DAY) } }]);
    const later = await call("admin", "POST", LIST, { key: KEY, to: EMAIL.bob, startsAt: iso(DAY), endsAt: iso(2 * DAY) });
    expect([later.status, later.body.delegation.state]).toEqual([201, "upcoming"]);
    expect(records.length).toBe(2);
  });

  it("29: the body is strict; a person is named by id or email of this clinic; a stranger is not found", async () => {
    seedOther();
    for (const body of [{ key: KEY, to: EMAIL.ada, endsAt: iso(DAY), extra: 1 }, { key: KEY, to: "a".repeat(300), endsAt: iso(DAY) }, { key: KEY, to: EMAIL.ada, endsAt: 5 }, { to: EMAIL.ada, endsAt: iso(DAY) }, null]) {
      expect([JSON.stringify(body), refusal(await call("admin", "POST", LIST, body))]).toEqual([JSON.stringify(body), [400, "bad_change"]]);
    }
    expect((await call("admin", "POST", LIST, { key: KEY, to: EMAIL.ada, endsAt: iso(DAY) })).status).toBe(201);
    expect((await call("admin", "POST", LIST, { key: KEY, to: id("bob"), endsAt: iso(DAY) })).status).toBe(201);
    for (const to of ["staff@other.test", OTHER_PERSON, "nobody@clinic.example"]) {
      expect([to, refusal(await call("admin", "POST", LIST, { key: KEY, to, endsAt: iso(DAY) }))]).toEqual([to, [404, "person_not_found"]]);
    }
    expect(refusal(await call("admin", "POST", LIST, { key: KEY, to: EMAIL.ada, endsAt: "2026-12-02T08:00" })), "a naive time").toEqual([400, "delegation_time"]);
    expect(refusal(await call("admin", "POST", LIST, { key: KEY, to: EMAIL.bob, endsAt: iso(DAY) })), "the same pair overlaps").toEqual([409, "delegation_overlap"]);
    expect(refusal(await call("ada", "POST", LIST, { key: KEY, to: EMAIL.bob, endsAt: iso(DAY) }))).toEqual([403, "delegation_chain"]);
    expect(refusal(await call("head", "POST", LIST, { key: KEY, to: EMAIL.bob, endsAt: iso(DAY) }))).toEqual([403, "delegation_not_held"]);
    expect(records.length).toBe(2);
  });

  it("29b: refuses a hand-over to someone whose own row unticks the approval, so it never undoes the owner's untick (decision 5)", async () => {
    await edit("owner", "admin2", { boxes: [untick(KEY)] });
    records.length = 0;
    expect(refusal(await call("admin", "POST", LIST, { key: KEY, to: EMAIL.admin2, endsAt: iso(DAY) }))).toEqual([409, "delegate_removed"]);
    expect(people.permissions.delegations.open(clock)).toEqual([]);
    expect(records).toEqual([]);
  });

  it("30: the delegator, the delegate and an editor end one; a head without access.edit, an unknown id and an ended one are refused", async () => {
    const ends = (who: string, row: { id: string }) => call(who, "POST", REVOKE(row.id));
    for (const [who, by] of [["admin", "delegator"], ["ada", "delegate"], ["admin2", "admin"]] as const) {
      const row = hand("admin", "ada");
      const ended = await ends(who, row);
      expect([who, ended.status, ended.body.delegation.id, records.at(-1)]).toEqual([who, 200, row.id, { category: "people", action: "delegation.revoke",
        target: { kind: "person", id: id("ada"), name: EMAIL.ada }, after: expect.objectContaining({ delegation: row.id, by, from: { email: EMAIL.admin, name: "admin" } }) }]);
      expect(people.permissions.delegations.get(row.id)?.revokedBy).toBe(id(who));
    }
    const row = hand("admin", "ada");
    expect(refusal(await ends("head", row))).toEqual([403, "access_forbidden"]);
    expect(refusal(await call("admin", "POST", REVOKE("dl_xxxxxxxxxxxxxxxx")))).toEqual([404, "delegation_not_found"]);
    seedOther();
    expect(refusal(await call("admin", "POST", REVOKE("dl_otherdelegation1")))).toEqual([404, "delegation_not_found"]);
    expect((await ends("admin", row)).status).toBe(200);
    expect(refusal(await ends("admin", row))).toEqual([409, "delegation_ended"]);
    expect(records.length).toBe(4);
  });

  it("31: the page lists what the caller may hand over, gives and received; others only to access.view at all", async () => {
    const mine = hand("admin", "ada"), theirs = hand("admin2", "bob");
    const page = async (who: string) => (await call(who, "GET", LIST)).body;
    const admin = await page("admin");
    expect([admin.keys, admin.given.map((row: { id: string }) => row.id), admin.received, admin.others.map((row: { id: string }) => row.id), admin.maxDays, admin.limitEditable])
      .toEqual([[KEY], [mine.id], [], [theirs.id], 30, false]);
    expect(admin.given[0]).toEqual({ id: mine.id, key: KEY, from: { id: id("admin"), name: "admin" }, to: { id: id("ada"), name: "ada" }, startsAt: NOON, endsAt: NOON + DAY, state: "active", mayEnd: true });
    expect(admin.others[0].mayEnd, "an admin may end another's").toBe(true);
    const ada = await page("ada");
    expect([ada.keys, ada.given, ada.received.map((row: { id: string }) => row.id), "others" in ada, ada.received[0].mayEnd]).toEqual([[], [], [mine.id], false, true]);
    expect((await page("head")).keys).toEqual([]);
    people.permissions.write(people.permissions.generation(), { kind: "grants", subject: { kind: "person", id: id("head") }, set: [{ key: "access.view", scope: "all", effect: "allow" }] }, "cli");
    const head = await page("head");
    expect([head.others.length, head.others.map((row: { mayEnd: boolean }) => row.mayEnd)]).toEqual([2, [false, false]]);
    expect((await page("owner")).limitEditable).toBe(true);
  });

  it("36: the caller's own page lists the approvals handed to them that are in effect now, and no others", async () => {
    const me = async (who: string) => (await call(who, "GET", "/api/access/me")).body;
    expect("delegated" in await me("ada")).toBe(false);
    hand("admin", "ada");
    hand("admin2", "bob", { startsAt: clock + DAY, endsAt: clock + 2 * DAY });
    expect((await me("ada")).delegated).toEqual([{ key: KEY, from: "admin" }]);
    expect("delegated" in await me("bob"), "an upcoming one is not in effect").toBe(false);
  });

  it("43: only the owner sets the longest hand-over, 1 to 365 days, and the next hand-over reads it", async () => {
    const limit = (who: string, body: unknown) => call(who, "PUT", `${LIST}/limit`, body);
    people.permissions.frames();
    expect(refusal(await limit("admin", { maxDays: 7 }))).toEqual([403, "access_owner_only"]);
    expect(refusal(await limit("ada", { maxDays: 7 }))).toEqual([403, "access_owner_only"]);
    for (const body of [{ maxDays: 0 }, { maxDays: 366 }, { maxDays: 1.5 }, { maxDays: "7" }, { maxDays: 7, extra: 1 }, {}, null]) {
      expect([JSON.stringify(body), refusal(await limit("owner", body))]).toEqual([JSON.stringify(body), [400, "bad_change"]]);
    }
    expect([people.permissions.maxDays(), records, people.permissions.frames()]).toEqual([30, [], []]);
    const set = await limit("owner", { maxDays: 7 });
    expect([set.status, set.body, people.permissions.maxDays(), people.permissions.frames()]).toEqual([200, { maxDays: 7 }, 7, ["access"]]);
    expect(records).toEqual([{ category: "people", action: "delegation.limit", changed: ["maxDays"], before: { maxDays: 30 }, after: { maxDays: 7 } }]);
    const long = await call("admin", "POST", LIST, { key: KEY, to: EMAIL.ada, endsAt: iso(8 * DAY) });
    expect([long.status, long.body.code, long.body.errorParams]).toEqual([400, "delegation_too_long", { max: "7" }]);
    expect((await call("admin", "POST", LIST, { key: KEY, to: EMAIL.ada, endsAt: iso(7 * DAY) })).status).toBe(201);
    expect([(await limit("owner", { maxDays: 1 })).status, (await limit("owner", { maxDays: 365 })).status, people.permissions.maxDays()]).toEqual([200, 200, 365]);
    expect((await call("admin", "GET", LIST)).body.maxDays).toBe(365);
  });
});
