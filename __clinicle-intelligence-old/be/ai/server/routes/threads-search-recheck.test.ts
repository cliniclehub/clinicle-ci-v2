import { rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { DATA_DIR } from "../config.ts";
import type { ModelSelection } from "../contracts.ts";
import { json, readBody } from "../harness/http.ts";
import type { RouteDecision } from "../permissions/gate.ts";
import type { RequestAuth } from "../request-auth.ts";
import { Store } from "../store.ts";
import { dispatchRoutes } from "./table.ts";
import { createThreadRoutes, type ThreadRouteDeps } from "./threads.ts";

const sonnet: ModelSelection = { instanceId: "claude", model: "claude-sonnet-5" };
const servers: Server[] = [];

beforeEach(() => rmSync(DATA_DIR, { recursive: true, force: true }));
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise((done) => server.close(done))));
});

describe("GET /api/search's recheck after the scan", () => {
  it("asks the permission gate again, so a permission refused during the scan refuses the hits", async () => {
    const store = new Store(() => sonnet);
    const session = { id: "s1", scopes: ["client"], email: "x@clinic.test", createdAt: 0, lastSeenAt: 0, expiresAt: Date.now() + 60_000 };
    let decision: RouteDecision = { kind: "allow", scopes: ["client"] };
    const deps = {
      store, viewerFor: () => ({}),
      visibleTo: () => ({ everything: true, bot: () => true, group: () => true, thread: () => true, sections: () => [] }),
      sessions: { authenticate: () => session, redeemStreamTicket: () => null, renew: () => {}, leftTeam: () => false },
      sessionCookie: "omb_session", loopback: { trust: "owner", localBrowsers: false }, lendingEnabled: () => false, hostedWorkspace: false,
      workspaceAccess: () => null, desktopMutationToken: () => undefined, companionMutationToken: () => undefined, cliOwnerToken: () => undefined,
      access: () => decision,
    } as unknown as ThreadRouteDeps;
    const routes = [createThreadRoutes(deps)];
    const server = createServer(async (req, res) => {
      const url = new URL(req.url ?? "/", "http://localhost");
      const auth = { kind: "session", session, via: "bearer", scopes: ["client"] } as unknown as RequestAuth;
      // The edit lands after the gate let the request in and before the recheck.
      decision = { kind: "refuse", status: 403, code: "permission_denied", key: "bots.view" };
      const handled = await dispatchRoutes(routes, { req, res, url, path: url.pathname, method: req.method ?? "GET", auth, json, readBody });
      if (!handled) json(res, 404, { from: "inline routes" });
    });
    servers.push(server);
    await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    const res = await fetch(`${base}/api/search?q=anything`, { headers: { authorization: "Bearer omb_sess_x" } });
    expect(res.status).toBe(403);
    expect((await res.json() as { code?: string }).code).toBe("permission_denied");
  });
});
