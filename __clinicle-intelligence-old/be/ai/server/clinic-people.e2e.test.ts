// The people routes, the session answer, the platform admin's default deny and the owner's sessions guard (A2), wired into
// a real server on a throwaway data folder whose people.db is made before it starts.
import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { hashPassword } from "./password-hash.ts";
import { createPeopleStore, PEOPLE_FILE } from "./people-store.ts";
import { removeTempDir, waitForExit } from "./testing/cleanup.ts";
import { workerPort } from "./testing/worker-port.ts";

const SERVER_DIR = dirname(fileURLToPath(import.meta.url));
const PORT = workerPort(28800, 10_000);
const BASE = `http://127.0.0.1:${PORT}`;
const posixOnly = describe.skipIf(process.platform === "win32");
const PASSWORD = "a long enough password";
const ACCOUNTS = { owner: "owner@clinic.example", admin: "admin@clinic.example", staff: "staff@clinic.example", support: "support@clinicle.example" } as const;

let child: ChildProcess;
let home: string;
let log = "";
const tokens: Partial<Record<keyof typeof ACCOUNTS, string>> = {};
const sessionIds: Partial<Record<keyof typeof ACCOUNTS, string>> = {};

const api = async (method: string, path: string, as?: keyof typeof ACCOUNTS, body?: unknown) => {
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: { ...(body !== undefined ? { "content-type": "application/json" } : {}), ...(as ? { authorization: `Bearer ${tokens[as]}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let parsed: any = {};
  try { parsed = JSON.parse(text); } catch { /* not JSON */ }
  return { status: res.status, body: parsed };
};

posixOnly("clinic people on a real server", () => {
  beforeAll(async () => {
    home = mkdtempSync(join(tmpdir(), "omb-clinic-people-"));
    const data = join(home, ".openmausbot");
    mkdirSync(data, { recursive: true });
    const people = createPeopleStore(join(data, PEOPLE_FILE));
    const hash = await hashPassword(PASSWORD, { logN: 14 });
    people.create({ email: ACCOUNTS.owner, role: "owner", passwordHash: hash });
    people.create({ email: ACCOUNTS.admin, role: "admin", passwordHash: hash });
    people.create({ email: ACCOUNTS.staff, role: "staff", passwordHash: hash });
    people.create({ email: ACCOUNTS.support, role: "platform", passwordHash: hash });
    people.close();
    child = spawn(process.execPath, [join(SERVER_DIR, "index.ts")], {
      cwd: join(SERVER_DIR, ".."),
      env: {
        ...(process.env.PATH ? { PATH: process.env.PATH } : {}),
        HOME: home, USERPROFILE: home, OMB_PORT: String(PORT), OMB_WEBHOOK_PORT: String(PORT + 1),
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    child.stdout!.on("data", (chunk) => (log += chunk));
    child.stderr!.on("data", (chunk) => (log += chunk));
    const deadline = Date.now() + 30_000;
    for (;;) {
      try { if ((await fetch(`${BASE}/api/health`)).ok) break; } catch { /* not up yet */ }
      if (Date.now() > deadline) throw new Error(`server never came up:\n${log}`);
      await new Promise((resolve) => setTimeout(resolve, 150));
    }
    for (const [who, email] of Object.entries(ACCOUNTS) as Array<[keyof typeof ACCOUNTS, string]>) {
      const res = await fetch(`${BASE}/api/auth/password`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ username: email, password: PASSWORD, label: who }) });
      expect(res.status, `${who}: ${log}`).toBe(200);
      tokens[who] = /=([^;]+)/.exec(res.headers.get("set-cookie") ?? "")![1]!;
      sessionIds[who] = ((await res.json()) as { session: { id: string } }).session.id;
    }
  }, 60_000);

  afterAll(async () => {
    if (child && child.exitCode === null) {
      child.kill("SIGTERM");
      await waitForExit(child);
    }
    if (home) await removeTempDir(home);
  });

  it("answers each person's role, the clinic, and the platform admin's flag", async () => {
    const owner = await api("GET", "/api/auth/session", "owner");
    expect(owner.body).toMatchObject({ kind: "session", role: "owner", person: { email: ACCOUNTS.owner, role: "owner", heads: [], departments: [] }, clinic: { shared: true, ownerSet: true, approvalDefault: "ask", approvalCeiling: "auto" } });
    const staff = await api("GET", "/api/auth/session", "staff");
    expect(staff.body).toMatchObject({ role: "staff", person: { email: ACCOUNTS.staff } });
    expect(staff.body.clinic).not.toHaveProperty("ownerSet");
    const support = await api("GET", "/api/auth/session", "support");
    expect(support.body).toMatchObject({ role: "platform", platform: true, clinic: { ownerSet: true } });
    expect(support.body).not.toHaveProperty("person");
  });

  it("lists people for the owner and refuses staff", async () => {
    const listed = await api("GET", "/api/people", "owner");
    expect(listed.status).toBe(200);
    expect(listed.body.people.map((person: { email: string }) => person.email).sort()).toEqual([ACCOUNTS.admin, ACCOUNTS.owner, ACCOUNTS.staff]);
    expect((await api("GET", "/api/people", "staff")).body.code).toBe("admin_only");
  });

  it("keeps the platform admin out of content and in its own routes", async () => {
    for (const path of ["/api/bots", "/api/config", "/api/people", "/api/threads/x/messages", "/api/admin-activity"]) {
      const refused = await api("GET", path, "support");
      expect([refused.status, refused.body.error], path).toEqual([403, expect.stringMatching(/never its conversations/)]);
    }
    const overview = await api("GET", "/api/platform/overview", "support");
    expect(overview.status).toBe(200);
    expect(overview.body.owner.email).toBe(ACCOUNTS.owner);
    expect((await api("GET", "/api/platform/overview", "owner")).body.code).toBe("platform_only");
  });

  it("A20: an admin cannot sign the owner out; the owner can sign an admin out", async () => {
    const refused = await api("DELETE", `/api/auth/sessions/${sessionIds.owner}`, "admin");
    expect([refused.status, refused.body.code]).toEqual([403, "owner_only"]);
    expect((await api("GET", "/api/auth/session", "owner")).status).toBe(200);
    expect((await api("DELETE", `/api/auth/sessions/${sessionIds.admin}`, "owner")).status).toBe(200);
    expect((await api("GET", "/api/auth/session", "admin")).status).toBe(401);
  });
});
