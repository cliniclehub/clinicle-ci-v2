// Texts the platform's host and routes cut to length: a saved value (a Vault password) is masked before the cut, so none
// of it is kept or shown where it crosses the cut.
import type { IncomingMessage, ServerResponse } from "node:http";
import { afterEach, describe, expect, it } from "vitest";

import { addHeldSecretScrubber, HELD_SECRET_MASK } from "../../shared/redact.ts";
import { createAgentPlatformHost } from "../host/agent-platform-host.ts";
import { platformWorld, type PlatformWorld } from "../host/agent-platform-world.testkit.ts";
import type { RequestAuth } from "../request-auth.ts";
import { createAgentPlatformRoutes } from "../routes/agent-platform.ts";
import { platformFixture } from "./platform.testkit.ts";

const WORD = "Zq7HeldPassw0rd";
const removals: Array<() => void> = [];
let world: PlatformWorld | null = null;
afterEach(async () => { while (removals.length) removals.pop()!(); await world?.close(); world = null; });
const hold = () => { removals.push(addHeldSecretScrubber((text) => text.split(WORD).join(HELD_SECRET_MASK), () => ({ generation: 1, holds: true, forms: [WORD] }))); };
/** A text whose cut at `limit` characters falls 8 characters into the held value. */
const across = (limit: number, lead = "") => `${lead}${"x".repeat(limit - 8 - lead.length)}${WORD}-and-more`;

describe("a held value across a cut", () => {
  it("leaves no part of it in a recent message given to the model", async () => {
    world = await platformWorld();
    world.here.publish("sql-bot", (config) => { config.access = { everyone: true, teams: [], people: [] }; config.capabilities.conversationMemory.enabled = true; });
    const text = across(2_000, "The login is ");
    const host = createAgentPlatformHost({ ...world.hostDeps, messagesFor: () => [{ role: "user", at: Date.now(), text }] as never });
    hold();
    const answer = await host.platform.runtime.handle({ botId: "sql-bot", threadId: "t", generation: "g" }, world.here.people.alice,
      "tools/call", { name: "conversation_context", arguments: {} }) as { content: Array<{ text: string }>; isError?: boolean };
    host.platform.close();
    expect(answer.isError).toBeFalsy();
    expect(answer.content[0]!.text).toContain("The login is xxx");
    expect(answer.content[0]!.text).not.toContain("Zq7H");
  });

  it.each([
    ["a refused platform request", "GET", "/api/agent-platform/", "api.refused"],
    // What follows an action's name is ignored, so a refused request's path may be any length.
    ["a refused semantic request", "POST", "/api/agent-platform/semantic/onboarding/x/advance/", "semantic.read"],
  ])("leaves no part of it in the audit row of %s", async (_what, method, base, action) => {
    const fixture = platformFixture();
    const routes = createAgentPlatformRoutes({
      platform: fixture.platform, principalOf: () => fixture.people.alice,
      bots: () => [], people: () => [], libraries: () => [], currentAudience: () => ({ everyone: true, people: [] }),
    });
    const auth: RequestAuth = {
      kind: "session", via: "cookie", scopes: ["client"],
      session: { id: "s", tokenHash: "x".repeat(64), label: "a", scopes: ["client"], createdAt: 0, lastSeenAt: 0, expiresAt: Date.now() + 60_000, email: "alice@clinic.test" },
    };
    // The row's target is the method and the path (the semantic one from "semantic/"), cut to 200 characters.
    const dropped = action === "semantic.read" ? "/api/agent-platform/".length : 0;
    const path = across(200 - `${method} `.length + dropped, base);
    hold();
    let status = 0;
    await routes({
      req: {} as IncomingMessage, res: { setHeader() {}, headersSent: false, writableEnded: false } as unknown as ServerResponse,
      url: new URL(`http://127.0.0.1${path}`), path, method, auth,
      json: ((_res: ServerResponse, code: number) => { status = code; }) as never, readBody: (async () => undefined) as never,
    });
    expect(status).toBe(403);
    const [row] = fixture.platform.audit.list({ action });
    expect(row!.targetId.length).toBeLessThanOrEqual(200);
    expect(row!.targetId).toContain("xxx");
    expect(row!.targetId).not.toContain("Zq7H");
  });
});
