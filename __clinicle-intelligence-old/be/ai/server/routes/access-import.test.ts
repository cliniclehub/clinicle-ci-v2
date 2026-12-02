// The API tools checked by role, as routes (docs/features/roles-and-access/SPEC-P34.md P4 §3.3 rows P4-2 to P4-4, §4 test
// 12): the list, registered ones and candidates; registering and unregistering one, admins only (data-sources.edit at the
// gate, access.edit at `all` in the handler), each audited under people and told as a live frame. And the role import
// (row P4-1, §4 tests 23 to 27, 43, 44): a dry run, then all or nothing in one batch. Through the gate with S-8's
// tripwire on, so each route's ROUTE_ACCESS row is proven. Made-up people and roles only.
import type { IncomingMessage } from "node:http";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { AdminActionRow } from "../admin-activity.ts";
import { createPeopleHost, type PeopleHost } from "../host/people-host.ts";
import { createPeopleStore, PEOPLE_FILE, PERSON_SESSION_PREFIX, scopesOf, type PeopleStore, type Person, type PersonRole } from "../people-store.ts";
import { resolveRequestAuth, type RequestAuth } from "../request-auth.ts";
import type { SessionRecord, SessionRegistry } from "../sessions.ts";
import { removeTempDir } from "../testing/cleanup.ts";
import { createAccessImportRoutes } from "./access-import.ts";
import { PASS, type RouteContext } from "./table.ts";

let dir: string;
let people: PeopleStore;
let host: PeopleHost;
let servers: string[];
let records: Array<Omit<AdminActionRow, "at" | "actor">>;
let apiToolsMax: number | undefined;
let heldAreas: string[] | undefined;
const rows = new Map<string, Person>();
const TASK_TOOLS = [{ id: "tool_lab", name: "Lab results" }];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "omb-api-tools-"));
  apiToolsMax = undefined;
  heldAreas = undefined;
  people = createPeopleStore(join(dir, PEOPLE_FILE), { now: () => 1_000, accessLimits: () => (apiToolsMax ? { apiToolsMax } : undefined) });
  rows.clear();
  for (const [name, role] of [["owner", "owner"], ["admin", "admin"], ["admin2", "admin"], ["head", "staff"], ["ada", "staff"]] as Array<[string, PersonRole]>) {
    rows.set(name, people.create({ email: `${name}@clinic.example`, name, role }));
  }
  people.setMeta("migrated_at", "1");
  host = createPeopleHost({ people, signInList: () => ({ admins: [], members: [] }), excluded: () => false, tripwire: true, lockedSet: (id) => id === "ms_ledger",
    platformItems: () => ({ "mapping-set": [{ id: "ms_income", name: "Income" }, { id: "ms_ledger", name: "Ledger" }], "knowledge-space": [{ id: "ks_book", name: "Booking guide" }], "api-tool": TASK_TOOLS }) });
  servers = ["srv", "other"];
  records = [];
});
afterEach(async () => {
  people.close();
  await removeTempDir(dir);
});

const sessionOf = (person: Person): SessionRecord => ({
  id: `s-${person.id}`, tokenHash: "0".repeat(64), label: person.email, scopes: [...scopesOf(person.role)], createdAt: 0, lastSeenAt: 0,
  expiresAt: Number.MAX_SAFE_INTEGER, email: person.email, userId: `${PERSON_SESSION_PREFIX}${person.id}`,
});
function authOf(name: string, method: string, path: string) {
  const session = sessionOf(rows.get(name)!);
  const sessions = { authenticate: () => session, redeemStreamTicket: () => null, renew: () => undefined, leftTeam: () => false } as unknown as SessionRegistry;
  const req = { method, url: path, headers: { host: "127.0.0.1:8799", authorization: "Bearer omb_sess_access" }, socket: { remoteAddress: "127.0.0.1" } } as unknown as IncomingMessage;
  return resolveRequestAuth(req, { sessions, cookieName: "omb_session", streamPath: "/api/events", url: new URL(path, "http://127.0.0.1:8799"),
    access: host.routeAccess, allows: host.allows });
}
const routes = () => createAccessImportRoutes({ active: host.active, people, host, mcpServers: () => servers, taskTools: () => TASK_TOOLS,
  heldAreas: () => heldAreas, record: (_auth, row) => { records.push(row); } });

async function call(name: string, method: string, path: string, body?: unknown) {
  const { auth, ...refused } = authOf(name, method, path);
  if (!auth) return { status: refused.status, body: refused as any };
  const reply = { status: 0, body: undefined as any };
  const url = new URL(`http://x${path}`);
  const out = await routes()({
    req: { headers: {} } as never, res: { setHeader: () => {}, writeHead: (status: number) => ({ end: () => { reply.status = status; } }) } as never, url, path: url.pathname, method,
    auth: auth as RequestAuth, json: ((_res: unknown, status: number, value: unknown) => { reply.status = status; reply.body = value; }) as never, readBody: (async () => { if (body instanceof Error) throw body; return body; }) as never,
  } as RouteContext);
  if (out === PASS) throw new Error(`${method} ${path} passed`);
  return reply;
}
const refusal = (reply: { status: number; body: any }) => [reply.status, reply.body?.code];
const at = (id: string) => `/api/access/api-tools/${encodeURIComponent(id)}`;
const register = (name: string, id: string, label = "Lab API") => call(name, "PUT", at(id), { name: label });

describe("P4 test 12: the API tools checked by role", () => {
  it("lets holders of access.view list them and only admins change them", async () => {
    expect(refusal(await call("ada", "GET", "/api/access/api-tools")), "staff hold no access.view").toEqual([403, "permission_denied"]);
    expect(refusal(await register("ada", "mcp:srv")), "staff").toEqual([403, "permission_denied"]);
    people.permissions.write(people.permissions.generation(), { kind: "grants", subject: { kind: "person", id: rows.get("head")!.id },
      set: (["access.view", "access.edit"] as const).map((key) => ({ key, scope: "all" as const, effect: "allow" as const })) }, "cli");
    expect((await call("head", "GET", "/api/access/api-tools")).status).toBe(200);
    expect(refusal(await register("head", "mcp:srv")), "data-sources.edit is the admins'").toEqual([403, "permission_denied"]);
    expect(refusal(await call("head", "DELETE", at("mcp:srv"))), "data-sources.edit is the admins'").toEqual([403, "permission_denied"]);
    people.permissions.write(people.permissions.generation(), { kind: "grants", subject: { kind: "person", id: rows.get("admin2")!.id },
      set: [{ key: "access.edit", scope: "all", effect: "deny" }] }, "cli");
    expect(refusal(await register("admin2", "mcp:srv")), "an admin the owner unticked from access.edit").toEqual([403, "access_forbidden"]);
    expect(people.permissions.apiTools()).toEqual([]);
    expect(records).toEqual([]);
  });

  it("refuses a malformed id, an unconfigured server, a tool that is not a task tool, and past apiToolsMax", async () => {
    expect(refusal(await register("admin", "mcp:srv:a b"))).toEqual([400, "api_tool_invalid"]);
    expect(refusal(await call("admin", "PUT", "/api/access/api-tools/mcp%3Asrv%E0%A4%A", { name: "x" }))).toEqual([400, "api_tool_invalid"]);
    expect(refusal(await register("admin", "mcp:nowhere"))).toEqual([404, "api_tool_unknown"]);
    expect(refusal(await register("admin", "mcp:nowhere:lookup"))).toEqual([404, "api_tool_unknown"]);
    expect(refusal(await register("admin", "tool_gone"))).toEqual([404, "api_tool_unknown"]);
    expect(refusal(await call("admin", "DELETE", at("mcp:srv")))).toEqual([404, "api_tool_unknown"]);
    apiToolsMax = 1;
    expect((await register("admin", "mcp:srv")).status).toBe(200);
    expect(refusal(await register("admin", "tool_lab"))).toEqual([409, "limit_reached"]);
    expect(people.permissions.apiTools().map(({ id }) => id)).toEqual(["mcp:srv"]);
    expect(records.map(({ action }) => action)).toEqual(["api-tool.register"]);
  });

  it("registers and unregisters one, audited under people with a live frame, and lists registered tools and candidates", async () => {
    people.permissions.write(people.permissions.generation(), { kind: "apiTool.set", id: "tool_lab", name: "Lab results" }, "system");
    people.permissions.frames();
    const made = await register("admin", "mcp:srv:lookup", "Patient lookup");
    expect([made.status, made.body]).toEqual([200, { id: "mcp:srv:lookup", name: "Patient lookup", kind: "mcp-tool", registered: true, present: true }]);
    expect(people.permissions.frames()).toEqual(["access"]);
    expect((await call("admin", "GET", "/api/access/api-tools")).body).toEqual({ tools: [
      { id: "tool_lab", name: "Lab results", kind: "task", registered: true, present: true, auto: true },
      { id: "mcp:srv:lookup", name: "Patient lookup", kind: "mcp-tool", registered: true, present: true },
      { id: "mcp:srv", name: "srv", kind: "mcp-server", registered: false, present: true },
      { id: "mcp:other", name: "other", kind: "mcp-server", registered: false, present: true },
    ] });
    servers = ["other"];
    expect((await call("admin", "GET", "/api/access/api-tools")).body.tools.find(({ id }: { id: string }) => id === "mcp:srv:lookup"),
      "a removed server's tool stays, and still denies").toEqual({ id: "mcp:srv:lookup", name: "Patient lookup", kind: "mcp-tool", registered: true, present: false });
    const gone = await call("admin", "DELETE", at("mcp:srv:lookup"));
    expect(gone.status).toBe(204);
    expect(people.permissions.frames()).toEqual(["access"]);
    expect(people.permissions.apiTools().map(({ id }) => id)).toEqual(["tool_lab"]);
    expect(records).toEqual([
      { category: "people", action: "api-tool.register", target: { kind: "api-tool", id: "mcp:srv:lookup", name: "Patient lookup" } },
      { category: "people", action: "api-tool.unregister", target: { kind: "api-tool", id: "mcp:srv:lookup", name: "Patient lookup" } },
    ]);
  });

  it("answers 404 no_people off a clinic", async () => {
    const admin = authOf("admin", "GET", "/api/access/api-tools").auth!;
    host = createPeopleHost({ people, signInList: () => ({ admins: [], members: [] }), excluded: () => true, tripwire: true });
    const reply = { status: 0, body: undefined as any };
    const url = new URL("http://x/api/access/api-tools");
    await routes()({ req: { headers: {} } as never, res: {} as never, url, path: url.pathname, method: "GET", auth: admin,
      json: ((_res: unknown, status: number, value: unknown) => { reply.status = status; reply.body = value; }) as never, readBody: (async () => undefined) as never } as RouteContext);
    expect(refusal(reply)).toEqual([404, "no_people"]);
  });
});

const IMPORT = "/api/access/roles/import";
const area = (id: string, over: Record<string, unknown> = {}) => ({ id, name: { en: id, ar: id }, phi: false, personal: false, items: [], ...over });
/** A made-up mapping: Cashier gets income, Front desk appointments; medical records is proposed, as the draft has it. */
const mapping = (over: Record<string, unknown> = {}) => ({
  format: "clinicle.role-mapping", version: 1,
  areas: [area("income", { items: [{ kind: "mapping-set", id: "ms_income" }] }),
    area("appointments", { personal: true, items: [{ kind: "knowledge-space", id: "ks_book" }, { kind: "api-tool", id: "tool_lab" }] }), area("medical-records", { phi: true })],
  roles: [{ name: "Cashier", areas: [{ id: "income", status: "approved", because: ["s034 Read"] }] },
    { name: " front DESK ", description: "From the sheet", areas: [{ id: "appointments", status: "approved" }, { id: "income", status: "proposed" }, { id: "medical-records", status: "proposed" }] }],
  ...over,
});
const importing = (name: string, body: Record<string, unknown>) => call(name, "POST", IMPORT, body);
const roleNamed = (name: string) => people.permissions.roles().find((role) => role.name === name);
const labels = (id: string) => people.permissions.grantsOf("role", id).map((grant) => `${grant.key}@${grant.item?.kind}:${grant.item?.id}`);

describe("P4 tests 23 to 27, 43, 44: importing roles from a mapping", () => {
  it("23: a dry run writes nothing; the apply makes new roles and gives a matched one only what it lacks, never renaming it; a second run is all same", async () => {
    const generation = people.permissions.generation();
    people.permissions.write(generation, { kind: "batch", writes: [{ kind: "role.create", id: "r_frontdesk0000000", name: "Front desk", description: "Ours" },
      { kind: "grants", subject: { kind: "role", id: "r_frontdesk0000000" }, set: [{ key: "knowledge.use", scope: "all", item: { kind: "knowledge-space", id: "ks_book" }, effect: "allow" }] }] }, "cli");
    const version = String(people.permissions.generation());
    const dry = await importing("admin", { mapping: mapping(), dryRun: true });
    expect([dry.status, dry.body]).toEqual([200, { version, applied: false, held: ["medical-records"], plan: {
      roles: [{ name: "Cashier", roleId: expect.stringMatching(/^r_[\w-]{16}$/), action: "create", add: ["clinic-data.use@mapping-set:ms_income"] },
        { name: "front DESK", roleId: "r_frontdesk0000000", action: "update", add: ["clinic-data.use@api-tool:tool_lab"] }],
      totals: { create: 1, update: 1, same: 0, refused: 0, grants: 2 }, unknownAreas: [] } }]);
    expect(String(people.permissions.generation())).toBe(version);
    expect(roleNamed("Cashier")).toBeUndefined();
    expect(records).toEqual([]);

    const applied = await importing("admin", { mapping: mapping(), version });
    expect([applied.status, applied.body.applied, applied.body.version]).toEqual([200, true, String(Number(version) + 1)]);
    const cashier = roleNamed("Cashier")!;
    expect(labels(cashier.id)).toEqual(["clinic-data.use@mapping-set:ms_income"]);
    expect(people.permissions.role("r_frontdesk0000000")).toMatchObject({ name: "Front desk", description: "Ours" });
    expect(labels("r_frontdesk0000000"), "the role's grants, then its items").toEqual(["clinic-data.use@api-tool:tool_lab", "knowledge.use@knowledge-space:ks_book"]);

    records.length = 0;
    const again = await importing("admin", { mapping: mapping(), version: applied.body.version });
    expect([again.status, again.body.applied, again.body.plan.roles.map(({ action }: { action: string }) => action), again.body.plan.totals.grants]).toEqual([200, false, ["same", "same"], 0]);
    expect(String(people.permissions.generation())).toBe(applied.body.version);
    expect(records).toEqual([]);
  });

  it("25: a successful apply is one batch with each role's rows and one summary that names no item; a stale version answers 409 with a fresh plan", async () => {
    const dry = await importing("admin", { mapping: mapping(), dryRun: true });
    people.permissions.write(people.permissions.generation(), { kind: "apiTool.set", id: "tool_lab", name: "Lab results" }, "cli");
    const stale = await importing("admin", { mapping: mapping(), version: dry.body.version });
    expect([stale.status, stale.body.code, stale.body.version, stale.body.plan.totals]).toEqual([409, "access_stale", String(Number(dry.body.version) + 1),
      { create: 2, update: 0, same: 0, refused: 0, grants: 3 }]);
    expect(people.permissions.roles()).toEqual([]);

    const before = people.permissions.generation();
    const applied = await importing("admin", { mapping: mapping(), version: stale.body.version });
    expect(applied.status).toBe(200);
    expect(people.permissions.generation(), "one batch, one generation").toBe(before + 1);
    const cashier = roleNamed("Cashier")!, desk = roleNamed("front DESK")!;
    expect(records).toEqual([
      { category: "people", action: "role.create", target: { kind: "role", id: cashier.id, name: "Cashier" }, after: { name: "Cashier" } },
      { category: "people", action: "role.update", target: { kind: "role", id: cashier.id, name: "Cashier" }, changed: ["permissions"],
        before: { added: [], removed: [], denied: [] }, after: { added: ["clinic-data.use@mapping-set:ms_income"], removed: [], denied: [] } },
      { category: "people", action: "role.create", target: { kind: "role", id: desk.id, name: "front DESK" }, after: { name: "front DESK" } },
      { category: "people", action: "role.update", target: { kind: "role", id: desk.id, name: "front DESK" }, changed: ["permissions"],
        before: { added: [], removed: [], denied: [] }, after: { added: ["knowledge.use@knowledge-space:ks_book", "clinic-data.use@api-tool:tool_lab"], removed: [], denied: [] } },
      { category: "people", action: "role.import", target: { kind: "role", id: "import" }, after: { created: 2, updated: 0, grants: 3, mapping: expect.stringMatching(/^[0-9a-f]{16}$/) } },
    ]);
    expect(desk.description).toBe("From the sheet");
  });

  it("25, 23: one refused role writes nothing: an app role's name is role_name_taken; the dry run shows it with its words", async () => {
    const file = mapping({ roles: [...mapping().roles, { name: "Staff", areas: [{ id: "income", status: "approved" }] }] });
    const dry = await importing("admin", { mapping: file, dryRun: true });
    expect(dry.body.plan.roles[2]).toEqual({ name: "Staff", action: "refused", add: [], code: "role_name_taken", errorKey: "serverError.access.roleNameTaken", errorParams: { name: "Staff" } });
    expect(dry.body.plan.totals).toEqual({ create: 2, update: 0, same: 0, refused: 1, grants: 3 });
    const generation = people.permissions.generation();
    const applied = await importing("admin", { mapping: file, version: dry.body.version });
    expect([applied.status, applied.body.code, applied.body.plan.totals.refused]).toEqual([409, "role_name_taken", 1]);
    expect(people.permissions.generation()).toBe(generation);
    expect(people.permissions.roles()).toEqual([]);
    expect(records).toEqual([]);
  });

  it("24, S34-6: a phi area or a held one that is approved or bound refuses the whole file; proposed and rejected areas add nothing", async () => {
    const bound = mapping({ areas: [...mapping().areas.slice(0, 2), area("medical-records", { phi: true, items: [{ kind: "mapping-set", id: "ms_income" }] })] });
    const approved = mapping({ roles: [{ name: "Doctor", areas: [{ id: "medical-records", status: "approved" }] }] });
    const unflagged = mapping({ areas: [...mapping().areas.slice(0, 2), area("medical-records", { items: [{ kind: "mapping-set", id: "ms_income" }] })],
      roles: [{ name: "Doctor", areas: [{ id: "medical-records", status: "approved" }] }] });
    for (const [file, why] of [[bound, "phi with items"], [approved, "phi approved"], [unflagged, "held by clinic.access.heldAreas, phi: false"]] as const) {
      for (const dryRun of [true, undefined]) {
        const reply = await importing("admin", { mapping: file, ...(dryRun ? { dryRun } : {}) });
        expect([reply.status, reply.body.code, reply.body.errorKey], why).toEqual([400, "area_phi", "serverError.access.areaPhi"]);
      }
    }
    heldAreas = ["income"];
    expect((await importing("admin", { mapping: mapping(), dryRun: true })).body.code, "the owner's list is read at each request").toBe("area_phi");
    heldAreas = [];
    expect((await importing("admin", { mapping: unflagged, dryRun: true })).status, "an emptied list leaves the file's own flag").toBe(200);
    expect(people.permissions.roles()).toEqual([]);

    heldAreas = undefined;
    const unflaggedOpen = mapping({ areas: [...mapping().areas.slice(0, 2), area("medical-records")] });
    expect((await importing("admin", { mapping: unflaggedOpen, dryRun: true })).body.held, "the held ids come back, so the dialog marks a held area whatever its flag").toEqual(["medical-records"]);
    expect((await importing("admin", { mapping: unflagged, dryRun: true })).body.held, "and with area_phi").toEqual(["medical-records"]);
    const rejected = mapping({ roles: [{ name: "Cashier", areas: [{ id: "income", status: "rejected" }, { id: "appointments", status: "proposed" }] }] });
    expect((await importing("admin", { mapping: rejected, dryRun: true })).body.plan.roles).toEqual([{ name: "Cashier", roleId: expect.any(String), action: "create", add: [] }]);
  });

  it("44: the draft as generated, every area proposed and none bound, adds no grant", async () => {
    const draft = mapping({ areas: mapping().areas.map((one) => ({ ...one, items: [] })),
      roles: mapping().roles.map((one) => ({ ...one, areas: one.areas.map((entry) => ({ ...entry, status: "proposed" })) })) });
    expect((await importing("admin", { mapping: draft, dryRun: true })).body.plan.totals).toEqual({ create: 2, update: 0, same: 0, refused: 0, grants: 0 });
  });

  it("27: screens and unmatched names are never imported; an area a role or a screen names that the file lacks is reported", async () => {
    const file = mapping({
      roles: [{ name: "Cashier", areas: [{ id: "income", status: "approved" }, { id: "payroll", status: "approved" }] }],
      screens: [{ id: "s001", name: "Reports> Income Details Report", area: "income" }, { id: "s002", name: "Leaves", area: "hr" }, { id: "s003", name: "Settings", area: null }],
      unmatched: [{ name: "Store Manager", note: "no sheet" }],
    });
    const reply = await importing("admin", { mapping: file, dryRun: true });
    expect([reply.body.plan.roles.map(({ name }: { name: string }) => name), reply.body.plan.unknownAreas]).toEqual([["Cashier"], ["payroll", "hr"]]);
  });

  it("43, S34-3: binding a finance or restricted set is the owner's; an admin's import is refused whole", async () => {
    const file = mapping({ areas: [area("income", { items: [{ kind: "mapping-set", id: "ms_ledger" }] }), ...mapping().areas.slice(1)] });
    const refused = await importing("admin", { mapping: file });
    expect([refused.status, refused.body.code, refused.body.plan.roles[0].code]).toEqual([403, "access_owner_tier", "access_owner_tier"]);
    expect(people.permissions.roles()).toEqual([]);
    const owner = await importing("owner", { mapping: file });
    expect([owner.status, owner.body.applied]).toEqual([200, true]);
    expect(labels(roleNamed("Cashier")!.id)).toEqual(["clinic-data.use@mapping-set:ms_ledger"]);
  });

  it("26: an unknown item is 404 and unnamed; a bad file is 400 with where; a body over 1,000,000 bytes is 413; staff are refused; off a clinic 404", async () => {
    const gone = mapping({ areas: [area("income", { items: [{ kind: "mapping-set", id: "ms_gone" }] }), ...mapping().areas.slice(1)] });
    const unknown = await importing("admin", { mapping: gone });
    expect([unknown.status, unknown.body.code, JSON.stringify(unknown.body).includes("ms_gone")]).toEqual([404, "unknown_item", false]);
    const bad = await importing("admin", { mapping: { ...mapping(), roles: [{ name: "", areas: [] }] }, dryRun: true });
    expect([bad.status, bad.body.code, bad.body.errorKey, bad.body.errorParams]).toEqual([400, "bad_mapping", "serverError.access.badMapping", { path: "roles.0.name" }]);
    expect(refusal(await importing("admin", { mapping: mapping(), dryRun: true, extra: 1 }))).toEqual([400, "bad_mapping"]);
    expect(refusal(await call("admin", "POST", IMPORT, Object.assign(new Error("body too large"), { status: 413 })))).toEqual([413, "too_large"]);
    expect(refusal(await importing("ada", { mapping: mapping(), dryRun: true }))).toEqual([403, "permission_denied"]);
    people.permissions.write(people.permissions.generation(), { kind: "grants", subject: { kind: "person", id: rows.get("admin2")!.id },
      set: [{ key: "access.edit", scope: "all", effect: "deny" }] }, "cli");
    expect(refusal(await importing("admin2", { mapping: mapping(), dryRun: true })), "access.create alone does not import").toEqual([403, "access_forbidden"]);
    expect(people.permissions.roles()).toEqual([]);

    const admin = authOf("admin", "POST", IMPORT).auth!;
    host = createPeopleHost({ people, signInList: () => ({ admins: [], members: [] }), excluded: () => true, tripwire: true });
    const reply = { status: 0, body: undefined as any };
    const url = new URL(`http://x${IMPORT}`);
    await routes()({ req: { headers: {} } as never, res: {} as never, url, path: url.pathname, method: "POST", auth: admin,
      json: ((_res: unknown, status: number, value: unknown) => { reply.status = status; reply.body = value; }) as never, readBody: (async () => ({ mapping: mapping() })) as never } as RouteContext);
    expect(refusal(reply)).toEqual([404, "no_people"]);
  });
});

describe("SPEC-LEFTOVERS L8: role aliases in the mapping file, saved by the import", () => {
  const STORE = ["Store Manager Inventory", "Store Manager Pharmacy"];
  /** Version 2: Store Manager, a staff-list role with no sheet of its own, gives both of its sheets' roles. */
  const aliased = (over: Record<string, unknown> = {}) => mapping({ version: 2,
    roles: [{ name: STORE[0], areas: [{ id: "income", status: "approved" }] }, { name: STORE[1], areas: [] }, { name: "Cashier", areas: [] }],
    aliases: { "Store Manager": ["Store Manager Inventory", "store manager PHARMACY"] }, ...over });
  const badPath = async (file: unknown) => {
    const reply = await importing("admin", { mapping: file, dryRun: true });
    return [reply.status, reply.body.code, reply.body.errorParams?.path];
  };
  const idsOf = (...names: string[]) => names.map((name) => roleNamed(name)!.id);

  it("reads the file strictly: version 2 only, every role an alias names defined in the file, no alias named like a role, an app role or another alias, no nesting", async () => {
    expect((await importing("admin", { mapping: aliased(), dryRun: true })).status).toBe(200);
    expect((await importing("admin", { mapping: aliased({ aliases: undefined }), dryRun: true })).status, "version 2 without aliases").toBe(200);
    expect(await badPath(aliased({ version: 1 })), "aliases in a version-1 file").toEqual([400, "bad_mapping", "aliases"]);
    expect(await badPath(aliased({ version: 3 }))).toEqual([400, "bad_mapping", "version"]);
    expect(await badPath(aliased({ aliases: { "Store Manager": ["Store Manager Inventory", "Store Manager Warehouse"] } })), "a role the file lacks").toEqual([400, "bad_mapping", "aliases.Store Manager"]);
    expect(await badPath(aliased({ aliases: { " CASHIER": ["Store Manager Inventory"] } })), "a role's name").toEqual([400, "bad_mapping", "aliases. CASHIER"]);
    for (const name of ["Owner", "ADMIN", " head ", "staff"]) expect(await badPath(aliased({ aliases: { [name]: STORE } })), name).toEqual([400, "bad_mapping", `aliases.${name}`]);
    expect(await badPath(aliased({ aliases: { "Store Manager": STORE, Managers: ["Store Manager", "Cashier"] } })), "nested").toEqual([400, "bad_mapping", "aliases.Managers"]);
    expect(await badPath(aliased({ aliases: { "Store Manager": STORE, "store MANAGER ": ["Cashier"] } })), "the same alias twice").toEqual([400, "bad_mapping", "aliases.store MANAGER "]);
    expect(await badPath(aliased({ aliases: { "Store Manager": [STORE[0], STORE[0].toUpperCase()] } })), "a role twice").toEqual([400, "bad_mapping", "aliases.Store Manager"]);
    expect(await badPath(aliased({ aliases: { "Store Manager": [] } }))).toEqual([400, "bad_mapping", "aliases.Store Manager"]);
    expect(await badPath(aliased({ aliases: { " ": STORE } }))).toEqual([400, "bad_mapping", "aliases. "]);
    expect(await badPath(aliased({ aliases: { ["x".repeat(61)]: STORE } }))).toEqual([400, "bad_mapping", `aliases.${"x".repeat(61)}`]);
    expect(await badPath(aliased({ aliases: Object.fromEntries(Array.from({ length: 51 }, (_, index) => [`Alias ${index}`, STORE])) }))).toEqual([400, "bad_mapping", "aliases"]);
    expect([people.permissions.roles(), people.permissions.aliases(), records]).toEqual([[], [], []]);
  });

  it("compares an alias's name as the staff-list check does: Unicode forms (NFKC) and runs of spaces count as one name", async () => {
    expect(await badPath(aliased({ aliases: { "Store Manager  Inventory": ["Cashier"] } })), "a role's name, two spaces").toEqual([400, "bad_mapping", "aliases.Store Manager  Inventory"]);
    expect(await badPath(aliased({ aliases: { "Store Manager": STORE, "Store  Manager": ["Cashier"] } })), "the same alias, other spaces").toEqual([400, "bad_mapping", "aliases.Store  Manager"]);
    expect(await badPath(aliased({ aliases: { "Store Manager": STORE, "Ｓｔｏｒｅ Manager": ["Cashier"] } })), "the same alias, full-width").toEqual([400, "bad_mapping", "aliases.Ｓｔｏｒｅ Manager"]);
    expect(await badPath(aliased({ aliases: { "ＯＷＮＥＲ": STORE } })), "an app role, full-width").toEqual([400, "bad_mapping", "aliases.ＯＷＮＥＲ"]);
    people.permissions.write(people.permissions.generation(), { kind: "role.create", id: "r_storemanager0000", name: "Store  Manager", description: "" }, "cli");
    const dry = await importing("admin", { mapping: aliased(), dryRun: true });
    expect(dry.body.plan.roles.at(-1), "a clinic role typed with two spaces").toEqual({ name: "Store Manager", action: "refused", add: [], code: "role_name_taken", errorKey: "serverError.access.roleNameTaken", errorParams: { name: "Store Manager" } });
    expect([people.permissions.aliases(), records]).toEqual([[], []]);
  });

  it("saves them with the file's roles in one batch, audited in the role.import row; the dry run says so and a second run is the same", async () => {
    const dry = await importing("admin", { mapping: aliased(), dryRun: true });
    expect([dry.body.plan.aliases, people.permissions.aliases()]).toEqual([{ count: 1, replace: true }, []]);
    const before = people.permissions.generation();
    const applied = await importing("admin", { mapping: aliased(), version: dry.body.version });
    expect([applied.status, applied.body.applied, people.permissions.generation()]).toEqual([200, true, before + 1]);
    expect(people.permissions.aliases()).toEqual([{ name: "Store Manager", roleIds: idsOf(...STORE) }]);
    expect(records.at(-1)).toEqual({ category: "people", action: "role.import", target: { kind: "role", id: "import" },
      after: { created: 3, updated: 0, grants: 1, aliases: 1, mapping: expect.stringMatching(/^[0-9a-f]{16}$/) } });
    records.length = 0;
    const again = await importing("admin", { mapping: aliased(), version: applied.body.version });
    expect([again.status, again.body.applied, again.body.plan.aliases, records]).toEqual([200, false, { count: 1, replace: false }, []]);
    expect(people.permissions.generation()).toBe(before + 1);
  });

  it("a re-import replaces them whole, even when no role changes; a refused file and a version-1 file leave them as they are", async () => {
    await importing("admin", { mapping: aliased() });
    records.length = 0;
    const warehouse = aliased({ roles: [...aliased().roles, { name: "Warehouse Manager Inventory", areas: [] }], aliases: { "Warehouse Manager": ["Warehouse Manager Inventory", "Store Manager Pharmacy"] } });
    await importing("admin", { mapping: warehouse });
    const only = aliased({ roles: warehouse.roles, aliases: { "Warehouse Manager": ["Warehouse Manager Inventory"], "Store Manager": STORE } });
    const dry = await importing("admin", { mapping: only, dryRun: true });
    expect([dry.body.plan.totals, dry.body.plan.aliases]).toEqual([{ create: 0, update: 0, same: 4, refused: 0, grants: 0 }, { count: 2, replace: true }]);
    const applied = await importing("admin", { mapping: only, version: dry.body.version });
    expect([applied.status, applied.body.applied]).toEqual([200, true]);
    expect(people.permissions.aliases()).toEqual([{ name: "Warehouse Manager", roleIds: idsOf("Warehouse Manager Inventory") }, { name: "Store Manager", roleIds: idsOf(...STORE) }]);
    expect(records.map(({ action, after }) => [action, after])).toEqual([
      ["role.create", { name: "Warehouse Manager Inventory" }], ["role.import", { created: 1, updated: 0, grants: 0, aliases: 1, mapping: expect.any(String) }],
      ["role.import", { created: 0, updated: 0, grants: 0, aliases: 2, mapping: expect.any(String) }],
    ]);
    const saved = people.permissions.aliases();
    const generation = people.permissions.generation();
    const refused = await importing("admin", { mapping: aliased({ roles: [...warehouse.roles, { name: "Staff", areas: [] }], aliases: {} }) });
    expect([refused.status, refused.body.code]).toEqual([409, "role_name_taken"]);
    const v1 = await importing("admin", { mapping: mapping() });
    expect([v1.status, v1.body.applied, "aliases" in v1.body.plan]).toEqual([200, true, false]);
    expect([people.permissions.aliases(), people.permissions.generation()]).toEqual([saved, generation + 1]);
    expect(records.at(-1)!.after, "no aliases count").toEqual({ created: 1, updated: 1, grants: 3, mapping: expect.any(String) });
    await importing("admin", { mapping: aliased({ roles: warehouse.roles, aliases: {} }) });
    expect(people.permissions.aliases(), "an empty aliases object clears them").toEqual([]);
  });

  it("SPEC-P6 T §3.3: a re-import replaces this organisation's aliases only; another's are neither read nor touched", async () => {
    const db = new DatabaseSync(join(dir, PEOPLE_FILE));
    try {
      db.exec(`INSERT INTO permission_role_aliases (name, role_id, created_at, created_by, workspace_id) VALUES
        ('Store Manager', 'r_otherrolexxxxxxx', 1, 'u_otherowner', 'ws_other'), ('Other managers', 'r_otherrolexxxxxxx', 1, 'u_otherowner', 'ws_other')`);
      const theirs = () => db.prepare("SELECT * FROM permission_role_aliases WHERE workspace_id = 'ws_other' ORDER BY rowid").all();
      const before = theirs();
      expect(people.permissions.aliases()).toEqual([]);
      const applied = await importing("admin", { mapping: aliased() });
      expect([applied.status, applied.body.applied, applied.body.plan.aliases]).toEqual([200, true, { count: 1, replace: true }]);
      expect(people.permissions.aliases()).toEqual([{ name: "Store Manager", roleIds: idsOf(...STORE) }]);
      const again = await importing("admin", { mapping: aliased(), dryRun: true });
      expect(again.body.plan.aliases, "compared with this organisation's only").toEqual({ count: 1, replace: false });
      await importing("admin", { mapping: aliased({ aliases: {} }) });
      expect([people.permissions.aliases(), theirs()]).toEqual([[], before]);
    } finally {
      db.close();
    }
  });

  it("refuses an alias named like a clinic role the file does not hold, writing nothing", async () => {
    people.permissions.write(people.permissions.generation(), { kind: "role.create", id: "r_storemanager0000", name: "store manager", description: "" }, "cli");
    const generation = people.permissions.generation();
    const dry = await importing("admin", { mapping: aliased(), dryRun: true });
    expect(dry.body.plan.roles.at(-1)).toEqual({ name: "Store Manager", action: "refused", add: [], code: "role_name_taken", errorKey: "serverError.access.roleNameTaken", errorParams: { name: "Store Manager" } });
    expect(dry.body.plan.totals).toEqual({ create: 3, update: 0, same: 0, refused: 1, grants: 1 });
    const applied = await importing("admin", { mapping: aliased(), version: dry.body.version });
    expect([applied.status, applied.body.code, applied.body.errorParams]).toEqual([409, "role_name_taken", { name: "Store Manager" }]);
    expect([people.permissions.generation(), people.permissions.roles().length, people.permissions.aliases(), records]).toEqual([generation, 1, [], []]);
  });
});
