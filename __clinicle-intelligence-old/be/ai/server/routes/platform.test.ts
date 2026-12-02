// A18 and X7: Clinicle support's own routes. Health, counts and the audit log's metadata; assigning an owner from the
// clinic's active admins (K12) and resetting an owner's or admin's password. SPEC-P34 P3 §3.3 (tests 11, 27): the engines,
// bots and people as projections, and a bot's engine and model. Nothing here names a conversation or carries content, and
// only a platform session reaches any of it.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";

import { appendAdminAction, flushAdminActivity } from "../admin-activity.ts";
import { createPeopleHost, type PeopleHost } from "../host/people-host.ts";
import { hashPassword } from "../password-hash.ts";
import { createPeopleStore, PEOPLE_FILE, PeopleError, PERSON_SESSION_PREFIX, scopesOf, type PeopleStore, type Person, type PersonRole } from "../people-store.ts";
import type { ModelSelection } from "../contracts.ts";
import type { PlatformHealth } from "../../shared/platform-health.ts";
import type { RequestAuth } from "../request-auth.ts";
import type { SessionRecord } from "../sessions.ts";
import type { BotRecord, Store } from "../store.ts";
import { createTeamRoles, type TeamRoles } from "../team-roles.ts";
import { removeTempDir } from "../testing/cleanup.ts";
import { appendUsage } from "../usage-ledger.ts";
import { botModelChange, type BotModelChangeDeps } from "./bot-settings.ts";
import type { ModelSelectionCheck } from "./bots-create.ts";
import { createPlatformRoutes, REASON_MAX, REASON_MIN, type PlatformRouteDeps } from "./platform.ts";
import { PASS, type RouteContext } from "./table.ts";

let dir: string;
let people: PeopleStore;
let host: PeopleHost;
let hashing: (() => void) | undefined;
let limits: number[];
let record: Mock<PlatformRouteDeps["record"]>;
let bots: BotRecord[];
let roles: TeamRoles;
let checked: (raw: unknown) => ModelSelectionCheck;

/** A bot as the store keeps it, with content in every field the projections must leave out. */
const botOf = (id: string, fields: Partial<BotRecord> = {}): BotRecord => ({
  id, threadId: `t-${id}`, name: `Bot ${id}`, title: "CANARY-title", description: "CANARY-description", soul: "CANARY-soul", notifications: true, color: "green",
  avatarUrl: null, unread: false, modelSelection: { instanceId: "local", model: "gemma" }, createdAt: 5, section: "Reception",
  ...fields,
} as BotRecord);
/** The clinic's own model change (routes/bot-settings.ts) over a store of `bots`; `checked` stands for index.ts checkedModelSelection. */
const modelChange = () => botModelChange({
  store: {
    bot: (id: string) => bots.find((bot) => bot.id === id),
    patchBot: (id: string, patch: Partial<BotRecord>) => { const bot = bots.find((one) => one.id === id); return bot ? Object.assign(bot, patch) : undefined; },
    patchTask: () => undefined,
  } as unknown as Store,
  hostedModels: null as unknown as BotModelChangeDeps["hostedModels"], supportsApprovalMode: () => true, requestedTaskBot: (id) => bots.find((bot) => bot.id === id)!,
  threadBusy: () => false, activeGroupTurnForBot: () => null, checkedModelSelection: (raw) => checked(raw), engineSwitchNeedsAsk: () => false,
});

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "omb-platform-routes-"));
  people = createPeopleStore(join(dir, PEOPLE_FILE));
  roles = createTeamRoles(dir);
  host = createPeopleHost({ people, signInList: () => ({ admins: [], members: [] }), excluded: () => false, roles: () => roles });
  record = vi.fn<PlatformRouteDeps["record"]>();
  bots = [];
  checked = (raw) => ({ ok: true, selection: raw as ModelSelection });
  hashing = undefined;
  limits = [];
});
afterEach(async () => {
  people.close();
  await removeTempDir(dir);
});

interface Reply { status: number; body: any; headers: Record<string, string> }

async function call(auth: RequestAuth, method: string, path: string, body?: unknown): Promise<Reply | "pass"> {
  const reply: Reply = { status: 0, body: undefined, headers: {} };
  const routes = createPlatformRoutes({
    people, host, dataDir: dir, version: "9.9.9", startedAt: 1_234, loopbackTrust: () => "service",
    counts: () => ({ departments: 2, bots: 17, conversations: 40 }), hash: async (password) => { hashing?.(); return hashPassword(password, { logN: 14 }); }, record,
    engines: async () => [{ instanceId: "local", driverKind: "openai-compat", displayName: "Clinic model", snapshot: { state: "available", reason: "CANARY-reason" },
      models: { default: "gemma", options: [{ id: "gemma" }, { id: "qwen" }] }, config: { apiKey: "CANARY-key" }, cli: { path: "/CANARY-path" } }],
    bots: () => bots, busy: (bot) => bot.id === "b2", changeBotModel: modelChange(), health: async () => HEALTH,
  });
  const answered = await routes({
    req: { headers: {} } as never,
    res: { setHeader: (name: string, value: string) => { reply.headers[name.toLowerCase()] = String(value); } } as never,
    url: new URL(`http://x${path}`), path: new URL(`http://x${path}`).pathname, method, auth,
    json: ((_res: unknown, status: number, value: unknown) => { reply.status = status; reply.body = value; }) as never,
    readBody: (async (_req: unknown, limit: number) => { limits.push(limit); return body; }) as never,
  } as RouteContext);
  return answered === PASS ? "pass" : reply;
}
const reply = async (...args: Parameters<typeof call>) => {
  const answer = await call(...args);
  if (answer === "pass") throw new Error("the platform routes passed on this request");
  return answer;
};
const signedIn = (person: Person): RequestAuth => {
  const scopes = scopesOf(person.role);
  return { kind: "session", via: "cookie", scopes, session: {
    id: `s_${person.id}`, label: "Browser", scopes, createdAt: 1, lastSeenAt: 1, expiresAt: 2, tokenHash: "x",
    userId: `${PERSON_SESSION_PREFIX}${person.id}`, ...(person.role === "platform" ? {} : { email: person.email }),
  } as SessionRecord };
};
const REASON = "The owner is away and the admin asked by phone.";
/** What platform-health.ts builds (its own tests): this route answers it as it is. */
const HEALTH: PlatformHealth = { checkedAt: 5, services: [{ id: "app", state: "working", since: 1_234 }], model: null,
  activity: { turns: 0, failed: 0, typicalMs: null, slowestMs: null }, failures: [] };
const add = (email: string, role: PersonRole, name = "") => people.create({ email, role, name });

describe("GET /api/platform/overview", () => {
  it("has the version, counts and usage, the owner and admins, and no bot, department or conversation names", async () => {
    const support = add("support@clinicle.example", "platform");
    const owner = add("owner@clinic.example", "owner", "Olivia");
    add("admin@clinic.example", "admin", "Adam");
    add("staff@clinic.example", "staff", "Sam Staff");
    const off = add("gone@clinic.example", "staff");
    people.update(off.id, { status: "disabled" });
    await appendUsage(dir, { at: new Date().toISOString(), botId: "b1", botName: "Secret Bot Name", threadId: "t1", instanceId: "i", driverKind: "fake", model: "m", input: 1, output: 1, costUsd: 0.5, trigger: { kind: "owner" } });
    const overview = await reply(signedIn(support), "GET", "/api/platform/overview");
    expect(overview.status).toBe(200);
    expect(overview.body).toMatchObject({
      version: "9.9.9", startedAt: 1_234, shared: true, loopbackTrust: "service",
      owner: { id: owner.id, email: "owner@clinic.example", name: "Olivia", lastSignInAt: null },
      counts: { staff: 1, disabled: 1, departments: 2, bots: 17, conversations: 40 },
      usage: { turns: 1, costUsd: 0.5 }, demoAccounts: 0,
    });
    expect(overview.body.admins).toEqual([{ id: expect.any(String), email: "admin@clinic.example", name: "Adam", status: "active", lastSignInAt: null }]);
    expect(overview.body.usage.month).toMatch(/^\d{4}-\d{2}$/);
    const text = JSON.stringify(overview.body);
    for (const hidden of ["Secret Bot Name", "Sam Staff", "staff@clinic.example", "gone@clinic.example"]) expect(text).not.toContain(hidden);
  });
});

describe("GET /api/platform/audit", () => {
  it("lists admin rows without their before and after", async () => {
    const support = add("support@clinicle.example", "platform");
    appendAdminAction(dir, { category: "config", action: "config.update", changed: ["profile.aboutMe"], before: { "profile.aboutMe": "private words" }, after: { "profile.aboutMe": "more private words" }, actor: { kind: "cli" } });
    await flushAdminActivity(dir);
    const audit = await reply(signedIn(support), "GET", "/api/platform/audit");
    expect(audit.status).toBe(200);
    expect(audit.body.total).toBe(1);
    expect(audit.body.entries).toEqual([{ at: expect.any(String), category: "config", action: "config.update", changed: ["profile.aboutMe"], actor: "Command line" }]);
    expect(JSON.stringify(audit.body)).not.toContain("private words");
    expect(typeof audit.body.retentionDays).toBe("number");
    expect((await reply(signedIn(support), "GET", "/api/platform/audit?from=nonsense")).status).toBe(400);
  });
});

describe("X7: POST /api/platform/owner", () => {
  it("makes an active admin the owner, the old owner an admin, and records clinic-owner.assign", async () => {
    const support = add("support@clinicle.example", "platform");
    const owner = add("owner@clinic.example", "owner");
    const admin = add("admin@clinic.example", "admin");
    const staff = add("staff@clinic.example", "staff");
    const toStaff = await reply(signedIn(support), "POST", "/api/platform/owner", { personId: staff.id, reason: REASON });
    expect([toStaff.status, toStaff.body.code, toStaff.body.errorKey]).toEqual([409, "not_admin", "serverError.people.notAdmin"]);
    const assigned = await reply(signedIn(support), "POST", "/api/platform/owner", { personId: admin.id, reason: REASON });
    expect(assigned.status).toBe(200);
    expect([assigned.body.owner.id, assigned.body.previous.id]).toEqual([admin.id, owner.id]);
    expect(people.get(owner.id)!.role).toBe("admin");
    expect(record).toHaveBeenCalledTimes(1);
    expect(record.mock.calls[0]![1]).toMatchObject({ category: "people", action: "clinic-owner.assign", target: { kind: "person", id: admin.id }, before: { owner: "owner@clinic.example" }, after: { owner: "admin@clinic.example" } });
  });

  it("never creates an account (K12) and answers 404 for nobody", async () => {
    const support = add("support@clinicle.example", "platform");
    const refused = await reply(signedIn(support), "POST", "/api/platform/owner", { email: "new@clinic.example", reason: REASON });
    expect(refused.status).toBe(400);
    expect(people.byEmail("new@clinic.example")).toBeUndefined();
    expect((await reply(signedIn(support), "POST", "/api/platform/owner", { personId: "u_AAAAAAAAAAAAAAAA", reason: REASON })).status).toBe(404);
  });
});

describe("POST /api/platform/people/:id/password-reset", () => {
  it("resets an owner's or an admin's password, never staff's", async () => {
    const support = add("support@clinicle.example", "platform");
    const owner = add("owner@clinic.example", "owner");
    const staff = add("staff@clinic.example", "staff");
    const reset = await reply(signedIn(support), "POST", `/api/platform/people/${owner.id}/password-reset`, { reason: REASON });
    expect(reset.status).toBe(200);
    expect(reset.headers["cache-control"]).toBe("no-store");
    expect(people.get(owner.id)!.mustChangePassword).toBe(true);
    expect(reset.body.expiresAt).toBe(people.get(owner.id)!.tempPasswordExpiresAt);
    expect(record.mock.calls.at(-1)![1]).toMatchObject({ action: "account.password-reset", target: { id: owner.id } });
    const refused = await reply(signedIn(support), "POST", `/api/platform/people/${staff.id}/password-reset`, { reason: REASON });
    expect([refused.status, refused.body.code]).toEqual([403, "owner_or_admin_only"]);
    expect(people.get(staff.id)!.hasPassword).toBe(false);
  });
});

describe("a written reason for every platform action", () => {
  const bad: Array<[string, unknown]> = [
    ["missing", undefined], ["short", "too short"], ["short after trimming", `   ${"a".repeat(REASON_MIN - 1)}   `], ["long", "a".repeat(REASON_MAX + 1)],
    ["not a string", 12345678901], ["a control character", "the owner is away\u0007 ok"],
    ["a C1 control character", "the owner is away\u009B ok"], ["a bidi override", "the owner is away\u202E ok"], ["a bidi isolate", "the owner is away\u2067 ok"],
    ["5,000 characters", "a".repeat(5_000)],
  ];
  const attempts = (admin: Person, reason: unknown) => [
    ["/api/platform/owner", { personId: admin.id, ...(reason === undefined ? {} : { reason }) }],
    [`/api/platform/people/${admin.id}/password-reset`, reason === undefined ? {} : { reason }],
  ] as const;

  it.each(bad)("refuses a reason that is %s, on both routes, and changes nothing", async (_name, reason) => {
    const support = add("support@clinicle.example", "platform");
    const owner = add("owner@clinic.example", "owner");
    const admin = add("admin@clinic.example", "admin");
    for (const [path, body] of attempts(admin, reason)) {
      const refused = await reply(signedIn(support), "POST", path, body);
      expect([refused.status, refused.body.code, refused.body.errorKey], path).toEqual([400, "reason_required", "serverError.platform.reasonRequired"]);
    }
    expect(people.owner()!.id).toBe(owner.id);
    expect(people.get(admin.id)!.hasPassword).toBe(false);
    expect(people.supportNotices(0, 10)).toEqual([]);
    expect(record).not.toHaveBeenCalled();
    expect(limits.length).toBeGreaterThan(0);
    for (const limit of limits) expect(limit).toBeGreaterThanOrEqual(16_384);
  });

  it("is checked after platform_only", async () => {
    const admin = add("admin@clinic.example", "admin");
    const refused = await reply(signedIn(admin), "POST", `/api/platform/people/${admin.id}/password-reset`, {});
    expect(refused.body.code).toBe("platform_only");
  });

  it("takes a trimmed reason with newlines and tabs, makes the change and one notice, and keeps the text out of the audit row", async () => {
    const support = add("support@clinicle.example", "platform");
    const owner = add("owner@clinic.example", "owner");
    const admin = add("admin@clinic.example", "admin", "Adam");
    const reason = "  The owner is away.\n\tThe admin asked by phone.  ";
    expect((await reply(signedIn(support), "POST", `/api/platform/people/${admin.id}/password-reset`, { reason })).status).toBe(200);
    expect((await reply(signedIn(support), "POST", "/api/platform/owner", { personId: admin.id, reason: REASON })).status).toBe(200);
    const notices = people.supportNotices(0, 10);
    expect(notices.map((notice) => [notice.action, notice.targetId, notice.targetEmail, notice.targetName, notice.actorEmail, notice.reason])).toEqual([
      ["owner-assigned", admin.id, "admin@clinic.example", "Adam", "support@clinicle.example", REASON],
      ["password-reset", admin.id, "admin@clinic.example", "Adam", "support@clinicle.example", reason.trim()],
    ]);
    expect(owner.id).not.toBe(admin.id);
    expect(record).toHaveBeenCalledTimes(2);
    for (const [, row] of record.mock.calls) {
      expect(row.changed).toContain("reason");
      expect(JSON.stringify(row)).not.toContain("away");
      expect(JSON.stringify(row)).not.toContain("phone");
    }
  });

  it("leaves no notice when the change itself fails", async () => {
    const support = add("support@clinicle.example", "platform");
    add("owner@clinic.example", "owner");
    const admin = add("admin@clinic.example", "admin");
    vi.spyOn(people, "setPassword").mockImplementation(() => { throw new Error("the disk is full"); });
    await expect(call(signedIn(support), "POST", `/api/platform/people/${admin.id}/password-reset`, { reason: REASON })).rejects.toThrow("the disk is full");
    vi.spyOn(people, "assignOwner").mockImplementation(() => { throw new PeopleError("invalid_role", "no longer active"); });
    expect((await reply(signedIn(support), "POST", "/api/platform/owner", { personId: admin.id, reason: REASON })).status).toBe(409);
    expect(people.supportNotices(0, 10)).toEqual([]);
    expect(record).not.toHaveBeenCalled();
  });
});

describe("a notice that cannot be written leaves the change undone (real store)", () => {
  it("leaves the owner, the password and the sessions' cut-off as they were, and no notice, on both routes", async () => {
    const support = add("support@clinicle.example", "platform");
    const owner = add("owner@clinic.example", "owner");
    const admin = people.create({ email: "admin@clinic.example", role: "admin", passwordHash: "old-hash" });
    const before = people.get(admin.id)!;
    vi.spyOn(people, "addSupportNotice").mockImplementation(() => { throw new Error("the notice could not be written"); });
    await expect(call(signedIn(support), "POST", `/api/platform/people/${admin.id}/password-reset`, { reason: REASON })).rejects.toThrow("could not be written");
    await expect(call(signedIn(support), "POST", "/api/platform/owner", { personId: admin.id, reason: REASON })).rejects.toThrow("could not be written");
    expect(people.passwordHash(admin.id)).toBe("old-hash");
    expect(people.get(admin.id)).toEqual(before);
    expect(people.owner()!.id).toBe(owner.id);
    expect(people.get(owner.id)!.role).toBe("owner");
    expect(people.supportNotices(0, 10)).toEqual([]);
    expect(record).not.toHaveBeenCalled();
  });

  it("weighs the person again inside the change: someone demoted while the password was being hashed is not reset, nor made owner", async () => {
    const support = add("support@clinicle.example", "platform");
    const owner = add("owner@clinic.example", "owner");
    const admin = add("admin@clinic.example", "admin");
    hashing = () => { people.update(admin.id, { role: "staff" }); };
    const reset = await reply(signedIn(support), "POST", `/api/platform/people/${admin.id}/password-reset`, { reason: REASON });
    expect([reset.status, reset.body.code]).toEqual([403, "owner_or_admin_only"]);
    expect(people.get(admin.id)!.hasPassword).toBe(false);
    hashing = undefined;
    const back = add("admin2@clinic.example", "admin");
    const real = people.transaction.bind(people);
    vi.spyOn(people, "transaction").mockImplementationOnce((write) => { people.update(back.id, { role: "staff" }); return real(write); });
    const assigned = await reply(signedIn(support), "POST", "/api/platform/owner", { personId: back.id, reason: REASON });
    expect([assigned.status, assigned.body.code]).toEqual([409, "not_admin"]);
    expect(people.owner()!.id).toBe(owner.id);
    expect(people.supportNotices(0, 10)).toEqual([]);
    expect(record).not.toHaveBeenCalled();
  });
});

describe("only a platform session", () => {
  it("answers platform_only to everyone else", async () => {
    const owner = add("owner@clinic.example", "owner");
    const admin = add("admin@clinic.example", "admin");
    for (const auth of [signedIn(owner), signedIn(admin), { kind: "loopback", scopes: ["admin", "client"] } as RequestAuth]) {
      for (const [method, path, body] of [["GET", "/api/platform/overview"], ["GET", "/api/platform/audit"], ["POST", "/api/platform/owner", { personId: admin.id, reason: REASON }], ["POST", `/api/platform/people/${admin.id}/password-reset`, { reason: REASON }]] as const) {
        const refused = await reply(auth, method, path, body);
        expect([refused.status, refused.body.code, refused.body.errorKey], `${auth.kind} ${path}`).toEqual([403, "platform_only", "serverError.platform.only"]);
      }
    }
    expect(people.owner()!.id).toBe(owner.id);
    expect(record).not.toHaveBeenCalled();
  });

  it("leaves other paths alone", async () => {
    expect(await call({ kind: "loopback", scopes: ["admin", "client"] }, "GET", "/api/platformx")).toBe("pass");
  });
});

describe("SPEC-P34 P3 §3.3: what support sees of the engines, bots and people", () => {
  it("copies only the engines' state fields and their model ids", async () => {
    const support = add("support@clinicle.example", "platform");
    const engines = await reply(signedIn(support), "GET", "/api/platform/engines");
    expect([engines.status, engines.headers["cache-control"]]).toEqual([200, "no-store"]);
    expect(engines.body).toEqual({ engines: [{ instanceId: "local", driverKind: "openai-compat", displayName: "Clinic model", state: "available", hidden: false, models: 2, modelIds: ["gemma", "qwen"] }] });
  });

  it("answers the Health tab's checks, never stored (docs/features/monitoring/SPEC.md)", async () => {
    const support = add("support@clinicle.example", "platform");
    const health = await reply(signedIn(support), "GET", "/api/platform/health");
    expect([health.status, health.headers["cache-control"], health.body]).toEqual([200, "no-store", HEALTH]);
    expect(await call(signedIn(support), "POST", "/api/platform/health")).toBe("pass");
  });

  it("lists the bots as a roster built field by field: no soul, title, description, task or prompt", async () => {
    const support = add("support@clinicle.example", "platform");
    bots = [
      botOf("b1", { chiefOfStaff: true, computer: "vm", approvalMode: "auto", modelSelection: { instanceId: "local", model: "gemma", effort: "high" } }),
      botOf("b2", { section: "", hidden: true, computer: "off", approvalMode: "ask", defaultBot: { person: "nurse@clinic.example" } } as Partial<BotRecord>),
    ];
    const roster = await reply(signedIn(support), "GET", "/api/platform/bots");
    expect(roster.status).toBe(200);
    expect(roster.body).toEqual({ roster: [
      { id: "b1", name: "Bot b1", department: "Reception", chief: true, personal: false, hidden: false, engine: { instanceId: "local", model: "gemma", effort: "high" },
        busy: false, approvalMode: "auto", computer: "vm", createdAt: 5 },
      { id: "b2", name: "Bot b2", department: "", chief: false, personal: true, hidden: true, engine: { instanceId: "local", model: "gemma" },
        busy: true, approvalMode: "ask", computer: "none", createdAt: 5 },
    ] });
    expect(JSON.stringify(roster.body)).not.toMatch(/CANARY-|nurse@/);
  });

  it("lists the clinic's people with their departments and clinic roles, never a support account", async () => {
    const support = add("support@clinicle.example", "platform");
    const head = add("head@clinic.example", "staff", "Hana");
    const nurse = add("nurse@clinic.example", "staff", "Nour");
    roles.set("Reception", { members: ["nurse@clinic.example"], managers: ["head@clinic.example"], access: "chat" });
    people.permissions.write(people.permissions.generation(), { kind: "role.create", id: "r_AAAAAAAAAAAAAAAA", name: "Front desk", description: "" }, "cli");
    people.permissions.write(people.permissions.generation(), { kind: "members", roleId: "r_AAAAAAAAAAAAAAAA", add: [nurse.id], remove: [] }, "cli");
    const listed = await reply(signedIn(support), "GET", "/api/platform/people");
    expect(listed.status).toBe(200);
    expect(listed.body.people).toEqual([
      { id: head.id, name: "Hana", email: "head@clinic.example", role: "staff", status: "active", lastSignInAt: null, departments: ["Reception"], heads: ["Reception"], clinicRoles: [] },
      { id: nurse.id, name: "Nour", email: "nurse@clinic.example", role: "staff", status: "active", lastSignInAt: null, departments: ["Reception"], heads: [],
        clinicRoles: [{ id: "r_AAAAAAAAAAAAAAAA", name: "Front desk" }] },
    ]);
    expect(JSON.stringify(listed.body)).not.toContain(support.email);
  });

  it("answers platform_only to the owner and an admin on every new route", async () => {
    const owner = add("owner@clinic.example", "owner");
    const admin = add("admin@clinic.example", "admin");
    bots = [botOf("b1")];
    for (const auth of [signedIn(owner), signedIn(admin)]) {
      for (const [method, path] of [["GET", "/api/platform/engines"], ["GET", "/api/platform/bots"], ["GET", "/api/platform/people"], ["PATCH", "/api/platform/bots/b1/model"], ["GET", "/api/platform/health"]] as const) {
        const refused = await reply(auth, method, path, { instanceId: "cloud", model: "big" });
        expect([path, refused.status, refused.body.code]).toEqual([path, 403, "platform_only"]);
      }
    }
    expect(bots[0]!.modelSelection).toEqual({ instanceId: "local", model: "gemma" });
  });
});

describe("PATCH /api/platform/bots/:id/model (test 11)", () => {
  it("changes the engine and model through the clinic's own change, answers the roster's row and records bot.update", async () => {
    const support = add("support@clinicle.example", "platform");
    bots = [botOf("b1")];
    const changed = await reply(signedIn(support), "PATCH", "/api/platform/bots/b1/model", { instanceId: "local", model: "qwen" });
    expect(changed.status).toBe(200);
    expect(changed.body.bot).toMatchObject({ id: "b1", engine: { instanceId: "local", model: "qwen" } });
    expect(JSON.stringify(changed.body)).not.toContain("CANARY-");
    expect(record).toHaveBeenCalledTimes(1);
    expect(record.mock.calls[0]![1]).toEqual({ category: "bot", action: "bot.update", target: { kind: "bot", id: "b1", name: "Bot b1" }, changed: ["modelSelection"],
      before: { modelSelection: { instanceId: "local", model: "gemma" } }, after: { modelSelection: { instanceId: "local", model: "qwen" } } });
  });

  it("records nothing for a person's own Clinicle Intelligence, as the clinic's own audit never does", async () => {
    const support = add("support@clinicle.example", "platform");
    bots = [botOf("own", { defaultBot: { person: "ada@clinic.example" } } as Partial<BotRecord>)];
    const changed = await reply(signedIn(support), "PATCH", "/api/platform/bots/own/model", { instanceId: "local", model: "qwen" });
    expect([changed.status, changed.body.bot.engine.model]).toEqual([200, "qwen"]);
    expect(record).not.toHaveBeenCalled();
  });

  it("refuses an unknown field, a bot nobody has, and whatever the clinic's change refuses, in its words", async () => {
    const support = add("support@clinicle.example", "platform");
    bots = [botOf("b1")];
    const extra = await reply(signedIn(support), "PATCH", "/api/platform/bots/b1/model", { instanceId: "local", model: "qwen", soul: "x" });
    expect([extra.status, extra.body.code]).toEqual([400, "invalid_body"]);
    const missing = await reply(signedIn(support), "PATCH", "/api/platform/bots/nobody/model", { instanceId: "local", model: "qwen" });
    expect([missing.status, missing.body.code]).toEqual([404, "not_found"]);
    // As index.ts checkedModelSelection refuses a model the installation's model policy does not allow (hostedModels, G1).
    const policy = { ok: false as const, status: 400, error: "This clinic runs its own models only." };
    checked = () => policy;
    const refused = await reply(signedIn(support), "PATCH", "/api/platform/bots/b1/model", { instanceId: "cloud", model: "big" });
    const clinic = modelChange()("b1", { instanceId: "cloud", model: "big" });
    expect([refused.status, refused.body]).toEqual([400, { error: policy.error }]);
    expect(clinic).toEqual({ ok: false, status: 400, body: refused.body });
    expect(bots[0]!.modelSelection).toEqual({ instanceId: "local", model: "gemma" });
    expect(record).not.toHaveBeenCalled();
  });
});

describe("GET /api/platform/audit without who or what of a conversation or data row (test 27)", () => {
  it("keeps only when and what for a conversation share and a data export, and a bot change's target and fields", async () => {
    const support = add("support@clinicle.example", "platform");
    appendAdminAction(dir, { category: "conversation", action: "conversation.share", target: { kind: "thread", id: "t1", name: "CANARY-title" }, changed: ["audience"], actor: { kind: "session", sessionId: "s1", label: "Nour", email: "nurse@clinic.example" } });
    appendAdminAction(dir, { category: "data", action: "data.export", target: { kind: "bot", id: "b1", name: "CANARY-report" }, actor: { kind: "session", sessionId: "s1", label: "Nour", email: "nurse@clinic.example" } });
    appendAdminAction(dir, { category: "bot", action: "bot.update", target: { kind: "bot", id: "b1", name: "Front desk" }, changed: ["modelSelection"], actor: { kind: "cli" } });
    await flushAdminActivity(dir);
    const audit = await reply(signedIn(support), "GET", "/api/platform/audit");
    expect(audit.status).toBe(200);
    const by = (action: string) => audit.body.entries.find((entry: { action: string }) => entry.action === action);
    expect(by("conversation.share")).toEqual({ at: expect.any(String), category: "conversation", action: "conversation.share" });
    expect(by("data.export")).toEqual({ at: expect.any(String), category: "data", action: "data.export" });
    expect(by("bot.update")).toMatchObject({ target: { kind: "bot", id: "b1", name: "Front desk" }, changed: ["modelSelection"], actor: "Command line" });
    expect(JSON.stringify(audit.body)).not.toMatch(/CANARY-|nurse@/);
  });
});

describe("SPEC-P6 T test 14: another organisation's person answers as a missing one", () => {
  it("on the support password reset and owner assignment", async () => {
    const support = add("support@clinicle.example", "platform");
    add("owner@clinic.example", "owner");
    const foreign = "u_otherpersonxxxxx";
    const missing = "u_missingpersonxxx";
    const db = new DatabaseSync(join(dir, PEOPLE_FILE));
    db.exec(`INSERT INTO people (id, email, name, role, status, password_hash, created_at, updated_at, workspace_id)
      VALUES ('${foreign}', 'admin@other.test', 'Other Admin', 'admin', 'active', 'hash', 1, 1, 'ws_other')`);
    const before = db.prepare("SELECT * FROM people ORDER BY rowid").all();
    db.close();
    const of = async (id: string, path: string, body: unknown) =>
      JSON.stringify(await reply(signedIn(support), "POST", path.replace("<id>", id), body)).replaceAll(id, "<id>");
    for (const [path, body] of [
      ["/api/platform/people/<id>/password-reset", { reason: REASON }],
      ["/api/platform/owner", (id: string) => ({ personId: id, reason: REASON })],
    ] as const) {
      const bodyOf = (id: string) => (typeof body === "function" ? body(id) : body);
      const foreignAnswer = await of(foreign, path, bodyOf(foreign));
      expect({ path, answer: foreignAnswer }).toEqual({ path, answer: await of(missing, path, bodyOf(missing)) });
      expect(foreignAnswer).toMatch(/"status":404/);
    }
    const after = new DatabaseSync(join(dir, PEOPLE_FILE));
    expect(after.prepare("SELECT * FROM people ORDER BY rowid").all()).toEqual(before);
    after.close();
  });
});
