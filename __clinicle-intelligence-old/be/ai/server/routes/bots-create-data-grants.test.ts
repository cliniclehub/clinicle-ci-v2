// Spec Part E §2.2 and E-K7, test E20: a new bot never comes with clinic data grants; only an admin's PATCH gives them.
import { rmSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { beforeEach, describe, expect, it } from "vitest";

import type { WireBot } from "../../shared/wire.ts";
import { DATA_DIR, type AppConfig } from "../config.ts";
import type { ModelSelection } from "../contracts.ts";
import { closeMessageDb } from "../message-db.ts";
import type { RequestAuth } from "../request-auth.ts";
import { Store, type BotRecord } from "../store.ts";
import { createBotCreateRoutes, type BotCreateRouteDeps } from "./bots-create.ts";
import type { RouteContext } from "./table.ts";

const sonnet: ModelSelection = { instanceId: "claude", model: "claude-sonnet-5" };

beforeEach(() => {
  closeMessageDb();
  rmSync(DATA_DIR, { recursive: true, force: true });
});

const ADMIN = { kind: "session", scopes: ["admin"], session: { id: "s-admin", email: "admin@clinic.example" } } as unknown as RequestAuth;

function create(store: Store, body: Record<string, unknown>, auth: RequestAuth = ADMIN, extra: Partial<BotCreateRouteDeps> = {}) {
  const handler = createBotCreateRoutes({
    store, cfg: {} as AppConfig, presetStore: { resolve: () => null }, orgInstallStatuses: () => new Map(), hostedWorkspace: false, hostedFullAccessRefusal: "",
    desktopManaged: false, maxWorkspaceBots: 100, paused: () => false, cloudOwnerKey: null, hostedModels: null, cloudRoutineAuthors: null, routines: () => null,
    storedAvatarExists: () => false, defaultSelection: async () => sonnet, checkedModelSelection: () => ({ ok: true, selection: sonnet }),
    cloudOwnerSession: () => false, wireBot: (bot: BotRecord) => bot as unknown as WireBot, ...extra,
  } as unknown as BotCreateRouteDeps);
  const sent: Array<{ status: number; body: any }> = [];
  return handler({
    req: { headers: {} } as IncomingMessage, res: {} as ServerResponse, url: new URL("http://localhost/api/bots"), path: "/api/bots", method: "POST",
    auth,
    json: ((_res: ServerResponse, status: number, response: unknown) => { sent.push({ status, body: response }); }) as RouteContext["json"],
    readBody: (async () => body) as RouteContext["readBody"],
  }).then(() => sent[0]!);
}

describe("POST /api/bots and clinic data", () => {
  it("E1: the old dataConnections grant is no field: dropped at the top level, refused inside settings", async () => {
    const store = new Store(() => sonnet);
    const made = await create(store, { name: "Doctors", section: "Doctors", dataConnections: ["weller-restricted"] });
    expect(made.status).toBe(201);
    expect((store.bot(made.body.bot.id) as unknown as Record<string, unknown>).dataConnections).toBeUndefined();
    // The settings schema is strict: the route's caller answers this thrown 400.
    await expect(create(store, { name: "Nurses", settings: { dataConnections: ["weller-general"] } })).rejects.toMatchObject({ status: 400, message: "unsupported bot field: dataConnections" });
    expect(store.bots.some((bot) => (bot as unknown as Record<string, unknown>).dataConnections !== undefined)).toBe(false);
  });
});

describe("POST /api/bots and the SQL Agent template (merge of main's Bot Builder with clinic heads)", () => {
  const head = { kind: "session", scopes: ["client"], session: { id: "s-head", email: "head@clinic.example" } } as unknown as RequestAuth;

  it("refuses a SQL Agent draft to a head before the head's own rules, and saves none", async () => {
    const store = new Store(() => sonnet);
    const drafts: string[] = [];
    const deps = { headDepartments: () => ["Doctors"], sqlAgentDraft: () => (botId: string) => { drafts.push(botId); } } as Partial<BotCreateRouteDeps>;
    const refused = await create(store, { name: "Ledger", section: "Doctors", builderTemplate: "sql-agent" }, head, deps);
    expect(refused).toEqual({ status: 403, body: { error: "Only an administrator can create a SQL Agent draft." } });
    expect([store.bots.length, drafts]).toEqual([0, []]);
    expect((await create(store, { name: "Ledger", builderTemplate: "other" }, head, deps)).status).toBe(400);
  });

  it("makes an admin's SQL Agent an admins-only bot outside any department, and saves its draft", async () => {
    const store = new Store(() => sonnet);
    const drafts: string[] = [];
    const made = await create(store, { name: "Ledger", description: "Finance views", section: "Doctors", builderTemplate: "sql-agent" }, ADMIN,
      { sqlAgentDraft: () => (botId: string) => { drafts.push(botId); } } as Partial<BotCreateRouteDeps>);
    expect(made.status).toBe(201);
    const bot = store.bot(made.body.bot.id)!;
    expect([bot.visibility, bot.section ?? "", drafts]).toEqual(["admins", "", [bot.id]]);
  });
});
