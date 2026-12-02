// A department's people on a real Team Cloud (docs/agent-app/teams.md): Acme's Owner (Olive), an Admin (Ada) and three
// members (Bob, Cara, Dan), each paired with the Admin's signed claim. An admin sets the Sales department's people and
// manager; the manager's own client session reaches the routes and changes only who is in it; a member reaches nothing;
// a rename keeps the people with their department.
import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, expect, it } from "vitest";
import { launchCloudSendFixture, type CloudSendFixture, type CloudTeamFixture } from "../../../devops/scripts/agent-app/testing/cloud-send-fixture.ts";
import { teamPeoplePath, TEAM_ROLES_PATH, type TeamRolesListing } from "../shared/team-roles.ts";
import { hostTimeout } from "./testing/host-timeout.ts";

const OLIVE = { email: "olive@acme.test", role: "owner" as const };
const ADA = { email: "ada@acme.test", role: "admin" as const };
const BOB = { email: "bob@acme.test", role: "member" as const };
const CARA = { email: "cara@acme.test", role: "member" as const };
const DAN = { email: "dan@acme.test", role: "member" as const };

let fx: CloudSendFixture, team: CloudTeamFixture;
const token: Record<string, string> = {};
const as = (who: string, method: string, path: string, body?: unknown) => team.as(token[who]!, method, path, body);

beforeAll(async () => {
  fx = await launchCloudSendFixture({ onePasswordToken: `ops_fake-team-${randomBytes(8).toString("hex")}`, team: { id: "team-acme-1", name: "Acme" } });
  team = fx.team!;
  for (const [who, member] of Object.entries({ olive: OLIVE, ada: ADA, bob: BOB, cara: CARA, dan: DAN })) {
    const paired = await team.pair(member);
    expect(paired.status, JSON.stringify(paired.body)).toBe(200);
    token[who] = paired.token!;
  }
  const created = await as("olive", "POST", "/api/bots", { name: "Ledger", section: "Sales" });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
}, hostTimeout(120_000));

afterAll(async () => {
  await fx?.close();
});

it("lets an admin set a department's people, its manager change who is in it, and nobody else near it", async () => {
  const listed = await as("ada", "GET", TEAM_ROLES_PATH);
  expect(listed.status, JSON.stringify(listed.body)).toBe(200);
  const body = listed.body as TeamRolesListing;
  expect(body.admin).toBe(true);
  expect(body.teams.map((entry) => entry.department), "General is not a team").toEqual(["Sales"]);
  expect(body.people.map((person) => person.email)).toEqual(expect.arrayContaining([ADA.email, BOB.email, CARA.email, DAN.email, OLIVE.email]));

  expect((await as("bob", "GET", TEAM_ROLES_PATH)).status, "a member").toBe(403);
  expect((await as("bob", "PUT", teamPeoplePath("Sales"), { members: [BOB.email] })).status, "a member").toBe(403);
  expect((await as("ada", "PUT", teamPeoplePath("Sales"), { members: ["eve@else.test"] })).status, "someone not on the team").toBe(400);

  const set = await as("ada", "PUT", teamPeoplePath("Sales"), { members: [BOB.email], managers: [CARA.email], access: "view" });
  expect(set.status, JSON.stringify(set.body)).toBe(200);
  expect(set.body.team).toEqual({ department: "Sales", members: [BOB.email, CARA.email], managers: [CARA.email], access: "view" });

  // Cara's session has only the client scope: these answers come from the handler, past CLIENT_ALLOW.
  const mine = await as("cara", "GET", TEAM_ROLES_PATH);
  expect(mine.status, JSON.stringify(mine.body)).toBe(200);
  expect((mine.body as TeamRolesListing).teams.map((entry) => entry.department)).toEqual(["Sales"]);
  const changed = await as("cara", "PUT", teamPeoplePath("Sales"), { members: [BOB.email, DAN.email] });
  expect(changed.status, JSON.stringify(changed.body)).toBe(200);
  expect(changed.body.team.members).toEqual([BOB.email, CARA.email, DAN.email]);
  expect((await as("cara", "PUT", teamPeoplePath("Sales"), { access: "edit" })).status, "access stays an admin's").toBe(403);
  expect((await as("cara", "PUT", teamPeoplePath(""), { members: [CARA.email] })).status, "General, which is not a team").toBe(404);
  expect((await as("cara", "PUT", teamPeoplePath("Nowhere"), { members: [CARA.email] })).status).toBe(404);

  const renamed = await as("ada", "PATCH", "/api/sidebar-sections?section=Sales", { name: "Revenue" });
  expect(renamed.status, JSON.stringify(renamed.body)).toBe(200);
  const after = (await as("cara", "GET", TEAM_ROLES_PATH)).body as TeamRolesListing;
  expect(after.teams).toEqual([{ department: "Revenue", members: [BOB.email, CARA.email, DAN.email], managers: [CARA.email], access: "view" }]);
}, hostTimeout(60_000));

it("shares a department's bots with its people at its level, and takes them back when someone or the bot leaves", async () => {
  type Listed = { id: string; name: string; yourAccess?: string };
  const sees = async (who: string, name: string) => {
    const listed = await as(who, "GET", "/api/bots?messages=0");
    expect(listed.status, JSON.stringify(listed.body)).toBe(200);
    return (listed.body.bots as Listed[]).find((bot) => bot.name === name)?.yourAccess ?? "none";
  };
  // From the test above: Revenue (once Sales) holds Ledger, with Bob and Dan, and Cara managing it, at "view".
  expect([await sees("bob", "Ledger"), await sees("cara", "Ledger"), await sees("dan", "Ledger")]).toEqual(["view", "chat", "view"]);
  const desk = await as("olive", "POST", "/api/bots", { name: "Desk" });
  expect(desk.status, JSON.stringify(desk.body)).toBe(201);
  expect(await sees("bob", "Desk"), "a bot in General stays its owner's").toBe("none");

  expect((await as("cara", "PUT", teamPeoplePath("Revenue"), { members: [BOB.email] })).status).toBe(200);
  expect(await sees("dan", "Ledger"), "Dan left the department").toBe("none");
  expect((await as("ada", "PUT", teamPeoplePath("Revenue"), { access: "edit" })).status).toBe(200);
  expect(await sees("bob", "Ledger")).toBe("edit");

  const ledger = ((await as("ada", "GET", "/api/bots?messages=0")).body.bots as Listed[]).find((bot) => bot.name === "Ledger")!;
  expect((await as("ada", "POST", "/api/sidebar-sections", { name: "", botIds: [ledger.id] })).status).toBe(200);
  expect(await sees("bob", "Ledger"), "Ledger left the department").toBe("none");
  expect((await as("ada", "POST", "/api/sidebar-sections", { name: "Revenue", botIds: [ledger.id] })).status).toBe(200);
  expect(await sees("bob", "Ledger")).toBe("edit");
}, hostTimeout(60_000));

it("lets a department's manager look after its bots' Knowledge Bases, and nobody else below an admin", async () => {
  type Listed = { id: string; name: string };
  const ledger = ((await as("ada", "GET", "/api/bots?messages=0")).body.bots as Listed[]).find((bot) => bot.name === "Ledger")!;
  const path = `/api/bots/${ledger.id}/knowledge`;
  // Revenue: Bob, and Cara managing it, at "view" (a manager gets at least chat).
  expect((await as("ada", "PUT", teamPeoplePath("Revenue"), { access: "view" })).status).toBe(200);

  const added = await as("cara", "POST", path, { name: "Refunds.md", text: "Refunds are paid within 14 days." });
  expect(added.status, JSON.stringify(added.body)).toBe(200);
  expect(added.body).toMatchObject({ canEdit: true, canSwitch: true, enabled: true });
  const [refunds] = added.body.documents as Array<{ id: string }>;
  expect((await as("cara", "PATCH", `${path}/${refunds!.id}`, { name: "Refund policy.md" })).status).toBe(200);
  expect((await as("cara", "PUT", `${path}/enabled`, { enabled: false })).body.enabled).toBe(false);
  const overview = await as("cara", "GET", "/api/knowledge-bases");
  expect(overview.status, JSON.stringify(overview.body)).toBe(200);
  expect((overview.body.knowledgeBases as Array<{ name: string }>).map(({ name }) => name), "only her department's bots").toEqual(["Ledger"]);

  expect((await as("bob", "POST", path, { name: "Other.md", text: "Other." })).status, "a member who can view").toBe(403);
  expect((await as("bob", "PUT", `${path}/enabled`, { enabled: true })).status).toBe(403);
  expect((await as("bob", "GET", "/api/knowledge-bases")).body.knowledgeBases).toEqual([]);
  expect([403, 404]).toContain((await as("dan", "GET", path)).status);
  expect((await as("ada", "PUT", `${path}/enabled`, { enabled: true })).body.enabled, "an admin").toBe(true);
}, hostTimeout(60_000));
