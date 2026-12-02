// The Access Map and the per-person orchestrator on a real Team Cloud (access-map-fixture.ts): the Owner, an Admin and
// four Users paired with the Admin's signed claims, four document bots over Knowledge Base files, three groups and one
// orchestrator that routes to every bot a person may use. The synthetic Claude CLI answers as the clinic's stand-in
// model (access-map-clinic.ts). A step whose route this server does not serve yet is skipped with the reason;
// OMB_ACCESS_MAP_E2E=all makes that a failure instead.
import { afterAll, beforeAll, describe, expect, it, type TestContext } from "vitest";
import { ACCESS_MAP_APPLY_PATH, ACCESS_MAP_LAYOUT_PATH, ACCESS_MAP_PATH, ACCESS_MAP_PREVIEW_PATH, MY_ORCHESTRATOR_PATH, NEW_TEAM_PREFIX, ORCHESTRATORS_PATH,
  type AccessMapApplyResult, type AccessMapChange, type AccessMapView, type MyOrchestrator } from "../shared/access-map.ts";
import { defaultCapabilityConfig, sqlAgentTemplateAvailable, type AccessTeam, type EffectiveAccess, type PlatformBotSummary } from "../shared/agent-platform.ts";
import { groupManagersPath, managedGroupMembersPath, MANAGED_GROUPS_PATH } from "../shared/group-managers.ts";
import type { KnowledgeAnswer } from "../shared/knowledge-base.ts";

/** V1's orchestrator answer (v1 be/ai/shared/knowledge-base.ts:95). V2 has no orchestrator chat; the steps that ask it skip. */
interface KnowledgeRoutedAnswer {
  copilot: string | null;
  answer: { parts: Array<{ source?: { quote?: string; page?: number; name?: string }; copilot?: { botId: string } }> } & Record<string, unknown>;
  needsContext?: true;
  needsChoice?: { botId: string; name: string }[];
}
import {
  CLINIC_BOTS, CLINIC_GROUPS, CLINIC_ORCHESTRATOR, CLINIC_PEOPLE, CLINIC_QUESTIONS, CLINIC_USERS, OUT_OF_SCOPE_QUESTION, clinicBotsOf,
  type ClinicBotKey, type ClinicGroup, type ClinicGroupKey, type ClinicPerson,
} from "../../../devops/scripts/agent-app/testing/access-map-clinic.ts";
import { launchAccessMapFixture, PLATFORM_PATH, seedClinic, type AccessMapFixture, type SeededClinic } from "../../../devops/scripts/agent-app/testing/access-map-fixture.ts";
import { hostTimeout } from "./testing/host-timeout.ts";

it("lets the organization owner enable SQL Agent drafts for IT administrators", async () => {
  const local = await launchAccessMapFixture();
  const templates = `${PLATFORM_PATH}/builder-templates`;
  const starter = { name: "SQL Agent", description: "Approved reporting views", builderTemplate: "sql-agent", visibility: "everyone" };
  try {
    const original = (await local.ok("olive", "GET", `${PLATFORM_PATH}/overview`)).builderPolicy;
    expect(original).toMatchObject({ canManage: false, canManageTemplates: true });
    expect((await local.as("ada", "POST", "/api/bots", starter)).status).toBe(403);
    expect((await local.as("ada", "PUT", templates, { revision: original.revision, sqlAgentTemplate: true })).status).toBe(403);
    expect((await local.as("olive", "PUT", `${PLATFORM_PATH}/builder-policy`, { revision: original.revision, modes: {} })).status).toBe(403);
    const enabled = await local.ok("olive", "PUT", templates, { revision: original.revision, sqlAgentTemplate: true });
    const adminPolicy = (await local.ok("ada", "GET", `${PLATFORM_PATH}/overview`)).builderPolicy;
    expect(adminPolicy).toMatchObject({ canManageTemplates: false, sqlAgentTemplate: true });
    expect(sqlAgentTemplateAvailable(adminPolicy)).toBe(true);
    expect((await local.as("dana", "POST", "/api/bots", starter)).status).toBe(403);

    const { bot } = await local.ok("ada", "POST", "/api/bots", starter);
    expect(bot.visibility).toBe("admins");
    const path = `${PLATFORM_PATH}/bots/${bot.id}`;
    expect(await local.ok("ada", "GET", path)).toMatchObject({
      botType: "analytics", publishedVersion: null, draft: { status: "draft", config: {
        access: { everyone: false, teams: [], people: [] },
        capabilities: { conversationMemory: { enabled: false }, sqlKnowledge: { enabled: true, mappingSetIds: [] },
          sqlExecution: { enabled: true, connectorId: null, allowedObjects: [], access: "read_only" } },
      } },
    });
    expect((await local.as("ada", "POST", `${path}/publish`, {})).status).toBe(422);
    expect((await local.ok("dana", "GET", "/api/bots?messages=0")).bots).not.toEqual(expect.arrayContaining([expect.objectContaining({ id: bot.id })]));

    await local.ok("olive", "PUT", templates, { revision: enabled.revision, sqlAgentTemplate: false });
    expect((await local.as("ada", "POST", "/api/bots", starter)).status).toBe(403);
    expect(await local.ok("ada", "GET", path)).toMatchObject({ id: bot.id, draftVersion: 1 });
  } finally { await local.close(); }
}, hostTimeout(240_000));

let fixture: AccessMapFixture;
let seeded: SeededClinic;
const groups: Record<string, ClinicGroup> = structuredClone(CLINIC_GROUPS);
const groupIds: Record<string, string> = {};
const wired = { map: false, roster: false, chat: false, documents: false };
const ROUTE_OF: Record<keyof typeof wired, string> = {
  map: `GET ${ACCESS_MAP_PATH} (routes/access-map.ts)`,
  roster: `GET ${MY_ORCHESTRATOR_PATH} (routes/orchestrator-roster.ts)`,
  chat: `${ORCHESTRATORS_PATH}/<bot>/ask (routes/orchestrator-chat.ts)`,
  documents: "governed knowledge spaces over the seeded Knowledge Base documents (V1's Knowledge Base; V2 answers 501)",
};

function needs(context: TestContext, ...features: (keyof typeof wired)[]) {
  const missing = features.filter((feature) => !wired[feature]).map((feature) => ROUTE_OF[feature]);
  if (!missing.length) return;
  const reason = `this server does not serve ${missing.join(" or ")} yet`;
  if (process.env.OMB_ACCESS_MAP_E2E === "all") throw new Error(`${reason}, and OMB_ACCESS_MAP_E2E=all runs every step`);
  context.skip(reason);
}

const as = (who: ClinicPerson, method: string, path: string, body?: unknown) => fixture.as(who, method, path, body);
const nameOf = (key: ClinicBotKey) => CLINIC_BOTS[key].name;
const botKeyOf = (id: string | null | undefined) => (Object.keys(seeded.bots) as ClinicBotKey[]).find((key) => seeded.bots[key] === id) ?? null;
const expectedBots = (who: ClinicPerson) => clinicBotsOf(who, groups).map(nameOf).sort();
const mayInvoke = async (who: ClinicPerson, botId: string) => ((await as(who, "GET", `${PLATFORM_PATH}/me/access/${botId}`)).body as EffectiveAccess).invoke.allowed;
const usable = async (who: ClinicPerson) => {
  const keys: ClinicBotKey[] = [];
  for (const key of Object.keys(seeded.bots) as ClinicBotKey[]) if (await mayInvoke(who, seeded.bots[key])) keys.push(key);
  return keys.map(nameOf).sort();
};
const map = async () => {
  const answer = await as("ada", "GET", ACCESS_MAP_PATH);
  expect(answer.status, JSON.stringify(answer.body)).toBe(200);
  return answer.body as AccessMapView;
};
const apply = (changes: AccessMapChange[], revision: string) => as("ada", "POST", ACCESS_MAP_APPLY_PATH, { revision, changes });
const ask = async (who: ClinicPerson, question: string) => {
  const answer = await as(who, "POST", `${ORCHESTRATORS_PATH}/${seeded.orchestrator}/ask`, { question });
  expect(answer.status, JSON.stringify(answer.body)).toBe(200);
  return answer.body as KnowledgeRoutedAnswer;
};
const answeredBy = (reply: KnowledgeRoutedAnswer) => reply.answer.parts.filter(({ source }) => source).map(({ copilot }) => botKeyOf(copilot?.botId ?? reply.copilot));

/** Members through the map when it is served, else through the platform's team route. */
async function setMembers(group: ClinicGroupKey, members: ClinicPerson[]) {
  const id = groupIds[group]!;
  if (wired.map) {
    const before = groups[group]!.members;
    const changes: AccessMapChange[] = [
      ...members.filter((who) => !before.includes(who)).map((who) => ({ kind: "addMember", teamId: id, email: CLINIC_PEOPLE[who].email }) as const),
      ...before.filter((who) => !members.includes(who)).map((who) => ({ kind: "removeMember", teamId: id, email: CLINIC_PEOPLE[who].email }) as const),
    ];
    const answer = await apply(changes, (await map()).revision);
    expect(answer.status, JSON.stringify(answer.body)).toBe(200);
  } else {
    const answer = await as("ada", "PUT", `${PLATFORM_PATH}/teams/${id}`, { name: groups[group]!.name, members: members.map((who) => CLINIC_PEOPLE[who].email) });
    expect(answer.status, JSON.stringify(answer.body)).toBe(200);
  }
  groups[group]!.members = members;
}

beforeAll(async () => {
  fixture = await launchAccessMapFixture("olive");
  seeded = await seedClinic(fixture.as);
  Object.assign(groupIds, seeded.groups);
  wired.map = typeof (await as("ada", "GET", ACCESS_MAP_PATH)).body?.revision === "string";
  wired.roster = (await as("dana", "GET", MY_ORCHESTRATOR_PATH)).status === 200;
  wired.chat = (await as("dana", "GET", `${ORCHESTRATORS_PATH}/${seeded.orchestrator}/chat`)).status === 200;
  // V2 keeps the uploads in its own Knowledge Base but has no governed knowledge spaces, so the seeded bots answer without
  // documents there: the document checks need both.
  wired.documents = Object.values(seeded.documents).some((list) => list.length > 0) && Object.keys(seeded.spaces).length > 0;
}, hostTimeout(240_000));

afterAll(async () => {
  await fixture?.close();
}, hostTimeout(60_000));

describe("the seeded clinic", () => {
  it("has four published document bots, one orchestrator that routes to every bot a person may use, and three groups", async () => {
    const overview = (await fixture.ok("ada", "GET", `${PLATFORM_PATH}/overview`)) as { bots: PlatformBotSummary[]; teams: AccessTeam[]; spaces: { name: string; documentCount: number }[] };
    const byId = new Map(overview.bots.map((bot) => [bot.id, bot]));
    for (const key of Object.keys(CLINIC_BOTS) as ClinicBotKey[]) {
      expect(byId.get(seeded.bots[key]), key).toMatchObject({ name: nameOf(key), botType: "document", publishedVersion: 1, state: "active" });
    }
    expect(byId.get(seeded.orchestrator)).toMatchObject({ name: CLINIC_ORCHESTRATOR.name, botType: "orchestrator", publishedVersion: 1, state: "active" });
    const published = (await fixture.ok("ada", "GET", `${PLATFORM_PATH}/bots/${seeded.orchestrator}/published`)).published as { config: { capabilities: { delegation: { enabled: boolean; scope?: string } }; access: { teams: string[] } } };
    expect(published.config.capabilities.delegation).toMatchObject({ enabled: true, scope: "accessible" });
    expect(published.config.access.teams.sort()).toEqual(Object.values(seeded.groups).sort());
    expect(overview.teams.map(({ name, members }) => ({ name, members: [...members].sort() })).sort((a, b) => a.name.localeCompare(b.name)))
      .toEqual(Object.values(CLINIC_GROUPS).map(({ name, members }) => ({ name, members: members.map((who) => CLINIC_PEOPLE[who].email).sort() })).sort((a, b) => a.name.localeCompare(b.name)));
    expect(overview.spaces.every(({ documentCount }) => documentCount === 1)).toBe(true);
  });

  it("lets each User use exactly the bots their groups were granted, and open the orchestrator", async () => {
    for (const who of CLINIC_USERS) {
      expect(await usable(who), who).toEqual(expectedBots(who));
      expect(await mayInvoke(who, seeded.orchestrator), who).toBe(true);
    }
    expect(await usable("rami")).toEqual([nameOf("billing"), nameOf("dosage"), nameOf("hygiene")].sort());
  });

  it("answers from a seeded Knowledge Base with the verified quote and its PDF page", async (context) => {
    needs(context, "documents");
    const { childDose } = CLINIC_QUESTIONS;
    const answer = (await fixture.ok("ada", "POST", `/api/bots/${seeded.bots.dosage}/knowledge/ask`, { question: childDose.question })) as KnowledgeAnswer;
    expect(answer.parts).toHaveLength(1);
    expect(answer.parts[0]!.source).toMatchObject({ name: "Dosage guide.pdf", quote: childDose.quote, page: childDose.page });
    expect((answer as KnowledgeAnswer & { evidence?: { status?: string } }).evidence?.status).toBe("FULL");
  });

  it("keeps the bots out of the Users' sidebars: the map grants them through the orchestrator only", async () => {
    for (const who of CLINIC_USERS) {
      const listed = ((await fixture.ok(who, "GET", "/api/bots?messages=0")).bots as { id: string }[]).map(({ id }) => id);
      expect(listed.filter((id) => botKeyOf(id) || id === seeded.orchestrator), who).toEqual([]);
    }
  });
});

describe("the Access Map", () => {
  it("refuses every map and platform admin route to a User, and changes nothing", async () => {
    const before = await fixture.ok("ada", "GET", `${PLATFORM_PATH}/teams`);
    const revision = wired.map ? (await map()).revision : "r";
    for (const who of CLINIC_USERS) {
      for (const [method, path, body] of [
        ["GET", ACCESS_MAP_PATH, undefined],
        ["POST", ACCESS_MAP_APPLY_PATH, { revision, changes: [{ kind: "addMember", teamId: seeded.groups.doctors, email: CLINIC_PEOPLE[who].email }] }],
        ["PUT", ACCESS_MAP_LAYOUT_PATH, { nodes: { everyone: { x: 1, y: 1 } } }],
        ["POST", ACCESS_MAP_PREVIEW_PATH, { person: CLINIC_PEOPLE.rami.email }],
        ["GET", `${PLATFORM_PATH}/overview`, undefined],
        ["GET", `${PLATFORM_PATH}/teams`, undefined],
        ["PUT", `${PLATFORM_PATH}/teams/${seeded.groups.pharmacy}`, { name: "Pharmacy", members: [CLINIC_PEOPLE[who].email] }],
        ["POST", `${PLATFORM_PATH}/bots/${seeded.bots.billing}/publish`, {}],
      ] as const) {
        expect((await as(who, method, path, body)).status, `${who}: ${method} ${path}`).toBe(403);
      }
    }
    expect(await fixture.ok("ada", "GET", `${PLATFORM_PATH}/teams`)).toEqual(before);
  });

  it("shows the admin every bot, group, person and orchestrator as published", async (context) => {
    needs(context, "map");
    const view = await map();
    const bots = new Map(view.bots.map((bot) => [bot.id, bot]));
    for (const key of Object.keys(CLINIC_BOTS) as ClinicBotKey[]) {
      const granted = (Object.keys(CLINIC_GROUPS) as ClinicGroupKey[]).filter((group) => CLINIC_GROUPS[group].bots.includes(key)).map((group) => seeded.groups[group]).sort();
      expect(bots.get(seeded.bots[key]), key).toMatchObject({ name: nameOf(key), botType: "document", state: "active", knowledge: Boolean(seeded.spaces[key]) });
      expect(bots.get(seeded.bots[key])!.access).toMatchObject({ everyone: false, people: [] });
      expect([...bots.get(seeded.bots[key])!.access!.teams].sort(), key).toEqual(granted);
    }
    expect(bots.get(seeded.orchestrator)).toMatchObject({ botType: "orchestrator", delegation: { scope: "accessible" } });
    expect(view.orchestratorOrder).toContain(seeded.orchestrator);
    expect(view.teams.map(({ id }) => id).sort()).toEqual(Object.values(seeded.groups).sort());
    expect(view.people.map(({ email }) => email).sort()).toEqual(Object.values(CLINIC_PEOPLE).map(({ email }) => email).sort());
    expect(view.people.find(({ email }) => email === CLINIC_PEOPLE.ada.email)?.role).toBe("admin");
  });

  it("applies a batch in one go: a new group, its members and a grant; a stale revision or a bad change applies nothing", async (context) => {
    needs(context, "map");
    const { revision } = await map();
    const night = `${NEW_TEAM_PREFIX}night`;
    const batch: AccessMapChange[] = [
      { kind: "createTeam", teamId: night, name: "Night shift", color: "cyan", description: "Overnight cover." },
      { kind: "addMember", teamId: night, email: CLINIC_PEOPLE.lena.email },
      { kind: "addMember", teamId: night, email: CLINIC_PEOPLE.omar.email },
      { kind: "grant", botId: seeded.bots.appointments, target: { kind: "team", id: night } },
    ];
    const broken = await apply([...batch, { kind: "grant", botId: "no-such-bot", target: { kind: "everyone" } }], revision);
    expect(broken.status).toBeGreaterThanOrEqual(400);
    expect((await map()).revision).toBe(revision);
    expect(await mayInvoke("lena", seeded.bots.appointments)).toBe(false);

    const applied = await apply(batch, revision);
    expect(applied.status, JSON.stringify(applied.body)).toBe(200);
    const result = applied.body as AccessMapApplyResult;
    const nightId = result.createdTeams[night]!;
    expect(nightId).toBeTruthy();
    expect(result.published).toEqual([expect.objectContaining({ botId: seeded.bots.appointments, version: 2 })]);
    const created = result.view.teams.find(({ id }) => id === nightId);
    expect(created).toMatchObject({ name: "Night shift", color: "cyan", description: "Overnight cover." });
    expect([...created!.members].sort()).toEqual([CLINIC_PEOPLE.lena.email, CLINIC_PEOPLE.omar.email]);
    expect(result.view.revision).not.toBe(revision);
    groupIds.night = nightId;
    groups.night = { name: "Night shift", color: "cyan", description: "Overnight cover.", members: ["lena", "omar"], bots: ["appointments"] };

    const stale = await apply([{ kind: "addMember", teamId: nightId, email: CLINIC_PEOPLE.dana.email }], revision);
    expect(stale.status).toBe(409);
    expect((stale.body as AccessMapView).revision ?? (stale.body as { view?: AccessMapView }).view?.revision).toBe(result.view.revision);
    for (const who of CLINIC_USERS) expect(await usable(who), who).toEqual(expectedBots(who));
  });
});

describe("each person's orchestrator", () => {
  it("lists exactly the bots each User may use, behind the one orchestrator they get", async (context) => {
    needs(context, "roster");
    for (const who of CLINIC_USERS) {
      const mine = (await fixture.ok(who, "GET", MY_ORCHESTRATOR_PATH)) as MyOrchestrator;
      expect(mine.orchestrator, who).toEqual({ botId: seeded.orchestrator, name: CLINIC_ORCHESTRATOR.name });
      expect(mine.bots.map(({ name }) => name).sort(), who).toEqual(expectedBots(who));
    }
    const ada = (await fixture.ok("ada", "GET", MY_ORCHESTRATOR_PATH)) as MyOrchestrator;
    expect(ada).toEqual({ orchestrator: null, bots: [] });
  });

  it("gives a User in two groups one orchestrator covering both groups' bots", async (context) => {
    needs(context, "roster");
    const mine = (await fixture.ok("rami", "GET", MY_ORCHESTRATOR_PATH)) as MyOrchestrator;
    expect(mine.orchestrator?.botId).toBe(seeded.orchestrator);
    const both = [...new Set([...CLINIC_GROUPS.doctors.bots, ...CLINIC_GROUPS.pharmacy.bots])].map(nameOf).sort();
    expect(mine.bots.map(({ name }) => name).sort()).toEqual(both);
  });

  it("answers a User's question from the bot that covers it, with the verified quote and page", async (context) => {
    needs(context, "chat");
    const { adultDose, handRub, refund } = CLINIC_QUESTIONS;
    const dose = await ask("dana", adultDose.question);
    expect(answeredBy(dose)).toEqual(["dosage"]);
    expect(dose.answer.parts.find(({ source }) => source)?.source).toMatchObject({ quote: adultDose.quote, page: adultDose.page, name: "Dosage guide.pdf" });
    const rub = await ask("dana", handRub.question);
    expect(answeredBy(rub)).toEqual(["hygiene"]);
    expect(rub.answer.parts.find(({ source }) => source)?.source?.quote).toBe(handRub.quote);

    const notHers = await ask("dana", refund.question);
    expect(answeredBy(notHers)).toEqual([]);
    expect(JSON.stringify(notHers)).not.toContain(refund.quote);
    expect(answeredBy(await ask("dana", OUT_OF_SCOPE_QUESTION))).toEqual([]);
  });

  it("drops a bot the moment its group loses the User, mid-session, and gives it back when they return", async (context) => {
    needs(context, "chat");
    const { refund } = CLINIC_QUESTIONS;
    expect(answeredBy(await ask("rami", refund.question))).toEqual(["billing"]);
    await setMembers("pharmacy", ["lena"]);
    try {
      const after = await ask("rami", refund.question);
      expect(answeredBy(after)).toEqual([]);
      expect(JSON.stringify(after)).not.toContain(refund.quote);
      if (wired.roster) expect(((await fixture.ok("rami", "GET", MY_ORCHESTRATOR_PATH)) as MyOrchestrator).bots.map(({ name }) => name).sort()).toEqual(expectedBots("rami"));
    } finally {
      await setMembers("pharmacy", ["rami", "lena"]);
    }
    expect(answeredBy(await ask("rami", refund.question))).toEqual(["billing"]);
  });
});

describe("a group's membership", () => {
  it("takes a bot away from a removed member at once and leaves what another group gives them", async () => {
    await setMembers("pharmacy", ["lena"]);
    try {
      expect(await mayInvoke("rami", seeded.bots.billing)).toBe(false);
      expect(await mayInvoke("rami", seeded.bots.dosage)).toBe(true);
      expect(await usable("rami")).toEqual(expectedBots("rami"));
      if (wired.roster) expect(((await fixture.ok("rami", "GET", MY_ORCHESTRATOR_PATH)) as MyOrchestrator).bots.map(({ name }) => name).sort()).toEqual(expectedBots("rami"));
    } finally {
      await setMembers("pharmacy", ["rami", "lena"]);
    }
    expect(await mayInvoke("rami", seeded.bots.billing)).toBe(true);
  });
});

describe("the platform owner's publishing policy", () => {
  it("distinguishes the verified platform owner, organization admin, and member", async () => {
    const path = `${PLATFORM_PATH}/builder-policy`;
    expect((await as("dana", "GET", path)).status).toBe(403);
    expect((await as("ada", "GET", path)).body).toMatchObject({ canManage: false });
    const change = { revision: 0, modes: { delegation: "hidden", conversationMemory: "review" } };
    expect((await as("ada", "PUT", path, change)).status).toBe(403);
    expect(await as("olive", "PUT", path, change)).toMatchObject({ status: 200, body: { revision: 1, canManage: true } });

    const { bot } = await fixture.ok("ada", "POST", "/api/bots", { name: "Policy test bot" });
    const version = `${PLATFORM_PATH}/bots/${bot.id}`;
    const config = defaultCapabilityConfig("custom");
    await fixture.ok("ada", "PUT", `${version}/draft`, { config });
    expect((await as("ada", "POST", `${version}/publish`, {})).status).toBe(422);
    expect((await as("olive", "POST", `${version}/publish`, {})).status).toBe(200);
    expect((await as("ada", "GET", `${PLATFORM_PATH}/capability-types`)).body.types)
      .not.toEqual(expect.arrayContaining([expect.objectContaining({ key: "delegation" })]));
  });
});

describe("scoped group management", () => {
  it("lets an organization admin appoint a group manager, who only manages that group's roster", async () => {
    const pharmacy = groupIds.pharmacy!;
    const doctors = groupIds.doctors!;
    const lena = CLINIC_PEOPLE.lena.email;
    const dana = CLINIC_PEOPLE.dana.email;

    expect(await as("lena", "GET", MANAGED_GROUPS_PATH)).toMatchObject({ status: 200, body: { rosters: [] } });
    expect((await as("lena", "PUT", groupManagersPath(pharmacy), { email: lena, manager: true })).status).toBe(403);
    expect((await as("ada", "PUT", groupManagersPath(pharmacy), { email: dana, manager: true })).status).toBe(409);
    expect(await as("ada", "PUT", groupManagersPath(pharmacy), { email: lena, manager: true }))
      .toMatchObject({ status: 200, body: { managers: [lena] } });
    expect(await as("lena", "GET", MANAGED_GROUPS_PATH)).toMatchObject({ status: 200, body: { rosters: [{ id: pharmacy, managers: [lena] }] } });
    expect((await as("lena", "PUT", managedGroupMembersPath(doctors), { email: lena, member: true })).status).toBe(404);
    expect((await as("lena", "PUT", managedGroupMembersPath(pharmacy), { email: lena, member: false })).status).toBe(409);
    expect((await as("lena", "GET", ACCESS_MAP_PATH)).status).toBe(403);

    expect(await mayInvoke("dana", seeded.bots.billing)).toBe(false);
    expect((await as("lena", "PUT", managedGroupMembersPath(pharmacy), { email: dana, member: true })).status).toBe(200);
    expect(await mayInvoke("dana", seeded.bots.billing)).toBe(true);
    expect((await as("lena", "PUT", managedGroupMembersPath(pharmacy), { email: dana, member: false })).status).toBe(200);
    expect(await mayInvoke("dana", seeded.bots.billing)).toBe(false);
    await setMembers("pharmacy", ["rami"]);
    expect((await as("lena", "PUT", managedGroupMembersPath(pharmacy), { email: dana, member: true })).status).toBe(404);
    await setMembers("pharmacy", ["rami", "lena"]);
    expect(await as("lena", "GET", MANAGED_GROUPS_PATH)).toMatchObject({ status: 200, body: { rosters: [] } });
  });
});
