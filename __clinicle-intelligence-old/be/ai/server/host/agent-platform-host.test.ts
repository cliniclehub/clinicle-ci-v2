import { mkdtempSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { defaultCapabilityConfig } from "../../shared/agent-platform.ts";
import { createKnowledgeStore } from "../knowledge-base/store.ts";
import { personKey } from "../person-key.ts";
import type { RequestAuth } from "../request-auth.ts";
import { createTeamPeople } from "../team-people.ts";
import { createAgentPlatformHost, followLeavers, peopleDirectory, type AgentPlatformHostDeps, type DirectorySources } from "./agent-platform-host.ts";

const NAMES: Record<string, string> = { "dana@clinic.test": "Dana Haddad", "omar@clinic.test": "Omar Saleh", "lina@clinic.test": "Lina Awad" };
const personName = (email: string) => NAMES[email];

const selfHosted = (overrides: Partial<DirectorySources> = {}): DirectorySources => ({
  teamPeople: () => null,
  signIn: () => ({ admins: [], members: [] }),
  passwordAccounts: () => [],
  sessions: () => [],
  personName,
  ...overrides,
});

function hostFixture(sources: DirectorySources, extra: Pick<AgentPlatformHostDeps, "leftTeam" | "platformOwnerEmail"> = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), "agent-platform-host-"));
  const deps: AgentPlatformHostDeps = {
    ...sources,
    ...extra,
    dataDir,
    bots: () => [],
    bot: () => null,
    knowledge: createKnowledgeStore(dataDir),
    vault: { saveSecret: () => { throw new Error("no secrets in this test"); }, secret: () => null, removeSecret: () => false },
    shared: () => true,
    provenPerson: () => null,
    messagesFor: () => [],
  };
  const host = createAgentPlatformHost(deps);
  const owner: RequestAuth = { kind: "loopback", scopes: ["admin", "client"] };
  async function request(method: string, path: string, body?: unknown) {
    let status = 0;
    let answer: unknown;
    const res = { setHeader() {} } as unknown as ServerResponse;
    await host.routes({
      req: {} as IncomingMessage, res, url: new URL(`http://127.0.0.1${path}`), path, method, auth: owner,
      json: ((_res: ServerResponse, code: number, value: unknown) => { status = code; answer = value; }) as never,
      readBody: (async () => body) as never,
    });
    return { status, answer: answer as Record<string, unknown> };
  }
  return { dataDir, host, request };
}

it("recognizes the configured platform owner only on a verified administrative session or trusted owner loopback", () => {
  const { host } = hostFixture(selfHosted(), { platformOwnerEmail: "Owner@Clinic.test" });
  const scopes = ["admin", "client"] as const;
  const session = {
    id: "owner-session", tokenHash: "x".repeat(64), label: "Owner", scopes: [...scopes],
    email: "owner@clinic.test", createdAt: 0, lastSeenAt: 0, expiresAt: 1000,
  };
  const auth: RequestAuth = { kind: "session", via: "cookie", scopes, session };
  expect(host.principalOf(auth).platformOwner).toBeUndefined();
  const verified: RequestAuth = { ...auth, session: { ...session, membershipAuthority: "team" } };
  expect(host.principalOf(verified).platformOwner).toBe(true);
  expect(host.principalOf({ ...verified, scopes: ["client"] }).platformOwner).toBeUndefined();
  expect(host.principalOf({ ...verified, session: { ...verified.session, email: "other@clinic.test", teamRole: "owner" } }).platformOwner).toBeUndefined();
  expect(host.principalOf({ ...verified, session: { ...verified.session, token: true } }).platformOwner).toBeUndefined();
  expect(host.principalOf({ kind: "loopback", trust: "service", scopes: ["client"] }).platformOwner).toBeUndefined();
  expect(host.principalOf({ kind: "loopback", scopes }).platformOwner).toBe(true);
  host.platform.close();
});

describe("people directory on a Team Cloud", () => {
  const roster: ReturnType<DirectorySources["teamPeople"]> = [
    { email: "omar@clinic.test", role: "admin" },
    { email: "Dana@Clinic.test", role: "owner" },
    { email: "zoe@clinic.test", role: "member" },
    { email: "lina@clinic.test", role: "member" },
    { email: "gone@clinic.test", role: "member", leftAt: 1 },
  ];

  it("lists the roster with each person's name and role, sorted by name, without the people who left", () => {
    const directory = peopleDirectory(selfHosted({
      teamPeople: () => roster,
      signIn: () => ({ admins: ["listed@clinic.test"], members: [] }),
      sessions: () => [{ email: "visitor@clinic.test", scopes: ["admin"] }],
      passwordAccounts: () => [{ username: "pat@clinic.test", scopes: ["admin"] }],
    }));
    expect(directory).toEqual({
      team: true,
      people: [
        { email: "dana@clinic.test", name: "Dana Haddad", role: "owner" },
        { email: "lina@clinic.test", name: "Lina Awad", role: "member" },
        { email: "omar@clinic.test", name: "Omar Saleh", role: "admin" },
        { email: "zoe@clinic.test", name: "zoe@clinic.test", role: "member" },
      ],
    });
  });

  it("gives the map the same people", () => {
    const sources = selfHosted({ teamPeople: () => roster });
    expect(hostFixture(sources).host.mapPeople()).toEqual(peopleDirectory(sources).people);
  });
});

describe("people directory on a self-hosted server", () => {
  it("lists exact allow-list addresses, password accounts named by an address and people seen in sessions", () => {
    const directory = peopleDirectory(selfHosted({
      signIn: () => ({ admins: ["omar@clinic.test", "@clinic.test"], members: ["Dana@clinic.test", "*", "omar@clinic.test"] }),
      passwordAccounts: () => [
        { username: "frontdesk", scopes: ["client"] },
        { username: "zoe@clinic.test", scopes: ["client"] },
        { username: "dana@clinic.test", scopes: ["admin", "client"] },
      ],
      sessions: () => [{ scopes: ["admin"] }, { email: " LINA@clinic.test ", scopes: ["client"] }, { email: "zoe@clinic.test", scopes: ["client"] }],
    }));
    expect(directory).toEqual({
      team: false,
      people: [
        { email: "dana@clinic.test", name: "Dana Haddad", role: "admin" },
        { email: "lina@clinic.test", name: "Lina Awad", role: "member" },
        { email: "omar@clinic.test", name: "Omar Saleh", role: "admin" },
        { email: "zoe@clinic.test", name: "zoe@clinic.test", role: "member" },
      ],
    });
  });

  it("gives the map only people with an address, never this computer's owner", () => {
    const { host } = hostFixture(selfHosted({ signIn: () => ({ admins: ["omar@clinic.test"], members: ["dana@clinic.test"] }) }));
    expect(host.mapPeople()).toEqual([
      { email: "dana@clinic.test", name: "Dana Haddad", role: "member" },
      { email: "omar@clinic.test", name: "Omar Saleh", role: "admin" },
    ]);
  });
});

describe("the platform's people and teams routes", () => {
  it("keep the PlatformPerson shape, with names and admin from the role", async () => {
    const selfHostedPeople = await hostFixture(selfHosted({ signIn: () => ({ admins: ["omar@clinic.test"], members: ["dana@clinic.test"] }) }))
      .request("GET", "/api/agent-platform/people");
    expect(selfHostedPeople.answer.people).toEqual([
      { key: "owner", email: null, name: "This computer's owner", admin: true },
      { key: personKey({ id: "", email: "dana@clinic.test" }), email: "dana@clinic.test", name: "Dana Haddad", admin: false },
      { key: personKey({ id: "", email: "omar@clinic.test" }), email: "omar@clinic.test", name: "Omar Saleh", admin: true },
    ]);
    const teamPeople = await hostFixture(selfHosted({ teamPeople: () => [{ email: "dana@clinic.test", role: "owner" }, { email: "lina@clinic.test", role: "member" }] }))
      .request("GET", "/api/agent-platform/people");
    expect(teamPeople.answer.people).toEqual([
      { key: personKey({ id: "", email: "dana@clinic.test" }), email: "dana@clinic.test", name: "Dana Haddad", admin: true },
      { key: personKey({ id: "", email: "lina@clinic.test" }), email: "lina@clinic.test", name: "Lina Awad", admin: false },
    ]);
  });

  it("save a team's colour and description and answer 409 to a name already taken", async () => {
    const { request } = hostFixture(selfHosted());
    const created = await request("POST", "/api/agent-platform/teams", { name: "Pharmacy", members: [], color: "purple", description: "Dispensing" });
    expect(created).toMatchObject({ status: 200, answer: { name: "Pharmacy", color: "purple", description: "Dispensing" } });
    expect(await request("POST", "/api/agent-platform/teams", { name: "PHARMACY", members: [] })).toEqual({ status: 409, answer: { error: "There is already a team called Pharmacy." } });
    expect((await request("POST", "/api/agent-platform/teams", { name: "Lab", members: [], color: "magenta" })).status).toBe(400);
  });
});

describe("people who leave a Team Cloud", () => {
  it("are dropped from every group when the roster says they left, and those who left earlier when it starts", () => {
    const { dataDir, host } = hostFixture(selfHosted({ teamPeople: () => [] }));
    const teams = host.platform.teams;
    const admin = { workspaceId: host.platform.workspaceId, kind: "person" as const, id: "p_admin", email: "admin@clinic.test", admin: true };
    const pharmacy = teams.save({ name: "Pharmacy", members: ["dana@clinic.test", "lina@clinic.test", "early@clinic.test"] }, admin);
    const lab = teams.save({ name: "Lab", members: ["dana@clinic.test"] }, admin);

    const roster = createTeamPeople(dataDir);
    for (const email of ["dana@clinic.test", "lina@clinic.test", "early@clinic.test"]) roster.seen(email, "member");
    roster.left("early@clinic.test");

    const stop = followLeavers(roster, host.personLeft);
    expect(teams.get(pharmacy.id)?.members).toEqual(["dana@clinic.test", "lina@clinic.test"]);

    roster.left("Dana@clinic.test");
    expect(teams.get(pharmacy.id)?.members).toEqual(["lina@clinic.test"]);
    expect(teams.get(lab.id)?.members).toEqual([]);
    expect(host.platform.audit.list({ action: "team.member.remove" }).map(({ actor, targetId, detail }) => ({ actor, targetId, member: detail.member })).reverse()).toEqual([
      { actor: "system:member-left", targetId: pharmacy.id, member: "early@clinic.test" },
      { actor: "system:member-left", targetId: lab.id, member: "dana@clinic.test" },
      { actor: "system:member-left", targetId: pharmacy.id, member: "dana@clinic.test" },
    ]);

    roster.seen("lina@clinic.test", "admin");
    expect(teams.get(pharmacy.id)?.members).toEqual(["lina@clinic.test"]);
    stop();
    roster.left("lina@clinic.test");
    expect(teams.get(pharmacy.id)?.members).toEqual(["lina@clinic.test"]);
  });

  it("cannot be put back in a group by a stale edit or added again", () => {
    const dataDir = mkdtempSync(join(tmpdir(), "team-roster-"));
    const roster = createTeamPeople(dataDir);
    const { host } = hostFixture(selfHosted({ teamPeople: () => roster.list() }), { leftTeam: (email) => roster.gone(email) });
    const teams = host.platform.teams;
    const admin = { workspaceId: host.platform.workspaceId, kind: "person" as const, id: "p_admin", email: "admin@clinic.test", admin: true };
    for (const email of ["dana@clinic.test", "lina@clinic.test"]) roster.seen(email, "member");
    const pharmacy = teams.save({ name: "Pharmacy", members: ["dana@clinic.test", "lina@clinic.test"] }, admin);
    followLeavers(roster, host.personLeft);

    roster.left("dana@clinic.test");
    const staleForm = { name: "Pharmacy", members: ["dana@clinic.test", "lina@clinic.test"], color: "teal" };
    expect(teams.save(staleForm, admin, pharmacy.id).members).toEqual(["lina@clinic.test"]);
    expect(() => teams.addMember(pharmacy.id, "dana@clinic.test", admin)).toThrow("has left the team");

    roster.seen("dana@clinic.test", "member");
    expect(teams.addMember(pharmacy.id, "dana@clinic.test", admin).members).toEqual(["lina@clinic.test", "dana@clinic.test"]);
  });

  it("does nothing off a team", () => {
    const left: string[] = [];
    followLeavers(null, (email) => left.push(email))();
    expect(left).toEqual([]);
  });
});

describe("a clinic role's grant reaches a person's own turns, never a room's (SPEC-P34 S34-1, P4 §4 test 37)", () => {
  const ANA = personKey({ id: "", email: "ana@clinic.test" });

  function roleFixture(more: Partial<Parameters<typeof createAgentPlatformHost>[0]> = {}) {
    const dataDir = mkdtempSync(join(tmpdir(), "agent-platform-host-"));
    const secrets = new Map<string, string>();
    const bots = [{ id: "reporter", name: "Reporter", description: "" }, { id: "open", name: "Open", description: "" }];
    const asked: string[] = [];
    const host = createAgentPlatformHost({
      ...selfHosted({ sessions: () => [{ email: "ana@clinic.test", scopes: ["client"] }] }), dataDir, bots: () => bots, bot: (id) => bots.find((bot) => bot.id === id) ?? null, knowledge: createKnowledgeStore(dataDir),
      vault: { saveSecret: ({ value }) => { const id = `v${secrets.size}`; secrets.set(id, value); return { id } as never; }, secret: (id) => ({ value: secrets.get(id)! }) as never, removeSecret: () => true },
      shared: () => true, provenPerson: () => ANA, messagesFor: () => [],
      room: (threadId) => threadId === "room-thread",
      granted: (principal, kind, id) => { asked.push(`${principal.id} ${kind} ${id}`); return principal.email === "ana@clinic.test"; },
      ...more,
    });
    const admin = { workspaceId: host.platform.workspaceId, kind: "owner", id: "owner", email: null, admin: true } as const;
    const connector = host.platform.sql.saveConnector({ name: "Finance", host: "sql.clinic.test", database: "Finance", username: "reader", password: "made-up-pass" }, admin);
    const set = (name: string, everyone: boolean) => host.platform.sql.approveMappingSet(host.platform.sql.saveMappingSet({
      connectorId: connector.id, name, audience: { everyone, teams: [], people: [] },
      definition: { domain: "Finance", objects: [{ name: `dbo.vw_${name}`, description: name, columns: [{ name: "Amount", description: "" }] }], definitions: [], templates: [] },
    }, admin).id, admin, "made up").id;
    const income = set("Income", false), open = set("Open", true);
    for (const [botId, mappingSetId] of [["reporter", income], ["open", open]] as const) {
      const config = defaultCapabilityConfig("analytics");
      config.access.everyone = true;
      config.capabilities.sqlKnowledge.mappingSetIds = [mappingSetId];
      Object.assign(config.capabilities.sqlExecution, { connectorId: connector.id, mappingSetIds: [mappingSetId], allowedObjects: [`dbo.vw_${botId === "reporter" ? "Income" : "Open"}`] });
      host.platform.registry.saveDraft(botId, config, admin);
      host.platform.registry.publish(botId, admin);
    }
    return { host, asked, income, open, admin };
  }

  it("marks a room turn's principal, which a role grant never reaches; the audience still does, and a person's own turn reads the role's", () => {
    const { host, asked, income } = roleFixture();
    const own = host.turnPrincipal({ botId: "reporter", threadId: "ana-thread", generation: "g1" });
    const room = host.turnPrincipal({ botId: "reporter", threadId: "room-thread", generation: "g2" });
    expect([own.room, room.room, room.id]).toEqual([undefined, true, ANA]);
    expect(host.platform.authorizer.grantsFor(own, "reporter")?.sql?.mappingSetIds).toEqual([income]);
    expect(host.platform.authorizer.simulate(room, "reporter").mappingSets.map(({ decision }) => decision))
      .toEqual([{ allowed: false, reason: "This person is not granted this mapping set." }]);
    expect(host.platform.authorizer.grantsFor(room, "open")?.sql).not.toBeNull();
    expect(asked.every((line) => line.startsWith(`${ANA} mapping-set ${income}`))).toBe(true);
  });

  it("names the asker whose turn reads a mapping set only through a role, never for its audience's or a room's (S34-1 item 2)", () => {
    const { host, income, open } = roleFixture();
    const turn = (botId: string, threadId = "ana-thread") => ({ botId, threadId, generation: "g1" });
    expect(host.roleData(turn("reporter"))).toBe(ANA);
    expect(host.roleData(turn("reporter"), [income])).toBe(ANA);
    expect(host.roleData(turn("open"))).toBeNull();
    expect(host.roleData(turn("reporter"), [open])).toBeNull();
    expect(host.roleData(turn("reporter", "room-thread"))).toBeNull();
  });

  it("names the asker whose turn reads a view shown by department or clinic role, whatever its audience; never a room's (S34-1 item 2, test 36)", () => {
    const { host, open, admin } = roleFixture();
    const turn = (threadId = "ana-thread") => ({ botId: "open", threadId, generation: "g1" });
    const set = host.platform.sql.mappingSet(open)!;
    const fenced = host.platform.sql.saveMappingSet({ connectorId: set.connectorId, name: set.name, audience: set.audience, definition: { ...set.definition,
      objects: set.definition.objects.map((object) => ({ ...object, rowFilter: { column: "ClinicCode", source: "department" as const, values: { Finance: ["C-1"] }, allRows: [] } })) } }, admin, open);
    expect(host.roleData(turn()), "the draft is not what a turn reads").toBeNull();
    host.platform.sql.approveMappingSet(fenced.id, admin, "made up");
    expect(host.roleData(turn())).toBe(ANA);
    expect(host.roleData(turn(), [open])).toBe(ANA);
    expect(host.roleData(turn("room-thread"))).toBeNull();
  });

  it("says which registered API tool calls the conversation rule asks about, and for whom (S34-1 items 2 and 3, test 36)", () => {
    const held = new Set(["tool_pay"]);
    const { host } = roleFixture({ apiToolRegistered: (id) => id === "tool_pay" || id === "tool_refund", denied: (_principal, kind, id) => kind === "api-tool" && !held.has(id) });
    const turn = (threadId = "ana-thread") => ({ botId: "open", threadId, generation: "g1" });
    expect(host.apiToolCall(turn(), "tool_pay")).toEqual({ asker: ANA });
    expect(host.apiToolCall(turn(), "tool_refund"), "registered, not theirs: asked, marking no one").toEqual({ asker: null });
    expect(host.apiToolCall(turn("room-thread"), "tool_pay")).toEqual({ asker: null });
    expect(host.apiToolCall(turn(), "tool_followup"), "not registered: today's rule").toBeNull();
    expect(roleFixture().host.apiToolCall(turn(), "tool_pay"), "no registry: today's rule").toBeNull();
  });

  it("S34-3: tells the guard rails which mapping sets are on a finance or restricted connection", () => {
    const { host, income, admin } = roleFixture();
    const ledger = host.platform.sql.saveConnector({ name: "Ledger", host: "sql.clinic.test", database: "Ledger", username: "reader", password: "made-up-pass", tier: "finance" }, admin);
    const draft = host.platform.sql.saveMappingSet({ connectorId: ledger.id, name: "Ledger", audience: { everyone: true, teams: [], people: [] },
      definition: { domain: "Finance", objects: [{ name: "dbo.vw_Ledger", description: "", columns: [{ name: "Amount", description: "" }] }], definitions: [], templates: [] } }, admin);
    expect([host.lockedMappingSet(draft.id), host.lockedMappingSet(income), host.lockedMappingSet("ms_none")]).toEqual([true, false, false]);
  });
});
