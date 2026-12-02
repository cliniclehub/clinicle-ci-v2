// T8 (SPEC §D-4): the permission gate on real servers with throwaway data folders, made-up people and seeded permissions.
// One route per area answers the owner, an admin, an admin of a clinic with no owner, a head and a staff member exactly
// as the frozen oracle predicts: today's refusal, body and all, or no gate refusal. The servers run as test servers
// (OMB_VITEST_E2E), so a person's request no ROUTE_ACCESS entry declares throws instead of falling to the default (S-8).
import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { hashPassword } from "./password-hash.ts";
import { createPeopleStore, PEOPLE_FILE } from "./people-store.ts";
import { createTeamRoles } from "./team-roles.ts";
import { ACTORS, type GridActor, type GridContext } from "./testing/permissions-legacy/actors.ts";
import { legacyGate } from "./testing/permissions-legacy/scope.ts";
import { removeTempDir, waitForExit } from "./testing/cleanup.ts";
import { workerPort } from "./testing/worker-port.ts";

const SERVER_DIR = dirname(fileURLToPath(import.meta.url));
const posixOnly = describe.skipIf(process.platform === "win32");
const PASSWORD = "a long enough password";
const CLINIC: GridContext = { clinicShared: true, features: { sharedComputers: false, pythonApp: false } };

/** One route per area of the catalog (the editor's `access` area has none before step 6), as the test servers declare it. */
const ROUTES: ReadonlyArray<readonly [string, string]> = [
  ["GET", "/api/auth/session"], // self
  ["GET", "/api/bots"], // bots
  ["GET", "/api/bots/x0/command-allowlist"], // bot-tools
  ["GET", "/api/threads/x0/export"], // conversations
  ["POST", "/api/groups/x0/read"], // rooms
  ["GET", "/api/knowledge-bases"], // knowledge
  ["GET", "/api/attachments/x0.png"], // documents
  ["GET", "/api/bots/x0/data"], // clinic-data
  ["GET", "/api/sqlserver-connections"], // data-sources
  ["GET", "/api/routines"], // routines
  ["GET", "/api/webhooks"], // webhooks
  ["GET", "/api/people"], // people
  ["GET", "/api/teams/people"], // departments
  ["GET", "/api/agent-platform/access-map"], // access-map
  ["GET", "/api/admin-activity"], // activity
  ["GET", "/api/instances"], // settings-ai
  ["GET", "/api/bot-presets"], // settings-bots
  ["GET", "/api/browser-sites"], // settings-desktops
  ["GET", "/api/logins"], // settings-connections
  ["GET", "/api/auth/sessions"], // settings-devices
  ["GET", "/api/time-zone"], // settings-server
  ["GET", "/api/attachment-storage"], // settings-data
  ["GET", "/api/agent-platform/overview"], // settings-builder
  ["GET", "/api/workspace-backup/status"], // owner-backups
];

const actor = (name: string) => ACTORS.find((one) => one.name === name)!;

function clinic(prefix: string, members: readonly GridActor[]) {
  const port = workerPort(28800, 10_000);
  const base = `http://127.0.0.1:${port}`;
  const state = { child: null as ChildProcess | null, home: "", log: "", tokens: new Map<string, string>() };
  return {
    state,
    base,
    async request(as: GridActor, method: string, path: string, send?: unknown) {
      const res = await fetch(`${base}${path}`, { method, headers: { authorization: `Bearer ${state.tokens.get(as.name)}`, ...(send === undefined ? {} : { "content-type": "application/json" }) },
        ...(send === undefined ? {} : { body: JSON.stringify(send) }) });
      const text = await res.text();
      let body: Record<string, unknown> = {};
      try { body = JSON.parse(text); } catch { /* not JSON */ }
      return { status: res.status, body };
    },
    async start() {
      state.home = mkdtempSync(join(tmpdir(), prefix));
      const data = join(state.home, ".openmausbot");
      mkdirSync(data, { recursive: true });
      const roles = createTeamRoles(data);
      roles.set("Ops", { members: ["nurse@clinic.example"], managers: ["head@clinic.example"], access: "chat" });
      const people = createPeopleStore(join(data, PEOPLE_FILE));
      const hash = await hashPassword(PASSWORD, { logN: 14 });
      for (const one of members) people.create({ email: one.person!.email, name: one.name, role: one.person!.appRole, passwordHash: hash });
      people.close();
      const child = spawn(process.execPath, [join(SERVER_DIR, "index.ts")], {
        cwd: join(SERVER_DIR, ".."),
        env: { ...(process.env.PATH ? { PATH: process.env.PATH } : {}), HOME: state.home, USERPROFILE: state.home, OMB_PORT: String(port), OMB_WEBHOOK_PORT: String(port + 1), OMB_VITEST_E2E: "1" },
        stdio: ["ignore", "pipe", "pipe"],
      });
      state.child = child;
      child.stdout!.on("data", (chunk) => (state.log += chunk));
      child.stderr!.on("data", (chunk) => (state.log += chunk));
      const deadline = Date.now() + 30_000;
      for (;;) {
        try { if ((await fetch(`${base}/api/health`)).ok) break; } catch { /* not up yet */ }
        if (Date.now() > deadline) throw new Error(`server never came up:\n${state.log}`);
        await new Promise((resolve) => setTimeout(resolve, 150));
      }
      for (const one of members) {
        const res = await fetch(`${base}/api/auth/password`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ username: one.person!.email, password: PASSWORD, label: one.name }) });
        expect(res.status, state.log.slice(-2_000)).toBe(200);
        state.tokens.set(one.name, /=([^;]+)/.exec(res.headers.get("set-cookie") ?? "")![1]!);
      }
    },
    async stop() {
      if (state.child && state.child.exitCode === null) {
        state.child.kill("SIGTERM");
        await waitForExit(state.child);
      }
      if (state.home) await removeTempDir(state.home);
    },
  };
}

posixOnly("T8: the permission matrix over HTTP", () => {
  const owned = clinic("omb-permissions-matrix-", ["owner", "admin", "head of Ops", "staff in Ops"].map(actor));
  const ownerless = clinic("omb-permissions-ownerless-", [actor("ownerless admin"), actor("staff in Ops")]);
  beforeAll(async () => {
    await Promise.all([owned.start(), ownerless.start()]);
  }, 120_000);
  afterAll(async () => {
    await Promise.all([owned.stop(), ownerless.stop()]);
  });

  it("answers each person on each area's route as the oracle predicts", async () => {
    const differ: string[] = [];
    for (const [server, names] of [[owned, ["owner", "admin", "head of Ops", "staff in Ops"]], [ownerless, ["ownerless admin"]]] as const) {
      for (const name of names) {
        const who = actor(name);
        for (const [method, path] of ROUTES) {
          const legacy = legacyGate(who, method, path, CLINIC);
          const { status, body } = await server.request(who, method, path);
          const ok = legacy.allow
            ? ![403, 500, 503].includes(status) || (status === 403 && body.code !== "permission_denied" && !String(body.error).startsWith("forbidden: this session lacks"))
            : status === 403 && JSON.stringify(body) === JSON.stringify({ error: legacy.error });
          if (!ok) differ.push(`${name} ${method} ${path}: ${status} ${JSON.stringify(body).slice(0, 200)} (today ${JSON.stringify(legacy)})`);
        }
      }
    }
    expect(differ, owned.state.log.slice(-2_000)).toEqual([]);
  });

  it("reads the clinic.access limits from the owner's settings at each write, and tells every window of an edit without ids", async () => {
    const owner = actor("owner"), staff = actor("staff in Ops");
    // As the owner's Settings save would leave it (PATCH /api/config is not declared yet, so a test server throws on it).
    writeFileSync(join(owned.state.home, ".openmausbot", "config.json"), JSON.stringify({ clinic: { access: { rolesMax: 10 } } }));
    const controller = new AbortController();
    const stream = await fetch(`${owned.base}/api/events`, { headers: { authorization: `Bearer ${owned.state.tokens.get(staff.name)}`, accept: "text/event-stream" }, signal: controller.signal });
    let text = "";
    const reading = (async () => {
      const reader = stream.body!.getReader();
      const decoder = new TextDecoder();
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          text += decoder.decode(value);
        }
      } catch { /* aborted */ }
    })();
    const made: string[] = [];
    for (let index = 0; index < 10; index += 1) {
      const role = await owned.request(owner, "POST", "/api/access/roles", { name: `Role ${index}` });
      expect(role.status, JSON.stringify(role.body)).toBe(201);
      made.push((role.body.role as { id: string }).id);
    }
    const over = await owned.request(owner, "POST", "/api/access/roles", { name: "One too many" });
    expect([over.status, over.body.code, over.body.errorParams]).toEqual([409, "limit_reached", { max: "10" }]);
    await new Promise((resolve) => setTimeout(resolve, 500));
    controller.abort();
    await reading;
    expect(text).toContain('"kind":"access"');
    expect(made.some((id) => text.includes(id))).toBe(false);
  });

  it("throws on a person's request no entry declares", async () => {
    for (const name of ["admin", "staff in Ops"]) {
      const { status, body } = await owned.request(actor(name), "GET", "/api/no-such-route");
      expect([name, status, String(body.error)]).toEqual([name, 500, expect.stringContaining("permissions/routes.ts")]);
    }
  });
});
