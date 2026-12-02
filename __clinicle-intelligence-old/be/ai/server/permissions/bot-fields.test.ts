// T5, body narrowing (SPEC §A-3.3 bots rows, §B-3.7 item 3, §D-3.4 step 5b): on a clinic person session the bot routes'
// field sets follow the person's permissions. A bot's fields beyond HEAD_BOT_FIELDS need bot-tools.edit, also on the
// admin path (an elevated scope); a head makes bots only where they hold bots.create; a SQL Agent draft needs
// data-sources.create. Every other credential keeps today's rules (legacy), which the route suites pin.
import { rmSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { beforeEach, describe, expect, it } from "vitest";

import type { WireBot } from "../../shared/wire.ts";
import { DATA_DIR, type AppConfig } from "../config.ts";
import type { ModelSelection } from "../contracts.ts";
import { closeMessageDb } from "../message-db.ts";
import type { Allows, RequestAuth } from "../request-auth.ts";
import { createBotPatchRoutes, type BotPatchRouteDeps } from "../routes/bot-patch.ts";
import { createBotCreateRoutes, type BotCreateRouteDeps } from "../routes/bots-create.ts";
import type { RouteContext } from "../routes/table.ts";
import { ensureSections } from "../section-context.ts";
import { Store, type BotRecord } from "../store.ts";
import type { PermissionKey } from "./catalog.ts";

const sonnet: ModelSelection = { instanceId: "claude", model: "claude-sonnet-5" };
const DENIED = { error: "Your permissions don't include this. An admin can change them in People.", errorKey: "serverError.access.denied", code: "permission_denied" };

beforeEach(() => {
  closeMessageDb();
  rmSync(DATA_DIR, { recursive: true, force: true });
});

/** A clinic person session the gate let through with `scopes`, whose permissions lack `lacking`; `asked` logs each check. */
function person(scopes: Array<"admin" | "client">, lacking: PermissionKey[], asked: unknown[] = []): RequestAuth {
  const allows: Allows = (_auth, key, item) => {
    asked.push([key, item]);
    return !lacking.includes(key);
  };
  return { kind: "session", via: "cookie", scopes, allows,
    session: { id: "s-person", email: "head@clinic.example", userId: "person:u_aaaaaaaaaaaaaaaa", label: "Browser", scopes, createdAt: 0, lastSeenAt: 0, expiresAt: Number.MAX_SAFE_INTEGER, tokenHash: "x" } } as RequestAuth;
}

function reply<T extends { status: number; body: any }>(sent: T[]): T {
  expect(sent).toHaveLength(1);
  return sent[0]!;
}

async function patch(store: Store, botId: string, body: Record<string, unknown>, auth: RequestAuth) {
  const handler = createBotPatchRoutes({
    store, cfg: {} as AppConfig, requestedTaskBot: () => null, activeVpsThreads: new Set(), wireBot: (record: BotRecord) => record as unknown as WireBot,
    broadcast: () => {}, audienceChanged: () => {}, assertTeamComputerChangeIdle: () => {}, routines: () => null, levelOf: () => "chat",
    mainThreadTasks: () => [], headsBot: () => false, headDepartments: () => [],
  } as unknown as BotPatchRouteDeps);
  const sent: Array<{ status: number; body: any }> = [];
  await handler({
    req: { headers: {} } as IncomingMessage, res: {} as ServerResponse, url: new URL(`http://localhost/api/bots/${botId}`), path: `/api/bots/${botId}`, method: "PATCH", auth,
    json: ((_res: ServerResponse, status: number, response: unknown) => { sent.push({ status, body: response }); }) as RouteContext["json"],
    readBody: (async () => body) as RouteContext["readBody"],
  });
  return reply(sent);
}

async function create(store: Store, body: Record<string, unknown>, auth: RequestAuth, extra: Partial<BotCreateRouteDeps> = {}) {
  const handler = createBotCreateRoutes({
    store, cfg: {} as AppConfig, presetStore: { resolve: () => null }, orgInstallStatuses: () => new Map(), hostedWorkspace: false, hostedFullAccessRefusal: "",
    desktopManaged: false, maxWorkspaceBots: 100, paused: () => false, cloudOwnerKey: null, hostedModels: null, cloudRoutineAuthors: null, routines: () => null,
    storedAvatarExists: () => false, defaultSelection: async () => sonnet, checkedModelSelection: () => ({ ok: true, selection: sonnet }),
    cloudOwnerSession: () => false, wireBot: (bot: BotRecord) => bot as unknown as WireBot, ...extra,
  } as unknown as BotCreateRouteDeps);
  const sent: Array<{ status: number; body: any }> = [];
  await handler({
    req: { headers: {} } as IncomingMessage, res: {} as ServerResponse, url: new URL("http://localhost/api/bots"), path: "/api/bots", method: "POST", auth,
    json: ((_res: ServerResponse, status: number, response: unknown) => { sent.push({ status, body: response }); }) as RouteContext["json"],
    readBody: (async () => body) as RouteContext["readBody"],
  });
  return reply(sent);
}

describe("T5: PATCH /api/bots/:id on the admin path", () => {
  it("refuses a field beyond HEAD_BOT_FIELDS without bot-tools.edit on the bot, and takes the head's fields", async () => {
    const store = new Store(() => sonnet);
    const bot = store.createBot({ name: "Scout" });
    const asked: unknown[] = [];
    const elevated = person(["admin", "client"], ["bot-tools.edit"], asked);
    expect(await patch(store, bot.id, { cwd: "/tmp/elsewhere" }, elevated)).toEqual({ status: 403, body: DENIED });
    expect(asked).toContainEqual(["bot-tools.edit", { kind: "bot", id: bot.id }]);
    expect((await patch(store, bot.id, { name: "Scout Two" }, elevated)).status).toBe(200);
    expect(store.bot(bot.id)!.name).toBe("Scout Two");
  });

  it("takes every field from a person who holds bot-tools.edit, and from a credential that is no person session", async () => {
    const store = new Store(() => sonnet);
    const bot = store.createBot({ name: "Scout" });
    expect((await patch(store, bot.id, { description: "x", soul: "y" }, person(["admin", "client"], []))).status).toBe(200);
    const legacy = { kind: "session", via: "cookie", scopes: ["admin", "client"], session: { id: "s-device", scopes: ["admin", "client"] } } as unknown as RequestAuth;
    expect(await patch(store, bot.id, { cwd: "/tmp/elsewhere" }, legacy)).not.toEqual({ status: 403, body: DENIED });
  });
});

describe("T5: POST /api/bots", () => {
  it("lets a head make bots only where they hold bots.create", async () => {
    ensureSections(["Doctors"]);
    const store = new Store(() => sonnet);
    const deps = { headDepartments: () => ["Doctors"] } as Partial<BotCreateRouteDeps>;
    expect(await create(store, { name: "Rounds", section: "Doctors" }, person(["client"], ["bots.create"]), deps)).toEqual({ status: 403, body: DENIED });
    expect(store.bots).toHaveLength(0);
    const asked: unknown[] = [];
    expect((await create(store, { name: "Rounds", section: "Doctors" }, person(["client"], [], asked), deps)).status).toBe(201);
    expect(asked).toContainEqual(["bots.create", { kind: "department", id: "Doctors" }]);
  });

  it("refuses a SQL Agent draft to a person without data-sources.create, whatever their scope", async () => {
    const store = new Store(() => sonnet);
    const refused = await create(store, { name: "Ledger", builderTemplate: "sql-agent" }, person(["admin", "client"], ["data-sources.create"]),
      { sqlAgentDraft: () => () => {} } as Partial<BotCreateRouteDeps>);
    expect(refused).toEqual({ status: 403, body: { error: "Only an administrator can create a SQL Agent draft." } });
    expect(store.bots).toHaveLength(0);
  });

  it("refuses a setting beyond HEAD_BOT_FIELDS on the admin path without bot-tools.edit, and makes the bot from the head's fields", async () => {
    const store = new Store(() => sonnet);
    const elevated = person(["admin", "client"], ["bot-tools.edit"]);
    expect(await create(store, { name: "Rounds", visibility: "admins" }, elevated)).toEqual({ status: 403, body: DENIED });
    expect(await create(store, { name: "Rounds", settings: { cwd: "/tmp/elsewhere" } }, elevated)).toEqual({ status: 403, body: DENIED });
    expect(store.bots).toHaveLength(0);
    expect((await create(store, { name: "Rounds", description: "Ward rounds" }, elevated)).status).toBe(201);
  });
});
