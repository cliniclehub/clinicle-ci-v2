// Viewers on a clinic server (B9, K5 a, K7, X1): every loopback caller and the platform admin are a viewer with no
// person, an admin is every bot with their own person, a session without an address is still a person, and two such
// sessions never share one VisibleSet. Team Cloud and a one-person server keep their viewers.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { memberAudience } from "../audience.ts";
import type { Viewer } from "../bot-visibility.ts";
import { personKey } from "../person-key.ts";
import type { RequestAuth } from "../request-auth.ts";
import type { SessionRecord } from "../sessions.ts";
import { createCloudTeamHost } from "./cloud-team-host.ts";
import { createVisibilityHost, departmentWalls } from "./visibility-host.ts";

const NOBODY = "p_nobodynobodynobodynob1";

function session(id: string, admin: boolean, email?: string): RequestAuth {
  return { kind: "session", via: "bearer", scopes: admin ? ["admin", "client"] : ["client"],
    session: { id, label: id, scopes: admin ? ["admin", "client"] : ["client"], createdAt: 0, expiresAt: Date.now() + 60_000, ...(email ? { email } : {}) } as SessionRecord };
}

function server(options: { clinic: boolean; team?: boolean; platform?: (auth: RequestAuth) => boolean; walled?: boolean;
  audience?: (viewer: Viewer, botId: string) => boolean; stamp?: () => string; restamped?: () => void; now?: () => number }) {
  const starters = new Map<string, string>();
  const bot = { id: "desk", name: "Desk", threadId: "main", visibility: "everyone", section: "Billing", tasks: [] as Array<{ threadId: string }> };
  const team = options.team ? { id: "team-acme-1", name: "Acme" } : null;
  const perPerson = () => options.team === true || options.clinic;
  const teamHost = createCloudTeamHost({
    team: team as never, dataDir: mkdtempSync(join(tmpdir(), "omb-visibility-host-")), perPerson,
    fallback: team ? "team" : memberAudience(NOBODY),
    store: { groupByThread: () => undefined }, starters, markers: new Set([NOBODY]),
  });
  const store = { bots: [bot], groups: [], bot: (id: string) => (id === bot.id ? bot : undefined), group: () => undefined,
    botByThread: (threadId: string) => (threadId === bot.threadId || bot.tasks.some((task) => task.threadId === threadId) ? bot : undefined),
    groupByThread: () => undefined, patchGroup: () => undefined };
  const host = createVisibilityHost({
    store: () => store as never, routines: () => null, team: options.team === true, perPerson,
    platform: options.platform ?? (() => false),
    audiencesFor: (viewer) => teamHost.audiencesFor(viewer), threadsReferencing: () => [],
    ...(options.stamp ? { stamp: options.stamp } : {}), ...(options.restamped ? { restamped: options.restamped } : {}), ...(options.now ? { now: options.now } : {}),
    // index.ts's own gate: walls only on a clinic server several people sign in to (K34), never on a Team Cloud.
    walls: departmentWalls({ team: options.team === true, clinicShared: () => options.walled === true,
      departmentsOf: (email) => (email === "cy@clinic.example" ? ["Billing"] : []), startedFor: (threadId, person) => starters.get(threadId) === person,
      ...(options.audience ? { audience: options.audience } : {}) }),
  });
  const open = (auth: RequestAuth & { kind: "session" }, threadId: string) => {
    bot.tasks.push({ threadId });
    starters.set(threadId, personKey(auth.session));
    host.forgetVisibility();
  };
  const sees = (auth: RequestAuth, threadId: string) => host.visibleTo(host.viewerFor(auth)).thread(threadId);
  return { host, open, sees, starters };
}

describe("B9: viewers on a clinic server", () => {
  it("a loopback caller has no person, whatever its trust; an admin is every bot with a person; a member without an address is a person", () => {
    const { host } = server({ clinic: true });
    expect(host.viewerFor({ kind: "loopback", scopes: ["admin", "client"] })).toEqual({ kind: "member" });
    expect(host.viewerFor({ kind: "loopback", scopes: ["admin", "client"], trust: "service" })).toEqual({ kind: "member" });
    const boss = session("s-boss", true, "boss@clinic.example");
    expect(host.viewerFor(boss)).toEqual({ kind: "all", email: "boss@clinic.example", person: personKey({ id: "", email: "boss@clinic.example" }) });
    const paired = session("s-phone", false);
    expect(host.viewerFor(paired)).toEqual({ kind: "member", person: personKey({ id: "s-phone" }) });
  });

  it("the platform admin is a viewer with no person", () => {
    const { host } = server({ clinic: true, platform: (auth) => auth.kind === "session" && auth.session.id === "s-platform" });
    expect(host.viewerFor(session("s-platform", false, "support@clinicle.example"))).toEqual({ kind: "member" });
  });

  it("a member without an address sees the conversation they opened (F10); loopback and the platform admin see none", () => {
    const { open, sees } = server({ clinic: true, platform: (auth) => auth.kind === "session" && auth.session.id === "s-platform" });
    const paired = session("s-phone", false) as RequestAuth & { kind: "session" };
    open(paired, "phone-chat");
    expect(sees(paired, "phone-chat")).toBe(true);
    expect(sees({ kind: "loopback", scopes: ["admin", "client"] }, "phone-chat")).toBe(false);
    expect(sees(session("s-platform", false, "support@clinicle.example"), "phone-chat")).toBe(false);
  });

  it("the bot's main chat and a conversation nobody started are nobody's, an admin included", () => {
    const { sees } = server({ clinic: true });
    expect(sees(session("s-boss", true, "boss@clinic.example"), "main")).toBe(false);
    expect(sees(session("s-ada", false, "ada@clinic.example"), "main")).toBe(false);
  });

  it("X1: two paired sessions without an address each see only their own; an admin paired without one sees neither", () => {
    const { host, open, sees } = server({ clinic: true });
    const one = session("s-one", false) as RequestAuth & { kind: "session" };
    const two = session("s-two", false) as RequestAuth & { kind: "session" };
    const admin = session("s-admin", true) as RequestAuth & { kind: "session" };
    open(one, "one-chat");
    open(two, "two-chat");
    open(admin, "admin-chat");
    expect(host.visibleTo(host.viewerFor(one))).not.toBe(host.visibleTo(host.viewerFor(two)));
    expect([sees(one, "one-chat"), sees(one, "two-chat")]).toEqual([true, false]);
    expect([sees(two, "two-chat"), sees(two, "one-chat")]).toEqual([true, false]);
    expect([sees(admin, "one-chat"), sees(admin, "two-chat"), sees(admin, "admin-chat")]).toEqual([false, false, true]);
  });
});

describe("viewers elsewhere stay as they were", () => {
  it("a one-person server: loopback and an admin see everything, a member has no person", () => {
    const { host } = server({ clinic: false });
    expect(host.viewerFor({ kind: "loopback", scopes: ["admin", "client"] })).toEqual({ kind: "all" });
    expect(host.viewerFor(session("s-boss", true, "boss@clinic.example"))).toEqual({ kind: "all" });
    expect(host.viewerFor(session("s-ada", false, "ada@clinic.example"))).toEqual({ kind: "member", email: "ada@clinic.example" });
  });

  it("a Team Cloud: loopback sees everything, an admin and a member carry their address only", () => {
    const { host } = server({ clinic: false, team: true });
    expect(host.viewerFor({ kind: "loopback", scopes: ["admin", "client"] })).toEqual({ kind: "all" });
    expect(host.viewerFor(session("s-boss", true, "boss@acme.example"))).toEqual({ kind: "all", email: "boss@acme.example" });
    expect(host.viewerFor(session("s-ada", false, "ada@acme.example"))).toEqual({ kind: "member", email: "ada@acme.example" });
  });
});

describe("C22: department walls only where several people sign in", () => {
  it("a one-person server and a Team Cloud keep the fast path; on a walled clinic only members meet the walls", () => {
    // A Team Cloud keeps no walls even where its people marker would say several people sign in.
    for (const options of [{ clinic: false }, { clinic: false, team: true, walled: true }]) {
      const { host } = server(options);
      expect(host.visibleTo(host.viewerFor(session("s-ada", false, "ada@clinic.example"))).bot("desk")).toBe(true);
    }
    expect(server({ clinic: false }).host.visibleTo({ kind: "member", email: "ada@clinic.example" }).everything).toBe(true);
    const { host, open, sees } = server({ clinic: true, walled: true });
    const ada = session("s-ada", false, "ada@clinic.example"), cy = session("s-cy", false, "cy@clinic.example"), boss = session("s-boss", true, "boss@clinic.example");
    expect([ada, cy, boss].map((auth) => host.visibleTo(host.viewerFor(auth)).bot("desk"))).toEqual([false, true, true]);
    open(ada as RequestAuth & { kind: "session" }, "ada-work");
    expect([sees(ada, "ada-work"), sees(cy, "ada-work"), sees(boss, "ada-work")], "Ada's own work through the wall, and nobody else's").toEqual([true, false, false]);
  });
});

describe("a published Bot Builder audience on a walled clinic", () => {
  it("hides a bot from a member it leaves out, own work included; admins and other servers are unchanged; a new stamp drops cached sets", () => {
    let admitted = new Set<string>(["cy@clinic.example"]), stamp = "1", restamps = 0;
    const audience = (viewer: Viewer) => admitted.has(viewer.email ?? "");
    let clock = 0;
    const { host, open, sees } = server({ clinic: true, walled: true, audience, stamp: () => stamp, restamped: () => { restamps += 1; }, now: () => clock });
    const cy = session("s-cy", false, "cy@clinic.example"), dan = session("s-dan", false, "dan@clinic.example"), boss = session("s-boss", true, "boss@clinic.example");
    expect([cy, boss].map((auth) => host.visibleTo(host.viewerFor(auth)).bot("desk"))).toEqual([true, true]);
    admitted = new Set();
    expect(host.visibleTo(host.viewerFor(cy)).bot("desk"), "cached until the stamp moves").toBe(true);
    stamp = "2";
    clock += 1_000;
    expect(host.visibleTo(host.viewerFor(cy)).bot("desk")).toBe(false);
    expect(host.visibleTo(host.viewerFor(cy)).level("desk")).toBe("none");
    expect(host.visibleTo(host.viewerFor(boss)).bot("desk")).toBe(true);
    expect(restamps).toBe(1);
    open(dan as RequestAuth & { kind: "session" }, "dan-work");
    expect(sees(dan, "dan-work"), "the own-thread exception never opens a published audience").toBe(false);
    // Off a walled clinic the audience is never asked.
    for (const options of [{ clinic: false }, { clinic: false, team: true, walled: true }]) {
      const other = server({ ...options, audience: () => false }).host;
      expect(other.visibleTo(other.viewerFor(session("s-ada", false, "ada@clinic.example"))).bot("desk")).toBe(true);
    }
  });
});

describe("the visibility stamp stays off the hot path", () => {
  it("is read once a second at most however often visibleTo runs, picks up a change after the window, and at once after recheckStamp", () => {
    let clock = 0, reads = 0, stamp = "1", admitted = true;
    const { host } = server({ clinic: true, walled: true, audience: () => admitted, stamp: () => { reads += 1; return stamp; }, now: () => clock });
    const cy = session("s-cy", false, "cy@clinic.example");
    for (let i = 0; i < 500; i += 1) expect(host.visibleTo(host.viewerFor(cy)).bot("desk")).toBe(true);
    expect(reads).toBe(1);
    admitted = false; stamp = "2"; clock = 999;
    expect(host.visibleTo(host.viewerFor(cy)).bot("desk"), "within the window: the cached set").toBe(true);
    expect(reads).toBe(1);
    clock = 1_000;
    expect(host.visibleTo(host.viewerFor(cy)).bot("desk"), "after the window: the change").toBe(false);
    expect(reads).toBe(2);
    admitted = true; stamp = "3"; clock = 1_001;
    host.recheckStamp();
    expect(host.visibleTo(host.viewerFor(cy)).bot("desk"), "a write's recheck: at once").toBe(true);
    expect(reads).toBe(3);
  });
});
