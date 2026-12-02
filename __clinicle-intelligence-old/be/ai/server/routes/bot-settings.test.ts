// POST /api/bots/:id/always-allow on a shared clinic server (A15): a standing grant widens what the bot does without
// asking, so it takes someone who may widen the conversation, not only someone who may answer its card.
import type { IncomingMessage, ServerResponse } from "node:http";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { createPeopleHost } from "../host/people-host.ts";
import { createPeopleStore, PEOPLE_FILE, PERSON_SESSION_PREFIX, type PeopleStore, type Person } from "../people-store.ts";
import type { RequestAuth } from "../request-auth.ts";
import type { SessionRecord } from "../sessions.ts";
import { removeTempDir } from "../testing/cleanup.ts";
import { createBotSettingsRoutes, type BotSettingsRouteDeps } from "./bot-settings.ts";

let dir: string;
let people: PeopleStore;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "omb-bot-settings-"));
  people = createPeopleStore(join(dir, PEOPLE_FILE));
});
afterEach(async () => {
  people.close();
  await removeTempDir(dir);
});

const signedIn = (person: Person): RequestAuth => {
  const scopes = person.role === "admin" ? ["admin" as const, "client" as const] : ["client" as const];
  const session = { id: `s_${person.id}`, label: "Browser", scopes, createdAt: 1, lastSeenAt: 1, expiresAt: 2, tokenHash: "x", userId: `${PERSON_SESSION_PREFIX}${person.id}`, email: person.email } as SessionRecord;
  return { kind: "session", via: "cookie", scopes, session };
};

function routes() {
  const host = createPeopleHost({ people, signInList: () => ({ admins: [], members: [] }), excluded: () => false, approval: () => ({ approvalDefault: "ask", approvalCeiling: "auto" }) });
  const bot = { id: "bot-1", threadId: "thread-1", alwaysAllow: [] as string[] };
  const card = { requestId: "req-1", allowKey: "provider-tool:grok:files:read", answered: false };
  const store = {
    tasks: () => [{ threadId: "thread-1" }],
    messagesFor: () => [{ id: "m1", card }],
    bot: () => bot,
    patchBot: (_id: string, patch: { alwaysAllow: string[] }) => { bot.alwaysAllow = patch.alwaysAllow; },
    patchTask: () => {},
  };
  const handler = createBotSettingsRoutes({
    store, requestedTaskBot: () => bot, cardAnswerRefusal: () => null, directTurnBots: { get: () => undefined },
    wireBot: (record: unknown) => record, broadcast: () => {}, approvalRefusal: (auth: RequestAuth, botId: string) => host.approvalRefusal(auth, botId),
  } as unknown as BotSettingsRouteDeps);
  const call = async (auth: RequestAuth) => {
    const answer = { status: 0, body: {} as Record<string, unknown> };
    const json = ((_res: ServerResponse, status: number, body: Record<string, unknown>) => { answer.status = status; answer.body = body; }) as never;
    await handler({ req: { headers: {} } as IncomingMessage, res: {} as ServerResponse, url: new URL("http://x/api/bots/bot-1/always-allow"), path: "/api/bots/bot-1/always-allow",
      method: "POST", auth, json, readBody: (async () => ({ threadId: "thread-1", allowKey: card.allowKey })) as never });
    return answer;
  };
  return { call, bot };
}

describe("A15: a standing grant on a clinic server", () => {
  it("is refused to staff who may answer the card, and given by an admin", async () => {
    const staff = people.create({ email: "staff@clinic.example", role: "staff" });
    const admin = people.create({ email: "admin@clinic.example", role: "admin" });
    const { call, bot } = routes();
    const refused = await call(signedIn(staff));
    expect([refused.status, refused.body.code, refused.body.errorKey]).toEqual([403, "approval_widen", "serverError.approval.widen"]);
    expect(bot.alwaysAllow).toEqual([]);
    expect((await call(signedIn(admin))).status).toBe(200);
    expect(bot.alwaysAllow).toEqual(["provider-tool:grok:files:read"]);
  });
});

describe("C18: a bot's profile on a clinic server", () => {
  function profileRoute(walled: boolean, heads: (auth: RequestAuth) => boolean) {
    const bot = { id: "bot-1", threadId: "thread-1", name: "Desk", title: "", description: "", soul: "", section: "Front Desk" };
    const handler = createBotSettingsRoutes({
      store: { bot: () => bot, patchBotProfile: (_id: string, patch: { soul?: string }) => Object.assign(bot, patch) },
      wireBot: (record: unknown) => record, broadcast: () => {}, storedAvatarExists: () => true, walled: () => walled, headsBot: heads,
    } as unknown as BotSettingsRouteDeps);
    return async (auth: RequestAuth) => {
      const answer = { status: 0, body: {} as Record<string, unknown> };
      const json = ((_res: ServerResponse, status: number, body: Record<string, unknown>) => { answer.status = status; answer.body = body; }) as never;
      await handler({ req: { headers: {} } as IncomingMessage, res: {} as ServerResponse, url: new URL("http://x/api/bots/bot-1/profile"), path: "/api/bots/bot-1/profile",
        method: "PATCH", auth, json, readBody: (async () => ({ soul: "New rules." })) as never });
      return answer;
    };
  }

  it("is an admin's or its head's; on a server nobody else signs in to, a client session changes it as before", async () => {
    const staff = signedIn(people.create({ email: "staff@clinic.example", role: "staff" }));
    const head = signedIn(people.create({ email: "head@clinic.example", role: "staff" }));
    const admin = signedIn(people.create({ email: "admin@clinic.example", role: "admin" }));
    const walled = profileRoute(true, (auth) => auth === head);
    const refused = await walled(staff);
    expect([refused.status, refused.body.code, refused.body.errorParams]).toEqual([403, "not_your_department", { department: "Front Desk" }]);
    expect((await walled(head)).status).toBe(200);
    expect((await walled(admin)).status).toBe(200);
    expect((await profileRoute(false, () => false)(staff)).status).toBe(200);
  });
});
