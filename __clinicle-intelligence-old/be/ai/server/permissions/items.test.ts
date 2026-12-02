// T5 items, T-S3 and B tests 25 to 29 (SPEC S-3, S-5, S-6, §B-3.7 items 6 and 7, §B-3.8, §D-3.4 step 5c): a clinic person
// session's viewer comes from their permissions, never from the request's scopes; their walls carry their bot allows and
// unticks; a bot given to them by itself never opens a room; the agent platform's items and the tools a turn calls ask
// the person the turn acts for. On the seeds every actor of the grid sees exactly what they see today.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { Principal } from "../agent-platform/principal.ts";
import type { Viewer } from "../bot-visibility.ts";
import { clinicBotUse } from "../host/clinic-principal.ts";
import { createHandoffWalls, WALLED_HANDOFF, WALLED_ROOM } from "../host/handoff-walls.ts";
import { createPeopleHost, type PeopleHost } from "../host/people-host.ts";
import { createVisibilityHost, departmentWalls } from "../host/visibility-host.ts";
import { personKey } from "../person-key.ts";
import { createPeopleStore, PEOPLE_FILE, PERSON_SESSION_PREFIX, type PeopleStore, type Person } from "../people-store.ts";
import type { RequestAuth } from "../request-auth.ts";
import type { SessionRecord } from "../sessions.ts";
import { removeTempDir } from "../testing/cleanup.ts";
import { ACTORS, GRID_BOTS, type GridActor } from "../testing/permissions-legacy/actors.ts";
import type { PermissionKey, Scope } from "./catalog.ts";
import type { ItemRef } from "./store.ts";
import { ACCESS_TOOL_REFUSED, ACCESS_TOOL_UNPROVEN } from "./tool-words.ts";

const PERSONS = ACTORS.flatMap((actor) => (actor.person ? [actor.person] : []));
/** The grid's bots, and a Finance bot for admins only and one whose published audience admits nobody but admins. */
const BOTS = [
  ...Object.entries(GRID_BOTS).map(([id, bot]) => ({ id, name: id, threadId: `t-${id}`, visibility: "everyone" as unknown, ...bot })),
  { id: "finance-admins", name: "finance-admins", threadId: "t-finance-admins", visibility: "admins" as unknown, section: "Finance" },
  { id: "finance-closed", name: "finance-closed", threadId: "t-finance-closed", visibility: "everyone" as unknown, section: "Finance" },
];
const ROOMS = [
  { id: "room-finance", threadId: "t-room-finance", memberIds: ["finance-bot", "general-bot"] },
  { id: "room-ops", threadId: "t-room-ops", memberIds: ["ops-bot", "general-bot"] },
  { id: "room-general", threadId: "t-room-general", memberIds: ["general-bot"] },
];
const store = {
  bots: BOTS, groups: ROOMS, bot: (id: string) => BOTS.find((bot) => bot.id === id), group: (id: string) => ROOMS.find((room) => room.id === id),
  botByThread: (threadId: string) => BOTS.find((bot) => bot.threadId === threadId), groupByThread: (threadId: string) => ROOMS.find((room) => room.threadId === threadId),
  patchGroup: () => undefined,
};
const rolesFake = {
  departmentsOf: (email: string) => PERSONS.find((one) => one.email === email)?.departments.slice() ?? [],
  departmentsManagedBy: (email: string) => PERSONS.find((one) => one.email === email)?.heads.slice() ?? [],
  isManager: (email: string, department: string) => PERSONS.some((one) => one.email === email && one.heads.includes(department)),
};

let dir: string;
let stores: PeopleStore[];
const rows = new Map<string, Person>();
const hosts = new Map<PeopleStore, PeopleHost>();

/** index.ts's visibility host on a clinic server: with S-3 (`access`) or as it was before it. */
function visibility(host: PeopleHost, people: PeopleStore, options: { shared: boolean; access: boolean; ownThreads?: boolean }) {
  let clock = 0;
  return createVisibilityHost({
    store: () => store as never, routines: () => null, team: false, perPerson: () => options.shared, platform: host.isPlatform,
    audiencesFor: () => undefined, threadsReferencing: () => [], stamp: () => String(people.permissions.generation()), now: () => (clock += 2_000),
    walls: departmentWalls({ team: false, clinicShared: () => options.shared, departmentsOf: rolesFake.departmentsOf, startedFor: () => options.ownThreads === true,
      audience: (viewer, botId) => botId !== "finance-closed" || viewer.kind === "all", ...(options.access ? { access: host.wallsOf } : {}) }),
    ...(options.access ? { viewerKind: host.viewerKind } : {}),
  });
}
type Visibility = ReturnType<typeof visibility>;
const live = new Map<PeopleStore, Visibility>();

function hostWith(people: PeopleStore) {
  const host = createPeopleHost({
    people, signInList: () => ({ admins: [], members: [] }), excluded: () => false, tripwire: false, roles: () => rolesFake,
    bot: (id) => store.bot(id), visible: (viewer, botId) => live.get(people)!.visibleTo(viewer).bot(botId),
  });
  hosts.set(people, host);
  live.set(people, visibility(host, people, { shared: true, access: true }));
  return host;
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "omb-access-items-"));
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
  ownerless.create({ email: "colleague@clinic.example", role: "staff" });
  for (const people of stores) {
    people.setMeta("migrated_at", "1");
    hostWith(people);
  }
});
afterEach(async () => {
  for (const people of stores) people.close();
  hosts.clear();
  live.clear();
  await removeTempDir(dir);
});

const named = (name: string) => ACTORS.find((actor) => actor.name === name)!;
const storeOf = (actor: GridActor) => stores[actor.ownerSet ? 0 : 1]!;
const OWNED = () => stores[0]!;

const sessionOf = (actor: GridActor, more: Partial<SessionRecord> = {}): SessionRecord => {
  const row = rows.get(actor.name);
  const email = row?.email ?? (actor.credential === "person" ? "gone@clinic.example" : undefined);
  return {
    id: `s-${actor.name.replaceAll(" ", "-")}`, tokenHash: "0".repeat(64), label: actor.name, scopes: [...actor.scopes], createdAt: 0, lastSeenAt: 0,
    expiresAt: Number.MAX_SAFE_INTEGER, ...(email ? { email, userId: `${PERSON_SESSION_PREFIX}${row?.id ?? "u_gone000000000000"}` } : {}), ...more,
  };
};
/** The actor's auth as viewerFor sees it; a script token and a move-in session are the Ops nurse's own. */
function authOf(actor: GridActor, scopes = actor.scopes): RequestAuth {
  if (actor.credential === "loopback" || actor.credential === "cli") return { kind: "loopback", scopes: ["admin", "client"] };
  if (actor.credential === "service") return { kind: "loopback", scopes: ["client"], trust: "service" };
  const nurse = named("staff in Ops");
  const session = actor.credential === "paired" ? { ...sessionOf(actor), email: undefined, userId: undefined }
    : actor.credential === "script" ? sessionOf(nurse, { token: true, scopes: [...actor.scopes] })
    : actor.credential === "move-in" ? sessionOf(nurse, { moveIn: "x0", scopes: [...actor.scopes] })
    : sessionOf(actor);
  return { kind: "session", via: "bearer", session, scopes: [...scopes] };
}

/** Everything a viewer's VisibleSet answers about the grid's bots and rooms. */
function seen(host: Visibility, viewer: Viewer) {
  const visible = host.visibleTo(viewer);
  return {
    everything: visible.everything, member: visible.member,
    bots: Object.fromEntries(BOTS.map((bot) => [bot.id, [visible.bot(bot.id), visible.level(bot.id), visible.thread(bot.threadId)]])),
    rooms: Object.fromEntries(ROOMS.map((room) => [room.id, visible.group(room.id)])),
  };
}

const grant = (person: Person, key: PermissionKey, effect: "allow" | "deny", item?: ItemRef, scope: Scope = "all") => {
  const people = OWNED();
  people.permissions.write(people.permissions.generation(), { kind: "grants", subject: { kind: "person", id: person.id }, set: [{ key, scope, ...(item ? { item } : {}), effect }] }, rows.get("owner")!.id);
};
const bot = (id: string): ItemRef => ({ kind: "bot", id });
const principalOf = (actor: GridActor): Principal => {
  const email = rows.get(actor.name)!.email;
  return { workspaceId: "w", kind: "person", id: personKey({ id: "", email }), email, admin: actor.person!.appRole !== "staff" };
};

describe("T-S3: the viewer of a clinic person session", () => {
  it("equals today's for every actor of the grid on the seeds: kind, address, person and walls", () => {
    for (const actor of ACTORS) {
      for (const shared of [false, true]) {
        const people = storeOf(actor), host = hosts.get(people)!;
        const legacy = visibility(host, people, { shared, access: false }), now = visibility(host, people, { shared, access: true });
        const auth = authOf(actor);
        const viewer = legacy.viewerFor(auth);
        expect([actor.name, shared, now.viewerFor(auth)]).toEqual([actor.name, shared, viewer]);
        expect([actor.name, shared, seen(now, viewer)]).toEqual([actor.name, shared, seen(legacy, viewer)]);
        const wallsNow = departmentWalls({ team: false, clinicShared: () => shared, departmentsOf: rolesFake.departmentsOf, startedFor: () => false, access: host.wallsOf })(viewer);
        const wallsThen = departmentWalls({ team: false, clinicShared: () => shared, departmentsOf: rolesFake.departmentsOf, startedFor: () => false })(viewer);
        expect([actor.name, shared, wallsNow?.departments]).toEqual([actor.name, shared, wallsThen?.departments]);
        expect([actor.name, BOTS.some((one) => (viewer.kind === "member" && wallsNow?.allowed?.(one.id) === true) || wallsNow?.denied?.(one.id) === true)]).toEqual([actor.name, false]);
      }
    }
  });

  it("keeps a staff member the gate raised to the admin scope for one route a member on that request", () => {
    const nurse = rows.get("staff in Ops")!;
    grant(nurse, "activity.view", "allow");
    const host = hosts.get(OWNED())!;
    expect(host.routeAccess(sessionOf(named("staff in Ops")), "GET", "/api/admin-activity", {})).toEqual({ kind: "allow", scopes: ["admin", "client"] });
    const raised = authOf(named("staff in Ops"), ["admin", "client"]);
    expect(live.get(OWNED())!.viewerFor(raised)).toEqual({ kind: "member", email: nurse.email, person: personKey(raised.kind === "session" ? raised.session : { id: "", email: "" }) });
    expect(visibility(host, OWNED(), { shared: true, access: false }).viewerFor(raised).kind, "today's viewer follows the scopes").toBe("all");
    // And bots.view at `all` makes them a member whose walls cover every department, never an admin.
    grant(nurse, "bots.view", "allow");
    const viewer = live.get(OWNED())!.viewerFor(raised);
    expect(viewer.kind).toBe("member");
    expect(seen(live.get(OWNED())!, viewer)).toMatchObject({ member: true, bots: { "finance-bot": [true, "chat", true], "finance-admins": [false, "none", false], "finance-closed": [false, "none", false] } });
  });
});

describe("T5 items: bot checks on the seeds", () => {
  it("a bots.view or bots.use check of a bot item answers what the person's viewer sees", () => {
    for (const actor of ACTORS.filter((one) => one.credential === "person" && one.person && one.person.appRole !== "platform")) {
      const people = storeOf(actor), host = hosts.get(people)!;
      const viewer = live.get(people)!.viewerFor(authOf(actor));
      for (const one of BOTS) {
        const sees = live.get(people)!.visibleTo(viewer).bot(one.id);
        for (const key of ["bots.view", "bots.use"] as const) {
          expect([actor.name, one.id, key, host.allows(authOf(actor), key, bot(one.id), () => false)])
            .toEqual([actor.name, one.id, key, sees]);
        }
      }
    }
  });

  it("no person is unticked from a knowledge space, a mapping set or a task tool, and no tool call is refused", () => {
    for (const actor of ACTORS.filter((one) => one.credential === "person" && one.person && one.person.appRole !== "platform")) {
      const host = hosts.get(storeOf(actor))!;
      const { email } = rows.get(actor.name)!;
      for (const kind of ["knowledge-space", "mapping-set", "api-tool"] as const) expect([actor.name, kind, host.itemRemoved(email, { kind, id: "x1" })]).toEqual([actor.name, kind, false]);
      for (const key of ["documents.create", "clinic-data.view", "clinic-data.use"] as const) {
        expect([actor.name, key, host.toolRefusal(personKey({ id: "", email }), key)]).toEqual([actor.name, key, null]);
      }
    }
    const host = hosts.get(OWNED())!;
    for (const key of ["documents.create", "clinic-data.view", "clinic-data.use"] as const) expect([key, host.toolRefusal(null, key)]).toEqual([key, null]);
  });
});

describe("B 25 to 27: allows and unticks on bots", () => {
  it("25: an untick hides the bot from a staff member's list and threads, and from an admin's, governed tools included", () => {
    const nurse = named("staff in Ops"), admin = named("admin");
    grant(rows.get(nurse.name)!, "bots.view", "deny", bot("ops-bot"));
    grant(rows.get(admin.name)!, "bots.view", "deny", bot("general-bot"));
    const host = live.get(OWNED())!;
    expect(seen(host, host.viewerFor(authOf(nurse))).bots["ops-bot"]).toEqual([false, "none", false]);
    // Their own conversations with it too: the untick is no wall the own-thread exception opens.
    grant(rows.get(nurse.name)!, "bots.view", "deny", bot("finance-bot"));
    const own = visibility(hosts.get(OWNED())!, OWNED(), { shared: true, access: true, ownThreads: true });
    expect([own.visibleTo(own.viewerFor(authOf(nurse))).thread("t-finance-bot"), own.visibleTo(own.viewerFor(authOf(named("staff in a locked department")))).thread("t-ops-bot")]).toEqual([false, true]);
    const adminView = seen(host, host.viewerFor(authOf(admin)));
    expect(adminView).toMatchObject({ everything: false, member: false, bots: { "general-bot": [false, "none", false], "ops-bot": [true, "edit", true] } });
    expect(adminView.rooms).toEqual({ "room-finance": false, "room-ops": false, "room-general": false });
    const usable = clinicBotUse({ active: () => true, perPerson: () => true, level: (viewer, botId) => host.visibleTo(viewer).level(botId), viewerKind: hosts.get(OWNED())!.viewerKindOf });
    expect([usable(principalOf(admin), "general-bot"), usable(principalOf(admin), "finance-bot")]).toEqual([false, true]);
  });

  it("26: an allow on another department's bot opens it, but never its visibility or published audience", () => {
    const nurse = named("staff in Ops");
    const people = OWNED(), by = rows.get("owner")!.id;
    people.permissions.write(people.permissions.generation(), { kind: "role.create", id: "r_financefinance01", name: "Finance helpers", description: "" }, by);
    people.permissions.write(people.permissions.generation(), { kind: "members", roleId: "r_financefinance01", add: [rows.get(nurse.name)!.id], remove: [] }, by);
    people.permissions.write(people.permissions.generation(), { kind: "grants", subject: { kind: "role", id: "r_financefinance01" }, set: [
      { key: "bots.use", scope: "all", item: bot("finance-bot"), effect: "allow" },
      { key: "bots.use", scope: "all", item: bot("finance-admins"), effect: "allow" },
      { key: "bots.use", scope: "all", item: bot("finance-closed"), effect: "allow" },
    ] }, by);
    const host = live.get(OWNED())!;
    expect(seen(host, host.viewerFor(authOf(nurse))).bots).toMatchObject({
      "finance-bot": [true, "chat", true], "finance-admins": [false, "none", false], "finance-closed": [false, "none", false], "ops-bot": [true, "chat", true],
    });
    expect(hosts.get(OWNED())!.allows(authOf(nurse), "bots.use", bot("finance-bot"), () => false)).toBe(true);
  });

  it("26b: that allow opens no room of the bot, and work posted into one is refused with G3's words (S-6)", () => {
    const nurse = named("staff in Ops");
    grant(rows.get(nurse.name)!, "bots.use", "allow", bot("finance-bot"));
    const host = live.get(OWNED())!;
    const viewer = host.viewerFor(authOf(nurse));
    expect(seen(host, viewer)).toMatchObject({ bots: { "finance-bot": [true, "chat", true] }, rooms: { "room-finance": false, "room-ops": true, "room-general": true } });
    expect(host.subjectVisible({ kind: "group", id: "room-finance" }, host.visibleTo(viewer))).toBe(false);
    const walls = handoffs();
    const asker = personKey({ id: "", email: rows.get(nurse.name)!.email });
    expect(walls.refusal({ id: "general-bot" }, { id: "finance-bot" }, asker), "the bot itself: a hand-off to it").toBeNull();
    expect(walls.roomWall({ id: "general-bot" }, ROOMS[0]!, asker)).toBe(WALLED_ROOM);
    expect(walls.roomWall({ id: "general-bot" }, ROOMS[1]!, asker)).toBeNull();
  });

  it("27: a hand-off to a bot the person was unticked from is refused with G3's words", () => {
    const nurse = rows.get("staff in Ops")!;
    grant(nurse, "bots.view", "deny", bot("ops-bot"));
    const asker = personKey({ id: "", email: nurse.email });
    expect(handoffs().refusal({ id: "general-bot" }, { id: "ops-bot" }, asker)).toBe(WALLED_HANDOFF);
  });

  it("27b: an untick of bots.use keeps the bot listed but refuses its use: chat, hand-offs, governed tools and its search (S-3)", () => {
    const nurse = named("staff in Ops"), admin = named("admin");
    grant(rows.get(nurse.name)!, "bots.use", "deny", bot("ops-bot"));
    grant(rows.get(admin.name)!, "bots.use", "deny", bot("general-bot"));
    const host = live.get(OWNED())!;
    expect(seen(host, host.viewerFor(authOf(nurse))).bots).toMatchObject({ "ops-bot": [true, "view", true], "general-bot": [true, "chat", true] });
    expect(seen(host, host.viewerFor(authOf(admin))).bots).toMatchObject({ "general-bot": [true, "view", true], "ops-bot": [true, "edit", true] });
    const asker = personKey({ id: "", email: rows.get(nurse.name)!.email });
    expect(handoffs().refusal({ id: "general-bot" }, { id: "ops-bot" }, asker)).toBe(WALLED_HANDOFF);
    const usable = clinicBotUse({ active: () => true, perPerson: () => true, level: (viewer, botId) => host.visibleTo(viewer).level(botId), viewerKind: hosts.get(OWNED())!.viewerKindOf });
    expect([usable(principalOf(nurse), "ops-bot"), usable(principalOf(nurse), "general-bot"), usable(principalOf(admin), "general-bot")]).toEqual([false, true, false]);
    expect(hosts.get(OWNED())!.toolRefusal(asker, "bots.use", bot("ops-bot"))).toBe(ACCESS_TOOL_REFUSED);
  });

  it("27c: without bots.view (or rooms.view) at all, General is not covered either: `in` is what covers it (§B-3.3 item 7)", () => {
    const nurse = named("staff in Ops"), people = OWNED(), by = rows.get("owner")!.id;
    const untick = (key: PermissionKey) => people.permissions.write(people.permissions.generation(), { kind: "grants", subject: { kind: "role", id: "staff" }, set: [{ key, scope: "in", effect: "deny" }] }, by);
    const host = live.get(OWNED())!;
    untick("rooms.view");
    expect(seen(host, host.viewerFor(authOf(nurse)))).toMatchObject({ bots: { "general-bot": [true, "chat", true], "ops-bot": [true, "chat", true] }, rooms: { "room-general": false, "room-ops": false } });
    untick("bots.view");
    expect(seen(host, host.viewerFor(authOf(nurse)))).toMatchObject({ bots: { "general-bot": [false, "none", false], "ops-bot": [false, "none", false] } });
    expect(handoffs().refusal({ id: "ops-bot" }, { id: "general-bot" }, personKey({ id: "", email: rows.get(nurse.name)!.email }))).toBe(WALLED_HANDOFF);
  });
});

/** index.ts's hand-off walls over the owned clinic. */
function handoffs() {
  const host = live.get(OWNED())!, people = hosts.get(OWNED())!;
  const principalFor = (key: string): Principal => {
    const row = [...rows.values()].find((one) => personKey({ id: "", email: one.email }) === key);
    return row ? { workspaceId: "w", kind: "person", id: key, email: row.email, admin: row.role !== "staff" } : { workspaceId: "w", kind: "system", id: "system:inactive", email: null, admin: false };
  };
  return createHandoffWalls({ walled: () => true, perPerson: () => true, principalFor, level: (viewer, botId) => host.visibleTo(viewer).level(botId), bots: () => BOTS,
    requester: () => null, viewerKind: people.viewerKindOf, group: (viewer, roomId) => host.visibleTo(viewer).group(roomId) });
}

describe("B 28 and 29: the agent platform's items and the tools a turn calls", () => {
  it("28: an untick from a mapping set, a knowledge space or a task tool is that person's alone", () => {
    const nurse = rows.get("staff in Ops")!, clerk = rows.get("staff in a locked department")!;
    const host = hosts.get(OWNED())!;
    grant(nurse, "clinic-data.use", "deny", { kind: "mapping-set", id: "m1" });
    grant(nurse, "knowledge.use", "deny", { kind: "knowledge-space", id: "k1" });
    expect([host.itemRemoved(nurse.email, { kind: "mapping-set", id: "m1" }), host.itemRemoved(nurse.email, { kind: "mapping-set", id: "m2" })]).toEqual([true, false]);
    expect(host.itemRemoved(nurse.email, { kind: "knowledge-space", id: "k1" })).toBe(true);
    expect(host.itemRemoved(clerk.email, { kind: "mapping-set", id: "m1" })).toBe(false);
    // Unticked from clinic data altogether: every mapping set and task tool.
    grant(clerk, "clinic-data.use", "deny");
    expect([host.itemRemoved(clerk.email, { kind: "mapping-set", id: "m2" }), host.itemRemoved(clerk.email, { kind: "api-tool", id: "t1" })]).toEqual([true, true]);
    expect(host.itemRemoved("nobody@clinic.example", { kind: "mapping-set", id: "m1" }), "an address no person has").toBe(false);
  });

  it("29: a tool refused for its person, or for work nobody is proven behind when Staff lack the key", () => {
    const nurse = rows.get("staff in Ops")!;
    const host = hosts.get(OWNED())!;
    const asker = personKey({ id: "", email: nurse.email });
    grant(nurse, "documents.create", "deny");
    expect(host.toolRefusal(asker, "documents.create")).toBe(ACCESS_TOOL_REFUSED);
    expect(host.toolRefusal(personKey({ id: "", email: rows.get("head of Ops")!.email }), "documents.create")).toBeNull();
    expect(host.toolRefusal(null, "documents.create"), "the seeds: a routine still makes documents").toBeNull();
    const people = OWNED();
    people.permissions.write(people.permissions.generation(), { kind: "grants", subject: { kind: "role", id: "staff" }, set: [{ key: "documents.create", scope: "all", effect: "deny" }] }, rows.get("owner")!.id);
    expect(host.toolRefusal(null, "documents.create")).toBe(ACCESS_TOOL_UNPROVEN);
    // A staff chat keeps its bot's Knowledge Base with no knowledge.* held: the turn's own bot needs bots.use (S-5).
    expect(host.toolRefusal(asker, "bots.use", bot("ops-bot"))).toBeNull();
    expect(host.toolRefusal(asker, "bots.use", bot("finance-bot"))).toBe(ACCESS_TOOL_REFUSED);
    expect(host.toolRefusal("p_nobodynobodynobodynob1", "documents.create"), "a key no clinic person has keeps today's rule").toBeNull();
  });

  it("29c: clinic-data.export is the plain check: Staff hold it by seed, so a bot's export works until an admin unticks it (§B-3.8)", () => {
    const nurse = rows.get("staff in Ops")!, admin = rows.get("admin")!;
    const host = hosts.get(OWNED())!;
    const key = (person: Person) => personKey({ id: "", email: person.email });
    expect([host.toolRefusal(key(nurse), "clinic-data.export"), host.toolRefusal(null, "clinic-data.export")]).toEqual([null, null]);
    grant(nurse, "clinic-data.export", "deny");
    grant(admin, "clinic-data.export", "deny");
    expect([host.toolRefusal(key(nurse), "clinic-data.export"), host.toolRefusal(key(admin), "clinic-data.export")]).toEqual([ACCESS_TOOL_REFUSED, ACCESS_TOOL_REFUSED]);
    expect(host.toolRefusal(key(admin), "clinic-data.view")).toBeNull();
    const people = OWNED();
    people.permissions.write(people.permissions.generation(), { kind: "grants", subject: { kind: "role", id: "staff" }, set: [{ key: "clinic-data.export", scope: "all", effect: "deny" }] }, rows.get("owner")!.id);
    expect(host.toolRefusal(null, "clinic-data.export"), "unproven work is the Staff template (S-5)").toBe(ACCESS_TOOL_UNPROVEN);
  });

  it("29b: the own-thread exception keeps the turn's own bot's search in the person's own conversation behind the wall, never past an untick", () => {
    const nurse = rows.get("staff in Ops")!;
    const host = hosts.get(OWNED())!;
    const asker = personKey({ id: "", email: nurse.email });
    expect(host.toolRefusal(asker, "bots.use", bot("finance-bot"), { ownThread: true })).toBeNull();
    expect(host.toolRefusal(asker, "bots.use", bot("finance-bot")), "elsewhere, still the wall").toBe(ACCESS_TOOL_REFUSED);
    grant(nurse, "bots.use", "deny", bot("finance-bot"));
    expect(host.toolRefusal(asker, "bots.use", bot("finance-bot"), { ownThread: true })).toBe(ACCESS_TOOL_REFUSED);
  });
});
